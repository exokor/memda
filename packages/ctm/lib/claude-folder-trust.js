'use strict';

// Claude folder pre-trust.
//
// A CTM-launched interactive Claude Code session opens on the workspace-trust dialog ("Accessing
// workspace ... Is this a project you trust?") unless the Claude user config already records
// `projects[<folder>].hasTrustDialogAccepted === true` (or a trusted parent). CTM pre-trusts the
// launch folder for Codex through a per-launch `-c` override; this module is the Claude equivalent
// and it is the vendor-sanctioned, non-interactive route — the CLI's own hint text names this exact
// key. It records trust for ONE folder: the folder the user picked for this session (or a worktree
// CTM itself created). Never a parent, never every listed project, never $HOME.
//
// The write is a minimal byte splice — no reformat, no whole-file JSON rewrite — performed under the
// SAME client-config lock Memda holds when it edits `~/.claude.json`, so a concurrent Memda edit
// can never be lost. Nothing here answers a dialog, sets CLAUDE_CODE_SANDBOXED, or touches
// argv.
//
// Why this module is ASYNC even though it only ever runs inside the launch-plan worker thread:
// it is a require()-able lib (it has module.exports), so bin/main-thread-lint.js does NOT treat it
// as a dedicated worker entrypoint, and a synchronous fs call here would be a NEW unledgered
// main-thread sync-io site. The cwd/realpath probes therefore go through `fs.promises`, and the
// client-config lock is async by contract anyway.
//
// Failure never blocks a launch: every failure is reported into the returned report and the
// caller proceeds exactly as today (the dialog then appears).
//
// Claude Code
// 2.1.326 gates EVERY directory passed with `--add-dir` behind its OWN startup prompt — "Adding a new
// directory: <dir> · This session hasn't worked here before. Is this a directory you created or one
// you trust?". An interactive launch that stops there never
// reaches its composer, so the session is quarantined as unstartable (`resume_no_frame`) and every
// later wake replays the block. The recorded fact is the SAME `projects[<path>].hasTrustDialogAccepted`
// row the cwd case writes (one row suppresses the prompt; others show a parent row also
// suppresses it, so a parent row is NOT needed — explicit per-directory rows are written).
//
// `ensureClaudeFoldersTrust` is that plural form: one directory list in (cwd first, then every
// `--add-dir` value of the final argv), ONE lock acquisition and ONE read-modify-write — never
// one write per directory, which would multiply the lock traffic and let a concurrent Memda edit
// interleave. `ensureClaudeFolderTrust` (singular) is kept byte-for-byte compatible and now delegates
// to it. A directory UNDER $HOME is not skipped — the agent-bundle tree lives under ~/.memda and is
// exactly the case this exists for; only the home directory itself is.

const path = require('node:path');
const fsPromises = require('node:fs').promises;
const { createEnvFlags } = require('./env-flags');
const { homeDir } = require('@memda/shared/platform/fs-path.js');

const TRUST_FLAG = 'CTM_CLAUDE_FOLDER_TRUST';
const TRUST_FIELD = 'hasTrustDialogAccepted';
// Bounded admission: a launch plan must not sit waiting on Memda's own config writer. A timeout
// runs no callback and is reported as an error, never as a missing row.
const LOCK_TIMEOUT_MS = 5000;
// The starting document for an ABSENT client config (allowMissing). `applySourceEdits` splices the
// `projects` member into the empty root object, so the created file is exactly that one member.
const EMPTY_CONFIG_TEXT = '{}';

// ------------------------------------------------------------------------------------------------
// Claude Code rewrites
// `~/.claude.json` non-atomically from many uncoordinated processes, so CTM's locked read-modify-
// write can lose the compare-and-swap (`CLIENT_CONFIG_OWNERSHIP_LOST`) even though it holds the lock
// — the vendor takes no lock. Optimistic concurrency needs BOTH halves: the atomic replace is
// already there; this adds the retry half. The WHOLE unit (acquire the lock, re-capture fresh bytes,
// re-plan, replace, release) runs again, so a vendor write is never overwritten. Only the CAS refusal
// is contention: LOCK_TIMEOUT, LOCK_UNAVAILABLE and a parse refusal are real failures and are attempted
// exactly once. Failure still never blocks a launch (fail-open stays).
// ------------------------------------------------------------------------------------------------
const TRUST_WRITE_ATTEMPTS = 4;      // 1 + 3 retries
const TRUST_WRITE_BACKOFF_MS = [150, 300, 600];
const TRUST_WRITE_JITTER_MS = 100;   // uniform [0, 100) ms added to each backoff
const TRUST_WRITE_BUDGET_MS = 5000;  // == LOCK_TIMEOUT_MS; no attempt starts past it

function isOwnershipLost(error) {
  return Boolean(error) && error.code === 'CLIENT_CONFIG_OWNERSHIP_LOST';
}

function defaultSleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

// The retry count has to reach the report, but the lock's own error class installs immutable own
// fields and refuses extra ones, so a refusal is re-thrown wrapped in a plain Error that carries the
// SAME `code`/`message` the report already rendered (so a non-contention failure reports exactly what
// it did before) plus the fixed `step`/`errnoClass` attribution and `attempts`.
function trustWriteError(error, attempts) {
  const message = (error && typeof error.message === 'string' && error.message) || 'claude_trust_write_failed';
  const wrapped = new Error(message);
  if (error && typeof error.code === 'string' && error.code) wrapped.code = error.code;
  wrapped.attempts = attempts;
  const attribution = fixedAttribution(error);
  if (attribution.step !== undefined) wrapped.step = attribution.step;
  if (attribution.errnoClass !== undefined) wrapped.errnoClass = attribution.errnoClass;
  return wrapped;
}

/**
 * Retry `writeTrustRows` as a unit on `CLIENT_CONFIG_OWNERSHIP_LOST` only. Any other failure is
 * rethrown after ONE attempt; on exhaustion the last refusal is rethrown, wrapped so it carries
 * `attempts` (and its fixed attribution).
 *
 * @param {{ d: object, keys: string[], configPath: string, homeDir: string, launchEnv: object }} args
 *   `d` is the resolved dependency bag (`resolveDeps`); the rest are `writeTrustRows`'s own args.
 * @param {{ sleep?: (ms:number)=>Promise<void>, now?: ()=>number, random?: ()=>number }} [deps]
 * @returns {Promise<{ added: boolean, alreadyTrusted?: boolean, attempts: number }>}
 */
async function writeTrustRowsWithRetry(args, deps = {}) {
  const { d, keys, configPath, homeDir, launchEnv } = args;
  const sleep = typeof deps.sleep === 'function' ? deps.sleep : defaultSleep;
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const random = typeof deps.random === 'function' ? deps.random : Math.random;
  const startedAt = now();
  let attempt = 0;
  let lastError = null;
  while (attempt < TRUST_WRITE_ATTEMPTS) {
    attempt += 1;
    try {
      const result = await writeTrustRows(d, { keys, configPath, homeDir, launchEnv });
      return { ...result, attempts: attempt };
    } catch (error) {
      lastError = error;
      // Only the CAS refusal is contention; the last attempt ends the loop either way.
      if (!isOwnershipLost(error) || attempt >= TRUST_WRITE_ATTEMPTS) break;
      const waitMs = TRUST_WRITE_BACKOFF_MS[attempt - 1] + Math.floor(random() * TRUST_WRITE_JITTER_MS);
      // The budget is measured from the FIRST attempt; no attempt starts past it.
      if (now() + waitMs > startedAt + TRUST_WRITE_BUDGET_MS) break;
      await sleep(waitMs);
    }
  }
  throw trustWriteError(lastError, attempt);
}

/**
 * After a successful write, re-read the config file ONCE (no lock), parse it, and confirm every
 * planned key reads `hasTrustDialogAccepted === true`.
 *
 * @param {{ configPath: string, keys: string[] }} o
 * @param {object} [deps]  test seams (`fs`, `parseClientConfig`)
 * @returns {Promise<'yes'|'no'>}  `'no'` when any key is missing on read-back, or the read/parse
 *   fails — the write DID land, so this never sets the report's `error` (a later vendor write may
 *   simply have removed the key).
 */
async function verifyTrustRows({ configPath, keys }, deps = {}) {
  const d = resolveDeps(deps);
  try {
    const text = await d.fs.readFile(configPath, 'utf8');
    const doc = d.parseClientConfig(text, { format: 'json' });
    for (const key of keys) {
      if (doc.valueAt(['projects', key, TRUST_FIELD]) !== true) return 'no';
    }
    return 'yes';
  } catch {
    // HANDLE: a failed read-back is `verified=no`, never a new `error` — the write landed.
    return 'no';
  }
}

// ------------------------------------------------------------------------------------------------
// Claude Code's one-time "Read
// outside the working directories" question, pre-answered the way the dialog's OWN option 1 answers
// it — the vendor's recorded answer, never a substitute for it.
//
// TESTED AGAINST CLAUDE CODE 2.1.328 (~/.local/share/claude/versions/2.1.328):
//   * the gate function (`eNn`) ends `... && !ge().hasSeenAutoModeOutsideReadPrompt`, so an absent OR
//     falsy value shows the dialog and `true` suppresses it;
//   * the dialog's option 1 ("Yes, and keep allowing any reads outside the working directories") is
//     written by `bEa`, which sets exactly this key to `true` in the config file of the session that
//     asked — `$CLAUDE_CONFIG_DIR/.claude.json`, else `~/.claude.json` — the same file this module
//     already splices `projects[...].hasTrustDialogAccepted` into;
//   * option 2 writes `permissions.blockReadsOutsideWorkingDirectories: true` to the USER SETTINGS
//     file instead (a different file, and a REFUSAL); CTM writes no `permissions` member at all.
// Re-measure all three on the next Claude Code upgrade: this key lives in the vendor bundle, not in
// its documented settings schema.
const OUTSIDE_READ_SEEN_KEY = 'hasSeenAutoModeOutsideReadPrompt';
const OUTSIDE_READ_SEEN_FLAG = 'CTM_SEED_OUTSIDE_READ_SEEN';
// The keys `ensureClaudeGlobalFlags` seeds when the caller names none.
const DEFAULT_GLOBAL_FLAG_KEYS = [OUTSIDE_READ_SEEN_KEY];

function noopWarn() {}

// Default ON; off only for the recognized falsy tokens, through the one truthiness parser.
function isClaudeFolderTrustDisabled(env = process.env) {
  return !createEnvFlags({ env: env || {}, warn: noopWarn }).boolFlag(TRUST_FLAG, true);
}

// Same idiom, same polarity, its OWN flag — the seen-flag seed can be turned off without also
// turning off folder trust (and vice versa).
function isOutsideReadSeedDisabled(env = process.env) {
  return !createEnvFlags({ env: env || {}, warn: noopWarn }).boolFlag(OUTSIDE_READ_SEEN_FLAG, true);
}

// $CLAUDE_CONFIG_DIR/.claude.json when the launch env sets it, else <homeDir>/.claude.json.
function claudeConfigPath({ homeDir, env = process.env } = {}) {
  const override = env ? env.CLAUDE_CONFIG_DIR : '';
  const dir = typeof override === 'string' && override
    ? override
    : (typeof homeDir === 'string' ? homeDir : '');
  if (!dir) return null;
  return path.join(dir, '.claude.json');
}

// path.resolve(cwd), the realpath of cwd, and the NFC form of each — deduped, stable order.
//
// `realpath` is the ALREADY-resolved physical path ('' when it could not be resolved); it is a
// parameter rather than an fs call here so that this stays a pure, sync key builder (see the file
// header on why there is no sync realpath in this module).
//
// On win32 Claude Code keys `projects` by the path with every `\`
// replaced by `/`. Claude Code 2.1.328 normalizes its trust key with
// `if (platform === "windows") return p.replaceAll("\\", "/")`, and its own rows read
// `C:/Windows/System32`. So on win32 each key also gets its forward-slash spelling, or the row is
// filed under a key the CLI never looks up and the trust dialog still paints. The backslash spelling
// is kept, so a row an older CTM wrote is still recognised. POSIX output is unchanged.
function claudeTrustKeys(cwd, realpath = '', platform = process.platform) {
  const resolved = path.resolve(String(cwd === undefined || cwd === null ? '' : cwd));
  const keys = [];
  for (const candidate of [resolved, typeof realpath === 'string' ? realpath : '']) {
    if (!candidate) continue;
    for (const value of [candidate, candidate.normalize('NFC')]) {
      if (!keys.includes(value)) keys.push(value);
      const forward = platform === 'win32' ? value.replaceAll('\\', '/') : value;
      if (!keys.includes(forward)) keys.push(forward);
    }
  }
  return keys;
}

function loadClientConfigLock() {
  return require('@memda/agent/lib/client-config-lock');
}

function loadMcpClientConfig() {
  return require('@memda/agent/lib/mcp-client-config');
}

// The test seams for the trust decisions. Every one of them defaults to the real machinery, so
// production always takes the same path the unit tests exercise.
function resolveDeps(deps) {
  const seams = deps && typeof deps === 'object' ? deps : {};
  return {
    fs: seams.fs || fsPromises,
    withClientConfigLock: seams.withClientConfigLock
      || ((fn, options) => loadClientConfigLock().withClientConfigLock(fn, options)),
    captureClientConfigFile: seams.captureClientConfigFile
      || ((logicalPath, options) => loadClientConfigLock().captureClientConfigFile(logicalPath, options)),
    parseClientConfig: seams.parseClientConfig
      || ((text, options) => loadMcpClientConfig().parseClientConfig(text, options)),
    applySourceEdits: seams.applySourceEdits
      || ((text, edits) => loadMcpClientConfig().applySourceEdits(text, edits)),
  };
}

function conflictError() {
  return new (loadMcpClientConfig().ClientConfigError)('CLIENT_CONFIG_CONFLICT');
}

// The insertion edits for one new member of an existing JSON object: at the object's inner start
// when it is empty, otherwise appended after its last member.
function appendMemberEdits(doc, containerPath, memberText) {
  const names = doc.memberNames(containerPath);
  if (!names.length) {
    const inner = doc.objectInnerStart(containerPath);
    return [{ start: inner, end: inner, replacement: memberText }];
  }
  const last = doc.memberPropertyRegion(containerPath, names[names.length - 1]);
  return [{ start: last.end, end: last.end, replacement: `, ${memberText}` }];
}

// Splice shape, per key: row missing -> append `"<key>": {"hasTrustDialogAccepted": true}`;
// row present without the field -> append `"hasTrustDialogAccepted": true`; field false (or any
// non-true value) -> replace that value span with `true`; already true -> no edit at all.
// A `projects` value (or a project row) that is not an object is a conflict rather than a guess.
function planTrustEdits(doc, keys) {
  const projectsNode = doc.nodeAt(['projects']);
  if (projectsNode && projectsNode.kind !== 'object') throw conflictError();
  const edits = [];
  const missingRows = [];
  for (const key of keys) {
    const row = projectsNode ? doc.nodeAt(['projects', key]) : null;
    if (!row) {
      missingRows.push(key);
      continue;
    }
    if (row.kind !== 'object') throw conflictError();
    const field = doc.nodeAt(['projects', key, TRUST_FIELD]);
    if (!field) {
      edits.push(...appendMemberEdits(doc, ['projects', key], `${JSON.stringify(TRUST_FIELD)}: true`));
      continue;
    }
    if (field.kind === 'boolean' && field.value === true) continue; // already trusted (no write)
    edits.push({ start: field.start, end: field.end, replacement: 'true' });
  }
  if (missingRows.length) {
    const rows = missingRows
      .map((key) => `${JSON.stringify(key)}: { ${JSON.stringify(TRUST_FIELD)}: true }`)
      .join(', ');
    const memberText = projectsNode
      ? rows
      : `${JSON.stringify('projects')}: { ${rows} }`;
    edits.push(...appendMemberEdits(doc, projectsNode ? ['projects'] : [], memberText));
  }
  return edits;
}

// Prove the intended merge landed in the SAME emitted text the capture will write: every key must
// read `hasTrustDialogAccepted === true` in a freshly parsed document.
function verifyTrusted(emitted, keys, parseClientConfig) {
  const doc = parseClientConfig(emitted, { format: 'json' });
  for (const key of keys) {
    const value = doc.valueAt(['projects', key, TRUST_FIELD]);
    if (value !== true) throw conflictError();
  }
}

// Splice shape, per key: the TOP-LEVEL member is absent -> append `"<key>": true`; every
// other state (true, false, null, an object) -> NO edit at all. A value someone
// else recorded — a user's `false` is their answer, and a later Claude Code release may give the key
// another meaning — and no other byte of the document is touched. A non-object root is a conflict
// rather than a guess, exactly like the `projects` handling above.
function planGlobalFlagEdits(doc, keys) {
  const wanted = [];
  for (const key of Array.isArray(keys) ? keys : []) {
    if (typeof key === 'string' && key && !wanted.includes(key)) wanted.push(key);
  }
  const root = doc.nodeAt([]);
  if (root && root.kind !== 'object') throw conflictError();
  const missing = wanted.filter((key) => !doc.nodeAt([key]));
  if (!missing.length) return [];
  return appendMemberEdits(doc, [], missing.map((key) => `${JSON.stringify(key)}: true`).join(', '));
}

// Prove the intended merge landed in the SAME emitted text the capture will write: every seeded key
// must read `true` in a freshly parsed document (the proof writeTrustRows performs for its rows).
function verifyGlobalFlags(emitted, keys, parseClientConfig) {
  const doc = parseClientConfig(emitted, { format: 'json' });
  for (const key of keys) {
    if (doc.valueAt([key]) !== true) throw conflictError();
  }
}


function refusedAsTestProcess(launchEnv, configPath) {
  const isTestProcess = String(launchEnv.NODE_TEST_CONTEXT || '') !== ''
    || String(launchEnv.CTM_TEST_HERMETIC || '') === '1';
  if (!isTestProcess) return false;
  const ambient = claudeConfigPath({
    homeDir: homeDir(),
    env: process.env,
  });
  return !!ambient && path.resolve(ambient) === path.resolve(configPath);
}

// The resolved physical path of a directory, or '' when it cannot be resolved (the caller then keeps
// the resolved spelling as the only key).
async function realDirOrEmpty(fsImpl, dir) {
  try {
    const physical = await fsImpl.realpath(dir);
    return typeof physical === 'string' ? physical : '';
  } catch {
    // HANDLE: the directory was there a moment ago and no longer resolves. Fall back to the
    // resolved spelling as the only key instead of refusing the whole launch.
    return '';
  }
}

// The home comparison runs on the physical path when there is one, else on the literal spelling.
async function homeRealPath(d, homeDir) {
  if (typeof homeDir !== 'string' || !homeDir) return '';
  const real = await realDirOrEmpty(d.fs, homeDir);
  return real || path.resolve(homeDir);
}

// For ONE directory: the key set, or the reason it is skipped. `reason` is exactly the
// vocabulary ('empty' | 'home' | 'missing') plus 'root', which the singular form has always had.
async function trustKeysForDir(d, dir, home) {
  const raw = typeof dir === 'string' ? dir.trim() : '';
  if (!raw) return { reason: 'empty' };
  const resolved = path.resolve(raw);
  const real = await realDirOrEmpty(d.fs, resolved);
  if (home && (resolved === home || (real && real === home))) return { reason: 'home' };
  if (resolved === path.parse(resolved).root || (real && real === path.parse(real).root)) return { reason: 'root' };

  let stat = null;
  try {
    stat = await d.fs.stat(resolved);
  } catch (error) {
    stat = { failure: String((error && error.code) || (error && error.message) || 'stat_failed') };
  }
  if (!stat || stat.failure || typeof stat.isDirectory !== 'function' || !stat.isDirectory()) return { reason: 'missing' };
  return { keys: claudeTrustKeys(resolved, real) };
}

// ONE lock acquisition and ONE read-modify-write for every key, whichever directory it came from.
async function writeTrustRows(d, { keys, configPath, homeDir, launchEnv }) {
  return d.withClientConfigLock(async (context) => {
    const source = d.captureClientConfigFile(configPath, { mutexContext: context, allowMissing: true });
    try {
      const original = source.text === null ? EMPTY_CONFIG_TEXT : source.text;
      const doc = d.parseClientConfig(original, { format: 'json' });
      const edits = planTrustEdits(doc, keys);
      if (!edits.length) return { added: false, alreadyTrusted: true };
      const emitted = d.applySourceEdits(original, edits);
      verifyTrusted(emitted, keys, d.parseClientConfig);
      // The capture re-validates the bytes it planned against and refuses if they moved, so a
      // Memda write that landed between parse and write can never be clobbered.
      const replaced = source.replace(emitted);
      return { added: !replaced || replaced.written !== false };
    } finally {
      source.close();
    }
  }, { homeDir: homeDir || undefined, env: launchEnv, timeoutMs: LOCK_TIMEOUT_MS });
}

// The same ONE lock acquisition and ONE read-modify-write as writeTrustRows, through the
// same capture — so a concurrent folder-trust write and this one serialize instead of clobbering each
// other, and the capture's re-validation still refuses when the bytes moved under us.
async function writeGlobalFlagRows(d, { keys, configPath, homeDir, launchEnv }) {
  return d.withClientConfigLock(async (context) => {
    const source = d.captureClientConfigFile(configPath, { mutexContext: context, allowMissing: true });
    try {
      const original = source.text === null ? EMPTY_CONFIG_TEXT : source.text;
      const doc = d.parseClientConfig(original, { format: 'json' });
      const edits = planGlobalFlagEdits(doc, keys);
      if (!edits.length) return { changed: false, alreadyPresent: true };
      const emitted = d.applySourceEdits(original, edits);
      verifyGlobalFlags(emitted, keys, d.parseClientConfig);
      const replaced = source.replace(emitted);
      return { changed: !replaced || replaced.written !== false };
    } finally {
      source.close();
    }
  }, { homeDir: homeDir || undefined, env: launchEnv, timeoutMs: LOCK_TIMEOUT_MS });
}

/**
 * Make sure the config file THIS launch
 * will read (`claudeConfigPath({homeDir, env})`) records `hasSeenAutoModeOutsideReadPrompt: true`, the
 * exact key Claude Code 2.1.328's dialog option 1 writes — so the session never opens on that one-time
 * "Read outside the working directories" question.
 *
 * Scope is deliberately one key: a member that is already present is left EXACTLY as it is (whatever
 * its value), no `permissions` member is ever written, and nothing else in the document is touched.
 * The env passed here is the LAUNCH env, so a session launched with `CLAUDE_CONFIG_DIR` seeds that
 * directory's `.claude.json`, not `$HOME`'s.
 *
 * Failure never blocks a launch: every failure is REPORTED in the returned report (`ok:false`
 * plus `error`), exactly like `ensureClaudeFoldersTrust` reports its own.
 *
 * @param {object} o
 * @param {string[]} [o.keys]   top-level keys to seed; defaults to the one measured key
 * @param {string} o.homeDir    user home for this launch
 * @param {object} [o.env]      LAUNCH env (CLAUDE_CONFIG_DIR, CTM_SEED_OUTSIDE_READ_SEEN)
 * @param {object} [o.deps]     test seams: { withClientConfigLock, captureClientConfigFile,
 *                              parseClientConfig, applySourceEdits, fs }
 * @returns {Promise<{ ok: boolean, changed: boolean, path: string|null,
 *             skipped?: 'flag_off'|'already_present', error?: string }>}
 */
async function ensureClaudeGlobalFlags({ keys = DEFAULT_GLOBAL_FLAG_KEYS, homeDir, env = process.env, deps } = {}) {
  const d = resolveDeps(deps);
  const launchEnv = env && typeof env === 'object' ? env : {};
  const path_ = claudeConfigPath({ homeDir, env: launchEnv });
  const report = { ok: true, changed: false, path: path_ };
  try {
    if (isOutsideReadSeedDisabled(launchEnv)) return { ...report, skipped: 'flag_off' };
    const wanted = (Array.isArray(keys) ? keys : []).filter((key) => typeof key === 'string' && key);
    if (!path_) return { ...report, ok: false, error: 'missing_config_path' };
    if (refusedAsTestProcess(launchEnv, path_)) return { ...report, ok: false, error: 'test_process_refused' };
    const written = await writeGlobalFlagRows(d, { keys: wanted, configPath: path_, homeDir, launchEnv });
    if (!written.changed) return { ...report, skipped: 'already_present' };
    return { ...report, changed: true };
  } catch (error) {
    return {
      ...report,
      ok: false,
      error: String((error && error.code) || (error && error.message) || 'claude_global_flag_failed'),
      ...fixedAttribution(error),
    };
  }
}

// A lock refusal may carry the fixed `step` token (which branch refused) and its
// errno/SQLite class beside its code. Only those two FIXED STRING fields are copied — never a path,
// a message, a stack or a non-string — so the report stays a bounded, loggable shape. The read is
// guarded: a hostile getter or Proxy must not turn a failed trust write into a thrown trust write
// (keep the step fail-open); it merely loses the attribution.
function fixedAttribution(error) {
  if (!error || typeof error !== 'object') return {};
  try {
    const out = {};
    for (const key of ['step', 'errnoClass']) {
      const value = error[key];
      if (typeof value === 'string') out[key] = value;
    }
    return out;
  } catch { /* expected: a throwing getter/Proxy drops the attribution instead of breaking fail-open */ return {}; }
}

/**
 * Record trust for EVERY directory of a
 * launch, in one locked write. The plural form of `ensureClaudeFolderTrust`; it is what the launch
 * plan calls, because a Claude launch carries its bundle, project and lane directories as `--add-dir`.
 *
 * `skipped` is a LIST of `{ dir, reason }` — 'empty' | 'home' | 'missing', plus 'root' (the
 * singular form's rule, kept so a directory list containing '/' writes nothing). A directory that
 * does not exist is skipped rather than created: Claude validates existence itself.
 *
 * @param {object} o
 * @param {string[]} o.dirs    launch cwd first, then every --add-dir value, in argv order
 * @param {string} o.homeDir   user home for this launch
 * @param {object} [o.env]     launch env (CLAUDE_CONFIG_DIR, CTM_CLAUDE_FOLDER_TRUST)
 * @param {object} [o.deps]    test seams: { withClientConfigLock, captureClientConfigFile,
 *                             parseClientConfig, applySourceEdits, fs }
 * @returns {Promise<{ added: boolean, keys: string[], skipped: Array<{dir: string, reason: string}>,
 *             configPath: string|null, alreadyTrusted?: boolean, disabled?: boolean, error?: string,
 *             attempts: number, verified: 'yes'|'no'|'skipped' }>}
 */
async function ensureClaudeFoldersTrust({ dirs, homeDir, env = process.env, deps } = {}) {
  const d = resolveDeps(deps);
  const launchEnv = env && typeof env === 'object' ? env : {};
  // `verified` is 'skipped' unless a write actually landed; `attempts` counts the retry unit.
  const report = {
    added: false, keys: [], skipped: [], configPath: claudeConfigPath({ homeDir, env: launchEnv }),
    attempts: 0, verified: 'skipped',
  };
  try {
    if (isClaudeFolderTrustDisabled(launchEnv)) return { ...report, disabled: true };
    const home = await homeRealPath(d, homeDir);
    for (const dir of Array.isArray(dirs) ? dirs : []) {
      const outcome = await trustKeysForDir(d, dir, home);
      if (outcome.reason) {
        report.skipped.push({ dir: typeof dir === 'string' ? dir : '', reason: outcome.reason });
        continue;
      }
      for (const key of outcome.keys) if (!report.keys.includes(key)) report.keys.push(key);
    }
    if (!report.keys.length) return report;
    if (!report.configPath) return { ...report, error: 'missing_config_path' };
    if (refusedAsTestProcess(launchEnv, report.configPath)) {
      return { ...report, error: 'test_process_refused' };
    }
    const written = await writeTrustRowsWithRetry({
      d, keys: report.keys, configPath: report.configPath, homeDir, launchEnv,
    }, deps);
    // Only a real insert is read back; an already-true row wrote nothing, so it is 'skipped'.
    const verified = written.added
      ? await verifyTrustRows({ configPath: report.configPath, keys: report.keys }, deps)
      : 'skipped';
    return { ...report, ...written, verified };
  } catch (error) {
    return {
      ...report,
      error: String((error && error.code) || (error && error.message) || 'claude_trust_failed'),
      ...fixedAttribution(error),
      attempts: Number.isSafeInteger(error && error.attempts) ? error.attempts : report.attempts,
    };
  }
}

// The singular report's own skip vocabulary: ONE string, never a list — existing
// callers and tests read it that way.
function singularSkipReason(plural, cwd) {
  if (plural.disabled) return 'disabled_by_env';
  if (!(typeof cwd === 'string' && cwd.trim())) return 'missing_cwd';
  const reason = plural.skipped.length ? plural.skipped[0].reason : '';
  if (reason === 'missing') return 'cwd_missing';
  if (reason) return reason;
  return plural.added === false && plural.alreadyTrusted ? 'already_trusted' : '';
}

/**
 * @param {object} o
 * @param {string} o.cwd        launch cwd (already through resolveResumeCwdFallback)
 * @param {string} o.homeDir    user home for this launch
 * @param {object} [o.env]      launch env (CLAUDE_CONFIG_DIR, CTM_CLAUDE_FOLDER_TRUST)
 * @param {object} [o.deps]     test seams: { withClientConfigLock, captureClientConfigFile,
 *                              parseClientConfig, applySourceEdits, fs }
 * @returns {Promise<{ added: boolean, keys: string[], configPath: string|null,
 *             skipped?: 'disabled_by_env'|'missing_cwd'|'cwd_missing'|'home'|'root'|'already_trusted',
 *             error?: string }>}
 */
async function ensureClaudeFolderTrust({ cwd, homeDir, env = process.env, deps } = {}) {
  const plural = await ensureClaudeFoldersTrust({ dirs: [cwd], homeDir, env, deps });
  const report = { added: plural.added, keys: plural.keys, configPath: plural.configPath };
  const skipped = singularSkipReason(plural, cwd);
  if (skipped) report.skipped = skipped;
  if (plural.error) report.error = plural.error;
  // The singular form is the same report shape — carry the fixed attribution when present
  // (an absent field is never invented, so existing reports are byte-identical).
  if (plural.step !== undefined) report.step = plural.step;
  if (plural.errnoClass !== undefined) report.errnoClass = plural.errnoClass;
  // The retry/read-back fields ride along unchanged.
  if (plural.attempts !== undefined) report.attempts = plural.attempts;
  if (plural.verified !== undefined) report.verified = plural.verified;
  return report;
}

module.exports = {
  ensureClaudeFolderTrust,
  ensureClaudeFoldersTrust,
  writeTrustRowsWithRetry,
  verifyTrustRows,
  TRUST_WRITE_ATTEMPTS,
  TRUST_WRITE_BACKOFF_MS,
  TRUST_WRITE_JITTER_MS,
  TRUST_WRITE_BUDGET_MS,
  // The dependency bag, exported for the unit tests: a test that wants the REAL machinery (rather
  // than a hand-built seam) calls `resolveDeps()` instead of reaching into memda with its own
  // cross-project require -- so no CTM test needs a path into the agent tree.
  resolveDeps,
  claudeTrustKeys,
  claudeConfigPath,
  isClaudeFolderTrustDisabled,
  // The one-time outside-read question, pre-answered (planGlobalFlagEdits is exported for the
  // pure splice unit; callers use ensureClaudeGlobalFlags).
  ensureClaudeGlobalFlags,
  planGlobalFlagEdits,
  isOutsideReadSeedDisabled,
  OUTSIDE_READ_SEEN_KEY,
};
