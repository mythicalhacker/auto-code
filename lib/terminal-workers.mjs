
// terminal-workers.mjs - Terminal-based worker IPC for Windows

import { spawn, execSync } from 'child_process';
import { writeFileSync, readFileSync, existsSync, mkdirSync, statSync, readdirSync, rmSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const IPC_ROOT = 'C:\\tmp\\ipc';
const WRAPPER_CMD = join(__dirname, 'worker-wrapper.cmd');

// Tool paths (Windows-specific)
const CLAUDE = process.env.CLAUDE_CLI || `${process.env.USERPROFILE}\\.local\\bin\\claude.exe`;
const CODEX_JS = process.env.CODEX_JS || `${process.env.APPDATA}\\npm\\node_modules\\@openai\\codex\\bin\\codex.js`;
const NODE = 'C:\\Program Files\\nodejs\\node.exe';

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function syncSleep(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    try {
      execSync(`powershell -NoProfile -Command "Start-Sleep -Milliseconds ${ms}"`, { windowsHide: true });
    } catch {}
  }
}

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

function safeRead(path) {
  try {
    if (!existsSync(path)) return '';
    return readFileSync(path, 'utf-8');
  } catch {
    return '';
  }
}

function safeParseStatus(path) {
  try {
    if (!existsSync(path)) return {};
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    return {};
  }
}

function escapeCmdArg(arg) {
  const escaped = String(arg).replace(/"/g, '""');
  return `"${escaped}"`;
}

function isPidRunning(pid) {
  if (!pid) return false;
  try {
    const result = execSync(`tasklist /FI "PID eq ${pid}" /NH`, {
      encoding: 'utf-8',
      timeout: 5000,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return result.includes(String(pid));
  } catch {
    return false;
  }
}
class TerminalWorker {
  constructor() {
    this.id = `w-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    mkdirSync(IPC_ROOT, { recursive: true });
    this.dir = join(IPC_ROOT, this.id);
    mkdirSync(this.dir, { recursive: true });

    this.promptPath = join(this.dir, 'prompt.txt');
    this.outputPath = join(this.dir, 'output.txt');
    this.stderrPath = join(this.dir, 'stderr.txt');
    this.statusPath = join(this.dir, 'status.json');
    this.donePath = join(this.dir, '.done');
    this.codexStdoutPath = join(this.dir, 'codex-stdout.txt');

    this.pid = null;
    this.startedAt = null;
    this.workerType = null;
  }

  async spawn(prompt, opts = {}) {
    const {
      workerType,
      model,
      cwd,
      permissionMode = 'bypassPermissions',
      visible = false,
      taskId = '',
      role = '',
    } = opts;

    if (!workerType) {
      throw new Error('spawn() requires opts.workerType');
    }
    if (!cwd || !existsSync(cwd)) {
      throw new Error(`spawn() cwd does not exist: ${cwd}`);
    }

    this.workerType = workerType;

    await atomicWrite(this.promptPath, prompt);

    let cliCmd = '';
    let stdoutCapturePath = this.outputPath;

    if (workerType === 'cc') {
      if (!model) {
        throw new Error('spawn() requires opts.model for Claude');
      }
      cliCmd = `${escapeCmdArg(CLAUDE)} --print --permission-mode ${permissionMode} --model ${model} --output-format text`;
      stdoutCapturePath = this.outputPath;
    } else if (workerType === 'codex') {
      const parts = (model || '').trim().split(/\s+/).filter(Boolean);
      const modelName = parts[0] || '';
      const reasoningEffort = parts[1] || '';
      const reasoningArg = reasoningEffort ? `-c model_reasoning_effort="${reasoningEffort}"` : '';
      const sandboxArg = permissionMode === 'plan' ? '--sandbox read-only' : '--full-auto';
      cliCmd = `${escapeCmdArg(NODE)} ${escapeCmdArg(CODEX_JS)} exec -` +
        `${modelName ? ` -m ${modelName}` : ''}` +
        `${reasoningArg ? ` ${reasoningArg}` : ''}` +
        ` ${sandboxArg} -C ${escapeCmdArg(cwd)} -o ${escapeCmdArg(this.outputPath)}`;
      stdoutCapturePath = this.codexStdoutPath;
    } else {
      throw new Error(`Unknown workerType: ${workerType}`);
    }

    const cliCmdPath = join(this.dir, 'cli.cmd');
    writeFileSync(cliCmdPath, `@echo off\r\n${cliCmd}\r\n`, 'utf-8');

    const invokeCmdPath = join(this.dir, 'invoke.cmd');
    const roleLabel = role ? ` ${role}` : '';
    const taskLabel = taskId ? ` Task-${taskId}` : '';
    const title = `Worker-${this.id} [${workerType}]${roleLabel}${taskLabel}`;
    const invokeLines = [
      '@echo off',
      `${escapeCmdArg(WRAPPER_CMD)} ${escapeCmdArg(cwd)} ${escapeCmdArg(cliCmdPath)} ${escapeCmdArg(this.promptPath)} ` +
      `${escapeCmdArg(stdoutCapturePath)} ${escapeCmdArg(this.stderrPath)} ${escapeCmdArg(this.statusPath)} ${escapeCmdArg(this.donePath)} ` +
      `${escapeCmdArg(title)}`
    ];
    writeFileSync(invokeCmdPath, invokeLines.join('\r\n') + '\r\n', 'utf-8');

    const windowStyle = visible ? 'Normal' : 'Minimized';
    const safeInvokePath = invokeCmdPath.replace(/'/g, "''");
    const psCmd = `$p = Start-Process -FilePath cmd.exe -ArgumentList '/c','${safeInvokePath}' -WindowStyle ${windowStyle} -PassThru; Write-Output $p.Id`;

    let pid;
    try {
      pid = await new Promise((resolve, reject) => {
        let stdout = '';
        let stderr = '';
        let settled = false;
        const ps = spawn('powershell', ['-NoProfile', '-Command', psCmd], {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });

        const timeout = setTimeout(() => {
          if (settled) return;
          settled = true;
          try { ps.kill(); } catch {}
          reject(new Error('PowerShell PID capture timed out (30s)'));
        }, 30000);

        ps.stdout.on('data', d => { stdout += d.toString(); });
        ps.stderr.on('data', d => { stderr += d.toString(); });

        ps.on('error', (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          reject(err);
        });

        ps.on('exit', (code) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          const parsed = parseInt(stdout.trim(), 10);
          if (code === 0 && !Number.isNaN(parsed) && parsed > 0) {
            resolve(parsed);
          } else {
            reject(new Error(`PowerShell Start-Process failed (exit ${code}): ${stdout.trim()} ${stderr.trim()}`.trim()));
          }
        });
      });
    } catch (err) {
      try { this.cleanup(); } catch {}
      throw err;
    }

    this.pid = pid;
    this.startedAt = Date.now();

    const initialStatus = { pid: this.pid, startedAt: new Date().toISOString(), status: 'running' };
    try {
      await atomicWrite(this.statusPath, JSON.stringify(initialStatus));
    } catch {}
  }
  async waitForDone(timeoutMs) {
    const startedAt = this.startedAt || Date.now();
    const baseTimeout = timeoutMs || 600000;
    let currentDeadline = startedAt + baseTimeout;
    const FIRST_OUTPUT_TIMEOUT_MS = 600000;
    const EXTENSION_MS = 600000;
    const STALE_SILENCE_MS = 600000;

    const livenessPath = (this.workerType === 'codex') ? this.codexStdoutPath : this.outputPath;

    let lastLivenessSize = 0;
    let lastStderrSize = 0;
    let lastSizeChangeAt = startedAt;
    let outputAppeared = false;
    let pollCount = 0;

    const readResult = (timedOut = null) => {
      let output = '';
      if (this.workerType === 'codex') {
        output = safeRead(this.outputPath);
        if (!output) output = safeRead(this.codexStdoutPath);
      } else {
        output = safeRead(this.outputPath);
      }
      const stderr = safeRead(this.stderrPath);
      const status = safeParseStatus(this.statusPath);
      const exitCode = typeof status.exitCode === 'number' ? status.exitCode : -1;
      const duration = Date.now() - startedAt;
      return { output, stderr, exitCode, timedOut, duration };
    };

    while (true) {
      if (existsSync(this.donePath)) {
        return readResult(null);
      }

      pollCount += 1;

      try {
        const liveSize = existsSync(livenessPath) ? statSync(livenessPath).size : 0;
        const stderrSize = existsSync(this.stderrPath) ? statSync(this.stderrPath).size : 0;
        if (liveSize > lastLivenessSize || stderrSize > lastStderrSize) {
          lastLivenessSize = liveSize;
          lastStderrSize = stderrSize;
          lastSizeChangeAt = Date.now();
          if (!outputAppeared && (liveSize > 0 || stderrSize > 0)) {
            outputAppeared = true;
          }
        }
      } catch {}

      if (pollCount % 40 === 0) {
        const now = Date.now();
        const elapsed = now - startedAt;
        const silenceMs = now - lastSizeChangeAt;

        if (!outputAppeared && elapsed > FIRST_OUTPUT_TIMEOUT_MS) {
          // Before killing, check if the process is still alive — it may just be thinking
          if (!isPidRunning(this.pid)) {
            this.kill();
            return readResult('first-output');
          }
          // Process still alive but no output yet — only kill at 2x the timeout
          if (elapsed > FIRST_OUTPUT_TIMEOUT_MS * 2) {
            this.kill();
            return readResult('first-output');
          }
        }

        if (outputAppeared && silenceMs >= STALE_SILENCE_MS && elapsed > FIRST_OUTPUT_TIMEOUT_MS) {
          this.kill();
          return readResult('stale');
        }

        if (now >= currentDeadline) {
          if (silenceMs < 30000 && outputAppeared) {
            currentDeadline = now + EXTENSION_MS;
          } else {
            this.kill();
            return readResult('timeout');
          }
        }
      }

      await delay(250);
    }
  }
  kill() {
    if (!this.pid) return;
    try {
      execSync(`taskkill /T /F /PID ${this.pid}`, {
        timeout: 5000,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch {}

    try {
      const existing = safeParseStatus(this.statusPath);
      if (existing.exitCode === undefined) {
        const status = { pid: this.pid, exitCode: -1, completedAt: new Date().toISOString(), killed: true };
        writeFileSync(this.statusPath, JSON.stringify(status), 'utf-8');
      }
    } catch {
      try { writeFileSync(this.statusPath, JSON.stringify({ exitCode: -1 }), 'utf-8'); } catch {}
    }

    try { writeFileSync(this.donePath, '', 'utf-8'); } catch {}
  }

  cleanup() {
    try {
      rmSync(this.dir, { recursive: true, force: true });
    } catch (err) {
      if (err && (err.code === 'EBUSY' || err.code === 'EPERM')) {
        syncSleep(500);
        try { rmSync(this.dir, { recursive: true, force: true }); } catch {}
      }
    }
  }
}

class TerminalWorkerManager {
  initialize() {
    if (!existsSync(IPC_ROOT)) {
      mkdirSync(IPC_ROOT, { recursive: true });
    }
    this.cleanupStaleWorkers();
  }

  cleanupStaleWorkers() {
    let cleaned = 0;
    if (!existsSync(IPC_ROOT)) return cleaned;
    const dirs = readdirSync(IPC_ROOT, { withFileTypes: true }).filter(d => d.isDirectory());
    for (const dir of dirs) {
      const dirPath = join(IPC_ROOT, dir.name);
      const statusPath = join(dirPath, 'status.json');
      const donePath = join(dirPath, '.done');

      const doneExists = existsSync(donePath);
      if (doneExists) {
        try {
          rmSync(dirPath, { recursive: true, force: true });
          cleaned++;
        } catch (err) {
          if (err && (err.code === 'EBUSY' || err.code === 'EPERM')) {
            syncSleep(500);
            try { rmSync(dirPath, { recursive: true, force: true }); cleaned++; } catch {}
          }
        }
        continue;
      }

      let pid = null;
      try {
        const status = safeParseStatus(statusPath);
        if (status && status.pid) pid = status.pid;
      } catch {}

      if (pid && isPidRunning(pid)) {
        try {
          execSync(`taskkill /T /F /PID ${pid}`, {
            timeout: 5000,
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe'],
          });
        } catch {}
      }

      try {
        rmSync(dirPath, { recursive: true, force: true });
        cleaned++;
      } catch (err) {
        if (err && (err.code === 'EBUSY' || err.code === 'EPERM')) {
          syncSleep(500);
          try { rmSync(dirPath, { recursive: true, force: true }); cleaned++; } catch {}
        }
      }
    }
    return cleaned;
  }

  installShutdownHandler() {
    let handled = false;
    const shutdownHandler = (signal) => {
      if (handled) return;
      handled = true;
      console.error(`\n  [ipc] Received ${signal} - killing terminal workers...`);
      let killed = 0;
      try {
        const dirs = readdirSync(IPC_ROOT, { withFileTypes: true }).filter(d => d.isDirectory());
        for (const dir of dirs) {
          try {
            const statusPath = join(IPC_ROOT, dir.name, 'status.json');
            const status = safeParseStatus(statusPath);
            if (status && status.pid) {
              try {
                execSync(`taskkill /T /F /PID ${status.pid}`, {
                  timeout: 3000,
                  windowsHide: true,
                  stdio: ['pipe', 'pipe', 'pipe'],
                });
                killed++;
              } catch {}
            }
          } catch {}
        }
      } catch {}
      console.error(`  [ipc] Killed ${killed} terminal worker(s)`);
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

export { TerminalWorker, TerminalWorkerManager };
