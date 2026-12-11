#!/usr/bin/env node
'use strict';

// Render-lane isolation lint.
// Same CLI shape / baseline conventions as tools/test-hygiene-lint.js, but scans the
// Playwright render specs (tests/rendering/**/*.spec.js) which test-hygiene whitelists.
//
//   isolation-installed -- exactly one top-level `installRenderIsolation(test)`
//                              call, no `installSessionCleanup(` call, and the install
//                              precedes the first test.describe/beforeAll/beforeEach/
//                              use/test( registration. Playwright runs hooks in
//                              registration order, so the fresh per-file server must
//                              be started first.
//                              "Top level" is approximated as brace depth 0 on the
//                              comment/string-masked source: an install inside a
//                              function or describe callback body is depth > 0.
//   relative-artifact   -- artifacts written to cwd-relative `test-results/...`
//                              or to a hardcoded /tmp path; write them via
//                              test.info().outputPath(...) instead.
//
// Baseline direction is DOWN, never up.
//
// Usage:
//   node tools/render-spec-lint.js --config <path> [--init-baseline|--update-baseline|--report]

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { maskNonCode, stripComments } = require('./lib/lint-mask');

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
      if (clean[index + 2] === '/') { pattern += '(?:.*/)?'; index += 2; }
      else { pattern += '.*'; index += 1; }
    } else if (char === '*') pattern += '[^/]*';
    else if (char === '?') pattern += '[^/]';
    else pattern += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${pattern}$`);
}

function matchesAny(rel, patterns) {
  return (patterns || []).some((p) => globRegex(String(p).replace(/^\.\//, '')).test(rel));
}

function lineOf(source, index) {
  return source.slice(0, index).split('\n').length;
}

function lineText(source, line) {
  return (source.split('\n')[line - 1] || '').trim();
}

function walkSpecs(dir, files = []) {
  if (!fs.existsSync(dir)) return files;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkSpecs(full, files);
    else if (entry.isFile() && entry.name.endsWith('.spec.js')) files.push(full);
  }
  return files;
}

function braceDepthAt(masked, index) {
  let depth = 0;
  for (let i = 0; i < index; i += 1) {
    if (masked[i] === '{') depth += 1;
    else if (masked[i] === '}') depth -= 1;
  }
  return depth;
}

const INSTALL_RE = /\binstallRenderIsolation\s*\(\s*test\s*\)/g;
const REGISTRATION_RES = [
  ['test.describe(', /\btest\.describe(?:\.\w+)*\s*\(/],
  ['test.beforeAll(', /\btest\.beforeAll\s*\(/],
  ['test.beforeEach(', /\btest\.beforeEach\s*\(/],
  ['test.use(', /\btest\.use\s*\(/],
  ['test(', /(?<![\w.$])test\s*\(/],
];

function checkR1(ctx) {
  const { masked } = ctx;
  const violations = [];
  if (/\binstallSessionCleanup\s*\(/.test(masked)) {
    const m = /\binstallSessionCleanup\s*\(/.exec(masked);
    violations.push({ line: lineOf(masked, m.index), reason: 'installSessionCleanup( is replaced by installRenderIsolation(test) (fresh server per spec file)' });
  }
  const installs = [];
  let match;
  INSTALL_RE.lastIndex = 0;
  while ((match = INSTALL_RE.exec(masked)) !== null) installs.push(match.index);
  if (installs.length === 0) {
    violations.push({ line: 1, reason: 'missing top-level installRenderIsolation(test) call' });
    return violations;
  }
  if (installs.length > 1) {
    violations.push({ line: lineOf(masked, installs[1]), reason: `installRenderIsolation(test) called ${installs.length} times; exactly one is allowed` });
  }
  const at = installs[0];
  const line = lineOf(masked, at);
  if (braceDepthAt(masked, at) !== 0) {
    violations.push({ line, reason: 'installRenderIsolation(test) must be at top level (brace depth 0), not inside a function/describe body' });
  }
  for (const [name, re] of REGISTRATION_RES) {
    const m = re.exec(masked);
    if (m && m.index < at) {
      violations.push({ line, reason: `installRenderIsolation(test) must precede ${name} (hooks run in registration order; the fresh server must come first -- design section 11 risk 2)` });
      break;
    }
  }
  return violations;
}

const R2_REASON = 'write artifacts via test.info().outputPath(...) (fixture inputs: mkdtempSync(os.tmpdir()))';
const R2_WRITE_RE = /\b(?:fs\.(?:writeFileSync|writeFile|mkdirSync|appendFileSync|copyFileSync)|screenshot)\s*\(/g;

function splitTopLevelArgs(text, openIndex) {
  let depth = 0;
  let start = openIndex + 1;
  const args = [];
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1;
      if (depth === 0) { args.push(text.slice(start, i)); return args; }
    } else if (ch === ',' && depth === 1) { args.push(text.slice(start, i)); start = i + 1; }
  }
  return args;
}

function checkR2(ctx) {
  const { masked, stripped } = ctx;
  const violations = [];
  const seen = new Set();
  const add = (index) => {
    const line = lineOf(stripped, index);
    if (seen.has(line)) return;
    seen.add(line);
    violations.push({ line, reason: R2_REASON });
  };
  let match;
  const literal = /(['"`])test-results[\\/]/g;
  while ((match = literal.exec(stripped)) !== null) {
    if (masked[match.index] === ' ') add(match.index);
  }
  const join = /\bpath\.join\s*\(\s*(['"`])test-results\1/g;
  while ((match = join.exec(stripped)) !== null) add(match.index);
  R2_WRITE_RE.lastIndex = 0;
  while ((match = R2_WRITE_RE.exec(masked)) !== null) {
    const open = match.index + match[0].length - 1;
    const args = splitTopLevelArgs(stripped, open);
    const first = (args[0] || '').trim();
    const candidates = [first];
    const objPath = /\bpath\s*:\s*([^,}]*)/.exec(args.join(','));
    if (objPath) candidates.push(objPath[1].trim());
    if (candidates.some((c) => /^(['"`])(?:\/private)?\/tmp\//.test(c))) add(match.index);
  }
  return violations;
}

const RULE_CHECKERS = { 'R-1': checkR1, 'R-2': checkR2 };

function loadConfig(args) {
  const requested = option(args, '--config');
  if (!requested) throw new Error('usage: render-spec-lint.js --config <path> [--update-baseline|--init-baseline|--report]');
  const configPath = path.resolve(requested);
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const configDir = path.dirname(configPath);
  const projectRoot = path.resolve(configDir, '..');
  const baselinePath = path.resolve(configDir, config.baselinePath || 'render-spec-baseline.json');
  const roots = config.roots && config.roots.length ? config.roots : ['tests/rendering'];
  const rules = config.rules && config.rules.length ? config.rules : Object.keys(RULE_CHECKERS);
  return { config, projectRoot, baselinePath, roots, rules, exclude: config.exclude || [] };
}

function scanProject({ projectRoot, roots, rules, exclude }) {
  const byRule = {};
  for (const rule of rules) byRule[rule] = [];
  for (const rootRel of roots) {
    for (const abs of walkSpecs(path.join(projectRoot, rootRel))) {
      const rel = path.relative(projectRoot, abs).split(path.sep).join('/');
      if (matchesAny(rel, exclude)) continue;
      const source = fs.readFileSync(abs, 'utf8');
      const ctx = { source, masked: maskNonCode(source), stripped: stripComments(source), rel };
      for (const rule of rules) {
        const checker = RULE_CHECKERS[rule];
        if (!checker) continue;
        for (const v of checker(ctx)) {
          byRule[rule].push({ file: rel, line: v.line, reason: v.reason, text: lineText(source, v.line) });
        }
      }
    }
  }
  for (const rule of Object.keys(byRule)) {
    byRule[rule].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  }
  return byRule;
}

// Baseline keys are `<file>#<10 hex of sha1(trimmed line text)>` (see test-hygiene-lint.js).
function keyOf(v) {
  const digest = crypto.createHash('sha1').update(String(v.text || '')).digest('hex').slice(0, 10);
  return `${v.file}#${digest}`;
}

function readBaseline(file) {
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

// Returns { newViolations, removable } for a scan against a baseline.
function compareToBaseline(byRule, baseline, rules) {
  const newViolations = [];
  const removable = [];
  for (const rule of rules) {
    const baselineSet = new Set((baseline || {})[rule] || []);
    const present = new Set();
    for (const v of byRule[rule]) {
      const key = keyOf(v);
      present.add(key);
      if (!baselineSet.has(key)) newViolations.push({ rule, ...v });
    }
    for (const key of baselineSet) if (!present.has(key)) removable.push({ rule, key });
  }
  return { newViolations, removable };
}

function main() {
  const args = process.argv.slice(2);
  const modes = ['--update-baseline', '--init-baseline', '--report'].filter((m) => args.includes(m));
  if (modes.length > 1) throw new Error(`only one mode may be used at a time: ${modes.join(', ')}`);
  const context = loadConfig(args);
  const { projectRoot, baselinePath, rules } = context;
  const byRule = scanProject(context);

  if (args.includes('--report')) {
    console.log('[render-spec] per-rule violation counts:');
    for (const rule of rules) console.log(`  ${rule}: ${byRule[rule].length}`);
    return;
  }
  if (args.includes('--init-baseline')) {
    if (fs.existsSync(baselinePath)) {
      throw new Error(`--init-baseline refuses to overwrite an existing baseline: ${path.relative(projectRoot, baselinePath)}`);
    }
    const baseline = {};
    for (const rule of rules) baseline[rule] = [...new Set(byRule[rule].map(keyOf))];
    writeJson(baselinePath, baseline);
    const total = Object.values(baseline).reduce((a, arr) => a + arr.length, 0);
    console.log(`[render-spec] wrote initial baseline (${total} entries) ${path.relative(projectRoot, baselinePath)}`);
    return;
  }
  if (args.includes('--update-baseline')) {
    const existing = readBaseline(baselinePath) || {};
    const growth = [];
    const next = {};
    for (const rule of rules) {
      const existingKeys = new Set(existing[rule] || []);
      const nextKeys = [...new Set(byRule[rule].map(keyOf))];
      const added = nextKeys.filter((k) => !existingKeys.has(k));
      if (added.length) growth.push(`${rule}: would need to add ${added.join(', ')}; --update-baseline only removes entries`);
      next[rule] = nextKeys;
    }
    if (growth.length) throw new Error(`baseline update aborted; some entries would grow (baseline unchanged):\n  - ${growth.join('\n  - ')}`);
    writeJson(baselinePath, next);
    const total = Object.values(next).reduce((a, arr) => a + arr.length, 0);
    console.log(`[render-spec] baseline now ${total} entries: ${path.relative(projectRoot, baselinePath)}`);
    return;
  }

  const { newViolations, removable } = compareToBaseline(byRule, readBaseline(baselinePath) || {}, rules);
  for (const v of newViolations) console.error(`[render-spec] ${v.rule} ${v.file}:${v.line}: ${v.reason}`);
  if (removable.length) {
    console.log(`[render-spec] ${removable.length} baseline entr${removable.length === 1 ? 'y is' : 'ies are'} removable (run --update-baseline): ${removable.map((r) => r.key).join(', ')}`);
  }
  if (newViolations.length) { process.exitCode = 1; return; }
  const total = Object.values(byRule).reduce((a, arr) => a + arr.length, 0);
  console.log(`[render-spec] ok (${total} baselined violation(s), 0 new)`);
}

if (require.main === module) {
  try { main(); } catch (err) { console.error(`[render-spec] ${err.message}`); process.exitCode = 1; }
}

module.exports = { scanProject, compareToBaseline, keyOf, checkR1, checkR2, loadConfig };
