// test-quoting.cjs - CommonJS version
const { spawn } = require('child_process');

const NODE = 'C:\\Program Files\\nodejs\\node.exe';

console.log('=== CMD.EXE QUOTING TEST ===');
console.log('NODE path:', NODE);

function runTest(label, shellCmd, extraArgs) {
  return new Promise((resolve) => {
    console.log(`\n--- ${label} ---`);
    console.log(`  shellCmd: ${shellCmd}`);
    
    const args = extraArgs || ['/c', shellCmd];
    const proc = spawn('cmd.exe', args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    
    let stdout = '', stderr = '';
    proc.stdout.on('data', d => { stdout += d; });
    proc.stderr.on('data', d => { stderr += d; });
    proc.on('exit', (code) => {
      console.log(`  exit: ${code} | stdout: "${stdout.trim()}" | stderr: "${stderr.trim().slice(0,200)}"`);
      console.log(`  ${code === 0 ? 'SUCCESS ✅' : 'FAILED ❌'}`);
      resolve(code);
    });
  });
}

async function main() {
  // Pattern 1: Current code pattern - quoted exe + quoted args
  await runTest('Pattern 1: "exe" "args" (current code)', 
    `"${NODE}" "--version"`);

  // Pattern 2: quoted exe, unquoted args  
  await runTest('Pattern 2: "exe" args (unquoted args)',
    `"${NODE}" --version`);

  // Pattern 3: Extra outer quotes
  await runTest('Pattern 3: ""exe" "args"" (extra wrapping)',
    `""${NODE}" "--version""` );

  // Pattern 4: /S flag
  await runTest('Pattern 4: /S /c "exe" "args"',
    `"${NODE}" "--version"`, ['/S', '/c', `"${NODE}" "--version"`]);

  // Pattern 5: Simulate the ACTUAL codex command
  const CODEX_JS = process.env.CODEX_JS || `${process.env.APPDATA}\\npm\\node_modules\\@openai\\codex\\bin\\codex.js`;
  const args = [CODEX_JS, 'exec', '-'];
  const argStr = args.map(a => `"${a}"`).join(' ');
  await runTest('Pattern 5: Simulated codex (quoted exe + multiple quoted args)',
    `"${NODE}" ${argStr} --help`);

  // Pattern 6: The same but with redirect
  const fs = require('fs');
  const path = require('path');
  const os = require('os');
  const tmpFile = path.join(os.tmpdir(), 'test-prompt-' + Date.now() + '.txt');
  fs.writeFileSync(tmpFile, 'test', 'utf-8');
  
  await runTest('Pattern 6: With < redirect (full codex simulation)',
    `"${NODE}" ${argStr} < "${tmpFile}"`);
  
  try { fs.unlinkSync(tmpFile); } catch {}
  
  console.log('\n=== DONE ===');
}

main().catch(console.error);
