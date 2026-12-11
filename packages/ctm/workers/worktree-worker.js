'use strict';

const { parentPort } = require('node:worker_threads');
const fs = require('node:fs');
const path = require('node:path');
const v8 = require('node:v8');
const { setTimeout: sleepPromise } = require('node:timers/promises');
const { boolFlag, intFlag, registerFlag } = require('../lib/env-flags');
const gitUtils = require('../git-utils');
// This worker loads its OWN copy of git-utils.js, so it also needs its OWN child-process
// census -- diagnostics_channel subscriptions are per thread and a main-thread subscriber never
// sees these spawns. Installed in the !isMainThread branch below.
const spawnAttribution = require('../lib/spawn-attribution');
const createWorktreeGitObservation = require('../lib/worktree-git-observation');
const branchInventory = require('../lib/branch-inventory');
const { createErrorSink } = require('../lib/error-sink');
const { scanReviewRoots } = require('../lib/review-root-scan');
const { lsTree } = require('../lib/review-tree-scan')(gitUtils.git);
const untrackedDiffer = require('../lib/review-untracked-diff').createReviewUntrackedDiff({ git: gitUtils.git, parseDiff: gitUtils.parseDiff });
// The ONE
// lossless project-entry decoder (lib/decode-project-entry.js — backtracking existence search, then
// the transcript "cwd" fallback; memoized) and the gate-scratch predicate. Both are pure/DB-free,
// which is why this worker (never db.js) can load them.
const { decodeClaudeProjectEntry } = require('../lib/decode-project-entry');
const { isGateScratchPath } = require('../lib/review-repo-admission');

// This file runs as a worker_thread
// (CTM_WORKTREE_WORKER_PROCESS=0) or as its own forked process (default, lib/worktree-worker-client.js
// forks it). `port` is the one postMessage/on/close surface both transports share; the message
// protocol is unchanged. null means the module was require()d from the main thread — the queue
// tests do that to read the op classification tables — and the body below stays inert.
const port = parentPort
  || (typeof process.send === 'function'
    ? {
      // The callback form matters: in a forked child, process.send() on a closed channel emits
      // an unhandled 'error' and kills the process with exit code 1. With a callback the same
      // ERR_IPC_CHANNEL_CLOSED arrives here instead. A send that cannot be delivered is
      // best-effort by construction — the server that owns the channel is gone — so it is
      // dropped rather than reported. /* expected: the parent's IPC channel is closed */
      postMessage: (message) => process.send(message, undefined, (error) => { void error; }),
      on: (event, handler) => process.on(event, handler),
      // Same trap as postMessage: process.disconnect() on an already-closed channel emits an
      // unhandled 'error' and kills the process with exit code 1. /* expected: nothing to close */
      close: () => { if (process.connected) process.disconnect(); },
    }
    : null);
// A forked process is the main thread OF ITS OWN PROCESS, so `!isMainThread` cannot tell the two
// apart; a missing parentPort plus a live IPC channel does.
const forkedProcess = !parentPort && port !== null;

const errorSink = createErrorSink({ name: 'worker:worktree' });
let activeTask = null;
// The interactive task currently running INSIDE a background op's yield. activeTask
// stays the outer background op (the lane is still its), so the two are reported separately.
let activeInline = null;
let closing = false;
let enqueued = 0;
let completed = 0;
let failed = 0;
let dropped = 0;
// A queued task dropped at dequeue because its caller was already gone (see
// expiredError), and a request refused outright because the queue was at its bound.
let expired = 0;
let refused = 0;

// The serial git lane serves the waiting human first. An op a human is blocked on is
// "interactive"; everything else is "background". The class is decided HERE, from a static
// table, never by the caller — callers already disagree about budgets (the review registry
// allows 10 s per statusV2, the create flow 10 min + 30 s), so a caller-set priority drifts.
const INTERACTIVE_OPS = new Set([
  'createWorktree', 'removeWorktree', 'finishWorktree', 'mergeWorktree', 'deleteBranch',
  // The delete's inventory read + unmerged check. Its own op so a human click enqueues
  // nothing background; `listWorktrees` and `getUnmergedCommitList` stay background because
  // the registry and the panel also call them, and reclassifying hands those producers the queue.
  'prepareWorktreeRemoval',
  'recoverWorktree', 'syncWorktree', 'pushAndCreatePR', 'projectRows', 'scanRoots',
  'resolveFileReference', 'lsTree', 'resolveRef', 'getBranch',
]);
// Every other op in runOp's switch, explicitly acknowledged as background. The coverage test
// (tests/worktree-worker-queue.test.js) parses runOp's `case` labels and fails on a
// label that is in neither set (or in both), so a new op cannot be added unclassified.
const BACKGROUND_OPS_ACK = new Set([
  'listRichWorktrees', 'mainSha', 'resolveSyncTarget', 'repoFacts', 'statusV2', 'observeWorktree',
  'listWorktrees', 'gitRemoteKeys', 'richWorktreeStatusForPath', 'gatherGitFacts',
  'listReviewDocuments', 'findHtmlInWorktrees', 'getUnmergedCommitList', 'pruneGhosts',
  'syncAllWorktrees', 'resolveMainBranch', 'getDefaultReviewBase', 'getDefaultDiffStat',
  'getDiffStat', 'getDiffStatVsRef', 'bestOfDiff', 'untrackedDiff', 'untrackedCount',
  '__testSleep', // test-only op — see runOp's case; unreachable outside the test env gate
]);

function opClass(op, payload = {}) {
  // Test-only: the queue tests need both classes out of one op name (`__testSleep`).
  if (op === '__testSleep' && payload?.interactive === true) return 'interactive';
  return INTERACTIVE_OPS.has(op) ? 'interactive' : 'background';
}

// Two FIFO queues, drained interactive-first. One lane, so there is no preemption and the
// worst case for a human op is the one op already running.
const queues = { interactive: [], background: [] };
const { observeWorktree } = createWorktreeGitObservation({
  git: (cwd, args, options = {}) => gitUtils.git(cwd, args, { ...options, env: gitUtils._gitProbeEnv() }),
  gitStrict: (cwd, args, options = {}) => gitUtils.gitStrict(cwd, args, { ...options, env: gitUtils._gitProbeEnv() }),
  parseStatusPorcelainV2: gitUtils.parseStatusPorcelainV2,
  resolveMainBranch: gitUtils.resolveMainBranch,
});

function serializeError(error) {
  return {
    message: error?.message || String(error || 'worktree worker error'),
    code: error?.code,
    statusCode: error?.statusCode,
    payload: error?.payload,
    stage: error?.stage,
    // `prepareWorktreeRemoval` tags which step threw ('inventory'|'unmerged'); the API picks
    // its 502 code from it, so it has to survive the worker boundary like every other field.
    step: error?.step,
    branch: error?.branch,
    worktreePath: error?.worktreePath,
    timeoutMs: error?.timeoutMs,
    timedOut: error?.timedOut === true,
    cancelled: error?.cancelled === true,
    cleanup: error?.cleanup,
    // Set by the recycling refusal so the client knows the retry is safe (and only once).
    retryable: error?.retryable === true,
  };
}

function unsupportedOpError(op) {
  const error = new Error(`Unsupported worktree worker op: ${op}`);
  error.code = 'CTM_WORKTREE_OP_UNSUPPORTED';
  return error;
}

// The queue's refusal. A caller that is refused is answered at ONCE (it never waits behind the
// lane), so a flooded worker sheds load with a typed error its client already maps to 503
// (lib/worktree-worker-client.js + server/parts/06-run-ctm.js) instead of growing the heap until
// the process dies and every in-flight request fails with CTM_WORKTREE_WORKER_EXIT.
function queueFullError(limit) {
  return Object.assign(new Error(`Worktree worker queue is full (${limit} waiting)`), {
    code: 'CTM_WORKTREE_WORKER_QUEUE_FULL',
    limit,
  });
}

// A queued task whose caller is already gone (its client-side deadline has passed, and the
// `cancel` that normally removes it either never arrived or arrived for a different worker
// generation) is dropped at dequeue instead of being run for nobody. Distinct from
// `cancelledError` (the caller asked): this one the CALLER never sees, it is telemetry.
function expiredError() {
  return Object.assign(new Error('Worktree worker request expired before it was dequeued'), {
    code: 'CTM_WORKTREE_WORKER_EXPIRED',
    expired: true,
  });
}

// The one shape a task that will never run is answered with. The client deletes its
// pending entry BEFORE it posts `cancel` (lib/worktree-worker-client.js:99-104,117), so this
// answer is simply ignored there; it exists for a caller that is still waiting.
function cancelledError() {
  return Object.assign(new Error('Worktree worker request cancelled'), {
    code: 'CTM_WORKTREE_WORKER_CANCELLED',
    cancelled: true,
  });
}

// The queue's depth bound, on the INTERACTIVE class — the requests a person or an HTTP caller is
// already blocked on, and the class the big payloads travel in: `projectRows` decodes
// `~/.claude/projects` (thousands of entries on a long-lived box) and every WAITING request holds
// its own copy of that entry list. This worker runs under a fixed `--max-old-space-size`
// (packages/shared/memory-profile.js 'ctm.worktreeWorker'), so an interactive queue that grows with
// the arrival rate ends in "FATAL ERROR: Reached heap limit" and takes the whole lane down with it
// (every in-flight caller then fails with CTM_WORKTREE_WORKER_EXIT). Background ops are left
// unbounded exactly as before: their payloads are small git queries, and the 2,500-deep background
// storm is a load shape the lane already handles (tests/worktree-worker-queue.test.js).
// Past the bound an interactive request is refused at once with CTM_WORKTREE_WORKER_QUEUE_FULL —
// the caller already maps that to a 503 — so the lane sheds load instead of dying.
// 0 or a negative value keeps the pre-bound behaviour (no refusal).
registerFlag('CTM_WORKTREE_WORKER_MAX_INTERACTIVE_QUEUE', {
  kind: 'int',
  default: 256,
  desc: 'Most INTERACTIVE requests the worktree worker will hold waiting behind the running op '
    + 'before it refuses new ones with CTM_WORKTREE_WORKER_QUEUE_FULL. 0 disables the refusal. '
    + 'Bounds the heap a burst of /api/projects-class reads can cost the lane, whose heap cap is fixed.',
  expires: null,
});

function maxInteractiveQueueDepth() {
  const value = Number(intFlag('CTM_WORKTREE_WORKER_MAX_INTERACTIVE_QUEUE', 256));
  if (!Number.isFinite(value) || value <= 0) return 0; // 0 = unbounded
  return Math.floor(value);
}

// The idle heap recycle. A long-lived worker's heap can grow with work that outlives the ops that
// produced it, and a heap that reaches the V8 limit aborts the process mid-request — taking every
// in-flight caller down with CTM_WORKTREE_WORKER_EXIT. Rather than risk an abrupt exit during a
// request, the worker recycles ITSELF while it is idle: it posts `recycling`, answers anything
// that still arrives with CTM_WORKTREE_WORKER_RECYCLING, and exits 0, so the client re-forks a fresh
// worker on the next call. `used_heap_size / heap_size_limit` is the trigger — a live heap past the
// threshold survives a `globalThis.gc()` (see maybeRecycleIdleHeap), so ordinary garbage never
// recycles. 0 disables; any other value is clamped to 50..95.
registerFlag('CTM_WORKTREE_WORKER_HEAP_RECYCLE_PCT', {
  kind: 'int',
  default: 75,
  desc: 'Idle heap-recycle threshold for the worktree worker, as a percentage of heap_size_limit. '
    + 'When the worker is idle and used_heap_size/heap_size_limit is at or above this, it posts '
    + '`recycling` (reason heap), answers late requests with CTM_WORKTREE_WORKER_RECYCLING and exits 0, '
    + 'so the client re-forks before V8 aborts it mid-request. 0 disables; clamped to 50..95.',
  expires: null,
});

function heapRecyclePct() {
  const value = Number(intFlag('CTM_WORKTREE_WORKER_HEAP_RECYCLE_PCT', 75));
  if (!Number.isFinite(value) || value === 0) return 0; // 0 = disabled
  return Math.min(95, Math.max(50, Math.floor(value)));
}

const MIB = 1024 * 1024;
// The per-op growth map is clamped so a botched op-name source can never grow it without bound; the
// runOp switch names far fewer than this.
const OP_HEAP_MAX_KEYS = 64;
// How long the worker stays alive after posting `recycling`, so a request racing into the window is
// answered with CTM_WORKTREE_WORKER_RECYCLING instead of hanging on a closed channel.
const RECYCLE_EXIT_GRACE_MS = 100;
// The idle backstop: besides the check after every op, the worker looks at its own heap on this
// unref'd interval, so a lane that goes idle and stays idle still recycles.
const HEAP_RECYCLE_INTERVAL_MS = 5000;

const opHeapGrowth = new Map();
let peakUsedBytes = 0;
let recycleStarted = false;
let recycleTimer = null;

function round1(value) {
  return Math.round(Number(value) * 10) / 10;
}

// The one heap reader, so `peakUsedMb` records every sample the worker takes (status, per-op growth,
// the idle check).
function usedHeapBytes() {
  const used = Number(v8.getHeapStatistics().used_heap_size) || 0;
  if (used > peakUsedBytes) peakUsedBytes = used;
  return used;
}

function heapLimitBytes() {
  return Number(v8.getHeapStatistics().heap_size_limit) || 0;
}

function heapUsedPct() {
  const limit = heapLimitBytes();
  if (!(limit > 0)) return 0;
  return (usedHeapBytes() / limit) * 100;
}

// `growth` is after-before, clamped at 0 (a shrinking heap is not negative growth). The map is keyed
// by the op name and bounded by OP_HEAP_MAX_KEYS.
function recordOpHeap(op, beforeBytes, afterBytes) {
  const growthMb = Math.max(0, (afterBytes - beforeBytes) / MIB);
  let entry = opHeapGrowth.get(op);
  if (!entry) {
    if (opHeapGrowth.size >= OP_HEAP_MAX_KEYS) return;
    entry = { count: 0, maxGrowthMb: 0, totalGrowthMb: 0 };
    opHeapGrowth.set(op, entry);
  }
  entry.count += 1;
  if (growthMb > entry.maxGrowthMb) entry.maxGrowthMb = growthMb;
  entry.totalGrowthMb += growthMb;
}

function topOpGrowth(limit) {
  return [...opHeapGrowth.entries()]
    .map(([op, entry]) => ({
      op,
      count: entry.count,
      maxGrowthMb: round1(entry.maxGrowthMb),
      totalGrowthMb: round1(entry.totalGrowthMb),
    }))
    .sort((left, right) => right.totalGrowthMb - left.totalGrowthMb)
    .slice(0, limit);
}

function isWorkerIdle() {
  return !activeTask && !activeInline
    && queues.interactive.length === 0 && queues.background.length === 0;
}

// The typed answer for a task that arrives after the worker committed to recycling. The client maps
// this code to a single retry on the fresh worker, so the caller never sees a failure.
function recyclingError() {
  return Object.assign(new Error('Worktree worker is recycling'), {
    code: 'CTM_WORKTREE_WORKER_RECYCLING',
    retryable: true,
  });
}

function answerRecycling(requestId) {
  try {
    port.postMessage({
      type: 'response',
      requestId,
      error: serializeError(recyclingError()),
      status: status(),
    });
  } catch (_) { /* expected: the parent port is already closed during recycle */ }
}

// Post `recycling`, stop taking work, and exit 0 after a short flush grace. A request racing into the
// window is answered CTM_WORKTREE_WORKER_RECYCLING by the message handler; after the grace the port
// closes (the same graceful path a `close` uses) and the process exits 0.
function recycleForHeap() {
  if (recycleStarted) return;
  recycleStarted = true;
  closing = true;
  if (recycleTimer) { clearInterval(recycleTimer); recycleTimer = null; }
  const usedMb = round1(usedHeapBytes() / MIB);
  const limitMb = round1(heapLimitBytes() / MIB);
  const pct = limitMb > 0 ? Math.round((usedMb / limitMb) * 100) : 0;
  const uptimeS = Math.round(process.uptime());
  const top = topOpGrowth(5).map(entry => `${entry.op}:${entry.totalGrowthMb}`).join(',');
  // eslint-disable-next-line no-console
  console.error(`[worktree-worker] heap recycle used=${usedMb} limit=${limitMb} pct=${pct} uptimeS=${uptimeS} top=${top}`);
  try { port.postMessage({ type: 'recycling', reason: 'heap', status: status() }); }
  catch (_) { /* expected: the parent port is already closed during shutdown */ }
  setTimeout(() => {
    try { port.close(); } catch (_) { /* expected: the parent port is already closed during shutdown */ }
    process.exit(0);
  }, RECYCLE_EXIT_GRACE_MS);
}

// Called after every op settles (and from the idle interval). Recycles only a genuinely IDLE lane
// whose LIVE heap is past the threshold: one gc() first, so a heap that is merely uncollected
// garbage is reclaimed rather than recycled away from under the next caller.
function maybeRecycleIdleHeap() {
  if (recycleStarted || closing) return;
  const threshold = heapRecyclePct();
  if (threshold <= 0) return;
  if (!isWorkerIdle()) return;
  if (heapUsedPct() < threshold) return;
  if (typeof globalThis.gc === 'function') {
    try { globalThis.gc(); } catch (_) { /* expected: gc is best-effort; the recycle proceeds regardless */ }
    if (heapUsedPct() < threshold) return;
  }
  recycleForHeap();
}

// How far past its deadline a queued task must be before the lane treats its caller as gone. The
// client cancels on its own timeout (lib/worktree-worker-client.js), and that cancel is what
// normally removes the task; this grace only has to cover a cancel that never arrived, and it must
// be wider than the IPC round trip so the ordinary timeout path never reports EXPIRED where the
// caller expects TIMEOUT.
const EXPIRE_GRACE_MS = 1000;

function isExpired(task, now = Date.now()) {
  const deadline = Number(task && task.deadlineMs);
  if (!Number.isFinite(deadline) || deadline <= 0) return false;
  return now > deadline + EXPIRE_GRACE_MS;
}

// Test-only op body (see runOp's `__testSleep` case): a sleep that honours the task's signal.
async function sleepHonoringSignal(ms, signal) {
  if (signal?.aborted) throw cancelledError();
  try {
    await sleepPromise(Math.max(0, Number(ms) || 0), undefined, { signal });
  } catch (err) {
    if (err?.name === 'AbortError') throw cancelledError();
    throw err;
  }
}

registerFlag('CTM_WORKTREE_WORKER_TEST_OPS', {
  kind: 'bool',
  default: false,
  desc: 'Test-only: enable the __testSleep fake op in the worktree worker so the queue tests '
    + 'drive workers/worktree-worker.js without git. Requires NODE_ENV=test as well; never set outside tests.',
  expires: null,
});

function testOpsEnabled() {
  return process.env.NODE_ENV === 'test' && boolFlag('CTM_WORKTREE_WORKER_TEST_OPS', false);
}

function status() {
  const heads = [queues.interactive[0], queues.background[0]].filter(Boolean);
  return {
    active: activeTask?.op || '',
    activeClass: activeTask?.taskClass || '',
    activeInline: activeInline?.op || '',
    queued: queues.interactive.length + queues.background.length,
    queuedInteractive: queues.interactive.length,
    queuedBackground: queues.background.length,
    oldestQueuedMs: heads.length
      ? Math.max(0, Date.now() - Math.min(...heads.map(task => task.enqueuedAt)))
      : 0,
    enqueued,
    completed,
    failed,
    dropped,
    expired,
    refused,
    maxInteractiveQueue: maxInteractiveQueueDepth(),
    // The heap the idle recycle watches, and the ops that grew it. `peakUsedMb` is the high-water
    // mark of every sample this worker took; `opHeapGrowth` is the top 8 ops by total growth.
    heap: {
      usedMb: round1(usedHeapBytes() / MIB),
      limitMb: round1(heapLimitBytes() / MIB),
      peakUsedMb: round1(peakUsedBytes / MIB),
      recycleAtPct: heapRecyclePct(),
    },
    opHeapGrowth: topOpGrowth(8),
    errors: errorSink.snapshot(),
    ...gitUtils._getGitProbeMetrics(),
    // This thread's own child-process census. Rides the status object that is already
    // attached to every message and mirrored into the client's getStatus(), so it reaches the
    // main thread with no new message type.
    spawns: spawnAttribution.snapshot(),
  };
}

async function runOp(op, payload = {}, context = {}) {
  const cwd = payload.cwd;
  switch (op) {
    case 'listRichWorktrees': {
      gitUtils._resetGitProbeMetrics();
      // The 55 s inventory is the one op that yields. The hook rides in the existing
      // opts object, so every other caller of listRichWorktrees is untouched.
      const worktrees = await gitUtils.listRichWorktrees(cwd, {
        ...(payload.opts || {}), yieldToInteractive: context.yieldToInteractive,
      });
      const mainSha = await gitUtils.git(cwd, ['rev-parse', '--verify', '--quiet', 'main'])
        .then(value => String(value || '').trim()).catch(() => '');
      return { worktrees, mainSha, metrics: gitUtils._getGitProbeMetrics() };
    }
    case 'mainSha': {
      const mainSha = await gitUtils.git(cwd, ['rev-parse', '--verify', '--quiet', 'main'])
        .then(value => String(value || '').trim()).catch(() => '');
      return { mainSha };
    }
    case 'resolveSyncTarget': {
      const rows = await gitUtils.listWorktrees(cwd);
      const basic = rows.find(row => row.branch === payload.branch);
      if (!basic) return { worktree: null };
      const rich = await gitUtils.richWorktreeStatusForPath(basic.path, {
        mainBranch: payload.mainBranch || 'main',
      });
      const repoRoot = rows.find(row => row.isMain)?.path || cwd;
      return { worktree: rich ? { ...rich, head: basic.head || rich.head || '' } : { ...basic }, repoRoot };
    }
    case 'getBranch':
      return { branch: await gitUtils.getBranch(cwd) };
    case 'repoFacts':
      // One spawn: toplevel/absolute-git-dir/git-common-dir in a single rev-parse call
      // (Review Hub admission). Not-a-repo is an expected answer (all null), not a
      // worker failure — the admission filter treats it as reason:'not-git'.
      try {
        const out = await gitUtils.git(cwd, ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir']);
        const lines = String(out || '').trim().split('\n').filter(Boolean);
        // --git-common-dir (unlike --absolute-git-dir) is only absolute when it points
        // OUTSIDE cwd's own .git (i.e. a linked worktree); for a primary repo git prints
        // the relative ".git", which must be resolved against cwd before comparing it to
        // the absolute gitDir — otherwise every primary repo looks like a worktree.
        const commonDir = lines[2] ? path.resolve(cwd, lines[2]) : null;
        return { toplevel: lines[0] || null, gitDir: lines[1] || null, commonDir };
      } catch {
        return { toplevel: null, gitDir: null, commonDir: null }; /* expected: cwd is not a git repo */
      }
    case 'statusV2':
      // Review Hub statusV2: one porcelain=v2 spawn per refresh, cached by the
      // registry on a git-dir key — never called on the snapshot/read path.
      return await gitUtils.statusPorcelainV2(cwd);
    case 'observeWorktree':
      return { observation: await observeWorktree(cwd, payload.integrationBaseRef, { collectMemoryRemote: payload.collectMemoryRemote === true }) };
    case 'listWorktrees':
      return { worktrees: await gitUtils.listWorktrees(cwd) };
    case 'gitRemoteKeys': {
      // Remote machine hub: normalized origin key per /api/projects path ('' for a
      // non-repo), so a hub can match the same repo across machines. Cached in git-utils.
      const rows = (Array.isArray(payload.paths) ? payload.paths : []).map(p => ({ path: p }));
      await gitUtils.attachGitRemoteKeys(rows);
      return { keys: Object.fromEntries(rows.map(row => [row.path, row.gitRemoteKey || ''])) };
    }
    case 'projectRows': {
      // Remote hub follow-ups: the /api/projects rows for
      // `$HOME/.claude/projects`. Claude encodes EVERY non-alphanumeric character of a project's
      // cwd as '-', so the old main-thread `entry.replace(/-/g,'/')` named a path that does not
      // exist for most of the lead's entries (a slow cold walk — hence this op).
      // Per entry, in input order: decode with the lossless decoder, keep the row only when the
      // decoded path really is a directory and is not one of the gate's own scratch checkouts,
      // then attach the same normalized origin key the gitRemoteKeys op uses. The entry (not the
      // decoded path) stays the row id, so the client's project identity is unchanged.
      const rows = [];
      for (const entry of Array.isArray(payload.entries) ? payload.entries : []) {
        const projectPath = decodeClaudeProjectEntry(entry);
        let isDirectory = false;
        try { isDirectory = fs.statSync(projectPath).isDirectory(); }
        catch { /* expected: a decoded path that is gone (or that never existed) is simply not listed */ }
        if (!isDirectory || isGateScratchPath(projectPath)) continue;
        rows.push({ id: entry, path: projectPath, exists: true });
      }
      await gitUtils.attachGitRemoteKeys(rows);
      return { rows: rows.map(row => ({ id: row.id, path: row.path, exists: true, gitRemoteKey: row.gitRemoteKey || '' })) };
    }
    case 'scanRoots':
      // Review Hub root feed: fs-only depth-limited walk, no
      // git at all — a candidate is any directory containing a `.git` entry (file or dir,
      // covers both a primary repo and a linked worktree); descent stops there. Never
      // descends into node_modules/.cache/other dot-dirs; `.claude/worktrees`,
      // `.memda/worktrees`, and `.worktrees` are "free" hops (they don't consume the depth
      // budget) so a worktree nested under one of those is still found within depth 2 of
      // real navigation. Capped at 500 candidates per root.
      return { candidates: await scanReviewRoots(payload.roots, payload.depth) };
    case 'lsTree':
      // Review Hub whole-repo tree: one-line delegation to
      // lib/review-tree-scan.js; changedPaths (route's cached status registry) rides along so
      // the worker can hash their REAL working-tree blobs in the same call.
      return await lsTree(cwd, payload.ref, undefined, payload.changedPaths);
    case 'richWorktreeStatusForPath':
      return { worktree: await gitUtils.richWorktreeStatusForPath(payload.worktreePath, payload.opts || {}) };
    case 'gatherGitFacts':
      return await branchInventory.gatherGitFacts(cwd, gitUtils.git, payload.mainBranch || 'main');
    case 'listReviewDocuments': {
      // html/htm added so design docs render through the Docs tab, not just
      // Markdown/text. Errors REPORT (never swallow to '' — a sibling bug: a git error
      // on ONE of the two ls-files calls used to silently look like "zero documents").
      const globs = ['*.md', '*.markdown', '*.mdown', '*.txt', '*.html', '*.htm'];
      const [trackedResult, untrackedResult] = await Promise.allSettled([
        gitUtils.git(cwd, ['ls-files', '-z', ...globs]),
        gitUtils.git(cwd, ['ls-files', '-z', '--others', '--exclude-standard', ...globs]),
      ]);
      const failures = [trackedResult, untrackedResult]
        .filter((r) => r.status === 'rejected')
        .map((r) => (r.reason && r.reason.message) || String(r.reason));
      const tracked = trackedResult.status === 'fulfilled' ? trackedResult.value : '';
      const untracked = untrackedResult.status === 'fulfilled' ? untrackedResult.value : '';
      const paths = [...new Set(`${tracked}\0${untracked}`.split('\0').filter(Boolean))].slice(0, 2000);
      if (failures.length && !paths.length) {
        return { documents: [], total: 0, error: failures.join('; ') };
      }
      const kindForPath = (relativePath) => {
        const ext = path.extname(relativePath).toLowerCase();
        if (ext === '.html' || ext === '.htm') return 'html';
        if (ext === '.txt') return 'txt';
        return 'md';
      };
      const documents = await gitUtils._mapWorktreesBounded(paths, async (relativePath) => {
        let mtime = 0;
        try { mtime = (await fs.promises.stat(path.join(cwd, relativePath))).mtimeMs; } catch {}
        return {
          path: relativePath,
          name: path.basename(relativePath),
          dir: path.dirname(relativePath),
          kind: kindForPath(relativePath),
          mtime,
        };
      }, { concurrency: 16 });
      documents.sort((left, right) => right.mtime - left.mtime);
      return { documents, total: paths.length, truncated: paths.length >= 2000 };
    }
    case 'findHtmlInWorktrees': {
      const want = String(payload.relPath || '').replace(/^\.?\//, '');
      if (!want) return { found: '', root: '' };
      const result = await runOp('resolveFileReference', {
        cwd, requestedPath: want, maxRoots: 20, maxCandidates: 100,
      });
      const exact = (result.candidates || []).filter(row => row.matchKind === 'exact');
      const hit = exact.length === 1 ? exact[0] : null;
      return hit ? { found: path.join(hit.root, hit.path), root: hit.root } : { found: '', root: '' };
    }
    case 'resolveFileReference': {
      const requested = String(payload.requestedPath || '').replace(/^\.\//, '');
      if (!requested) return { candidates: [], searchedScopes: [], complete: true };
      const budgetMs = Math.max(100, Math.min(2000, Number(payload.budgetMs || 2000)));
      const deadline = Date.now() + budgetMs;
      let rows;
      try {
        rows = await gitUtils.listWorktrees(cwd, {
          timeoutMs: budgetMs, signal: context.signal, operation: 'resolveFileReference:worktrees',
        });
      } catch (error) {
        return { candidates: [], searchedScopes: [], authorizedScopes: [], complete: false, degraded: [{ root: cwd, reason: error?.code || 'worktree-list-failed' }] };
      }
      if (path.isAbsolute(requested)) {
        // An absolute path names its own worktree: pick the one that contains it instead of
        // scanning, so the maxRoots cut cannot drop the owning checkout in a repo with many worktrees.
        const real = async (p) => { try { return await fs.promises.realpath(p); } catch { /* expected: path may not exist yet; the caller walks up to an existing ancestor */ return null; } };
        let probe = path.resolve(requested);
        let realProbe = null;
        while (!(realProbe = await real(probe)) && path.dirname(probe) !== probe) probe = path.dirname(probe);
        const rest = path.relative(probe, path.resolve(requested));
        if (realProbe && rest) realProbe = path.join(realProbe, rest);
        const within = (root, target) => !!target && (target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep));
        let best = null;
        let bestLen = -1;
        for (const row of rows) {
          const lexical = path.resolve(row.path);
          const realRoot = await real(row.path);
          const hit = within(lexical, path.resolve(requested)) || (realRoot && within(realRoot, realProbe));
          const len = hit ? Math.max(lexical.length, realRoot ? realRoot.length : 0) : -1;
          if (len > bestLen) { best = row; bestLen = len; }
        }
        if (!best) return { candidates: [], searchedScopes: [], authorizedScopes: [], complete: true, degraded: [] };
        const searched = [best.path];
        if (path.resolve(cwd) !== path.resolve(best.path)) searched.push(cwd);
        return { candidates: [], searchedScopes: searched, authorizedScopes: [best.path], complete: true, degraded: [] };
      }
      const maxRoots = Math.max(1, Number(payload.maxRoots || 20));
      const maxCandidates = Math.max(1, Number(payload.maxCandidates || 100));
      const ordered = rows.slice().sort((a, b) => {
        if (path.resolve(a.path) === path.resolve(cwd)) return -1;
        if (path.resolve(b.path) === path.resolve(cwd)) return 1;
        return Number(Boolean(a.isMain)) - Number(Boolean(b.isMain));
      }).slice(0, maxRoots);
      const candidates = [];
      const visitedRoots = [];
      const authorizedScopes = [];
      const degraded = [];
      let hitCandidateCap = false;
      let hitTimeBudget = false;
      for (const row of ordered) {
        if (context.signal?.aborted) {
          throw Object.assign(new Error('Reference search cancelled'), { code: 'CTM_WORKTREE_WORKER_CANCELLED' });
        }
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) { hitTimeBudget = true; break; }
        visitedRoots.push(row.path);
        let listing;
        try {
          listing = await gitUtils.git(
            row.path,
            ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
            { timeoutMs: remainingMs, signal: context.signal, operation: 'resolveFileReference' },
          );
        }
        catch (error) { degraded.push({ root: row.path, reason: error?.code || 'git-list-failed' }); continue; }
        authorizedScopes.push(row.path);
        for (const rel of String(listing).split('\0').filter(Boolean)) {
          const kind = rel === requested ? 'exact' : rel.endsWith('/' + requested) ? 'suffix' : path.basename(rel) === path.basename(requested) ? 'basename' : '';
          if (!kind || (payload.extensions && !payload.extensions.includes(path.extname(rel).toLowerCase()))) continue;
          candidates.push({ path: rel, root: row.path, worktree: row.path, branch: row.branch || '', matchKind: kind });
          if (candidates.length >= maxCandidates) { hitCandidateCap = true; break; }
        }
        if (hitCandidateCap) break;
      }
      if (hitTimeBudget) degraded.push({ root: cwd, reason: 'search-budget-exhausted' });
      return { candidates, searchedScopes: visitedRoots, authorizedScopes, complete: ordered.length === rows.length && !hitCandidateCap && !hitTimeBudget && degraded.length === 0, degraded };
    }
    case 'createWorktree': {
      const options = payload.options || {};
      return await gitUtils.createWorktree(cwd, payload.name, payload.baseBranch, {
        namespace: options.namespace,
        createTimeoutMs: options.createTimeoutMs,
        signal: context.signal,
        onProgress: context.emitProgress,
      });
    }
    case 'mergeWorktree': {
      const targetBranch = payload.targetBranch || 'main';
      const check = await gitUtils.mergeWorktreePreCheck(cwd, payload.branch, targetBranch);
      if (check.conflicts) return { conflicts: true, merged: false };
      return await gitUtils.mergeWorktree(cwd, payload.branch, targetBranch, payload.strategy);
    }
    case 'finishWorktree':
      return await gitUtils.finishWorktree(cwd, payload.branch, payload.options || {});
    case 'removeWorktree':
      return await gitUtils.removeWorktree(cwd, payload.worktreePath, payload.deleteBranch === true, { force: payload.force !== false });
    case 'deleteBranch':
      return await gitUtils.deleteBranch(cwd, payload.branch, payload.force === true);
    case 'getUnmergedCommitList':
      return { commits: await gitUtils.getUnmergedCommitList(cwd, payload.branch, payload.baseBranch || 'main') };
    case 'prepareWorktreeRemoval': // Interactive; reads name/worktreePath/checkUnmerged/baseBranch
      return await gitUtils.prepareWorktreeRemoval(cwd, payload);
    case 'pruneGhosts':
      return await gitUtils.pruneGhosts(cwd);
    case 'recoverWorktree':
      return await gitUtils.recoverWorktree(cwd, payload.selector || {});
    case 'pushAndCreatePR':
      return await gitUtils.pushAndCreatePR(cwd, payload.branch, payload.options || {});
    case 'syncWorktree':
      return await gitUtils.syncWorktree(cwd, payload.branch, payload.strategy, payload.options || {});
    case 'syncAllWorktrees':
      return await gitUtils.syncAllWorktrees(cwd, payload.strategy, {
        ...(payload.options || {}),
        worktrees: Array.isArray(payload.worktrees) ? payload.worktrees : undefined,
      });
    case 'resolveMainBranch':
      return { mainBranch: await gitUtils.resolveMainBranch(cwd) };
    case 'getDefaultReviewBase':
      return { reviewBase: await gitUtils.getDefaultReviewBase(cwd) };
    case 'getDefaultDiffStat':
      return { diffStat: await gitUtils.getDefaultDiffStat(cwd) };
    case 'getDiffStat':
      return { files: await gitUtils.getDiffStat(cwd, payload.baseRef) };
    case 'getDiffStatVsRef':
      return { files: await gitUtils.getDiffStatVsRef(cwd, payload.ref) };
    case 'resolveRef': {
      const ref = String(payload.ref || 'HEAD');
      const sha = await gitUtils.git(cwd, ['rev-parse', '--verify', `${ref}^{commit}`]);
      return { sha: String(sha || '').trim() };
    }
    case 'bestOfDiff': {
      const ref = String(payload.ref || 'HEAD');
      const [diff, files, untrackedRaw] = await Promise.all([
        gitUtils.git(cwd, ['diff', '--relative', '-U5', ref], 5 * 1024 * 1024),
        gitUtils.getDiffStatVsRef(cwd, ref),
        gitUtils.git(cwd, ['ls-files', '-z', '--others', '--exclude-standard'], 1024 * 1024),
      ]);
      const tracked = new Set((Array.isArray(files) ? files : []).map(file => String(file.path || '')));
      const untracked = String(untrackedRaw || '').split('\0').filter(Boolean).slice(0, 1000);
      const allFiles = Array.isArray(files) ? files.slice() : [];
      for (const relativePath of untracked) {
        if (!tracked.has(relativePath)) allFiles.push({ path: relativePath, additions: null, deletions: null, untracked: true });
      }
      const untrackedNotice = untracked.length
        ? `\n${untracked.map(relativePath => `diff --git a/${relativePath} b/${relativePath}\nnew untracked file (content omitted until added)\n`).join('')}`
        : '';
      return { diff: String(diff || '') + untrackedNotice, files: allFiles, untrackedCount: untracked.length };
    }
    case 'untrackedDiff':
      // Review page untracked-as-new-file-diffs: one
      // ls-files listing + bounded per-file `diff --no-index /dev/null <path>` work,
      // all read-only, parsed into the same parseDiff row shape as tracked diffs.
      return untrackedDiffer.untrackedDiff(cwd, payload || {});
    case 'untrackedCount':
      return { total: (await untrackedDiffer.listUntracked(cwd)).length };
    case '__testSleep':
      return await runTestSleep(op, payload, context);
    default:
      throw unsupportedOpError(op);
  }
}

// Test-only op body, split out of runOp (function-size budget): see the case label above.
//
// Module-level heap sink for the heap-recycle test: `payload.retainMb` allocates that many MB of
// SMI-array (counted by v8.getHeapStatistics().used_heap_size, unlike a Buffer, which is external)
// and keeps it reachable for the life of the process. `payload.churnMb` allocates the same and lets
// it go, so the recycle test can prove a heap reclaimed by gc() does NOT recycle. Reachable only
// under testOpsEnabled(), like the sleep this op is.
const TEST_HEAP_SINK = [];

function allocateTestHeapMb(mb) {
  const entries = Math.max(0, Math.floor(Number(mb) || 0)) * (MIB / 8);
  return new Array(entries).fill(0);
}

async function runTestSleep(op, payload, context) {
  // Test-only (tests/worktree-worker-queue.test.js): drives the
  // real queue of THIS file without touching git. Off unless NODE_ENV=test and
  // CTM_WORKTREE_WORKER_TEST_OPS=1, where the op is otherwise unsupported.
  if (!testOpsEnabled()) throw unsupportedOpError(op);
  context.emitProgress?.({ stage: 'test-start', tag: payload.tag });
  if (payload.retainMb) TEST_HEAP_SINK.push(allocateTestHeapMb(payload.retainMb));
  if (payload.churnMb) {
    const block = allocateTestHeapMb(payload.churnMb);
    void block.length; // released here; a full gc reclaims it (the "garbage alone does not recycle" case)
  }
  if (payload.crash) {
    if (payload.crashAfterMs) await sleepHonoringSignal(payload.crashAfterMs, context.signal);
    // Test-only crash seam: SIGABRT the worker so the client's exit path (and its inflight log) can
    // be observed. Never reachable outside the test env gate.
    process.kill(process.pid, String(payload.crash));
  }
  // Test seam: `payload.inventory` replays a fake inventory through the REAL bounded
  // mapper and the REAL yield hook, so the queue test measures the yield
  // with no repo at all. `yield:true` is what listRichWorktrees gets; `yield:false` is today's
  // non-yielding inventory the test contrasts against.
  if (payload.inventory) {
    const items = Array.from({ length: payload.inventory.items }, (_, index) => index);
    const rows = await gitUtils._mapWorktreesBounded(items, async (index) => {
      context.emitProgress?.({ stage: 'job-start', tag: payload.tag });
      await sleepHonoringSignal(payload.inventory.ms, context.signal);
      context.emitProgress?.({ stage: 'job-end', tag: payload.tag });
      return index;
    }, {
      concurrency: payload.inventory.concurrency,
      beforeJob: payload.inventory.yield ? context.yieldToInteractive : undefined,
    });
    context.emitProgress?.({ stage: 'test-end', tag: payload.tag });
    return { tag: payload.tag, rows };
  }
  await sleepHonoringSignal(payload.ms, context.signal);
  context.emitProgress?.({ stage: 'test-end', tag: payload.tag });
  return { tag: payload.tag };

}

function postStatus() {
  try { port.postMessage({ type: 'status', status: status() }); } catch (_) {}
}

// The oldest interactive task first, otherwise the oldest background one (FIFO within a
// class). A task whose signal already aborted never starts — it is answered like a cancel and
// skipped, so a dropped caller never costs the lane real work. `interactiveOnly` is the inline
// drain: it must never reach into the background queue. A task whose caller's deadline passed while
// it waited is dropped here too (see isExpired), so a `cancel` that never arrived cannot make the
// lane run work nobody is waiting for.
function takeRunnable(interactiveOnly) {
  for (;;) {
    const task = queues.interactive.shift() || (interactiveOnly ? null : queues.background.shift());
    if (!task) return null;
    if (task.controller.signal.aborted) { answerCancelled(task); continue; }
    if (isExpired(task)) { answerExpired(task); continue; }
    return task;
  }
}

// One task's whole lifecycle: start, run, answer. pump() and the inline yield both go through
// here, so the status pushes and the completed/failed counters cannot drift apart between them.
function startTask(task) {
  const emitProgress = (event) => {
    try { port.postMessage({ type: 'progress', requestId: task.requestId, event }); } catch (_) {}
  };
  const context = { signal: task.controller.signal, emitProgress };
  // Only a background op yields. An interactive op is already the head of the queue it
  // would drain, and a mutating one must never be interrupted by the hooks it would run.
  if (task.taskClass === 'background') context.yieldToInteractive = yieldToInteractive;
  const heapBefore = usedHeapBytes();
  return Promise.resolve()
    .then(() => runOp(task.op, task.payload, context))
    .then((result) => {
      completed += 1;
      recordOpHeap(task.op, heapBefore, usedHeapBytes());
      port.postMessage({ type: 'response', requestId: task.requestId, result, status: status() });
    }, (error) => {
      failed += 1;
      recordOpHeap(task.op, heapBefore, usedHeapBytes());
      port.postMessage({ type: 'response', requestId: task.requestId, error: serializeError(error), status: status() });
    });
}

function pump() {
  if (activeTask || closing) return;
  const task = takeRunnable(false);
  if (!task) return;
  activeTask = task;
  postStatus();
  startTask(task).finally(() => {
    activeTask = null;
    postStatus();
    pump();
    maybeRecycleIdleHeap();
  });
}

// A running background op parks between two of its jobs while interactive
// work is waiting, drains that queue inline, then resumes. `waitIdle()` resolves when the mapper has
// no job in flight, so no enrichment read overlaps the human's op. activeTask stays the OUTER op —
// nothing here may call pump(), which would put a second background op beside it.
async function drainQueuedInteractive(waitIdle) {
  if (queues.interactive.length === 0) return; // an earlier parker already drained it
  await waitIdle();
  for (;;) {
    const task = takeRunnable(true);
    if (!task) return;
    activeInline = task;
    postStatus();
    try {
      await startTask(task);
    } finally {
      activeInline = null;
      postStatus();
    }
  }
}

// The gate serializes the drain: one parker drains, the others queue up behind it and find the queue
// empty. `inlinePending` counts the parked hooks plus the drain in progress, and a hook blocks on it
// even when the interactive queue is empty — that is the window between "the drainer took the task
// off the queue" and "that task settled", where a job taking the fast path would run BESIDE the
// human's op and break the no-overlap rule.
let inlineGate = Promise.resolve();
let inlinePending = 0;
function yieldToInteractive({ waitIdle }) {
  if (inlinePending === 0 && queues.interactive.length === 0) return undefined;
  inlinePending += 1;
  const drained = inlineGate
    .then(() => drainQueuedInteractive(waitIdle))
    .finally(() => { inlinePending -= 1; });
  inlineGate = drained;
  return drained;
}

// A queued task leaves its queue the moment its caller stops waiting (splice by index,
// O(queue)); the caller is answered now instead of at the front of a lane it no longer wants.
function findQueued(requestId) {
  for (const name of ['interactive', 'background']) {
    const index = queues[name].findIndex(candidate => candidate.requestId === requestId);
    if (index !== -1) return { name, index };
  }
  return null;
}

function answerCancelled(task) {
  dropped += 1;
  try {
    port.postMessage({
      type: 'response',
      requestId: task.requestId,
      error: serializeError(cancelledError()),
      status: status(),
    });
  } catch (_) { /* expected: the parent port is already closed during shutdown */ }
}

function answerExpired(task) {
  expired += 1;
  try {
    port.postMessage({
      type: 'response',
      requestId: task.requestId,
      error: serializeError(expiredError()),
      status: status(),
    });
  } catch (_) { /* expected: the parent port is already closed during shutdown */ }
}

// One shape for a request the lane refuses outright (the queue is at its bound). Like
// answerCancelled, a caller that gave up long ago simply ignores it.
function answerRefused(requestId, limit) {
  refused += 1;
  try {
    port.postMessage({
      type: 'response',
      requestId,
      error: serializeError(queueFullError(limit)),
      status: status(),
    });
  } catch (_) { /* expected: the parent port is already closed during shutdown */ }
}

function closeWhenIdle() {
  closing = true;
  queues.interactive.length = 0;
  queues.background.length = 0;
  if (activeTask) {
    setTimeout(closeWhenIdle, 10).unref?.();
    return;
  }
  try { port.postMessage({ type: 'closed' }); } catch {}
  setImmediate(() => port.close());
}

if (port) {
  // Subscribe THIS thread before the first git spawn, so the census covers the whole
  // worker lifetime. No-op when CTM_PERF_ATTRIBUTION is off.
  spawnAttribution.install({ thread: 'worktree-worker' });
  port.on('message', (message) => {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'request') {
      // The lane committed to recycling: answer at once with the typed, retryable refusal instead of
      // enqueuing work on a process that is about to exit.
      if (recycleStarted) { answerRecycling(message.requestId); return; }
      enqueued += 1;
      // The caller's own deadline travels with the request so the lane can drop it at dequeue even
      // when the cancel that normally removes it never arrives. Absent (an older client) means
      // "no deadline".
      const task = {
        requestId: message.requestId,
        op: message.op,
        payload: message.payload || {},
        controller: new AbortController(),
        enqueuedAt: Date.now(),
        deadlineMs: Number.isFinite(Number(message.deadlineMs)) ? Number(message.deadlineMs) : 0,
      };
      task.taskClass = opClass(task.op, task.payload);
      const limit = maxInteractiveQueueDepth();
      if (task.taskClass === 'interactive' && limit > 0 && queues.interactive.length >= limit) {
        answerRefused(task.requestId, limit);
        return;
      }
      queues[task.taskClass].push(task);
      pump();
    } else if (message.type === 'cancel') {
      // Cancelling the RUNNING task only aborts its controller. The lane is not freed
      // early — the next task starts when this one settles.
      if (activeTask?.requestId === message.requestId) {
        try { activeTask.controller.abort(); } catch (_) {}
        return;
      }
      // A QUEUED task is removed and answered at once.
      const queued = findQueued(message.requestId);
      if (!queued) return;
      const [task] = queues[queued.name].splice(queued.index, 1);
      answerCancelled(task);
    } else if (message.type === 'status') {
      port.postMessage({ type: 'status', status: status() });
    } else if (message.type === 'close') {
      closeWhenIdle();
    }
  });

  port.postMessage({ type: 'ready', status: status() });

  // The idle backstop. Unref'd: it must never keep the worker process alive on its own, and a worker
  // that is genuinely idle (no task, no queued work) still looks at its heap here.
  recycleTimer = setInterval(() => { maybeRecycleIdleHeap(); }, HEAP_RECYCLE_INTERVAL_MS);
  recycleTimer.unref?.();

  if (forkedProcess) {
    // The IPC channel closing means the server is gone (or asked us to stop). Stop taking work
    // and exit, so a forked worker never outlives the server process that owns its lane.
    process.on('disconnect', () => {
      closeWhenIdle();
      setImmediate(() => process.exit(0));
    });
  }
}

// The queue tests (tests/worktree-worker-queue.test.js) require this module from the
// main thread to check runOp's `case` labels against the classification tables; loaded as a
// worker thread this export is inert.
module.exports = { INTERACTIVE_OPS, BACKGROUND_OPS_ACK, opClass };
