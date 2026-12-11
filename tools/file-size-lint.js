#!/usr/bin/env node
'use strict';

// File/function-size ratchet lint. Companion to tools/silent-catch-lint.js —
// same config/baseline conventions, same CLI shape, same failure-set style.
//
// Rules:
// (a) a file already listed in the baseline may not exceed its baseline
// line count (the per-file ratchet, unchanged).
// (b) EVERY measured file may not exceed config.maxFileLines (default
// 1500) — test directories included.
// (c) a file over the cap passes only when the generated freeze ledger
// (config.freezePath) holds an entry for it at or above its measured
// size. The ledger is written once by --write-freeze and may ONLY lose
// entries or lower values.
// (d) named "frozen" functions (config.frozenFunctions) may not exceed
// their baseline length, measured by a brace-depth walker.
// --update-baseline rewrites baseline entries DOWNWARD only. Any entry that
// would need to grow aborts the whole write (baseline stays untouched) —
// there is no override flag. When the baseline file does not exist yet,
// --update-baseline bootstraps one: files over maxFileLines and all
// configured frozen functions are captured at their current size.
// --write-freeze bootstraps the freeze ledger the same way (files over the
// cap at their measured size); it refuses to re-run once the file exists.
// --warn-touched <paths...> is the commit gate's advisory half of rule (b): it
// judges ONLY the repository-relative paths given (the commit's touched set)
// and prints one `[test-gate] file-size: …` line per file at or over 70% of
// its limit. Advisory only -- it never changes an exit status, and a failure
// computing it is one note line, never a gate failure.
//
// The `hardCeilings` and the old `maxNewFileLines` keys are RETIRED: the
// freeze ledger generalises both. A config that still names
// either is a hard error, never a silent fallback.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { maskNonCode } = require('./lib/lint-mask');
const { freezeMergeBound } = require('./freeze-merge-bound.js');
const { resolveRepoRoot } = require('../packages/shared/repo-root.js');

const DEFAULT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.html']);
const DEFAULT_MAX_FILE_LINES = 1500;
const RETIRED_CONFIG_KEYS = ['maxNewFileLines', 'hardCeilings'];
// The repository this script lives in: the export view below judges a DELTA at repo scope, whichever
// config the lint was handed (its own projectRoot is the config's, e.g. packages/ctm/).
const OWN_ROOT = resolveRepoRoot(__dirname);

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

function globRegex(glob) {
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

function matchesGlobPath(rel, pattern) {
  const clean = String(pattern || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
  if (!clean) return false;
  if (/[*?]/.test(clean)) return globRegex(clean).test(rel);
  return rel === clean || rel.startsWith(`${clean}/`);
}

function matchesInclude(rel, pattern) {
  const clean = String(pattern || '').trim();
  if (!clean) return false;
  if (clean.startsWith('*.')) {
    return rel.endsWith(clean.slice(1));
  }
  const cleanPath = clean.replace(/\\/g, '/').replace(/^\.\//, '');
  return rel === cleanPath || rel.endsWith(`/${cleanPath}`);
}

function walk(root, current = root, files = []) {
  for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(current, entry.name);
    if (entry.isDirectory()) walk(root, full, files);
    else if (entry.isFile() && DEFAULT_EXTENSIONS.has(path.extname(entry.name))) files.push(full);
  }
  return files;
}

function isContained(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function canonicalTarget(candidate, depth = 0) {
  if (depth > 32) throw new Error(`too many symlinks resolving baseline: ${candidate}`);
  let current = path.resolve(candidate);
  const missing = [];
  let stat = null;
  while (!stat) {
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    if (stat) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    missing.unshift(path.basename(current));
    current = parent;
  }
  let canonicalParent;
  try {
    canonicalParent = fs.realpathSync(current);
  } catch (error) {
    if (!stat?.isSymbolicLink()) throw error;
    const target = path.resolve(path.dirname(current), fs.readlinkSync(current));
    return canonicalTarget(path.join(target, ...missing), depth + 1);
  }
  return path.join(canonicalParent, ...missing);
}

function assertMutableBaselineContained({ projectRoot, baselinePath }) {
  const canonicalRoot = fs.realpathSync(projectRoot);
  const canonicalBaseline = canonicalTarget(baselinePath);
  if (!isContained(canonicalRoot, canonicalBaseline)) {
    throw new Error(`baseline escapes project root: ${baselinePath}`);
  }
}

function collectFiles(projectRoot, roots) {
  const canonicalRoot = fs.realpathSync(projectRoot);
  const files = new Map();
  const addFile = (file) => {
    const canonical = fs.realpathSync(file);
    if (!isContained(canonicalRoot, canonical)) {
      throw new Error(`root escapes project root: ${path.relative(projectRoot, file) || file}`);
    }
    if (!files.has(canonical)) files.set(canonical, file);
  };
  for (const rootPattern of roots) {
    const clean = String(rootPattern || '').replace(/\\/g, '/').replace(/^\.\//, '');
    if (!/[*?]/.test(clean)) {
      const full = path.join(projectRoot, clean || '.');
      if (!fs.existsSync(full)) continue;
      const canonical = fs.realpathSync(full);
      if (!isContained(canonicalRoot, canonical)) {
        throw new Error(`root escapes project root: ${clean}`);
      }
      const stat = fs.statSync(full);
      if (stat.isDirectory()) {
        for (const file of walk(projectRoot, full)) addFile(file);
      } else if (stat.isFile() && DEFAULT_EXTENSIONS.has(path.extname(full))) {
        addFile(full);
      }
      continue;
    }

    const wildcard = clean.search(/[*?]/);
    const prefix = clean.slice(0, wildcard);
    const slash = prefix.lastIndexOf('/');
    const baseRel = slash >= 0 ? prefix.slice(0, slash) : '';
    const base = path.join(projectRoot, baseRel);
    if (!fs.existsSync(base)) continue;
    const canonicalBase = fs.realpathSync(base);
    if (!isContained(canonicalRoot, canonicalBase)) {
      throw new Error(`root escapes project root: ${clean}`);
    }
    const candidates = slash < 0 && !clean.includes('/')
      ? fs.readdirSync(base, { withFileTypes: true })
        .filter(entry => entry.isFile() && DEFAULT_EXTENSIONS.has(path.extname(entry.name)))
        .map(entry => path.join(base, entry.name))
      : walk(projectRoot, base);
    for (const file of candidates) {
      const rel = path.relative(projectRoot, file).replace(/\\/g, '/');
      if (matchesGlobPath(rel, clean)) addFile(file);
    }
  }
  return [...files.values()];
}

function lineCount(source) {
  if (!source) return 0;
  const trimmed = source.endsWith('\n') ? source.slice(0, -1) : source;
  if (trimmed === '') return source === '' ? 0 : 1;
  return trimmed.split('\n').length;
}

function lineStarts(source) {
  const starts = [0];
  for (let index = 0; index < source.length; index += 1) {
    if (source.charCodeAt(index) === 10) starts.push(index + 1);
  }
  return starts;
}

function lineNumber(starts, index) {
  let low = 0;
  let high = starts.length;
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2);
    if (starts[middle] <= index) low = middle;
    else high = middle;
  }
  return low + 1;
}

function matchingDelimiter(source, openIndex, openChar, closeChar) {
  let depth = 0;
  for (let index = openIndex; index < source.length; index += 1) {
    if (source[index] === openChar) depth += 1;
    else if (source[index] === closeChar) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function matchingBrace(source, openIndex) {
  return matchingDelimiter(source, openIndex, '{', '}');
}

// Measure a named function's body length in lines, walking brace depth on
// a comment/string-masked copy of the source so a `}` inside a string or
// template literal never closes the scan early.
function measureFunction(source, startPattern) {
  const regex = new RegExp(startPattern);
  const rawLines = source.split('\n');
  const starts = lineStarts(source);
  let startLineIndex = -1;
  for (let index = 0; index < rawLines.length; index += 1) {
    if (regex.test(rawLines[index])) {
      startLineIndex = index;
      break;
    }
  }
  if (startLineIndex < 0) {
    throw new Error(`startPattern not found: ${startPattern}`);
  }
  const masked = maskNonCode(source);
  const searchFrom = starts[startLineIndex];
 // Skip past the parameter list before looking for the body's opening
 // brace — a default-value object literal (e.g. `internal = {}`) would
 // otherwise be mistaken for the function body and close immediately.
  const parenIndex = masked.indexOf('(', searchFrom);
  if (parenIndex < 0) {
    throw new Error(`no parameter list found after startPattern: ${startPattern}`);
  }
  const parenCloseIndex = matchingDelimiter(masked, parenIndex, '(', ')');
  if (parenCloseIndex < 0) {
    throw new Error(`unbalanced parameter list measuring function for startPattern: ${startPattern}`);
  }
  const braceIndex = masked.indexOf('{', parenCloseIndex);
  if (braceIndex < 0) {
    throw new Error(`no opening brace found after startPattern: ${startPattern}`);
  }
  const closeIndex = matchingBrace(masked, braceIndex);
  if (closeIndex < 0) {
    throw new Error(`unbalanced braces measuring function for startPattern: ${startPattern}`);
  }
  const endLine = lineNumber(starts, closeIndex);
  const startLine = startLineIndex + 1;
  return { startLine, endLine, length: endLine - startLine + 1 };
}

function functionKey(entry) {
  return `${entry.file}::${entry.name}`;
}

function loadConfig(args) {
  const requested = option(args, '--config');
  if (!requested) throw new Error('usage: file-size-lint.js --config <path> [--write-freeze|--update-baseline|--report|--warn-touched <repo-relative paths...>]');
  const configPath = path.resolve(requested);
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  for (const key of RETIRED_CONFIG_KEYS) {
    if (Object.prototype.hasOwnProperty.call(config, key)) {
      throw new Error(`invalid file-size config: ${key} is retired (${configPath}); use maxFileLines / file-size-freeze.json`);
    }
  }
  const configDir = path.dirname(configPath);
  const rootOverride = process.env.CTM_FILE_SIZE_LINT_ROOT || process.env.FILE_SIZE_LINT_ROOT;
  const projectRoot = rootOverride
    ? path.resolve(rootOverride)
    : path.resolve(configDir, config.projectRoot || '..');
  const baselinePath = path.resolve(configDir, config.baselinePath || 'file-size-baseline.json');
  const freezePath = path.resolve(configDir, config.freezePath || 'file-size-freeze.json');
  const maxFileLines = Number.isFinite(config.maxFileLines) ? config.maxFileLines : DEFAULT_MAX_FILE_LINES;
  return { config, configPath, projectRoot, baselinePath, freezePath, maxFileLines };
}

function scanFiles({ config, projectRoot }) {
  const roots = Array.isArray(config.roots) && config.roots.length ? config.roots : ['.'];
  const excludes = Array.isArray(config.exclude) ? config.exclude : [];
  const includes = Array.isArray(config.include) && config.include.length
    ? config.include
    : ['*.js', '*.mjs', '*.cjs', '*.html'];
  const results = {};
  for (const file of collectFiles(projectRoot, roots)) {
    const rel = path.relative(projectRoot, file).replace(/\\/g, '/');
    if (excludes.some(exclude => matchesGlobPath(rel, exclude))) continue;
    if (!includes.some(include => matchesInclude(rel, include))) continue;
    results[rel] = lineCount(fs.readFileSync(file, 'utf8'));
  }
  return results;
}

function scanFrozenFunctions({ config, projectRoot }) {
  const entries = Array.isArray(config.frozenFunctions) ? config.frozenFunctions : [];
  const results = {};
  const errors = [];
  for (const entry of entries) {
    const key = functionKey(entry);
    const full = path.resolve(projectRoot, entry.file);
    if (!fs.existsSync(full)) {
      errors.push(`${key}: file not found: ${entry.file}`);
      continue;
    }
    try {
      const source = fs.readFileSync(full, 'utf8');
      const measured = measureFunction(source, entry.startPattern);
      results[key] = measured.length;
    } catch (error) {
      errors.push(`${key}: ${error.message}`);
    }
  }
  return { results, errors };
}

function readBaseline(file) {
  if (!fs.existsSync(file)) return null;
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (parsed?.version !== 1 || typeof parsed.files !== 'object' || typeof parsed.functions !== 'object') {
    throw new Error(`invalid file-size baseline: ${file}`);
  }
  return parsed;
}

// `{ "version": 1, "files": { "<rel>": <lines> } }`, keys sorted.
function readFreeze(file) {
  if (!fs.existsSync(file)) return null;
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (parsed?.version !== 1 || parsed.files === null || typeof parsed.files !== 'object' || Array.isArray(parsed.files)) {
    throw new Error(`invalid file-size freeze: ${file}`);
  }
  for (const [key, value] of Object.entries(parsed.files)) {
    if (!Number.isInteger(value) || value < 0) {
      throw new Error(`invalid file-size freeze: ${file}#files["${key}"] must be a finite non-negative integer, got ${JSON.stringify(value)}`);
    }
  }
  return parsed;
}

// The previous committed freeze (package-relative path, `git show HEAD:./<rel>`
// from the project root). The `./` matters: git resolves a bare `HEAD:<path>`
// against the REPOSITORY root, so from packages/ctm/ a bare
// `HEAD:lint/file-size-freeze.json` returned the ROOT ledger and every CTM
// entry read as "no committed entry".
// Returns null when there is nothing to compare against — the file is new in
// HEAD (the bootstrap commit), or the project is not a git work tree at
// all (the lint's own temp-dir tests). Inside the pre-commit hook's
// staged-snapshot worktree HEAD is the snapshot itself, so this check is a
// no-op there; tools/check-isolated-commit.js is the enforcement point
// for a raise at commit time, and this check covers standalone runs.
// Inside a merge whose other parent HAS this ledger, the comparison is not
// HEAD's copy but the three-way ceiling bound (tools/freeze-merge-bound.js),
// so a raise the other parent admitted in its own commit is not re-reported here.
function mergeOtherParentLacks(projectRoot, rel) {
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], { cwd: projectRoot, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return false; /* expected: no merge in progress */
  }
  try {
    execFileSync('git', ['cat-file', '-e', `MERGE_HEAD:./${rel}`], { cwd: projectRoot, stdio: ['ignore', 'ignore', 'ignore'] });
    return false;
  } catch {
    return true; /* expected: the other parent predates the ledger -- the merge bootstraps it */
  }
}

function readCommittedFreeze({ projectRoot, freezePath }) {
  const rel = path.relative(projectRoot, freezePath).split(path.sep).join('/');
  if (!rel || rel.startsWith('../')) return null;
 // Bootstrap by merge: during a merge whose OTHER parent has no copy of this ledger, the merge
 // re-measures it (the frozen files grew on that parent before the cap reached it), so there is
 // nothing to compare against; tools/check-isolated-commit.js applies the same rule at commit time.
  if (mergeOtherParentLacks(projectRoot, rel)) return null;
 // Both parents hold the ledger, so the bound is the merged ceiling (merge base + both
 // parents) rather than HEAD's copy; null falls through to the HEAD read below.
  const bound = freezeMergeBound({ cwd: projectRoot, spec: `./${rel}` });
  if (bound) return bound.files;
  try {
    const out = execFileSync('git', ['show', `HEAD:./${rel}`], {
      cwd: projectRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 64 * 1024 * 1024,
    });
    const parsed = JSON.parse(out);
    if (parsed?.files === null || typeof parsed?.files !== 'object' || Array.isArray(parsed?.files)) return null;
    return parsed.files;
  } catch {
 // HANDLE: no committed freeze to compare against (new in HEAD, or not a
 // git work tree) — the raise check is skipped, never fabricated.
    return null;
  }
}

// The files every split manifest under the repository emitted, in this project's key spelling.
// The repository root is found the way tools/logical-source.js finds it (the nearest ancestor holding
// lint/split-manifests, else .git, else .gitattributes) walking up from the project root.
function readSplitEmitted({ projectRoot }) {
  const start = path.resolve(projectRoot);
  const ancestors = [];
  for (let current = start; ; current = path.dirname(current)) {
    ancestors.push(current);
    if (path.dirname(current) === current) break;
  }
  let repoRoot = start;
  for (const marker of [path.join('lint', 'split-manifests'), '.git', '.gitattributes']) {
    const hit = ancestors.find((dir) => fs.existsSync(path.join(dir, marker)));
    if (hit) { repoRoot = hit; break; }
  }
  const dir = path.join(repoRoot, 'lint', 'split-manifests');
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return new Set(); /* expected: a tree with no split yet has no manifest directory */
  }
  const out = new Set();
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    let manifest = null;
    try {
      manifest = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
    } catch {
      continue; /* expected: an unparsable manifest is split-file verify's finding, not this lint's */
    }
    for (const file of manifest && Array.isArray(manifest.files) ? manifest.files : []) {
      const rel = path.relative(start, path.join(repoRoot, file)).split(path.sep).join('/');
      if (rel && !rel.startsWith('..')) out.add(rel);
    }
  }
  return out;
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

// `committedFreeze` is HEAD's `files` map (or null when there is none) and is
// resolved by the caller: it is the only check that needs git, and passing it
// in keeps this function pure for a test that wants no work tree at all.
function checkViolations({ files, functions, baseline, freeze, maxFileLines, committedFreeze = null, splitEmitted = new Set() }) {
  const failures = [];
  const baselineFiles = baseline?.files || {};
  const baselineFunctions = baseline?.functions || {};
  const freezeFiles = freeze?.files || {};

 // Per measured file, in order: the per-file ratchet (unchanged), the cap
 // (every file, test directories included), then the freeze ceiling.
  for (const [rel, count] of Object.entries(files).sort(([a], [b]) => a.localeCompare(b))) {
    if (Object.prototype.hasOwnProperty.call(baselineFiles, rel)) {
      const ceiling = Number(baselineFiles[rel]);
      if (count > ceiling) {
        failures.push(`${rel}: ${count} lines exceeds baseline ceiling ${ceiling} (delta +${count - ceiling})`);
      }
    }
    if (!Object.prototype.hasOwnProperty.call(freezeFiles, rel)) {
      if (count > maxFileLines) {
        failures.push(`${rel}: ${count} lines exceeds maxFileLines ${maxFileLines} (not frozen). Split it: node tools/split-file.js plan ${rel}`);
      }
    } else if (count > Number(freezeFiles[rel])) {
      failures.push(`${rel}: ${count} lines exceeds its freeze ${freezeFiles[rel]} (frozen files only shrink). Split it: node tools/split-file.js plan ${rel}`);
    }
  }

 // A freeze entry is a statement about a file that exists and is measured.
  for (const rel of Object.keys(freezeFiles).sort((a, b) => a.localeCompare(b))) {
    if (!Object.prototype.hasOwnProperty.call(files, rel)) {
      failures.push(`${rel}: stale freeze entry (file does not exist)`);
    }
  }

 // Freeze values only move down. "Previous committed" is HEAD's copy of
 // the freeze file; a brand-new ledger (no HEAD copy) has nothing to compare.
 // As amended for split output: a key for a file a split manifest emitted
 // may appear -- the container that stays over the cap, a part holding one function longer than the
 // cap -- as long as the ledger's TOTAL does not grow: frozen lines move, they are never added.
  if (committedFreeze) {
    let previousTotal = 0;
    for (const value of Object.values(committedFreeze)) previousTotal += Number(value) || 0;
    let currentTotal = 0;
    const relocated = [];
    for (const rel of Object.keys(freezeFiles).sort((a, b) => a.localeCompare(b))) {
      const value = Number(freezeFiles[rel]);
      currentTotal += value;
      const previous = committedFreeze[rel];
      if (previous === undefined) {
        if (splitEmitted.has(rel)) relocated.push(rel);
        else failures.push(`${rel}: freeze raised (no committed entry) → ${value} (freeze values only move down)`);
      } else if (value > Number(previous)) {
        failures.push(`${rel}: freeze raised ${Number(previous)} → ${value} (freeze values only move down)`);
      }
    }
    if (relocated.length && currentTotal > previousTotal) {
      failures.push(`${relocated.join(', ')}: frozen lines moved onto split output but the ledger total grew ${previousTotal} → ${currentTotal} (a split moves frozen lines, never adds them)`);
    }
  }

  for (const [key, length] of Object.entries(functions).sort(([a], [b]) => a.localeCompare(b))) {
    if (Object.prototype.hasOwnProperty.call(baselineFunctions, key)) {
      const ceiling = Number(baselineFunctions[key]);
      if (length > ceiling) {
        failures.push(`${key}: ${length} lines exceeds frozen-function baseline ${ceiling} (delta +${length - ceiling})`);
      }
    } else {
      failures.push(`${key}: no baseline entry for configured frozen function; run --update-baseline`);
    }
  }

  return failures;
}

// The proactive 70% advisory. PURE — no
// fs, no clock, no subprocess — so a session learns a file is near its limit BEFORE the merge that
// pushes it over, and can take or join a split while there is still headroom.
//
// Per MEASURED file: warningLimit = min(maxFileLines, any finite per-file baseline ceiling, any
// finite per-file freeze ceiling). A historical freeze ABOVE the global cap still warns against the
// cap (the cap is a preventive target, so a grandfathered giant is not silently exempt); a tighter
// baseline or freeze warns earlier than the cap would. A file warns at
// count >= ceil(7 * warningLimit / 10) — 70% of the 1500-line cap is the 1050th line — and each
// qualifying path yields exactly ONE row, so two limits on one file are never two advisories. A
// path that was not measured (excluded, absent, or a stale freeze key) is never a row, and this
// changes neither the violation set nor the exit status.
function collectSizeWarnings({ files, maxFileLines = DEFAULT_MAX_FILE_LINES, baseline, freeze } = {}) {
  const baselineFiles = (baseline && baseline.files) || {};
  const freezeFiles = (freeze && freeze.files) || {};
  const cap = Number.isFinite(maxFileLines) ? Number(maxFileLines) : DEFAULT_MAX_FILE_LINES;
  const rows = [];
  for (const [file, count] of Object.entries(files || {}).sort(([a], [b]) => a.localeCompare(b))) {
    const limits = [cap];
 // A ceiling is honoured only when the ledger OWN-properties the path, and `Number(...)` first:
 // that is exactly how checkViolations reads these same ledgers, so a numeric-string ceiling (or an
 // inherited `Object.prototype` key) cannot silently change the advisory from the ratchet.
    for (const ledger of [baselineFiles, freezeFiles]) {
      if (!Object.prototype.hasOwnProperty.call(ledger, file)) continue;
      const limit = Number(ledger[file]);
      if (Number.isFinite(limit)) limits.push(limit);
    }
    const warningLimit = Math.min(...limits);
    const threshold = Math.ceil((7 * warningLimit) / 10);
    if (count >= threshold) rows.push({ file, count, warningLimit, threshold, code: 'file_size_near_limit' });
  }
  return rows;
}

// POSIX single-quote escaping (`'` -> `'\''`): the action is printed as a copy-pasteable command, so
// a path with a space or an apostrophe must not split the shell word or terminate the quote.
function shellQuote(value) {
  return `'${String(value).split("'").join("'\\''")}'`;
}

// The advisory's action clause. `tools/split-file.js` lives in THIS repository, so the command is only
// valid run FROM the repository root, with the path relative to it — and a directly-run
// `node tools/split-file.js plan api-reviews.js` from a project cwd (packages/ctm/) cannot work,
// which is why the root is named explicitly. A project outside OWN_ROOT has no path in this
// repository at all, so there is no valid relative command to print: it points at the project and the
// absolute source file instead of emitting a `../` escape that cannot resolve (and it must not claim
// to know whether that project carries a splitter).
function splitPlanAction(row, { projectRoot } = {}) {
  const absolute = path.resolve(projectRoot || OWN_ROOT, row.file);
  const relative = path.relative(OWN_ROOT, absolute);
 // `..` and `../…` are escapes; a sibling named `..foo.js` is NOT one (a bare startsWith('..') would
 // misclassify it as outside the repository).
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return `this file is outside the tools repository (${OWN_ROOT}) — use this project's (${path.resolve(projectRoot || OWN_ROOT)}) split workflow for the absolute path ${shellQuote(absolute)}`;
  }
  return `from repository root ${OWN_ROOT} run: node tools/split-file.js plan ${shellQuote(relative)}`;
}

// The ONE human-readable advisory line per qualifying path (the normal lint and --report share it).
// `projectRoot` is the config's project root (loadConfig), so a CTM-internal path is rendered relative
// to the repository that actually holds the splitter.
function sizeWarningLine(row, { projectRoot } = {}) {
  return `[file-size-lint] warning: ${row.file} is ${row.count} lines of its ${row.warningLimit}-line limit`
    + ` (${row.code}, 70% threshold ${row.threshold}); take or join a focused split before adding more code here —`
    + ` ${splitPlanAction(row, { projectRoot })}`;
}

function renderSizeWarnings(warnings, { projectRoot } = {}) {
  for (const row of warnings || []) process.stdout.write(`${sizeWarningLine(row, { projectRoot })}\n`);
}

// Inside the
// commit gate the lint runs under tools/lint-parallel.js, which prints only `PASS node
// ./file-size-lint.js …`, so the 70% advisory above never reaches the committing session --
// and the full advisory list is ~6.4k lines, useless at commit time. `--warn-touched` therefore
// judges ONLY the paths the commit claims to touch, in ONE line per qualifying file, printed where
// the author reads it.
//
// The paths arrive REPOSITORY-relative (the gate's plan/diff spelling, `--touched-root` naming the
// tree they belong to; OWN_ROOT when it is absent) and are mapped into THIS config's project space,
// because that is the key space the baseline/freeze ledgers and collectSizeWarnings() use
// (`<projectRoot>/lib/x.js` is `lib/x.js` in the CTM project's ledger). A path outside the
// config's project, a path this config does not MEASURE (roots -> exclude -> include, the same two
// matchers scanFiles() uses), and a path that is absent or unreadable is not a row: exactly like the
// lint, an unmeasured file is never reported on.
//
// `readLines` is injected so the filter is testable without fs, and so the mode reads ONLY the
// touched files -- never the tree.

// The roots/exclude/include selection scanFiles() applies, in one place. Root '.' (and the empty
// string a trailing-slash root reduces to) is the project itself, which every path is under; every
// other root is matched by the SAME matcher the file walk uses (`bin` covers `bin/x.js`).
function measuredSelection(config = {}) {
  return {
    roots: Array.isArray(config.roots) && config.roots.length ? config.roots : ['.'],
    excludes: Array.isArray(config.exclude) ? config.exclude : [],
    includes: Array.isArray(config.include) && config.include.length
      ? config.include
      : ['*.js', '*.mjs', '*.cjs', '*.html'],
  };
}

function isMeasuredRel(rel, { roots, excludes, includes }) {
  const inRoots = roots.some((root) => {
    const clean = String(root || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    return clean === '' || clean === '.' || matchesGlobPath(rel, clean);
  });
  if (!inRoots) return false;
  if (excludes.some((exclude) => matchesGlobPath(rel, exclude))) return false;
  return includes.some((include) => matchesInclude(rel, include));
}

// The printed path: repository-relative when the file is inside `repoRoot` (the spelling the
// author's commit diff uses), the absolute path otherwise -- never a `../…` escape that cannot be
// resolved from the repository root (splitPlanAction's rule, same reason).
function displayPathFor(absolute, repoRoot) {
  const rel = path.relative(repoRoot, absolute).split(path.sep).join('/');
  if (!rel || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) return absolute;
  return rel;
}

// touchedSizeWarnings: the rows the commit gate prints. Advisory only -- it changes neither the
// violation set nor any exit status, and the caller catches anything it throws.
function touchedSizeWarnings({
  config,
  projectRoot,
  touched,
  maxFileLines = DEFAULT_MAX_FILE_LINES,
  baseline,
  freeze,
  repoRoot = OWN_ROOT,
  readLines,
} = {}) {
  const read = readLines || ((file) => lineCount(fs.readFileSync(file, 'utf8')));
  const selection = measuredSelection(config);
  const files = {};
  const display = {};
  for (const candidate of touched || []) {
    if (typeof candidate !== 'string' || !candidate) continue;
    const absolute = path.isAbsolute(candidate) ? path.normalize(candidate) : path.resolve(repoRoot, candidate);
    const rel = path.relative(projectRoot, absolute).split(path.sep).join('/');
    if (!rel || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) continue;
    if (!isMeasuredRel(rel, selection)) continue;
    if (Object.prototype.hasOwnProperty.call(files, rel)) continue;
    let count;
    try {
      count = read(absolute);
    } catch {
      continue; // expected: a deleted or unreadable touched path was not measured, so it is not a row
    }
    if (!Number.isFinite(count)) continue;
    files[rel] = count;
    display[rel] = displayPathFor(absolute, repoRoot);
  }
  return collectSizeWarnings({ files, maxFileLines, baseline, freeze })
    .map((row) => ({ ...row, display: display[row.file] }));
}

// The commit gate's ONE line per near-limit file. Example shape:
// [test-gate] file-size: packages/ctm/lib/x.js is 1180/1500 lines (79%) — split it …
function touchedWarningLine(row) {
  const percent = Math.round((row.count / row.warningLimit) * 100);
  return `[test-gate] file-size: ${row.display} is ${row.count}/${row.warningLimit} lines (${percent}%) —`
    + ' split it in this branch (tools/split-file.js) or hand it to a worker';
}

// Everything after `--warn-touched` is a path (the gate passes the commit's touched set), except
// the value of a flag that takes one; a leading `--…` is a flag, never a path, so `--warn-touched`
// may be combined with `--config` / `--touched-root` in either order.
const TOUCHED_VALUE_FLAGS = new Set(['--config', '--touched-root']);

function touchedPathsFromArgs(args) {
  const index = args.indexOf('--warn-touched');
  if (index < 0) return [];
  const rest = args.slice(index + 1);
  const paths = [];
  for (let cursor = 0; cursor < rest.length; cursor += 1) {
    const arg = rest[cursor];
    if (TOUCHED_VALUE_FLAGS.has(arg)) { cursor += 1; continue; }
    if (arg.startsWith('--')) continue;
    paths.push(arg);
  }
  return paths;
}

// The tree the touched paths are relative to: the caller's `--touched-root`, else this repository.
function touchedRootFromArgs(args) {
  const requested = option(args, '--touched-root');
  return requested ? path.resolve(requested) : OWN_ROOT;
}

// CLI glue for --warn-touched. Advisory only: it never sets an exit status, and a ledger or
// filesystem failure (never a verdict about the change) is ONE note line instead.
function reportTouchedSizeWarnings(context, touched, { repoRoot = OWN_ROOT } = {}) {
  const { config, projectRoot, baselinePath, freezePath, maxFileLines } = context;
  try {
    const rows = touchedSizeWarnings({
      config,
      projectRoot,
      touched,
      maxFileLines,
      repoRoot,
      baseline: readBaseline(baselinePath),
      freeze: readFreeze(freezePath),
    });
    for (const row of rows) process.stdout.write(`${touchedWarningLine(row)}\n`);
  } catch (error) {
    const message = String((error && error.message) || error).replace(/\s+/g, ' ').trim().slice(0, 200);
    process.stdout.write(`[test-gate] file-size: advisory unavailable (${message || 'unknown error'})\n`);
  }
}

function report({ files, functions, maxFileLines, baseline, freeze }) {
  const freezeFiles = freeze?.files || {};
  process.stdout.write('[file-size-lint] inventory\n');
  process.stdout.write(`  maxFileLines: ${maxFileLines}\n`);
  process.stdout.write(`  freeze entries: ${Object.keys(freezeFiles).length}\n`);
  process.stdout.write('  files:\n');
  for (const [rel, count] of Object.entries(files).sort(([a], [b]) => a.localeCompare(b))) {
    const ceiling = baseline?.files?.[rel];
    const ceilingLabel = Number.isFinite(ceiling) ? ceiling : '-';
    const frozenLabel = Number.isFinite(freezeFiles[rel]) ? freezeFiles[rel] : '-';
    process.stdout.write(`    ${rel}: ${count} lines (baseline ${ceilingLabel}, freeze ${frozenLabel})\n`);
  }
  process.stdout.write('  frozen functions:\n');
  for (const [key, length] of Object.entries(functions).sort(([a], [b]) => a.localeCompare(b))) {
    const ceiling = baseline?.functions?.[key];
    const ceilingLabel = Number.isFinite(ceiling) ? ceiling : '-';
    process.stdout.write(`    ${key}: ${length} lines (baseline ${ceilingLabel})\n`);
  }
}

function updateBaseline({ files, functions, functionErrors, baseline, baselinePath, maxFileLines }) {
  if (functionErrors.length) {
    throw new Error(`cannot update baseline; frozen-function measurement failed:\n  - ${functionErrors.join('\n  - ')}`);
  }

  const nextFiles = { ...(baseline?.files || {}) };
  const nextFunctions = { ...(baseline?.functions || {}) };
  const growthErrors = [];

  for (const [rel, count] of Object.entries(files)) {
    const existing = nextFiles[rel];
    if (existing === undefined) {
      if (count > maxFileLines) nextFiles[rel] = count;
      continue;
    }
    if (count > existing) {
      growthErrors.push(`${rel}: current ${count} lines exceeds baseline ${existing}; --update-baseline only lowers entries`);
      continue;
    }
    nextFiles[rel] = count;
  }

  for (const [key, length] of Object.entries(functions)) {
    const existing = nextFunctions[key];
    if (existing === undefined) {
      nextFunctions[key] = length;
      continue;
    }
    if (length > existing) {
      growthErrors.push(`${key}: current ${length} lines exceeds baseline ${existing}; --update-baseline only lowers entries`);
      continue;
    }
    nextFunctions[key] = length;
  }

  if (growthErrors.length) {
    throw new Error(`baseline update aborted; some entries grew (baseline unchanged):\n  - ${growthErrors.join('\n  - ')}`);
  }

  writeJson(baselinePath, { version: 1, files: nextFiles, functions: nextFunctions });
  return { files: nextFiles, functions: nextFunctions };
}

// bootstrap: every measured file over the cap, sorted, at its
// measured size. Refuses to overwrite an existing ledger — afterwards the
// only edits are removals and lowerings.
function writeFreeze({ files, maxFileLines, freezePath }) {
  const entries = {};
  for (const rel of Object.keys(files).sort((a, b) => a.localeCompare(b))) {
    if (files[rel] > maxFileLines) entries[rel] = files[rel];
  }
  writeJson(freezePath, { version: 1, files: entries });
  return entries;
}

// The EXPORT VIEW of the companion function-size ratchet (tools/function-size-lint.js): a CHANGED
// oss-routed file may not grow a function past its budget (the ledger ceiling when the function is
// baselined, else the lint's 200 own-line limit). The destination runs that lint with its OWN config
// and the ledger tools carries (lint/function-size-baseline.json, keyed by TOOLS paths), so without
// this view a function that grows past budget here is only found at the next sync, and every sync
// needs an exception. It judges a DELTA against the
// merge-base, so old debt in an untouched file, a shrink, and a function that only moved are silent.
//
// The view judges ONE repository -- the one this lint was pointed at -- never the tools tree the
// script itself happens to live in. A config in a fixture repository (tests/freeze-merge-bound.test.js
// runs the lint with `--config <fixture>/lint/file-size.config.json`) is a different git work
// tree, and judging it against this script's own tree reports the tools repo's working changes
// against a config that has nothing to do with them (a fixture case that should pass instead fails
// on the wrong repo's changed-file count). The config's projectRoot is
// what decides, by the ONE authority on "which repository is this path in": its git toplevel.
// A projectRoot that is not a git work tree at all is the same answer (nothing to judge).
// The default configs (lint/, packages/ctm/lint/, packages/agent/lint/) all resolve to this tools
// tree, so they keep running the view.
function gitToplevel(of) {
  try {
    return fs.realpathSync(execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: of, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim());
  } catch {
    return null; // expected: not a git work tree (a fixture config a test pointed at)
  }
}

// `load` exists so a test can drive the absent-module path; the default require is the real one.
// `projectRoot` is the repository the config was pointed at (its git toplevel must be `root`).
function functionSizeExportViewCheck(root, load = null, projectRoot = root) {
  if (gitToplevel(projectRoot) !== fs.realpathSync(root)) {
    console.log(`[file-size-lint] function-size export view SKIPPED -- ${projectRoot} is not this tools tree`);
    return 0;
  }
  let view = null;
  try {
    view = load ? load() : require('./export/lib/function-size-export-view'); // export: optional (provided by export tooling that is absent here; skip when it is missing)
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    return 0;
  }
  const result = view.functionSizeDelta({ root });
  if (result.skipped) {
    console.log(`[file-size-lint] function-size export view SKIPPED -- ${result.skipped}`);
    return 0;
  }
  for (const failure of result.parseFailures) console.error(`[file-size-lint] function-size export view: unparseable ${failure}`);
  const where = `${result.checked} changed oss-routed file(s) since merge-base ${String(result.base).slice(0, 10)} (${result.source})`;
  if (result.narrowed) {
    console.log(`[file-size-lint] function-size export view NARROWED -- ${result.source} is HEAD; only uncommitted changes checked`);
  }
 // An unparseable changed file was not measured, and an unmeasured file is not a clean one.
  if (!result.failures.length && !result.parseFailures.length) {
    console.log(`ok: function-size export view: ${where}, no function grown past its budget`);
    return 0;
  }
  if (!result.failures.length) {
    console.error(`[file-size-lint] function-size export view: ${result.parseFailures.length} unparseable file(s) in ${where} were NOT measured -- not clean`);
    return 1;
  }
  for (const hit of result.failures) {
    const base = hit.baseSize === null ? 'none' : hit.baseSize;
    console.error(`${hit.key}: ${hit.size} own-lines exceeds its budget ${hit.budget} (${hit.kind}, base ${base}) at ${hit.file}:${hit.line}`);
  }
  console.error(`[file-size-lint] function-size export view: ${result.failures.length} function(s) grown past budget in ${where}`);
  console.error('the oss export carries this file to memda-oss, whose own function-size lint reports it at the next sync: split the function (docs/contributing/function-size.md), or bring it back under its budget -- do not raise a ceiling to fit');
  return 1;
}

function main() {
  const args = process.argv.slice(2);
  const modes = ['--write-freeze', '--update-baseline', '--report'].filter(mode => args.includes(mode));
  if (modes.length > 1) {
    throw new Error(`only one mode may be used at a time: ${modes.join(', ')}`);
  }
  const context = loadConfig(args);
  const { config, projectRoot, baselinePath, freezePath, maxFileLines } = context;

 // The commit gate's touched-file advisory -- the paths the commit is about, judged against
 // their limits and printed at the end of the gate. Handled BEFORE the tree scan (it reads only the
 // touched files) and advisory only: it never sets an exit status.
  if (args.includes('--warn-touched')) {
    reportTouchedSizeWarnings(context, touchedPathsFromArgs(args), { repoRoot: touchedRootFromArgs(args) });
    return;
  }

  if (args.includes('--update-baseline')) {
    assertMutableBaselineContained(context);
  }

  const files = scanFiles({ config, projectRoot });
  const { results: functions, errors: functionErrors } = scanFrozenFunctions({ config, projectRoot });
  const baseline = readBaseline(baselinePath);
  const freeze = readFreeze(freezePath);
 // Measured once and rendered by BOTH the --report inventory and the normal lint (never by
 // the write modes). It is an advisory only: exit status is still decided by the violation set.
  const sizeWarnings = collectSizeWarnings({ files, maxFileLines, baseline, freeze });

  if (args.includes('--report')) {
    renderSizeWarnings(sizeWarnings, { projectRoot });
    report({ files, functions, maxFileLines, baseline, freeze });
    if (functionErrors.length) {
      process.stdout.write('  frozen-function errors:\n');
      for (const error of functionErrors) process.stdout.write(`    ${error}\n`);
    }
    return;
  }

  if (args.includes('--write-freeze')) {
    if (freeze !== null) {
      process.stderr.write(`[file-size-lint] refused: ${path.relative(projectRoot, freezePath)} already exists (bootstrap only; edit by lowering or removing entries)\n`);
      process.exitCode = 2;
      return;
    }
    const entries = writeFreeze({ files, maxFileLines, freezePath });
    process.stdout.write(`[file-size-lint] wrote freeze ${path.relative(projectRoot, freezePath)} (${Object.keys(entries).length} frozen files)\n`);
    return;
  }

  if (args.includes('--update-baseline')) {
    const next = updateBaseline({ files, functions, functionErrors, baseline, baselinePath, maxFileLines });
    process.stdout.write(`[file-size-lint] wrote baseline ${path.relative(projectRoot, baselinePath)} (${Object.keys(next.files).length} files, ${Object.keys(next.functions).length} functions)\n`);
    return;
  }

 // Printed BEFORE the hard-failure check so a second failing file never suppresses the advisory, and
 // on stdout so the two final stderr guidance lines below stay last.
  renderSizeWarnings(sizeWarnings, { projectRoot });

  if (functionErrors.length) {
    process.stderr.write(`[file-size-lint] failed\n  - ${functionErrors.join('\n  - ')}\n`);
    process.exitCode = 1;
    return;
  }

  const failures = checkViolations({
    files,
    functions,
    baseline,
    freeze,
    maxFileLines,
    committedFreeze: freeze === null ? null : readCommittedFreeze(context),
    splitEmitted: freeze === null ? new Set() : readSplitEmitted(context),
  });
 // Once per process, before the failure block below, so the freeze sentences a delegated worker
 // reads last stay the last thing on stderr and the export view still reports on its own.
 // OWN_ROOT is the tree the view measures; projectRoot is the tree this config was pointed at,
 // and the view runs only when they are the same repository (see the check itself).
  const exportViewStatus = functionSizeExportViewCheck(OWN_ROOT, null, projectRoot);
  if (failures.length) {
    process.stderr.write(`[file-size-lint] failed\n  - ${failures.join('\n  - ')}\n`);
    process.stderr.write('A ceiling moves only in an isolated ratchet commit by the lead. If you are a delegated worker: do not compact or refactor to fit; report the overage.\n');
    process.stderr.write('An over-cap file is split with tools/split-file.js, never raised.\n');
    process.exitCode = 1;
    return;
  }

  if (exportViewStatus) {
    process.exitCode = 1;
    return;
  }

  process.stdout.write(`[file-size-lint] ok (${Object.keys(files).length} files, ${Object.keys(functions).length} frozen functions, ${Object.keys(freeze?.files || {}).length} frozen entries)\n`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`[file-size-lint] ${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  measureFunction,
  lineCount,
  matchesInclude,
  matchesGlobPath,
  checkViolations,
  collectSizeWarnings,
  sizeWarningLine,
  touchedSizeWarnings,
  touchedWarningLine,
  touchedPathsFromArgs,
  isMeasuredRel,
  measuredSelection,
  readFreeze,
  writeFreeze,
  functionSizeExportViewCheck,
};
