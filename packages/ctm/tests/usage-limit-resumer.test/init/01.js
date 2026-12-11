'use strict';
const S = require('../state');
const pmakeWorld = require('../parts/01-make-world');
const assert = require('node:assert/strict');



// Resumer tests:
//   planSteps matches every flow row (table test).
//   The meta-test: 30 sessions on a fake adapter; every write is esc/enter/resumeText,
//          never a digit; at most 2 writes per session; the expected outcome counts; no session is
//          attempted twice for the same signal.
//   resumeEpisode over 9 sessions (2 coordinators) drains in batches [2 coord + 2], [4], [1]
//          at 0/30/60 s on a mock clock; the owner-hold veto and a draft both skip.
//
// The file also carries the service-wiring suite, folded in under
// `describe('usage-limit service')` (see the section comment below).

{ const __split_t = require('node:test'); S.test = __split_t.test; S.describe = __split_t.describe; S.after = __split_t.after; }



{ const __split_t = require('../../../lib/usage-limit/resumer'); S.RESUME_BATCH = __split_t.RESUME_BATCH; S.RESUME_GAP_MS = __split_t.RESUME_GAP_MS; S.CONFIRM_MS = __split_t.CONFIRM_MS; S.HUMAN_VETO_MS = __split_t.HUMAN_VETO_MS; S.RESET_GRACE_MS = __split_t.RESET_GRACE_MS; S.SELF_CONTINUE_GRACE_MS = __split_t.SELF_CONTINUE_GRACE_MS; S.IDENTITY_POLL_MS = __split_t.IDENTITY_POLL_MS; S.STEP = __split_t.STEP; S.planSteps = __split_t.planSteps; S.createUsageLimitResumer = __split_t.createUsageLimitResumer; }
{ const __split_t = require('../../../lib/usage-limit/episodes'); S.createUsageLimitEpisodes = __split_t.createUsageLimitEpisodes; S.episodeKeyOf = __split_t.episodeKeyOf; }
{ const __split_t = require('../../../lib/usage-limit/service'); S.createUsageLimitService = __split_t.createUsageLimitService; S.createSessionViews = __split_t.createSessionViews; S.buildReadScreen = __split_t.buildReadScreen; S.TICK_MIN_MS = __split_t.TICK_MIN_MS; S.LABEL_PREFIX = __split_t.LABEL_PREFIX; S.excerptLineOf = __split_t.excerptLineOf; }
{ const __split_t = require('../../../lib/usage-limit/adapters'); S.adapterFor = __split_t.adapterFor; }
// The one-question-per-episode subscriber, over the REAL owner-question store on an
// in-memory handle (the fixture shape of tests/owner-questions.test.js).
{ const __split_t = require('../../../lib/storage/program-store'); S.createProgramStore = __split_t.createProgramStore; }
{ const __split_t = require('../../../lib/program/owner-questions'); S.createOwnerQuestions = __split_t.createOwnerQuestions; }
{ const __split_t = require('../../../lib/program/usage-limit-owner'); S.createUsageLimitOwner = __split_t.createUsageLimitOwner; S.pacificResetText = __split_t.pacificResetText; S.memberCountsByKind = __split_t.memberCountsByKind; S.usageLimitOwnerText = __split_t.usageLimitOwnerText; S.receiptKeyFor = __split_t.receiptKeyFor; S.SWEEP_MIN_INTERVAL_MS = __split_t.SWEEP_MIN_INTERVAL_MS; }

S.PLAIN = {
  providerId: 'plain',
  resumeText: 'continue',
  selfContinues: false,
  readUi: () => ({ ui: 'unknown', cancelKey: null, draft: null }),
  factFromScreen: () => null,
};
S.SELF = { ...S.PLAIN, providerId: 'self', selfContinues: true };

// ---------------------------------------------------------------------------------------------
// planSteps table
// ---------------------------------------------------------------------------------------------

S.test('planSteps matches every flow row', () => {
  const rows = [
    { name: 'menu + advertised esc', ui: { ui: 'menu', cancelKey: 'esc', draft: null }, ctx: { signal: 'owner', adapter: S.PLAIN }, expect: { steps: [S.STEP.CANCEL_DIALOG] } },
    { name: 'menu + no advertised cancel', ui: { ui: 'menu', cancelKey: null, draft: null }, ctx: { signal: 'owner', adapter: S.PLAIN }, expect: { steps: [], skip: 'no_advertised_cancel' } },
    { name: 'composer + draft === resumeText', ui: { ui: 'composer', cancelKey: null, draft: 'continue' }, ctx: { signal: 'owner', adapter: S.PLAIN }, expect: { steps: [S.STEP.ENTER] } },
    { name: 'composer + empty draft', ui: { ui: 'composer', cancelKey: null, draft: '' }, ctx: { signal: 'owner', adapter: S.PLAIN }, expect: { steps: [S.STEP.SUBMIT_TEXT] } },
    { name: 'composer + other draft', ui: { ui: 'composer', cancelKey: null, draft: 'my own words' }, ctx: { signal: 'owner', adapter: S.PLAIN }, expect: { steps: [], skip: 'draft_present' } },
    { name: 'waiting + reset + selfContinues', ui: { ui: 'waiting', cancelKey: null, draft: null }, ctx: { signal: 'reset', adapter: S.SELF }, expect: { steps: [], waitSelfContinue: true } },
    { name: 'waiting + reset + no selfContinue', ui: { ui: 'waiting', cancelKey: null, draft: '' }, ctx: { signal: 'reset', adapter: S.PLAIN }, expect: { steps: [S.STEP.SUBMIT_TEXT] } },
    { name: 'waiting + any other signal', ui: { ui: 'waiting', cancelKey: null, draft: '' }, ctx: { signal: 'owner', adapter: S.SELF }, expect: { steps: [S.STEP.SUBMIT_TEXT] } },
    { name: 'waiting + unreadable draft', ui: { ui: 'waiting', cancelKey: null, draft: null }, ctx: { signal: 'owner', adapter: S.SELF }, expect: { steps: [], skip: 'draft_unreadable' } },
    { name: 'composer + unreadable draft', ui: { ui: 'composer', cancelKey: null, draft: null }, ctx: { signal: 'owner', adapter: S.PLAIN }, expect: { steps: [], skip: 'draft_unreadable' } },
    { name: 'stale asks for Enter', ui: { ui: 'stale', cancelKey: null, draft: null }, ctx: { signal: null, adapter: S.PLAIN }, expect: { steps: [S.STEP.ENTER] } },
    { name: 'unknown', ui: { ui: 'unknown', cancelKey: null, draft: null }, ctx: { signal: null, adapter: S.PLAIN }, expect: { steps: [], skip: 'ui_unknown' } },
    { name: 'exited -> composer rule', ui: { ui: 'exited', cancelKey: null, draft: null }, ctx: { signal: null, adapter: S.PLAIN }, expect: { steps: [S.STEP.SUBMIT_TEXT] } },
  ];
  for (const row of rows) {
    assert.deepEqual(S.planSteps(row.ui, row.ctx), row.expect, row.name);
  }
  assert.deepEqual(S.planSteps(null, { signal: null, adapter: S.PLAIN }), { steps: [], skip: 'ui_unknown' });
  assert.deepEqual(S.planSteps({ ui: 'composer', draft: '' }, { signal: null, adapter: null }), { steps: [], skip: 'ui_unknown' });
});

S.test('the resumer constants are the documented values', () => {
  assert.equal(S.RESUME_BATCH, 4);
  assert.equal(S.RESUME_GAP_MS, 30_000);
  assert.equal(S.CONFIRM_MS, 120_000);
  assert.equal(S.HUMAN_VETO_MS, 60_000);
  assert.equal(S.RESET_GRACE_MS, 60_000);
  assert.equal(S.SELF_CONTINUE_GRACE_MS, 120_000);
  assert.equal(S.IDENTITY_POLL_MS, 60_000);
});

// ---------------------------------------------------------------------------------------------
// The cross-cutting meta-test
// ---------------------------------------------------------------------------------------------

S.test('30 sessions never send a digit or a paid row; counts and writes are exact', async () => {
  const composer = { ui: 'composer', cancelKey: null, draft: '' };
  const specs = {};
  const ids = [];
  for (let i = 0; i < 30; i += 1) {
    const id = `s${i}`;
    ids.push(id);
    if (i <= 4) {
      // s0..s4: waiting, and the provider continues by itself after the reset.
      specs[id] = { provider: 'self', kind: 'worker', uis: [{ ui: 'waiting', cancelKey: null, draft: null }] };
    } else if (i <= 7) {
      // s5..s7: the user already has a draft of their own.
      specs[id] = { provider: 'plain', kind: 'worker', uis: [{ ui: 'composer', cancelKey: null, draft: 'hello there' }] };
    } else if (i === 8) {
      // s8: a menu whose footer advertises no cancel.
      specs[id] = { provider: 'plain', kind: 'worker', uis: [{ ui: 'menu', cancelKey: null, draft: null }] };
    } else if (i === 9) {
      // s9: a fake menu reporting paidOptionOffered:true (the paid-row scenario itself belongs to the
      // adapter tests), but an advertised Esc; then the composer.
      specs[id] = { provider: 'plain', kind: 'worker', uis: [{ ui: 'menu', cancelKey: 'esc', draft: null, paidOptionOffered: true }, composer] };
    } else {
      // s10..s29: an ordinary composer.
      specs[id] = { provider: 'plain', kind: 'worker', uis: [composer] };
    }
  }
  const world = pmakeWorld.makeWorld(specs);
  const resumer = pmakeWorld.makeResumer(world, () => ids);

  const { results } = await resumer.resumeEpisode('episode-1', { signal: 'reset' });

  // Every write is esc, enter or the adapter's resumeText -- never a digit, never a row label.
  for (const write of world.writes) {
    assert.ok(!/[0-9]/.test(write.value), `no digit in ${JSON.stringify(write)}`);
    if (write.kind === 'key') assert.ok(write.value === 'esc' || write.value === 'enter', `key ${write.value}`);
    else assert.equal(write.value, S.PLAIN.resumeText, 'submitted text is the adapter resumeText');
  }
  // At most two writes per session.
  const perSession = new Map();
  for (const write of world.writes) perSession.set(write.id, (perSession.get(write.id) || 0) + 1);
  for (const [id, count] of perSession) assert.ok(count <= 2, `${id} wrote ${count} times`);

  // Expected outcome counts.
  const tally = (name) => results.filter((result) => result.outcome === name).length;
  assert.equal(results.length, 30);
  assert.equal(tally('resumed'), 21);
  assert.equal(tally('self_continued'), 5);
  assert.equal(tally('skipped'), 4);
  assert.equal(tally('unconfirmed'), 0);

  const skips = results.filter((result) => result.outcome === 'skipped').map((result) => result.reason).sort();
  assert.deepEqual(skips, ['draft_present', 'draft_present', 'draft_present', 'no_advertised_cancel']);

  // Batch count: 30 sessions at RESUME_BATCH per batch -> 8 batches, i.e. 7 inter-batch gaps.
  // (The five self-continue sessions also call delay() for their 120 s window, so count gaps only.)
  const gaps = world.delayCalls.filter((call) => call.ms === S.RESUME_GAP_MS);
  assert.equal(gaps.length, Math.ceil(30 / S.RESUME_BATCH) - 1);
  assert.equal(gaps.length, 7);

  // The menu session (a fake menu reporting paidOptionOffered:true) wrote exactly esc then submit
  // (2 writes): the paid row is never selected, and its keys are only esc/enter.
  const s9 = world.writes.filter((write) => write.id === 's9').map((write) => write.value);
  assert.deepEqual(s9, ['esc', S.PLAIN.resumeText]);

  // No session is attempted twice for the same signal.
  const reattempt = await resumer.resumeOne('s9', { episodeKey: 'episode-1', signal: 'reset' });
  assert.equal(reattempt.outcome, 'skipped');
  assert.equal(reattempt.reason, 'already_attempted');
});

// ---------------------------------------------------------------------------------------------
// The resumer awaits an ASYNC screen reader (the server's read is a mirror read)
// ---------------------------------------------------------------------------------------------

S.test('resumeOne awaits an async readScreen before the adapter reads it (menu -> Esc -> submit)', async () => {
  // The server's reader is async (it awaits the headless mirror). A resumer that did not await it
  // would hand the adapter a pending Promise, whose `.ui` is undefined, so the menu would read as
  // `unknown` and the flow would stop before Esc — the exact symptom. The adapter here asserts it
  // is handed the resolved Screen object.
  const seen = [];
  const writes = [];
  let reads = 0;
  const adapter = {
    providerId: 'async',
    resumeText: 'continue',
    selfContinues: false,
    readUi: (screen) => {
      assert.ok(screen && typeof screen === 'object' && !(screen instanceof Promise), 'readUi got the resolved screen');
      assert.equal(typeof screen.text, 'string');
      seen.push(screen);
      reads += 1;
      return reads === 1
        ? { ui: 'menu', cancelKey: 'esc', draft: null }
        : { ui: 'composer', cancelKey: null, draft: '' };
    },
    factFromScreen: () => null,
  };
  const resumer = S.createUsageLimitResumer({
    readScreen: async (id) => {
      await Promise.resolve(); // force a real tick, so a missing await is observable
      return { id, text: 'screen', rows: [{ text: '❯ ', wrapped: false, dim: false }] };
    },
    writeKey: (id, key) => writes.push({ id, kind: 'key', value: key }),
    submitPrompt: (id, text) => writes.push({ id, kind: 'submit', value: text }),
    now: () => 0,
    delay: () => Promise.resolve(),
    observeTurn: () => Promise.resolve(true),
    adapterFor: (providerId) => (providerId === 'async' ? adapter : null),
    providerOf: () => 'async',
    kindOf: () => 'other',
    sessionsOfEpisode: () => ['s1'],
  });

  const result = await resumer.resumeOne('s1', { episodeKey: 'ep', signal: 'owner' });
  assert.equal(result.outcome, 'resumed');
  assert.equal(result.step, S.STEP.SUBMIT_TEXT);
  // The whole flow ran: Esc cancels the menu, then the empty composer takes the resume text.
  assert.deepEqual(writes, [{ id: 's1', kind: 'key', value: 'esc' }, { id: 's1', kind: 'submit', value: 'continue' }]);
  assert.equal(seen.length, 2, 'the screen was read before the Esc and again after it');
});

// ---------------------------------------------------------------------------------------------
// The server-side readScreen dep builder (server/init/03.js wires buildReadScreen({ getHeadless }))
// ---------------------------------------------------------------------------------------------

S.test('buildReadScreen fills rows from _getHeadlessRows, and nulls them when the mirror cannot read', async () => {
  const ROWS = [{ text: '❯ ', wrapped: false, dim: false }];
  let sawTimeout = null;
  const readScreen = S.buildReadScreen({
    getHeadless: {
      _getHeadlessViewportText: async (id) => `viewport:${id}`,
      _getHeadlessRows: async (id, timeoutMs) => { sawTimeout = timeoutMs; return ROWS; },
    },
  });
  assert.deepEqual(await readScreen({ id: 's1' }), { text: 'viewport:s1', rows: ROWS });
  // The rows read uses the same ~900 ms bound the wait-state claim makes.
  assert.equal(sawTimeout, 900);

  // A mirror that times out resolves null (its own contract); the screen keeps rows:null, never [] —
  // "unreadable" must not become "empty composer".
  const timedOut = S.buildReadScreen({
    getHeadless: { _getHeadlessViewportText: async () => '', _getHeadlessRows: async () => null },
  });
  assert.deepEqual(await timedOut({ id: 's2' }), { text: '', rows: null });

  // A reader that throws is the same null, and a null session makes no mirror call at all.
  const threw = S.buildReadScreen({
    getHeadless: {
      _getHeadlessViewportText: async () => { throw new Error('mirror'); },
      _getHeadlessRows: async () => { throw new Error('mirror'); },
    },
  });
  assert.deepEqual(await threw({ id: 's3' }), { text: '', rows: null });
  assert.deepEqual(await readScreen(null), { text: '', rows: null });

  // The bound is injectable (a test may pin it); the default is the claim's 900 ms.
  let override = null;
  const pinned = S.buildReadScreen({
    getHeadless: { _getHeadlessRows: async (_id, timeoutMs) => { override = timeoutMs; return ROWS; } },
    rowsTimeoutMs: 250,
  });
  assert.deepEqual(await pinned({ id: 's4' }), { text: '', rows: ROWS });
  assert.equal(override, 250);
});

S.test('a session that hits the limit again moves episode and is not retried until a new signal', async () => {
  const composer = { ui: 'composer', cancelKey: null, draft: '' };
  const world = pmakeWorld.makeWorld({ s1: { provider: 'plain', kind: 'worker', uis: [composer] } });
  const resumer = pmakeWorld.makeResumer(world, () => ['s1']);

  const first = await resumer.resumeEpisode('ep-old', { signal: 'reset' });
  assert.equal(first.results[0].outcome, 'resumed');

  // The session hits the limit again: a new fact puts it in a new episode.
  const store = S.createUsageLimitEpisodes({ now: () => 0, machineId: 'box' });
  const baseFact = { providerId: 'plain', limitKind: 'weekly', resetText: 'x', paidOptionOffered: false, source: 'screen', at: 0 };
  const oldKey = store.noteFact('s1', { ...baseFact, resetsAtMs: 1000 }, 'unknown');
  const newKey = store.noteFact('s1', { ...baseFact, resetsAtMs: 2000 }, 'unknown');
  assert.notEqual(newKey, oldKey);
  assert.equal(store.get(oldKey), null, 'the old episode cleared once its only session moved');

  // Old episode + same signal: already attempted, never retried.
  const old = await resumer.resumeOne('s1', { episodeKey: 'ep-old', signal: 'reset' });
  assert.equal(old.reason, 'already_attempted');
  // New episode: a fresh attempt is allowed (a new signal).
  const fresh = await resumer.resumeOne('s1', { episodeKey: 'ep-new', signal: 'reset' });
  assert.equal(fresh.outcome, 'resumed');
});

// ---------------------------------------------------------------------------------------------
// Batching, order and pace
// ---------------------------------------------------------------------------------------------

S.test('resumeEpisode orders coordinators first and drains [4], [4], [1] at 0/30/60 s', async () => {
  const composer = { ui: 'composer', cancelKey: null, draft: '' };
  const specs = {
    // Input order is deliberately shuffled; the resumer must sort coordinators to the front.
    o1: { provider: 'plain', kind: 'lane', hold: 0, uis: [composer] }, // user just typed -> veto
    c1: { provider: 'plain', kind: 'coordinator', uis: [composer] },
    o2: { provider: 'plain', kind: 'lane', uis: [{ ui: 'composer', cancelKey: null, draft: 'mine' }] }, // draft -> skip
    c2: { provider: 'plain', kind: 'coordinator', uis: [composer] },
    o3: { provider: 'plain', kind: 'worker', uis: [composer] },
    o4: { provider: 'plain', kind: 'worker', uis: [composer] },
    o5: { provider: 'plain', kind: 'worker', uis: [composer] },
    o6: { provider: 'plain', kind: 'worker', uis: [composer] },
    o7: { provider: 'plain', kind: 'other', uis: [composer] },
  };
  const order = ['o1', 'c1', 'o2', 'c2', 'o3', 'o4', 'o5', 'o6', 'o7'];
  const world = pmakeWorld.makeWorld(specs);
  const resumer = pmakeWorld.makeResumer(world, () => order);

  const { results } = await resumer.resumeEpisode('ep', { signal: 'owner' });

  // Coordinators first, then the rest in their original relative order.
  assert.deepEqual(results.map((result) => result.ctmSessionId), ['c1', 'c2', 'o1', 'o2', 'o3', 'o4', 'o5', 'o6', 'o7']);

  const byId = Object.fromEntries(results.map((result) => [result.ctmSessionId, result]));
  assert.equal(byId.o1.outcome, 'skipped');
  assert.equal(byId.o1.reason, 'human_recent');
  assert.equal(byId.o2.outcome, 'skipped');
  assert.equal(byId.o2.reason, 'draft_present');
  assert.equal(results.filter((result) => result.outcome === 'resumed').length, 7);

  // Batches at 0/30/60 s: [c1,c2,o1,o2], [o3,o4,o5,o6], [o7].
  assert.deepEqual(world.delayCalls, [{ ms: S.RESUME_GAP_MS, at: 0 }, { ms: S.RESUME_GAP_MS, at: 30_000 }]);
  assert.equal(world.clock, 60_000);
  const buckets = new Map();
  for (const read of world.readScreens) buckets.set(read.at, (buckets.get(read.at) || 0) + 1);
  // o1 is vetoed before any screen read, so batch 1 reads 3 screens (c1, c2, o2).
  assert.deepEqual([...buckets.entries()].sort((a, b) => a[0] - b[0]), [[0, 3], [30_000, 4], [60_000, 1]]);
});

S.test('resumeOne sends enter for a draft equal to the resume text and reports unconfirmed without a turn', async () => {
  const specs = {
    d1: { provider: 'plain', kind: 'worker', uis: [{ ui: 'composer', cancelKey: null, draft: 'continue' }] },
    d2: { provider: 'plain', kind: 'worker', uis: [{ ui: 'stale', cancelKey: null, draft: null }] },
  };
  const world = pmakeWorld.makeWorld(specs);
  world.observeTurn = () => Promise.resolve(false);
  const resumer = pmakeWorld.makeResumer(world, () => ['d1', 'd2']);

  const one = await resumer.resumeOne('d1', { episodeKey: 'e', signal: 'owner' });
  assert.equal(one.outcome, 'unconfirmed');
  assert.equal(one.step, S.STEP.ENTER);
  assert.deepEqual(world.writes, [{ id: 'd1', kind: 'key', value: 'enter' }]);

  const two = await resumer.resumeOne('d2', { episodeKey: 'e', signal: 'owner' });
  assert.equal(two.step, S.STEP.ENTER);
});

S.test('resumeOne refuses while the owner typed within the last minute and restores an exited session', async () => {
  const specs = {
    h1: { provider: 'plain', kind: 'worker', hold: -30_000, uis: [{ ui: 'composer', cancelKey: null, draft: '' }] },
    x1: { provider: 'plain', kind: 'worker', uis: [{ ui: 'exited', cancelKey: null, draft: null }, { ui: 'composer', cancelKey: null, draft: '' }] },
  };
  const world = pmakeWorld.makeWorld(specs);
  let restored = 0;
  world.restoreSession = () => { restored += 1; return Promise.resolve(); };
  const resumer = pmakeWorld.makeResumer(world, () => ['h1', 'x1']);

  const held = await resumer.resumeOne('h1', { episodeKey: 'e', signal: 'owner' });
  assert.equal(held.outcome, 'skipped');
  assert.equal(held.reason, 'human_recent');
  assert.equal(world.writes.length, 0);

  const restoredResult = await resumer.resumeOne('x1', { episodeKey: 'e', signal: 'owner' });
  assert.equal(restored, 1);
  assert.equal(restoredResult.outcome, 'resumed');
});

S.test('resumeOne skips with no_adapter when the provider has no registered adapter', async () => {
  const world = pmakeWorld.makeWorld({ z1: { provider: 'ghost', kind: 'worker', uis: [{ ui: 'composer', cancelKey: null, draft: '' }] } });
  const resumer = pmakeWorld.makeResumer(world, () => ['z1']);
  const result = await resumer.resumeOne('z1', { episodeKey: 'e', signal: 'owner' });
  assert.equal(result.outcome, 'skipped');
  assert.equal(result.reason, 'no_adapter');
});

// ---------------------------------------------------------------------------------------------
// Lead-review regressions: concurrent batches, awaited writes, cancel-once, restore-once
// ---------------------------------------------------------------------------------------------

S.test('resumeEpisode runs a batch concurrently: no session finishes before its peers start', async () => {
  const composer = { ui: 'composer', cancelKey: null, draft: '' };
  const ids = ['p1', 'p2', 'p3', 'p4'];
  const specs = Object.fromEntries(ids.map((id) => [id, { provider: 'plain', kind: 'worker', uis: [composer] }]));
  const world = pmakeWorld.makeWorld(specs);
  const log = [];
  const resumer = S.createUsageLimitResumer({
    readScreen: (id) => { log.push(`start:${id}`); return world.readScreen(id); },
    writeKey: world.writeKey,
    submitPrompt: world.submitPrompt,
    now: world.now,
    delay: world.delay,
    adapterFor: world.adapterFor,
    providerOf: world.providerOf,
    kindOf: world.kindOf,
    sessionsOfEpisode: () => ids,
    // The turn only resolves on a later macrotask, so a sequential driver would finish p1 (and log
    // its `finish`) before p2 had even started.
    observeTurn: (id) => new Promise((resolve) => {
      setImmediate(() => { log.push(`finish:${id}`); resolve(true); });
    }),
  });

  const { results } = await resumer.resumeEpisode('ep', { signal: 'owner' });

  assert.deepEqual(results.map((result) => result.ctmSessionId), ids, 'results keep the batch order');
  assert.deepEqual(
    log.slice(0, 4),
    ['start:p1', 'start:p2', 'start:p3', 'start:p4'],
    'all four sessions of the batch started before any finished',
  );
});

S.test('resumeOne awaits async writeKey and submitPrompt before observing the turn', async () => {
  const specs = {
    a1: { provider: 'plain', kind: 'worker', uis: [{ ui: 'composer', cancelKey: null, draft: '' }] }, // submit_text
    a2: { provider: 'plain', kind: 'worker', uis: [{ ui: 'composer', cancelKey: null, draft: 'continue' }] }, // enter
  };
  const world = pmakeWorld.makeWorld(specs);
  const events = [];
  const resumer = S.createUsageLimitResumer({
    readScreen: world.readScreen,
    writeKey: (id, key) => {
      events.push(`key-start:${key}`);
      return Promise.resolve().then(() => { events.push(`key-done:${key}`); });
    },
    submitPrompt: (id, text) => {
      events.push(`submit-start:${text}`);
      return Promise.resolve().then(() => { events.push(`submit-done:${text}`); });
    },
    now: world.now,
    delay: world.delay,
    adapterFor: world.adapterFor,
    providerOf: world.providerOf,
    kindOf: world.kindOf,
    observeTurn: () => { events.push('observe'); return Promise.resolve(true); },
  });

  const one = await resumer.resumeOne('a1', { episodeKey: 'e', signal: 'owner' });
  const two = await resumer.resumeOne('a2', { episodeKey: 'e', signal: 'owner' });

  assert.equal(one.outcome, 'resumed');
  assert.equal(two.outcome, 'resumed');
  // `*-done` before `observe` on both paths proves the resumer awaited the writer.
  assert.deepEqual(events, [
    'submit-start:continue', 'submit-done:continue', 'observe',
    'key-start:enter', 'key-done:enter', 'observe',
  ]);
});

S.test('resumeOne sends cancel_dialog at most once and reports cancel_no_effect', async () => {
  const menu = { ui: 'menu', cancelKey: 'esc', draft: null };
  // A single-entry queue repeats forever: the dialog never closes.
  const world = pmakeWorld.makeWorld({ m1: { provider: 'plain', kind: 'worker', uis: [menu] } });
  const resumer = pmakeWorld.makeResumer(world, () => ['m1']);

  const result = await resumer.resumeOne('m1', { episodeKey: 'e', signal: 'owner' });

  assert.equal(result.outcome, 'skipped');
  assert.equal(result.reason, 'cancel_no_effect');
  const escs = world.writes.filter((write) => write.kind === 'key' && write.value === 'esc');
  assert.equal(escs.length, 1, 'Esc is sent exactly once');
});

S.test('resumeOne restores a session at most once and reports restore_failed', async () => {
  const world = pmakeWorld.makeWorld({ x1: { provider: 'plain', kind: 'worker', uis: [{ ui: 'exited', cancelKey: null, draft: null }] } });
  let restored = 0;
  world.restoreSession = () => { restored += 1; return Promise.resolve(); };
  const resumer = pmakeWorld.makeResumer(world, () => ['x1']);

  const result = await resumer.resumeOne('x1', { episodeKey: 'e', signal: 'owner' });

  assert.equal(result.outcome, 'skipped');
  assert.equal(result.reason, 'restore_failed');
  assert.equal(restored, 1, 'restoreSession is called exactly once');
});

S.test('resumeOne holds a per-session in-flight guard: a concurrent call is skipped in_progress', async () => {
  // Exited, then a composer: the first call restores (once) and submits (once).
  const world = pmakeWorld.makeWorld({
    x1: {
      provider: 'plain',
      kind: 'worker',
      uis: [{ ui: 'exited', cancelKey: null, draft: null }, { ui: 'composer', cancelKey: null, draft: '' }],
    },
  });
  let releaseRestore;
  const gate = new Promise((resolve) => { releaseRestore = resolve; });
  let restored = 0;
  world.restoreSession = () => { restored += 1; return gate; };
  const resumer = pmakeWorld.makeResumer(world, () => ['x1']);

  // The first call parks on the restore gate.
  const first = resumer.resumeOne('x1', { episodeKey: 'e', signal: 'owner' });
  // The screen read is async now, so the first call reaches the restore gate one tick later. The
  // guard itself is still taken SYNCHRONOUSLY (`inFlight.add` runs before any await), which is exactly
  // why the concurrent call below reads `in_progress` rather than doubling the writes.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(restored, 1, 'restoreSession was entered once');
  const second = await resumer.resumeOne('x1', { episodeKey: 'e', signal: 'owner' });

  assert.equal(second.outcome, 'skipped');
  assert.equal(second.reason, 'in_progress');

  releaseRestore();
  const firstResult = await first;
  assert.equal(firstResult.outcome, 'resumed');
  assert.equal(restored, 1, 'restoreSession ran exactly once');
  // Exactly one write: the resume text, never a second restore's submit.
  assert.deepEqual(world.writes, [{ id: 'x1', kind: 'submit', value: S.PLAIN.resumeText }]);
});

S.test('createUsageLimitResumer requires its core dependencies', () => {
  assert.throws(() => S.createUsageLimitResumer({}), TypeError);
  assert.throws(() => S.createUsageLimitResumer({ readScreen: () => '' }), TypeError);
});

// Keep a reference so the unused-import lint (if any) sees episodeKeyOf used meaningfully.
S.test('episodeKeyOf is exported alongside the store for callers', () => {
  assert.equal(typeof S.episodeKeyOf, 'function');
});