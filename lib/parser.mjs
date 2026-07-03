// parser.mjs — Parse CC_TASK_PROMPTS.md into structured task objects
import { readFileSync, writeFileSync } from 'fs';

/**
 * Parse an optional ## Dependencies section from a task file.
 * Format (one per line):  TASK_ID: DEP1, DEP2, ...
 *   e.g.  2.1: 1.1, 1.2, 1.3
 *   e.g.  1.1:                     (no deps)
 * Returns null if no Dependencies section found (caller uses hardcoded fallback).
 */
function parseFileDependencies(content) {
  // Find "## Dependencies" header
  const match = content.match(/^## Dependencies\s*$/m);
  if (!match) return null;

  const deps = {};
  const startIdx = match.index + match[0].length;
  const remaining = content.slice(startIdx);
  const lines = remaining.split(/\r?\n/);

  for (const line of lines) {
    // Stop at next ## header or end of section
    if (/^## /.test(line)) break;
    // Skip blanks, comments, and non-dep lines
    const depMatch = line.match(/^\s*(\d+\.\d+)\s*:\s*(.*)/);
    if (!depMatch) continue;
    const taskId = depMatch[1];
    const depList = depMatch[2].trim();
    if (!depList || depList === '(none)') {
      deps[taskId] = [];
    } else {
      deps[taskId] = depList.split(/\s*,\s*/).filter(d => d.length > 0);
    }
  }

  return Object.keys(deps).length > 0 ? deps : null;
}

// Default dependency graph — used when task file has no ## Dependencies section.
// Derived from the original CC_TASK_PROMPTS.md structure.
const DEFAULT_DEPENDENCIES = {
  // Sprint 1: Critical Fixes
  '1.1': [],
  '1.2': [],
  '1.3': [],
  '1.4': [],
  '1.5': ['1.1', '1.2', '1.3', '1.4'],  // After Reconciliation Point 1

  // Sprint 2: Architecture Design + Independent Work (all depend on Sprint 1 complete)
  '2.1': ['1.5'],
  '3.2': ['1.5'],
  '4.2': ['1.5'],
  '5.2': ['1.5'],
  '6.2': ['1.5'],

  // Sprint 3: The Big Refactor (SEQUENTIAL — 2.2 before 2.3)
  // Reconciliation Point 2 only requires 2.1 (design doc)
  '2.2': ['2.1'],
  '2.3': ['2.2'],

  // Sprint 4: Browser Automation Tier 1 (after Reconciliation Point 3)
  // RP3 requires 2.3 done + Sprint 2 parallel work merged
  '3.1': ['2.3', '3.2', '4.2', '5.2', '6.2'],
  '3.3': ['2.3', '3.2', '4.2', '5.2', '6.2'],
  '6.1': ['2.3', '3.2', '4.2', '5.2', '6.2'],

  // Sprint 5: Browser Tier 2 + Task Queue (after Reconciliation Point 4)
  '3.4': ['3.1'],
  '4.1': ['3.1'],

  // Sprint 6: Integration & Intelligence
  // Sequential chain: 4.3 → 5.1 → 5.3
  // Parallel: 6.3, 6.4 alongside chain
  '4.3': ['3.4', '4.1'],
  '5.1': ['4.3'],
  '5.3': ['5.1'],
  '6.3': ['3.4', '4.1'],
  '6.4': ['3.4', '4.1'],
};

/**
 * Parse CC_TASK_PROMPTS.md and return structured task array
 * @param {string} filePath - Path to task prompts file
 * @returns {{ tasks: Array, errors: Array }}
 */
export function parseTaskFile(filePath) {
  const content = readFileSync(filePath, 'utf-8');
  const lines = content.split(/\r?\n/);
  const tasks = [];
  const errors = [];

  // Use file-embedded dependencies if present, otherwise fall back to hardcoded
  const fileDeps = parseFileDependencies(content);
  const DEPENDENCIES = fileDeps || DEFAULT_DEPENDENCIES;
  if (fileDeps) {
    console.log(`  [parser] Using ${Object.keys(fileDeps).length} dependencies from task file`);
  }

  let currentSprint = null;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Match sprint headers: ## Sprint N: Title (time)
    const sprintMatch = line.match(/^## Sprint (\d+):\s*(.+)/);
    if (sprintMatch) {
      currentSprint = parseInt(sprintMatch[1]);
      i++;
      continue;
    }

    // Match task headers
    // ### CC-1: Task 1.1 — Title
    // ### CC-1 (Sequential): Task 1.5 — Title
    // ### Codex-1: Task 1.3 — Title
    // ### CC-1 (Step 1): Task 2.2 — Title
    const taskMatch = line.match(
      /^### (CC|Codex)-(\d+)(?:\s*\(([^)]+)\))?:\s*Task (\d+\.\d+)\s*[—–-]\s*(.+?)(\s*✅\s*DONE)?$/
    );

    if (taskMatch) {
      const [, executorType, executorNum, modifier, taskId, title, doneMarker] = taskMatch;
      
      // Extract the code-block prompt that follows this header
      const prompt = extractCodeBlock(lines, i + 1);
      if (!prompt) {
        errors.push(`Task ${taskId}: No code block found after header at line ${i + 1}`);
        i++;
        continue;
      }

      // Extract verify command from within the prompt
      const verifyCmd = extractVerifyCommand(prompt);

      tasks.push({
        id: taskId,
        title: title.trim(),
        sprint: currentSprint,
        executorType: executorType.toLowerCase(),  // 'cc' or 'codex'
        executorNum: parseInt(executorNum),
        modifier: modifier || null,  // 'Sequential', 'Step 1', 'Parallel', etc.
        prompt,
        dependsOn: DEPENDENCIES[taskId] || [],
        verifyCmd,
        done: !!doneMarker,
        headerLine: i + 1,  // 1-indexed line number for marking done
      });

      i++;
      continue;
    }

    i++;
  }

  // Validate dependency graph
  const taskIds = new Set(tasks.map(t => t.id));
  for (const task of tasks) {
    for (const dep of task.dependsOn) {
      if (!taskIds.has(dep)) {
        errors.push(`Task ${task.id}: dependency "${dep}" not found in task file`);
      }
    }
  }

  // Check for cycles
  const cycleCheck = detectCycles(tasks);
  if (cycleCheck) {
    errors.push(`Dependency cycle detected: ${cycleCheck}`);
  }

  return { tasks, errors };
}

/**
 * Extract the first code block (``` ... ```) after a given line
 */
function extractCodeBlock(lines, startLine) {
  let i = startLine;
  
  // Find opening ```
  while (i < lines.length) {
    if (lines[i].trim().startsWith('```')) {
      i++; // skip the opening ```
      break;
    }
    // Stop if we hit another header
    if (lines[i].match(/^#{2,3}\s/)) return null;
    i++;
  }

  if (i >= lines.length) return null;

  // Collect until closing ```
  const blockLines = [];
  while (i < lines.length) {
    if (lines[i].trim() === '```') break;
    blockLines.push(lines[i]);
    i++;
  }

  return blockLines.join('\n').trim();
}

/**
 * Extract verification command from prompt text
 * Looks for patterns like "Run: node tests/run-all.js" or "VERIFICATION:" sections
 */
function extractVerifyCommand(prompt) {
  // Try to find explicit verify/verification sections
  const verifySection = prompt.match(/VERIFICATION:\s*\n([\s\S]*?)(?=\n[A-Z]+:|$)/i);
  if (verifySection) {
    // Look for "Run:" commands within
    const runCmds = verifySection[1].match(/(?:Run|Execute):\s*(.+)/gi);
    if (runCmds) {
      return runCmds.map(r => r.replace(/^(?:Run|Execute):\s*/i, '').trim())
        .filter(r => r.length > 0);
    }
  }

  // Fallback: look for test runner commands anywhere in prompt
  const testCmd = prompt.match(/node tests\/run-all\.js[^\n]*/);
  if (testCmd) return [testCmd[0].trim()];

  return ['node tests/run-all.js'];  // Default
}

/**
 * Simple cycle detection using DFS
 */
function detectCycles(tasks) {
  const taskMap = new Map(tasks.map(t => [t.id, t]));
  const visited = new Set();
  const inStack = new Set();

  function dfs(id, path) {
    if (inStack.has(id)) return [...path, id].join(' → ');
    if (visited.has(id)) return null;

    visited.add(id);
    inStack.add(id);

    const task = taskMap.get(id);
    if (task) {
      for (const dep of task.dependsOn) {
        const cycle = dfs(dep, [...path, id]);
        if (cycle) return cycle;
      }
    }

    inStack.delete(id);
    return null;
  }

  for (const task of tasks) {
    const cycle = dfs(task.id, []);
    if (cycle) return cycle;
  }
  return null;
}

/**
 * Mark a task as done in the source file by appending ✅ DONE to its header
 * @param {string} filePath - Path to task prompts file
 * @param {string} taskId - Task ID like "1.1"
 * @param {number} headerLine - 1-indexed line number of the task header
 */
export function markTaskDone(filePath, taskId, headerLine) {
  const content = readFileSync(filePath, 'utf-8');
  const lines = content.split(/\r?\n/);
  const idx = headerLine - 1;

  if (idx < 0 || idx >= lines.length) {
    throw new Error(`Invalid header line ${headerLine} for task ${taskId}`);
  }

  // Don't double-mark
  if (lines[idx].includes('✅ DONE')) return;

  lines[idx] = lines[idx] + ' ✅ DONE';
  writeFileSync(filePath, lines.join('\n'), 'utf-8');
}

/**
 * Get tasks that are ready to execute (all deps satisfied)
 * @param {Array} tasks - All tasks
 * @param {Set} completedIds - Set of completed task IDs
 * @returns {Array} - Tasks ready for execution
 */
export function getReadyTasks(tasks, completedIds) {
  return tasks.filter(t => 
    !t.done &&
    !completedIds.has(t.id) &&
    t.dependsOn.every(dep => completedIds.has(dep))
  );
}

/**
 * Print task summary table
 */
export function printTaskSummary(tasks) {
  console.log('\n╔══════════════════════════════════════════════════════════════╗');
  console.log('║                    TASK PIPELINE SUMMARY                     ║');
  console.log('╠══════════════════════════════════════════════════════════════╣');
  
  let currentSprint = null;
  for (const t of tasks) {
    if (t.sprint !== currentSprint) {
      currentSprint = t.sprint;
      console.log(`╠── Sprint ${currentSprint} ${'─'.repeat(48)}╣`);
    }
    const status = t.done ? '✅' : '⬜';
    const deps = t.dependsOn.length ? ` [deps: ${t.dependsOn.join(', ')}]` : '';
    const type = t.executorType.toUpperCase().padEnd(5);
    console.log(`║ ${status} ${t.id.padEnd(4)} ${type} ${t.title.substring(0, 35).padEnd(35)}${deps}`);
  }
  
  const done = tasks.filter(t => t.done).length;
  const total = tasks.length;
  console.log('╠══════════════════════════════════════════════════════════════╣');
  console.log(`║ Total: ${total} tasks | Done: ${done} | Remaining: ${total - done}`.padEnd(63) + '║');
  console.log('╚══════════════════════════════════════════════════════════════╝\n');
}
