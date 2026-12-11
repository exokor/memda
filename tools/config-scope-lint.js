#!/usr/bin/env node
'use strict';

/**
 * config-scope-lint — every config key has ONE declared scope.
 *
 * It enumerates every key in every family and fails (exit 1, printing key + first file:line) on:
 *   (a) an enumerated key that would travel as pool (no declaration, no family, no NOT_KEYS entry) —
 *       i.e. the runtime default, with no human decision recorded;
 *   (b) a declaration (or NOT_KEYS entry) whose key is no longer enumerated — stale, so the list
 *       cannot rot;
 *   (c) a pool declaration matching MACHINE_FACT_RE or SECRET_RE without `machineFactOverride`;
 *   (d) an ADMIN_SETTING_KEYS key declared pool (admin/trust-bearing keys are always machine);
 *   (e) a `scope:'secret'` declaration present in lib/pool-config-registry.js poolKeys();
 *   (f) a v1-registry poolKeys() row whose scopeOf(...) is not 'pool'.
 *
 * Enumeration sources (row 1, plus the v1 registry the (f) check already needs):
 *   (1) ALLOWED_SETTING_KEYS ∪ ADMIN_SETTING_KEYS from packages/ctm/lib/settings-key-policy.js,
 *       plus the ctmSetting/ctmUiSetting args of lib/pool-config-registry.js poolKeys() — the latter is
 *       what makes `ctm.setting.backup_retention_days` (written through a constant, not the policy
 *       lists: packages/shared/backup-retention.js BACKUP_RETENTION_SETTING_KEY) enumerable at all;
 *   (2) `ui_*` string literals matching /['"`]ui_[a-z0-9_]+/ in packages/ctm/{public,lib,server}
 *       and packages/ctm/api-prompts.js with comments masked, PLUS the prefs a `savePrefs()` /
 *       `savePref()` writer persists as `ui_<key>` in packages/ctm/public;
 *   (3) Memda kv keys via the exported scan of tools/kv-key-literal-lint.js (the accessor/RPC forms —
 *       its `const`-form heuristic is a deliberately loose constant detector, not a key census);
 *   (4) the first argument of every `setSetting(` call in packages/ctm/{public,lib,server} and
 *       packages/ctm/api-prompts.js — a literal, an in-file `const`, or the literal HEAD of a
 *       `'prefix' + expr` / template literal. This is the only source that sees a prefix-concatenated
 *       family such as `'queue_draft_' + id` or a const-written key such as BACKUP_RETENTION_SETTING_KEY;
 *       an indirect key (a call, a member expression, a variable from another module) is not seen.
 *
 * Exit 0 prints a one-line summary with counts per scope. Exit 2 when the kv scan cannot run (never a
 * silent pass).
 *
 * Options: --root <dir>   the tree whose FILES are scanned (default: this file's repository root).
 *
 * --root narrows what is scanned, not which declarations are read: `loadModules()` below loads the
 * four tree-resident modules through LITERAL specifiers of this bin directory's own tree. A
 * `--root`-derived specifier (`require(path.join(root, ...))`) would be a site the require-graph
 * ratchet refuses (tools/dynamic-require-lint.js: only a literal, or `path.join(__dirname, <literals>)`,
 * is known; everything else is undeclared), and this change does not own the declaration
 * channel for it (tests/dynamic-requires.json). The scan/declaration split therefore lives in this
 * one option, and the tests that need a DIFFERENT declarations table inject it through the exported
 * `run({ root, modules })` seam instead of through a fixture file.
 *
 * The scan is exported (`lint(argv) -> {code, stdout, stderr}`, plus `run`/`enumerateKeys`/
 * `checkFailures`) so tests exercise the real CLI shape in-process — the alternative, spawning this
 * file, would put a `child_process` spawn in a `tests/**.test.js` file and classify it integration
 * (tools/classify-test-tier.js), forcing the test out of the unit tier.
 */

const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const CTM = 'packages/ctm';

function parseArgs(argv) {
  let root = REPO_ROOT;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--root') { root = argv[i + 1]; i += 1; }
    else if (argv[i].startsWith('--root=')) { root = argv[i].slice('--root='.length); }
  }
  return { root: path.resolve(root) };
}

/** Blank out comments (`//`, block, HTML) while keeping every column and line break. Strings are kept. */
function maskComments(text) {
  const out = text.split('');
  const n = text.length;
  const blank = (idx) => { if (out[idx] !== '\n') out[idx] = ' '; };
  let i = 0;
  while (i < n) {
    const c = text[i];
    const c2 = text[i + 1];
    if (c === '/' && c2 === '/') {
      while (i < n && text[i] !== '\n') { blank(i); i += 1; }
      continue;
    }
    if (c === '/' && c2 === '*') {
      blank(i); blank(i + 1); i += 2;
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) { blank(i); i += 1; }
      if (i < n) { blank(i); blank(i + 1); i += 2; }
      continue;
    }
    if (c === '<' && text.startsWith('<!--', i)) {
      while (i < n && !text.startsWith('-->', i)) { blank(i); i += 1; }
      for (let k = 0; k < 3 && i < n; k += 1) { blank(i); i += 1; }
      continue;
    }
    if (c === '"' || c === '\'' || c === '`') {
      const q = c;
      i += 1;
      while (i < n) {
        if (text[i] === '\\') { i += 2; continue; }
        if (text[i] === q) { i += 1; break; }
        if (text[i] === '\n' && q !== '`') break;
        i += 1;
      }
      continue;
    }
    i += 1;
  }
  return out.join('');
}

function walkFiles(dir, filter, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
  catch { return out; } // HANDLE: an absent/unreadable directory contributes no files
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, filter, out);
    else if (filter(full)) out.push(full);
  }
  return out;
}

/** A file's text under the scanned root, or '' when it is not there (a partial fixture tree). */
function readIfPresent(file) {
  try { return fs.readFileSync(file, 'utf8'); }
  catch { return ''; } // HANDLE: a fixture tree need not carry every file whose line we cite
}

/** The first `lineNo` at which `needle` appears in `rel`, as 'file:line' (0 when absent). */
function firstLineWith(text, needle, rel) {
  const idx = text.indexOf(needle);
  if (idx === -1) return { file: rel, line: 0 };
  return { file: rel, line: text.slice(0, idx).split('\n').length };
}

/** Brace-match the object literal that starts at `open` (`{`), returning its top-level `key:` names. */
function objectLiteralKeys(src, open) {
  const keys = [];
  if (src[open] !== '{') return keys;
  let depth = 0;
  let pending = null;
  let buf = '';
  for (let i = open; i < src.length; i += 1) {
    const c = src[i];
    if (c === '{' || c === '[' || c === '(') { depth += 1; pending = null; buf = ''; continue; }
    if (c === '}' || c === ']' || c === ')') { depth -= 1; pending = null; buf = ''; if (depth === 0) break; continue; }
    if (depth !== 1) continue;
    if (c === ',') { pending = null; buf = ''; continue; }
    if (pending === null) {
      if (/[A-Za-z_$]/.test(c)) { pending = 'name'; buf = c; }
      else if (c === '"' || c === '\'') { pending = 'string'; buf = ''; }
      continue;
    }
    if (pending === 'name') {
      if (/[\w$]/.test(c)) { buf += c; continue; }
      if (/\s/.test(c)) continue;
      if (c === ':') keys.push(buf);
      pending = null; buf = '';
      continue;
    }
    if (pending === 'string') {
      if (c === '"' || c === '\'') { keys.push(buf); pending = null; buf = ''; }
      else buf += c;
    }
  }
  return keys.filter((k) => /^[A-Za-z_$][\w$]*$/.test(k));
}

/** (2b) The prefs the savePrefs()/savePref() writers persist as ui_<key>, from public/ (see header). */
function scanPrefWriters(root) {
  const publicDir = path.join(root, CTM, 'public');
  const uiKeys = new Map(); // scoped ui key → {file,line}
  for (const file of walkFiles(publicDir, (p) => /\.(js|mjs|cjs|html)$/.test(p))) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); }
    catch { continue; } // HANDLE: an unreadable file contributes no keys
    const masked = maskComments(text);
    const rel = path.relative(root, file);
    const lineAt = (offset) => masked.slice(0, offset).split('\n').length;
    let m;
    // savePref('raw', value) → ui_raw
    const single = /\bsavePref\(\s*(['"])([a-z0-9_]+)\1/g;
    while ((m = single.exec(masked)) !== null) {
      const key = `ctm.ui.${m[2]}`;
      if (!uiKeys.has(key)) uiKeys.set(key, { file: rel, line: lineAt(m.index) });
    }
    // savePrefs({ raw: value, ... }) → ui_raw ...
    const multi = /\bsavePrefs\(\s*\{/g;
    while ((m = multi.exec(masked)) !== null) {
      const open = masked.indexOf('{', m.index);
      for (const name of objectLiteralKeys(masked, open)) {
        const key = `ctm.ui.${name}`;
        if (!uiKeys.has(key)) uiKeys.set(key, { file: rel, line: lineAt(open) });
      }
    }
    // The doc's rule: the savePrefs function body itself, brace-matched (). In this tree it holds
    // only `body['ui_' + key]`, so it contributes nothing here — kept so a future literal body is
    // picked up without another lint change.
    const fn = /\bfunction\s+savePrefs\s*\(/g;
    while ((m = fn.exec(masked)) !== null) {
      const brace = masked.indexOf('{', m.index);
      if (brace === -1) continue;
      for (const name of objectLiteralKeys(masked, brace)) {
        const key = `ctm.ui.${name}`;
        if (!uiKeys.has(key)) uiKeys.set(key, { file: rel, line: lineAt(brace) });
      }
    }
  }
  return uiKeys;
}

/** (4) The top-level `const NAME = <expr>` declarations of one file, as name → expr text. */
function collectTopLevelConsts(masked) {
  const consts = new Map();
  for (const line of masked.split('\n')) {
    const m = /^\s*const\s+([A-Za-z_$][\w$]*)\s*=\s*(.*?);?\s*$/.exec(line);
    if (m && m[2].trim()) consts.set(m[1], m[2].trim());
  }
  return consts;
}

/** The text of the first argument of a call whose `(` is at `openParen` (balanced, quote-aware, top-level). */
function firstArgText(src, openParen) {
  let depth = 1;
  let i = openParen + 1;
  const start = i;
  while (i < src.length) {
    const c = src[i];
    if (c === '"' || c === '\'' || c === '`') {
      const q = c;
      i += 1;
      while (i < src.length) {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === q) { i += 1; break; }
        if (src[i] === '\n' && q !== '`') break;
        i += 1;
      }
      continue;
    }
    if (c === '(' || c === '[' || c === '{') { depth += 1; i += 1; continue; }
    if (c === ')' || c === ']' || c === '}') { depth -= 1; if (depth === 0) return src.slice(start, i).trim(); i += 1; continue; }
    if (c === ',' && depth === 1) return src.slice(start, i).trim();
    i += 1;
  }
  return src.slice(start, i).trim();
}

/** The index of the first top-level `+` in `text`, or -1 (quote/bracket aware). */
function topLevelPlusIndex(text) {
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === '"' || c === '\'' || c === '`') {
      const q = c; i += 1;
      while (i < text.length) {
        if (text[i] === '\\') { i += 2; continue; }
        if (text[i] === q) break;
        i += 1;
      }
      continue;
    }
    if (c === '(' || c === '[' || c === '{') depth += 1;
    else if (c === ')' || c === ']' || c === '}') depth -= 1;
    else if (c === '+' && depth === 0) return i;
  }
  return -1;
}

/** Resolve a template literal body to its leading literal string (via in-file consts), or null. */
function resolveTemplate(body, consts, depth) {
  let out = '';
  let i = 0;
  while (i < body.length && body[i] !== '`') {
    if (body.startsWith('${', i)) {
      let d = 1;
      let j = i + 2;
      while (j < body.length && d > 0) {
        if (body[j] === '{') d += 1;
        else if (body[j] === '}') d -= 1;
        j += 1;
      }
      const resolved = resolveKeyExpr(body.slice(i + 2, j - 1), consts, depth + 1);
      if (!resolved) return { raw: out, isPrefix: out.length > 0 };
      out += resolved.raw;
      if (resolved.isPrefix) return { raw: out, isPrefix: true };
      i = j;
      continue;
    }
    const next = body.indexOf('${', i);
    const tick = body.indexOf('`', i);
    let stop = body.length;
    if (next !== -1) stop = Math.min(stop, next);
    if (tick !== -1) stop = Math.min(stop, tick);
    out += body.slice(i, stop);
    i = stop;
    if (i < body.length && body[i] === '`') break;
    if (next === -1) break;
  }
  return { raw: out, isPrefix: false };
}

/**
 * Resolve a key expression to `{ raw, isPrefix }` — the literal key, or the literal HEAD of a
 * `'prefix' + expr` / template. Handles a string literal, an in-file `const`, a template literal and a
 * concatenation. Anything else (a function call, a member expression, an out-of-file variable) is null —
 * the documented limit of this source ("an indirect key is not seen").
 */
function resolveKeyExpr(expr, consts, depth = 0) {
  if (!expr || depth > 6) return null;
  const text = expr.trim();
  if (!text) return null;
  let m = /^'([^'\\]*)'$/.exec(text) || /^"([^"\\]*)"$/.exec(text);
  if (m) return { raw: m[1], isPrefix: false };
  if (text.startsWith('`')) return resolveTemplate(text.slice(1), consts, depth);
  if (/^[A-Za-z_$][\w$]*$/.test(text)) {
    if (!consts.has(text)) return null;
    return resolveKeyExpr(consts.get(text), consts, depth + 1);
  }
  const plus = topLevelPlusIndex(text);
  if (plus !== -1) {
    const head = resolveKeyExpr(text.slice(0, plus), consts, depth + 1);
    if (head && head.raw) return { raw: head.raw, isPrefix: true };
  }
  return null;
}

/**
 * (4) The first argument of every `setSetting(` call in CTM source, as a scoped key → {file, line}. The
 * first argument is a literal, an in-file const, or the literal head of a `'prefix' + expr` / template —
 * this is what catches the `'queue_draft_' + sessionId` / `memda_draft_` families that the ui_/policy
 * sources never saw. Indirect keys (a call, a member expression, a variable from another module) are not
 * seen.
 */
function scanSettingWriters(root) {
  const out = new Map();
  const dirs = ['public', 'lib', 'server'].map((d) => path.join(root, CTM, d));
  const files = [path.join(root, CTM, 'api-prompts.js')];
  for (const dir of dirs) walkFiles(dir, (p) => /\.(js|mjs|cjs)$/.test(p), files);
  for (const file of files) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); }
    catch { continue; } // HANDLE: an unreadable file contributes no keys
    const masked = maskComments(text);
    const rel = path.relative(root, file);
    const consts = collectTopLevelConsts(masked);
    const re = /\bsetSetting\s*\(/g;
    let m;
    while ((m = re.exec(masked)) !== null) {
      const resolved = resolveKeyExpr(firstArgText(masked, masked.indexOf('(', m.index)), consts);
      if (!resolved || !resolved.raw) continue;
      const name = resolved.raw.startsWith('ui_')
        ? `ctm.ui.${resolved.raw.replace(/^ui_/, '')}`
        : `ctm.setting.${resolved.raw}`;
      if (!out.has(name)) out.set(name, { file: rel, line: masked.slice(0, m.index).split('\n').length });
    }
  }
  return out;
}

/** (2a) literal `ui_*` keys in a set of directories, quoted or as a bare object-property name. */
function scanUiLiterals(root) {
  const uiKeys = new Map();
  const dirs = ['public', 'lib', 'server'].map((d) => path.join(root, CTM, d));
  const files = [path.join(root, CTM, 'api-prompts.js')];
  for (const dir of dirs) walkFiles(dir, (p) => /\.(js|mjs|cjs|html)$/.test(p), files);
  for (const file of files) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); }
    catch { continue; } // HANDLE: an unreadable file contributes no keys
    const masked = maskComments(text);
    const rel = path.relative(root, file);
    const lines = masked.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const re = /['"`]ui_[a-z0-9_]+/g;
      let m;
      while ((m = re.exec(lines[i])) !== null) {
        const key = `ctm.ui.${m[0].slice(1).replace(/^ui_/, '')}`;
        if (!uiKeys.has(key)) uiKeys.set(key, { file: rel, line: i + 1 });
      }
      // A ui_* key written as an OBJECT PROPERTY (not a quoted literal) — e.g. the raw
      // `fetch(API('/settings'), { body: JSON.stringify({ ui_editor_zoom: currentZoom }) })`
      // writers in public/prompts.html:3691 and public/js/prompts.js:3581 — is still a settings key.
      const bare = /(^|[^\w$])ui_[a-z0-9_]+\s*:/g;
      while ((m = bare.exec(lines[i])) !== null) {
        const raw = m[0].slice(m[1].length).trim().replace(/:$/, '');
        const key = `ctm.ui.${raw.replace(/^ui_/, '')}`;
        if (!uiKeys.has(key)) uiKeys.set(key, { file: rel, line: i + 1 });
      }
    }
  }
  return uiKeys;
}

/**
 * The four tree-resident modules the scan needs, loaded with LITERAL specifiers of this bin
 * directory's own tree (see the header for why a `--root`-derived specifier is not usable).
 */
function loadModules() {
  return {
    scope: require('../packages/shared/config-scope.js'),
    policy: require('../packages/ctm/lib/settings-key-policy.js'),
    registry: require('../packages/ctm/lib/pool-config-registry.js'),
    kv: require('./kv-key-literal-lint.js'),
  };
}

/**
 * Every key in every family (see header), as Map(scoped name → {file, line}).
 * Throws an Error whose message carries the `kv scan failed under <root>:` prefix when the kv scan
 * cannot run (a --root that is not a git work tree is the usual cause).
 */
function enumerateKeys(root, modules) {
  const { scope, policy, registry, kv } = modules;
  const { scopedName } = scope;
  const enumerated = new Map(); // scoped name → {file, line}

  // (1) CTM settings keys
  const policyRel = `${CTM}/lib/settings-key-policy.js`;
  const policyText = readIfPresent(path.join(root, CTM, 'lib', 'settings-key-policy.js'));
  for (const rawKey of [...policy.ALLOWED_SETTING_KEYS, ...policy.ADMIN_SETTING_KEYS]) {
    const name = scopedName('ctm.setting', rawKey);
    if (!enumerated.has(name)) enumerated.set(name, firstLineWith(policyText, `'${rawKey}'`, policyRel));
  }

  // (1b) the v1 registry's ctm rows (this is what (f) needs, and what makes a constant-written
  // setting such as backup_retention_days enumerable at all)
  const registryRel = `${CTM}/lib/pool-config-registry.js`;
  const registryText = readIfPresent(path.join(root, CTM, 'lib', 'pool-config-registry.js'));
  const registryScoped = new Map(); // registry entry.key → scoped name
  for (const entry of registry.poolKeys()) {
    let name;
    if (entry.adapter === 'ctmUiSetting') name = scopedName('ctm.ui', entry.arg);
    else if (entry.adapter === 'ctmSetting') name = scopedName('ctm.setting', entry.arg);
    else name = entry.key;
    registryScoped.set(entry.key, name);
    if (!enumerated.has(name)) enumerated.set(name, firstLineWith(registryText, `'${entry.key}'`, registryRel));
  }

  // (2) ui_* literals and savePref()/savePrefs() prefs
  for (const [name, loc] of scanUiLiterals(root)) if (!enumerated.has(name)) enumerated.set(name, loc);
  for (const [name, loc] of scanPrefWriters(root)) if (!enumerated.has(name)) enumerated.set(name, loc);

  // (3) Memda kv keys
  let kvLiterals;
  try {
    kvLiterals = kv.collectKvLiterals({ root }, { forms: ['call', 'rpc'] });
  } catch (err) {
    throw new Error(`kv scan failed under ${root}: ${err.message}`);
  }
  for (const { key, file, line } of kvLiterals) {
    const name = scopedName('memda.kv', key);
    if (!enumerated.has(name)) enumerated.set(name, { file, line });
  }

  // (4) the first argument of every setSetting(call — the only source that sees the const-written or
  // prefix-concatenated families (`'queue_draft_' + id`, a module const), which the policy/ui scans miss.
  for (const [name, loc] of scanSettingWriters(root)) if (!enumerated.has(name)) enumerated.set(name, loc);

  return { enumerated, registryScoped, kvLiterals };
}

/** The six checks (a)..(f) as [{id, title, lines}] — empty when the tree is clean. */
function checkFailures({ enumerated, registryScoped, modules }) {
  const { scope, policy, registry } = modules;
  const { scopeOf, isDeclared, DECLARATIONS, NOT_KEYS, SECRET_RE, MACHINE_FACT_RE } = scope;
  const failures = [];

  // (a) an enumerated key that would travel as pool with no recorded decision. An internal-state family
  // (`ctm.setting.queue_draft_`, `ctm.ui.active_prompt`, …) is a recorded decision by construction, not a gap.
  const isInternal = typeof registry.isInternalStateKey === 'function' ? registry.isInternalStateKey : () => false;
  const undeclared = [];
  for (const [name, loc] of enumerated) {
    if (isDeclared(name)) continue;
    if (NOT_KEYS.includes(name)) continue;
    if (isInternal(name)) continue;
    if (scopeOf(name) === 'pool') undeclared.push([name, loc]);
  }
  if (undeclared.length) {
    failures.push({
      id: 'a',
      title: `(a) ${undeclared.length} key(s) would travel as pool with no declaration:`,
      lines: undeclared.sort((x, y) => (x[0] < y[0] ? -1 : 1)).map(([name, loc]) => `${name}  ${loc.file}:${loc.line}`),
    });
  }

  // (b) a declaration / NOT_KEYS entry whose key is no longer enumerated (stale)
  const stale = [];
  for (const name of Object.keys(DECLARATIONS)) if (!enumerated.has(name)) stale.push(name);
  for (const name of NOT_KEYS) if (!enumerated.has(name)) stale.push(name);
  if (stale.length) {
    failures.push({
      id: 'b',
      title: `(b) ${stale.length} declaration(s)/NOT_KEYS entry(ies) are no longer enumerated (stale):`,
      lines: stale.sort(),
    });
  }

  // (c) a pool declaration matching MACHINE_FACT_RE / SECRET_RE without an override
  const needOverride = [];
  for (const [name, entry] of Object.entries(DECLARATIONS)) {
    if (entry.scope !== 'pool' || entry.machineFactOverride) continue;
    if (MACHINE_FACT_RE.test(name) || SECRET_RE.test(name)) needOverride.push(name);
  }
  if (needOverride.length) {
    failures.push({
      id: 'c',
      title: `(c) ${needOverride.length} pool declaration(s) match MACHINE_FACT_RE/SECRET_RE without machineFactOverride:`,
      lines: needOverride.sort(),
    });
  }

  // (d) an ADMIN_SETTING_KEYS key declared pool. The class (b) list has ONE source of truth —
  // lib/settings-key-policy.js — and this is the cross-check against it.
  const adminPool = [];
  for (const [name, entry] of Object.entries(DECLARATIONS)) {
    if (entry.scope !== 'pool') continue;
    if (!name.startsWith('ctm.setting.')) continue;
    const raw = name.slice('ctm.setting.'.length);
    if (policy.ADMIN_SETTING_KEYS.includes(raw)) adminPool.push(name);
  }
  if (adminPool.length) {
    failures.push({
      id: 'd',
      title: `(d) ${adminPool.length} ADMIN_SETTING_KEYS key(s) declared pool (forbidden):`,
      lines: adminPool.sort(),
    });
  }

  // (e) a scope:'secret' key that is in the v1 registry
  const secretInRegistry = [];
  for (const [name, entry] of Object.entries(DECLARATIONS)) {
    if (entry.scope !== 'secret') continue;
    if ([...registryScoped.values()].includes(name)) secretInRegistry.push(name);
  }
  if (secretInRegistry.length) {
    failures.push({
      id: 'e',
      title: `(e) ${secretInRegistry.length} secret declaration(s) appear in the v1 pool registry:`,
      lines: secretInRegistry.sort(),
    });
  }

  // (f) every v1-registry key must resolve to pool
  const notPool = [];
  for (const [registryKey, name] of registryScoped) {
    if (scopeOf(name) !== 'pool') notPool.push([registryKey, name, scopeOf(name)]);
  }
  if (notPool.length) {
    failures.push({
      id: 'f',
      title: `(f) ${notPool.length} v1-registry key(s) do not resolve to pool:`,
      lines: notPool.sort((x, y) => (x[0] < y[0] ? -1 : 1)).map(([registryKey, name, got]) => `${registryKey} → ${name} (${got})`),
    });
  }

  return failures;
}

/**
 * Run the checks over `root`, returning a code + structured result. Never throws for a bad tree.
 * `modules` defaults to this bin directory's own tree; a caller that needs a different declarations
 * table (a test) injects it here rather than through a fixture file — see the header.
 */
function run({ root, modules = loadModules() }) {
  let scan;
  try {
    scan = enumerateKeys(root, modules);
  } catch (err) {
    return { code: 2, error: err.message, failures: [] };
  }

  const { enumerated, registryScoped, kvLiterals } = scan;
  const failures = checkFailures({ enumerated, registryScoped, modules });
  const counts = { pool: 0, machine: 0, secret: 0 };
  for (const name of enumerated.keys()) counts[modules.scope.scopeOf(name)] += 1;

  return {
    code: failures.length ? 1 : 0,
    failures,
    counts,
    keyCount: enumerated.size,
    declaredCount: Object.keys(modules.scope.DECLARATIONS).length,
    uiLiteralCount: scanUiLiterals(root).size,
    settingWriterCount: scanSettingWriters(root).size,
    kvLiteralCount: kvLiterals.length,
  };
}

/** Render a `run()` result to the CLI's stdout/stderr text + exit code. */
function render(result, root) {
  if (result.code === 2) {
    return { code: 2, stdout: '', stderr: `[config-scope-lint] ${result.error}\n` };
  }
  if (result.code === 1) {
    const total = result.failures.reduce((n, group) => n + group.lines.length, 0);
    let stderr = `[config-scope-lint] ${total} failure(s) in ${result.failures.length} group(s) under ${root}:\n`;
    for (const group of result.failures) {
      stderr += `  ${group.title}\n`;
      for (const line of group.lines) stderr += `      ${line}\n`;
    }
    return { code: 1, stdout: '', stderr };
  }
  const { counts } = result;
  const stdout = `[config-scope-lint] ok — ${result.keyCount} key(s): pool ${counts.pool}, machine ${counts.machine}, secret ${counts.secret} ` +
    `(${result.declaredCount} declared, ${result.uiLiteralCount} ui literals, ${result.kvLiteralCount} kv literal(s))\n`;
  return { code: 0, stdout, stderr: '' };
}

/** The whole CLI as a function: argv in, {code, stdout, stderr} out (no process.exit, no spawn). */
function lint(argv = process.argv.slice(2)) {
  const { root } = parseArgs(argv);
  return render(run({ root }), root);
}

function main() {
  const { code, stdout, stderr } = lint();
  if (stdout) process.stdout.write(stdout);
  if (stderr) process.stderr.write(stderr);
  process.exit(code);
}

module.exports = {
  parseArgs,
  maskComments,
  walkFiles,
  readIfPresent,
  firstLineWith,
  objectLiteralKeys,
  scanPrefWriters,
  scanUiLiterals,
  scanSettingWriters,
  loadModules,
  enumerateKeys,
  checkFailures,
  run,
  render,
  lint,
};

if (require.main === module) main();
