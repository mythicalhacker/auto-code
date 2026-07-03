// checkpoint.mjs — Sprint group checkpoint detection and interactive pause
//
// Tracks which task groups (by first digit: 1.x, 2.x, etc.) have been
// checkpointed. Pauses the pipeline between sprints for user review.

import { createInterface } from 'readline';

/** Track which task groups have been checkpointed — module-private */
const checkpointedGroups = new Set();

/**
 * Pre-mark task groups that were already completed before this run.
 * Prevents spurious checkpoint prompts on resume.
 *
 * Uses the same terminal logic as getNewlyCompletedGroup:
 * a task is "done" if MERGED, SKIPPED, or permanently STUCK.
 *
 * @param {object} state - StateManager instance
 * @param {object} config - Pipeline config (needs maxStuckRetries)
 */
function initCheckpointedGroups(state, config) {
  const allTasks = state.getAllTasks();
  const terminal = ['MERGED', 'SKIPPED'];
  const maxRetries = config.maxStuckRetries || 2;
  const groups = {};
  for (const t of allTasks) {
    const group = t.id.split('.')[0];
    if (!groups[group]) groups[group] = [];
    groups[group].push(t);
  }
  for (const [group, tasks] of Object.entries(groups)) {
    const allDone = tasks.every(t =>
      terminal.includes(t.status) ||
      (t.status === 'STUCK' && (t.stuckRetries || 0) >= maxRetries)
    );
    if (allDone) {
      checkpointedGroups.add(group);
    }
  }
}

/**
 * Check if a task group just completed and needs a checkpoint pause.
 * A "task group" is all tasks sharing the same first digit (e.g., 1.1, 1.2, 1.3 = group "1").
 * Returns the group number if all tasks in that group are terminal, null otherwise.
 *
 * @param {object} state - StateManager instance
 * @param {object} config - Pipeline config (needs maxStuckRetries)
 * @returns {string|null} Group number or null
 */
function getNewlyCompletedGroup(state, config) {
  const terminal = ['MERGED', 'SKIPPED'];
  const allTasks = state.getAllTasks();
  const maxRetries = config.maxStuckRetries || 2;

  // Group tasks by their first digit
  const groups = {};
  for (const t of allTasks) {
    const group = t.id.split('.')[0];
    if (!groups[group]) groups[group] = [];
    groups[group].push(t);
  }

  // Find groups where ALL tasks are terminal and haven't been checkpointed yet
  for (const [group, tasks] of Object.entries(groups)) {
    if (checkpointedGroups.has(group)) continue;
    const allDone = tasks.every(t =>
      terminal.includes(t.status) ||
      (t.status === 'STUCK' && (t.stuckRetries || 0) >= maxRetries)
    );
    if (allDone) return group;
  }
  return null;
}

/**
 * Pause the pipeline for a user checkpoint.
 * Shows completed tasks and asks user to confirm before continuing.
 */
async function runSprintCheckpoint(group, state) {
  const allTasks = state.getAllTasks();
  const groupTasks = allTasks.filter(t => t.id.split('.')[0] === group);

  console.log('');
  console.log('╔══════════════════════════════════════════════════════════════╗');
  console.log(`║           CHECKPOINT — Task Group ${group}.x COMPLETE              ║`);
  console.log('╠══════════════════════════════════════════════════════════════╣');
  for (const t of groupTasks) {
    const icon = t.status === 'MERGED' ? '✅' : t.status === 'SKIPPED' ? '⏭️' : '⚠️';
    console.log(`║  ${icon} ${t.id}  ${t.title.substring(0, 45).padEnd(45)} ${t.status.padEnd(7)} ║`);
  }
  console.log('╠══════════════════════════════════════════════════════════════╣');
  console.log('║  Please review the changes and optionally run a consensus   ║');
  console.log('║  round to verify everything looks correct.                  ║');
  console.log('║                                                              ║');
  console.log('║  Press ENTER to continue to next tasks...                   ║');
  console.log('║  Type "skip" to disable future checkpoints.                 ║');
  console.log('╚══════════════════════════════════════════════════════════════╝');

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise(resolve => {
    rl.question('  > ', (ans) => { rl.close(); resolve(ans.trim().toLowerCase()); });
  });

  checkpointedGroups.add(group);

  if (answer === 'skip') {
    // Mark all future groups as checkpointed to disable pauses
    for (const t of allTasks) {
      checkpointedGroups.add(t.id.split('.')[0]);
    }
    console.log('  ⏭️  Future checkpoints disabled.');
  } else {
    console.log('  ▶️  Continuing pipeline...');
  }
}

export { initCheckpointedGroups, getNewlyCompletedGroup, runSprintCheckpoint };
