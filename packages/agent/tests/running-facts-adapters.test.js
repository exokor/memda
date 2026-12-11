'use strict';

// The two live-observation
// ADAPTERS (`memory/fact-adapters.js`) and the contradiction rule in the core lifecycle.
//
// UNIT-SHAPED, on purpose. The store is the module's own injectable seam
// (`facts._setFactStoreForTest` with a Map-backed double), the owner-question opener is injected
// (`runFactLifecycle({ insertQuestion })`), and each adapter's SOURCE reader is stubbed
// (`factAdapters._setSourcesForTest`) — so nothing here opens a database, reaches a CTM, or reads a
// real path. The adapters under test are the REAL ones (`registerFactAdapters()`); only what they read
// is faked.
//
// The state mapping is pinned to `tests/fixtures/running-facts/{machines,presence-snapshot}.json`,
// hand-written snapshots (the recorded bodies) plus the registry/presence vocabulary rows the route
// source defines (its `rows` block). Every id, name and session below is made up (box-a, box-b, sess-1).

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const facts = require('../brain/running-facts');
const factSubjects = require('../memory/fact-subjects');
const factAdapters = require('../memory/fact-adapters');
const factTool = require('../memory/fact-tool');

const HOUR = 3600 * 1000;
const T0 = Date.parse('2026-11-20T12:00:00.000Z');
const MACHINE_SUBJECT = 'box-a';
const OWNER_SUBJECT = 'owner';

function loadFixture(name) {
  return JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'running-facts', name), 'utf8'));
}

// ── the Map-backed store double (the shape `_createFactStore` exposes) ────────────────────────────
function makeStore() {
  const rows = new Map();
  let seq = 0;
  return {
    _am(row) {
      if (!row || typeof row.metadata_json !== 'string' || !row.metadata_json) return null;
      try {
        const meta = JSON.parse(row.metadata_json);
        const am = meta && meta.agent_memory;
        return am !== null && typeof am === 'object' && !Array.isArray(am) ? am : null;
      } catch { return null; /* expected: a malformed metadata block is not a fact row */ }
    },
    listFactRows() { return [...rows.values()]; },
    getFactRow(id) { return rows.get(id) || null; },
    insertFactRow({ key, summary, subject, since, reviewAt, am }) {
      seq += 1;
      const id = `fact-${seq}`;
      rows.set(id, {
        id, status: 'active', key, subject, valid_from: since, valid_to: reviewAt,
        metadata_json: JSON.stringify({ agent_memory: am }),
      });
      return { id };
    },
    patchFactRow(id, { am, status, validTo }) {
      const row = rows.get(id);
      if (!row) return;
      row.metadata_json = JSON.stringify({ agent_memory: am });
      if (status !== undefined) row.status = status;
      if (validTo !== undefined) row.valid_to = validTo;
    },
  };
}

// ── the fixture subjects: the v1 (kind, aspect) pairs with the SAME state lists, faked resolvers ───
// The real resolvers read a live CTM the hermetic runner cannot reach, so the subjects are re-declared
// here with the rows' states (memory/fact-subjects.js) and an accepting resolver. The
// adapters registered on top are the REAL ones.
function registerFixtureSubjects() {
  facts.registerFactSubject({
    kind: 'machine',
    resolve: async (name) => (typeof name === 'string' && name.startsWith('box-')
      ? { id: name, display: name } : null),
    names: async () => [],
    touch: async () => [],
    aspects: {
      availability: { states: ['up', 'degraded', 'down', 'unknown'], blockingStates: ['down'], delivery: 'focus' },
    },
  });
  facts.registerFactSubject({
    kind: 'owner',
    resolve: async (name) => (name === OWNER_SUBJECT ? { id: OWNER_SUBJECT, display: OWNER_SUBJECT } : null),
    names: async () => [],
    touch: async () => [],
    aspects: {
      availability: {
        states: ['available', 'limited', 'away', 'unknown'],
        blockingStates: [],
        requiresEnd: ['limited', 'away'],
        delivery: 'pool',
      },
    },
  });
}

/** A fresh registry + store for one case, with the REAL adapters registered on the fixture subjects. */
function freshRegistry() {
  facts._resetFactRegistryForTest();
  factAdapters._resetForTest();
  registerFixtureSubjects();
  factAdapters.registerFactAdapters();
  facts._setFactStoreForTest(makeStore());
}

// ── the two adapter cases: the (kind, aspect) pair, the stated state, and the source words ──────────
// `disagreeingWord` / `agreeingWord` are SOURCE words (a registry `health`, a presence surface
// `state`); `disagreeing` / `agreeing` are the FACT states they map to (memory/fact-adapters.js).
const CONTRADICTION_CASES = [
  {
    label: 'machine/availability',
    kind: 'machine',
    aspect: 'availability',
    subjectName: MACHINE_SUBJECT,
    stated: 'up',
    disagreeingWord: 'unreachable',
    disagreeing: 'down',
    agreeingWord: 'reachable',
    agreeing: 'up',
    sourceKey: 'readMachineRows',
    source: (word) => async () => [{ instanceId: MACHINE_SUBJECT, displayName: MACHINE_SUBJECT, health: word }],
  },
  {
    label: 'owner/availability',
    kind: 'owner',
    aspect: 'availability',
    subjectName: OWNER_SUBJECT,
    stated: 'available',
    disagreeingWord: 'away',
    disagreeing: 'away',
    agreeingWord: 'active',
    agreeing: 'available',
    sourceKey: 'fetchOwnerPresence',
    source: (word) => async () => ({ ok: true, active: { state: word } }),
  },
];

function stubSource(c, word) {
  factAdapters._setSourcesForTest({ [c.sourceKey]: c.source(word) });
}

/**
 * THE ONE shared contradiction driver: a fresh registry + store, a STATED fact for the case's
 * (kind, aspect) promoted to `active`, a stub source that disagrees, a fake CLOCK (the `now` values
 * passed to each sweep) and a fake `insertQuestion` that records every owner question opened.
 *
 * `sweeps[i]` is what the i-th lifecycle call RETURNED; `views[i]` is the fact as it stood right after
 * it (the row is read back per sweep, since a later sweep would otherwise hide an earlier one's state).
 */
async function driveContradiction(c, { word, sweepOffsetsMs }) {
  freshRegistry();
  stubSource(c, word);
  const opened = [];
  const ask = async (q) => { opened.push(q); return { id: `q-${opened.length}` }; };
  const written = await facts.setFact({ callerSessionId: 'sess-1', now: T0 }, {
    subject: { kind: c.kind, name: c.subjectName },
    aspect: c.aspect,
    state: c.stated,
    origin: 'stated',
    owner_words: `the ${c.kind} is ${c.stated}`,
    evidence: [],
  });
  assert.equal(written.ok, true, JSON.stringify(written));
  assert.equal((await facts.promoteStated(written.id, { now: T0 })).lifecycle, 'active');
  const sweeps = [];
  const views = [];
  for (const offset of sweepOffsetsMs) {
    sweeps.push(await facts.runFactLifecycle({ now: T0 + offset, insertQuestion: ask }));
    views.push(view());
  }
  function view() {
    return facts.listFacts({ includeHistory: true }).find((f) => f.id === written.id) || null;
  }
  return { written, sweeps, views, opened, view, ask };
}

after(() => {
  facts._setFactStoreForTest(null);
  facts._resetFactRegistryForTest();
  factAdapters._resetForTest();
});

describe('adapters (state mapping)', () => {
  it('machine/availability maps every fixture health row, unknown -> null', async () => {
    const fixture = loadFixture('machines.json');
    // The no-observation body: the roster is empty, so it exercises the no-row case.
    assert.equal(fixture.recorded_body.machines.length, 0);
    freshRegistry();
    // The vocabulary rows: the SAME row shape (the fields the adapter reads: instanceId + health).
    for (const row of fixture.rows) {
      assert.equal(
        factAdapters.mapMachineHealth(row.health), row.expected_state,
        `mapMachineHealth(${JSON.stringify(row.health)})`,
      );
      // ...and through the REAL adapter, with the source stubbed to that single row.
      factAdapters._setSourcesForTest({
        readMachineRows: async () => [{ instanceId: MACHINE_SUBJECT, displayName: MACHINE_SUBJECT, health: row.health }],
      });
      const observed = await factAdapters.observeMachineAvailability(MACHINE_SUBJECT);
      if (row.expected_state === null) assert.equal(observed, null, `health=${row.health}`);
      else assert.deepEqual(observed.state, row.expected_state, `health=${row.health}`);
    }
    // No row for the subject -> no observation.
    factAdapters._setSourcesForTest({ readMachineRows: async () => [] });
    assert.equal(await factAdapters.observeMachineAvailability(MACHINE_SUBJECT), null);
  });

  it('owner/availability maps every fixture presence row, gone/null -> null', async () => {
    const fixture = loadFixture('presence-snapshot.json');
    // The RECORDED body: no surface had reported, so `active` is null (the no-observation case).
    assert.equal(fixture.recorded_body.active, null);
    freshRegistry();
    for (const row of fixture.rows) {
      assert.equal(
        factAdapters.mapOwnerState(row.active ? row.active.state : null), row.expected_state,
        `mapOwnerState(${JSON.stringify(row)})`,
      );
      factAdapters._setSourcesForTest({ fetchOwnerPresence: async () => ({ ok: true, active: row.active }) });
      const observed = await factAdapters.observeOwnerAvailability();
      if (row.expected_state === null) assert.equal(observed, null, JSON.stringify(row));
      else assert.deepEqual(observed.state, row.expected_state, JSON.stringify(row));
    }
    // A flag-off presence read is no observation.
    factAdapters._setSourcesForTest({ fetchOwnerPresence: async () => ({ ok: true, disabled: true, active: null }) });
    assert.equal(await factAdapters.observeOwnerAvailability(), null);
  });
});

describe('contradiction rule', () => {
  for (const c of CONTRADICTION_CASES) {
    it(`${c.label} — 600 s of disagreement contradicts and opens exactly one owner question`, async () => {
      const { sweeps, views, opened } = await driveContradiction(c, {
        word: c.disagreeingWord,
        sweepOffsetsMs: [0, 300 * 1000, facts.FACT_CONTRADICTION_MS, 2 * facts.FACT_CONTRADICTION_MS],
      });

      // 1st sweep: the disagreement is seen for the first time — the clock starts, nothing flips.
      assert.equal(sweeps[0].contradicted, 0);
      assert.equal(sweeps[0].questionsOpened, 0);
      assert.equal(views[0].lifecycle, 'active');
      assert.equal(views[0].disagree_since, new Date(T0).toISOString());

      // 300 s (under the threshold): nothing changes. (`opened` is a whole-drive total — the question
      // the 600 s sweep opens is already in it — so the per-sweep claim is read off the sweep result.)
      assert.equal(sweeps[1].contradicted, 0);
      assert.equal(sweeps[1].questionsOpened, 0);
      assert.equal(views[1].lifecycle, 'active');
      assert.equal(views[1].disagree_since, new Date(T0).toISOString());

      // 600 s: contradicted, and EXACTLY one owner question, its id stored on the fact.
      assert.equal(sweeps[2].contradicted, 1, JSON.stringify(sweeps[2]));
      assert.equal(sweeps[2].questionsOpened, 1);
      assert.equal(views[2].lifecycle, 'contradicted');
      assert.equal(views[2].observed_state, c.disagreeing);
      assert.ok(views[2].contradiction_at, 'the contradiction is stamped');
      assert.equal(views[2].question_id, 'q-1');
      assert.equal(opened.length, 1);
      assert.equal(opened[0].question_type, 'running_fact_review');
      assert.ok(Array.isArray(JSON.parse(opened[0].options)) && JSON.parse(opened[0].options).includes('still_true'));
      assert.ok(opened[0].question.includes(c.stated) && opened[0].question.includes(c.disagreeing),
        'the question names both states');

      // A SECOND lifecycle pass opens none (the fact is no longer active).
      assert.equal(sweeps[3].contradicted, 0);
      assert.equal(sweeps[3].questionsOpened, 0);
      assert.equal(views[3].lifecycle, 'contradicted');
      assert.equal(opened.length, 1);
    });

    it(`${c.label} — agreement afterwards clears the clock and returns the fact to active`, async () => {
      const { written, opened } = await driveContradiction(c, {
        word: c.disagreeingWord,
        sweepOffsetsMs: [0, facts.FACT_CONTRADICTION_MS],
      });
      const live = () => facts.listFacts({ includeHistory: true }).find((f) => f.id === written.id);
      assert.equal(live().lifecycle, 'contradicted');
      assert.equal(opened.length, 1);

      // The source now agrees: the next sweep clears `disagree_since` and returns the fact to active.
      stubSource(c, c.agreeingWord);
      await facts.runFactLifecycle({ now: T0 + 2 * facts.FACT_CONTRADICTION_MS, insertQuestion: async () => ({ id: 'q-x' }) });
      assert.equal(live().lifecycle, 'active');
      assert.equal(live().disagree_since, null);
      // The owner question opened at the contradiction is left exactly as it is (never auto-closed).
      assert.equal(live().question_id, 'q-1');
    });
  }

  it('a throwing or null observation yields observed:null and never flips the lifecycle', async () => {
    freshRegistry();
    const written = await facts.setFact({ callerSessionId: 'sess-1', now: T0 }, {
      subject: { kind: 'machine', name: MACHINE_SUBJECT }, aspect: 'availability', state: 'up',
      origin: 'stated', owner_words: 'box-a is up', evidence: [],
    });
    await facts.promoteStated(written.id, { now: T0 });

    // (a) the REAL adapter whose SOURCE throws -> observe catches, reads as null.
    factAdapters._setSourcesForTest({ readMachineRows: async () => { throw new Error('no ctm'); } });
    assert.equal((await facts.checkSubject({ kind: 'machine', id: MACHINE_SUBJECT, aspect: 'availability' })).observed, null);
    // (b) a raw adapter that THROWS -> the core's own catch reads it as null.
    facts.registerFactAdapter({ kind: 'machine', aspect: 'availability', observe: async () => { throw new Error('boom'); } });
    assert.equal((await facts.checkSubject({ kind: 'machine', id: MACHINE_SUBJECT, aspect: 'availability' })).observed, null);
    // (c) a raw adapter that RETURNS null -> observed is null.
    facts.registerFactAdapter({ kind: 'machine', aspect: 'availability', observe: async () => null });
    assert.equal((await facts.checkSubject({ kind: 'machine', id: MACHINE_SUBJECT, aspect: 'availability' })).observed, null);
    // (d) the real OWNER adapter on a flag-off body -> null.
    factAdapters._setSourcesForTest({ fetchOwnerPresence: async () => ({ ok: true, disabled: true, active: null }) });
    assert.equal(await factAdapters.observeOwnerAvailability(), null);

    // However long the null observation stands, the lifecycle never flips the fact.
    const swept = await facts.runFactLifecycle({
      now: T0 + 10 * facts.FACT_CONTRADICTION_MS,
      insertQuestion: async () => ({ id: 'q-1' }),
    });
    assert.equal(swept.contradicted, 0, JSON.stringify(swept));
    assert.equal(swept.questionsOpened, 0);
    const live = facts.listFacts({ includeHistory: true }).find((f) => f.id === written.id);
    assert.equal(live.lifecycle, 'active');
    assert.equal(live.disagree_since, null);
  });

  it('a stated fact that ends capped opens exactly one owner question; a reported one opens none', async () => {
    freshRegistry();
    stubSource(CONTRADICTION_CASES[0], 'reachable'); // an agreeing source: only the 14-day cap can end the fact
    const opened = [];
    const ask = async (q) => { opened.push(q); return { id: `q-${opened.length}` }; };
    const capIso = new Date(T0 + facts.FACT_MAX_TTL_MS).toISOString();

    const stated = await facts.setFact({ callerSessionId: 'sess-1', now: T0 }, {
      subject: { kind: 'machine', name: MACHINE_SUBJECT }, aspect: 'availability', state: 'up',
      origin: 'stated', owner_words: 'box-a is up', evidence: [], expected_until: capIso,
    });
    assert.equal(stated.ok, true, JSON.stringify(stated));
    await facts.promoteStated(stated.id, { now: T0 });
    const sweep = await facts.runFactLifecycle({ now: T0 + facts.FACT_MAX_TTL_MS, insertQuestion: ask });
    assert.equal(sweep.capped, 1, JSON.stringify(sweep));
    assert.equal(sweep.questionsOpened, 1);
    assert.equal(opened.length, 1);
    const statedView = facts.listFacts({ includeHistory: true }).find((f) => f.id === stated.id);
    assert.equal(statedView.lifecycle, 'expired');
    assert.equal(statedView.question_id, 'q-1');

    // A reported fact at the cap opens nothing (its producer restates it).
    const reported = await facts.setFact({ callerSessionId: 'sess-2', now: T0 }, {
      subject: { kind: 'machine', name: 'box-b' }, aspect: 'availability', state: 'up',
      origin: 'reported', evidence: [{ kind: 'tool_result', ref: 't' }], expected_until: capIso,
    });
    assert.equal(reported.ok, true, JSON.stringify(reported));
    const sweep2 = await facts.runFactLifecycle({ now: T0 + facts.FACT_MAX_TTL_MS, insertQuestion: ask });
    assert.equal(sweep2.capped, 1, JSON.stringify(sweep2));
    assert.equal(sweep2.questionsOpened, 0);
    assert.equal(opened.length, 1, 'the reported cap opens no question');
    assert.equal(
      facts.listFacts({ includeHistory: true }).find((f) => f.id === reported.id).lifecycle, 'expired',
    );
  });

  it('memda_fact kinds from a FRESH registry lists all seven v1 kinds; registering twice is a no-op', async () => {
    facts._resetFactRegistryForTest();
    factSubjects._resetForTest();
    factAdapters._resetForTest();
    facts._setFactStoreForTest(makeStore());

    const first = await factTool.execute({ action: 'kinds' });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.deepEqual(
      first.kinds.map((k) => k.kind).sort(),
      ['branch', 'machine', 'owner', 'repository', 'route', 'scope', 'service'],
    );

    // A second call is a no-op, not a throw: the same seven kinds come back.
    const second = await factTool.execute({ action: 'kinds' });
    assert.deepEqual(second.kinds.map((k) => k.kind).sort(), first.kinds.map((k) => k.kind).sort());

    // Both registrars are directly idempotent.
    assert.doesNotThrow(() => { factSubjects.registerFactSubjects(); factSubjects.registerFactSubjects(); });
    assert.doesNotThrow(() => { factAdapters.registerFactAdapters(); factAdapters.registerFactAdapters(); });
  });
});
