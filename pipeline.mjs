#!/usr/bin/env node
// pipeline.mjs — Auto_Code: Standalone Parallel Dev Pipeline
//
// Usage:
//   node pipeline.mjs <task-file> --project-root <path> [options]
//   run-pipeline.cmd <task-file> --project-root <path> [options]
//
// Options:
// Options (all have defaults in pipeline.config.json, CLI overrides):
//   --cc-planners <n>       Claude Code planner workers (default: 2)
//   --codex-planners <n>    Codex planner workers (default: 2)
//   --cc-executors <n>      Claude Code executor workers (default: 2)
//   --codex-executors <n>   Codex executor workers (default: 2)
//   --max-plan-rounds <n>   Max plan-critique iterations (default: 3)
//   --max-exec-retries <n>  Max execution retry attempts (default: 3)
//   --max-stuck-retries <n> Max times to retry a STUCK task (default: 2)
//   --plan-threshold <n>    Minimum critic score to approve (default: 8)
//   --cc-model <model>      Model for Claude Code workers (default: opus)
//   --codex-model <model>   Model for Codex workers (default: o3)
//   --plan-timeout <ms>     Planning timeout in ms (default: 300000)
//   --critique-timeout <ms> Critique timeout in ms (default: 180000)
//   --exec-timeout <ms>     Execution timeout in ms (default: 900000)
//   --poll <ms>             Loop interval in milliseconds (default: 10000)
//   --sprint-gating         Finish each sprint before starting next (default: on)
//   --no-sprint-gating      Allow tasks from any sprint to start if deps met
//   --config <path>         Custom config file (overrides default, CLI still wins)
//   --dry-run               Parse and show tasks without executing
//   --clean                 Delete existing state and start fresh
//   --resume                Resume from existing state.json
//   --visible               Launch sessions with visible log tailing
//   --worker-mode <mode>    Worker spawning: "pipe" or "terminal" (default: pipe)
//
import { resolve, join, dirname } from 'path';
import { existsSync, mkdirSync, unlinkSync } from 'fs';
import { fileURLToPath } from 'url';

import { parseTaskFile, printTaskSummary } from './lib/parser.mjs';
import { StateManager } from './lib/state.mjs';
import { ensureGitRepo } from './lib/git.mjs';
import { parseArgs } from './lib/config.mjs';
import { initCheckpointedGroups, getNewlyCompletedGroup, runSprintCheckpoint } from './lib/checkpoint.mjs';
import {
  stepRetryStuck, stepKillStaleExecutors, stepCheckExecutors,
  stepStartPlanning, stepCheckPlanning, stepDispatch,
  getActivePlanningCount
} from './lib/steps.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

// ─── UTILITIES ─────────────────────────────────────────────────

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function fmtStats(s) {
  const parts = [];
  if (s.RUNNING)    parts.push(`▶${s.RUNNING}`);
  if (s.PLANNING || s.CRITIQUING) parts.push(`📋${(s.PLANNING||0)+(s.CRITIQUING||0)}`);
  if (s.QUEUED)     parts.push(`⏳${s.QUEUED}`);
  if (s.PENDING)    parts.push(`○${s.PENDING}`);
  if (s.MERGED)     parts.push(`✓${s.MERGED}`);
  if (s.SKIPPED)    parts.push(`⏭${s.SKIPPED}`);
  if (s.STUCK)      parts.push(`⚠${s.STUCK}${s.permanentlyStuck ? `(${s.permanentlyStuck}☠)` : ''}`);
  parts.push(`P[${s.plannerUtil}]`);
  parts.push(`E[${s.executorUtil}]`);
  return parts.join(' ') + ` | ${s.completedPct}% done`;
}

// ─── MAIN ──────────────────────────────────────────────────────

async function main() {
  const config = parseArgs(__dirname);

  // Project root: CLI > config file > error
  if (!config.projectRoot) {
    console.error('❌ --project-root <path> is required (the target project to operate on)');
    console.error('  e.g. node pipeline.mjs tasks.md --project-root C:\\path\\to\\project');
    process.exit(1);
  }
  const projectRoot = config.projectRoot;
  if (!existsSync(projectRoot)) {
    console.error(`❌ Project root not found: ${projectRoot}`);
    process.exit(1);
  }

  // Resolve task file
  if (!config.taskFile) {
    console.error('Usage: node pipeline.mjs <task-file> --project-root <path> [options]');
    console.error('  e.g. node pipeline.mjs tasks.md --project-root C:\\project --dry-run');
    process.exit(1);
  }

  // resolve() handles both absolute and relative paths correctly
  // If absolute (from run-pipeline.cmd), used as-is
  // If relative (e.g. docs/CC_TASK_PROMPTS.md), resolved from cwd
  const taskFilePath = resolve(config.taskFile);

  if (!existsSync(taskFilePath)) {
    console.error(`❌ Task file not found: ${taskFilePath}`);
    process.exit(1);
  }

  // Pipeline directories — Auto_Code is self-contained
  const pipelineDir = __dirname;
  config.pipelineDir = pipelineDir;
  const logsDir = join(pipelineDir, '.pipeline', 'logs');
  mkdirSync(logsDir, { recursive: true });
  mkdirSync(join(pipelineDir, '.pipeline', 'worktrees'), { recursive: true });
  mkdirSync(join(pipelineDir, '.pipeline', 'plans'), { recursive: true });

  // ─── BANNER ──────────────────────────────────────────────────
  console.log('');
  console.log('╔══════════════════════════════════════════════════════════════╗');
  console.log('║               AUTO CODE — Parallel Dev Pipeline              ║');
  console.log('╚══════════════════════════════════════════════════════════════╝');
  console.log(`  Project:    ${projectRoot}`);
  console.log(`  Pipeline:   ${pipelineDir}`);
  console.log(`  Tasks:      ${taskFilePath}`);
  console.log(`  Planners:   ${config.ccPlanners} CC (${config.ccModel}) + ${config.codexPlanners} Codex (${config.codexModel})`);
  console.log(`  Executors:  ${config.ccExecutors} CC (${config.ccModel}) + ${config.codexExecutors} Codex (${config.codexModel})`);
  console.log(`  Threshold:  Plan score ≥ ${config.planThreshold}/10`);
  console.log(`  Timeouts:   plan ${config.planTimeout/1000}s, critique ${config.critiqueTimeout/1000}s, exec ${config.execTimeout/1000}s`);
  console.log(`  Max rounds: ${config.maxPlanRounds} plan, ${config.maxExecRetries} exec, ${config.maxStuckRetries} stuck retries`);
  console.log(`  Sprint:     ${config.sprintGating ? 'Sequential (finish sprint before next)' : 'Parallel (any ready task can start)'}`);
  if (config.visible) console.log(`  Visible:    ✓ Sessions in separate terminal windows`);
  const workerModeLabels = { pipe: 'PIPE (stdin/stdout)', terminal: 'TERMINAL (file-based IPC)', pty: 'PTY (node-pty ConPTY)' };
  console.log(`  Worker:     ${workerModeLabels[config.workerMode] || config.workerMode}`);
  console.log('');

  // ─── PARSE ─────────────────────────────────────────────────
  console.log('[1/4] Parsing task file...');
  const { tasks, errors } = parseTaskFile(taskFilePath);

  if (errors.length > 0) {
    console.error('  ⚠️  Parser warnings:');
    errors.forEach(e => console.error(`    - ${e}`));
  }

  if (tasks.length === 0) {
    console.error('  ❌ No tasks found in task file.');
    process.exit(1);
  }

  printTaskSummary(tasks);

  if (config.dryRun) {
    // Show dependency graph
    console.log('Dependency graph:');
    for (const t of tasks) {
      if (t.dependsOn.length > 0) {
        console.log(`  ${t.dependsOn.join(', ')} ──→ ${t.id}`);
      } else {
        console.log(`  ${t.id} (no deps)`);
      }
    }
    const readyNow = tasks.filter(t => !t.done && t.dependsOn.every(d => tasks.find(x => x.id === d)?.done));
    console.log(`\n${readyNow.length} task(s) can start immediately.`);
    console.log('\n🏁 Dry run complete.');
    process.exit(0);
  }

  // ─── GIT INIT ──────────────────────────────────────────────
  console.log('[2/4] Ensuring git repository...');
  try {
    ensureGitRepo(projectRoot);
  } catch (e) {
    console.error(`  ❌ Git init failed: ${e.message}`);
    process.exit(1);
  }

  // ─── STATE INIT ────────────────────────────────────────────
  console.log('[3/4] Initializing state...');
  const state = new StateManager(pipelineDir);
  const statePath = join(pipelineDir, '.pipeline', 'state.json');
  const hadExistingState = existsSync(statePath);

  // --clean: delete existing state and start fresh
  if (config.clean && hadExistingState) {
    unlinkSync(statePath);
    console.log('  🧹 Cleaned previous state (--clean)');
  }

  config.taskFile = taskFilePath;
  state.initialize(tasks, config);

  // Resume cleanup: only when resuming from existing state (not a fresh/clean start)
  if (hadExistingState && !config.clean) {
    const zombieCleaned = state.cleanupZombieStates();
    if (zombieCleaned > 0) {
      console.log(`  🔄 Cleaned ${zombieCleaned} zombie task(s) from previous interrupted run`);
    }
    const retriedTasks = state.retryStuckTasks();
    if (retriedTasks.length > 0) {
      console.log(`  ↻ Retrying ${retriedTasks.length} previously stuck task(s): ${retriedTasks.join(', ')}`);
    }
  }

  const stats = state.getStats();
  console.log(`  ${stats.SKIPPED || 0} already done, ${stats.total - (stats.SKIPPED || 0)} remaining`);

  // Pre-mark already-completed task groups so we don't checkpoint them
  initCheckpointedGroups(state, config);

  // ─── TERMINAL WORKER INIT ─────────────────────────────────
  if (config.workerMode === 'terminal') {
    const { TerminalWorkerManager } = await import('./lib/terminal-workers.mjs');
    const twm = new TerminalWorkerManager();
    twm.initialize();
    twm.installShutdownHandler();
    config._terminalManager = twm;
  }
  if (config.workerMode === 'pty') {
    const { PtyWorkerTracker } = await import('./lib/pty-workers.mjs');
    PtyWorkerTracker.installShutdownHandler();
  }

  console.log('[4/4] Starting pipeline loop...\n');

  // ─── MAIN LOOP ────────────────────────────────────────────
  let iteration = 0;

  while (!state.isComplete()) {
    iteration++;
    const s = state.getStats();
    const ts = new Date().toLocaleTimeString('en-US', { hour12: false });
    const curSprint = state.getCurrentSprint();
    console.log(`\n[${ts}] Loop ${iteration} | Sprint ${curSprint || '?'} | ${fmtStats(s)}`);

    // ── Step 0: Retry STUCK tasks (auto-retry) ─────────────
    stepRetryStuck(state, config);

    // ── Step 1: Check running executors for completion ──────
    await stepCheckExecutors(state, config, logsDir);

    // ── Step 1.2: Detect and kill stale executors ───────────
    stepKillStaleExecutors(state, config, logsDir);

    // ── Step 1.5: Sprint group checkpoint ────────────────────
    const completedGroup = getNewlyCompletedGroup(state, config);
    if (completedGroup) {
      // Wait for any active jobs to settle before pausing
      const activeJobs = getActivePlanningCount();
      const runningTasks = state.getTasksByStatus('RUNNING').length;
      if (activeJobs === 0 && runningTasks === 0) {
        await runSprintCheckpoint(completedGroup, state);
      }
    }

    // ── Step 2: Start planning for PENDING tasks (non-blocking) ──
    stepStartPlanning(state, config, projectRoot, logsDir);

    // ── Step 3: Check completed planning jobs ───────────────
    await stepCheckPlanning(state);

    // ── Step 4: Dispatch QUEUED tasks to free executors ─────
    await stepDispatch(state, config, projectRoot, logsDir);

    // ── Step 5: Status summary ──────────────────────────────
    const stuck = state.getTasksByStatus('STUCK');
    if (stuck.length > 0) {
      const maxRetries = config.maxStuckRetries;
      const permanent = stuck.filter(t => (t.stuckRetries || 0) >= maxRetries);
      const retryable = stuck.filter(t => (t.stuckRetries || 0) < maxRetries);
      if (permanent.length > 0) {
        console.log(`  ☠️  PERMANENTLY STUCK: ${permanent.map(t => `${t.id}(${t.stuckReason || '?'})`).join(', ')}`);
      }
      if (retryable.length > 0) {
        console.log(`  🔄 WILL RETRY: ${retryable.map(t => `${t.id}(retry ${(t.stuckRetries||0)+1}/${maxRetries})`).join(', ')}`);
      }
    }

    const allTasks = state.getAllTasks();
    const activeCount = allTasks.filter(t =>
      ['PLANNING', 'CRITIQUING', 'QUEUED', 'DISPATCHED', 'RUNNING', 'VERIFYING', 'REPLANNING'].includes(t.status)
    ).length;
    const pendingCount = allTasks.filter(t => t.status === 'PENDING').length;

    if (activeCount === 0 && pendingCount === 0) {
      // Nothing active and nothing pending — either all done or all stuck
      if (!state.isComplete()) {
        // Check if remaining PENDING tasks have unresolvable deps
        const pending = state.getTasksByStatus('PENDING');
        const completed = state.getCompletedIds();
        const blocked = pending.filter(t => !t.dependsOn.every(d => completed.has(d)));
        if (blocked.length > 0) {
          console.log(`  ⏳ ${blocked.length} task(s) blocked on unresolvable dependencies`);
          // If all non-terminal tasks are blocked, mark them STUCK
          for (const t of blocked) {
            const missing = t.dependsOn.filter(d => !completed.has(d));
            const stuckDeps = missing.filter(d => {
              const dep = state.getTask(d);
              return dep && dep.status === 'STUCK';
            });
            if (stuckDeps.length > 0) {
              state.transition(t.id, 'STUCK', {
                stuckReason: `Dependency stuck: ${stuckDeps.join(', ')}`,
              });
              console.log(`  🛑 ${t.id} → STUCK (dependency ${stuckDeps.join(', ')} is stuck)`);
            }
          }
        }
      }
    }

    if (state.isComplete()) break;
    await sleep(config.pollInterval);
  }

  // ─── COMPLETION ────────────────────────────────────────────
  const final = state.getStats();
  console.log('');
  console.log('╔══════════════════════════════════════════════════════════════╗');
  console.log('║                    PIPELINE COMPLETE                         ║');
  console.log('╠══════════════════════════════════════════════════════════════╣');
  console.log(`║  Merged:  ${(final.MERGED || 0).toString().padEnd(4)} Skipped: ${(final.SKIPPED || 0).toString().padEnd(4)} Stuck: ${(final.permanentlyStuck || 0).toString().padEnd(4)}          ║`);
  console.log(`║  Total:   ${final.total} tasks                                          ║`);
  console.log('╚══════════════════════════════════════════════════════════════╝');
  console.log(`  Logs:  ${pipelineDir}\\.pipeline\\logs\\`);
  console.log(`  State: ${pipelineDir}\\.pipeline\\state.json`);

  process.exit((final.permanentlyStuck || 0) > 0 ? 1 : 0);
}

// ─── ENTRY POINT ───────────────────────────────────────────────

main().catch(err => {
  console.error(`\n❌ Pipeline fatal error: ${err.message}`);
  console.error(err.stack);
  process.exit(2);
});
