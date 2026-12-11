'use strict';

// The fixture primitive that keeps tests from copying whole repository trees into
// throwaway temp dirs.
//
// Two problems this closes:
// - A fixture that copies a whole repo directory mints a new unique filesystem path per file per
// run, and fseventsd's event table is per-distinct-path, so that is the input that pushes it past
// its ceiling. Copy only the relative-require closure the code under test actually reads, plus an
// explicit include list for files reached by shell or fs.readFile.
// - A fixture that `git add -A && git commit`s the copy writes one loose object per blob. Commit
// the whole tree as ONE `git fast-import`, which keeps the object count far below an add+commit.
//
// Deliberately dependency-light: node: builtins + tools/git-test-env.js only, so any test in
// any tier can require it without pulling the toolchain in.
//
// This module performs no git init — that is the caller's job (a fixture that needs a repo
// runs `git init` through sanitizedGitEnv() itself). commitFixtureTree assumes `repo` is
// already a git work tree.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { sanitizedGitEnv } = require('../../tools/git-test-env');
// Some code names a core file as `corePath('<component>', '<rel>')` instead of a relative
// specifier. The impact graph reads those literals as static edges through this table, so the
// closure reads them through the same one (node builtins only, so this module stays light).
const { TOOLS_DIR } = require('../../tools/test-impact-graph-core-path');
const { stripComments } = require('../../tools/lib/lint-mask');

// Relative specifiers only; a bare package name never resolves inside a fixture closure.
const REQUIRE_RE = /require\(\s*['"]([^'"]+)['"]\s*\)/g;
// `require(corePath('<component>', '<rel>'...))` with every argument a string literal, read from
// comment-stripped source -- the same call the impact graph counts as a static edge (a corePath in a
// comment or a non-require use is not an edge; following the doc examples in
// tools/test-impact-graph-core-path.js once pulled packages/agent/brain.js and 743 more files into every
// export fixture). coreResolve (a node_modules package) is not followed.
const CORE_PATH_RE = /\brequire\(\s*corePath\(\s*['"]([a-z]+)['"]((?:\s*,\s*['"][^'"]+['"])+)\s*\)/g;
const CORE_PATH_PART_RE = /['"]([^'"]+)['"]/g;
// The helper finds its core checkout by walking up to this marker; a copied world that carries
// the helper gets a stub marker when the closure did not already copy the real file.
const CORE_PATH_HELPER = 'tooling/core-path/index.js';
const CORE_LAYOUT_MARKER = `${TOOLS_DIR.shared}/plugin-host/index.js`;

// The repo-relative file a literal corePath call names, or null.
function coreSpecifier(component, partsText) {
  if (!Object.hasOwn(TOOLS_DIR, component)) return null;
  const parts = [...partsText.matchAll(CORE_PATH_PART_RE)].map((m) => m[1]);
  const rel = parts.join('/');
  return `./${TOOLS_DIR[component] ? `${TOOLS_DIR[component]}/${rel}` : rel}`;
}
// Only these are parsed for further requires; a resolved .json is copied but never read.
const PARSE_EXT_RE = /\.(?:js|mjs|cjs)$/;
// Resolution order for a relative specifier (matches node's CommonJS default).
const RESOLVE_SUFFIXES = ['', '.js', '.json', '/index.js'];

function toPosix(p) {
  return p.split(path.sep).join('/');
}

// The seam binding a split part opens with (`const require = srv.$require;` -- see
// tools/split-section.js and packages/shared/module-link.js, whose `$require:
// Module.createRequire(entryFilename)` resolves relative specifiers from the split ENTRY's
// directory, not the part's own).
const SEAM_BINDING_RE = /const\s+require\s*=\s*[A-Za-z_$][\w$]*\.\$require\s*;/;

// The repo-relative split ENTRY a seam-bound part resolves against, or null: the nearest
// `<dir>.js` above `fromFile`. A closure that resolved a part's relative specifiers from the
// part's own directory dropped the entry-dir siblings the part really loads (e.g.
// tools/forwarded-require-sites.js required by tools/test-impact-graph/part-01.js).
function seamBaseFor(sourceRoot, fromFile) {
  let dir = path.posix.dirname(fromFile);
  while (dir && dir !== '.' && dir !== '/') {
    const candidate = `${dir}.js`;
    try {
      if (fs.statSync(path.join(sourceRoot, candidate)).isFile()) return candidate;
    } catch {
 /* expected: a directory with no sibling <dir>.js is not a seam base */
    }
    dir = path.posix.dirname(dir);
  }
  return null;
}

// Resolve one relative specifier against `fromFile` (repo-relative) to an existing FILE
// inside sourceRoot, or null. Never returns a path under node_modules and never escapes
// sourceRoot (`../` above the root is a miss, not a parent-directory read).
function resolveSpecifier(sourceRoot, fromFile, specifier) {
  if (!specifier.startsWith('.')) return resolveWorkspaceSpecifier(sourceRoot, fromFile, specifier);
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), specifier));
  if (base === '..' || base.startsWith('../')) return null;
  if (base.split('/').includes('node_modules')) return null;
  for (const suffix of RESOLVE_SUFFIXES) {
    const candidate = `${base}${suffix}`;
    if (candidate.split('/').includes('node_modules')) continue;
    try {
      if (fs.statSync(path.join(sourceRoot, candidate)).isFile()) return candidate;
    } catch {
 /* expected: a non-existent candidate simply is not the resolution */
    }
  }
  return null;
}

// A workspace specifier (`@memda/ctm/public/js/pasted-content.js`) names repo source, not a
// dependency: the cross-package-requires rule (CLAUDE.md) rewrites a relative require that
// climbs out of its package into the workspace name, and node resolves it through the
// `node_modules/@memda/*` link straight back into the repo. Follow it the same way a relative
// require is followed -- otherwise the closure drops a file the code really loads, and a fixture
// built from the closure (defaultCountLedgerFixture) misses it while the materializer's own walk
// still demands the mirror carry it. Anything landing outside sourceRoot or in node_modules is a
// real dependency and contributes nothing, exactly as before.
function resolveWorkspaceSpecifier(sourceRoot, fromFile, specifier) {
  if (!specifier || specifier.startsWith('#') || specifier.startsWith('/') || path.posix.isAbsolute(specifier)) return null;
  let resolved;
  try {
    resolved = require.resolve(specifier, { paths: [path.join(sourceRoot, path.posix.dirname(fromFile))] });
  } catch {
    return null; /* expected: a package the tree does not install is not part of the closure */
  }
  const rel = toPosix(path.relative(fs.realpathSync(sourceRoot), resolved));
  if (!rel || rel === '..' || rel.startsWith('../')) return null;
  if (rel.split('/').includes('node_modules')) return null;
  return rel;
}

/**
 * Relative-require closure of `entries` (repo-relative paths), entries included.
 * Pure fs reads; sorted, repo-relative. Relative specifiers (`./`, `../`) and workspace
 * specifiers that resolve back into the repo (`@memda/ctm/...`) are followed, so node_modules
 * can never be entered; a specifier that resolves to no file
 * (a computed require, an optional dependency) is skipped silently.
 */
function requireClosure(sourceRoot, entries) {
  const seen = new Set();
  const stack = [...entries];
  while (stack.length) {
    const file = stack.pop();
    if (seen.has(file)) continue;
    try {
      if (!fs.statSync(path.join(sourceRoot, file)).isFile()) continue;
    } catch {
 /* expected: an entry/specifier with no file on disk contributes nothing */
 // eslint-disable-next-line no-continue
      continue;
    }
    seen.add(file);
    if (!PARSE_EXT_RE.test(file)) continue;
    let source;
    try {
      // PHYSICAL text, always (a no-encoding Buffer read): a test child runs under tools/lib/a4-test-fs.js,
      // whose patched utf8 readFileSync hands a tests*/ caller a split entry's PRE-SPLIT virtual text. That
      // text has no `@a4-link-begin` linker require, so the closure dropped packages/shared/module-link.js
      // and the copied entry died on MODULE_NOT_FOUND. The files are copied physically, so the closure must
      // follow the physical requires (the layer's documented escape hatch, as tests/helpers/bin-closure.js does).
      source = fs.readFileSync(path.join(sourceRoot, file)).toString('utf8');
    } catch {
 /* expected: an unreadable file contributes itself but no further requires */
 // eslint-disable-next-line no-continue
      continue;
    }
    const seamBase = SEAM_BINDING_RE.test(source) ? seamBaseFor(sourceRoot, file) : null;
    for (const match of source.matchAll(REQUIRE_RE)) {
      const resolved = resolveSpecifier(sourceRoot, file, match[1])
        || (seamBase ? resolveSpecifier(sourceRoot, seamBase, match[1]) : null);
      if (resolved && !seen.has(resolved)) stack.push(resolved);
    }
    for (const match of stripComments(source).matchAll(CORE_PATH_RE)) {
      const specifier = coreSpecifier(match[1], match[2]);
 // Resolved from the repo root: the component's tools directory is root-relative.
      const resolved = specifier && resolveSpecifier(sourceRoot, 'root-anchor', specifier);
      if (resolved && !seen.has(resolved)) stack.push(resolved);
    }
  }
  return [...seen].sort();
}

// Every regular file under `dir`, as absolute paths, sorted; node_modules is skipped so a
// recursive include of a directory never drags a dependency tree in.
function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (entry.name === 'node_modules') continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(abs, out);
    else if (entry.isFile()) out.push(abs);
  }
  return out;
}

/**
 * Copy requireClosure(entries) ∪ include into destRoot, preserving file modes.
 * `include` items are repo-relative and may be files or directories (a directory is
 * copied recursively). Throws Error(`fixture-tree: include path missing: <p>`) if an
 * include path does not exist. `exclude` lists repo-relative FILES the copy must leave out
 * even though the closure reaches them (a fixture modelling a tree without that file, e.g. the
 * privacy engine a lazy try-require only probes for); an exclude the copy would not have
 * contained throws, so a stale one cannot linger. Returns the sorted repo-relative paths copied.
 */
function copyFixtureClosure({ sourceRoot, destRoot, entries = [], include = [], exclude = [] }) {
  const wanted = new Set(requireClosure(sourceRoot, entries));
  for (const rel of include) {
    const abs = path.join(sourceRoot, rel);
    let stat;
    try {
      stat = fs.statSync(abs);
    } catch {
 // Loud on purpose: a missing include is a test failure, not a silently narrowed copy.
      throw new Error(`fixture-tree: include path missing: ${rel}`);
    }
    if (stat.isDirectory()) {
      for (const file of walkFiles(abs)) wanted.add(toPosix(path.relative(sourceRoot, file)));
    } else if (stat.isFile()) {
      wanted.add(toPosix(path.relative(sourceRoot, abs)));
    }
  }

  for (const rel of exclude) {
    if (!wanted.delete(toPosix(rel))) throw new Error(`fixture-tree: exclude path not in the copy: ${rel}`);
  }
  const copied = [...wanted].sort();
  for (const rel of copied) {
    const src = path.join(sourceRoot, rel);
    const dst = path.join(destRoot, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
 // copyFileSync does not carry the source mode on every platform; chmod explicitly so an
 // executable entry stays executable (AC-9a2).
    fs.chmodSync(dst, fs.statSync(src).mode & 0o777);
  }
  if (wanted.has(CORE_PATH_HELPER) && !wanted.has(CORE_LAYOUT_MARKER)) {
    const marker = path.join(destRoot, CORE_LAYOUT_MARKER);
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, 'module.exports = {};\n');
  }
  return copied;
}

// Every entry (regular file or symlink) under `repo`, excluding any `.git`, as
// { path (repo-relative, POSIX), mode (git file mode), data (Buffer) }, sorted by path.
// Registers no index — the tree is described straight from the working directory.
function describeTree(repo) {
  const out = [];
  const walk = (dir, relDir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      if (entry.name === '.git') continue;
      const abs = path.join(dir, entry.name);
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(abs, rel);
      } else if (entry.isSymbolicLink()) {
 // A symlink is committed as its target string (git mode 120000), never followed.
        out.push({ path: rel, mode: '120000', data: Buffer.from(fs.readlinkSync(abs), 'utf8') });
      } else if (entry.isFile()) {
        const mode = (fs.statSync(abs).mode & 0o100) ? '100755' : '100644';
        out.push({ path: rel, mode, data: fs.readFileSync(abs) });
      }
    }
  };
  walk(repo, '');
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * Commit every entry under `repo` (excluding `.git/`) as ONE `git fast-import` commit on
 * refs/heads/<branch>, then `git reset -q` so the index matches HEAD (working tree
 * untouched). Uses sanitizedGitEnv() merged with `env`. Author and committer are
 * `fixture <fixture@example.invalid>`, dated `<date> +0000` (`date` in seconds; default 0).
 * `parent` (a sha, or null) is emitted as the `from` line. Returns the new commit sha.
 *
 * The caller owns `git init`; HEAD must already name `<branch>` for the trailing
 * `git reset -q` (a fresh repo should be created with `git init -b main`).
 */
function commitFixtureTree(repo, { branch = 'main', message = 'fixture', parent = null, env, date } = {}) {
  const gitEnv = { ...sanitizedGitEnv(), ...(env || {}) };
  const seconds = Number.isFinite(date) ? Math.trunc(date) : 0;
  const identity = `fixture <fixture@example.invalid> ${seconds} +0000`;
  const msg = Buffer.from(message, 'utf8');

 // git fast-import stream: `commit <ref>` header, author/committer, then the message as a
 // `data <len>` blob; `from` (if any) precedes every file command; `deleteall` drops the
 // parent tree so the result is exactly the working tree; each entry is one inline blob.
  const parts = [
    Buffer.from(`commit refs/heads/${branch}\n`),
    Buffer.from(`author ${identity}\n`),
    Buffer.from(`committer ${identity}\n`),
    Buffer.from(`data ${msg.length}\n`),
    msg,
    Buffer.from('\n'),
  ];
  if (parent) parts.push(Buffer.from(`from ${parent}\n`));
  parts.push(Buffer.from('deleteall\n'));
  for (const entry of describeTree(repo)) {
    parts.push(
      Buffer.from(`M ${entry.mode} inline ${entry.path}\ndata ${entry.data.length}\n`),
      entry.data,
      Buffer.from('\n'),
    );
  }
  parts.push(Buffer.from('\n'));

  execFileSync('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-C', repo, 'fast-import', '--quiet'], {
    input: Buffer.concat(parts),
    env: gitEnv,
  });
  execFileSync('git', ['-C', repo, 'reset', '-q'], { env: gitEnv });
  return execFileSync('git', ['-C', repo, 'rev-parse', `refs/heads/${branch}`], { env: gitEnv, encoding: 'utf8' }).trim();
}

// A copied tools CLI needs the same installed parser packages as its source tree.
// Keep them out of fixture commits; the real historical-tooling materializer owns
// supplying its child with these dependencies too. Never fetch or use NODE_PATH.
function materializeFixtureParserDependencies({ sourceRoot, destRoot }) {
  const lock = JSON.parse(fs.readFileSync(path.join(sourceRoot, 'package-lock.json'), 'utf8'));
  for (const name of ['acorn', 'eslint-visitor-keys']) {
    const installed = path.join(sourceRoot, 'node_modules', name);
    const manifest = JSON.parse(fs.readFileSync(path.join(installed, 'package.json'), 'utf8'));
    if (manifest.version !== lock.packages[`node_modules/${name}`]?.version) {
      throw new Error(`fixture parser differs from the canonical lock: ${name}`);
    }
    fs.cpSync(installed, path.join(destRoot, 'node_modules', name), { recursive: true, dereference: true });
  }
  fs.copyFileSync(path.join(sourceRoot, 'package-lock.json'), path.join(destRoot, 'package-lock.json'));
  fs.appendFileSync(path.join(destRoot, '.git', 'info', 'exclude'), '\n/node_modules/\n/package-lock.json\n');
}

module.exports = { requireClosure, copyFixtureClosure, commitFixtureTree, materializeFixtureParserDependencies };
