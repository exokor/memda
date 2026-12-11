'use strict';
// The landing guard installer.
//
// Two installations live here, and exactly one of them is selected per repository:
//
//   * LEGACY — the `landing-ref-guard.sh` target fence, moved here VERBATIM from bin/land.js (which
//     sits at its file-size freeze). Its behaviour, its refusal wording and its chaining rule are
//     unchanged; only the install/read entry points moved.
//   * V2 — an ENROLLED repository (a v2 publication control at `<landing>/publication-control`) gets
//     the two publication hooks rendered by lib/landing/eventual-hooks-install.js, which execute the
//     PINNED engine's driver rather than main's copy. See that module for the wrapper bytes and the
//     verification contract.
//
// The dispatch is decided by the CONTROL alone — never by the LAND_EVENTUAL_INTEGRATION feature flag,
// never by a fact read out of the environment — and a malformed or missing ENROLLED control propagates
// (publication-store.readControl refuses with `control_missing`/`control_unreadable`) instead of
// silently falling back to legacy bytes. A control directory that does not exist at all is `null`:
// that is the legacy path, unchanged.

const fs = require('fs');
const path = require('path');

const { landingError, runGitRaw } = require('./git');
const store = require('./publication-store');
const { GUARD_MARKER } = require('./hook-markers');
const repoRoot = require('@memda/shared/repo-root');

// The v2 installer is loaded lazily: a legacy-only repository (every repository today) never pays for
// the runtime-pin/gate closure. The load is deferred for that closure's cost alone; the shared marker
// lives in the leaf lib/landing/hook-markers.js so this module and the v2 installer stay acyclic.
let eventual = null;
function eventualHooks() {
  if (eventual === null) eventual = require('./eventual-hooks-install');
  return eventual;
}

// The landing root for a repository's common git directory: `<common>/landing`, exactly the path
// lib/landing/state.js#landingDir derives from a cwd.
function landingRootOf(commonDirPath) {
  return path.join(commonDirPath, 'landing');
}

// The control of the repository whose hooks are being installed/read, or null when it was never
// enrolled. Damage throws (see the header).
function readEnrollment(commonDirPath) {
  return store.readControl(landingRootOf(commonDirPath));
}

function isEnrolledV2(control) {
  return control !== null && control !== undefined && control.controlVersion === 2;
}

// --- The reference-transaction target fence ---------------------------------------

const GUARD_HOOK_NAME = 'reference-transaction';
const GUARD_CHAINED_NAME = 'reference-transaction.chained';
// The guard is a repo-root `bin/` script, resolved relative to this file — never a copy, and never
// looked up through PATH (a repo whose PATH lacks the tools directory still installs the fence).
const GUARD_SCRIPT = repoRoot.binScript('landing-ref-guard.sh', __dirname);
const GUARD_TARGET_LINE_RE = /^LANDING_TARGET_REF=.*$/m;

// The guard script's path INSIDE the repository, so the same name can be read back out of the
// target branch's COMMITTED tree. It is derived from GUARD_SCRIPT relative to its own repository root
// with the shared repo-root helper (the one `binScript` above already used), never from a second
// hand-counted `..` depth: the tools → memda-oss export moves `bin/` to `tools/`, and the relative
// path follows the export with no literal to keep in step. Memoised — the root cannot move under a
// running process.
let guardScriptRel = null;
function guardScriptRelativePath() {
  if (guardScriptRel === null) {
    guardScriptRel = path.relative(repoRoot.resolveRepoRoot(path.dirname(GUARD_SCRIPT)), GUARD_SCRIPT);
  }
  return guardScriptRel;
}

function guardHookPath(commonDirPath, name) {
  return path.join(commonDirPath, 'hooks', name);
}

// The one validation + rewrite BOTH renders share (the running file's bytes and the landed commit's):
// a guard is ours only when it carries the managed marker, and only a copy with a
// `LANDING_TARGET_REF=` line can be baked for the branch being moved. `sourceLabel` names where the
// bytes came from — a path, or `<ref>:<path>` — so a refusal points at the copy that is wrong.
function renderGuardSource(source, sourceLabel, target) {
  if (!source.includes(GUARD_MARKER)) {
    throw landingError('guard_script_invalid', `${sourceLabel} is missing its ${GUARD_MARKER} marker`, { file: sourceLabel });
  }
  if (!GUARD_TARGET_LINE_RE.test(source)) {
    throw landingError('guard_script_invalid', `${sourceLabel} has no LANDING_TARGET_REF= line to rewrite`, { file: sourceLabel });
  }
  const line = `LANDING_TARGET_REF=refs/heads/${target}`;
  return source.replace(GUARD_TARGET_LINE_RE, () => line);
}

// The guard script with its `LANDING_TARGET_REF=` line rewritten to `refs/heads/<target>`. Read on
// every install so the installed copy can be compared byte-for-byte with the source of truth.
function renderGuardScript(target) {
  let source;
  try {
    source = fs.readFileSync(GUARD_SCRIPT, 'utf8');
  } catch (error) {
    throw landingError('guard_script_missing', `cannot read the landing guard script at ${GUARD_SCRIPT}: ${error.message}`, {
      file: GUARD_SCRIPT, cause: error,
    });
  }
  return renderGuardSource(source, GUARD_SCRIPT, target);
}

// The LANDED render — the guard script's committed bytes on `refs/heads/<target>` of the
// repository whose hooks are being installed, rewritten for that target exactly like the running
// file's bytes are. The refresh below is the automatic path (`land sync` before a pull, a runner
// start), so it must never install whichever checkout happens to be running: `node
// <feature-worktree>/packages/ctm/bin/land.js sync` runs UNLANDED code, and copying its guard
// into the shared `<common>/hooks` is precisely what `tools/install-hooks.sh`'s landed-tree fence
// refuses. The bytes come out of the target tree (`git --git-dir <common> show <ref>:<path>`), the
// same rule install-hooks applies.
//
// Returns null — never throws — when the repository has nothing landed to copy: the target ref does
// not resolve, or its tree does not carry the guard script at all (a repository that predates it, or
// a scratch fixture world that never had one). That is where install-hooks' fence "skips the
// landed-tree check", and it is the state a caller must leave alone rather than paper over.
function renderLandedGuardScript(commonDirPath, target) {
  const rel = guardScriptRelativePath();
  const ref = `refs/heads/${target}`;
  // Through git.js's raw runner (the landing modules' one registered git child; it throws
  // `git_failed` only when git cannot be spawned, and a non-zero exit is the "nothing landed" case).
  const res = runGitRaw(commonDirPath, ['--git-dir', commonDirPath, 'show', `${ref}:${rel}`]);
  if (res.status !== 0) return null;
  return renderGuardSource(res.stdout, `${ref}:${rel}`, target);
}

// Install (or refresh) the legacy guard. Idempotent by construction: the installed bytes are a pure
// function of the guard script and the target, so a second run writes nothing and — crucially —
// does not move anything aside a second time. A foreign `reference-transaction` hook is moved to
// `reference-transaction.chained` exactly once; if that name is already taken we refuse rather than
// destroy either hook.
// `options.content` installs caller-supplied bytes — the LANDED render — instead of rendering
// the running checkout's file. Default behaviour is unchanged for `land guard install` /
// `land init --guard` / tools/install-hooks.sh, which install the checkout they were run from.
function installLegacyGuard(commonDirPath, target, options = {}) {
  const hooksDir = path.join(commonDirPath, 'hooks');
  const hook = guardHookPath(commonDirPath, GUARD_HOOK_NAME);
  const chained = guardHookPath(commonDirPath, GUARD_CHAINED_NAME);
  const content = options.content === undefined ? renderGuardScript(target) : options.content;
  fs.mkdirSync(hooksDir, { recursive: true });

  let existing = null;
  try {
    existing = fs.readFileSync(hook, 'utf8');
  } catch (error) {
    /* expected: no reference-transaction hook in this repository yet — the common install case */
    existing = null;
  }

  if (existing !== null && !existing.includes(GUARD_MARKER)) {
    if (fs.existsSync(chained)) {
      throw landingError('guard_hook_conflict', `${chained} already exists; refusing to move the foreign ${hook} aside on top of it`, {
        hook, chained,
      });
    }
    fs.renameSync(hook, chained);
  }

  if (existing === content) {
    fs.chmodSync(hook, 0o755);
    return { hook, chained: fs.existsSync(chained) ? chained : null, action: 'unchanged' };
  }

  // Temp file + rename inside the hooks directory: a reader (git, mid-transaction) never sees a
  // half-written hook.
  const staging = path.join(hooksDir, `.${GUARD_HOOK_NAME}.guard.${process.pid}.${Date.now()}`);
  try {
    fs.writeFileSync(staging, content, { mode: 0o755 });
    fs.chmodSync(staging, 0o755);
    fs.renameSync(staging, hook);
  } catch (error) {
    try {
      fs.rmSync(staging, { force: true });
    } catch (cleanupError) {
      /* expected: the staging file is private to this call and lives in the hooks directory; a
         failed cleanup leaves a stray dotfile behind, never a half-installed hook */
    }
    throw landingError('guard_install_failed', `cannot install ${hook}: ${error.message}`, { file: hook, cause: error });
  }
  return {
    hook,
    chained: fs.existsSync(chained) ? chained : null,
    action: existing === null ? 'installed' : 'updated',
  };
}

// The installed legacy guard is a COPY rendered at install time, refreshed only by
// `land guard install` / `land init --guard` / the hooks installer. A box whose copy predates a rule
// the source of truth has carried since — a stale copy with no rule (c), so a
// lease-free pull died `git merge --ff-only … ref updates aborted by hook` — therefore enforces a
// refusal nothing in the repository still wants.
//
// This refreshes ONLY our own stale copy, in place, through the same idempotent atomic installer:
//   * a v2-enrolled repository is never touched here (its hooks come from the pin, not this script);
//   * a missing hook and a foreign hook are never touched (a foreign fence is someone else's);
//   * a copy that already equals the current render is never rewritten (so the common case writes
//     nothing at all).
//
// "the current render" is the LANDED one — the target tree's committed bytes — not the running
// checkout's file. `node <feature-worktree>/packages/ctm/bin/land.js sync` runs UNLANDED code,
// so comparing against its own copy would install that worktree's guard into the shared hooks; the
// landed render is the same rule tools/install-hooks.sh enforces. A repository with nothing landed (no
// target ref, or no guard script in that tree) is `unlanded`: nothing is written, and the caller keeps
// whatever copy it has.
//
// Returns `{ refreshed, state, hook? }`; `state` is one of `enrolled | missing | foreign | unlanded |
// current | refreshed`, and a caller that only cares whether the bytes changed reads `refreshed`.
function ensureLegacyGuardCurrent(commonDirPath, target) {
  const control = readEnrollment(commonDirPath);
  if (isEnrolledV2(control)) return { refreshed: false, state: 'enrolled' };
  const hook = guardHookPath(commonDirPath, GUARD_HOOK_NAME);
  let content;
  try {
    content = fs.readFileSync(hook, 'utf8');
  } catch (error) {
    /* expected: no reference-transaction hook installed — nothing of ours to refresh */
    return { refreshed: false, state: 'missing' };
  }
  if (!content.includes(GUARD_MARKER)) return { refreshed: false, state: 'foreign' };
  const landed = renderLandedGuardScript(commonDirPath, target);
  if (landed === null) return { refreshed: false, state: 'unlanded' };
  if (content === landed) return { refreshed: false, state: 'current' };
  const installed = installLegacyGuard(commonDirPath, target, { content: landed });
  return { refreshed: true, hook: installed.hook, state: 'refreshed' };
}

// Doctor's three states. `present` requires BOTH our marker and the configured target, so a hook
// left over from a repository whose target moved reads as `foreign` rather than as a fence that
// silently guards the wrong branch.
function readLegacyGuardState(commonDirPath, target) {
  const hook = guardHookPath(commonDirPath, GUARD_HOOK_NAME);
  let content;
  try {
    content = fs.readFileSync(hook, 'utf8');
  } catch (error) {
    /* expected: no reference-transaction hook in this repository — `guard: missing` */
    return 'missing';
  }
  if (!content.includes(GUARD_MARKER)) return 'foreign';
  const baked = GUARD_TARGET_LINE_RE.exec(content);
  if (!baked) return 'foreign';
  if (target !== null && baked[0] !== `LANDING_TARGET_REF=refs/heads/${target}`) return 'foreign';
  return 'present';
}

// --- The v2 dispatch ------------------------------------------------------------------------

// `land guard install` / `land init --guard` entry point. The control decides which installation this
// repository gets; the caller's requested target is checked against it rather than silently preferred.
function installGuard(commonDirPath, target, deps = {}) {
  const control = readEnrollment(commonDirPath);
  if (!isEnrolledV2(control)) return installLegacyGuard(commonDirPath, target);
  return installEventualGuard(commonDirPath, control, target, deps);
}

function installEventualGuard(commonDirPath, control, target, deps) {
  if (target !== null && target !== undefined && target !== control.target) {
    throw landingError(
      'guard_target_mismatch',
      `this repository is enrolled for target ${control.target}; refusing to install hooks for ${target}`,
      { enrolledTarget: control.target, requestedTarget: target },
    );
  }
  return eventualHooks().installEventualHooks({ root: landingRootOf(commonDirPath), target: control.target }, deps);
}

// Doctor's three states for an ENROLLED repository: `present` only when the installed wrappers are
// byte-identical to what the CURRENT verified pin renders (both hooks, executable, regular files) and
// the pin itself still resolves. `missing` is "one of the hooks is not installed"; `foreign` is
// everything else — altered bytes, a mismatched mode, a target that is not this control's, a pin that
// no longer resolves, or a redirected hooks directory. A v2 control never falls through to the legacy
// marker check, and `verifyEventualHooks`'s refusals are never swallowed into a silent downgrade.
function readEventualGuardState(commonDirPath, control, target, deps) {
  if (target !== null && target !== undefined && target !== control.target) return 'foreign';
  const installer = eventualHooks();
  try {
    installer.verifyEventualHooks({ root: landingRootOf(commonDirPath), target: control.target }, deps);
    return 'present';
  } catch (error) {
    if (error && error.code === installer.HOOK_MISSING) return 'missing';
    return 'foreign';
  }
}

function readGuardState(commonDirPath, target, deps = {}) {
  const control = readEnrollment(commonDirPath);
  if (!isEnrolledV2(control)) return readLegacyGuardState(commonDirPath, target);
  return readEventualGuardState(commonDirPath, control, target, deps);
}

module.exports = {
  GUARD_MARKER,
  GUARD_HOOK_NAME,
  GUARD_CHAINED_NAME,
  GUARD_SCRIPT,
  GUARD_TARGET_LINE_RE,
  landingRootOf,
  readEnrollment,
  guardHookPath,
  renderGuardScript,
  renderLandedGuardScript,
  guardScriptRelativePath,
  installGuard,
  readGuardState,
  installLegacyGuard,
  ensureLegacyGuardCurrent,
  readLegacyGuardState,
};
