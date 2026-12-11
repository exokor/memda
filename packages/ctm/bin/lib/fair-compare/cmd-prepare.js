'use strict';

// `fair-compare prepare`.
//
// Resolves each task, writes run.json / task.json / brief.md, ensures the past-only mirror and
// builds the hidden grader bundle for every task. READ-ONLY on the source repo and core.db.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { strFlag } = require('../../../lib/env-flags');

const { resolveTask, renderArmBrief, briefRunnability } = require('./task');
const { ensurePastMirror, defaultGit } = require('./replay-repo');
const { buildGrader } = require('./grader');
const { writePinnedChoices } = require('./pinned-choices');
const { ARM_IDS } = require('./arms');

const REPO_ROOT_DEFAULT = path.resolve(__dirname, '..', '..', '..', '..', '..');

const VALUED = new Set([
  '--run-id',
  '--tasks',
  '--state-root',
  '--repo-root',
  '--core-db',
  '--seed',
  '--strong-model',
  '--strong-route',
  '--economy-model',
  '--economy-route',
  // fix-up 16: a comma list of the main commits that changed the review policy since the run
  // this one is compared against; recorded verbatim so a report reader can see the baseline.
  '--baseline',
  // The task declares its tests cannot be run at all (`--tests-runnable 0`), so an
  // arm brief that says so is allowed through and its arm is labelled `blind` instead of refused.
  '--tests-runnable',
]);

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!VALUED.has(a)) continue;
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) continue;
    i++;
    out[a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = v;
  }
  return out;
}

function defaultStateRoot() {
  const base = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
  return path.join(base, 'ctm-memda');
}

function defaultCoreDb() {
  // Through the one flag reader (lib/env-flags.js), as lib/data-dir.js reads it: the oss export renames
  // this variable into the prefix flag-lint checks, so a raw read is unregistered there.
  const dataDir = strFlag('MEMDA_DATA_DIR', '') || path.join(os.homedir(), '.memda', 'data');
  return path.join(dataDir, 'core.db');
}

/** The run.json document `prepare` writes (pure, so the baseline note is unit-testable). */
function buildRunJson({ runId, seed, args, slugs, createdAt = new Date().toISOString() }) {
  return {
    runId,
    seed,
    createdAt,
    models: {
      strong: { model: args.strongModel || null, route: args.strongRoute || null },
      economy: { model: args.economyModel || null, route: args.economyRoute || null },
    },
    caps: {},
    // The declared arm subset. `prepare` freezes the harness DEFAULT (all four flavours); the
    // effective subset a run actually uses is recorded in `<runRoot>/arms.json` by `run`/`run-em`.
    arms: [...ARM_IDS],
    tasks: slugs,
    // fix-up 16: the main commits that changed review policy since the run this one is compared
    // against (empty when none was named). Recorded so the comparison baseline is not a memory note.
    baseline: (args.baseline || '').split(',').map((s) => s.trim()).filter(Boolean),
  };
}

async function run(argv, io = {}) {
  const stderr = io.stderr || process.stderr;
  const args = parseArgs(argv);
  if (!args.runId) return { exitCode: 2, json: { ok: false, error: 'missing_run_id' } };
  if (!args.tasks) return { exitCode: 2, json: { ok: false, error: 'missing_tasks' } };

  // Tests are runnable unless the task explicitly declares otherwise (`--tests-runnable 0`).
  const testsRunnable = args.testsRunnable !== '0';
  const runId = args.runId;
  const slugs = args.tasks.split(',').map((s) => s.trim()).filter(Boolean);
  const stateRoot = args.stateRoot || defaultStateRoot();
  const repoRoot = path.resolve(args.repoRoot || REPO_ROOT_DEFAULT);
  const coreDbPath = args.coreDb || defaultCoreDb();
  const seed = Number.parseInt(args.seed || '20261127', 10);

  const runRoot = path.join(stateRoot, 'fair-compare', runId);
  const hiddenRoot = path.join(stateRoot, 'fair-compare-hidden', runId);

  if (fs.existsSync(path.join(runRoot, 'run.json'))) {
    return { exitCode: 1, json: { ok: false, error: 'run_exists', runRoot } };
  }

  fs.mkdirSync(runRoot, { recursive: true });
  fs.mkdirSync(hiddenRoot, { recursive: true });

  const runJson = buildRunJson({ runId, seed, args, slugs });
  fs.writeFileSync(path.join(runRoot, 'run.json'), `${JSON.stringify(runJson, null, 2)}\n`);
  // A run.json marker in hiddenRoot so the SAME cleanup guard can remove it (see cmd-cleanup).
  fs.writeFileSync(path.join(hiddenRoot, 'run.json'), `${JSON.stringify(runJson, null, 2)}\n`);
  // fix-up 16: the run-level landed-fix-choice list (provenance, never bundle bytes), so
  // `report` prints `resolved` both WITH and WITHOUT those tests from the run's OWN record.
  writePinnedChoices({ hiddenRoot, runId, taskIds: slugs });

  const git = defaultGit;
  const mirrorRoot = path.join(runRoot, 'mirrors');
  const summary = [];
  let hadError = false;

  for (const slug of slugs) {
    try {
      const task = resolveTask({ repoRoot, slug, coreDbPath, git });
      const brief = renderArmBrief(task);
      // An arm brief that says the tests cannot be run is refused, unless the task
      // declares `testsRunnable: false`, in which case the arm is labelled `blind` instead.
      const runnability = briefRunnability(brief, testsRunnable);
      if (runnability.refused) {
        hadError = true;
        summary.push({ taskId: task.taskId, error: 'blind_brief_refused', line: runnability.line });
        stderr.write(`fair-compare prepare: refusing task ${task.taskId} — its arm brief says the tests cannot be run:\n  ${runnability.line}\n`);
        continue;
      }
      if (runnability.blind) task.blind = true;
      const taskDir = path.join(hiddenRoot, 'tasks', task.taskId);
      fs.mkdirSync(taskDir, { recursive: true });
      fs.writeFileSync(path.join(taskDir, 'task.json'), `${JSON.stringify(task, null, 2)}\n`);
      fs.writeFileSync(path.join(taskDir, 'brief.md'), brief);

      ensurePastMirror({ repoRoot, base: task.base, mirrorRoot, git });

      const graderDir = path.join(taskDir, 'grader');
      const bundle = buildGrader({ task, repoRoot, workDir: graderDir, runs: 3, git });
      fs.writeFileSync(path.join(graderDir, 'bundle.json'), `${JSON.stringify(bundle, null, 2)}\n`);

      const f2p = bundle.tests.filter((t) => t.kind === 'f2p');
      const p2p = bundle.tests.filter((t) => t.kind === 'p2p');
      summary.push({
        taskId: task.taskId,
        base: task.base,
        hunks: task.hunks,
        f2p: f2p.length,
        p2p: p2p.length,
        dropped: bundle.dropped.length,
        loadFailAtBase: f2p.filter((t) => t.loadFailAtBase).length,
        valid: bundle.valid,
        blind: Boolean(task.blind),
      });
    } catch (e) {
      hadError = true;
      summary.push({ taskId: slug, error: (e && e.message) || String(e) });
    }
  }

  return {
    exitCode: hadError ? 1 : 0,
    json: { ok: !hadError, runRoot, hiddenRoot, tasks: summary },
  };
}

module.exports = { run, buildRunJson, parseArgs };
