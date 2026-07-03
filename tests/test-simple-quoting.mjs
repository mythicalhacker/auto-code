// Simple test - does node even run?
import { spawn } from 'child_process';

const NODE = 'C:\\Program Files\\nodejs\\node.exe';

console.log('Test starting...');

// Test 1: The pattern used by invokeCodexHeadless
const shellCmd1 = `"${NODE}" "--version"`;
console.log('Test 1 shellCmd:', shellCmd1);

const p1 = spawn('cmd.exe', ['/c', shellCmd1], {
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});

let out1 = '', err1 = '';
p1.stdout.on('data', d => { out1 += d; });
p1.stderr.on('data', d => { err1 += d; });

p1.on('exit', (code) => {
  console.log('Test 1 exit:', code);
  console.log('Test 1 stdout:', out1.trim());
  console.log('Test 1 stderr:', err1.trim());
  console.log('Test 1 result:', code === 0 ? 'SUCCESS' : 'FAILED');
  
  // Test 2: Unquoted args
  const shellCmd2 = `"${NODE}" --version`;
  console.log('\nTest 2 shellCmd:', shellCmd2);
  
  const p2 = spawn('cmd.exe', ['/c', shellCmd2], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  
  let out2 = '', err2 = '';
  p2.stdout.on('data', d => { out2 += d; });
  p2.stderr.on('data', d => { err2 += d; });
  
  p2.on('exit', (code2) => {
    console.log('Test 2 exit:', code2);
    console.log('Test 2 stdout:', out2.trim());
    console.log('Test 2 stderr:', err2.trim());
    console.log('Test 2 result:', code2 === 0 ? 'SUCCESS' : 'FAILED');
    
    // Test 3: Extra wrapping quotes
    const shellCmd3 = `""${NODE}" "--version""`;
    console.log('\nTest 3 shellCmd:', shellCmd3);
    
    const p3 = spawn('cmd.exe', ['/c', shellCmd3], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    
    let out3 = '', err3 = '';
    p3.stdout.on('data', d => { out3 += d; });
    p3.stderr.on('data', d => { err3 += d; });
    
    p3.on('exit', (code3) => {
      console.log('Test 3 exit:', code3);
      console.log('Test 3 stdout:', out3.trim());
      console.log('Test 3 stderr:', err3.trim());
      console.log('Test 3 result:', code3 === 0 ? 'SUCCESS' : 'FAILED');
    });
  });
});
