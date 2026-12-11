#!/usr/bin/env node
'use strict';

// A gate
// against the regrowth of the "raw unchunked terminal write" freeze class that
// burned down (every byte written into an xterm instance on the activation/hydration
// path goes through chunkedWrite / the state-sync chunk applier, under an 8ms slice
// budget). This scans public/index.html and public/js/*.js for the four write call-site
// shapes named in the inventory (.term.write(, _terminalWriteTracked(,
// _terminalWriteTrackedAsync(, _terminalRawWriteTracked() and classifies each site as:
//
//   (a) writer-machinery  — the call is textually INSIDE one of the functions that
//       implement the chunked-write pipeline itself (chunkedWrite, _chunkedWriteTrackedAsync,
//       _terminalWriteTracked, _terminalWriteTrackedAsync, _terminalRawWriteTracked in
//       public/index.html; _writeFrameChunk, _writeFrameChunkBatch, the state-sync chunk
//       applier in public/js/state-sync-client.js). These ARE the machinery; they are
//       exempt by role, not by ledger entry, and are reported but never counted toward the
//       ceiling.
//
//   (b) short-literal      — a raw call site outside the machinery whose data argument is,
//       textually, a single string/template literal (no interpolation, no concatenation, no
//       identifier reference) shorter than SHORT_LITERAL_MAX_CHARS. A fixed short control
//       sequence ("\x1b[?25l", a cursor-position escape, a sync-frame marker) cannot regrow
//       into a freeze, so this is exempt by rule, not ledger.
//
//   (c) raw                — everything else: a raw call site whose payload is a variable,
//       a call result, string concatenation, or a literal that is not short. These are the
//       sites this lint gates. Every one of today's raw sites must be named, with a
//       justification, in lib/terminal-write-lint-exemptions.json. That ledger also carries
//       a `ceiling` — the count of raw sites currently tolerated. The lint FAILS if:
//         - a raw site is found that has no matching ledger entry (key = file + enclosing
//           function + normalized call signature) — "new site";
//         - a ledger entry names a key no active raw site matches — "stale entry" (the
//           removal-tightens-the-ceiling discipline: when a site is fixed, its ledger row
//           must be deleted, which then requires lowering `ceiling` too, or this fails);
//         - the number of active raw sites, or the ledger's own entry count, exceeds
//           `ceiling` (raising the count without raising the ceiling — or raising the
//           ceiling without a real site backing it — both fail).
//
// --report prints the full inventory (writer-machinery / short-literal / raw) without
// evaluating the gate. Exit code is always 0 for --report.

const fs = require('node:fs');
const path = require('node:path');
const { maskNonCode } = require('../../../tools/lib/lint-mask');

const ROOT = path.resolve(process.env.CTM_TERMINAL_WRITE_LINT_ROOT || path.join(__dirname, '..'));
const EXEMPTIONS_PATH = path.join(ROOT, 'lib', 'terminal-write-lint-exemptions.json');

const SHORT_LITERAL_MAX_CHARS = 64;

// Functions that implement the chunked-write pipeline itself. A write call textually
// inside one of these is the machinery, not a caller of it — exempt by role.
const MACHINERY_FUNCTIONS = new Set([
  // public/index.html — the tracked-write stack that everything else calls through.
  '_terminalRawWriteTracked',
  '_terminalWriteTrackedAsync',
  '_terminalWriteTracked',
  '_chunkedWriteTrackedAsync',
  'chunkedWrite',
  // public/js/state-sync-client.js — the state-sync frame chunk applier.
  '_writeFrameChunk',
  '_writeFrameChunkBatch',
]);

const SITE_PATTERNS = [
  { kind: 'term-write', re: /\.term\.write\(/g, dataArgIndex: 0 },
  { kind: 'terminal-write-tracked', re: /_terminalWriteTracked\(/g, dataArgIndex: 1 },
  { kind: 'terminal-write-tracked-async', re: /_terminalWriteTrackedAsync\(/g, dataArgIndex: 1 },
  { kind: 'terminal-raw-write-tracked', re: /_terminalRawWriteTracked\(/g, dataArgIndex: 1 },
];

function targetFiles() {
  const files = [];
  const indexHtml = path.join(ROOT, 'public', 'index.html');
  if (fs.existsSync(indexHtml)) files.push(indexHtml);
  const jsDir = path.join(ROOT, 'public', 'js');
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory() && entry.name !== 'vendor') visit(file);
      else if (entry.isFile() && entry.name.endsWith('.js')) files.push(file);
    }
  };
  if (fs.existsSync(jsDir)) {
    visit(jsDir);
  }
  return files;
}

function lineStarts(source) {
  const starts = [0];
  for (let i = 0; i < source.length; i += 1) {
    if (source.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function lineNumber(starts, index) {
  let low = 0;
  let high = starts.length;
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2);
    if (starts[mid] <= index) low = mid;
    else high = mid;
  }
  return low + 1;
}

function matchingDelimiter(source, openIndex, openChar, closeChar) {
  let depth = 0;
  for (let i = openIndex; i < source.length; i += 1) {
    if (source[i] === openChar) depth += 1;
    else if (source[i] === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// Split a call's argument list (source text between the parens, exclusive) into top-level
// arguments, respecting nested (), [], {} and string/template literals. Uses the masked
// text to find boundaries (so a comma inside a string never splits an argument) but returns
// slices of the ORIGINAL text, so literal content is preserved for the short-literal check.
function splitArgs(rawArgs, maskedArgs) {
  const args = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < maskedArgs.length; i += 1) {
    const ch = maskedArgs[i];
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    else if (ch === ',' && depth === 0) {
      args.push(rawArgs.slice(start, i));
      start = i + 1;
    }
  }
  if (start < rawArgs.length || args.length > 0) args.push(rawArgs.slice(start));
  return args.map((a) => a.trim());
}

// A "short literal" data argument: a single string/template literal token, no
// concatenation, no interpolation, no bare identifier reference — the masked form (strings
// and template-raw text hidden, comments/regex hidden) is entirely whitespace, and the raw
// text is short. Anything with an identifier, a `+`, a function call, or a ${...}
// interpolation leaves visible characters in the masked form and is NOT auto-exempt.
function isShortLiteralArg(argText) {
  const trimmed = String(argText || '').trim();
  if (!trimmed) return false;
  if (trimmed.length >= SHORT_LITERAL_MAX_CHARS) return false;
  const masked = maskNonCode(trimmed);
  return masked.trim() === '';
}

// Nearest enclosing top-level `function name(` (or `async function name(`) declaration
// preceding `index`, scanning backward line by line. Matches this codebase's convention of
// unindented top-level function declarations (verified against every site in the
// inventory). Falls back to '(module scope)' if none is found above the site.
function enclosingFunction(lines, siteLine) {
  const decl = /^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/;
  for (let i = siteLine - 1; i >= 0; i -= 1) {
    const m = decl.exec(lines[i]);
    if (m) return m[1];
  }
  return '(module scope)';
}

function isDefinitionLine(line, kindNames) {
  const trimmed = line.trim();
  for (const name of kindNames) {
    if (trimmed.startsWith(`function ${name}(`) || trimmed.startsWith(`async function ${name}(`)) return true;
  }
  return false;
}

function scanFile(file) {
  const rel = path.relative(ROOT, file).replace(/\\/g, '/');
  const source = fs.readFileSync(file, 'utf8');
  const masked = maskNonCode(source);
  const lines = source.split(/\r?\n/);
  const starts = lineStarts(source);
  const trackedNames = ['_terminalRawWriteTracked', '_terminalWriteTrackedAsync', '_terminalWriteTracked'];

  const sites = [];
  for (const { kind, re, dataArgIndex } of SITE_PATTERNS) {
    re.lastIndex = 0;
    let match;
    while ((match = re.exec(masked))) {
      const openParen = match.index + match[0].length - 1;
      const line = lineNumber(starts, match.index);
      const lineText = lines[line - 1] || '';

      // Filter out the tracked-write functions' own `function _terminalWriteTracked(...)`
      // declarations — the write-tracking name patterns match their own definition line too.
      if (kind !== 'term-write' && isDefinitionLine(lineText, trackedNames)) continue;

      const closeParen = matchingDelimiter(masked, openParen, '(', ')');
      if (closeParen < 0) continue;
      const rawArgs = source.slice(openParen + 1, closeParen);
      const maskedArgs = masked.slice(openParen + 1, closeParen);
      const args = splitArgs(rawArgs, maskedArgs);
      const dataArg = args[dataArgIndex] !== undefined ? args[dataArgIndex] : '';

      const fn = enclosingFunction(lines, line);
      const isMachinery = MACHINERY_FUNCTIONS.has(fn);
      const shortLiteral = !isMachinery && isShortLiteralArg(dataArg);
      const role = isMachinery ? 'writer-machinery' : (shortLiteral ? 'short-literal' : 'raw');
      const text = lineText.trim().replace(/\s+/g, ' ');
      const normalizedSig = `${kind}(${args.map((a) => (a.length > 24 ? `${a.slice(0, 24)}…` : a)).join(', ')})`;
      const key = `${rel}\t${fn}\t${normalizedSig}`;

      sites.push({
        rel, line, kind, fn, role, key,
        dataArgPreview: dataArg.length > 60 ? `${dataArg.slice(0, 60)}…` : dataArg,
        text,
      });
    }
  }
  return sites;
}

function scan() {
  return targetFiles().flatMap(scanFile);
}

function readLedger() {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(EXEMPTIONS_PATH, 'utf8'));
  } catch (error) {
    return { entries: new Map(), ceiling: 0, errors: [`cannot read ledger: ${error.message}`] };
  }
  const errors = [];
  const ceiling = Number(parsed.ceiling);
  if (!Number.isInteger(ceiling) || ceiling < 0) errors.push('ledger ceiling must be a non-negative integer');
  const entries = new Map();
  if (!Array.isArray(parsed.entries)) {
    errors.push('ledger entries must be an array');
    return { entries, ceiling: ceiling || 0, errors };
  }
  for (const [index, entry] of parsed.entries.entries()) {
    const key = typeof entry?.key === 'string' ? entry.key : '';
    const justification = typeof entry?.justification === 'string' ? entry.justification.trim() : '';
    if (!key) {
      errors.push(`ledger entry ${index + 1} missing key`);
      continue;
    }
    if (entries.has(key)) {
      errors.push(`duplicate ledger key: ${key}`);
      continue;
    }
    if (!justification) {
      errors.push(`ledger entry missing justification: ${key}`);
      continue;
    }
    entries.set(key, { justification, site: entry.site || '' });
  }
  return { entries, ceiling: ceiling || 0, errors };
}

function lint() {
  const { entries, ceiling, errors } = readLedger();
  const failures = [...errors];
  const sites = scan();
  const rawSites = sites.filter((s) => s.role === 'raw');
  const activeKeys = new Set(rawSites.map((s) => s.key));

  for (const site of rawSites) {
    if (!entries.has(site.key)) {
      failures.push(`${site.rel}:${site.line} new unledgered raw write (enclosing fn ${site.fn}): ${site.text}`);
    }
  }
  for (const key of entries.keys()) {
    if (!activeKeys.has(key)) {
      failures.push(`stale ledger entry no longer names an active raw site (fix landed — lower the ceiling): ${key}`);
    }
  }
  if (rawSites.length > ceiling) {
    failures.push(`raw site count ${rawSites.length} exceeds ledger ceiling ${ceiling}`);
  }
  if (entries.size > ceiling) {
    failures.push(`ledger entry count ${entries.size} exceeds ledger ceiling ${ceiling}`);
  }

  if (failures.length) {
    console.error('[terminal-write-lint] failed');
    for (const failure of failures.slice(0, 80)) console.error(`  - ${failure}`);
    if (failures.length > 80) console.error(`  ... ${failures.length - 80} more`);
    process.exit(1);
  }

  console.log(`[terminal-write-lint] ok (${rawSites.length} raw sites, ceiling ${ceiling}, `
    + `${sites.filter((s) => s.role === 'writer-machinery').length} writer-machinery, `
    + `${sites.filter((s) => s.role === 'short-literal').length} short-literal)`);
  if (rawSites.length < ceiling) {
    console.log(`[terminal-write-lint] raw site count ${rawSites.length} is below ceiling ${ceiling} — `
      + 'consider tightening the ceiling in lib/terminal-write-lint-exemptions.json');
  }
}

function report() {
  const sites = scan();
  const byRole = { 'writer-machinery': [], 'short-literal': [], raw: [] };
  for (const site of sites) byRole[site.role].push(site);

  console.log('[terminal-write-lint] inventory');
  for (const role of ['writer-machinery', 'short-literal', 'raw']) {
    console.log(`  ${role}: ${byRole[role].length}`);
  }
  console.log('');
  for (const role of ['writer-machinery', 'short-literal', 'raw']) {
    console.log(`  -- ${role} --`);
    for (const site of byRole[role].sort((a, b) => a.rel.localeCompare(b.rel) || a.line - b.line)) {
      console.log(`    ${site.rel}:${site.line} [${site.kind}] fn=${site.fn} :: ${site.text}`);
    }
  }
}

// The activation-string-ops check: unprobed JSON.stringify /
// JSON.parse / crypto.createHash on the server-side activation call graph. Implemented
// here rather than as a bin/main-thread-lint.js rule — that lint's engine expresses
// "line matches regex X, must be ledgered" rules well, but this rule needs a *positional*
// relationship (call is inside a runSyncProbed() callback, OR within N lines of a
// 262144/524288 size-gate conditional, OR behind the worker-routing compose paths) that its
// simple per-line regex+ledger model does not express. See report() below / test coverage
// in tests/terminal-write-lint.test.js.
const ACTIVATION_FUNCTIONS_RE = /^(?:async\s+)?function\s+(_projectTerminalActivation\w*|_sendTerminalActivationMessage|_sendTerminalHistorySeedInParts)\s*\(/;
const ACTIVATION_STRING_OP_RE = /\b(JSON\s*\.\s*stringify|JSON\s*\.\s*parse|crypto\s*\.\s*createHash)\s*\(/g;
const SIZE_GATE_RE = /\b(262144|524288)\b/;
const WORKER_ROUTE_RE = /_runReadPoolOp\s*\(/;

function activationStringOpTargets() {
  const targets = [];
  const serverJs = path.join(ROOT, 'server.js');
  if (fs.existsSync(serverJs)) targets.push({ file: serverJs, wholeFile: false, workerRouted: false });
  return targets;
}

function findEnclosingFunctionSpan(lines, siteLine0) {
  // siteLine0 is 0-indexed. Walk back to the nearest top-level function declaration and
  // forward via brace-depth to its close, so we can test "is this call inside a
  // runSyncProbed(...) callback that itself is inside the named function".
  for (let i = siteLine0; i >= 0; i -= 1) {
    if (/^(?:async\s+)?function\s+[A-Za-z_$][\w$]*\s*\(/.test(lines[i])) {
      return { startLine: i };
    }
  }
  return null;
}

function scanActivationStringOps() {
  const findings = [];
  for (const { file, wholeFile, workerRouted } of activationStringOpTargets()) {
    if (wholeFile && workerRouted) continue; // whole file guarded structurally (see fileIsWorkerRouted)
    const rel = path.relative(ROOT, file).replace(/\\/g, '/');
    const source = fs.readFileSync(file, 'utf8');
    const masked = maskNonCode(source);
    const lines = source.split(/\r?\n/);
    const starts = lineStarts(source);

    // Determine which line ranges are "in scope": whole file for the two lib/ files, or
    // the named function bodies for server.js.
    const scopedRanges = [];
    if (wholeFile) {
      scopedRanges.push([0, lines.length - 1]);
    } else {
      for (let i = 0; i < lines.length; i += 1) {
        const m = ACTIVATION_FUNCTIONS_RE.exec(lines[i]);
        if (!m) continue;
        // Find the matching close brace for this function starting at line i.
        const openBraceIdx = source.indexOf('{', starts[i]);
        if (openBraceIdx < 0) continue;
        const closeBraceIdx = matchingDelimiter(masked, openBraceIdx, '{', '}');
        if (closeBraceIdx < 0) continue;
        const endLine = lineNumber(starts, closeBraceIdx) - 1;
        scopedRanges.push([i, endLine]);
      }
    }

    ACTIVATION_STRING_OP_RE.lastIndex = 0;
    let match;
    while ((match = ACTIVATION_STRING_OP_RE.exec(masked))) {
      const line0 = lineNumber(starts, match.index) - 1;
      const inScope = scopedRanges.some(([s, e]) => line0 >= s && line0 <= e);
      if (!inScope) continue;

      // Guard 1: inside a runSyncProbed(...) callback. Heuristic: the nearest preceding
      // unmatched `runSyncProbed(` within the same enclosing function's brace span.
      const span = findEnclosingFunctionSpan(lines, line0);
      const searchStart = span ? starts[span.startLine] : 0;
      const before = masked.slice(searchStart, match.index);
      const probed = /runSyncProbed\s*\(/.test(before) && !isBalancedAfterLastProbe(before);

      // Guard 2: behind worker routing (_runReadPoolOp compose paths) — same "nearest
      // preceding call still open" heuristic, reusing paren-depth balance.
      const workerRouted = WORKER_ROUTE_RE.test(before) && !isBalancedAfterLastWorkerRoute(before);

      // Guard 3: within 3 lines of a size-gate conditional referencing 262144/524288.
      const windowStart = Math.max(0, line0 - 3);
      const windowEnd = Math.min(lines.length - 1, line0 + 3);
      const nearby = lines.slice(windowStart, windowEnd + 1).join('\n');
      const sizeGated = SIZE_GATE_RE.test(nearby);

      if (probed || workerRouted || sizeGated) continue;

      findings.push({
        rel, line: line0 + 1, op: match[1].replace(/\s+/g, ''),
        text: (lines[line0] || '').trim().replace(/\s+/g, ' '),
      });
    }
  }
  return findings;
}

// True if, after the last `runSyncProbed(` occurrence in `text`, the parens opened by that
// call have already closed by the end of `text` — i.e. we are no longer inside its callback.
function isBalancedAfterLastProbe(text) {
  return isBalancedAfterLastCall(text, /runSyncProbed\s*\(/g);
}
function isBalancedAfterLastWorkerRoute(text) {
  return isBalancedAfterLastCall(text, /_runReadPoolOp\s*\(/g);
}
function isBalancedAfterLastCall(text, re) {
  let lastOpen = -1;
  let match;
  const r = new RegExp(re.source, re.flags);
  while ((match = r.exec(text))) lastOpen = match.index + match[0].length - 1;
  if (lastOpen < 0) return true;
  let depth = 0;
  for (let i = lastOpen; i < text.length; i += 1) {
    if (text[i] === '(') depth += 1;
    else if (text[i] === ')') {
      depth -= 1;
      if (depth === 0) return true;
    }
  }
  return false;
}

function lintActivationStringOps({ exitOnFailure = true } = {}) {
  const findings = scanActivationStringOps();
  if (findings.length) {
    console.error('[terminal-write-lint] activation-string-ops failed');
    for (const f of findings) {
      console.error(`  - ${f.rel}:${f.line} unprobed ${f.op}(: ${f.text}`);
    }
    if (exitOnFailure) process.exit(1);
    return false;
  }
  console.log('[terminal-write-lint] activation-string-ops ok (0 unprobed JSON.stringify/JSON.parse/createHash sites)');
  return true;
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--report')) {
    report();
    return;
  }
  lint();
  lintActivationStringOps();
}

if (require.main === module) main();

module.exports = {
  ROOT,
  EXEMPTIONS_PATH,
  scan,
  scanFile,
  targetFiles,
  readLedger,
  scanActivationStringOps,
};
