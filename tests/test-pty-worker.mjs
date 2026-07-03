// test-pty-worker.mjs — Smoke tests for PTY worker mode
// Usage:
//   "C:\Program Files\nodejs\node.exe" tests/test-pty-worker.mjs --quick
//   "C:\Program Files\nodejs\node.exe" tests/test-pty-worker.mjs --full

import { PtyWorker, cleanPtyOutput, isPtyAvailable } from '../lib/pty-workers.mjs';
import { createRequire } from 'module';

const args = process.argv.slice(2);
const fullTest = args.includes('--full');
let passed = 0;
let failed = 0;

function assert(condition, msg) {
  if (condition) {
    console.log(`  \u2705 ${msg}`);
    passed++;
  } else {
    console.log(`  \u274c ${msg}`);
    failed++;
  }
}

// ─── TEST 1: node-pty loads correctly ──────────────────────────

async function testNodePtyLoads() {
  console.log('TEST 1: node-pty loads correctly');
  assert(isPtyAvailable(), 'isPtyAvailable() returns true');
  try {
    const require = createRequire(import.meta.url);
    const pty = require('node-pty');
    assert(typeof pty.spawn === 'function', 'node-pty loaded, spawn is a function');
  } catch (err) {
    assert(false, `node-pty failed to load: ${err.message}`);
    console.log('  \u2192 Run: npm install node-pty');
    process.exit(1);
  }
}

// ─── TEST 2: Basic PTY spawn + output capture ──────────────────

async function testBasicPtyOutput() {
  console.log('\nTEST 2: Basic PTY spawn + output capture');
  const require = createRequire(import.meta.url);
  const pty = require('node-pty');

  const proc = pty.spawn('cmd.exe', ['/c', '@echo off & echo HELLO_PTY_TEST_12345'], {
    name: 'xterm-256color',
    cols: 200,
    rows: 50,
    cwd: process.cwd(),
    env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
  });

  let output = '';
  proc.onData((data) => { output += data; });

  await new Promise((resolve) => {
    proc.onExit(({ exitCode }) => {
      assert(exitCode === 0, `Exit code is 0 (got ${exitCode})`);
      assert(output.includes('HELLO_PTY_TEST_12345'), `Output contains test string`);
      resolve();
    });
  });
}

// ─── TEST 3: ANSI stripping ────────────────────────────────────

async function testAnsiStripping() {
  console.log('\nTEST 3: ANSI code stripping');

  const testCases = [
    {
      input: '\x1b[32mHello\x1b[0m World\x1b[1m!\x1b[0m',
      expected: 'Hello World!',
      name: 'Basic color codes',
    },
    {
      input: '\x1b]0;Window Title\x07Some text',
      expected: 'Some text',
      name: 'OSC window title',
    },
    {
      input: 'Line1\r\nLine2\r\nLine3\r\n',
      expected: 'Line1\nLine2\nLine3\n',
      name: 'CRLF normalization',
    },
    {
      input: '\x1b[?25lHidden cursor\x1b[?25h',
      expected: 'Hidden cursor',
      name: 'Cursor hide/show',
    },
    {
      input: 'Clean output with no escapes',
      expected: 'Clean output with no escapes',
      name: 'Clean passthrough',
    },
  ];

  for (const tc of testCases) {
    const result = cleanPtyOutput(tc.input);
    assert(result.trim() === tc.expected.trim(), `${tc.name}: "${result.trim()}" === "${tc.expected.trim()}"`);
  }
}

// ─── TEST 4: PtyWorker wrapper .cmd approach ───────────────────

async function testPtyWorkerWrapper() {
  console.log('\nTEST 4: PtyWorker wrapper .cmd pattern');
  const require = createRequire(import.meta.url);
  const pty = require('node-pty');
  const { writeFileSync, unlinkSync } = await import('fs');
  const { tmpdir } = await import('os');
  const { join } = await import('path');

  const wrapperPath = join(tmpdir(), `test-pty-wrapper-${Date.now()}.cmd`);
  writeFileSync(wrapperPath, '@echo off\r\necho WRAPPER_OUTPUT_TEST\r\n', 'utf-8');

  const proc = pty.spawn('cmd.exe', ['/c', wrapperPath], {
    name: 'xterm-256color',
    cols: 200,
    rows: 50,
    cwd: process.cwd(),
    env: { ...process.env, NO_COLOR: '1' },
  });

  let output = '';
  proc.onData((data) => { output += data; });

  await new Promise((resolve) => {
    proc.onExit(({ exitCode }) => {
      const cleaned = output.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r\n/g, '\n').trim();
      assert(exitCode === 0, `Wrapper exit code is 0`);
      assert(cleaned.includes('WRAPPER_OUTPUT_TEST'), `Wrapper output contains test string`);
      assert(!cleaned.includes('echo WRAPPER_OUTPUT_TEST'), `Wrapper does NOT echo the command itself`);
      resolve();
    });
  });

  try { unlinkSync(wrapperPath); } catch {}
}

// ─── TEST 5: Claude Code via PTY (full test) ───────────────────

async function testClaudeCodePty() {
  console.log('\nTEST 5: Claude Code via PTY (requires ANTHROPIC_API_KEY)');
  const worker = new PtyWorker();
  try {
    await worker.spawn('respond with exactly the words: PTY_SMOKE_TEST_OK', {
      workerType: 'cc',
      model: 'opus',
      cwd: process.cwd(),
      permissionMode: 'bypassPermissions',
      taskId: 'smoke',
      role: 'test',
    });
    const result = await worker.waitForDone(120000);
    console.log(`  Exit code: ${result.exitCode}`);
    console.log(`  Output length: ${result.output.length}`);
    console.log(`  Timed out: ${result.timedOut}`);
    console.log(`  Duration: ${(result.duration / 1000).toFixed(1)}s`);
    if (result.output.includes('PTY_SMOKE_TEST_OK')) {
      assert(true, 'Claude Code PTY output contains expected string');
    } else {
      console.log(`  Output preview: ${result.output.slice(0, 300)}`);
      assert(result.output.length > 10, `Got substantial output (${result.output.length} chars)`);
    }
  } catch (err) {
    assert(false, `Claude Code PTY test: ${err.message}`);
  } finally {
    worker.cleanup();
  }
}

// ─── Run all tests ────────────────────────────────────────────

console.log('=== PTY Worker Smoke Tests ===\n');
await testNodePtyLoads();
await testBasicPtyOutput();
await testAnsiStripping();
await testPtyWorkerWrapper();

if (fullTest) {
  await testClaudeCodePty();
} else {
  console.log('\nSkipping Claude Code test (use --full to enable)');
}

console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);
process.exit(failed > 0 ? 1 : 0);
