'use strict';

// The "Per-machine rehearsal receipt" gate row: the rehearsal's
// own evidence file, and the read-only check that says whether a receipt is still valid for THIS code.
//
// `--rehearse` writes `<scratch>/receipt.json` (schema 1). It is the artifact:
// ONE file per machine, tied to the exact migrator code that produced it by a sha256 over the sorted
// contents of this directory's `*.js` + `*.json`, so "the receipt is fresh" is checkable
// (`--check-receipt <file>`) instead of a reading of its timestamp. Review: a receipt older than the
// newest CTM migration or migrator commit is not valid, and the runbook requires a fresh one.
//
// What the receipt holds, and what it never holds:
//   * COUNTS, NAMES and RELATIVE paths only -- never a cell value, and never an absolute home path. A
//     receipt is copied between machines and pasted into a review, so every `source` path is relative
//     to the source root (or `~`-relative when it names something under HOME).
//   * the per-table row counts of the source brain vs the migrated target brain, for the tables the
//     column manifest classes (numbers only -- the `memories` row count is one of them).
//   * `go`: the gate -- true only when every count is zero, the source was proven unchanged, and the
//     sandboxed apply and its verifier both said ok; otherwise false, with the failing fields NAMED.
//
// Requires only node: builtins, ../brand.js and siblings (a sibling here is only ever required for
// data, never for behaviour: this module must not be able to form a require cycle).

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { withStagedSource } = require('./nested-sqlite');
// The agent workspace package's directory in THIS checkout, for the closure walk below. It is a
// workspace DIRECTORY name (the walk's own layout), not a legacy-home input, so it is READ from the
// sibling that already owns it -- `agent-config.js` TARGET_AGENT_DIR, which the export rewrites to
// the export's own layout -- rather than spelled here as a brand literal the export would re-spell.
// (tests/migrate-legacy-literal-guard.test.js is the guard for exactly that class of literal.)
const { TARGET_AGENT_DIR } = require('./agent-config');
// The tools-checkout CTM project directory name is private data (lib/legacy-names.js); the closure walk
// resolves the CTM package through it in a tools-layout checkout, never through a literal.
const { TOOLS_LAYOUT } = require('../legacy-names');

const RECEIPT_NAME = 'receipt.json';
const RECEIPT_SCHEMA = 1;
// The migrator directory (`packages/installer/lib/migrate`) and the installer's `lib/` above it.
const MIGRATE_DIR = __dirname;
const INSTALLER_LIB = path.dirname(__dirname);
const DATA_DIR_NAME = 'data';
// The migrator's two entrypoints, relative to packages/installer/lib: the verb dispatcher (`migrate/index.js`)
// and the cut-over that runs the migrator in production (`cutover/switch.js`). The require closure the
// receipt hash covers is computed from these, so a code path EITHER verb can reach is certified -- not
// just the files beside this one (the old hash covered only `migrate/*`).
const HASH_ENTRYPOINTS = Object.freeze(['migrate/index.js', 'cutover/switch.js']);

// ---- the receipt's link to the code that produced it ---------------------------------------------

// The installer package's own name and version (informational: a null is reported, never a refusal).
function readInstallerPackage(fsImpl = fs) {
  try {
    const pkg = JSON.parse(fsImpl.readFileSync(path.join(MIGRATE_DIR, '..', '..', 'package.json'), 'utf8'));
    return {
      package: typeof pkg.name === 'string' ? pkg.name : null,
      version: typeof pkg.version === 'string' ? pkg.version : null,
    };
  } catch {
    // HANDLE: the version is informational; an unreadable package.json must not fail an otherwise
    // good rehearsal (the receipt still carries the hash, which is what freshness is checked against).
    return { package: null, version: null };
  }
}

// ---- the migrator's require closure (the code the hash certifies) --------------------------------

// The ONE marker an installer source file uses to declare a deliberate run-time `require(<expr>)` seam:
// a call that loads a file of the INSTALLED core (outside this tree), so it is not a migrator member the
// walk could follow. lib/package-closure.js already recognises it (RUNTIME_REQUIRE_MARKER); the migrator
// closure reads the same marker on the call's line or the line above it, so every seam is classified the
// same way (today: lib/plugins.js resolveEngine and lib/doctor.js resolvePluginHost). An UNMARKED
// non-literal require is still reported, never silently dropped.
const RUNTIME_REQUIRE_MARKER = 'pack-closure: runtime-require';

// Whether the source at `index` (a require-call offset, line structure identical to the masked text the
// walk reads) carries the runtime-require marker on its own line or the line above.
function isRuntimeRequireSeam(source, line) {
  const lines = source.split('\n');
  const onCall = lines[line - 1] || '';
  const above = lines[line - 2] || '';
  return onCall.includes(RUNTIME_REQUIRE_MARKER) || above.includes(RUNTIME_REQUIRE_MARKER);
}

// Whether a `/` can start a regex literal: true right after an operator or opening bracket, false after
// a value, a closing bracket or a string. Kept small -- only enough to stop a `//` inside a regex
// literal (e.g. /a\/\/b/) from reading as a comment.
const REGEX_AFTER = new Set(['=', '(', ',', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '^', '~', '<', '>']);

function isSpaceChar(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\v' || ch === '\f';
}

function isWordChar(ch) {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch === '_' || ch === '$';
}

// The index just past the string/template literal opening at `start` (backslash escapes honoured).
// The literal's CONTENTS are left untouched by maskComments -- only comments are blanked -- so a
// `require('./x')` specifier survives to be read.
function skipQuoted(text, start) {
  const quote = text[start];
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === '\\') { i += 2; continue; }
    if (text[i] === quote) return i + 1;
    if (quote !== '`' && text[i] === '\n') return i + 1; // unterminated single/double string
    i += 1;
  }
  return i;
}

// The index just past a regex literal opening at `start`, or `start` itself when this `/` does not
// begin one (an empty match means "not a regex here" to the caller).
function skipRegex(text, start) {
  let i = start + 1;
  let inClass = false;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') { i += 2; continue; }
    if (ch === '\n') return start; // a regex literal cannot span a line: this was a bare slash
    if (ch === '[') inClass = true;
    else if (ch === ']') inClass = false;
    else if (ch === '/' && !inClass) return i + 1;
    i += 1;
  }
  return start;
}

// Mask every `//` and `/* */` comment to spaces, keeping every other byte -- string, template and
// regex-literal contents included -- exactly in place, so an offset into the masked text is the same
// offset into the source and a line number survives. Small and local on purpose: this package ships
// standalone (create-memda's `files` is bin/, lib/, README.md) and may not require repo-only tooling
// such as tools/lib/lint-mask.js. Only COMMENTS are masked: a commented-out `require` must not count.
function maskComments(source) {
  const text = String(source);
  const out = text.split('');
  const len = text.length;
  let canStartRegex = true;
  let i = 0;
  while (i < len) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === '/' && next === '/') {
      while (i < len && text[i] !== '\n') { out[i] = ' '; i += 1; }
      continue;
    }
    if (ch === '/' && next === '*') {
      out[i] = ' '; out[i + 1] = ' '; i += 2;
      while (i < len && !(text[i] === '*' && text[i + 1] === '/')) { if (text[i] !== '\n') out[i] = ' '; i += 1; }
      if (i < len) { out[i] = ' '; out[i + 1] = ' '; i += 2; }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { i = skipQuoted(text, i); canStartRegex = false; continue; }
    if (ch === '/' && canStartRegex) {
      const end = skipRegex(text, i);
      if (end > i) { i = end; canStartRegex = false; continue; }
    }
    if (isSpaceChar(ch)) { i += 1; continue; }
    if (isWordChar(ch) || ch === ')' || ch === ']') { canStartRegex = false; i += 1; continue; }
    canStartRegex = REGEX_AFTER.has(ch);
    i += 1;
  }
  return out.join('');
}

function nextNonSpace(text, from) {
  for (let i = from; i < text.length; i += 1) if (!isSpaceChar(text[i])) return i;
  return null;
}

// The string literal beginning at the quote `text[start]`, or null when it is unterminated on its line.
function readStringLiteral(text, start) {
  const quote = text[start];
  let value = '';
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') { value += text[i + 1] || ''; i += 2; continue; }
    if (ch === quote) return { value, end: i + 1 };
    if (ch === '\n') return null;
    value += ch;
    i += 1;
  }
  return null;
}

function lineOf(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) if (text[i] === '\n') line += 1;
  return line;
}

// Resolve a literal relative `require` specifier against the requiring file's own directory, the way
// Node resolves a relative path: the exact name, then `.js`, then `/index.js`, then `.json`. Relative
// specifiers only -- a bare package name is never followed, so the walk never enters node_modules.
function resolveRelativeRequire(fromFile, spec, fsImpl) {
  const base = path.resolve(path.dirname(fromFile), spec);
  for (const candidate of [base, `${base}.js`, path.join(base, 'index.js'), `${base}.json`]) {
    try {
      if (fsImpl.statSync(candidate).isFile()) return candidate;
    } catch {
      // expected: a candidate that is not the resolved file
    }
  }
  return null;
}

// The workspace-package specifiers the tools -> OSS export writes in place of a cross-package relative
// require (the export transform's init: a file inside a named workspace package reaches a
// sibling package by NAME, `'../../shared/x'` -> `'@memda/shared/x'`). The exported tree resolves them
// through node_modules workspace links, which the walk never enters, so the closure maps each package
// to its directory under the PACKAGES ROOT (the installer package's parent: the repo root in tools,
// `packages/` in the export) itself. Each package lists the directory it has in either layout, tried
// in order; the first that holds the target wins. The agent row's tools-layout name is READ from the
// sibling `agent-config.js` TARGET_AGENT_DIR rather than written here: it is a workspace DIRECTORY
// name (the closure walk's own layout), not a legacy-home input, so it must follow the checkout
// instead of being a brand literal the export re-spells. The CTM row's tools-layout name is likewise
// private data, read from lib/legacy-names.js (`TOOLS_LAYOUT.ctmDir`). Without this the export's
// closure silently lost every shared and CTM file the migrator executes
// (packages/shared/public-runtime.js, packages/ctm/lib/env-file-path.js, ...), so the receipt hash
// certified less code there than here.
const PACKAGE_SCOPE = '@memda/';
const PACKAGE_DIRS = Object.freeze({
  shared: Object.freeze(['shared']),
  ctm: Object.freeze(['ctm', TOOLS_LAYOUT.ctmDir].filter(Boolean)),
  agent: Object.freeze(['agent', ...TARGET_AGENT_DIR]),
});

// The packages root a closure walk resolves package specifiers against: the installer package's parent.
function packagesRoot(libDir) {
  return path.dirname(path.dirname(libDir));
}

// Resolve `@memda/<package>/<subpath>` to the file it names under `root`, trying the package's
// directory in each layout (PACKAGE_DIRS) with the same extension order as a relative specifier.
// Returns null for an unknown package, a bare package name (no subpath: it would resolve through the
// package's `main`, which no migrator file relies on), a subpath that resolves in no layout, or a
// subpath whose `..` segments walk OUT of the package's own directory.
function resolvePackageRequire(root, spec, fsImpl) {
  const rest = spec.slice(PACKAGE_SCOPE.length);
  const slash = rest.indexOf('/');
  if (slash <= 0 || slash === rest.length - 1) return null;
  const dirs = PACKAGE_DIRS[rest.slice(0, slash)];
  if (!dirs) return null;
  for (const dir of dirs) {
    const packageDir = path.join(root, dir);
    // resolveRelativeRequire resolves against dirname(fromFile): a placeholder file inside the package dir.
    const resolved = resolveRelativeRequire(path.join(packageDir, '_'), `./${rest.slice(slash + 1)}`, fsImpl);
    // Containment is per layout: a subpath that escapes THIS package directory is unresolvable here, never
    // silently accepted by the next layout. A real package member always stays inside its own directory.
    if (resolved && (resolved === packageDir || resolved.startsWith(packageDir + path.sep))) return resolved;
  }
  return null;
}

/**
 * The migrator's computed static `require` closure: the files the migrate and switch verbs execute,
 * found by BFS from HASH_ENTRYPOINTS over comment-masked source. Relative `require('./x' | '../x')`
 * specifiers are followed wherever they resolve -- across the installer package boundary into the
 * sibling `packages/shared/**` and `packages/ctm/lib/**` trees -- but never into node_modules. So are the
 * `@memda/<package>/<subpath>` specifiers the export rewrites those cross-package edges into (see
 * PACKAGE_DIRS), so the closure covers the same files in the tools layout (packages/installer/, packages/shared/,
 * packages/ctm/) and the exported one (packages/installer, packages/shared, packages/ctm).
 *
 * `nonLiteral` names the `require(<not-a-string-literal>)` call sites inside the closure that carry NO
 * runtime-require marker: a member reached only through one is invisible to the walk, so
 * the test refuses a non-empty list unless each site is justified by name. `runtimeSeams` names the
 * marked non-literal sites -- the deliberate run-time lookups (lib/plugins.js resolveEngine,
 * lib/doctor.js resolvePluginHost) that load a file of the INSTALLED core and are therefore not migrator
 * members; the marker is the single source of truth (lib/package-closure.js reads the same one), so a
 * marked seam never reds the test and an unmarked dynamic require always does. `unresolved` names the
 * `@memda/...` specifiers that resolved to no file: an edge the walk could not follow is never a silently
 * smaller closure, and migratorSourceHash returns null while the list is non-empty.
 *
 * @param {{ libDir?: string, fs?: object }} [options]
 * @returns {{ files: string[], nonLiteral: string[], runtimeSeams: string[], unresolved: string[] }}
 *   absolute file paths (sorted), non-literal require sites as `<libDir-relative path>:<1-based line>`
 *   (marked seams in `runtimeSeams`, unmarked in `nonLiteral`), and unresolved package specifiers as
 *   `<libDir-relative path>:<1-based line> <specifier>`.
 */
function migratorClosure({ libDir = INSTALLER_LIB, fs: fsImpl = fs } = {}) {
  const files = new Set();
  const nonLiteral = new Set();
  const runtimeSeams = new Set();
  const unresolved = new Set();
  const root = packagesRoot(libDir);
  const site = (file, index, masked) => `${path.relative(libDir, file).split(path.sep).join('/')}:${lineOf(masked, index)}`;
  const queue = HASH_ENTRYPOINTS.map((rel) => path.join(libDir, rel));
  while (queue.length > 0) {
    const file = queue.shift();
    if (files.has(file)) continue;
    // Recorded BEFORE it is read: an unreadable member still belongs to the closure, and
    // migratorSourceHash reads it too and returns null rather than silently hashing a smaller set.
    files.add(file);
    let source;
    try {
      source = fsImpl.readFileSync(file, 'utf8');
    } catch {
      continue; // REPORT: migratorSourceHash turns this same failure into null
    }
    const masked = maskComments(source);
    const call = /\brequire\s*\(/g;
    let match;
    while ((match = call.exec(masked)) !== null) {
      const openParen = match.index + match[0].length - 1;
      const first = nextNonSpace(masked, openParen + 1);
      if (first === null) continue;
      const quote = masked[first];
      if (quote === "'" || quote === '"') {
        const literal = readStringLiteral(masked, first);
        if (literal == null) continue;
        let resolved = null;
        if (literal.value.startsWith('.')) {
          resolved = resolveRelativeRequire(file, literal.value, fsImpl);
        } else if (literal.value.startsWith(PACKAGE_SCOPE)) {
          resolved = resolvePackageRequire(root, literal.value, fsImpl);
          if (!resolved) unresolved.add(`${site(file, match.index, masked)} ${literal.value}`);
        }
        if (resolved && !resolved.split(path.sep).includes('node_modules') && !files.has(resolved)) queue.push(resolved);
      } else {
        // A non-literal require is either a DECLARED run-time seam (its marker names the reason, the same
        // marker lib/package-closure.js reads) or an unjustified dynamic require. The two are reported
        // separately so a caller can pin the seams by name while still refusing a new unmarked one.
        const at = site(file, match.index, masked);
        if (isRuntimeRequireSeam(source, lineOf(masked, match.index))) runtimeSeams.add(at);
        else nonLiteral.add(at);
      }
    }
  }
  return {
    files: [...files].sort(),
    nonLiteral: [...nonLiteral].sort(),
    runtimeSeams: [...runtimeSeams].sort(),
    unresolved: [...unresolved].sort(),
  };
}

/**
 * The migrator's identity hash: sha256 over `"v2\0" + version + "\0"` followed, for each input keyed by
 * its path RELATIVE to the installer package's PARENT dir and sorted, by `rel + "\0"` + bytes + `"\0\n"`.
 * The inputs are the computed require closure of the migrate and switch verbs (migratorClosure) unioned
 * with every `migrate/*.json` (the brand maps the migrator reads as data). A receipt from older cut-over
 * or shared code therefore no longer matches this code. Keys are relative to the
 * package's PARENT -- the repo root in the tools layout, `packages/` in the exported one -- never an
 * absolute home path, so the same code hashes the same in either layout.
 *
 * Any unreadable input hashes to `null`, which can never equal the current hash: an unreadable migrator
 * is a reason to distrust a receipt, never to accept one.
 *
 * @param {{ libDir?: string, fs?: object, version?: string|null }} [options]
 * @returns {string|null}
 */
function migratorSourceHash({ libDir = INSTALLER_LIB, fs: fsImpl = fs, version = readInstallerPackage(fsImpl).version } = {}) {
  const migrateDir = path.join(libDir, 'migrate');
  let migrateJson;
  try {
    migrateJson = fsImpl.readdirSync(migrateDir)
      .filter((name) => name.endsWith('.json'))
      .map((name) => path.join(migrateDir, name));
  } catch {
    return null; // REPORT: the caller compares against this; null never matches
  }
  const closure = migratorClosure({ libDir, fs: fsImpl });
  if (closure.unresolved.length > 0) return null; // REPORT: an edge the walk could not follow is "unknown"
  const parent = path.dirname(libDir);
  const inputs = [...new Set([...closure.files, ...migrateJson])]
    .map((file) => ({ file, rel: path.relative(parent, file).split(path.sep).join('/') }))
    .sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const hash = crypto.createHash('sha256');
  hash.update('v2\u0000');
  hash.update(version === null || version === undefined ? '' : String(version));
  hash.update('\u0000');
  for (const { file, rel } of inputs) {
    let bytes;
    try {
      bytes = fsImpl.readFileSync(file);
    } catch {
      return null; // REPORT: an input we cannot read is "unknown", never a silently smaller hash
    }
    hash.update(`${rel}\u0000`);
    hash.update(bytes);
    hash.update('\u0000\n');
  }
  return hash.digest('hex');
}

/**
 * This code's own migrator identity: the installer package name/version and the hash above.
 *
 * @returns {{ package: string|null, version: string|null, sha256: string|null }}
 */
function currentMigrator(options = {}) {
  const fsImpl = options.fs || fs;
  const libDir = options.libDir || INSTALLER_LIB;
  const pkg = readInstallerPackage(fsImpl);
  return { package: pkg.package, version: pkg.version, sha256: migratorSourceHash({ libDir, fs: fsImpl }) };
}

/**
 * Read-only: is `file` a rehearsal receipt this code could have produced? True only when its
 * `migrator.sha256` equals the current one; anything else is refused WITH THE REASON (a stale one
 * names both hashes). Writes nothing.
 *
 * @param {{ file: string, fs?: object }} options
 * @returns {{ ok: boolean, file: string, reason?: string, stale?: boolean, receipt?: object, current: object, switchReady?: boolean, liveEvidence?: boolean }}
 */
function checkReceipt({ file, fs: fsImpl = fs }) {
  const current = currentMigrator({ fs: fsImpl });
  const missing = (reason) => ({ ok: false, file, reason, current });
  if (!file) return missing('--check-receipt needs the path of a receipt file');
  let text;
  try {
    text = fsImpl.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return missing(`no receipt at ${file}`);
    throw error; // RETHROW: EACCES and friends must not read as "no receipt"
  }
  let receipt;
  try {
    receipt = JSON.parse(text);
  } catch {
    // REPORT: a corrupt receipt names itself; reading it as "not ours" would hide a truncated copy.
    return missing(`${file} is not valid JSON`);
  }
  if (!receipt || typeof receipt !== 'object' || receipt.schema !== RECEIPT_SCHEMA) {
    return missing(`${file} is not a schema ${RECEIPT_SCHEMA} rehearsal receipt`);
  }
  const sha = receipt.migrator && receipt.migrator.sha256;
  if (!sha) return missing(`${file} carries no migrator hash, so it cannot be tied to this code`);
  if (sha !== current.sha256) {
    return {
      ok: false,
      file,
      stale: true,
      current,
      reason: `stale receipt ${file}: its migrator hash ${sha} is not this migrator's ${current.sha256}; re-run --rehearse on this commit`,
    };
  }
  // The switch runs on a QUIESCED source: only a receipt that says go AND saw nothing change may back a
  // MIGRATE (`switchReady`, the switch's backing 'quiesced-go'). A LIVE receipt never backs a migrate --
  // it only admits the switch to preflight and quiesce, after which the switch stops the writers and
  // re-proves the quiesced source in the window (`liveEvidence`, backing 'live-evidence'; see
  // liveEvidenceGaps below). Anything else backs nothing.
  const switchReady = receipt.go === true && (receipt.sourceChangedTotal || 0) === 0 && (receipt.sourceChanged || []).length === 0;
  // Mutually exclusive with switchReady: `liveWritesOnly` requires a non-zero change total, which
  // switchReady refuses. Computed independently so each is readable on its own.
  const liveEvidence = liveEvidenceGaps(receipt).length === 0;
  return { ok: true, file, receipt, current, switchReady, liveEvidence };
}

// The live-evidence rule ------------------------------------------------------------------
//
// A LIVE rehearsal receipt (the criteria list) is not a switch go: the source was being
// written while it read, so `go` is false and `switchReady` is false. It is still EVIDENCE that this
// migrator code migrates this home cleanly, and the switch accepts it to admit the operator to preflight
// and quiesce, then re-proves the source in the window (cutover/switch.js). This is the criteria
// list, each bound to a field `buildRehearsalReceipt` really writes:
//
//   * the hash is fresh -- `checkReceipt` has already compared `migrator.sha256` (the caller only reaches
//     here once it has);
//   * `liveWritesOnly: true`, with `sourceChangedUnexplained` empty -- every changed path is one a
//     declared live-write class explains (live-writes.js);
//   * every `counts` key is 0 EXCEPT `refusals`, which is exactly 1: the receipt keeps only the refusal
//     COUNT (never the texts), so the single-source-changed refusal is bound as `counts.refusals === 1`
//     together with `failed` naming only `sourceUnchanged` (and `refusals`);
//   * `apply.ok === true` and `verify.ok === true`.
//
// Every criterion is checkable from the receipt's own fields; none is weakened or dropped. The gaps
// list names each unmet criterion, for the switch's refusal text.
//
// COUNT_KEYS is defined below (with `buildRehearsalReceipt`, which owns the receipt's shape): read it
// lazily inside the function so this module's load order does not matter.
function liveCountKeys() {
  return COUNT_KEYS.filter((key) => key !== 'refusals');
}

/**
 * The live-evidence criteria a receipt fails (empty array = it meets every one). See the block above.
 * @param {object|null} receipt
 * @returns {string[]} the unmet criteria names
 */
function liveEvidenceGaps(receipt) {
  if (!receipt || typeof receipt !== 'object') return ['receipt'];
  const gaps = [];
  if (receipt.liveWritesOnly !== true) gaps.push('liveWritesOnly');
  if ((receipt.sourceChangedUnexplained || []).length !== 0) gaps.push('sourceChangedUnexplained');
  const counts = receipt.counts || {};
  for (const key of liveCountKeys()) if ((counts[key] || 0) !== 0) gaps.push(`counts.${key}`);
  if ((counts.refusals || 0) !== 1) gaps.push('counts.refusals');
  const failed = Array.isArray(receipt.failed) ? receipt.failed : null;
  if (!failed || !failed.includes('sourceUnchanged') || !failed.every((key) => key === 'refusals' || key === 'sourceUnchanged')) gaps.push('failed');
  if (!receipt.apply || receipt.apply.ok !== true) gaps.push('apply.ok');
  if (!receipt.verify || receipt.verify.ok !== true) gaps.push('verify.ok');
  return gaps;
}

// The `--check-receipt` line: one sentence either way, never a stack.
function formatReceiptCheck(outcome) {
  const m = outcome.current || {};
  const version = m.version ? `${m.package || 'migrator'} ${m.version}` : 'this migrator';
  const sha = m.sha256 ? String(m.sha256).slice(0, 12) : 'unreadable';
  if (!outcome.ok) return `receipt: REFUSED -- ${outcome.reason}`;
  const go = outcome.receipt.go === true;
  return `receipt ok for ${version} (${sha}): ${outcome.file} at ${outcome.receipt.at || 'unknown'} go=${go} switchReady=${outcome.switchReady === true} liveEvidence=${outcome.liveEvidence === true}`;
}

// ---- building the receipt ------------------------------------------------------------------------

// A path as the receipt may carry it: RELATIVE to the source root, else `~`-relative under HOME, else
// the bare file name. An absolute home path is never written (privacy: a receipt is exported in a
// review and pasted between machines).
function sourceRelative({ root, home, file }) {
  if (!file) return null;
  // A home-relative display path (`~/.cache/...`, as left-in-place reports it) is already relative:
  // resolving it would read `~` as a directory under the runner's cwd.
  if (String(file).startsWith('~/')) return String(file);
  const rel = path.relative(root, file);
  if (rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel.split(path.sep).join('/');
  if (home) {
    const underHome = path.relative(home, file);
    if (underHome !== '' && !underHome.startsWith('..') && !path.isAbsolute(underHome)) {
      return `~/${underHome.split(path.sep).join('/')}`;
    }
  }
  return path.basename(file);
}

// One table's row count, or null when the database has no such table. Counts only: a cell value is
// never read, so an unknown-to-the-manifest column cannot leak.
function countRows(db, table) {
  try {
    return Number(db.prepare(`SELECT COUNT(*) AS n FROM "${String(table).replace(/"/g, '""')}"`).get().n);
  } catch {
    return null; // expected: an older source (or a partially migrated target) lacks a classed table
  }
}

function openReadOnly(file) {
  if (!file) return null;
  try {
    return new DatabaseSync(file, { readOnly: true });
  } catch {
    return null; // HANDLE: a brain that is not there (or not readable) is reported as null counts
  }
}

/**
 * The per-table row counts of the source brain vs the migrated target brain, for the tables the
 * column manifest classes. A table neither side has is dropped (the manifest classes 157 tables and
 * a real brain has a few dozen); a table the SOURCE has and the target lost stays, with `target: null`.
 *
 * @param {{ srcPath?: string|null, dstPath?: string, tables: object, fs?: object, stagingDir?: string|null }} o
 *   `stagingDir` is the run's own staging root (run-staging.js) when the caller has one: the private
 *   copy of the source brain belongs under the run, not in the system temp dir. `null` (a caller with
 *   no run: `--check-receipt`, a test) keeps that long-standing placement.
 * @returns {Object<string, { source: number|null, target: number|null }>}
 */
function brainTableCounts({ srcPath, dstPath, tables, fs: fsImpl = fs, stagingDir = null }) {
  // The SOURCE side is read through a private staged copy, never opened in place -- a
  // read-only open of a WAL-mode database creates `<db>-wal`/`<db>-shm` beside it.
  if (srcPath && fsImpl.existsSync(srcPath)) {
    return withStagedSource(srcPath, stagingDir, (copy) => brainTableCountsFrom({ srcPath: copy, dstPath, tables }), fsImpl);
  }
  return brainTableCountsFrom({ srcPath, dstPath, tables });
}

function brainTableCountsFrom({ srcPath, dstPath, tables }) {
  const src = openReadOnly(srcPath);
  const dst = openReadOnly(dstPath);
  try {
    const out = {};
    for (const table of tables) {
      const source = src ? countRows(src, table) : null;
      const target = dst ? countRows(dst, table) : null;
      if (source === null && target === null) continue;
      out[table] = { source, target };
    }
    return out;
  } finally {
    if (src) src.close();
    if (dst) dst.close();
  }
}

// The bytes the run carried unchanged into `<target>/legacy-archive/`, from the manifest that proves
// them (files-manifest.js, action `archive`). Counts only; a missing or unreadable manifest reports
// zero rather than throwing -- the rehearsal's own verify-files step is what refuses a bad manifest.
function archiveTotals({ targetRoot, fs: fsImpl = fs }) {
  let manifest;
  try {
    // The streaming reader: a manifest of millions of entries is past V8's string cap as one string.
    // Required here, not at the top, so receipt.js loads without files-manifest.js's graph.
    manifest = require('./files-manifest').readManifest(targetRoot, fsImpl);
  } catch {
    // HANDLE: no manifest yet (the run refused before the file step) -- report zero, never throw.
    return { files: 0, bytes: 0 };
  }
  const entries = manifest && Array.isArray(manifest.entries) ? manifest.entries.filter((entry) => entry.action === 'archive') : [];
  return {
    files: entries.length,
    bytes: entries.reduce((n, entry) => n + (Number.isFinite(entry.bytes) ? entry.bytes : 0), 0),
  };
}

// The manifest's `generatedFrom`, reduced to the two version markers a receipt is about: the
// database's `PRAGMA user_version` and, where the manifest names one, its `settings.schema_version`
// row. The table COUNT stays out: the receipt is a freshness/coverage record, not a schema dump.
function manifestGeneratedFrom(columns) {
  const from = (columns && columns.generatedFrom) || {};
  const out = {};
  for (const [db, spec] of Object.entries(from)) {
    if (!spec || typeof spec !== 'object') continue;
    out[db] = { userVersion: spec.userVersion === undefined ? null : spec.userVersion, schemaVersion: spec.schemaVersion === undefined ? null : spec.schemaVersion };
  }
  return out;
}

// The counts `go` is computed from, in the receipt's own key order. Every one of them is a NUMBER of
// problems, so "all zero" is the gate.
const COUNT_KEYS = Object.freeze([
  'censusUnclassified', 'censusUncovered', 'filesUnclassified',
  'verifyMismatches', 'manifestMisses', 'filesUnaccounted', 'identityUnadopted', 'refusals',
]);

/**
 * Assemble the rehearsal's receipt (schema 1).
 *
 * @param {{ at?: string|number, brand: object, sourceRoot: string, homedir?: string, layout: object,
 *   apply: object, verify: object, columns?: object, targetRoot: string, result?: object, fs?: object,
 *   stagingDir?: string|null }} options
 *   `layout` is `resolveLegacyLayout`'s answer for the REAL source; `apply`/`verify` are the rehearsal's
 *   own sandboxed apply result and verifier summary. `stagingDir` is where the private copy of the
 *   source brain this counts through is made (run-staging.js); null keeps the system temp placement.
 * @returns {object} the receipt (also what `--check-receipt` reads back)
 */
function buildRehearsalReceipt({ at, brand, sourceRoot, homedir, layout, apply, verify, columns, targetRoot, result, fs: fsImpl = fs, stagingDir = null }) {
  const atText = typeof at === 'string' ? at : new Date(typeof at === 'number' ? at : Date.now()).toISOString();
  const journalDbs = (apply && apply.journal && apply.journal.dbs) || [];
  // The brain's row in the apply's own journal. It is matched by FILE NAME, not by the layout's path:
  // the sandboxed apply read the COPY, so its `src` names the copy's path (`<scratch>/source/<home>/…`),
  // never the real source the layout resolved. The brain's file name is unique among the migrated DBs
  // (the other candidate, when there is one, is carried as a file, never migrated).
  const brainName = layout && layout.brainPath ? path.basename(layout.brainPath) : null;
  const brainRecord = brainName ? journalDbs.find((db) => db.file === brainName) : null;
  const targetDataDir = (apply && apply.target && apply.target.dataDir) || path.join(targetRoot, DATA_DIR_NAME);
  const targetBrain = brainRecord ? path.join(targetDataDir, brainRecord.target) : null;

  const spec = columns && columns.dbs
    ? (columns.dbs[brand.current.brainDbFile] || columns.dbs[path.basename(layout && layout.brainPath ? layout.brainPath : brand.current.brainDbFile)] || null)
    : null;
  const classifiedTables = spec ? Object.keys(spec.tables || {}) : [];

  const counts = {
    censusUnclassified: (apply.census && apply.census.unclassified) || 0,
    censusUncovered: (apply.census && apply.census.uncovered) || 0,
    filesUnclassified: (apply.files && apply.files.unclassified) || 0,
    verifyMismatches: (verify && verify.mismatches) || 0,
    manifestMisses: (apply.filesVerify && apply.filesVerify.mismatches) || 0,
    // Files seen vs reached: a source file the copy decided nothing about. A rehearsal's apply always
    // runs its file step fresh, so an absent accounting is itself a miss.
    filesUnaccounted: apply.filesAccounting ? apply.filesAccounting.unaccounted : 1,
    identityUnadopted: (apply.identity && apply.identity.unadopted && apply.identity.unadopted.length) || 0,
    refusals: (result && result.refusals && result.refusals.length) || 0,
  };
  const sourceUnchanged = result ? result.rehearse.sourceUnchanged === true : false;

  // `go` requires every count to be zero, the source to be proven unchanged, and the
  // sandboxed apply and its verifier to have said ok -- a run that never reached verify-files must not
  // produce a green receipt by counting a step it never ran as "0 misses".
  const failed = COUNT_KEYS.filter((key) => counts[key] !== 0);
  if (!sourceUnchanged) failed.push('sourceUnchanged');
  if (!(apply && apply.ok === true)) failed.push('apply');
  if (!(verify && verify.ok === true)) failed.push('verify');

  return {
    schema: RECEIPT_SCHEMA,
    at: atText,
    migrator: currentMigrator({ fs: fsImpl }),
    manifest: { generatedFrom: manifestGeneratedFrom(columns) },
    source: {
      // RELATIVE, never an absolute home path: the source root is the receipt's own zero point.
      root: '.',
      brain: {
        path: sourceRelative({ root: sourceRoot, home: homedir, file: layout && layout.brainPath }),
        resolvedFrom: (layout && layout.source) || null,
        carried: ((layout && layout.carried) || []).map((file) => sourceRelative({ root: sourceRoot, home: homedir, file })),
      },
    },
    counts,
    // The source side is the brain the apply MIGRATED (its journal's `src`: the rehearsal's copy), not
    // the live source: on a live run the services keep writing the real brain while the rehearsal runs,
    // so counting it at the end compared an hour of new rows with the snapshot (tables read "short"
    // that were live growth). The real path is the fallback for a record without `src`.
    brain: {
      file: brainRecord ? brainRecord.target : null,
      tables: layout && layout.brainPath ? brainTableCounts({ srcPath: (brainRecord && brainRecord.src) || layout.brainPath, dstPath: targetBrain, tables: classifiedTables, fs: fsImpl, stagingDir }) : {},
    },
    // Files seen vs reached vs carried: every regular file the copy's walk saw, how many the file step
    // decided something about, and how many it wrote (the files-manifest entries). Counts only.
    files: {
      seen: apply && apply.filesAccounting ? apply.filesAccounting.seen : null,
      reached: apply && apply.filesAccounting ? apply.filesAccounting.reached : null,
      unaccounted: counts.filesUnaccounted,
      carried: apply && apply.filesVerify ? apply.filesVerify.checked : null,
    },
    archive: archiveTotals({ targetRoot, fs: fsImpl }),
    leftInPlace: ((apply && apply.leftInPlace) || []).map((item) => ({
      path: sourceRelative({ root: sourceRoot, home: homedir, file: item.path }),
      entries: item.entries,
      bytes: item.bytes,
      ruling: item.ruling,
    })),
    // The identity references the run was told to leave in place (`--leave-unadopted-identity`): each
    // one was seen and left exactly where it is (the migrator never edits it), so it is listed here and
    // is NOT an `identityUnadopted` count against `go`. Item and source-relative path only.
    identityLeftInPlace: ((apply && apply.identity && apply.identity.leftInPlaceByFlag) || []).map((entry) => ({
      item: entry.item,
      path: sourceRelative({ root: sourceRoot, home: homedir, file: entry.path }),
    })),
    envAdopted: ((apply && apply.envAdopted) || []).map((item) => item.key),
    envSkipped: ((apply && apply.envSkipped) || []).map((item) => item.key),
    verify: { ok: Boolean(verify && verify.ok), mismatches: counts.verifyMismatches, dbs: (verify && verify.dbs) || 0 },
    apply: { ok: Boolean(apply && apply.ok), exitCode: (apply && apply.exitCode) === undefined ? null : apply.exitCode },
    sourceUnchanged,
    // Paths (relative to the source root) that differed after the rehearsal; empty when unchanged.
    // The first 50 only; the next three fields are uncapped (live-writes.js).
    sourceChanged: result && Array.isArray(result.rehearse.sourceChanged) ? [...result.rehearse.sourceChanged] : [],
    sourceChangedTotal: result && result.rehearse.liveWrites ? result.rehearse.liveWrites.total : 0,
    sourceChangedByClass: result && result.rehearse.liveWrites ? { ...result.rehearse.liveWrites.byClass } : {},
    sourceChangedUnexplained: result && result.rehearse.liveWrites ? [...result.rehearse.liveWrites.unexplainedNames] : [],
    // Files that did not exist before the run and exist after it, counted on their own:
    // the total, the first 50 names, and how many are a -wal/-shm beside a database that did not change
    // (a reader made those; they are never explained as live writes). Uncapped list: sourceChangedLists.created.
    sourceCreatedTotal: result && result.rehearse.liveWrites ? (result.rehearse.liveWrites.created || 0) : 0,
    sourceCreated: result && result.rehearse.liveWrites ? [...(result.rehearse.liveWrites.createdNames || [])] : [],
    sourceCreatedSidecars: result && result.rehearse.liveWrites ? (result.rehearse.liveWrites.createdSidecars || 0) : 0,
    // The uncapped lists' file names beside this receipt ({ all, unexplained, created? }), or null when nothing changed.
    sourceChangedLists: (result && result.rehearse.liveWrites && result.rehearse.liveWrites.files) || null,
    // true when the source changed and a declared live-write class explains EVERY changed path: what a
    // reader may accept as go=false on a LIVE run. The switch runs quiesced: there `switchReady` must hold.
    liveWritesOnly: Boolean(result && result.rehearse.liveWrites && result.rehearse.liveWrites.liveWritesOnly),
    go: failed.length === 0,
    failed,
  };
}

/**
 * Write the receipt into the rehearsal's scratch dir. tmp + fsync + rename, mode 0600: a reader never
 * sees a half-written receipt, and the file is the owner's own.
 *
 * @returns {{ file: string, receipt: object }}
 */
function writeReceiptFile({ scratchDir, receipt, fs: fsImpl = fs }) {
  const file = path.join(scratchDir, RECEIPT_NAME);
  const text = `${JSON.stringify(receipt, null, 2)}\n`;
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = fsImpl.openSync(tmp, 'w', 0o600);
  try {
    fsImpl.writeSync(fd, text);
    fsImpl.fsyncSync(fd);
  } finally {
    fsImpl.closeSync(fd);
  }
  fsImpl.renameSync(tmp, file);
  return { file, receipt };
}

// The one-line summary the rehearsal prints for its receipt.
function formatReceiptSummary(receipt, file = null) {
  const m = receipt.migrator || {};
  const sha = m.sha256 ? String(m.sha256).slice(0, 12) : 'unreadable';
  const where = file ? ` ${file}` : '';
  const head = `  receipt${where}: schema ${receipt.schema} migrator ${m.package || 'installer'} ${m.version || '?'} (${sha}) go=${receipt.go}`;
  if (receipt.go) return head;
  return `${head} -- failed: ${(receipt.failed || []).join(', ') || 'unknown'}`;
}

module.exports = {
  RECEIPT_NAME,
  RECEIPT_SCHEMA,
  MIGRATE_DIR,
  INSTALLER_LIB,
  HASH_ENTRYPOINTS,
  PACKAGE_SCOPE,
  PACKAGE_DIRS,
  packagesRoot,
  COUNT_KEYS,
  readInstallerPackage,
  migratorClosure,
  migratorSourceHash,
  currentMigrator,
  checkReceipt,
  liveEvidenceGaps,
  formatReceiptCheck,
  sourceRelative,
  brainTableCounts,
  archiveTotals,
  manifestGeneratedFrom,
  buildRehearsalReceipt,
  writeReceiptFile,
  formatReceiptSummary,
};
