'use strict';

// The per-host "do not offer or launch this agent CLI" preference layer.
//
// Availability (lib/agent-cli-cache.js) is a pure HOST FACT: a PATH scan plus the detection cache
// `agent-cli-cache.json`. Nothing there expresses the owner's INTENT ("do not offer or launch `codex`
// on this box"). This module is that intent, persisted as one small JSON file that sits BESIDE the
// detection cache (both in the data dir in production, `lib/data-dir.js#getDataDir()`), and read by
// BOTH the picker feed (`GET /api/models/available-agents`) and every launch gate -- including the
// launch-plan WORKER thread (lib/launch-plan-worker.js), which cannot reach the main process's sqlite
// settings store.
//
// Why a data-dir JSON file and not the general `PUT /api/settings` key/value store: that store is
// DB-backed on the MAIN thread only (the launch-plan worker is a `worker_threads.Worker` and never
// touches the DB), and its every key is gated by lib/settings-key-policy.js's allow-list. A per-host
// agent preference has to be synchronously readable from the worker, so it lives where the detection
// cache already lives -- the same precedent the census names.
//
// DEFAULT IS ENABLED ("Unknown != Dead"): an absent file, an unreadable file, invalid JSON and an
// absent/empty `disabled` array all mean "nothing is disabled". The switch only ever SUBTRACTS from
// what the host scan found; it never invents a "no", and it never touches the detection cache.

const fs = require('fs');
const path = require('path');
const { renameReplace } = require('@memda/shared/platform/fs-replace.js');
const { getDataDir } = require('./data-dir');
const envFlags = require('./env-flags');

const PREFS_FILENAME = 'agent-cli-prefs.json';

// Where the file lives. Precedence: an explicit `file`, else beside the detection cache file (so a
// test that points discovery at a temp dir is hermetic by construction, and production resolves to
// `<dataDir>/agent-cli-prefs.json` because `AGENT_CLI_CACHE_FILE` is `<dataDir>/agent-cli-cache.json`),
// else the canonical `<dataDir>/agent-cli-prefs.json`.
function prefsFileFor({ file, cacheFile } = {}) {
  if (file) return file;
  if (cacheFile) return path.join(path.dirname(cacheFile), PREFS_FILENAME);
  return path.join(getDataDir(), PREFS_FILENAME);
}

function readPrefs(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    // expected: no file / unreadable / invalid JSON all mean "nothing disabled"
    return {};
  }
}

// One normalizer for every source of agent names (the file's array, the env comma list): trim,
// lower-case, drop empties, de-duplicate keeping first-seen order.
function normalizeAgentList(value) {
  const list = Array.isArray(value) ? value : String(value == null ? '' : value).split(',');
  const seen = new Set();
  const out = [];
  for (const entry of list) {
    const name = String(entry == null ? '' : entry).trim().toLowerCase();
    if (name && !seen.has(name)) { seen.add(name); out.push(name); }
  }
  return out;
}

/** The names the persisted preference file lists. Never throws; [] means "nothing disabled". */
function fileDisabledAgents({ file, cacheFile } = {}) {
  return normalizeAgentList(readPrefs(prefsFileFor({ file, cacheFile })).disabled);
}

/** The automation override (`CTM_DISABLED_AGENTS`, a comma list), read through lib/env-flags.js. */
function envDisabledAgents() {
  return normalizeAgentList(envFlags.disabledAgentsList());
}

/**
 * The ONE reader every consult site uses: the union of the persisted preference and the automation
 * override. `[]` (the default and the unset case) means nothing is disabled. Accepts `file` /
 * `cacheFile` (see prefsFileFor) and `disabledAgents`, an explicit DI override that replaces both
 * sources -- the convention lib/agent-cli-cache.js callers already use for `extraBinDirs`.
 */
function getDisabledAgents({ file, cacheFile, disabledAgents } = {}) {
  if (Array.isArray(disabledAgents)) return normalizeAgentList(disabledAgents);
  const set = new Set(fileDisabledAgents({ file, cacheFile }));
  for (const name of envDisabledAgents()) set.add(name);
  return [...set];
}

/** True when `agent` (any spelling case) is disabled by the preference file or the env override. */
function isAgentDisabled(agent, opts = {}) {
  const name = String(agent == null ? '' : agent).trim().toLowerCase();
  if (!name) return false;
  return getDisabledAgents(opts).includes(name);
}

/**
 * The write seam (ASYNC by design — the read stays sync, see the module header). `enabled === false`
 * adds the agent to the disabled set; `true` removes it; an absent agent on enable is a byte-for-byte
 * no-op (the file is not rewritten). Resolves to the resulting disabled list. The file is created on
 * demand, beside the cache file.
 *
 * The write is temp-then-rename in the SAME directory, so a crash mid-write can never leave a
 * truncated prefs file that a later sync read would have to interpret (and `rename` is atomic within
 * a filesystem). It uses `fs.promises` on purpose: the async form keeps the caller's event loop free
 * and, unlike a raw sync call, is not a main-thread sync-fs site. A write that could not be
 * persisted REJECTS (after logging): the caller must surface it, never report a switch that did not
 * take effect.
 *
 * No chmod: the seam policy (tools/platform-seam-lint.js pattern 6) refuses a raw POSIX owner-only mode
 * literal outside packages/shared/platform/, that ceiling may only move down, and this file holds only agent
 * CLI names — never a secret — inside the owner's own data dir. Where an owner-only mode IS wanted,
 * the seam is packages/shared/platform/secure-fs.js#chmodPortable (it exports no owner-only mode constant, so
 * a caller would otherwise re-introduce the literal).
 */
async function setAgentEnabled(agent, enabled, { file, cacheFile } = {}) {
  const name = String(agent == null ? '' : agent).trim().toLowerCase();
  const target = prefsFileFor({ file, cacheFile });
  const current = normalizeAgentList(readPrefs(target).disabled);
  if (!name) return current;
  const next = enabled === false
    ? (current.includes(name) ? current : [...current, name])
    : current.filter((entry) => entry !== name);
  if (next.length === current.length && next.every((entry, index) => entry === current[index])) {
    return current;
  }
  const dir = path.dirname(target);
  const temp = path.join(dir, `.${path.basename(target)}.${process.pid}.${Date.now().toString(36)}.tmp`);
  try {
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(temp, `${JSON.stringify({ disabled: next }, null, 2)}\n`);
    await renameReplace(temp, target, { fs });
  } catch (e) {
    console.error('[agent-cli-prefs] failed to write prefs:', e.message);
    try { await fs.promises.unlink(temp); } catch { /* expected: the temp file was never created, or is already renamed away */ }
    throw e; // RETHROW: a preference that did not persist must reach the caller as a failure
  }
  return next;
}

module.exports = {
  PREFS_FILENAME,
  prefsFileFor,
  normalizeAgentList,
  fileDisabledAgents,
  envDisabledAgents,
  getDisabledAgents,
  isAgentDisabled,
  setAgentEnabled,
};
