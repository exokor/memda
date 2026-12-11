#!/usr/bin/env node
'use strict';

// (mainloop-composer-freeze): bin/main-thread-lint.js gates a sync
// filesystem/process-launch/heavy-import/hot-DB-statement call ANYWHERE in server.js, db.js,
// or lib/*.js. This lint is narrower and orthogonal: it gates the same class of sync call
// (fs.*Sync, child_process exec/execFile/spawnSync, zlib.*Sync) specifically when it is
// LEXICALLY INSIDE a recurring-timer callback — setInterval(...) or
// _perfTracker.namedInterval(...) — because a sync call there runs on the main thread on
// every tick, forever, for the life of the process; that is a categorically worse freeze
// risk than a one-shot sync call reached via a request handler.
//
// Detection is call-body scoped, not a bare regex-in-file scan: for every
// setInterval(/namedInterval( call site, this finds the matching close-paren of the OUTER
// call (reusing terminal-write-lint.js's matchingDelimiter brace/paren-matching helper — see
// that file for the original) and scans the masked text of the whole argument list —
// covering the callback body without needing to isolate exactly which argument is the
// callback, since the interval delay/extra-args arguments never contain a sync-API call in
// this codebase's style. A `setTimeout(...)` whose callback re-arms itself (a manual
// self-scheduling interval) is the same freeze risk in spirit, but detecting "does this
// callback call setTimeout on itself again" reliably, by text alone, is fuzzy enough
// (indirect re-arm through a named function, conditional re-arm, etc.) that it is
// deliberately OUT of scope here — setInterval/namedInterval already cover every actual
// recurring-timer sync-IO site found in this tree (see the seeded ledger).
//
// Scope: server.js, db.js, lib/**/*.js — EXCLUDING dedicated worker-thread entrypoints. A
// file counts as worker-only (and is skipped) using the exact same heuristic as
// bin/main-thread-lint.js's isDedicatedWorkerEntrypoint: it requires worker_threads AND
// either owns parentPort (on/once/postMessage) or branches on isMainThread, AND does not
// itself export a require()-able API. lib/launch-plan-worker.js matches (parentPort.on/
// postMessage, no module.exports) and is excluded on this basis; the top-level workers/
// directory is out of scope by path already (this lint's targetFiles() never walks it).
//
// Ledger style: this reuses bin/main-thread-lint.js's exemption-ledger shape (a flat map of
// `key -> justification`, no ceiling arithmetic) rather than bin/terminal-write-lint.js's
// ceiling-based ledger. Reasoning: terminal-write-lint's ceiling requires updating TWO
// numbers in lockstep (the ledger's entry count AND its `ceiling` field) every time a site is
// fixed or added, which is extra bookkeeping surface with no expressive gain over
// main-thread-lint's simpler model for this lint's purpose — a shrink-only ledger where a
// stale entry is reported (not failed) already gives the "you fixed one, go delete the row"
// signal without a second number to keep in sync.

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_ROOT = path.resolve(path.join(__dirname, '..'));

function resolveRoot(argv) {
  const flagIndex = argv.indexOf('--root');
  if (flagIndex >= 0 && argv[flagIndex + 1]) return path.resolve(argv[flagIndex + 1]);
  if (process.env.CTM_MAINLOOP_SYNC_IO_LINT_ROOT) return path.resolve(process.env.CTM_MAINLOOP_SYNC_IO_LINT_ROOT);
  return DEFAULT_ROOT;
}

const ROOT = resolveRoot(process.argv.slice(2));
const EXEMPTIONS_PATH = path.join(ROOT, 'lib', 'mainloop-sync-io-exemptions.json');

// Identical to bin/main-thread-lint.js's SYNC_CALL_RE fs/exec/zlib alternation — the same
// call shapes, just re-scoped to "inside a timer callback" here instead of "anywhere".
const SYNC_CALL_RE = /\b(?:fs\.)?(readFileSync|writeFileSync|appendFileSync|readdirSync|statSync|lstatSync|realpathSync|realpathSync\.native|existsSync|openSync|copyFileSync|mkdirSync|rmSync|unlinkSync|renameSync)\s*\(|\b(?:execSync|execFileSync|spawnSync)\s*\(|\bzlib\.\w+Sync\s*\(/g;
const TIMER_CALL_RE = /\b(?:_perfTracker\s*\.\s*)?namedInterval\s*\(|\bsetInterval\s*\(/g;

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

// Copied verbatim from bin/main-thread-lint.js (not require()'d — that file guards its CLI
// invocation behind require.main===module but does not export this helper) so both lints
// apply the exact same worker-exclusion rule without drifting.
function isDedicatedWorkerEntrypoint(file) {
  let source = '';
  try { source = fs.readFileSync(file, 'utf8'); } catch { return false; }
  const importsWorkerThreads = /require\(\s*['"](?:node:)?worker_threads['"]\s*\)/.test(source);
  const ownsParentPort = /\bparentPort\.(?:on|once|postMessage)\s*\(/.test(source);
  const exportsRuntimeApi = /\bmodule\.exports\b|\bexports\.[A-Za-z_$]/.test(source);
  const workerOnlyBranch = /\bisMainThread\s*===\s*false\b|\b!isMainThread\b/.test(source);
  return (importsWorkerThreads && ownsParentPort && !exportsRuntimeApi) || (workerOnlyBranch && !exportsRuntimeApi);
}

function targetFiles() {
  const files = [path.join(ROOT, 'server.js'), path.join(ROOT, 'db.js')];
  const libDir = path.join(ROOT, 'lib');
  if (fs.existsSync(libDir)) files.push(...walk(libDir));
  return files.filter((file) => fs.existsSync(file) && !isDedicatedWorkerEntrypoint(file));
}

// Preserve line/column positions while removing comments and string contents — copied from
// bin/main-thread-lint.js's maskNonCode (that file does not export it either).
function maskNonCode(source) {
  const out = source.split('');
  let state = 'code';
  let escaped = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];
    if (state === 'line-comment') {
      if (ch === '\n') state = 'code';
      else out[i] = ' ';
      continue;
    }
    if (state === 'block-comment') {
      if (ch === '*' && next === '/') {
        out[i] = ' ';
        out[i + 1] = ' ';
        i += 1;
        state = 'code';
      } else if (ch !== '\n') out[i] = ' ';
      continue;
    }
    if (state !== 'code') {
      if (ch === '\n') {
        escaped = false;
        if (state === 'single' || state === 'double') state = 'code';
        continue;
      }
      out[i] = ' ';
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if ((state === 'single' && ch === "'")
        || (state === 'double' && ch === '"')
        || (state === 'template' && ch === '`')) state = 'code';
      continue;
    }
    if (ch === '/' && next === '/') {
      out[i] = ' ';
      out[i + 1] = ' ';
      i += 1;
      state = 'line-comment';
    } else if (ch === '/' && next === '*') {
      out[i] = ' ';
      out[i + 1] = ' ';
      i += 1;
      state = 'block-comment';
    } else if (ch === "'") {
      out[i] = ' ';
      state = 'single';
    } else if (ch === '"') {
      out[i] = ' ';
      state = 'double';
    } else if (ch === '`') {
      out[i] = ' ';
      state = 'template';
    }
  }
  return out.join('');
}

// Matching close-paren for an already-open '(' at `openIndex` in `masked` — brace/paren
// matching helper in the same style as bin/terminal-write-lint.js's matchingDelimiter.
function matchingDelimiter(masked, openIndex, openChar, closeChar) {
  let depth = 0;
  for (let i = openIndex; i < masked.length; i += 1) {
    if (masked[i] === openChar) depth += 1;
    else if (masked[i] === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function lineNumber(source, index) {
  let line = 1;
  for (let i = 0; i < index && i < source.length; i += 1) {
    if (source[i] === '\n') line += 1;
  }
  return line;
}

function scanFile(file) {
  const rel = path.relative(ROOT, file).replace(/\\/g, '/');
  const source = fs.readFileSync(file, 'utf8');
  const masked = maskNonCode(source);
  const lines = source.split(/\r?\n/);
  const sites = [];

  TIMER_CALL_RE.lastIndex = 0;
  let timerMatch;
  while ((timerMatch = TIMER_CALL_RE.exec(masked))) {
    const openParen = timerMatch.index + timerMatch[0].length - 1;
    const closeParen = matchingDelimiter(masked, openParen, '(', ')');
    if (closeParen < 0) continue;
    const bodyMasked = masked.slice(openParen + 1, closeParen);
    const bodyOffset = openParen + 1;

    SYNC_CALL_RE.lastIndex = 0;
    let syncMatch;
    while ((syncMatch = SYNC_CALL_RE.exec(bodyMasked))) {
      const absoluteIndex = bodyOffset + syncMatch.index;
      const line = lineNumber(source, absoluteIndex);
      const text = (lines[line - 1] || '').trim().replace(/\s+/g, ' ');
      const snippet = syncMatch[0];
      sites.push({
        key: `${rel}\t${snippet}\t${text}`,
        rel,
        line,
        snippet,
        text,
        timer: timerMatch[0].trim(),
      });
    }
  }
  return sites;
}

function scan() {
  return targetFiles().flatMap(scanFile);
}

function readExemptions() {
  const exemptions = new Map();
  const errors = [];
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(EXEMPTIONS_PATH, 'utf8'));
  } catch (error) {
    return { exemptions, errors: [`cannot read exemption ledger: ${error.message}`] };
  }
  if (!Array.isArray(parsed.entries)) return { exemptions, errors: ['exemption ledger entries must be an array'] };
  for (const [index, entry] of parsed.entries.entries()) {
    const key = typeof entry?.key === 'string' ? entry.key : '';
    const justification = typeof entry?.justification === 'string' ? entry.justification.trim() : '';
    if (!key) {
      errors.push(`exemption ${index + 1} missing key`);
      continue;
    }
    if (exemptions.has(key)) {
      errors.push(`duplicate exemption key: ${key}`);
      continue;
    }
    if (!justification) {
      errors.push(`exemption missing justification: ${key}`);
      continue;
    }
    exemptions.set(key, justification);
  }
  return { exemptions, errors };
}

function writeExemptions(sites) {
  const entries = sites
    .map((site) => ({
      key: site.key,
      justification: 'Seeded ceiling entry — pre-existing timer-callback sync-IO site.',
    }))
    .sort((a, b) => a.key.localeCompare(b.key));
  // De-duplicate by key (multiple identical-looking call sites collapse to one ledger row).
  const seen = new Set();
  const deduped = [];
  for (const entry of entries) {
    if (seen.has(entry.key)) continue;
    seen.add(entry.key);
    deduped.push(entry);
  }
  fs.writeFileSync(EXEMPTIONS_PATH, `${JSON.stringify({
    version: 1,
    description: 'Shrink-only ledger of pre-existing sync-IO calls (fs/exec/zlib *Sync) found lexically inside a setInterval/namedInterval callback body. A key is file + call-snippet + normalized line text — line-number independent. New unledgered sites fail the lint; a ledger entry that no longer matches any active site is reported as removable (warning, not failure) until it is deleted.',
    entries: deduped,
  }, null, 2)}\n`);
  console.log(`[mainloop-sync-io-lint] wrote ${deduped.length} seed entries to ${path.relative(ROOT, EXEMPTIONS_PATH)}`);
}

function lint() {
  const { exemptions, errors } = readExemptions();
  const failures = [...errors];
  const sites = scan();
  const activeKeys = new Set(sites.map((site) => site.key));
  const removable = [];

  for (const site of sites) {
    if (!exemptions.has(site.key)) {
      failures.push(`${site.rel}:${site.line} new unledgered sync-IO call inside ${site.timer}: ${site.text}`);
    }
  }
  for (const key of exemptions.keys()) {
    if (!activeKeys.has(key)) removable.push(key);
  }

  if (removable.length) {
    console.warn('[mainloop-sync-io-lint] removable (no longer matches an active site — safe to delete and shrink the ledger):');
    for (const key of removable) console.warn(`  - ${key}`);
  }

  if (failures.length) {
    console.error('[mainloop-sync-io-lint] failed');
    for (const failure of failures.slice(0, 50)) console.error(`  - ${failure}`);
    if (failures.length > 50) console.error(`  ... ${failures.length - 50} more`);
    process.exit(1);
  }
  console.log(`[mainloop-sync-io-lint] ok (${exemptions.size} exemptions, ${sites.length} active sites)`);
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.includes('--write-ledger')) writeExemptions(scan());
  else lint();
}

module.exports = { ROOT, EXEMPTIONS_PATH, scan, targetFiles, readExemptions };
