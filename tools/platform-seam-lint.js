#!/usr/bin/env node
'use strict';

// platform-seam-lint: the ratchet gate for native Windows support (the seam ratchet).
//
// WHAT IT COUNTS. For each of the 20 POSIX-only primitives and each of the four areas of
// that table (ctm = packages/ctm/, memda = packages/agent/, shared = packages/shared/, infra = tools/ packages/installer/
// packages/installer/ plugins/ tools/ tooling/ lib/ release/ parity/ ctm-relay/), the number of matching
// LINES outside the platform seam (packages/shared/platform/). Config: lint/platform-seam.config.json. File set
// and regexes are the same method -- `git grep -I -c -E <regex>` over tracked *.js/*.mjs/*.cjs with
// tests, docs, vendored code, node_modules, benchmarks, lint/ and public/ excluded -- so a cell
// can be re-derived here. A line match also counts a comment or a string that only mentions the
// pattern; the lint deliberately does NOT mask comments or strings, matching the
// "upper bound on sites" reading.
//
// WHAT IT ENFORCES. Per (pattern, area) the measured count may not exceed the ceiling recorded in
// lint/platform-seam.baseline.json, which also carries the per-file breakdown the failure message
// diffs against. Ceilings only move down: --write-baseline refuses (exit 2, nothing written) when any
// recorded ceiling would have to rise. Lowering a ceiling is the burn-down packages' job,
// in an isolated commit of the baseline alone.
//
// THE FIXTURE GUARD (failure mode "if a refactor renames an idiom so a regex stops matching, the
// count drops to zero silently"): lint/platform-seam-fixtures/patterns.txt carries one positive block
// per pattern, opened by a "# pattern N" header. When a block has no line matching its pattern the
// lint fails with exactly "pattern N matches nothing in its fixture".
//
// REDACTION. The per-file breakdown is the one place this lint writes a PATH into a file that
// ships to the open-source export (lint/ routes oss), and an OSS-routed file may not spell a private
// term -- tools/privacy/public-policy.js's header states the rule ("a public tree must never carry
// them"), and a counted path can carry one: a company-routed plugin directory is named after a term
// class. So every path goes through the ENGINE's own redactor before it is stored or printed --
// tools/privacy/scan.js's redactLocation over the terms tools/privacy/policy.js loads (the engine's ONE
// term source: the export routing registry plus the machine's local denylist) -- which rewrites a term
// to its neutral id, `«term:<id>»`, the same id a routing waiver keys on. The path stays
// attributable and the committed file stays term-free, which is what the commit gate's own
// `scan --staged --checks names,terms,pii,...` re-checks (it loads the same policy). A tree with no
// tools policy -- a fixture, or an exported destination, which carries the policy-less public part --
// has no term list to redact with, so every path is spelled as it is; when the tree HAS the policy
// and it cannot be loaded, that is said out loud on stderr rather than passed over (the gate, not
// this lint, is the fail-closed check on the bytes that land).
//
// EXEMPTIONS (the false-positive escape hatch). A pattern's regex is deliberately broad -- it counts
// a comment or a string that only mentions a primitive, matching the "upper bound on sites"
// reading -- so a line can match without calling the primitive (`'open'` as a status/state/event word,
// or a program with no seam module). A top-level `exemptions: [{ pattern, area, file, line_text,
// reason }]` array lets one such line be subtracted from its cell. An entry keyed on (pattern, area,
// file) plus the line's TRIMMED text exempts every matching line with that text, so an edit above it
// does not break it. Every entry needs a non-empty `reason`, and an entry that matches nothing is an
// error (exit 2), so a stale exemption cannot linger. ratchet() and refusedRaise() read the
// already-reduced cell, so they are unchanged. --report prints each cell's exempted count.
//
// READ-ONLY AND FAST: files are read once, patterns are plain JS regexes over the lines, no AST, no
// masking, no git grep per pattern. Measured wall-clock on this repo is printed by --report and
// reported by the receipt.
//
// Usage: node tools/platform-seam-lint.js --config lint/platform-seam.config.json
//                                      [--root <dir>] [--report] [--write-baseline]
// Exit codes: 0 clean, 1 a ceiling was exceeded or a fixture lost its positive, 2 bad invocation,
// config, or a --write-baseline that would raise a ceiling.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// ── small helpers (same shape as tools/file-size-lint.js / tools/layout-literal-lint.js) ─────────────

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

function parseArgs(argv) {
  const opts = { config: null, root: null, report: false, writeBaseline: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--config') opts.config = argv[++i];
    else if (arg === '--root') opts.root = argv[++i];
    else if (arg === '--report') opts.report = true;
    else if (arg === '--write-baseline') opts.writeBaseline = true;
    else throw new Error(`platform-seam-lint: unknown argument ${arg}`);
  }
  if (typeof opts.config !== 'string' || opts.config === '') {
    throw new Error('usage: platform-seam-lint.js --config <lint/platform-seam.config.json> [--root <dir>] [--report] [--write-baseline]');
  }
  if (opts.report && opts.writeBaseline) {
    throw new Error('platform-seam-lint: --report and --write-baseline are mutually exclusive');
  }
  return opts;
}

function loadConfig(configPath) {
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const patterns = Array.isArray(config.patterns) ? config.patterns : [];
  if (!patterns.length) throw new Error(`platform-seam-lint: ${configPath} declares no patterns`);
  const seen = new Set();
  for (const entry of patterns) {
    if (!Number.isInteger(entry.n) || typeof entry.regex !== 'string' || !entry.regex) {
      throw new Error(`platform-seam-lint: ${configPath} has a pattern without { n, regex }`);
    }
    if (seen.has(entry.n)) throw new Error(`platform-seam-lint: ${configPath} declares pattern ${entry.n} twice`);
    seen.add(entry.n);
    try {
      new RegExp(entry.regex); // eslint-disable-line no-new -- a config typo must fail here, not mid-scan
    } catch (error) {
      throw new Error(`platform-seam-lint: pattern ${entry.n} has an invalid regex: ${error.message}`);
    }
  }
  const areas = Array.isArray(config.areas) ? config.areas : [];
  if (!areas.length) throw new Error(`platform-seam-lint: ${configPath} declares no areas`);
  validateExemptions(config, configPath);
  return config;
}

// The exemption entries (see the EXEMPTIONS paragraph in the header). Shape and reason are checked
// here so a malformed entry is a config error (exit 2), never a silently ignored line.
function validateExemptions(config, configPath) {
  const exemptions = config.exemptions;
  if (exemptions === undefined) return;
  if (!Array.isArray(exemptions)) throw new Error(`platform-seam-lint: ${configPath} 'exemptions' must be an array`);
  const declared = new Set(config.patterns.map((pattern) => pattern.n));
  const seen = new Set();
  for (const entry of exemptions) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`platform-seam-lint: ${configPath} has a non-object exemption entry`);
    }
    if (!Number.isInteger(entry.pattern) || !declared.has(entry.pattern)) {
      throw new Error(`platform-seam-lint: exemption names pattern ${JSON.stringify(entry.pattern)}, which the config does not declare`);
    }
    if (typeof entry.area !== 'string' || !entry.area) throw new Error(`platform-seam-lint: exemption for pattern ${entry.pattern} has no area`);
    if (typeof entry.file !== 'string' || !entry.file) throw new Error(`platform-seam-lint: exemption ${entry.pattern}/${entry.area} has no file`);
    if (typeof entry.line_text !== 'string' || !entry.line_text) throw new Error(`platform-seam-lint: exemption ${entry.pattern}/${entry.area}/${entry.file} has no line_text`);
    if (typeof entry.reason !== 'string' || !entry.reason.trim()) throw new Error(`platform-seam-lint: exemption ${entry.pattern}/${entry.area}/${entry.file} has no reason`);
    const key = `${entry.pattern}\u0000${entry.area}\u0000${entry.file}\u0000${entry.line_text}`;
    if (seen.has(key)) throw new Error(`platform-seam-lint: duplicate exemption ${entry.pattern}/${entry.area}/${entry.file}`);
    seen.add(key);
  }
}

// ── the counted file set ─────────────────────────────────────────────────────────────────────────

const SKIP_DIRS = new Set(['.git', 'node_modules']);

function walkFiles(root) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // expected: an unreadable directory contributes no counted file
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(abs);
      } else if (entry.isFile()) {
        out.push(path.relative(root, abs).split(path.sep).join('/'));
      }
    }
  };
  walk(root);
  return out;
}

// Tracked files plus untracked, non-ignored ones (a new file is exactly what the ratchet must see),
// falling back to a filesystem walk when --root is not a git work tree (a test fixture tree).
function listFiles(root) {
  let listed = null;
  try {
    listed = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
      cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    listed = null; // expected: --root is a fixture tree, not a work tree
  }
  return (listed === null ? walkFiles(root) : listed.split('\0').filter(Boolean)).sort();
}

function hasSegment(rel, name) {
  return rel === name || rel.startsWith(`${name}/`) || rel.includes(`/${name}/`);
}

function areaOf(rel, areas) {
  for (const area of areas) {
    for (const root of area.roots || []) {
      const clean = String(root).replace(/\\/g, '/').replace(/\/$/, '');
      if (rel === clean || rel.startsWith(`${clean}/`)) return area.name;
    }
  }
  return null;
}

function isCounted(rel, config) {
  if (!(config.extensions || []).some((ext) => rel.endsWith(ext))) return false;
  if ((config.excludeDirs || []).some((dir) => hasSegment(rel, dir))) return false;
  if ((config.excludeFilePatterns || []).some((pattern) => matchesGlobPath(rel, pattern))) return false;
  const seam = String(config.seamDir || '').replace(/\\/g, '/').replace(/\/$/, '');
  if (seam && (rel === seam || rel.startsWith(`${seam}/`))) return false;
  return true;
}

// ── the scan ────────────────────────────────────────────────────────────────────────────────────

// The tools policy file, in the spelling tools/privacy/policy.js reads it as (ROUTING_REPO_PATH): its
// presence is what tells a tree that carries a policy from a fixture tree or an exported destination.
const POLICY_ROUTING_REL = 'tools/export/routing.json';

// `rel -> the path as this lint may write it` (see REDACTION in the header). The engine is
// required the optional way: tools/privacy/** routes oss, so it is present in an exported destination
// too, but a fixture tree copies this lint alone.
function pathRedactor(root) {
  let engine = null;
  try {
    engine = {
      policy: require('./privacy/policy.js'),
      scan: require('./privacy/scan.js'),
    };
  } catch (error) {
    // export: optional (the privacy engine routes oss, but a fixture tree copies this lint alone)
    if (error.code !== 'MODULE_NOT_FOUND') throw error; // RETHROW: an engine that is present and broken is a defect
    return (rel) => rel;
  }
  let policy;
  try {
    policy = engine.policy.loadPolicy({ toolsRoot: root, dest: 'oss' });
  } catch (error) {
    // expected: a tree with no tools policy at all (a fixture tree, or a destination reading the
    // policy-less public part) -- there is nothing to redact with, so the path stands as it is.
    if (fs.existsSync(path.join(root, POLICY_ROUTING_REL))) {
      console.error(`platform-seam-lint: warning: no privacy policy loaded (${error.code || error.name}); path names are written unredacted`);
    }
    return (rel) => rel;
  }
  return (rel) => engine.scan.redactLocation(policy, rel);
}

// One read per file, one regex test per (pattern, line) for the patterns that survive a whole-file
// pre-test. `counts[n][area] = { lines, files: { rel: n }, exempted }`. A path is stored as `redact`
// spells it. An exemption (see the EXEMPTIONS paragraph) subtracts its matching line(s) from `lines`
// and `files`, and marks itself matched so a stale entry can be reported.
function exemptionKey(pattern, area, file) {
  return `${pattern}\u0000${area}\u0000${file}`;
}

function scan({ root, config, redact }) {
  const rewrite = redact || pathRedactor(root);
  const patterns = config.patterns.map((entry) => ({ n: entry.n, name: entry.name, regex: entry.regex, re: new RegExp(entry.regex) }));
  const areas = config.areas.map((area) => area.name);
  const counts = new Map();
  for (const pattern of patterns) {
    const perArea = new Map();
    for (const area of areas) perArea.set(area, { lines: 0, files: {}, exempted: 0 });
    perArea.set('other', { lines: 0, files: {}, exempted: 0 });
    counts.set(pattern.n, perArea);
  }
  // (pattern, area, file) -> Map(trimmed line text -> the entry), plus the entries' matched flags.
  const exemptions = (config.exemptions || []).map((entry) => ({ ...entry, matched: false }));
  const byCell = new Map();
  for (const entry of exemptions) {
    const key = exemptionKey(entry.pattern, entry.area, entry.file);
    if (!byCell.has(key)) byCell.set(key, new Map());
    byCell.get(key).set(entry.line_text, entry);
  }
  let scanned = 0;
  for (const rel of listFiles(root)) {
    if (!isCounted(rel, config)) continue;
    const area = areaOf(rel, config.areas) || 'other';
    let text;
    try {
      text = fs.readFileSync(path.join(root, rel), 'utf8');
    } catch {
      continue; // expected: a listed file deleted between the walk and the read
    }
    scanned += 1;
    const key = rewrite(rel);
    let lines = null;
    for (const pattern of patterns) {
      if (!pattern.re.test(text)) continue;
      if (lines === null) lines = text.split('\n');
      const forCell = byCell.get(exemptionKey(pattern.n, area, rel));
      let hits = 0;
      let exempted = 0;
      for (const line of lines) {
        if (!pattern.re.test(line)) continue;
        hits += 1;
        const entry = forCell && forCell.get(line.trim());
        if (entry) {
          exempted += 1;
          entry.matched = true;
        }
      }
      if (!hits) continue;
      const bucket = counts.get(pattern.n).get(area);
      bucket.exempted += exempted;
      if (hits - exempted <= 0) continue;
      bucket.lines += hits - exempted;
      bucket.files[key] = (bucket.files[key] || 0) + (hits - exempted);
    }
  }
  const unmatchedExemptions = exemptions.filter((entry) => !entry.matched);
  return { counts, patterns, areas: [...areas, 'other'], scanned, unmatchedExemptions };
}

// ── fixtures ────────────────────────────────────────────────────────────────────────────────────

function parseFixtures(text) {
  const blocks = new Map();
  let current = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const header = /^#\s*pattern\s+(\d+)\s*$/.exec(line);
    if (header) {
      current = Number(header[1]);
      if (!blocks.has(current)) blocks.set(current, []);
      continue;
    }
    if (line === '' || line.startsWith('#')) continue;
    if (current === null) continue; // text before the first header is prose, not a positive
    blocks.get(current).push(line);
  }
  return blocks;
}

// The fixture guard, in the header's own words: one matching line per pattern, or the lint fails.
function fixtureFailures(fixturePath, patterns) {
  let text;
  try {
    text = fs.readFileSync(fixturePath, 'utf8');
  } catch {
    return patterns.map((pattern) => `pattern ${pattern.n} matches nothing in its fixture`);
  }
  const blocks = parseFixtures(text);
  const declared = new Set(patterns.map((pattern) => pattern.n));
  const failures = [];
  for (const pattern of patterns) {
    const lines = blocks.get(pattern.n) || [];
    if (!lines.some((line) => new RegExp(pattern.regex).test(line))) {
      failures.push(`pattern ${pattern.n} matches nothing in its fixture`);
    }
  }
  for (const n of blocks.keys()) {
    if (!declared.has(n)) failures.push(`fixture declares pattern ${n}, which the config does not`);
  }
  return failures;
}

// ── the ratchet ─────────────────────────────────────────────────────────────────────────────────

function loadBaseline(baselinePath) {
  try {
    return JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  } catch {
    return null; // expected: no baseline yet -- every measured site then fails
  }
}

function ceilingOf(baseline, n, area) {
  const entry = baseline && baseline.patterns && baseline.patterns[String(n)];
  const cell = entry && entry.areas && entry.areas[area];
  if (!cell) return null;
  return { ceiling: Number(cell.ceiling) || 0, files: cell.files || {} };
}

function ratchet({ scanResult, baseline }) {
  const failures = [];
  for (const pattern of scanResult.patterns) {
    for (const area of scanResult.areas) {
      if (area === 'other') continue;
      const measured = scanResult.counts.get(pattern.n).get(area);
      const recorded = ceilingOf(baseline, pattern.n, area);
      const ceiling = recorded ? recorded.ceiling : 0;
      if (measured.lines <= ceiling) continue;
      const risen = Object.keys(measured.files)
        .filter((rel) => (measured.files[rel] || 0) > ((recorded && recorded.files[rel]) || 0))
        .sort()
        .map((rel) => ({ file: rel, count: measured.files[rel], was: (recorded && recorded.files[rel]) || 0 }));
      failures.push({ n: pattern.n, name: pattern.name, area, ceiling, count: measured.lines, files: risen });
    }
  }
  return failures;
}

function printFailures(failures) {
  for (const failure of failures) {
    console.error(`platform-seam-lint: pattern ${failure.n} (${failure.name}) -- ${failure.area}: ${failure.count} site(s), ceiling ${failure.ceiling}`);
    for (const file of failure.files) console.error(`  ${file.file}: ${file.count} (baseline ${file.was})`);
  }
}

// ── modes ───────────────────────────────────────────────────────────────────────────────────────

function reportTable(scanResult, baseline, docCounts) {
  const anyCeiling = Boolean(baseline);
  console.log(`# pattern\tname\t${scanResult.areas.filter((area) => area !== 'other').join('\t')}\ttotal\tceiling-total\tpattern-total`);
  for (const pattern of scanResult.patterns) {
    const cells = [];
    let total = 0;
    let ceilingTotal = 0;
    let docTotal = 0;
    for (const area of scanResult.areas) {
      if (area === 'other') continue;
      const cell = scanResult.counts.get(pattern.n).get(area);
      const measured = cell.lines;
      const recorded = ceilingOf(baseline, pattern.n, area);
      total += measured;
      ceilingTotal += recorded ? recorded.ceiling : 0;
      docTotal += (docCounts && docCounts[String(pattern.n)] && docCounts[String(pattern.n)][area]) || 0;
      const shown = anyCeiling ? `${measured}/${recorded ? recorded.ceiling : 0}` : `${measured}`;
      cells.push(cell.exempted ? `${shown} (exempt ${cell.exempted})` : shown);
    }
    console.log(`${pattern.n}\t${pattern.name}\t${cells.join('\t')}\t${total}\t${ceilingTotal}\t${docTotal}`);
  }
}

function baselineDocument(scanResult, previous) {
  const patterns = {};
  for (const pattern of scanResult.patterns) {
    const areas = {};
    for (const area of scanResult.areas) {
      if (area === 'other') continue;
      const measured = scanResult.counts.get(pattern.n).get(area);
      const files = {};
      for (const rel of Object.keys(measured.files).sort()) files[rel] = measured.files[rel];
      areas[area] = { ceiling: measured.lines, files };
    }
    patterns[String(pattern.n)] = { name: pattern.name, areas };
  }
  const document = {
    version: 1,
    note: (previous && previous.note)
      || 'platform-seam-lint ceilings (the seam ratchet). Per pattern and area: the measured matching lines outside packages/shared/platform/ and the per-file breakdown. A path that carries a policy term is stored under that term\'s neutral id (tools/privacy/scan.js redactLocation), never the value, so this OSS-routed file spells no private term. Shrink only: --write-baseline refuses to raise a ceiling (rule: a lowering lands as an isolated commit of this file alone).',
    patterns,
  };
  return document;
}

function serializeBaseline(document) {
  return `${JSON.stringify(document, null, 2)}\n`;
}

// Ceilings only move down: every recorded ceiling that the measurement exceeds is a refusal, and the
// file is left byte-identical.
function refusedRaise(scanResult, baseline) {
  const refused = [];
  for (const pattern of scanResult.patterns) {
    for (const area of scanResult.areas) {
      if (area === 'other') continue;
      const recorded = ceilingOf(baseline, pattern.n, area);
      if (!recorded) continue; // a pattern/area the baseline never carried is a bootstrap, not a raise
      const measured = scanResult.counts.get(pattern.n).get(area).lines;
      if (measured > recorded.ceiling) {
        refused.push(`pattern ${pattern.n} (${pattern.name}) ${area}: measured ${measured} > recorded ceiling ${recorded.ceiling}`);
      }
    }
  }
  return refused;
}

function main(argv) {
  const opts = parseArgs(argv);
  const configPath = path.resolve(opts.config);
  const config = loadConfig(configPath);
  const configDir = path.dirname(configPath);
  const root = opts.root
    ? path.resolve(opts.root)
    : path.resolve(configDir, config.projectRoot || '..');
  const baselinePath = path.resolve(configDir, config.baselinePath || 'platform-seam.baseline.json');
  const fixturesPath = path.resolve(configDir, config.fixturesPath || path.join('platform-seam-fixtures', 'patterns.txt'));

  const fixtureErrors = fixtureFailures(fixturesPath, config.patterns);
  if (fixtureErrors.length) {
    for (const message of fixtureErrors) console.error(message);
    console.error(`platform-seam-lint: ${fixtureErrors.length} pattern(s) lost their positive fixture in ${fixturesPath}`);
    return 1;
  }

  const started = process.hrtime.bigint();
  const scanResult = scan({ root, config });
  const seconds = Number(process.hrtime.bigint() - started) / 1e9;
  const baseline = loadBaseline(baselinePath);
  const docCounts = (config.doc && config.doc.counts) || null;

  // The four areas must still describe the tree: a counted file with a matching line that belongs
  // to no area would silently escape every ceiling, so it is a config error, never a quiet pass.
  const outsideAreas = [];
  for (const pattern of scanResult.patterns) {
    const bucket = scanResult.counts.get(pattern.n).get('other');
    for (const rel of Object.keys(bucket.files)) outsideAreas.push(`pattern ${pattern.n}: ${rel} (${bucket.files[rel]} site(s))`);
  }
  if (outsideAreas.length) {
    for (const line of outsideAreas) console.error(`platform-seam-lint: site outside every configured area -- ${line}`);
    console.error(`platform-seam-lint: ${outsideAreas.length} site(s) under ${root} fall in no area of lint/platform-seam.config.json; add the directory to that file's areas`);
    return 2;
  }

  // An exemption that matched nothing describes a site the tree no longer has: a config error, never
  // a quiet pass, so a removal or a refactor cannot leave a dead exemption behind.
  if (scanResult.unmatchedExemptions.length) {
    for (const entry of scanResult.unmatchedExemptions) {
      console.error(`platform-seam-lint: stale exemption -- pattern ${entry.pattern} (${entry.area}) ${entry.file}: ${JSON.stringify(entry.line_text)} matches nothing`);
    }
    console.error(`platform-seam-lint: ${scanResult.unmatchedExemptions.length} exemption(s) match nothing; remove them from lint/platform-seam.config.json`);
    return 2;
  }

  if (opts.report) {
    reportTable(scanResult, baseline, docCounts);
    const totals = scanResult.patterns.reduce((sum, pattern) => sum + scanResult.areas
      .filter((area) => area !== 'other')
      .reduce((inner, area) => inner + scanResult.counts.get(pattern.n).get(area).lines, 0), 0);
    console.log(`platform-seam-lint: --report ${totals} site(s) across ${config.patterns.length} pattern(s) in ${scanResult.scanned} counted file(s) under ${root} in ${seconds.toFixed(2)}s`);
    return 0;
  }

  if (opts.writeBaseline) {
    const refused = refusedRaise(scanResult, baseline);
    if (refused.length) {
      for (const message of refused) console.error(`platform-seam-lint: refusing to raise a ceiling -- ${message}`);
      console.error(`platform-seam-lint: ${refused.length} ceiling(s) would rise; ${baselinePath} left untouched (ceilings only move down)`);
      return 2;
    }
    const document = baselineDocument(scanResult, baseline);
    fs.mkdirSync(path.dirname(baselinePath), { recursive: true });
    fs.writeFileSync(baselinePath, serializeBaseline(document));
    console.log(`platform-seam-lint: wrote ${Object.keys(document.patterns).length} pattern row(s) to ${baselinePath} in ${seconds.toFixed(2)}s`);
    return 0;
  }

  const failures = ratchet({ scanResult, baseline });
  const totals = scanResult.patterns.reduce((sum, pattern) => sum + scanResult.areas
    .filter((area) => area !== 'other')
    .reduce((inner, area) => inner + scanResult.counts.get(pattern.n).get(area).lines, 0), 0);
  if (!failures.length) {
    console.log(`ok: platform-seam-lint: ${totals} site(s) across ${config.patterns.length} pattern(s) in ${scanResult.scanned} counted file(s) under ${root}, all at or under their ceiling (${seconds.toFixed(2)}s)`);
    return 0;
  }
  printFailures(failures);
  console.error(`platform-seam-lint: ${failures.length} pattern/area ceiling(s) exceeded in ${scanResult.scanned} counted file(s); ${totals} site(s) total`);
  console.error('reach the primitive through packages/shared/platform/ instead of calling it raw, or lower nothing here -- ceilings only move down');
  return 1;
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error && error.message ? error.message : error);
    process.exitCode = 2;
  }
}

module.exports = {
  main,
  parseArgs,
  loadConfig,
  validateExemptions,
  listFiles,
  isCounted,
  areaOf,
  pathRedactor,
  scan,
  parseFixtures,
  fixtureFailures,
  ratchet,
  refusedRaise,
  baselineDocument,
  serializeBaseline,
  ceilingOf,
};
