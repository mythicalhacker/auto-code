/**
 * Pipeline step functions — state machine transitions for each loop iteration.
 *
 * IMPORTANT: These functions expect config.taskFile to be set to the resolved
 * absolute path of the task file. This is done by main() in pipeline.mjs:
 *   config.taskFile = taskFilePath;
 * before the main loop starts.
 *
 * @module steps
 */

import { join } from 'path';
import { mkdirSync, writeFileSync } from 'fs';
import {
  planAndApprove, startExecution, checkExecution,
  runVerification, generateFixPrompt, runCodexReview,
  getStaleExecutions, killExecution
} from './runner.mjs';
import { createWorktree, mergeWorktree } from './git.mjs';
import { markTaskDone } from './parser.mjs';

// ─── BACKGROUND JOB TRACKING ────────────────────────────────────

/** Tracks planning jobs: taskId → { promise, plannerId } */
const activePlanningJobs = new Map();

/**
 * Returns number of active planning jobs.
 * Used by main loop's checkpoint guard.
 */
function getActivePlanningCount() {
  return activePlanningJobs.size;
}

// ─── STEP 0: RETRY STUCK ─────────────────────────────────────────

/**
 * Step 0: Retry STUCK tasks automatically.
 * Tasks that failed planning or execution get sent back to PENDING
 * for a fresh attempt. Respects maxStuckRetries limit.
 */
function stepRetryStuck(state, config) {
  const retried = state.retryStuckTasks();
  if (retried.length > 0) {
    console.log(`  🔄 Retrying stuck tasks: ${retried.join(', ')}`);
  }
}

// ─── STEP 1.2: KILL STALE EXECUTORS ──────────────────────────────

/**
 * Step 1.2: Detect and kill stale executors.
 * claude --print buffers ALL output until completion, so silence alone
 * doesn't mean hung. getStaleExecutions() now checks PID liveness and
 * respects the execution timeout. This is a safety net for truly dead processes.
 */
function stepKillStaleExecutors(state, config, logsDir) {
  // Match exec timeout — alive processes won't be flagged (PID check in getStaleExecutions)
  const staleThreshold = config.execTimeout || 900000;
  const minRuntime = 180000; // only check after 3 min
  const staleProcesses = getStaleExecutions(staleThreshold, minRuntime);

  for (const { taskId, silenceMs, totalMs, pid } of staleProcesses) {
    console.log(`  💀 ${taskId} — STALE (silent ${(silenceMs/1000).toFixed(0)}s, running ${(totalMs/1000).toFixed(0)}s, PID ${pid})`);
    console.log(`  💀 ${taskId} — Killing stale process and triggering retry`);

    killExecution(taskId);

    // Transition: RUNNING → VERIFYING → FAILED (to trigger retry)
    const task = state.getTask(taskId);
    if (task && task.status === 'RUNNING') {
      state.transition(taskId, 'VERIFYING');
      state.transition(taskId, 'FAILED', {
        verifyResult: `Process stale: no output for ${(silenceMs/1000).toFixed(0)}s after ${(totalMs/1000).toFixed(0)}s total`,
      });

      // Save stale info to logs
      const taskLogDir = join(logsDir, `task-${taskId.replace('.', '-')}`);
      mkdirSync(taskLogDir, { recursive: true });
      writeFileSync(join(taskLogDir, 'stale-kill.txt'),
        `Killed stale process at ${new Date().toISOString()}\nSilence: ${(silenceMs/1000).toFixed(0)}s\nTotal runtime: ${(totalMs/1000).toFixed(0)}s\nPID: ${pid}`,
        'utf-8');

      // Trigger retry via handleFailure
      handleFailure(state, task, config, logsDir, '(process killed — stale)', `Stale process: no output for ${(silenceMs/1000).toFixed(0)}s`);
    }
  }
}

// ─── STEP 1: CHECK EXECUTORS ─────────────────────────────────────

/**
 * Step 1: Check running executors for completion.
 * If an executor's process has finished, move its task to VERIFYING,
 * run verification, and handle pass/fail.
 */
async function stepCheckExecutors(state, config, logsDir) {
  const runningTasks = state.getTasksByStatus('RUNNING');

  for (const task of runningTasks) {
    const result = checkExecution(task.id);
    if (!result.done) continue;

    console.log(`  ✓ ${task.id} execution finished (exit: ${result.exitCode})`);

    // Save execution output to logs
    const taskLogDir = join(logsDir, `task-${task.id.replace('.', '-')}`);
    mkdirSync(taskLogDir, { recursive: true });
    writeFileSync(join(taskLogDir, 'exec-stdout.txt'), result.stdout || '', 'utf-8');
    writeFileSync(join(taskLogDir, 'exec-stderr.txt'), result.stderr || '', 'utf-8');

    // Move to VERIFYING
    state.transition(task.id, 'VERIFYING');

    // Run verification
    const verifyCmds = task.verifyCmd || ['node tests/run-all.js'];
    const verification = runVerification(task.worktree || config.projectRoot, verifyCmds);

    // Save verification output
    writeFileSync(join(taskLogDir, 'verify-output.txt'), verification.output, 'utf-8');

    if (verification.pass) {
      console.log(`  ✓ ${task.id} verification PASSED`);

      // Optional: Run Codex code review (non-blocking, logged for human review)
      if (config.codexReview !== false) {
        try {
          await runCodexReview(task.worktree || config.projectRoot, task.id, logsDir, {
            model: config.codexModel,
            timeout: 180000,
          });
        } catch (e) {
          console.error(`  ⚠ ${task.id} Codex review skipped: ${e.message}`);
        }
      }

      // Merge to main
      const mergeResult = mergeWorktree(config.projectRoot, task.id, `task-${task.id.replace('.', '-')}`, config.pipelineDir);

      if (mergeResult.ok) {
        state.transition(task.id, 'MERGED', { completedAt: new Date().toISOString() });
        console.log(`  ✓ ${task.id} MERGED`);

        // Mark done in source file
        try {
          markTaskDone(config.taskFile, task.id, task.headerLine);
          console.log(`  ✓ ${task.id} marked ✅ DONE in source file`);
        } catch (e) {
          console.error(`  ⚠ Failed to mark ${task.id} done in source: ${e.message}`);
        }

        // Release executor
        const exec = state.getExecutorForTask(task.id);
        if (exec) state.releaseExecutor(exec.id);
      } else {
        console.error(`  ✗ ${task.id} merge failed: ${mergeResult.output}`);
        state.transition(task.id, 'FAILED', {
          verifyResult: `Merge conflict: ${mergeResult.output}`,
        });
        handleFailure(state, task, config, logsDir, result.stdout, `Merge conflict: ${mergeResult.output}`);
      }
    } else {
      console.log(`  ✗ ${task.id} verification FAILED`);
      state.transition(task.id, 'FAILED', {
        verifyResult: verification.output.substring(0, 2000),
      });
      handleFailure(state, task, config, logsDir, result.stdout, verification.output);
    }
  }
}

// ─── FAILURE HANDLING ─────────────────────────────────────────────

/**
 * Handle a failed task — retry or mark stuck
 */
function handleFailure(state, task, config, logsDir, execOutput, verifyOutput) {
  const exec = state.getExecutorForTask(task.id);

  if (task.execAttempts < config.maxExecRetries) {
    const fixPrompt = generateFixPrompt(task, execOutput, verifyOutput);
    console.log(`  ↻ ${task.id} retrying (${task.execAttempts + 1}/${config.maxExecRetries})`);

    state.transition(task.id, 'REPLANNING', {
      execAttempts: task.execAttempts + 1,
    });
    state.transition(task.id, 'PLANNING', {
      executionPrompt: fixPrompt,
      planStartedAt: new Date().toISOString(),
    });

    if (exec) state.releaseExecutor(exec.id);
  } else {
    console.log(`  ⚠ ${task.id} → STUCK after ${config.maxExecRetries} attempts`);
    state.transition(task.id, 'STUCK', {
      stuckReason: `Failed ${config.maxExecRetries} attempts. Last: ${(verifyOutput || '').substring(0, 500)}`,
    });
    if (exec) state.releaseExecutor(exec.id);
  }
}

// ─── STEP 2: START PLANNING ──────────────────────────────────────

/**
 * Step 2: Start planning for PENDING tasks (non-blocking).
 * Claims a worker from the planner pool — could be CC or Codex.
 * Planning can run ahead of execution dependencies — we plan everything upfront.
 *
 * CONCURRENCY: Limited by planner pool size. No separate cap needed.
 * DEPENDENCY FILTER: Only plans tasks whose dependencies are met.
 */
function stepStartPlanning(state, config, projectRoot, logsDir) {
  const pendingTasks = state.getTasksByStatus('PENDING');

  for (const task of pendingTasks) {
    // Don't start if we already have a planning job running for this task
    if (activePlanningJobs.has(task.id)) continue;

    // Only plan tasks whose dependencies are met
    if (!state.areDependenciesMet(task.id)) continue;

    // Sprint gating: only start tasks from the current sprint
    if (config.sprintGating && !state.isSprintReady(task.sprint)) continue;

    // On retry, prefer the opposite worker type from whatever failed
    let preferType = null;
    if (task.lastFailedWorkerType) {
      preferType = task.lastFailedWorkerType === 'cc' ? 'codex' : 'cc';
    }

    // Claim a free planner (prefer alternate type on retry)
    const plannerId = state.getFreePlanner(preferType);
    if (!plannerId) break; // No free planners — wait for next loop

    const workerType = state.getPlannerType(plannerId);
    state.claimPlanner(plannerId, task.id);

    console.log(`  📋 ${task.id} → PLANNING (${plannerId}:${workerType})${task.stuckRetries ? ` [retry #${task.stuckRetries}${task.lastFailedWorkerType ? `, was ${task.lastFailedWorkerType}` : ''}]` : ''}`);
    state.transition(task.id, 'PLANNING', {
      planStartedAt: new Date().toISOString(),
      planRounds: 0,
      plannerId,
      plannerType: workerType,
    });

    // Launch planning as a background promise
    const planPromise = planAndApprove(
      task,
      projectRoot,
      logsDir,
      config.maxPlanRounds,
      config.planThreshold,
      {
        visible: config.visible,
        workerType,
        model: workerType === 'codex' ? config.codexModel : config.ccModel,
        planTimeout: config.planTimeout,
        critiqueTimeout: config.critiqueTimeout,
        taskFilePath: config.taskFile,
        fallbackWorkerType: workerType === 'cc' ? 'codex' : 'cc',
        fallbackModel: workerType === 'cc' ? config.codexModel : config.ccModel,
        workerMode: config.workerMode,
      }
    ).catch(err => {
      console.error(`  ✗ Planning failed for ${task.id}: ${err.message}`);
      return { approved: false, error: err.message, score: 0, rounds: 0, workerType };
    });

    activePlanningJobs.set(task.id, { promise: planPromise, plannerId });
  }

  // Also handle tasks that came back through REPLANNING → PLANNING (retries with fix prompt)
  const replanTasks = state.getTasksByStatus('PLANNING')
    .filter(t => t.executionPrompt && !activePlanningJobs.has(t.id));

  for (const task of replanTasks) {
    console.log(`  📋 ${task.id} has fix prompt, skipping to APPROVED`);
    state.transition(task.id, 'CRITIQUING');
    state.transition(task.id, 'APPROVED', {
      approvedAt: new Date().toISOString(),
      lastPlanScore: null,
    });
    // Release planner if one was claimed
    if (task.plannerId) state.releasePlanner(task.plannerId);
  }
}

// ─── STEP 3: CHECK PLANNING ─────────────────────────────────────

/**
 * Step 3: Check completed planning jobs and update state.
 */
async function stepCheckPlanning(state) {
  for (const [taskId, job] of activePlanningJobs.entries()) {
    const SENTINEL = Symbol('pending');
    const result = await Promise.race([job.promise, Promise.resolve(SENTINEL)]);

    if (result === SENTINEL) continue; // Still running

    // Planning job completed — remove from tracking and release planner
    activePlanningJobs.delete(taskId);
    if (job.plannerId) state.releasePlanner(job.plannerId);

    const task = state.getTask(taskId);
    if (!task) continue;

    if (result.approved) {
      if (task.status === 'PLANNING') {
        state.transition(taskId, 'CRITIQUING');
      }
      state.transition(taskId, 'APPROVED', {
        approvedAt: new Date().toISOString(),
        executionPrompt: result.executionPrompt,
        lastPlanScore: result.score,
        planRounds: result.rounds,
        plannerType: result.workerType,
      });
      console.log(`  ✓ ${taskId} plan APPROVED (score ${result.score}, ${result.rounds} round(s), ${result.workerType})${result.nearThreshold ? ' [near-threshold acceptance]' : ''}`);
    } else if (result.error) {
      if (task.status === 'PLANNING') {
        state.transition(taskId, 'CRITIQUING');
      }
      state.transition(taskId, 'STUCK', {
        stuckReason: `Planning error: ${result.error}`,
      });
      if (result.stagnant) {
        console.log(`  ⚠ ${taskId} planning STAGNANT: ${result.error}`);
        console.log(`  🔄 WILL RETRY: ${taskId}(worker swap from ${result.workerType})`);
      } else {
        console.log(`  ⚠ ${taskId} planning ERROR: ${result.error}`);
      }
    } else {
      if (task.status === 'PLANNING') {
        state.transition(taskId, 'CRITIQUING');
      }
      state.transition(taskId, 'STUCK', {
        stuckReason: `Plan score ${result.score} < threshold after ${result.rounds} rounds`,
      });
      console.log(`  ⚠ ${taskId} plan NOT APPROVED (best score ${result.score}) → STUCK`);
    }
  }
}

// ─── STEP 4: DISPATCH ────────────────────────────────────────────

/**
 * Step 4: Dispatch APPROVED/QUEUED tasks to free executors.
 * Tasks must have all dependencies MERGED before they can dispatch.
 * Worktree is created from current main HEAD so it includes all merged work.
 */
async function stepDispatch(state, config, projectRoot, logsDir) {
  // Collect tasks ready for dispatch
  const approvedTasks = state.getTasksByStatus('APPROVED');
  const queuedTasks = state.getTasksByStatus('QUEUED');
  const dispatchCandidates = [...approvedTasks, ...queuedTasks];

  for (const task of dispatchCandidates) {
    // Check dependencies
    if (!state.areDependenciesMet(task.id)) {
      // Move to QUEUED if in APPROVED (waiting on deps)
      if (task.status === 'APPROVED') {
        state.transition(task.id, 'QUEUED');
      }
      continue;
    }

    // Check for free executor
    let executorId = state.getFreeExecutor();
    if (!executorId) continue; // No free slots

    // Ensure task is in QUEUED before dispatching
    if (task.status === 'APPROVED') {
      state.transition(task.id, 'QUEUED');
    }

    // Create worktree from current main HEAD
    let worktree;
    try {
      worktree = createWorktree(projectRoot, task.id, config.pipelineDir);
    } catch (e) {
      console.error(`  ✗ Failed to create worktree for ${task.id}: ${e.message}`);
      continue;
    }

    // Dispatch
    state.transition(task.id, 'DISPATCHED', {
      executorId,
      worktree: worktree.path,
      dispatchedAt: new Date().toISOString(),
    });
    state.claimExecutor(executorId, task.id);

    // Executor type comes from the pool worker
    const execType = state.getExecutorType(executorId);

    // Get execution prompt — use the planned one or fall back to original
    const execPrompt = task.executionPrompt || task.prompt;
    if (!execPrompt) {
      console.error(`  ✗ ${task.id} has no execution prompt — skipping`);
      state.releaseExecutor(executorId);
      continue;
    }

    // Start execution
    state.transition(task.id, 'RUNNING', {
      execAttempts: (task.execAttempts || 0) + 1,
    });

    const handle = await startExecution(task.id, execPrompt, worktree.path, execType, logsDir, {
      visible: config.visible,
      model: execType === 'codex' ? config.codexModel : config.ccModel,
      timeout: config.execTimeout,
      workerMode: config.workerMode,
    });
    state.setExecutorPid(executorId, handle.pid);

    console.log(`  ▶ ${task.id} → ${executorId} (worktree: ${worktree.path})`);
  }
}

export {
  stepRetryStuck,
  stepCheckExecutors,
  stepKillStaleExecutors,
  stepStartPlanning,
  stepCheckPlanning,
  stepDispatch,
  getActivePlanningCount,
};
