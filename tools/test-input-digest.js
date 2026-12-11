#!/usr/bin/env node
'use strict';

// A test's input digest is the sha256 of a sorted
// manifest of everything that could make its outcome different: its own blob sha,
// the blob sha of every file in its transitive static closure (graph edges, which
// already include declared/resolves edges), immediate source-text reads of
// each executed closure member, the blob sha of every declared
// contract input that names it, the component's non-JS asset digest, and the
// toolchain line (node version/arch, the runner's own file shas, the file's tier
// and timeout, NODE_OPTIONS, and the 24 hermeticity key NAMES). Two runs with the
// same digest are provably running the same test against the same world.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { projectDirs } = require('./lib-repo-layout');

const REPO_ROOT = path.resolve(__dirname, '..');

// The lockfiles every file's digest carries, root first: the repo-root lockfile plus one per runtime
// project directory (tools/lib-repo-layout.js, the same table tools/test-plan.js reads). Derived, never
// spelled per package, so the export's own directory names produce the same three rows there.
const TREE_LOCKFILES = Object.freeze((() => {
  const dirs = projectDirs(REPO_ROOT);
  return ['package-lock.json',
    ...['ctm', 'memda'].map((id) => dirs[id]).filter(Boolean).map((dir) => `${dir}/package-lock.json`)];
})());

// This tree's bin-directory name ('bin' here, 'tools' in the OSS export): THIS file lives in it, so
// its own directory names it. No packages/shared/ require: a gate fixture copies tools/ alone (the nightly
// owned-worktree fixture, tests-integration/nightly-worktree-lifecycle.test.js) and every runner
// that loads this module must still start there.
const BIN_DIR = `${path.basename(__dirname)}/`;

// Component -> the project whose directory its non-JS assets live under. `browser` shares ctm's
// asset digest since it is the same tree (packages/ctm/tests/rendering/**).
const COMPONENT_PROJECTS = Object.freeze({
  'shared-storage': 'shared-storage',
  ctm: 'ctm',
  'memda': 'memda',
  'create-memda': 'create-memda',
  // A workspace only some trees carry: `componentRoots()` below finds no directory for it where it
  // is absent and then contributes no key, the same shape as any project this tree does not carry.
  'ctm-relay': 'ctm-relay',
  browser: 'ctm',
});

// Component root prefixes (posix, trailing slash) whose non-JS tracked files feed
// componentAssetDigest for that component -- mirrors tools/test-plan.js's PROJECTS roots closely
// enough for cache-eligibility purposes. Every directory is the layout TABLE's (./lib-repo-layout.js),
// never a literal: the export moves packages/ctm/ to packages/ctm/, packages/agent/ to packages/agent/
// and tools/ to tools/, and a project this tree does not carry contributes no key at all rather than
// a prefix naming a directory that is not there.
//
// The table is read for THIS module's tree (REPO_ROOT), once, never for the `rootDir` a caller
// digests: that argument can be any directory (a train worktree of the same layout, a fixture, or
// os.tmpdir() in tests-integration/test-result-cache.test.js), and classifying whatever happens to
// sit there made a component's prefixes depend on the machine. The constant these roots replace was
// a property of this tree too.
let _componentRoots = null;
function componentRoots() {
  if (_componentRoots) return _componentRoots;
  const dirs = projectDirs(REPO_ROOT);
  const roots = {
    // A root-level release directory these tests read lives outside every
    // component asset root, so it is added here: otherwise a change under it
    // would not change those tests' digests.
    root: [BIN_DIR, 'tests/', 'tests-integration/', 'release/'],
  };
  for (const [component, project] of Object.entries(COMPONENT_PROJECTS)) {
    if (dirs[project] !== undefined) roots[component] = [`${dirs[project]}/`];
  }
  _componentRoots = Object.freeze(roots);
  return _componentRoots;
}

function toPosix(p) {
  return String(p).split(path.sep).join('/');
}

// blobShaMap(rootDir) -> Map<relPath, sha> -- one `git ls-files -s -z` (index,
// covers every clean tracked file) plus `git status --porcelain -z` for
// modified/untracked paths, hashed with `git hash-object --stdin-paths` (never
// content-hashed twice: clean paths use the index sha verbatim). A deleted path
// is dropped from the map entirely (it no longer exists to be in any closure).
function blobShaMap(rootDir = REPO_ROOT) {
  const map = new Map();
  const ls = spawnSync('git', ['ls-files', '-s', '-z'], { cwd: rootDir, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (ls.error || ls.status !== 0) throw new Error(`git ls-files failed: ${ls.error?.message || ls.stderr || `exit ${ls.status}`}`);
  for (const entry of ls.stdout.split('\0')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t');
    if (tab === -1) continue;
    const meta = entry.slice(0, tab).split(' ').filter(Boolean);
    const sha = meta[1];
    const relPath = entry.slice(tab + 1);
    if (sha) map.set(relPath, sha);
  }

  // --untracked-files=all: without it, a NEW untracked directory collapses to
  // one line ending in "/" instead of one line per file inside it, which
  // `git hash-object --stdin-paths` then refuses ("Unable to hash <dir>/").
  const status = spawnSync('git', ['status', '--porcelain', '-z', '--untracked-files=all'], { cwd: rootDir, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (status.error || status.status !== 0) throw new Error(`git status failed: ${status.error?.message || status.stderr || `exit ${status.status}`}`);
  const parts = status.stdout.split('\0').filter((s) => s.length > 0);
  const dirtyPaths = [];
  for (let i = 0; i < parts.length; i += 1) {
    const entry = parts[i];
    const code = entry.slice(0, 2);
    const p = entry.slice(3);
    if (code.includes('R') || code.includes('C')) {
      // porcelain -z rename/copy: "XY <path>\0<origPath>\0" -- consume the orig
      // path (next part). Renames can be in the index OR the worktree column;
      // a copy retains its origin, while a rename removes that obsolete key.
      const original = parts[++i];
      if (code.includes('R')) map.delete(original);
    }
    if (code.includes('D')) { map.delete(p); continue; }
    // Never follow dirty symlinks or hash other nonregular paths. Drop any
    // stale index entry; stat errors (including a missing-path race) propagate.
    if (!fs.lstatSync(path.join(rootDir, p)).isFile()) { map.delete(p); continue; }
    dirtyPaths.push(p);
  }
  if (dirtyPaths.length) {
    const hash = spawnSync('git', ['hash-object', '--stdin-paths'], {
      cwd: rootDir, input: `${dirtyPaths.join('\n')}\n`, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024,
    });
    if (hash.error || hash.status !== 0) throw new Error(`git hash-object failed: ${hash.error?.message || hash.stderr || `exit ${hash.status}`}`);
    const shas = hash.stdout.split('\n').filter(Boolean);
    dirtyPaths.forEach((p, idx) => { if (shas[idx]) map.set(p, shas[idx]); });
  }
  return map;
}

// Marker carried by every map blobShaMapAt() returns: the immutable ref whose
// tree it is. Non-enumerable (invisible to iteration, spread and JSON). The asset
// row (below) reads an immutable ref's tree and must NEVER re-derive one from HEAD
// for a map that already came from a ref -- that would silently give a historical
// (base/main) digest the CURRENT tip's assets and break red attribution. A Map from
// blobShaMap() (or a caller's hand-built Map) carries no marker: its content came,
// wholly or partly, from the working tree.
const IMMUTABLE_REF = Symbol('test-input-digest.immutableRef');

// blobShaMapAt(rootDir, ref) -> Map<relPath, sha> red attribution:
// the blob shas tracked at a HISTORICAL ref (the merge base, or main), via ONE
// `git ls-tree -r -z <ref>`. A ref is immutable, so unlike blobShaMap() there is
// no working-tree/dirty-file overlay to apply -- the tree at that ref IS the
// answer. Returns a fresh Map each call (never shared with blobShaMap's map),
// which is what makes componentAssetDigest's per-map WeakMap memoisation
// naturally produce a distinct digest for a distinct ref.
function blobShaMapAt(rootDir, ref) {
  const map = new Map();
  const ls = spawnSync('git', ['ls-tree', '-r', '-z', String(ref)], { cwd: rootDir, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (ls.error || ls.status !== 0) throw new Error(`git ls-tree ${ref} failed: ${ls.error?.message || ls.stderr || `exit ${ls.status}`}`);
  for (const entry of ls.stdout.split('\0')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t');
    if (tab === -1) continue;
    // ls-tree line: "<mode> <type> <sha>\t<path>"
    const meta = entry.slice(0, tab).split(' ').filter(Boolean);
    const sha = meta[2];
    const relPath = entry.slice(tab + 1);
    if (sha) map.set(relPath, sha);
  }
  Object.defineProperty(map, IMMUTABLE_REF, { value: String(ref), enumerable: false });
  return map;
}

// assetBlobShaOf(rootDir, blobShaOf, ref) -> the Map the ASSET row is computed from.
//
// The asset row is PER-COMPONENT -- one differing path re-keys every
// test in that component. blobShaMap()'s working-tree overlay makes that row
// unstable: a path a run itself CREATES (an untracked artifact) or leaves dirty
// changes the row on every run, at the same commit, for a test whose own bytes and
// whose whole closure are unchanged. The asset row therefore reads the IMMUTABLE
// tree of the ref under test (blobShaMapAt, no overlay), while the per-file
// ['file', ...], ['closure', ...] and ['source-read', ...] rows keep blobShaOf's
// overlay -- those are what actually bind a candidate's change to the tests that
// can observe it (tools/test-impact-graph.js readEdges / `// @test-inputs:`
// declarations), exactly the soundness rule this module's isComponentAssetPath
// comment already states for an undeclared read.
//
// A caller that ALREADY passes an immutable ref's map (blobShaMapAt(...), which
// carries IMMUTABLE_REF) is used verbatim, so a historical/base digest keeps that
// ref's own assets and red attribution stays sound. A rootDir that is not a git
// repo (a fixture, os.tmpdir()) has no ref: blobShaOf is used unchanged.
const _assetRefMapCache = new Map();
function assetBlobShaOf(rootDir, blobShaOf, ref = 'HEAD') {
  if (blobShaOf && blobShaOf[IMMUTABLE_REF]) return blobShaOf;
  const key = `${path.resolve(rootDir)}\0${ref}`;
  if (_assetRefMapCache.has(key)) return _assetRefMapCache.get(key) || blobShaOf;
  let map = null;
  try { map = blobShaMapAt(rootDir, ref); }
  catch { /* expected: rootDir is not a git repo (or the ref does not resolve) -- no immutable view, keep the caller's map */ map = null; }
  _assetRefMapCache.set(key, map);
  return map || blobShaOf;
}

// closureFor(graph, file) -> Set<relPath> -- the transitive FORWARD closure
// (file plus everything it requires, directly or through declared/resolves
// edges applyDeclaredSites already folded into graph.edges).
//
// The closure ALSO follows graph.childEdges -- the entry scripts a
// file starts through child_process/worker_threads (tools/test-impact-graph.js's
// walkRequires). A child entry is a dependency like a require: the test cannot run
// the same way without it, so its bytes belong in the cache key. The walk is
// transitive on both kinds of edge, so a child's own requires and its own children
// are included. Selection (selectTests) deliberately does NOT follow childEdges --
// this is a digest-only widening.
function closureFor(graph, file) {
  const start = toPosix(file);
  const seen = new Set([start]);
  const queue = [start];
  while (queue.length) {
    const node = queue.shift();
    const requires = graph.edges.get(node);
    if (requires) for (const dep of requires) {
      if (!seen.has(dep)) { seen.add(dep); queue.push(dep); }
    }
    const children = graph.childEdges && graph.childEdges.get(node);
    if (children) for (const dep of children) {
      if (!seen.has(dep)) { seen.add(dep); queue.push(dep); }
    }
  }
  return seen;
}

// Asset scope. 'served' = the test can observe files a server serves (any
// non-unit tier, or a unit test whose resource class spawns a server);
// 'static' = a unit test that never spawns a server.
function assetScopeFor({ tier, resourceClass } = {}) {
  const classes = Array.isArray(resourceClass) ? resourceClass : [resourceClass];
  if (tier !== 'unit') return 'served';
  if (classes.includes('local-server') || classes.includes('spawns-server')) return 'served';
  return 'static';
}

// lint/ is excluded in both scopes: lint phases run on every lint-config change
// anyway, and tests that read a baseline carry `source-read` rows. In the
// 'static' scope packages/ctm/public/ is also excluded: a unit test that
// does not spawn a server cannot observe a served asset, and one that reads
// public/index.html through fs is keyed on it by its `source-read` row (graph
// readEdges / `// @test-inputs:` declarations) -- or is simply uncached if the
// read is undeclared.
//
// Two more non-behavioural ledgers are excluded from BOTH
// scopes -- neither can change a test's outcome, yet their churn re-keyed every
// test in the component (the asset row is per-component, so one ledgers' bytes
// are in every digest of that component):
//   - `tests/quarantine.json` at any depth. Quarantine eligibility is decided
//     separately by the result cache (tools/test-result-cache.js's
//     eligibilityDecision -> reason 'quarantine'), so the file is never the
//     authority on whether a test runs; over the last 60 main commits its churn
//     was one of the two ledger offenders.
//   - lint/EXEMPTION ledgers matching `*-exemptions.json`, `*-baseline.json` or
//     `*-baseline*.json`, at any depth (e.g. lib/main-thread-lint-exemptions.json,
//     lint/file-size-baseline.json). lint/ is already excluded for exactly this
//     reason, and a test that READS one carries a `source-read` row.
// Fixtures and served assets are deliberately NOT excluded: a test that reads one
// is keyed on its content (fixtures) or must be (public/ in the 'served' scope).
function isComponentAssetPath(relPath, scope = 'served') {
  if (/(^|\/)lint\//.test(relPath)) return false;
  if (/(^|\/)tests\/quarantine\.json$/.test(relPath)) return false;
  if (/[^/]*-exemptions\.json$/.test(relPath)) return false;
  if (/[^/]*-baseline[^/]*\.json$/.test(relPath)) return false;
  if (scope === 'static' && relPath.startsWith('packages/ctm/public/')) return false;
  if (/\.(js|mjs|cjs)$/i.test(relPath)) return false;
  if (relPath.startsWith('docs/') || relPath.includes('/docs/')) return false;
  if (/\.md$/i.test(relPath)) return false;
  if (relPath.includes('tests/.results/')) return false;
  if (relPath.includes('tests/.deflake/')) return false;
  if (relPath.endsWith('tests/.timings.json')) return false;
  if (relPath.includes('node_modules/')) return false;
  return true;
}

// componentAssetDigest(rootDir, component, { blobShaOf }) -> sha256 hex, memoised
// per (rootDir, component, blobShaOf identity) pair for one run -- computed from
// blob shas already in hand, never by re-reading file content.
const _assetDigestCache = new WeakMap();
function componentAssetDigest(rootDir, component, { blobShaOf, scope = 'served' } = {}) {
  if (!blobShaOf) throw new Error('componentAssetDigest requires blobShaOf');
  let perMap = _assetDigestCache.get(blobShaOf);
  if (!perMap) { perMap = new Map(); _assetDigestCache.set(blobShaOf, perMap); }
  const memoKey = `${component}\0${scope}`;
  if (perMap.has(memoKey)) return perMap.get(memoKey);

  const prefixes = componentRoots()[component] || [];
  const rows = [];
  for (const [relPath, sha] of blobShaOf) {
    if (prefixes.length && !prefixes.some((prefix) => relPath.startsWith(prefix))) continue;
    if (!isComponentAssetPath(relPath, scope)) continue;
    rows.push(`${relPath}:${sha}`);
  }
  rows.sort();
  const digest = crypto.createHash('sha256').update(rows.join('\n')).digest('hex');
  perMap.set(memoKey, digest);
  return digest;
}

// (hermeticityKeyNames() lived here; removed — see the note at its former manifest row below.)
// declaredContractInputShas(rootDir, file, { blobShaOf }) -> [[relPath, sha], ...]
// for every declared `inputs[]` glob belonging to a contract whose `tests[]` pattern
// matches this file through the planner's glob grammar. Absent/missing contracts file -> [].
// tests/test-contracts.personal.json is the companion declaration (tools/test-plan.js
// loadContracts reads the same pair): the contracts whose owner tests are not exported. It is a
// declaration source too -- changing it re-plans -- and a tree that does not carry it (the OSS
// export) simply declares one file.
const PUBLIC_CONTRACTS_FILE = 'tests/test-contracts.json';
const COMPANION_CONTRACTS_FILE = 'tests/test-contracts.personal.json';
const CONTRACT_DECLARATION_FILES = Object.freeze([PUBLIC_CONTRACTS_FILE, COMPANION_CONTRACTS_FILE]);
const DECLARATION_SOURCES = Object.freeze([...CONTRACT_DECLARATION_FILES, 'tests/dynamic-requires.json']);

function sourceText(readText, relativePath) {
  if (typeof readText !== 'function') throw new TypeError('digest source reader must be callable');
  const text = readText(relativePath);
  if (typeof text !== 'string') throw new TypeError(`digest source reader must return a string for ${relativePath}`);
  return text;
}

function declaredInputNotFound(glob) {
  const error = new Error(`declared input not found: ${glob}`);
  error.code = 'DECLARED_INPUT_NOT_FOUND';
  error.glob = glob;
  return error;
}

function parseContractDeclarations(text) {
  const raw = JSON.parse(text);
  if (!raw || raw.version !== 1 || !Array.isArray(raw.contracts)) throw new Error('must contain version: 1 and contracts[]');
  for (const [index, contract] of raw.contracts.entries()) {
    for (const field of ['tests', 'inputs']) {
      if (!contract || !Array.isArray(contract[field]) || !contract[field].every(pattern => typeof pattern === 'string' && pattern.trim().length > 0)) {
        throw new Error(`contracts[${index}].${field} must be an array of nonempty string globs`);
      }
    }
  }
  return raw.contracts;
}

function declaredContractInputShas(rootDir, file, { blobShaOf, graphLib = require('./test-impact-graph'), readText } = {}) {
  const contracts = [];
  const declaredIn = new Map();
  for (const declaration of CONTRACT_DECLARATION_FILES) {
    let declared;
    if (readText !== undefined) {
      // A source-bound (historical) view that does not carry the declaration declares nothing.
      if (!blobShaOf.has(declaration)) continue;
      // A reader fault is the reader's own error, never a declaration verdict.
      const text = sourceText(readText, declaration);
      try { declared = parseContractDeclarations(text); } catch (cause) {
        const error = new Error(`${declaration} declaration invalid: ${cause.message}`, { cause });
        error.code = 'DECLARED_CONTRACT_INVALID';
        error.file = declaration;
        throw error;
      }
    } else {
      const absolute = path.join(rootDir, declaration);
      if (!fs.existsSync(absolute)) continue; // an absent declaration declares nothing
      // The live filesystem path keeps its documented compatibility: a declaration that cannot
      // be read as one expands to nothing at all, never to the other file's contracts alone.
      try { declared = parseContractDeclarations(fs.readFileSync(absolute, 'utf8')); } catch { return []; }
    }
    for (const contract of declared) {
      // One id, one contract: the planner throws the same error, so a plan and a digest never
      // disagree about which declaration owns an input. Only a declared id can collide -- this
      // reader's compatibility contract keeps accepting contracts that carry no id at all, and
      // two of those are not two owners of the same name.
      if (typeof contract.id !== 'string' || contract.id.length === 0) continue;
      if (declaredIn.has(contract.id)) throw new Error(`duplicate test contract ${contract.id}: declared in both ${declaredIn.get(contract.id)} and ${declaration}`);
      declaredIn.set(contract.id, declaration);
    }
    contracts.push(...declared);
  }
  const rows = [];
  for (const contract of contracts) {
    if (!Array.isArray(contract.tests) || !contract.tests.some((pattern) => graphLib.globRe(pattern).test(file))) continue;
    for (const pattern of contract.inputs || []) {
      const re = graphLib.globRe(pattern);
      let matched = false;
      for (const [relPath, sha] of blobShaOf) {
        if (re.test(relPath)) { rows.push([relPath, sha]); matched = true; }
      }
      if (!matched) throw declaredInputNotFound(pattern);
    }
  }
  return rows;
}

// parseDeclaredInputs(testAbsPath) -> string[]
// A test file may declare the product files it reads through a path the graph
// cannot resolve with a header in its first 40 lines:
//   // @test-inputs: ../public/js/*.js ../server.js
// Whitespace-separated globs, resolved against the test file's directory and
// returned as absolute glob strings (glob characters preserved). A file with
// no header, or an unreadable file, declares nothing. A token ending in `/`
// declares a directory (expanded to `<dir>/**`).
function parseDeclaredInputs(testAbsPath) {
  let text;
  try { text = fs.readFileSync(testAbsPath, 'utf8'); } catch { return []; }
  return parseDeclaredInputsFromText(testAbsPath, text);
}

function parseDeclaredInputsFromText(testAbsPath, text) {
  if (typeof text !== 'string') throw new TypeError('declared-input source text must be a string');
  const dir = path.dirname(testAbsPath);
  const globs = [];
  for (const line of text.split('\n', 40)) {
    const match = /^\/\/\s*@test-inputs:\s*(.+)$/.exec(line);
    if (!match) continue;
    // A trailing `/` declares a directory: every tracked file beneath it.
    for (const glob of match[1].trim().split(/\s+/)) globs.push(glob.endsWith('/') ? `${path.resolve(dir, glob)}/**` : path.resolve(dir, glob));
  }
  return globs;
}

// declaredTestInputShas(rootDir, fileOrClosureMembers, { blobShaOf }) -> [[relPath, sha], ...]
// Expands the @test-inputs globs of the test file and every executed-closure member (a helper can declare once for all its requirers) against the tracked-file blob map.
// A glob that matches nothing throws `declared input not found: <glob>` (a
// stale declaration must not silently become an empty dependency).
function declaredTestInputShas(rootDir, files, { blobShaOf, graphLib = require('./test-impact-graph'), readText } = {}) {
  const rows = new Map();
  const members = Array.isArray(files) || files instanceof Set ? [...files] : [files];
  const globs = members.flatMap((member) => readText === undefined
    ? parseDeclaredInputs(path.resolve(rootDir, member))
    : parseDeclaredInputsFromText(path.resolve(rootDir, member), sourceText(readText, toPosix(member))));
  for (const absGlob of globs) {
    const relGlob = toPosix(path.relative(rootDir, absGlob));
    const re = graphLib.globRe(relGlob);
    let matched = false;
    for (const [relPath, sha] of blobShaOf) {
      if (!re.test(relPath)) continue;
      matched = true;
      rows.set(relPath, sha);
    }
    if (!matched) {
      throw declaredInputNotFound(relGlob);
    }
  }
  return [...rows];
}

// toolchainEntrySha(rel, { rootDir, shaOf, readText }) -> string
// Identity of a toolchain entry file for cache keys: for an unsplit file exactly its blob sha
// (unchanged behavior); for an A4-split file (link/plain/member sections) a sha1 over the entry's
// sha plus every section file's sha in sorted relative-path order, so editing a section file
// changes the identity. Any unknown (empty) sha yields '' (= unknown, cache refuses).
// shaOf(relPath) -> blob sha or ''. Section discovery reads the entry text via readText(rel)
// (fixtures) or from rootDir, memoised per entry sha.
const sectionListMemo = new Map();
// splitSectionPaths(rel, { rootDir, entrySha, readText }) -> sorted repo-relative section files of an A4-split entry ([] when unsplit).
function splitSectionPaths(rel, { rootDir = REPO_ROOT, entrySha, readText } = {}) {
  const memoKey = `${rootDir}\0${rel}\0${entrySha}`;
  let sections = sectionListMemo.get(memoKey);
  if (!sections) {
    let text = '';
    try { text = readText ? readText(rel) : fs.readFileSync(path.join(rootDir, rel), 'utf8'); }
    catch { /* expected: unreadable entry text means no discoverable sections; the entry sha still binds */ text = ''; }
    sections = [];
    if (typeof text === 'string' && text.includes('@a4-')) {
      const entryAbs = path.join(rootDir, rel);
      const files = require('./lib/a4-virtual').listSectionFiles(text, entryAbs);
      sections = [...new Set(files.map((f) => toPosix(path.relative(rootDir, f))))].sort();
    }
    sectionListMemo.set(memoKey, sections);
  }
  return sections;
}

function toolchainEntrySha(rel, { rootDir = REPO_ROOT, shaOf, readText } = {}) {
  const entrySha = shaOf(rel);
  if (!entrySha) return '';
  const sections = splitSectionPaths(rel, { rootDir, entrySha, readText });
  if (!sections.length) return entrySha;
  const hash = crypto.createHash('sha1').update(`entry\0${rel}\0${entrySha}\n`);
  for (const section of sections) {
    const sha = shaOf(section);
    if (!sha) return '';
    hash.update(`section\0${section}\0${sha}\n`);
  }
  return hash.digest('hex');
}

// digestForTest(file, opts) -> { digest: sha256hex, manifest: Array<[kind, key, value]> }
function digestForTest(file, {
  graph,
  rootDir = REPO_ROOT,
  tier,
  fileTimeoutMs,
  resourceClass = [],
  component,
  blobShaOf,
  readText,
  assetRef = 'HEAD',
  assetDigestFor,
  // Overrides the NODE_OPTIONS toolchain row for callers that need a NORMALIZED value (the
  // platform ledger strips the ambient shield/guard preloads, which tools/lib-test-env.js adds to
  // every child anyway, so they carry no invalidation power and only make two platforms' digests
  // differ). Undefined keeps the historical behaviour EXACTLY: the ambient process env value.
  nodeOptions,
} = {}) {
  if (!graph) throw new Error('digestForTest requires graph');
  if (!blobShaOf) throw new Error('digestForTest requires blobShaOf');
  if (readText !== undefined && typeof readText !== 'function') throw new TypeError('digest source reader must be callable');
  // The asset row reads the immutable tree of the ref under test, never the
  // working-tree overlay (see assetBlobShaOf) -- every other row below keeps
  // blobShaOf. `assetDigestFor` remains the caller's explicit override.
  const assetMap = assetRef === null || assetRef === false ? blobShaOf : assetBlobShaOf(rootDir, blobShaOf, assetRef);
  const assetDigest = assetDigestFor || ((comp, scope) => componentAssetDigest(rootDir, comp, { blobShaOf: assetMap, scope }));
  const rel = toPosix(file);
  const manifest = [];
  manifest.push(['file', rel, blobShaOf.get(rel) || '']);
  const executedClosure = closureFor(graph, rel);
  for (const dep of executedClosure) {
    if (dep === rel) continue;
    manifest.push(['closure', dep, blobShaOf.get(dep) || '']);
  }
  const sourceReads = new Set();
  for (const member of executedClosure) {
    for (const target of graph.readEdges?.get(member) || []) sourceReads.add(target);
  }
  for (const [target] of declaredTestInputShas(rootDir, executedClosure, { blobShaOf, readText })) sourceReads.add(target);
  // A4: the test-fs preload hands tests the VIRTUAL source of a split entry (entry + every
  // section), so each section file is a source-read input of the test too.
  for (const target of [...sourceReads]) {
    const targetSha = blobShaOf.get(target) || '';
    if (!targetSha || !/\.(?:js|cjs|mjs|css|html)$/.test(target)) continue;
    for (const section of splitSectionPaths(target, { rootDir, entrySha: targetSha, readText })) sourceReads.add(section);
  }
  for (const target of sourceReads) {
    manifest.push(['source-read', target, blobShaOf.get(target) || '']);
  }
  for (const [relPath, sha] of declaredContractInputShas(rootDir, rel, { blobShaOf, readText })) {
    manifest.push(['contract-input', relPath, sha]);
  }
  for (const declaration of DECLARATION_SOURCES) {
    const present = readText === undefined ? fs.existsSync(path.join(rootDir, declaration)) : blobShaOf.has(declaration);
    if (present) manifest.push(['declaration', declaration, blobShaOf.get(declaration) || '']);
  }
  const assetScope = assetScopeFor({ tier, resourceClass });
  manifest.push(['asset', component || '', assetDigest(component, assetScope)]);
  const classes = (Array.isArray(resourceClass) ? resourceClass : [resourceClass]).filter(Boolean).sort();
  manifest.push(['toolchain', 'node-version', process.version]);
  manifest.push(['toolchain', 'node-arch', process.arch]);
  manifest.push(['toolchain', 'NODE_OPTIONS', typeof nodeOptions === 'string' ? nodeOptions : (process.env.NODE_OPTIONS || '')]);
  manifest.push(['toolchain', 'tier', String(tier || '')]);
  manifest.push(['toolchain', 'assetScope', assetScope]);
  manifest.push(['toolchain', 'fileTimeoutMs', String(fileTimeoutMs || '')]);
  manifest.push(['toolchain', 'resourceClass', classes.join(',')]);
  manifest.push(['toolchain', 'adapterSha', toolchainEntrySha('tools/test-runner-adapter.js', { rootDir, shaOf: (r) => blobShaOf.get(r) || '', readText })]);
  manifest.push(['toolchain', 'launcherSha', toolchainEntrySha('tools/test-process-launcher.js', { rootDir, shaOf: (r) => blobShaOf.get(r) || '', readText })]);
  manifest.push(['toolchain', 'envLibSha', toolchainEntrySha('tools/lib-test-env.js', { rootDir, shaOf: (r) => blobShaOf.get(r) || '', readText })]);
  // The A4 test-fs preload (and the virtual-source lib it lazily loads) decides what tests read.
  manifest.push(['toolchain', 'a4TestFsSha', toolchainEntrySha('tools/lib/a4-test-fs.js', { rootDir, shaOf: (r) => blobShaOf.get(r) || '', readText })]);
  manifest.push(['toolchain', 'a4VirtualSha', toolchainEntrySha('tools/lib/a4-virtual.js', { rootDir, shaOf: (r) => blobShaOf.get(r) || '', readText })]);
  // No `hermeticityKeys` row: it was DERIVED from tools/lib-test-env.js#HERMETICITY_KEYS (a literal
  // in that file), and the `envLibSha` row just above already hashes tools/lib-test-env.js — plus its
  // split sections — for EVERY test unconditionally (toolchainEntrySha reads the whole-tree blob map,
  // not the test's closure). So any edit to the key list already changes this digest through
  // `envLibSha`; the separate row added no invalidation power. Do NOT re-add it: reading the keys
  // here required a function-scope `require('./lib-test-env')`, which test-reach-lint counts as a
  // real import edge (function-scope requires are edges; a lazy require does not cut one) and made
  // test-input-digest.js the dominating importer of a large hub closure.
  // A dependency bump must not keep old cached PASSes: every file's digest
  // carries all three lockfiles (deliberately conservative).
  for (const lockfile of TREE_LOCKFILES) {
    manifest.push(['toolchain', `lockfile:${lockfile}`, blobShaOf.get(lockfile) || 'absent']);
  }

  manifest.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : (a[0] < b[0] ? -1 : 1)));
  const digest = crypto.createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
  return { digest, manifest };
}

module.exports = {
  componentRoots,
  toolchainEntrySha,
  blobShaMap,
  blobShaMapAt,
  assetBlobShaOf,
  closureFor,
  assetScopeFor,
  componentAssetDigest,
  isComponentAssetPath,
  declaredContractInputShas,
  declaredTestInputShas,
  parseDeclaredInputs,
  parseDeclaredInputsFromText,
  digestForTest,
};
