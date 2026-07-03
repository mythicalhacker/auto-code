// pty-workers.mjs — PTY-based worker for Windows ConPTY
// Uses node-pty to spawn real pseudo-terminals, eliminating both
// the pipe race condition and file I/O polling overhead.

import { createRequire } from 'module';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import {
  writeFileSync, readFileSync, existsSync, mkdirSync, unlinkSync,
} from 'fs';
import { tmpdir } from 'os';
import { execSync } from 'child_process';

const __dirname = dirname(fileURLToPath(import.meta.url));

// ─── node-pty import (CommonJS only) ──────────────────────────
// node-pty does NOT support ESM import. Must use createRequire bridge.
let pty;
try {
  const require = createRequire(import.meta.url);
  pty = require('node-pty');
} catch (err) {
  console.error(`[pty-workers] node-pty failed to load: ${err.message}`);
  console.error('[pty-workers] Run: cd <path-to>\\Auto_Code && npm install node-pty');
  pty = null;
}

// ─── Tool paths (must match runner.mjs and terminal-workers.mjs) ──
const CLAUDE = process.env.CLAUDE_CLI || `${process.env.USERPROFILE}\\.local\\bin\\claude.exe`;
const CODEX_JS = process.env.CODEX_JS || `${process.env.APPDATA}\\npm\\node_modules\\@openai\\codex\\bin\\codex.js`;
const NODE = 'C:\\Program Files\\nodejs\\node.exe';

// ─── Configuration ────────────────────────────────────────────
const PTY_COLS = 200;           // Wide to prevent line wrapping
const PTY_ROWS = 50;
const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;  // 10MB max buffer
const DRAIN_TIMEOUT_MS = 500;   // Wait for final data after exit event
const LIVENESS_CHECK_MS = 5000; // How often to check for staleness

// ─── Utilities ────────────────────────────────────────────────

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Synchronous check: is node-pty available?
 * Used by invokeHeadless() for synchronous routing decisions
 * BEFORE any async code executes.
 */
function isPtyAvailable() {
  return pty !== null;
}

/**
 * Write file with retry logic for Windows Defender interference.
 * Mirrors atomicWrite() from terminal-workers.mjs.
 */
async function atomicWrite(filePath, data, maxRetries = 5) {
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      writeFileSync(filePath, data, 'utf-8');
      return;
    } catch (err) {
      const code = err && err.code;
      if (['EPERM', 'EBUSY', 'EACCES'].includes(code) && attempt < maxRetries - 1) {
        await delay(50 * Math.pow(2, attempt));
        continue;
      }
      throw err;
    }
  }
}

/**
 * Escape a string for use as a cmd.exe argument (double-quote wrapping).
 * Mirrors escapeCmdArg() from terminal-workers.mjs.
 */
function escapeCmdArg(arg) {
  const escaped = String(arg).replace(/"/g, '""');
  return `"${escaped}"`;
}

/**
 * Strip ANSI escape codes from PTY output.
 *
 * ConPTY on Windows produces cursor positioning sequences even with
 * NO_COLOR=1, FORCE_COLOR=0, and TERM=dumb. This function handles:
 * - CSI sequences (colors, cursor movement): ESC[...
 * - OSC sequences (window titles): ESC]...ST
 * - DEC private mode set/reset: ESC[?...h / ESC[?...l
 * - Cursor save/restore: ESC 7 / ESC 8 / ESC[s / ESC[u
 * - ConPTY-specific cursor positioning
 */
function stripAnsi(str) {
  return str
    // CSI sequences: ESC[ ... (parameter bytes) (final byte)
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    // OSC sequences: ESC] ... (terminated by BEL or ST)
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    // Two-character escape sequences: ESC + single char
    .replace(/\x1b[78DMHNOPcn><=]/g, '')
    // ESC( and ESC) character set selection
    .replace(/\x1b[()][AB012]/g, '')
    // Any remaining ESC sequences we missed
    .replace(/\x1b[^[\]()][^\x1b]*/g, '')
    // Bare ESC at end of string
    .replace(/\x1b$/g, '')
    // C1 control codes (0x80-0x9F range, rare but possible)
    .replace(/[\x80-\x9f]/g, '');
}

/**
 * Normalize PTY output:
 * - Strip ANSI codes
 * - Normalize \r\n to \n (ConPTY always produces \r\n on Windows)
 * - Remove stray \r
 * - Collapse excessive blank lines
 */
function cleanPtyOutput(raw) {
  let cleaned = stripAnsi(raw);
  cleaned = cleaned.replace(/\r\n/g, '\n');
  cleaned = cleaned.replace(/\r/g, '');
  cleaned = cleaned.replace(/\n{3,}/g, '\n\n');
  return cleaned;
}

// ─── Global Worker Tracker ────────────────────────────────────
// Tracks all active PtyWorker instances for cleanup on shutdown.

const activePtyWorkers = new Set();

class PtyWorkerTracker {
  /**
   * Install shutdown handlers to kill all PTY workers on process exit.
   * Call once from pipeline.mjs (same pattern as TerminalWorkerManager).
   */
  static installShutdownHandler() {
    let handled = false;
    const shutdownHandler = (signal) => {
      if (handled) return;
      handled = true;
      console.error(`\n  [pty] Received ${signal} - killing PTY workers...`);
      let killed = 0;
      for (const worker of activePtyWorkers) {
        try {
          worker.kill();
          killed++;
        } catch {}
      }
      activePtyWorkers.clear();
      console.error(`  [pty] Killed ${killed} PTY worker(s)`);
    };

    process.on('SIGINT', () => { shutdownHandler('SIGINT'); process.exit(130); });
    process.on('SIGTERM', () => { shutdownHandler('SIGTERM'); process.exit(143); });
    process.on('exit', (code) => {
      if (code !== 0 && code !== 130 && code !== 143) {
        shutdownHandler('exit');
      }
    });
  }
}

// ─── PtyWorker Class ──────────────────────────────────────────

class PtyWorker {
  constructor() {
    this.id = `pty-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    this.ptyProcess = null;
    this.pid = null;
    this.startedAt = null;
    this.workerType = null;

    // Output buffering
    this.stdout = '';
    this.stderr = '';              // PTY merges stderr into stdout — stays empty for PTY
    this.rawBytes = 0;
    this.exitCode = null;
    this.exited = false;
    this.lastOutputAt = null;

    // Exit coordination (promise-based, not polling)
    this._exitPromiseResolve = null;
    this._exitPromise = new Promise(resolve => {
      this._exitPromiseResolve = resolve;
    });

    // Temp file paths for cleanup
    this.promptFile = null;
    this.wrapperFile = null;
    this.codexOutputPath = null;
  }

  /**
   * Spawn a CLI tool via PTY.
   *
   * @param {string} prompt - Full prompt text
   * @param {object} opts
   * @param {'cc'|'codex'} opts.workerType
   * @param {string} opts.model - e.g., 'opus', 'opus', 'gpt-5.3-codex xhigh'
   * @param {string} opts.cwd - Working directory
   * @param {string} [opts.permissionMode='bypassPermissions']
   * @param {string} [opts.taskId='']
   * @param {string} [opts.role='']
   */
  async spawn(prompt, opts = {}) {
    const {
      workerType,
      model,
      cwd,
      permissionMode = 'bypassPermissions',
      taskId = '',
      role = '',
    } = opts;

    if (!pty) {
      throw new Error('node-pty is not available. Install it with: cd <path-to>\\Auto_Code && npm install node-pty');
    }
    if (!workerType) throw new Error('spawn() requires opts.workerType');
    if (!cwd || !existsSync(cwd)) throw new Error(`spawn() cwd does not exist: ${cwd}`);

    this.workerType = workerType;

    // Write prompt to temp file
    const promptFile = join(tmpdir(), `pty-${this.id}-prompt.txt`);
    await atomicWrite(promptFile, prompt);
    this.promptFile = promptFile;

    // Build CLI command string
    let cliCmd = '';

    if (workerType === 'cc') {
      if (!model) throw new Error('spawn() requires opts.model for Claude');
      cliCmd = `${escapeCmdArg(CLAUDE)} --print --permission-mode ${permissionMode} --model ${model} --output-format text < ${escapeCmdArg(promptFile)}`;

    } else if (workerType === 'codex') {
      const parts = (model || '').trim().split(/\s+/).filter(Boolean);
      const modelName = parts[0] || '';
      const reasoningEffort = parts[1] || '';
      const reasoningArg = reasoningEffort ? `-c model_reasoning_effort="${reasoningEffort}"` : '';
      const sandboxArg = permissionMode === 'plan' ? '--sandbox read-only' : '--full-auto';

      const codexOutputFile = join(tmpdir(), `pty-${this.id}-codex-output.txt`);
      this.codexOutputPath = codexOutputFile;

      cliCmd = `${escapeCmdArg(NODE)} ${escapeCmdArg(CODEX_JS)} exec -` +
        `${modelName ? ` -m ${modelName}` : ''}` +
        `${reasoningArg ? ` ${reasoningArg}` : ''}` +
        ` ${sandboxArg} -C ${escapeCmdArg(cwd)} -o ${escapeCmdArg(codexOutputFile)}` +
        ` < ${escapeCmdArg(promptFile)}`;

    } else {
      throw new Error(`Unknown workerType: ${workerType}`);
    }

    // Create wrapper .cmd file with @echo off
    // KEY DESIGN: Wrapper eliminates cmd.exe echo entirely — no echo stripping needed.
    // Same pattern as terminal mode's worker-wrapper.cmd + invoke.cmd.
    const wrapperFile = join(tmpdir(), `pty-${this.id}-wrapper.cmd`);
    const wrapperContent = [
      '@echo off',
      'chcp 65001 >nul 2>nul',     // UTF-8 codepage
      `cd /d ${escapeCmdArg(cwd)}`, // Set working directory
      cliCmd,                        // The actual command
    ].join('\r\n') + '\r\n';
    await atomicWrite(wrapperFile, wrapperContent);
    this.wrapperFile = wrapperFile;

    // Spawn PTY process
    this.ptyProcess = pty.spawn('cmd.exe', ['/c', wrapperFile], {
      name: 'xterm-256color',
      cols: PTY_COLS,
      rows: PTY_ROWS,
      cwd: cwd,
      env: {
        ...process.env,
        FORCE_COLOR: '0',
        NO_COLOR: '1',
        TERM: 'dumb',
      },
    });

    this.pid = this.ptyProcess.pid;
    this.startedAt = Date.now();
    this.lastOutputAt = Date.now();

    // Wire up event handlers
    this.ptyProcess.onData((data) => {
      this.rawBytes += data.length;
      if (this.rawBytes <= MAX_OUTPUT_BYTES) {
        this.stdout += data;
      }
      this.lastOutputAt = Date.now();
    });

    this.ptyProcess.onExit(({ exitCode }) => {
      this.exitCode = exitCode;
      this.exited = true;
      this._exitPromiseResolve({ exitCode });
    });

    // Register for global shutdown cleanup
    activePtyWorkers.add(this);

    if (taskId || role) {
      const label = [workerType, role, taskId].filter(Boolean).join(' ');
      console.error(`    [pty] Spawned ${label} (PID: ${this.pid})`);
    }
  }

  /**
   * Wait for the PTY process to complete.
   *
   * Uses promise-race architecture instead of polling:
   * - Exit promise resolves when the process exits
   * - Liveness checks run every LIVENESS_CHECK_MS (5s)
   * - Deadline checks enforce timeouts
   *
   * Returns: { output, stderr, exitCode, timedOut, duration }
   */
  async waitForDone(timeoutMs) {
    const startedAt = this.startedAt || Date.now();
    const baseTimeout = timeoutMs || 600000;
    let currentDeadline = startedAt + baseTimeout;
    const FIRST_OUTPUT_TIMEOUT_MS = 600000;
    const EXTENSION_MS = 600000;
    const STALE_SILENCE_MS = 600000;

    let lastKnownLength = 0;
    let lastSizeChangeAt = startedAt;
    let outputAppeared = false;

    const readResult = (timedOut = null) => {
      let output = this.stdout;

      // For codex, prefer the -o output file
      if (this.workerType === 'codex' && this.codexOutputPath) {
        try {
          if (existsSync(this.codexOutputPath)) {
            const fileOutput = readFileSync(this.codexOutputPath, 'utf-8');
            if (fileOutput.length > 0) output = fileOutput;
          }
        } catch {}
      }

      output = cleanPtyOutput(output);

      return {
        output,
        stderr: this.stderr,
        exitCode: this.exitCode ?? -1,
        timedOut,
        duration: Date.now() - startedAt,
      };
    };

    // Main wait loop: promise-race with periodic liveness checks
    while (true) {
      const raceResult = await Promise.race([
        this._exitPromise.then(() => 'exited'),
        delay(LIVENESS_CHECK_MS).then(() => 'check'),
      ]);

      if (raceResult === 'exited' || this.exited) {
        // Drain timeout: wait for final ConPTY data delivery.
        // Sliding window: reset timer if new data arrives.
        let drainStart = Date.now();
        let drainLength = this.stdout.length;
        while (Date.now() - drainStart < DRAIN_TIMEOUT_MS) {
          await delay(50);
          if (this.stdout.length > drainLength) {
            drainLength = this.stdout.length;
            drainStart = Date.now();
          }
        }
        return readResult(null);
      }

      // Liveness check
      const now = Date.now();
      const elapsed = now - startedAt;
      const currentLength = this.stdout.length;

      if (currentLength > lastKnownLength) {
        lastKnownLength = currentLength;
        lastSizeChangeAt = now;
        if (!outputAppeared && currentLength > 0) outputAppeared = true;
      }

      const silenceMs = now - lastSizeChangeAt;

      // First output timeout
      if (!outputAppeared && elapsed > FIRST_OUTPUT_TIMEOUT_MS) {
        if (elapsed > FIRST_OUTPUT_TIMEOUT_MS * 2) {
          this.kill();
          return readResult('first-output');
        }
        if (this.exited) return readResult('first-output');
      }

      // Stale timeout
      if (outputAppeared && silenceMs >= STALE_SILENCE_MS && elapsed > FIRST_OUTPUT_TIMEOUT_MS) {
        this.kill();
        return readResult('stale');
      }

      // Overall deadline
      if (now >= currentDeadline) {
        if (silenceMs < 30000 && outputAppeared) {
          currentDeadline = now + EXTENSION_MS;
        } else {
          this.kill();
          return readResult('timeout');
        }
      }
    }
  }

  /**
   * Kill the PTY process and its entire child process tree.
   */
  kill() {
    if (this.ptyProcess && !this.exited) {
      try { this.ptyProcess.kill(); } catch {}
    }

    // taskkill /T kills the entire tree (same as terminal mode).
    if (this.pid) {
      try {
        execSync(`taskkill /T /F /PID ${this.pid}`, {
          timeout: 5000,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch {}
    }
  }

  /**
   * Clean up temp files and deregister from global tracker.
   */
  cleanup() {
    activePtyWorkers.delete(this);
    if (this.promptFile) { try { unlinkSync(this.promptFile); } catch {} }
    if (this.wrapperFile) { try { unlinkSync(this.wrapperFile); } catch {} }
    if (this.codexOutputPath) { try { unlinkSync(this.codexOutputPath); } catch {} }
    if (this.ptyProcess) {
      try { this.ptyProcess.kill(); } catch {}
      this.ptyProcess = null;
    }
  }
}

export { PtyWorker, PtyWorkerTracker, activePtyWorkers, cleanPtyOutput, isPtyAvailable };
