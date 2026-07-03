// test-terminal-isolate.mjs — Isolate: is it opus model or prompt size?
import { TerminalWorker, TerminalWorkerManager } from '../lib/terminal-workers.mjs';
import { existsSync, readFileSync } from 'fs';

const CWD = process.env.TEST_PROJECT_ROOT || 'C:\\path\\to\\target-project';

const SMALL_PROMPT = 'What is 2+2? Reply with just the number.';
const LARGE_PROMPT = `Reply with EXACTLY: PLAN_OK

${'// padding line to make prompt large\n'.repeat(200)}

Just reply: PLAN_OK`;

console.log(`Small: ${SMALL_PROMPT.length} chars`);
console.log(`Large: ${LARGE_PROMPT.length} chars\n`);

const mgr = new TerminalWorkerManager();
mgr.initialize();

async function test(label, prompt, model) {
  console.log(`═══ ${label}: ${model}, ${prompt.length} chars ═══`);
  const worker = new TerminalWorker();
  const start = Date.now();

  try {
    await worker.spawn(prompt, {
      workerType: 'cc', model, cwd: CWD,
      permissionMode: 'bypassPermissions', visible: false,
      taskId: label, role: 'test',
    });
    console.log(`  PID=${worker.pid}`);

    const result = await worker.waitForDone(90000);
    const el = ((Date.now() - start) / 1000).toFixed(1);
    const output = (result.output || '').trim();
    const ok = output.length > 0;

    console.log(`  +${el}s exit=${result.exitCode} timeout=${result.timedOut || 'no'} output=${output.length}b ${ok ? '✅' : '❌'}`);
    if (ok) console.log(`  Output: "${output.substring(0, 80)}"`);
    worker.cleanup();
    return { label, ok, output: output.length, time: el, model };
  } catch (err) {
    console.log(`  ❌ ${err.message}`);
    try { worker.cleanup(); } catch {}
    return { label, ok: false, error: err.message, model };
  }
}

async function main() {
  const results = [];

  // Test 1: opus + small prompt
  results.push(await test('T1', SMALL_PROMPT, 'opus'));

  // Test 2: opus + large prompt
  results.push(await test('T2', LARGE_PROMPT, 'opus'));

  // Test 3: opus + large prompt
  results.push(await test('T3', LARGE_PROMPT, 'opus'));

  console.log('\n' + '═'.repeat(60));
  console.log('ISOLATION RESULTS:');
  for (const r of results) {
    console.log(`  ${r.label}: ${r.model} + ${r.output !== undefined ? '' : 'ERR '}${r.ok ? '✅' : '❌'} (${r.time || '?'}s)`);
  }

  if (results[0].ok && !results[2].ok) {
    console.log('\n  FINDING: opus works with small prompt but NOT large');
    console.log('  → Issue is PROMPT SIZE with opus model');
  } else if (!results[0].ok) {
    console.log('\n  FINDING: opus fails even with small prompt');
    console.log('  → Issue is OPUS MODEL itself (rate limit? auth?)');
  } else if (results[1].ok && !results[2].ok) {
    console.log('\n  FINDING: large prompt works with opus but NOT opus');
    console.log('  → Issue is OPUS + LARGE PROMPT combination');
  }
}

main().catch(console.error);
