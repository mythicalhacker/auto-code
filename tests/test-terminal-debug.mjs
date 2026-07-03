// test-terminal-debug.mjs — Debug terminal worker lifecycle
// Runs one worker and inspects all IPC files before/after
import { TerminalWorker, TerminalWorkerManager } from '../lib/terminal-workers.mjs';
import { existsSync, readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';

const CWD = process.env.TEST_PROJECT_ROOT || 'C:\\path\\to\\target-project';
const PROMPT = 'What is 2+2? Reply with just the number and nothing else.';

const mgr = new TerminalWorkerManager();
mgr.initialize();

async function main() {
  const worker = new TerminalWorker();
  const start = Date.now();
  const el = () => ((Date.now() - start) / 1000).toFixed(1);

  console.log(`Worker ID: ${worker.id}`);
  console.log(`IPC dir: ${worker.dir}`);
  console.log(`Prompt: ${PROMPT.length} chars`);
  console.log('');

  await worker.spawn(PROMPT, {
    workerType: 'cc',
    model: 'opus',
    cwd: CWD,
    permissionMode: 'bypassPermissions',
    visible: false,
    taskId: 'debug',
    role: 'test',
  });
  console.log(`PID: ${worker.pid}`);

  // Poll and inspect IPC files every 2s
  for (let i = 0; i < 30; i++) {
    await new Promise(r => setTimeout(r, 2000));

    const files = {};
    try {
      const entries = readdirSync(worker.dir);
      for (const f of entries) {
        const fp = join(worker.dir, f);
        const sz = statSync(fp).size;
        files[f] = sz;
      }
    } catch (e) {
      console.log(`  +${el()}s IPC dir gone: ${e.message}`);
      break;
    }

    const outSize = files['output.txt'] || 0;
    const errSize = files['stderr.txt'] || 0;
    const done = files['.done'] !== undefined;
    const statusSize = files['status.json'] || 0;

    console.log(`  +${el()}s files: ${JSON.stringify(files)}`);

    if (done) {
      console.log(`  +${el()}s .done EXISTS — process completed!`);

      // Read all files
      const output = existsSync(worker.outputPath) ? readFileSync(worker.outputPath, 'utf-8') : '';
      const stderr = existsSync(worker.stderrPath) ? readFileSync(worker.stderrPath, 'utf-8') : '';
      const status = existsSync(worker.statusPath) ? readFileSync(worker.statusPath, 'utf-8') : '';
      const cliCmd = existsSync(join(worker.dir, 'cli.cmd')) ? readFileSync(join(worker.dir, 'cli.cmd'), 'utf-8') : '';
      const invokeCmd = existsSync(join(worker.dir, 'invoke.cmd')) ? readFileSync(join(worker.dir, 'invoke.cmd'), 'utf-8') : '';

      console.log(`\n  cli.cmd:\n    ${cliCmd.trim()}`);
      console.log(`\n  invoke.cmd:\n    ${invokeCmd.replace(/\r?\n/g, '\n    ').trim()}`);
      console.log(`\n  output.txt (${output.length}b):\n    "${output.trim().substring(0, 200)}"`);
      console.log(`\n  stderr.txt (${stderr.length}b):\n    "${stderr.trim().substring(0, 200)}"`);
      console.log(`\n  status.json:\n    ${status.trim()}`);

      worker.cleanup();
      console.log(`\n  ✅ Test complete — exit in ${el()}s`);
      return;
    }

    // Also check if output has content
    if (outSize > 0 && i === 2) {
      const output = readFileSync(worker.outputPath, 'utf-8');
      console.log(`  Output preview: "${output.trim().substring(0, 100)}"`);
    }
  }

  console.log(`\n  ❌ Timeout — .done never appeared after 60s`);

  // Inspect files anyway
  try {
    const entries = readdirSync(worker.dir);
    console.log(`  Files in IPC dir: ${entries.join(', ')}`);
    for (const f of entries) {
      const fp = join(worker.dir, f);
      const content = readFileSync(fp, 'utf-8');
      console.log(`\n  ${f} (${content.length}b):`);
      console.log(`    "${content.trim().substring(0, 300)}"`);
    }
  } catch (e) {
    console.log(`  Cannot read IPC dir: ${e.message}`);
  }

  worker.kill();
  worker.cleanup();
}

main().catch(console.error);
