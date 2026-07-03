// test-pipeline-concurrent.mjs — Test concurrent planner invocations (what pipeline actually does)
// Spawns 2 opus workers simultaneously with different task prompts
//
import { TerminalWorker, TerminalWorkerManager } from '../lib/terminal-workers.mjs';
import { existsSync, readFileSync } from 'fs';

const CWD = process.env.TEST_PROJECT_ROOT || 'C:\\path\\to\\target-project';

function makePrompt(taskId, taskTitle, taskBody) {
  return `You are a software planning assistant. Analyze this task and produce a short implementation plan.

PROJECT ROOT: ${CWD}

TASK ID: ${taskId}
TASK TITLE: ${taskTitle}

TASK:
${taskBody}

Read the relevant source files, then produce a plan with:
## Analysis
## Files to Modify
## Implementation Steps

Keep your response under 500 words.
OVERALL_SCORE: <1-10>
`;
}

const PROMPTS = [
  makePrompt('1.1', 'Console Output Audit (barrier.js)',
    'Replace all console.log() and console.warn() calls with console.error() in utils/barrier.js. This MCP server uses STDIO transport. console.log corrupts the protocol.'),
  makePrompt('2.1', 'Error Handling in orchestrator.ts',
    'Add proper try/catch error handling around all model API calls in src/orchestrator.ts. Currently errors from model adapters propagate uncaught and crash the server.'),
];

console.log(`Prompt sizes: ${PROMPTS.map(p => p.length + ' chars').join(', ')}`);
console.log(`Model: opus`);
console.log('');

const mgr = new TerminalWorkerManager();
mgr.initialize();

async function runWorker(label, prompt) {
  const worker = new TerminalWorker();
  const start = Date.now();
  const el = () => ((Date.now() - start) / 1000).toFixed(1);

  console.log(`  [${label}] Spawning...`);
  await worker.spawn(prompt, {
    workerType: 'cc',
    model: 'opus',
    cwd: CWD,
    permissionMode: 'bypassPermissions',
    visible: false,
    taskId: label,
    role: 'planner',
  });
  console.log(`  [${label}] PID=${worker.pid}`);

  const result = await worker.waitForDone(180000);
  const output = (result.output || '').trim();
  const ok = output.length > 50;

  console.log(`  [${label}] +${el()}s exit=${result.exitCode} output=${output.length}b ${ok ? '✅' : '❌'}`);
  if (ok) {
    console.log(`  [${label}] Preview: ${output.substring(0, 120).replace(/\n/g, ' ')}...`);
  }
  worker.cleanup();
  return { label, ok, output: output.length, time: el(), exitCode: result.exitCode };
}

async function main() {
  console.log('═══ CONCURRENT TEST: Two opus planners (terminal mode) ═══');
  const start = Date.now();

  // Spawn both simultaneously — this is what the pipeline does
  const [r1, r2] = await Promise.all([
    runWorker('Task-1.1', PROMPTS[0]),
    runWorker('Task-2.1', PROMPTS[1]),
  ]);

  const total = ((Date.now() - start) / 1000).toFixed(1);
  console.log('');
  console.log('═══ RESULTS ═══');
  console.log(`  Task-1.1: ${r1.ok ? '✅' : '❌'} ${r1.output}b in ${r1.time}s (exit=${r1.exitCode})`);
  console.log(`  Task-2.1: ${r2.ok ? '✅' : '❌'} ${r2.output}b in ${r2.time}s (exit=${r2.exitCode})`);
  console.log(`  Total wall time: ${total}s`);
  console.log('');

  if (r1.ok && r2.ok) {
    console.log('  ✅ CONCURRENT TEST PASSED — Both opus planners produced output via terminal mode');
  } else {
    console.log('  ❌ CONCURRENT TEST FAILED');
    if (!r1.ok) console.log('     Task-1.1 had no output');
    if (!r2.ok) console.log('     Task-2.1 had no output');
  }

  const cleaned = mgr.cleanupStaleWorkers();
  if (cleaned > 0) console.log(`  Cleaned ${cleaned} stale worker(s)`);
}

main().catch(console.error);
