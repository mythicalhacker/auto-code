// test-cmd-quoting.mjs — Test cmd.exe /c quoting behavior with paths containing spaces
// This verifies the root cause hypothesis for Codex review failures

import { spawn } from 'child_process';

function runTest(label, shellCmd) {
  return new Promise((resolve) => {
    console.log(`\n=== ${label} ===`);
    console.log(`shellCmd: ${shellCmd}`);
    console.log(`spawn('cmd.exe', ['/c', shellCmd])`);
    
    const proc = spawn('cmd.exe', ['/c', shellCmd], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', d => stdout += d);
    proc.stderr.on('data', d => stderr += d);
    proc.on('exit', (code) => {
      console.log(`  exit code: ${code}`);
      if (stdout.trim()) console.log(`  stdout: ${stdout.trim()}`);
      if (stderr.trim()) console.log(`  stderr: ${stderr.trim()}`);
      console.log(`  result: ${code === 0 ? 'SUCCESS ✅' : 'FAILED ❌'}`);
      resolve(code);
    });
    proc.on('error', (err) => {
      console.log(`  spawn error: ${err.message}`);
      resolve(-1);
    });
  });
}

const NODE = 'C:\\Program Files\\nodejs\\node.exe';

console.log('Testing cmd.exe /c quoting behavior with spaces in paths\n');
console.log('NODE path:', NODE);
console.log('Contains space:', NODE.includes(' '));

// Test 1: The EXACT pattern used by invokeCodexHeadless / invokeClaudeHeadless
// shellCmd = `"${NODE}" ${argsStr} < "${promptFile}"`
// This puts the first arg in double quotes, making cmd.exe apply its special rule
const test1 = `"${NODE}" "--version"`;
await runTest('Test 1: Double-quoted exe + double-quoted args (current code pattern)', test1);

// Test 2: Same but with < redirect (closer to actual usage)
const test2 = `"${NODE}" "-e" "console.log('OK')" < "NUL"`;
await runTest('Test 2: Same pattern with < redirect', test2);

// Test 3: What if we DON'T quote the individual args?
const test3 = `"${NODE}" --version`;
await runTest('Test 3: Double-quoted exe, unquoted args', test3);

// Test 4: The cmd.exe /S /C trick - forces cmd.exe to strip only outer quotes
const test4 = `"${NODE}" --version`;
await runTest('Test 4: Using /S flag (spawn with ["/S", "/c", ...])', test4);
// Actually test /S separately:
await new Promise((resolve) => {
  console.log(`\n=== Test 4b: spawn('cmd.exe', ['/S', '/c', shellCmd]) ===`);
  const shellCmd = `"${NODE}" "--version"`;
  console.log(`shellCmd: ${shellCmd}`);
  const proc = spawn('cmd.exe', ['/S', '/c', shellCmd], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stdout = '', stderr = '';
  proc.stdout.on('data', d => stdout += d);
  proc.stderr.on('data', d => stderr += d);
  proc.on('exit', (code) => {
    console.log(`  exit code: ${code}`);
    if (stdout.trim()) console.log(`  stdout: ${stdout.trim()}`);
    if (stderr.trim()) console.log(`  stderr: ${stderr.trim()}`);
    console.log(`  result: ${code === 0 ? 'SUCCESS ✅' : 'FAILED ❌'}`);
    resolve();
  });
});

// Test 5: Escape the whole thing in an EXTRA set of quotes (common workaround)
const test5 = `""${NODE}" "--version""`;
await runTest('Test 5: Extra wrapping quotes (workaround pattern)', test5);

// Test 6: Use a .cmd wrapper file (the terminal-workers approach)
import { writeFileSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
const wrapperPath = join(tmpdir(), `test-wrapper-${Date.now()}.cmd`);
writeFileSync(wrapperPath, `@echo off\r\n"${NODE}" --version\r\n`, 'utf-8');
const test6 = `"${wrapperPath}"`;
await runTest('Test 6: Wrapper .cmd file with @echo off', test6);
try { unlinkSync(wrapperPath); } catch {}

// Test 7: Simulate the EXACT codex command that fails
// From logs: "C:\Program Files\nodejs\node.exe" "C:\...\codex.js" "exec" "-" ... "-C" "C:\...\Auto_Code\..." < "C:\...\prompt.txt"
const CODEX_JS = process.env.CODEX_JS || `${process.env.APPDATA}\\npm\\node_modules\\@openai\\codex\\bin\\codex.js`;
const fakeCwd = 'C:\\Users\\example\\Auto_Code';
const fakePrompt = join(tmpdir(), `test-prompt-${Date.now()}.txt`);
writeFileSync(fakePrompt, 'test prompt', 'utf-8');

const codexArgs = [CODEX_JS, 'exec', '-', '-m', 'gpt-5.2-codex', '--full-auto', '-C', fakeCwd];
const codexArgStr = codexArgs.map(a => `"${a}"`).join(' ');
const test7 = `"${NODE}" ${codexArgStr} < "${fakePrompt}"`;
await runTest('Test 7: Simulated EXACT codex command (should fail)', test7);
try { unlinkSync(fakePrompt); } catch {}

// Test 8: What about using process.execPath (no spaces if node is in a good path)?
console.log(`\n=== Info: process.execPath = ${process.execPath} ===`);

console.log('\n\n========================================');
console.log('SUMMARY');
console.log('========================================');
console.log('The cmd.exe /c quoting rule:');
console.log('When the command string starts with a quote character,');
console.log('cmd.exe strips the FIRST and LAST quote from the entire string.');
console.log('This breaks paths with spaces when individual args are also quoted.');
