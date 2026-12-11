'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const EXPECTED_STATUSES = new Set(['passed', 'failed', 'skipped', 'timedOut', 'interrupted']);

function fail(message) { throw new TypeError(message); }
function normalizePath(value, configRoot, testRoot) {
  if (typeof value !== 'string' || !value) fail('case file is required');
  const path = value.replace(/\\/g, '/');
  const root = String(configRoot || '').replace(/\\/g, '/').replace(/\/+$/g, '');
  const requested = testRoot === undefined ? root : String(testRoot).replace(/\\/g, '/').replace(/\/+$/g, '');
  if (!root.startsWith('/') || requested !== root) fail(`report root does not match test root: ${root}`);
  const relative = path.startsWith('/') ? (path.startsWith(`${root}/`) ? path.slice(root.length + 1) : null) : path;
  if (!relative || relative.startsWith('/') || relative.split('/').includes('..')) fail(`case file is outside test root: ${value}`);
  return relative;
}
function walkSuites(suites, specs = []) {
  if (!Array.isArray(suites)) fail('report suites must be an array');
  for (const suite of suites) {
    if (!suite || typeof suite !== 'object') fail('malformed suite');
    if (Array.isArray(suite.specs)) specs.push(...suite.specs);
    else if (suite.specs !== undefined) fail('malformed suite specs');
    walkSuites(suite.suites || [], specs);
  }
  return specs;
}
function globalErrors(report) {
  if (!report || typeof report !== 'object' || !Array.isArray(report.errors)) fail('malformed report errors');
  return report.errors.map(error => typeof error === 'string' ? error : (error && (error.message || error.value)) || 'global error');
}
function collect(report, { testRoot, strictGlobal = false } = {}) {
  const errors = globalErrors(report);
  if (strictGlobal && errors.length) fail(`global report errors: ${errors.join('; ')}`);
  if (!report.config || typeof report.config.rootDir !== 'string') fail('malformed report config rootDir');
  const rows = [];
  for (const spec of walkSuites(report.suites)) {
    if (!spec || typeof spec !== 'object'
      || typeof spec.id !== 'string' || !spec.id.trim()
      || typeof spec.title !== 'string'
      || !Number.isInteger(spec.line) || spec.line <= 0
      || !Number.isInteger(spec.column) || spec.column <= 0
      || !Array.isArray(spec.tests) || !spec.tests.length) fail('malformed spec');
    const file = normalizePath(spec.file, report.config.rootDir, testRoot);
    for (const item of spec.tests) {
      if (!item || item.projectName !== 'full' || item.projectId !== 'full') fail('report contains non-full project case');
      if (!EXPECTED_STATUSES.has(item.expectedStatus) || !Array.isArray(item.results)) fail('malformed test result');
      rows.push({
        id: `full:${spec.id}`,
        project: 'full',
        file,
        title: spec.title,
        line: spec.line,
        column: spec.column,
        expectedStatus: item.expectedStatus,
        results: item.results,
      });
    }
  }
  return { rows, errors };
}
function stableCase(row) { return { id: row.id, project: row.project, file: row.file, title: row.title, line: row.line, column: row.column, expectedStatus: row.expectedStatus }; }
function immutableCaseIdentity(row) {
  return { id: row.id, project: row.project, file: row.file, title: row.title, line: row.line, column: row.column };
}
function lexical(left, right) { return left < right ? -1 : left > right ? 1 : 0; }
function sortCases(cases) { return [...cases].sort((a, b) => lexical(a.file, b.file) || lexical(a.id, b.id)); }

function parseBrowserInventory(report, options = {}) {
  const { rows } = collect(report, { ...options, strictGlobal: true });
  const seen = new Set();
  const cases = [];
  for (const row of rows) {
    if (row.file === 'soak' || row.file.startsWith('soak/')) continue;
    if (seen.has(row.id)) fail(`duplicate case identity: ${row.id}`);
    seen.add(row.id); cases.push(stableCase(row));
  }
  if (!cases.length) fail('browser inventory is empty');
  return { testRoot: options.testRoot || report.config.rootDir, cases: sortCases(cases) };
}
function inventoryDigest(inventory) {
  if (!inventory || !Array.isArray(inventory.cases)) fail('malformed inventory');
  return crypto.createHash('sha256').update(JSON.stringify(sortCases(inventory.cases).map(stableCase))).digest('hex');
}
// A bin's own recorded weight is what its Playwright global timeout must cover.
// The floor is the default every bin got before weights were recorded, so a light
// bin keeps exactly today's backstop and only a heavy bin is extended.
const BIN_GLOBAL_TIMEOUT_FLOOR_MS = 1_200_000;
const DEFAULT_BIN_BUDGET_MS = 600_000;
function binGlobalTimeoutMs(weightMs) {
  if (!Number.isFinite(weightMs) || weightMs < 0) fail('bin weight must be a non-negative finite number');
  return Math.max(BIN_GLOBAL_TIMEOUT_FLOOR_MS, 2 * weightMs);
}
// Recorded weights arrive from an on-host history file, so every field is
// validated here before it can influence a bin plan. `null`/`undefined` means
// "no history": the caller keeps the case-count packing below unchanged.
function normalizeBinWeights(weights) {
  if (weights === null || weights === undefined) return null;
  if (typeof weights !== 'object' || Array.isArray(weights)) fail('bin weights must be an object');
  const files = weights.files === undefined ? {} : weights.files;
  if (typeof files !== 'object' || files === null || Array.isArray(files)) fail('bin weight files must be an object');
  if (!Number.isFinite(weights.medianCaseMs) || weights.medianCaseMs <= 0) fail('bin weight medianCaseMs must be a positive finite number');
  for (const [file, ms] of Object.entries(files)) {
    if (!file) fail('bin weight file name is required');
    if (!Number.isFinite(ms) || ms <= 0) fail(`bin weight for ${file} must be a positive finite number`);
  }
  return { files: { ...files }, medianCaseMs: weights.medianCaseMs };
}
// Duration-balanced packing: whole files stay together, heaviest first, and each
// file lands in the FIRST existing bin that still holds its case count AND its
// weight. A file too heavy (or too wide) for any bin gets its own oversized bin,
// which no later file may join. Deterministic for the same inventory + weights.
function packWeightedBins(files, { maxCases, weights, binBudgetMs }) {
  if (!Number.isFinite(binBudgetMs) || binBudgetMs <= 0) fail('binBudgetMs must be a positive finite number');
  const entries = [...files.entries()].map(([file, ids]) => ({ file, ids: [...ids].sort(lexical) }));
  const weightOf = (entry) => weights.files[entry.file] ?? entry.ids.length * weights.medianCaseMs;
  entries.sort((left, right) => weightOf(right) - weightOf(left) || lexical(left.file, right.file));
  const bins = [];
  for (const entry of entries) {
    const weight = weightOf(entry); const oversized = entry.ids.length > maxCases || weight > binBudgetMs;
    const target = oversized ? undefined : bins.find((bin) => !bin.oversized
      && bin.caseIds.length + entry.ids.length <= maxCases && bin.weightMs + weight <= binBudgetMs);
    if (!target) { bins.push({ files: [entry.file], caseIds: [...entry.ids], oversized, weightMs: weight }); continue; }
    target.files.push(entry.file); target.caseIds.push(...entry.ids); target.weightMs += weight;
  }
  return bins;
}
function buildWholeFileBins(inventory, { maxCases = 50, weights = null, binBudgetMs = DEFAULT_BIN_BUDGET_MS } = {}) {
  if (!Number.isInteger(maxCases) || maxCases <= 0) fail('maxCases must be a positive integer');
  const cases = sortCases(inventory && inventory.cases || []);
  if (!cases.length) fail('browser inventory is empty');
  const files = new Map();
  for (const row of cases) { if (!files.has(row.file)) files.set(row.file, []); files.get(row.file).push(row.id); }
  const normalized = normalizeBinWeights(weights);
  if (normalized) return packWeightedBins(files, { maxCases, weights: normalized, binBudgetMs });
  const bins = []; let current = null;
  for (const file of [...files.keys()].sort(lexical)) {
    const ids = files.get(file).sort(lexical); const oversized = ids.length > maxCases;
    if (!current || oversized || current.caseIds.length + ids.length > maxCases) { current = { files: [], caseIds: [], oversized: false }; bins.push(current); }
    current.files.push(file); current.caseIds.push(...ids); current.oversized ||= oversized;
    if (oversized) current = null;
  }
  return bins;
}
function verifyWholeFileBins(inventory, bins) {
  const errors = [];
  const cases = inventory && inventory.cases || [];
  const expected = new Set(cases.map(row => row.id));
  const found = new Set();
  const owner = new Map();
  const byInventoryFile = new Set((inventory && inventory.cases || []).map(row => row.file));
  const caseById = new Map((inventory && inventory.cases || []).map(row => [row.id, row]));
  if (!Array.isArray(bins) || !bins.length) errors.push('bins are empty');
  for (const [index, bin] of (bins || []).entries()) {
    if (!bin || !Array.isArray(bin.files) || !Array.isArray(bin.caseIds)
      || !bin.files.length || !bin.caseIds.length) {
      errors.push(`bin ${index} is empty or malformed`);
      continue;
    }
    for (const file of bin.files) {
      if (!byInventoryFile.has(file)) errors.push(`foreign file: ${file}`);
      else if (owner.has(file)) errors.push(`file split or duplicated: ${file}`);
      else owner.set(file, index);
    }
    for (const id of bin.caseIds) { if (!expected.has(id)) errors.push(`foreign case: ${id}`); else if (!bin.files.includes(caseById.get(id).file)) errors.push(`case outside bin file: ${id}`); else if (found.has(id)) errors.push(`duplicate case: ${id}`); else found.add(id); }
  }
  for (const id of [...expected].sort(lexical)) if (!found.has(id)) errors.push(`missing case: ${id}`);
  const byFile = new Map();
  for (const row of cases) {
    if (!byFile.has(row.file)) byFile.set(row.file, []);
    byFile.get(row.file).push(row.id);
  }
  for (const [file, ids] of byFile) {
    const bin = owner.get(file);
    if (bin === undefined) {
      errors.push(`missing file ownership: ${file}`);
      continue;
    }
    const got = (bins[bin].caseIds || []).filter(id => ids.includes(id));
    if (got.length !== ids.length) errors.push(`file split: ${file}`);
  }
  return { ok: errors.length === 0, errors: errors.sort(lexical) };
}
function escapePlaywrightFileRegex(file) { return `^${String(file).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`; }
function validateBrowserExecution(report, inventory, options = {}) {
  const inventoryCases = inventory && inventory.cases;
  const expected = new Map();
  const passed = [], failed = [], unrun = [], unverified = [], errors = [];
  if (!Array.isArray(inventoryCases) || !inventoryCases.length) {
    errors.push('expected inventory is empty or malformed');
  }
  const inventoryRoot = inventory && inventory.testRoot;
  if (typeof inventoryRoot !== 'string' || !inventoryRoot.startsWith('/')) errors.push('expected inventory root is missing or invalid');
  if (options.testRoot !== undefined && options.testRoot !== inventoryRoot) errors.push('explicit execution root does not match inventory root');
  for (const row of inventoryCases || []) {
    if (!row || typeof row.id !== 'string' || typeof row.file !== 'string'
      || typeof row.title !== 'string' || !EXPECTED_STATUSES.has(row.expectedStatus)
      || !Number.isInteger(row.line) || row.line <= 0
      || !Number.isInteger(row.column) || row.column <= 0
      || expected.has(row.id)) {
      errors.push(`invalid expected inventory case: ${row && row.id || 'unknown'}`);
      continue;
    }
    expected.set(row.id, row);
  }
  let collected;
  try { collected = collect(report, { ...options, testRoot: inventoryRoot }); } catch (error) { collected = { rows: [], errors: [`malformed execution report: ${error.message}`] }; }
  errors.push(...collected.errors.map(error => `global error: ${error}`));
  const actual = new Map();
  for (const row of collected.rows) {
    if (!expected.has(row.id)) { errors.push(`unexpected case: ${row.id}`); continue; }
    if (actual.has(row.id)) { errors.push(`duplicate case: ${row.id}`); continue; }
    const wanted = expected.get(row.id);
    // Playwright assigns test.expectedStatus at runtime (e.g. test.skip/test.fail).
    // Keep discovery expectedStatus in the inventory digest, but compare only
    // immutable location identity here so a real execution is not mislabeled unrun.
    if (JSON.stringify(immutableCaseIdentity(row)) !== JSON.stringify(immutableCaseIdentity(wanted))) {
      errors.push(`case metadata mismatch: ${row.id}`);
      continue;
    }
    actual.set(row.id, row);
  }
  for (const id of [...expected.keys()].sort(lexical)) {
    const row = actual.get(id);
    if (!row || !row.results.length) { unrun.push(id); continue; }
    const resultErrors = row.results.flatMap(result => Array.isArray(result && result.errors) ? [...result.errors, ...(result.error ? [result.error] : [])] : ['malformed result']);
    const statuses = row.results.map(result => result && result.status);
    if (resultErrors.length || statuses.some(status => ['failed', 'timedOut', 'interrupted'].includes(status))) { failed.push(id); continue; }
    if (expected.get(id).expectedStatus !== 'passed' || row.expectedStatus !== 'passed'
      || row.results.length !== 1 || row.results[0].retry !== 0 || row.results[0].status !== 'passed') {
      unverified.push(id);
      continue;
    }
    passed.push(id);
  }
  if (errors.length) { for (const id of passed.splice(0)) unverified.push(id); }
  const receipt = { ok: !errors.length && !failed.length && !unrun.length && !unverified.length, passed: passed.sort(lexical), failed: failed.sort(lexical), unrun: unrun.sort(lexical), unverified: unverified.sort(lexical), errors: errors.sort(lexical) };
  return receipt;
}

// A cooperatively yielded run releases the broker lease, and the nightly re-enters it through
// normal background admission with the SAME --artifact-root so the pinned run resumes instead of starting
// over. Only a cooperative yield is resumable: a source change, an operator interruption, a test failure, a
// release error, a run that has not started, an owner-less `incomplete`, and a COMPLETE manifest all stop
// the loop. A genuine red is never laundered into another attempt. Pure -- reads nothing, spawns nothing.
//
// A third resumable case, `never admitted`: on a busy host the broker admission can expire
// (exit 3) BEFORE tools/test-browser-release.js ever starts -- and the release creates its OWN artifact root
// (it refuses one that already exists), so `rc 3 + no manifest + no artifact root` proves nothing ran and
// nothing was lost, and the nightly may re-request admission instead of ending the phase unmeasured.
// The neighbours still stop: an rc other than 3 is not an admission outcome, and an artifact root that
// EXISTS without a manifest means the release started and did not finish cleanly -- that run holds the
// pinned root and must never be silently restarted. `options` is optional; the one-argument call keeps the
// earlier behavior exactly (it can never match the new case, which requires an explicit `status === 3` and
// `artifactRootExists === false`).
function releaseResumeDecision(manifest, options = {}) {
  const { status, artifactRootExists } = options || {};
  if (!manifest || typeof manifest !== 'object') {
    if (status === 3 && artifactRootExists === false) return { resume: true, reason: 'never admitted' };
    return { resume: false, reason: 'no manifest' };
  }
  if (manifest.complete === true) return { resume: false, reason: 'run is complete' };
  if (manifest.outcome === 'cooperative-yield') return { resume: true, reason: 'cooperative yield' };
  return { resume: false, reason: typeof manifest.outcome === 'string' ? manifest.outcome : 'incomplete' };
}

// ---------------------------------------------------------------------------
// A missing browser is an ENVIRONMENT fault, discovered ONCE before the
// ~41-bin fan-out rather than per-case after it. One absent Playwright cache used
// to fan out across every bin and report ~800 per-case reds, indistinguishable at a
// glance from a wall of product regressions. The release instead resolves the ONE
// browser its pinned Playwright launches, checks it BEFORE any bin runs, and -- when
// it is absent -- terminates with a single diagnostic classified as infrastructure /
// INCONCLUSIVE (exit 3), never `failed`.
// ---------------------------------------------------------------------------
const BROWSER_PREFLIGHT_REASON = 'playwright-browser-missing';
// The coded outcome the release CLI maps to ADMISSION_EXIT_CODE (3 = INCONCLUSIVE, never a FAIL).
const BROWSER_PREFLIGHT_CODE = 'TEST_RESOURCE_ADMISSION_INFRASTRUCTURE';
// Headless chromium runs the dedicated `chromium-headless-shell` build (Playwright >= 1.49); an
// older pin ships only `chromium`. The first descriptor present in the installed browsers.json wins.
const REQUIRED_BROWSER_NAMES = Object.freeze(['chromium-headless-shell', 'chromium']);
// The executable basenames a Playwright browser build directory can hold (playwright-core
// lib/server/registry/index.js EXECUTABLE_PATHS, flattened for every platform/arch).
const BROWSER_EXECUTABLE_BASENAMES = Object.freeze([
  'headless_shell', 'chrome', 'chromium', 'chrome-headless-shell',
  'Google Chrome for Testing', 'headless_shell.exe', 'chrome.exe', 'chrome-headless-shell.exe',
]);

// playwright-core names a browser directory `<name, dashes as underscores>-<revision>`
// (playwright-core/lib/server/registry/index.js#readDescriptors). Recomputed here from the
// installed package's own browsers.json, so no revision is ever hard-coded.
function playwrightBrowserDirectory(name, revision) {
  const validRevision = (typeof revision === 'string' && revision) || (Number.isInteger(revision) && revision > 0);
  if (typeof name !== 'string' || !name.trim()) fail('playwright browser name is required');
  if (!validRevision) fail('playwright browser revision is required');
  return `${name.trim().replace(/-/g, '_')}-${revision}`;
}

// playwright-core/lib/server/registry/index.js#registryDirectory, mirrored so the preflight names the
// cache the pinned Playwright itself resolves: PLAYWRIGHT_BROWSERS_PATH wins, else the platform
// default. `null` means the pin keeps its browsers inside its own package (the `=0` dev mode), which
// the preflight cannot name -- the caller then records no verdict instead of a false alarm.
function playwrightRegistryDirectory({ env = process.env, platform = process.platform, home = os.homedir() } = {}) {
  const defined = env.PLAYWRIGHT_BROWSERS_PATH;
  if (defined === '0') return null;
  if (defined) return path.resolve(env.INIT_CWD || process.cwd(), defined);
  if (platform === 'linux') return path.join(env.XDG_CACHE_HOME || path.join(home, '.cache'), 'ms-playwright');
  if (platform === 'darwin') return path.join(home, 'Library', 'Caches', 'ms-playwright');
  if (platform === 'win32') return path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'ms-playwright');
  return null;
}

// The ONE browser descriptor the pinned Playwright requires, or null when browsers.json names none
// of them (a pin older than the headless-shell split, or an unnameable cache). Pure over the parsed
// descriptors, so a fixture drives the selection with no host.
function selectRequiredBrowser(descriptors, registryDirectory) {
  if (typeof registryDirectory !== 'string' || !registryDirectory) return null;
  if (!Array.isArray(descriptors)) return null;
  for (const name of REQUIRED_BROWSER_NAMES) {
    const descriptor = descriptors.find((entry) => entry && entry.name === name && entry.installByDefault !== false);
    if (!descriptor) continue;
    return { name, revision: descriptor.revision, cacheDirectory: registryDirectory, directory: path.join(registryDirectory, playwrightBrowserDirectory(name, descriptor.revision)) };
  }
  return null;
}

function browserFileIsExecutable(fsImpl, file, platform) {
  try {
    const stat = fsImpl.statSync(file);
    return stat.isFile() && (platform === 'win32' || (stat.mode & 0o111) !== 0);
  } catch {
    /* expected: an unreadable candidate is simply not the executable this preflight is looking for */
    return false;
  }
}

// Depth-bounded search for the browser executable inside a build directory. An unreadable directory
// is a miss, never a throw.
function findBrowserExecutable(root, { fs: fsImpl = fs, platform = process.platform, maxDepth = 4 } = {}) {
  const stack = [{ dir: root, depth: 0 }];
  while (stack.length) {
    const { dir, depth } = stack.pop();
    let entries;
    try { entries = fsImpl.readdirSync(dir, { withFileTypes: true }); } catch { /* expected: an unreadable browser directory is a miss, never a throw */ continue; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (depth < maxDepth) stack.push({ dir: full, depth: depth + 1 }); continue; }
      if (entry.isFile() && BROWSER_EXECUTABLE_BASENAMES.includes(entry.name) && browserFileIsExecutable(fsImpl, full, platform)) return full;
    }
  }
  return null;
}

// The ONE preflight verdict for the pinned browser. `ok:true` names the executable path; otherwise
// the verdict names the directory Playwright would launch from and the cache it resolves, and the
// caller turns it into the coded INCONCLUSIVE outcome. Pure over an injected fs, so a fixture drives
// a missing cache (and a present one) with no host.
function browserPreflightVerdict(browser, { fs: fsImpl = fs, platform = process.platform } = {}) {
  const { name, directory } = browser || {};
  if (typeof directory !== 'string' || !directory) fail('browser preflight requires a browser directory');
  const cacheDirectory = browser.cacheDirectory || path.dirname(directory);
  let present = false;
  try { present = fsImpl.statSync(directory).isDirectory(); } catch { /* expected: an absent browser directory IS the verdict -- reported, never thrown */ present = false; }
  const executablePath = present ? findBrowserExecutable(directory, { fs: fsImpl, platform }) : null;
  if (executablePath) return { ok: true, name, directory, executablePath };
  return {
    ok: false,
    code: BROWSER_PREFLIGHT_CODE,
    reason: BROWSER_PREFLIGHT_REASON,
    name,
    directory,
    cacheDirectory,
    message: present
      ? `Playwright browser '${name}' has no executable under ${directory} (cache: ${cacheDirectory})`
      : `Playwright browser '${name}' is not installed: ${directory} is missing (cache: ${cacheDirectory}; run \`npx playwright install chromium\`)`,
  };
}

// The coded error the release CLI turns into exit 3 (INCONCLUSIVE). It carries NO `details`, so the
// shared formatter prints the single message line instead of the host-timeout shape (which would
// interpolate `undefined`/`NaN` for fields a browser fault does not carry).
function browserPreflightError(verdict) {
  const error = new Error((verdict && verdict.message) || 'Playwright browser is not installed');
  error.code = (verdict && verdict.code) || BROWSER_PREFLIGHT_CODE;
  return error;
}

module.exports = { parseBrowserInventory, buildWholeFileBins, verifyWholeFileBins, inventoryDigest, escapePlaywrightFileRegex, validateBrowserExecution, normalizePath, binGlobalTimeoutMs, BIN_GLOBAL_TIMEOUT_FLOOR_MS, DEFAULT_BIN_BUDGET_MS, releaseResumeDecision,
  playwrightBrowserDirectory, playwrightRegistryDirectory, selectRequiredBrowser, browserPreflightVerdict, browserPreflightError, BROWSER_PREFLIGHT_CODE, BROWSER_PREFLIGHT_REASON };
