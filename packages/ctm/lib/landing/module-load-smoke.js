'use strict';
// The module-load
// smoke. Before a move of the landing target (merge-first's train CAS, an owner-directed merge) and
// as the FIRST phase of the deferred post-merge check, every runtime module the candidate tree
// CHANGED is `require()`d in a throwaway child process. A module that throws at load refuses the
// move.
//
// Why a child `require()` and not `node --check`: a split facade with a monolith glued onto it by a keep-both conflict resolution
// so its tail (`module.exports = { configure, … }`) referenced a name that no longer existed in the
// file. That is a LOAD-time ReferenceError; `--check` parses only and passes. A dev boot would catch
// it but takes ~30 s and binds ports (anti-goal: never open a port from the smoke).
//
// How the candidate bytes are read without checking anything out: the changed files are materialized
// into a fresh temp "overlay" from the OBJECT STORE (`git show <candidate>:<path>`), and every other
// entry of each directory on the way to them is a SYMLINK back into the real tree (`treeDir`). Node
// resolves those symlinks to the tree's real files, so a changed module is loaded with its candidate
// bytes while its imports resolve normally — node_modules included. Nothing is written inside
// `treeDir`, no worktree is registered, and the temp directory is removed on every path.
//
// The CANDIDATE is the tree, and the caller's checkout is only a place to find the dependency
// install. Every tree-relative INPUT — the exclude list, the fragment loaders, the dependents, the
// overlay's sibling bytes — comes from the candidate commit through `runGitRaw`; a sibling whose bytes
// the caller's worktree does not share with the candidate is materialized from the candidate too
// rather than symlinked (`differingPaths`), and a path the candidate does not carry is never linked.
// Reading those inputs off `treeDir` judged the CALLER's files: a submitter whose branch predates the
// exclude file had none, so an entry script the list exists for was required and the train refused.
//
// DEPENDENCIES (why the overlay borrows `node_modules`): the overlay is a temp directory, so Node's
// own walk upwards from a module inside it reaches nothing but temp parents — a package can only be
// found through a `node_modules` INSIDE the overlay. And the tree most landings are submitted from
// (`deps.submitterWorkdir`, usually a linked worktree) has NO `node_modules` at all: `git worktree
// add` does not copy one. Reading only `treeDir` would therefore refuse nearly every merge-first
// landing with `Cannot find module 'better-sqlite3'` — a speed/behaviour regression that is forbidden — so
// each directory level of the overlay links the install from the MAIN worktree first (`mainWorktreeOf`,
// the same source the train gate links via `.ctm.json` `landing.cachePaths`: train.js#linkCachePaths
// is called by gate.js with the main checkout as its source), falling back to the tree under test.
// A package that is installed NOWHERE on this box is an environment fact, not a broken tree: such a
// failure is reported as `skipped` ({file, package}) with a warning line and does NOT refuse the move
// (`deps_missing`). A relative/absolute specifier that does not resolve is still a refusal — that is
// the tree.
//
// Flag: `LAND_MODULE_LOAD_SMOKE !== '0'` (default ON in source).

const fs = require('fs');
const os = require('os');
const path = require('path');
// The one launcher of the load-check child goes through the repo's process-launch seam (brokered when
// the process runs a spawn broker, node's own execFile otherwise) — main-thread-lint's native-launch ratchet.
const processLaunch = require('../process-launch');

const { boolFlag } = require('../env-flags');
const { runGitRaw, mainWorktreeOf } = require('./git');
// The agent project directory comes from the shared resolver that PROBES both spellings
// (`memda` in this checkout, `packages/agent` in the OSS export), and the entry-script directory
// name from the same module (`bin` here, `tools` there). NOT tools/lib-repo-layout.js: this file ships
// in the packed create-memda payload, which does not carry that module, so a relative load of it is
// refused by the public runtime closure walk — the same reason, and the same two walks, as its
// siblings lib/landing/{train,runtime-pin,runner-code}.js.
const { resolveAgentDir, binDirName } = require('@memda/shared/repo-root');

// ── the layout, from THIS file's own `__dirname` walk ─────────────────────────────────────────────
// The project directory is `packages/ctm` (from the repo-root candidates) — where the repository
// root is one level further up, which is why the walk (not a count of `..`s at a call site) is what
// the export re-bases. Every path is DERIVED from these, never spelled: a spelled project
// name is true in one tree and stale in the other, and a REGEX LITERAL is not re-pointed by the
// export transform at all (a project-prefixed regex stayed behind while its neighbours were
// mapped, and a brand-prefixed one came out as a spelling that is neither tree's directory).
const LAYOUT_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const layoutRel = (abs) => path.relative(LAYOUT_ROOT, abs).split(path.sep).join('/');
const CTM_DIR = layoutRel(path.resolve(__dirname, '..', '..'));
const AGENT_DIR = layoutRel(resolveAgentDir(__dirname, { root: LAYOUT_ROOT }));
const BIN_SEGMENT = binDirName(__dirname, { root: LAYOUT_ROOT });
// A project directory is a `/`-joined relative path, so `.` and `-` are the only characters that can
// appear in it; escaping keeps the patterns honest if the walk ever yields one of the others.
const escapeRe = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// The covered runtime modules. `{ctm,agent}/{lib,server*}/**/*.js`, `<ctm>/server.js`,
// `<agent>/*.js`. (`<ctm>/server[^/]*.js` spells the `server*` glob without crossing a directory
// separator.)
const COVERED_PATTERNS = Object.freeze([
  new RegExp(`^${escapeRe(CTM_DIR)}/lib/.+\\.js$`),
  new RegExp(`^${escapeRe(CTM_DIR)}/server[^/]*\\.js$`),
  new RegExp(`^${escapeRe(AGENT_DIR)}/lib/.+\\.js$`),
  new RegExp(`^${escapeRe(AGENT_DIR)}/[^/]+\\.js$`),
]);

// Never loadable in a smoke — test trees, the boot snapshot, entry scripts, dependencies. Both
// entry-script spellings are kept (`bin`, `tools`): a fixture tree models one layout or the other,
// and this tree's own name is the one the layout walk answers with.
const EXCLUDED_SEGMENTS = Object.freeze([...new Set(['bin', BIN_SEGMENT, 'docs', 'node_modules', 'public', 'test-results', 'tests', 'tests-e2e', 'tests-integration', 'tests-slow'])]);

// The split-file LAYOUT (tools/split-file.js + lint/split-plans/*.json): `<name>.js` is a loader and
// `<name>/{parts,init}/<nn>.js` are its FRAGMENTS — statements written against the loader's shared
// state (`S.__module`, `S.__require`, …), which is why requiring one standalone dies on
// "Cannot set properties of undefined (setting 'exports')" (measured). A fragment is not
// a module and says nothing about whether the tree loads, so it is not in the check set; its own
// loader IS (that is the file that broke).
const FRAGMENT_SEGMENTS = Object.freeze(['parts', 'init']);

// The directories a one-level dependent can live in. Relative requires only resolve inside the same
// subtree, and these are the runtime trees to scan; scanning them is bounded (~2.2k files today).
const DEPENDENT_ROOT_DIRS = Object.freeze([`${CTM_DIR}/lib`, `${AGENT_DIR}/lib`]);

// `require('…')` with a string literal, comments/strings included — a cheap first pass that can only
// add a file to the check set, never drop one (a specifier inside a comment resolves to a module
// that is required anyway, or to nothing at all).
const RELATIVE_REQUIRE_RE = /\brequire\(\s*(['"])(\.[^'"]*)\1\s*\)/g;

const DEFAULT_TIMEOUT_MS = 60000;
// The exclude list lives beside this project's other lints. It is derived from the same layout walk
// (never spelled as a project path) AND kept RELATIVE to the repository root, because
// `readExclude(tree)` resolves it inside the tree under test: an absolute path here silently read
// nothing at all (measured — `path.join(tree, '/abs/…')` is not the absolute path), which would have
// required `<ctm>/server.js` — and its boot sequence — on the one landing that changed it. The
// checked-in rows are spelled the same way they are read: the export rewrites them to the layout it
// exports (`packages/ctm/server.js`), and `readExclude` compares them with git-relative paths as-is.
const EXCLUDE_REL = `${CTM_DIR}/lint/module-load-smoke.exclude.json`;

// The child runner. ONE child for the whole pass: it requires every file in try/catch, prints one
// JSON line and exits 0 (an open handle in a required module must never hold the smoke open). No
// template literal and no `${}` — this source is embedded in a string.
const RUNNER_SOURCE = [
  "'use strict';",
  "const fs = require('fs');",
  "const path = require('path');",
  "const Module = require('module');",
  "const payload = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));",
  "const realExit = process.exit.bind(process);",
  "process.exit = (code) => {",
  "  const error = new Error('process.exit(' + String(code) + ') during load');",
  "  error.code = 'smoke_process_exit';",
  "  throw error;",
  "};",
  // A bare workspace-package request (`@x/shared/thing`) is rewritten to the OVERLAY's own copy, so
  // the loaded module keeps a path INSIDE the overlay tree and its own `../../<repo-root-file>`
  // requires resolve there. Without this the request resolves through `<overlay>/node_modules/<name>`,
  // a symlink into the install, and `--preserve-symlinks` keeps that path — so a workspace module that
  // climbs out of its package (`packages/shared/brand-family.js` requiring `../../tools/…`) looked for
  // `<overlay>/node_modules/tools/…` and the smoke refused a tree that loads. See
  // `workspacePackageDirs` in the parent for the `name -> directory` map.
  "const treeRoot = payload.treeRoot;",
  "const workspaceDirs = payload.workspaces || {};",
  "function workspaceTarget(request) {",
  "  if (typeof request !== 'string' || !request) return null;",
  "  if (request[0] === '.' || request[0] === '/' || request[0] === '#') return null;",
  "  const firstSlash = request.indexOf('/');",
  "  let name = request;",
  "  let sub = '';",
  "  if (request[0] === '@') {",
  "    const secondSlash = request.indexOf('/', firstSlash + 1);",
  "    if (secondSlash !== -1) { name = request.slice(0, secondSlash); sub = request.slice(secondSlash + 1); }",
  "  } else if (firstSlash !== -1) {",
  "    name = request.slice(0, firstSlash); sub = request.slice(firstSlash + 1);",
  "  }",
  "  const dir = workspaceDirs[name];",
  "  if (!dir) return null;",
  "  return sub ? path.join(treeRoot, dir, sub) : path.join(treeRoot, dir);",
  "}",
  "const resolveFilename = Module._resolveFilename;",
  "Module._resolveFilename = function (request, parent, isMain, options) {",
  "  const target = workspaceTarget(request);",
  "  return resolveFilename.call(this, target === null ? request : target, parent, isMain, options);",
  "};",
  "const modules = [];",
  "for (const entry of payload.files) {",
  "  const startedAt = Date.now();",
  "  try {",
  "    require(entry.path);",
  "    modules.push({ file: entry.file, ok: true, ms: Date.now() - startedAt, error: null });",
  "  } catch (error) {",
  "    const message = String((error && error.message) || error).split('\\n')[0];",
  "    modules.push({ file: entry.file, ok: false, ms: Date.now() - startedAt, error: message });",
  "  }",
  "}",
  "process.stdout.write(JSON.stringify({ modules: modules }) + '\\n');",
  "realExit(0);",
  '',
].join('\n');

function smokeEnabled() {
  return boolFlag('LAND_MODULE_LOAD_SMOKE', true);
}

function isCovered(rel) {
  const clean = String(rel || '').replace(/\\/g, '/');
  if (!clean) return false;
  const segments = clean.split('/');
  if (segments.some((segment) => EXCLUDED_SEGMENTS.includes(segment))) return false;
  return COVERED_PATTERNS.some((pattern) => pattern.test(clean));
}

// ── the tree source ───────────────────────────────────────────────────────────────────────
//
// The CANDIDATE commit is the ONLY source of truth for a tree's CONTENTS. `cwd`/`treeDir` name the
// caller's checkout, which sits on whatever branch and dirty state it happens to be in — and the smoke
// used to read four tree-relative inputs off ITS disk: the exclude list, the fragment loaders, the
// dependents and the overlay's sibling links. A submitter whose branch predates the exclude file
// therefore had none, so `packages/agent/agent.js` — excluded on main because it exits 78 on
// the overlay's symlinked `package.json`, by design — was required and the train was refused for a
// fact about the CALLER's working files, never about the tree being landed. Every read below now goes through `runGitRaw`, this module's one git
// seam (the same one `changedFiles`/`showFile` already use).
//
// Cost: ONE `git ls-tree -r` per smoke run (lazily, only when a tree-relative read happens), one
// `git grep` for the dependents, and a `git show` only for a file actually written or read. The
// listing is cached on the source object, so the run pays for it once.
function makeTreeSource(cwd, candidate) {
  let paths = null;
  let present = null;
  const listing = () => {
    if (paths) return paths;
    // `--full-tree`: without it git prints paths relative to `cwd`'s own prefix, and every path this
    // module compares (`COVERED_PATTERNS`, `EXCLUDE_REL`, `DEPENDENT_ROOT_DIRS`) is repository-root
    // relative — a smoke run from a subdirectory would silently match nothing.
    const res = runGitRaw(cwd, ['ls-tree', '-r', '--full-tree', '--name-only', '-z', String(candidate)]);
    if (res.status !== 0) {
      const error = new Error(`git ls-tree ${candidate} failed in ${cwd}: ${res.stderr.trim().slice(0, 300)}`);
      error.code = 'ls_tree_failed';
      throw error;
    }
    paths = res.stdout.split('\0').filter(Boolean);
    return paths;
  };
  // Membership is "the candidate carries this path": a blob, or a DIRECTORY that a candidate path
  // lives under. The directory half is what lets an overlay keep the shape of the tree — a sibling
  // directory is linked only when the candidate has content inside it.
  const membership = () => {
    if (present) return present;
    present = new Set();
    for (const rel of listing()) {
      present.add(rel);
      for (const dir of ancestorDirs(rel)) present.add(dir);
    }
    return present;
  };
  return {
    cwd,
    candidate,
    listing,
    has: (rel) => membership().has(String(rel || '').replace(/\\/g, '/')),
    // The candidate bytes of one file, straight from the object store. A path the candidate does not
    // carry is a refusal at the caller, never a silently smaller check set.
    read(rel) {
      const res = runGitRaw(cwd, ['show', `${candidate}:${rel}`]);
      if (res.status !== 0) {
        const error = new Error(`git show ${candidate}:${rel} failed in ${cwd}: ${res.stderr.trim().slice(0, 300)}`);
        error.code = 'show_failed';
        throw error;
      }
      return res.stdout;
    },
  };
}

// A split-file fragment, proven by its loader existing beside it: `<dir>/<name>/{parts,init}/x.js`
// with `<dir>/<name>.js` in the tree. Only that shape is skipped — a `parts` directory with no loader
// beside it is an ordinary module and is checked. With a `source`, "in the tree" means "in the
// candidate"; without one (an explicit `files` set and no candidate) the tree on disk is all there is.
function isFragment(treeDir, rel, source = null) {
  const segments = String(rel || '').split('/');
  for (let index = 1; index < segments.length - 1; index += 1) {
    if (!FRAGMENT_SEGMENTS.includes(segments[index])) continue;
    const loader = `${segments.slice(0, index).join('/')}.js`;
    try {
      // With a `source` the question is asked of the CANDIDATE and the caller's disk is never
      // consulted — its answer would be about a branch that is not being landed.
      if (source) {
        if (source.has(loader)) return true;
        continue;
      }
      if (fs.statSync(path.join(treeDir || process.cwd(), loader)).isFile()) return true;
    } catch (error) {
      /* expected: no loader beside it — the file is an ordinary module ruled on its own merits */
      continue;
    }
  }
  return false;
}

// The exclude list (`{file, reason}`): modules with load-time side effects that must never be
// required from a smoke. Read from the CANDIDATE (`git show <candidate>:<EXCLUDE_REL>`), not from the
// caller's working files: a submitter whose branch predates the list has none, and the modules the
// list exists for are exactly the ones that are excluded on the tree being landed. A missing path
// means "nothing is excluded" (the same rule as an unreadable list), and malformed JSON keeps today's
// behaviour — the whole read is one try, so a parse failure is an empty list too.
function readExclude(treeDir, source = null) {
  if (source) {
    try {
      return excludeRows(JSON.parse(source.read(EXCLUDE_REL)));
    } catch (error) {
      /* expected: the candidate carries no exclude list — nothing is excluded */
      return [];
    }
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(treeDir || process.cwd(), EXCLUDE_REL), 'utf8'));
    return excludeRows(parsed);
  } catch (error) {
    /* expected: no exclude list in this tree (a fixture repo, or an export) — nothing is excluded */
    return [];
  }
}

// The list's rows, from whatever was parsed: `{file, reason}`, `/`-joined paths, nothing else. A
// value that is not an array is an empty list, exactly like an unreadable one.
function excludeRows(parsed) {
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter((row) => row && typeof row.file === 'string' && row.file)
    .map((row) => ({ file: row.file.replace(/\\/g, '/'), reason: String(row.reason || '') }));
}

// The files `base..candidate` changed, added or copied, repo-relative, as git spells them. A
// rewritten/deleted path is NOT in the list: `--diff-filter=ACMR` drops `D`, because a module that
// no longer exists cannot be required from the candidate tree.
function changedFiles(cwd, base, candidate) {
  if (!base || !candidate) return [];
  const res = runGitRaw(cwd, ['diff', '--name-only', '--diff-filter=ACMR', String(base), String(candidate)]);
  if (res.status !== 0) {
    const error = new Error(`git diff ${base}..${candidate} failed in ${cwd}: ${res.stderr.trim().slice(0, 300)}`);
    error.code = 'diff_failed';
    throw error;
  }
  return res.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
}

// Every module in the tree that DIRECTLY requires one of `targets` (one extra level). Only
// relative specifiers are followed: a package name cannot name a file the change touched. With a
// `source`, both the candidate FILES and their CONTENTS come from the candidate commit: the file set
// is the candidate's listing (a dependent the caller's branch still has but the candidate dropped is
// not a dependent of the tree being landed), and the bodies of the few that mention a target's name
// are read one `git show` at a time.
function dependents(treeDir, targets, source = null) {
  const wanted = new Set(targets);
  if (!wanted.size) return [];
  const found = new Set();
  if (source) {
    const candidates = new Set(listDependentCandidatesIn(source));
    for (const rel of grepMentioning(source, wanted)) {
      if (!candidates.has(rel) || wanted.has(rel)) continue;
      try {
        if (matchesTargets(source.read(rel), treeDir, rel, wanted, source)) found.add(rel);
      } catch (error) {
        /* expected: a path the candidate's own listing named but cannot be read (a gitlink, a file
           removed between the listing and the read) names nothing — the next sweep sees the tree as
           it is */
        continue;
      }
    }
    return [...found].sort();
  }
  for (const rel of listDependentCandidates(treeDir)) {
    if (wanted.has(rel)) continue;
    let text;
    try {
      text = fs.readFileSync(path.join(treeDir, rel), 'utf8');
    } catch (error) {
      /* expected: an unreadable/vanished file names nothing — the next sweep sees the tree as it is */
      continue;
    }
    if (matchesTargets(text, treeDir, rel, wanted, null)) found.add(rel);
  }
  return [...found].sort();
}

// The shared match: does this file's text name one of `wanted` through a relative `require`?
function matchesTargets(text, treeDir, rel, wanted, source) {
  RELATIVE_REQUIRE_RE.lastIndex = 0;
  let match;
  while ((match = RELATIVE_REQUIRE_RE.exec(text))) {
    if (resolvesToTreePath(treeDir, rel, match[2], wanted, source)) return true;
  }
  return false;
}

// The name tokens a dependent must CONTAIN to be able to name `rel` at all. A relative specifier
// spells the file itself (`./good`, `./good.js`) or, for a directory index, the directory
// (`./good` for `good/index.js`) — never anything else, so these tokens are a sound prefilter for the
// `require(...)` match below.
function mentionTokens(rel) {
  const base = path.posix.basename(rel);
  const tokens = [base.endsWith('.js') ? base.slice(0, -3) : base];
  if (base === 'index.js') {
    const dir = path.posix.basename(path.posix.dirname(rel));
    if (dir && dir !== '.' && dir !== '/') tokens.push(dir);
  }
  return tokens.filter(Boolean);
}

// The candidate files that mention one of the targets' names: ONE `git grep -l -E` over the same
// directories `listDependentCandidates` walks. It can only narrow the read set — the `require(...)`
// match decides — so a token that misses costs a miss, and a token that over-matches costs a read.
function grepMentioning(source, wanted) {
  const tokens = new Set();
  for (const rel of wanted) for (const token of mentionTokens(rel)) tokens.add(token);
  if (!tokens.size) return [];
  // The pattern asks for the token inside a `require(…)` SPECIFIER — `[^'"]*` cannot cross the
  // closing quote — because a bare token also matches prose, while a specifier match is far narrower.
  // It is still a superset of what the
  // `require(...)` match below can accept, so it can only narrow the read set.
  const alternation = [...tokens].sort().map(escapeRe).join('|');
  const pattern = `require\\(\\s*['"][^'"]*(${alternation})`;
  // `:(top)` prefixes the pathspecs with the repository root and `--full-name` makes the output
  // relative to it: both are root-relative here, whatever directory the caller ran from.
  const dirs = [...new Set([...DEPENDENT_ROOT_DIRS, CTM_DIR, AGENT_DIR])].map((dir) => `:(top)${dir}`);
  const res = runGitRaw(source.cwd, ['grep', '--full-name', '-l', '-E', '-e', pattern, String(source.candidate), '--', ...dirs]);
  // git-grep's own contract: 0 = matched, 1 = nothing matched, anything else is an error.
  if (res.status === 1) return [];
  if (res.status !== 0) {
    const error = new Error(`git grep failed in ${source.cwd}: ${res.stderr.trim().slice(0, 300)}`);
    error.code = 'grep_failed';
    throw error;
  }
  const out = [];
  for (const line of res.stdout.split('\n')) {
    const entry = line.trim();
    if (!entry) continue;
    // `<commit>:<path>` — a path may itself contain a colon, so only the first one separates.
    const colon = entry.indexOf(':');
    if (colon === -1) continue;
    out.push(entry.slice(colon + 1));
  }
  return out;
}

// The files a dependent can be: everything under the runtime lib trees, plus the top-level project
// scripts (`<ctm>/server.js` and friends).
function listDependentCandidates(treeDir) {
  const out = [];
  for (const dir of DEPENDENT_ROOT_DIRS) walkJs(path.join(treeDir, dir), dir, out);
  for (const project of [CTM_DIR, AGENT_DIR]) {
    let entries;
    try {
      entries = fs.readdirSync(path.join(treeDir, project), { withFileTypes: true });
    } catch (error) {
      /* expected: this project is absent from the tree — nothing to scan */
      continue;
    }
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.js')) out.push(`${project}/${entry.name}`);
    }
  }
  return out;
}

// The same candidate set, from the candidate's listing instead of the filesystem. The rules mirror
// `walkJs` exactly (a `node_modules` or dot DIRECTORY is skipped; a dotfile is not).
function listDependentCandidatesIn(source) {
  const top = new Set([CTM_DIR, AGENT_DIR]);
  const out = [];
  for (const rel of source.listing()) {
    if (!rel.endsWith('.js')) continue;
    const segments = rel.split('/');
    let skipped = false;
    for (let index = 0; index < segments.length - 1; index += 1) {
      if (segments[index] === 'node_modules' || segments[index].startsWith('.')) { skipped = true; break; }
    }
    if (skipped) continue;
    if (DEPENDENT_ROOT_DIRS.some((dir) => rel.startsWith(`${dir}/`))) { out.push(rel); continue; }
    if (segments.length === 2 && top.has(segments[0])) out.push(rel);
  }
  return out;
}

function walkJs(current, relDir, out) {
  let entries;
  try {
    entries = fs.readdirSync(current, { withFileTypes: true });
  } catch (error) {
    /* expected: the directory does not exist in this tree — nothing under it to scan */
    return;
  }
  for (const entry of entries) {
    const rel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      walkJs(path.join(current, entry.name), rel, out);
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      out.push(rel);
    }
  }
}

// Node's CJS resolution for a relative specifier, as a membership test against the changed set: the
// path itself, +.js/.json/.cjs/.mjs, and <path>/index.js. (The equivalent helper that lives outside the
// OSS export cannot be required here: a lib/landing module that reached into it would break the
// export.) With a `source`, the resolved path must also EXIST in the candidate — existence is a fact
// about the tree being landed, never about the caller's disk.
function resolvesToTreePath(treeDir, fromFile, spec, wanted, source = null) {
  const abs = path.resolve(path.dirname(path.join(treeDir, fromFile)), spec);
  for (const candidate of [abs, `${abs}.js`, `${abs}.json`, `${abs}.cjs`, `${abs}.mjs`, path.join(abs, 'index.js')]) {
    const rel = path.relative(treeDir, candidate).replace(/\\/g, '/');
    if (!wanted.has(rel)) continue;
    if (!source || source.has(rel)) return true;
  }
  return false;
}

// The candidate bytes of one file, straight from the object store. The caller keeps every path it
// was handed: a `git show` that fails here is a refusal, never a silently smaller check set.
function showFile(cwd, candidate, rel) {
  const res = runGitRaw(cwd, ['show', `${candidate}:${rel}`]);
  if (res.status !== 0) {
    const error = new Error(`git show ${candidate}:${rel} failed in ${cwd}: ${res.stderr.trim().slice(0, 300)}`);
    error.code = 'show_failed';
    throw error;
  }
  return res.stdout;
}

// --- dependencies --------------------------------------------------------------------------------
//
// Node reports a package it cannot resolve as `Cannot find module '<specifier>'` + a `Require stack:`
// tail; the runner keeps the first line, which is all this needs.

const MODULE_NOT_FOUND_RE = /^Cannot find module '([^']+)'/;

// The bare PACKAGE a specifier names (`better-sqlite3`, `@scope/name` for `@scope/name/sub`), or null
// when the specifier is a path into the tree/box (`./x`, `../x`, `/x`, `C:\x`) — a path that does not
// resolve is a broken tree, never a missing dependency.
function packageNameOf(specifier) {
  const clean = String(specifier || '');
  if (!clean) return null;
  if (clean.startsWith('.')) return null;
  if (path.isAbsolute(clean)) return null;
  if (/^[A-Za-z]:[\\/]/.test(clean)) return null;
  const segments = clean.split('/');
  if (clean.startsWith('@')) return segments.length >= 2 && segments[1] ? `${segments[0]}/${segments[1]}` : null;
  return segments[0] || null;
}

// The package a load failure names, when it names one at all: null for a `node:` builtin (which
// cannot be missing) and null for every path-shaped specifier.
function missingPackage(error) {
  const match = MODULE_NOT_FOUND_RE.exec(String(error || '').trim());
  if (!match) return null;
  if (match[1].startsWith('node:')) return null;
  return packageNameOf(match[1]);
}

// Where a `node_modules` can be borrowed from, best first: the MAIN worktree (the checkout that owns
// the install — a linked worktree has none), then the tree under test, then the repository `cwd` when
// the caller passed a different `treeDir`. `mainWorktreeOf` falls back to its own argument outside a
// repository, so a fixture tree simply resolves to itself.
function dependencySources(cwd, treeDir) {
  const out = [];
  for (const dir of [mainWorktreeOf(cwd), treeDir, cwd]) {
    if (typeof dir === 'string' && dir && !out.includes(dir)) out.push(dir);
  }
  return out;
}

// Link the `node_modules` of ONE overlay directory level, and record the directory it came from. The
// first source that carries it wins, so the main checkout's install beats a stale one in the tree
// under test. A level with no install anywhere is left alone — Node then resolves exactly as it would
// in that checkout.
function linkDependencies({ sources, tree, dir, deps }) {
  const rel = dir ? `${dir}/node_modules` : 'node_modules';
  const link = path.join(tree, rel);
  if (fs.existsSync(link)) return;
  for (const source of sources) {
    const candidate = path.join(source, rel);
    let stat;
    try {
      stat = fs.statSync(candidate);
    } catch (error) {
      /* expected: this checkout has no install at this level — the common case in a linked worktree */
      continue;
    }
    if (!stat.isDirectory()) continue;
    try {
      fs.symlinkSync(candidate, link, 'dir');
      deps.push(candidate);
    } catch (error) {
      /* expected: a concurrent writer created the same entry — the entry exists, which is all this
         needs; a reader that finds it missing reports the module as unloadable */
    }
    return;
  }
}

// Is this package installed in any `node_modules` the overlay linked? `deps` holds the directories
// that were linked, so "not installed" means "not resolvable from anywhere on this box" — the
// condition under which a missing module is an environment fact rather than a broken tree.
function packageInstalled(pkg, deps) {
  return deps.some((dir) => {
    try {
      return fs.statSync(path.join(dir, pkg)).isDirectory();
    } catch (error) {
      /* expected: not in this node_modules — the next one is asked */
      return false;
    }
  });
}

// The tree's workspace packages (`name -> directory`), from each workspace's own `package.json`, so a
// bare `require('@scope/name/…')` in the smoke child can be pointed at the OVERLAY's own copy.
//
// Why: npm/pnpm install a workspace as a SYMLINK under the root `node_modules`
// (`node_modules/@scope/name -> ../../packages/name`). The overlay links that `node_modules`, so under
// `--preserve-symlinks` the loaded module keeps the path `<overlay>/node_modules/@scope/name/x.js` —
// and a relative require that climbs out of the workspace to the repository root (`../../tools/…`, as
// `packages/shared/brand-family.js` does) then resolves to `<overlay>/node_modules/tools/…` and fails.
// The rewrite makes the module load from `<overlay>/<dir>/…`, inside the overlay tree, where the same
// relative require resolves against the overlay root. The directory/name pair is read from the
// CANDIDATE when there is one (the candidate is the tree), the caller's disk otherwise; a tree
// that declares no workspaces yields an empty map and the child behaves exactly as before.
function workspacePackageDirs({ treeDir, source }) {
  const readJson = (rel) => {
    try {
      let text = null;
      if (source) {
        if (source.has(rel)) text = source.read(rel);
      } else {
        const abs = path.join(treeDir, rel);
        if (fs.existsSync(abs)) text = fs.readFileSync(abs, 'utf8');
      }
      return text === null ? null : JSON.parse(text);
    } catch (error) {
      /* expected: a missing or malformed package.json names no workspace — the map simply omits it */
      return null;
    }
  };
  const rootPkg = readJson('package.json');
  const raw = rootPkg ? rootPkg.workspaces : null;
  const patterns = Array.isArray(raw) ? raw : raw && Array.isArray(raw.packages) ? raw.packages : [];
  const map = {};
  for (const pattern of patterns) {
    if (typeof pattern !== 'string' || !pattern) continue;
    for (const dir of expandWorkspacePattern(pattern, { source, treeDir })) {
      const pkg = readJson(`${dir}/package.json`);
      if (pkg && typeof pkg.name === 'string' && pkg.name) map[pkg.name] = dir;
    }
  }
  return map;
}

// The directories one `workspaces` entry names: an exact directory, or npm's trailing-`/*` form
// (`packages/*`). Any other glob shape is not expanded — an empty list, never a guess about a
// directory the manifest did not name.
function expandWorkspacePattern(pattern, { source, treeDir }) {
  const clean = String(pattern).replace(/\\/g, '/').replace(/\/+$/, '');
  const star = clean.indexOf('*');
  if (star === -1) return clean ? [clean] : [];
  if (star !== clean.length - 1 || clean[star - 1] !== '/') return [];
  const parent = clean.slice(0, star - 1);
  const names = new Set();
  if (source) {
    const prefix = parent ? `${parent}/` : '';
    for (const rel of source.listing()) {
      if (!rel.startsWith(prefix)) continue;
      const rest = rel.slice(prefix.length);
      const name = rest.split('/')[0];
      // Only a DIRECTORY child shares the glob: a file directly under `parent` is not a workspace.
      if (name && rest.includes('/')) names.add(name);
    }
  } else {
    try {
      for (const entry of fs.readdirSync(path.join(treeDir, parent || '.'), { withFileTypes: true })) {
        if (entry.isDirectory()) names.add(entry.name);
      }
    } catch (error) {
      /* expected: this tree has no directory under the pattern — no workspaces to map */
      return [];
    }
  }
  return [...names].sort().map((name) => (parent ? `${parent}/${name}` : name));
}

// The one line the callers print for a run that skipped modules: packages first (that is the fact to
// act on), then the files, both bounded so a large diff still prints one readable line.
function warningLine(skipped) {
  const packages = [...new Set(skipped.map((entry) => entry.package))];
  const files = skipped.map((entry) => entry.file);
  return `module load smoke: ${skipped.length} module(s) NOT loaded — dependencies not installed on this box (${packages.join(', ').slice(0, 200)}); not a refusal: ${files.join(', ').slice(0, 300)}`;
}

// The overlay's own root directory. `os.tmpdir()` is what a caller's TMPDIR said and may name a
// directory that no longer exists (a recycled worker/lease dir), so the
// base is created first and `/tmp` is the fallback: a smoke that cannot make its own temp directory
// would otherwise report a REFUSAL for a tree it never looked at.
function makeOverlayRoot() {
  let lastError = null;
  for (const base of [os.tmpdir(), '/tmp']) {
    try {
      fs.mkdirSync(base, { recursive: true });
      return fs.mkdtempSync(path.join(base, 'ctm-module-load-smoke-'));
    } catch (error) {
      /* expected: this base is unusable (TMPDIR points into a removed directory, or is not writable)
         — the next base is tried, and if none works the last error is the caller's report */
      lastError = error;
    }
  }
  throw lastError;
}

// The overlay: a fresh directory carrying the candidate bytes of `files`, with every OTHER entry of
// every directory on the way to them symlinked back into `treeDir` — unless the entry's bytes are not
// the candidate's, in which case the CANDIDATE's bytes are written there (`differs`). `copies` are
// files whose bytes did NOT change but which are loaded from inside the overlay too (one-level
// dependents): they are written, never symlinked, so their own `require`s resolve through the
// overlay's `node_modules` as well rather than through the temp parents of a symlink's real path.
// Deleting the overlay is the caller's job (one rm of the temp root). A failure inside is the
// caller's too — this only reports it. Returns the `deps` directories linked in, which
// `moduleLoadSmoke` uses to tell a missing dependency from a broken module.
function buildOverlay({ treeDir, cwd, candidate, files, copies = [], differs = null, source = null }) {
  const root = makeOverlayRoot();
  const tree = path.join(root, 'tree');
  const deps = [];
  const notes = [];
  const provided = [...new Set([...files, ...copies])];
  const has = source ? (rel) => source.has(rel) : null;
  // The candidate bytes of one path, written where the overlay wants them. The parameter is spelled
  // `file` (the overlay's own word for a tree-relative path) throughout.
  // Paths `prefetchFromCandidate` already wrote (in ONE git pass, before anything was linked).
  let prefetched = new Set();
  const materialize = (file) => {
    if (prefetched.has(file)) return;
    const dest = path.join(tree, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, showFile(cwd, candidate, file));
  };
  try {
    fs.mkdirSync(tree, { recursive: true });
    const dirs = new Set(['']);
    for (const file of provided) {
      for (const dir of ancestorDirs(file)) dirs.add(dir);
    }
    // A directory that holds ANY path the caller's tree does not
    // share with the candidate (`differs`: changed, added or deleted in the candidate) is a REAL
    // directory in the overlay, never one symlink into the caller's tree. Otherwise every entry under
    // it is the CALLER's: a file the candidate added beside older siblings (live:
    // `packages/ctm/lib/migrations/v63-conversation-origin-custody.js`, required by a changed
    // `lib/hosted-sync-worker.js`) was invisible, and a candidate-changed file there kept stale bytes.
    // Inside such a directory the per-entry rules below apply as they always did. `realDirs` is passed
    // to linkSiblings so that none of these directories is ever symlinked first: a later mkdir/write
    // under a symlink would land in the caller's real worktree.
    const realDirs = new Set();
    for (const file of (differs || [])) {
      for (const dir of ancestorDirs(file)) {
        dirs.add(dir);
        realDirs.add(dir);
      }
    }
    // A caller far behind the candidate can differ on thousands of paths, and one
    // `git show` each is slow. They are written in one pass instead, into the still-EMPTY tree
    // (so no symlink exists yet that a write could follow into the caller's worktree): a scratch index
    // of the candidate, then `checkout-index` of exactly the paths the candidate carries. Any failure
    // leaves `prefetched` empty and the per-file path below writes them as before.
    if (source) {
      prefetched = prefetchFromCandidate({
        cwd, candidate, tree, root,
        paths: [...new Set([...(differs || []), ...provided])].filter((rel) => source.has(rel)),
      });
    }
    const sources = dependencySources(cwd, treeDir);
    // The candidate's own entries, by directory: a caller on an older branch is missing files the
    // candidate carries, and those are not in its `readdir` at all — the overlay has to materialize
    // them or a checked module's own relative require would not resolve. One pass over the listing
    // already fetched, so this costs no git call. The directory half of the same pass is what lets a
    // candidate-only DIRECTORY be materialized as a whole subtree.
    const filesByDir = new Map();
    const dirsByDir = new Map();
    if (source) {
      for (const rel of source.listing()) {
        const parts = rel.split('/');
        for (let index = 0; index < parts.length - 1; index += 1) {
          const parent = index === 0 ? '' : parts.slice(0, index).join('/');
          let children = dirsByDir.get(parent);
          if (!children) { children = new Set(); dirsByDir.set(parent, children); }
          children.add(parts[index]);
        }
        const parent = parts.length === 1 ? '' : parts.slice(0, -1).join('/');
        const list = filesByDir.get(parent);
        if (list) list.push(rel);
        else filesByDir.set(parent, [rel]);
      }
    }
    const candidateEntries = source ? (dir) => filesByDir.get(dir) || [] : null;
    const candidateDirs = source ? (dir) => [...(dirsByDir.get(dir) || [])] : null;
    // Every file the candidate carries under a directory, recursively — the subtree of a directory
    // the caller's tree does not have at all. Walks the cached listing, so it costs no git call.
    const subtreeFiles = (dir) => {
      const out = [];
      const walk = (current) => {
        for (const name of dirsByDir.get(current) || []) walk(`${current}/${name}`);
        for (const file of filesByDir.get(current) || []) out.push(file);
      };
      walk(dir);
      return out;
    };
    // A whole candidate-only subtree, written from the candidate. The cost is the subtree's own size
    // (one `git show` per file), so a large one is reported once rather than silently paid for.
    const materializeSubtree = (dir) => {
      const files = subtreeFiles(dir);
      for (const file of files) materialize(file);
      if (files.length > CANDIDATE_SUBTREE_NOTE_FILES) {
        notes.push(`module load smoke: materialized the candidate-only directory ${dir} (${files.length} files) from ${candidate}`);
      }
      return files.length;
    };
    // Shallowest first, so a real directory is always there before its own entries are linked. The
    // tree ROOT (`''`) is one of them: `packages/ctm/lib/landing/x.js` reaches
    // `../../../shared/…` and every package name resolves through a `node_modules` at one of the
    // levels above it, so the root's entries must be visible from the overlay too.
    for (const dir of [...dirs].sort((a, b) => a.split('/').length - b.split('/').length)) {
      fs.mkdirSync(path.join(tree, dir), { recursive: true });
      // Dependencies first: the install found here wins over the tree's own entry, which `linkSiblings`
      // would otherwise link (and which a linked worktree does not have at all).
      linkDependencies({ sources, tree, dir, deps });
      linkSiblings({ treeDir, tree, dir, files: provided, differs, has, materialize, candidateEntries, candidateDirs, materializeSubtree, realDirs });
    }
    const copied = new Set(copies);
    for (const file of provided) {
      // A COPY the candidate does not carry (a path the tree still has and the candidate dropped) is
      // never materialized: the overlay is the CANDIDATE's tree, not the caller's. An explicitly
      // requested `files` entry is not filtered — a path the smoke was told to check that cannot be
      // read has to be a refusal, not a silently smaller check set.
      if (copied.has(file) && has && !has(file)) continue;
      materialize(file);
    }
  } catch (error) {
    fs.rmSync(root, { recursive: true, force: true });
    throw error;
  }
  return { root, tree, deps, notes };
}

// Below this many paths the per-file `git show` is cheaper than building a scratch index.
const PREFETCH_MIN_PATHS = 32;

// The candidate's bytes for `paths`, written into `tree` by git itself: `read-tree <candidate>` into a
// scratch index under the overlay root (never the repository's own index), then `checkout-index -f
// --stdin` with `tree` as the work tree. Binary-safe and one process for any number of paths. Returns
// the set it wrote, or an empty set when it did not run or failed (the caller then writes per file).
function prefetchFromCandidate({ cwd, candidate, tree, root, paths }) {
  if (!candidate || paths.length < PREFETCH_MIN_PATHS) return new Set();
  const env = { GIT_INDEX_FILE: path.join(root, 'prefetch.index') };
  const read = runGitRaw(cwd, ['read-tree', String(candidate)], { env });
  if (read.status !== 0) return new Set();
  const checkout = runGitRaw(cwd, ['--work-tree', tree, 'checkout-index', '-f', '--stdin'], {
    env, input: `${paths.join('\n')}\n`,
  });
  if (checkout.status !== 0) return new Set();
  return new Set(paths);
}

// A candidate-only subtree larger than this is still materialized; it is REPORTED once, in the
// smoke's `notes`, so a large cost is visible rather than silent.
const CANDIDATE_SUBTREE_NOTE_FILES = 400;

// Every path whose bytes the CALLER's tree does not share with the candidate: the branch delta, the
// tree's uncommitted edits (staged and unstaged alike) and today's `base..candidate` set — one
// `git -C <tree> diff --name-only <candidate>` answers the first two in one call (a worktree diff
// against a commit is exactly "what this checkout shows that the commit does not", both the committed
// delta and the dirty edits; untracked files are not part of it, and an untracked file is not in the
// candidate either, so nothing is lost). Those paths are WRITTEN from the candidate; everything else
// may stay a symlink into the tree.
function differingPaths({ cwd, treeDir, candidate, files }) {
  const out = new Set(files);
  // `--no-renames`: a rename then reads as an add plus a delete, one path per line, which is what this
  // set is for (a member of a rename pair either exists in the candidate or does not).
  const res = runGitRaw(cwd, ['-C', treeDir, 'diff', '--name-only', '--no-renames', String(candidate)]);
  // A tree that is not a repository at all (`treeDir` outside one) has no delta to speak of; the
  // candidate's own `base..candidate` set still stands. Never a refusal: the smoke's verdict is about
  // the candidate's bytes, and those are unaffected.
  if (res.status !== 0) return out;
  for (const line of res.stdout.split('\n')) {
    const rel = line.trim();
    if (rel) out.add(rel);
  }
  return out;
}

function ancestorDirs(file) {
  const dirs = [];
  let rel = path.posix.dirname(file);
  while (rel && rel !== '.' && rel !== '/') {
    dirs.push(rel);
    rel = path.posix.dirname(rel);
  }
  return dirs;
}

// Everything in `<treeDir>/<dir>` that this overlay does not itself provide (neither a changed file
// nor a directory on the way to one) becomes a symlink — unless the candidate does not carry it (a
// stale file the caller's branch still has is never linked, so nothing can load bytes the candidate
// deleted) or its bytes differ from the candidate's (`differs`), in which case the candidate's bytes
// are materialized instead. `dir` may be the tree root (`''`), where `.git` is deliberately left out:
// a module loaded here must never be able to reach the real repository's git dir through its own cwd.
function linkSiblings({ treeDir, tree, dir, files, differs = null, has = null, materialize, candidateEntries = null, candidateDirs = null, materializeSubtree = null, realDirs = null }) {
  const provided = new Set(files);
  for (const file of files) for (const ancestor of ancestorDirs(file)) provided.add(ancestor);
  // A directory holding a path that differs from the candidate is built entry by entry (buildOverlay
  // visits it as one of its own `dirs`), so it is never linked here.
  for (const rel of (realDirs || [])) provided.add(rel);
  const seen = new Set();
  let entries = null;
  try {
    entries = fs.readdirSync(path.join(treeDir, dir), { withFileTypes: true });
  } catch (error) {
    /* expected: the tree does not carry this directory (a candidate-only path) — its own entries are
       materialized from the candidate below */
    entries = null;
  }
  // A DIRECTORY the candidate has at this level and the caller's tree does not (or has as a file): its
  // whole subtree comes from the candidate, recursively, so a module that requires `./newdir/deep/mod`
  // resolves even though the caller's branch has never heard of `newdir`. Done before the tree's own
  // entries, so the tree's stale entry at that path is never linked over it.
  const subtreeDirs = new Set();
  if (candidateDirs && materializeSubtree) {
    for (const name of candidateDirs(dir)) {
      const inTree = (entries || []).find((entry) => entry.name === name);
      if (inTree && inTree.isDirectory()) continue;
      const rel = dir ? `${dir}/${name}` : name;
      subtreeDirs.add(rel);
      materializeSubtree(rel);
    }
  }
  for (const entry of (entries || [])) {
    const rel = dir ? `${dir}/${entry.name}` : entry.name;
    seen.add(rel);
    if (provided.has(rel)) continue;
    if (dir === '' && entry.name === '.git') continue;
    if (subtreeDirs.has(rel)) continue;
    if (has && !has(rel)) continue;
    if (differs && differs.has(rel) && !entry.isDirectory()) {
      materialize(rel);
      continue;
    }
    const link = path.join(tree, rel);
    if (fs.existsSync(link)) continue;
    try {
      fs.symlinkSync(path.join(treeDir, rel), link, entry.isDirectory() ? 'dir' : 'file');
    } catch (error) {
      /* expected: a concurrent writer created the same entry — the entry exists, which is all this
         needs; a reader that finds it missing reports the module as unloadable */
    }
  }
  // Files the CANDIDATE carries at this level and the caller's tree does not: a tree behind the
  // candidate simply has no entry for them, so the readdir above never sees them — the overlay writes
  // the candidate's bytes, or a checked module's own relative require would not resolve.
  for (const rel of (candidateEntries ? candidateEntries(dir) : [])) {
    if (seen.has(rel) || provided.has(rel)) continue;
    materialize(rel);
  }
}

// One child, one JSON line. The timeout is the child's whole budget: it is killed, and the smoke
// reports `timeout` rather than waiting on a module that will never finish loading.
//
// `--preserve-symlinks` is LOAD-BEARING: every unchanged sibling in the overlay is a symlink into the
// tree under test, and Node resolves a symlinked module to its REAL path — so without the flag a
// module imported from the overlay resolves ITS imports against the worktree the symlink points at,
// where `node_modules` is missing entirely (a bare dependency (`better-sqlite3`, `marked`,
// `parse5`, `strip-ansi` and others) fails with `Cannot find module`, naming
// `<worktree>/packages/ctm/lib/<x>.js` in their require stacks). With it, resolution follows
// the OVERLAY path, which is where the dependency links live.
//
// The child's env is MINIMAL on purpose (a module with load-time side effects must not touch real state): HOME/TMPDIR
// point at the overlay, so a module that opens a DB or writes a cache writes into a temp directory
// that is removed, and the caller's own role/session variables (a role variable meant for a
// different process must not decide the verdict). PATH is kept so
// a module that shells out still finds its tools.
function runChild({ runner, payloadPath, cwd, timeoutMs, home }) {
  return new Promise((resolve, reject) => {
    let timedOut = false;
    let timer = null;
    const child = processLaunch.execFile(process.execPath, ['--preserve-symlinks', runner, payloadPath], {
      cwd,
      env: {
        PATH: process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin',
        HOME: home,
        TMPDIR: home,
        LAND_MODULE_LOAD_SMOKE: '1',
        // This child is neither CTM's server nor the Memda daemon, and both projects' embedded-DB
        // guards refuse to load in a role they were not started for. The guards' own
        // documented escape hatches are the honest way to say so — the data dir is a temp HOME, so
        // what opens is a scratch DB in a directory that is removed.
        CTM_ALLOW_EMBEDDED_TASK_DB_IN_MEMDA: '1',
        MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM: '1',
      },
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      clearTimeout(timer);
      // A child that STARTED and exited non-zero (or was killed by the timer) still produced output:
      // the verdict comes from stdout. Only a launch that never started is an error — node gives it a
      // string code (ENOENT/EACCES) and no exit code or signal.
      if (error && !timedOut && typeof error.code === 'string' && error.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && !error.signal) {
        reject(Object.assign(new Error(`smoke child could not start: ${error.message}`), { code: 'smoke_spawn_failed' }));
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || ''), timedOut });
    });
    timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
  });
}

// The verdict from the child's output: the LAST line that parses as the runner's own JSON object
// (a required module may print its own lines first, and the smoke must not read those as a verdict).
function parseVerdict(stdout) {
  const lines = String(stdout || '').split('\n').map((line) => line.trim()).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (!lines[index].startsWith('{')) continue;
    try {
      const parsed = JSON.parse(lines[index]);
      if (parsed && Array.isArray(parsed.modules)) return parsed.modules;
    } catch (error) {
      /* expected: not the verdict line (a module's own output) — keep looking upwards */
      continue;
    }
  }
  return null;
}

/**
 * Require every runtime module the candidate tree changed, in a child process.
 *
 * @param {object} options
 * @param {string} [options.cwd]        the repository to read `base..candidate` and the file bytes from
 * @param {string} [options.treeDir]    the tree whose unchanged files resolve imports (default `cwd`)
 * @param {string} [options.base]       the commit the candidate is compared against
 * @param {string} [options.candidate]  the commit being loaded
 * @param {string[]} [options.files]    an explicit check set, overriding `base..candidate`
 * @param {number} [options.timeoutMs]  the child's whole budget (default 60 s)
 * @param {Array} [options.exclude]     the exclude list (default: this tree's lint file)
 * @returns {Promise<{ok:boolean, checked:number, failures:Array<{file:string,error:string}>,
 *   ms:number, files:string[], modules:Array<{file:string,ms:number}>,
 *   skipped:Array<{file:string,package:string}>, warning:string|null,
 *   skipReason:'flag_off'|'no_candidate'|null, error?:string}>}
 *   `failures` is what refuses the move; `skipped` (with its `warning` line) names the modules that
 *   were NOT loaded because their dependencies are not installed on this box — an environment fact
 *   that does not refuse (`deps_missing`).
 */
async function moduleLoadSmoke({
  cwd = process.cwd(),
  treeDir = null,
  base = null,
  candidate = null,
  files = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  exclude = null,
} = {}) {
  const started = Date.now();
  const tree = treeDir || cwd;
  const empty = { ok: true, checked: 0, failures: [], files: [], modules: [], ms: 0, skipped: [], warning: null, skipReason: null, notes: [] };
  if (!smokeEnabled()) return { ...empty, skipReason: 'flag_off' };
  if (!files && (!base || !candidate)) return { ...empty, skipReason: 'no_candidate' };

  let changed;
  try {
    changed = files || changedFiles(cwd, base, candidate);
  } catch (error) {
    // FAIL CLOSED: a diff that cannot be read is not evidence that nothing changed.
    return { ok: false, checked: 0, failures: [], files: [], modules: [], ms: Date.now() - started, error: error.code || 'diff_failed' };
  }

  // The candidate is the tree. Every tree-relative read below (the exclude list, the fragment
  // loaders, the dependents and their bytes) comes from it, never from the caller's working files.
  const source = candidate ? makeTreeSource(cwd, candidate) : null;
  let exclusions;
  let selected;
  let extra;
  try {
    exclusions = exclude === null ? readExclude(tree, source) : exclude;
    const excluded = new Map(exclusions.map((row) => [row.file, row.reason]));
    const covered = changed.filter((file) => isCovered(file));
    // What is REQUIRED is a module: not a split-file fragment, not on the exclude list.
    selected = covered.filter((file) => !excluded.has(file) && !isFragment(tree, file, source));
    // The extra level: a module that directly requires a changed one is loaded too, from the
    // candidate itself (its own bytes did not change — only the module it imports did).
    extra = dependents(tree, selected, source)
      .filter((file) => !excluded.has(file) && !selected.includes(file) && !isFragment(tree, file, source));
  } catch (error) {
    // FAIL CLOSED: a candidate whose own listing cannot be read is not evidence that nothing changed.
    return { ok: false, checked: 0, failures: [], files: [], modules: [], ms: Date.now() - started, error: error.code || 'tree_read_failed' };
  }
  const check = [...selected, ...extra].sort();
  if (!check.length) return { ...empty, ms: Date.now() - started };

  // The dependents are loaded from INSIDE the overlay (their bytes come from the candidate, which
  // is where the tree under test lives), so their own imports resolve through the overlay's
  // `node_modules` — the whole reason the overlay borrows the main checkout's install. A dependent
  // the candidate does not carry is not loaded from it at all.
  const copies = extra.filter((file) => {
    try {
      // With a `source`, "readable" is a fact about the CANDIDATE: a dependent the candidate does not
      // carry is not loaded from it at all.
      if (source) return source.has(file);
      return fs.statSync(path.join(tree, file)).isFile();
    } catch (error) {
      /* expected: the listing could not be read — the file is required where it stands */
      return false;
    }
  });
  const copied = new Set(copies);

  let overlay = null;
  try {
    // EVERY changed path is materialized, not only the covered ones: a module in the check set may
    // require a changed file the globs do not name (`packages/shared/**`, `packages/agent/<dir>/**`, a split
    // fragment), and a missing one would be reported as an unloadable module in a tree that loads
    // fine (this missing-file case is the dominant cause of such false failures). The tree's own delta
    // against the candidate is materialized too: a caller on an older or dirty branch shows bytes the
    // candidate never had, and a symlink to them would judge the wrong tree.
    let differs = null;
    if (candidate) differs = differingPaths({ cwd, treeDir: tree, candidate, files: changed });
    overlay = buildOverlay({ treeDir: tree, cwd, candidate, files: changed, copies, differs, source });
  } catch (error) {
    return { ok: false, checked: check.length, failures: [], files: check, modules: [], ms: Date.now() - started, error: error.code || 'materialize_failed' };
  }

  const payloadPath = path.join(overlay.root, 'payload.json');
  const runnerPath = path.join(overlay.root, 'runner.js');
  fs.writeFileSync(runnerPath, RUNNER_SOURCE);
  fs.writeFileSync(payloadPath, JSON.stringify({
    // The overlay's own root and the tree's workspace map: the child rewrites a bare workspace-package
    // request to `<treeRoot>/<dir>/…` so the module loads from inside the overlay (see
    // `workspacePackageDirs`). Read from the candidate, like every other tree-relative input.
    treeRoot: overlay.tree,
    workspaces: workspacePackageDirs({ treeDir: tree, source }),
    files: [
      ...selected.map((file) => ({ file, path: path.join(overlay.tree, file) })),
      ...extra.map((file) => ({ file, path: path.join(copied.has(file) ? overlay.tree : tree, file) })),
    ],
  }));

  try {
    const run = await runChild({ runner: runnerPath, payloadPath, cwd: overlay.tree, timeoutMs, home: overlay.root });
    if (run.timedOut) {
      return { ok: false, checked: check.length, failures: [], files: check, modules: [], ms: Date.now() - started, error: 'timeout' };
    }
    const modules = parseVerdict(run.stdout);
    if (!modules) {
      return { ok: false, checked: check.length, failures: [], files: check, modules: [], ms: Date.now() - started, error: 'smoke_output_unreadable' };
    }
    // `deps_missing`: a module that only failed because a PACKAGE it requires is not installed on this
    // box (and is not resolvable from any `node_modules` the overlay linked) is not evidence that the
    // tree is broken — the train gate lands on the same box, from a worktree that has no install at
    // all. It is REPORTED (skipped + warning) and does not refuse. Every other failure — including a
    // relative specifier that does not resolve, and a package that IS installed — refuses as before.
    const failures = [];
    const skipped = [];
    for (const entry of modules) {
      if (entry.ok) continue;
      const error = entry.error || 'load failed';
      const pkg = missingPackage(error);
      if (pkg && !packageInstalled(pkg, overlay.deps)) {
        skipped.push({ file: entry.file, package: pkg });
        continue;
      }
      failures.push({ file: entry.file, error });
    }
    return {
      ok: failures.length === 0,
      checked: modules.length,
      failures,
      files: check,
      modules: modules.map((entry) => ({ file: entry.file, ms: entry.ms })),
      ms: Date.now() - started,
      skipped,
      warning: skipped.length ? warningLine(skipped) : null,
      skipReason: null,
      // Debug/progress lines from the overlay (today: one per candidate-only subtree over
      // CANDIDATE_SUBTREE_NOTE_FILES files). Not a verdict — a reader's evidence that a large cost was
      // paid, and by whom.
      notes: overlay.notes,
    };
  } finally {
    fs.rmSync(overlay.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

// The refusal sentence — the file and the error, bounded to one readable log line whatever the
// tree did (a smoke that timed out or could not be materialized names its own error code instead).
function smokeDetail(smoke) {
  const failures = Array.isArray(smoke && smoke.failures) ? smoke.failures : [];
  if (!failures.length) return (smoke && smoke.error) || 'smoke_failed';
  return failures.map((failure) => `${failure.file}: ${failure.error}`).join('; ').slice(0, 300);
}

// The refusal SEAM: the smoke, the deps_missing warning, and the requeue a tree that does not LOAD
// earns. `null` means the tree loads and the caller carries on; otherwise the caller's own refusal
// result comes back ready to return (`{ settled: [], rest, requeued }`) — every member goes back on
// the queue, never ejected, and the target is not touched. It lives beside the smoke rather than in
// merge-first so that file stays inside its size cap (file-size-lint); every collaborator is injected,
// so module-load-smoke still requires nothing from the landing queue.
async function refuseIfUnloadable({
  ctx, deps, workdir, entries, jobId, base, tree, trainCommit, lints, rest, requeueMembers, recordAdmission,
}) {
  const smoke = await moduleLoadSmoke({ cwd: workdir, base, candidate: trainCommit });
  // deps_missing: a module whose PACKAGE is not installed on this box is reported, never refused —
  // the train's workdir is the submitter's linked worktree, which has no `node_modules` of its own.
  if (smoke.warning) deps.progress(`train ${jobId}: ${smoke.warning}`);
  if (smoke.ok) return null;
  const detail = smokeDetail(smoke);
  deps.progress(`train ${jobId}: merge-first refused — module load failed (${detail}); ${entries.length} member(s) requeued, target unchanged`);
  for (const entry of entries) {
    recordAdmission(ctx.root, entry.job, { status: 'refused', reason: 'module_load_failed', facts: { base, tree, train: trainCommit }, lints });
  }
  const requeued = requeueMembers(ctx, entries.map((entry) => entry.job), { batchId: jobId, reason: 'module_load_failed' });
  return { settled: [], rest, requeued };
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  COVERED_PATTERNS,
  EXCLUDED_SEGMENTS,
  EXCLUDE_REL,
  RUNNER_SOURCE,
  smokeEnabled,
  isCovered,
  isFragment,
  readExclude,
  changedFiles,
  dependents,
  resolvesToTreePath,
  showFile,
  makeTreeSource,
  listDependentCandidatesIn,
  grepMentioning,
  mentionTokens,
  matchesTargets,
  differingPaths,
  MODULE_NOT_FOUND_RE,
  packageNameOf,
  missingPackage,
  dependencySources,
  linkDependencies,
  packageInstalled,
  workspacePackageDirs,
  warningLine,
  makeOverlayRoot,
  buildOverlay,
  parseVerdict,
  moduleLoadSmoke,
  smokeDetail,
  refuseIfUnloadable,
};
