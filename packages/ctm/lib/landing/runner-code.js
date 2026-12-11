'use strict';
// The landing RUNNER must execute the repository's MAIN-worktree
// landing code — whoever started it, and however long it drains.
//
// Two ways it used to run the wrong code, one fix each:
//   * `land submit` spawns `node <the submitter's own bin/land.js> run`, and an agent submits from
//     a linked worktree under `.claude/worktrees/`; a worktree that is behind main therefore ran
//     every later job on its stale landing code. `runnerScriptFor` re-roots the script at main.
//   * the drain loop is long-lived (`for (;;)`, one process serving jobs submitted hours later), so
//     a runner that DID start from main kept serving them with the code it loaded at process start.
//     `landingCodeRevision` + `shouldHandOff` are how `bin/land.js` notices that main's landing
//     code moved and hands the queue to a fresh runner on the new code.
//
// Both questions ("where is this script's repository root", "does main carry it") are asked of git,
// through lib/landing/git.js's ledgered `spawnSync`: this module makes no synchronous filesystem or
// child-process call of its own, so it adds no site to lib/main-thread-lint.js's per-site ledger
// (whose entries are keyed by file + call text). "Does main have this file" is therefore a question
// about main's COMMITTED tree — `rev-parse HEAD:<path>` — which is exactly the code a runner is
// supposed to execute; a main checkout that predates the file answers "no" and keeps the caller's
// own script.
//
// Error contract: in the LEGACY (unenrolled) case nothing here throws — `runnerScriptFor` falls back
// to `selfFile` and `landingCodeRevision` returns null ("cannot tell"), and a null revision never
// hands off. Enrollment changes exactly that one thing; see the enrollment paragraph below.
//
// Enrollment adds the third
// answer: an ENROLLED repository (a v2 publication control at `<landing>/publication-control`) must
// run the CERTIFIED ENGINE PIN, not main. Both helpers below therefore first ask
// lib/landing/runtime-pin.js, and in that mode a missing, malformed, tampered or unproven pin is a
// typed refusal (`runtime_pin_invalid` / `runtime_pin_unproven` / `engine_revision_unknown`): it is
// never a fall back to main's code, and it is never a "cannot tell" null either.
//
// The enrollment check does NOT read the LAND_EVENTUAL_INTEGRATION feature flag: the flag governs
// whether NEW optimistic integration work is started, while this pin is the recovery/execution
// safety floor, so a disabled flag can never turn an enrolled repository back into "run unverified
// main". A v1 (or absent) control is exactly the legacy path, unchanged.
//
// `state.landingDir` + `publication-store.readControl` are the only readers of that enrollment state.
// readControl's own damage refusals are deliberate: an enrollment directory with no control.json
// (`control_missing`) or an unreadable one (`control_unreadable`) is damage and propagates — a
// malformed enrollment sentinel is never silently downgraded to "not enrolled".

const path = require('path');
const { runGitRaw } = require('./git');
const state = require('./state');
const publicationStore = require('./publication-store');
const runtime = require('./runtime-pin');

// The CTM project directory, as THIS file's own `__dirname` walk (`landing/` -> `lib/` -> the
// project): `packages/ctm`, from the repo-root candidates. NOT the layout
// table (`tools/lib-repo-layout.js`): this file ships in the packed create-memda payload, which does
// not carry that module, so a relative load of it is refused by the public runtime closure walk —
// the same reason (and the same two walks) as its sibling lib/landing/train.js.
const LAYOUT_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const CTM_DIR = path.relative(LAYOUT_ROOT, path.resolve(__dirname, '..', '..')).split(path.sep).join('/');

// The repository-root files the runner loads for the QUARANTINE RELEASE FENCE, as paths relative to
// the repository root (LAYOUT_ROOT). `lib/landing/gate.js#loadReleaseGuard` loads the guard itself with
// a LAZY `require('../../../../tools/quarantine-release-guard')`, and the guard pulls the rest of this
// list at load time — so a fix to any of them is code the runner EXECUTES but that moves neither
// `lib/landing` nor `bin/land.js`, and `landingCodeRevision` below would not see it.
//
// An incident: main took "fix(quarantine-release-guard): a released row is skipped whose test file
// the release deletes" while a runner was still draining. `gate.js` had
// `require`d the 11:24 guard into its module cache, so both the runner's admission
// (`quarantine-release-admission.js#refusalForMember`) and its automatic sweep
// (`queue-holds.js#releaseFenceHolds`) kept refusing a release the CURRENT guard accepts, and — because
// neither `lib/landing` nor `bin/land.js` had moved — `shouldHandOff` never fired and the runner never
// handed off. The fence closure is part of "the landing code this runner runs", so its committed blobs
// join the revision and a runner that loaded an older copy hands off between batches, exactly as it
// already does when `lib/landing` moves. (A change to `lib/landing/queue-holds.js` — which is where the
// sweep reads this revision — moves the tree id and so re-arms this fix for itself.)
//
// Spelled as repository-root-relative paths, never through the layout table (`tools/lib-repo-layout.js`):
// this file ships in the packed create-memda payload, which does not carry that module (the same reason
// `CTM_DIR` above is a `__dirname` walk).
//
// The component is ADDITIVE and presence-shaped: it is appended (one blob id per entry, `-` for a file
// this tree does not carry) only when the tree carries AT LEAST ONE of these files, and a tree that
// carries none keeps the two-component `lib:cli` answer — which is the spelling the pinned-engine mode
// and the legacy path have always shared (see the P7 v1 case in tests-integration/landing-runner-code.test.js).
// A tree that carries no fence code has none to fingerprint, and a later commit that ADDS the guard
// moves the revision, so the fix arms itself the moment the fence lands.
const FENCE_GUARD_FILES = Object.freeze([
  'tools/quarantine-release-guard.js', // the guard itself (gate.js#loadReleaseGuard's lazy require)
  'tools/quarantine-lib.js', // ... and its load-time closure
  'tools/whole-file-pass-receipt.js',
  'tools/lib-repo-layout.js',
]);

// Read-only git probe: the raw result, or null when git could not be spawned at all.
function probe(cwd, args) {
  try {
    return runGitRaw(cwd, args);
  } catch (error) {
    /* expected: no git on PATH, or the directory is gone — the caller keeps its own answer */
    return null;
  }
}

// Trimmed stdout of a read-only git probe, or null when git failed (or is not installed).
function gitOut(cwd, args) {
  const res = probe(cwd, args);
  return res && res.status === 0 ? res.stdout.replace(/\s+$/, '') : null;
}

// The v2 control for `mainDir`'s repository, or null for the legacy path: no landing root at all
// (not a repository), or a control that is absent or v1. Damage throws (see the header).
function enrollmentFor(mainDir) {
  let root;
  try {
    root = state.landingDir(mainDir);
  } catch (error) {
    /* expected: not a repository (or no git) — every caller keeps its own legacy answer */
    return null;
  }
  const control = publicationStore.readControl(root);
  if (!control || control.controlVersion !== 2) return null;
  return { root, control };
}

// The VERIFIED pinned engine for an enrolled repository, or null when this repository is not
// enrolled (legacy). Throws a typed refusal when it is enrolled and the pin is missing, malformed or
// tampered.
function pinnedRuntime(mainDir, options) {
  const enrollment = enrollmentFor(mainDir);
  if (!enrollment) return null;
  return runtime.resolveRuntimePin({ cwd: mainDir, root: enrollment.root }, options);
}

// The installed reference-transaction guard is a COPY, rendered from
// tools/landing-ref-guard.sh at INSTALL time (`lib/landing/guard-install.js#renderGuardScript`), so a
// rule the source of truth has carried since never reaches a box until that copy is refreshed —
// observed live with rule (c) and now with rule (a′), the train claim this change adds.
//
// The runner is the one process that must not run against a stale fence, so a runner START reconciles
// its own copy before it takes anything: `ensureLegacyGuardCurrent` rewrites ONLY our own stale copy
// (never a missing hook, never a foreign hook, never a v2-enrolled repository, and nothing at all when
// the bytes already match). Best-effort by design — a copy we cannot refresh is reported on the
// progress line the caller prints and the runner keeps draining, exactly as the pull path does it
// (`sync.js#refreshStaleGuard`).
function refreshInstalledGuard(cwd, progress = () => {}) {
  const guardInstall = require('./guard-install');
  const { loadLandingConfig } = require('./config');
  let common;
  let target;
  try {
    common = gitOut(cwd, ['rev-parse', '--git-common-dir']);
    if (common && !path.isAbsolute(common)) common = path.resolve(cwd, common);
    target = loadLandingConfig(cwd).target;
  } catch (error) {
    /* expected: not a repository, no git, or no readable policy — a runner pointed at such a directory
       takes nothing, and the guard is not this call's to invent */
    return null;
  }
  if (!common || !target) return null;
  try {
    const outcome = guardInstall.ensureLegacyGuardCurrent(common, target);
    if (outcome.refreshed) progress(`landing guard refreshed at ${outcome.hook} (target refs/heads/${target})`);
    return outcome;
  } catch (error) {
    /* REPORT: a guard we cannot refresh must not stop the runner — the pull path reports the same way.
       The refusal the stale copy enforces is the one the next `land guard install` will clear. */
    progress(`could not refresh the landing guard (${(error && error.code) || 'error'})`);
    return null;
  }
}

// The path of `selfFile` inside `mainDir`: the script's own path relative to ITS repository root,
// re-rooted at main. `selfFile` is returned unchanged when main's committed tree does not carry it —
// a main checkout that predates this file still gets a runner — or when git cannot say.
//
// `options.refreshGuard` (passed ONLY by `bin/land.js#cmdRun`, the runner's own start) runs
// `refreshInstalledGuard` above first, so before the runner takes anything the repository's fence is
// brought up to the rules this landing code carries. Read paths (`land status` via stats.js, the
// spawner) never pass it and never touch the hook. Best-effort; it cannot change this function's answer.
function runnerScriptFor(mainDir, selfFile, options) {
  if (options && options.refreshGuard) refreshInstalledGuard(mainDir);
  const pinned = pinnedRuntime(mainDir, options);
  if (pinned) return pinned.script;
  const top = gitOut(path.dirname(path.resolve(selfFile)), ['rev-parse', '--show-toplevel']);
  if (!top) return selfFile;
  const rel = path.relative(top, path.resolve(selfFile));
  if (!rel || rel.startsWith('..')) return selfFile;
  const inMain = gitOut(mainDir, ['rev-parse', '--verify', '--quiet', `HEAD:${rel.split(path.sep).join('/')}`]);
  return inMain ? path.join(mainDir, rel) : selfFile;
}

// A string identifying the landing code COMMITTED at `mainDir`'s HEAD: the tree id of the landing
// library, the blob id of the CLI, and the blob ids of the release-fence files the runner loads
// (`FENCE_GUARD_FILES`). Two runs that answer differently ran different landing code. null means
// "cannot tell" (not a repository, no HEAD, no such path) and never triggers a hand-off. In an ENROLLED
// repository the answer is the PINNED engine revision instead, so advancing main does not move the
// revision a running runner is held to.
//
// The fence files are ADDITIVE (see `FENCE_GUARD_FILES`): a tree that carries none of them keeps the
// two-component answer, so the two core components still decide whether the revision is known at all.
// A fence file the tree does not carry is a stable `-` inside an otherwise-present component, never a
// null: a null is "cannot tell", and one missing fence file must not stop every later hand-off.
function landingCodeRevision(mainDir, options) {
  const pinned = pinnedRuntime(mainDir, options);
  if (pinned) return pinned.pin.engineRevision;
  const lib = gitOut(mainDir, ['rev-parse', '--verify', '--quiet', `HEAD:${CTM_DIR}/lib/landing`]);
  const cli = gitOut(mainDir, ['rev-parse', '--verify', '--quiet', `HEAD:${CTM_DIR}/bin/land.js`]);
  if (!lib || !cli) return null;
  const fence = FENCE_GUARD_FILES.map((rel) => gitOut(mainDir, ['rev-parse', '--verify', '--quiet', `HEAD:${rel}`]));
  if (!fence.some(Boolean)) return `${lib}:${cli}`;
  return `${lib}:${cli}:${fence.map((sha) => sha || '-').join(',')}`;
}

// True only when both revisions are known and differ: a hand-off, never a guess.
function shouldHandOff(startRev, nowRev) {
  const known = (rev) => typeof rev === 'string' && rev !== '';
  return known(startRev) && known(nowRev) && startRev !== nowRev;
}

// The `land run` runner's progress lines carry an ISO-8601 timestamp prefix, so the
// no-runner window per hand-off can be measured straight from `landing/logs/runner-*.log`. The stamp
// is the ONLY change to the format: `bin/land.js`'s `progress()` — the one writer of these lines, and
// frozen at its line count — renders every line through this helper. The text after the stamp is
// byte-identical to the old `land: <line>` shape, so every existing reader keeps matching:
// `rewake-watch`'s `JOB_ID_HUMAN_RE` is unanchored (`\bjob <id>\b`), and the `^land: error:` failure
// lines come from `reportFailure`, which never routes through `progress`. `now` is injectable so a
// test can pin the clock; the default is the write moment.
function progressLine(line, now = Date.now()) {
  return `${new Date(Number.isFinite(now) ? now : Date.now()).toISOString()} land: ${line}`;
}

module.exports = { runnerScriptFor, landingCodeRevision, shouldHandOff, refreshInstalledGuard, progressLine, FENCE_GUARD_FILES };
