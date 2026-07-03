#!/usr/bin/env node
// Integration test for terminal worker spawning (ASCII-only output)
// Usage: node tests/test-terminal-worker.mjs

import { spawnSync, execSync } from 'child_process';
import { existsSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'fs';
import { join, dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { TerminalWorker, TerminalWorkerManager } from '../lib/terminal-workers.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WRAPPER_PATH = join(__dirname, '..', 'lib', 'worker-wrapper.cmd');
const CLAUDE_PATH = process.env.CLAUDE_CLI || `${process.env.USERPROFILE}\\.local\\bin\\claude.exe`;
const IPC_ROOT = 'C:\\tmp\\ipc';

function log(line = '') {
  console.log(line);
}

function header(title) {
  log('---');
  log(title);
}

function isPidAlive(pid) {
  if (!pid || typeof pid !== 'number') return false;
  try {
    const out = execSync(`tasklist /FI "PID eq ${pid}" /NH`, {
      encoding: 'utf-8',
      timeout: 5000,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return out.includes(String(pid));
  } catch {
    return false;
  }
}

function isUnderDir(targetPath, dir) {
  const target = resolve(targetPath);
  const base = resolve(dir);
  return target.startsWith(base + '\\');
}

function record(results, name, status, note) {
  results.push({ name, status, note });
}

function preflightOrAbort() {
  const failures = [];

  if (!existsSync(WRAPPER_PATH)) {
    failures.push(`wrapper missing at ${WRAPPER_PATH}`);
  }

  if (!existsSync(CLAUDE_PATH)) {
    failures.push(`claude.exe missing at ${CLAUDE_PATH}`);
  }

  try {
    mkdirSync(IPC_ROOT, { recursive: true });
    const tmp = join(IPC_ROOT, `_ipc_write_test_${Date.now()}.txt`);
    writeFileSync(tmp, 'ok', 'utf-8');
    rmSync(tmp, { force: true });
  } catch (err) {
    failures.push(`IPC root not writable at ${IPC_ROOT}: ${err && err.message ? err.message : String(err)}`);
  }

  try {
    const ps = spawnSync('powershell', ['-NoProfile', '-Command', 'echo ok'], {
      encoding: 'utf-8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (ps.status !== 0) {
      failures.push(`powershell failed with exit ${ps.status}`);
    }
  } catch (err) {
    failures.push(`powershell spawn failed: ${err && err.message ? err.message : String(err)}`);
  }

  if (failures.length > 0) {
    for (const f of failures) {
      console.error(`[FAIL] preflight: ${f}`);
    }
    console.error('ABORT: pre-flight failed');
    process.exit(1);
  }
}

async function main() {
  log('=== Terminal Worker Integration Test ===');
  const results = [];

  header('Test 0: Pre-flight checks');
  preflightOrAbort();
  log('[OK] preflight');

  header('Test 1: Manager initialization');
  try {
    const mgr = new TerminalWorkerManager();
    mgr.initialize();
    if (!existsSync(IPC_ROOT)) {
      throw new Error('IPC root missing after initialize');
    }
    log('[OK] manager-init');
    record(results, 'manager-init', 'OK');
  } catch (err) {
    log(`[FAIL] manager-init - ${err && err.message ? err.message : String(err)}`);
    record(results, 'manager-init', 'FAIL', err && err.message ? err.message : String(err));
  }

  header('Test 2: IPC chain (no tokens)');
  {
    const worker = new TerminalWorker();
    try {
      if (!existsSync(worker.dir)) {
        throw new Error('worker dir does not exist');
      }
      const paths = [
        worker.promptPath,
        worker.outputPath,
        worker.stderrPath,
        worker.statusPath,
        worker.donePath,
      ];
      for (const p of paths) {
        if (!isUnderDir(p, worker.dir)) {
          throw new Error(`path not under worker dir: ${p}`);
        }
      }

      writeFileSync(worker.promptPath, 'CHAIN_TEST_PROMPT', 'utf-8');
      const cliCmd = 'cmd.exe /c echo CHAIN_TEST_OK';

      const workingDir = worker.dir;
      const invokeTestPath = join(worker.dir, 'invoke-test.cmd');
      const invokeLine = [
        '@echo off',
        `call "${WRAPPER_PATH}" "${workingDir}" "${cliCmd}" "${worker.promptPath}" ` +
          `"${worker.outputPath}" "${worker.stderrPath}" "${worker.statusPath}" "${worker.donePath}"`,
        '',
      ].join('\r\n');
      writeFileSync(invokeTestPath, invokeLine, 'utf-8');

      const cmd = spawnSync('cmd.exe', ['/c', invokeTestPath], {
        encoding: 'utf-8',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      if (cmd.status !== 0) {
        const detail = (cmd.stderr || cmd.stdout || '').trim();
        throw new Error(`wrapper exit ${cmd.status}${detail ? `: ${detail}` : ''}`);
      }

      if (!existsSync(worker.outputPath)) {
        throw new Error('output.txt not created');
      }
      if (!existsSync(worker.statusPath)) {
        throw new Error('status.json not created');
      }
      if (!existsSync(worker.donePath)) {
        throw new Error('.done not created');
      }

      const output = readFileSync(worker.outputPath, 'utf-8');
      if (!output.includes('CHAIN_TEST_OK')) {
        throw new Error('output missing CHAIN_TEST_OK');
      }

      const status = JSON.parse(readFileSync(worker.statusPath, 'utf-8'));
      if (typeof status.exitCode !== 'number') {
        throw new Error('status.json missing exitCode');
      }

      log('[OK] ipc-chain');
      record(results, 'ipc-chain', 'OK');
    } catch (err) {
      log(`[FAIL] ipc-chain - ${err && err.message ? err.message : String(err)}`);
      record(results, 'ipc-chain', 'FAIL', err && err.message ? err.message : String(err));
    } finally {
      try { worker.cleanup(); } catch {}
    }
  }

  header('Test 3: Spawn Claude Code worker (visible)');
  {
    const worker = new TerminalWorker();
    try {
      await worker.spawn('Respond with exactly one word: hello', {
        workerType: 'cc',
        model: 'opus',
        cwd: process.cwd(),
        permissionMode: 'bypassPermissions',
        visible: true,
      });

      if (!Number.isInteger(worker.pid) || worker.pid <= 0) {
        throw new Error(`invalid PID: ${worker.pid}`);
      }
      if (!worker.startedAt || worker.startedAt <= 0) {
        throw new Error('startedAt not set');
      }
      if (!existsSync(worker.statusPath)) {
        throw new Error('status.json missing after spawn');
      }

      const initialStatus = JSON.parse(readFileSync(worker.statusPath, 'utf-8'));
      if (initialStatus.pid !== worker.pid || initialStatus.status !== 'running') {
        throw new Error('initial status.json missing pid or running status');
      }

      log('Waiting for completion...');
      const result = await worker.waitForDone(120000);

      if (!existsSync(worker.donePath)) {
        throw new Error('.done missing after completion');
      }
      if (!existsSync(worker.outputPath)) {
        throw new Error('output.txt missing after completion');
      }
      if (!existsSync(worker.statusPath)) {
        throw new Error('status.json missing after completion');
      }

      const finalStatus = JSON.parse(readFileSync(worker.statusPath, 'utf-8'));
      if (typeof finalStatus.exitCode !== 'number') {
        throw new Error('final status.json missing exitCode');
      }

      if (result.timedOut !== null) {
        throw new Error(`timed out: ${result.timedOut}`);
      }
      if (result.duration <= 0) {
        throw new Error('duration not positive');
      }
      if (result.exitCode !== 0 && (result.output || '').length === 0) {
        throw new Error(`exitCode ${result.exitCode} with empty output`);
      }
      if ((result.output || '').length === 0) {
        throw new Error('empty output');
      }

      const preview = (result.output || '').slice(0, 200).replace(/\s+/g, ' ').trim();
      log(`Output preview: ${preview}`);
      log('[OK] spawn-cc');
      record(results, 'spawn-cc', 'OK');
    } catch (err) {
      log(`[FAIL] spawn-cc - ${err && err.message ? err.message : String(err)}`);
      record(results, 'spawn-cc', 'FAIL', err && err.message ? err.message : String(err));
    } finally {
      try { worker.kill(); } catch {}
      try { worker.cleanup(); } catch {}
    }
  }

  header('Test 4: Kill a running worker');
  {
    const worker = new TerminalWorker();
    try {
      await worker.spawn('Write a detailed 5000-word essay about the complete history of mathematics from ancient Babylon to modern day. Include every major mathematician.', {
        workerType: 'cc',
        model: 'opus',
        cwd: process.cwd(),
        permissionMode: 'bypassPermissions',
        visible: true,
      });

      if (!Number.isInteger(worker.pid) || worker.pid <= 0) {
        throw new Error(`invalid PID: ${worker.pid}`);
      }

      if (!isPidAlive(worker.pid)) {
        log('[SKIP] kill-worker - PID not alive after spawn');
        record(results, 'kill-worker', 'SKIP', 'PID not alive after spawn');
      } else {
        await new Promise(r => setTimeout(r, 10000));
        if (!isPidAlive(worker.pid)) {
          log('[SKIP] kill-worker - PID ended before kill');
          record(results, 'kill-worker', 'SKIP', 'PID ended before kill');
        } else {
          worker.kill();
          await new Promise(r => setTimeout(r, 2000));
          if (isPidAlive(worker.pid)) {
            throw new Error('PID still alive after kill');
          }

          if (!existsSync(worker.donePath)) {
            throw new Error('.done missing after kill');
          }
          if (!existsSync(worker.statusPath)) {
            throw new Error('status.json missing after kill');
          }

          const status = JSON.parse(readFileSync(worker.statusPath, 'utf-8'));
          if (!(status.killed === true || status.exitCode === -1)) {
            throw new Error('status.json does not indicate killed');
          }

          log('[OK] kill-worker');
          record(results, 'kill-worker', 'OK');
        }
      }
    } catch (err) {
      log(`[FAIL] kill-worker - ${err && err.message ? err.message : String(err)}`);
      record(results, 'kill-worker', 'FAIL', err && err.message ? err.message : String(err));
    } finally {
      try { worker.cleanup(); } catch {}
    }
  }

  header('Test 5: Handle contract shape');
  {
    const worker = new TerminalWorker();
    try {
      if (typeof worker.id !== 'string' || !/^w-\d+-[a-z0-9]+$/.test(worker.id)) {
        throw new Error('invalid worker.id');
      }
      if (typeof worker.dir !== 'string' || !worker.dir.startsWith(IPC_ROOT + '\\')) {
        throw new Error('invalid worker.dir');
      }
      const props = ['promptPath', 'outputPath', 'stderrPath', 'statusPath', 'donePath'];
      for (const p of props) {
        if (typeof worker[p] !== 'string') {
          throw new Error(`invalid ${p}`);
        }
      }
      if (worker.pid !== null) {
        throw new Error('pid should be null before spawn');
      }
      if (worker.startedAt !== null) {
        throw new Error('startedAt should be null before spawn');
      }
      if (typeof worker.spawn !== 'function' || typeof worker.waitForDone !== 'function' ||
          typeof worker.kill !== 'function' || typeof worker.cleanup !== 'function') {
        throw new Error('missing required methods');
      }

      log('[OK] handle-contract');
      record(results, 'handle-contract', 'OK');
    } catch (err) {
      log(`[FAIL] handle-contract - ${err && err.message ? err.message : String(err)}`);
      record(results, 'handle-contract', 'FAIL', err && err.message ? err.message : String(err));
    } finally {
      try { worker.cleanup(); } catch {}
    }
  }

  log('');
  log('=== RESULTS ===');
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  for (const r of results) {
    if (r.status === 'OK') passed++;
    else if (r.status === 'FAIL') failed++;
    else if (r.status === 'SKIP') skipped++;
    const note = r.note ? ` - ${r.note}` : '';
    log(`  [${r.status}] ${r.name}${note}`);
  }
  log(`${passed} passed, ${failed} failed, ${skipped} skipped`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(err => {
  console.error(`[FAIL] unexpected error: ${err && err.message ? err.message : String(err)}`);
  process.exit(1);
});
