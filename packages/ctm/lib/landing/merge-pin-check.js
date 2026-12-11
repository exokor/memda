'use strict';
// The DERIVED-PIN
// check for the two landing paths that never reach the gate — the direct merge
// (`lib/landing/owner-merge.js#runOwnerMerge`) and the resolver (`lib/landing/resolve-cli.js#cmdResolve`).
//
// Why it exists. Every GATED landing runs `train.refreshTrain` over the `.ctm.json#landing.refresh[]`
// entries before the gate, so a tree-bound derived file (the closure policy's `sourceBindings`
// digests, the broker protocol manifest, the docs INDEX, the route golden, the capability manifest)
// is regenerated on the train that lands. The owner-merge and resolve paths skipped that pass, and
// they are ADMITTED on the proof of a tree no generator has seen: union and direct merges
// have shipped derived-pin reds (broker manifest, closure bindings, test-file-count ceilings, reach
// ceilings, docs INDEX, oss-isolation), each one costing a fix-forward commit and hours of re-gating.
//
// The rule this module states:
//   * `regenerate: true` (the owner merge) runs the SAME refresh pass, on a probe worktree at the
//     commit about to land, through `train.refreshTrain` — the one implementation of that pass
//     (`merge-first-refresh.js` is the merge-first caller of it). If an owned path moved, the
//     refreshed commit replaces the candidate, keeping the ORIGINAL commit's parents and carrying
//     the trailer `Derived-Refresh: <paths>`.
//   * The ratchet checks (never regenerated — a ratchet move is a human commit) then run in the
//     probe worktree, in the fixed order.
//   * Any red refuses: `{ ok: false, code: 'derived_pins_red', reds: [{check, command, exit, tail}] }`
//     with the last 20 output lines per red. A regenerate that FAILED is `refresh_failed`, the same
//     shape.
//   * `regenerate: false` (the resolver) runs the checks on a probe worktree at the resolver tip —
//     the resolver regenerates nothing, so it MEASURES and refuses, and the refusal carries the
//     regenerate command (from `.ctm.json#landing.refresh[]`) for every red derived file.
//   * A check whose SCRIPT the probe tree does not carry is NOT APPLICABLE to that tree: it is skipped
//     and recorded as `{check, skipped: 'absent'}`, never a red — exactly what `tools/test-gate.sh`
//     prints for a check whose tool the tree lacks ("privacy: not run (this tree carries no
//     tools/privacy/cli.js)"). A scratch world (the landing fixtures, a fresh export, a repo that never
//     carried the tooling) is a tree these checks have no opinion about, and reading "the script is not
//     here" as a red refused every `land resolve` and every owner merge in one. A tree where every
//     check is absent therefore passes.
//
// The kill switch is `LAND_MERGE_PIN_CHECK=0`, default on, read per call.

const fs = require('fs');
const os = require('os');
const path = require('path');

const train = require('./train');
const { landingError, commitTree, commonDir, runGitRaw } = require('./git');
const { resolveAgentDir, resolveBinDir } = require('@memda/shared/repo-root.js');
const { boolFlag } = require('../env-flags');

// The kill switch. Source default ON; `LAND_MERGE_PIN_CHECK=0` restores the pre-fix
// behaviour exactly — no probe worktree, no check, the candidate commit lands as it was built.
function pinCheckEnabled() {
  return boolFlag('LAND_MERGE_PIN_CHECK', true);
}

const DERIVED_PINS_RED = 'derived_pins_red';
const REFRESH_FAILED = 'refresh_failed';
// The two refusal codes this module can return, as one frozen object so a caller routes on names
// rather than on string literals it spells a second time.
const CODES = Object.freeze({ derived: DERIVED_PINS_RED, refresh: REFRESH_FAILED });
// The output tail: the last N output lines of a red check travel in the refusal.
const TAIL_LINES = 20;
// One check's ceiling. The whole pass is budgeted at under 90 s on box-a; this is the
// "something is wrong" bound, wide enough that a saturated host is not read as a red check.
const CHECK_TIMEOUT_MS = 300000;

// The layout this module's commands are relative to, resolved through the same probes the runner
// uses (`packages/shared/repo-root.js`) rather than spelled: the export renames `bin/` to `tools/` and
// `packages/ctm/` to `packages/ctm/`, so a literal would name a path one layout lacks. The
// commands run in the PROBE WORKTREE (cwd), so only the RELATIVE spelling matters.
const LAYOUT_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const relDir = (absolute) => path.relative(LAYOUT_ROOT, absolute).split(path.sep).join('/');
const CTM_DIR = relDir(path.resolve(__dirname, '..', '..'));
const MEMDA_DIR = relDir(resolveAgentDir(__dirname, { root: LAYOUT_ROOT }));
const BIN_DIR = relDir(resolveBinDir(__dirname, { root: LAYOUT_ROOT }));
// `<bin dir>` as seen FROM a project directory (`../../tools` here, `../../tools` in the export).
const binFrom = (projectDir) => path.relative(path.join(LAYOUT_ROOT, projectDir), path.join(LAYOUT_ROOT, BIN_DIR)).split(path.sep).join('/');

// In the canonical order. The ratchets are the FIRST entries: they are the ceiling lints a
// union can push over (the reason this module exists), and the three "belt-and-braces" checks after
// them re-prove what the refresh pass just regenerated. `cwdRel` is where the command runs, relative
// to the probe worktree root.
const PIN_CHECKS = Object.freeze([
  Object.freeze({
    check: 'test-file-count:ctm',
    cwdRel: CTM_DIR,
    argv: ['node', `${binFrom(CTM_DIR)}/test-file-count-lint.js`, '--config', 'lint/test-file-count-baseline.json'],
  }),
  Object.freeze({
    check: 'test-file-count:memda',
    cwdRel: MEMDA_DIR,
    argv: ['node', `${binFrom(MEMDA_DIR)}/test-file-count-lint.js`, '--config', 'lint/test-file-count-baseline.json'],
  }),
  Object.freeze({
    check: 'test-reach',
    cwdRel: '.',
    argv: ['node', `${BIN_DIR}/test-reach-lint.js`, '--config', 'lint/test-reach-baseline.json'],
  }),
  Object.freeze({
    check: 'oss-isolation',
    cwdRel: '.',
    argv: ['node', `${BIN_DIR}/export.js`, 'routes', '--check', '--ratchet', 'lint/oss-isolation-baseline.json', '--repo', '.'],
  }),
  Object.freeze({
    check: 'test-broker-protocol',
    cwdRel: '.',
    argv: ['node', `${BIN_DIR}/test-broker-protocol.js`, '--root', '.'],
  }),
  Object.freeze({
    check: 'closure-policy-rebind',
    cwdRel: '.',
    argv: ['node', `${BIN_DIR}/closure-policy-rebind.js`, '--check'],
  }),
  Object.freeze({
    check: 'doc-index',
    cwdRel: '.',
    argv: ['node', `${BIN_DIR}/generate-doc-index.js`, '--docs-dir', `${CTM_DIR}/docs`, '--check'],
  }),
]);

// `command` in the failure shape: the runnable line an operator can paste, in the probe worktree's
// own layout (the argv above, shell-quoted the one way the repository quotes a command).
function commandOf(pin) {
  return pin.argv.map(train.shQuote).join(' ');
}

function tailOf(text, lines = TAIL_LINES) {
  const all = String(text || '').split('\n');
  while (all.length && all[all.length - 1] === '') all.pop();
  return all.slice(-lines);
}

// The `.ctm.json#landing.refresh[]` entry that regenerates what a red check measures, matched by the
// SCRIPT its argv runs (`node tools/test-broker-protocol.js --root .` ↔ `node tools/test-broker-protocol.js
// --write-manifest`). This is the hint, and it reads the ONE derived-file list the repository
// already has — there is no second list here.
//
// `scriptArg` is the argv word itself (the path the command resolves through its own `cwd`), `scriptOf`
// its basename: both spellings of the same word, so the hint matcher and the applicability probe below
// can never disagree about which script a pin runs.
function scriptArg(pin) {
  return pin.argv.find((word) => typeof word === 'string' && /\.js$/.test(word)) || null;
}

function scriptOf(pin) {
  const arg = scriptArg(pin);
  return arg ? path.basename(arg) : null;
}

// Is this check APPLICABLE to the probe tree? A check is run by a script of THIS repository, so
// a tree that does not carry that script at the path the pin's own `cwdRel` + argv resolve is a tree the
// check has no opinion about — the same verdict `tools/test-gate.sh` prints for a check whose tool the
// tree lacks ("privacy: not run (this tree carries no tools/privacy/cli.js)"). A scratch world (the
// landing fixtures, a fresh export) carries neither `bin/` nor the project directories, and reading
// that as seven red checks refused every `land resolve` and every owner merge in such a tree.
//
// `cwd` is the directory the command runs in, already resolved from `pin.cwdRel` by the caller.
function applicableAt(cwd, pin) {
  const arg = scriptArg(pin);
  if (!arg) return false;
  return isDirectory(cwd) && isFile(path.resolve(cwd, arg));
}

// One `stat`, no throw: an absent path is "not there", never an error this pass turns into a red.
function isDirectory(target) {
  return statKind(target, 'directory');
}

function isFile(target) {
  return statKind(target, 'file');
}

function statKind(target, kind) {
  try {
    const stat = fs.statSync(target);
    return kind === 'directory' ? stat.isDirectory() : stat.isFile();
  } catch {
    /* expected: a path the probe tree does not carry is the `absent` verdict, not a failure */
    return false;
  }
}

function hintFor(checkName, config) {
  const pin = PIN_CHECKS.find((candidate) => candidate.check === checkName);
  const script = pin ? scriptOf(pin) : null;
  if (!script) return null;
  const entries = config && Array.isArray(config.refresh) ? config.refresh : [];
  const entry = entries.find((candidate) => candidate && typeof candidate.run === 'string' && candidate.run.includes(script));
  return entry ? entry.run : null;
}

// The hint lines a resolver refusal carries: one regenerate command per red derived file, in the
// order the checks ran, deduplicated (several checks can be fed by one entry and vice versa).
function refreshHints(reds, config) {
  const hints = [];
  for (const red of Array.isArray(reds) ? reds : []) {
    const hint = red && red.hint ? red.hint : hintFor(red && red.check, config);
    if (hint && !hints.includes(hint)) hints.push(hint);
  }
  return hints;
}

// The parents of `commit`, in git's own order (`rev-list --parents -n 1` prints `<commit> <p1> <p2>`).
function parentsOf(cwd, commit) {
  const res = runGitRaw(cwd, ['rev-list', '--parents', '-n', '1', commit]);
  if (res.status !== 0) throw landingError('git_failed', `cannot read the parents of ${commit}`, { cwd, commit, stderr: res.stderr });
  const parts = String(res.stdout || '').trim().split(/\s+/).filter(Boolean);
  return parts.slice(1);
}

function messageOf(cwd, commit) {
  const res = runGitRaw(cwd, ['log', '-1', '--format=%B', commit]);
  if (res.status !== 0) throw landingError('git_failed', `cannot read the message of ${commit}`, { cwd, commit, stderr: res.stderr });
  return String(res.stdout || '').replace(/\n+$/, '');
}

function treeOf(cwd, commit) {
  const res = runGitRaw(cwd, ['rev-parse', `${commit}^{tree}`]);
  if (res.status !== 0) throw landingError('git_failed', `cannot read the tree of ${commit}`, { cwd, commit, stderr: res.stderr });
  return String(res.stdout || '').trim();
}

// The refresh pass. The `job`/`built` pair `train.refreshTrain` reads is built so that a
// REMADE commit keeps the candidate's own parents (`built.base` + `job.tip` are exactly `parentsOf`),
// which is what makes a refreshed owner merge still a fast-forward of the target (`[old, tip]`).
//
// Returns `{ commit, refreshed }` — `commit` is the candidate itself when nothing moved.
async function regenerate({ cwd, dir, commit, config, jobId, log, signal, cachePaths = [] }) {
  const entries = train.matchingRefreshEntries(config);
  if (!entries.length) return { commit, refreshed: [], created: false };
  const parents = parentsOf(cwd, commit);
  const built = { kind: 'train', base: parents[0] || commit, tree: treeOf(cwd, commit), train: commit };
  const job = {
    id: jobId,
    tip: parents[1] || parents[0] || commit,
    branch: `pins(${jobId})`,
    title: 'derived-pin probe',
  };
  let run;
  try {
    run = await train.refreshTrain({
      cwd,
      dir,
      job,
      built,
      entries,
      log,
      signal,
      // The generators are ordinary node scripts of THIS tree, so the probe needs the tree's caches
      // (`landing.cachePaths`, `node_modules`) before the first entry runs — a probe worktree has no
      // `node_modules` of its own (it is git-ignored, so git cannot put one there). This is the seam
      // `train.refreshTrain` exposes for exactly that window; `batch-regeneration.js` links the same
      // paths the same way.
      prepareWorktree: cachePaths.length
        ? ({ dir: worktreeDir }) => train.linkCachePaths(worktreeDir, cwd, cachePaths)
        : undefined,
    });
  } catch (error) {
    if (error && error.code === 'stopped') throw error; // the operator's stop, never this pass's verdict
    /* REPORT: a generator that exited non-zero (or timed out, or left unmerged paths) proves nothing
       about this commit — the caller refuses with `refresh_failed` and the entry named */
    return {
      created: true,
      failure: {
        check: 'refresh',
        command: entries.map((entry) => entry.run).join(' && '),
        exit: error && Number.isInteger(error.status) ? error.status : null,
        tail: [String((error && (error.message || error.code)) || 'refresh failed').slice(0, 500)],
      },
    };
  }
  const refreshed = Array.isArray(run.refreshed) ? run.refreshed : [];
  if (!refreshed.length) return { commit, refreshed: [], created: true };
  // `refreshTrain` remakes the commit with the parents it was handed; re-create it here so the
  // refreshed commit carries the CANDIDATE's own parents and the trailer. Plumbing only
  // (`write-tree` + `commit-tree`): a real `git commit` would fire this repository's pre-commit hook.
  const message = `${messageOf(cwd, commit)}\n\nDerived-Refresh: ${refreshed.join(' ')}`;
  const remade = commitTree(dir, run.tree, parents, message);
  return { commit: remade, refreshed, created: true };
}

// The ratchet checks, in order, in the probe worktree. Sequential on purpose — the order is
// fixed, and the whole pass is a few seconds each. A check the tree does not carry is skipped
// (`{check, skipped: 'absent'}`), never measured: see `applicableAt` for why a missing script is not a red.
//
// Returns `{ reds, skipped }`: the red rows and the not-applicable records.
async function runChecks({ dir, signal }) {
  const reds = [];
  const skipped = [];
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'land-pins-'));
  try {
    for (const pin of PIN_CHECKS) {
      const cwd = pin.cwdRel && pin.cwdRel !== '.' ? path.join(dir, pin.cwdRel) : dir;
      if (!applicableAt(cwd, pin)) {
        skipped.push({ check: pin.check, skipped: 'absent' });
        continue;
      }
      const command = commandOf(pin);
      const outFile = path.join(scratch, `${pin.check.replace(/[^a-zA-Z0-9]+/g, '-')}.out`);
      // Re-created per check, never assumed: the scratch directory is this pass's own, and a host that
      // sweeps its temp directory mid-pass must not be able to turn a check into an ENOENT crash.
      fs.mkdirSync(scratch, { recursive: true });
      const fd = fs.openSync(outFile, 'a');
      let res;
      try {
        // eslint-disable-next-line no-await-in-loop -- the checks share the machine and run one at a time
        res = await train.runShell(command, { cwd, logFd: fd, timeoutMs: CHECK_TIMEOUT_MS, signal });
      } finally {
        fs.closeSync(fd);
      }
      if (res.aborted) throw landingError('stopped', `derived-pin check ${pin.check} was stopped`, { check: pin.check });
      if (res.timedOut) {
        reds.push({ check: pin.check, command, exit: null, timedOut: true, tail: tailOf(fs.readFileSync(outFile, 'utf8')) });
        continue;
      }
      if (res.error) {
        reds.push({ check: pin.check, command, exit: null, tail: [...tailOf(fs.readFileSync(outFile, 'utf8')), String(res.error.message || res.error)] });
        continue;
      }
      if (res.status !== 0) {
        reds.push({ check: pin.check, command, exit: res.status, tail: tailOf(fs.readFileSync(outFile, 'utf8')) });
      }
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  return { reds, skipped };
}

/**
 * The derived-pin check for one candidate commit.
 *
 * @param {{cwd:string, config?:object, commit:string, regenerate?:boolean, jobId?:string,
 *   trainsRoot?:string, log?:string|null, signal?:AbortSignal}} args
 * @returns {Promise<{ok:true, commit:string, refreshed:string[], seconds:number, skipped:object[],
 *     flagOff?:true}
 *   | {ok:false, code:string, reds:object[], hint:string[], seconds:number, skipped:object[]}>}
 *   `skipped` holds `{check, skipped: 'absent'}` for every check this tree does not carry;
 *   an empty array means every pin was measured. `flagOff` marks the kill-switch result.
 */
async function checkMergePins({
  cwd, config = null, commit, regenerate: regen = false, jobId = null, trainsRoot = null, log = null, signal,
} = {}) {
  const started = Date.now();
  const seconds = () => Number(((Date.now() - started) / 1000).toFixed(3));
  // The kill switch is read FIRST and per call, so `LAND_MERGE_PIN_CHECK=0` restores the
  // pre-fix behaviour exactly — no worktree is created and no child is spawned. `flagOff` says so, so
  // an `ok: true` with nothing refreshed and nothing skipped is never read as "the pins were measured".
  if (!pinCheckEnabled()) return { ok: true, commit, refreshed: [], skipped: [], flagOff: true, seconds: seconds() };
  if (typeof commit !== 'string' || !commit) {
    return { ok: false, code: REFRESH_FAILED, reds: [{ check: 'commit', command: '', exit: null, tail: ['no commit was given to the derived-pin check'] }], hint: [], seconds: seconds() };
  }
  const rootDir = trainsRoot || train.trainsRoot(cwd, commonDir(cwd)).dir;
  const id = jobId || `pins-${String(commit).slice(0, 12)}`;
  const dir = train.trainDirFor(rootDir, id);
  const cachePaths = Array.isArray(config && config.cachePaths) ? config.cachePaths : [];
  // `refreshTrain` materializes the probe itself; every other path creates it here. Either way the
  // worktree is this pass's own (`land-<id>`) and is removed in the `finally` below, so a landing's
  // worktree footprint is what it was before this module existed.
  let created = false;
  let target = commit;
  let refreshed = [];
  try {
    if (regen) {
      const run = await regenerate({ cwd, dir, commit, config, jobId: id, log, signal, cachePaths });
      // `refreshTrain` may leave its probe worktree behind on a failed entry; the `finally` below
      // removes it, which is why `created` is set before the early return.
      created = run.created;
      if (run.failure) {
        return { ok: false, code: REFRESH_FAILED, reds: [run.failure], hint: [], seconds: seconds() };
      }
      target = run.commit;
      refreshed = run.refreshed;
      // A repository with no `landing.refresh` entry has no derived tree to regenerate, but the
      // ratchet checks still have to run — so the probe is created here, as the resolver path does.
      if (!created) {
        train.addTrainWorktree(cwd, dir, commit, id);
        created = true;
      }
    } else {
      train.addTrainWorktree(cwd, dir, commit, id);
      created = true;
    }
    // The lints need the tree's own caches (`test-reach-lint` runs on acorn): symlinked from the
    // caller's checkout exactly as the gate and the base rerun do, never installed.
    train.linkCachePaths(dir, cwd, cachePaths);
    const { reds, skipped } = await runChecks({ dir, signal });
    if (reds.length) {
      const withHints = reds.map((red) => ({ ...red, hint: hintFor(red.check, config) }));
      return {
        ok: false,
        code: DERIVED_PINS_RED,
        reds: withHints,
        hint: refreshHints(withHints, config),
        commit: target,
        seconds: seconds(),
        skipped,
      };
    }
    return { ok: true, commit: target, refreshed, seconds: seconds(), skipped };
  } finally {
    if (created) train.removeTrainWorktree(cwd, dir);
  }
}

module.exports = {
  CODES,
  PIN_CHECKS,
  TAIL_LINES,
  pinCheckEnabled,
  checkMergePins,
  refreshHints,
};
