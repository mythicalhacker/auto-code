// runner.mjs — Planner, Critic, Executor, and Verifier
// Two-pool architecture: both CC and Codex can plan, critique, and execute.
// Planning/critique uses whichever worker is free from the planner pool.
//
// CRITICAL: Prompts are piped via stdin (not -p arg) to avoid Windows 8191 char limit.

import { spawn, execSync } from 'child_process';
import { writeFileSync, readFileSync, existsSync, mkdirSync, createWriteStream, createReadStream } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { tmpdir } from 'os';
import { TerminalWorker } from './terminal-workers.mjs';
import { PtyWorker, cleanPtyOutput, isPtyAvailable } from './pty-workers.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROMPTS_DIR = join(__dirname, '..', 'prompts');

// Tool paths (Windows-specific)
const CLAUDE = process.env.CLAUDE_CLI || `${process.env.USERPROFILE}\\.local\\bin\\claude.exe`;
const CODEX_JS = process.env.CODEX_JS || `${process.env.APPDATA}\\npm\\node_modules\\@openai\\codex\\bin\\codex.js`;
const NODE = 'C:\\Program Files\\nodejs\\node.exe';

/** Kill a process and its entire child tree (needed when spawning via cmd.exe) */
function killProcessTree(pid) {
  if (!pid) return;
  try {
    execSync(`taskkill /T /F /PID ${pid}`, { timeout: 5000, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch {
    try { process.kill(pid); } catch {}
  }
}

/** Tracks running child processes for non-blocking execution */
const runningProcesses = new Map();

/** Cache for codebase context — generated once per project root */
const codebaseContextCache = new Map();

// ─── CODEBASE CONTEXT GENERATOR ─────────────────────────────

/**
 * Generate codebase context for planners. Includes directory structure
 * and key file summaries. Cached per project root.
 */
function generateCodebaseContext(projectRoot) {
  if (codebaseContextCache.has(projectRoot)) {
    return codebaseContextCache.get(projectRoot);
  }

  const parts = [];

  // Get directory tree (2 levels deep, excluding node_modules etc.)
  try {
    const rawTree = execSync(
      `"C:\\Program Files\\Git\\usr\\bin\\find.exe" . -maxdepth 3 -not -path "*/node_modules/*" -not -path "*/.git/*" -not -path "*/.pipeline/*" -not -path "*/.chrome-debug/*" -not -path "*/.chrome-debug" -not -path "*/chrome-debug*" -not -name "*.log" -not -name "*.pma" -not -name "*.db"`,
      { cwd: projectRoot, encoding: 'utf-8', timeout: 10000, windowsHide: true, shell: true }
    ).trim();
    const tree = rawTree.split('\n').slice(0, 100).join('\n');
    parts.push('### Directory Structure\n```\n' + tree + '\n```');
  } catch {
    // Fallback: use dir command on Windows
    try {
      const rawTree = execSync(
        'dir /s /b /a:-h | findstr /v /i "node_modules .git .pipeline" | findstr /i ".js .mjs .md .json .ts"',
        { cwd: projectRoot, encoding: 'utf-8', timeout: 10000, windowsHide: true, shell: true }
      ).trim();
      const tree = rawTree.split('\n').slice(0, 80).join('\n');
      parts.push('### Key Files\n```\n' + tree + '\n```');
    } catch {
      parts.push('### Directory Structure\n(Could not generate — worker should run `dir` or `ls` first)');
    }
  }

  // Read package.json if it exists
  const pkgPath = join(projectRoot, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'));
      const summary = {
        name: pkg.name,
        description: pkg.description,
        main: pkg.main,
        type: pkg.type,
        scripts: pkg.scripts ? Object.keys(pkg.scripts) : [],
        dependencies: pkg.dependencies ? Object.keys(pkg.dependencies) : [],
        devDependencies: pkg.devDependencies ? Object.keys(pkg.devDependencies) : [],
      };
      parts.push('### package.json Summary\n```json\n' + JSON.stringify(summary, null, 2) + '\n```');
    } catch {}
  }

  // Read README if it exists (first 100 lines)
  for (const readmeName of ['README.md', 'readme.md', 'MASTER_ROADMAP.md']) {
    const readmePath = join(projectRoot, readmeName);
    if (existsSync(readmePath)) {
      try {
        const content = readFileSync(readmePath, 'utf-8');
        const lines = content.split('\n').slice(0, 80).join('\n');
        parts.push(`### ${readmeName} (first 80 lines)\n${lines}`);
      } catch {}
      break; // only include one readme
    }
  }

  const context = parts.join('\n\n');
  codebaseContextCache.set(projectRoot, context);
  return context;
}

/**
 * Generate a summary of the task file for planners to understand the bigger picture.
 * Returns the first ~60 lines (overview) + task list summary.
 */
function generateTaskFileSummary(taskFilePath) {
  if (!taskFilePath || !existsSync(taskFilePath)) return '(Task file not available)';
  try {
    const content = readFileSync(taskFilePath, 'utf-8');
    const lines = content.split('\n');
    // Extract just the headers and task titles (lines starting with ### or containing ✅/⬜)
    const summaryLines = lines.filter(l =>
      l.startsWith('#') || l.includes('✅') || l.includes('⬜') || l.startsWith('>')
    ).slice(0, 50);
    return summaryLines.join('\n');
  } catch {
    return '(Could not read task file)';
  }
}

// ─── PROMPT TEMPLATE LOADING ────────────────────────────────────

function loadTemplate(name) {
  const path = join(PROMPTS_DIR, `${name}.md`);
  if (!existsSync(path)) {
    throw new Error(`Prompt template not found: ${path}`);
  }
  return readFileSync(path, 'utf-8');
}

function fillTemplate(template, vars) {
  let result = template;
  for (const [key, value] of Object.entries(vars)) {
    result = result.replaceAll(`{{${key}}}`, value || '');
  }
  return result;
}

// ─── CLAUDE HEADLESS HELPER ─────────────────────────────────────

/**
 * Invoke Claude Code headlessly, piping prompt via stdin.
 * Uses the PROVEN pattern: spawn(claude.exe) → stdin.write(prompt) → stdin.end()
 *
 * HISTORY OF BROKEN APPROACHES (do NOT revert to these):
 * 1. openSync(file) → fd as stdio[0] → BROKEN: fd inheritance unreliable on Windows concurrent spawns
 * 2. createReadStream(file).pipe(proc.stdin) → BROKEN: async race condition, pipe may not connect
 * 3. cmd.exe /c "claude.exe ... < file" → BROKEN: quoting hell, spawns visible cmd windows
 *
 * THE FIX: Direct stdin.write() + stdin.end() — same as test-claude.cjs which WORKS.
 *
 * @param {string} prompt - Full prompt text
 * @param {object} opts - { model, permissionMode, cwd, timeout, logFile, visible }
 * @returns {Promise<string>} - Claude's output
 */
async function invokeClaudeHeadless(prompt, { model = 'opus', permissionMode = 'bypassPermissions', cwd, timeout = 600000, logFile, visible = false, _retryCount = 0 } = {}) {
  const MAX_EMPTY_RETRIES = 2;
  const invocationId = `cc-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const metrics = {
    id: invocationId,
    model,
    retryCount: _retryCount,
    promptLength: prompt.length,
    spawnedAt: null,
    stdinWrittenAt: null,
    stdinEndedAt: null,
    firstStdoutAt: null,
    firstStderrAt: null,
    exitAt: null,
    exitCode: null,
    stdoutLength: 0,
    stderrLength: 0,
    stdinWriteOk: false,
    stdinError: null,
    spawnError: null,
    resolution: null, // 'success' | 'empty' | 'timeout' | 'first-output-timeout' | 'error'
  };

  const output = await new Promise((resolve, reject) => {
    const args = [
      '--print',
      '--permission-mode', permissionMode,
      '--model', model,
      '--output-format', 'text',
    ];

    // Save prompt to file — ALSO used for shell redirect stdin
    const promptFile = logFile ? logFile.replace(/\.log$/, '-prompt.txt') : join(tmpdir(), `claude-${Date.now()}-prompt.txt`);
    writeFileSync(promptFile, prompt, 'utf-8');

    // ═══ SHELL REDIRECT PATTERN (matches executor approach) ═══
    // Uses cmd.exe to handle stdin file reading natively.
    // This is MORE RELIABLE than direct stdin.write() on Windows because:
    // 1. cmd.exe provides a proper console context for claude.exe
    // 2. Shell-level file redirection avoids Node.js pipe buffering issues
    // 3. This is the same approach used by startExecution() which works
    //
    // HISTORY: Direct stdin.write() works for small prompts in isolation
    // but fails with large prompts (13KB+) and/or concurrent spawns.
    // The executor always used shell redirect and worked. Now planner matches.
    const ccArgStr = args.map(a => `"${a}"`).join(' ');
    const shellCmd = `"${CLAUDE}" ${ccArgStr} < "${promptFile}"`;
    const proc = spawn('cmd.exe', ['/c', shellCmd], {
      cwd,
      windowsHide: !visible,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, FORCE_COLOR: '0' },
    });
    metrics.spawnedAt = Date.now();

    const logPrefix = `    [${invocationId}]`;
    console.error(`${logPrefix} SPAWNED PID=${proc.pid} model=${model} prompt=${prompt.length}chars cwd=${cwd}`);

    let stdout = '';
    let stderr = '';
    let settled = false;
    let lastOutputAt = Date.now();
    const startedAt = Date.now();
    let currentDeadline = Date.now() + timeout;
    const EXTENSION_MS = 600000;

    // Real-time log streaming
    let logStream = null;
    if (logFile) {
      mkdirSync(dirname(logFile), { recursive: true });
      logStream = createWriteStream(logFile, { flags: 'w' });
      logStream.write(`[${new Date().toISOString()}] Claude ${model} (${permissionMode}) [${invocationId}]\n`);
      logStream.write(`[spawn] PID=${proc.pid} shell-redirect prompt=${prompt.length} chars\n`);
      logStream.write(`[args] ${CLAUDE} ${args.join(' ')}\n`);
      logStream.write(`[cwd] ${cwd}\n`);
      logStream.write(`[timeout] base=${timeout}ms, adaptive with ${EXTENSION_MS}ms extensions\n`);
      logStream.write(`[retry] attempt ${_retryCount}/${MAX_EMPTY_RETRIES}\n`);
      logStream.write(`${'─'.repeat(60)}\n`);
    }

    if (visible && logFile) {
      openTailWindow(logFile, `Planning`);
    }

    // Output file for reliable capture
    const outputFile = logFile ? logFile.replace(/\.log$/, '-output.txt') : join(tmpdir(), `claude-${Date.now()}-output.txt`);
    let outputStream = null;
    try {
      mkdirSync(dirname(outputFile), { recursive: true });
      outputStream = createWriteStream(outputFile, { flags: 'w' });
    } catch {}

    // No stdin pipe — shell handles input redirection

    proc.stdout.on('data', (data) => {
      const chunk = data.toString();
      stdout += chunk;
      metrics.stdoutLength = stdout.length;
      if (!metrics.firstStdoutAt) {
        metrics.firstStdoutAt = Date.now();
        const elapsed = metrics.firstStdoutAt - startedAt;
        console.error(`${logPrefix} FIRST STDOUT after ${(elapsed/1000).toFixed(1)}s (${chunk.length} bytes)`);
        if (logStream) logStream.write(`[first-stdout] after ${(elapsed/1000).toFixed(1)}s\n`);
      }
      lastOutputAt = Date.now();
      if (logStream) logStream.write(chunk);
      if (outputStream) outputStream.write(chunk);
    });

    proc.stderr.on('data', (data) => {
      const chunk = data.toString();
      stderr += chunk;
      metrics.stderrLength = stderr.length;
      if (!metrics.firstStderrAt) {
        metrics.firstStderrAt = Date.now();
      }
      lastOutputAt = Date.now();
      if (logStream) logStream.write(`[stderr] ${chunk}`);
    });

    proc.on('exit', (code) => {
      metrics.exitAt = Date.now();
      metrics.exitCode = code;
      const elapsed = ((metrics.exitAt - startedAt) / 1000).toFixed(1);

      if (logStream) {
        logStream.write(`\n${'─'.repeat(60)}\n`);
        logStream.write(`[exit] code=${code} after ${elapsed}s\n`);
        logStream.write(`[metrics] stdout=${stdout.length}bytes stderr=${stderr.length}bytes\n`);
        logStream.write(`[metrics] firstStdout=${metrics.firstStdoutAt ? ((metrics.firstStdoutAt - startedAt)/1000).toFixed(1)+'s' : 'NEVER'}\n`);
        logStream.write(`[metrics] stdinWriteOk=${metrics.stdinWriteOk} stdinError=${metrics.stdinError || 'none'}\n`);
        logStream.end();
      }
      if (outputStream) outputStream.end();
      if (settled) return;
      settled = true;

      // Prefer output file over stdout buffer (more reliable on Windows)
      let output = stdout;
      try {
        if (existsSync(outputFile)) {
          const fileOutput = readFileSync(outputFile, 'utf-8');
          if (fileOutput.length >= output.length) {
            output = fileOutput;
          }
        }
      } catch {}

      console.error(`${logPrefix} EXIT code=${code} stdout=${output.length}bytes stderr=${stderr.length}bytes elapsed=${elapsed}s`);

      if (code === 0 || output.length > 100) {
        if (output.trim().length < 50 && code === 0) {
          metrics.resolution = 'empty';
          console.error(`${logPrefix} WARNING: exit 0 but only ${output.trim().length} chars output`);
          if (stderr.length > 0) {
            console.error(`${logPrefix} stderr: ${stderr.slice(0, 500)}`);
          } else {
            console.error(`${logPrefix} stderr is also empty — stdin may not have been received`);
          }
        } else {
          metrics.resolution = 'success';
        }
        resolve(output);
      } else {
        metrics.resolution = 'error';
        reject(new Error(`Claude exited ${code}: ${stderr.slice(0, 500)}`));
      }
    });

    proc.on('error', (err) => {
      metrics.spawnError = err.message;
      console.error(`${logPrefix} SPAWN ERROR: ${err.message}`);
      if (logStream) { logStream.write(`[SPAWN ERROR] ${err.message}\n`); logStream.end(); }
      if (outputStream) outputStream.end();
      if (settled) return;
      settled = true;
      metrics.resolution = 'error';
      reject(err);
    });

    // ═══ STDIN HANDLED BY SHELL REDIRECT ═══
    // Prompt is fed via: cmd.exe /c "claude.exe ... < promptFile"
    // No manual stdin.write() needed — shell handles file reading natively.
    metrics.stdinWrittenAt = Date.now();
    metrics.stdinWriteOk = true; // shell redirect always "succeeds" at setup time
    metrics.stdinEndedAt = Date.now();
    console.error(`${logPrefix} STDIN via shell redirect: ${promptFile} (${prompt.length} chars)`);
    if (logStream) logStream.write(`[stdin] shell redirect from ${promptFile} (${prompt.length} chars)\n`);

    // Adaptive timeout — check every 10s
    const FIRST_OUTPUT_TIMEOUT_MS = 120000;
    const checkInterval = setInterval(() => {
      if (settled) { clearInterval(checkInterval); return; }
      const now = Date.now();
      const totalElapsed = now - startedAt;

      if (stdout.length === 0 && totalElapsed > FIRST_OUTPUT_TIMEOUT_MS) {
        clearInterval(checkInterval);
        if (settled) return;
        settled = true;
        metrics.resolution = 'first-output-timeout';
        const msg = `[FIRST-OUTPUT TIMEOUT] Zero output after ${(totalElapsed/1000).toFixed(0)}s | stdinWriteOk=${metrics.stdinWriteOk} stdinError=${metrics.stdinError || 'none'} stderr=${stderr.length}bytes`;
        console.error(`${logPrefix} ${msg}`);
        if (logStream) { logStream.write(`\n${msg}\n`); logStream.end(); }
        if (outputStream) outputStream.end();
        killProcessTree(proc.pid);
        resolve('');
        return;
      }

      if (now < currentDeadline) return;

      const silenceMs = now - lastOutputAt;

      if (silenceMs < 30000 && stdout.length > 0) {
        currentDeadline = now + EXTENSION_MS;
        const msg = `[TIMEOUT EXTENDED] Output active (silence: ${(silenceMs/1000).toFixed(0)}s). +${EXTENSION_MS/1000}s (total: ${(totalElapsed/1000).toFixed(0)}s)`;
        console.error(`${logPrefix} ${msg}`);
        if (logStream) logStream.write(`\n${msg}\n`);
      } else {
        clearInterval(checkInterval);
        if (settled) return;
        settled = true;
        metrics.resolution = 'timeout';
        const msg = `[TIMEOUT] No output for ${(silenceMs/1000).toFixed(0)}s after ${(totalElapsed/1000).toFixed(0)}s total`;
        console.error(`${logPrefix} ${msg}`);
        if (logStream) { logStream.write(`\n${msg}\n`); logStream.end(); }
        if (outputStream) outputStream.end();
        killProcessTree(proc.pid);
        reject(new Error(`Claude timed out: ${msg}`));
      }
    }, 10000);

    proc.on('exit', () => clearInterval(checkInterval));
  });

  // Emit final metrics summary
  console.error(`    [METRICS] ${JSON.stringify(metrics)}`);

  // Auto-retry on empty output with exit code 0
  const trimmed = (output || '').trim();
  if (trimmed.length < 50 && _retryCount < MAX_EMPTY_RETRIES) {
    console.error(`    [${invocationId}] EMPTY OUTPUT (${trimmed.length} chars) — auto-retrying (${_retryCount + 1}/${MAX_EMPTY_RETRIES})...`);
    const retryLogFile = logFile ? logFile.replace(/\.log$/, `-retry${_retryCount + 1}.log`) : undefined;
    const retryTimeout = Math.min(timeout, 180000); // 3min for retries
    return invokeClaudeHeadless(prompt, {
      model, permissionMode, cwd, timeout: retryTimeout, logFile: retryLogFile, visible,
      _retryCount: _retryCount + 1,
    });
  }

  return output;
}

/**
 * Open a PowerShell window that tails a log file in real-time.
 * Only works on Windows.
 */
function openTailWindow(logFile, title) {
  try {
    const safePath = logFile.replace(/'/g, "''");
    const cmd = `start "📋 ${title}" powershell -NoExit -Command "Write-Host '📋 Watching: ${title}' -ForegroundColor Cyan; Get-Content -Wait -Tail 50 '${safePath}'"`;
    spawn('cmd', ['/c', cmd], { shell: true, detached: true, stdio: 'ignore' });
  } catch (e) {
    console.error(`  [visible] Failed to open tail window: ${e.message}`);
  }
}

// ─── CODEX HEADLESS HELPER ──────────────────────────────────

/**
 * Invoke Codex headlessly via `codex exec`.
 * Uses `-` as prompt arg to read from stdin (no length limit).
 * Planning uses read-only sandbox; execution uses full-auto.
 *
 * @param {string} prompt - Full prompt text (piped via stdin)
 * @param {object} opts - { cwd, timeout, logFile, visible, model, permissionMode }
 * @returns {Promise<string>} - Codex's output
 */
function invokeCodexHeadless(prompt, { cwd, timeout = 600000, logFile, visible = false, model, permissionMode } = {}) {
  return new Promise((resolve, reject) => {
    const args = [
      CODEX_JS,
      'exec',
      '-',  // read prompt from stdin
    ];

    // Model — split "gpt-5.3-codex xhigh" into model + reasoning effort
    if (model) {
      const parts = model.trim().split(/\s+/);
      const modelName = parts[0];
      const reasoningEffort = parts[1] || null;
      args.push('-m', modelName);
      if (reasoningEffort) args.push('-c', `model_reasoning_effort=${reasoningEffort}`);
    }

    // Working directory
    if (cwd) args.push('-C', cwd);

    // Sandbox mode: planning = read-only, execution = full-auto
    if (permissionMode === 'plan') {
      args.push('--sandbox', 'read-only');
    } else {
      args.push('--full-auto');
    }

    // Write last message to a temp file for reliable output capture
    const outputFile = logFile ? logFile.replace(/\.log$/, '-output.txt') : join(tmpdir(), `codex-${Date.now()}.txt`);
    args.push('-o', outputFile);

    // Write prompt to file BEFORE spawning
    const promptFile = logFile ? logFile.replace(/\.log$/, '-prompt.txt') : join(tmpdir(), `codex-${Date.now()}-prompt.txt`);
    writeFileSync(promptFile, prompt, 'utf-8');

    // Write a wrapper .cmd file to avoid cmd.exe /c quoting issues
    // (paths with spaces like "Program Files" break inline quoting with < redirect)
    const codexArgStr = args.map(a => `"${a}"`).join(' ');
    const wrapperFile = join(tmpdir(), `codex-review-${Date.now()}.cmd`);
    const wrapperContent = `@echo off\r\nchcp 65001 >nul 2>nul\r\n"${NODE}" ${codexArgStr} < "${promptFile}"\r\n`;
    writeFileSync(wrapperFile, wrapperContent, 'utf-8');
    const proc = spawn('cmd.exe', ['/c', wrapperFile], {
      cwd,
      windowsHide: !visible,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, FORCE_COLOR: '0' },
    });
    console.error(`    [codex-spawn] PID=${proc.pid} model=${model} prompt=${promptFile} (${prompt.length} chars)`);

    let stdout = '';
    let stderr = '';
    let settled = false;
    let lastOutputAt = Date.now();
    const startedAt = Date.now();
    let currentDeadline = Date.now() + timeout;
    const EXTENSION_MS = 600000;

    let logStream = null;
    if (logFile) {
      mkdirSync(dirname(logFile), { recursive: true });
      logStream = createWriteStream(logFile, { flags: 'w' });
      logStream.write(`[${new Date().toISOString()}] Codex exec (model: ${model || 'default'})\n`);
      logStream.write(`[timeout] base=${timeout}ms, adaptive with ${EXTENSION_MS}ms extensions\n`);
      logStream.write(`${'─'.repeat(60)}\n`);
    }

    proc.stdout.on('data', (data) => {
      const chunk = data.toString();
      stdout += chunk;
      lastOutputAt = Date.now();
      if (logStream) logStream.write(chunk);
    });

    proc.stderr.on('data', (data) => {
      const chunk = data.toString();
      stderr += chunk;
      lastOutputAt = Date.now();
      if (logStream) logStream.write(`[stderr] ${chunk}`);
    });

    if (visible && logFile) {
      openTailWindow(logFile, `Codex Planning`);
    }

    proc.on('exit', (code) => {
      if (logStream) {
        logStream.write(`\n${'─'.repeat(60)}\n[exit code: ${code}]\n`);
        logStream.end();
      }
      if (settled) return;
      settled = true;

      // Prefer the -o output file (clean last message) over raw stdout
      let output = stdout;
      try {
        if (existsSync(outputFile)) {
          output = readFileSync(outputFile, 'utf-8');
        }
      } catch {}

      if (code === 0 || output.length > 100) {
        resolve(output);
      } else {
        reject(new Error(`Codex exited ${code}: ${stderr.slice(0, 2000)}`));
      }
    });

    proc.on('error', (err) => {
      if (logStream) logStream.end();
      if (settled) return;
      settled = true;
      reject(err);
    });

    // Adaptive timeout — same pattern as Claude
    const FIRST_OUTPUT_TIMEOUT_MS = 120000; // Kill if zero output after 120s
    const checkInterval = setInterval(() => {
      if (settled) { clearInterval(checkInterval); return; }
      const now = Date.now();
      const totalElapsed = now - startedAt;

      // Early kill: if no output at ALL within 120s, process is likely hung
      if (stdout.length === 0 && stderr.length === 0 && totalElapsed > FIRST_OUTPUT_TIMEOUT_MS) {
        clearInterval(checkInterval);
        if (settled) return;
        settled = true;
        const msg = `[FIRST-OUTPUT TIMEOUT] Zero output after ${(totalElapsed/1000).toFixed(0)}s — likely transient hang`;
        console.error(`    ${msg}`);
        if (logStream) { logStream.write(`\n${msg}\n`); logStream.end(); }
        killProcessTree(proc.pid);
        resolve(''); // Resolve empty so retry logic kicks in
        return;
      }

      if (now < currentDeadline) return;

      const silenceMs = now - lastOutputAt;

      if (silenceMs < 30000 && (stdout.length > 0 || stderr.length > 0)) {
        currentDeadline = now + EXTENSION_MS;
        const msg = `[TIMEOUT EXTENDED] Output active (silence: ${(silenceMs/1000).toFixed(0)}s). +${EXTENSION_MS/1000}s (total: ${(totalElapsed/1000).toFixed(0)}s)`;
        console.error(`    ${msg}`);
        if (logStream) logStream.write(`\n${msg}\n`);
      } else {
        clearInterval(checkInterval);
        if (settled) return;
        settled = true;
        const msg = `[TIMEOUT] No output for ${(silenceMs/1000).toFixed(0)}s after ${(totalElapsed/1000).toFixed(0)}s total`;
        if (logStream) { logStream.write(`\n${msg}\n`); logStream.end(); }
        killProcessTree(proc.pid);
        reject(new Error(`Codex timed out: ${msg}`));
      }
    }, 10000);

    proc.on('exit', () => clearInterval(checkInterval));
  });
}

// ─── TERMINAL-BASED HEADLESS INVOCATION ─────────────────────

/**
 * Invoke a CLI tool via terminal worker (file-based IPC).
 * Replaces pipe-based spawning to avoid Windows "exit 0 with 0 bytes" bug.
 */
async function invokeHeadlessTerminal(workerType, prompt, opts = {}) {
  const {
    model,
    permissionMode = 'bypassPermissions',
    cwd,
    timeout = 600000,
    logFile,
    visible = false,
    _retryCount = 0,
    taskId = '',
    role = '',
  } = opts;

  const worker = new TerminalWorker();
  let result;
  try {
    await worker.spawn(prompt, { workerType, model, cwd, permissionMode, visible, taskId, role });
    result = await worker.waitForDone(timeout);
  } catch (spawnErr) {
    worker.cleanup();
    throw spawnErr;
  }

  // Write output to log file for post-mortem analysis
  if (logFile) {
    try {
      mkdirSync(dirname(logFile), { recursive: true });
      writeFileSync(logFile, result.output || '', 'utf-8');
      if (result.stderr) {
        const stderrFile = logFile.replace(/\.log$/, '-stderr.txt');
        writeFileSync(stderrFile, result.stderr, 'utf-8');
      }
    } catch {}
  }

  // Cleanup IPC directory after reading results
  worker.cleanup();

  // Handle timedOut cases
  if (result.timedOut === 'first-output') {
    // No output at all — return empty to trigger caller's fallback/retry
    return '';
  }
  if (result.timedOut === 'stale' || result.timedOut === 'timeout') {
    throw new Error(`Terminal worker ${workerType} timed out (${result.timedOut}) after ${Math.round(result.duration / 1000)}s`);
  }

  const output = result.output || '';
  const trimmed = output.trim();

  // Auto-retry on empty/short output (matches invokeClaudeHeadless pattern)
  if (trimmed.length < 50 && _retryCount < 2) {
    console.error(`    [terminal] ${workerType} output too short (${trimmed.length} chars). Auto-retrying (${_retryCount + 1}/2)...`);
    const retryLogFile = logFile ? logFile.replace(/\.log$/, `-retry${_retryCount + 1}.log`) : undefined;
    return invokeHeadlessTerminal(workerType, prompt, {
      ...opts,
      timeout: Math.min(timeout, 180000),
      logFile: retryLogFile,
      _retryCount: _retryCount + 1,
    });
  }

  // Success: non-zero exit but substantial output is still usable
  if (result.exitCode === 0 || trimmed.length > 100) {
    return output;
  }

  // Failure path
  const errMsg = result.stderr ? result.stderr.slice(0, 500) : 'unknown error';
  throw new Error(`Terminal worker ${workerType} exited ${result.exitCode}: ${errMsg}`);
}

// ─── PTY-BASED HEADLESS INVOCATION ────────────────────────────

/**
 * Invoke a CLI tool via PTY worker (node-pty ConPTY).
 * Best of both worlds: real TTY (no pipe race) + no visible windows + no file polling.
 */
async function invokeHeadlessPty(workerType, prompt, opts = {}) {
  const {
    model,
    permissionMode = 'bypassPermissions',
    cwd,
    timeout = 600000,
    logFile,
    visible = false,       // ignored — PTY never shows windows
    _retryCount = 0,
    taskId = '',
    role = '',
  } = opts;

  const worker = new PtyWorker();
  let result;
  try {
    await worker.spawn(prompt, { workerType, model, cwd, permissionMode, taskId, role });
    result = await worker.waitForDone(timeout);
  } catch (spawnErr) {
    worker.cleanup();
    throw spawnErr;
  }

  // Write output to log file for post-mortem analysis
  if (logFile) {
    try {
      mkdirSync(dirname(logFile), { recursive: true });
      writeFileSync(logFile, result.output || '', 'utf-8');
      if (result.stderr) {
        const stderrFile = logFile.replace(/\.log$/, '-stderr.txt');
        writeFileSync(stderrFile, result.stderr, 'utf-8');
      }
    } catch {}
  }

  worker.cleanup();

  // Handle timedOut cases — IDENTICAL to invokeHeadlessTerminal
  if (result.timedOut === 'first-output') {
    return '';
  }
  if (result.timedOut === 'stale' || result.timedOut === 'timeout') {
    throw new Error(`PTY worker ${workerType} timed out (${result.timedOut}) after ${Math.round(result.duration / 1000)}s`);
  }

  const output = result.output || '';
  const trimmed = output.trim();

  // Auto-retry on empty/short output
  if (trimmed.length < 50 && _retryCount < 2) {
    console.error(`    [pty] ${workerType} output too short (${trimmed.length} chars). Auto-retrying (${_retryCount + 1}/2)...`);
    const retryLogFile = logFile ? logFile.replace(/\.log$/, `-retry${_retryCount + 1}.log`) : undefined;
    return invokeHeadlessPty(workerType, prompt, {
      ...opts,
      timeout: Math.min(timeout, 180000),
      logFile: retryLogFile,
      _retryCount: _retryCount + 1,
    });
  }

  if (result.exitCode === 0 || trimmed.length > 100) {
    return output;
  }

  throw new Error(`PTY worker ${workerType} failed (exit ${result.exitCode}): ${(result.stderr || result.output || '').slice(0, 500)}`);
}

// ─── UNIFIED HEADLESS DISPATCHER ────────────────────────────

/**
 * Route a headless invocation to the right tool based on worker type.
 * When workerMode === 'pty', uses node-pty ConPTY (best option).
 * When workerMode === 'terminal', uses file-based IPC via terminal windows.
 * Otherwise falls back to pipe-based spawning.
 * @param {'cc'|'codex'} workerType
 * @param {string} prompt
 * @param {object} opts - options passed through to the tool-specific function
 */
function invokeHeadless(workerType, prompt, opts = {}) {
  if (opts.workerMode === 'pty') {
    if (!isPtyAvailable()) {
      console.error('  [pty] node-pty unavailable, falling back to terminal mode');
      return invokeHeadlessTerminal(workerType, prompt, opts);
    }
    return invokeHeadlessPty(workerType, prompt, opts);
  }
  if (opts.workerMode === 'terminal') {
    return invokeHeadlessTerminal(workerType, prompt, opts);
  }
  if (workerType === 'codex') {
    return invokeCodexHeadless(prompt, opts);
  }
  return invokeClaudeHeadless(prompt, opts);
}

// ─── PLANNER ────────────────────────────────────────────────────

/**
 * Run the planner on a task (blocking — waits for completion)
 */
export async function runPlanner(task, projectRoot, logsDir, { visible = false, workerType = 'cc', model = 'opus', timeout = 600000, taskFilePath = null, fallbackWorkerType = null, fallbackModel = null, workerMode = 'pipe' } = {}) {
  const template = loadTemplate('planner-system');

  // Generate codebase context (cached after first call)
  const codebaseContext = generateCodebaseContext(projectRoot);
  const taskFileSummary = generateTaskFileSummary(taskFilePath || task._taskFilePath);

  // Build previous attempt context if this is a retry
  let previousContext = '';
  if (task.previousAttemptContext) {
    previousContext = `## ⚠️ PREVIOUS ATTEMPT FAILED\nThis task was attempted before with a different worker and failed. Here is what went wrong:\n---\n${task.previousAttemptContext}\n---\nDo NOT repeat the same approach. Address the failure points above in your plan.`;
  }

  const prompt = fillTemplate(template, {
    PROJECT_ROOT: projectRoot,
    CODEBASE_CONTEXT: codebaseContext,
    TASK_FILE_SUMMARY: taskFileSummary,
    TASK_ID: task.id,
    TASK_TITLE: task.title,
    TASK_PROMPT: task.prompt,
    PREVIOUS_ATTEMPT_CONTEXT: previousContext,
  });

  const taskLogDir = join(logsDir, `task-${task.id.replace('.', '-')}`);
  mkdirSync(taskLogDir, { recursive: true });
  const round = (task.planRounds || 0) + 1;
  const logFile = join(taskLogDir, `plan-r${round}-live.log`);

  if (visible) {
    console.log(`    [log] ${task.id} plan → ${logFile}`);
  }

  // Planners are text-generation only — they produce a plan, they don't execute.
  // Using 'plan' mode causes Claude Code to generate an internal plan-approval
  // flow, which can exit early with just "Looks good" captured as output.
  // bypassPermissions lets the model read files for context if needed, then
  // generate the full plan text without getting stuck in approval flows.
  let output = await invokeHeadless(workerType, prompt, {
    model,
    permissionMode: 'bypassPermissions',
    cwd: projectRoot,
    timeout,
    logFile,
    visible,
    workerMode,
    taskId: task.id, role: 'planner',
  });

  // Planner fallback: if primary worker returned empty, try alternate worker type
  let effectiveWorkerType = workerType;
  if ((!output || output.trim().length < 50) && fallbackWorkerType && fallbackWorkerType !== workerType) {
    console.error(`  [planner] ${task.id} — ${workerType} returned empty, trying fallback ${fallbackWorkerType}`);
    const fbLogFile = join(taskLogDir, `plan-r${round}-fallback-live.log`);
    try {
      output = await invokeHeadless(fallbackWorkerType, prompt, {
        model: fallbackModel || model,
        permissionMode: 'bypassPermissions',
        cwd: projectRoot,
        timeout,
        logFile: fbLogFile,
        visible,
        workerMode,
        taskId: task.id, role: 'planner',
      });
      if (output && output.trim().length >= 50) {
        effectiveWorkerType = fallbackWorkerType;
        console.error(`  [planner] ${task.id} — Fallback ${fallbackWorkerType} succeeded (${output.trim().length} chars)`);
      }
    } catch (fbErr) {
      console.error(`  [planner] ${task.id} — Fallback ${fallbackWorkerType} also failed: ${fbErr.message}`);
    }
  }

  // Save plan to logs
  const planPath = join(taskLogDir, `plan-r${round}.md`);
  writeFileSync(planPath, output, 'utf-8');

  const executionPrompt = extractExecutionPrompt(output);
  return { plan: output, executionPrompt, planPath, workerType: effectiveWorkerType };
}

function extractExecutionPrompt(planOutput) {
  const match = planOutput.match(/<execution_prompt>([\s\S]*?)<\/execution_prompt>/);
  if (match) return match[1].trim();
  // Fallback: use the full plan as the execution prompt
  return planOutput;
}

// ─── CRITIC ────────────────────────────────────────────────────

/**
 * Run the critic on a plan (blocking)
 * @returns {{ score: number, feedback: string, emptyOutput: boolean }}
 */
export async function runCritic(plan, task, projectRoot, { visible = false, logsDir, workerType = 'cc', model = 'opus', timeout = 180000, fallbackWorkerType = null, fallbackModel = null, workerMode = 'pipe' } = {}) {
  const template = loadTemplate('critic-system');
  const prompt = fillTemplate(template, {
    ORIGINAL_PROMPT: task.prompt,
    PLAN_OUTPUT: plan,
  });

  let logFile;
  const round = (task.planRounds || 0) + 1;
  if (logsDir) {
    const taskLogDir = join(logsDir, `task-${task.id.replace('.', '-')}`);
    mkdirSync(taskLogDir, { recursive: true });
    logFile = join(taskLogDir, `critic-r${round}-live.log`);
  }

  // Critics are text-generation only — evaluate plan and output a score.
  // bypassPermissions avoids the plan-approval flow that can cause early exit
  // with just "Looks good" captured instead of the actual critique.
  const output = await invokeHeadless(workerType, prompt, {
    model,
    permissionMode: 'bypassPermissions',
    cwd: projectRoot,
    timeout,
    logFile,
    visible,
    workerMode,
    taskId: task.id, role: 'critic',
  });

  // ── Smart output validation ──
  // Check for score pattern FIRST — a short response with a valid score is fine.
  // Only declare "empty" if there's genuinely no useful content.
  const trimmed = (output || '').trim();
  
  // Try score extraction early — if we find a score, the output is valid regardless of length
  const scoreMatch = trimmed.match(/OVERALL[_ ]SCORE[:\s]*(\d+)/i)
    || trimmed.match(/Score[:\s]*(\d+)\/10/i)
    || trimmed.match(/(\d+)\/10/);

  if (scoreMatch) {
    // Valid response — has a score pattern, return it
    const score = parseInt(scoreMatch[1]);
    return { score, feedback: trimmed, emptyOutput: false };
  }

  // No score found — check if output is genuinely empty vs a real response missing a score format
  const PLAN_APPROVAL_PATTERNS = /^(looks good|plan confirmed|lgtm|approved|plan looks good|no issues)/i;
  const isLikelyPlanApproval = PLAN_APPROVAL_PATTERNS.test(trimmed);

  if (trimmed.length < 10 || isLikelyPlanApproval) {
    // Truly empty or plan-approval leak (permission mode bug)
    const reason = isLikelyPlanApproval
      ? `plan-approval phrase captured instead of actual critique: "${trimmed.substring(0, 100)}"`
      : `empty output (${trimmed.length} chars)`;
    console.error(`  [critic] ${task.id} — WORKER FAILURE: ${reason} from ${workerType}`);

    // Layer 2: Try fallback worker type before reporting failure
    if (fallbackWorkerType && fallbackWorkerType !== workerType) {
      console.error(`  [critic] ${task.id} — Trying fallback worker: ${fallbackWorkerType}`);
      const fbModel = fallbackModel || model;
      let fbLogFile;
      if (logsDir) {
        const taskLogDir = join(logsDir, `task-${task.id.replace('.', '-')}`);
        mkdirSync(taskLogDir, { recursive: true });
        fbLogFile = join(taskLogDir, `critic-r${round}-fallback-live.log`);
      }
      try {
        const fbOutput = await invokeHeadless(fallbackWorkerType, prompt, {
          model: fbModel,
          permissionMode: 'bypassPermissions',
          cwd: projectRoot,
          timeout,
          logFile: fbLogFile,
          visible,
          workerMode,
          taskId: task.id, role: 'critic',
        });
        const fbTrimmed = (fbOutput || '').trim();
        const fbScoreMatch = fbTrimmed.match(/OVERALL[_ ]SCORE[:\s]*(\d+)/i)
          || fbTrimmed.match(/Score[:\s]*(\d+)\/10/i)
          || fbTrimmed.match(/(\d+)\/10/);
        if (fbScoreMatch) {
          console.error(`  [critic] ${task.id} — Fallback ${fallbackWorkerType} succeeded (${fbTrimmed.length} chars)`);
          return { score: parseInt(fbScoreMatch[1]), feedback: fbTrimmed, emptyOutput: false };
        }
        if (fbTrimmed.length >= 50) {
          console.error(`  [critic] ${task.id} — Fallback has output but no score pattern (${fbTrimmed.length} chars)`);
          return { score: 0, feedback: `CRITIC FAILURE: No score pattern in fallback ${fallbackWorkerType} output\n\n${fbTrimmed.substring(0, 500)}`, emptyOutput: false };
        }
      } catch (fbErr) {
        console.error(`  [critic] ${task.id} — Fallback ${fallbackWorkerType} also failed: ${fbErr.message}`);
      }
    }

    return { score: 0, feedback: `CRITIC FAILURE: ${workerType} worker — ${reason}`, emptyOutput: true };
  }

  // Has substantial output but no score pattern — not empty, just missing the format
  console.error(`  [critic] ${task.id} — No score pattern found in output (${trimmed.length} chars from ${workerType})`);
  return { score: 0, feedback: `CRITIC FAILURE: No score pattern found in ${workerType} output (${trimmed.length} chars)\n\nRaw output:\n${trimmed.substring(0, 500)}`, emptyOutput: false };
}

// ─── CRITIC FOLLOW-UP ──────────────────────────────────────────

/**
 * When critic scores below threshold, ask a focused follow-up:
 * "What are the top 3 changes to bring this to 8+?"
 * This gives refinement much more actionable feedback.
 */
async function runCriticFollowup(score, critiqueFeedback, threshold, task, projectRoot, { visible = false, logsDir, workerType = 'cc', model = 'opus', timeout = 600000, workerMode = 'pipe' } = {}) {
  const template = loadTemplate('critic-followup');
  const prompt = fillTemplate(template, {
    SCORE: String(score),
    THRESHOLD: String(threshold),
    CRITIQUE_FEEDBACK: critiqueFeedback,
  });

  let logFile;
  const round = (task.planRounds || 0) + 1;
  if (logsDir) {
    const taskLogDir = join(logsDir, `task-${task.id.replace('.', '-')}`);
    mkdirSync(taskLogDir, { recursive: true });
    logFile = join(taskLogDir, `critic-followup-r${round}-live.log`);
  }

  try {
    const output = await invokeHeadless(workerType, prompt, {
      model,
      permissionMode: 'plan',
      cwd: projectRoot,
      timeout,
      logFile,
      visible,
      workerMode,
      taskId: task.id, role: 'critic-followup',
    });

    const trimmed = (output || '').trim();
    if (trimmed.length < 20) return critiqueFeedback; // Failed, use original feedback

    // Save follow-up
    if (logsDir) {
      const taskLogDir = join(logsDir, `task-${task.id.replace('.', '-')}`);
      writeFileSync(join(taskLogDir, `critic-followup-r${round}.md`), trimmed, 'utf-8');
    }

    return critiqueFeedback + '\n\n--- TARGETED FIXES TO REACH THRESHOLD ---\n' + trimmed;
  } catch (e) {
    console.error(`    [critic-followup] ${task.id} — Failed: ${e.message}`);
    return critiqueFeedback; // Fallback to original feedback
  }
}

// ─── REFINEMENT ────────────────────────────────────────────────

async function runRefinement(plan, feedback, task, projectRoot, logsDir, round, { visible = false, workerType = 'cc', model = 'opus', timeout = 600000, taskFilePath = null, fallbackWorkerType = null, fallbackModel = null, workerMode = 'pipe' } = {}) {
  const template = loadTemplate('refinement-system');

  // Give the refiner the same grounding context as the planner —
  // without this it can't verify file paths, module systems, or code patterns.
  const codebaseContext = generateCodebaseContext(projectRoot);

  const prompt = fillTemplate(template, {
    PROJECT_ROOT: projectRoot,
    CODEBASE_CONTEXT: codebaseContext,
    TASK_ID: task.id,
    TASK_TITLE: task.title,
    TASK_PROMPT: task.prompt || '',
    PLAN_OUTPUT: plan,
    CRITIQUE_FEEDBACK: feedback,
  });

  const taskLogDir = join(logsDir, `task-${task.id.replace('.', '-')}`);
  mkdirSync(taskLogDir, { recursive: true });
  const logFile = join(taskLogDir, `refine-r${round + 1}-live.log`);

  let output = await invokeHeadless(workerType, prompt, {
    model,
    permissionMode: 'bypassPermissions',
    cwd: projectRoot,
    timeout,
    logFile,
    visible,
    workerMode,
    taskId: task.id, role: 'refinement',
  });

  // Refinement fallback: if primary worker returned empty, try alternate
  if ((!output || output.trim().length < 50) && fallbackWorkerType && fallbackWorkerType !== workerType) {
    console.error(`  [refine] ${task.id} — ${workerType} returned empty, trying fallback ${fallbackWorkerType}`);
    const fbLogFile = join(taskLogDir, `refine-r${round + 1}-fallback-live.log`);
    try {
      const fbOutput = await invokeHeadless(fallbackWorkerType, prompt, {
        model: fallbackModel || model,
        permissionMode: 'bypassPermissions',
        cwd: projectRoot,
        timeout,
        logFile: fbLogFile,
        visible,
        workerMode,
        taskId: task.id, role: 'refinement',
      });
      if (fbOutput && fbOutput.trim().length >= 50) {
        output = fbOutput;
        console.error(`  [refine] ${task.id} — Fallback ${fallbackWorkerType} succeeded (${output.trim().length} chars)`);
      }
    } catch (fbErr) {
      console.error(`  [refine] ${task.id} — Fallback ${fallbackWorkerType} also failed: ${fbErr.message}`);
    }
  }

  writeFileSync(join(taskLogDir, `plan-r${round + 1}.md`), output, 'utf-8');

  return { plan: output, executionPrompt: extractExecutionPrompt(output), workerType };
}

// ─── PLAN-CRITIQUE LOOP ─────────────────────────────────────────

/**
 * Run the full plan → critique → refine loop.
 * Returns when score >= threshold or max rounds hit.
 */
export async function planAndApprove(task, projectRoot, logsDir, maxRounds = 3, threshold = 8, { visible = false, workerType = 'cc', model = 'opus', planTimeout = 600000, critiqueTimeout = 180000, taskFilePath = null, fallbackWorkerType = null, fallbackModel = null, workerMode = 'pipe' } = {}) {
  let currentPlan = null;
  let executionPrompt = null;
  let lastScore = 0;
  let round = 0;
  const scoreHistory = [];  // Track scores for convergence detection

  // Best-plan tracking: always keep the highest-scoring version
  // so regressions don't compound (refine from best, not latest)
  let bestPlan = null;
  let bestPrompt = null;
  let bestScore = 0;

  for (round = 1; round <= maxRounds; round++) {
    console.log(`    [plan] Task ${task.id} — Round ${round}/${maxRounds}`);

    // Plan (or refine)
    if (!currentPlan) {
      const result = await runPlanner(task, projectRoot, logsDir, { visible, workerType, model, timeout: planTimeout, taskFilePath, fallbackWorkerType, fallbackModel, workerMode });
      currentPlan = result.plan;
      executionPrompt = result.executionPrompt;

      // Bail immediately if plan is empty even after fallback
      if (!currentPlan || currentPlan.trim().length < 50) {
        console.log(`    [plan] Task ${task.id} — ⚠ EMPTY PLAN OUTPUT (all workers failed) — bailing for retry`);
        return { approved: false, error: `Planner returned empty output from both ${workerType} and fallback`, score: 0, rounds: round, workerType, stagnant: true };
      }
    }

    // Critique
    const critique = await runCritic(currentPlan, task, projectRoot, {
      visible, logsDir, workerType, model, timeout: critiqueTimeout,
      fallbackWorkerType: fallbackWorkerType || (workerType === 'cc' ? 'codex' : 'cc'),
      fallbackModel: fallbackModel || model,
      workerMode,
    });
    lastScore = critique.score;
    scoreHistory.push(lastScore);

    // Update best-plan tracking
    if (lastScore > bestScore) {
      bestPlan = currentPlan;
      bestPrompt = executionPrompt;
      bestScore = lastScore;
    }

    // Save critique log
    const taskLogDir = join(logsDir, `task-${task.id.replace('.', '-')}`);
    mkdirSync(taskLogDir, { recursive: true });
    writeFileSync(join(taskLogDir, `critique-r${round}.md`), critique.feedback, 'utf-8');

    // Critic worker failure — don't loop, bail immediately so pipeline can retry with different worker
    if (critique.emptyOutput || (critique.score === 0 && critique.feedback.startsWith('CRITIC FAILURE'))) {
      console.log(`    [critic] Task ${task.id} — CRITIC WORKER FAILURE (${workerType}) — blocking task for retry`);
      return { approved: false, error: `Critic ${workerType} worker failure: ${critique.feedback.substring(0, 200)}`, score: 0, rounds: round, workerType };
    }

    console.log(`    [critic] Task ${task.id} — Score: ${lastScore}/10`);

    // --- Convergence detection ---
    // If we've done 3+ rounds and scores are stagnant (not improving), bail early
    // to let the pipeline retry with a different worker type
    if (scoreHistory.length >= 3) {
      const recent3 = scoreHistory.slice(-3);
      const maxRecent = Math.max(...recent3);
      const minRecent = Math.min(...recent3);
      const bestEver = Math.max(...scoreHistory);

      // Stagnant: all recent scores within 1 point AND below threshold
      if (maxRecent - minRecent <= 1 && maxRecent < threshold) {
        // Check if score is close enough to threshold (within 1 point)
        if (maxRecent >= threshold - 1) {
          // Accept near-threshold after stagnation — score 7 when threshold is 8
          console.log(`    [plan] Task ${task.id} — Score stagnant at ${maxRecent} (near threshold ${threshold}), ACCEPTING to avoid thrashing`);
          return { approved: true, executionPrompt: bestPrompt || executionPrompt, score: bestScore, rounds: round, workerType, nearThreshold: true };
        } else {
          // Bail early — this worker type isn't converging
          console.log(`    [plan] Task ${task.id} — Score stagnant at ${minRecent}-${maxRecent} after ${round} rounds, bailing for worker swap`);
          return { approved: false, error: `Planning stagnant: scores [${recent3.join(',')}] after ${round} rounds`, score: bestEver, rounds: round, workerType, stagnant: true };
        }
      }
    }

    if (lastScore >= threshold) {
      console.log(`    [plan] Task ${task.id} — APPROVED ✓ (score ${lastScore}, round ${round}, ${workerType})`);
      return { approved: true, executionPrompt, score: lastScore, rounds: round, workerType };
    }

    if (round < maxRounds) {
      console.log(`    [plan] Task ${task.id} — Refining (score ${lastScore} < ${threshold})`);

      // Regression protection: if the latest score dropped below the best,
      // refine from the best-scoring version instead of the regressed one.
      let planToRefine = currentPlan;
      if (lastScore < bestScore && bestPlan) {
        console.log(`    [plan] Task ${task.id} — Score regressed (${lastScore} < best ${bestScore}), reverting to best plan`);
        planToRefine = bestPlan;
      }

      // The critic's REFINEMENT_SUGGESTIONS are already actionable. Pass them
      // directly instead of burning 30-60s on a followup call that lacks plan context.
      const enhancedFeedback = critique.feedback;

      // Include score history context in refinement for smarter iteration
      const historyContext = `\n\n[SCORE HISTORY: ${scoreHistory.map((s, i) => `R${i+1}=${s}`).join(', ')}. ` +
        `Current approach is ${lastScore < Math.max(...scoreHistory) ? 'REGRESSING' : 'STABLE'}. ` +
        `Needs ${threshold - lastScore} more points to pass.]`;

      const prevPrompt = executionPrompt;
      const refined = await runRefinement(planToRefine, enhancedFeedback + historyContext, task, projectRoot, logsDir, round, { visible, workerType, model, timeout: planTimeout, taskFilePath, fallbackWorkerType, fallbackModel, workerMode });

      // Empty refinement detection: if the worker returned nothing (transient failure),
      // bail immediately so the pipeline can retry with a different worker type
      if (!refined.plan || refined.plan.trim().length < 50) {
        console.log(`    [plan] Task ${task.id} — ⚠ EMPTY REFINEMENT OUTPUT (${workerType} worker failure) — bailing for retry`);
        return { approved: false, error: `Refinement ${workerType} worker returned empty output after retries`, score: bestScore, rounds: round, workerType, stagnant: true };
      }

      // Drift detection: if the execution prompt didn't change (or vanished),
      // the refinement failed structurally — the model described fixes in prose
      // but didn't actually update the code. Fall back to best plan.
      const newPrompt = refined.executionPrompt;
      if (prevPrompt && (!newPrompt || newPrompt.trim() === prevPrompt.trim())) {
        console.log(`    [plan] Task ${task.id} — ⚠ Execution prompt unchanged after refinement, keeping best plan`);
        if (bestPlan && bestPrompt) {
          currentPlan = bestPlan;
          executionPrompt = bestPrompt;
        }
        // Don't update currentPlan from this failed refinement
      } else {
        currentPlan = refined.plan;
        executionPrompt = refined.executionPrompt;
      }
    }
  }

  console.log(`    [plan] Task ${task.id} — NOT APPROVED after ${maxRounds} rounds (best: ${bestScore})`);
  return { approved: false, executionPrompt: bestPrompt || executionPrompt, score: bestScore, rounds: round, workerType };
}

// ─── EXECUTOR ──────────────────────────────────────────────────

/**
 * Start task execution in a worktree (non-blocking).
 * Pipes the execution prompt via stdin to avoid cmd line limits.
 * Returns a process handle for tracking.
 */
async function startExecutionTerminal(taskId, executionPrompt, worktreePath, executorType, logsDir, opts = {}) {
  const worker = new TerminalWorker();
  const taskLogDir = join(logsDir, `task-${taskId.replace('.', '-')}`);
  mkdirSync(taskLogDir, { recursive: true });

  const logFile = join(taskLogDir, 'execution.log');
  const liveLogFile = join(taskLogDir, 'execution-live.log');

  const liveStream = createWriteStream(liveLogFile, { flags: 'w' });
  liveStream.write(`[${new Date().toISOString()}] Executing task ${taskId} (${executorType})\n`);
  liveStream.write(`Worktree: ${worktreePath}\n`);
  liveStream.write(`${'─'.repeat(60)}\n`);

  const safeReadText = (path) => {
    try {
      if (!existsSync(path)) return '';
      return readFileSync(path, 'utf-8');
    } catch {
      return '';
    }
  };

  const handle = {
    pid: null,
    process: null,
    taskId,
    worktreePath,
    executorType,
    timeout: opts.timeout || 900000,
    startedAt: Date.now(),
    lastOutputAt: Date.now(),
    exitCode: null,
    getOutput: () => {
      let stdout = '';
      if (executorType === 'codex') {
        stdout = safeReadText(worker.outputPath);
        if (!stdout) stdout = safeReadText(worker.codexStdoutPath);
      } else {
        stdout = safeReadText(worker.outputPath);
      }
      const stderr = safeReadText(worker.stderrPath);
      return { stdout, stderr };
    },
    kill: () => worker.kill(),
    _worker: worker,
  };

  try {
    await worker.spawn(executionPrompt, {
      workerType: executorType,
      model: opts.model,
      cwd: worktreePath,
      permissionMode: 'bypassPermissions',
      visible: opts.visible,
      taskId,
      role: 'executor',
    });
  } catch (err) {
    try { liveStream.write(`\n[spawn error] ${err.message}\n`); } catch {}
    liveStream.end();
    throw err;
  }

  handle.pid = worker.pid;
  handle.startedAt = Date.now();
  handle.lastOutputAt = Date.now();

  const livenessPath = (executorType === 'codex') ? worker.codexStdoutPath : worker.outputPath;
  let lastStdoutSize = 0;
  let lastStderrSize = 0;

  const monitor = setInterval(() => {
    let stdoutDelta = '';
    let stderrDelta = '';

    try {
      if (existsSync(livenessPath)) {
        const buf = readFileSync(livenessPath);
        if (buf.length > lastStdoutSize) {
          stdoutDelta = buf.slice(lastStdoutSize).toString('utf-8');
          lastStdoutSize = buf.length;
          handle.lastOutputAt = Date.now();
        }
      }
    } catch {}

    try {
      if (existsSync(worker.stderrPath)) {
        const buf = readFileSync(worker.stderrPath);
        if (buf.length > lastStderrSize) {
          stderrDelta = buf.slice(lastStderrSize).toString('utf-8');
          lastStderrSize = buf.length;
          handle.lastOutputAt = Date.now();
        }
      }
    } catch {}

    if (stdoutDelta) liveStream.write(stdoutDelta);
    if (stderrDelta) liveStream.write(`[stderr] ${stderrDelta}`);

    if (existsSync(worker.donePath)) {
      clearInterval(monitor);
      let exitCode = 0;
      try {
        const status = JSON.parse(readFileSync(worker.statusPath, 'utf-8'));
        if (typeof status.exitCode === 'number') exitCode = status.exitCode;
      } catch {}
      handle.exitCode = exitCode;

      const durationSec = ((Date.now() - handle.startedAt) / 1000).toFixed(1);
      const { stdout, stderr } = handle.getOutput();
      try {
        writeFileSync(logFile,
          `EXIT CODE: ${exitCode}\nDURATION: ${durationSec}s\n\n` +
          `--- STDOUT ---\n${stdout}\n\n--- STDERR ---\n${stderr}`,
          'utf-8');
      } catch {}

      if (stderr && stderr.length > 0) {
        try { writeFileSync(join(taskLogDir, 'execution-stderr.txt'), stderr, 'utf-8'); } catch {}
      }

      try { liveStream.write(`\n${'─'.repeat(60)}\n[exit code: ${exitCode}] Duration: ${durationSec}s\n`); } catch {}
      liveStream.end();
    }
  }, 2000);

  runningProcesses.set(taskId, handle);
  console.log(`    [exec] Task ${taskId} started (PID: ${handle.pid}, type: ${executorType})`);
  console.log(`    [log]  Live: ${liveLogFile}`);

  return handle;
}

// ─── PTY-BASED EXECUTION (NON-BLOCKING) ──────────────────────

async function startExecutionPty(taskId, executionPrompt, worktreePath, executorType, logsDir, opts = {}) {
  const worker = new PtyWorker();
  const taskLogDir = join(logsDir, `task-${taskId.replace('.', '-')}`);
  mkdirSync(taskLogDir, { recursive: true });

  const logFile = join(taskLogDir, 'execution.log');
  const liveLogFile = join(taskLogDir, 'execution-live.log');

  const liveStream = createWriteStream(liveLogFile, { flags: 'w' });
  liveStream.write(`[${new Date().toISOString()}] Executing task ${taskId} (${executorType}) [PTY mode]\n`);
  liveStream.write(`Worktree: ${worktreePath}\n`);
  liveStream.write(`${'─'.repeat(60)}\n`);

  const handle = {
    pid: null,
    process: null,
    taskId,
    worktreePath,
    executorType,
    timeout: opts.timeout || 900000,
    startedAt: Date.now(),
    lastOutputAt: Date.now(),
    exitCode: null,
    getOutput: () => {
      let stdout = cleanPtyOutput(worker.stdout || '');
      // For codex: prefer the -o output file
      if (executorType === 'codex' && worker.codexOutputPath) {
        try {
          if (existsSync(worker.codexOutputPath)) {
            const fileOutput = readFileSync(worker.codexOutputPath, 'utf-8');
            if (fileOutput.length > 0) stdout = fileOutput;
          }
        } catch {}
      }
      return { stdout, stderr: worker.stderr || '' };
    },
    kill: () => worker.kill(),
    _worker: worker,
  };

  try {
    await worker.spawn(executionPrompt, {
      workerType: executorType,
      model: opts.model,
      cwd: worktreePath,
      permissionMode: 'bypassPermissions',
      visible: opts.visible,
      taskId,
      role: 'executor',
    });
  } catch (err) {
    try { liveStream.write(`\n[spawn error] ${err.message}\n`); } catch {}
    liveStream.end();
    throw err;
  }

  handle.pid = worker.pid;
  handle.startedAt = Date.now();
  handle.lastOutputAt = Date.now();

  // Track last known output length for delta streaming to live log
  let lastStreamedLength = 0;

  const monitor = setInterval(() => {
    // Stream new output deltas to live log file
    const currentOutput = worker.stdout || '';
    if (currentOutput.length > lastStreamedLength) {
      const delta = currentOutput.slice(lastStreamedLength);
      lastStreamedLength = currentOutput.length;
      handle.lastOutputAt = Date.now();
      try {
        liveStream.write(cleanPtyOutput(delta));
      } catch {}
    }

    // Check if process exited
    if (worker.exited) {
      clearInterval(monitor);
      handle.exitCode = worker.exitCode ?? 0;

      const durationSec = ((Date.now() - handle.startedAt) / 1000).toFixed(1);
      const { stdout, stderr } = handle.getOutput();
      try {
        writeFileSync(logFile,
          `EXIT CODE: ${handle.exitCode}\nDURATION: ${durationSec}s\n\n` +
          `--- STDOUT ---\n${stdout}\n\n--- STDERR ---\n${stderr}`,
          'utf-8');
      } catch {}

      try { liveStream.write(`\n${'─'.repeat(60)}\n[exit code: ${handle.exitCode}] Duration: ${durationSec}s\n`); } catch {}
      liveStream.end();
    }
  }, 2000);  // Same 2s interval as startExecutionTerminal

  runningProcesses.set(taskId, handle);
  console.log(`    [exec] Task ${taskId} started via PTY (PID: ${worker.pid}, type: ${executorType})`);
  console.log(`    [log]  Live: ${liveLogFile}`);

  return handle;
}

export async function startExecution(taskId, executionPrompt, worktreePath, executorType, logsDir, { visible = false, model = 'opus', timeout = 900000, workerMode = 'pipe' } = {}) {
  const taskLogDir = join(logsDir, `task-${taskId.replace('.', '-')}`);
  mkdirSync(taskLogDir, { recursive: true });
  const logFile = join(taskLogDir, 'execution.log');
  const liveLogFile = join(taskLogDir, 'execution-live.log');

  if (workerMode === 'pty') {
    return startExecutionPty(taskId, executionPrompt, worktreePath, executorType, logsDir, { visible, model, timeout });
  }
  if (workerMode === 'terminal') {
    return startExecutionTerminal(taskId, executionPrompt, worktreePath, executorType, logsDir, { visible, model, timeout });
  }

  // Create real-time log stream
  const logStream = createWriteStream(liveLogFile, { flags: 'w' });
  logStream.write(`[${new Date().toISOString()}] Executing task ${taskId} (${executorType})\n`);
  logStream.write(`Worktree: ${worktreePath}\n`);
  logStream.write(`${'─'.repeat(60)}\n`);

  let proc;
  if (executorType === 'cc' || executorType === 'codex') {
    if (executorType === 'cc') {
      // Write prompt to file first
      const promptFile = join(taskLogDir, 'cc-exec-prompt.txt');
      writeFileSync(promptFile, executionPrompt, 'utf-8');

      const ccArgs = [
        '--print',
        '--permission-mode', 'bypassPermissions',
        '--model', model,
        '--output-format', 'text',
      ];
      // Shell-based input redirection — fd inheritance is BROKEN on Windows
      const ccArgStr = ccArgs.map(a => `"${a}"`).join(' ');
      const shellCmd = `"${CLAUDE}" ${ccArgStr} < "${promptFile}"`;
      proc = spawn('cmd.exe', ['/c', shellCmd], {
        cwd: worktreePath,
        windowsHide: !visible,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, FORCE_COLOR: '0' },
      });
      console.error(`    [exec-cc-spawn] PID=${proc.pid} model=${model} prompt=${promptFile} (${executionPrompt.length} chars)`);
    } else {
      const promptFile = join(taskLogDir, 'codex-prompt.txt');
      writeFileSync(promptFile, executionPrompt, 'utf-8');

      const outputFile = join(taskLogDir, 'codex-output.txt');
      // Split "gpt-5.3-codex xhigh" into model + reasoning effort
      const codexArgs = [
        CODEX_JS,
        'exec',
        '-',  // read prompt from stdin
      ];
      if (model) {
        const parts = model.trim().split(/\s+/);
        codexArgs.push('-m', parts[0]);
        if (parts[1]) codexArgs.push('-c', `model_reasoning_effort="${parts[1]}"`);
      }
      codexArgs.push('--full-auto', '-C', worktreePath, '-o', outputFile);

      // Shell-based input redirection — fd inheritance is BROKEN on Windows
      const codexArgStr = codexArgs.map(a => `"${a}"`).join(' ');
      const execShellCmd = `"${NODE}" ${codexArgStr} < "${promptFile}"`;
      proc = spawn('cmd.exe', ['/c', execShellCmd], {
        cwd: worktreePath,
        windowsHide: !visible,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, FORCE_COLOR: '0' },
      });
      console.error(`    [exec-codex-spawn] PID=${proc.pid} model=${model} prompt=${promptFile} (${executionPrompt.length} chars)`);
    }
  }

  // Open a tail window if visible mode
  if (visible) {
    openTailWindow(liveLogFile, `Exec ${taskId}`);
  }

  // Collect output + stream to log file
  let stdout = '';
  let stderr = '';

  proc.stdout.on('data', (data) => {
    const chunk = data.toString();
    stdout += chunk;
    handle.lastOutputAt = Date.now();
    logStream.write(chunk);
  });

  proc.stderr.on('data', (data) => {
    const chunk = data.toString();
    stderr += chunk;
    handle.lastOutputAt = Date.now();
    logStream.write(`[stderr] ${chunk}`);
  });

  const handle = {
    pid: proc.pid,
    process: proc,
    taskId,
    worktreePath,
    executorType,
    timeout,
    startedAt: Date.now(),
    lastOutputAt: Date.now(),
    exitCode: null,
    getOutput: () => ({ stdout, stderr }),
  };

  proc.on('exit', (code) => {
    handle.exitCode = code;
    logStream.write(`\n${'─'.repeat(60)}\n[exit code: ${code}] Duration: ${((Date.now() - handle.startedAt) / 1000).toFixed(1)}s\n`);
    logStream.end();
    try {
      writeFileSync(logFile,
        `EXIT CODE: ${code}\nDURATION: ${((Date.now() - handle.startedAt) / 1000).toFixed(1)}s\n\n` +
        `--- STDOUT ---\n${stdout}\n\n--- STDERR ---\n${stderr}`,
        'utf-8');
    } catch {}
  });

  runningProcesses.set(taskId, handle);
  console.log(`    [exec] Task ${taskId} started (PID: ${proc.pid}, type: ${executorType})`);
  console.log(`    [log]  Live: ${liveLogFile}`);

  return handle;
}

/**
 * Check if a task's execution has completed.
 */
export function checkExecution(taskId) {
  const handle = runningProcesses.get(taskId);
  if (!handle) return { done: true, exitCode: -1, stdout: '', stderr: 'No process found' };

  if (handle.exitCode !== null) {
    const output = handle.getOutput();
    runningProcesses.delete(taskId);
    if (handle._worker) {
      try { handle._worker.cleanup(); } catch {}
    }
    return { done: true, exitCode: handle.exitCode, ...output };
  }

  // Timeout: configurable, stored on handle at spawn time
  const execTimeout = handle.timeout || 900000;
  if (Date.now() - handle.startedAt > execTimeout) {
    try {
      if (handle.kill) {
        handle.kill();
      } else if (handle.process) {
        handle.process.kill();
      }
    } catch {}
    const output = handle.getOutput();
    runningProcesses.delete(taskId);
    if (handle._worker) {
      try { handle._worker.cleanup(); } catch {}
    }
    return { done: true, exitCode: -2, ...output, stderr: output.stderr + '\nKilled: execution timeout (15 min)' };
  }

  return { done: false };
}

/**
 * Kill a running execution.
 */
export function killExecution(taskId) {
  const handle = runningProcesses.get(taskId);
  if (handle && handle.exitCode === null) {
    try {
      if (handle.kill) {
        handle.kill();
      } else if (handle.process) {
        handle.process.kill();
      }
    } catch {}
    runningProcesses.delete(taskId);
  }
}

/**
 * Check if a PID is still running (Windows).
 */
function isPidRunning(pid) {
  if (!pid) return false;
  try {
    const result = execSync(`tasklist /FI "PID eq ${pid}" /NH`, {
      encoding: 'utf-8', timeout: 5000, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
    return result.includes(String(pid));
  } catch {
    return false;
  }
}

/**
 * Detect stale executors — running processes with no output for too long.
 * Returns array of { taskId, silenceMs, totalMs } for stale processes.
 *
 * IMPORTANT: `claude --print` buffers ALL output until completion — zero
 * intermediate output is expected. A silent-but-alive process is NOT stale;
 * only kill it when it exceeds its own execution timeout.
 *
 * @param {number} maxSilenceMs — max silence before considered stale (default: 15 min)
 * @param {number} minRuntimeMs — minimum runtime before checking staleness (default: 3 min)
 */
export function getStaleExecutions(maxSilenceMs = 900000, minRuntimeMs = 180000) {
  const stale = [];
  const now = Date.now();
  for (const [taskId, handle] of runningProcesses.entries()) {
    if (handle.exitCode !== null) continue; // Already finished
    const totalMs = now - handle.startedAt;
    const silenceMs = now - (handle.lastOutputAt || handle.startedAt);
    // Only flag as stale if it's been running long enough AND has been silent
    if (totalMs > minRuntimeMs && silenceMs > maxSilenceMs) {
      // PID liveness check: if process is still alive, it's working, not stale.
      // claude --print buffers all output — silence is expected.
      if (handle.pid && isPidRunning(handle.pid)) {
        const execTimeout = handle.timeout || 900000;
        if (totalMs < execTimeout) {
          // Log for visibility (not every poll, just when first crossing silence threshold)
          if (silenceMs < maxSilenceMs + 30000) {
            console.log(`  ⏳ ${taskId} — silent ${(silenceMs/1000).toFixed(0)}s but PID ${handle.pid} alive (timeout in ${((execTimeout - totalMs)/1000).toFixed(0)}s)`);
          }
          continue; // Let the normal timeout in checkExecution() handle it
        }
      }
      stale.push({ taskId, silenceMs, totalMs, pid: handle.pid });
    }
  }
  return stale;
}

// ─── VERIFIER ──────────────────────────────────────────────────

/**
 * Run verification commands in a worktree.
 * @returns {{ pass: boolean, output: string }}
 */
export function runVerification(worktreePath, verifyCmds) {
  const commands = Array.isArray(verifyCmds) ? verifyCmds : [verifyCmds || 'node tests/run-all.js'];
  const results = [];

  for (const cmd of commands) {
    try {
      const output = execSync(cmd, {
        cwd: worktreePath,
        encoding: 'utf-8',
        timeout: 120000,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      results.push({ cmd, pass: true, output });
    } catch (e) {
      results.push({
        cmd,
        pass: false,
        output: (e.stdout || '') + '\n' + (e.stderr || '') + '\n' + (e.message || ''),
      });
    }
  }

  const allPassed = results.every(r => r.pass);
  const output = results.map(r => `[${r.pass ? 'PASS' : 'FAIL'}] ${r.cmd}\n${r.output}`).join('\n\n');

  return { pass: allPassed, output, results };
}

/**
 * Run Codex code review on a worktree branch.
 * Uses `codex exec` with a review-focused prompt to analyze the diff against main.
 * Returns review output string. Non-blocking and failure-safe.
 */
export async function runCodexReview(worktreePath, taskId, logsDir, { model = 'gpt-5.3-codex xhigh', timeout = 180000 } = {}) {
  const taskLogDir = join(logsDir, `task-${taskId.replace('.', '-')}`);
  mkdirSync(taskLogDir, { recursive: true });
  const logFile = join(taskLogDir, 'codex-review-live.log');

  const reviewPrompt = `Review the git changes in this branch compared to HEAD~1 or main. 
Run: git diff HEAD~1 --stat && git diff HEAD~1
Then analyze:
1. Are there any bugs or logic errors?
2. Are there any security concerns?  
3. Is error handling adequate?
4. Are there any missing edge cases?
5. Does the code follow the project's patterns?

Provide a concise review with PASS/FAIL verdict on the first line.`;

  try {
    const output = await invokeCodexHeadless(reviewPrompt, {
      cwd: worktreePath,
      timeout,
      logFile,
      model,
      permissionMode: 'plan', // read-only sandbox for review
    });

    writeFileSync(join(taskLogDir, 'codex-review.md'), output, 'utf-8');
    console.log(`    [review] ${taskId} — Codex review complete (${output.length} chars)`);
    return output;
  } catch (e) {
    console.error(`    [review] ${taskId} — Codex review failed: ${e.message}`);
    return null; // Non-blocking — review failure doesn't block the pipeline
  }
}

/**
 * Generate a fix prompt from verification failure context.
 * Includes attempt tracking and previous failure context to avoid repeating mistakes.
 */
export function generateFixPrompt(task, execOutput, verifyOutput) {
  const attempt = (task.execAttempts || 0) + 1;
  const maxAttempts = 4; // from config default

  let retryContext = '';
  if (attempt > 1) {
    retryContext = `
⚠️ THIS IS RETRY ATTEMPT ${attempt}/${maxAttempts}
Previous attempts failed the same verification. You MUST take a DIFFERENT approach.
- Do NOT repeat the same changes that failed before
- READ the current file state first — previous attempts may have partially modified files
- If the same test keeps failing, investigate WHY the test expects what it expects
- Consider that the test might be correct and your approach might be fundamentally wrong
`;
  }

  return `You are fixing a task that failed verification.

TASK: ${task.id} — ${task.title}
PROJECT ROOT: ${task.worktree || 'current directory'}
${retryContext}
ORIGINAL EXECUTION PROMPT:
---
${(task.executionPrompt || task.prompt || '').substring(0, 5000)}
---

EXECUTION OUTPUT (last 3000 chars):
---
${(execOutput || '').slice(-3000)}
---

VERIFICATION FAILURE:
---
${(verifyOutput || '').slice(-2000)}
---

IMPORTANT STEPS:
1. First, READ the files that were modified or should have been modified — they may be in a partially-modified state from previous attempts
2. READ the test files to understand what the verification expects
3. Run \`git diff\` to see what changes exist from previous attempts
4. Identify the SPECIFIC mismatch between what exists and what's expected
5. Make TARGETED fixes — do not rewrite entire files unless necessary
6. Run the verification command after making changes to confirm the fix works

${attempt > 2 ? 'CRITICAL: You have failed ' + (attempt - 1) + ' times. Step back and reconsider the entire approach. The issue may be architectural, not just a code bug.' : ''}
Fix the issues. Focus ONLY on making the verification pass.
Do not refactor or change unrelated code.`;
}
