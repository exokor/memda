'use strict';

// The core acceptance criteria
// of the generic fact store, driven against the REAL `knowledge` row store
// (tests/helpers/temp-brain-db.js `cloneDb`) with the v1 subject kinds registered beside a fixture
// kind of this file's own.
//
// The store, the lifecycle and the check see only registrations: this file registers a fixture kind
// (`gadget`, aspect `mode`) so the acceptance cases read the same way a scenario would, and registers
// the v1 kinds (memory/fact-subjects.js) so "every v1 kind" is literal. A resolver in the
// hermetic runner reaches no CTM (MEMDA_CTM_API=0), which is exactly the "unknown name" case.
//
// Every id, path and session in this file is made up (box-a, repo-x, sess-*); nothing reads a path,
// a name or an id specific to one install.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const facts = require('../brain/running-facts');
const factSubjects = require('../memory/fact-subjects');
const { cloneDb } = require('./helpers/temp-brain-db');

const {
  FACT_NOTE_TYPE, FACT_MAX_TTL_MS, STATED_DEFAULT_REVIEW_MS, REPORTED_DEFAULT_REVIEW_MS,
  factKey, registerFactSubject, registerFactAdapter, setFact, resolveFact, listFacts, checkSubject,
  situationFor, touchFocus, promoteStated, runFactLifecycle,
} = facts;

const HOUR = 3600 * 1000;
const BASE = Date.parse('2026-11-20T12:00:00.000Z');

// Every case reads and writes the SAME fixture brain, so each case takes its OWN subject name: a
// fact key is `fact:<kind>:<subject>:<aspect>`, and two cases sharing one subject would let one
// case's live fact turn the next case's write into a no-op. The fixture resolvers accept any
// `gx-*` / `gz-*` name for exactly this reason.
let _uid = 0;
const gx = () => `gx-${++_uid}`;
const gz = () => `gz-${++_uid}`;

// ── the fixture kinds ────────────────────────────────────────────────────────────────────────────
// `gadget` has the two delivery classes and both the blocking and the required-end shapes, so the
// acceptance cases need no v1 kind to be meaningful.
function registerFixtureKinds() {
  // Any `gx-*` / `gz-*` name resolves, so each case can take its OWN subject and no case's fact can
  // collide with another's key in the shared fixture brain.
  const accept = (prefix) => async (name) => (typeof name === 'string' && name.startsWith(prefix)
    ? { id: name, display: name } : null);
  registerFactSubject({
    kind: 'gadget',
    resolve: accept('gx-'),
    names: async () => [{ id: 'gx-1', display: 'gx-1', aliases: [] }],
    touch: async () => [],
    aspects: {
      mode: { states: ['on', 'off', 'unknown'], blockingStates: ['off'], delivery: 'focus' },
      // A window end is required for the `frozen` state only.
      window: { states: ['open', 'frozen', 'unknown'], blockingStates: ['frozen'], requiresEnd: ['frozen'], delivery: 'focus' },
      // The policy-in-force shape: guidance required, an end required.
      policy: { states: ['in_force', 'unknown'], blockingStates: [], requiresEnd: true, delivery: 'pool', directive: true },
    },
  });
  registerFactSubject({
    kind: 'gizmo',
    resolve: accept('gz-'),
    names: async () => [],
    touch: async () => [],
    aspects: { mode: { states: ['on', 'off', 'unknown'], blockingStates: ['off'], delivery: 'focus' } },
  });
}

function reported(subjectName, extra = {}) {
  return {
    subject: { kind: 'gadget', name: subjectName },
    aspect: 'mode',
    state: 'off',
    origin: 'reported',
    evidence: [{ kind: 'tool_result', ref: 'tool-1' }],
    ...extra,
  };
}

let tmpDir = null;
let db = null;
const fixtureDirs = new Set();
process.once('exit', () => {
  for (const dir of fixtureDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: a temp fixture dir */ }
  }
});

describe('running-facts core (real knowledge store)', () => {
  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-running-facts-'));
    fixtureDirs.add(tmpDir);
    db = cloneDb(tmpDir);
    facts._resetFactRegistryForTest();
    factSubjects._resetForTest();
    factSubjects.registerFactSubjects(); // the v1 kinds, for the "every v1 kind" check
    registerFixtureKinds();
  });

  after(() => {
    try { if (db) db.close(); } catch { /* expected: the fixture handle may already be closed */ }
    facts._resetFactRegistryForTest();
  });

  // Each case writes to the SAME fixture brain; a fresh caller id keeps the focus records apart.
  let seq = 0;
  beforeEach(() => { seq += 1; });
  const ctx = (now = BASE) => ({ callerSessionId: `sess-${seq}`, now });

  it('a repeat is a no-op; a changed state writes revision 2 and supersedes revision 1', async () => {
    const name = gx();
    const first = await setFact(ctx(), reported(name));
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.noop, false);
    assert.equal(first.revision, 1);
    assert.equal(first.lifecycle, 'active');

    const again = await setFact(ctx(), reported(name));
    assert.equal(again.ok, true);
    assert.equal(again.noop, true, 'an identical state/window/guidance is a no-op');
    assert.equal(again.id, first.id);

    const changed = await setFact(ctx(), reported(name, { state: 'on' }));
    assert.equal(changed.ok, true);
    assert.equal(changed.noop, false);
    assert.equal(changed.revision, 2);
    assert.notEqual(changed.id, first.id);

    const history = listFacts({ includeHistory: true });
    const old = history.find((f) => f.id === first.id);
    assert.ok(old, 'the superseded revision stays as history');
    assert.equal(old.lifecycle, 'superseded');
    const current = history.find((f) => f.id === changed.id);
    assert.equal(current.lifecycle, 'active');
    assert.equal(current.state, 'on');
    assert.equal(current.revision, 2);
  });

  it('an unknown kind/name/aspect/state is refused with its own code', async () => {
    // An unknown subject NAME, for a fixture kind and for every v1 kind (their resolvers reach no CTM
    // in the hermetic runner, so no v1 name resolves).
    assert.equal((await setFact(ctx(), reported('nope', { subject: { kind: 'gadget', name: 'nope' } }))).code, 'subject_unknown');
    for (const def of facts.listFactSubjects()) {
      const res = await setFact(ctx(), {
        subject: { kind: def.kind, name: 'definitely-not-a-registered-subject-xyz' },
        aspect: Object.keys(def.aspects)[0],
        state: 'unknown',
        origin: 'reported',
        evidence: [{ kind: 'tool_result', ref: 'tool-1' }],
      });
      assert.equal(res.code, 'subject_unknown', `${def.kind} must refuse an unknown name`);
    }
    // An unknown KIND is the same refusal.
    const unknownKind = gx();
    assert.equal((await setFact(ctx(), reported(unknownKind, { subject: { kind: 'nokind', name: unknownKind } }))).code, 'subject_unknown');
    // An aspect the kind did not register.
    assert.equal((await setFact(ctx(), reported(gx(), { aspect: 'nope' }))).code, 'aspect_unknown');
    // A state outside the aspect's closed list.
    assert.equal((await setFact(ctx(), reported(gx(), { state: 'sideways' }))).code, 'state_invalid');
  });

  it('reported needs evidence, stated needs owner words and stays pending until promoted', async () => {
    assert.equal(
      (await setFact(ctx(), reported(gx(), { evidence: [] }))).code,
      'evidence_required',
    );
    assert.equal(
      (await setFact(ctx(), reported(gx(), { origin: 'stated' }))).code,
      'owner_words_required',
    );
    const stated = await setFact(ctx(), reported(gx(), {
      origin: 'stated', owner_words: 'the gadget is off', evidence: [],
    }));
    assert.equal(stated.ok, true, JSON.stringify(stated));
    assert.equal(stated.lifecycle, 'pending_proof');

    const promoted = await promoteStated(stated.id);
    assert.equal(promoted.ok, true);
    assert.equal(promoted.lifecycle, 'active');
    assert.equal(promoted.changed, true);
    // A second promotion is a no-op, never a second write.
    assert.equal((await promoteStated(stated.id)).changed, false);
  });

  it('the lifecycle expires a fact with no adapter and never lists it again by default', async () => {
    // Review in the past: the fact is written 100 h ago (stated → +72 h), swept at BASE.
    const written = await setFact({ callerSessionId: 'sess-expire', now: BASE - 100 * HOUR }, {
      subject: { kind: 'gizmo', name: gz() }, aspect: 'mode', state: 'off',
      origin: 'reported', evidence: [{ kind: 'tool_result', ref: 'tool-1' }],
    });
    assert.equal(written.ok, true, JSON.stringify(written));
    assert.ok(listFacts().some((f) => f.id === written.id), 'an unexpired fact is listed');

    const result = await runFactLifecycle({ now: BASE });
    assert.equal(result.reviewed >= 1, true);
    assert.equal(result.expired >= 1, true);

    assert.equal(listFacts().some((f) => f.id === written.id), false, 'expired rows are not listed by default');
    const history = listFacts({ includeHistory: true }).find((f) => f.id === written.id);
    assert.equal(history.lifecycle, 'expired');
  });

  it('an agreeing adapter extends review_at and keeps the fact listed', async () => {
    registerFactAdapter({ kind: 'gadget', aspect: 'mode', observe: async () => ({ state: 'off', source: 'fixture' }) });
    const written = await setFact({ callerSessionId: 'sess-extend', now: BASE - 100 * HOUR }, reported(gx()));
    assert.equal(written.ok, true, JSON.stringify(written));
    const before = listFacts().find((f) => f.id === written.id);
    assert.ok(before);

    const result = await runFactLifecycle({ now: BASE });
    assert.equal(result.extended >= 1, true);
    const after = listFacts().find((f) => f.id === written.id);
    assert.ok(after, 'an extended fact stays live');
    assert.ok(Date.parse(after.review_at) > Date.parse(before.review_at), 'review_at moved forward');
    assert.ok(Date.parse(after.review_at) <= Date.parse(after.created) + FACT_MAX_TTL_MS, 'never past the 14 day cap');
  });

  it('window, directive and guidance rules each refuse with their own code', async () => {
    // Beyond the 14 day cap.
    const tooLong = await setFact(ctx(), reported(gx(), { expected_until: new Date(BASE + FACT_MAX_TTL_MS + HOUR).toISOString() }));
    assert.equal(tooLong.code, 'ttl_exceeds_cap');
    // A policy in force with no end.
    const directive = await setFact(ctx(), {
      subject: { kind: 'gadget', name: gx() }, aspect: 'policy', state: 'in_force',
      origin: 'reported', evidence: [{ kind: 'tool_result', ref: 'tool-1' }], guidance: 'freeze landings',
    });
    assert.equal(directive.code, 'directive_needs_end');
    // A required-end state with no end.
    const needsEnd = await setFact(ctx(), reported(gx(), { aspect: 'window', state: 'frozen' }));
    assert.equal(needsEnd.code, 'expected_until_required');
    // An end in the past.
    assert.equal((await setFact(ctx(), reported(gx(), { expected_until: new Date(BASE - HOUR).toISOString() }))).code, 'expected_until_past');
    // Over-long guidance.
    assert.equal((await setFact(ctx(), reported(gx(), { guidance: 'x'.repeat(201) }))).code, 'guidance_too_long');

    // The default review window: stated +72 h, reported +24 h.
    const stated = await setFact(ctx(), reported(gx(), { origin: 'stated', owner_words: 'gadget off' }));
    const statedFact = listFacts().find((f) => f.id === stated.id);
    assert.equal(Date.parse(statedFact.review_at) - Date.parse(statedFact.created), STATED_DEFAULT_REVIEW_MS);
    const rep = await setFact(ctx(), reported(gx(), { aspect: 'window', state: 'open' }));
    const repFact = listFacts().find((f) => f.id === rep.id);
    assert.equal(Date.parse(repFact.review_at) - Date.parse(repFact.created), REPORTED_DEFAULT_REVIEW_MS);
  });

  it('a fact is a `fact` note type, so the claim loop skips it and typed recall cannot ask for it', async () => {
    const written = await setFact(ctx(), reported(gx()));
    assert.equal(written.ok, true);
    const claim = require('../brain/agent-memory-claims');
    const def = claim.getClaimDomain('running-facts');
    assert.ok(def, 'the running-facts domain is registered');
    assert.equal(def.noteType, FACT_NOTE_TYPE);
    assert.notEqual(def.noteType, 'claim', 'claim-loop.js:280 skips every domain whose noteType is not claim');
    // A typed recall admits only the closed knowledge-type vocabulary, which does not include `fact`.
    const { TYPES } = require('../brain/agent-memory-writing');
    assert.equal(TYPES.includes(FACT_NOTE_TYPE), false);
  });

  it('checkSubject and resolveFact follow the resolve transition', async () => {
    // Two subjects: the reported fact and the stated one are deliberately separate keys, so the
    // stated write is never a no-op against the reported one.
    const reportedName = gx();
    const written = await setFact(ctx(), reported(reportedName, { state: 'off' }));
    assert.equal(written.ok, true);
    const blocking = await checkSubject({ kind: 'gadget', name: reportedName, aspect: 'mode', now: BASE });
    // Reported, not stated: only a STATED fact blocks.
    assert.equal(blocking.blocking, false);
    assert.ok(blocking.fact, 'the non-blocking fact is still attached');

    const statedName = gx();
    const stated = await setFact(ctx(), reported(statedName, { state: 'off', origin: 'stated', owner_words: 'off' }));
    await promoteStated(stated.id);
    const statedBlocking = await checkSubject({ kind: 'gadget', id: statedName, aspect: 'mode', now: BASE });
    assert.equal(statedBlocking.blocking, true);

    const resolved = await resolveFact(ctx(), { subject: { kind: 'gadget', name: statedName }, aspect: 'mode', reason: 'fixed' });
    assert.equal(resolved.ok, true);
    const after = await checkSubject({ kind: 'gadget', name: statedName, aspect: 'mode', now: BASE });
    assert.equal(after.fact, null, 'a resolved fact is not active');
    assert.deepEqual((await resolveFact(ctx(), { subject: { kind: 'gadget', name: statedName }, aspect: 'mode' })).code, 'no_active_fact');
  });

  it('touchFocus focuses a fact onto the session that named it, and situationFor returns data only', async () => {
    const name = gx();
    const written = await setFact(ctx(), reported(name));
    assert.equal(written.ok, true);
    touchFocus('sess-focus', { kind: 'gadget', id: name }, BASE);
    const situation = await situationFor({ callerSessionId: 'sess-focus', now: BASE, prompt: 'unrelated work' });
    assert.ok(situation.facts.some((f) => f.id === written.id), 'the touched fact is delivered');
    assert.ok(situation.focus.some((f) => f.kind === 'gadget' && f.id === name));
    // Only DATA: no rendered string field is required of the answer.
    assert.equal(typeof situation.facts[0], 'object');
  });

  it('ordinary text recall refuses a fact row even when the scoped search proposes it', async () => {
    const name = gx();
    const sessionId = `sess-recall-${name}`;
    const written = await setFact(ctx(), reported(name, { guidance: 'zqx ubiquitous phrase' }));
    assert.equal(written.ok, true, JSON.stringify(written));
    // A fact row is written with the shared FACT scope, which the scoped search never proposes. Force
    // THIS row into the caller's own session scope (raw SQL through the fixture handle) so the search
    // leg really does hand it to the recall walk: the exclusion under test is the one that then
    // refuses it (facts are delivered by subject, never by text). The fact was written on the
    // fixture clock (BASE), so its `valid_to` (review time) can be in the real past, and the scoped
    // search honours expiry: clear it so the search leg still proposes the row.
    const stored = db.prepare('SELECT metadata_json FROM knowledge WHERE id = ?').get(written.id);
    const meta = JSON.parse(stored.metadata_json);
    meta.agent_memory.scope = { kind: 'session', id: sessionId };
    db.prepare('UPDATE knowledge SET metadata_json = ?, valid_to = NULL WHERE id = ?')
      .run(JSON.stringify(meta), written.id);

    const { recallAgentMemory } = require('../brain/agent-memory-recall');
    const result = await recallAgentMemory({
      query: `${name} mode zqx ubiquitous phrase`,
      identity: { session_id: sessionId, allow_global: true },
      limit: 10,
    });
    assert.equal(result.notes.some((n) => n && n.id === written.id), false, 'a fact is delivered only by subject focus');
    assert.ok(
      result.diagnostics.some((d) => d.code === 'scope_not_permitted' && d.id === written.id),
      JSON.stringify(result.diagnostics),
    );
  });

  it('an agreeing adapter cannot extend a fact past the 14 day cap — it ends expired and capped', async () => {
    const kind = 'capgadget';
    registerFactSubject({
      kind,
      resolve: async (n) => (typeof n === 'string' && n.startsWith('cw-') ? { id: n, display: n } : null),
      names: async () => [],
      touch: async () => [],
      aspects: { mode: { states: ['on', 'off', 'unknown'], blockingStates: ['off'], delivery: 'focus' } },
    });
    // An adapter that ALWAYS agrees with the state the fact holds — the extension leg.
    registerFactAdapter({ kind, aspect: 'mode', observe: async () => ({ state: 'off', source: 'fixture' }) });
    const created = BASE - 20 * 24 * HOUR;
    const written = await setFact({ callerSessionId: 'sess-cap-agree', now: created }, {
      subject: { kind, name: `cw-${++_uid}` }, aspect: 'mode', state: 'off',
      origin: 'reported', evidence: [{ kind: 'tool_result', ref: 'tool-1' }],
    });
    assert.equal(written.ok, true, JSON.stringify(written));

    // Sweep forward one review period at a time. Before the fix, every sweep at the cap rewrote
    // `review_at` to the same cap value, so the fact stayed active forever past 14 days.
    let due = Date.parse(listFacts().find((f) => f.id === written.id).review_at);
    let ended = null;
    let sawExtension = false;
    for (let i = 0; i < 30; i += 1) {
      const swept = await runFactLifecycle({ now: due });
      const live = listFacts().find((f) => f.id === written.id);
      if (!live) { ended = swept; break; }
      if (Date.parse(live.review_at) > due) sawExtension = true;
      assert.ok(
        Date.parse(live.review_at) <= Date.parse(live.created) + FACT_MAX_TTL_MS,
        'review_at never passes the 14 day cap',
      );
      due = Date.parse(live.review_at);
    }

    assert.equal(sawExtension, true, 'the agreeing adapter really did extend the window at least once');
    assert.ok(ended, 'the fact must end at the cap, never stay active past 14 days');
    assert.equal(ended.expired >= 1, true, JSON.stringify(ended));
    assert.equal(ended.capped >= 1, true, 'the cap end is counted alongside the owner question');
    assert.equal(listFacts().some((f) => f.id === written.id), false, 'a capped fact leaves the live list');
    assert.equal(listFacts({ includeHistory: true }).find((f) => f.id === written.id).lifecycle, 'expired');
  });

  it('a stated fact the adapter disagrees with is contradicted, then capped and expired at 14 days', async () => {
    const kind = 'capgizmo';
    registerFactSubject({
      kind,
      resolve: async (n) => (typeof n === 'string' && n.startsWith('cg-') ? { id: n, display: n } : null),
      names: async () => [],
      touch: async () => [],
      aspects: { mode: { states: ['on', 'off', 'unknown'], blockingStates: ['off'], delivery: 'focus' } },
    });
    // An adapter that ALWAYS DISAGREES with the stated `off` fact — the contradiction leg.
    registerFactAdapter({ kind, aspect: 'mode', observe: async () => ({ state: 'on', source: 'fixture' }) });
    const created = BASE - 20 * 24 * HOUR;
    const written = await setFact({ callerSessionId: 'sess-cap-contradict', now: created }, {
      subject: { kind, name: `cg-${++_uid}` }, aspect: 'mode', state: 'off',
      origin: 'stated', owner_words: 'the gizmo is off', evidence: [],
    });
    assert.equal(written.ok, true, JSON.stringify(written));
    assert.equal((await promoteStated(written.id)).ok, true);

    let due = Date.parse(listFacts().find((f) => f.id === written.id).review_at);
    let ended = null;
    let sawContradiction = false;
    for (let i = 0; i < 30; i += 1) {
      const swept = await runFactLifecycle({ now: due });
      const live = listFacts().find((f) => f.id === written.id);
      if (!live) { ended = swept; break; }
      if (live.lifecycle === 'contradicted') sawContradiction = true;
      due = Date.parse(live.review_at);
    }

    assert.equal(sawContradiction, true, 'the disagreement is recorded, never silently overwritten');
    assert.ok(ended, 'the contradicted fact must still end at the cap');
    assert.equal(ended.expired >= 1, true, JSON.stringify(ended));
    assert.equal(ended.capped >= 1, true);
    assert.equal(listFacts().some((f) => f.id === written.id), false);
    assert.equal(listFacts({ includeHistory: true }).find((f) => f.id === written.id).lifecycle, 'expired');
  });

  it('the MEMDA_RUNNING_FACTS flag gates setFact and the lifecycle job (default ON)', async () => {
    const saved = process.env.MEMDA_RUNNING_FACTS;
    try {
      process.env.MEMDA_RUNNING_FACTS = '0';
      assert.equal(facts._enabled(), false);
      const refused = await setFact(ctx(), reported(gx()));
      assert.equal(refused.ok, false);
      assert.equal(refused.code, 'running_facts_disabled');

      const { registerMemoryJobs } = require('../memory/memory-jobs');
      const offline = [];
      registerMemoryJobs({
        scheduler: { register: (d) => offline.push(d.name) },
        runIfHome: (n, fn) => fn(),
        config: {},
        telemetry: { track() {}, trackError() {} },
        brain: {},
        env: { MEMDA_RUNNING_FACTS: '0' },
      });
      assert.equal(offline.includes('running-facts'), false, 'MEMDA_RUNNING_FACTS=0 registers no job');

      delete process.env.MEMDA_RUNNING_FACTS;
      assert.equal(facts._enabled(), true, 'unset (and anything but 0) is ON');
      const online = [];
      registerMemoryJobs({
        scheduler: { register: (d) => online.push(d.name) },
        runIfHome: (n, fn) => fn(),
        config: {},
        telemetry: { track() {}, trackError() {} },
        brain: {},
      });
      assert.ok(online.includes('running-facts'), 'unset registers the lifecycle job');
    } finally {
      if (saved === undefined) delete process.env.MEMDA_RUNNING_FACTS;
      else process.env.MEMDA_RUNNING_FACTS = saved;
    }
  });

  // ──────────────────────────────────────────────────────────────────────────────────────
  // The knowledge ROW's own `status` is the row's source of truth. A generic writer can retract a
  // running-fact row by status alone and leave the fact metadata's lifecycle behind; `listFacts` must
  // read the row status, or the stranded row is delivered by `situationFor` forever (the lifecycle
  // sweep skips any non-active row). No fact id, install or machine is named — the write below is the
  // generic `brain.updateKnowledgeStatus` any stale-fact retractor uses.
  const factRowOf = (id) => db.prepare('SELECT status, metadata_json FROM knowledge WHERE id = ?').get(id);
  // The generic status-only retraction a stale-fact writer performs — the same effect as the statement
  // `brain.updateKnowledgeStatus(id, 'retracted')` runs (`brain.js:3655`): write `status`, leave
  // `metadata_json` (and, for a non-'active' status, `valid_to`) exactly as they were.
  const retractRow = (id) => db.prepare('UPDATE knowledge SET status = ? WHERE id = ?').run('retracted', id);

  it('a knowledge row whose status is retracted is history, never a live fact', async () => {
    const written = await setFact(ctx(), reported(gx()));
    assert.equal(written.ok, true, JSON.stringify(written));
    assert.ok(listFacts().some((f) => f.id === written.id), 'precondition: the fact is live');

    // A status-only retraction — exactly what a generic stale-fact writer does.
    retractRow(written.id);

    const row = factRowOf(written.id);
    assert.equal(row.status, 'retracted');
    assert.equal(JSON.parse(row.metadata_json).agent_memory.fact.lifecycle, 'active',
      'the divergence under test: the row status says retracted, the fact metadata still says active');
    assert.equal(listFacts().some((f) => f.id === written.id), false,
      'a retracted row is not a live fact, whatever the fact metadata lifecycle says');
    assert.equal(listFacts({ includeHistory: true }).some((f) => f.id === written.id), true,
      'it is still reachable as history');
  });

  it('the reflect stale-fact retractor reaches a running-fact row and strands it (reproduced)', async () => {
    // Every running-fact row is stamped `valid_to = review_at`, so a fact whose review window has
    // passed matches `detectStaleFacts`' own predicate (`status = 'active' AND valid_to < now`), the
    // query the reflect loop runs.
    const past = Date.now() - 100 * HOUR;
    const written = await setFact({ callerSessionId: 'sess-stale-writer', now: past }, reported(gx()));
    assert.equal(written.ok, true, JSON.stringify(written));

    const { detectStaleFacts } = require('../extraction/contradiction');
    const stale = detectStaleFacts(20);
    assert.ok(stale.some((r) => r.id === written.id),
      'the reflect loop\'s stale-fact query selects a running-fact row whose review window passed');

    // Exactly what loops/reflect.js:114 does with such a row: a status-only retraction through the ONE
    // owner write door (`brainWrite('updateKnowledgeStatus', fact.id, 'retracted')`).
    retractRow(written.id);

    const row = factRowOf(written.id);
    assert.equal(row.status, 'retracted');
    assert.equal(JSON.parse(row.metadata_json).agent_memory.fact.lifecycle, 'active',
      'the writer leaves the fact metadata active — this is the divergence, reproduced from the writer');
    // The sweep skips a non-active row, so nothing later repairs the metadata; the read-path invariant
    // is what keeps the stranded row out of every delivery.
    const swept = await runFactLifecycle({ now: Date.now() });
    assert.equal(typeof swept.reviewed, 'number', 'the sweep still runs');
    assert.equal(listFacts().some((f) => f.id === written.id), false,
      'the invariant: a retracted row is never a live fact, whatever the lifecycle says');
  });

  // ── A fact the sweep let run two whole intervals
  // past its review is not current. A delivery ledger showed a running fact still being delivered
  // long after its own review_at. `situationFor` must skip an active fact
  // whose review the 10-minute sweep never acted on (the grace is 2 × the interval). A fact reviewed
  // within one interval stays delivered, so there is no flapping between a review and its sweep.
  // Generic: the fixture `gadget`/`mode` kind carries the rule, no machine kind is named.
  const FOCUS_TOUCH = (sessionId, name) => touchFocus(sessionId, { kind: 'gadget', id: name }, BASE);

  it('situationFor skips an active fact overdue past two sweep intervals', async () => {
    const name = gx();
    // Reported review is +24 h, so writing 26 h before BASE leaves review_at exactly 2 h before BASE.
    const written = await setFact({ callerSessionId: 'sess-overdue', now: BASE - 26 * HOUR }, reported(name));
    assert.equal(written.ok, true, JSON.stringify(written));

    const view = listFacts({ now: BASE }).find((f) => f.id === written.id);
    assert.ok(view, 'precondition: the fact is live');
    assert.equal(view.lifecycle, 'active');
    assert.equal(Date.parse(view.review_at), BASE - 2 * HOUR, 'precondition: review_at is 2 h before now');

    FOCUS_TOUCH('sess-overdue-read', name);
    const skipsBefore = facts.overdueSkips();
    const situation = await situationFor({ callerSessionId: 'sess-overdue-read', now: BASE, prompt: '' });
    assert.equal(
      situation.facts.some((f) => f.id === written.id),
      false,
      'a fact two sweep intervals past review is not current and is not delivered',
    );
    // The skip is countable, so a stuck sweep is visible.
    const skipsAfter = facts.overdueSkips();
    assert.equal(skipsAfter.count, skipsBefore.count + 1, 'the suppressed delivery is counted');
    assert.ok(skipsAfter.ids.includes(written.id), 'the skipped fact id is recorded for the warning');
  });

  it('a fact reviewed inside one sweep period is still delivered (no flapping)', async () => {
    const name = gx();
    // review_at = BASE − 5 min, inside the 2 × 10 min grace.
    const written = await setFact({ callerSessionId: 'sess-inside', now: BASE - 24 * HOUR - 5 * 60 * 1000 }, reported(name));
    assert.equal(written.ok, true, JSON.stringify(written));
    assert.equal(
      Date.parse(listFacts({ now: BASE }).find((f) => f.id === written.id).review_at),
      BASE - 5 * 60 * 1000,
    );

    FOCUS_TOUCH('sess-inside-read', name);
    const situation = await situationFor({ callerSessionId: 'sess-inside-read', now: BASE, prompt: '' });
    assert.ok(
      situation.facts.some((f) => f.id === written.id),
      'a fact just past review, within the grace, is still delivered',
    );
  });

  it('a fact whose review is in the future is delivered', async () => {
    const name = gx();
    const written = await setFact({ callerSessionId: 'sess-future', now: BASE - HOUR }, reported(name));
    assert.equal(written.ok, true, JSON.stringify(written));
    assert.equal(
      Date.parse(listFacts({ now: BASE }).find((f) => f.id === written.id).review_at),
      BASE + 23 * HOUR,
    );

    FOCUS_TOUCH('sess-future-read', name);
    const situation = await situationFor({ callerSessionId: 'sess-future-read', now: BASE, prompt: '' });
    assert.ok(
      situation.facts.some((f) => f.id === written.id),
      'a fact not yet due for review is delivered',
    );
  });

  it('listFacts({ now }) still returns an overdue fact — its contract is unchanged', async () => {
    const name = gx();
    const written = await setFact({ callerSessionId: 'sess-listed', now: BASE - 26 * HOUR }, reported(name));
    assert.equal(written.ok, true, JSON.stringify(written));
    // listFacts keeps returning the row past review (`the caller sees the window`); only
    // `situationFor` applies the overdue-skip.
    assert.ok(
      listFacts({ now: BASE }).some((f) => f.id === written.id),
      'listFacts still hands the caller the window',
    );
  });

  it('after the sweep extends the fact, it is delivered again', async () => {
    const name = gx();
    registerFactAdapter({ kind: 'gadget', aspect: 'mode', observe: async () => ({ state: 'off', source: 'fixture' }) });
    const written = await setFact({ callerSessionId: 'sess-extend-sweep', now: BASE - 26 * HOUR }, reported(name, { state: 'off' }));
    assert.equal(written.ok, true, JSON.stringify(written));
    const sessionId = 'sess-extend-sweep-read';
    FOCUS_TOUCH(sessionId, name);

    const before = await situationFor({ callerSessionId: sessionId, now: BASE, prompt: '' });
    assert.equal(before.facts.some((f) => f.id === written.id), false, 'precondition: overdue, not delivered');

    // The sweep sees the agreeing adapter and moves review_at one period on (to BASE + 22 h).
    const swept = await runFactLifecycle({ now: BASE });
    assert.equal(swept.extended >= 1, true, JSON.stringify(swept));
    assert.ok(
      Date.parse(listFacts({ now: BASE }).find((f) => f.id === written.id).review_at) > BASE,
      'precondition: the sweep moved review_at into the future',
    );

    const after = await situationFor({ callerSessionId: sessionId, now: BASE, prompt: '' });
    assert.ok(
      after.facts.some((f) => f.id === written.id),
      'a fact the sweep just re-reviewed is delivered again',
    );
  });

  // ── `checkSubject` must apply the SAME overdue grace `situationFor`
  // does. The hub seam (`memory/hub-bridge-client.js#_checkMachineSubject`) blocks a call on a stated
  // blocking fact; without this, a call is refused on a state the sweep never verified. Written at
  // `BASE − 26 h` with an explicit end, so `review_at` is exactly 2 h before `BASE` for both cases;
  // the only difference is the end.
  const statedBlockingFact = async (name, reviewAt, callerSessionId) => {
    const written = await setFact({ callerSessionId, now: BASE - 26 * HOUR }, {
      subject: { kind: 'gadget', name }, aspect: 'mode', state: 'off',
      origin: 'stated', owner_words: 'the gadget is off', evidence: [],
      expected_until: new Date(reviewAt).toISOString(),
    });
    assert.equal(written.ok, true, JSON.stringify(written));
    assert.equal((await promoteStated(written.id)).lifecycle, 'active');
    return written;
  };

  it('checkSubject does not block on a stated blocking fact overdue past the grace', async () => {
    const name = gx();
    const written = await statedBlockingFact(name, BASE - 2 * HOUR, 'sess-cs-overdue');
    assert.equal(
      Date.parse(listFacts({ now: BASE }).find((f) => f.id === written.id).review_at),
      BASE - 2 * HOUR,
      'precondition: review_at is 2 h before now, no sweep run',
    );
    const chk = await checkSubject({ kind: 'gadget', name, aspect: 'mode', now: BASE });
    assert.equal(chk.blocking, false, 'an unverified (overdue) state must not block a call');
    assert.ok(chk.fact, 'the fact is still attached for the caller to see');
    assert.equal(chk.reason, 'overdue_review', 'the caller can see why it did not block');
  });

  it('checkSubject still blocks on a stated fact inside the grace', async () => {
    const name = gx();
    const written = await statedBlockingFact(name, BASE - 5 * 60 * 1000, 'sess-cs-inside');
    assert.equal(
      Date.parse(listFacts({ now: BASE }).find((f) => f.id === written.id).review_at),
      BASE - 5 * 60 * 1000,
      'precondition: review_at is 5 min before now',
    );
    const chk = await checkSubject({ kind: 'gadget', name, aspect: 'mode', now: BASE });
    assert.equal(chk.blocking, true, 'a fact just past review, within the grace, still blocks');
  });
});
