#!/usr/bin/env node
'use strict';

// repo-root-join-lint: a literal join segment naming a directory this repository renames (its bin
// directory, the agent project) on a REPO-ROOT base fails. Both names come from the tree's own
// resolvers (RENAMED below), so the lint spells the names the tree it lints actually has.
//
// The tools -> memda-oss export (the export tool) renames the repository's tools/ to tools/ and packages/agent/
// to packages/agent/. `path.join(REPO_ROOT, 'bin', 'x.js')` therefore names a file the exported
// tree does not have, unless the export's path-literal pass guesses that the base is the repo root
// -- and the base is often not provable from the text (a train worktree `trainDir`, a parameter, a
// member `routingLint.REPO_ROOT`, a temp dir that models the repo). The rule:
// runtime code joins a repo-root base through the bin-directory resolver in packages/shared/repo-root.js
// (`binScript(name, fromDir, { root })` / `resolveBinDir(fromDir, { root })`), and repo-shaped test
// fixtures take their bin directory NAME from the same resolver. This lint keeps new literals out.
//
// A base is a repo root when it is
//   * `__dirname` (or an inline `path.resolve|join(__dirname, '..', ...)` walk) whose `..` walk,
//     together with any leading `'..'` segments of the call itself, lands on the repository root;
//   * a name the file binds to such a walk, or to `resolveRepoRoot(...)`;
//   * one of REPO_ROOT_NAMES that the file does not bind to an evaluable walk (a parameter, an
//     import, `process.cwd()`, an env fallback) -- or a member ending in `.REPO_ROOT` / `.repoRoot`.
// A name bound to a walk that lands elsewhere (`const ROOT = path.resolve(__dirname, '..')` in
// packages/ctm/bin is the PACKAGE root) is not a repo root, and neither is anything else
// (`dir`, `tmp`, `home`, `configDir`): those keep their literal.
//
// Only a leading run of LITERAL segments after the base (and its `..` walk) is judged, and only
// while that run can still name a renamed directory: `path.join(REPO_ROOT, '<package>',
// 'bin')` is the package's bin, which the export maps by its package prefix. A combined segment
// (`'bin/x.js'`) is judged by its first component; the export's `packages/agent` is named by two.
//
// Exempt: packages/shared/repo-root.js (the resolver spells the candidates) and the export tooling (the transform
// itself). `--baseline <json>` grandfathers recorded sites ({file, base, segment, count, keep});
// a site beyond its recorded count fails. Usage:
//   node tools/repo-root-join-lint.js [--root <repo>] [--baseline <json>] [-- <files...>]   (check)
//   node tools/repo-root-join-lint.js --baseline <json> --print                             (writer, stdout)
//   node tools/repo-root-join-lint.js --baseline <json> --write                             (writer, in place)
// Without files it scans the root's *.js/*.cjs/*.mjs as git lists them: the cached (tracked) files
// AND the untracked, non-ignored ones, so a run before `git add` sees what the commit will.
//
// The writer lowers the ledger, never raises it. It recomputes every row's count from a fresh scan of
// the SAME inputs the check reads (collectGroups), so the two cannot disagree about what the tree
// contains, and then:
//   * refuses GROWTH: a live key no row records, or a row whose live count exceeds its recorded
//     `count` (a missing/falsy `count` counts as 0, matching loadBaseline), is one line per key on
//     stderr, exit 2, with nothing written and nothing emitted;
//   * LOWERS only: a row is emitted unchanged when its live count equals its recorded count, and is
//     otherwise the same row with `count` set to the live count -- `keep` and every other field, and
//     the row's key order, preserved verbatim; never a new row, never a reordered row. A row whose
//     live count is 0 is KEPT at `count: 0` (inert -- it grandfathers nothing), so a run over a
//     momentarily incomplete tree (a tracked file deleted from the work plane, split churn) cannot
//     destroy a grandfather no tool could ever restore;
//   * REFUSES (exit 2, nothing written, nothing emitted): `--print` with `--write`; either with no
//     `--baseline`; and either combined with an explicit trailing `--` file list -- a partial scan
//     cannot decide the whole ledger, since every key outside the list would look like it has zero
//     sites;
//   * verifies its own serializer round-trips the ledger before trusting it
//     (JSON.stringify(parsed, null, 2) + '\n' must equal the file bytes) and refuses, exit 2, rather
//     than reformat a ledger it cannot reproduce; a row it does not lower is then byte-identical.
// `keep` is PER-ROW, not per-site: the ledger key is `${file}\0${base}\0${segment}` and the row
// carries ONE `count` for every site sharing that key, so one `keep` reason explains the row's whole
// allowance. The writer copies it verbatim, never synthesizes one for a row that lacks it, and never
// rewords one.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { maskNonCode } = require('./lib/lint-mask');
const { binDirName, resolveRepoRoot, SCRIPTS_DIR_NAME } = require('../packages/shared/repo-root.js');
const { projectDirs } = require('./lib-repo-layout.js');
const { createHash } = require('node:crypto');
const { readLogicalSource, planPathFor } = require('./logical-source');
const { readClassicOwner } = require('./split-file/classic-metadata');
const { slugFor } = require('./split-file/emit-cjs');

// The reserved browser-classic V3 headers (packages/ctm/lib/classic-script-asset.js).
const CLASSIC_ENTRY_MARKER = '// @split-classic-entry v3 served-classic-program';
const CLASSIC_MEMBER_HEADER = /^\/\/ @split-classic-member v3 \S+ [1-9]\d*\n\/\/ @split-classic-source-sha256 [0-9a-f]{64}\n/;

// The literal runs this tree renames: its bin directory ('bin' here, 'tools' in the export), its
// repo-root script directory ('scripts' here, folded into the same 'tools' in the export -- see
// SCRIPTS_DIR_NAME's own header in packages/shared/repo-root.js), and the agent project's directory ('memda'
// here, 'packages/agent' in the export). All three come from the resolvers. The export's brand
// rename spells the agent project `memda`, which is a directory in neither layout, so a literal
// spelling of it is exactly what this lint exists to keep out.
const RENAMED = Object.freeze((() => {
  const root = resolveRepoRoot(__dirname);
  const agent = projectDirs(root)['memda'];
  return agent ? [binDirName(__dirname), SCRIPTS_DIR_NAME, agent] : [binDirName(__dirname), SCRIPTS_DIR_NAME];
})());
// `tools/blog-demo/**` is routed to a DIFFERENT export destination than the rest of `tools/`
// (the export routing registry's `site` rule, the export's file-size-keys module: "a path routing sends
// to a DIFFERENT destination (`tools/blog-demo/**` is `site`"), never the merged `tools/` directory
// SCRIPTS_DIR_NAME above is about. A literal naming that subtree is therefore not this lint's bug
// class, and stays exempt the same way `EXEMPT` below keeps other out-of-scope files out.
const SCRIPTS_DIR_EXCEPT = Object.freeze(['blog-demo']);
const REPO_ROOT_NAMES = new Set(['REPO_ROOT', 'repoRoot', 'repo_root', 'ROOT', 'TOOLS', 'TOOLS_ROOT', 'trainDir']);
const EXEMPT = [/^packages\/shared\/repo-root\.js$/, /^tools\/export\//, /^tools\/export\.js$/, /(^|\/)node_modules\//];
const CALL_RE = /(?<![\w$])path\.(?:posix\.)?(?:join|resolve)\s*\(/g;
const DECL_RE = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*/g;
const REPO = Symbol('repo-root');

function parseArgs(argv) {
  const opts = { root: process.cwd(), baseline: null, files: null, print: false, write: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--root') opts.root = argv[++i];
    else if (a === '--baseline') opts.baseline = argv[++i];
    else if (a === '--print') opts.print = true;
    else if (a === '--write') opts.write = true;
    else if (a === '--') { opts.files = argv.slice(i + 1); break; }
    else throw new Error(`repo-root-join-lint: unknown argument ${a}`);
  }
  opts.root = path.resolve(opts.root);
  return opts;
}

// Every *.js/*.cjs/*.mjs path git knows under `root`: the CACHED files plus the untracked,
// non-ignored ones. `--others` is what keeps a run before `git add` honest -- the pre-commit hook
// stages the new file and then fails on the literal this lint would otherwise have said "ok" about.
// A path the index and the work tree both name is listed once (Set), and a tracked path the work
// tree no longer has stays in the list: readFileSync below skips it.
function listFiles(root) {
  const out = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '*.js', '*.cjs', '*.mjs'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return [...new Set(out.split('\0').filter(Boolean))];
}

// The top-level argument spans of the call whose `(` is at `open` in the masked text, or null.
function callArgs(masked, open, src = masked) {
  const args = [];
  let depth = 0;
  let start = open + 1;
  for (let i = open; i < masked.length; i += 1) {
    const c = masked[i];
    if (c === '(' || c === '[' || c === '{') depth += 1;
    else if (c === ')' || c === ']' || c === '}') {
      depth -= 1;
      if (depth === 0) {
        if (src.slice(start, i).trim() !== '') args.push({ s: start, e: i }); // masked strings are blank
        return { args, end: i };
      }
    } else if (c === ',' && depth === 1) {
      args.push({ s: start, e: i });
      start = i + 1;
    }
  }
  return null;
}

// The value of a plain string literal argument ('x', "x", `x` without ${}), or null.
function literalOf(text) {
  const t = text.trim();
  const m = /^(['"`])([^'"`\\$]*)\1$/.exec(t);
  return m ? m[2] : null;
}

// End offset of the initializer that starts at `from`: the first `;`, or newline, at depth 0.
function initEnd(masked, from) {
  let depth = 0;
  for (let i = from; i < masked.length; i += 1) {
    const c = masked[i];
    if (c === '(' || c === '[' || c === '{') depth += 1;
    else if (c === ')' || c === ']' || c === '}') { if (depth === 0) return i; depth -= 1; }
    else if (depth === 0 && (c === ';' || c === '\n' || c === ',')) return i;
  }
  return masked.length;
}

function makeFileCtx(rel, src, root) {
  const masked = maskNonCode(src);
  const ctx = { rel, src, masked, dir: path.dirname(path.join(root, rel)), root, decls: new Map() };
  DECL_RE.lastIndex = 0;
  let m;
  while ((m = DECL_RE.exec(masked))) {
    if (ctx.decls.has(m[1])) continue;
    const s = m.index + m[0].length;
    ctx.decls.set(m[1], { s, e: initEnd(masked, s) });
  }
  return ctx;
}

// What a base expression stands for: an absolute directory, REPO (a repo root by name), or null.
function evalExpr(ctx, s, e, seen = new Set()) {
  const raw = ctx.masked.slice(s, e);
  const text = raw.trim();
  const at = s + (raw.length - raw.trimStart().length); // absolute offset of `text`
  if (text === '__dirname' || /^path\.dirname\(\s*__filename\s*\)$/.test(text)) return ctx.dir;
  if (/^(?:[\w$]+\.)?resolveRepoRoot\s*\(/.test(text) && text.endsWith(')')) return ctx.root;
  // An inline walk, possibly the right side of an env fallback (`process.env.X || path.join(__dirname,
  // '..')`): the path call must run to the end of the expression, and every segment must be literal.
  const callAt = text.search(/path\.(?:posix\.)?(?:join|resolve)\s*\(\s*(?:__dirname|path\.dirname\(\s*__filename\s*\))/);
  if (callAt >= 0) {
    const open = ctx.masked.indexOf('(', at + callAt);
    const call = callArgs(ctx.masked, open, ctx.src);
    if (!call || call.end !== at + text.length - 1) return null;
    let dir = evalExpr(ctx, call.args[0].s, call.args[0].e, seen);
    if (typeof dir !== 'string') return null;
    for (const a of call.args.slice(1)) {
      const lit = literalOf(ctx.src.slice(a.s, a.e));
      if (lit === null) return null;
      dir = path.resolve(dir, lit);
    }
    return dir;
  }
  if (/^[A-Za-z_$][\w$]*$/.test(text)) {
    const decl = ctx.decls.get(text);
    if (decl && !seen.has(text)) {
      seen.add(text);
      const v = evalExpr(ctx, decl.s, decl.e, seen);
      if (v !== null) return v;
    }
    return REPO_ROOT_NAMES.has(text) ? REPO : null;
  }
  if (/\.(?:REPO_ROOT|repoRoot)$/.test(text)) return REPO;
  return null;
}

function lineOf(src, offset) {
  let n = 1;
  for (let i = 0; i < offset; i += 1) if (src.charCodeAt(i) === 10) n += 1;
  return n;
}

// Only a leading run of LITERAL segments is judged (the comment above scanFile). A run names a
// renamed path when it IS that path, or when it starts with it -- `'bin/x.js'` is judged by its
// first component. `couldExtend` keeps the walk going while the run could still grow into one
// ('packages' -> 'packages/agent' in the export), so the export's agent directory is caught without
// flagging its single-segment siblings (packages/ctm, packages/shared), which are not renamed.
function renamedRun(run) {
  for (const name of RENAMED) if (run === name || run.startsWith(`${name}/`)) return name;
  return null;
}

function couldExtend(run) {
  return RENAMED.some((name) => name.startsWith(`${run}/`));
}

// True when a `run` that matched SCRIPTS_DIR_NAME actually names the exempt `tools/blog-demo`
// subtree (SCRIPTS_DIR_EXCEPT's own header above): either the run already carries the exempt segment
// (a combined literal, e.g. `'tools/blog-demo'` as one string), or `run` is exactly the bare
// directory and the NEXT literal argument of the same call is the exempt segment -- `couldExtend`
// stops the walk right after a single-segment RENAMED name matches, so this is the only chance to
// look ahead before judging a bare `'scripts'` run.
function scriptsDirExempt(run, call, arg, src) {
  if (SCRIPTS_DIR_EXCEPT.some((name) => run === `${SCRIPTS_DIR_NAME}/${name}` || run.startsWith(`${SCRIPTS_DIR_NAME}/${name}/`))) return true;
  if (run !== SCRIPTS_DIR_NAME) return false;
  const next = call.args[call.args.indexOf(arg) + 1];
  if (!next) return false;
  const lit = literalOf(src.slice(next.s, next.e));
  return lit !== null && SCRIPTS_DIR_EXCEPT.includes(lit.split('/')[0]);
}

// `anyBase` (a census helper, not the lint) reports every literal segment whatever the base.
function scanFile(rel, src, root, { anyBase = false } = {}) {
  const ctx = makeFileCtx(rel, src, root);
  const sites = [];
  CALL_RE.lastIndex = 0;
  let m;
  while ((m = CALL_RE.exec(ctx.masked))) {
    const open = m.index + m[0].length - 1;
    const call = callArgs(ctx.masked, open, ctx.src);
    if (!call || call.args.length < 2) continue;
    let cur = evalExpr(ctx, call.args[0].s, call.args[0].e);
    if (cur === null && !anyBase) continue;
    let run = '';
    for (const a of call.args.slice(1)) {
      const lit = literalOf(ctx.src.slice(a.s, a.e));
      if (lit === null) break;
      const first = lit.split('/')[0];
      if (first === '..' || first === '.') {
        if (cur === REPO) break;
        if (cur === null) continue; // anyBase census: an unknown base keeps its walk
        cur = path.resolve(cur, lit);
        run = ''; // a walk away from the base starts a fresh run
        continue;
      }
      run = run === '' ? lit : `${run}/${lit}`;
      const segment = renamedRun(run);
      if (segment === SCRIPTS_DIR_NAME && scriptsDirExempt(run, call, a, ctx.src)) {
        if (!couldExtend(run)) break;
        continue;
      }
      if (segment && (anyBase || cur === REPO || cur === root)) {
        sites.push({
          file: rel,
          line: lineOf(src, a.s),
          base: ctx.src.slice(call.args[0].s, call.args[0].e).trim().replace(/\s+/g, ' '),
          segment,
          text: ctx.src.slice(m.index, call.end + 1).replace(/\s+/g, ' '),
          repoRoot: cur === REPO || cur === root,
          realRoot: cur === root,
          call: { start: m.index, end: call.end + 1, args: call.args, seg: call.args.indexOf(a) },
        });
        break;
      }
      if (!couldExtend(run)) break;
    }
  }
  return sites;
}

// The ledger's key: one row grandfathers every site sharing `file`, `base` and `segment` (a row's
// `count` is the allowance for all of them). The check, the writer and the loader all use THIS.
function keyOf(row) {
  return `${row.file}\0${row.base}\0${row.segment}`;
}

function loadBaseline(file) {
  if (!file) return new Map();
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  const map = new Map();
  for (const row of doc.sites || []) map.set(keyOf(row), row.count || 0);
  return map;
}

// A physical fragment is judged in its current original lexical context, once per logical entry.
// Ownership comes only from carried, hash-bound manifests, never from a directory-prefix skip.
function plannedMembers(plan) {
  if (plan.kind === 'node-test') return (plan.fragments || []).map((fragment) => fragment.path);
  // A served classic V3 program has no generated state: its descriptor entry, then its source
  // members in plan order. Its ownership is accepted only after the canonical owner validation.
  if (plan.kind === 'browser-classic') {
    if (plan.version !== 3 || !Array.isArray(plan.chunks) || plan.chunks.length === 0) {
      throw new Error('unsupported split owner version: ' + plan.kind);
    }
    return [plan.entry, ...plan.chunks.map((chunk) => chunk.file)];
  }
  if (!['cjs', 'node-test-shared', 'browser-iife'].includes(plan.kind) || !plan.layout) {
    throw new Error('unsupported split owner kind: ' + plan.kind);
  }
  const layout = plan.layout;
  const members = [path.posix.join(layout.dir, layout.state)];
  for (const group of ['parts', 'init']) {
    for (const item of plan[group] || []) members.push(path.posix.join(layout.dir, layout[group] || group, item.id + '.js'));
  }
  return plan.kind === 'browser-iife' && plan.version !== 2 ? members : [plan.entry, ...members];
}

function logicalInputs(root, files) {
  const owners = new Map();
  const entries = new Map();
  const dir = path.join(root, 'lint', 'split-manifests');
  const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort() : [];
  for (const name of names) {
    const manifestText = fs.readFileSync(path.join(dir, name), 'utf8');
    const manifest = JSON.parse(manifestText);
    if (typeof manifest.entry !== 'string' || !/\.[cm]?js$/.test(manifest.entry)) continue;
    if (!Array.isArray(manifest.files)) throw new Error('invalid split owner manifest: ' + name);
    const planBytes = fs.readFileSync(path.join(root, planPathFor(manifest.entry)));
    const plan = JSON.parse(planBytes);
    if (plan.entry !== manifest.entry || plan.kind !== manifest.kind
      || createHash('sha256').update(planBytes).digest('hex') !== manifest.planSha256) {
      throw new Error('split owner plan mismatch: ' + name);
    }
    if (manifest.kind === 'browser-iife' && ((plan.version ?? 1) !== (manifest.version ?? 1)
      || ![1, 2].includes(plan.version ?? 1))) throw new Error('split owner version mismatch: ' + name);
    const classic = manifest.kind === 'browser-classic';
    if (classic && (plan.version !== 3 || manifest.version !== 3)) throw new Error('split owner version mismatch: ' + name);
    const expected = plannedMembers(plan);
    if (new Set(manifest.files).size !== manifest.files.length || new Set(expected).size !== expected.length
      || JSON.stringify([...manifest.files].sort()) !== JSON.stringify([...expected].sort())) {
      throw new Error('split owner member mismatch: ' + name);
    }
    if (classic) {
      // V3 membership is ordered, its owner name canonical, and every byte/mode/plan/origin is
      // re-derived by the public owner reader against this root before the claim is accepted.
      if (JSON.stringify(manifest.files) !== JSON.stringify(expected)) throw new Error('split owner member order mismatch: ' + name);
      const canonical = `lint/split-manifests/${slugFor(manifest.entry)}.json`;
      if (`lint/split-manifests/${name}` !== canonical) throw new Error('noncanonical split owner: ' + name);
      const verified = readClassicOwner(manifest.entry, { root });
      if (verified.captured.get(canonical) !== manifestText) throw new Error('split owner changed during validation: ' + name);
    } else if (plan.kind !== 'node-test' && manifest.state !== path.posix.join(plan.layout.dir, plan.layout.state)) {
      throw new Error('split owner state mismatch: ' + name);
    }
    if (manifest.kind === 'browser-iife' && manifest.version === 2) readLogicalSource(manifest.entry, { root });
    if (entries.has(manifest.entry)) throw new Error('ambiguous split entry: ' + manifest.entry);
    entries.set(manifest.entry, manifest);
    for (const file of new Set([manifest.entry, ...manifest.files])) {
      if (typeof file !== 'string' || path.isAbsolute(file) || file.split('/').includes('..')) throw new Error('invalid split owner path: ' + name);
      if ((file !== manifest.entry || manifest.kind !== 'node-test') && !fs.existsSync(path.join(root, file))) {
        throw new Error('missing split owner body: ' + file);
      }
      if (owners.has(file) && owners.get(file) !== manifest.entry) throw new Error('ambiguous split owner: ' + file);
      owners.set(file, manifest.entry);
    }
  }
  const inputs = new Map();
  for (const file of files) {
    const owner = owners.get(file);
    if (owner) {
      if (!inputs.has(owner)) {
        const manifest = entries.get(owner);
        const entryFile = path.join(root, owner);
        const loader = fs.existsSync(entryFile) ? fs.readFileSync(entryFile, 'utf8') : '';
        inputs.set(owner, readLogicalSource(owner, { root }) + '\n' + loader);
        // The normalized program omits generated state. Judge its current code separately;
        // a new join in a loader/state must not disappear behind logical ownership grouping.
        if (['cjs', 'node-test-shared'].includes(manifest.kind)) {
          inputs.set(manifest.state, fs.readFileSync(path.join(root, manifest.state), 'utf8'));
        }
      }
      continue;
    }
    const full = path.join(root, file);
    if (!fs.existsSync(full)) continue; // an ordinary deleted tracked file is not a source input
    const source = fs.readFileSync(full, 'utf8');
    if (source.startsWith('// @split-browser-entry v2 ') || source.startsWith('// @split-browser-generated v2 wrapper')
      || (source.startsWith('/* @split-preamble-begin */') && source.includes('// Split browser core v2; plan '))) {
      throw new Error('missing split owner manifest: ' + file);
    }
    // The classic V3 header namespace is reserved: an exact entry/member header without a
    // validated owner is an orphan, and any other spelling in that namespace is malformed.
    if (source.startsWith('// @split-classic-')) {
      const exact = source.startsWith(CLASSIC_ENTRY_MARKER + '\n') || CLASSIC_MEMBER_HEADER.test(source);
      throw new Error((exact ? 'missing split owner manifest: ' : 'malformed classic split header: ') + file);
    }
    const masked = maskNonCode(source);
    const shape = /^(.*)\/(?:parts|init)\/[^/]+\.js$/.exec(file);
    let fragment = false;
    if (shape && /^const S = require\(/m.test(masked)) {
      const candidate = shape[1] + '.js';
      const textAt = (rel) => fs.existsSync(path.join(root, rel)) ? fs.readFileSync(path.join(root, rel), 'utf8') : '';
      // Unmarked hand-assembled modules predate the split-entry producer protocol and keep their
      // ordinary raw scan. A stamp or validated entry identifies that protocol; no named legacy
      // file is skipped.
      const state = textAt(shape[1] + '/state.js');
      fragment = owners.has(candidate) || textAt(candidate).startsWith('// Split entry loader for ' + candidate + ' ')
        || (state.startsWith('// Generated by tools/split-file.js') && state.includes('--plan ' + planPathFor(candidate) + '\n'));
    }
    const loader = source.startsWith('// Split entry loader for ' + file + ' ')
      && /\bS\.__require\s*=\s*require\s*;/.test(masked);
    // Standalone post-split helpers stay in the raw scan. Only a state-based path operation
    // needs a validated lexical owner; an ordinary shared-state import is not a directory skip.
    const lexicalJoin = /\bpath\.(?:posix\.)?(?:join|resolve)\s*\(\s*S\./.test(masked);
    if ((fragment && lexicalJoin) || loader) throw new Error('missing split owner manifest: ' + file);
    inputs.set(file, source);
  }
  return inputs;
}

// The one scan both the check and the writer run: the caller's explicit file list (or the root's own
// git listing), minus EXEMPT, through logicalInputs + scanFile, grouped by keyOf. Returns the live
// key -> sites map, how many inputs carried a join at all, and the file list it judged (for the
// check's summary). Sharing this is what keeps the writer from disagreeing with the check.
function collectGroups(root, files) {
  const list = (files || listFiles(root)).filter((f) => !EXEMPT.some((re) => re.test(f)));
  const groups = new Map();
  let scanned = 0;
  for (const [rel, src] of logicalInputs(root, list)) {
    if (!/path\.(?:posix\.)?(?:join|resolve)/.test(src)) continue;
    scanned += 1;
    for (const site of scanFile(rel, src, root)) {
      const key = keyOf(site);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(site);
    }
  }
  return { groups, scanned, files: list };
}

// One refusal line on stderr; the caller returns its value as the exit code (2).
function refuse(message) {
  console.error(`repo-root-join-lint: ${message}`);
  return 2;
}

// A human label for a ledger key (`${file}\0${base}\0${segment}`), for the growth refusal.
function keyLabel(key) {
  const [file, base, segment] = key.split('\0');
  return `${file} base \`${base}\` segment '${segment}'`;
}

// The writer: recompute every row's count from a fresh scan and lower the ledger, never raise it.
// Refusals exit 2 with nothing written and nothing on stdout (see the header).
function runWriter(opts) {
  if (opts.print && opts.write) return refuse('--print and --write are mutually exclusive');
  if (!opts.baseline) return refuse('--print and --write require --baseline <json>');
  if (opts.files !== null) {
    return refuse('--print/--write cannot be combined with an explicit `--` file list: a partial scan cannot decide the whole ledger, since every key outside the list would look like it has zero sites');
  }
  let text;
  try { text = fs.readFileSync(opts.baseline, 'utf8'); } catch (err) { return refuse(`cannot read ${opts.baseline}: ${err.message}`); }
  let doc;
  try { doc = JSON.parse(text); } catch (err) { return refuse(`${opts.baseline} is not valid JSON: ${err.message}`); }
  if (!doc || !Array.isArray(doc.sites)) return refuse(`${opts.baseline} has no sites[] array`);
  // Byte fidelity: reuse the ledger's own shape, but refuse rather than reformat a file this writer
  // cannot reproduce byte for byte (then a row it does not lower is byte-identical by construction).
  if (`${JSON.stringify(doc, null, 2)}\n` !== text) {
    return refuse(`${opts.baseline} is not in this writer's canonical shape (JSON.stringify(doc, null, 2) + "\\n"); refusing to reformat a ledger it cannot reproduce`);
  }
  const { groups } = collectGroups(opts.root, null);
  const recorded = new Set(doc.sites.map(keyOf));
  const growth = [];
  for (const [key, sites] of groups) if (!recorded.has(key)) growth.push({ key, live: sites.length, recorded: 0 });
  for (const row of doc.sites) {
    const live = (groups.get(keyOf(row)) || []).length;
    if (live > (row.count || 0)) growth.push({ key: keyOf(row), live, recorded: row.count || 0 });
  }
  if (growth.length) {
    for (const g of growth.sort((a, b) => a.key.localeCompare(b.key))) {
      console.error(`repo-root-join-lint: refusing to raise ${keyLabel(g.key)}: ${g.live} live site(s), baseline records ${g.recorded}`);
    }
    return 2;
  }
  const rows = [];
  let lowered = 0;
  let zero = 0;
  for (const row of doc.sites) {
    const live = (groups.get(keyOf(row)) || []).length;
    if (live === 0) zero += 1;
    if (live < (row.count || 0)) { rows.push({ ...row, count: live }); lowered += 1; } else rows.push(row);
  }
  const next = `${JSON.stringify({ ...doc, sites: rows }, null, 2)}\n`;
  console.error(`repo-root-join-lint: ${doc.sites.length} row(s) read, ${lowered} lowered, ${zero} at 0 site(s), ${doc.sites.length - lowered} unchanged${opts.write ? `; wrote ${opts.baseline}` : ''}`);
  if (opts.write) fs.writeFileSync(opts.baseline, next);
  else process.stdout.write(next);
  return 0;
}

function runCheck(opts) {
  const { groups, scanned, files } = collectGroups(opts.root, opts.files);
  const baseline = loadBaseline(opts.baseline);
  const failures = [];
  let grandfathered = 0;
  for (const [key, sites] of groups) {
    const allowed = baseline.get(key) || 0;
    if (sites.length <= allowed) { grandfathered += sites.length; continue; }
    failures.push(...sites);
  }
  if (failures.length === 0) {
    console.log(`repo-root-join-lint: ok (${files.length} files, ${scanned} with joins, ${grandfathered} baselined site(s))`);
    return 0;
  }
  for (const f of failures.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)) {
    console.error(`${f.file}:${f.line}: literal '${f.segment}' segment on repo-root base \`${f.base}\` -- use binScript()/resolveBinDir() from packages/shared/repo-root.js: ${f.text}`);
  }
  console.error(`repo-root-join-lint: ${failures.length} literal repo-root join segment(s); the export renames this tree's bin directory and agent project directory`);
  return 1;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  return opts.print || opts.write ? runWriter(opts) : runCheck(opts);
}

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (err) {
    console.error(err && err.message ? err.message : err);
    process.exitCode = 2;
  }
}

module.exports = { scanFile, REPO_ROOT_NAMES, logicalInputs };
