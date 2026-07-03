// state.mjs — Pipeline state management with JSON persistence
// Two-pool architecture: separate planner and executor pools,
// each containing a mix of CC and Codex workers.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';

const VALID_TRANSITIONS = {
  'PENDING':     ['PLANNING', 'SKIPPED', 'STUCK'],
  'PLANNING':    ['CRITIQUING'],
  'CRITIQUING':  ['APPROVED', 'PLANNING', 'STUCK'],
  'APPROVED':    ['QUEUED'],
  'QUEUED':      ['DISPATCHED', 'STUCK'],
  'DISPATCHED':  ['RUNNING'],
  'RUNNING':     ['VERIFYING'],
  'VERIFYING':   ['MERGED', 'FAILED'],
  'FAILED':      ['REPLANNING', 'STUCK'],
  'REPLANNING':  ['PLANNING'],
  'STUCK':       ['PENDING'],
  'MERGED':      [],
  'SKIPPED':     [],
};

export class StateManager {
  constructor(pipelineDir) {
    this.statePath = join(pipelineDir, '.pipeline', 'state.json');
    this.state = null;
  }

  initialize(tasks, config) {
    if (existsSync(this.statePath)) {
      this.state = JSON.parse(readFileSync(this.statePath, 'utf-8'));
      for (const task of tasks) {
        if (!this.state.tasks[task.id]) {
          this.state.tasks[task.id] = this._newTaskState(task);
        } else {
          this.state.tasks[task.id].prompt = task.prompt;
          this.state.tasks[task.id].dependsOn = task.dependsOn;
          this.state.tasks[task.id].title = task.title;
          this.state.tasks[task.id].sprint = task.sprint || 1;
        }
      }
      this.state.config.maxStuckRetries = config.maxStuckRetries || 2;
      // Migrate old single-pool state to two-pool if needed
      if (!this.state.planners) {
        this.state.planners = {};
        this.state.executors = this.state.executors || {};
        this._initPools(config);
      }
      this._save();
      return;
    }
    this.state = {
      version: 2,
      startedAt: new Date().toISOString(),
      config: {
        ccPlanners: config.ccPlanners || 2,
        codexPlanners: config.codexPlanners || 2,
        ccExecutors: config.ccExecutors || 2,
        codexExecutors: config.codexExecutors || 2,
        maxStuckRetries: config.maxStuckRetries || 2,
      },
      tasks: {},
      planners: {},
      executors: {},
    };
    for (const task of tasks) {
      this.state.tasks[task.id] = this._newTaskState(task);
    }
    this._initPools(config);
    this._save();
  }

  _initPools(config) {
    // Planner pool — handles plan, critique, refinement
    this.state.planners = {};
    for (let i = 0; i < (config.ccPlanners || 2); i++) {
      this.state.planners[`cc-p${i}`] = { type: 'cc', busy: false, taskId: null, pid: null };
    }
    for (let i = 0; i < (config.codexPlanners || 2); i++) {
      this.state.planners[`cdx-p${i}`] = { type: 'codex', busy: false, taskId: null, pid: null };
    }
    // Executor pool — handles execution only
    this.state.executors = {};
    for (let i = 0; i < (config.ccExecutors || 2); i++) {
      this.state.executors[`cc-e${i}`] = { type: 'cc', busy: false, taskId: null, pid: null };
    }
    for (let i = 0; i < (config.codexExecutors || 2); i++) {
      this.state.executors[`cdx-e${i}`] = { type: 'codex', busy: false, taskId: null, pid: null };
    }
  }

  _newTaskState(task) {
    return {
      id: task.id,
      title: task.title,
      sprint: task.sprint || 1,
      status: task.done ? 'SKIPPED' : 'PENDING',
      dependsOn: task.dependsOn || [],
      prompt: task.prompt,
      executionPrompt: null,
      worktree: null,
      planRounds: 0,
      execAttempts: 0,
      stuckRetries: 0,
      stuckReason: null,
      lastPlanScore: null,
      plannerId: null,    // which planner worker handled this
      executorId: null,    // which executor worker handled this
      plannerType: null,   // 'cc' or 'codex' — what planned this task
      lastFailedWorkerType: null, // track which type failed for retry swapping
      verifyCmd: task.verifyCmd || null,
      headerLine: task.headerLine || null,
      createdAt: new Date().toISOString(),
    };
  }

  _save() {
    const dir = dirname(this.statePath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(this.statePath, JSON.stringify(this.state, null, 2), 'utf-8');
  }

  // ─── STATE TRANSITIONS ──────────────────────────────────────

  transition(taskId, newStatus, data = {}) {
    const task = this.state.tasks[taskId];
    if (!task) throw new Error(`Unknown task: ${taskId}`);
    const allowed = VALID_TRANSITIONS[task.status];
    if (!allowed || !allowed.includes(newStatus)) {
      throw new Error(`Invalid transition: ${task.status} → ${newStatus} for task ${taskId}`);
    }
    task.status = newStatus;
    Object.assign(task, data);
    this._save();
    return task;
  }

  // ─── QUERIES ─────────────────────────────────────────────────

  getTask(taskId) { return this.state.tasks[taskId] || null; }
  getAllTasks() { return Object.values(this.state.tasks); }

  getTasksByStatus(status) {
    return Object.values(this.state.tasks).filter(t => t.status === status);
  }

  getCompletedIds() {
    const set = new Set();
    for (const t of Object.values(this.state.tasks)) {
      if (t.status === 'MERGED' || t.status === 'SKIPPED') set.add(t.id);
    }
    return set;
  }

  areDependenciesMet(taskId) {
    const task = this.state.tasks[taskId];
    if (!task) return false;
    const completed = this.getCompletedIds();
    return task.dependsOn.every(d => completed.has(d));
  }

  isSprintReady(sprintNum) {
    // All tasks from previous sprints must be terminal (MERGED/SKIPPED/permanently STUCK)
    const maxRetries = this.state.config.maxStuckRetries || 2;
    const terminal = ['MERGED', 'SKIPPED'];
    for (const t of Object.values(this.state.tasks)) {
      if (t.sprint < sprintNum) {
        const isDone = terminal.includes(t.status) ||
          (t.status === 'STUCK' && (t.stuckRetries || 0) >= maxRetries);
        if (!isDone) return false;
      }
    }
    return true;
  }

  getCurrentSprint() {
    // Return the lowest sprint number that still has unfinished tasks
    const maxRetries = this.state.config.maxStuckRetries || 2;
    const terminal = ['MERGED', 'SKIPPED'];
    let minSprint = Infinity;
    for (const t of Object.values(this.state.tasks)) {
      const isDone = terminal.includes(t.status) ||
        (t.status === 'STUCK' && (t.stuckRetries || 0) >= maxRetries);
      if (!isDone && t.sprint < minSprint) minSprint = t.sprint;
    }
    return minSprint === Infinity ? null : minSprint;
  }

  isComplete() {
    const terminal = ['MERGED', 'SKIPPED'];
    const maxRetries = this.state.config.maxStuckRetries || 2;
    return Object.values(this.state.tasks).every(t =>
      terminal.includes(t.status) ||
      (t.status === 'STUCK' && (t.stuckRetries || 0) >= maxRetries)
    );
  }

  getStats() {
    const counts = {};
    let total = 0, done = 0, permanentlyStuck = 0;
    const maxRetries = this.state.config.maxStuckRetries || 2;
    for (const t of Object.values(this.state.tasks)) {
      counts[t.status] = (counts[t.status] || 0) + 1;
      total++;
      if (t.status === 'MERGED' || t.status === 'SKIPPED') done++;
      if (t.status === 'STUCK' && (t.stuckRetries || 0) >= maxRetries) {
        permanentlyStuck++;
        done++;
      }
    }
    // Pool utilization
    const plannersBusy = Object.values(this.state.planners).filter(p => p.busy).length;
    const plannersTotal = Object.values(this.state.planners).length;
    const executorsBusy = Object.values(this.state.executors).filter(e => e.busy).length;
    const executorsTotal = Object.values(this.state.executors).length;
    counts.total = total;
    counts.completedPct = total ? Math.round((done / total) * 100) : 0;
    counts.permanentlyStuck = permanentlyStuck;
    counts.plannerUtil = `${plannersBusy}/${plannersTotal}`;
    counts.executorUtil = `${executorsBusy}/${executorsTotal}`;
    return counts;
  }

  // ─── POOL MANAGEMENT (generic for both pools) ────────────────

  _getPool(poolName) {
    return this.state[poolName] || {};
  }

  /**
   * Get a free worker from a pool. Returns worker ID or null.
   * If preferType is given, tries to get that type first (used for retry with alternate model).
   */
  getFreeWorker(poolName, preferType = null) {
    const pool = this._getPool(poolName);
    // First pass: look for preferred type
    if (preferType) {
      for (const [id, w] of Object.entries(pool)) {
        if (!w.busy && w.type === preferType) return id;
      }
    }
    // Second pass: any free worker
    for (const [id, w] of Object.entries(pool)) {
      if (!w.busy) return id;
    }
    return null;
  }

  /** Get the type ('cc' or 'codex') of a worker */
  getWorkerType(poolName, workerId) {
    const w = this._getPool(poolName)[workerId];
    return w ? w.type : null;
  }

  claimWorker(poolName, workerId, taskId) {
    const w = this._getPool(poolName)[workerId];
    if (!w) throw new Error(`Unknown worker: ${poolName}.${workerId}`);
    w.busy = true;
    w.taskId = taskId;
    this._save();
  }

  releaseWorker(poolName, workerId) {
    const w = this._getPool(poolName)[workerId];
    if (!w) return;
    w.busy = false;
    w.taskId = null;
    w.pid = null;
    this._save();
  }

  setWorkerPid(poolName, workerId, pid) {
    const w = this._getPool(poolName)[workerId];
    if (w) { w.pid = pid; this._save(); }
  }

  getWorkerForTask(poolName, taskId) {
    for (const [id, w] of Object.entries(this._getPool(poolName))) {
      if (w.taskId === taskId) return { id, ...w };
    }
    return null;
  }

  // ─── CONVENIENCE ALIASES ──────────────────────────────────────

  getFreePlanner(preferType)          { return this.getFreeWorker('planners', preferType); }
  claimPlanner(id, taskId)           { this.claimWorker('planners', id, taskId); }
  releasePlanner(id)                 { this.releaseWorker('planners', id); }
  setPlannerPid(id, pid)             { this.setWorkerPid('planners', id, pid); }
  getPlannerForTask(taskId)          { return this.getWorkerForTask('planners', taskId); }
  getPlannerType(id)                 { return this.getWorkerType('planners', id); }

  getFreeExecutor()                  { return this.getFreeWorker('executors'); }
  claimExecutor(id, taskId)          { this.claimWorker('executors', id, taskId); }
  releaseExecutor(id)                { this.releaseWorker('executors', id); }
  setExecutorPid(id, pid)            { this.setWorkerPid('executors', id, pid); }
  getExecutorForTask(taskId)         { return this.getWorkerForTask('executors', taskId); }
  getExecutorType(id)                { return this.getWorkerType('executors', id); }

  // ─── STUCK RETRY & CLEANUP ───────────────────────────────────

  retryStuckTasks() {
    const maxRetries = this.state.config.maxStuckRetries || 2;
    const retried = [];
    for (const task of Object.values(this.state.tasks)) {
      if (task.status === 'STUCK' && (task.stuckRetries || 0) < maxRetries) {
        // Track which worker type failed so retry can use the other
        task.lastFailedWorkerType = task.plannerType || null;
        // Preserve the failure reason so the next planner can learn from it
        task.previousAttemptContext = task.stuckReason || null;
        task.stuckRetries = (task.stuckRetries || 0) + 1;
        task.status = 'PENDING';
        task.executionPrompt = null;
        task.stuckReason = null;
        task.plannerId = null;
        task.plannerType = null;
        retried.push(task.id);
      }
    }
    if (retried.length > 0) this._save();
    return retried;
  }

  resetStuckTasks(maxRetries = 2) {
    return this.retryStuckTasks();
  }

  cleanupZombieStates() {
    const zombieStates = ['PLANNING', 'CRITIQUING', 'DISPATCHED', 'RUNNING', 'VERIFYING', 'REPLANNING'];
    let count = 0;
    for (const task of Object.values(this.state.tasks)) {
      if (zombieStates.includes(task.status)) {
        task.status = 'PENDING';
        task.executionPrompt = null;
        task.plannerId = null;
        task.plannerType = null;
        task.executorId = null;
        count++;
      }
    }
    // Release all busy workers in both pools
    for (const pool of ['planners', 'executors']) {
      for (const w of Object.values(this.state[pool] || {})) {
        if (w.busy) { w.busy = false; w.taskId = null; w.pid = null; }
      }
    }
    if (count > 0) this._save();
    return count;
  }
}
