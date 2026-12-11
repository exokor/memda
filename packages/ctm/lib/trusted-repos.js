'use strict';
// The trust list for repo-local configuration files.
//
// WHY. A cloned repository can ship a `.ctm.json` (`cmd`, `args`, `env` — an `env` such as
// `NODE_OPTIONS`, `PATH` or `LD_PRELOAD` is code execution) and a `.ctm-hooks.json` (a shell command
// CTM runs on every state transition). Nothing about `git clone` is consent to run that code, so every
// EXECUTING key from a repo-local config applies only when the directory that holds the config file is
// on this machine's trust list.
//
// RULES:
//   * TWO admin-only settings keys. `trusted_repo_roots` is a JSON array of absolute REPO-ROOT
//     realpaths; `repo_trust_enforce` is a boolean. Enforcement is ON only when `repo_trust_enforce`
//     reads as literal `true` AND `trusted_repo_roots` reads as an array (a JSON-string-encoded array
//     is parsed).
//   * IN EVERY OTHER STATE EVERY GATE ANSWERS TRUSTED — exactly the previous behaviour: no refusal,
//     no hold, no "untrusted" log line. Those states are: key absent (an older CTM build, or never
//     written), CTM unreachable, HTTP non-200 (401/403/404/500), a non-JSON body, `enforce` any
//     non-`true` value, and `enforce:true` with the list absent or non-array. The failure mode:
//     incident fix: `bin/land.js` runs the code on disk at every invocation while CTM is an OLDER build
//     until a restart, and that build answers an unknown key with `{"key":"…"}` — `value` omitted. That
//     is ABSENT, not "the owner trusts nothing", and it must never refuse the queue.
//   * An ABSENT key is never `[]`: `[]` with `enforce:true` means the owner trusts nothing, and that is
//     the ONE case a gate refuses on an empty list.
//   * Tri-state read. The read result is `{ enforce, state, list, reason }`: `state` is about
//     `trusted_repo_roots` (`'absent' | 'list' | 'unreadable'`) and `enforce` is the conclusion above.
//     At most ONE log line per process names why enforcement is off, and only when `enforce` was true
//     but the list was unusable, or when the read itself failed. An absent key logs nothing.
//   * Identity is the REPO ROOT: for a directory in a git checkout or a linked worktree it is the
//     realpath of the MAIN working tree (the parent of the git COMMON dir, parsed from the `.git`
//     pointer file and `commondir` with plain reads, never by spawning git); for a directory that is
//     not in a git checkout it is the realpath of the directory that holds the config file. A worktree
//     of a trusted root IS trusted. The config file found by the upward walk still decides, trust is
//     still checked at use time, and nothing is cached across calls except a ≤ 60 s root-resolution
//     memo keyed on the input path.
//   * A hook already running is not killed; a revocation applies to the next spawn / dispatch.
//   * No seed, and nothing here ever writes a setting. `proposedSeed()` only PROPOSES what it would
//     trust (CTM's own repo root today); the owner's card is a later commit.
//   * No env var and no file can make a repo trusted or turn enforcement on: the ONLY source is the CTM
//     setting. An env var that merely POINTS the read at a base URL (`CTM_API_BASE_URL`) is fine.
//   * One log line per (config path, reason) when something is ignored — never per spawn, never spam.
//
// STORAGE. `trusted_repo_roots` / `repo_trust_enforce` are written only through the admin route
// (`PUT /api/admin/settings/:key`, lib/api/admin-settings.js) and excluded from `PUT /api/settings`.
// CTM reads them through the published control snapshot (`(key, defaultValue) =>
// S._controlSnapshot.getSetting(key, defaultValue)`), the same main-thread reader every other setting
// read uses, wired once at server init (`configureFromControlSnapshot`, called from server/init/14.js).
// A process WITHOUT a snapshot beside it — `bin/land.js`, the submitter CLI and the detached runner —
// reads both keys from the machine's own CTM over loopback (`readFromCtm` / `wireFromCtm` /
// `refreshFromCtm`) and degrades OPEN on every failure. The reader is injectable so a test can pin it.

const fs = require('fs');
const path = require('path');
const flags = require('./env-flags');
const { strFlag } = flags;
const workspaceBinding = require('./session-workspace-binding');

const SETTING_KEY = 'trusted_repo_roots';
const ENFORCE_KEY = 'repo_trust_enforce';

// The ignored-path log is remembered (never re-printed for the same path+reason) and bounded so a long
// session in a repo that keeps changing its `.ctm.json` cannot grow it without limit.
const LOG_MEMORY_MAX = 512;
const _logged = new Set();
// At most ONE line per process names why enforcement is off, and only for `enforce:true` with an unusable
// list. An absent key and a failed read are normal states and log nothing (see _noteEnforcementOff).
let _reasonLogged = false;

// `configure` is the ONE seam. A reader it does not provide is "no reader": nothing is wired, both keys
// read as absent, and every gate answers trusted — the previous behaviour. The canonicaliser falls back
// to the real one — see realpathOf. Passing `null` (or calling it with no argument) restores the
// defaults.
let _getSettingOverride = null;
let _realpathOverride = null;
// The reason the LAST tri-state read carried, or null. Kept beside the reader so the ONE refusal
// sentence can be built without a second read — see untrustedRepoMessage.
let _lastReadError = null;
// Landing lane: the tri-state read from loopback CTM (`wireFromCtm` / `refreshFromCtm`), or null
// when this process never wired one. See "the read for a process with no control snapshot" below.
let _ctm = null;

// The repo-root resolution memo (rule: ≤ 60 s, keyed on the input path). A worktree move is visible
// after the TTL at the latest, and the trust LIST itself is never cached, so a revocation is immediate.
const ROOT_MEMO_TTL_MS = 60 * 1000;
const ROOT_MEMO_MAX = 1024;
const _rootMemo = new Map();

// The per-root STALE-WHILE-
// REVALIDATE memo for the two fs-derived facts of a trusted root — its repo root and its `origin`
// remote URL. It is the same 60 s TTL as `_rootMemo` (one constant, one contract), but the two
// differ in what happens AT expiry: today the caller that hits expiry recomputes the walk ON THE
// MAIN THREAD (the 81-lstat freeze on the first key of a typed line); here the caller is served the
// stale value with ZERO sync fs and one refresh is dispatched off-thread, at most one in flight per
// root. Only a NEVER-SEEN root is computed on main, once. The trust LIST is still never cached
// — a revocation is immediate.
//
//   _rootFacts          real -> { repoRoot, originUrl, at }   (at = clock() when computed/revalidated)
//   _rootFactsInFlight  reals with a refresh dispatched but not yet settled (≤ 1 per root)
//   _rootFactsRefresh   the injected dispatcher: refresh(reals) -> Promise<Record<real,{repoRoot,originUrl}>>
//                       (production = the read-pool `trustedRootFacts` op; a test pins its own)
const ROOT_FACTS_MAX = 1024; // = ROOT_MEMO_MAX
const _rootFacts = new Map();
const _rootFactsInFlight = new Set();
let _rootFactsRefresh = null;

function configure(deps) {
  const next = deps && typeof deps === 'object' ? deps : {};
  _getSettingOverride = typeof next.getSetting === 'function' ? next.getSetting : null;
  _realpathOverride = typeof next.realpath === 'function' ? next.realpath : null;
}

// The PRODUCTION wiring, called ONCE at server init (server/init/14.js) with the published control
// snapshot (`S._controlSnapshot`) — exactly the `(key, defaultValue) => snapshot.getSetting(key,
// defaultValue)` reader lib/api/programs.js and lib/api/backup-retention.js are configured with. The
// snapshot is the main-thread read of the DB owner's settings; there is no main-thread
// `dbModule.getSetting` (the proxy in db-owner-client.js exposes only the owner-mutation surface, and
// init/03.js forbids the direct read on purpose). Kept here — exported — so the test that proves the
// production reader calls the wiring the server calls instead of a hand-copy that could drift.
function configureFromControlSnapshot(snapshot) {
  const read = snapshot && typeof snapshot.getSetting === 'function' ? snapshot.getSetting : null;
  configure({
    getSetting: read ? (key, defaultValue) => read.call(snapshot, key, defaultValue) : null,
  });
}

// Test hook only: forget the injected reader, the CTM read, the log memory and the root memo.
function _reset() {
  _getSettingOverride = null;
  _realpathOverride = null;
  _lastReadError = null;
  _ctm = null;
  _reasonLogged = false;
  _logged.clear();
  _rootMemo.clear();
  _resetRootFactsForTest();
}

// ------------------------------------------------------------------------------------------------
// The tri-state read.

// A stored list value in any of the shapes a reader or a JSON body can produce. `undefined` / `null` is
// ABSENT (never `[]`); a JSON-string array is parsed; anything else is unreadable.
function _parseListValue(raw) {
  if (raw === undefined || raw === null) return { state: 'absent', list: [] };
  if (Array.isArray(raw)) return { state: 'list', list: raw };
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? { state: 'list', list: parsed } : { state: 'unreadable', list: [] };
    } catch (error) {
      void error; /* REPORT: a value that is not JSON is an unusable list, never an empty trusted one */
      return { state: 'unreadable', list: [] };
    }
  }
  return { state: 'unreadable', list: [] };
}

// The ONE conclusion. `enforceAnswer` / `listAnswer` are `{ ok: true, value }` or
// `{ ok: false, error }` for the two keys; `source` names where the read came from (the refusal/log
// sentence only).
function _triState(enforceAnswer, listAnswer, source) {
  const failed = [];
  if (!enforceAnswer.ok) failed.push(`${ENFORCE_KEY}: ${enforceAnswer.error}`);
  if (!listAnswer.ok) failed.push(`${SETTING_KEY}: ${listAnswer.error}`);
  const parsed = listAnswer.ok ? _parseListValue(listAnswer.value) : { state: 'unreadable', list: [] };
  const flag = enforceAnswer.ok && enforceAnswer.value === true;
  let reason = null;
  if (failed.length) {
    reason = `could not read the repo trust settings from ${source} (${failed.join('; ')})`;
  } else if (flag && parsed.state !== 'list') {
    reason = parsed.state === 'absent'
      ? `${ENFORCE_KEY} is true but ${SETTING_KEY} is not set`
      : `${ENFORCE_KEY} is true but ${SETTING_KEY} is not a list of repo roots`;
  }
  return {
    enforce: flag && parsed.state === 'list',
    state: parsed.state,
    list: parsed.state === 'list' ? _normalizeList(parsed.list) : [],
    reason,
  };
}

function _callReader(read, key) {
  try {
    return { ok: true, value: read(key, undefined) };
  } catch (error) {
    /* REPORT: a reader that throws is a failed read ⇒ enforcement off (degrade open), and the reason
       says why so the ONE log line can name it */
    return { ok: false, error: (error && error.message) || String(error) };
  }
}

function _stateFromReader(read) {
  return _triState(_callReader(read, ENFORCE_KEY), _callReader(read, SETTING_KEY), 'this process');
}

// The reason enforcement is off, ONE line per process — and ONLY when the owner's own settings are
// contradictory (`repo_trust_enforce` is true but the list is unusable). A failed read (CTM unreachable,
// an older build, a 401/404) is silent: it is the normal state for a CLI that runs ahead of its CTM, and
// every test child runs with CTM unreachable, so a warning there would change the stderr of every
// `land` invocation — not "exactly as before". The reason is still kept (`lastReadError()`, `state.reason`).
function _noteEnforcementOff(reason) {
  if (!reason || _reasonLogged) return;
  if (!reason.startsWith(`${ENFORCE_KEY} is true but `)) return;
  _reasonLogged = true;
  console.warn(
    `[trusted-repos] repo trust enforcement is OFF: ${reason}. `
    + `Every repository is treated as trusted until "${ENFORCE_KEY}" is true and "${SETTING_KEY}" is a list.`,
  );
}

// The tri-state read for this process: the explicit reader, else the loopback CTM snapshot, else the
// wired settings reader, else nothing at all (both keys absent ⇒ trusted).
function readTrustState(reader) {
  let state;
  if (typeof reader === 'function') state = _stateFromReader(reader);
  else if (_ctm && _ctm.snapshot) state = { ..._ctm.snapshot };
  else if (_getSettingOverride) state = _stateFromReader(_getSettingOverride);
  else state = { enforce: false, state: 'absent', list: [], reason: null };
  _lastReadError = state.reason || null;
  _noteEnforcementOff(state.reason);
  return state;
}

// Rule 2's conclusion alone.
function isEnforcing(reader) {
  return readTrustState(reader).enforce;
}

// The reason the last read through this module failed, or null.
function lastReadError() {
  return _lastReadError;
}

// Canonicalise a directory. Returns null when the argument is not a path (empty, relative, or not a
// string) — a trust identity is always an absolute directory realpath.
//
// The sync realpath itself goes through `lib/session-workspace-binding.js#safeRealpath`, the repo's
// already-reviewed main-thread canonicalisation seam (its realpath call is on the main-thread ledger;
// server/init/03.js publishes the same function as `S._memoizedSafeRealpath`). Every trust check runs
// on the main thread — the spawn gate (lib/project-config.js), hook dispatch
// (lib/status-hooks-config.js) and the launch-plan pool's per-dispatch read — so a new unledgered
// canonicalisation here would be a new main-thread blocking site. safeRealpath is TTL-memoised (60 s)
// on the CANONICAL PATH only; the trust LIST is still re-read on every call, so a revocation is never
// delayed by that cache.
function realpathOf(dir) {
  if (!dir || typeof dir !== 'string') return null;
  if (_realpathOverride) {
    try {
      const real = _realpathOverride(dir);
      return typeof real === 'string' && real ? real : null;
    } catch (error) {
      void error; /* REPORT: an injected realpath that throws ⇒ the path does not resolve */
      return null;
    }
  }
  if (!path.isAbsolute(dir)) return null;
  try {
    return workspaceBinding.safeRealpath(dir) || null;
  } catch (error) {
    void error; /* REPORT: an unresolvable path is never trusted */
    return null;
  }
}

// --- Repo-root resolution ------------------------------------------------------------------------
//
// The two sync reads below are the whole filesystem cost of the walk: lstat of one `.git` marker per
// ancestor level, and at most one small read of the pointer file. They are ledgered in
// lib/main-thread-lint-exemptions.json (small reads of `.git` and `commondir`, memoised ≤ 60 s).

function _lstatOrNull(target) {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    void error; /* REPORT: ENOENT is "no marker at this level" — the walk continues upward */
    return null;
  }
}

function _readSmall(file) {
  try {
    return String(fs.readFileSync(file, 'utf8')).slice(0, 4096);
  } catch (error) {
    void error; /* REPORT: an unreadable marker or commondir is "no usable pointer", never a throw */
    return null;
  }
}

// A `.git` DIRECTORY is a repository only when it IS one (HEAD plus objects/refs):
// an empty marker must not turn an unrelated ancestor into a repo root.
function _isGitDir(gitDir) {
  if (!_lstatOrNull(path.join(gitDir, 'HEAD'))) return false;
  return Boolean(_lstatOrNull(path.join(gitDir, 'objects')) || _lstatOrNull(path.join(gitDir, 'refs')));
}

// The `gitdir: <path>` pointer of a `.git` FILE (a linked worktree, a submodule, or `--separate-git-dir`).
function _gitDirPointer(markerPath, dir) {
  const text = _readSmall(markerPath);
  if (text === null) return null;
  const match = /^gitdir:\s*(.+)$/i.exec(text.trim());
  if (!match || !match[1].trim()) return null;
  const resolved = realpathOf(path.resolve(dir, match[1].trim()));
  if (!resolved || !_lstatOrNull(resolved)) return null;
  return resolved;
}

// The main checkout's `.git` for a REGISTERED linked worktree, or null. Git writes two files into
// `<main>/.git/worktrees/<name>/`: `commondir` (`../..`) and `gitdir` (the worktree's own `.git` file).
// Both must agree, or a hand-written `.git` file (`gitdir: <trusted>/.git`, or a pointer at some other
// worktree's admin dir) could borrow a trusted repo's identity. With no `commondir` (a submodule, a
// `--separate-git-dir` checkout) the checkout is its own tree, never another repo's.
function _registeredCommonDir(gitDir, worktreeDir) {
  const commonText = _readSmall(path.join(gitDir, 'commondir'));
  if (commonText === null || !commonText.trim()) return null;
  const common = realpathOf(path.resolve(gitDir, commonText.trim()));
  if (!common || !_lstatOrNull(common)) return null;
  const backText = _readSmall(path.join(gitDir, 'gitdir'));
  if (backText === null || !backText.trim()) return null;
  const back = realpathOf(path.resolve(gitDir, backText.trim()));
  if (back !== path.join(worktreeDir, '.git')) return null;
  return common;
}

// The MAIN working tree of the checkout `real` belongs to, or `real` itself when it is not in one. A
// present-but-unusable marker is a BOUNDARY (git stops there too): the directory is simply not in a
// checkout, so its own realpath is the identity.
function _resolveRepoRoot(real) {
  let current = real;
  for (;;) {
    const marker = path.join(current, '.git');
    const stat = _lstatOrNull(marker);
    if (stat) {
      if (stat.isDirectory()) return _isGitDir(marker) ? current : real;
      if (stat.isFile()) {
        const gitDir = _gitDirPointer(marker, current);
        if (!gitDir) return real;
        const common = _registeredCommonDir(gitDir, current);
        // A registered linked worktree's common dir is the main checkout's `.git`; its parent is the
        // repo root. Anything else is keyed by its own tree.
        return common && path.basename(common) === '.git' ? path.dirname(common) : current;
      }
      return real;
    }
    const parent = path.dirname(current);
    if (parent === current) return real;
    current = parent;
  }
}

// The trust IDENTITY of a directory: its repo root, memoised for ≤ 60 s.
//
// With the SWR flag OFF this is today's code exactly — the 60 s `_rootMemo`, recomputed on the
// main thread by whichever caller hits expiry. With it ON, `repoRootOf` and `originRemoteUrlOf` share
// ONE `_rootFacts` entry per realpath (`_rootFactsForReal`), so the walk runs at most once per root
// per TTL and never on the main thread for a warm or stale root.
function _legacyRepoRootOf(real) {
  const now = Date.now();
  const hit = _rootMemo.get(real);
  if (hit && now - hit.at < ROOT_MEMO_TTL_MS) return hit.root;
  const root = _resolveRepoRoot(real);
  if (_rootMemo.size >= ROOT_MEMO_MAX) _rootMemo.clear();
  _rootMemo.set(real, { at: now, root });
  return root;
}

// The pure fs computation for ONE already-canonical path, shared by the cold (main-thread) path and
// the read-pool worker op. Never touches the trust LIST or the setting reader — it is a
// pure function of the filesystem under `real`, so a worker thread with no control snapshot can run
// it.
function computeRootFacts(real) {
  if (typeof real !== 'string' || !real) return { repoRoot: null, originUrl: null };
  return { repoRoot: _resolveRepoRoot(real), originUrl: _originFromReal(real) };
}

// Bound the memo FIFO (one eviction per insert past the cap), matching ROOT_MEMO_MAX's intent
// without the legacy map-wide clear.
function _storeRootFacts(real, entry) {
  if (!_rootFacts.has(real) && _rootFacts.size >= ROOT_FACTS_MAX) {
    const oldest = _rootFacts.keys().next().value;
    if (oldest !== undefined) _rootFacts.delete(oldest);
  }
  _rootFacts.set(real, entry);
}

// Apply a refresher's answer: for each real it actually returned, replace the entry (a real the
// refresher bounded out — no key — keeps its stale value). `null` from the worker means "no value",
// identical to the sync reader's `null`.
function _applyRootFactsUpdate(factsByReal, reals, clock) {
  if (!factsByReal || typeof factsByReal !== 'object') return;
  const at = clock();
  for (const real of reals) {
    const facts = factsByReal[real];
    if (!facts || typeof facts !== 'object') continue;
    _storeRootFacts(real, {
      repoRoot: typeof facts.repoRoot === 'string' && facts.repoRoot ? facts.repoRoot : null,
      originUrl: typeof facts.originUrl === 'string' && facts.originUrl ? facts.originUrl : null,
      at,
    });
  }
}

// Dispatch ONE refresh for `real` if none is already in flight. A refresh that rejects
// or times out keeps the stale value and issues NO main-thread fs; the next stale call retries.
// With no refresher wired (a process without a read pool, or a test that did not inject one) there is
// nothing to dispatch: the stale value is served as-is, which is the correct degradation.
function _dispatchRootFactsRefresh(real, clock) {
  if (_rootFactsInFlight.has(real)) return;
  if (typeof _rootFactsRefresh !== 'function') return;
  _rootFactsInFlight.add(real);
  let pending;
  try {
    pending = _rootFactsRefresh([real]);
  } catch (error) {
    void error; /* REPORT: a dispatcher that throws is a failed refresh — the stale value is kept, the next stale call retries */
    _rootFactsInFlight.delete(real);
    return;
  }
  Promise.resolve(pending).then(
    (factsByReal) => {
      _rootFactsInFlight.delete(real);
      _applyRootFactsUpdate(factsByReal, [real], clock);
    },
    (error) => {
      void error; /* REPORT: a rejected/timed-out refresh keeps the stale value and does no main-thread fs */
      _rootFactsInFlight.delete(real);
    },
  );
}

// The memo read for an already-canonical path. NEVER does sync fs unless the root is cold:
// warm ⇒ return the entry, 0 fs; stale ⇒ return the entry AND dispatch one refresh, 0 fs; cold ⇒
// compute both facts on main once and store.
function _rootFactsForReal(real, clock) {
  const now = clock();
  const hit = _rootFacts.get(real);
  if (hit) {
    if (now - hit.at >= ROOT_MEMO_TTL_MS) _dispatchRootFactsRefresh(real, clock);
    return hit;
  }
  const computed = computeRootFacts(real);
  const entry = { repoRoot: computed.repoRoot, originUrl: computed.originUrl, at: now };
  _storeRootFacts(real, entry);
  return entry;
}

/**
 * The SWR read: the two fs-derived facts of the trusted root that holds `dir`, with the
 * memo above. Returns `{ repoRoot, originUrl, at }` or null when `dir` is not a resolvable path.
 * `clock` is injectable so a test can drive the TTL deterministically (no wall-clock test).
 */
function rootFactsOf(dir, { clock = Date.now } = {}) {
  const real = realpathOf(dir);
  if (!real) return null;
  if (!flags.trustedRepoSwrEnabled()) {
    // Flag OFF: today's behaviour exactly — the 60 s repo-root memo, the origin read uncached.
    return { repoRoot: _legacyRepoRootOf(real), originUrl: _originFromReal(real), at: clock() };
  }
  return _rootFactsForReal(real, clock);
}

function repoRootOf(dir) {
  const real = realpathOf(dir);
  if (!real) return null;
  if (!flags.trustedRepoSwrEnabled()) return _legacyRepoRootOf(real);
  const facts = _rootFactsForReal(real, Date.now);
  return facts ? facts.repoRoot : null;
}

// One canonical entry from the stored list: its repo root when it is in a checkout, else its own
// realpath, else the literal string (a relative or non-resolving entry matches nothing, but it is kept
// so a trusted root that is temporarily unmounted does not silently become a DIFFERENT directory).
function _normEntry(entry) {
  return repoRootOf(entry) || realpathOf(entry) || String(entry);
}

// Normalise a stored list: strings only, repo-root canonicalised, de-duplicated, order preserved.
function _normalizeList(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const entry of raw) {
    if (typeof entry !== 'string' || !entry) continue;
    const norm = _normEntry(entry);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

// The trusted list, normalised, de-duplicated, order preserved.
function listTrusted(reader) {
  return readTrustState(reader).list;
}

// ------------------------------------------------------------------------------------------------
// ------------------------------------------------------------------------------------------------
// The ACTUAL `origin`
// remote of a trusted root.
//
// The portable repository identity needs two independent facts per machine: the registered PATH (the
// setting above) and the checkout's ACTUAL remote. This reader supplies the second one for a root the
// owner registered, with plain bounded reads of `config` — never by spawning git, exactly like the
// repo-root walk above, so no child process is added to a request path.
//
// It reads the `config` of the checkout's COMMON dir: for a primary checkout that is `<root>/.git/config`,
// and for a linked worktree it is the MAIN checkout's config, which is where git keeps remotes — so
// every worktree of one repository answers with the same remote. `null` means "no remote could be read"
// (no checkout, no config, no `[remote "origin"]`, or an unreadable file): a caller must treat that as
// "no registration", never as an empty remote.

// The `config` file of the checkout `real` belongs to, or null. The walk stops at the first `.git`
// marker and reuses the same `_isGitDir` / pointer / `commondir` parsers as `_resolveRepoRoot`, so a
// hand-written pointer cannot name another repository's config.
function _gitConfigPathOf(real) {
  let current = real;
  for (;;) {
    const marker = path.join(current, '.git');
    const stat = _lstatOrNull(marker);
    if (stat) {
      if (stat.isDirectory()) return _isGitDir(marker) ? path.join(marker, 'config') : null;
      if (stat.isFile()) {
        const gitDir = _gitDirPointer(marker, current);
        if (!gitDir) return null;
        const common = _registeredCommonDir(gitDir, current);
        return common ? path.join(common, 'config') : null;
      }
      return null;
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

// The LAST `url` of the `[remote "origin"]` section of a git config text, or null. Pure and total: a
// line scan of the already-bounded text (the reader caps at 4 KiB), no regex over the whole file.
function originUrlFromConfig(text) {
  if (typeof text !== 'string' || !text) return null;
  let inOrigin = false;
  let url = null;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const section = /^\[(.+)\]$/.exec(line);
    if (section) {
      inOrigin = /^remote\s+"origin"$/i.test(section[1].trim());
      continue;
    }
    if (!inOrigin) continue;
    const match = /^url\s*=\s*(.*)$/i.exec(line);
    if (match && match[1].trim()) url = match[1].trim();
  }
  return url;
}

// The `origin` URL for an ALREADY-CANONICAL path, or null. Pure fs (one lstat walk + at most one
// bounded config read), never throws, and the body the read-pool worker op runs via computeRootFacts.
function _originFromReal(real) {
  if (typeof real !== 'string' || !real) return null;
  const configPath = _gitConfigPathOf(real);
  if (!configPath) return null;
  return originUrlFromConfig(_readSmall(configPath));
}

// The `origin` URL configured for the checkout that holds `dir`, or null. Never throws. With
// the SWR flag ON this shares the `_rootFacts` entry with repoRootOf (warm/stale ⇒ 0 sync fs); with
// it OFF this is today's uncached read.
function originRemoteUrlOf(dir) {
  const real = realpathOf(dir);
  if (!real) return null;
  if (!flags.trustedRepoSwrEnabled()) return _originFromReal(real);
  const facts = _rootFactsForReal(real, Date.now);
  return facts ? facts.originUrl : null;
}

// ------------------------------------------------------------------------------------------------
// Wiring: the refresh dispatcher (production = the read pool), the boot/after-write
// prewarm, and the test reset.

// Inject the refresher. `refresh(reals)` resolves to `{ [real]: { repoRoot, originUrl } }`. Passing
// no function (or null) unwires it: a stale entry is then served as-is with no dispatch.
function configureRootFactsRefresh(deps) {
  const next = deps && typeof deps === 'object' ? deps : {};
  _rootFactsRefresh = typeof next.refresh === 'function' ? next.refresh : null;
}

// Test hook only: forget the SWR memo, the in-flight set and the injected refresher.
function _resetRootFactsForTest() {
  _rootFacts.clear();
  _rootFactsInFlight.clear();
  _rootFactsRefresh = null;
}

// Warm the memo off the main thread: ONE refresh covering every distinct realpath in `dirs`, applied
// to the memo when it resolves. Fire-and-forget — its rejection is REPORTED (reason code, never a
// path) and never thrown; a missed prewarm only means the first real read of a root pays the one
// bounded cold compute. A no-op when the flag is off or no refresher is wired.
async function prewarmRootFacts(dirs) {
  if (!flags.trustedRepoSwrEnabled()) return;
  if (typeof _rootFactsRefresh !== 'function') return;
  const reals = [];
  const seen = new Set();
  for (const dir of Array.isArray(dirs) ? dirs : []) {
    const real = realpathOf(dir);
    if (!real || seen.has(real)) continue;
    seen.add(real);
    reals.push(real);
  }
  if (!reals.length) return;
  try {
    const factsByReal = await _rootFactsRefresh(reals);
    _applyRootFactsUpdate(factsByReal, reals, Date.now);
  } catch (error) {
    // REPORT: the prewarm dispatch failed — nothing is wrong, the first read recomputes on main. A
    // reason code only: the thrown text could carry a private path.
    console.error(`[trusted-repos] trusted-root prewarm failed (reason=trusted_root_prewarm_failed${error && error.code ? `, code=${error.code}` : ''})`);
  }
}

// The ONE predicate every gate calls. `dir` is the directory that HOLDS the config file — never the
// cwd of the walk and never an ancestor. ENFORCEMENT OFF ANSWERS TRUE, which is the whole incident
// fix: with no enforcement in play there is no trust question at all, and the gates that log
// (`logIgnored`) or refuse (`untrustedRepoMessage`) are never reached. Re-reads the setting on every
// call (revocation is immediate). `reader` is an optional `getSetting(key, defaultValue)` for a caller
// that already has one in hand (status-hooks-config's injected dbModule).
function isTrustedConfigDir(dir, reader) {
  const state = readTrustState(reader);
  if (!state.enforce) return true;
  const identity = repoRootOf(dir);
  return Boolean(identity) && state.list.includes(identity);
}

// The pure list form — no reader, no setting: the caller already holds the decision. It accepts either
// the full tri-state (`{ enforce, state, list }`, what the pool hands the launch-plan worker) or a bare
// array (which can only mean "the list IS the policy", i.e. enforcement on). Nothing handed over at all
// means no enforcement is in play ⇒ trusted.
function isTrustedInList(dir, listOrState) {
  let state = null;
  if (Array.isArray(listOrState)) state = { enforce: true, state: 'list', list: listOrState, reason: null };
  else if (listOrState && typeof listOrState === 'object' && typeof listOrState.enforce === 'boolean') state = listOrState;
  if (!state) return true;
  if (!state.enforce) return true;
  const identity = repoRootOf(dir);
  return Boolean(identity) && _normalizeList(state.list).includes(identity);
}

// What the owner WOULD be offered as a seed. It NEVER writes anything — the card that
// shows it to the owner is a later commit. Today: the repo root CTM itself runs from, resolved from
// this module's own location. TODO: add the distinct repo roots of the current sessions once a
// cheap session list is injectable here.
function proposedSeed() {
  const own = repoRootOf(__dirname);
  return own ? [own] : [];
}

// One line per (config path, reason). The path names the file that was ignored, so the reader knows
// exactly which config to trust (`path.join(trustedDir, '.ctm.json')`).
function logIgnored(configPath, reason) {
  const p = configPath || '(unknown config)';
  const key = `${p}\u0000${reason}`;
  if (_logged.has(key)) return;
  if (_logged.size >= LOG_MEMORY_MAX) _logged.clear();
  _logged.add(key);
  console.warn(
    `[trusted-repos] ignoring ${reason} from ${p}: its directory is not trusted. `
    + `Trust it in Setup → "Trusted repos" (click Add or paste its path); `
    + `or set the "${SETTING_KEY}" setting on the machine itself.`,
  );
}

// The ONE actionable sentence an untrusted repo is refused with: names the repo
// root realpath and how to trust it. The caller supplies its own error type.
//
// It names the EXACT loopback command, not just the route, because the admin write is a `write` rule a
// REMOTE owner session cannot run yet (`owner_action_denied`/step-up): the owner has to run it on the
// machine itself. `configDir` is the directory the config file was actually found in — the directory a
// trust check compares — and is named only when it is not the repo root.
//
// `readError` is `lastReadError()`: a trust list that could not be READ must say so too, or the owner is
// told to trust a repository that may already be trusted.
function untrustedRepoMessage(repoRoot, { readError = null, configDir = null } = {}) {
  const real = realpathOf(repoRoot) || String(repoRoot || '');
  const dir = configDir ? (realpathOf(configDir) || String(configDir)) : real;
  const sentence = `repository ${real} is not trusted: its .ctm.json may run commands, so CTM will not use it `
    + `until you trust it. Trust it in Setup → "Trusted repos" (click Add or paste its path); `
    + `from the machine itself run: ${trustCommand(dir)}; `
    + (dir === real ? 'the repository root is the directory to trust.' : `the directory to trust is ${dir}.`);
  if (!readError) return sentence;
  return `${sentence} CTM could not be read to check the "${SETTING_KEY}" setting (${readError}), so this repository `
    + 'may already be trusted — nothing may be gated until that read succeeds.';
}

// The EXACT command an owner can run on the machine itself (`CTM_PORT`, the port the local CTM listens
// on) — one string, so the refusal sentence and an error's `next_step` cannot drift. The admin route is a
// `write` rule a REMOTE owner session cannot run yet (step-up / owner_action_denied), which is exactly
// why the command names loopback.
function trustCommand(dir) {
  const port = strFlag('CTM_PORT') || strFlag('DEV_CTM_PORT') || DEFAULT_CTM_PORT;
  const real = realpathOf(dir) || String(dir || '');
  return `curl -X PUT http://127.0.0.1:${port}/api/admin/settings/${SETTING_KEY} `
    + `-H 'Content-Type: application/json' -d '{"value":["${real}"]}'`;
}

// ------------------------------------------------------------------------------------------------
// Landing lane: the trust read for a process with NO control snapshot beside it.
//
// `bin/land.js` is a SEPARATE process — a submitter's CLI, and the detached runner CTM spawns — so it can
// never see `S._controlSnapshot`. It reads BOTH keys from the machine's OWN CTM over loopback
// (`GET /api/settings?key=<key>`, the published settings, reached with the same base URL/token
// resolution `land forward` uses, `lib/landing/forward-pool-transport.js`) and keeps the tri-state.
//
// WHY A SNAPSHOT. Every trust check is SYNCHRONOUS (`isTrustedConfigDir` sits in the middle of
// `loadLandingConfig`), an HTTP read is not, so the process reads once and re-reads at each
// `refreshFromCtm()` — the `land` drain loop's own tick, right before it takes jobs.
//
// EVERY FAILURE DEGRADES OPEN. CTM unreachable, a 401/403, a 404 (an older build that
// does not know the key), a non-JSON body, a body whose `value` is not an array: enforcement is off and
// every gate answers trusted — exactly the previous behaviour. That is what makes `land.js` on disk
// safe to run against a CTM that has not been restarted yet (an older build
// answered `{"key":"trusted_repo_roots"}` with `value` omitted, and the fail-closed read refused every
// submit and every runner). A failed read logs nothing; its reason stays on the read result. There is no env
// var and no file that can make a repo trusted or turn enforcement on: the ONLY source is the setting.
const DEFAULT_CTM_PORT = '3456';
const CTM_READ_TIMEOUT_MS = 5000;

// One settings read. Never throws: `{ ok: true, value }` or `{ ok: false, error }`.
async function _readSettingOverHttp(base, key, doFetch, headers, signal) {
  let response;
  try {
    response = await doFetch(`${base}/api/settings?key=${encodeURIComponent(key)}`, { headers, signal });
  } catch (error) {
    /* REPORT: a refused/aborted/timed-out request is a FAILED read — the caller degrades OPEN */
    return { ok: false, error: `CTM could not be read at ${base} (${(error && error.message) || error})` };
  }
  const status = response && typeof response.status === 'number' ? response.status : null;
  if (status !== 200) return { ok: false, error: `CTM answered HTTP ${status === null ? '(no status)' : status} for ${key}` };
  let text = '';
  try {
    text = await response.text();
  } catch (error) {
    /* REPORT: an unreadable body is a failed read, never an empty trusted list */
    return { ok: false, error: `CTM's ${key} response could not be read (${(error && error.message) || error})` };
  }
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch (error) {
    void error; /* REPORT: a body that is not JSON is a failed read — the caller degrades OPEN */
    return { ok: false, error: `CTM answered ${key} with a body that is not JSON` };
  }
  // `{ key, value }` is api-prompts.js#handleGetSettings' shape. An omitted / null `value` is ABSENT —
  // the normal old-build answer, never "the owner trusts nothing".
  const value = parsed && typeof parsed === 'object' && 'value' in parsed ? parsed.value : undefined;
  return { ok: true, value: value === null ? undefined : value };
}

// One read of BOTH keys. Never throws; the answer is the tri-state.
async function readFromCtm({ baseUrl, token = '', fetchImpl = null, timeoutMs = CTM_READ_TIMEOUT_MS } = {}) {
  const base = typeof baseUrl === 'string' && baseUrl ? baseUrl.replace(/\/+$/, '') : null;
  if (!base) return { enforce: false, state: 'absent', list: [], reason: 'no CTM base URL is configured for this process' };
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') return { enforce: false, state: 'absent', list: [], reason: 'this runtime has no fetch implementation' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, Number(timeoutMs) || CTM_READ_TIMEOUT_MS));
  try {
    const headers = { Accept: 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const [enforceAnswer, listAnswer] = await Promise.all([
      _readSettingOverHttp(base, ENFORCE_KEY, doFetch, headers, controller.signal),
      _readSettingOverHttp(base, SETTING_KEY, doFetch, headers, controller.signal),
    ]);
    return _triState(enforceAnswer, listAnswer, 'CTM');
  } finally {
    clearTimeout(timer);
  }
}

// Wire this process to CTM and read both keys once. A process that ALREADY has a reader — CTM itself
// (`configureFromControlSnapshot`), or a test that pinned its own — is left exactly as it is: a
// process's trust source is decided once, never overwritten by a second one.
async function wireFromCtm({ baseUrl = null, token = '', fetchImpl = null } = {}) {
  if (!_ctm && _getSettingOverride) {
    return { reused: true, ...readTrustState() };
  }
  _ctm = { baseUrl, token, fetchImpl, snapshot: _ctm ? _ctm.snapshot : { enforce: false, state: 'absent', list: [], reason: null } };
  return refreshFromCtm();
}

// Re-read both keys and replace the snapshot (the `land` drain loop's tick). A process that never wired
// a CTM read has nothing to refresh.
async function refreshFromCtm({ baseUrl = undefined, token = undefined, fetchImpl = undefined } = {}) {
  if (!_ctm) return { enforce: false, state: 'absent', list: [], reason: 'no CTM trust read is wired in this process' };
  const read = await readFromCtm({
    baseUrl: baseUrl === undefined ? _ctm.baseUrl : baseUrl,
    token: token === undefined ? _ctm.token : token,
    fetchImpl: fetchImpl === undefined ? _ctm.fetchImpl : fetchImpl,
  });
  _ctm.snapshot = read;
  _noteEnforcementOff(read.reason);
  return read;
}

module.exports = {
  SETTING_KEY,
  ENFORCE_KEY,
  configure,
  configureFromControlSnapshot,
  readTrustState,
  isEnforcing,
  listTrusted,
  isTrustedConfigDir,
  isTrustedInList,
  repoRootOf,
  // The ACTUAL origin remote of a trusted root (the second fact beside the registered path).
  originRemoteUrlOf,
  originUrlFromConfig,
  // The per-root stale-while-revalidate read (repo root + origin), its refresh wiring and the
  // pure computation the read-pool worker op runs.
  computeRootFacts,
  rootFactsOf,
  configureRootFactsRefresh,
  prewarmRootFacts,
  _resetRootFactsForTest,
  proposedSeed,
  realpathOf,
  logIgnored,
  untrustedRepoMessage,
  trustCommand,
  lastReadError,
  // Landing lane: the loopback read for a CLI process with no control snapshot (bin/land.js).
  readFromCtm,
  wireFromCtm,
  refreshFromCtm,
  _reset,
};
