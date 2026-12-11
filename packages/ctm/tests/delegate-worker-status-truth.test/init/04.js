'use strict';
// @test-inputs: ../../fixtures/worker-request-budgets/c0de0000.1.jsonl
const S = require('../state');
const pcontinuationFixture = require('../parts/01-continuation-fixture');
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
// The spawn lives in the helper (classify-test-tier refuses an inline child_process in a
// `tests/**.test.js` file); the engine itself runs for real against the repo it hands out.
const { makeRepoTracker } = require('../../helpers/git-repo-fixture');



// ---- The hook notice ends with the failure's next_step --------------------------------------------

test('a budget failure with a long code and message ends its notice with the failure next_step, within 400 characters', () => {
  const f = pcontinuationFixture.noticeFixture();
  const now = Date.now();
  f.addWorker('w-step', 'lead-step', now);
  // The longest realistic shape: a lease-ceiling budget stop (the ceiling wording is the
  // longest in the table) with the full class/code and used/limit evidence on the receipt.
  f.publish('w-step', 'terminal', {
    at_ms: now, status: 'failed',
    failure_class: 'budget', terminal_code: 'provider_output_budget',
    budget_used: 1048576, budget_limit: 1048576, budget_reason: 'ceiling',
    next_step: 'It used every lease it may use on progress alone: read the diff, then resume if work remains (a resume never uses a lease and is accepted while lease.headroom_requests > 0).',
  });
  const drained = f.notices.drainNotices('lead-step', { now, dbModule: f.dbModule });
  const text = drained.notices[0].text;
  assert.ok(text.length <= 400 && !text.includes('\n'), `notice must stay at or under 400 characters, got ${text.length}`);
  assert.ok(text.endsWith('It used every lease it may use on progress alone: read the diff, then resume if work remains (a resume never uses a lease and is accepted while lease.headroom_requests > 0).'), `the notice must END with the next_step, got: ${text}`);
  // The line is `Worker (<title>) (<id8>) failed: <class> <code> <used>/<limit>. <next_step>` --
  // the first 8 id characters, never the whole UUID, the failure class/code AND its budget figures,
  // a full stop before the tail, and nothing after it.
  assert.match(text, /^Worker \(w-step\) failed: budget provider_output_budget 1048576\/1048576\. It used every lease it may use on progress alone: read the diff, then resume if work remains \(a resume never uses a lease and is accepted while lease\.headroom_requests > 0\)\.$/, 'the line names class/code with its figures, then the next_step');
});

test('a receipt whose evidence predates next_step derives the identical wording from the table, never a second text', () => {
  const f = pcontinuationFixture.noticeFixture();
  const now = Date.now();
  f.addWorker('w-legacy', 'lead-legacy', now);
  // No next_step on the evidence (a receipt stored before the field existed): the notice
  // derives it from the same code/class/reason the table keys off.
  f.publish('w-legacy', 'terminal', { at_ms: now, status: 'failed', failure_class: 'budget', terminal_code: 'provider_request_budget', budget_used: 128, budget_limit: 128, budget_reason: 'no_progress' });
  const text = f.notices.drainNotices('lead-legacy', { now, dbModule: f.dbModule }).notices[0].text;
  assert.ok(text.endsWith('No file write since the last renewal: read the diff, then resume once with a corrective message or report.'), `derived wording must come from the table, got: ${text}`);
  assert.ok(text.length <= 400, `notice must stay within 400 characters, got ${text.length}`);
});

test('a notice with no failure (report_ready) keeps today\'s pointer ending', () => {
  const f = pcontinuationFixture.noticeFixture();
  const now = Date.now();
  f.addWorker('w-ready', 'lead-ready', now);
  f.publish('w-ready', 'terminal', { at_ms: now, status: 'report_ready' });
  const text = f.notices.drainNotices('lead-ready', { now, dbModule: f.dbModule }).notices[0].text;
  assert.ok(text.endsWith('. Read memda_worker_status or memda_worker_wait for details.'), `a notice with no next_step keeps the pointer ending, got: ${text}`);
  assert.ok(text.length <= 400, `notice must stay within 400 characters, got ${text.length}`);
});

test('an over-long notice trims the middle (status/code), never the trailing next_step', () => {
  const f = pcontinuationFixture.noticeFixture();
  const now = Date.now();
  const longId = 'w'.repeat(120);
  f.addWorker(longId, 'lead-long', now);
  f.publish(longId, 'terminal', {
    at_ms: now, status: 'failed',
    failure_class: 'budget', terminal_code: 'worker_deadline_exceeded',
    budget_used: 3600000, budget_limit: 3600000,
    next_step: 'Read the diff; resume once with a corrective message if the remaining work is concrete, otherwise report.',
  });
  const text = f.notices.drainNotices('lead-long', { now, dbModule: f.dbModule }).notices[0].text;
  assert.ok(text.length <= 400, `notice must stay within 400 characters even with a 120-char id, got ${text.length}`);
  assert.ok(text.endsWith('Read the diff; resume once with a corrective message if the remaining work is concrete, otherwise report.'), `the next_step is never the trimmed part, got: ${text}`);
});

test('a notice older than 24 h is dropped, not delivered', () => {
  const f = pcontinuationFixture.noticeFixture();
  const now = Date.now();
  const old = now - 25 * 3600 * 1000;
  f.addWorker('w-old', 'lead-2', old);
  f.publish('w-old', 'terminal', { at_ms: old, status: 'exited' });
  assert.deepEqual(f.notices.drainNotices('lead-2', { now, dbModule: f.dbModule }).notices, []);
  assert.equal(JSON.parse(f.rows.get('w-old').runtime_json).event_receipts[0].delivered_at_ms ?? null, null);
});

test('after a restart the undelivered notice is rebuilt from the DB and delivered once; a delivered one is not', async () => {
  const f = pcontinuationFixture.noticeFixture();
  const now = Date.now();
  f.addWorker('w-a', 'lead-3', now);
  f.addWorker('w-b', 'lead-3', now);
  f.publish('w-a', 'terminal', { at_ms: now, status: 'report_ready' });
  f.publish('w-b', 'terminal', { at_ms: now + 1, status: 'report_ready' });
  f.notices.drainNotices('lead-3', { now, dbModule: f.dbModule }).commit(); // delivers both
  await new Promise((resolve) => setImmediate(resolve));
  f.addWorker('w-c', 'lead-3', now);
  f.publish('w-c', 'terminal', { at_ms: now + 2, status: 'failed' });
  f.notices._resetForTest(); // simulated restart: fresh queue state, same DB
  assert.equal(f.notices.rebuildFromDb({ now: now + 4, dbModule: f.dbModule }), 1);
  const rebuilt = f.notices.drainNotices('lead-3', { now: now + 5, dbModule: f.dbModule }).notices;
  assert.deepEqual(rebuilt.map((n) => n.worker_id), ['w-c']);
  assert.deepEqual(f.notices.drainNotices('lead-3', { now: now + 6, dbModule: f.dbModule }).notices, []);
});

test('the hook path touches no DB in the request zone; the delivered mark lands after setImmediate', async () => {
  const f = pcontinuationFixture.noticeFixture();
  const { runInRequestZone } = require('../../../lib/main-db-census');
  const now = Date.now();
  f.addWorker('w-z', 'lead-z', now);
  f.publish('w-z', 'terminal', { at_ms: now, status: 'exited' });
  const touched = [];
  const spy = { getWorkerSession: (...a) => { touched.push('get'); return f.dbModule.getWorkerSession(...a); }, updateWorkerSession: (...a) => { touched.push('update'); return f.dbModule.updateWorkerSession(...a); }, listTerminalWorkerSessionsSince: () => { touched.push('list'); return []; } };
  const quiet = runInRequestZone({ method: 'POST', pathname: '/hook/claude/PostToolUse' }, () => f.notices.drainNotices('lead-none', { now, dbModule: spy }));
  assert.deepEqual(quiet.notices, []);
  const got = runInRequestZone({ method: 'POST', pathname: '/hook/claude/PostToolUse' }, () => {
    const drained = f.notices.drainNotices('lead-z', { now, dbModule: spy });
    drained.commit();
    return drained.notices;
  });
  assert.equal(got.length, 1);
  assert.deepEqual(touched, [], 'no DB call inside the request zone');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(touched, ['get', 'update']);
  assert.equal(JSON.parse(f.rows.get('w-z').runtime_json).event_receipts.find((r) => r.kind === 'terminal').delivered_at_ms, now);
});

test('a drain whose response never finishes re-offers the notice on the next drain; a finished one is marked delivered once', async () => {
  const f = pcontinuationFixture.noticeFixture();
  const now = Date.now();
  f.addWorker('w-f5', 'lead-f5', now);
  f.publish('w-f5', 'terminal', { at_ms: now, status: 'failed' });
  let updates = 0;
  const spy = { ...f.dbModule, updateWorkerSession: (...a) => { updates += 1; return f.dbModule.updateWorkerSession(...a); } };
  const lost = f.notices.drainNotices('lead-f5', { now, dbModule: spy });
  assert.equal(lost.notices.length, 1);
  lost.abandon(); // the hook response closed before 'finish'
  lost.commit(); // a late settle after abandon changes nothing
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(updates, 0, 'an undelivered notice is not marked delivered');
  const again = f.notices.drainNotices('lead-f5', { now, dbModule: spy });
  assert.deepEqual(again.notices.map((n) => n.worker_id), ['w-f5'], 'the next drain re-offers it');
  again.commit();
  again.commit();
  again.abandon(); // 'close' after 'finish' is a no-op
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(updates, 1);
  assert.equal(JSON.parse(f.rows.get('w-f5').runtime_json).event_receipts.find((r) => r.kind === 'terminal').delivered_at_ms, now);
  assert.deepEqual(f.notices.drainNotices('lead-f5', { now, dbModule: spy }).notices, []);
});

// ---- The live index and the Stop nudge ----

test('a started receipt lists the worker for its parent oldest first; the terminal receipt retires it', () => {
  const f = pcontinuationFixture.noticeFixture();
  f.rows.set('w-new', { ctm_session_id: 'w-new', parent_ctm_session_id: 'lead-0', generation: 1, runtime_json: '' });
  f.rows.set('w-old', { ctm_session_id: 'w-old', parent_ctm_session_id: 'lead-0', generation: 1, runtime_json: '' });
  f.publish('w-new', 'started', { at_ms: 200 });
  f.publish('w-old', 'started', { at_ms: 100 });
  assert.deepEqual(f.notices.liveWorkers('lead-0'), [
    { worker_id: 'w-old', generation: 1, at_ms: 100 },
    { worker_id: 'w-new', generation: 1, at_ms: 200 },
  ], 'oldest live worker first');
  assert.deepEqual(f.notices.liveWorkers('other-lead'), []);
  f.publish('w-old', 'terminal', { at_ms: 300, status: 'report_ready' });
  assert.deepEqual(f.notices.liveWorkers('lead-0').map((w) => w.worker_id), ['w-new']);
});

test('markWorkerLive is a no-op for anything but a started receipt with a parent and a worker id', () => {
  const notices = require('../../../lib/session-create/worker-notices');
  notices._resetForTest();
  assert.equal(notices.markWorkerLive({ kind: 'terminal', worker_id: 'w', parent_ctm_session_id: 'lead' }), null);
  assert.equal(notices.markWorkerLive({ kind: 'started', worker_id: 'w', parent_ctm_session_id: '' }), null);
  assert.equal(notices.markWorkerLive({ kind: 'started', worker_id: '', parent_ctm_session_id: 'lead' }), null);
  assert.deepEqual(notices.liveWorkers('lead'), []);
  notices._resetForTest();
});

test('a started receipt for an already-terminal generation never re-adds the worker', () => {
  const f = pcontinuationFixture.noticeFixture();
  f.rows.set('w-b', { ctm_session_id: 'w-b', parent_ctm_session_id: 'lead-b', generation: 1, runtime_json: '' });
  f.publish('w-b', 'started', { at_ms: 10 });
  assert.equal(f.notices.liveWorkers('lead-b').length, 1);
  f.publish('w-b', 'terminal', { at_ms: 20, status: 'exited' });
  assert.deepEqual(f.notices.liveWorkers('lead-b'), []);
  f.publish('w-b', 'started', { at_ms: 30 }); // the early return for an already-terminal generation
  assert.deepEqual(f.notices.liveWorkers('lead-b'), []);
});

test('a newer generation re-adds the worker; an older generation terminal never erases it', () => {
  const notices = require('../../../lib/session-create/worker-notices');
  notices._resetForTest();
  notices.markWorkerLive({ kind: 'started', worker_id: 'w-g', parent_ctm_session_id: 'lead-g', generation: 1, at_ms: 1 });
  notices.markWorkerLive({ kind: 'started', worker_id: 'w-g', parent_ctm_session_id: 'lead-g', generation: 2, at_ms: 2 });
  assert.deepEqual(notices.liveWorkers('lead-g'), [{ worker_id: 'w-g', generation: 2, at_ms: 2 }]);
  notices.enqueueNotice({ kind: 'terminal', receipt_id: 'r-g1', worker_id: 'w-g', parent_ctm_session_id: 'lead-g', generation: 1, at_ms: 3, evidence: { status: 'exited' } });
  assert.deepEqual(notices.liveWorkers('lead-g'), [{ worker_id: 'w-g', generation: 2, at_ms: 2 }], 'the gen-1 terminal leaves the gen-2 started live');
  notices.enqueueNotice({ kind: 'terminal', receipt_id: 'r-g2', worker_id: 'w-g', parent_ctm_session_id: 'lead-g', generation: 2, at_ms: 4, evidence: { status: 'exited' } });
  assert.deepEqual(notices.liveWorkers('lead-g'), []);
  notices._resetForTest();
});

test('a live worker and an empty background_tasks yield the Stop nudge naming the oldest worker', () => {
  const notices = require('../../../lib/session-create/worker-notices');
  notices._resetForTest();
  notices.markWorkerLive({ kind: 'started', worker_id: 'w-first', parent_ctm_session_id: 'lead-n', generation: 1, at_ms: 100 });
  notices.markWorkerLive({ kind: 'started', worker_id: 'w-second', parent_ctm_session_id: 'lead-n', generation: 1, at_ms: 200 });
  const nudge = notices.stopNudge('lead-n', { backgroundTasks: [], sessionCrons: [] });
  assert.ok(nudge, 'a live worker with nothing pending must nudge');
  assert.equal(nudge.text, 'Delegated worker w-first is still working (2 live) and nothing pending will wake you when it finishes. Call memda_worker_wait to keep waiting, or memda_stop_worker if you no longer need it. If you are deliberately handing back to your user with the worker still running, say so and end your turn again.');
  assert.deepEqual(nudge.workers, ['w-first', 'w-second']);
  notices._resetForTest();
});

test('a running background task or a non-empty session_crons suppresses the nudge; a finished one does not', () => {
  const notices = require('../../../lib/session-create/worker-notices');
  notices._resetForTest();
  notices.markWorkerLive({ kind: 'started', worker_id: 'w-c', parent_ctm_session_id: 'lead-c', generation: 1, at_ms: 1 });
  assert.equal(notices.stopNudge('lead-c', { backgroundTasks: [{ type: 'MCP task', status: 'running' }], sessionCrons: [] }), null);
  assert.equal(notices.stopNudge('lead-c', { backgroundTasks: [], sessionCrons: [{ id: 'cron-1' }] }), null);
  assert.ok(notices.stopNudge('lead-c', { backgroundTasks: [{ type: 'MCP task', status: 'completed' }], sessionCrons: [] }), 'a finished background task still nudges');
  notices._resetForTest();
});

test('a second Stop is honoured, and a tool call no longer re-arms the nudge (once per worker generation)', () => {
  const notices = require('../../../lib/session-create/worker-notices');
  notices._resetForTest();
  notices.markWorkerLive({ kind: 'started', worker_id: 'w-d', parent_ctm_session_id: 'lead-d', generation: 1, at_ms: 1 });
  assert.ok(notices.stopNudge('lead-d', { backgroundTasks: [], sessionCrons: [] }));
  assert.equal(notices.stopNudge('lead-d', { backgroundTasks: [], sessionCrons: [] }), null, 'one nudge per tool epoch');
  notices.noteLeadToolUse('lead-d');
  assert.equal(notices.stopNudge('lead-d', { backgroundTasks: [], sessionCrons: [] }), null, 'a tool call does not re-arm the nudge (once per worker generation)');
  notices._resetForTest();
});

test('an absent background_tasks (unknown pending state) never nudges, and no live worker never nudges', () => {
  const notices = require('../../../lib/session-create/worker-notices');
  notices._resetForTest();
  notices.markWorkerLive({ kind: 'started', worker_id: 'w-u', parent_ctm_session_id: 'lead-u', generation: 1, at_ms: 1 });
  assert.equal(notices.stopNudge('lead-u', { sessionCrons: [] }), null);
  assert.equal(notices.stopNudge('lead-u', { backgroundTasks: undefined, sessionCrons: [] }), null);
  assert.equal(notices.stopNudge('lead-u', { backgroundTasks: null, sessionCrons: [] }), null);
  assert.equal(notices.stopNudge('lead-empty', { backgroundTasks: [], sessionCrons: [] }), null);
  notices._resetForTest();
});

test('200 Stops, or 200 Stop/PostToolUse pairs, yield exactly one nudge per worker generation', () => {
  const notices = require('../../../lib/session-create/worker-notices');
  notices._resetForTest();
  notices.markWorkerLive({ kind: 'started', worker_id: 'w-meta', parent_ctm_session_id: 'lead-meta', generation: 1, at_ms: 1 });
  let nudges = 0;
  for (let i = 0; i < 200; i += 1) if (notices.stopNudge('lead-meta', { backgroundTasks: [], sessionCrons: [] })) nudges += 1;
  assert.equal(nudges, 1, 'the 8-continuation cap is the outer bound; one nudge per tool epoch');
  notices._resetForTest();
  notices.markWorkerLive({ kind: 'started', worker_id: 'w-meta-2', parent_ctm_session_id: 'lead-meta-2', generation: 1, at_ms: 1 });
  nudges = 0;
  for (let i = 0; i < 200; i += 1) {
    notices.noteLeadToolUse('lead-meta-2');
    if (notices.stopNudge('lead-meta-2', { backgroundTasks: [], sessionCrons: [] })) nudges += 1;
  }
  assert.equal(nudges, 1, 'one nudge per (worker, generation) live set, however many tool calls pass');
  notices._resetForTest();
});

// One worker tree, two screens: the shared
// pure grouping rule used by the desktop sidebar and the phone home list.
{ const __split_t = require('../../../public/js/core/worker-tree.js'); S.groupWorkerRows = __split_t.groupWorkerRows; S.workerAggregateLabel = __split_t.workerAggregateLabel; S.workerGroupLabel = __split_t.workerGroupLabel; S.WORKER_LEADLESS_KEY = __split_t.WORKER_LEADLESS_KEY; S.WORKER_LEADLESS_TITLE = __split_t.WORKER_LEADLESS_TITLE; }

S.wtRow = (id, agentRole, parentId, extra = {}) => ({ id, agentRole, parentId, terminal: false, failed: false, ...extra });

test('nested / leadless (empty parent) / leadless (parent not visible) / plain, order preserved', () => {
  const rows = [
    S.wtRow('lead', ''),
    S.wtRow('w1', 'worker', 'lead'),
    S.wtRow('orphan-empty', 'worker', ''),
    S.wtRow('w2', 'worker', 'lead'),
    S.wtRow('orphan-gone', 'worker', 'missing'),
    S.wtRow('plain', 'reviewer', 'lead'),
  ];
  const out = S.groupWorkerRows(rows, new Set(rows.map((r) => r.id)));
  assert.deepEqual(out.plain.map((r) => r.id), ['lead', 'plain']);
  assert.deepEqual([...out.nestedByParent.keys()], ['lead']);
  assert.deepEqual(out.nestedByParent.get('lead').map((r) => r.id), ['w1', 'w2']);
  assert.deepEqual(out.leadless.map((r) => r.id), ['orphan-empty', 'orphan-gone']);
});

test('a parent that exists but is not in visibleIds makes the worker leadless', () => {
  const rows = [S.wtRow('lead', ''), S.wtRow('w', 'worker', 'lead')];
  const out = S.groupWorkerRows(rows, new Set(['w']));
  assert.equal(out.nestedByParent.size, 0);
  assert.deepEqual(out.leadless.map((r) => r.id), ['w']);
});

test('terminal comes from the workerTerminal stamp, not status text', () => {
  // Rows are built the way the desktop _groupWorkerUnits builds them: terminal = meta.workerTerminal === true.
  const build = (id, meta) => S.wtRow(id, 'worker', 'lead', { terminal: meta.workerTerminal === true });
  const rows = [
    S.wtRow('lead', ''),
    build('done', { workerTerminal: true, statusText: 'working' }),
    build('live', { workerTerminal: false, statusText: 'exited' }),
  ];
  const out = S.groupWorkerRows(rows, new Set(rows.map((r) => r.id)));
  assert.equal(S.workerGroupLabel(out.nestedByParent.get('lead')), '2 workers · 1 working · 1 done');
});

test('aggregate and group labels match the desktop text', () => {
  assert.equal(S.workerAggregateLabel([{ terminal: true }, { terminal: true }]), 'done');
  assert.equal(S.workerAggregateLabel([{ terminal: false }, { terminal: true }, { terminal: true, failed: true }]), '1 working · 1 done · 1 failed');
  assert.equal(S.workerGroupLabel([{ terminal: true }]), '1 worker · done');
  assert.equal(S.workerGroupLabel([{ terminal: false }, { terminal: false }]), '2 workers · 2 working');
  assert.equal(S.WORKER_LEADLESS_TITLE, 'Workers without a lead');
  assert.equal(S.WORKER_LEADLESS_KEY, '__leadless__');
});

// ---- Owned-path progress: attribution in the status payload, and the advisory wake ----
test('statusProgress reports owned_paths attribution and owned_files_changed; a legacy snapshot stays unattributed', () => {
  const { statusProgress } = require('../../../lib/session-create/worker-observability');
  const owned = statusProgress({ current: { scope: 'owned_paths', editAttribution: 'owned_paths', atMs: 5, filesChanged: 2, ownedFilesChanged: 2, fingerprint: 'f' } });
  assert.equal(owned.scope, 'owned_paths');
  assert.equal(owned.attribution, 'owned_paths');
  assert.equal(owned.owned_files_changed, 2);
  const legacy = statusProgress({ current: { scope: 'workspace', atMs: 5, filesChanged: 2, fingerprint: 'f' } });
  assert.equal(legacy.scope, 'workspace');
  assert.equal(legacy.attribution, 'unattributed_workspace');
  assert.equal(legacy.owned_files_changed, null);
  const writerRenewed = statusProgress({ current: { scope: 'owned_paths', editAttribution: 'owned_paths', atMs: 5, ownedFilesChanged: 0 } }, [{ lease: 2, evidence: 'writer_actions' }]);
  assert.equal(writerRenewed.attribution, 'worker_tool_calls');
  const fpRenewed = statusProgress({ current: { scope: 'owned_paths', editAttribution: 'owned_paths', atMs: 5, ownedFilesChanged: 1 } }, [{ lease: 2, evidence: 'owned_fingerprint' }]);
  assert.equal(fpRenewed.attribution, 'owned_paths');
});

test('notifyWorkerAdvisory wakes waiters armed before it (named and whole-set), never one armed after', async () => {
  const obs = require('../../../lib/session-create/worker-observability');
  const id = crypto.randomUUID();
  const other = crypto.randomUUID();
  const LONG = 600000;
  const named = obs.waitForWorkerChange(id, { generation: 1, waitMs: LONG });
  const set = obs.waitForWorkers({ workerIds: [id, other], leadId: null, waitMs: LONG, generationById: { [id]: 1, [other]: 1 } });
  obs.notifyWorkerAdvisory(id, 'no_verified_write_action');
  assert.equal(await named, 'advisory');
  assert.deepEqual(await set.promise, { why: 'advisory', workerId: id });
  assert.equal(obs.waiterCount(), 0);
  const late = await obs.waitForWorkerChange(id, { generation: 1, waitMs: 20 });
  assert.equal(late, 'timeout', 'an advisory recorded before the wait was armed is not replayed');
});

test('terminal audit lists changed paths outside the owned set (report dir and brief excluded) as an advisory, not a failure', async (t) => {
  const f = pcontinuationFixture.scopeAuditFixture(t, { owned: ['a.js'], changed: ['a.js', 'b.js', '.reports/x.md'], untracked: ['c.js', '.reports/y.brief.md'] });
  const result = await f.o.auditScopeAtTerminal(f.id);
  assert.deepEqual(result.scope_violations, ['b.js', 'c.js']);
  const runtime = JSON.parse(f.getRow().runtime_json);
  assert.deepEqual(runtime.scopeViolations, { generation: 1, paths: ['b.js', 'c.js'] });
  const status = await f.o.getWorkerStatusWithProgress(f.id);
  assert.deepEqual(status.scope_violations, ['b.js', 'c.js']);
  assert.equal(status.status, 'exited', 'a violation never turns the worker into a failure');
  assert.equal(status.failure, undefined);
  const advisory = status.advisories.find((a) => a.kind === 'scope_violation');
  assert.deepEqual(advisory.paths, ['b.js', 'c.js']);
  assert.equal(typeof advisory.at_ms, 'number');
});

test('owned-only edits produce no violations and no advisory; a worker with no owned paths is never audited', async (t) => {
  const f = pcontinuationFixture.scopeAuditFixture(t, { owned: ['a.js'], changed: ['a.js'] });
  assert.deepEqual((await f.o.auditScopeAtTerminal(f.id)).scope_violations, []);
  const status = await f.o.getWorkerStatusWithProgress(f.id);
  assert.deepEqual(status.scope_violations, []);
  assert.ok(!(status.advisories || []).some((a) => a.kind === 'scope_violation'));
  const legacy = pcontinuationFixture.scopeAuditFixture(t, { owned: [], changed: ['z.js'] });
  assert.deepEqual((await legacy.o.auditScopeAtTerminal(legacy.id)).scope_violations, []);
});

test('status carries denied_tool_calls from the observer, and keeps them after exit', async (t) => {
  const f = pcontinuationFixture.scopeAuditFixture(t, { owned: ['a.js'], changed: ['a.js'], denied: ['/w/b.js'] });
  let status = await f.o.getWorkerStatusWithProgress(f.id);
  assert.deepEqual(status.denied_tool_calls, [{ tool: 'Edit', path: '/w/b.js', at_ms: 7 }]);
  await f.o.auditScopeAtTerminal(f.id);
  assert.deepEqual(JSON.parse(f.getRow().runtime_json).deniedToolCalls.calls, [{ tool: 'Edit', path: '/w/b.js', at_ms: 7 }]);
  const bare = pcontinuationFixture.scopeAuditFixture(t, { owned: ['a.js'], changed: ['a.js'] });
  status = await bare.o.getWorkerStatusWithProgress(bare.id);
  assert.deepEqual(status.denied_tool_calls, []);
});

// ---- The THIRD reader of the false `failed` ---------------------------------------------------------
// A fix landed in lib/session-create/worker-budget-setup.js#failureForGeneration
// (the reader the delegate/ledger/notice consumers call). `getWorkerStatusWithProgress` re-derives
// `failed` a SECOND time, straight from `runtime_json.requestBudget.terminalCode` -- the exact field
// `persistStopRecord` copies a credential release's own `kind` into -- so the HTTP worker-status route
// still reported a clean finisher as `failed worker_exited`.
// A stop that says only "the process ended" is not a verdict on the work, and the real stop is.
test('a report_ready worker carrying a worker_exited requestBudget reads report_ready, with no failure', async () => {
  const obs = require('../../../lib/session-create/worker-observability');
  const id = crypto.randomUUID();
  const buildObservability = (runtime) => {
    let row = {
      ctm_session_id: id, generation: 1, agent: 'claude',
      terminal_status: 'report_ready', terminal_at: '2026-11-18T00:00:00.000Z',
      report_path: `/tmp/notice-worker-reports/${id}.md`,
      launch_json: JSON.stringify({ cwd: '/tmp', workerProfile: 'implementation' }),
      runtime_json: JSON.stringify({ generation: 1, ...runtime }),
    };
    return obs.createWorkerObservability({
      getDeps: () => ({ dbModule: { getWorkerSession: () => row, updateWorkerSession: (_id, patch) => { row = { ...row, ...patch }; return true; } } }),
      readWorkerRuntime: (r) => (r && r.runtime_json ? JSON.parse(r.runtime_json) : null),
      getBaseStatus: () => ({ status: 'report_ready', generation: 1 }),
    });
  };

  // What worker-boot-retire.js#releaseWorkerCredential journals: the release's own kind, copied into
  // the row's terminalCode exactly as persistStopRecord writes it.
  const released = buildObservability({
    requestBudget: { terminalCode: 'worker_exited', requestedBy: 'ctm-exit', stop: { kind: 'worker_exited', generation: 1 } },
  });
  const status = await released.getWorkerStatusWithProgress(id);
  assert.equal(status.status, 'report_ready', 'a credential release is not this worker\'s verdict');
  assert.equal(status.failure, undefined, 'and it is not reported as a failure either');

  // The control: a stop that really says something about the WORK is still the verdict.
  const stopped = buildObservability({
    requestBudget: { terminalCode: 'provider_request_budget', requestCount: 324, stop: { kind: 'provider_request_budget', generation: 1, limit: 324, used: 324, unit: 'request' } },
  });
  const failed = await stopped.getWorkerStatusWithProgress(id);
  assert.equal(failed.status, 'failed', 'a real budget stop still fails the worker');
  assert.equal(failed.failure.code, 'provider_request_budget');
});

test('spend.usd and cli_reported_cost_usd are separate figures; stalls counted from the runtime snapshot', () => {
  pcontinuationFixture.withTempDataDir((dataDir) => {
    const id = crypto.randomUUID();
    const snapshot = pcontinuationFixture.incidentBudgetSnapshot();
    const mk = (runtimeExtra) => ({
      ctm_session_id: id, generation: 1, terminal_status: 'exited',
      launch_json: JSON.stringify({ route: 'glm', requestPolicy: { revision: 'exec-profile-v1' } }),
      runtime_json: JSON.stringify({ generation: 1, requestBudget: snapshot, ...runtimeExtra }),
    });
    for (const extra of [{ costUsd: 9.6472576 }, { cliReportedCostUsd: 9.6472576 }]) {
      S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, session: null, row: { agent_role: 'worker' }, workerRow: mk(extra) }));
      const status = S.delegateWorker.getWorkerStatus(id);
      assert.equal(status.spend.usd.toFixed(3), '4.493');
      assert.equal(status.cli_reported_cost_usd.toFixed(3), '9.647');
      assert.equal(status.request_budget.incomplete_streams, 5);
      assert.equal(status.request_budget.incomplete_stream_ms, 1506042);
      const text = JSON.stringify(status);
      assert.equal(text.includes('14.14'), false, 'the two figures are never summed');
    }
    // A prior generation's stalls are added to the current one's (task scope).
    const row = mk({ cliReportedCostUsd: 1, generations: [{ generation: 1, requestBudget: { incompleteStreams: 2, incompleteStreamMs: 600000 } }] });
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, session: null, row: { agent_role: 'worker' }, workerRow: row }));
    const status = S.delegateWorker.getWorkerStatus(id);
    assert.equal(status.request_budget.incomplete_streams, 7);
    assert.equal(status.request_budget.incomplete_stream_ms, 2106042);
  });
});

test('a proxyless worker reports pricing_basis cli_reported and cli_reported_cost_usd equal to spend.usd', () => {
  pcontinuationFixture.withTempDataDir((dataDir) => {
    const id = crypto.randomUUID();
    const workerRow = {
      ctm_session_id: id, generation: 1, terminal_status: 'exited',
      launch_json: JSON.stringify({ route: 'anthropic-oauth' }),
      runtime_json: JSON.stringify({ generation: 1, cliReportedCostUsd: 0.22 }),
    };
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, session: null, row: { agent_role: 'worker' }, workerRow }));
    const status = S.delegateWorker.getWorkerStatus(id);
    assert.equal(status.spend.pricing_basis, 'cli_reported');
    assert.equal(status.spend.usd, 0.22);
    assert.equal(status.cli_reported_cost_usd, 0.22);
  });
});

// Consolidation (tests/ file-count
// admission): the five renewal cases below were authored in
// tests/worker-progress-guard-renew.test.js and are moved here byte-for-byte. The bare block
// scopes their duplicate `const test` / `assert` and fixture names, so the test names, nesting
// levels and assertions are unchanged. That file was deleted to bring the tests/ tier back to
// its 1241 ceiling; no baseline was bumped.
{
'use strict';
// The progress guard renews on TASK totals.
//
// The renewal trigger must divide the TASK totals (prior + this generation) by the task-scoped
// effective limit -- the same numbers admission compares (request-budget.js:351-352). A
// generation-only count can never reach RENEW_AT in a resumed generation that carries prior counts.
// These tests drive createProgressGuard
// directly with injected now / setTimer / clearTimer, a fake readBudget and a fake renewLease.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createProgressGuard, RENEW_AT, BUDGET_TICK_MS } = require('../../../lib/session-create/worker-progress-guard');

const NOW = 1700000000000;
const LIMITS = { maxProviderRequests: 256, maxOutputTokensTotal: 512000, deadlineMs: 3600000 };

// A tiny manual timer queue: nothing waits in real time.
function makeTimers() {
  let seq = 0;
  const pending = new Map();
  return {
    setTimer(fn) { const id = ++seq; pending.set(id, fn); return id; },
    clearTimer(id) { if (id != null) pending.delete(id); },
    // fire every armed timer once (the guard re-arms itself inside the callback)
    fire() {
      const due = [...pending.values()];
      pending.clear();
      for (const fn of due) fn();
      return due.length;
    },
    armed() { return pending.size; },
  };
}

// Let the pollBudget -> maybeRenew -> renewLease promise chain settle (no real waiting).
async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

function buildGuard({ snapshot, writes, renewCalls, renewRefusals = false, onRenew }) {
  const timers = makeTimers();
  let buffer = snapshot;
  const guard = createProgressGuard({
    session: { id: 'worker-guard-renew' },
    observer: { onEvent() { return () => {}; }, writerActions: 0 },
    recipe: { workerProfile: 'implementation' },
    now: () => NOW,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    writeToolCalls: () => writes.value,
    bashCalls: () => 0,
    pendingShellCalls: () => 0,
    proxied: true,
    readBudget: () => buffer,
    renewLease: async (args) => {
      renewCalls.push(args);
      if (renewRefusals) return { accepted: false, code: 'lease_ceiling' };
      return { accepted: true, lease: args.lease, limits: {} };
    },
    onRenew,
    generation: 2,
    budgetTickMs: BUDGET_TICK_MS,
  });
  return { guard, timers, setSnapshot(next) { buffer = next; } };
}

test('the exported renewal constants are the pinned values', () => {
  assert.equal(RENEW_AT, 0.75);
  assert.equal(BUDGET_TICK_MS, 15000);
});

test('a resumed generation renews on the TASK request totals (200/256 = 0.78)', async () => {
  const writes = { value: 4 };
  const renewCalls = [];
  const renews = [];
  const { guard, timers } = buildGuard({
    snapshot: {
      limits: { ...LIMITS },
      lease: 2,
      leaseCeiling: 4,
      requestCount: 20,
      priorRequests: 180,
      taskRequests: 200,
      knownOutputTokens: 0,
      reservedOutputTokens: 0,
      startedAt: NOW,
      stop: null,
    },
    writes,
    renewCalls,
    onRenew: (entry) => renews.push(entry),
  });
  guard.start(NOW);
  assert.equal(timers.armed(), 1);
  writes.value = 5; // progress since the startup checkpoint
  timers.fire();
  await flush();

  assert.deepEqual(renewCalls, [{ generation: 2, lease: 3 }]);
  assert.equal(renews.length, 1);
  assert.equal(renews[0].trigger, 'requests');
  guard.stop();
});

test('no renewal below the trigger, and no renewal without progress', async () => {
  // (1) taskRequests 150 (150/256 = 0.586) -- below RENEW_AT
  {
    const writes = { value: 7 };
    const renewCalls = [];
    const { guard, timers } = buildGuard({
      snapshot: {
        limits: { ...LIMITS },
        lease: 2,
        leaseCeiling: 4,
        requestCount: 20,
        priorRequests: 130,
        taskRequests: 150,
        knownOutputTokens: 0,
        reservedOutputTokens: 0,
        startedAt: NOW,
        stop: null,
      },
      writes,
      renewCalls,
    });
    guard.start(NOW);
    writes.value = 8;
    timers.fire();
    await flush();
    assert.deepEqual(renewCalls, []);
    guard.stop();
  }

  // (2) over the trigger (200/256) but no write since the checkpoint -- the progress rule is unchanged
  {
    const writes = { value: 9 };
    const renewCalls = [];
    const { guard, timers } = buildGuard({
      snapshot: {
        limits: { ...LIMITS },
        lease: 2,
        leaseCeiling: 4,
        requestCount: 20,
        priorRequests: 180,
        taskRequests: 200,
        knownOutputTokens: 0,
        reservedOutputTokens: 0,
        startedAt: NOW,
        stop: null,
      },
      writes,
      renewCalls,
    });
    guard.start(NOW);
    timers.fire();
    await flush();
    assert.deepEqual(renewCalls, []);
    guard.stop();
  }
});

test('a v1 snapshot without task totals still renews (fallback arithmetic)', async () => {
  const writes = { value: 1 };
  const renewCalls = [];
  const { guard, timers } = buildGuard({
    snapshot: {
      limits: { ...LIMITS },
      lease: 2,
      leaseCeiling: 4,
      requestCount: 200,
      knownOutputTokens: 0,
      reservedOutputTokens: 0,
      startedAt: NOW,
      stop: null,
    },
    writes,
    renewCalls,
  });
  guard.start(NOW);
  writes.value = 2;
  timers.fire();
  await flush();
  assert.deepEqual(renewCalls, [{ generation: 2, lease: 3 }]);
  guard.stop();
});

test('an output-token breach triggers with the output dimension', async () => {
  const writes = { value: 3 };
  const renewCalls = [];
  const renews = [];
  const { guard, timers } = buildGuard({
    snapshot: {
      limits: { ...LIMITS },
      lease: 2,
      leaseCeiling: 4,
      requestCount: 5,
      priorRequests: 5,
      taskRequests: 10,
      knownOutputTokens: 120000,
      priorOutputTokens: 250000,
      taskOutputTokens: 380000,
      reservedOutputTokens: 10000,
      startedAt: NOW,
      stop: null,
    },
    writes,
    renewCalls,
    onRenew: (entry) => renews.push(entry),
  });
  guard.start(NOW);
  writes.value = 4;
  timers.fire();
  await flush();

  assert.deepEqual(renewCalls, [{ generation: 2, lease: 3 }]);
  assert.equal(renews.length, 1);
  assert.equal(renews[0].trigger, 'output');
  assert.equal(renews[0].ceiling, 4);
  guard.stop();
});
}

// ---- Split input ownership -----------------------------------------------------------------------
// LOST READ (1 of 1): tests/fixtures/worker-request-budgets/c0de0000.1.jsonl, read at
// parts/01-continuation-fixture.js as `fs.readFileSync(path.join(S.__dirname, <literal>))`.
// The mechanical split moved every product reader out of the logical entry, where the reads are anchored at
// the logical state object (`S.__dirname`, or a Program-level `S.<name> = path.join(S.__dirname, ...)` binding)
// rather than at the bare `__dirname` tools/test-impact-graph.js can resolve -- so the split lost those READ
// edges even though every physical read survived. The logical entry declares the product files with a
// `// @test-inputs:` header, and so does every emitted physical reader. This contract derives the expected
// set from the ACTUAL emitted reader sources (never a canned list) and proves each declared file moves the
// logical entry's own input digest while an unrelated tracked file does not.
test('the entry declares exactly the product files its emitted readers read', () => {
  const acorn = require('acorn');
  const crypto = require('node:crypto');
  const fs = require('node:fs');
  const path = require('node:path');
  const digestLib = require('../../../../../tools/test-input-digest.js');
  const graphLib = require('../../../../../tools/test-impact-graph.js');
  const FRAGMENT = 'delegate-worker-status-truth.test';
  const READER_RELS = [
    "delegate-worker-status-truth.test.js", "delegate-worker-status-truth.test/state.js", "delegate-worker-status-truth.test/parts/01-continuation-fixture.js", "delegate-worker-status-truth.test/init/01.js", "delegate-worker-status-truth.test/init/02.js", "delegate-worker-status-truth.test/init/03.js", "delegate-worker-status-truth.test/init/04.js",
  ];
  const BINDING_OWNERS = {};
  const EXPECTED_READ_SITES = 1;
  // The LOGICAL entry directory: what `S.__dirname` stands for at runtime.
  const testsDir = S.__dirname;
  const repoRoot = require('@memda/shared/repo-root').resolveRepoRoot(testsDir);
  const entryAbs = path.join(testsDir, `${FRAGMENT}.js`);
  const readSource = (relPath) => fs.readFileSync(path.join(testsDir, relPath), 'utf8');

  const walk = (node, visit) => {
    if (!node || typeof node.type !== 'string') return;
    visit(node);
    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
      const value = node[key];
      for (const child of Array.isArray(value) ? value : [value]) walk(child, visit);
    }
  };
  // `const fs = require('node:fs')` / `const fs = require('fs')`: the whole builtin object, never a
  // destructured lookalike. `path` is matched the same way.
  const moduleAlias = (node, spec) => (node.type === 'VariableDeclarator' && node.id.type === 'Identifier'
    && node.init && node.init.type === 'CallExpression' && node.init.callee.type === 'Identifier'
    && node.init.callee.name === 'require' && node.init.arguments.length === 1
    && node.init.arguments[0].type === 'Literal' && node.init.arguments[0].value === spec
    ? node.id.name : null);

  const asts = new Map();
  for (const relPath of READER_RELS) {
    asts.set(relPath, acorn.parse(readSource(relPath).split('// ---- Split input ownership')[0],
      { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true }));
  }

  // The bounded execution corpus is the actual loader's resolved dependency set.
  const entryRelPath = `packages/ctm/tests/${FRAGMENT}.js`;
  const loader = graphLib.parseFile(entryRelPath, readSource(`${FRAGMENT}.js`));
  assert.equal(loader.scanError, null);
  const resolvedMembers = [...new Set(loader.edges.map((specifier) => graphLib.resolveSpecifier(
    entryAbs, specifier, repoRoot, graphLib.DEFAULT_ROOTS)).filter(Boolean)
    .map((absolute) => path.relative(repoRoot, absolute).split(path.sep).join('/')))].sort();
  assert.deepEqual(resolvedMembers, READER_RELS.filter((rel) => rel !== `${FRAGMENT}.js`)
    .map((rel) => `packages/ctm/tests/${rel}`).sort(), 'the corpus matches the actual entry imports');
  assert.equal(path.resolve(__dirname, '..', '..'), testsDir, 'the forwarded base is the logical tests directory');
  const expectedState = path.join(testsDir, FRAGMENT, 'state.js');
  const dirnameWrites = [];
  for (const [relPath, ast] of asts) {
    if (relPath !== `${FRAGMENT}/state.js`) {
      const states = ast.body.flatMap((stmt) => stmt.type === 'VariableDeclaration' ? stmt.declarations : [])
        .filter((decl) => decl.id.type === 'Identifier' && decl.id.name === 'S');
      assert.equal(states.length, 1, `${relPath} has one Program state import`);
      const state = states[0].init;
      assert.ok(state && state.type === 'CallExpression' && state.callee.name === 'require'
        && state.arguments.length === 1 && typeof state.arguments[0].value === 'string');
      assert.equal(graphLib.resolveSpecifier(path.join(testsDir, relPath), state.arguments[0].value,
        repoRoot, graphLib.DEFAULT_ROOTS), expectedState, `${relPath} loads the same physical state`);
    }
    walk(ast, (node) => {
      if (node.type !== 'AssignmentExpression' || node.left.type !== 'MemberExpression'
        || node.left.object.type !== 'Identifier' || node.left.object.name !== 'S') return;
      if ((node.left.computed ? node.left.property.value : node.left.property.name) === '__dirname') {
        dirnameWrites.push({ relPath, operator: node.operator, rhs: node.right.type === 'Identifier' ? node.right.name : null });
      }
    });
  }
  assert.deepEqual(dirnameWrites, [{ relPath: `${FRAGMENT}.js`, operator: '=', rhs: '__dirname' }],
    'only the loader assigns its lexical dirname; no nested writer changes the base');

  // --- Program-level `S.<name>` writes: exactly one `S.__dirname` capture, and in the logical entry ---
  const dirnameCaptures = [];
  const programBindings = new Map();
  const duplicateBindings = [];
  let fsAliasCount = 0;
  let pathAliasCount = 0;
  for (const [relPath, ast] of asts) {
    for (const statement of ast.body) {
      if (statement.type !== 'ExpressionStatement' || statement.expression.type !== 'AssignmentExpression') continue;
      const { left, right } = statement.expression;
      if (left.type !== 'MemberExpression' || left.computed) continue;
      if (left.object.type !== 'Identifier' || left.object.name !== 'S' || left.property.type !== 'Identifier') continue;
      if (left.property.name === '__dirname') {
        dirnameCaptures.push({ relPath, value: right.type === 'Identifier' ? right.name : '<non-identifier>' });
        continue;
      }
      if (right.type !== 'CallExpression' || right.callee.type !== 'MemberExpression' || right.callee.computed) continue;
      if (right.callee.property.name !== 'join' || right.callee.object.type !== 'Identifier') continue;
      if (programBindings.has(left.property.name)) { duplicateBindings.push(left.property.name); continue; }
      programBindings.set(left.property.name, { relPath, expr: right, operator: statement.expression.operator });
    }
    const fsAliases = new Set();
    const pathAliases = new Set();
    walk(ast, (node) => {
      const fsAlias = moduleAlias(node, 'node:fs') || moduleAlias(node, 'fs');
      if (fsAlias) fsAliases.add(fsAlias);
      const pathAlias = moduleAlias(node, 'node:path') || moduleAlias(node, 'path');
      if (pathAlias) pathAliases.add(pathAlias);
    });
    // This extractor supports only this family's immutable Program aliases. Reject a
    // nested/hoisted shadow instead of treating an identically spelled name as a binding.
    const bindingNames = (pattern) => {
      if (!pattern) return [];
      if (pattern.type === 'Identifier') return [pattern.name];
      if (pattern.type === 'RestElement') return bindingNames(pattern.argument);
      if (pattern.type === 'AssignmentPattern') return bindingNames(pattern.left);
      if (pattern.type === 'ArrayPattern') return pattern.elements.flatMap(bindingNames);
      if (pattern.type === 'ObjectPattern') return pattern.properties.flatMap((property) =>
        bindingNames(property.type === 'RestElement' ? property.argument : property.value));
      return [];
    };
    const aliases = new Set(['S', ...fsAliases, ...pathAliases]);
    const definitions = new Map([...aliases].map((name) => [name, []]));
    walk(ast, (node) => {
      const names = node.type === 'VariableDeclarator' ? bindingNames(node.id)
        : /Function/.test(node.type) || node.type === 'ArrowFunctionExpression'
          ? [...bindingNames(node.id), ...node.params.flatMap(bindingNames)]
          : node.type === 'CatchClause' ? bindingNames(node.param)
            : /Class/.test(node.type) ? bindingNames(node.id) : [];
      for (const name of names) {
        assert.notEqual(name, 'require', `${relPath} cannot shadow the lexical require`);
        if (definitions.has(name)) definitions.get(name).push(node);
      }
      const target = node.type === 'AssignmentExpression' ? node.left
        : node.type === 'UpdateExpression' || node.type === 'UnaryExpression' && node.operator === 'delete'
          ? node.argument : null;
      if (target && target.type === 'Identifier') {
        assert.ok(!aliases.has(target.name) && target.name !== 'require', `${relPath} cannot rebind a reader alias`);
      }
      if (target && target.type === 'MemberExpression' && target.object.type === 'Identifier') {
        const property = target.computed ? target.property.value : target.property.name;
        if (fsAliases.has(target.object.name) || pathAliases.has(target.object.name)) {
          assert.ok(!target.computed || typeof property === 'string', `${relPath} cannot write an unknown builtin property`);
          assert.ok(!(fsAliases.has(target.object.name) && property === 'readFileSync')
            && !(pathAliases.has(target.object.name) && property === 'join'),
          `${relPath} cannot overwrite a builtin reader method`);
        }
        if (target.object.name === 'S' && (property === '__dirname' || Object.hasOwn(BINDING_OWNERS, property))) {
          assert.ok(node.type === 'AssignmentExpression' && node.operator === '='
            && ast.body.some((statement) => statement.type === 'ExpressionStatement' && statement.expression === node),
          `${relPath} changes a path anchor outside its Program assignment`);
        }
        if (target.object.name === 'S' && target.computed) {
          assert.ok(target.property.type === 'Literal' && typeof target.property.value === 'string',
            `${relPath} cannot write an unknown state property`);
        }
      }
    });
    for (const name of aliases) {
      if (relPath === `${FRAGMENT}/state.js` && name === 'S') continue;
      const declarations = definitions.get(name);
      assert.equal(declarations.length, 1, `${relPath} has one unshadowed ${name} binding`);
      const owner = ast.body.find((statement) => statement.type === 'VariableDeclaration'
        && statement.kind === 'const' && statement.declarations.includes(declarations[0]));
      assert.ok(owner, `${relPath} binds ${name} as an immutable Program const`);
    }
    fsAliasCount += fsAliases.size;
    pathAliasCount += pathAliases.size;
    ast.info = { fsAliases, pathAliases };
  }
  assert.deepEqual(dirnameCaptures, [{ relPath: `${FRAGMENT}.js`, value: '__dirname' }],
    'the family has exactly one Program-level S.__dirname capture, in the logical entry');
  assert.deepEqual(duplicateBindings, [], 'no Program-level `S.<name> = path.join(...)` binding is written twice');
  assert.ok(fsAliasCount > 0 && pathAliasCount > 0, 'the audited family contains builtin reader imports');

  // --- the product inputs, derived from the emitted readers' own bindings (never their spellings) ---
  const bindingReadCounts = new Map();
  const joinSegments = (node, pathNames) => {
    if (!node || node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression' || node.callee.computed) return null;
    if (node.callee.property.name !== 'join' || node.callee.object.type !== 'Identifier') return null;
    if (!pathNames.has(node.callee.object.name)) return null;
    const [base, ...rest] = node.arguments;
    let baseSegments;
    if (base && base.type === 'MemberExpression' && !base.computed && base.object.type === 'Identifier' && base.object.name === 'S'
      && base.property.type === 'Identifier') {
      if (base.property.name === '__dirname') {
        baseSegments = [];
      } else {
        const binding = programBindings.get(base.property.name);
        if (!binding) return null;
        bindingReadCounts.set(base.property.name, (bindingReadCounts.get(base.property.name) || 0) + 1);
        const inner = joinSegments(binding.expr, asts.get(binding.relPath).info.pathAliases);
        if (!inner) return null;
        baseSegments = inner.segments;
      }
    } else {
      return null; // a temp-dir / fixture read: not anchored at the logical entry, never a product input
    }
    const segments = [...baseSegments];
    const dynamicArgs = [];
    for (const argument of rest) {
      if (argument.type === 'Literal' && typeof argument.value === 'string') segments.push(argument.value);
      else if (argument.type === 'Identifier') dynamicArgs.push(argument.name);
      else dynamicArgs.push(null);
    }
    return { segments, dynamicArgs };
  };
  // An anchored read argument is either an inline `path.join(S.__dirname | S.<binding>, ...)` or a bare
  // `S.<binding>` naming one (`S.setupPath`). Both are resolved through the binding the reader really
  // declared -- never through an independent lookalike table of paths.
  const anchoredFrom = (node, pathNames) => {
    if (node.type === 'MemberExpression' && !node.computed && node.object.type === 'Identifier' && node.object.name === 'S'
      && node.property.type === 'Identifier') {
      const binding = programBindings.get(node.property.name);
      if (!binding) return null;
      bindingReadCounts.set(node.property.name, (bindingReadCounts.get(node.property.name) || 0) + 1);
      return joinSegments(binding.expr, asts.get(binding.relPath).info.pathAliases);
    }
    return joinSegments(node, pathNames);
  };

  const perFileDerived = new Map();
  const unresolvedDynamic = [];
  let readSites = 0;
  for (const [relPath, ast] of asts) {
    const { fsAliases, pathAliases } = ast.info;
    const inputs = new Set();
    walk(ast, (node) => {
      if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression' || node.callee.computed) return;
      if (node.callee.property.name !== 'readFileSync') return;
      if (node.callee.object.type !== 'Identifier' || !fsAliases.has(node.callee.object.name)) return;
      const join = anchoredFrom(node.arguments[0], pathAliases);
      if (!join) return;
      readSites += 1;
      if (join.dynamicArgs.length === 0) { inputs.add(path.posix.join(...join.segments)); return; }
      unresolvedDynamic.push(`${relPath}: ${join.segments.join('/')}`);
    });
    perFileDerived.set(relPath, [...inputs].sort());
  }
  const derived = [...new Set([...perFileDerived.values()].flat())].sort();

  assert.ok(derived.length > 0, 'the emitted readers must read product files through the logical entry directory');
  assert.deepEqual(unresolvedDynamic, [], 'every anchored product read must be a literal path');
  assert.equal(readSites, EXPECTED_READ_SITES, 'the family still reads its product files through exactly the recorded anchored sites');
  for (const input of derived) assert.ok(fs.existsSync(path.join(testsDir, input)), `${input} exists`);
  for (const [name, owner] of Object.entries(BINDING_OWNERS)) {
    const binding = programBindings.get(name);
    assert.ok(binding, `S.${name} must be a Program-level path.join(...) binding`);
    assert.equal(binding.relPath, owner, `S.${name} must be bound in ${owner}`);
    assert.equal(binding.operator, '=', `S.${name} uses an ordinary assignment`);
    assert.ok((bindingReadCounts.get(name) || 0) > 0, `S.${name} must feed at least one real readFileSync call`);
  }

  const declaredOf = (relPath) => digestLib.parseDeclaredInputs(path.join(testsDir, relPath))
    .map((abs) => path.relative(testsDir, abs)).sort();
  const entryDeclared = declaredOf(`${FRAGMENT}.js`);
  assert.deepEqual(entryDeclared, derived,
    `the logical entry must declare exactly the product files its readers read (missing: ${derived.filter((input) => !entryDeclared.includes(input)).join(' ') || 'none'}; extra: ${entryDeclared.filter((input) => !derived.includes(input)).join(' ') || 'none'})`);
  for (const relPath of READER_RELS) {
    const own = declaredOf(relPath);
    const ownDerived = perFileDerived.get(relPath) || [];
    for (const input of ownDerived) assert.ok(own.includes(input), `${relPath} must declare ${input}, which its own AST reads`);
    for (const input of own) assert.ok(derived.includes(input), `${relPath} declares ${input}, which no emitted reader reads`);
    if (ownDerived.length > 0) assert.deepEqual(own, ownDerived, `${relPath} must declare exactly the product files it reads`);
  }

  // --- bounded declaration sensitivity, separate from the full execution graph proof ---
  const entryRel = `packages/ctm/tests/${FRAGMENT}.js`;
  const toRepoRel = (testsRel) => path.posix.normalize(path.relative(repoRoot, path.resolve(testsDir, testsRel)));
  const controlRel = 'packages/ctm/api-prompts.js'; // tracked, and outside the real entry's closure
  const assetRels = derived.map(toRepoRel);
  const world = new Map();
  for (const name of READER_RELS) world.set(`packages/ctm/tests/${name}`, readSource(name));
  // A digest probe needs input identities, not another read of the product files: only the actual reader
  // bytes go in as text, the asset/control identities are synthetic.
  for (const relPath of [...assetRels, controlRel]) world.set(relPath, `synthetic-input:${relPath}`);
  const gitBlob = (text) => crypto.createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest('hex');
  const identities = (map) => new Map([...map].map(([relPath, text]) => [relPath, gitBlob(text)]));
  const FIXED_ASSET = crypto.createHash('sha256').update('declaration-only-assets').digest('hex');
  const memberSet = new Set([entryRelPath, ...resolvedMembers]);
  const digestOf = (map) => digestLib.digestForTest(entryRel, {
    graph: { edges: new Map([[entryRel, new Set(READER_RELS.map((name) => `packages/ctm/tests/${name}`))]]), readEdges: new Map() },
    rootDir: repoRoot,
    tier: 'unit',
    fileTimeoutMs: 60000,
    component: 'ctm',
    resourceClass: ['pure'],
    blobShaOf: identities(map),
    readText: (relPath) => {
      const text = map.get(relPath);
      if (text === undefined) throw new Error(`unexpected digest read: ${relPath}`);
      return text;
    },
    assetDigestFor: () => FIXED_ASSET, // held fixed within each world
  }).digest;
  const base = digestOf(world);
  assert.match(base, /^[0-9a-f]{64}$/, 'the bounded probe must produce a valid digest');
  for (const assetRel of assetRels) {
    const mutated = new Map(world);
    mutated.set(assetRel, `${world.get(assetRel)}\n// ownership mutation\n`);
    assert.notEqual(digestOf(mutated), base, `${assetRel} must move the logical entry's input digest`);
  }
  const controlMutated = new Map(world);
  controlMutated.set(controlRel, `${world.get(controlRel)}\n// control mutation\n`);
  assert.equal(digestOf(controlMutated), base, 'an unrelated tracked file must not move the digest');
  assert.ok([...identities(world).values()].every((sha) => /^[0-9a-f]{40}$/.test(sha)));
  assert.match(FIXED_ASSET, /^[0-9a-f]{64}$/);
  for (const assetRel of assetRels) {
    const deleted = new Map(world);
    deleted.delete(assetRel);
    assert.throws(() => digestOf(deleted), (error) => error.code === 'DECLARED_INPUT_NOT_FOUND',
      `${assetRel} cannot silently disappear`);
  }
  const stripped = new Map(world);
  for (const member of memberSet) stripped.set(member, stripped.get(member).split('\n')
    .filter((line) => !/^\s*\/\/\s*@test-inputs:/.test(line)).join('\n'));
  const strippedBase = digestOf(stripped);
  for (const assetRel of assetRels) {
    const changed = new Map(stripped);
    changed.set(assetRel, `${stripped.get(assetRel)}\n// stripped-world mutation\n`);
    assert.equal(digestOf(changed), strippedBase, 'without the declarations no target moves this bounded world');
  }
  // Selection uses the same canonical header expansion and actual loader members. These are
  // terminal READ edges only; real executable closure is checked by the separate full-graph proof.
  const targets = new Set(digestLib.declaredTestInputShas(repoRoot, memberSet, {
    blobShaOf: identities(world), readText: (relPath) => {
      assert.ok(world.has(relPath), `unexpected selection read ${relPath}`);
      return world.get(relPath);
    },
  }).map(([relPath]) => relPath));
  const selectedGraph = {
    edges: new Map([[entryRel, new Set(resolvedMembers)]]),
    reverse: new Map(resolvedMembers.map((member) => [member, new Set([entryRel])])),
    readEdges: new Map([[entryRel, targets]]),
    readReverse: new Map([...targets].map((target) => [target, new Set([entryRel])])),
    execEdges: new Map(), execReverse: new Map(), dynamicCounts: new Map(),
  };
  for (const target of assetRels) {
    const selected = graphLib.selectTests(selectedGraph, [target], { tests: [entryRel] });
    assert.ok(selected.selected.has(entryRel), `${target} selects its logical entry`);
    assert.deepEqual(selected.unmapped, []);
  }
  assert.equal(graphLib.selectTests(selectedGraph, [controlRel], { tests: [entryRel] }).selected.has(entryRel), false);
});

// ---- Terminal completeness block -----------------------------------------------------------------
// The terminal completeness block. publishWorkerEvent's terminal path chains
// `auditScopeAtTerminal(id).then(() => assessCompletenessAtTerminal(id))`, so the two
// read-modify-writes of runtime_json never overlap; the block records how many of the related-sites
// engine's sites the worker's own ledger left with no disposition.

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** An empty NON-git temp dir -- the engine's `not_git` refusal, without scanning all of /tmp. */
function emptyDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nongit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A temp git repo whose committed a.py is modified against HEAD while b.py defines the same
 *  `target_fn`: the engine reports `b.py:1` as a `same_name_def` site of the final diff. */
function sameNameDefRepo(t) {
  const tracker = makeRepoTracker();
  t.after(() => tracker.cleanup());
  const repo = tracker.make();
  fs.writeFileSync(path.join(repo.dir, 'a.py'), 'def target_fn():\n    return 1\n');
  fs.writeFileSync(path.join(repo.dir, 'b.py'), 'def target_fn():\n    return 1\n');
  repo.git('add', 'a.py', 'b.py');
  repo.git('commit', '-q', '-m', 'two modules define target_fn');
  fs.writeFileSync(path.join(repo.dir, 'a.py'), 'def target_fn():\n    return 2\n');
  return repo;
}

/** One fenced ledger block, so `parseWorkLedger` reads the report as `ok`. */
function ledgerReport(related = []) {
  const block = { claims: [], doubts: [], probes: [], tests: [], conflicts: [], related };
  return `# report\n\nDone.\n\n\`\`\`work-ledger\n${JSON.stringify(block)}\n\`\`\`\n`;
}

/**
 * A worker row on the real worker-observability instance whose terminal publish the test can await.
 * `cwd` is the worker's `recipe.cwd` (a real git repo for the engine cases; the fixture's own temp
 * dir by default) -- `cwd: null` omits it (`no_cwd`). `reportText` writes the report file;
 * omitting it leaves the file missing (the `no_report` ledger). `relatedRun`/`runGit` are the
 * engine's and the audit's runners (the slow/refusing fakes need).
 */
function completenessFixture(t, { profile = 'implementation', cwd = undefined, relatedRun = null, runGit = null, reportText = null, generation = 1, writeFault = null, writeRetry = { retries: 2, backoffMs: 1 } } = {}) {
  const obs = require('../../../lib/session-create/worker-observability');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'completeness-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const id = crypto.randomUUID();
  const reportPath = path.join(dir, 'reports', `${id}.md`);
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  if (typeof reportText === 'string') fs.writeFileSync(reportPath, reportText);
  const launchCwd = cwd === undefined ? dir : cwd;
  let row = {
    ctm_session_id: id, generation, agent: 'claude',
    terminal_at: '2026-12-01T00:00:00.000Z', terminal_status: 'report_ready',
    report_path: reportPath,
    launch_json: JSON.stringify({
      ...(launchCwd === null ? {} : { cwd: launchCwd }),
      workerProfile: profile, agent: 'claude', harness: 'claude-code',
      renderedBriefPath: path.join(dir, 'brief.md'), briefPath: path.join(dir, 'brief.md'),
    }),
    runtime_json: JSON.stringify({ generation }),
  };
  const writes = [];
  const observationErrors = [];
  let writeCalls = 0;
  let settle = null;
  const settled = new Promise((resolve) => { settle = resolve; });
  const deps = {
    dbModule: {
      getWorkerSession: (workerId) => (workerId === id ? row : null),
      updateWorkerSession: (_id, patch, options) => {
        writeCalls += 1;
        writes.push(patch);
        // Inject a write failure (e.g. SQLITE_WRITE_LOCK_BUSY) BEFORE the row is touched, so the
        // retry path runs and a failed attempt is distinguishable from an applied one. Every attempt
        // (failed or applied) is recorded in `writes`.
        const fault = typeof writeFault === 'function' ? writeFault(patch, writeCalls, options) : null;
        if (fault) throw fault;
        row = { ...row, ...patch };
        if (typeof patch.runtime_json === 'string' && patch.runtime_json.includes('"completeness"')) settle(row);
        return true;
      },
    },
    getSession: () => null,
    // reportObservationFailure routes here when present, so a test can count how many terminal-step
    // failures were reported (the audit's failure is reported exactly once).
    reportWorkerObservationError: (workerId, error) => { observationErrors.push({ workerId, code: error && error.code }); },
    ...(runGit ? { runGit } : {}),
    ...(relatedRun ? { relatedRun } : {}),
  };
  const o = obs.createWorkerObservability({
    getDeps: () => deps,
    readWorkerRuntime: (r) => (r && r.runtime_json ? JSON.parse(r.runtime_json) : null),
    getBaseStatus: () => ({ status: 'report_ready', generation }),
    // Drive the shared retry budget through its seam with a 1 ms back-off. The production budget
    // is {retries:60, backoffMs:100} (~183 s, sized for the observed contention), so a
    // test that exhausted it would sleep for minutes; here every retry-path test stays under 1 s.
    terminalWriteRetry: writeRetry,
  });
  return { o, id, dir, reportPath, deps, writes, observationErrors, settled, getRow: () => row, runtime: () => JSON.parse(row.runtime_json || '{}') };
}

/** Publish a terminal receipt and resolve with the completeness block the chain writes. */
async function publishTerminal(f, ms = 10000) {
  f.o.publishWorkerEvent(f.id, 'terminal', { at_ms: 1764600000000, status: 'report_ready' });
  let timer = null;
  try {
    return await Promise.race([
      f.settled.then((row) => JSON.parse(row.runtime_json).completeness),
      new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error('the completeness block was never written')), ms); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

test('a same_name_def site the ledger never disposed of is recorded in completeness.unaddressed', async (t) => {
  const repo = sameNameDefRepo(t);
  const f = completenessFixture(t, { cwd: repo.dir, reportText: ledgerReport() });
  const block = await publishTerminal(f);
  assert.equal(block.v, 1);
  assert.equal(block.generation, 1);
  assert.equal(block.state, 'ok');
  assert.equal(block.candidates, 1, 'the engine lists the one same_name_def site of the final diff');
  assert.equal(block.addressed, 0);
  assert.deepEqual(block.unaddressed, [{ site: 'b.py:1', relation: 'same_name_def', via: 'target_fn' }]);
  assert.equal(block.related_rows, 0, 'the ledger carries no related row');
  assert.equal(block.ledger, 'ok');
  assert.equal(typeof block.at, 'number');
  assert.equal('reason' in block, false, 'an ok block carries no reason');
  // The step is additive: the scope audit's own field and the terminal receipt survive it.
  assert.deepEqual(f.runtime().touched_paths, ['a.py']);
  assert.ok((f.runtime().event_receipts || []).some((r) => r.kind === 'terminal' && r.generation === 1),
    'terminal stamping is unchanged');
});

test('a ledger related[] row with the same path (line within 15, or no line) marks the site addressed', async (t) => {
  const repo = sameNameDefRepo(t);
  for (const [site, addressed] of [['b.py:1', 1], ['b.py:16', 1], ['b.py', 1], ['b.py:17', 0], ['pkg/b.py:1', 0]]) {
    const f = completenessFixture(t, {
      cwd: repo.dir,
      reportText: ledgerReport([{ site, disposition: 'changed', evidence: 'the twin definition was edited too' }]),
    });
    const block = await publishTerminal(f);
    assert.equal(block.state, 'ok', `site ${site}`);
    assert.equal(block.related_rows, 1, `site ${site}`);
    assert.equal(block.addressed, addressed, `site ${site}`);
    assert.equal(block.unaddressed.length, addressed ? 0 : 1, `site ${site}`);
    if (!addressed) assert.equal(block.unaddressed[0].site, 'b.py:1', `site ${site}: the engine's site is what rides`);
  }
  // A ledger block with no related rows at all is still a successful parse (0 rows to match with).
  const bare = completenessFixture(t, { cwd: repo.dir, reportText: '# report\n\nno ledger here\n' });
  const bareBlock = await publishTerminal(bare);
  assert.equal(bareBlock.state, 'ok');
  assert.equal(bareBlock.related_rows, 0);
  assert.equal(bareBlock.ledger, 'no_block');
  // ...and a missing report file is `no_report`, never a throw.
  const missing = completenessFixture(t, { cwd: repo.dir });
  const missingBlock = await publishTerminal(missing);
  assert.equal(missingBlock.state, 'ok');
  assert.equal(missingBlock.ledger, 'no_report');
  assert.equal(missingBlock.addressed, 0);
});

test('a review profile, the flag off and a missing cwd each skip the check with its own reason', async (t) => {
  const reviewBlock = await publishTerminal(completenessFixture(t, { profile: 'review', cwd: emptyDir(t) }));
  assert.equal(reviewBlock.state, 'skipped');
  assert.equal(reviewBlock.reason, 'review_profile');
  assert.equal(reviewBlock.candidates, 0);

  const noCwdBlock = await publishTerminal(completenessFixture(t, { cwd: null }));
  assert.equal(noCwdBlock.state, 'skipped');
  assert.equal(noCwdBlock.reason, 'no_cwd');

  const prior = process.env.CTM_RELATED_SITES;
  process.env.CTM_RELATED_SITES = '0';
  try {
    const offBlock = await publishTerminal(completenessFixture(t, { cwd: emptyDir(t) }));
    assert.equal(offBlock.state, 'skipped');
    assert.equal(offBlock.reason, 'flag_off');
  } finally {
    if (prior === undefined) delete process.env.CTM_RELATED_SITES; else process.env.CTM_RELATED_SITES = prior;
  }
});

test('every engine refusal becomes state:\'error\' with its reason — never a throw', async (t) => {
  const notGit = await publishTerminal(completenessFixture(t, { cwd: emptyDir(t) }));
  assert.equal(notGit.state, 'error');
  assert.equal(notGit.reason, 'not_git');

  const tracker = makeRepoTracker();
  t.after(() => tracker.cleanup());
  const clean = tracker.make(); // committed, nothing modified against HEAD
  const noChanges = await publishTerminal(completenessFixture(t, { cwd: clean.dir }));
  assert.equal(noChanges.state, 'error');
  assert.equal(noChanges.reason, 'no_changes');

  // `git_failed` is the SECOND-call failure: the engine's own `not_git` classifier owns the first
  // (`rev-parse`) throw, so the fake answers that one and dies on the diff that follows.
  const failed = await publishTerminal(completenessFixture(t, {
    cwd: emptyDir(t),
    relatedRun: async (args) => {
      if (args.includes('rev-parse')) return { code: 0, stdout: 'true\n' };
      throw new Error('runner died');
    },
  }));
  assert.equal(failed.state, 'error');
  assert.equal(failed.reason, 'git_failed');

  // budget_exceeded needs the engine's own documented fake clock: the runner advances
  // the clock past the 20 s wall-clock budget between two git calls. `now` is the seam the check
  // forwards to the engine.
  let elapsed = 0;
  const overBudget = completenessFixture(t, {
    cwd: emptyDir(t),
    relatedRun: async () => { elapsed = 25000; return { code: 0, stdout: '' }; },
  });
  const overBudgetBlock = await overBudget.o.assessCompletenessAtTerminal(overBudget.id, { now: () => Date.now() + elapsed });
  assert.equal(overBudgetBlock.state, 'error');
  assert.equal(overBudgetBlock.reason, 'budget_exceeded');

  // None of the four threw into the terminal path: each wrote its block, so the chain resolved.
  assert.equal(overBudget.runtime().completeness.reason, 'budget_exceeded');
});

test('the completeness check runs after the scope audit — a slow engine never drops touched_paths', async (t) => {
  const runGit = async (args) => {
    await sleep(25);
    if (args[0] === 'status') return Buffer.from(' M a.py\0');
    if (args[0] === 'rev-parse') return Buffer.from('abc\n');
    return Buffer.alloc(0);
  };
  const relatedRun = async () => { await sleep(25); return { code: 0, stdout: '' }; };
  const f = completenessFixture(t, { cwd: emptyDir(t), runGit, relatedRun });
  f.o.publishWorkerEvent(f.id, 'terminal', { at_ms: 1, status: 'report_ready' });
  await f.settled;
  const runtime = f.runtime();
  assert.deepEqual(runtime.touched_paths, ['a.py'], 'the audit persisted the touch set');
  assert.ok(runtime.completeness, 'and the completeness block is written too');
  assert.equal(runtime.completeness.reason, 'no_changes', 'the fake engine saw no working-tree change');
  const auditWrite = f.writes.findIndex((p) => typeof p.runtime_json === 'string' && p.runtime_json.includes('touched_paths'));
  const completeWrite = f.writes.findIndex((p) => typeof p.runtime_json === 'string' && p.runtime_json.includes('"completeness"'));
  assert.ok(auditWrite >= 0 && completeWrite > auditWrite, 'the audit write lands strictly before the completeness write');
});

test('getWorkerStatus emits runtime_json.completeness, reads pending while unwritten, and omits it with the flag off', () => {
  const id = crypto.randomUUID();
  const block = { v: 1, generation: 1, at: 5, state: 'ok', candidates: 1, addressed: 0, unaddressed: [{ site: 'b.py:1', relation: 'same_name_def', via: 'target_fn' }], related_rows: 0, ledger: 'ok' };
  const read = (runtime, rowPatch = {}, session = null) => {
    const row = {
      ctm_session_id: id, generation: 1, agent: 'claude', created_at: '2026-10-10T00:00:00.000Z',
      terminal_at: '2026-12-01T00:00:00.000Z', terminal_status: 'report_ready', failure_json: '',
      launch_json: JSON.stringify({ cwd: '/repo', workerProfile: 'implementation' }), runtime_json: runtime,
      ...rowPatch,
    };
    S.delegateWorker.configure({
      ...pcontinuationFixture.makeDeps({ dataDir: os.tmpdir(), session, row: { agent_role: 'worker' }, workerRow: row }),
      dbModule: {
        getAgentSessionByCtmId: () => ({ agent_role: 'worker' }),
        getWorkerSession: () => row,
        updateWorkerSession: () => true,
      },
    });
    return S.delegateWorker.getWorkerStatus(id);
  };
  assert.deepEqual(read(JSON.stringify({ generation: 1, completeness: block })).completeness, block);
  // Terminal, but this generation's block is not written yet.
  assert.deepEqual(read(JSON.stringify({ generation: 1 })).completeness, { state: 'pending' });
  // A block from an older generation is not this generation's answer (the row has moved on to
  // generation 2 while the stored block is still generation 1's).
  assert.deepEqual(read(JSON.stringify({ generation: 2, completeness: block }), { generation: 2 }).completeness, { state: 'pending' });
  // Not terminal: a live session with a running turn counter reads 'working', so there is no block
  // and no pending claim either (the check has not run and will not until this generation ends).
  const liveSession = { _workerTurnCounter: { count: 2, lastActivityAt: Date.now(), terminal: null, toolCounts: {} } };
  const live = read(JSON.stringify({ generation: 1 }), { terminal_at: '', terminal_status: '' }, liveSession);
  assert.equal(live.status, 'working', `a non-terminal row reads ${live.status}`);
  assert.equal('completeness' in live, false);
  // The flag off restores the pre-change payload byte for byte -- no key at all.
  const prior = process.env.CTM_RELATED_SITES;
  process.env.CTM_RELATED_SITES = '0';
  try {
    assert.equal('completeness' in read(JSON.stringify({ generation: 1, completeness: block })), false);
  } finally {
    if (prior === undefined) delete process.env.CTM_RELATED_SITES; else process.env.CTM_RELATED_SITES = prior;
  }
});

// ---- A busy-lock failure in the terminal scope audit must not suppress the
// completeness block. Both terminal runtime_json writes are replay-safe read-modify-writes (each
// attempt re-reads the row) and wait out a transient SQLITE_WRITE_LOCK_BUSY through the repo's ONE
// bounded busy-retry helper. Each step reports its OWN failure, so an audit failure never skips the
// chained completeness step.
const busyErr = () => Object.assign(new Error('write lock busy'), { code: 'SQLITE_WRITE_LOCK_BUSY' });
// The completeness write re-reads and merges the row, so once the audit has landed its payload also
// carries `scopeViolations`; the audit write is the one that carries it WITHOUT a completeness block.
const isAuditWrite = (patch) => typeof patch.runtime_json === 'string'
  && patch.runtime_json.includes('scopeViolations') && !patch.runtime_json.includes('"completeness"');
const isCompletenessWrite = (patch) => typeof patch.runtime_json === 'string' && patch.runtime_json.includes('"completeness"');
const countWrites = (f, predicate) => f.writes.filter(predicate).length;

test('an audit write hitting SQLITE_WRITE_LOCK_BUSY once is retried and the completeness block is still written', async (t) => {
  const repo = sameNameDefRepo(t);
  let faulted = false;
  const f = completenessFixture(t, {
    cwd: repo.dir, reportText: ledgerReport(),
    writeFault: (patch) => (!isAuditWrite(patch) || faulted ? null : (faulted = true, busyErr())),
  });
  const block = await publishTerminal(f);
  assert.equal(block.state, 'ok', 'the completeness step ran');
  assert.deepEqual(f.runtime().touched_paths, ['a.py'], 'the retried audit write still landed');
  assert.equal(countWrites(f, isAuditWrite), 2, 'the audit write was attempted, then retried once');
  assert.equal(f.observationErrors.length, 0, 'a recovered busy write is not reported as a failure');
});

test('an audit write failing SQLITE_WRITE_LOCK_BUSY every time still runs the completeness step, written, and reports once', async (t) => {
  const repo = sameNameDefRepo(t);
  const f = completenessFixture(t, {
    cwd: repo.dir, reportText: ledgerReport(),
    writeFault: (patch) => (isAuditWrite(patch) ? busyErr() : null),
  });
  const block = await publishTerminal(f);
  assert.equal(block.state, 'ok', 'completeness ran despite the audit never landing');
  assert.equal('scopeViolations' in f.runtime(), false, 'the audit write never landed');
  // The fixture injects {retries:2} through the factory seam, so a permanent busy lock gives exactly
  // 3 attempts -- this pins that the seam drives the count and that the budget is bounded.
  assert.equal(countWrites(f, isAuditWrite), 3, 'the audit write was retried up to the injected budget');
  assert.equal(f.observationErrors.length, 1, 'the audit failure is reported exactly once');
});

test('a completeness write hitting SQLITE_WRITE_LOCK_BUSY once lands on its retry', async (t) => {
  const repo = sameNameDefRepo(t);
  let faulted = false;
  const f = completenessFixture(t, {
    cwd: repo.dir, reportText: ledgerReport(),
    writeFault: (patch) => (!isCompletenessWrite(patch) || faulted ? null : (faulted = true, busyErr())),
  });
  const block = await publishTerminal(f);
  assert.equal(block.state, 'ok');
  assert.deepEqual(f.runtime().touched_paths, ['a.py'], 'the earlier audit write survives the completeness retry');
  assert.equal(countWrites(f, isCompletenessWrite), 2, 'the completeness write was attempted, then retried once');
  assert.equal(f.observationErrors.length, 0);
});

test('an audit retry re-reads runtime_json, so a field a concurrent writer added between attempts survives', async (t) => {
  const repo = sameNameDefRepo(t);
  let f = null;
  let faulted = false;
  f = completenessFixture(t, {
    cwd: repo.dir, reportText: ledgerReport(),
    writeFault: (patch) => {
      if (!isAuditWrite(patch) || faulted) return null;
      faulted = true;
      // A concurrent writer persists an unrelated field between the audit's failed attempt and its retry.
      const row = f.getRow();
      row.runtime_json = JSON.stringify({ ...JSON.parse(row.runtime_json), concurrent_field: 'survives' });
      return busyErr();
    },
  });
  const block = await publishTerminal(f);
  assert.equal(block.state, 'ok');
  assert.equal(f.runtime().concurrent_field, 'survives', 'the retry merged into the freshest row');
  assert.deepEqual(f.runtime().touched_paths, ['a.py']);
});

test('a NON-busy audit write error is not retried, and completeness still runs and reports once', async (t) => {
  const repo = sameNameDefRepo(t);
  const f = completenessFixture(t, {
    cwd: repo.dir, reportText: ledgerReport(),
    writeFault: (patch) => (isAuditWrite(patch) ? Object.assign(new Error('disk full'), { code: 'SQLITE_IOERR' }) : null),
  });
  const block = await publishTerminal(f);
  assert.equal(block.state, 'ok');
  assert.equal(countWrites(f, isAuditWrite), 1, 'a non-busy error is rethrown on the first attempt');
  assert.equal(f.observationErrors.length, 1);
});

test('audit and completeness writes that each hit busy once both land', async (t) => {
  const repo = sameNameDefRepo(t);
  let auditFaulted = false;
  let completeFaulted = false;
  const f = completenessFixture(t, {
    cwd: repo.dir, reportText: ledgerReport(),
    writeFault: (patch) => {
      if (isAuditWrite(patch) && !auditFaulted) { auditFaulted = true; return busyErr(); }
      if (isCompletenessWrite(patch) && !completeFaulted) { completeFaulted = true; return busyErr(); }
      return null;
    },
  });
  const block = await publishTerminal(f);
  assert.equal(block.state, 'ok');
  assert.deepEqual(f.runtime().touched_paths, ['a.py'], 'the audit write landed');
  assert.equal(countWrites(f, isAuditWrite), 2);
  assert.equal(countWrites(f, isCompletenessWrite), 2);
  assert.equal(f.observationErrors.length, 0);
});

test('with both terminal writes failing busy every time, each step reports its own failure once', async (t) => {
  const repo = sameNameDefRepo(t);
  const f = completenessFixture(t, {
    cwd: repo.dir, reportText: ledgerReport(),
    writeFault: (patch) => ((isAuditWrite(patch) || isCompletenessWrite(patch)) ? busyErr() : null),
  });
  f.o.publishWorkerEvent(f.id, 'terminal', { at_ms: 1, status: 'report_ready' });
  for (let i = 0; i < 240 && f.observationErrors.length < 2; i += 1) await sleep(25);
  assert.equal(f.observationErrors.length, 2, 'the audit and the completeness step each report exactly once');
  assert.equal(countWrites(f, isAuditWrite), 3, 'the audit write used its whole injected budget');
  assert.equal(countWrites(f, isCompletenessWrite), 3, 'the completeness write was retried up to its budget');
});

test('both terminal writers share ONE bounded retry budget, sized for the observed contention', () => {
  const completeness = require('../../../lib/session-create/worker-completeness');
  const observability = require('../../../lib/session-create/worker-observability');
  // The retry budget must cover the observed terminal-write contention. Linear back-off =>
  // 100+200+...+6000 ms = 183 s worst case.
  assert.deepEqual(completeness.TERMINAL_RUNTIME_WRITE_RETRY, { retries: 60, backoffMs: 100 });
  assert.strictEqual(observability.TERMINAL_RUNTIME_WRITE_RETRY, completeness.TERMINAL_RUNTIME_WRITE_RETRY,
    'one shared constant, required not copied');
});

test('a fixture-injected retry budget is honoured (0 further attempts past the seam value)', async (t) => {
  const repo = sameNameDefRepo(t);
  const f = completenessFixture(t, {
    cwd: repo.dir, reportText: ledgerReport(), writeRetry: { retries: 0, backoffMs: 1 },
    writeFault: (patch) => (isAuditWrite(patch) ? busyErr() : null),
  });
  const block = await publishTerminal(f);
  assert.equal(block.state, 'ok', 'completeness still runs');
  assert.equal(countWrites(f, isAuditWrite), 1, '{retries:0} means a single attempt, then report');
  assert.equal(f.observationErrors.length, 1);
});
