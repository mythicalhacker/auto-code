// git.mjs — Git worktree and branch management
import { execSync, exec } from 'child_process';
import { existsSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { join } from 'path';

// Git executable path (not in PowerShell PATH, use full path)
const GIT = 'C:\\Program Files\\Git\\cmd\\git.exe';

function git(args, cwd) {
  try {
    const result = execSync(`"${GIT}" ${args}`, {
      cwd,
      encoding: 'utf-8',
      timeout: 30000,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return { ok: true, output: result.trim() };
  } catch (e) {
    return { ok: false, output: e.stderr?.trim() || e.message };
  }
}

/**
 * Ensure the project is a git repo with an initial commit
 */
export function ensureGitRepo(projectRoot) {
  if (!existsSync(join(projectRoot, '.git'))) {
    console.log('[git] Initializing git repository...');
    const init = git('init', projectRoot);
    if (!init.ok) throw new Error(`git init failed: ${init.output}`);

    // Create .gitignore if missing
    const gitignorePath = join(projectRoot, '.gitignore');
    if (!existsSync(gitignorePath)) {
      writeFileSync(gitignorePath, [
        'node_modules/',
        '.pipeline/',
        'consensus_state.json',
        'nul',
        '*.log',
      ].join('\n'), 'utf-8');
    }

    // Initial commit
    git('add -A', projectRoot);
    git('commit -m "Initial commit for auto-pipeline"', projectRoot);
    console.log('[git] Repository initialized with initial commit');
  } else {
    // Ensure we have at least one commit
    const log = git('log --oneline -1', projectRoot);
    if (!log.ok) {
      git('add -A', projectRoot);
      git('commit -m "Initial commit for auto-pipeline"', projectRoot);
    }
    console.log('[git] Existing repository detected');
  }

  return git('rev-parse HEAD', projectRoot).output;
}

/**
 * Create a worktree for a task
 * @param {string} projectRoot - The target project's git repo root
 * @param {string} taskId - Task identifier
 * @param {string} pipelineDir - Auto_Code root (worktrees stored here, not in target project)
 * @returns {{ path: string, branch: string }}
 */
export function createWorktree(projectRoot, taskId, pipelineDir) {
  const worktreeDir = join(pipelineDir || projectRoot, '.pipeline', 'worktrees');
  mkdirSync(worktreeDir, { recursive: true });

  const safeName = taskId.replace(/\./g, '-');
  const branch = `task-${safeName}`;
  const worktreePath = join(worktreeDir, `wt-${safeName}`);

  // Aggressive cleanup of stale worktree if exists
  if (existsSync(worktreePath)) {
    // Try git worktree remove first
    removeWorktree(projectRoot, worktreePath);
    
    // If directory still exists (git remove failed), force-delete it
    if (existsSync(worktreePath)) {
      try {
        rmSync(worktreePath, { recursive: true, force: true });
        console.log(`[git] Force-deleted stale worktree directory: ${worktreePath}`);
      } catch (e) {
        console.error(`[git] Failed to force-delete ${worktreePath}: ${e.message}`);
      }
    }
  }

  // Prune any stale worktree entries that point to missing directories
  git('worktree prune', projectRoot);

  // Delete stale branch if exists (force, ignore errors)
  git(`branch -D ${branch}`, projectRoot);

  // Create worktree from current HEAD (includes all previously merged work)
  const result = git(`worktree add "${worktreePath}" -b ${branch} HEAD`, projectRoot);
  if (!result.ok) {
    // One more attempt: prune again and retry
    git('worktree prune', projectRoot);
    git(`branch -D ${branch}`, projectRoot);
    const retry = git(`worktree add "${worktreePath}" -b ${branch} HEAD`, projectRoot);
    if (!retry.ok) {
      throw new Error(`Failed to create worktree for task ${taskId}: ${retry.output}`);
    }
  }

  console.log(`[git] Created worktree: ${worktreePath} (branch: ${branch})`);
  return { path: worktreePath, branch };
}

/**
 * Remove a worktree
 */
export function removeWorktree(projectRoot, worktreePath) {
  git(`worktree remove "${worktreePath}" --force`, projectRoot);
}

/**
 * Merge a task's worktree branch back to main
 * @param {string} projectRoot - The target project's git repo root
 * @param {string} taskId - Task identifier
 * @param {string} branch - Branch name to merge
 * @param {string} pipelineDir - Auto_Code root (where worktrees are stored)
 * @returns {{ ok: boolean, output: string }}
 */
export function mergeWorktree(projectRoot, taskId, branch, pipelineDir) {
  // First, commit any uncommitted changes in the worktree
  const safeName = taskId.replace(/\./g, '-');
  const worktreePath = join(pipelineDir || projectRoot, '.pipeline', 'worktrees', `wt-${safeName}`);
  
  if (existsSync(worktreePath)) {
    git('add -A', worktreePath);
    git(`commit -m "Task ${taskId}: automated changes" --allow-empty`, worktreePath);
  }

  // Detect the main branch name (could be 'main' or 'master')
  let mainBranch = 'main';
  const branchList = git('branch --list main master', projectRoot);
  if (branchList.ok) {
    if (branchList.output.includes('master')) mainBranch = 'master';
    if (branchList.output.includes('main')) mainBranch = 'main';
  }

  // Ensure we're on main before merging
  const currentBranch = git('rev-parse --abbrev-ref HEAD', projectRoot);
  if (currentBranch.output !== mainBranch) {
    const checkout = git(`checkout ${mainBranch}`, projectRoot);
    if (!checkout.ok) {
      return { ok: false, output: `Failed to checkout ${mainBranch}: ${checkout.output}` };
    }
  }

  // Merge the task branch (no auto-conflict resolution — require explicit resolution)
  const merge = git(`merge ${branch} --no-ff -m "Merge task ${taskId}"`, projectRoot);
  
  if (!merge.ok) {
    // Conflict — abort and report
    git('merge --abort', projectRoot);
    return { ok: false, output: `Merge conflict for task ${taskId}: ${merge.output}` };
  }

  // Clean up worktree and branch
  if (existsSync(worktreePath)) {
    removeWorktree(projectRoot, worktreePath);
  }
  git(`branch -d ${branch}`, projectRoot);

  console.log(`[git] Merged task ${taskId} branch ${branch}`);
  return { ok: true, output: merge.output };
}

/**
 * Check if there are uncommitted changes in the main repo
 */
export function hasUncommittedChanges(projectRoot) {
  const result = git('status --porcelain', projectRoot);
  return result.ok && result.output.length > 0;
}

/**
 * Commit current state in main repo
 */
export function commitAll(projectRoot, message) {
  git('add -A', projectRoot);
  return git(`commit -m "${message}" --allow-empty`, projectRoot);
}
