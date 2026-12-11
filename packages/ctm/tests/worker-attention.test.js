'use strict';
// The attention-delivery unit tests: one fact per worker+generation+kind,
// hook-mode submitToLead text and clientMessageId; the fact is PERSISTED before it is
// delivered; CTM_WORKER_ATTENTION_WAKE=0 sends and wakes nothing, denials are still
// recorded; and no terminal.json / .delivered marker is written by any attention path.
//
// Everything is a fake: no db, no fs, no clock, no server. The observer's own half is in
// tests/worker-turn-count.03.test.js; the wait-path half is in
// tests/delegate-worker-status-truth.test/init/02.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { readLogicalSource } = require('./helpers/source-slice');
const { createWorkerAttention, newestAttentionFact, attentionIsActionable, attentionSuppressReason, ATTENTION_KINDS } = require('../lib/session-create/worker-attention');
const { normalizeOwnedPathList } = require('../lib/session-create/worker-brief');
const notices = require('../lib/session-create/worker-notices');

// A row store standing in for worker_sessions: `runtime_json` is the only column attention writes.
function rowStore(row = {}) {
  const rows = new Map();
  if (row.ctm_session_id) rows.set(row.ctm_session_id, row);
  const writes = [];
  return {
    writes,
    rows,
    getWorkerRow: (id) => rows.get(id) || null,
    updateWorkerRow: (id, patch) => {
      writes.push({ id, patch });
      rows.set(id, { ...(rows.get(id) || { ctm_session_id: id }), ...patch });
      return true;
    },
    runtime: (id) => JSON.parse(rows.get(id).runtime_json || '{}'),
  };
}

function fixture({ row = {}, wakeMode = 'wait', overrides = {} } = {}) {
  const store = rowStore({ ctm_session_id: 'w-1', generation: 1, parent_ctm_session_id: 'lead-1', ...row });
  const submits = [];
  const wakes = [];
  const attention = createWorkerAttention({
    getWorkerRow: store.getWorkerRow,
    updateWorkerRow: store.updateWorkerRow,
    leadWakeMode: () => wakeMode,
    submitToLead: async (args) => { submits.push(args); return { ok: true, deliveredVia: 'inbox-watch' }; },
    wakeWaiters: (id, why) => wakes.push([id, why]),
    now: () => 1234,
    ...overrides,
  });
  return { attention, store, submits, wakes };
}

test('a hook-mode lead is sent the attention line once, and a second note for the same generation sends nothing', async () => {
  const f = fixture({ wakeMode: 'hook' });
  const first = await f.attention.note('w-1', { generation: 1, kind: 'permission_denied', tool: 'Edit', path: '/w/x.js' });
  assert.equal(first.delivered, true);
  assert.equal(first.via, 'inbox-watch');
  assert.equal(f.submits.length, 1);
  assert.equal(f.wakes.length, 1, 'wait-mode waiters are woken too (harmless when none is parked)');
  assert.deepEqual(f.wakes[0], ['w-1', 'attention']);
  assert.equal(
    f.submits[0].text,
    'Worker w-1 (generation 1) was refused Edit on /w/x.js: not in its owned files. '
      + 'It continues with what it can. Next: stop it and resume with owned_paths listing that file, or let it finish.',
  );
  assert.equal(f.submits[0].sessionId, 'lead-1', 'the parent is the lead');
  assert.equal(f.submits[0].clientMessageId, 'worker-attention:w-1:1:permission_denied');

  const second = await f.attention.note('w-1', { generation: 1, kind: 'permission_denied', tool: 'Edit', path: '/w/x.js' });
  assert.deepEqual(second, { delivered: false, via: null, reason: 'already' });
  assert.equal(f.submits.length, 1, 'one fact per (worker, generation, kind)');
});

test('a NEW generation sends again, and the clientMessageId names it', async () => {
  const f = fixture({ wakeMode: 'hook' });
  await f.attention.note('w-1', { generation: 1, kind: 'permission_denied', tool: 'Edit', path: '/w/x.js' });
  await f.attention.note('w-1', { generation: 2, kind: 'permission_denied', tool: 'Write', path: '/w/y.js' });
  assert.equal(f.submits.length, 2);
  assert.equal(f.submits[1].clientMessageId, 'worker-attention:w-1:2:permission_denied');
  assert.match(f.submits[1].text, /generation 2\) was refused Write on \/w\/y\.js/);
});

test('a wait-mode lead gets no submitToLead, only the waiter wake', async () => {
  const f = fixture({ wakeMode: 'wait' });
  const result = await f.attention.note('w-1', { generation: 1, kind: 'permission_denied', tool: 'Edit', path: '/w/x.js' });
  assert.deepEqual(result, { delivered: true, via: 'waiter' });
  assert.deepEqual(f.submits, []);
  assert.deepEqual(f.wakes, [['w-1', 'attention']]);
});

test('the fact is PERSISTED before submitToLead is called', async () => {
  const order = [];
  const f = fixture({ wakeMode: 'hook' });
  const attention = createWorkerAttention({
    getWorkerRow: f.store.getWorkerRow,
    updateWorkerRow: (id, patch) => { order.push('persist'); return f.store.updateWorkerRow(id, patch); },
    leadWakeMode: () => 'hook',
    submitToLead: async (args) => { order.push('submit'); return { ok: true, deliveredVia: 'pty' }; },
    wakeWaiters: () => { order.push('wake'); },
    now: () => 4321,
  });
  await attention.note('w-1', { generation: 3, kind: 'permission_denied', tool: 'Edit', path: '/w/x.js' });
  assert.deepEqual(order, ['persist', 'wake', 'submit'], 'the mark lands before delivery, so a restart cannot double-send');
  assert.deepEqual(f.store.runtime('w-1').attention.permission_denied, { generation: 3, at_ms: 4321, tool: 'Edit', path: '/w/x.js' });
  assert.equal(f.store.writes.length, 1);
});

test('CTM_WORKER_ATTENTION_WAKE=0 sends nothing and wakes nothing (the default is ON)', async () => {
  const previous = process.env.CTM_WORKER_ATTENTION_WAKE;
  try {
    process.env.CTM_WORKER_ATTENTION_WAKE = '0';
    const off = fixture({ wakeMode: 'hook' });
    // No `enabled` override: the module default reads the flag at CALL time through lib/env-flags.
    const result = await createWorkerAttention({
      getWorkerRow: off.store.getWorkerRow,
      updateWorkerRow: off.store.updateWorkerRow,
      leadWakeMode: () => 'hook',
      submitToLead: async (args) => { off.submits.push(args); return { ok: true }; },
      wakeWaiters: (id, why) => off.wakes.push([id, why]),
      now: () => 1,
    }).note('w-1', { generation: 1, kind: 'permission_denied', tool: 'Edit', path: '/w/x.js' });
    assert.deepEqual(result, { delivered: false, via: null, reason: 'disabled' });
    assert.deepEqual(off.submits, []);
    assert.deepEqual(off.wakes, []);
    assert.equal(off.store.writes.length, 0, 'nothing is persisted either');

    // ... and ON for any other token (default in source).
    process.env.CTM_WORKER_ATTENTION_WAKE = '1';
    const on = fixture({ wakeMode: 'hook' });
    const enabled = await createWorkerAttention({
      getWorkerRow: on.store.getWorkerRow,
      updateWorkerRow: on.store.updateWorkerRow,
      leadWakeMode: () => 'hook',
      submitToLead: async (args) => { on.submits.push(args); return { ok: true, deliveredVia: 'pty' }; },
      wakeWaiters: (id, why) => on.wakes.push([id, why]),
      now: () => 1,
    }).note('w-1', { generation: 1, kind: 'permission_denied', tool: 'Edit', path: '/w/x.js' });
    assert.equal(enabled.delivered, true);
    assert.equal(on.submits.length, 1);
  } finally {
    if (previous === undefined) delete process.env.CTM_WORKER_ATTENTION_WAKE;
    else process.env.CTM_WORKER_ATTENTION_WAKE = previous;
  }
});

test('no terminal.json and no .delivered marker is written by any attention path', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-attention-'));
  try {
    const before = new Set(fs.readdirSync(dir));
    const f = fixture({ wakeMode: 'hook', row: { report_path: path.join(dir, 'w-1.md') } });
    await f.attention.note('w-1', { generation: 1, kind: 'permission_denied', tool: 'Edit', path: '/w/x.js' });
    await f.attention.note('w-1', { generation: 1, kind: 'report_waiting' });
    assert.deepEqual([...fs.readdirSync(dir)].filter((name) => !before.has(name)), [], 'attention writes no file');
    assert.equal(fs.existsSync(path.join(dir, 'w-1.terminal.json')), false);
    assert.equal(fs.existsSync(path.join(dir, 'w-1.delivered')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── A `permission_denied` fact wakes a lead only when it NAMES A FILE. Every fact is
// still persisted and shown by `memda_worker_status`; the file-less ones (a bare Bash/Monitor/
// WebSearch refusal -- 166 of 255 facts in the window below) wake nobody, so the lead is not
// interrupted for something it cannot act on. `report_waiting` is unchanged.

test('a permission_denied fact with NO file is persisted, wakes nobody, and returns not_actionable', async () => {
  const queueCalls = [];
  const f = fixture({ wakeMode: 'hook', overrides: { queueForLead: (fact) => { queueCalls.push(fact); return { receipt_id: 'stub' }; } } });
  const result = await f.attention.note('w-1', { generation: 1, kind: 'permission_denied', tool: 'Bash', path: null });
  assert.deepEqual(result, { delivered: false, via: null, reason: 'not_actionable' });
  assert.deepEqual(f.wakes, [], 'no waiter wake');
  assert.deepEqual(f.submits, [], 'no hook submit');
  assert.deepEqual(queueCalls, [], 'nothing is queued for the lead');
  assert.equal(f.store.writes.length, 1, 'the fact is still persisted');
  assert.deepEqual(f.store.runtime('w-1').attention.permission_denied, { generation: 1, at_ms: 1234, tool: 'Bash', path: null });

  // An empty-string path is not a file either.
  const empty = fixture({ wakeMode: 'hook' });
  assert.deepEqual(await empty.attention.note('w-1', { generation: 1, kind: 'permission_denied', tool: 'Bash', path: '' }), { delivered: false, via: null, reason: 'not_actionable' });
  assert.equal(empty.store.writes.length, 1);
  assert.deepEqual(empty.wakes, []);
});

test('a permission_denied WITH a file is unchanged (hook submit, wait wake, refused submit queues); report_waiting is unchanged', async () => {
  const hook = fixture({ wakeMode: 'hook' });
  const written = await hook.attention.note('w-1', { generation: 1, kind: 'permission_denied', tool: 'Write', path: '/w/new.js' });
  assert.equal(written.delivered, true);
  assert.equal(hook.submits.length, 1);
  assert.match(hook.submits[0].text, /was refused Write on \/w\/new\.js: not in its owned files/);
  assert.deepEqual(hook.wakes, [['w-1', 'attention']]);

  const wait = fixture({ wakeMode: 'wait' });
  assert.deepEqual(await wait.attention.note('w-1', { generation: 1, kind: 'permission_denied', tool: 'Edit', path: '/w/x.js' }), { delivered: true, via: 'waiter' });
  assert.deepEqual(wait.wakes, [['w-1', 'attention']]);

  const queueCalls = [];
  const refused = fixture({ wakeMode: 'hook', overrides: { submitToLead: async () => ({ ok: false, error: 'session_not_live' }), queueForLead: (fact) => { queueCalls.push(fact); return { receipt_id: 'stub' }; } } });
  assert.deepEqual(await refused.attention.note('w-1', { generation: 1, kind: 'permission_denied', tool: 'Edit', path: '/w/x.js' }), { delivered: false, via: 'queued', reason: 'session_not_live' });
  assert.equal(queueCalls.length, 1);

  // report_waiting carries no path but is always actionable -- its wake is unchanged.
  const rw = fixture({ wakeMode: 'hook', overrides: { reportState: () => ({ reportMtimeMs: 500, terminalExists: false }) } });
  const waited = await rw.attention.note('w-1', { generation: 1, kind: 'report_waiting', generation_started_at_ms: 100 });
  assert.equal(waited.delivered, true);
  assert.equal(rw.submits.length, 1);
  assert.match(rw.submits[0].text, /wrote its report and is waiting/);
});

test('attentionIsActionable: report_waiting is always actionable; permission_denied only with a non-empty path; junk is not actionable', () => {
  assert.equal(attentionIsActionable({ kind: 'report_waiting' }), true);
  assert.equal(attentionIsActionable({ kind: 'permission_denied', path: '/w/x.js' }), true);
  assert.equal(attentionIsActionable({ kind: 'permission_denied', path: null }), false);
  assert.equal(attentionIsActionable({ kind: 'permission_denied', path: '' }), false);
  assert.equal(attentionIsActionable({ kind: 'permission_denied' }), false);
  assert.equal(attentionIsActionable({ kind: 'other', path: '/w/x.js' }), false);
  assert.equal(attentionIsActionable(null), false);
  assert.equal(attentionIsActionable('nope'), false);
});

// ── A refusal OUTSIDE the worker's cwd is persisted but wakes no lead. The
// wake text promises "resume with owned_paths listing that file", and for an outside-cwd path
// that resume is always refused `brief_owned_path_outside_cwd` -- so the wake can never be acted on.
// Neutral fixture paths only (`/w`, `/tmp/p.js`); never a real worktree layout (layout-literal lint).

test('attentionIsActionable needs a path AND (when known) a cwd it stays inside', () => {
  assert.equal(attentionIsActionable({ kind: 'permission_denied', path: '/w/src/a.js', cwd: '/w' }), true, 'inside cwd');
  assert.equal(attentionIsActionable({ kind: 'permission_denied', path: '/tmp/p.js', cwd: '/w' }), false, 'outside cwd');
  assert.equal(attentionIsActionable({ kind: 'permission_denied', path: '/w/../x', cwd: '/w' }), false, '`..` escapes cwd');
  assert.equal(attentionIsActionable({ kind: 'permission_denied', path: '/w', cwd: '/w' }), false, 'cwd itself is not an owned file');
  assert.equal(attentionIsActionable({ kind: 'permission_denied', path: '/tmp/p.js' }), true, 'no cwd: unknown cwd keeps today\'s wake');
  assert.equal(attentionIsActionable({ kind: 'permission_denied', path: '/tmp/p.js', cwd: '' }), true, 'an empty cwd is not a known cwd');
  assert.equal(attentionIsActionable({ kind: 'permission_denied', path: '/tmp/p.js', cwd: null }), true, 'a null cwd is not a known cwd');
});

test('attentionSuppressReason is one decision with attentionIsActionable; a pathless fact is not_actionable, an outside path is outside_scope', () => {
  assert.equal(attentionSuppressReason({ kind: 'permission_denied', path: '/w/src/a.js', cwd: '/w' }), null, 'an in-scope fact wakes');
  assert.equal(attentionSuppressReason({ kind: 'permission_denied', path: '/tmp/p.js', cwd: '/w' }), 'outside_scope');
  assert.equal(attentionSuppressReason({ kind: 'permission_denied', path: null, cwd: '/w' }), 'not_actionable');
  assert.equal(attentionSuppressReason({ kind: 'permission_denied', path: '', cwd: '/w' }), 'not_actionable');
  assert.equal(attentionSuppressReason({ kind: 'permission_denied' }), 'not_actionable');
  assert.equal(attentionSuppressReason({ kind: 'report_waiting' }), null, 'report_waiting always wakes (unchanged)');
  assert.equal(attentionSuppressReason({ kind: 'other', path: '/w/x.js', cwd: '/w' }), 'not_actionable');
  assert.equal(attentionSuppressReason(null), 'not_actionable');
  // The two must NEVER disagree: `null` exactly when actionable, a string exactly when not.
  const sample = [
    { kind: 'permission_denied', path: '/w/a.js', cwd: '/w' },
    { kind: 'permission_denied', path: '/tmp/p.js', cwd: '/w' },
    { kind: 'permission_denied', path: '/tmp/p.js' },
    { kind: 'permission_denied', path: null, cwd: '/w' },
    { kind: 'permission_denied' },
    { kind: 'report_waiting' },
    { kind: 'other', path: '/w/a.js', cwd: '/w' },
    null,
  ];
  for (const fact of sample) {
    assert.equal(attentionSuppressReason(fact) === null, attentionIsActionable(fact), `reason null iff actionable for ${JSON.stringify(fact)}`);
  }
});

test('note() for a denial outside the worker cwd persists, wakes nobody, and returns outside_scope', async () => {
  const queueCalls = [];
  const f = fixture({
    wakeMode: 'hook',
    row: { launch_json: JSON.stringify({ cwd: '/w' }) },
    overrides: { queueForLead: (fact) => { queueCalls.push(fact); return { receipt_id: 'stub' }; } },
  });
  const result = await f.attention.note('w-1', { generation: 1, kind: 'permission_denied', tool: 'Write', path: '/tmp/p.js' });
  assert.deepEqual(result, { delivered: false, via: null, reason: 'outside_scope' });
  assert.deepEqual(f.wakes, [], 'no waiter wake');
  assert.deepEqual(f.submits, [], 'no hook submit');
  assert.deepEqual(queueCalls, [], 'nothing is queued for the lead');
  assert.equal(f.store.writes.length, 1, 'the fact is still persisted (the record is kept)');
  assert.deepEqual(f.store.runtime('w-1').attention.permission_denied, { generation: 1, at_ms: 1234, tool: 'Write', path: '/tmp/p.js' });
});

test('note() for a denial INSIDE the worker cwd wakes exactly as before (same text, same clientMessageId)', async () => {
  const f = fixture({ wakeMode: 'hook', row: { launch_json: JSON.stringify({ cwd: '/w' }) } });
  const result = await f.attention.note('w-1', { generation: 1, kind: 'permission_denied', tool: 'Edit', path: '/w/src/a.js' });
  assert.equal(result.delivered, true);
  assert.equal(result.via, 'inbox-watch');
  assert.deepEqual(f.wakes, [['w-1', 'attention']]);
  assert.equal(f.submits.length, 1);
  assert.equal(f.submits[0].text,
    'Worker w-1 (generation 1) was refused Edit on /w/src/a.js: not in its owned files. '
      + 'It continues with what it can. Next: stop it and resume with owned_paths listing that file, or let it finish.');
  assert.equal(f.submits[0].clientMessageId, 'worker-attention:w-1:1:permission_denied');
});

test('normalizeOwnedPathList refuses exactly the paths attentionIsActionable suppresses', () => {
  const cwd = '/w';
  const paths = ['/w/a.js', '/w/src/deep/b.js', '/w/../x.js', '/etc/x', '/w', '/tmp/p.js', '/data/worker-reports/x.probe.js', '/w-sibling/a.js'];
  for (const p of paths) {
    const actionable = attentionIsActionable({ kind: 'permission_denied', path: p, cwd });
    let threw = null;
    try { normalizeOwnedPathList([p], cwd); } catch (error) { threw = error.code || error.name; }
    assert.equal(threw === 'brief_owned_path_outside_cwd', !actionable,
      `the wake ("resume with owned_paths") and the resume must agree for ${p}: accepted=${threw === null}, actionable=${actionable}`);
  }
  // The same table fed cwd-relative (the form a brief actually uses) agrees too.
  for (const p of ['a.js', 'src/deep/b.js', '../x.js']) {
    const actionable = attentionIsActionable({ kind: 'permission_denied', path: p, cwd });
    let threw = null;
    try { normalizeOwnedPathList([p], cwd); } catch (error) { threw = error.code || error.name; }
    assert.equal(threw === 'brief_owned_path_outside_cwd', !actionable, `relative entry ${p} agrees`);
  }
});

test('an unparseable launch_json reads as unknown cwd and still wakes', async () => {
  const f = fixture({ wakeMode: 'hook', row: { launch_json: '{not json' } });
  const result = await f.attention.note('w-1', { generation: 1, kind: 'permission_denied', tool: 'Write', path: '/tmp/p.js' });
  assert.equal(result.delivered, true, 'a lost actionable wake costs more than one extra wake');
  assert.equal(result.via, 'inbox-watch');
  assert.equal(f.submits.length, 1);
  assert.equal(f.wakes.length, 1);
});

test('meta-test: 200 note() calls for 100 workers -- one persisted fact per (worker, generation, kind), zero submits for a file-less refusal, no rejected promise', async () => {
  const workers = new Map();
  for (let j = 0; j < 100; j += 1) {
    workers.set(`w-${j}`, { ctm_session_id: `w-${j}`, parent_ctm_session_id: `lead-${j % 4}`, runtime_json: '{}' });
  }
  const writes = [];
  const submits = [];
  const queued = [];
  const wakes = [];
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args);
  let submitCalls = 0;
  try {
    const attention = createWorkerAttention({
      getWorkerRow: (id) => workers.get(id) || null,
      updateWorkerRow: (id, patch) => { writes.push({ id, patch }); workers.set(id, { ...workers.get(id), ...patch }); },
      leadWakeMode: () => 'hook',
      // Fails every THIRD call. The stub THROWS, the worst case for the "never rejects" rule.
      submitToLead: async (args) => {
        submits.push(args);
        submitCalls += 1;
        if (submitCalls % 3 === 0) throw new Error('flaky submit');
        return { ok: true, deliveredVia: 'pty' };
      },
      wakeWaiters: (id, why) => wakes.push([id, why]),
      queueForLead: (fact) => { queued.push(fact); return { receipt_id: `r-${queued.length}` }; },
      reportState: () => ({ reportMtimeMs: 1, terminalExists: false }),
      now: () => 1000,
    });

    // A deterministic 100-fact plan (mixed kinds, generations and paths). Each fact is noted TWICE
    // so the dedupe path is exercised: the second call for a (worker, generation, kind) is `already`.
    const plan = [];
    for (let j = 0; j < 100; j += 1) {
      const kind = j % 2 === 1 ? 'report_waiting' : 'permission_denied';
      const hasPath = kind === 'permission_denied' && j % 4 === 0;
      plan.push({
        worker: `w-${j}`,
        generation: 1 + Math.floor(j / 50),
        kind,
        path: hasPath ? `/w/w-${j}.js` : null,
        actionable: kind === 'report_waiting' || hasPath,
      });
    }
    const note = (p) => attention.note(p.worker, { generation: p.generation, kind: p.kind, tool: 'Edit', path: p.path, generation_started_at_ms: 0 });
    const calls = [];
    for (const p of plan) calls.push(note(p), note(p));
    assert.equal(calls.length, 200, '200 note() calls');

    const results = await Promise.all(calls); // any rejection here fails the test (no rejected promise)
    assert.equal(results.length, 200);
    for (const r of results) assert.equal(typeof r.delivered, 'boolean');

    const actionable = plan.filter((p) => p.actionable).length;
    const fileless = plan.filter((p) => !p.actionable);
    // Exactly one PERSISTED fact per (worker, generation, kind). A fact that was also queued for the
    // lead gets a SECOND write carrying `queued_at_ms`, so the total is plan + queued.
    const factOf = (w) => {
      const state = JSON.parse(w.patch.runtime_json).attention;
      const writtenKind = Object.keys(state)[0];
      return { key: `${w.id}:${state[writtenKind].generation}:${writtenKind}`, queued: state[writtenKind].queued_at_ms !== undefined };
    };
    const persistWrites = writes.map(factOf).filter((f) => !f.queued);
    assert.equal(persistWrites.length, plan.length, 'exactly one persist write per distinct fact');
    assert.equal(new Set(persistWrites.map((f) => f.key)).size, plan.length, 'each (worker, generation, kind) is persisted exactly once');
    // Zero submits for a fact that names no file.
    const submittedIds = new Set(submits.map((s) => s.clientMessageId));
    for (const p of fileless) assert.ok(!submittedIds.has(`worker-attention:${p.worker}:${p.generation}:${p.kind}`), `${p.worker} was never submitted`);
    // Each actionable fact wakes and submits exactly once; every third submit throws -> queued, never lost.
    assert.equal(wakes.length, actionable, 'one wake per actionable fact');
    assert.equal(submits.length, actionable, 'one submit per actionable fact');
    assert.equal(queued.length, Math.floor(actionable / 3), 'every third submit is queued');
    assert.equal(errors.length, Math.floor(actionable / 3), 'each thrown submit is REPORTed once');
    assert.equal(results.filter((r) => r.reason === 'already').length, plan.length, 'the 100 repeat calls are `already`');
  } finally {
    console.error = originalError;
  }
});

test('a failing sink never throws into the observer (REPORT, not crash)', async () => {
  const errors = [];
  const original = console.error;
  console.error = (...args) => errors.push(args);
  try {
    const attention = createWorkerAttention({
      getWorkerRow: () => { throw new Error('db gone'); },
      updateWorkerRow: () => {},
      leadWakeMode: () => 'hook',
      submitToLead: async () => ({ ok: true }),
      wakeWaiters: () => {},
      now: () => 1,
    });
    const result = await attention.note('w-1', { generation: 1, kind: 'permission_denied', tool: 'Edit', path: '/w/x.js' });
    assert.deepEqual(result, { delivered: false, via: null, reason: 'error' });
    assert.equal(errors.length, 1, 'reported once');
    assert.match(String(errors[0][0]), /worker-attention/);
  } finally {
    console.error = original;
  }
});

test('the declared kinds are exactly two, and the text names the next step', () => {
  assert.deepEqual([...ATTENTION_KINDS], ['permission_denied', 'report_waiting']);
  // `report_waiting` is now gated on a fresh report, so this fixture provides one.
  const f = fixture({ wakeMode: 'hook', overrides: { reportState: () => ({ reportMtimeMs: 500, terminalExists: false }) } });
  return f.attention.note('w-1', { generation: 4, kind: 'report_waiting', generation_started_at_ms: 100 }).then(() => {
    assert.equal(
      f.submits[0].text,
      'Worker w-1 (generation 4) wrote its report and is waiting on its own background task. '
        + 'Read it now with memda_worker_status; the final wake still comes when it exits.',
    );
    assert.equal(f.submits[0].clientMessageId, 'worker-attention:w-1:4:report_waiting');
  });
});

// Report waiting. The
// `turn_end_waiting` trigger is the observer's (`tests/worker-turn-count.03.test.js`); this is the
// guard half (fed the event directly) plus the sink's own report-freshness gate.

test('report waiting (guard): a turn_end_waiting then terminal calls the sink once with the guard generation and start', () => {
  const { createProgressGuard } = require('../lib/session-create/worker-progress-guard');
  const { WorkerStreamObserver } = require('../lib/worker-turn-counter');
  const observer = new WorkerStreamObserver({ agent: 'claude' });
  const notes = [];
  const sink = { note: (id, fact) => { notes.push([id, fact]); return Promise.resolve({ delivered: true, via: 'waiter' }); } };
  const guard = createProgressGuard({
    session: { id: 'w-1' }, observer, now: () => 1000, recipe: { workerProfile: 'implementation' },
    setTimer: () => ({ unref() {} }), clearTimer: () => {}, onReportWaiting: sink,
  });
  guard.start(1000);
  observer.feed(JSON.stringify({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'bgtask0001' }] }) + '\n');
  observer.feed(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'STARTED' }) + '\n');
  observer.feed(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done' }) + '\n');
  assert.deepEqual(notes, [['w-1', { generation: 1, kind: 'report_waiting', generation_started_at_ms: 1000 }]]);
});

test('report_waiting with a fresh report persists, wakes waiters and (hook lead) submits the attention line once per generation', async () => {
  const f = fixture({ wakeMode: 'hook', overrides: { reportState: () => ({ reportMtimeMs: 500, terminalExists: false }) } });
  const first = await f.attention.note('w-1', { generation: 1, kind: 'report_waiting', generation_started_at_ms: 100 });
  assert.equal(first.delivered, true);
  assert.equal(first.via, 'inbox-watch');
  assert.deepEqual(f.wakes, [['w-1', 'attention']]);
  assert.equal(f.submits.length, 1);
  assert.equal(
    f.submits[0].text,
    'Worker w-1 (generation 1) wrote its report and is waiting on its own background task. '
      + 'Read it now with memda_worker_status; the final wake still comes when it exits.',
  );
  assert.equal(f.submits[0].sessionId, 'lead-1');
  assert.equal(f.submits[0].clientMessageId, 'worker-attention:w-1:1:report_waiting');
  assert.deepEqual(f.store.runtime('w-1').attention.report_waiting, { generation: 1, at_ms: 1234, tool: null, path: null });

  const second = await f.attention.note('w-1', { generation: 1, kind: 'report_waiting', generation_started_at_ms: 100 });
  assert.deepEqual(second, { delivered: false, via: null, reason: 'already' });
  assert.equal(f.submits.length, 1);
});

test('a stale report, an existing sentinel, a missing reportState or a missing mtime never delivers and persists nothing', async () => {
  const freshState = (state) => fixture({ wakeMode: 'hook', overrides: { reportState: () => state } });
  const call = (f, genStart) => f.attention.note('w-1', { generation: 1, kind: 'report_waiting', generation_started_at_ms: genStart });

  const stale = freshState({ reportMtimeMs: 100, terminalExists: false });
  assert.deepEqual(await call(stale, 100), { delivered: false, via: null, reason: 'no_report' });
  assert.equal(stale.store.writes.length, 0, 'nothing is persisted');
  assert.deepEqual(stale.submits, []);
  assert.deepEqual(stale.wakes, []);

  const terminal = freshState({ reportMtimeMs: 999, terminalExists: true });
  assert.deepEqual(await call(terminal, 100), { delivered: false, via: null, reason: 'terminal' });
  assert.equal(terminal.store.writes.length, 0);
  assert.deepEqual(terminal.submits, []);

  const absent = fixture({ wakeMode: 'hook' }); // no reportState dep -> fail closed
  assert.deepEqual(await call(absent, 100), { delivered: false, via: null, reason: 'no_report' });
  assert.equal(absent.store.writes.length, 0);

  const missing = freshState({ reportMtimeMs: null, terminalExists: false });
  assert.deepEqual(await call(missing, 100), { delivered: false, via: null, reason: 'no_report' });
  assert.equal(missing.store.writes.length, 0);

  // permission_denied is unchanged: it never consults reportState.
  const denied = fixture({ wakeMode: 'wait', overrides: { reportState: () => { throw new Error('must not be consulted'); } } });
  assert.deepEqual(await denied.attention.note('w-1', { generation: 1, kind: 'permission_denied', tool: 'Edit', path: '/w/x.js' }), { delivered: true, via: 'waiter' });
});

// The REAL production wiring (`attachProgressGuard` -> `deps.workerAttention`). The
// createProgressGuard tests above pass the sink directly, so they cannot catch a wiring slip in
// attachProgressGuard; these drive the real thing with a real observer.
function attachedGuard({ id, deps = {} } = {}) {
  const { attachProgressGuard } = require('../lib/session-create/worker-progress-guard');
  const calls = [];
  const sink = { calls, note: (workerId, fact) => { calls.push([workerId, fact]); return Promise.resolve({ delivered: true, via: 'waiter' }); } };
  const session = { id: id || 'w-attached', _workerAgent: 'claude', _workerProfile: 'implementation', ptyProcess: { kill() {} } };
  attachProgressGuard(session, { recipe: { workerProfile: 'implementation' }, generation: 1, deps: { workerAttention: sink, ...deps } });
  return { session, calls, line: (o) => session._workerTurnCounter.feed(JSON.stringify(o) + '\n') };
}

test('attachProgressGuard: a real permission_denied reaches the sink once, with the resolved path', () => {
  const f = attachedGuard({ id: 'w-deny' });
  try {
    f.line({ type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: '/w/only-mine.js' } }] } });
    f.line({ type: 'system', subtype: 'permission_denied', tool_name: 'Edit', tool_use_id: 't1', decision_reason_type: 'rule' });
    assert.deepEqual(f.calls, [['w-deny', { generation: 1, kind: 'permission_denied', tool: 'Edit', path: '/w/only-mine.js' }]]);
  } finally { f.session._progressGuard.stop(); }
});

test('attachProgressGuard: a real turn_end_waiting reaches the sink once, before the terminal', () => {
  const f = attachedGuard({ id: 'w-wait' });
  try {
    f.line({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'bgtask0001' }] });
    f.line({ type: 'result', subtype: 'success', is_error: false, result: 'STARTED' });
    f.line({ type: 'result', subtype: 'success', is_error: false, result: 'done' });
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0][0], 'w-wait');
    assert.equal(f.calls[0][1].kind, 'report_waiting');
    assert.equal(f.calls[0][1].generation, 1);
    assert.ok(Number.isFinite(f.calls[0][1].generation_started_at_ms), 'start() records a real epoch');
  } finally { f.session._progressGuard.stop(); }
});

test('newestAttentionFact flattens the newest persisted kind, and reads garbage as null', () => {
  assert.equal(newestAttentionFact(null), null);
  assert.equal(newestAttentionFact('nope'), null);
  assert.equal(newestAttentionFact({ permission_denied: { at_ms: 'x' } }), null);
  assert.deepEqual(newestAttentionFact({
    permission_denied: { generation: 1, at_ms: 10, tool: 'Edit', path: '/a.js' },
    report_waiting: { generation: 1, at_ms: 20, tool: null, path: null },
  }), { kind: 'report_waiting', generation: 1, at_ms: 20, tool: null, path: null });
  assert.deepEqual(newestAttentionFact({ permission_denied: { generation: 2, at_ms: 30, tool: 'Write', path: '/b.js' } }), {
    kind: 'permission_denied', generation: 2, at_ms: 30, tool: 'Write', path: '/b.js',
  });
});

// A REFUSED (or thrown) hook-mode submit is not delivered -- the fact goes into the lead's
// worker-notice queue, which the terminal backstop already drains and wakes for. `queueForLead` is the
// one new dep; every other behaviour of `note()` is unchanged (success and wait mode).

const PERMISSION_TEXT = 'Worker w-1 (generation 1) was refused Edit on /w/x.js: not in its owned files. '
  + 'It continues with what it can. Next: stop it and resume with owned_paths listing that file, or let it finish.';

test('a refused hook-mode submit queues the fact and records queued_at_ms', async () => {
  const queueCalls = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-queued-'));
  notices._resetForTest();
  try {
    const f = fixture({
      wakeMode: 'hook',
      overrides: {
        submitToLead: async () => ({ ok: false, error: 'session_not_live' }),
        // The real queue, so the fact is provably drinable by the backstop (the integration the wiring performs).
        queueForLead: (fact) => { queueCalls.push(fact); return notices.enqueueAttention(fact); },
      },
    });
    const result = await f.attention.note('w-1', { generation: 1, kind: 'permission_denied', tool: 'Edit', path: '/w/x.js' });

    assert.deepEqual(result, { delivered: false, via: 'queued', reason: 'session_not_live' });
    assert.deepEqual(queueCalls, [{
      parent: 'lead-1', worker_id: 'w-1', generation: 1, kind: 'permission_denied', text: PERMISSION_TEXT, at_ms: 1234,
    }], 'queueForLead is called once, with the attention text');
    const persisted = f.store.runtime('w-1').attention.permission_denied;
    assert.equal(persisted.queued_at_ms, 1234, 'the persisted mark records the queue time');
    assert.deepEqual(persisted, { generation: 1, at_ms: 1234, tool: 'Edit', path: '/w/x.js', queued_at_ms: 1234 }, 'the same shape plus queued_at_ms');
    // ... and the fact is really in the queue the backstop reads.
    assert.deepEqual(notices.pendingParents({ now: 1234, olderThanMs: 0 }), ['lead-1']);
    const drained = notices.drainNotices('lead-1', { now: 1234, stateDir: dir });
    assert.deepEqual(drained.notices.map((n) => [n.kind, n.attention_kind, n.text]), [['attention', 'permission_denied', PERMISSION_TEXT]]);
  } finally {
    notices._resetForTest();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a second note() for the same fact is `already`, and queueForLead is not called again', async () => {
  const queueCalls = [];
  const f = fixture({
    wakeMode: 'hook',
    overrides: {
      submitToLead: async () => ({ ok: false, error: 'session_not_live' }),
      queueForLead: (fact) => { queueCalls.push(fact); return { receipt_id: 'stub' }; },
    },
  });
  const first = await f.attention.note('w-1', { generation: 1, kind: 'permission_denied', tool: 'Edit', path: '/w/x.js' });
  assert.equal(first.reason, 'session_not_live');
  const second = await f.attention.note('w-1', { generation: 1, kind: 'permission_denied', tool: 'Edit', path: '/w/x.js' });
  assert.deepEqual(second, { delivered: false, via: null, reason: 'already' });
  assert.equal(queueCalls.length, 1, 'one fact per (worker, generation, kind) -- the restart-proof dedupe holds');
});

test('an accepted submit is unchanged and never queues', async () => {
  const queueCalls = [];
  const f = fixture({
    wakeMode: 'hook',
    overrides: {
      submitToLead: async () => ({ ok: true, deliveredVia: 'inbox-watch' }),
      queueForLead: (fact) => { queueCalls.push(fact); return null; },
    },
  });
  const result = await f.attention.note('w-1', { generation: 1, kind: 'permission_denied', tool: 'Edit', path: '/w/x.js' });
  assert.deepEqual(result, { delivered: true, via: 'inbox-watch' });
  assert.deepEqual(queueCalls, [], 'a delivered fact never enters the queue');
});

test('a THROWN submit queues the fact and note() resolves (never rejects)', async () => {
  const queueCalls = [];
  const errors = [];
  const original = console.error;
  console.error = (...args) => errors.push(args);
  try {
    const f = fixture({
      wakeMode: 'hook',
      overrides: {
        submitToLead: async () => { throw new Error('socket gone'); },
        queueForLead: (fact) => { queueCalls.push(fact); return { receipt_id: 'stub' }; },
      },
    });
    const result = await f.attention.note('w-1', { generation: 1, kind: 'permission_denied', tool: 'Edit', path: '/w/x.js' });
    assert.deepEqual(result, { delivered: false, via: 'queued', reason: 'error' });
    assert.deepEqual(queueCalls.map((fact) => fact.text), [PERMISSION_TEXT], 'the fact is queued, not lost');
    assert.equal(errors.length, 1, 'and the failure is still REPORTed once');
  } finally {
    console.error = original;
  }
});

test('a fault BEFORE the submit is not a refusal and never queues', async () => {
  const queueCalls = [];
  const errors = [];
  const original = console.error;
  console.error = (...args) => errors.push(args);
  try {
    // The row read throws: the failure is at or before persistence, not at the submit.
    const attention = createWorkerAttention({
      getWorkerRow: () => { throw new Error('db gone'); },
      updateWorkerRow: () => {},
      leadWakeMode: () => 'hook',
      submitToLead: async () => ({ ok: false, error: 'session_not_live' }),
      wakeWaiters: () => {},
      queueForLead: (fact) => { queueCalls.push(fact); return null; },
      now: () => 1,
    });
    assert.deepEqual(await attention.note('w-1', { generation: 1, kind: 'permission_denied', tool: 'Edit', path: '/w/x.js' }), { delivered: false, via: null, reason: 'error' });
    assert.deepEqual(queueCalls, [], 'nothing was submitted, so there is no refusal to queue');
    assert.equal(errors.length, 1);
  } finally {
    console.error = original;
  }
});

test('a wait-mode lead is unchanged (`waiter`) and never queues', async () => {
  const queueCalls = [];
  const f = fixture({ wakeMode: 'wait', overrides: { queueForLead: (fact) => { queueCalls.push(fact); return { receipt_id: 'stub' }; } } });
  const result = await f.attention.note('w-1', { generation: 1, kind: 'permission_denied', tool: 'Edit', path: '/w/x.js' });
  assert.deepEqual(result, { delivered: true, via: 'waiter' });
  assert.deepEqual(queueCalls, [], 'wait mode is unchanged (only hook mode changes)');
  assert.deepEqual(f.wakes, [['w-1', 'attention']]);
});

// ── The seen ledger + the Stop reconcile ────────────────────────────────────────────────
//
// CTM's only Stop-time check looked at LIVE workers, and a worker leaves that index
// the moment its terminal receipt is enqueued -- so a lead handed a `report_ready` notice it never
// acted on ended its turn with zero live workers and sat idle for 12 h 43 min.
//
// The SEEN ledger: a lead tool call whose raw input names one of its own workers, while that
// worker's current generation is terminal, is the lead having looked. The Stop RECONCILE
// lists the lead's terminal, DELIVERED, unseen, un-reminded results -- from rows and markers alone,
// never the live index -- once per (worker, generation). The two hook-path entry points under test are
// `worker-notices.noteLeadReferencesFromHook` (parses the raw forwarded payload itself) and
// `worker-notices.stopUnreadNotice` (the reconcile plus its diagnostic and its `finish`-time commit);
// lib/api/ingress.js is a single call line to each.
//
// Tier: unit. Temp stateDirs only, synthetic UUID-shaped ids, an in-memory worker_sessions, and the
// REAL hook entry point driven with a recorded response (the pattern tests/lead-work-notice.test.js
// uses). Nothing here sleeps, binds a port, or touches CTM; every temp dir is removed in the test's
// own `finally`. Folded into an IIFE so its helpers cannot collide with this file's names
// -- the test-file-count ceiling has no headroom. It lives HERE rather than in
// tests/worker-delivered-by-read.test.js because that file is over the file-size cap.
(() => {
  'use strict';

  const { test } = require('node:test');
  const assert = require('node:assert');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { EventEmitter } = require('node:events');

  const notices = require('../lib/session-create/worker-notices');
  const ww = require('../lib/session-create/worker-watch');
  const ingressApi = require('../lib/api/ingress');

  // Synthetic, UUID-shaped fixtures -- never a real session id.
  const LEAD = '11111111-2222-4333-8444-555555555555';
  const OTHER_LEAD = '11111111-2222-4333-8444-666666666666';
  const W_A = 'aaaaaaaa-1111-4222-8333-444444444444';
  const W_B = 'bbbbbbbb-1111-4222-8333-444444444444';
  const W_C = 'cccccccc-1111-4222-8333-444444444444';
  const UNKNOWN = 'deadbeef-1111-4222-8333-444444444444';
  // The incident's report_ready instant, kept RECENT: the Stop path reads the real clock for its 24 h
  // window (worker-notices.js unreadResults (c)), so a fixed calendar instant expires a day later.
  const T0 = Math.floor((Date.now() - 60 * 60 * 1000) / 1000) * 1000;
  const DAY_MS = 24 * 60 * 60 * 1000;
  const EPOCH = T0 - 60_000;
  const iso = (ms) => new Date(ms).toISOString();

  function tempDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-lead-unread-')); }
  function cleanup(dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ } }

  /** The activation epoch the reconcile reads (written once per process, cached). */
  function seedEpoch(dir, ms = EPOCH) {
    fs.mkdirSync(ww.watchRootFor(dir), { recursive: true });
    fs.writeFileSync(path.join(ww.watchRootFor(dir), '.lead-seen-epoch'), String(ms));
  }

  /** One worker_sessions row, in the column shape every reader of them uses. */
  function rowFor(id, { parent = LEAD, generation = 1, terminalAt = T0, status = 'report_ready', hiddenAt = '', runtime = {}, brief = null } = {}) {
    return {
      ctm_session_id: id, parent_ctm_session_id: parent, generation,
      terminal_at: terminalAt === null ? '' : iso(terminalAt), terminal_status: status, hidden_at: hiddenAt,
      runtime_json: JSON.stringify(runtime), report_path: `/tmp/worker-reports/${id}.md`,
      launch_json: brief ? JSON.stringify({ originalBriefPath: brief }) : '',
    };
  }

  /** The in-memory worker_sessions the paths under test read and write. */
  function fakeDb(rows, { busy = false } = {}) {
    const store = new Map(rows.map((r) => [r.ctm_session_id, { ...r }]));
    const writes = [];
    const db = {
      writes, store, busy,
      getWorkerSession: (id) => store.get(id) || null,
      // Write-lock repro: while `busy` is set this mirrors the primary's FAIL-FAST main-thread
      // SQLite write lock: every write throws SQLITE_WRITE_LOCK_BUSY.
      updateWorkerSession: (id, patch) => {
        if (db.busy) throw Object.assign(new Error('busy'), { code: 'SQLITE_WRITE_LOCK_BUSY' });
        writes.push({ id, patch });
        if (store.has(id)) store.set(id, { ...store.get(id), ...patch });
      },
      listWorkerSessionsByParent: (parent) => [...store.values()].filter((r) => r.parent_ctm_session_id === parent),
      runtimeOf: (id) => JSON.parse(store.get(id).runtime_json || '{}'),
    };
    return db;
  }

  /** A recorded hook response; `finish:false` answers with 'close' instead. */
  function hookResponse(finish) {
    const res = new EventEmitter();
    res.writableEnded = false;
    res.destroyed = false;
    res.writeHead = function writeHead(status) { this.status = status; return this; };
    res.end = function end(body) { this.body = String(body || ''); this.emit(finish ? 'finish' : 'close'); return this; };
    return res;
  }

  function drive(route, payload, finish = true) {
    const req = new EventEmitter();
    req.method = 'POST';
    req.destroyed = false;
    req.destroy = () => { req.destroyed = true; };
    const res = hookResponse(finish);
    ingressApi.handleClaudeHook(req, res, new URL(`http://localhost/hook/claude/${route}`));
    req.emit('data', Buffer.from(JSON.stringify(payload)));
    req.emit('end');
    return res;
  }

  function noticeTexts(res) {
    const body = res.body ? JSON.parse(res.body) : {};
    return Array.isArray(body.notices) ? body.notices.map((n) => n.text) : [];
  }

  /**
   * One fixture: a temp stateDir carrying the epoch file, an in-memory worker_sessions, and the
   * ingress configured with both. `stop` / `post` drive the REAL hook entry point.
   */
  async function withHarness(rows, { stale = false, epoch = EPOCH, busy = false } = {}, body) {
    const dir = tempDir();
    const previous = process.env.CTM_DATA_DIR;
    process.env.CTM_DATA_DIR = dir;
    notices._resetForTest();
    seedEpoch(dir, epoch);
    const db = fakeDb(rows, { busy });
    const diagnostics = [];
    ingressApi.configure({
      isLocalhost: () => true,
      dbModule: db,
      // A stale Stop is a Stop that arrived after a newer UserPromptSubmit -- no notices at all.
      telemetryReceiver: {
        hookClaude: () => (stale ? { stale: true } : undefined),
        hookCodexStop: () => {}, hookGemini: () => {}, hookOpencode: () => {}, hookCursor: () => {}, handleLogs: () => {},
      },
      observeHookCwd: () => {},
      recordSessionDiagnostic: (id, kind, payload) => diagnostics.push({ id, kind, payload }),
    });
    const raw = (toolName, toolInput, toolResponse) => {
      const inner = { tool_input: toolInput };
      if (toolResponse !== null && toolResponse !== undefined) inner.tool_response = toolResponse;
      return { ctm_id: LEAD, hook_event_name: 'PostToolUse', tool_name: toolName, prompt_id: 'p-lead-read', payload: JSON.stringify(inner) };
    };
    try {
      await body({
        dir, db, diagnostics,
        post: (toolName, toolInput, toolResponse = null, finish = true) => drive('PostToolUse', raw(toolName, toolInput, toolResponse), finish),
        stop: (finish = true, extra = {}) => drive('stop', { ctm_id: LEAD, hook_event_name: 'Stop', background_tasks: [], session_crons: [], ...extra }, finish),
      });
    } finally {
      if (previous === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = previous;
      notices._resetForTest();
      cleanup(dir);
    }
  }

  // ─── the SEEN ledger ──────────────────────────────────────────────────────────────

  test('a lead PostToolUse naming its own TERMINAL worker marks it seen at that generation', async () => {
    await withHarness([rowFor(W_A, { generation: 3 })], {}, async ({ db, post }) => {
      post('Bash', { command: `cat /tmp/worker-reports/${W_A}.md` });
      const seen = db.runtimeOf(W_A).lead_seen;
      assert.strictEqual(seen.generation, 3, 'the row’s own terminal generation');
      assert.ok(Number.isFinite(seen.at_ms) && seen.at_ms > 0, 'stamped with the call time');
      assert.strictEqual(db.writes.length, 1, 'exactly one merge-write');
    });
  });

  test('the same call while the worker is still LIVE (no terminal_at) writes nothing', async () => {
    await withHarness([rowFor(W_A, { terminalAt: null, runtime: {} })], {}, async ({ db, post }) => {
      post('Bash', { command: `cat /tmp/worker-reports/${W_A}.md` });
      assert.strictEqual(db.runtimeOf(W_A).lead_seen, undefined, 'a live generation is not a result');
      assert.deepEqual(db.writes, []);
    });
  });

  test('another lead’s worker, and an unknown UUID, write nothing', async () => {
    await withHarness([rowFor(W_A, { parent: OTHER_LEAD })], {}, async ({ db, post }) => {
      post('Bash', { command: `cat ${W_A}.md` });
      post('Bash', { command: `cat ${UNKNOWN}.md` });
      assert.deepEqual(db.writes, [], 'ownership and existence are both required');
      assert.strictEqual(db.runtimeOf(W_A).lead_seen, undefined);
    });
  });

  test('memda_worker_wait counts the id in its RESPONSE; a Bash call’s response does not', async () => {
    await withHarness([rowFor(W_A)], {}, async ({ db, post }) => {
      post('mcp__memda__memda_worker_wait', {}, { worker: { ctm_session_id: W_A }, status: 'report_ready' });
      assert.strictEqual(db.runtimeOf(W_A).lead_seen.generation, 1, 'the wait’s answer names the worker');

      db.store.set(W_A, rowFor(W_A)); // reset the mark, keep the same row
      post('Bash', { command: 'echo done' }, { stdout: `worker ${W_A} report_ready` });
      assert.strictEqual(db.runtimeOf(W_A).lead_seen, undefined, 'a Bash echo is not a look');
    });
  });

  test('lead_seen is monotonic, and every other runtime_json key survives the write', async () => {
    await withHarness([rowFor(W_A, { runtime: { keep: 'me', lead_seen: { generation: 3, at_ms: 1 } } })], {}, async ({ db }) => {
      const marked = notices.noteLeadReferences(LEAD, { command: W_A }, { toolName: 'Bash', dbModule: db, now: T0 });
      assert.deepEqual(marked, [], 'a gen-3 mark is never lowered to the row’s gen 1');
      assert.deepEqual(db.runtimeOf(W_A).lead_seen, { generation: 3, at_ms: 1 });
      assert.deepEqual(db.writes, []);

      db.store.set(W_A, rowFor(W_A, { generation: 2, runtime: { keep: 'me' } }));
      assert.deepEqual(notices.noteLeadReferences(LEAD, { command: W_A }, { toolName: 'Bash', dbModule: db, now: T0 }), [W_A]);
      const runtime = db.runtimeOf(W_A);
      assert.deepEqual(runtime.lead_seen, { generation: 2, at_ms: T0 });
      assert.strictEqual(runtime.keep, 'me', 'the merge keeps every other key');
    });
  });

  test('noteLeadReferences never throws — null dbModule, null input, unserializable input/response', async () => {
    await withHarness([rowFor(W_A)], {}, async ({ db }) => {
      assert.deepEqual(notices.noteLeadReferences(LEAD, null, { toolName: 'Bash', dbModule: null }), []);
      assert.deepEqual(notices.noteLeadReferences(LEAD, null, {}), []);
      assert.deepEqual(notices.noteLeadReferences('', { command: W_A }, { toolName: 'Bash', dbModule: db }), []);
      const cyclic = { command: W_A };
      cyclic.self = cyclic; // JSON.stringify throws on this
      assert.deepEqual(notices.noteLeadReferences(LEAD, cyclic, { toolName: 'Bash', dbModule: db }), []);
      assert.deepEqual(notices.noteLeadReferences(LEAD, { command: 'x' }, { toolName: 'mcp__memda__memda_worker_wait', response: cyclic, dbModule: db }), []);
      const throwing = { getWorkerSession: () => { throw new Error('row exploded'); }, updateWorkerSession: () => {} };
      assert.deepEqual(notices.noteLeadReferences(LEAD, { command: W_A }, { toolName: 'Bash', dbModule: throwing }), []);
      assert.deepEqual(db.writes, []);
    });
  });

  test('a notice-only delivery leaves leadReadAtMs null and arms nothing; the lead\'s own read is what arms the hide', async () => {
    await withHarness([rowFor(W_A, { generation: 2 })], {}, async ({ db, post }) => {
      const dw = require('../lib/session-create/delegate-worker');
      const rearms = [];
      const real = dw.rearmRetention;
      dw.rearmRetention = (id) => { rearms.push(id); return null; };
      try {
        // Notice bookkeeping only (the hook wake / `.delivered` paths): the fact was DELIVERED, never read.
        db.updateWorkerSession(W_A, { consumed_at: iso(T0), acknowledged_at: iso(T0) });
        assert.strictEqual(dw.leadReadAtMs(db.getWorkerSession(W_A)), null,
          'consumed_at/acknowledged_at are notice bookkeeping, not a read');
        assert.deepEqual(rearms, [], 'so nothing is scheduled');

        // The lead actually reads the report: the SEEN ledger lands and the one re-arm entry runs.
        post('Bash', { command: `cat /tmp/worker-reports/${W_A}.md` });
        assert.ok(Number.isFinite(dw.leadReadAtMs(db.getWorkerSession(W_A))), 'the read is the signal');
        assert.deepEqual(rearms, [W_A], 'and it goes through the ONE re-arm entry');
      } finally {
        dw.rearmRetention = real;
      }
    });
  });

  test('hook seam: noteLeadReferencesFromHook parses payload.payload itself, and never throws on a bad payload', async () => {
    await withHarness([rowFor(W_A, { generation: 2 })], {}, async ({ db }) => {
      // The real forwarded payload: `payload.payload` is the provider's raw JSON. Non-read tools read
      // only tool_input, so the 6-line block ingress used to carry is now this module's parse.
      const post = { payload: JSON.stringify({ tool_input: { command: `cat ${W_A}.md` }, tool_response: { stdout: W_A } }) };
      assert.deepEqual(notices.noteLeadReferencesFromHook(LEAD, post, { toolName: 'Bash', dbModule: db }), [W_A]);
      assert.strictEqual(db.runtimeOf(W_A).lead_seen.generation, 2);
      assert.strictEqual(db.writes.length, 1, 'the Bash tool_response is NOT scanned');

      db.store.set(W_A, rowFor(W_A, { generation: 2 }));
      const wait = { payload: JSON.stringify({ tool_input: {}, tool_response: { worker: { ctm_session_id: W_A } } }) };
      assert.deepEqual(notices.noteLeadReferencesFromHook(LEAD, wait, { toolName: 'mcp__memda__memda_worker_wait', dbModule: db }), [W_A], 'the read tool’s RESPONSE counts');
      assert.strictEqual(db.writes.length, 2);

      // Never throws: no payload string, a non-JSON payload, a null payload, a null dbModule.
      assert.deepEqual(notices.noteLeadReferencesFromHook(LEAD, {}, { toolName: 'Bash', dbModule: db }), []);
      assert.deepEqual(notices.noteLeadReferencesFromHook(LEAD, { payload: 'not json' }, { toolName: 'Bash', dbModule: db }), []);
      assert.deepEqual(notices.noteLeadReferencesFromHook(LEAD, null, { toolName: 'Bash', dbModule: db }), []);
      assert.deepEqual(notices.noteLeadReferencesFromHook(LEAD, { payload: '{"tool_input":{}}' }, { toolName: 'Bash', dbModule: null }), []);
      assert.strictEqual(db.writes.length, 2, 'the bad payloads write nothing');
    });
  });

  // ─── the Stop RECONCILE ───────────────────────────────────────────────

  test('incident replay: one delivered, unseen, terminal worker; zero live workers; ONE notice naming it', async () => {
    const rows = [
      rowFor(W_A, { runtime: { lead_seen: { generation: 1, at_ms: T0 } } }),
      rowFor(W_B, { generation: 3, brief: '/tmp/briefs/delete-residue-titles.md' }),
    ];
    await withHarness(rows, {}, async ({ dir, db, stop }) => {
      await ww.markDeliveredByRead(dir, LEAD, W_A, 1, T0);
      await ww.markDeliveredByRead(dir, LEAD, W_B, 3, T0);
      assert.deepEqual(notices.liveWorkers(LEAD), [], 'the live index is empty — the incident’s state');

      const texts = noticeTexts(stop());
      assert.strictEqual(texts.length, 1, 'exactly one notice: A was seen, B was not');
      assert.strictEqual(texts[0], [
        '[CTM] These delegated workers finished and you have not looked at their results since:',
        `- bbbbbbbb (delete-residue-titles.md) report_ready at ${new Date(T0).toISOString().slice(11, 16)}Z — report ${db.store.get(W_B).report_path}`,
        'Review them before you end your turn. If you are leaving them on purpose, end your turn: CTM will not repeat this reminder for 30 min.',
      ].join('\n'));
      assert.ok(!texts[0].includes(W_A.slice(0, 8)), 'the seen worker is not listed');
    });
  });

  test('an UNDELIVERED terminal worker is not listed; a worker drained in this answer is not listed', async () => {
    const stamped = { event_receipts: [{ kind: 'terminal', receipt_id: 'r-c', worker_id: W_C, generation: 1, delivered_at_ms: T0 }] };
    const rows = [rowFor(W_A), rowFor(W_C, { runtime: stamped })];
    await withHarness(rows, {}, async ({ dir, db, stop }) => {
      await ww.markDeliveredByRead(dir, LEAD, W_A, 1, T0); // A: the marker; C: only the receipt stamp
      // The undelivered worker (no marker, no stamp) belongs to the drain and the backstop, not here.
      db.store.set(UNKNOWN, { ...rowFor(UNKNOWN), ctm_session_id: UNKNOWN, parent_ctm_session_id: LEAD });

      // At the unit seam: C WOULD be listed, and is not once this answer drains its notice.
      const direct = notices.unreadResults(LEAD, { dbModule: db, stateDir: dir, now: T0 + 1000 });
      assert.deepEqual(direct.items.map((i) => i.worker_id).sort(), [W_A, W_C].sort());

      notices.enqueueNotice({
        kind: 'terminal', receipt_id: 'r-c', worker_id: W_C, generation: 1,
        parent_ctm_session_id: LEAD, at_ms: T0, evidence: { status: 'report_ready' },
      });
      const texts = noticeTexts(stop());
      assert.ok(texts.some((t) => t.includes('r-c') || t.includes(W_C.slice(0, 8))), 'the drained notice rides the same answer');
      const unread = texts.filter((t) => t.startsWith('[CTM] These delegated workers finished'));
      assert.strictEqual(unread.length, 1);
      assert.ok(unread[0].includes(W_A.slice(0, 8)), 'the delivered, unseen worker is listed');
      assert.ok(!unread[0].includes(W_C.slice(0, 8)), 'the drained worker is not repeated here');
      assert.deepEqual(db.runtimeOf(W_A).lead_seen, undefined);
    });
  });

  test('the reminder is ONCE per (worker, generation) — after finish it is recorded, and a resumed gen 4 is a new fact', async () => {
    // Driven through `stopUnreadNotice` with EXPLICIT clock values: the new lead-level window
    // (LEAD_REMIND_WINDOW_MS) would silence a real-clock second Stop inside the window, so the
    // per-(worker, generation) meaning is pinned one window apart instead of by wall-clock timing.
    // The harness `stop()` route is unchanged (ingress uses Date.now()).
    await withHarness([rowFor(W_B, { generation: 3 })], {}, async ({ dir, db }) => {
      await ww.markDeliveredByRead(dir, LEAD, W_B, 3, T0);
      const first = notices.stopUnreadNotice(LEAD, { dbModule: db, now: T0 });
      assert.ok(first && first.text, 'the first Stop lists it');
      assert.strictEqual(db.runtimeOf(W_B).stop_reminded.generation, 3, 'written after the response finished');

      const second = notices.stopUnreadNotice(LEAD, { dbModule: db, now: T0 + 1 });
      assert.strictEqual(second, null, 'a (worker, generation) is never reminded twice');

      // A resume to gen 4 that goes terminal and is delivered is a NEW fact.
      db.store.set(W_B, rowFor(W_B, { generation: 4, runtime: { stop_reminded: { generation: 3, at_ms: T0 } } }));
      await ww.markDeliveredByRead(dir, LEAD, W_B, 4, T0);
      const third = notices.stopUnreadNotice(LEAD, { dbModule: db, now: T0 + notices.LEAD_REMIND_WINDOW_MS + 1 });
      assert.ok(third && third.text, 'gen 4 is listed again');
      assert.ok(third.text.includes(W_B.slice(0, 8)));
      assert.strictEqual(db.runtimeOf(W_B).stop_reminded.generation, 4);
    });
  });

  // ─── the LEAD-level reminder window (Alertmanager `repeat_interval`) ───────────────────────────
  //
  // The per-(worker, generation) marker alone bounded nothing for a manager lead: every newly
  // finished worker re-fired the Stop reminder, so one busy lead collected thousands of forced turns
  // over a day. `LEAD_REMIND_WINDOW_MS` anchors the reminder to the LEAD, so a lead that deliberately
  // ends its turn gets one turn back per window. Items left unlisted stay UNREMINDED (listed on the
  // first Stop after the window, or cleared earlier if the lead reads them) -- nothing is lost.

  test('a third finished worker inside LEAD_REMIND_WINDOW_MS is not re-reminded, and the silent Stop touches nothing', async () => {
    const rows = [rowFor(W_A), rowFor(W_B)];
    await withHarness(rows, {}, async ({ dir, db }) => {
      await ww.markDeliveredByRead(dir, LEAD, W_A, 1, T0);
      await ww.markDeliveredByRead(dir, LEAD, W_B, 1, T0);
      const first = notices.stopUnreadNotice(LEAD, { dbModule: db, now: T0 });
      assert.ok(first && first.text, 'the first Stop lists both workers and commits');
      assert.ok(first.text.includes(W_A.slice(0, 8)) && first.text.includes(W_B.slice(0, 8)));
      assert.strictEqual(ww.leadRemindedAt(dir, LEAD), T0, 'the window is anchored at the reminder instant');

      // A THIRD worker finishes and is delivered.
      db.store.set(W_C, { ...rowFor(W_C), ctm_session_id: W_C, parent_ctm_session_id: LEAD });
      await ww.markDeliveredByRead(dir, LEAD, W_C, 1, T0);

      // A Stop 60 s later is INSIDE the window: silent, and it touches nothing.
      const diagnostics = [];
      const inside = notices.stopUnreadNotice(LEAD, {
        dbModule: db, now: T0 + 60_000, recordSessionDiagnostic: (...args) => diagnostics.push(args),
      });
      assert.strictEqual(inside, null, 'inside the window the reconcile says nothing');
      assert.deepEqual(diagnostics, [], 'no diagnostic row is recorded inside the window');
      assert.strictEqual(ww.remindedCovers(dir, LEAD, W_C, 1), false, 'the third worker is NOT marked reminded');
      assert.strictEqual(fs.existsSync(ww.remindedPathFor(dir, LEAD, W_C)), false, 'no .reminded marker for the third worker');
      assert.strictEqual(ww.leadRemindedAt(dir, LEAD), T0, 'the window is not re-anchored inside itself');
    });
  });

  test('the first Stop after LEAD_REMIND_WINDOW_MS lists the third worker only', async () => {
    const rows = [rowFor(W_A), rowFor(W_B)];
    await withHarness(rows, {}, async ({ dir, db }) => {
      await ww.markDeliveredByRead(dir, LEAD, W_A, 1, T0);
      await ww.markDeliveredByRead(dir, LEAD, W_B, 1, T0);
      assert.ok(notices.stopUnreadNotice(LEAD, { dbModule: db, now: T0 }).text, 'first Stop lists A and B');

      db.store.set(W_C, { ...rowFor(W_C), ctm_session_id: W_C, parent_ctm_session_id: LEAD });
      await ww.markDeliveredByRead(dir, LEAD, W_C, 1, T0);

      const after = notices.stopUnreadNotice(LEAD, { dbModule: db, now: T0 + notices.LEAD_REMIND_WINDOW_MS + 1 });
      assert.ok(after && after.text, 'past the window the reconcile fires again');
      assert.ok(after.text.includes(W_C.slice(0, 8)), 'the third worker is listed');
      assert.ok(!after.text.includes(W_A.slice(0, 8)), 'the first worker is already reminded, not repeated');
      assert.ok(!after.text.includes(W_B.slice(0, 8)), 'the second worker is already reminded, not repeated');
      assert.strictEqual(ww.remindedCovers(dir, LEAD, W_C, 1), true, 'and the third is now marked reminded');
    });
  });

  test('the unread notice ends with the truthful window line, not the old false promise', async () => {
    await withHarness([rowFor(W_A)], {}, async ({ dir, db }) => {
      await ww.markDeliveredByRead(dir, LEAD, W_A, 1, T0);
      const unread = notices.unreadResults(LEAD, { dbModule: db, stateDir: dir, now: T0 });
      assert.ok(unread.text, 'the fixture is live');
      assert.ok(unread.text.endsWith(
        'Review them before you end your turn. If you are leaving them on purpose, end your turn: CTM will not repeat this reminder for 30 min.',
      ), 'the notice ends with the truthful line');
      assert.ok(!unread.text.includes('say so and end your turn again'), 'the old false promise is gone');
    });
  });

  test('terminal before the epoch, older than 24 h, or hidden is never listed', async () => {
    const epoch = T0 - 30 * DAY_MS;
    const rows = [
      rowFor(W_A, { terminalAt: T0 - 31 * DAY_MS }), // before the activation epoch
      rowFor(W_B, { terminalAt: T0 - 25 * 60 * 60 * 1000 }), // past the 24 h horizon
      rowFor(W_C, { hiddenAt: iso(T0) }), // hidden by the retire path
    ];
    await withHarness(rows, { epoch }, async ({ dir }) => {
      for (const row of rows) await ww.markDeliveredByRead(dir, LEAD, row.ctm_session_id, row.generation, T0);
      const unread = notices.unreadResults(LEAD, { stateDir: dir, now: T0 });
      assert.deepEqual(unread.items, []);
      assert.strictEqual(unread.text, null);
    });
  });

  test('a STALE Stop returns nothing, exactly as today', async () => {
    await withHarness([rowFor(W_B, { generation: 3 })], { stale: true }, async ({ dir, db, stop, diagnostics }) => {
      await ww.markDeliveredByRead(dir, LEAD, W_B, 3, T0);
      const res = stop();
      assert.deepEqual(noticeTexts(res), [], 'a Stop after a newer UserPromptSubmit says nothing');
      assert.deepEqual(diagnostics, []);
      assert.strictEqual(db.runtimeOf(W_B).stop_reminded, undefined);
    });
  });

  test('a response that CLOSES before finish writes no stop_reminded', async () => {
    await withHarness([rowFor(W_B, { generation: 3 })], {}, async ({ dir, db, stop }) => {
      await ww.markDeliveredByRead(dir, LEAD, W_B, 3, T0);
      const res = stop(false); // the answer is written, then 'close' fires instead of 'finish'
      assert.ok(noticeTexts(res).length === 1, 'the notice was composed');
      assert.strictEqual(db.runtimeOf(W_B).stop_reminded, undefined, 'never on close/error');
    });
  });

  test('exactly one lead-unread-results census row per non-empty answer', async () => {
    await withHarness([rowFor(W_B, { generation: 3 })], {}, async ({ dir, db, stop, diagnostics }) => {
      await ww.markDeliveredByRead(dir, LEAD, W_B, 3, T0);
      stop();
      const rows = diagnostics.filter((d) => d.kind === 'lead-unread-results');
      assert.deepEqual(rows, [{ id: LEAD, kind: 'lead-unread-results', payload: { workers: [W_B], generations: [3] } }]);

      stop(); // the reconcile is spent: this answer is empty, so it records nothing
      assert.strictEqual(diagnostics.filter((d) => d.kind === 'lead-unread-results').length, 1);
      assert.strictEqual(db.runtimeOf(W_B).stop_reminded.generation, 3);
    });
  });

  test('stopUnreadNotice returns null — and touches nothing — when there is nothing unread', async () => {
    // The one call line lib/api/ingress.js makes, driven directly. `null` is what the caller's
    // emptiness test keys on, so the null case must also mean NO diagnostic row and NO `finish`
    // listener registered (a listener would commit a reminder for a notice never sent).
    const rows = [
      rowFor(W_A, { runtime: { lead_seen: { generation: 1, at_ms: T0 } } }), // seen
      rowFor(W_B, { runtime: { stop_reminded: { generation: 1, at_ms: T0 } } }), // already reminded
      rowFor(W_C, { terminalAt: null }), // still live
      rowFor(UNKNOWN, { hiddenAt: iso(T0) }), // hidden
    ];
    await withHarness(rows, {}, async ({ dir, db }) => {
      await ww.markDeliveredByRead(dir, LEAD, W_A, 1, T0);
      await ww.markDeliveredByRead(dir, LEAD, W_B, 1, T0);
      await ww.markDeliveredByRead(dir, LEAD, W_C, 1, T0);
      await ww.markDeliveredByRead(dir, LEAD, UNKNOWN, 1, T0);

      const committed = [];
      const res = { once: (event, fn) => { committed.push(event); return res; } };
      const diagnostics = [];
      assert.strictEqual(notices.stopUnreadNotice(LEAD, {
        dbModule: db, now: T0, drainedNotices: [], res, recordSessionDiagnostic: (...args) => diagnostics.push(args),
      }), null, 'nothing unread -> null');
      assert.deepEqual(committed, [], 'no commit listener is registered for an answer that carries no notice');
      assert.deepEqual(diagnostics, []);

      // ... and null is not an accident of an unreadable set: the same fixture with the marks cleared
      // DOES produce the notice, so this test pins the null branch and not a broken fixture.
      db.store.set(W_A, rowFor(W_A));
      const expected = notices.unreadResults(LEAD, { dbModule: db, stateDir: dir, now: T0 });
      assert.ok(expected.text, 'the fixture is live: W_A is now unread');
      const notice = notices.stopUnreadNotice(LEAD, { dbModule: db, now: T0, drainedNotices: [{ worker_id: W_A }] });
      assert.strictEqual(notice, null, 'the only candidate was drained by this same answer');
      const live = notices.stopUnreadNotice(LEAD, { dbModule: db, now: T0 });
      assert.strictEqual(live.text, expected.text, 'the live candidate is listed');
      assert.strictEqual(live.receipt_id, null, 'a reminder acknowledges nothing');
      assert.strictEqual(db.runtimeOf(W_A).stop_reminded.generation, 1, 'committed directly: no res was passed');
      assert.strictEqual(notices.unreadResults(LEAD, { dbModule: db, stateDir: dir, now: T0 }).text, null, 'a committed reminder is never re-offered');
    });
  });

  test('at most five lines, then a "+N more" tail, oldest terminal first', async () => {
    const ids = ['1', '2', '3', '4', '5', '6'].map((n) => `${n.repeat(8)}-1111-4222-8333-444444444444`);
    const rows = ids.map((id, index) => rowFor(id, { terminalAt: T0 + index * 1000 }));
    await withHarness(rows, {}, async ({ dir, db }) => {
      for (const row of rows) await ww.markDeliveredByRead(dir, LEAD, row.ctm_session_id, row.generation, T0);
      const unread = notices.unreadResults(LEAD, { dbModule: db, stateDir: dir, now: T0 + 10_000 });
      const lines = unread.text.split('\n');
      assert.strictEqual(lines.length, 8, 'header + five lines + tail + instruction');
      assert.ok(lines[1].startsWith(`- ${ids[0].slice(0, 8)} `), 'oldest first');
      assert.strictEqual(lines[6], '+1 more');
      assert.strictEqual(unread.items.length, 6, 'all six are listed for the commit, five are shown');
    });
  });

  test('an absent epoch file is created as `now` on first boot, and nothing older is listed', async () => {
    const dir = tempDir();
    notices._resetForTest();
    try {
      const db = fakeDb([rowFor(W_A, { terminalAt: T0 - 60_000 })]);
      await ww.markDeliveredByRead(dir, LEAD, W_A, 1, T0);
      const unread = notices.unreadResults(LEAD, { dbModule: db, stateDir: dir, now: T0 });
      assert.strictEqual(Number(fs.readFileSync(path.join(ww.watchRootFor(dir), '.lead-seen-epoch'), 'utf8')), T0);
      assert.deepEqual(unread.items, [], 'the first Stop after a deploy lists nothing pre-existing');
    } finally {
      notices._resetForTest();
      cleanup(dir);
    }
  });

  // ─── the seen/reminded FILE markers survive the SQLite write-lock burst ────────
  //
  // Root cause: the lead_seen / stop_reminded facts lived ONLY
  // in the worker row's runtime_json. The primary's main-thread SQLite write lock is fail-fast
  // (`SQLITE_WRITE_LOCK_BUSY`), so when many workers finished at once every one of those writes threw,
  // the catches swallowed it, and the Stop reminder re-fired repeatedly. The fix moves the
  // authoritative fact onto the same per-lead file store `.delivered` already uses (worker-watch.js),
  // written synchronously; the row write stays as a best-effort secondary. Every case below drives the
  // FAILURE the incident produced (a busy db) through the REAL hook entry points.

  test('write-lock repro: a busy row still records the look via the .seen marker (memda_worker_status)', async () => {
    const runtime = {
      attention: { permission_denied: { generation: 1, tool: 'Write', path: '/tmp/x' } },
      deniedToolCalls: { generation: 1, calls: [{ tool: 'Write' }] },
    };
    await withHarness([rowFor(W_A, { runtime })], { busy: true }, async ({ dir, db, post }) => {
      await ww.markDeliveredByRead(dir, LEAD, W_A, 1, T0);
      // The lead's status call: the RESPONSE names the worker, read from payload.payload.
      post('mcp__memda__memda_worker_status', { worker_id: W_A }, {
        content: [{ type: 'text', text: JSON.stringify({ ctm_session_id: W_A, status: 'report_ready' }) }],
      });
      // The row write threw SQLITE_WRITE_LOCK_BUSY, so the row itself carries no lead_seen...
      assert.strictEqual(db.runtimeOf(W_A).lead_seen, undefined, 'the row write was busy');
      assert.deepEqual(db.writes, [], 'the busy row recorded nothing');
      // ...yet the Stop reconcile lists nothing: the .seen marker covers this generation.
      const unread = notices.unreadResults(LEAD, { dbModule: db, stateDir: dir, now: T0 + 1000 });
      assert.deepEqual(unread.items, [], 'the marker hides the worker with no row write');
      assert.strictEqual(unread.text, null);
    });
  });

  test('write-lock repro: a busy row still records the look via the .seen marker (memda_worker_wait)', async () => {
    await withHarness([rowFor(W_A)], { busy: true }, async ({ dir, db, post }) => {
      await ww.markDeliveredByRead(dir, LEAD, W_A, 1, T0);
      post('mcp__memda__memda_worker_wait', { worker_id: W_A }, {
        report_delivered: true, report_already_returned: true, worker: { ctm_session_id: W_A },
      });
      assert.strictEqual(db.runtimeOf(W_A).lead_seen, undefined, 'the row write was busy');
      assert.strictEqual(notices.unreadResults(LEAD, { dbModule: db, stateDir: dir, now: T0 + 1000 }).text, null);
    });
  });

  test('write-lock repro: a busy row still records the look via the .seen marker (Read of the report path)', async () => {
    await withHarness([rowFor(W_A)], { busy: true }, async ({ dir, db, post }) => {
      await ww.markDeliveredByRead(dir, LEAD, W_A, 1, T0);
      post('Read', { file_path: `${dir}/worker-reports/${W_A}.md` });
      assert.strictEqual(db.runtimeOf(W_A).lead_seen, undefined, 'the row write was busy');
      assert.strictEqual(notices.unreadResults(LEAD, { dbModule: db, stateDir: dir, now: T0 + 1000 }).text, null);
    });
  });

  test('write-lock repro: a busy row still records the reminder via the .reminded marker (deliberate leave)', async () => {
    await withHarness([rowFor(W_A, { generation: 3 })], { busy: true }, async ({ dir, db }) => {
      await ww.markDeliveredByRead(dir, LEAD, W_A, 3, T0);
      const first = notices.unreadResults(LEAD, { dbModule: db, stateDir: dir, now: T0 });
      assert.deepEqual(first.items.map((i) => i.worker_id), [W_A], 'listed once');
      first.commit();
      assert.strictEqual(db.runtimeOf(W_A).stop_reminded, undefined, 'the row write was busy');
      assert.deepEqual(db.writes, []);
      const second = notices.unreadResults(LEAD, { dbModule: db, stateDir: dir, now: T0 });
      assert.strictEqual(second.text, null, 'the .reminded marker makes the next Stop silent');
    });
  });

  test('markers are generation-scoped; a stale write never lowers a higher marker', async () => {
    await withHarness([rowFor(W_A, { generation: 2 })], { busy: true }, async ({ dir, db }) => {
      await ww.markDeliveredByRead(dir, LEAD, W_A, 2, T0);
      // (i) a gen-1 seen marker does NOT hide the gen-2 terminal.
      assert.strictEqual(ww.markSeen(dir, LEAD, W_A, 1, T0), true, 'gen 1 writes into an empty store');
      assert.deepEqual(notices.unreadResults(LEAD, { dbModule: db, stateDir: dir, now: T0 }).items.map((i) => i.worker_id), [W_A], 'gen 1 < gen 2: still listed');
      // (ii) a higher write lands, and a later stale lower write never lowers it.
      assert.strictEqual(ww.markSeen(dir, LEAD, W_A, 2, T0), true, 'gen 2 writes');
      assert.strictEqual(ww.markSeen(dir, LEAD, W_A, 1, T0), false, 'gen 1 never lowers the gen-2 marker');
      assert.deepEqual(JSON.parse(fs.readFileSync(ww.seenPathFor(dir, LEAD, W_A), 'utf8')), { generation: 2, at_ms: T0 }, 'the stored marker is still gen 2');
      // (iii) the gen-2 marker hides the gen-2 terminal.
      assert.strictEqual(notices.unreadResults(LEAD, { dbModule: db, stateDir: dir, now: T0 }).text, null);
    });
  });

  test('back-compat: a row that stamps lead_seen with no marker is still excluded', async () => {
    await withHarness([rowFor(W_A, { generation: 4, runtime: { lead_seen: { generation: 4, at_ms: T0 } } })], { busy: true }, async ({ dir, db }) => {
      await ww.markDeliveredByRead(dir, LEAD, W_A, 4, T0);
      const unread = notices.unreadResults(LEAD, { dbModule: db, stateDir: dir, now: T0 });
      assert.strictEqual(unread.text, null, 'the row lead_seen still excludes it');
      assert.deepEqual(unread.items, []);
    });
  });

  test('back-compat: a row that stamps stop_reminded with no marker is still excluded', async () => {
    await withHarness([rowFor(W_B, { generation: 3, runtime: { stop_reminded: { generation: 3, at_ms: T0 } } })], { busy: true }, async ({ dir, db }) => {
      await ww.markDeliveredByRead(dir, LEAD, W_B, 3, T0);
      assert.strictEqual(notices.unreadResults(LEAD, { dbModule: db, stateDir: dir, now: T0 }).text, null);
    });
  });

  test('a marker write failure is REPORTED via console.error (never swallowed), and markSeen answers false', async () => {
    const dir = tempDir();
    const previous = process.env.CTM_DATA_DIR;
    process.env.CTM_DATA_DIR = dir;
    notices._resetForTest();
    const errors = [];
    const realError = console.error;
    console.error = (...args) => { errors.push(args.join(' ')); };
    try {
      seedEpoch(dir);
      // Block the lead directory with a FILE so the marker write's mkdir fails (ENOTDIR/EEXIST).
      fs.mkdirSync(ww.watchRootFor(dir), { recursive: true });
      fs.writeFileSync(ww.leadDirFor(dir, LEAD), 'not a directory');
      assert.strictEqual(ww.markSeen(dir, LEAD, W_A, 1, T0), false, 'a failed write reports false');
      assert.ok(errors.some((line) => line.includes('marker write failed')), 'the failure is REPORTED, not swallowed');
      // The lead-level window marker goes through the SAME reported failure path (its own catch):
      // a blocked lead dir fails it too, it answers false, and leadRemindedAt reads the absence as 0.
      const before = errors.length;
      assert.strictEqual(ww.markLeadReminded(dir, LEAD, T0), false, 'the lead marker write reports false');
      assert.ok(errors.length > before && errors.slice(before).some((line) => line.includes('marker write failed')),
        'the lead marker write failure is REPORTED too');
      assert.strictEqual(ww.leadRemindedAt(dir, LEAD), 0, 'an unwritable anchor reads as "never reminded"');
    } finally {
      console.error = realError;
      if (previous === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = previous;
      notices._resetForTest();
      cleanup(dir);
    }
  });

  test('markers are scoped per lead — another lead’s .seen marker never hides this lead’s worker', async () => {
    await withHarness([rowFor(W_A)], { busy: true }, async ({ dir, db }) => {
      await ww.markDeliveredByRead(dir, LEAD, W_A, 1, T0);
      assert.strictEqual(ww.markSeen(dir, OTHER_LEAD, W_A, 1, T0), true, 'the sibling lead’s marker writes');
      assert.deepEqual(notices.unreadResults(LEAD, { dbModule: db, stateDir: dir, now: T0 }).items.map((i) => i.worker_id), [W_A], 'this lead still sees its worker');
    });
  });

  test('end-to-end Stop: under a busy write lock the reminder fires once and the next Stop is silent', async () => {
    await withHarness([rowFor(W_B, { generation: 3 })], { busy: true }, async ({ dir, db, stop, diagnostics }) => {
      await ww.markDeliveredByRead(dir, LEAD, W_B, 3, T0);
      assert.strictEqual(noticeTexts(stop()).length, 1, 'the reconcile fires once');
      assert.strictEqual(diagnostics.filter((d) => d.kind === 'lead-unread-results').length, 1);
      assert.strictEqual(db.runtimeOf(W_B).stop_reminded, undefined, 'the row write was busy');
      assert.deepEqual(noticeTexts(stop()), [], 'the .reminded marker bounds the Stop loop with no row write');
    });
  });
})();

// ---------------------------------------------------------------------------------------------
// The sidebar row's
// failed verdict. The payload's `worker_failure` is a COLD-ONLY read
// (server/parts/44-session-payload.js `allowColdRead = !lightweight && !stormSafe`), and the
// session-list broadcast the sidebar renders is ALWAYS a lightweight pass -- so `worker_failure` is
// null on every frame the tree folds with, and a worker the server settled `terminal_status ===
// 'failed'` was folded behind the lead's "N done" sub-toggle and chipped "Exited".
//
// The verdict therefore rides the SAME frame as `workerTerminal` (both come from the one terminal
// stamp), emitted as `meta.workerFailed`. This pins the REAL emission line rather than a copy, so a
// rename on either side fails here instead of silently reverting the sidebar to "done".
test('the payload emits workerFailed on the same frame as workerTerminal (worker_failure is cold-only)', () => {
  // The entry is named through its own directory (`tests/`'s parent), never by spelling the repo
  // layout: layout-literal-lint fails a test that hard-codes a project directory name.
  const serverSrc = readLogicalSource(path.resolve(__dirname, '..', 'server.js'));
  const start = serverSrc.indexOf('    worker_failure: workerFailure,');
  assert.ok(start >= 0, 'the worker payload emission line moved -- update the marker');
  const end = serverSrc.indexOf('\n', start);
  assert.ok(end > start, 'the worker payload emission line has no terminator');
  const emission = serverSrc.slice(start, end).replace(/\/\/.*$/, '');
  // eslint-disable-next-line no-new-func -- executes the real server.js payload text, not a copy.
  const payload = (workerFailure, s) => new Function('workerFailure', 's', `return ({${emission}});`)(workerFailure, s);

  // A worker the server settled failed: the terminal marker and the failed verdict are both in
  // memory (markWorkerTerminal / stampRestoredWorkerMarkers stamp them together), and the failure
  // object itself is only ever populated by a cold pass -- so it is null on this lightweight frame.
  const failed = payload(null, { agentRole: 'worker', _workerTerminalAt: '2026-11-29T00:00:00.000Z', _workerFailed: true });
  assert.strictEqual(failed.workerTerminal, true);
  assert.strictEqual(failed.workerFailed, true, "the failed verdict rides workerTerminal's own frame");
  assert.strictEqual(failed.worker_failure, null, 'worker_failure stays cold-only on the sidebar frame');

  // A live worker is not terminal and carries no failed verdict at all.
  const live = payload(null, { agentRole: 'worker' });
  assert.strictEqual(live.workerTerminal, false);
  assert.strictEqual('workerFailed' in live, false, 'a non-failed worker carries no failed key');

  // A non-worker session carries neither worker key (the worker-only spread is unchanged).
  const plain = payload(null, { agentRole: '', id: 'x' });
  assert.strictEqual('workerTerminal' in plain, false);
  assert.strictEqual('workerFailed' in plain, false);
});
