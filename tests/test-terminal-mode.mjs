// test-terminal-mode.mjs — Test the TerminalWorker (terminal mode) path
// This exercises the EXACT code path the pipeline uses when workerMode=terminal
//
// Usage: node tests\test-terminal-mode.mjs
//
import { TerminalWorker, TerminalWorkerManager } from '../lib/terminal-workers.mjs';
import { existsSync, readFileSync } from 'fs';

const CWD = process.env.TEST_PROJECT_ROOT || 'C:\\path\\to\\target-project';

// ~5KB prompt similar to pipeline
const PROMPT = `You are a software planning assistant. Respond with EXACTLY this text and nothing else:

PLAN_START
Step 1: Read source files
Step 2: Identify changes needed
Step 3: Implement changes
Step 4: Run verification
PLAN_END
OVERALL_SCORE: 9

Do NOT add any explanation or other text. Just the block above.

${'// padding context to simulate real pipeline prompt size\n'.repeat(80)}`;

console.log(`Prompt size: ${PROMPT.length} chars`);
console.log(`CWD: ${CWD}`);
console.log('');

// Initialize terminal worker manager (cleans up stale workers)
const mgr = new TerminalWorkerManager();
mgr.initialize();

async function testSingle() {
  console.log('═══ TEST 1: Single TerminalWorker (opus) ═══');
  const worker = new TerminalWorker();
  const start = Date.now();

  try {
    console.log(`  Spawning worker ${worker.id}...`);
    await worker.spawn(PROMPT, {
      workerType: 'cc',
      model: 'opus',
      cwd: CWD,
      permissionMode: 'bypassPermissions',
      visible: false,
      taskId: 'test-1',
      role: 'planner',
    });
    console.log(`  Spawned PID=${worker.pid}`);

    // Poll for output while waiting
    const pollInterval = setInterval(() => {
      try {
        const outSize = existsSync(worker.outputPath) ? readFileSync(worker.outputPath).length : 0;
        const errSize = existsSync(worker.stderrPath) ? readFileSync(worker.stderrPath).length : 0;
        const elapsed = ((Date.now() - start) / 1000).toFixed(1);
        if (outSize > 0 || errSize > 0) {
          console.log(`  +${elapsed}s stdout=${outSize}b stderr=${errSize}b`);
        }
      } catch {}
    }, 3000);

    const result = await worker.waitForDone(120000); // 2 min timeout
    clearInterval(pollInterval);

    const elapsed = ((Date.now() - start) / 1000).toFixed(1);
    const output = (result.output || '').trim();
    const hasContent = output.length > 10;

    console.log(`  +${elapsed}s DONE exit=${result.exitCode} timedOut=${result.timedOut || 'no'}`);
    console.log(`  stdout=${(result.output || '').length}b stderr=${(result.stderr || '').length}b`);
    if (hasContent) {
      console.log(`  ✅ Got output! Preview: ${output.substring(0, 100)}...`);
    } else {
      console.log(`  ❌ EMPTY OUTPUT`);
      if (result.stderr) console.log(`  stderr: ${result.stderr.substring(0, 200)}`);
    }

    worker.cleanup();
    return { test: 'single', ok: hasContent, output: output.length, time: elapsed, exitCode: result.exitCode };
  } catch (err) {
    console.log(`  ❌ ERROR: ${err.message}`);
    try { worker.cleanup(); } catch {}
    return { test: 'single', ok: false, error: err.message };
  }
}

async function testConcurrent() {
  console.log('\n═══ TEST 2: Two CONCURRENT TerminalWorkers (opus) ═══');
  const workerA = new TerminalWorker();
  const workerB = new TerminalWorker();
  const start = Date.now();

  try {
    console.log(`  Spawning worker A (${workerA.id})...`);
    await workerA.spawn(PROMPT, {
      workerType: 'cc',
      model: 'opus',
      cwd: CWD,
      permissionMode: 'bypassPermissions',
      visible: false,
      taskId: 'test-2a',
      role: 'planner',
    });
    console.log(`  Worker A PID=${workerA.pid}`);

    console.log(`  Spawning worker B (${workerB.id})...`);
    await workerB.spawn(PROMPT, {
      workerType: 'cc',
      model: 'opus',
      cwd: CWD,
      permissionMode: 'bypassPermissions',
      visible: false,
      taskId: 'test-2b',
      role: 'planner',
    });
    console.log(`  Worker B PID=${workerB.pid}`);

    // Poll for output
    const pollInterval = setInterval(() => {
      try {
        const aSize = existsSync(workerA.outputPath) ? readFileSync(workerA.outputPath).length : 0;
        const bSize = existsSync(workerB.outputPath) ? readFileSync(workerB.outputPath).length : 0;
        const elapsed = ((Date.now() - start) / 1000).toFixed(1);
        console.log(`  +${elapsed}s A:stdout=${aSize}b B:stdout=${bSize}b`);
      } catch {}
    }, 5000);

    const [resultA, resultB] = await Promise.all([
      workerA.waitForDone(120000),
      workerB.waitForDone(120000),
    ]);
    clearInterval(pollInterval);

    const elapsed = ((Date.now() - start) / 1000).toFixed(1);
    const outputA = (resultA.output || '').trim();
    const outputB = (resultB.output || '').trim();
    const okA = outputA.length > 10;
    const okB = outputB.length > 10;

    console.log(`  +${elapsed}s BOTH DONE`);
    console.log(`  A: exit=${resultA.exitCode} stdout=${outputA.length}b ${okA ? '✅' : '❌ EMPTY'}`);
    console.log(`  B: exit=${resultB.exitCode} stdout=${outputB.length}b ${okB ? '✅' : '❌ EMPTY'}`);
    if (okA) console.log(`  A preview: ${outputA.substring(0, 80)}...`);
    if (okB) console.log(`  B preview: ${outputB.substring(0, 80)}...`);

    workerA.cleanup();
    workerB.cleanup();

    return {
      test: 'concurrent',
      okA, okB,
      outputA: outputA.length, outputB: outputB.length,
      time: elapsed,
    };
  } catch (err) {
    console.log(`  ❌ ERROR: ${err.message}`);
    try { workerA.cleanup(); } catch {}
    try { workerB.cleanup(); } catch {}
    return { test: 'concurrent', ok: false, error: err.message };
  }
}

async function main() {
  const results = [];

  results.push(await testSingle());
  results.push(await testConcurrent());

  console.log('\n' + '═'.repeat(60));
  console.log('SUMMARY');
  console.log('─'.repeat(60));

  for (const r of results) {
    if (r.test === 'single') {
      console.log(`  Single:     ${r.ok ? '✅ OK' : '❌ FAIL'} (${r.output || 0}b, ${r.time || '?'}s)`);
    } else if (r.test === 'concurrent') {
      console.log(`  Concurrent: A=${r.okA ? '✅' : '❌'} B=${r.okB ? '✅' : '❌'} (A:${r.outputA||0}b B:${r.outputB||0}b, ${r.time||'?'}s)`);
    }
  }

  const allOk = results.every(r => r.test === 'single' ? r.ok : (r.okA && r.okB));
  console.log(`\n  ${allOk ? '✅ Terminal mode WORKS — ready for pipeline' : '❌ Terminal mode has issues — investigate'}`);

  // Cleanup any stale workers
  const cleaned = mgr.cleanupStaleWorkers();
  if (cleaned > 0) console.log(`  Cleaned ${cleaned} stale worker(s)`);
}

main().catch(err => {
  console.error(`Fatal: ${err.message}`);
  process.exit(1);
});
