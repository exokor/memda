#!/usr/bin/env node
'use strict';

// Browser-open ratchet lint.
// Cloned from the repo's ratchet-lint pattern (see tools/ddl-outside-runner-lint.js
// and tools/silent-catch-lint.js): a JSON config with a per-file count ceiling
// ("baseline"), --write-baseline / --ratchet / --report modes.
//
// WHAT IT COUNTS
// Call sites in memda's own .js source that can open a browser window/tab on
// this host: execFile(Sync)/spawn(Sync)/exec(Sync) invoking the `open` binary,
// `xdg-open`, and `osascript` invocations whose script argument contains
// `open location` (the AppleScript idiom for "open this URL in the default
// browser"). Any such call site is a place a headless coding run could
// surprise a user with a popped browser window with NO permission gate in
// front of it unless the caller is on the sanctioned/frozen list.
//
// Comments are stripped first (lib/lint-mask.stripComments) so a call site
// mentioned only in prose/documentation never counts.
//
// This is a ratchet, not a design review: it freezes today's known-legitimate
// sites at their current count and fails on NEW files or count increases.
// Removing a site (or moving it behind the permission gate) should be
// followed by `--ratchet` to lower the ceiling.

const fs = require('node:fs');
const { readLintSource } = require('../../../tools/lib/a4-virtual');
const path = require('node:path');
const { stripComments } = require('../../../tools/lib/lint-mask');

const SOURCE_EXTENSIONS = new Set(['.js', '.cjs', '.mjs']);
const DOC_REFERENCE = 'lint/browser-open-baseline.json and the browser-open lint header';

const BROWSER_OPEN_PATTERNS = [
  // execFile/execFileSync AND the promisify(execFile) convention used
  // throughout this codebase (`const execFileAsync = promisify(execFile)`,
  // then `execFileAsync('open', ...)`) — both are the same primitive.
  /execFile(?:Async|Sync)?\(\s*['"]open['"]/,
  /spawn(?:Sync)?\(\s*['"]open['"]/,
  /exec(?:Async|Sync)?\(\s*['"`]open /,
  /xdg-open/,
];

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

function matchesPath(rel, pattern) {
  const clean = String(pattern || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
  if (!clean) return false;
  if (/[*?]/.test(clean)) return globRegex(clean).test(rel);
  return rel === clean || rel.startsWith(`${clean}/`);
}

function walk(root, current = root, files = []) {
  for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(current, entry.name);
    if (entry.isDirectory()) walk(root, full, files);
    else if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name))) files.push(full);
  }
  return files;
}

function isContained(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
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
      const full = path.join(projectRoot, clean);
      if (!fs.existsSync(full)) continue;
      const canonical = fs.realpathSync(full);
      if (!isContained(canonicalRoot, canonical)) {
        throw new Error(`root escapes project root: ${clean}`);
      }
      const stat = fs.statSync(full);
      if (stat.isDirectory()) {
        for (const file of walk(projectRoot, full)) addFile(file);
      } else if (stat.isFile() && SOURCE_EXTENSIONS.has(path.extname(full))) {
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
        .filter((entry) => entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name)))
        .map((entry) => path.join(base, entry.name))
      : walk(projectRoot, base);
    for (const file of candidates) {
      const rel = path.relative(projectRoot, file).replace(/\\/g, '/');
      if (matchesPath(rel, clean)) addFile(file);
    }
  }
  return [...files.values()];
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

// osascript's "open location <url>" idiom does not appear via any of the
// BROWSER_OPEN_PATTERNS above (osascript itself is a legitimate non-browser
// automation tool) — a hit requires BOTH an `osascript` call and, within a
// bounded window after it, a script string containing `open location`.
const OSASCRIPT_WINDOW = 400;

function scanFileForBrowserOpens(source) {
  const stripped = stripComments(source);
  const starts = lineStarts(source);
  const lines = [];
  for (const pattern of BROWSER_OPEN_PATTERNS) {
    const re = new RegExp(pattern.source, `${pattern.flags}g`);
    let match;
    while ((match = re.exec(stripped))) {
      lines.push(lineNumber(starts, match.index));
    }
  }
  const osascriptRe = /osascript/g;
  let match;
  while ((match = osascriptRe.exec(stripped))) {
    const window = stripped.slice(match.index, match.index + OSASCRIPT_WINDOW);
    if (/open location/i.test(window)) {
      lines.push(lineNumber(starts, match.index));
    }
  }
  lines.sort((a, b) => a - b);
  return { count: lines.length, lines };
}

function loadConfig(args) {
  const requested = option(args, '--config');
  if (!requested) throw new Error('usage: browser-open-lint.js --config <path> [--write-baseline|--ratchet|--report]');
  const configPath = path.resolve(requested);
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const configDir = path.dirname(configPath);
  const rootOverride = process.env.BROWSER_OPEN_LINT_ROOT;
  const projectRoot = rootOverride
    ? path.resolve(rootOverride)
    : path.resolve(configDir, config.projectRoot || '..');
  const baselinePath = path.resolve(configDir, config.baselinePath || 'browser-open-baseline.json');
  return { config, configPath, projectRoot, baselinePath };
}

function scanProject({ config, projectRoot }) {
  const roots = Array.isArray(config.roots) && config.roots.length ? config.roots : ['.'];
  const excludes = Array.isArray(config.exclude) ? config.exclude : [];
  const results = {};
  for (const file of collectFiles(projectRoot, roots)) {
    const rel = path.relative(projectRoot, file).replace(/\\/g, '/');
    if (excludes.some((pattern) => matchesPath(rel, pattern))) continue;
    const scan = scanFileForBrowserOpens(readLintSource(file));
    if (scan.count > 0) results[rel] = scan;
  }
  return results;
}

function baselineFromScan(scan) {
  const files = {};
  for (const rel of Object.keys(scan).sort()) files[rel] = scan[rel].count;
  return { version: 1, files };
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function readBaseline(file) {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (parsed?.version !== 1 || !parsed.files || typeof parsed.files !== 'object') {
    throw new Error(`invalid browser-open baseline: ${file}`);
  }
  return parsed;
}

function violations(scan, baseline) {
  const failures = [];
  for (const [rel, entry] of Object.entries(scan)) {
    const count = entry.count;
    if (!(rel in baseline.files)) {
      failures.push(`${rel}: new browser-open call site(s) (count ${count}); lines ${entry.lines.join(', ')}; not frozen in the browser-open baseline -- see ${DOC_REFERENCE}`);
      continue;
    }
    const ceiling = Number(baseline.files[rel]) || 0;
    if (count > ceiling) {
      const violatingLines = entry.lines.slice(ceiling);
      failures.push(`${rel}: browser-open count ${count} exceeds ceiling ${ceiling} (delta +${count - ceiling}); lines ${violatingLines.join(', ')}; see ${DOC_REFERENCE}`);
    }
  }
  return failures;
}

function report(scan) {
  let total = 0;
  const rows = Object.entries(scan).map(([rel, entry]) => {
    total += entry.count;
    return { rel, count: entry.count, lines: entry.lines };
  });
  process.stdout.write('[browser-open-lint] inventory\n');
  process.stdout.write(`  total browser-open call sites: ${total}\n`);
  process.stdout.write(`  files with findings: ${rows.length}\n`);
  for (const row of rows.sort((a, b) => a.rel.localeCompare(b.rel))) {
    process.stdout.write(`    ${row.rel}: ${row.count} (lines ${row.lines.join(', ')})\n`);
  }
}

function main() {
  const args = process.argv.slice(2);
  const modes = ['--write-baseline', '--ratchet', '--report'].filter((mode) => args.includes(mode));
  if (modes.length > 1) {
    throw new Error(`only one mode may be used at a time: ${modes.join(', ')}`);
  }
  const context = loadConfig(args);
  const scan = scanProject(context);

  if (args.includes('--report')) {
    report(scan);
    return;
  }

  if (args.includes('--write-baseline')) {
    writeJson(context.baselinePath, baselineFromScan(scan));
    process.stdout.write(`[browser-open-lint] wrote baseline ${path.relative(context.projectRoot, context.baselinePath)}\n`);
    return;
  }

  const baseline = readBaseline(context.baselinePath);
  const failures = violations(scan, baseline);
  if (failures.length) {
    process.stderr.write(`[browser-open-lint] failed\n  - ${failures.join('\n  - ')}\n`);
    process.exitCode = 1;
    return;
  }

  for (const [rel, ceiling] of Object.entries(baseline.files)) {
    const count = scan[rel]?.count || 0;
    const allowed = Number(ceiling) || 0;
    if (count < allowed) {
      process.stdout.write(`[browser-open-lint] ${rel} below ceiling: ${count} < ${allowed} (re-freeze with --write-baseline to ratchet down)\n`);
    }
  }

  if (args.includes('--ratchet')) {
    writeJson(context.baselinePath, baselineFromScan(scan));
    process.stdout.write('[browser-open-lint] ratcheted baseline downward\n');
  } else {
    process.stdout.write(`[browser-open-lint] ok (${Object.keys(scan).length} files with findings)\n`);
  }
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`[browser-open-lint] ${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  scanFileForBrowserOpens,
  BROWSER_OPEN_PATTERNS,
};
