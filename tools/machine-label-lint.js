#!/usr/bin/env node
'use strict';

// machine-label-lint.js.
//
// THE GATE for "the owner sees the name they gave, never an instance id". This fixes the ONE producer
// (`uniqueMachineLabels`) and ships the ONE label policy; this lint refuses to let a NEW reader
// re-derive `name || id` locally, and refuses a `os.hostname()` used as an owner-facing display name.
//
// It is a RATCHET, the same model as tools/function-size-lint.js: today's tree carries ~150 such
// sites, so the lint writes them into lint/machine-label-baseline.json as `{file: count}`
// and fails only when a count RISES or a file not in the baseline carries a hit. Each burn-down pass
// lowers the baseline; a fixed site leaves the entry stale, which the lint reports as
// "baseline can be lowered: <file> N→M" (non-fatal, exactly like the other ratchets).
//
// Rules (all on MASKED source, so a mention inside a comment or a plain string is not a site):
//
//   NAME || ID — a `||` / `??` chain whose earlier operand ends in a NAME property and whose
//        LATER operand ends in an ID property or is a bare ID identifier. This is the `name || id`
//        fallback, the single most common shape in the census.
//   `hostname()` — an `os.hostname()` call that is assigned to a NAME property/identifier, or
//        used as a `||` / `??` fallback after one. The box publishes the hostname as its unnamed
//        default (lib/instance-manifest.js:261), but the owner's name must come from machine_self.
//   An id interpolated into owner-facing TEXT — a template literal or a string concatenation
//        that interpolates `instanceId` / `machineInstanceId` / `machineId` / `machine_id`, in a file
//        on the config's owner-text list. A machine-readable field keeping the id is correct;
//        putting it in a sentence a person reads is not.
//
// Exemptions: the three helper files that ARE the policy (config.helpers); any line carrying
// `/* machine-id-ok: <reason> */`; and the baseline.
//
// Usage:
//   node tools/machine-label-lint.js --config lint/machine-label.config.json           (check)
//   node tools/machine-label-lint.js --config <cfg> --report                           (inventory)
//   node tools/machine-label-lint.js --config <cfg> --write-baseline [--allow-grow]    (regenerate)
//   node tools/machine-label-lint.js --config <cfg> --json                             (machine output)
// --write-baseline rewrites the whole baseline from the current tree and REFUSES (leaving the file
// untouched) when an existing entry would grow or a new file would appear, unless --allow-grow is
// passed (only for the first bootstrap or an owner-approved regeneration). The baseline is a
// ratchet file: commit it alone.

const fs = require('node:fs');
const path = require('node:path');
const { maskNonCode, stripComments } = require('./lib/lint-mask');
const { readLintSource, isLinkSectionFile } = require('./lib/a4-virtual');

const TAG = '[machine-label-lint]';

/** Left operand: the properties that hold a NAME a person reads. */
const NAME_TOKENS = [
  'displayName', 'display_name', 'machineName', 'machine_name', 'baseDisplayName',
  'name', 'label', 'hubDisplayName', 'servingName', 'peerName',
];
/** Right operand: the properties/identifiers that hold an IDENTITY. */
const ID_TOKENS = [
  'instanceId', 'instance_id', 'machineInstanceId', 'machineId', 'machine_id',
  'machine', 'callerMachine', 'targetId', 'origin', 'url',
];
/** The id names whose interpolation into owner text is refused. */
const R3_TOKENS = ['instanceId', 'machineInstanceId', 'machineId', 'machine_id'];

const NAME_SET = new Set(NAME_TOKENS);
const ID_SET = new Set(ID_TOKENS);
const R3_SET = new Set(R3_TOKENS);

/** The exemption comment. `<reason>` is mandatory: an unexplained exemption is a bug. */
const EXEMPT_LINE_RE = /\/\*\s*machine-id-ok:\s*[^\s*]/;

/* ── config ─────────────────────────────────────────────────────────────────────────────────── */

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

/** A config glob (`*` = any run inside one path segment, `**` = any run) -> RegExp. */
function globRegex(pattern) {
  let out = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i];
    if (char === '*') {
      if (pattern[i + 1] === '*') { out += '.*'; i += 1; } else out += '[^/]*';
    } else if (char === '?') out += '[^/]';
    else out += char.replace(/[.+^${}()|[\]\\]/, '\\$&');
  }
  return new RegExp(`^${out}$`);
}

const globCache = new Map();
function matchesGlob(rel, pattern) {
  let re = globCache.get(pattern);
  if (!re) { re = globRegex(pattern); globCache.set(pattern, re); }
  return re.test(rel);
}

function matchesAny(rel, patterns) {
  return (Array.isArray(patterns) ? patterns : []).some((pattern) => matchesGlob(rel, String(pattern)));
}

// An exact path, a directory prefix, or a glob — the same "exclude entry forms" function-size-lint
// uses, so a config reads the same way in both tools.
function isExcluded(rel, excludes) {
  const parts = rel.split('/');
  return (Array.isArray(excludes) ? excludes : []).some((raw) => {
    const pattern = String(raw).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
    if (!pattern) return false;
    if (/[*?]/.test(pattern)) return matchesGlob(rel, pattern);
    if (pattern.includes('/')) return rel === pattern || rel.startsWith(`${pattern}/`);
    return parts.includes(pattern);
  });
}

function loadConfig(args) {
  // The config is optional: with no --config this reads lint/machine-label.config.json beside the
  // tool's own repo root, so `node tools/machine-label-lint.js` works from any directory.
  const requested = option(args, '--config') || path.join(__dirname, '..', 'lint', 'machine-label.config.json');
  const configPath = path.resolve(requested);
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const configDir = path.dirname(configPath);
  const projectRoot = path.resolve(configDir, config.projectRoot || '..');
  const baselinePath = path.resolve(configDir, config.baselinePath || 'machine-label-baseline.json');
  return { config, projectRoot, baselinePath };
}

/* ── source helpers ─────────────────────────────────────────────────────────────────────────── */

function lineStartsOf(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) if (text[i] === '\n') starts.push(i + 1);
  return starts;
}

function lineOfOffset(starts, offset) {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (starts[mid] <= offset) low = mid; else high = mid - 1;
  }
  return low + 1;
}

// The last identifier of the member-expression that ENDS at `end` (exclusive) in masked text — the
// "last property" R-1/R-2 talk about. `''` when the text there is not an identifier chain (a call
// result, a `)`), which is deliberately conservative: a missed shape is reported by nobody, a
// mis-parsed one would be a false failure.
const LEFT_TAIL_RE = /([A-Za-z_$][\w$]*(?:\s*(?:\.|\?\.)\s*[A-Za-z_$][\w$]*)*)\s*$/;
function leftTail(masked, end) {
  const before = masked.slice(Math.max(0, end - 400), end);
  const match = LEFT_TAIL_RE.exec(before);
  if (!match) return '';
  const parts = match[1].split(/\s*(?:\.|\?\.)\s*/);
  return parts[parts.length - 1];
}

// The first identifier of the member-expression that STARTS at `start`. A leading run of `(` is
// skipped so `a || (b.instanceId)` is read the same as `a || b.instanceId`.
const RIGHT_TAIL_RE = /^\s*(?:\(\s*)*([A-Za-z_$][\w$]*(?:\s*(?:\.|\?\.)\s*[A-Za-z_$][\w$]*)*)/;
function rightTail(masked, start) {
  const after = masked.slice(start, start + 400);
  const match = RIGHT_TAIL_RE.exec(after);
  if (!match) return '';
  const parts = match[1].split(/\s*(?:\.|\?\.)\s*/);
  return parts[parts.length - 1];
}

/* ── the rules ──────────────────────────────────────────────────────────────────────────────── */

/** `nameProp || idThing` / `nameProp ?? idThing`. Returns [{rule, offset}]. */
function findR1(masked) {
  const hits = [];
  const re = /(\|\||\?\?)(?!=)/g;
  let match;
  while ((match = re.exec(masked)) !== null) {
    const opIndex = match.index;
    if (!NAME_SET.has(leftTail(masked, opIndex))) continue;
    if (!ID_SET.has(rightTail(masked, opIndex + match[0].length))) continue;
    hits.push({ rule: 'R-1', offset: opIndex });
  }
  return hits;
}

/** `nameProp: hostname()` / `nameProp = hostname()` / `nameProp || hostname()`. */
function findR2(masked) {
  const hits = [];
  const re = /\bhostname\s*\(/g;
  let match;
  while ((match = re.exec(masked)) !== null) {
    const callIndex = match.index;
    const prefix = masked.slice(Math.max(0, callIndex - 400), callIndex);
    // `name || os.hostname()` — the fallback arm.
    const fallback = /(\|\||\?\?)\s*(?:[A-Za-z_$][\w$]*\.)*\s*$/.exec(prefix);
    if (fallback) {
      const opIndex = callIndex - prefix.length + fallback.index;
      if (NAME_SET.has(leftTail(masked, opIndex))) hits.push({ rule: 'R-2', offset: opIndex });
      continue;
    }
    // `name: os.hostname()` (object literal) and `.name = os.hostname()` / `name = os.hostname()`.
    const assignment = /(?:^|[^\w$])([A-Za-z_$][\w$]*)\s*(?::(?!=)|=(?!=))\s*(?:[A-Za-z_$][\w$]*\.)*\s*$/.exec(prefix);
    if (assignment && NAME_SET.has(assignment[1])) hits.push({ rule: 'R-2', offset: callIndex });
  }
  return hits;
}

/** An id interpolated into owner-facing text (template literal or string concatenation). */
function findR3(stripped) {
  const hits = [];
  // A template literal whose `${...}` mentions an id. The masked pass cannot see this (it blanks the
  // template's raw text AND its delimiters), so R-3 reads the COMMENT-stripped pass instead: a
  // commented-out example still stays silent, a live one does not.
  const template = /`[^`]*\$\{[^}]*\b(instanceId|machineInstanceId|machineId|machine_id)\b/g;
  let match;
  while ((match = template.exec(stripped)) !== null) hits.push({ rule: 'R-3', offset: match.index });
  // `'on ' + x.instanceId` and `x.instanceId + ' seen'`.
  const concatRight = /(['"])(?:\\.|(?!\1)[^\\\n])*\1\s*\+\s*(?:[A-Za-z_$][\w$]*\s*(?:\.|\?\.)\s*)*(instanceId|machineInstanceId|machineId|machine_id)\b/g;
  while ((match = concatRight.exec(stripped)) !== null) hits.push({ rule: 'R-3', offset: match.index });
  const concatLeft = /\b(instanceId|machineInstanceId|machineId|machine_id)\b(?:[^\S\n]*(?:\.|\?\.)[^\S\n]*[A-Za-z_$][\w$]*)*[^\S\n]*\+[^\S\n]*(['"])(?:\\.|(?!\2)[^\\\n])*\2/g;
  while ((match = concatLeft.exec(stripped)) !== null) hits.push({ rule: 'R-3', offset: match.index });
  return hits;
}

/**
 * Every violation in ONE source text.
 *
 * @param {string} source      the raw (unmasked) source, or the A4 virtual text of a split entry
 * @param {{rel: string, config: object}} ctx
 * @returns {Array<{rule: string, line: number, text: string}>}
 */
function findViolations(source, { rel, config }) {
  if (matchesAny(rel, config.helpers)) return [];
  const lines = source.split('\n');
  const starts = lineStartsOf(source);
  const masked = maskNonCode(source);
  const found = [...findR1(masked), ...findR2(masked)];
  if (matchesAny(rel, config.ownerText)) found.push(...findR3(stripComments(source)));
  const out = [];
  const seen = new Set();
  for (const hit of found.sort((a, b) => a.offset - b.offset)) {
    const line = lineOfOffset(starts, hit.offset);
    const raw = lines[line - 1] || '';
    if (EXEMPT_LINE_RE.test(raw)) continue; // the line exemption, read from the RAW line
    const key = `${hit.rule}:${line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ rule: hit.rule, line, offset: hit.offset, text: raw.trim().slice(0, 200) });
  }
  return out;
}

/* ── the tree ───────────────────────────────────────────────────────────────────────────────── */

function collectFiles(projectRoot, roots, excludes) {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(projectRoot, full).split(path.sep).join('/');
      if (isExcluded(rel, excludes)) continue;
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.js')) out.push(rel);
    }
  };
  for (const root of Array.isArray(roots) && roots.length ? roots : ['.']) {
    const clean = String(root).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
    const full = path.join(projectRoot, clean);
    if (fs.existsSync(full) && fs.statSync(full).isDirectory()) walk(full);
    else if (fs.existsSync(full) && fs.statSync(full).isFile()) out.push(clean);
  }
  return out;
}

/**
 * Scan the configured roots. A4 split entries are read as their virtual text (so a hit keeps its
 * logical `file:line`; `node tools/split-section.js where` maps it to the section), and a link
 * section is skipped so nothing is counted twice.
 *
 * @returns {{files: Map<string, Array<{rule: string, line: number, text: string}>>, unreadable: string[]}}
 */
function scanTree({ config, projectRoot }) {
  const files = new Map();
  const unreadable = [];
  const rels = collectFiles(projectRoot, config.roots, config.exclude);
  for (const rel of rels) {
    const abs = path.join(projectRoot, rel);
    let source;
    try {
      if (isLinkSectionFile(abs)) continue;
      source = readLintSource(abs);
      if (!source) continue;
    } catch (error) {
      unreadable.push(`${rel}: ${error.message}`);
      continue;
    }
    const violations = findViolations(source, { rel, config });
    if (violations.length) files.set(rel, violations);
  }
  return { files, unreadable };
}

/* ── baseline + check ───────────────────────────────────────────────────────────────────────── */

function readBaseline(file) {
  if (!fs.existsSync(file)) return { version: 1, files: {} };
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (parsed?.version !== 1 || typeof parsed.files !== 'object' || parsed.files === null || Array.isArray(parsed.files)) {
    throw new Error(`invalid machine-label baseline: ${file}`);
  }
  return parsed;
}

function countsOf(files) {
  const counts = {};
  for (const [rel, violations] of files) counts[rel] = violations.length;
  return counts;
}

function check({ counts, files, baseline }) {
  const failures = [];
  const stale = [];
  const ceilings = baseline.files;
  for (const rel of Object.keys(counts).sort()) {
    const count = counts[rel];
    const ceiling = ceilings[rel];
    const where = (files.get(rel) || []).map((v) => `${v.rule}@${v.line}`).join(', ');
    if (ceiling === undefined) {
      failures.push(`${rel}: ${count} machine-label violation(s) and the file is not in the baseline (${where})`);
    } else if (count > Number(ceiling)) {
      failures.push(`${rel}: ${count} machine-label violation(s) exceeds baseline ceiling ${ceiling} (delta +${count - Number(ceiling)}) — ${where}`);
    } else if (count < Number(ceiling)) {
      stale.push(`${rel} ${ceiling}→${count}`);
    }
  }
  for (const rel of Object.keys(ceilings).sort()) {
    if (!Object.prototype.hasOwnProperty.call(counts, rel)) stale.push(`${rel} ${ceilings[rel]}→0`);
  }
  return { failures, stale };
}

function writeBaseline({ counts, files, baseline, baselinePath, allowGrow }) {
  const growth = [];
  const next = {};
  for (const rel of Object.keys(counts).sort()) {
    next[rel] = counts[rel];
    const existing = baseline.files[rel];
    if (existing === undefined) {
      growth.push(`${rel}: new file with ${counts[rel]} violation(s) (${(files.get(rel) || []).map((v) => `${v.rule}@${v.line}`).join(', ')})`);
    } else if (counts[rel] > Number(existing)) {
      growth.push(`${rel}: grew ${existing} -> ${counts[rel]}`);
    }
  }
  if (growth.length && !allowGrow && fs.existsSync(baselinePath)) {
    throw new Error(`baseline write aborted (baseline unchanged); counts may not rise, pass --allow-grow only for the first bootstrap or an owner-approved regeneration:\n  - ${growth.join('\n  - ')}`);
  }
  fs.mkdirSync(path.dirname(baselinePath), { recursive: true });
  fs.writeFileSync(baselinePath, `${JSON.stringify({ version: 1, files: next }, null, 2)}\n`);
  return next;
}

function report({ counts, files, baseline }) {
  const rows = Object.keys(counts).sort((a, b) => counts[b] - counts[a] || (a < b ? -1 : 1));
  const total = rows.reduce((sum, rel) => sum + counts[rel], 0);
  process.stdout.write(`${TAG} inventory: ${total} violation(s) across ${rows.length} file(s) (${rows.filter((rel) => !Object.prototype.hasOwnProperty.call(baseline.files, rel)).length} not baselined)\n`);
  for (const rel of rows) {
    const ceiling = Object.prototype.hasOwnProperty.call(baseline.files, rel) ? baseline.files[rel] : '-';
    process.stdout.write(`  ${String(counts[rel]).padStart(4)}  ${rel}  (baseline ${ceiling})\n`);
    for (const v of files.get(rel) || []) process.stdout.write(`          ${v.rule}  ${rel}:${v.line}  ${v.text}\n`);
  }
}

/* ── CLI ────────────────────────────────────────────────────────────────────────────────────── */

function main() {
  const args = process.argv.slice(2);
  const ctx = loadConfig(args);
  const { files, unreadable } = scanTree(ctx);
  for (const line of unreadable) process.stderr.write(`${TAG} warning: skipped unreadable file ${line}\n`);
  const counts = countsOf(files);
  const baseline = readBaseline(ctx.baselinePath);

  if (args.includes('--json')) {
    process.stdout.write(`${JSON.stringify({ counts, violations: Object.fromEntries(files) }, null, 2)}\n`);
    return;
  }
  if (args.includes('--write-baseline')) {
    const next = writeBaseline({ counts, files, baseline, baselinePath: ctx.baselinePath, allowGrow: args.includes('--allow-grow') });
    process.stdout.write(`${TAG} wrote ${Object.keys(next).length} entries (${Object.values(next).reduce((a, b) => a + b, 0)} violations) to ${path.relative(process.cwd(), ctx.baselinePath)}\n`);
    return;
  }
  if (args.includes('--report')) {
    report({ counts, files, baseline });
    return;
  }

  const { failures, stale } = check({ counts, files, baseline });
  for (const line of stale) process.stdout.write(`${TAG} baseline can be lowered: ${line}\n`);
  if (failures.length) {
    process.stderr.write(`${TAG} failed\n`);
    for (const line of failures) process.stderr.write(`  - ${line}\n`);
    process.stderr.write('A machine label is a NAME for a person: use lib/machine-owner-label.js (`machineOwnerName` / `ownerNameOf`) or public/js/core/machine-owner-label.js (`CTMMachineLabel.nameOf`), never `name || id`. Keep ids in machine-readable fields. If this line must carry an id, add `/* machine-id-ok: <reason> */`. The baseline only goes down; never raise it to fit.\n');
    process.exitCode = 1;
    return;
  }
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  process.stdout.write(`${TAG} ok (${total} baselined violation(s) across ${Object.keys(counts).length} file(s))\n`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${TAG} error: ${error.message}\n`);
    process.exitCode = 2;
  }
}

module.exports = {
  NAME_TOKENS,
  ID_TOKENS,
  R3_TOKENS,
  EXEMPT_LINE_RE,
  findViolations,
  findR1,
  findR2,
  findR3,
  scanTree,
  collectFiles,
  isExcluded,
  matchesGlob,
  readBaseline,
  countsOf,
  check,
  writeBaseline,
  loadConfig,
};
