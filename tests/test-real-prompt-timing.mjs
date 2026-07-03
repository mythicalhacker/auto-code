// test-real-prompt-timing.mjs — Test with REAL pipeline prompt to measure time-to-first-output
// Uses the actual 13KB prompt that was saved from the failed pipeline run
//
import { TerminalWorker, TerminalWorkerManager } from '../lib/terminal-workers.mjs';
import { readFileSync, existsSync, statSync } from 'fs';

const PROMPT_FILE = process.env.TEST_PROMPT_FILE || '.pipeline\\logs\\task-3-1\\plan-r1-live-prompt.txt';
const CWD = process.env.TEST_PROJECT_ROOT || 'C:\\path\\to\\target-project';

const prompt = readFileSync(PROMPT_FILE, 'utf-8');
console.log(`Prompt size: ${prompt.length} chars (~${(prompt.length / 1024).toFixed(1)}KB)`);
console.log(`Model: opus`);
console.log('');

const mgr = new TerminalWorkerManager();
mgr.initialize();

async function main() {
  console.log('═══ REAL PROMPT TEST: Timing opus with actual 13KB pipeline prompt ═══');
  const worker = new TerminalWorker();
  const start = Date.now();
  const el = () => ((Date.now() - start) / 1000).toFixed(1);

  await worker.spawn(prompt, {
    workerType: 'cc',
    model: 'opus',
    cwd: CWD,
    permissionMode: 'bypassPermissions',
    visible: false,
    taskId: '3.1-timing',
    role: 'planner',
  });
  console.log(`  PID=${worker.pid}`);
  console.log(`  Monitoring output.txt and stderr.txt sizes...`);
  console.log('');

  let firstOutputAt = null;
  let firstStderrAt = null;

  // Poll every 2 seconds and report sizes — DON'T use waitForDone (which would kill at 120s)
  for (let i = 0; i < 180; i++) { // up to 6 minutes
    await new Promise(r => setTimeout(r, 2000));

    const outSize = existsSync(worker.outputPath) ? statSync(worker.outputPath).size : 0;
    const errSize = existsSync(worker.stderrPath) ? statSync(worker.stderrPath).size : 0;
    const doneExists = existsSync(worker.donePath);

    if (outSize > 0 && !firstOutputAt) {
      firstOutputAt = Date.now() - start;
      console.log(`  *** FIRST OUTPUT at +${(firstOutputAt/1000).toFixed(1)}s (${outSize}b) ***`);
    }
    if (errSize > 0 && !firstStderrAt) {
      firstStderrAt = Date.now() - start;
      console.log(`  *** FIRST STDERR at +${(firstStderrAt/1000).toFixed(1)}s (${errSize}b) ***`);
    }

    if (i % 5 === 0 || doneExists) {
      console.log(`  +${el()}s stdout=${outSize}b stderr=${errSize}b done=${doneExists}`);
    }

    if (doneExists) {
      const output = readFileSync(worker.outputPath, 'utf-8').trim();
      const stderr = readFileSync(worker.stderrPath, 'utf-8').trim();

      console.log('');
      console.log(`  COMPLETE in ${el()}s`);
      console.log(`  stdout: ${output.length} chars`);
      console.log(`  stderr: ${stderr.length} chars`);
      console.log(`  First stdout: ${firstOutputAt ? (firstOutputAt/1000).toFixed(1) + 's' : 'never'}`);
      console.log(`  First stderr: ${firstStderrAt ? (firstStderrAt/1000).toFixed(1) + 's' : 'never'}`);

      if (output.length > 0) {
        console.log(`\n  Output preview: ${output.substring(0, 200).replace(/\n/g, ' ')}...`);
        console.log(`\n  ✅ Got output — but first-output took ${firstOutputAt ? (firstOutputAt/1000).toFixed(1) + 's' : '???'}`);
        if (firstOutputAt > 120000) {
          console.log('  ⚠️  FIRST OUTPUT > 120s — this EXCEEDS the FIRST_OUTPUT_TIMEOUT_MS!');
          console.log('  → Need to increase FIRST_OUTPUT_TIMEOUT_MS or use stderr for liveness');
        }
      } else {
        console.log('  ❌ Zero output');
      }

      worker.cleanup();
      return;
    }
  }

  console.log(`\n  ❌ Timeout after 6 minutes — still no .done`);
  const outSize = existsSync(worker.outputPath) ? statSync(worker.outputPath).size : 0;
  const errSize = existsSync(worker.stderrPath) ? statSync(worker.stderrPath).size : 0;
  console.log(`  Final: stdout=${outSize}b stderr=${errSize}b`);
  worker.kill();
  worker.cleanup();
}

main().catch(console.error);
