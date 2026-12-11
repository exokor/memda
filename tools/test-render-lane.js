#!/usr/bin/env node
'use strict';

// Playwright render lane with the same second chance every other gate lane has: when the
// run fails with real test failures, rerun ONLY those cases once (Playwright's native
// --last-failed). A pass on rerun is FLAKY evidence in the machine flake store and does
// not block; a fail on rerun is a real failure. Run-level timeouts/interruptions, reporter
// errors and non-test exits are never rerun. CTM_TEST_RERUN_FAILED_ONCE=0 disables the rerun.
//
//   node tools/test-render-lane.js --project <p> [--project <p2> ...] [--budget-ms <n>] [<spec> ...]
//
// Positional <spec> paths are Playwright file filters; with none given the lane runs
// the whole selected project set (unchanged). tools/render-edited-select.js --run uses
// this to run exactly the specs a commit edited.
//
// SHARDING (edited-lane budget fix). The named-spec form is discovered first
// (`playwright test ... --list --reporter=json`) and, when its case count exceeds the
// per-invocation cap derived from the run budget, split across several Playwright
// invocations that run SEQUENTIALLY, each with the UNCHANGED globalTimeout. Without this,
// one spec file holding hundreds of cases ran under a single budget and the watchdog cut
// every case past the ceiling, and WHICH cases were cut moved run to run.
//
// The split is by explicit `file:line` call-site selectors, NOT Playwright's `--shard`:
// with `workers: 1` each test file is ONE test group, and `filterForShard`
// (playwright/lib/runner/testGroups.js) assigns whole groups, so `--shard=i/n` on a
// single-file run puts every case in shard 1 and none in the rest (verified with
// `--list --shard=1/2` on a one-file run). The loader's `filterByFocusedLine`
// (playwright/lib/common/suiteUtils.js) matches a call site exactly, so a shard's
// expected-case set is the discovery set for its sites -- no cases move between files.
// Every shard runs on the same reporter and the same isolated `--last-failed` rerun; the
// lane verdict is the UNION, and a missing/extra case across shards is INCONCLUSIVE
// (fail closed). The no-spec (whole-project) form is left exactly as it was.
//
// cwd is packages/ctm. CTM_RENDER_OUTPUT_DIR (always set by the gate) names the
// Playwright outputDir, where .last-run.json and the quarantine reporter's run-summary.json land.
// Exit: 0 pass / FLAKY, 1 failure, 3 rerun did not finish (INCONCLUSIVE).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const flakyLedgerLib = require('./flaky-ledger-lib');
const { spawnDetachedWithSignalForwarding, ChildProcessRegistry } = require('./test-process-launcher');
const { rerunFailedOnceEnabled, resolveStorePath } = require('./test-browser-selection-rerun');
const { GRACE_MS } = require('../packages/ctm/tests/rendering/helpers/run-watchdog');
const { resolveRenderGlobalTimeout } = require('../packages/ctm/tests/rendering/render-suite-budget');
const { DESCRIPTOR_ENV, decodeDescriptor, validateDescriptor } = require('./test-slot-delegation');
const { classifyShard } = require('./test-browser-selection');
const { isAdmissionError, ADMISSION_EXIT_CODE, formatAdmissionFailure } = require('./test-slot-broker');

const TAG = '[render-lane]';
const RUN_LEVEL_UNFINISHED = new Set(['timedout', 'interrupted']);
const RENDERING_DIR = path.join('tests', 'rendering');

// A shard's planned wall time is its case count times a per-case cost. A large spec's clean
// per-case cost roughly doubles under verify load, so planning at ~2x the loaded rate keeps a
// shard at about half its budget in reserve, leaving room for a few 60 s case timeouts. The cap
// is derived from the run's OWN budget, never a remembered case number.
const PER_CASE_PLAN_MS = 12000;

function resolveShardCaseCap(budgetMs) {
  const budget = Number(budgetMs);
  return Math.max(1, Math.floor((Number.isFinite(budget) && budget > 0 ? budget : 0) / PER_CASE_PLAN_MS));
}

// The discovered case count split into the smallest number of invocations that keeps each at or
// under the cap. One invocation (count 1) is the unchanged single-run path.
function resolveShardCount(totalCases, budgetMs) {
  const cap = resolveShardCaseCap(budgetMs);
  return { cap, count: Math.max(1, Math.ceil(Math.max(0, Number(totalCases) || 0) / cap)) };
}

// One entry per test() call site: a site is (file, line) and is ATOMIC -- a loop that emits
// several cases from one call site keeps them together, because the loader's line filter matches a
// call site, not one iteration. Returns { rootDir, total, sites: [{ file, line, count }] }.
// Throws on a report it cannot attribute exactly; the caller treats that as "do not shard".
function collectCaseSites(report) {
  if (!report || typeof report !== 'object' || !Array.isArray(report.errors)) throw new Error('discovery report is malformed');
  if (report.errors.length) {
    throw new Error(`discovery reported errors: ${report.errors.map((e) => (e && (e.message || e.value)) || 'error').join('; ')}`);
  }
  const rootDir = report?.config?.rootDir;
  if (typeof rootDir !== 'string' || !rootDir.startsWith('/')) throw new Error('discovery report has no absolute rootDir');
  const normalizedRoot = rootDir.replace(/\\/g, '/').replace(/\/+$/, '');
  const sites = new Map();
  let total = 0;
  const visit = (suites) => {
    for (const suite of Array.isArray(suites) ? suites : []) {
      for (const spec of Array.isArray(suite?.specs) ? suite.specs : []) {
        const raw = String(spec?.file || '').replace(/\\/g, '/');
        const rel = raw.startsWith('/') ? path.posix.relative(normalizedRoot, raw) : raw;
        if (!rel || rel.startsWith('..') || path.posix.isAbsolute(rel)) throw new Error(`discovery case file is outside the render test root: ${raw}`);
        if (!Number.isInteger(spec?.line) || spec.line <= 0) throw new Error(`discovery case has no line: ${spec?.title}`);
        const tests = Array.isArray(spec.tests) ? spec.tests : [];
        if (!tests.length) throw new Error(`discovery spec has no tests: ${spec?.title}`);
        const key = `${rel}\u0000${spec.line}`;
        const entry = sites.get(key) || { file: rel, line: spec.line, count: 0 };
        entry.count += tests.length;
        sites.set(key, entry);
        total += tests.length;
      }
      visit(suite?.suites);
    }
  };
  visit(report.suites);
  if (!total) throw new Error('discovery listed no cases');
  const ordered = [...sites.values()].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
  return { rootDir, total, sites: ordered };
}

// Total case count + call sites for the selected specs, from `playwright test --list`. Returns
// { rootDir, total, sites } OR { error } (never throws), so a discovery failure degrades to the
// single unsharded invocation the lane has always run rather than failing the phase.
function discoverCaseSites({ cli, projectRoot, args, env, timeoutMs = 60000 }) {
  let raw;
  try {
    raw = execFileSync(process.execPath, [...args, '--list', '--reporter=json', '--pass-with-no-tests'], {
      cwd: projectRoot, env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs, killSignal: 'SIGKILL',
    });
  } catch (error) {
    return { error: error?.message || String(error) };
  }
  try {
    return collectCaseSites(JSON.parse(raw));
  } catch (error) {
    return { error: error?.message || String(error) };
  }
}

// Deterministic greedy balancing: heaviest call site first (ties by file then line) into the
// currently lightest shard (ties by lowest index). Same shape as test-browser-selection's
// partitionFiles, but over call sites rather than whole files.
function packSites(sites, shardCount) {
  const k = Math.max(1, Math.min(shardCount, sites.length));
  const shards = Array.from({ length: k }, () => ({ sites: [], cases: 0 }));
  const ordered = [...sites].sort((a, b) => b.count - a.count || (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
  for (const site of ordered) {
    let target = shards[0];
    for (const shard of shards) if (shard.cases < target.cases) target = shard;
    target.sites.push(site);
    target.cases += site.count;
  }
  return shards.filter((shard) => shard.sites.length);
}

// The one run-summary.json a multi-shard run hands its callers (tools/render-edited-select.js reads
// expectedCases/observedCases from <CTM_RENDER_OUTPUT_DIR>/run-summary.json, and the rerun's from
// <CTM_RENDER_OUTPUT_DIR>/rerun/run-summary.json). Concatenates the per-shard summaries so the
// receipt sees exactly the cases the reporter observed.
function mergeRunSummaries(summaries) {
  const merged = {
    schema: 1, runStatus: 'passed', finalStatus: 'passed', observed: 0,
    counts: { passed: 0, failed: 0, timedOut: 0, interrupted: 0, skipped: 0 },
    unquarantinedFailures: [], quarantinedFailures: 0, reporterErrors: [], expectedCases: [], observedCases: [],
  };
  let runStatus = 'passed';
  for (const summary of summaries) {
    if (!summary || typeof summary !== 'object') continue;
    merged.observed += Number(summary.observed) || 0;
    for (const key of Object.keys(merged.counts)) merged.counts[key] += Number(summary.counts?.[key]) || 0;
    if (Array.isArray(summary.unquarantinedFailures)) merged.unquarantinedFailures.push(...summary.unquarantinedFailures);
    merged.quarantinedFailures += Number(summary.quarantinedFailures) || 0;
    if (Array.isArray(summary.reporterErrors)) merged.reporterErrors.push(...summary.reporterErrors);
    if (Array.isArray(summary.expectedCases)) merged.expectedCases.push(...summary.expectedCases);
    if (Array.isArray(summary.observedCases)) merged.observedCases.push(...summary.observedCases);
    const status = String(summary.runStatus || '');
    if (RUN_LEVEL_UNFINISHED.has(status)) runStatus = runLevelWorse(runStatus, status);
    else if (status === 'failed' && runStatus === 'passed') runStatus = 'failed';
  }
  merged.runStatus = runStatus;
  merged.finalStatus = (merged.counts.failed + merged.counts.timedOut) ? 'failed' : runStatus;
  return merged;
}

function runLevelWorse(current, next) {
  if (current === 'timedout' || next === 'timedout') return 'timedout';
  if (current === 'interrupted' || next === 'interrupted') return 'interrupted';
  return current;
}

function resolvePlaywrightCli(projectRoot) {
  const metadataPath = require.resolve('playwright/package.json', { paths: [projectRoot] });
  const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
  const binary = typeof metadata.bin === 'string' ? metadata.bin : metadata.bin?.playwright;
  if (typeof binary !== 'string') throw new Error('installed Playwright has no declared CLI');
  const packageDir = path.dirname(metadataPath);
  const cli = path.resolve(packageDir, binary);
  if (!cli.startsWith(packageDir + path.sep)) throw new Error('Playwright CLI escapes its installed package');
  return cli;
}

function readJson(file) {
  try { return { value: JSON.parse(fs.readFileSync(file, 'utf8')) }; }
  catch (error) { return { error: error.message }; }
}

function clearRunSummary(outputDir) {
  fs.rmSync(path.join(outputDir, 'run-summary.json'), { force: true });
}

function truncate(text, max) {
  const s = String(text);
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function exitCodeOf(result) {
  if (result.error) return 1;
  if (typeof result.code === 'number') return result.code;
  return 128 + (os.constants.signals[result.signal] || 1);
}

function inheritedProcessRegistries(env) {
  if (!env[DESCRIPTOR_ENV]) return [];
  return validateDescriptor(decodeDescriptor(env[DESCRIPTOR_ENV])).processRegistries;
}

// Why this failed run may not be rerun, or null when it may.
function rerunSkipReason({ code, outputDir }) {
  if (code !== 1) return `exit code ${code} is not a plain test failure`;
  const lastRun = readJson(path.join(outputDir, '.last-run.json'));
  if (lastRun.error) return `.last-run.json unreadable (${lastRun.error})`;
  if (lastRun.value?.status !== 'failed') return `.last-run.json status is ${lastRun.value?.status}`;
  if (!Array.isArray(lastRun.value.failedTests) || !lastRun.value.failedTests.length) return '.last-run.json lists no failed tests';
  const summary = readJson(path.join(outputDir, 'run-summary.json'));
  if (summary.error) return `run-summary.json unreadable (${summary.error})`;
  if (summary.value?.reporterErrors?.length) return `reporter errors: ${truncate(summary.value.reporterErrors.join('; '), 200)}`;
  if (summary.value?.runStatus !== 'failed') return `run status is ${summary.value?.runStatus || 'unknown'}`;
  return null;
}

// Failed cases of the first attempt: the reporter's list, else the bare Playwright ids.
function firstAttemptCases(outputDir) {
  const summary = readJson(path.join(outputDir, 'run-summary.json')).value;
  const rows = (summary?.unquarantinedFailures || []).filter((row) => typeof row?.name === 'string');
  if (rows.length) return rows.map((row) => ({ file: row.file || '(unknown file)', name: row.name, status: row.status, error: row.error || null }));
  const ids = readJson(path.join(outputDir, '.last-run.json')).value?.failedTests || [];
  return ids.map((id) => ({ file: '(unknown file)', name: String(id), status: 'failed', error: null }));
}

const label = (c) => `${c.file} :: ${c.name}`;

async function runRenderLane({
  projectRoot = process.cwd(), projects, specs = [], budgetMs, cli, env = process.env,
  write = (s) => process.stdout.write(s), writeErr = (s) => process.stderr.write(s), storePath, execute = spawnDetachedWithSignalForwarding,
  discover = discoverCaseSites,
} = {}) {
  if (!Array.isArray(projects) || !projects.length) throw new Error('at least one --project is required');
  const playwrightCli = cli || resolvePlaywrightCli(projectRoot);
  const configuredOutputDir = env.CTM_RENDER_OUTPUT_DIR ? path.resolve(projectRoot, env.CTM_RENDER_OUTPUT_DIR) : null;
  const baseArgs = [playwrightCli, 'test', '--config', 'tests/rendering/playwright.config.js', ...projects.map((p) => `--project=${p}`), ...specs];
  const actualBudgetMs = budgetMs || resolveRenderGlobalTimeout({ env });
  const baseEnv = { ...env, CTM_RENDER_GLOBAL_TIMEOUT_MS: String(actualBudgetMs) };
  const lifecycleRoot = fs.mkdtempSync(path.join(configuredOutputDir ? path.dirname(configuredOutputDir) : os.tmpdir(), 'ctm-render-lifecycle-'));
  const outputDir = configuredOutputDir || path.join(lifecycleRoot, 'playwright-output');
  fs.mkdirSync(outputDir, { recursive: true, mode: 0o700 });
  baseEnv.CTM_RENDER_OUTPUT_DIR = outputDir;
  // The dev server's run artifacts
  // belong to THIS run's lifecycle root, never to top-level $TMPDIR. Not outputDir:
  // that is Playwright's outputDir, which Playwright empties at the start of the run --
  // globalSetup's port file went with it (observed: ENOENT on <outputDir>/port, gate
  // INCONCLUSIVE). The lifecycle root has the wanted lifetime (removed on PASS, kept on
  // FAIL) and survives the rerun's new outputDir. A caller-pinned path is never overridden.
  if (!baseEnv.CTM_RENDER_LOG_FILE) baseEnv.CTM_RENDER_LOG_FILE = path.join(lifecycleRoot, 'server.log');
  if (!baseEnv.CTM_RENDER_PORT_FILE) baseEnv.CTM_RENDER_PORT_FILE = path.join(lifecycleRoot, 'port');
  const lifecycleRegistry = new ChildProcessRegistry({ registryPath: path.join(lifecycleRoot, 'children.json'), parentRegistries: inheritedProcessRegistries(env) });
  const lifecycleReceipt = path.join(lifecycleRoot, 'supervision.json');
  const lifecycle = {};
  // A PASS leaves nothing behind: the lifecycle root is this run's scratch (children.json,
  // supervision.json). A FAIL keeps it next to the traces. The removal runs in the finally,
  // AFTER retireParentLinks(), which still reads children.json through ownershipDescriptor().
  let passed = false;
  const finish = (code) => {
    passed = code === 0;
    return code;
  };
  const recordLifecycle = (name, result) => {
    lifecycle[name] = { timedOut: !!result?.timedOut, lifecycle: result?.lifecycle || null, terminationReason: result?.terminationReason || null, cleanupError: result?.cleanupError || null };
    fs.writeFileSync(lifecycleReceipt, `${JSON.stringify(lifecycle, null, 2)}\n`, { mode: 0o600 });
  };
  write(`${TAG} lifecycle receipt: ${lifecycleReceipt}\n`);
  const run = (args, runEnv, id) => execute(process.execPath, args, { cwd: projectRoot, env: runEnv, stdio: 'inherit', timeoutMs: actualBudgetMs + GRACE_MS, registry: lifecycleRegistry, registryEntry: { id } });

  // One Playwright invocation with the lane's rerun semantics. `prefix` is '' for the single-run
  // form (byte-identical transcript) and 'shard i/n: ' for a shard. `idPrefix`/`lifecyclePrefix`
  // keep the single-run lifecycle receipt keys exactly 'first'/'rerun' (unchanged) and give each
  // shard its own distinct keys. Returns
  // { verdict: 'pass'|'flaky'|'fail'|'inconclusive', code, summary, rerunSummary, cases }.
  const runOne = async ({ args, outputDir: runOutputDir, idPrefix, lifecyclePrefix, prefix = '' }) => {
    const pfx = prefix ? `${prefix} ` : '';
    const runEnv = { ...baseEnv, CTM_RENDER_OUTPUT_DIR: runOutputDir };
    clearRunSummary(runOutputDir);
    const first = await run(args, runEnv, `${idPrefix}-first`);
    recordLifecycle(`${lifecyclePrefix}first`, first);
    const summary = readJson(path.join(runOutputDir, 'run-summary.json')).value;
    const firstClassified = classifyShard(first, runOutputDir, Array.isArray(summary?.expectedCases) ? summary.expectedCases : [], { allowedProjects: projects, allowedRetries: [0, 1] });
    if (firstClassified.verdict === 'pass') return { verdict: 'pass', code: 0, summary, rerunSummary: null, cases: [] };
    if (firstClassified.verdict === 'inconclusive' || !firstClassified.rerunnable) {
      write(`${TAG} ${pfx}${firstClassified.verdict === 'inconclusive' ? 'INCONCLUSIVE' : 'VERDICT: FAIL'} (${firstClassified.reason || firstClassified.rerunSkipReason || 'unqualified reporter result'})\n`);
      return { verdict: firstClassified.verdict === 'inconclusive' ? 'inconclusive' : 'fail', code: firstClassified.verdict === 'inconclusive' ? 3 : 1, summary, rerunSummary: null, cases: [] };
    }
    const code = exitCodeOf(first);

    const skip = !rerunFailedOnceEnabled(env) ? 'CTM_TEST_RERUN_FAILED_ONCE=0' : rerunSkipReason({ code, outputDir: runOutputDir });
    if (skip) {
      write(`${TAG} ${pfx}rerun skipped: ${skip}\n`);
      return { verdict: code === 0 ? 'pass' : 'fail', code, summary, rerunSummary: null, cases: [] };
    }

    const cases = firstAttemptCases(runOutputDir);
    const rerunDir = path.join(runOutputDir, 'rerun');
    fs.mkdirSync(rerunDir, { recursive: true });
    fs.copyFileSync(path.join(runOutputDir, '.last-run.json'), path.join(rerunDir, '.last-run.json'));
    write(`${TAG} ${pfx}rerun 1/1: ${cases.length} failed case(s) alone (CTM_TEST_RERUN_FAILED_ONCE=0 disables)\n`);
    const rerunEnv = { ...runEnv, CTM_RENDER_OUTPUT_DIR: rerunDir, ...(env.CTM_RENDER_RUN_ID ? { CTM_RENDER_RUN_ID: `${env.CTM_RENDER_RUN_ID}-rerun` } : {}) };
    clearRunSummary(rerunDir);
    const second = await run([...args, '--last-failed'], rerunEnv, `${idPrefix}-rerun`);
    recordLifecycle(`${lifecyclePrefix}rerun`, second);
    const firstExpected = new Map((summary?.expectedCases || []).filter(row => typeof row?.id === 'string').map(row => [row.id, row]));
    const expectedRerun = (summary?.observedCases || []).filter(row => ['failed', 'timedOut'].includes(row?.status))
      .map(row => firstExpected.get(row.id)).filter(Boolean);
    const rerunClassified = classifyShard(second, rerunDir, expectedRerun, { allowedProjects: projects, allowedRetries: [0, 1] });
    const rerunSummary = readJson(path.join(rerunDir, 'run-summary.json')).value;
    if (rerunClassified.verdict === 'inconclusive') {
      write(`${TAG} ${pfx}INCONCLUSIVE (rerun did not finish: ${rerunClassified.reason || rerunClassified.rerunSkipReason})\n`);
      return { verdict: 'inconclusive', code: 3, summary, rerunSummary, cases };
    }

    if (rerunClassified.verdict === 'fail') {
      const rerunSummaryRows = (rerunSummary?.unquarantinedFailures || []).filter((row) => typeof row?.name === 'string')
        .map((row) => `${row.file || '(unknown file)'} :: ${row.name}`);
      write(`${TAG} ${pfx}VERDICT: FAIL (rerun: ${truncate((rerunSummaryRows.length ? rerunSummaryRows : cases.map(label)).join('; '), 400)} failed again)\n`);
      return { verdict: 'fail', code: 1, summary, rerunSummary, cases };
    }

    const rerunPassed = new Map((rerunClassified.summary?.observedCases || []).filter(row => row.status === 'passed').map(row => [row.id, row]));
    const originalFailures = (summary?.unquarantinedFailures || []);
    if (!originalFailures.every(row => {
      const original = firstExpected.get(row?.id);
      const proof = rerunPassed.get(row?.id);
      return original && proof && proof.file === original.file && proof.name === original.name && proof.project === original.project;
    })) {
      write(`${TAG} ${pfx}INCONCLUSIVE (rerun did not prove every original failed identity)\n`);
      return { verdict: 'inconclusive', code: 3, summary, rerunSummary, cases };
    }
    // Rerun passed: FLAKY evidence, written by the caller for every shard at once.
    return { verdict: 'flaky', code: 0, summary, rerunSummary, cases };
  };

  // FLAKY evidence, fail-closed like the selected lane. Shared by the single and sharded paths so
  // every shard's rerun pass lands in the same machine store and recurrence check.
  const recordFlakeEvidence = (cases) => {
    const store = storePath || resolveStorePath(projectRoot, env);
    let evidenceError = null;
    try {
      const at = new Date().toISOString();
      const runId = `${process.pid}-render-lane-rerun-${at}`;
      const events = cases.map((c) => {
        // `failureText` is a 1000-char excerpt, and tools/test-gate.sh
        // deletes this run's render output dir on PASS -- so the FULL first-attempt error is
        // written to a sidecar beside the durable store and the row points at it. A sidecar
        // that cannot be written costs the evidence, never the row: report and carry on.
        let evidencePath = null;
        try {
          evidencePath = flakyLedgerLib.writeFlakeEvidence({ storePath: store, key: `${runId}\0${c.name}`, text: c.error || '' });
        } catch (error) {
          writeErr(`${TAG} flake evidence sidecar NOT written: ${error?.message || String(error)}\n`);
        }
        return {
          file: c.file, test: c.name, at, attempt: 1, concurrency: 1, tier: 'render', disposition: null,
          failureText: truncate(c.error || `${c.name} [${c.status}]`, 1000),
          ...(evidencePath ? { evidencePath } : {}),
        };
      });
      const records = flakyLedgerLib.buildLedgerRecords(events, { project: 'ctm', runId, worktree: projectRoot })
        .map((r) => ({ ...r, source: 'render-lane-rerun' }));
      flakyLedgerLib.appendFlakeEvents(records, { storePath: store });
    } catch (error) {
      evidenceError = error?.message || String(error);
      writeErr(`${TAG} FLAKY evidence NOT appended to ${store}: ${evidenceError}\n`);
    }
    let failed = false;
    for (const c of cases) {
      let blocked = evidenceError;
      if (!blocked) {
        const recurrence = flakyLedgerLib.checkRecurrence(store, `${c.file}::${c.name}`, { project: 'ctm' });
        if (recurrence.block) blocked = recurrence.message;
      }
      if (blocked) {
        failed = true;
        write(`${TAG} VERDICT: FAIL (rerun evidence: ${label(c)}: ${blocked})\n`);
      } else {
        write(`${TAG} FLAKY (rerun passed): ${label(c)}\n`);
      }
    }
    return failed ? 1 : 0;
  };

  // The shard plan for the named-spec form: discovery count + call sites, or null for the single
  // unsharded invocation. The whole-project (no positional spec) form is never sharded -- its
  // callers (smoke / curated lanes) size it through their own --budget-ms, and splitting it would
  // multiply dev-server boots across every file the caller deliberately grouped.
  const buildShardPlan = () => {
    if (!specs.length) return null;
    if (projects.length !== 1) {
      write(`${TAG} ${projects.length} projects selected; sharding spans one project only -- running one unsharded invocation\n`);
      return null;
    }
    const found = discover({ cli: playwrightCli, projectRoot, args: baseArgs, env: baseEnv });
    if (found.error) {
      write(`${TAG} case discovery failed (${found.error}); running one unsharded invocation\n`);
      return null;
    }
    const { cap, count } = resolveShardCount(found.total, actualBudgetMs);
    if (count <= 1) {
      write(`${TAG} ${found.total} case(s) <= cap ${cap}/invocation; one invocation\n`);
      return null;
    }
    write(`${TAG} discovered ${found.total} case(s) in ${found.sites.length} call site(s); cap ${cap}/invocation\n`);
    return { total: found.total, rootDir: found.rootDir, sites: found.sites, cap, count };
  };

  const writeMergedSummary = (dir, summaries) => {
    // dir is outputDir or a child of it; outputDir is created owner-only above, so the children inherit that protection.
    fs.mkdirSync(dir, { recursive: true });
    const merged = mergeRunSummaries(summaries);
    fs.writeFileSync(path.join(dir, 'run-summary.json'), `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
    return merged;
  };

  try {
  clearRunSummary(outputDir);

  const plan = buildShardPlan();
  if (!plan) {
    const outcome = await runOne({ args: baseArgs, outputDir: outputDir, idPrefix: 'render-lane', lifecyclePrefix: '' });
    if (outcome.verdict === 'flaky') return finish(recordFlakeEvidence(outcome.cases));
    return finish(outcome.code);
  }

  const shards = packSites(plan.sites, plan.count);
  const head = baseArgs.slice(0, baseArgs.length - specs.length);
  write(`${TAG} sharding ${plan.total} case(s) across ${plan.sites.length} call site(s) into ${shards.length} invocation(s): ${shards.map((s, i) => `${i + 1}:${s.cases}c`).join(', ')}\n`);
  const outcomes = [];
  for (let i = 0; i < shards.length; i++) {
    const shard = shards[i];
    const shardOutputDir = path.join(outputDir, `shard-${i + 1}`);
    fs.mkdirSync(shardOutputDir, { recursive: true });
    const selectors = shard.sites.map((site) => `${path.join(plan.rootDir, site.file)}:${site.line}`);
    write(`${TAG} shard ${i + 1}/${shards.length}: ${shard.cases} case(s) across ${shard.sites.length} call site(s)\n`);
    const outcome = await runOne({ args: [...head, ...selectors], outputDir: shardOutputDir, idPrefix: `shard-${i + 1}`, lifecyclePrefix: `shard-${i + 1}-`, prefix: `shard ${i + 1}/${shards.length}:` });
    outcomes.push(outcome);
  }

  // Union completeness: the shards' expected-case sets must be exactly the discovery set. A case
  // missing from every shard, or claimed by two, makes the lane INCONCLUSIVE (fail closed).
  const expectedIds = outcomes.flatMap((o) => (Array.isArray(o.summary?.expectedCases) ? o.summary.expectedCases : []).map((row) => row?.id));
  const uniqueIds = new Set(expectedIds.filter((id) => typeof id === 'string' && id));
  const complete = expectedIds.length === plan.total && uniqueIds.size === plan.total && uniqueIds.size === expectedIds.length;

  writeMergedSummary(outputDir, outcomes.map((o) => o.summary));
  const rerunSummaries = outcomes.map((o) => o.rerunSummary).filter(Boolean);
  if (rerunSummaries.length) writeMergedSummary(path.join(outputDir, 'rerun'), rerunSummaries);

  const { runStatus } = readJson(path.join(outputDir, 'run-summary.json')).value || {};
  write(`${TAG} shard summary: ${shards.length} shard(s), ${expectedIds.length}/${plan.total} expected case(s) covered, runStatus ${runStatus}\n`);

  if (!complete) write(`${TAG} INCONCLUSIVE (shard coverage: ${expectedIds.length} expected row(s), ${uniqueIds.size} unique, discovery ${plan.total})\n`);
  if (outcomes.some((o) => o.verdict === 'inconclusive') || !complete) {
    return finish(3);
  }
  if (outcomes.some((o) => o.verdict === 'fail')) return finish(1);
  const flakyCases = outcomes.filter((o) => o.verdict === 'flaky').flatMap((o) => o.cases);
  if (flakyCases.length) return finish(recordFlakeEvidence(flakyCases));
  return finish(0);
  } finally {
    lifecycleRegistry.retireParentLinks();
    if (passed) fs.rmSync(lifecycleRoot, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const projects = [];
  const specs = [];
  let budgetMs;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') continue;
    if (arg === '--project') projects.push(argv[++i]);
    else if (arg.startsWith('--project=')) projects.push(arg.slice('--project='.length));
    else if (arg === '--budget-ms') budgetMs = Number(argv[++i]);
    else if (arg.startsWith('--budget-ms=')) budgetMs = Number(arg.slice('--budget-ms='.length));
    else if (arg.startsWith('--')) throw new Error(`unknown argument: ${arg}`);
    // Positional paths are Playwright file filters, passed through after the project
    // flags (ctm-render-edited runs exactly the specs the commit edited).
    else specs.push(arg);
  }
  if (!projects.length || projects.some((p) => !p)) throw new Error('usage: test-render-lane.js --project <p> [--project <p2>] [--budget-ms <n>] [<spec> ...]');
  if (budgetMs !== undefined && !(Number.isInteger(budgetMs) && budgetMs > 0)) throw new Error('--budget-ms must be a positive integer');
  // Existing behaviour when no spec paths are given: the returned object keeps its
  // exact former shape (`{ projects, budgetMs }`), so callers/tests that deep-compare
  // it are unaffected.
  return specs.length ? { projects, budgetMs, specs } : { projects, budgetMs };
}

if (require.main === module) {
  // This lane spawns Playwright DIRECTLY through test-process-launcher (not through
  // the broker), so a `npm run test:render` / `--fast` run that is not already under a lowered gate
  // lowers its own OS priority here, before the first Playwright child -- which then inherits it.
  // Non-throwing, never raises priority (tools/background-priority.js).
  require('./background-priority').lowerOwnPriority();
  let parsed;
  try { parsed = parseArgs(process.argv.slice(2)); }
  catch (error) { process.stderr.write(`${TAG} ${error.message}\n`); process.exit(2); }
  runRenderLane(parsed).then((code) => { process.exitCode = code; }).catch((error) => {
    const admission = isAdmissionError(error);
    process.stderr.write(`${admission ? formatAdmissionFailure('render-lane', error) : `${TAG} ${error.message}`}\n`);
    process.exitCode = admission ? ADMISSION_EXIT_CODE : 1;
  });
}

module.exports = {
  runRenderLane, parseArgs, rerunSkipReason, resolvePlaywrightCli,
  collectCaseSites, discoverCaseSites, packSites, resolveShardCaseCap, resolveShardCount, mergeRunSummaries,
};
