'use strict';

// `fair-compare grade --run-id <id> [--state-root d] [--driver dev|fake] [--dev-port n] [--no-judges]`.
//
// Verifies the frozen manifest first (exit 2 on a mismatch), builds the run's driver (dev or fake),
// creates the two judge parent sessions through the driver (strong pick for one, economy for the other)
// and hands `gradeAll` the real hidden grader. Prints a JSON summary; exit 0 on success, 2 on a
// manifest mismatch, 1 on any other failure.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { gradeAll } = require('./grade-run');
// The tools checkout ROOT, resolved by the bin-dir PROBE (packages/shared/repo-root) rather than by counting
// `..`s: it is what every graded scratch checkout borrows `node_modules` from, and a hand-computed
// path lands in a directory that holds no dependencies (silent all-fail grading).
const { resolveRepoRootByBinDir } = require('@memda/shared/repo-root');

const DEPS_SOURCE_ROOT = resolveRepoRootByBinDir(__dirname);

function parseArgs(argv) {
  const args = { driver: 'dev', devPort: null, noJudges: false, runId: null, stateRoot: null };
  const list = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < list.length; i += 1) {
    const token = list[i];
    if (token === '--run-id') args.runId = list[++i];
    else if (token === '--state-root') args.stateRoot = list[++i];
    else if (token === '--driver') args.driver = list[++i];
    else if (token === '--dev-port') args.devPort = Number(list[++i]);
    else if (token === '--no-judges') args.noJudges = true;
  }
  return args;
}

function resolveStateRoot(args) {
  return args.stateRoot || process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state', 'ctm-memda');
}

function resolveRoots(args) {
  if (!args.runId) throw new Error('--run-id is required');
  const stateRoot = resolveStateRoot(args);
  return {
    stateRoot,
    runRoot: path.join(stateRoot, 'fair-compare', args.runId),
    hiddenRoot: path.join(stateRoot, 'fair-compare-hidden', args.runId),
  };
}

function buildDriver(args) {
  if (args.driver === 'fake') {
    const { createFakeDriver } = require('./fake-driver');
    return createFakeDriver({});
  }
  const { createDevDriver } = require('./dev-driver');
  return createDevDriver({ ctmPort: args.devPort });
}

async function createJudges(driver, runConfig, cwd) {
  const models = (runConfig && runConfig.models) || {};
  const plan = [
    { role: 'a', pick: models.strong },
    { role: 'b', pick: models.economy },
  ];
  const judges = [];
  for (const { role, pick } of plan) {
    if (!pick || !pick.model) continue;
    const session = await driver.createSession({
      role: 'parent',
      cwd,
      model: pick.model,
      route: pick.route,
      effort: (runConfig.caps && runConfig.caps.effort) || undefined,
      prompt: 'Blind judge parent session: review workers are delegated from here.',
    });
    const parentCtmSessionId = session && (session.ctmSessionId || session.sessionId);
    await driver.setDelegatePick({ ctmSessionId: parentCtmSessionId, model: pick.model, route: pick.route });
    judges.push({ role, parentCtmSessionId });
  }
  return judges;
}

function summarize(result) {
  const heads = Object.values(result.byBlindId);
  return {
    ok: result.ok,
    heads: heads.length,
    graded: heads.filter(head => head.grade).length,
    judged: heads.filter(head => Object.keys(head.judges).length > 0).length,
    blindIds: heads.map(head => head.blindId),
    noHead: result.noHead,
    errors: result.errors,
  };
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
  const { runRoot, hiddenRoot } = roots;

  const { verifyManifest } = require('./manifest');
  try {
    verifyManifest({ runRoot, hiddenRoot });
  } catch (error) {
    return { exitCode: 2, json: { ok: false, error: error.code || 'manifest_mismatch', message: String(error.message || error) } };
  }

  try {
    const runConfig = JSON.parse(fs.readFileSync(path.join(runRoot, 'run.json'), 'utf8'));
    fs.mkdirSync(hiddenRoot, { recursive: true });
    const driver = buildDriver(args);
    const judges = args.noJudges ? [] : await createJudges(driver, runConfig, hiddenRoot);
    const result = await gradeAll({
      runRoot,
      hiddenRoot,
      seed: runConfig.seed,
      deps: {
        gradeHead: require('./grader').gradeHead,
        driver,
        judges,
        depsSourceRoot: DEPS_SOURCE_ROOT,
      },
    });
    return { exitCode: result.ok ? 0 : 1, json: summarize(result) };
  } catch (error) {
    return { exitCode: 1, json: { ok: false, error: error.code || 'grade_failed', message: String(error.message || error) } };
  }
}

module.exports = { run, parseArgs, resolveRoots, createJudges, DEPS_SOURCE_ROOT };
