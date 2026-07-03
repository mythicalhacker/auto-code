// config.mjs — CLI argument parsing and config file merging
//
// Merge order: hardcoded defaults ← pipeline.config.json ← --config file ← CLI args
// CLI always wins, including positional taskFile arg.

import { join, resolve, isAbsolute } from 'path';
import { existsSync, readFileSync } from 'fs';

/**
 * Parse CLI arguments and config files.
 *
 * @param {string} pipelineDir - Absolute path to the pipeline root directory
 * @returns {object} Merged config object
 */
function parseArgs(pipelineDir) {
  const args = process.argv.slice(2);

  // Load defaults from config file
  const configPath = join(pipelineDir, 'pipeline.config.json');
  let fileConfig = {};
  if (existsSync(configPath)) {
    try {
      fileConfig = JSON.parse(readFileSync(configPath, 'utf-8'));
      console.log(`  [config] Loaded ${configPath}`);
    } catch (e) {
      console.error(`  [config] Failed to parse ${configPath}: ${e.message}`);
    }
  }

  // PASS 1: Find --config path (if any) before processing other args
  // This ensures --config file is merged BEFORE CLI args, so CLI always wins.
  let customConfig = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--config' && args[i + 1]) {
      const customPath = resolve(args[i + 1]);
      try {
        customConfig = JSON.parse(readFileSync(customPath, 'utf-8'));
        console.log(`  [config] Loaded custom: ${customPath}`);
      } catch (e) {
        console.error(`  [config] Failed: ${customPath}: ${e.message}`);
        process.exit(1);
      }
    }
  }

  // Merge: hardcoded defaults ← pipeline.config.json ← custom config file
  const config = {
    taskFile: null,
    projectRoot: null,  // REQUIRED: target project to operate on
    ccPlanners: 2,
    codexPlanners: 2,
    ccExecutors: 2,
    codexExecutors: 2,
    maxPlanRounds: 3,
    maxExecRetries: 3,
    planThreshold: 8,
    dryRun: false,
    resume: false,
    clean: false,
    visible: false,
    maxStuckRetries: 2,
    pollInterval: 10000,
    ccModel: 'opus',
    codexModel: 'o3',
    planTimeout: 600000,
    critiqueTimeout: 180000,
    execTimeout: 900000,
    sprintGating: true,
    codexReview: true,
    workerMode: 'pipe',
    ...fileConfig,      // pipeline.config.json overrides defaults
    ...customConfig,    // --config file overrides pipeline.config.json
  };

  // PASS 2: CLI args override everything (CLI always wins)
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--')) {
      switch (args[i]) {
        case '--cc-planners':      config.ccPlanners = parseInt(args[++i]); break;
        case '--codex-planners':   config.codexPlanners = parseInt(args[++i]); break;
        case '--cc-executors':     config.ccExecutors = parseInt(args[++i]); break;
        case '--codex-executors':  config.codexExecutors = parseInt(args[++i]); break;
        case '--max-plan-rounds':  config.maxPlanRounds = parseInt(args[++i]); break;
        case '--max-exec-retries': config.maxExecRetries = parseInt(args[++i]); break;
        case '--max-stuck-retries': config.maxStuckRetries = parseInt(args[++i]); break;
        case '--plan-threshold':   config.planThreshold = parseInt(args[++i]); break;
        case '--cc-model':         config.ccModel = args[++i]; break;
        case '--codex-model':      config.codexModel = args[++i]; break;
        case '--plan-timeout':     config.planTimeout = parseInt(args[++i]); break;
        case '--critique-timeout': config.critiqueTimeout = parseInt(args[++i]); break;
        case '--exec-timeout':     config.execTimeout = parseInt(args[++i]); break;
        case '--poll':             config.pollInterval = parseInt(args[++i]); break;
        case '--sprint-gating':    config.sprintGating = true; break;
        case '--no-sprint-gating': config.sprintGating = false; break;
        case '--codex-review':     config.codexReview = true; break;
        case '--no-codex-review':  config.codexReview = false; break;
        case '--worker-mode':
          config.workerMode = args[++i];
          if (!['pipe', 'terminal', 'pty'].includes(config.workerMode)) {
            console.error(`❌ Invalid --worker-mode: "${config.workerMode}". Must be "pipe", "terminal", or "pty".`);
            process.exit(1);
          }
          break;
        case '--dry-run':          config.dryRun = true; break;
        case '--resume':           config.resume = true; break;
        case '--clean':            config.clean = true; break;
        case '--visible':          config.visible = true; break;
        case '--project-root':     config.projectRoot = resolve(args[++i]); break;
        case '--config':           i++; break;  // Already handled in Pass 1, skip value
      }
    } else {
      // Positional arg: last non-flag arg wins as taskFile.
      // Unconditional assignment ensures CLI positional arg always
      // overrides any taskFile set by --config or pipeline.config.json.
      // NOTE: If multiple positional args given, last one wins (not first).
      config.taskFile = args[i];
    }
  }

  // Resolve projectRoot relative to pipelineDir if it's a relative path
  if (config.projectRoot && !isAbsolute(config.projectRoot)) {
    config.projectRoot = resolve(pipelineDir, config.projectRoot);
  }

  return config;
}

export { parseArgs };
