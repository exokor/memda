'use strict';

// One repo/source root for every `.env` reader and writer.
//
// The one `.env` lives at the ROOT of the source/runtime tree, and every caller
// used to compute that root with its own hand-counted `path.resolve(__dirname,
// '..', …)` depth. The OSS export moves
// `packages/ctm/` down a level (`packages/ctm/`) and adds
// `packages/shared/`, so those depths stop agreeing and `.env` ends up read and
// written at three different paths. This module locates the root by
// MARKER instead, so a caller's own depth never matters.
//
// The marker is the root `package.json`'s own `memdaRuntime` object property —
// the same record tools/check-node-abi.js and lib/node-pin-guard.js already read
// and validate (`{schemaVersion, role}` for a source tree, `{schemaVersion,
// role:'public', policySha256}` for an installed one). The export renames the
// key to `memdaRuntime` along with the rest of the Memda → Memda text, so the
// exported tree keeps carrying exactly this marker under its renamed key.
//
// Every runtime layout that reads `.env` was checked to have this manifest at
// the root its `.env` sits in:
//   * the tools checkout — `<repo>/package.json` (role 'source');
//   * a create-memda install — `<install>/current|previous|releases/<slot>|.staging/<stage>/package.json`.
//     packages/installer/lib/build-surface.js's RELEASE_SURFACE declares `package.json`
//     as a root file, and its public manifest projection writes the `memdaRuntime`
//     role into that ROOT manifest only (MANAGED_APPS[0].publicRole).
//
// Dependency-free (node: builtins only) — server.js requires it before dotenv.
// Memoized per fromDir.
//
// ── the bin directory (one resolver for every `tools/<script>.js` spawn/parse site) ──
//
// `tools/` is where the repo keeps its own entry scripts, and call sites spell it as the
// literal `path.join(root, 'bin', '<name>.js')`. The OSS export
// the export RENAMES that directory to `tools/` (and `packages/ctm/` to
// `packages/ctm/`), so every such literal spawns or parses a file that is not in the
// exported build — the exact shape that failed the destination CI (the test's own
// expectation got path-mapped by the transform; the product literal did not).
//
// The fix is a PROBE, not a mapped constant: `bounded.js` ships in BOTH layouts, so its
// presence is what tells us which directory this tree really uses. Spelling `'bin'` here
// and letting the export rewrite it would put a layout decision in the transform and in
// the brand registry, i.e. the export would have to know this module's business. As a
// probe it rewrites no literal and maps no layout: a caller only ever asks for a script
// NAME. Memoized per root.
//
// `resolveBinDir(fromDir, { root })` takes an explicit root (a caller that already knows
// it, e.g. a monitor's own `repoRoot` parameter, resolves against that root with the same
// candidate probe); without it the marker walk above decides. `resolveRepoRootByBinDir(fromDir)`
// is for the caller that knows NEITHER: same probe, walked upwards (see its own comment).
//
// ── core-root mode (a caller's own tree has no marker and no complete bin dir) ──
//
// A caller's own tree may run tools-authored tests in a checkout that carries neither the runtime marker
// nor a complete bin dir (its own `tools/` holds only a partial `tools/audit/**` subset) — the full tree
// (CTM, the agent, `packages/shared/`, the bin dir with `bounded.js`) lives in a separate core checkout
// named by `MEMDA_CORE_DIR`. When that variable names a directory that itself carries the
// runtime marker, every resolver below falls back to it instead of throwing — but ONLY as a last
// resort: a caller that wants a script from its OWN partial `tools/audit/**` still gets its own file
// (binScript below checks the own tree's file first), and a caller that only wants the own bin
// DIRECTORY's existing (even incomplete) name or path (resolveBinDir/binDirName, which have no
// filename to check) gets its OWN directory rather than a redirect to core, because the sub-paths
// such a caller joins afterward (e.g. `tools/audit/public-repo`) exist only under the own tree's
// naming, never under core's. Neither existing layout (a tools checkout with the marker, an
// installed release) ever reaches this fallback: it only triggers once the normal walk/probe has
// already failed, so both keep their exact current behaviour when `MEMDA_CORE_DIR` is unset.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The old tools-layout directory names (the agent project and the installer project) live in the one
// legacy module, packages/installer/lib/legacy-names.js, which reads them at run time from a private
// data file OUTSIDE this tree. A guarded probe keeps this module working where the installer package is
// not linked (an exported or payload copy, exactly the case packages/shared/session-id.js documents):
// the EMPTY shape below stands in, built here WITHOUT any brand letters, so every legacy name is simply
// absent and no legacy value is recognised. It is exported for the other shared readers that must fall
// back the same way (session-id.js, transcript-record-type.js).
function loadLegacyNames() {
  try {
    return require('create-memda/lib/legacy-names.js');
  } catch (error) {
    // HANDLE: no installer package in this layout -- the empty shape below stands in.
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    return null;
  }
}
const LEGACY_NAMES = loadLegacyNames();

// The EMPTY legacy shape: every name null, every list/object empty and frozen, every regex source the
// never-matching `(?!)`. Nothing here carries a brand letter — a reader that needs an absent value
// treats its absence as "no legacy value" (a legacy prefix check is simply false).
const EMPTY_LEGACY = Object.freeze({
  available: false,
  loadError: null,
  SPELLINGS: Object.freeze([]),
  OTHER_FAMILY_SPELLINGS: Object.freeze([]),
  BARE_WORD: null,
  RETIRED_ENV_NAMES: Object.freeze({}),
  MCP_TOOL_NAMES: Object.freeze([]),
  RELAY_ORIGINS: Object.freeze([]),
  TOOLS_LAYOUT: Object.freeze({}),
  IDENTITY_PREFIX: null,
  TRANSCRIPT_PART_TYPE: null,
  TRANSCRIPT_PROVIDER: null,
  DEV_SESSION_ID_SOURCE: '(?!)',
  REPO_NAME_SOURCE: '(?!)',
  KEEP_SPAN_SOURCES: Object.freeze([]),
  envName: () => null,
  toolName: () => null,
  legacy: Object.freeze({}),
});

const LEGACY_VALUES = LEGACY_NAMES || EMPTY_LEGACY;

const OLD_AGENT_DIR_NAME = (LEGACY_VALUES.TOOLS_LAYOUT && LEGACY_VALUES.TOOLS_LAYOUT.agentDir) || null;
const OLD_INSTALLER_DIR_NAME = (LEGACY_VALUES.TOOLS_LAYOUT && LEGACY_VALUES.TOOLS_LAYOUT.installerDir) || null;

// The private legacy brand data file: the contract tag and the env override come from the module above
// (legacy-names.js exports both), with a literal fallback for a layout where the installer package is not
// linked. The default location mirrors legacy-names.js's own DEFAULT_BRAND_FILE, which is NOT exported,
// so the one path is repeated here. Read-only: nothing here writes the file.
const LEGACY_BRAND_FILE_ENV_VAR = (LEGACY_NAMES && LEGACY_NAMES.BRAND_FILE_ENV_VAR) || 'MEMDA_LEGACY_BRAND_FILE';
const LEGACY_BRAND_CONTRACT = (LEGACY_NAMES && LEGACY_NAMES.CONTRACT) || 'memda-legacy-brand/1';
const LEGACY_BRAND_FILE_DEFAULT = path.join(os.homedir(), '.memda', 'overlays', 'personal', 'legacy-brand.json');

const CORE_DIR_ENV_VAR = 'MEMDA_CORE_DIR';

const MARKER_KEY = 'memdaRuntime';
const MANIFEST_NAME = 'package.json';
// The repository boundary: a directory in a clone, a FILE in a linked worktree (`git worktree add`).
// Only `existsSync` is asked of it — the walk needs the boundary, never the gitdir it points at.
const GIT_MARKER_NAME = '.git';
// Order matters: the tools checkout is the source of truth, and `tools/` wins when both exist.
const BIN_DIR_CANDIDATES = Object.freeze(['bin', 'tools']);
// The probe file: present in both source layouts (a new top-level `tools/` entry script would have to
// arrive with it to keep this honest).
const BIN_PROBE_SCRIPT = 'bounded.js';
// Every file that proves a directory is THE bin dir, in probe order. The npm package (create-memda's
// public release surface) ships a runtime subset of tools/ that has no bounded.js, so the probe must also
// accept a file that every layout ships: node-bin.sh is in the tools checkout, the OSS export and the
// installed release (packages/installer/lib/build-surface.js rootRuntimeFiles). Without it an installed
// release could not resolve its own bin dir and CTM refused to start (BIN_DIR_NOT_FOUND, 0.10.5 smoke).
const BIN_PROBE_SCRIPTS = Object.freeze([BIN_PROBE_SCRIPT, 'node-bin.sh']);
const carriesBinProbe = (dir) => BIN_PROBE_SCRIPTS.some((name) => fs.existsSync(path.join(dir, name)));

const _cache = new Map();
const _binCache = new Map();
const _rootByBinCache = new Map();
// Keyed by the raw env value (so a test that sets/unsets MEMDA_CORE_DIR between cases, each against
// its own fixture dir, never serves another case's answer).
const _coreDirCache = new Map();

// `MEMDA_CORE_DIR`, resolved and validated (it must itself carry the runtime marker — a caller
// passing a stray or unrelated path gets treated as "no core dir" rather than a silently wrong
// root), or null when unset/invalid. Every fallback below is gated behind this being non-null, so
// a tree that never sets it keeps today's exact throw behaviour.
function _resolveCoreDir() {
  const raw = process.env[CORE_DIR_ENV_VAR];
  const key = raw === undefined ? '' : raw;
  const memo = _coreDirCache.get(key);
  if (memo !== undefined) return memo;
  let resolved = null;
  if (raw) {
    const dir = path.resolve(raw);
    if (_carriesRuntimeMarker(dir)) resolved = dir;
  }
  _coreDirCache.set(key, resolved);
  return resolved;
}

// True when `dir/package.json` parses to an object carrying its OWN `memdaRuntime`
// object property. A missing/unreadable/unparseable manifest is "keep walking",
// never an error: only reaching the filesystem root without a match is.
function _carriesRuntimeMarker(dir) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST_NAME), 'utf8'));
  } catch {
    return false; // expected: no package.json here, unreadable, or invalid JSON — keep walking up
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  if (!Object.prototype.hasOwnProperty.call(parsed, MARKER_KEY)) return false;
  const marker = parsed[MARKER_KEY];
  return marker !== null && typeof marker === 'object' && !Array.isArray(marker);
}

// Walk up from fromDir; the first directory whose package.json carries the marker
// is the root. Throws when the filesystem root is reached with no match — UNLESS core-root mode
// is active (see the header), in which case the walk falls back to the caller's OWN checkout
// instead of throwing: the INNERMOST ancestor that is a repository boundary (`.git` present — a
// directory in a clone, a file in a linked worktree) AND carries a package.json. Falling back to the
// own checkout, not the topmost package.json above fromDir, is what makes a nested worktree
// (`<outer>/.claude/worktrees/<name>/…`, where the OUTER checkout also carries a manifest) resolve to
// the worktree it is actually running in rather than to whatever tree happens to contain it. Only
// when no ancestor is a repository boundary at all (an installed/payload tree) does the topmost
// manifest dir stand in, which keeps that case's answer exactly as it was.
function resolveRepoRoot(fromDir) {
  const start = path.resolve(fromDir);
  const memo = _cache.get(start);
  if (memo !== undefined) return memo;
  let dir = start;
  let topmostManifestDir = null;
  let ownCheckoutDir = null;
  for (;;) {
    if (_carriesRuntimeMarker(dir)) {
      _cache.set(start, dir);
      return dir;
    }
    if (fs.existsSync(path.join(dir, MANIFEST_NAME))) {
      topmostManifestDir = dir;
      // The walk reaches the caller's own tree before anything above it, so the FIRST boundary hit is
      // this tree's root; a later (outer) `.git` must never replace it.
      if (ownCheckoutDir === null && fs.existsSync(path.join(dir, GIT_MARKER_NAME))) ownCheckoutDir = dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      const fallback = ownCheckoutDir !== null ? ownCheckoutDir : topmostManifestDir;
      if (fallback !== null && _resolveCoreDir() !== null) {
        _cache.set(start, fallback);
        return fallback;
      }
      throw new Error(`REPO_ROOT_NOT_FOUND: ${start}`);
    }
    dir = parent;
  }
}

// The directory holding this tree's own entry scripts: the first of BIN_DIR_CANDIDATES that
// carries the probe script, relative to the repo root (see the header). Throws, naming the root
// and every candidate it tried, when neither layout is present — a caller that got here really
// does need a file that does not exist.
function resolveBinDir(fromDir, { root } = {}) {
  const rootDir = root === undefined || root === null ? resolveRepoRoot(fromDir) : path.resolve(root);
  const memo = _binCache.get(rootDir);
  if (memo !== undefined) return memo;
  const tried = BIN_DIR_CANDIDATES.map((candidate) => path.join(rootDir, candidate));
  for (const dir of tried) {
    if (carriesBinProbe(dir)) {
      _binCache.set(rootDir, dir);
      return dir;
    }
  }
  // Core-root mode (see the header): rootDir may be the OWN tree's root reached via
  // resolveRepoRoot's own-manifest fallback rather than a probe-carrying one. Prefer the own
  // candidate directory that already EXISTS (even incomplete — private's own `tools/` holds only
  // `tools/audit/**`) over redirecting to core: a no-filename caller (resolveBinDir/binDirName
  // callers) joins sub-paths that exist only under the own tree's naming (tools/audit/public-repo,
  // the literal 'bin' a private-owned script hardcodes), never under core's. Only redirect to core
  // when the own tree has NEITHER candidate directory at all.
  const core = _resolveCoreDir();
  if (core !== null) {
    const ownExisting = tried.find((dir) => {
      try {
        return fs.statSync(dir).isDirectory();
      } catch {
        return false; // expected: candidate does not exist here
      }
    });
    if (ownExisting !== undefined) {
      _binCache.set(rootDir, ownExisting);
      return ownExisting;
    }
    if (rootDir !== core) {
      const coreBinDir = resolveBinDir(fromDir, { root: core });
      _binCache.set(rootDir, coreBinDir);
      return coreBinDir;
    }
  }
  throw new Error(`BIN_DIR_NOT_FOUND: ${rootDir} (no ${BIN_PROBE_SCRIPTS.join(' or ')} in ${tried.join(', ')})`);
}

// `<bin dir>/<name>` — the one way to name an entry script. Pass `{ root }` when the caller
// already knows the root it means (see resolveBinDir).
//
// Core-root mode (see the header): resolveBinDir's own answer can be the own tree's lenient,
// INCOMPLETE bin dir (e.g. private's `tools/`, which holds only `tools/audit/**`) rather than a
// directory that actually carries `name`. A directory-level fallback cannot tell "redirect to
// core" from "return the own incomplete dir" for a SPECIFIC missing script — only a per-file check
// can — so this checks the exact file: the own tree's answer first (a caller naming its own
// `tools/audit/**` script must still get its own file), then the core tree's matching directory,
// and only once both are checked does it fall back to the plain join every existing caller already
// got (so a tree with core-root mode off, or where the file is in neither tree, is unchanged).
function binScript(name, fromDir, options) {
  const dir = resolveBinDir(fromDir, options);
  const ownPath = path.join(dir, name);
  if (fs.existsSync(ownPath)) return ownPath;
  const core = _resolveCoreDir();
  if (core !== null) {
    for (const candidate of BIN_DIR_CANDIDATES) {
      const coreCandidate = path.join(core, candidate, name);
      if (fs.existsSync(coreCandidate)) return coreCandidate;
    }
  }
  return ownPath;
}

// ── the repo-root script directory (a second renamed directory, folded into the bin dir) ──
//
// `tools/` is a repo-root directory this tree keeps separate from `tools/` (one-off migration and
// maintenance scripts, not entry points), but the export folds BOTH into the same destination
// directory (the export routing registry and project-dir-token rules: "`tools/` and
// `tools/` both map to `tools/`"). A literal `'scripts'` segment on a repo-root base therefore
// fails the destination the same way a literal `'bin'` segment would (tools/repo-root-join-lint.js).
// `resolveScriptsDir` returns this tree's own `tools/` directory when it exists, and otherwise
// falls back to `resolveBinDir`'s answer — the merged destination `tools/`, where an export that
// dropped the separate `tools/` directory now keeps the file.
const SCRIPTS_DIR_NAME = 'scripts';

function resolveScriptsDir(fromDir, { root } = {}) {
  const rootDir = root === undefined || root === null ? resolveRepoRoot(fromDir) : path.resolve(root);
  const candidate = path.join(rootDir, SCRIPTS_DIR_NAME);
  if (fs.existsSync(candidate)) return candidate;
  return resolveBinDir(fromDir, { root: rootDir });
}

// `<scripts dir>/<name>` — the one way to name a repo-root script (see resolveScriptsDir).
function scriptFile(name, fromDir, options) {
  return path.join(resolveScriptsDir(fromDir, options), name);
}

// ── the repository root by the bin-dir PROBE (a caller that does not know its own depth) ──
//
// `resolveRepoRoot` above answers "where is the tree whose manifest carries the runtime key", which is
// the right question for `.env`. A caller can also need the ROOT ITSELF from a directory whose depth
// differs between layouts and which does not carry that key at all — `packages/agent/lib` in tools,
// `packages/agent/lib` in the OSS export — and it cannot count `..`s, for the reason this module
// exists. It can look for the tree's OWN bin directory instead: walk up until a directory carries
// `<dir>/bin/<BIN_PROBE_SCRIPT>` or `<dir>/tools/<BIN_PROBE_SCRIPT>` — the same candidate PROBE
// resolveBinDir uses — and THAT directory is the root. The answer is the same in both layouts
// (`<repo>` either way) because the bin dir is exactly what moves: `<repo>/bin` becomes
// `<repo>/tools` while the package it is reached from drops from `<repo>/memda/lib` to
// `<repo>/packages/agent/lib`. Throws when the filesystem root is reached with no match: a shipped
// install carries no bin dir, and its caller's "there is no repository here" is a clean skip.
// Memoized per fromDir.
function resolveRepoRootByBinDir(fromDir) {
  const start = path.resolve(fromDir);
  const memo = _rootByBinCache.get(start);
  if (memo !== undefined) return memo;
  let dir = start;
  for (;;) {
    for (const candidate of BIN_DIR_CANDIDATES) {
      if (carriesBinProbe(path.join(dir, candidate))) {
        _rootByBinCache.set(start, dir);
        return dir;
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new Error(`REPO_ROOT_BIN_DIR_NOT_FOUND: ${start} (no ${BIN_DIR_CANDIDATES.join(' or ')}/{${BIN_PROBE_SCRIPTS.join(',')}} in it or above it)`);
    }
    dir = parent;
  }
}

// The bin directory's NAME in this tree ('bin' in tools, 'tools' in the export). A test fixture that
// models the repository in a temp dir lays out `<fixture>/<binDirName()>/...`, so the scripts it
// copies find their siblings where the copied code (path-mapped by the export) looks for them. The
// fixture root itself has no bin dir yet, so the name comes from THIS tree's resolver, never from a
// probe of the fixture.
function binDirName(fromDir, options) {
  return path.basename(resolveBinDir(fromDir, options));
}

// ── a PROJECT's own script directory (narrower than resolveBinDir above) ──
//
// resolveBinDir/binDirName answer the REPO ROOT's script directory, which the export RENAMES
// (`tools/` -> `tools/`). A project keeps its OWN script directory, and the export does NOT rename it:
// the export routing registry's pathMap is a first-match PREFIX rewrite, so its `['tools/', 'tools/']`
// pair matches only a path whose FIRST segment is `tools/` -- a repo-root path. `<project>/bin/x.js` is
// matched by the project pair (`packages/ctm/` -> `packages/ctm/`) and its `tools/` segment is
// carried through untouched: the export really carries the CTM CLI at `packages/ctm/bin/land.js`, and
// never at `packages/ctm/tools/land.js`. A caller naming a file in its OWN project's script directory
// must therefore probe the PROJECT, never the repo root -- `binDirName(<project>/lib/x, { root })`
// answers `tools` in the export and names a file that tree does not carry (the CTM admission dry run's
// `packages/ctm/tools/land.js`).
//
// Same PROBE shape as resolveBinDir: the candidates are BIN_DIR_CANDIDATES and the evidence is the
// directory itself (a project's script directory carries none of the ROOT probe scripts, so it cannot
// be probed by filename). Throws, naming the project and every candidate, when neither is present.
// Memoized per project dir.
const _projectBinCache = new Map();

function projectBinDir(projectDir) {
  const dir = path.resolve(projectDir);
  const memo = _projectBinCache.get(dir);
  if (memo !== undefined) return memo;
  const tried = BIN_DIR_CANDIDATES.map((candidate) => path.join(dir, candidate));
  for (const candidate of tried) {
    try {
      if (fs.statSync(candidate).isDirectory()) {
        _projectBinCache.set(dir, candidate);
        return candidate;
      }
    } catch {
      /* expected: this candidate is not present in the project dir — try the next */
    }
  }
  throw new Error(`PROJECT_BIN_DIR_NOT_FOUND: ${dir} (no ${BIN_DIR_CANDIDATES.join(' or ')} directory in it)`);
}

// The project script directory's NAME — `bin` in both layouts (see projectBinDir).
function projectBinDirName(projectDir) {
  return path.basename(projectBinDir(projectDir));
}

// ── the agent project directory (the other directory the export moves) ──
//
// The agent project sits at `<repo>/<old agent dir>` in the tools checkout and at `<repo>/packages/agent`
// in the OSS export, so a literal join names a directory one tree lacks (tools/repo-root-join-lint.js).
// Same PROBE shape as resolveBinDir: the first candidate that carries a package manifest wins, and
// the tools spelling wins when both exist — the OSS export's brand rename respells the agent
// DIRECTORY (`<old agent dir>/` -> `packages/agent/`), so the tools spelling must stay FIRST here or a
// run that names a path inside the tools checkout (the landing verifier) resolves the agent directory
// to a name neither tree carries. Shipped code that only needs the directory's repo-relative NAME (the
// landing train's runner labels) asks here instead of requiring the layout table
// (tools/lib-repo-layout.js), which the create-memda payload does not carry. Throws, naming the root
// and every candidate, when neither is present. Memoized per root. The old agent dir name comes from
// the one legacy module (legacy-names.js), never a literal.
// The old agent directory name leads only when a legacy brand is configured; with none, the export's
// own name is the sole candidate (an absent legacy name must never become a path segment).
const AGENT_DIR_CANDIDATES = Object.freeze(
  OLD_AGENT_DIR_NAME ? [OLD_AGENT_DIR_NAME, 'packages/agent'] : ['packages/agent'],
);
const _agentCache = new Map();

function resolveAgentDir(fromDir, { root } = {}) {
  const rootDir = root === undefined || root === null ? resolveRepoRoot(fromDir) : path.resolve(root);
  const memo = _agentCache.get(rootDir);
  if (memo !== undefined) return memo;
  const tried = AGENT_DIR_CANDIDATES.map((candidate) => path.join(rootDir, candidate));
  for (const dir of tried) {
    if (fs.existsSync(path.join(dir, MANIFEST_NAME))) {
      _agentCache.set(rootDir, dir);
      return dir;
    }
  }
  throw new Error(`AGENT_DIR_NOT_FOUND: ${rootDir} (no ${MANIFEST_NAME} in ${tried.join(', ')})`);
}

// ── the CTM project directory (the other directory the export moves) ──
//
// The CTM project sits at one directory name in the tools checkout and at `<repo>/packages/ctm`
// in the OSS export — exactly the shape `resolveAgentDir` above answers for the agent. A caller that
// names a path INSIDE a repository it did not load its own code from (the landing verifier verifies the
// tools checkout while its code runs from the export) must resolve the directory against THAT repository,
// never against its own `__dirname` walk. Same PROBE shape as `resolveAgentDir`: the first candidate that
// carries a package manifest wins, and the tools spelling wins when both exist. Throws, naming the root
// and every candidate, when neither is present. Memoized per root.
// The tools-layout CTM directory name is PRIVATE DATA (the former brand), never a literal in this
// public tree: it is read at run time from the same private brand file the loader above uses, as an
// OPTIONAL `ctmDir` field (a single path segment). A public user has no such file, so the field is
// normally absent and `packages/ctm` is the sole candidate. Absent/unreadable/not-JSON/wrong-contract
// or a value that is not a single path segment -> ignored (fail soft), never a throw: the CTM and
// Memda servers require this module.
function readLegacyCtmDirName() {
  const file = process.env[LEGACY_BRAND_FILE_ENV_VAR]
    ? String(process.env[LEGACY_BRAND_FILE_ENV_VAR])
    : LEGACY_BRAND_FILE_DEFAULT;
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null; // expected: no private brand file on a public machine, or it is unreadable — no legacy name
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null; // expected: the file is not valid JSON — no legacy name
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (parsed.contract !== LEGACY_BRAND_CONTRACT) return null;
  const name = parsed.ctmDir;
  // A single path segment: a non-empty string with neither separator flavour, no NUL, and not the
  // `.`/`..` pseudo-segments. A value that names a nested or escaping path is rejected rather than
  // silently joined, so a malformed field can never widen the probe outside the root.
  if (typeof name !== 'string' || name.length === 0 || name === '.' || name === '..') return null;
  if (name.includes('/') || name.includes('\\') || name.includes('\0')) return null;
  return name;
}
const LEGACY_CTM_DIR_NAME = readLegacyCtmDirName();
// The tools spelling leads only when it is configured; with none, the export's own name is the sole
// candidate, so an absent legacy name never becomes a path segment. Order keeps "tools spelling wins
// when both exist".
const CTM_DIR_CANDIDATES = Object.freeze(
  LEGACY_CTM_DIR_NAME ? [LEGACY_CTM_DIR_NAME, 'packages/ctm'] : ['packages/ctm'],
);
const _ctmCache = new Map();

function resolveCtmDir(fromDir, { root } = {}) {
  const rootDir = root === undefined || root === null ? resolveRepoRoot(fromDir) : path.resolve(root);
  const memo = _ctmCache.get(rootDir);
  if (memo !== undefined) return memo;
  const tried = CTM_DIR_CANDIDATES.map((candidate) => path.join(rootDir, candidate));
  for (const dir of tried) {
    if (fs.existsSync(path.join(dir, MANIFEST_NAME))) {
      _ctmCache.set(rootDir, dir);
      return dir;
    }
  }
  throw new Error(`CTM_DIR_NOT_FOUND: ${rootDir} (no ${MANIFEST_NAME} in ${tried.join(', ')})`);
}

// ── the layout-renamed LAUNCHER directories (the third renamed set) ──
//
// The gate's plain-node launcher `cd`s into a project directory the PHASE names (the old installer
// project dir, shared, ctm-relay, installer, plugins/relay), and the OSS export RENAMES most of them
// (the export routing registry's pathMap: the old installer dir/ and installer/ -> packages/installer/,
// shared/ -> packages/shared/). ctm-relay/ and plugins/relay/ are carried by neither destination, so
// they keep the tools spelling. A caller that reads the gate log for a repository it did NOT load its
// own code from (the landing verifier verifies the tools checkout while its code runs from the export)
// must probe THAT repository for the directory, exactly as resolveCtmDir/resolveAgentDir probe the two
// project directories. Same PROBE shape: the first candidate that EXISTS as a directory wins, and the
// tools spelling wins when both do. The old installer dir name is a KEY here (callers name it), so it
// is a computed key from the one legacy module (legacy-names.js), never a literal.
//
// Unlike the project-dir resolvers this NEVER throws: a launcher directory the tree does not carry is a
// row the caller's own table already tolerates (the pre-root code kept the tools spelling regardless),
// so an absent candidate falls back to the FIRST candidate (the tools spelling) rather than failing the
// whole parse. Memoized per (root, name).
const LAYOUT_DIR_CANDIDATES = Object.freeze({
  // The old installer directory name is a KEY only when a legacy brand is configured; with none, the
  // export's own `installer` row below is the one a caller names.
  ...(OLD_INSTALLER_DIR_NAME ? { [OLD_INSTALLER_DIR_NAME]: Object.freeze([OLD_INSTALLER_DIR_NAME, 'packages/installer']) } : {}),
  shared: Object.freeze(['shared', 'packages/shared']),
  'ctm-relay': Object.freeze(['ctm-relay']),
  installer: Object.freeze(['installer', 'packages/installer']),
  'plugins/relay': Object.freeze(['plugins/relay']),
});
const _layoutDirCache = new Map();

function resolveLayoutDir(name, fromDir, { root } = {}) {
  const candidates = LAYOUT_DIR_CANDIDATES[name];
  if (!candidates) throw new Error(`LAYOUT_DIR_UNKNOWN: ${name}`);
  const rootDir = root === undefined || root === null ? resolveRepoRoot(fromDir) : path.resolve(root);
  const key = `${rootDir}\u0000${name}`;
  const memo = _layoutDirCache.get(key);
  if (memo !== undefined) return memo;
  const tried = candidates.map((candidate) => path.join(rootDir, candidate));
  for (const dir of tried) {
    try {
      if (fs.statSync(dir).isDirectory()) {
        _layoutDirCache.set(key, dir);
        return dir;
      }
    } catch {
      /* expected: this candidate is not present under this root — try the next */
    }
  }
  // No candidate exists: keep the tools spelling, exactly as the pre-root tables did.
  const fallback = path.join(rootDir, candidates[0]);
  _layoutDirCache.set(key, fallback);
  return fallback;
}

module.exports = { resolveRepoRoot, resolveRepoRootByBinDir, resolveBinDir, binScript, binDirName, projectBinDir, projectBinDirName, resolveScriptsDir, scriptFile, resolveAgentDir, resolveCtmDir, resolveLayoutDir, BIN_DIR_CANDIDATES, BIN_PROBE_SCRIPT, BIN_PROBE_SCRIPTS, AGENT_DIR_CANDIDATES, CTM_DIR_CANDIDATES, LAYOUT_DIR_CANDIDATES, SCRIPTS_DIR_NAME, CORE_DIR_ENV_VAR, EMPTY_LEGACY };
