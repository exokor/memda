#!/usr/bin/env node
'use strict';

// repo-boundary-check — the mix-up guard.
//
// A "mix-up" is content or files that belong to repo B committed into repo A. git already makes one
// commit across two repositories impossible; this adds the checks git cannot give, on every commit
// path of the checkout it runs in, and ships as a generic engine the private workspace's hooks can
// also run. The workspace manifest is read through the ONE reader (packages/shared/workspace-manifest.js),
// resolved from this tree's own @memda/shared link; a tree that carries neither the reader nor a
// manifest file has no workspace to compare against and prints the note below (exit 0), while a tree
// that does carry a manifest but no reader is unmeasured (exit 2) -- never a silent pass.
//
//   node tools/repo-boundary-check.js --staged [--repo <root>] [--json] [--data-dir <dir>]
//   node tools/repo-boundary-check.js --range <base>..<tip> [--repo <root>] [--json] [--data-dir <dir>]
//
// Two findings, both compared against the OTHER repositories the machine's workspace manifest lists
// (packages/shared/workspace-manifest.js; data dir CTM_DATA_DIR, then MEMDA_DATA_DIR, else
// ~/.memda/data, and --data-dir beats both):
//
//   (ii)  copy detection — a staged/range-added blob whose git blob id is tracked in another
//         workspace repo is reported `<path>: blob tracked in <repo id> at <other path>`. An
//         identical blob in a second repository is almost always a file copied across the boundary
//         (a common mix-up shape), so it is refused unless it is boilerplate: an empty blob, a
//         blob under 64 bytes (one line of shared text), `LICENSE*`, or a path this tool's own
//         tools/repo-boundary-allow.json lists with a reason.
//   (iii) foreign plugin id — a staged/range-added `package.json` whose plugin id (`memda.id`, else
//         the package `name`, the rule packages/shared/plugin-install/index.js#pluginIdOf applies)
//         equals a plugin id a `package.json` tracked in another workspace repo declares -> reported
//         `foreign plugin id <id> owned by <repo id>`.
//
// A repository's own blobs are never compared against itself. Output is value-free, in the shape the
// privacy engine uses: paths, repository ids and codes only, never a file's contents.
//
// Exit 0 clean (or nothing to compare: no workspace file, or no OTHER repository listed — the note
// `no other workspace repo` is printed and plain single-repo contributors are never blocked);
// 1 any finding; 2 unmeasured — a workspace file is present but a listed repository cannot be read,
// or is not a git repository at an existing path. There is no opt-out flag: a comparison that cannot
// run is never a pass.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const ALLOW_FILE = path.join(__dirname, 'repo-boundary-allow.json');
const NO_OTHER_REPO_NOTE = 'no other workspace repo';
const GITLINK_MODE = '160000';
const ZERO_SHA = '0'.repeat(40);
const EMPTY_BLOB_SHA = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391';
// One line of shared text (a shebang, a trivial constant) is not evidence of a mix-up; 64 bytes is
// the point below which a blob carries no meaningful content of its own.
const MIN_BLOB_BYTES = 64;
const MAX_BUFFER = 64 * 1024 * 1024;
const USAGE = 'usage: node tools/repo-boundary-check.js (--staged | --range <base>..<tip>) '
  + '[--repo <root>] [--json] [--data-dir <dir>]';

/** Anything that makes the comparison unmeasured (exit 2). The message is always value-free. */
class BoundaryError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'BoundaryError';
    this.code = code;
    this.exitCode = 2;
  }
}

/** `git -C <repo> …`, with git's own stderr kept out of the message (it can carry a value). */
function runGit(repo, args, options = {}) {
  try {
    return cp.execFileSync('git', ['-C', repo, ...args], {
      encoding: 'utf8', input: options.input, maxBuffer: MAX_BUFFER, stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (error) {
    const status = error.status === undefined ? error.code : error.status;
    throw new BoundaryError('git-failed', `git ${args[0]} could not run in this checkout (${statusText(status)})`);
  }
}

const statusText = (status) => (status === undefined || status === null ? 'no exit status' : `exit ${status}`);

/** True when `dir` is inside a git work tree (used only for the unmeasured test). */
function isGitRepo(dir) {
  try {
    cp.execFileSync('git', ['-C', dir, 'rev-parse', '--git-dir'], { stdio: ['ignore', 'ignore', 'ignore'] });
    return true;
  } catch {
    return false; // expected: not a git repository — the caller reports it unmeasured, never clean
  }
}

/** `fs.realpathSync` when the path exists, else its resolved spelling (a path that is not there). */
function safeRealpath(target) {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target); // expected: the path is not present — compare its spelling as given
  }
}

/** One `--raw -z` diff body -> `{ mode, sha, status, path }` entries (added/modified only). */
function parseDiffRawZ(text) {
  const tokens = String(text).split('\0');
  const entries = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const header = tokens[index];
    if (!header.startsWith(':')) continue;
    const fields = header.slice(1).split(' ');
    const file = tokens[index + 1];
    index += 1;
    if (file === undefined || file === '') continue;
    entries.push({ mode: fields[1], sha: fields[3], status: fields[4], path: file });
  }
  return entries;
}

/** The added/modified blobs of the caller's index, or of `<base>..<tip>`, as `{ mode, sha, path }`. */
function changedBlobs(repo, source) {
  // --no-abbrev: git otherwise prints a shortened object name, which would never equal the full id a
  // `ls-files -s` line carries, so the comparison would silently find nothing.
  const flags = ['--raw', '-z', '--no-abbrev', '--no-renames', '--diff-filter=AM'];
  const args = source.staged === true
    ? ['diff', '--cached', ...flags]
    : ['diff', ...flags, source.range.base, source.range.tip];
  return parseDiffRawZ(runGit(repo, args))
    .filter((entry) => entry.mode !== GITLINK_MODE && Boolean(entry.sha) && entry.sha !== ZERO_SHA);
}

/** Every blob the repository's index tracks, as a Map of blob id -> the first path that carries it. */
function trackedBlobs(repo) {
  const map = new Map();
  for (const line of runGit(repo, ['ls-files', '-s', '-z']).split('\0')) {
    if (!line) continue;
    const tab = line.indexOf('\t');
    if (tab === -1) continue;
    const [mode, sha, stage] = line.slice(0, tab).split(' ');
    if (stage !== '0' || mode === GITLINK_MODE) continue;
    const file = line.slice(tab + 1);
    if (!map.has(sha)) map.set(sha, file);
  }
  return map;
}

/** The byte size of each blob id, in one `cat-file --batch-check` pass. */
function blobSizes(repo, shas) {
  const sizes = new Map();
  if (shas.length === 0) return sizes;
  let output;
  try {
    output = cp.execFileSync('git', ['-C', repo, 'cat-file', '--batch-check=%(objectname) %(objectsize)'], {
      input: `${shas.join('\n')}\n`, encoding: 'utf8', maxBuffer: MAX_BUFFER, stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (error) {
    const status = error.status === undefined ? error.code : error.status;
    throw new BoundaryError('git-failed', `git cat-file could not size this checkout's blobs (${statusText(status)})`);
  }
  for (const line of output.split('\n')) {
    const [sha, size] = line.trim().split(' ');
    if (sha && size !== undefined && Number.isFinite(Number(size))) sizes.set(sha, Number(size));
  }
  return sizes;
}

/** One blob's bytes, or a BoundaryError when the object store will not hand them over. */
function readBlob(repo, sha) {
  try {
    return cp.execFileSync('git', ['-C', repo, 'cat-file', 'blob', sha], {
      encoding: 'utf8', maxBuffer: MAX_BUFFER, stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (error) {
    const status = error.status === undefined ? error.code : error.status;
    throw new BoundaryError('blob-unreadable', `a staged blob could not be read back (${statusText(status)})`);
  }
}

/** `*`, `**` and `?`, compiled the way the repository's other glob readers compile them. */
function globToRegExp(glob) {
  const clean = String(glob).replace(/\\/g, '/');
  let pattern = '';
  for (let index = 0; index < clean.length; index += 1) {
    const char = clean[index];
    if (char === '*' && clean[index + 1] === '*') {
      if (clean[index + 2] === '/') {
        pattern += '(?:.*/)?';
        index += 2;
      } else {
        pattern += '.*';
        index += 1;
      }
    } else if (char === '*') {
      pattern += '[^/]*';
    } else if (char === '?') {
      pattern += '[^/]';
    } else {
      pattern += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${pattern}$`);
}

/** True when a repo-relative path matches an allow entry's `path` or `glob`. */
function allowMatches(pattern, relPath) {
  if (!/[*?]/.test(pattern)) return pattern === relPath;
  return globToRegExp(pattern).test(relPath);
}

/**
 * tools/repo-boundary-allow.json: `[{ path|glob, reason }]`, each reason required. A missing file is
 * `[]` (nothing excepted); a present-but-invalid one is unmeasured, never a silent no-entry list.
 */
function loadAllow(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw new BoundaryError('allow-unreadable', `${path.basename(file)} is present but unreadable (${error.code})`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new BoundaryError('allow-invalid', `${path.basename(file)} is not valid JSON (${error.name})`);
  }
  if (!Array.isArray(parsed)) {
    throw new BoundaryError('allow-invalid', `${path.basename(file)} must be an array of { path | glob, reason } entries`);
  }
  return parsed.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new BoundaryError('allow-invalid', `allow entry ${index} is not an object`);
    }
    const hasPath = typeof entry.path === 'string' && entry.path.trim() !== '';
    const hasGlob = typeof entry.glob === 'string' && entry.glob.trim() !== '';
    if (hasPath === hasGlob) {
      throw new BoundaryError('allow-invalid', `allow entry ${index} needs exactly one of path or glob`);
    }
    if (typeof entry.reason !== 'string' || entry.reason.trim() === '') {
      throw new BoundaryError('allow-invalid', `allow entry ${index} needs a non-empty reason`);
    }
    return { pattern: hasPath ? entry.path : entry.glob };
  });
}

/** A path excepted from copy detection: `LICENSE*`, or an allow entry this tool's tree carries. */
function isExcepted(relPath, allow) {
  if (path.basename(relPath).toUpperCase().startsWith('LICENSE')) return true;
  return allow.some((entry) => allowMatches(entry.pattern, relPath));
}

/** A package.json's plugin id: `memda.id`, else the package `name` (the pluginIdOf rule). */
function pluginIdOf(pkg) {
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) return null;
  const memda = pkg.memda;
  if (memda && typeof memda === 'object' && !Array.isArray(memda)
    && typeof memda.id === 'string' && memda.id.trim() !== '') return memda.id;
  if (typeof pkg.name === 'string' && pkg.name.trim() !== '') return pkg.name;
  return null;
}

/** Every plugin id a repository's tracked `package.json` files declare, as a Map of id -> path. */
function trackedPluginIds(repo) {
  const ids = new Map();
  for (const line of runGit(repo, ['ls-files', '-s', '-z']).split('\0')) {
    if (!line) continue;
    const tab = line.indexOf('\t');
    if (tab === -1) continue;
    const [mode, sha, stage] = line.slice(0, tab).split(' ');
    if (stage !== '0' || mode === GITLINK_MODE) continue;
    const file = line.slice(tab + 1);
    if (path.basename(file) !== 'package.json') continue;
    let pkg;
    try {
      pkg = JSON.parse(readBlob(repo, sha));
    } catch (error) {
      if (error instanceof BoundaryError) throw error;
      pkg = null; // expected: a manifest that is not valid JSON declares no plugin id to compare
    }
    const id = pluginIdOf(pkg);
    if (id !== null && !ids.has(id)) ids.set(id, file);
  }
  return ids;
}

/** The data dir the workspace manifest is read from (--data-dir, then CTM_DATA_DIR, MEMDA_DATA_DIR). */
function resolveDataDir(explicit, env = process.env) {
  if (typeof explicit === 'string' && explicit.trim() !== '') return path.resolve(explicit);
  const override = env.CTM_DATA_DIR || env.MEMDA_DATA_DIR;
  if (typeof override === 'string' && override.trim() !== '') return path.resolve(override);
  return path.resolve(os.homedir(), '.memda', 'data');
}

/**
 * The workspace-manifest reader, required the way the routing modules are: it lives in
 * packages/shared and ships with the engine, but a tree that copies tools/ alone (the guard
 * fixtures under tests-integration) links none, so an unresolvable reader is a normal state, not a
 * crash. null when this tree carries no reader. A reader loaded by a computed path would be a
 * second, undeclared dynamic require (tools/dynamic-require-lint.js), which is why this is the only
 * lookup: a tree that does not link packages/shared cannot read a workspace manifest at all.
 */
function workspaceManifestModule() {
  try {
    return require('@memda/shared/workspace-manifest');
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    return null;
  }
}

// The two manifest file names, mirrored from packages/shared/workspace-manifest.js (SHARED_FILE /
// LOCAL_FILE) so a tree with no reader can still tell "no workspace here" (neither file -- clean,
// exit 0, the note) from "a workspace this tree cannot read" (a file, no reader -- unmeasured).
const MANIFEST_FILE_NAMES = ['fleet-sync.json', 'fleet-sync.local.json'];

function manifestFilePresent(dataDir) {
  return MANIFEST_FILE_NAMES.some((name) => fs.existsSync(path.join(dataDir, name)));
}

/** The workspace's other repositories (everything but the one that contains `repo`), or null. */
function otherRepos(workspace, repo) {
  const target = safeRealpath(repo);
  const current = workspace.repos.find((entry) => safeRealpath(entry.resolvedPath) === target) || null;
  const currentId = current === null ? path.basename(target) : current.id;
  const others = workspace.repos.filter((entry) => safeRealpath(entry.resolvedPath) !== target);
  return { current, currentId, others };
}

/** Refuse (exit 2) when any other listed repository cannot be read as a git repository. */
function requireReadableRepos(others) {
  const unreadable = others.filter((entry) => !isGitRepo(entry.resolvedPath)).map((entry) => entry.id);
  if (unreadable.length > 0) {
    throw new BoundaryError('workspace-repo-unreadable',
      `${unreadable.length} workspace repo(s) could not be read (${unreadable.join(', ')}); nothing was compared`);
  }
}

/** (ii) copy detection across the other repositories, in manifest order. */
function copyFindings(repo, changed, others, allow) {
  const candidates = changed.filter((entry) => !isExcepted(entry.path, allow));
  const findings = [];
  if (candidates.length === 0) return findings;
  const sizes = blobSizes(repo, [...new Set(candidates.map((entry) => entry.sha))]);
  for (const other of others) {
    const tracked = trackedBlobs(other.resolvedPath);
    for (const entry of candidates) {
      const otherPath = tracked.get(entry.sha);
      if (otherPath === undefined) continue;
      const size = sizes.get(entry.sha);
      if (entry.sha === EMPTY_BLOB_SHA || size === 0) continue;
      if (typeof size === 'number' && size < MIN_BLOB_BYTES) continue;
      findings.push({ kind: 'copy', path: entry.path, repo: other.id, otherPath });
    }
  }
  return findings;
}

/** (iii) foreign plugin id: an added package.json re-declaring an id another repo owns. */
function pluginFindings(repo, changed, others) {
  const manifests = changed.filter((entry) => path.basename(entry.path) === 'package.json');
  const findings = [];
  if (manifests.length === 0) return findings;
  const owners = new Map();
  for (const other of others) {
    for (const id of trackedPluginIds(other.resolvedPath).keys()) {
      if (!owners.has(id)) owners.set(id, other.id);
    }
  }
  if (owners.size === 0) return findings;
  for (const entry of manifests) {
    const raw = readBlob(repo, entry.sha);
    let pkg;
    try {
      pkg = JSON.parse(raw);
    } catch {
      pkg = null; // expected: a manifest that is not valid JSON declares no plugin id to compare
    }
    const id = pluginIdOf(pkg);
    if (id !== null && owners.has(id)) findings.push({ kind: 'plugin-id', path: entry.path, id, repo: owners.get(id) });
  }
  return findings;
}

function parseArgs(argv) {
  const out = { staged: false, range: null, repo: null, json: false, dataDir: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--staged') out.staged = true;
    else if (arg === '--json') out.json = true;
    else if (arg === '--repo') out.repo = argv[++index];
    else if (arg === '--data-dir') out.dataDir = argv[++index];
    else if (arg === '--range') out.range = argv[++index];
    else throw new BoundaryError('args-invalid', `unknown argument ${arg}`);
  }
  if (out.staged === (out.range !== null)) {
    throw new BoundaryError('args-invalid', `choose exactly one of --staged or --range <base>..<tip>\n${USAGE}`);
  }
  if (out.range !== null) {
    const parts = String(out.range).split('..');
    if (parts.length !== 2 || parts[0] === '' || parts[1] === '') {
      throw new BoundaryError('args-invalid', `--range needs <base>..<tip>\n${USAGE}`);
    }
    out.range = { base: parts[0], tip: parts[1] };
  }
  out.repo = path.resolve(typeof out.repo === 'string' && out.repo !== '' ? out.repo : process.cwd());
  return out;
}

/** The compare-and-report body: 0 clean, 1 finding, 2 unmeasured. */
function run(args, io) {
  if (!isGitRepo(args.repo)) {
    throw new BoundaryError('repo-not-git', `${path.basename(args.repo)} is not a git repository`);
  }
  const dataDir = resolveDataDir(args.dataDir);
  const manifest = workspaceManifestModule();
  if (manifest === null) {
    // No reader in this tree: no manifest file means no workspace to compare (exit 0, the note); a
    // manifest file means a requirement this tree cannot read (unmeasured, never a pass).
    if (!manifestFilePresent(dataDir)) return report(args, io, { findings: [], note: NO_OTHER_REPO_NOTE });
    throw new BoundaryError('workspace-manifest-missing',
      'the workspace manifest is present in the data directory, but packages/shared/workspace-manifest.js '
      + 'is not resolvable in this tree, so no other repository can be compared');
  }
  let workspace;
  try {
    workspace = manifest.readWorkspace({ dataDir, home: os.homedir() });
  } catch (error) {
    if (error instanceof BoundaryError) throw error;
    const named = error && error.file ? path.basename(error.file) : 'the workspace manifest';
    throw new BoundaryError('workspace-unreadable', `${named} could not be read (${(error && error.code) || 'invalid'})`);
  }
  if (!workspace.present) return report(args, io, { findings: [], note: NO_OTHER_REPO_NOTE });
  const { currentId, others } = otherRepos(workspace, args.repo);
  if (others.length === 0) return report(args, io, { findings: [], note: NO_OTHER_REPO_NOTE });
  requireReadableRepos(others);
  const changed = changedBlobs(args.repo, args);
  const allow = loadAllow(ALLOW_FILE);
  const findings = [
    ...copyFindings(args.repo, changed, others, allow),
    ...pluginFindings(args.repo, changed, others),
  ];
  return report(args, io, { findings, note: null, repoId: currentId });
}

/** Render and exit-code one result (value-free in both modes). */
function report(args, io, result) {
  if (args.json) {
    io.write(`${JSON.stringify({
      schema: 'repo-boundary/1',
      mode: args.staged ? 'staged' : 'range',
      repo: result.repoId,
      findings: result.findings,
      ...(result.note === null ? {} : { note: result.note }),
    })}\n`);
  } else {
    if (result.note !== null) io.write(`${result.note}\n`);
    for (const finding of result.findings) {
      io.write(finding.kind === 'copy'
        ? `${finding.path}: blob tracked in ${finding.repo} at ${finding.otherPath}\n`
        : `foreign plugin id ${finding.id} owned by ${finding.repo}\n`);
    }
  }
  return result.findings.length > 0 ? 1 : 0;
}

function main(argv, io = { write: (text) => process.stdout.write(text), error: (text) => process.stderr.write(text) }) {
  try {
    return run(parseArgs(argv), io);
  } catch (error) {
    if (error instanceof BoundaryError) {
      io.error(`[repo-boundary] unmeasured: ${error.message}\n`);
      return 2;
    }
    throw error;
  }
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = {
  main,
  parseArgs,
  changedBlobs,
  parseDiffRawZ,
  trackedBlobs,
  loadAllow,
  pluginIdOf,
  isExcepted,
  globToRegExp,
  resolveDataDir,
  BoundaryError,
};
