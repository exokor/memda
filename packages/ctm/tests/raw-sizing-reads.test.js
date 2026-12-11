'use strict';

// The raw sizing-read ratchet. Every availableParallelism( / totalmem( call outside
// packages/shared/memory-profile.js must be listed in lint/raw-sizing-reads.allowlist.json with a one-line
// reason. The scan is over comment/string-MASKED source (tools/lib/lint-mask maskNonCode), not a raw line
// grep, so a mention inside a comment or a string is not a site.
//
// The scan roots and the allowlist keys come from the tree's own layout resolver, never a literal
// directory name: the two trees spell the project directories differently (`packages/ctm`,
// `packages/agent`, `packages/shared` in the export), so a literal would name nothing in one of them
// (tools/layout-literal-lint.js, tools/repo-root-join-lint.js). An allowlist row is {project, file} with `file` relative to
// the project's directory -- the same two strings in both trees.
//
// @test-inputs: ../../../tools/lib/lint-mask.js ../../../tools/lib-repo-layout.js ../lint/raw-sizing-reads.allowlist.json

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { maskNonCode } = require('../../../tools/lib/lint-mask');
// The project IDS are stable across the export; their DIRECTORY names are not.
const { projectDirs, NAME_TO_PROJECT, projectOf } = require('../../../tools/lib-repo-layout');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const DIRS = projectDirs(REPO_ROOT);
const CTM = 'ctm';
const AGENT = NAME_TO_PROJECT.get('memda');
const SHARED = NAME_TO_PROJECT.get('shared');

// The ONE module allowed to read totalmem/availableParallelism for sizing, as {project, file}.
const EXEMPT_PROJECT = SHARED;
const EXEMPT_FILE = 'memory-profile.js';

// Each scan root is a (project, subdirectory) pair; the absolute directory is joined from the layout
// at run time, so nothing here spells a project directory.
const SCAN_SUBDIRS = [
  { project: CTM, sub: 'lib' },
  { project: CTM, sub: 'server' },
  { project: CTM, sub: 'workers' },
  { project: CTM, sub: 'db' },
  { project: AGENT, sub: 'lib' },
  { project: AGENT, sub: 'workers' },
  { project: AGENT, sub: 'llm' },
  { project: SHARED, sub: '' },
];
const SCAN_EXT = new Set(['.js', '.cjs', '.mjs']);
const PATTERN = /\b(availableParallelism|totalmem)\s*\(/g;
const ALLOWLIST_PATH = path.join(__dirname, '..', 'lint', 'raw-sizing-reads.allowlist.json');

/** The absolute directory of a project (the layout owns the spelling). */
function projectDir(project) {
  return path.join(REPO_ROOT, DIRS[project]);
}

/** A scanned file as the rename-stable {project, file} pair (`file` relative to its project). */
function identityOf(absolute) {
  const relative = path.relative(REPO_ROOT, absolute).split(path.sep).join('/');
  const project = projectOf(relative, REPO_ROOT);
  const dir = DIRS[project];
  const file = dir ? path.relative(path.join(REPO_ROOT, dir), absolute).split(path.sep).join('/') : relative;
  return { project, file };
}

function isTestPath(relative) {
  if (/(^|\/)(tests?|tests-integration|tests-e2e|tests-slow)\//.test(relative)) return true;
  return /\.test\.[cm]?js$/.test(relative);
}

function walkFiles(directory, out) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile() && SCAN_EXT.has(path.extname(entry.name))) out.push(full);
  }
}

/** Every scanned file: the project subdirectories, plus the agent project's top-level app files. */
function scannedFiles() {
  const files = [];
  for (const { project, sub } of SCAN_SUBDIRS) walkFiles(path.join(projectDir(project), sub), files);
  // The agent project's top-level *.js (its subdirectories are covered by SCAN_SUBDIRS).
  for (const entry of fs.readdirSync(projectDir(AGENT), { withFileTypes: true })) {
    if (entry.isFile() && SCAN_EXT.has(path.extname(entry.name))) files.push(path.join(projectDir(AGENT), entry.name));
  }
  return files;
}

/** Sites of a masked source, in source order: { symbol, line } (1-based). */
function scanSource(source) {
  const masked = maskNonCode(source);
  const sites = [];
  PATTERN.lastIndex = 0;
  let match;
  while ((match = PATTERN.exec(masked)) !== null) {
    sites.push({ symbol: match[1], line: masked.slice(0, match.index).split('\n').length });
  }
  return sites;
}

/** Every site as {project, file, symbol, ordinal, line}; ordinal counts per (project, file, symbol). */
function collectSites({ excludeExempt = true } = {}) {
  const sites = [];
  for (const absolute of scannedFiles()) {
    const relative = path.relative(REPO_ROOT, absolute).split(path.sep).join('/');
    if (isTestPath(relative)) continue;
    const { project, file } = identityOf(absolute);
    if (excludeExempt && project === EXEMPT_PROJECT && file === EXEMPT_FILE) continue;
    const counters = new Map();
    for (const site of scanSource(fs.readFileSync(absolute, 'utf8'))) {
      const ordinal = (counters.get(site.symbol) || 0) + 1;
      counters.set(site.symbol, ordinal);
      sites.push({ project, file, symbol: site.symbol, ordinal, line: site.line });
    }
  }
  return sites;
}

function siteKey(site) {
  return `${site.project}\u0000${site.file}\u0000${site.symbol}\u0000${site.ordinal}`;
}

function loadAllowlist() {
  const raw = JSON.parse(fs.readFileSync(ALLOWLIST_PATH, 'utf8'));
  const entries = Array.isArray(raw.entries) ? raw.entries : [];
  // The export rewrites directory spellings inside this JSON (the agent row's project becomes
  // 'packages/agent'), so map a row's project through the layout's name table back to the project id.
  return entries.map((row) => ({ ...row, project: NAME_TO_PROJECT.get(row.project) || row.project }));
}

test('every raw sizing read outside packages/shared/memory-profile.js is allowlisted', () => {
  const allowlisted = new Set(loadAllowlist().map(siteKey));
  const unexpected = collectSites().filter((site) => !allowlisted.has(siteKey(site)));
  assert.deepEqual(
    unexpected.map((site) => `${site.project}/${site.file}:${site.line} ${site.symbol}`),
    [],
    'new raw availableParallelism(/totalmem( call(s) — route sizing through packages/shared/memory-profile.js, or add an allowlist row with a reason',
  );
});

test('the allowlist has no stale rows (it only shrinks)', () => {
  const present = new Set(collectSites().map(siteKey));
  const stale = loadAllowlist()
    .filter((row) => !present.has(siteKey(row)))
    .map((row) => `${row.project}/${row.file}:${row.line} ${row.symbol}#${row.ordinal}`);
  assert.deepEqual(stale, [], 'allowlist row(s) with no matching call — remove them so the list ratchets down');
});

test('the scan masks comments and strings (it is not a raw line grep)', () => {
  const source = [
    'const a = os.totalmem();',
    '// os.totalmem() in a comment',
    "const b = 'os.totalmem(';",
    'const c = `os.totalmem(`;',
    'const re = /totalmem\\(/;',
    '/* os.availableParallelism() */',
    'const d = os.availableParallelism();',
  ].join('\n');
  const sites = scanSource(source);
  assert.deepEqual(sites.map((site) => site.symbol), ['totalmem', 'availableParallelism']);
  assert.deepEqual(sites.map((site) => site.line), [1, 7]);
});

test('packages/shared/memory-profile.js is the exempt owner and does carry sizing reads', () => {
  const exemptAbsolute = path.join(projectDir(EXEMPT_PROJECT), EXEMPT_FILE);
  assert.ok(fs.existsSync(exemptAbsolute), 'the exempt module exists');
  const ownSites = scanSource(fs.readFileSync(exemptAbsolute, 'utf8'));
  assert.ok(ownSites.length >= 1, 'the exempt module reads totalmem/availableParallelism');
  const reported = collectSites().filter((site) => site.project === EXEMPT_PROJECT && site.file === EXEMPT_FILE);
  assert.deepEqual(reported.map(siteKey), [], 'the exempt module is excluded from the ratchet report');
});

test('the allowlist entries all carry a reason', () => {
  for (const row of loadAllowlist()) {
    assert.equal(typeof row.reason, 'string');
    assert.ok(row.reason.trim().length > 0, `${row.project}/${row.file} ${row.symbol}#${row.ordinal} has a reason`);
  }
});
