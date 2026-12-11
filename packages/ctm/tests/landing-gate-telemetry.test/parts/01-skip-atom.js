'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');



// --- a tiny scanner --------------------------------------------------------------------------
// Returns the index just past the string/comment starting at `index`, or null when `index` is
// ordinary code. Backticks honour `${ ... }` nesting so a template literal's substitution braces are
// not mistaken for the literal's end.
function skipAtom(src, index, limit) {
  const ch = src[index];
  if (ch === '/' && src[index + 1] === '/') {
    const newline = src.indexOf('\n', index);
    return newline === -1 || newline > limit ? limit : newline;
  }
  if (ch === '/' && src[index + 1] === '*') {
    const end = src.indexOf('*/', index + 2);
    return end === -1 || end + 2 > limit ? limit : end + 2;
  }
  if (ch === '"' || ch === "'") {
    let cursor = index + 1;
    while (cursor < limit) {
      if (src[cursor] === '\\') { cursor += 2; continue; }
      if (src[cursor] === ch) return cursor + 1;
      cursor += 1;
    }
    return limit;
  }
  if (ch === '`') {
    let cursor = index + 1;
    let substitutions = 0;
    while (cursor < limit) {
      if (src[cursor] === '\\') { cursor += 2; continue; }
      if (substitutions > 0) {
        if (src[cursor] === '{') substitutions += 1;
        else if (src[cursor] === '}') substitutions -= 1;
        cursor += 1;
        continue;
      }
      if (src[cursor] === '$' && src[cursor + 1] === '{') { substitutions = 1; cursor += 2; continue; }
      if (src[cursor] === '`') return cursor + 1;
      cursor += 1;
    }
    return limit;
  }
  return null;
}

// Splits the text between `open` ("(" / "{" / "[") and its match into top-level comma-separated
// arguments, ignoring commas inside brackets, strings and comments.
function splitArguments(src, open, close) {
  const parts = [];
  let current = '';
  let depth = 0;
  let index = open + 1;
  while (index < close) {
    const skipped = skipAtom(src, index, close);
    if (skipped !== null) {
      current += src.slice(index, skipped);
      index = skipped;
      continue;
    }
    const ch = src[index];
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    else if (ch === ',' && depth === 0) {
      parts.push(current);
      current = '';
      index += 1;
      continue;
    }
    current += ch;
    index += 1;
  }
  if (current.trim() !== '' || parts.length > 0) parts.push(current);
  return parts;
}

// The index of the bracket closing the one at `open`, or -1.
function matchBracket(src, open) {
  const closer = { '(': ')', '{': '}', '[': ']' }[src[open]];
  let depth = 0;
  let index = open;
  while (index < src.length) {
    const skipped = skipAtom(src, index, src.length);
    if (skipped !== null) { index = skipped; continue; }
    if (src[index] === src[open]) depth += 1;
    else if (src[index] === closer) {
      depth -= 1;
      if (depth === 0) return index;
    }
    index += 1;
  }
  return -1;
}

// The top-level property names of an object-literal source slice (`{ a: 1, ...spread, b }` -> ['a']).
function topLevelKeys(objectText) {
  const open = objectText.indexOf('{');
  const close = objectText.lastIndexOf('}');
  assert.ok(open !== -1 && close > open, `expected an object literal, got: ${objectText}`);
  return splitArguments(objectText, open, close)
    .map((part) => {
      const match = /^\s*([A-Za-z_$][\w$]*)\s*:/.exec(part);
      return match ? match[1] : null;
    })
    .filter(Boolean);
}

// Every `queue.finishJob(...)` call inside `functionName`'s body, with its already-split arguments.
function finishJobCalls(src, functionName) {
  const declaration = new RegExp(`^(?:async\\s+)?function\\s+${functionName}\\s*\\(`, 'm').exec(src);
  assert.ok(declaration, `expected a ${functionName} declaration in the source`);
  const bodyOpen = src.indexOf('{', declaration.index);
  const bodyClose = matchBracket(src, bodyOpen);
  assert.ok(bodyClose > bodyOpen, `expected ${functionName}'s body to be brace-matched`);
  const body = src.slice(bodyOpen, bodyClose + 1);

  const calls = [];
  const pattern = /queue\.finishJob\(/g;
  for (;;) {
    const found = pattern.exec(body);
    if (!found) break;
    const open = found.index + found[0].length - 1;
    const close = matchBracket(body, open);
    assert.ok(close > open, 'expected every queue.finishJob( call to be paren-matched');
    calls.push({
      line: src.slice(0, bodyOpen + found.index).split('\n').length,
      args: splitArguments(body, open, close).map((arg) => arg.trim()),
    });
  }
  return calls;
}

// ================================================================================================
// The skip-atom cases.
// ================================================================================================

function tmpRoot(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// --- Immutable batch-selection snapshots + pure replay accounting -------------------------
//
// Contract under test (module packages/ctm/lib/landing/batch-evidence, absent today):
//   buildSelectionEvidence(input) -> the single `batch-selection` row a batch writes
//   summarizeBatchEvidence(rows)  -> gate/member accounting over rows already on disk
//   compareSelectionWork(selectionSnapshot, alternatives, manifests) -> per-alternative estimates
//
// Policy pinned by these tests (the implementer must match, or the lead reconciles):
//   * structural member-list problems (duplicate or unknown member ids) THROW;
//   * known-but-incompatible obligation measurements (null median, or a shared obligation key
//     measured with different values) fall back UNIFORMLY to logical obligation counts;
//   * a missing, incomplete or wrong-tip manifest makes only the alternatives that contain that
//     member unknown (unit null, value null, non-empty reason) - never an empty test set of zero.
//
// The new module is required inside each callback, never at module scope, so a queue regression
// (no selection row emitted) can fail on its own instead of as a module-load error.

function batchEvidence() {
  return require('../../../lib/landing/batch-evidence');
}

function selectionRows(root) {
  return metricRows(root).filter((row) => row.event === 'batch-selection');
}

function inProgressIds(root, ids) {
  return ids.filter((id) => S.queue.readJob(root, id).state === 'in_progress');
}

function dispositionOf(snapshot, id) {
  const candidate = snapshot.candidates.find((entry) => entry.id === id);
  assert.ok(candidate, `candidate ${id} missing from the selection snapshot`);
  return candidate.disposition;
}

function selectionSnapshot(candidates) {
  return { candidates: candidates.map(([id, tip]) => ({ id, tip })) };
}

function obligation(key, medianCpuSeconds) {
  return { key, medianCpuSeconds };
}

function manifestFor(tip, obligations, overrides = {}) {
  return { tip, complete: true, obligations, ...overrides };
}

function selectionInput(overrides = {}) {
  return {
    selectionId: 'sel-1',
    attempt: 1,
    targetTip: 'base',
    capacity: 2,
    order: ['job-a', 'job-b'],
    jobsById: {
      'job-a': jobRecord({ id: 'job-a', branch: 'a', tip: 'tip-a', priority: 'normal' }),
      'job-b': jobRecord({ id: 'job-b', branch: 'b', tip: 'tip-b', priority: 'normal' })
    },
    runnable: ['job-a', 'job-b'],
    selected: ['job-a', 'job-b'],
    excluded: [],
    ...overrides
  };
}

// A job record shaped like the one `land submit` writes, with only the fields a case needs.
function jobRecord(overrides = {}) {
  return {
    contract: 1,
    id: 'job-1',
    branch: 'b1',
    tip: 'tip-1',
    title: 'b1: test',
    submittedBy: { session: null, pid: process.pid, cwd: '/' },
    state: 'queued',
    reason: null,
    priority: 'normal',
    priorityHistory: [],
    preemptions: 0,
    base: null,
    train: null,
    tree: null,
    verdict: null,
    conflictPreview: null,
    overlapWithTarget: [],
    timestamps: { queued: new Date().toISOString() },
    gateLog: null,
    ...overrides,
  };
}

function metricRows(root) {
  const dir = path.join(root, 'metrics');
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    /* expected: no transition has been recorded yet */
    return [];
  }
  return names.sort().flatMap((name) => fs.readFileSync(path.join(dir, name), 'utf8')
    .split('\n').filter(Boolean).map((line) => JSON.parse(line)));
}

// The batch runner destructures `loadTargetLandingConfig` at require time, so the stub must be in
// place BEFORE the module is loaded: stub, drop the cache entry, require fresh, restore via t.after.
function loadBatchRunner(t, config = S.BATCH_CONFIG) {
  const configModule = require('../../../lib/landing/config');
  const savedLoad = configModule.loadTargetLandingConfig;
  configModule.loadTargetLandingConfig = () => config;
  t.after(() => {
    configModule.loadTargetLandingConfig = savedLoad;
    delete S.__require.cache[S.BATCH_RUNNER_PATH];
  });
  delete S.__require.cache[S.BATCH_RUNNER_PATH];
  return require('../../../lib/landing/batch-runner');
}

// One `runTrain` over a two-member batch whose gate returns `reason`: no git, no processes, no
// repository — the train module's entry points are stubbed, the queue/window/metric rows are real.
async function runBatchWithReason(t, reason, count = 2) {
  const root = tmpRoot('landing-batch-invalid-');
  // The gate-first BATCH ladder is under test; under LAND_FIRST (default ON) a gate-first fallback
  // train is a singleton, so the switch is pinned OFF for this case.
  const savedLandFirst = process.env.LAND_FIRST;
  process.env.LAND_FIRST = '0';
  t.after(() => { if (savedLandFirst === undefined) delete process.env.LAND_FIRST; else process.env.LAND_FIRST = savedLandFirst; });
  S.state.ensureDirs(root);
  const batchRunner = loadBatchRunner(t);

  const members = Array.from({ length: count }, (_, i) => jobRecord({
    id: `job-${String.fromCharCode(97 + i)}`, branch: `branch-${i}`, tip: `tip-${i}`,
    state: 'in_progress', batch: { id: 'batch-1', attempt: 1 },
  }));
  for (const member of members) S.queue.enqueue(root, member);

  const observed = { gates: [], runJobs: [], lands: [], sweeps: 0, after: 0, progress: [] };
  const saved = {
    runGate: S.gate.runGate,
    buildBatchTrain: S.landingTrain.buildBatchTrain,
    matchingRefreshEntries: S.landingTrain.matchingRefreshEntries,
    trainsRoot: S.landingTrain.trainsRoot,
    trainDirFor: S.landingTrain.trainDirFor,
    targetWorktreeFor: S.landingTrain.targetWorktreeFor,
    landTrain: S.landingTrain.landTrain,
  };
  t.after(() => {
    S.gate.runGate = saved.runGate;
    S.landingTrain.buildBatchTrain = saved.buildBatchTrain;
    S.landingTrain.matchingRefreshEntries = saved.matchingRefreshEntries;
    S.landingTrain.trainsRoot = saved.trainsRoot;
    S.landingTrain.trainDirFor = saved.trainDirFor;
    S.landingTrain.targetWorktreeFor = saved.targetWorktreeFor;
    S.landingTrain.landTrain = saved.landTrain;
  });

  S.gate.runGate = async (gateCtx) => {
    observed.gates.push(gateCtx);
    return {
      verdict: 'FAIL', reason, seconds: 1.5, dirtyPaths: [],
      logPath: gateCtx.logFile, hash: 'gates-hash', selection: null, shadow: null,
    };
  };
  S.landingTrain.trainsRoot = () => ({ dir: path.join(root, 'trains') });
  S.landingTrain.trainDirFor = (trainsRoot, batchId) => path.join(trainsRoot, batchId);
  S.landingTrain.targetWorktreeFor = () => null;
  S.landingTrain.buildBatchTrain = (workdir, target, live) => ({
    kind: 'train', base: 'base-1', train: 'train-1', tree: 'tree-1', members: live, skipped: [],
  });
  S.landingTrain.matchingRefreshEntries = () => [];
  S.landingTrain.landTrain = () => {
    observed.lands.push('landTrain');
    throw new Error('an invalid batch must never reach the CAS');
  };

  batchRunner.configure({
    runJob: async (ctx, job) => { observed.runJobs.push(job.id); return S.queue.finishJob(ctx.root, job.id, { state: 'landed' }); },
    progress: (line) => observed.progress.push(line),
    submitterWorkdir: () => root,
    gateSelectionTelemetry: () => ({ mode: 'full', planBase: null, selected: 0, executed: 0, cached: 0, missReasons: {}, fallbackReason: null, intersection: null }),
    sweepConflictPreviews: () => { observed.sweeps += 1; },
    branchRef: () => 'refs/heads/main',
    delay: async () => {},
    afterTrainLanded: async () => { observed.after += 1; },
  });

  S.state.writeJsonAtomic(S.landingWindow.windowFile(root), { contract: S.state.CONTRACT, size: 8 });
  const windowBefore = S.landingWindow.readWindow(root).size;
  const results = await batchRunner.runTrain({ root, common: root, cwd: root }, members, 'tok', undefined);
  return { root, observed, results, windowBefore };
}
exports.skipAtom = skipAtom;
exports.splitArguments = splitArguments;
exports.matchBracket = matchBracket;
exports.topLevelKeys = topLevelKeys;
exports.finishJobCalls = finishJobCalls;
exports.tmpRoot = tmpRoot;
exports.batchEvidence = batchEvidence;
exports.selectionRows = selectionRows;
exports.inProgressIds = inProgressIds;
exports.dispositionOf = dispositionOf;
exports.selectionSnapshot = selectionSnapshot;
exports.obligation = obligation;
exports.manifestFor = manifestFor;
exports.selectionInput = selectionInput;
exports.jobRecord = jobRecord;
exports.metricRows = metricRows;
exports.loadBatchRunner = loadBatchRunner;
exports.runBatchWithReason = runBatchWithReason;
