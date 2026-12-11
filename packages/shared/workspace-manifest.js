'use strict';
// The machine's workspace manifest: which repositories this machine carries, where, and in what role.
//
// ONE reader, shared by `land sync --fleet` (packages/ctm/lib/landing/fleet-sync.js) and the
// repo-boundary guards, so the two never disagree about what the workspace is.
//
// Files (machine-local data, never repository policy; the caller passes the data dir):
//   <dataDir>/fleet-sync.json        the pool's shared list, ORDERED (core first, then plugin repos)
//   <dataDir>/fleet-sync.local.json  this machine's addendum, same shape, APPENDED after the shared list
//
// Entry shape (every key but `path` optional; an old `{path, push}` entry reads exactly as before):
//   { path, id?, url?, branch?, role?: 'core'|'plugins', push?, hooks?, policy?, profiles?: [],
//     profileCommand?, expectPlugins?: [], trust?: 'owner'|'pinned'|'verified' }
//
// Rules: `~` is expanded, a relative path is refused (it would name a different repo per cwd); at most
// one `core` entry and it must come first; a path listed twice is refused. `id` defaults to the
// checkout's basename. The module never names any repository itself: the URLs live only in the data
// files.

const fs = require('fs');
const os = require('os');
const path = require('path');

const SHARED_FILE = 'fleet-sync.json';
const LOCAL_FILE = 'fleet-sync.local.json';
const ROLES = Object.freeze(['core', 'plugins']);
const TRUST = Object.freeze(['owner', 'pinned', 'verified']);

class WorkspaceManifestError extends Error {
  constructor(code, message, detail = {}) {
    super(message);
    this.name = 'WorkspaceManifestError';
    this.code = code;
    Object.assign(this, detail);
  }
}

function expandHome(value, home = os.homedir()) {
  if (value === '~') return home;
  if (value.startsWith('~/')) return path.join(home, value.slice(2));
  return value;
}

/**
 * The path two entries are the SAME repository by. macOS resolves `/var` -> `/private/var` (and
 * `os.tmpdir()` returns the `/var` spelling), so the lexical `path.resolve` alone reports two
 * spellings of one checkout as different paths. A real path wins when the target exists; a missing
 * path (a clone destination that is not there yet) falls back to the lexical resolve, never throws.
 */
function canonicalPath(value) {
  const resolved = path.resolve(value);
  let dir = resolved;
  const tail = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(dir), ...tail);
    } catch (error) {
      if (error && error.code !== 'ENOENT' && error.code !== 'ENOTDIR') return resolved;
      const parent = path.dirname(dir);
      if (parent === dir) return resolved;
      tail.unshift(path.basename(dir));
      dir = parent;
    }
  }
}

function optString(entry, key, file, index) {
  const value = entry[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new WorkspaceManifestError('fleet_config_invalid', `${file}: repos[${index}].${key} must be a non-empty string`, { file, index });
  }
  return value;
}

function optStringArray(entry, key, file, index) {
  const value = entry[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.trim() === '')) {
    throw new WorkspaceManifestError('fleet_config_invalid', `${file}: repos[${index}].${key} must be an array of non-empty strings`, { file, index });
  }
  return value.slice();
}

/** One entry -> its normalized form. `home` is injectable for tests. */
function normalizeEntry(entry, { file, index, home, source }) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.path !== 'string' || entry.path.trim() === '') {
    throw new WorkspaceManifestError('fleet_config_invalid', `${file}: repos[${index}].path must be a non-empty string`, { file, index });
  }
  const expanded = expandHome(entry.path, home);
  if (!path.isAbsolute(expanded)) {
    throw new WorkspaceManifestError('fleet_config_relative_path', `${file}: repos[${index}].path "${entry.path}" must be absolute or start with ~`, { file, index });
  }
  const role = optString(entry, 'role', file, index);
  if (role !== undefined && !ROLES.includes(role)) {
    throw new WorkspaceManifestError('fleet_config_invalid', `${file}: repos[${index}].role must be one of ${ROLES.join(', ')}`, { file, index });
  }
  const trust = optString(entry, 'trust', file, index);
  if (trust !== undefined && !TRUST.includes(trust)) {
    throw new WorkspaceManifestError('fleet_config_invalid', `${file}: repos[${index}].trust must be one of ${TRUST.join(', ')}`, { file, index });
  }
  const resolved = path.resolve(expanded);
  return {
    path: entry.path,
    resolvedPath: resolved,
    id: optString(entry, 'id', file, index) || path.basename(resolved),
    url: optString(entry, 'url', file, index),
    branch: optString(entry, 'branch', file, index),
    role,
    // Only an EXPLICIT false turns the push off (the reading fleet-sync.js has always given it).
    push: entry.push !== false,
    hooks: optString(entry, 'hooks', file, index),
    policy: optString(entry, 'policy', file, index),
    profiles: optStringArray(entry, 'profiles', file, index),
    profileCommand: optString(entry, 'profileCommand', file, index),
    expectPlugins: optStringArray(entry, 'expectPlugins', file, index),
    trust,
    source,
  };
}

/** Parse the file's JSON shell and validate the `repos` array exists. */
function parseReposShell(raw, { file, source = 'shared' } = {}) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new WorkspaceManifestError('fleet_config_invalid', `${file} is not valid JSON: ${error.message}`, { file });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.repos)) {
    throw new WorkspaceManifestError('fleet_config_invalid', `${file} must contain a JSON object with a "repos" array`, { file });
  }
  if (parsed.repos.length === 0 && source === 'shared') {
    throw new WorkspaceManifestError('fleet_config_invalid', `${file}: "repos" must be a non-empty array of { path } entries`, { file });
  }
  return parsed.repos;
}

/** Parse one file's text. An empty `repos` is allowed only for the local addendum. */
function parseManifestText(raw, { file, home, source = 'shared' } = {}) {
  return parseReposShell(raw, { file, source })
    .map((entry, index) => normalizeEntry(entry, { file, index, home, source }));
}

/**
 * Parse one file's text LENIENTLY: a malformed FILE (bad JSON, no `repos` array, an empty shared
 * list) still throws, but a malformed ENTRY is returned as `{ error: { code, message, file, index,
 * path? } }` instead. The fleet walk reports such an entry as that repo's own failure row, exactly
 * as it reported an unreadable entry before — a bad row must not hide the rest of the list.
 */
function parseManifestEntries(raw, { file, home, source = 'shared' } = {}) {
  return parseReposShell(raw, { file, source }).map((entry, index) => {
    try {
      return normalizeEntry(entry, { file, index, home, source });
    } catch (error) {
      if (error instanceof WorkspaceManifestError) {
        return {
          error: {
            code: error.code,
            message: error.message,
            file,
            index,
            path: entry && typeof entry.path === 'string' ? entry.path : undefined,
          },
        };
      }
      throw error;
    }
  });
}

/**
 * Whole-list rules: unique paths, unique ids, at most one core and it is first. `uniquePaths` /
 * `uniqueIds` may be turned off by a caller that concatenates two files of its own and enforces the
 * cross-file duplicate rule itself (fleet-sync.js: a path repeated WITHIN one file is the owner's
 * machine-local list, and keeps its historical per-row behaviour).
 */
function validateWorkspace(repos, { uniquePaths = true, uniqueIds = true } = {}) {
  const byPath = new Map();
  const byId = new Map();
  repos.forEach((repo, index) => {
    if (uniquePaths && byPath.has(canonicalPath(repo.resolvedPath))) {
      throw new WorkspaceManifestError('fleet_config_invalid', `repo path ${repo.path} is listed twice`, { index });
    }
    if (uniqueIds && byId.has(repo.id)) {
      throw new WorkspaceManifestError('fleet_config_invalid', `repo id "${repo.id}" is listed twice (set a distinct "id")`, { index });
    }
    byPath.set(canonicalPath(repo.resolvedPath), index);
    byId.set(repo.id, index);
  });
  const cores = repos.map((repo, index) => (repo.role === 'core' ? index : -1)).filter((index) => index >= 0);
  if (cores.length > 1) throw new WorkspaceManifestError('fleet_config_invalid', 'at most one repo may have role "core"');
  if (cores.length === 1 && cores[0] !== 0) throw new WorkspaceManifestError('fleet_config_invalid', 'the "core" repo must be the first entry');
  return repos;
}

function readIfPresent(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw new WorkspaceManifestError('fleet_config_unreadable', `${file} is present but unreadable (${error.code || error.message})`, { file });
  }
}

/**
 * The machine's workspace: `{ present, files, repos }`. `present:false` (no shared and no local file)
 * means the machine declares no workspace; callers keep their single-repo behaviour.
 *
 * Synchronous on purpose: hooks and CLIs call it. fleet-sync.js (CTM main thread) uses
 * `parseManifestText` with its own async read instead.
 */
function readWorkspace({ dataDir, home = os.homedir() } = {}) {
  if (!dataDir) throw new WorkspaceManifestError('workspace_data_dir_required', 'readWorkspace needs a dataDir');
  const sharedFile = path.join(dataDir, SHARED_FILE);
  const localFile = path.join(dataDir, LOCAL_FILE);
  const sharedRaw = readIfPresent(sharedFile);
  const localRaw = readIfPresent(localFile);
  const files = [];
  let repos = [];
  if (sharedRaw !== null) {
    files.push(sharedFile);
    repos = repos.concat(parseManifestText(sharedRaw, { file: sharedFile, home, source: 'shared' }));
  }
  if (localRaw !== null) {
    files.push(localFile);
    repos = repos.concat(parseManifestText(localRaw, { file: localFile, home, source: 'local' }));
  }
  return { present: files.length > 0, files, repos: validateWorkspace(repos) };
}

/** True when the machine declares it carries a private policy (some entry has a `policy` command). */
function declaresPrivatePolicy(workspace) {
  return Boolean(workspace && Array.isArray(workspace.repos) && workspace.repos.some((repo) => repo.policy));
}

module.exports = {
  SHARED_FILE,
  LOCAL_FILE,
  ROLES,
  TRUST,
  WorkspaceManifestError,
  expandHome,
  canonicalPath,
  parseManifestText,
  parseManifestEntries,
  validateWorkspace,
  readWorkspace,
  declaresPrivatePolicy,
};
