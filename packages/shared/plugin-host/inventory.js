'use strict';

// The plugin IDENTITY primitive — the git
// commit a loaded copy came from, whether its work tree is dirty — and the Inventory view a peer
// box reads. Identity is `id` + `commit`/`version`, never a path: the inventory deletes the
// record's filesystem `path` so two boxes that mount the same plugin at different paths still read
// as the same plugin.
//
// The git probe is bounded and silent: a missing/hung/absent git, or a directory that is not inside
// any work tree, yields `{ commit: null, dirty: null }` and emits NO diagnostic — loading a plugin
// must never fail (or get noisy) because git is unavailable. The spawn seam is injectable so a test
// can drive a hung stub without waiting on a real 2000 ms timeout.

const S = require('./index/state');
const { spawnSync } = require('node:child_process');

// Each git call is bounded to 2 s. A hung child is SIGTERM'd by spawnSync at this deadline and
// observed as a null status, which the reader turns into `commit: null` / `dirty: null`.
const GIT_IDENTITY_TIMEOUT_MS = 2000;

// A commit is 40 lowercase hex. Anything else — a ref name, an empty line, a sha256 repo —
// is "no commit to report", so the value is always either null or a 40-hex string.
const COMMIT_RE = /^[0-9a-f]{40}$/;

/**
 * The revision of the work tree that holds `dir`, or `{ commit: null, dirty: null }` when `dir` is
 * not inside one (or git cannot answer). `spawn` defaults to `child_process.spawnSync`; tests inject
 * their own to record the options and to simulate a hung/killed git.
 *
 * `dirty` is decided by `git status --porcelain -- .`, so only changes UNDER the plugin's own
 * package directory count — an unrelated dirty file elsewhere in a shared work tree does not.
 */
// Repo-selecting variables (set inside a git hook, for example) would make `git -C <dir>` answer
// for another repository, so the probe drops them and lets `-C` find the work tree.
const GIT_REPO_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_PREFIX'];

function gitProbeEnv() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  for (const key of GIT_REPO_ENV) delete env[key];
  return env;
}

function readGitIdentity(dir, { spawn = spawnSync } = {}) {
  const env = gitProbeEnv();
  const run = (args) => {
    try {
      return spawn('git', args, {
        encoding: 'utf8',
        timeout: GIT_IDENTITY_TIMEOUT_MS,
        stdio: ['ignore', 'pipe', 'ignore'],
        // A rev-parse/status is local, but the env must never let git reach for a credential helper
        // or prompt (repo rule: no test or tool starts a login).
        env,
      });
    } catch {
      return null; // expected: a missing git binary or a spawn failure means "no identity to report"
    }
  };
  const head = run(['-C', dir, 'rev-parse', 'HEAD']);
  const sha = head && head.status === 0 && typeof head.stdout === 'string' ? head.stdout.trim() : '';
  if (!COMMIT_RE.test(sha)) return { commit: null, dirty: null };
  const status = run(['-C', dir, 'status', '--porcelain', '--', '.']);
  const dirty = status && status.status === 0 && typeof status.stdout === 'string' ? status.stdout.trim().length > 0 : null;
  return { commit: sha, dirty };
}

// One inventory row: exactly the documented fields, in a stable order, and NO `path`.
function inventoryRecord(record) {
  return {
    id: record.id,
    name: record.name === undefined ? null : record.name,
    version: record.version === undefined ? null : record.version,
    commit: record.commit === undefined ? null : record.commit,
    dirty: record.dirty === undefined ? null : record.dirty,
    status: record.status,
    source: record.source,
  };
}

/**
 * The plugin Inventory for THIS host — `{ host, bootedAt, plugins: [...sorted by id] }`.
 * Sibling of `getStatus()`; it adds nothing core reads (no registry, no live object) and exposes no
 * filesystem path. `host` is what the host recorded about itself at init (`'ctm'` / `'memda'`); an
 * option overrides it, and a host that never named itself reports `null`.
 */
function pluginInventory({ host } = {}) {
  const name = host !== undefined ? host : S.state.host;
  const bootedAt = S.state.bootedAt ? Date.parse(S.state.bootedAt) : NaN;
  return {
    host: typeof name === 'string' && name && name !== 'unknown' ? name : null,
    bootedAt: Number.isFinite(bootedAt) ? bootedAt : null,
    plugins: S.state.plugins
      .map(inventoryRecord)
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
  };
}

exports.GIT_IDENTITY_TIMEOUT_MS = GIT_IDENTITY_TIMEOUT_MS;
exports.readGitIdentity = readGitIdentity;
exports.inventoryRecord = inventoryRecord;
exports.pluginInventory = pluginInventory;
