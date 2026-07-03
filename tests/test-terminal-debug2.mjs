// test-terminal-debug2.mjs — Check if invoke.cmd is written correctly
// and if .done file creation works
import { TerminalWorker, TerminalWorkerManager } from '../lib/terminal-workers.mjs';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

const CWD = process.env.TEST_PROJECT_ROOT || 'C:\\path\\to\\target-project';
const PROMPT = 'What is 2+2? Reply with just the number.';

const mgr = new TerminalWorkerManager();
mgr.initialize();

async function main() {
  const worker = new TerminalWorker();
  console.log(`Worker dir: ${worker.dir}`);

  await worker.spawn(PROMPT, {
    workerType: 'cc',
    model: 'opus',
    cwd: CWD,
    permissionMode: 'bypassPermissions',
    visible: false,
    taskId: 'dbg2',
    role: 'test',
  });
  console.log(`PID: ${worker.pid}\n`);

  // Read invoke.cmd FULLY — show every byte
  const invokePath = join(worker.dir, 'invoke.cmd');
  const invokeContent = readFileSync(invokePath, 'utf-8');
  console.log(`invoke.cmd (${invokeContent.length} bytes):`);
  console.log('---BEGIN---');
  console.log(invokeContent);
  console.log('---END---');
  console.log('');

  // Read cli.cmd
  const cliPath = join(worker.dir, 'cli.cmd');
  const cliContent = readFileSync(cliPath, 'utf-8');
  console.log(`cli.cmd (${cliContent.length} bytes):`);
  console.log('---BEGIN---');
  console.log(cliContent);
  console.log('---END---');
  console.log('');

  // Show the expected arg mapping
  console.log('worker-wrapper.cmd expects:');
  console.log(`  %1 = cwd`);
  console.log(`  %2 = cli.cmd (the actual command)`);
  console.log(`  %3 = prompt.txt (stdin)`);
  console.log(`  %4 = output.txt (stdout)`);
  console.log(`  %5 = stderr.txt (stderr)`);
  console.log(`  %6 = status.json`);
  console.log(`  %7 = .done`);
  console.log(`  %8 = title`);
  console.log('');

  // Wait for result (shorter timeout)
  console.log('Waiting up to 45s for .done...');
  const start = Date.now();
  for (let i = 0; i < 45; i++) {
    await new Promise(r => setTimeout(r, 1000));
    if (existsSync(worker.donePath)) {
      const el = ((Date.now() - start) / 1000).toFixed(1);
      console.log(`\n.done appeared at +${el}s!`);
      const output = readFileSync(worker.outputPath, 'utf-8');
      const status = readFileSync(worker.statusPath, 'utf-8');
      console.log(`output.txt: "${output.trim()}"`);
      console.log(`status.json: ${status.trim()}`);
      worker.cleanup();
      return;
    }

    // Check if process is still running
    if (i === 15 || i === 30) {
      const outSz = existsSync(worker.outputPath) ? readFileSync(worker.outputPath).length : 0;
      const statusContent = existsSync(worker.statusPath) ? readFileSync(worker.statusPath, 'utf-8') : '';
      console.log(`  +${i}s output=${outSz}b status=${statusContent.trim()} done=${existsSync(worker.donePath)}`);
    }
  }

  console.log('\n.done never appeared. Checking files:');
  const output = existsSync(worker.outputPath) ? readFileSync(worker.outputPath, 'utf-8') : 'N/A';
  const status = existsSync(worker.statusPath) ? readFileSync(worker.statusPath, 'utf-8') : 'N/A';
  console.log(`  output.txt: "${output.trim()}"`);
  console.log(`  status.json: ${status.trim()}`);
  console.log(`  .done exists: ${existsSync(worker.donePath)}`);

  worker.kill();
  worker.cleanup();
}

main().catch(console.error);
