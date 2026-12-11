#!/usr/bin/env node
'use strict';

// The daily worktree and scratch reaper, CLI front end. Dry run by default; --apply
// removes only what still passes every rule at act time and writes the ledger
// and last-report.json.
//
//   node tools/disk-reaper.js [--apply] [--salvage] [--json]
//     [--repo <abs repo root>]...            # default: repos from --ctm-url ownership; else cwd's repo
//     [--ctm-url http://127.0.0.1:<port>]    # ownership source; absent = every worktree unowned
//     [--ownership-file <json>]              # same payload from a file (tests)
//     [--idle-hours 72] [--keep-rounds 2] [--scratch-days 7]
//     [--cache-dir $HOME/.cache/ctm-memda]
//     [--state-dir $XDG_STATE_HOME/ctm-memda/disk-reaper]
//     [--protect <glob>]...
//     [--only worktrees|rounds|scratch]...
//     [--deadline-ms 2700000] [--max-removals 300]
//
// exit 0 = ran (dry or apply); 2 = usage; 3 = holder scan unavailable with --apply
// ; 1 = unexpected error.

const os = require('node:os');
const path = require('node:path');

const { lowerOwnPriority } = require('./background-priority');
const { run, defaultStateDir, defaultCacheDir } = require('./disk-reaper/lib/run');
const { DEFAULTS } = require('./disk-reaper/lib/constants');

const PHASES = new Set(['worktrees', 'rounds', 'scratch']);

const USAGE = `usage: disk-reaper.js [--apply] [--salvage] [--json]
  [--repo <abs repo root>]...  [--ctm-url <url>]  [--ownership-file <json>]
  [--idle-hours ${DEFAULTS.idleHours}] [--keep-rounds ${DEFAULTS.keepRounds}] [--scratch-days ${DEFAULTS.scratchDays}]
  [--cache-dir <dir>] [--state-dir <dir>] [--protect <glob>]...
  [--only worktrees|rounds|scratch]...
  [--deadline-ms ${DEFAULTS.deadlineMs}] [--max-removals ${DEFAULTS.maxRemovals}]`;

class UsageError extends Error {}

function requireValue(argv, index, flag) {
  const value = argv[index + 1];
  if (value === undefined) throw new UsageError(`${flag} needs a value`);
  return value;
}

/** Parse argv into run() options. Throws UsageError on a malformed flag. */
function parseArgs(argv) {
  const opts = {
    mode: 'dry',
    salvage: false,
    json: false,
    repos: [],
    ctmUrl: null,
    ownershipFile: null,
    idleHours: DEFAULTS.idleHours,
    keepRounds: DEFAULTS.keepRounds,
    scratchDays: DEFAULTS.scratchDays,
    cacheDir: null,
    stateDir: null,
    protectGlobs: [],
    only: [],
    deadlineMs: DEFAULTS.deadlineMs,
    maxRemovals: DEFAULTS.maxRemovals,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const eq = arg.indexOf('=');
    const flag = eq >= 0 ? arg.slice(0, eq) : arg;
    const inlineValue = eq >= 0 ? arg.slice(eq + 1) : null;
    const takeValue = (name) => (inlineValue !== null ? inlineValue : requireValue(argv, i, name));
    const advance = () => { if (inlineValue === null) i += 1; };
    switch (flag) {
      case '--apply': opts.mode = 'apply'; break;
      case '--salvage': opts.salvage = true; break;
      case '--json': opts.json = true; break;
      case '--help': case '-h': opts.help = true; break;
      case '--repo': opts.repos.push(path.resolve(takeValue(flag))); advance(); break;
      case '--ctm-url': opts.ctmUrl = takeValue(flag); advance(); break;
      case '--ownership-file': opts.ownershipFile = takeValue(flag); advance(); break;
      case '--idle-hours': opts.idleHours = parseNumber(takeValue(flag), flag); advance(); break;
      case '--keep-rounds': opts.keepRounds = parseNumber(takeValue(flag), flag); advance(); break;
      case '--scratch-days': opts.scratchDays = parseNumber(takeValue(flag), flag); advance(); break;
      case '--cache-dir': opts.cacheDir = path.resolve(takeValue(flag)); advance(); break;
      case '--state-dir': opts.stateDir = path.resolve(takeValue(flag)); advance(); break;
      case '--protect': opts.protectGlobs.push(takeValue(flag)); advance(); break;
      case '--only': {
        const phase = takeValue(flag);
        if (!PHASES.has(phase)) throw new UsageError(`--only expects one of ${[...PHASES].join('|')}`);
        opts.only.push(phase);
        advance();
        break;
      }
      case '--deadline-ms': opts.deadlineMs = parseNumber(takeValue(flag), flag); advance(); break;
      case '--max-removals': opts.maxRemovals = parseNumber(takeValue(flag), flag); advance(); break;
      default: throw new UsageError(`unknown flag ${arg}`);
    }
  }
  if (!opts.cacheDir) opts.cacheDir = defaultCacheDir(os.homedir());
  if (!opts.stateDir) opts.stateDir = defaultStateDir(os.homedir());
  return opts;
}

function parseNumber(raw, flag) {
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) throw new UsageError(`${flag} expects a non-negative number`);
  return value;
}

async function main(argv = process.argv.slice(2)) {
  // The repo idiom: every CLI root lowers its own priority on start (tools/background-priority.js).
  lowerOwnPriority();
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${error.message}\n${USAGE}\n`);
    return 2;
  }
  if (opts.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  try {
    const result = await run(opts);
    return result.exitCode || 0;
  } catch (error) {
    // REPORT: an unexpected failure is exit 1 and never a silent success.
    process.stderr.write(`[disk-reaper] unexpected error: ${(error && error.stack) || error}\n`);
    return 1;
  }
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; });
}

module.exports = { main, parseArgs, USAGE, UsageError };
