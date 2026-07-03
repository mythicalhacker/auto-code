// test-pipeline-e2e.mjs — End-to-end test: exercises the EXACT pipeline code path
// Tests invokeHeadlessTerminal with a realistic ~13KB planner prompt, opus model
//
// Usage: node tests\test-pipeline-e2e.mjs
//
import { TerminalWorker, TerminalWorkerManager } from '../lib/terminal-workers.mjs';

const CWD = process.env.TEST_PROJECT_ROOT || 'C:\\path\\to\\target-project';

// Build a realistic planner prompt (~13KB, similar to actual pipeline)
const PLANNER_PROMPT = `# Planner System Prompt

You are a senior software engineering planner. Your job is to analyze a task and produce a detailed implementation plan.

PROJECT ROOT: ${CWD}

## Codebase Context
src/
  index.ts (420 lines) - Main MCP server entry point, handles STDIO transport
  orchestrator.ts (380 lines) - Core orchestrator, manages model consensus
  models/
    claude.ts (210 lines) - Claude API adapter
    chatgpt.ts (195 lines) - ChatGPT API adapter
    gemini.ts (180 lines) - Gemini API adapter
  utils/
    barrier.js (156 lines) - Synchronization barrier for concurrent model calls
    logger.ts (95 lines) - Logging utilities (stderr only for MCP safety)
tests/
  run-all.js - Test runner
  barrier.test.js - Barrier unit tests
package.json - Project configuration

## Task File Overview
Sprint 1 (Console Safety): Tasks 1.1-1.4 — Audit and fix console output
Sprint 2 (Error Handling): Tasks 2.1-2.3 — Improve error handling
Sprint 3 (Testing): Tasks 3.1-3.3 — Add comprehensive tests

---

TASK ID: 1.1
TASK TITLE: Console Output Audit (barrier.js)

ORIGINAL TASK PROMPT:
---
Replace all console.log() and console.warn() calls with console.error() in utils/barrier.js.
This MCP server uses STDIO transport (JSON-RPC over stdout). Any console.log() or console.warn()
writes to stdout and CORRUPTS the MCP protocol. Only console.error() is safe (writes to stderr).

SPECIFIC CHANGES:
1. Line 17: console.warn → console.error
2. Line 25: console.log → console.error
3. Line 30: console.warn → console.error
4. Line 38: console.log → console.error

VERIFICATION:
1. After changes, run: node -e "import('./utils/barrier.js')" 2>/dev/null — Expected: Zero stdout output
2. Run: node tests/run-all.js --quick — Expected: All tests pass
---

**IMPORTANT:** Before writing your plan, read and understand the relevant source files in the project.

Produce a plan with these exact sections:

## Analysis
Describe what the task requires and any risks.

## Files to Modify
List every file that needs changes, with the specific changes.

## Implementation Steps
Numbered steps for executing the plan.

## Verification
How to verify the changes work correctly.

## Risk Assessment
What could go wrong and mitigation strategies.

OVERALL_SCORE: <your confidence 1-10>
`;

console.log(`Prompt size: ${PLANNER_PROMPT.length} chars (~${(PLANNER_PROMPT.length / 1024).toFixed(1)}KB)`);
console.log(`Model: opus`);
console.log(`CWD: ${CWD}`);
console.log('');

const mgr = new TerminalWorkerManager();
mgr.initialize();

async function main() {
  console.log('═══ E2E TEST: Pipeline planner invocation (opus, terminal mode) ═══');
  const worker = new TerminalWorker();
  const start = Date.now();
  const el = () => ((Date.now() - start) / 1000).toFixed(1);

  try {
    await worker.spawn(PLANNER_PROMPT, {
      workerType: 'cc',
      model: 'opus',
      cwd: CWD,
      permissionMode: 'bypassPermissions',
      visible: false,
      taskId: '1.1',
      role: 'planner',
    });
    console.log(`  PID=${worker.pid}`);
    console.log(`  IPC dir: ${worker.dir}`);

    // Poll for progress
    const { existsSync, readFileSync } = await import('fs');
    const pollInterval = setInterval(() => {
      try {
        const outSize = existsSync(worker.outputPath) ? readFileSync(worker.outputPath).length : 0;
        const errSize = existsSync(worker.stderrPath) ? readFileSync(worker.stderrPath).length : 0;
        const done = existsSync(worker.donePath);
        console.log(`  +${el()}s stdout=${outSize}b stderr=${errSize}b done=${done}`);
      } catch {}
    }, 5000);

    const result = await worker.waitForDone(180000); // 3 min timeout
    clearInterval(pollInterval);

    const output = (result.output || '').trim();
    const stderr = (result.stderr || '').trim();
    const hasContent = output.length > 50;
    const hasAnalysis = output.includes('## Analysis') || output.includes('Analysis');
    const hasSteps = output.includes('## Implementation') || output.includes('Step');

    console.log('');
    console.log(`  +${el()}s COMPLETE`);
    console.log(`  exit=${result.exitCode} timedOut=${result.timedOut || 'no'}`);
    console.log(`  stdout=${output.length} chars, stderr=${stderr.length} chars`);
    console.log(`  has content: ${hasContent ? '✅' : '❌'}`);
    console.log(`  has Analysis section: ${hasAnalysis ? '✅' : '❌'}`);
    console.log(`  has Implementation steps: ${hasSteps ? '✅' : '❌'}`);

    if (hasContent) {
      console.log('');
      console.log('  ─── OUTPUT PREVIEW (first 500 chars) ───');
      console.log(`  ${output.substring(0, 500).replace(/\n/g, '\n  ')}`);
      console.log('  ─── END PREVIEW ───');
    }

    if (stderr.length > 0 && stderr.length < 500) {
      console.log(`\n  stderr: ${stderr.substring(0, 300)}`);
    }

    worker.cleanup();

    console.log('');
    if (hasContent && result.exitCode === 0) {
      console.log('  ✅ E2E TEST PASSED — Terminal mode works for pipeline planner invocation');
      console.log(`     ${output.length} chars of plan output captured in ${el()}s`);
    } else if (hasContent) {
      console.log(`  ⚠️  Got output (${output.length} chars) but exit code was ${result.exitCode}`);
    } else {
      console.log('  ❌ E2E TEST FAILED — No meaningful output captured');
    }

  } catch (err) {
    console.log(`  ❌ ERROR: ${err.message}`);
    try { worker.cleanup(); } catch {}
  }

  // Cleanup stale workers
  const cleaned = mgr.cleanupStaleWorkers();
  if (cleaned > 0) console.log(`  Cleaned ${cleaned} stale worker(s)`);
}

main().catch(console.error);
