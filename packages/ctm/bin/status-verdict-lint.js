#!/usr/bin/env node
'use strict';

// verdict-ownership ratchet. Modelled on tools/silent-catch-lint.js and
// bin/toast-key-lint.js: per-file COUNT CEILINGS in lint/status-verdict-baseline.json that only ever go down.
// A baseline file is a "lint/*baseline*.json" ratchet, so raising one is refused outside an isolated commit
// (tools/check-isolated-commit.js); this script additionally refuses `--ratchet` growth.
//
// Rules (config: lint/status-verdict.config.json):
//   verdict-literal    (a) an object literal `{ status: '<verdict>', ..., reason: ... }` builds a session verdict. Only
//                      lib/session-status-ledger.js (ledgerFiles) and the Memda branch (reason 'memda:...') may.
//   spine-read         (b) reads of _activeTurnOpen / _turnStalledAt / _startupRunningUntil / statusHooks._bus.getState /
//                      lastPtyActivity / lastActivity inside any function whose NAME matches /status|verdict|standup|phase/i.
//   client-derivation:<pattern>  (c) public/js/** and public/index.html may not reference the retired client status
//                      inputs (one ceiling per pattern: _lastOutputAt, RECENT_OUTPUT_TTL_MS, CODEX_RUNNING_HOLD_MS).
//
//   wait-write:<pattern>  writes of the server wait fields (`_waitingForInput = `): a file may not grow its count;
//                      every raise/clear must stay paired with the ledger (tests/status-wait-parity.test.js).
//
//   wait-eval:<pattern>  direct calls of `reconcileSessionWaitState(`: a file may not grow its count; a new evaluation is
//                      requested through the wait evaluation scheduler (lib/session-status-runtime.js scheduleWaitEvaluation).
//                      A function DEFINITION is not a call.
//
//   background-evidence:<pattern>  record sites of the screen-held background evidence
//                      (`AGENT_BACKGROUND_WORK`: at most two, background-agents and looping:scheduled-wake) and calls of the
//                      retired Codex hold (`_codexBackgroundTerminalActive(`, ceiling 0). The ledger file's own definition does not
//                      count; neither does a function DEFINITION. A new screen-held lease must be a ledger entry, not a new site.
//
//   phone-lane-assign / phone-retired-identifier:<name>  (public/m/** only: config phoneRoots) a phone row's
//                      lane and bucket are computed in ONE function (config phoneLaneFunction, `applyVerdictToCard`): no assignment
//                      whose left side ends in `.lane` or `.bucket` anywhere else, and none of the retired live-status derivation
//                      functions (config phoneRetiredIdentifiers) may reappear. Both have a ceiling of 0. The phone also parses no
//                      terminal menu or composer text: the server ships `choice` and `composer` on the tail, and the
//                      retired menu/placeholder parsers are in phoneRetiredIdentifiers too.
//
// Usage: status-verdict-lint.js [--root <dir>] [--config <path>] [--report | --write-baseline | --ratchet]

const fs = require('node:fs');
const { readLintSource, isLinkSectionFile } = require('../../../tools/lib/a4-virtual');
const path = require('node:path');
const { applyRelocation } = require('../lib/baseline-relocation');
const { maskNonCode, stripComments } = require('../../../tools/lib/lint-mask');

const STATIC_RULES = ['verdict-literal', 'spine-read'];
const clientRule = (pattern) => `client-derivation:${pattern}`;
const waitRule = (pattern) => `wait-write:${pattern}`;
const waitEvalRule = (pattern) => `wait-eval:${pattern}`;
const backgroundRule = (pattern) => `background-evidence:${pattern}`;
const PHONE_LANE_RULE = 'phone-lane-assign';
const phoneIdentifierRule = (name) => `phone-retired-identifier:${name}`;
const standupIdentifierRule = (name) => `standup-retired-identifier:${name}`;
const rulesFor = (config) => [...STATIC_RULES, ...(config.phoneRoots && config.phoneRoots.length ? [PHONE_LANE_RULE, ...(config.phoneRetiredIdentifiers || []).map(phoneIdentifierRule)] : []), ...(config.standupRoots && config.standupRoots.length ? (config.standupRetiredIdentifiers || []).map(standupIdentifierRule) : []), ...(config.clientPatterns || []).map(clientRule), ...(config.waitWritePatterns || []).map(waitRule), ...(config.waitEvalPatterns || []).map(waitEvalRule), ...(config.backgroundEvidencePatterns || []).map(backgroundRule)];
const SOURCE_EXTENSIONS = new Set(['.js', '.cjs', '.mjs', '.html']);
const NOT_A_FUNCTION = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'return', 'function']);

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

function globRegex(glob) {
  const clean = String(glob).replace(/\\/g, '/');
  let pattern = '';
  for (let index = 0; index < clean.length; index += 1) {
    const char = clean[index];
    if (char === '*' && clean[index + 1] === '*') { pattern += '.*'; index += 1; }
    else if (char === '*') pattern += '[^/]*';
    else if (char === '?') pattern += '[^/]';
    else pattern += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${pattern}$`);
}

function matchesPath(rel, pattern) {
  const clean = String(pattern || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
  if (!clean) return false;
  if (/[*?]/.test(clean)) return globRegex(clean).test(rel);
  return rel === clean || rel.startsWith(`${clean}/`);
}

function walk(current, files = []) {
  for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(current, entry.name);
    if (entry.isDirectory()) walk(full, files);
    else if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name))) files.push(full);
  }
  return files;
}

function collectFiles(projectRoot, roots, exclude) {
  const found = new Set();
  const add = (file) => {
    const rel = path.relative(projectRoot, file).replace(/\\/g, '/');
    if (!SOURCE_EXTENSIONS.has(path.extname(rel))) return;
    if (exclude.some((pattern) => matchesPath(rel, pattern))) return;
    if (isLinkSectionFile(path.join(projectRoot, rel))) return; // scanned through its entry's link-virtual text
    found.add(rel);
  };
  for (const root of roots) {
    if (/[*?]/.test(root)) {
      const dir = path.resolve(projectRoot, path.dirname(root));
      if (!fs.existsSync(dir)) continue;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const rel = path.relative(projectRoot, path.join(dir, entry.name)).replace(/\\/g, '/');
        if (entry.isFile() && globRegex(root).test(rel)) add(path.join(dir, entry.name));
      }
      continue;
    }
    const target = path.resolve(projectRoot, root);
    if (!fs.existsSync(target)) continue;
    if (fs.statSync(target).isDirectory()) walk(target).forEach(add);
    else add(target);
  }
  return [...found].sort();
}

function lineOf(source, index) {
  let line = 1;
  for (let cursor = 0; cursor < index; cursor += 1) if (source.charCodeAt(cursor) === 10) line += 1;
  return line;
}

function escapeRe(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Both masks are pure functions of the source and cost a full transform pass each. scanSource computes them ONCE per
// file and hands them to every scanner through `prepared`; the scanners keep their own fallback so a direct caller that
// passes no masks still works. Before this, one file was masked up to 9 times.
function masksFor(source, prepared) {
  return prepared || { masked: maskNonCode(source), code: stripComments(source) };
}

// ---- (a) verdict-literal ------------------------------------------------------------------------
function scanVerdictLiterals(source, config, prepared) {
  const statuses = config.verdictStatuses.map(escapeRe).join('|');
  const literal = new RegExp(`\\{[^{}]*\\bstatus\\s*:\\s*(['"])(?:${statuses})\\1[^{}]*\\}`, 'g');
  const { masked, code } = masksFor(source, prepared);
  const hits = [];
  let match;
  while ((match = literal.exec(code))) {
    if (masked[match.index] !== '{') continue; // the literal's brace sits inside a string/regex: text, not code
    const text = match[0];
    // A session verdict carries a reason; job/queue/git statuses that reuse the words do not.
    if (!/\breason\s*:/.test(text)) continue;
    if ((config.allowedReasonPrefixes || []).some((prefix) => new RegExp(`\\breason\\s*:\\s*(['"\`])${escapeRe(prefix)}`).test(text))) continue;
    hits.push({ line: lineOf(code, match.index), text: text.replace(/\s+/g, ' ').slice(0, 100) });
  }
  return hits;
}

// ---- (b) spine-read -----------------------------------------------------------------------------
function matchingBrace(masked, openIndex) {
  let depth = 0;
  for (let cursor = openIndex; cursor < masked.length; cursor += 1) {
    const ch = masked[cursor];
    if (ch === '{') depth += 1;
    else if (ch === '}' && --depth === 0) return cursor;
  }
  return -1;
}

function nextBrace(masked, from) {
  let cursor = from;
  while (cursor < masked.length && /\s/.test(masked[cursor])) cursor += 1;
  return masked[cursor] === '{' ? cursor : -1;
}

function functionSpans(masked, namePattern) {
  const spans = [];
  const push = (name, openIndex) => {
    if (!name || NOT_A_FUNCTION.has(name) || !namePattern.test(name) || openIndex < 0) return;
    const close = matchingBrace(masked, openIndex);
    if (close > openIndex) spans.push({ name, start: openIndex, end: close });
  };
  let m;
  const declaration = /\b(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/g;
  while ((m = declaration.exec(masked))) {
    const closeParen = masked.indexOf(')', m.index + m[0].length);
    if (closeParen >= 0) push(m[1], masked.indexOf('{', closeParen));
  }
  const arrow = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:\([^()]*\)|[A-Za-z_$][\w$]*)\s*=>\s*/g;
  while ((m = arrow.exec(masked))) push(m[1], nextBrace(masked, m.index + m[0].length));
  const method = /^[ \t]*(?:async\s+|static\s+|get\s+|set\s+)*([A-Za-z_$][\w$]*)\s*\([^()]*\)\s*\{/gm;
  while ((m = method.exec(masked))) push(m[1], m.index + m[0].length - 1);
  return spans;
}

function scanSpineReads(source, config, prepared) {
  const { masked } = masksFor(source, prepared);
  const namePattern = new RegExp(config.spineFunctionPattern, 'i');
  const spans = functionSpans(masked, namePattern);
  if (!spans.length) return [];
  const reads = (config.spineReadPatterns || []).map((pattern) => ({
    pattern,
    re: new RegExp(`(?<![\\w$])${escapeRe(pattern)}(?![\\w$])`, 'g'),
  }));
  const seen = new Set();
  const hits = [];
  for (const { pattern, re } of reads) {
    let match;
    while ((match = re.exec(masked))) {
      const span = spans.find((s) => match.index > s.start && match.index < s.end);
      if (!span) continue;
      const key = `${pattern}@${match.index}`;
      if (seen.has(key)) continue;
      seen.add(key);
      hits.push({ line: lineOf(masked, match.index), text: `${pattern} in ${span.name}()` });
    }
  }
  return hits.sort((a, b) => a.line - b.line);
}

// ---- (c) client-derivation ----------------------------------------------------------------------
function scanClientDerivations(source, config, prepared) {
  const { code } = masksFor(source, prepared);
  const hits = {};
  for (const pattern of config.clientPatterns || []) {
    const re = new RegExp(`(?<![\\w$])${escapeRe(pattern)}(?![\\w$])`, 'g');
    const list = [];
    let match;
    while ((match = re.exec(code))) list.push({ line: lineOf(code, match.index), text: pattern });
    hits[clientRule(pattern)] = list;
  }
  return hits;
}

function scanWaitWrites(source, config, prepared) {
  const { code } = masksFor(source, prepared);
  const hits = {};
  for (const pattern of config.waitWritePatterns || []) {
    const re = new RegExp(`(?<![\\w$])${escapeRe(pattern)}`, 'g');
    const list = [];
    let match;
    while ((match = re.exec(code))) list.push({ line: lineOf(code, match.index), text: pattern.trim() });
    hits[waitRule(pattern)] = list;
  }
  return hits;
}

function scanWaitEvals(source, config, prepared) {
  const { code } = masksFor(source, prepared);
  const hits = {};
  for (const pattern of config.waitEvalPatterns || []) {
    const re = new RegExp(`(?<![\\w$])${escapeRe(pattern)}`, 'g');
    const list = [];
    let match;
    while ((match = re.exec(code))) {
      if (/\bfunction\s*\*?\s*$/.test(code.slice(Math.max(0, match.index - 40), match.index))) continue; // a definition, not a call
      list.push({ line: lineOf(code, match.index), text: pattern.trim() });
    }
    hits[waitEvalRule(pattern)] = list;
  }
  return hits;
}

function scanBackgroundEvidence(source, config, prepared) {
  const { code } = masksFor(source, prepared);
  const hits = {};
  for (const pattern of config.backgroundEvidencePatterns || []) {
    const re = new RegExp(`(?<![\\w$])${escapeRe(pattern)}`, 'g');
    const list = [];
    let match;
    while ((match = re.exec(code))) {
      if (/\bfunction\s*\*?\s*$/.test(code.slice(Math.max(0, match.index - 40), match.index))) continue; // a definition, not a call
      list.push({ line: lineOf(code, match.index), text: pattern.trim() });
    }
    hits[backgroundRule(pattern)] = list;
  }
  return hits;
}

// ---- (d) phone lane derivation (public/m only) ----------------------------------------------------
function scanPhone(source, config, prepared) {
  const { masked, code } = masksFor(source, prepared);
  const hits = {};
  const allowed = functionSpans(masked, new RegExp(`^${escapeRe(config.phoneLaneFunction || 'applyVerdictToCard')}$`));
  const assign = /\.(?:lane|bucket)\s*(?:\|\||&&|\?\?)?=(?![=>])/g;
  const lane = [];
  let match;
  while ((match = assign.exec(masked))) {
    if (allowed.some((span) => match.index > span.start && match.index < span.end)) continue;
    lane.push({ line: lineOf(masked, match.index), text: match[0].replace(/\s+/g, ' ') });
  }
  hits[PHONE_LANE_RULE] = lane;
  for (const name of config.phoneRetiredIdentifiers || []) {
    const re = new RegExp(`(?<![\\w$])${escapeRe(name)}(?![\\w$])`, 'g');
    const list = [];
    while ((match = re.exec(code))) list.push({ line: lineOf(code, match.index), text: name });
    hits[phoneIdentifierRule(name)] = list;
  }
  return hits;
}

// ---- (e) standup status re-derivation (lib/session-standup.js: config standupRoots) -----------------
function scanStandup(source, config, prepared) {
  const { code } = masksFor(source, prepared);
  const hits = {};
  for (const name of config.standupRetiredIdentifiers || []) {
    const re = new RegExp(`(?<![\\w$])${escapeRe(name)}(?![\\w$])`, 'g');
    const list = [];
    let match;
    while ((match = re.exec(code))) list.push({ line: lineOf(code, match.index), text: name });
    hits[standupIdentifierRule(name)] = list;
  }
  return hits;
}

function scanSource(rel, source, config) {
  const out = { 'verdict-literal': [], 'spine-read': [] };
  // One mask pass per file for the whole scanner set: every scanner below reads either `code` or `masked`.
  const prepared = { masked: maskNonCode(source), code: stripComments(source) };
  if (!(config.ledgerFiles || []).includes(rel)) out['verdict-literal'] = scanVerdictLiterals(source, config, prepared);
  out['spine-read'] = scanSpineReads(source, config, prepared);
  if ((config.clientRoots || []).some((pattern) => matchesPath(rel, pattern))) {
    Object.assign(out, scanClientDerivations(source, config, prepared));
  }
  if ((config.phoneRoots || []).some((pattern) => matchesPath(rel, pattern))) Object.assign(out, scanPhone(source, config, prepared));
  if ((config.standupRoots || []).some((pattern) => matchesPath(rel, pattern))) Object.assign(out, scanStandup(source, config, prepared));
  Object.assign(out, scanWaitWrites(source, config, prepared));
  Object.assign(out, scanWaitEvals(source, config, prepared));
  if (!(config.ledgerFiles || []).includes(rel)) Object.assign(out, scanBackgroundEvidence(source, config, prepared));
  return out;
}

function scanProject(projectRoot, config) {
  const files = {};
  const lines = {};
  for (const rel of collectFiles(projectRoot, config.roots, config.exclude || [])) {
    const hits = scanSource(rel, readLintSource(path.join(projectRoot, rel)), config);
    const counts = {};
    for (const rule of rulesFor(config)) {
      if (hits[rule] && hits[rule].length) counts[rule] = hits[rule].length;
    }
    if (Object.keys(counts).length) {
      files[rel] = counts;
      lines[rel] = hits;
    }
  }
  return { files, lines };
}

function readBaseline(baselinePath) {
  const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  if (!baseline || typeof baseline.files !== 'object') throw new Error(`invalid status-verdict baseline: ${baselinePath}`);
  return baseline;
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function sortedFiles(files) {
  return Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)));
}

// Growth = a found count above its ceiling (or any count in a file/rule absent from the baseline).
function compare(scan, baseline, config) {
  const growth = [];
  const decreases = [];
  const paths = [...new Set([...Object.keys(baseline.files), ...Object.keys(scan.files)])].sort();
  for (const rel of paths) {
    for (const rule of rulesFor(config)) {
      const ceiling = Number(baseline.files[rel]?.[rule]) || 0;
      const found = Number(scan.files[rel]?.[rule]) || 0;
      if (found > ceiling) {
        const where = (scan.lines[rel]?.[rule] || []).map((h) => `${rel}:${h.line} ${h.text}`);
        growth.push(`${rel}: ${rule} ${found} exceeds ceiling ${ceiling}\n    ${where.join('\n    ')}`);
      } else if (found < ceiling) {
        decreases.push(`${rel}: ${rule} ${found} < ceiling ${ceiling}`);
      }
    }
  }
  return { growth, decreases };
}

function run({ projectRoot, configPath, mode = 'check', relocation = '' }) {
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const baselinePath = path.resolve(path.dirname(configPath), config.baselinePath || 'status-verdict-baseline.json');
  const scan = scanProject(projectRoot, config);
  if (mode === 'report') {
    return { ok: true, output: JSON.stringify(scan.files, null, 2), scan };
  }
  if (mode === 'relocate-baseline') {
    // The shared `--relocate-baseline <source=destination,...>` cohort arithmetic
    // (packages/ctm/lib/baseline-relocation.js); this ledger's `files: { rel: { rule: n } }` IS the shared
    // normal form, so no adapter is needed.
    const result = applyRelocation(readBaseline(baselinePath), relocation, { scanTable: scan.files });
    if (result.failures.length) {
      return { ok: false, output: `[status-verdict-lint] --relocate-baseline refuses cohort growth:\n  ${result.failures.join('\n  ')}`, scan };
    }
    writeJson(baselinePath, result.baseline);
    return {
      ok: true,
      output: `[status-verdict-lint] relocated ${result.relocation.source} into ${result.relocation.destinations.join(', ')} in ${path.relative(projectRoot, baselinePath)}`,
      scan,
    };
  }
  if (mode === 'write-baseline') {
    writeJson(baselinePath, { version: 1, files: sortedFiles(scan.files) });
    return { ok: true, output: `[status-verdict-lint] wrote baseline ${path.relative(projectRoot, baselinePath)}`, scan };
  }
  const baseline = readBaseline(baselinePath);
  const { growth, decreases } = compare(scan, baseline, config);
  if (mode === 'ratchet') {
    if (growth.length) return { ok: false, output: `[status-verdict-lint] --ratchet refuses growth:\n  ${growth.join('\n  ')}`, scan };
    const next = { ...baseline, files: {} };
    for (const [rel, counts] of Object.entries(scan.files)) next.files[rel] = { ...counts };
    next.files = sortedFiles(next.files);
    writeJson(baselinePath, next);
    return { ok: true, output: `[status-verdict-lint] ratcheted ${decreases.length} ceiling(s) down in ${path.relative(projectRoot, baselinePath)}`, scan };
  }
  if (growth.length) {
    return {
      ok: false,
      output: `[status-verdict-lint] a new session-status derivation site appeared (only lib/session-status-ledger.js and the Memda branch build a verdict):\n  ${growth.join('\n  ')}`,
      scan,
    };
  }
  const note = decreases.length
    ? `\n[status-verdict-lint] ${decreases.length} ceiling(s) dropped -- lower them with \`node bin/status-verdict-lint.js --config lint/status-verdict.config.json --ratchet\` in an isolated commit:\n  ${decreases.join('\n  ')}`
    : '';
  return { ok: true, output: `[status-verdict-lint] ok${note}`, scan };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const projectRoot = option(args, '--root') ? path.resolve(option(args, '--root')) : process.cwd();
  const configPath = path.resolve(projectRoot, option(args, '--config') || 'lint/status-verdict.config.json');
  const mode = args.includes('--report') ? 'report'
    : args.includes('--write-baseline') ? 'write-baseline'
      : args.includes('--relocate-baseline') ? 'relocate-baseline'
        : args.includes('--ratchet') ? 'ratchet' : 'check';
  let result;
  try {
    result = run({ projectRoot, configPath, mode, relocation: option(args, '--relocate-baseline') || '' });
  } catch (error) {
    process.stderr.write(`[status-verdict-lint] ${error.message}\n`);
    process.exit(2);
  }
  (result.ok ? process.stdout : process.stderr).write(`${result.output}\n`);
  if (!result.ok) process.exitCode = 1;
}

module.exports = { rulesFor, run, scanProject, scanSource, functionSpans, compare };
