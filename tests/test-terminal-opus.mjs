// test-terminal-opus.mjs — Test terminal worker with opus model and large prompt
// Matches the actual pipeline conditions
import { TerminalWorker, TerminalWorkerManager } from '../lib/terminal-workers.mjs';
import { existsSync, readFileSync } from 'fs';

const CWD = process.env.TEST_PROJECT_ROOT || 'C:\\path\\to\\target-project';

// ~13KB prompt matching pipeline size
const PROMPT = `You are a software planning assistant. Analyze this task and produce a plan.

## Task: Create a health check tool
Create a tool that checks if services are running.

## Codebase Context
### Directory Structure
${'./src/file-' + Math.random().toString(36).slice(2) + '.js\n'.repeat(50)}

### Key Information
- Node.js project using ES modules
- Uses MCP SDK for tool registration
- Has services/ directory for core services

${'// This is padding context to simulate a real pipeline prompt with codebase context and task details that would normally be much larger\n'.repeat(60)}

## Instructions
Respond with EXACTLY:

PLAN_START
1. Read existing source files
2. Create the health check implementation
3. Wire into server.js
4. Add tests
PLAN_END

<execution_prompt>
Create a health check tool in tools/health.js
</execution_prompt>

OVERALL_SCORE: 9
`;

console.log(`Prompt: ${PROMPT.length} chars (~${(PROMPT.length/1024).toFixed(1)}KB)`);
console.log(`Model: opus (matching pipeline config)`);
console.log(`CWD: ${CWD}\n`);

const mgr = new TerminalWorkerManager();
mgr.initialize();

async function main() {
  console.log('═══ TEST: Single opus worker, ~13KB prompt ═══');
  const worker = new TerminalWorker();
  const start = Date.now();
  const el = () => ((Date.now() - start) / 1000).toFixed(1);

  try {
    console.log(`  Spawning worker ${worker.id}...`);
    await worker.spawn(PROMPT, {
      workerType: 'cc',
      model: 'opus',
      cwd: CWD,
      permissionMode: 'bypassPermissions',
      visible: false,
      taskId: 'opus-test',
      role: 'planner',
    });
    console.log(`  PID=${worker.pid}`);

    // Poll for output
    const pollInterval = setInterval(() => {
      try {
        const outSize = existsSync(worker.outputPath) ? readFileSync(worker.outputPath).length : 0;
        const errSize = existsSync(worker.stderrPath) ? readFileSync(worker.stderrPath).length : 0;
        console.log(`  +${el()}s stdout=${outSize}b stderr=${errSize}b done=${existsSync(worker.donePath)}`);
      } catch {}
    }, 5000);

    const result = await worker.waitForDone(180000); // 3 min timeout for opus
    clearInterval(pollInterval);

    const output = (result.output || '').trim();
    const hasContent = output.length > 10;

    console.log(`\n  +${el()}s DONE exit=${result.exitCode} timedOut=${result.timedOut || 'no'}`);
    console.log(`  stdout=${output.length}b stderr=${(result.stderr || '').length}b`);

    if (hasContent) {
      console.log(`  ✅ Got output!`);
      console.log(`  Preview (first 300 chars):`);
      console.log(`  ${output.substring(0, 300)}`);

      // Check for expected patterns
      const hasPlan = output.includes('PLAN_START') || output.includes('Step');
      const hasScore = /SCORE.*\d/i.test(output) || /\d\/10/.test(output);
      const hasExecPrompt = output.includes('execution_prompt') || output.includes('<execution_prompt>');
      console.log(`\n  Plan markers: ${hasPlan ? '✅' : '❌'}`);
      console.log(`  Score pattern: ${hasScore ? '✅' : '❌'}`);
      console.log(`  Execution prompt: ${hasExecPrompt ? '✅' : '❌'}`);
    } else {
      console.log(`  ❌ EMPTY OUTPUT`);
      if (result.stderr) console.log(`  stderr: ${result.stderr.substring(0, 300)}`);
    }

    worker.cleanup();
  } catch (err) {
    console.log(`  ❌ ERROR: ${err.message}`);
    try { worker.cleanup(); } catch {}
  }
}

main().catch(console.error);
