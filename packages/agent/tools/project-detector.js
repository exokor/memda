// packages/agent/tools/project-detector.js
// Project detection for coding agent context.
// Inspired by OpenCode's Project service and VCS detection
// (https://github.com/anomalyco/opencode, packages/opencode/src/project/project.ts,
//  packages/opencode/src/project/vcs.ts)
//
// Detects project type, language, framework, package manager, and VCS
// by scanning marker files from the working directory upward.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const CACHE_MAX_ENTRIES = 256;

/** @type {Map<string, {result: ProjectInfo, expiresAt: number}>} */
const _cache = new Map();
const _cacheMetrics = { hits: 0, misses: 0, evictions: 0 };

/**
 * @typedef {object} ProjectInfo
 * @property {string} type - project type: 'node'|'go'|'rust'|'python'|'unknown'
 * @property {string} root - project root directory
 * @property {'git'|null} vcs - version control system
 * @property {string|null} packageManager - 'npm'|'yarn'|'pnpm'|'bun'|'pip'|'poetry'|'cargo'|null
 * @property {string|null} language - primary language
 * @property {string|null} framework - detected framework (next, react, vue, etc.)
 */

/**
 * Marker files and what they indicate.
 * Checked in order — first match determines project type.
 * Inspired by OpenCode Project.fromDirectory() which searches up for .git,
 * then inspects the worktree.
 */
const MARKERS = [
  { file: 'package.json', type: 'node', language: 'javascript' },
  { file: 'go.mod', type: 'go', language: 'go', packageManager: 'go' },
  { file: 'Cargo.toml', type: 'rust', language: 'rust', packageManager: 'cargo' },
  { file: 'pyproject.toml', type: 'python', language: 'python' },
  { file: 'requirements.txt', type: 'python', language: 'python', packageManager: 'pip' },
  { file: 'setup.py', type: 'python', language: 'python', packageManager: 'pip' },
  { file: 'Gemfile', type: 'ruby', language: 'ruby', packageManager: 'bundler' },
  { file: 'build.gradle', type: 'java', language: 'java', packageManager: 'gradle' },
  { file: 'pom.xml', type: 'java', language: 'java', packageManager: 'maven' },
];

/**
 * Node.js package manager detection by lockfile.
 */
const NODE_LOCKFILES = {
  'pnpm-lock.yaml': 'pnpm',
  'yarn.lock': 'yarn',
  'bun.lockb': 'bun',
  'bun.lock': 'bun',
  'package-lock.json': 'npm',
};

/**
 * Framework detection from package.json dependencies.
 */
const FRAMEWORK_DEPS = {
  'next': 'next',
  'nuxt': 'nuxt',
  'gatsby': 'gatsby',
  '@remix-run/react': 'remix',
  'react': 'react',
  'vue': 'vue',
  'svelte': 'svelte',
  '@angular/core': 'angular',
  'express': 'express',
  'fastify': 'fastify',
  'hono': 'hono',
  'electron': 'electron',
};

/**
 * Python package manager / framework detection from pyproject.toml.
 */
const PYTHON_TOOLS = {
  'poetry': 'poetry',
  'pdm': 'pdm',
  'hatch': 'hatch',
};

/**
 * GIT_CEILING_DIRECTORIES (git(1) ENVIRONMENT): a colon-separated list of
 * absolute paths the upward search must never ascend INTO. As git behaves: with
 * the ceiling naming the repository
 * directory itself and the start dir one level below it, `git rev-parse
 * --show-toplevel` reports "not a git repository" -- a ceiling directory's own
 * `.git` is never looked at -- while a start dir that IS the ceiling still
 * reports its own repository, and a non-absolute entry (or one that is no
 * ancestor of the start dir) is ignored. Relative entries are ignored here too;
 * symlinks are not resolved, exactly as git compares them.
 *
 * @param {object} [env]
 * @returns {string[]} absolute ceiling directories, normalized
 */
function gitCeilingDirectories(env = process.env) {
  const raw = env && env.GIT_CEILING_DIRECTORIES;
  if (!raw) return [];
  return String(raw)
    .split(path.delimiter)
    .map((value) => value.trim())
    .filter((value) => value && path.isAbsolute(value))
    .map((value) => path.resolve(value));
}

/**
 * Is this `.git` entry really a repository? Same rule as git's own
 * is_git_directory()/gitfile resolution, so a stray EMPTY directory marker is
 * NOT one: a directory marker must hold a
 * HEAD file plus an objects or refs directory, and a file marker must be a
 * `gitdir: <path>` pointer at an existing directory (relative pointers resolve
 * against the marker's own directory). Anything else is ignored and the walk
 * continues upward, exactly as git ignores it.
 *
 * @param {string} markerPath - path of the `.git` entry
 * @returns {boolean}
 */
function isGitRepositoryMarker(markerPath) {
  let stat;
  try {
    stat = fs.lstatSync(markerPath);
  } catch { return false; } // expected: no marker at this level
  if (stat.isDirectory()) {
    if (!fs.existsSync(path.join(markerPath, 'HEAD'))) return false;
    return fs.existsSync(path.join(markerPath, 'objects')) || fs.existsSync(path.join(markerPath, 'refs'));
  }
  if (!stat.isFile()) return false;
  let content;
  try {
    content = fs.readFileSync(markerPath, 'utf8');
  } catch { return false; } // expected: an unreadable marker is not a repository
  const match = /^gitdir:\s*(\S.*)$/.exec(content.trim());
  if (!match) return false;
  try {
    return fs.statSync(path.resolve(path.dirname(markerPath), match[1].trim())).isDirectory();
  } catch { return false; } // expected: a pointer at a directory that does not exist grants nothing
}

/**
 * Search upward from startDir for a file or directory.
 * Similar to OpenCode's AppFileSystem.up().
 *
 * @param {string} startDir
 * @param {string} target - filename to look for
 * @param {object} [opts]
 * @param {string[]} [opts.ceilings] - directories the walk must not ascend into
 *   (default GIT_CEILING_DIRECTORIES); the start dir itself is always searched
 * @param {(candidate: string) => boolean} [opts.accept] - extra predicate a hit
 *   must satisfy (e.g. "this `.git` is a real repository")
 * @param {object} [opts.env] - environment the ceilings default is read from
 * @returns {string|null} directory containing the target, or null
 */
function findUp(startDir, target, opts = {}) {
  const ceilings = opts.ceilings || gitCeilingDirectories(opts.env);
  let dir = path.resolve(startDir);
  const root = path.parse(dir).root;
  let start = true;
  while (true) {
    // git never looks at a `.git` inside a ceiling directory or above it; a start
    // dir that is itself a ceiling is still searched (measured above).
    if (!start && ceilings.includes(dir)) return null;
    const candidate = path.join(dir, target);
    if (fs.existsSync(candidate) && (!opts.accept || opts.accept(candidate))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir || dir === root) return null;
    dir = parent;
    start = false;
  }
}

/**
 * Detect VCS — currently only git.
 * Inspired by OpenCode Project.fromDirectory() git detection.
 *
 * @param {string} dir
 * @returns {{ vcs: 'git'|null, root: string|null, branch: string|null }}
 */
function detectVcs(dir) {
  const gitDir = findUp(dir, '.git', { accept: isGitRepositoryMarker });
  if (!gitDir) return { vcs: null, root: null, branch: null };

  let branch = null;
  try {
    branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: gitDir, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() || null;
  } catch { /* expected: `git rev-parse --abbrev-ref HEAD` exits non-zero when git is not installed or the repo has no commits yet (unborn HEAD); the caller still gets vcs:'git' and root from the .git directory that findUp already located, with branch left null. */ }

  return { vcs: 'git', root: gitDir, branch };
}

/**
 * Detect Node.js framework from package.json.
 *
 * @param {string} projectRoot
 * @returns {{ framework: string|null, language: string, packageManager: string }}
 */
function detectNodeDetails(projectRoot) {
  let framework = null;
  let language = 'javascript';
  let packageManager = 'npm';

  // Lockfile-based package manager detection
  for (const [lockfile, pm] of Object.entries(NODE_LOCKFILES)) {
    if (fs.existsSync(path.join(projectRoot, lockfile))) {
      packageManager = pm;
      break;
    }
  }

  // TypeScript detection
  if (fs.existsSync(path.join(projectRoot, 'tsconfig.json'))) {
    language = 'typescript';
  }

  // Framework detection from package.json deps
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'));
    const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };
    // Check in order — more specific frameworks first
    for (const [dep, fw] of Object.entries(FRAMEWORK_DEPS)) {
      if (allDeps[dep]) {
        framework = fw;
        break;
      }
    }
  } catch { /* expected: readFileSync throws ENOENT when the project root has no package.json, and JSON.parse throws on a malformed one; either way no dependency-based framework can be inferred, so `framework` stays at the value detected from config files above. */ }

  return { framework, language, packageManager };
}

/**
 * Detect Python project details from pyproject.toml.
 *
 * @param {string} projectRoot
 * @returns {{ packageManager: string|null, framework: string|null }}
 */
function detectPythonDetails(projectRoot) {
  let packageManager = 'pip';
  let framework = null;

  try {
    const content = fs.readFileSync(path.join(projectRoot, 'pyproject.toml'), 'utf8');
    for (const [tool, pm] of Object.entries(PYTHON_TOOLS)) {
      if (content.includes(`[tool.${tool}]`)) {
        packageManager = pm;
        break;
      }
    }
    // Basic framework detection
    if (content.includes('django')) framework = 'django';
    else if (content.includes('fastapi')) framework = 'fastapi';
    else if (content.includes('flask')) framework = 'flask';
  } catch { /* expected: readFileSync throws ENOENT for a Python project that uses only requirements.txt/setup.py; the caller then gets the documented defaults packageManager:'pip' and framework:null. */ }

  return { packageManager, framework };
}

/**
 * Detect project information from a working directory.
 * Searches upward for marker files and extracts metadata.
 *
 * Inspired by OpenCode Project.fromDirectory() which resolves
 * project identity from .git + worktree, and Vcs service which
 * detects branch/default branch.
 *
 * @param {string} cwd - working directory to start detection from
 * @param {object} [opts]
 * @param {boolean} [opts.noCache] - skip cache
 * @returns {ProjectInfo}
 */
function detectProject(cwd, opts = {}) {
  const resolved = path.resolve(cwd);

  // Check cache
  if (!opts.noCache) {
    const cached = _cache.get(resolved);
    if (cached && cached.expiresAt > Date.now()) {
      _cacheMetrics.hits += 1;
      _cache.delete(resolved);
      _cache.set(resolved, cached);
      return cached.result;
    }
  }
  _cacheMetrics.misses += 1;

  // Detect VCS first (often the broadest indicator of project root)
  const vcsInfo = detectVcs(resolved);

  // Search for project type markers
  let projectType = 'unknown';
  let projectRoot = vcsInfo.root || resolved;
  let language = null;
  let packageManager = null;
  let framework = null;

  for (const marker of MARKERS) {
    const found = findUp(resolved, marker.file);
    if (found) {
      projectType = marker.type;
      projectRoot = found;
      language = marker.language || null;
      packageManager = marker.packageManager || null;
      break;
    }
  }

  // Type-specific detail detection
  if (projectType === 'node') {
    const details = detectNodeDetails(projectRoot);
    framework = details.framework;
    language = details.language;
    packageManager = details.packageManager;
  } else if (projectType === 'python') {
    const details = detectPythonDetails(projectRoot);
    if (details.packageManager) packageManager = details.packageManager;
    if (details.framework) framework = details.framework;
  }

  /** @type {ProjectInfo} */
  const result = {
    type: projectType,
    root: projectRoot,
    vcs: vcsInfo.vcs,
    packageManager,
    language,
    framework,
  };

  // Cache result
  _cache.set(resolved, { result, expiresAt: Date.now() + CACHE_TTL_MS });
  while (_cache.size > CACHE_MAX_ENTRIES) {
    _cache.delete(_cache.keys().next().value);
    _cacheMetrics.evictions += 1;
  }

  return result;
}

/**
 * Clear the detection cache (useful for testing or after project changes).
 */
function clearCache() {
  _cache.clear();
}

/**
 * Get cache size (for testing).
 * @returns {number}
 */
function cacheSize() {
  return _cache.size;
}

require('../lib/memory-inventory').registerCache('tools.project-detector', {
  owner: 'tools/project-detector',
  maxBytes: CACHE_MAX_ENTRIES * 4096,
  pressurePolicy: 'clear',
  getStats: () => ({
    entries: _cache.size,
    currentBytes: require('../lib/memory-inventory').estimateBytes(_cache),
    ..._cacheMetrics,
  }),
  clear: clearCache,
});

module.exports = {
  detectProject,
  clearCache,
  cacheSize,
  // Exported for testing
  findUp,
  isGitRepositoryMarker,
  gitCeilingDirectories,
  detectVcs,
  detectNodeDetails,
  detectPythonDetails,
  MARKERS,
  CACHE_TTL_MS,
};
