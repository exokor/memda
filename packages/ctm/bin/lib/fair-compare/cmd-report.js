'use strict';

// `fair-compare report --run-id <id> [--state-root d]`.
//
// Without `--replay` this opens the sealed blind map, folds it back onto the arm records, writes
// `report/smoke.json` and `report/smoke.md`, and prints the JSON summary (rows + totals + projection).
// This is the only fair-compare command that is allowed to open the map.
//
// With `--replay` it instead writes the OLD-vs-NEW REPLAY report —
// `fair-compare report --replay --run-id <id> [--state-root d] [--old-runs <path>] [--core-db <path>]
// [--usage-db <path>] [--transcript-root <dir>]` — writing `report/replay.json` + `report/replay.md`
// and printing `{runId, tasks}`. See `replay-report.js` for the measures; everything it emits is
// aggregate only (no prompt text, no session ids, no box names).

const os = require('node:os');
const path = require('node:path');

const { buildSmokeReport } = require('./smoke-report');
const { buildReplayReport } = require('./replay-report');

function parseArgs(argv) {
  const args = {
    runId: null, stateRoot: null, replay: false, oldRuns: null, coreDb: null, usageDb: null, transcriptRoot: null,
  };
  const list = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < list.length; i += 1) {
    const token = list[i];
    if (token === '--run-id') args.runId = list[++i];
    else if (token === '--state-root') args.stateRoot = list[++i];
    else if (token === '--replay') args.replay = true;
    else if (token === '--old-runs') args.oldRuns = list[++i];
    else if (token === '--core-db') args.coreDb = list[++i];
    else if (token === '--usage-db') args.usageDb = list[++i];
    else if (token === '--transcript-root') args.transcriptRoot = list[++i];
  }
  return args;
}

function resolveRoots(args) {
  if (!args.runId) throw new Error('--run-id is required');
  const stateRoot = args.stateRoot || process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state', 'ctm-memda');
  return {
    stateRoot,
    runRoot: path.join(stateRoot, 'fair-compare', args.runId),
    hiddenRoot: path.join(stateRoot, 'fair-compare-hidden', args.runId),
  };
}

/** fix-up 15: the reviewer transcripts' default home — read-only, never written. */
function defaultTranscriptRoot() {
  return path.join(os.homedir(), '.claude', 'projects');
}

async function runReplay(args, roots) {
  try {
    const report = await buildReplayReport({
      runRoot: roots.runRoot,
      hiddenRoot: roots.hiddenRoot,
      coreDbPath: args.coreDb,
      usageDbPath: args.usageDb,
      // fix-up 15: with no `--transcript-root` the reviewer transcript is looked up under the
      // claude-code project transcript home (read-only) rather than reported unmeasured outright.
      transcriptRoot: args.transcriptRoot || defaultTranscriptRoot(),
      oldRunsPath: args.oldRuns,
    });
    return { exitCode: 0, json: { ok: true, runId: report.runId, tasks: report.tasks, report: 'report/replay.json' } };
  } catch (error) {
    return { exitCode: 1, json: { ok: false, error: error.code || 'replay_report_failed', message: String(error.message || error) } };
  }
}

async function run(argv) {
  let args;
  let roots;
  try {
    args = parseArgs(argv);
    roots = resolveRoots(args);
  } catch (error) {
    return { exitCode: 1, json: { ok: false, error: 'bad_arguments', message: String(error.message || error) } };
  }
  if (args.replay) return runReplay(args, roots);
  try {
    const report = buildSmokeReport({ runRoot: roots.runRoot, hiddenRoot: roots.hiddenRoot });
    return {
      exitCode: 0,
      json: {
        ok: true,
        rows: report.rows,
        totals: report.totals,
        projection: report.projection,
        report: 'report/smoke.json',
      },
    };
  } catch (error) {
    return { exitCode: 1, json: { ok: false, error: error.code || 'report_failed', message: String(error.message || error) } };
  }
}

module.exports = { run, parseArgs, resolveRoots, runReplay };
