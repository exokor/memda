'use strict';

// The SCENARIO MATRIX.
//
// One table, one row per subject kind, run through the SAME steps: set (reported and stated) →
// proof → checkSubject.blocking matches the aspect's blockingStates → delivery to a touching session
// and not to a non-touching one (a pool row reaches all) → expiry. "A new row is one more line in the
// table": nothing below branches on a kind or an aspect name, and the core is not special-cased
// for any of them.
//
// The resolvers here are FAKES — one per kind, accepting any name with the row's prefix — because a
// real resolver reads a live source (CTM, git) that the hermetic runner deliberately cannot reach. The
// rows' aspect shapes mirror the spec: states, blocking states, the window rule and the delivery
// class.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const facts = require('../brain/running-facts');
const briefing = require('../context/agent-memory-briefing');
const hub = require('../memory/hub-bridge-client');
const agentMemoryTools = require('../lib/agent-memory-tools');
const agentMemoryRecall = require('../brain/agent-memory-recall');
// The shared label policy's id predicate, so an owner-facing clause is asserted to
// carry a name and never an id.
const { looksLikeMachineId } = require('@memda/shared/machine-owner-label');
const { cloneDb } = require('./helpers/temp-brain-db');

const {
  registerFactSubject, setFact, listFacts, checkSubject, situationFor, touchFocus,
  promoteStated, runFactLifecycle,
} = facts;

const HOUR = 3600 * 1000;
const BASE = Date.parse('2026-11-20T12:00:00.000Z');
const END_ISO = new Date(BASE + 5 * 24 * HOUR).toISOString();
const GUIDANCE = 'hold the line until this window closes';
const SITUATION_LIMIT = facts.SITUATION_LIMIT; // 5
const SITUATION_BUDGET = facts.SITUATION_BUDGET; // 700
const BRIEF_BUDGET = 1800;

// ── the row table ───────────────────────────────────────────────────────────────────────────────
// `quiet` is a state outside blockingStates; `noisy` is one inside it (null when the aspect never
// blocks). `poolId` marks a subject whose own role lifts it to pool delivery (the scope row's `pool`).
const ROWS = [
  {
    kind: 'machine', prefix: 'box-', aspect: 'availability',
    states: ['up', 'degraded', 'down', 'unknown'], blockingStates: ['down'],
    requiresEnd: false, delivery: 'focus', pool: false, quiet: 'up', noisy: 'down',
  },
  {
    kind: 'route', prefix: 'route-', aspect: 'availability',
    states: ['up', 'throttled', 'down', 'unknown'], blockingStates: ['down'],
    requiresEnd: false, delivery: 'focus', pool: false, quiet: 'up', noisy: 'down',
  },
  {
    kind: 'repository', prefix: 'repo-', aspect: 'change_window',
    states: ['open', 'frozen', 'unknown'], blockingStates: ['frozen'],
    requiresEnd: true, delivery: 'focus', pool: false, quiet: 'open', noisy: 'frozen',
  },
  {
    kind: 'branch', prefix: 'branch-', aspect: 'change_window',
    states: ['open', 'frozen', 'unknown'], blockingStates: ['frozen'],
    requiresEnd: true, delivery: 'focus', pool: false, quiet: 'open', noisy: 'frozen',
  },
  {
    kind: 'service', prefix: 'svc-', aspect: 'availability',
    states: ['up', 'degraded', 'maintenance', 'down', 'unknown'], blockingStates: ['maintenance', 'down'],
    requiresEnd: false, delivery: 'focus', pool: false, quiet: 'up', noisy: 'maintenance',
  },
  {
    kind: 'owner', prefix: 'owner-', aspect: 'availability',
    states: ['available', 'limited', 'away', 'unknown'], blockingStates: [],
    requiresEnd: ['limited', 'away'], delivery: 'pool', pool: true, quiet: 'available', noisy: null,
    endState: 'away',
  },
  {
    kind: 'scope', prefix: 'scope-', aspect: 'directive',
    states: ['in_force', 'unknown'], blockingStates: [],
    requiresEnd: true, directive: true, delivery: 'focus', pool: false, quiet: 'in_force', noisy: null,
    endState: 'in_force', poolId: 'pool',
  },
];

function registerRows() {
  for (const row of ROWS) {
    const accepts = row.poolId ? [row.poolId] : [];
    registerFactSubject({
      kind: row.kind,
      resolve: async (name) => {
        if (typeof name !== 'string') return null;
        if (accepts.includes(name) || name.startsWith(row.prefix)) {
          return { id: name, display: name, aliases: [] };
        }
        return null;
      },
      names: async () => [{ id: `${row.prefix}named`, display: `${row.prefix}named`, aliases: [] }],
      touch: async () => [],
      poolRole: row.poolId ? async (id) => id === row.poolId : undefined,
      aspects: {
        [row.aspect]: {
          states: row.states,
          blockingStates: row.blockingStates,
          requiresEnd: row.requiresEnd,
          delivery: row.delivery,
          ...(row.directive ? { directive: true } : {}),
        },
      },
    });
  }
}

/** The setFact input for one row: `reported` by default, with the window end and guidance the row's
 *  aspect requires (an end-requiring state, or any state of a directive aspect). */
function argsFor(row, name, state, extra = {}) {
  const input = {
    subject: { kind: row.kind, name },
    aspect: row.aspect,
    state,
    origin: 'reported',
    evidence: [{ kind: 'tool_result', ref: 'tool-1' }],
    ...extra,
  };
  const needsEnd = row.requiresEnd === true
    || (Array.isArray(row.requiresEnd) && row.requiresEnd.includes(state))
    || (row.directive === true && extra.expected_until === undefined);
  if (needsEnd && input.expected_until === undefined) input.expected_until = END_ISO;
  if (row.directive && input.guidance === undefined) input.guidance = GUIDANCE;
  return input;
}

let tmpDir = null;
let db = null;
process.once('exit', () => {
  if (tmpDir) {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* expected: a temp fixture dir */ }
  }
});

describe('scenario matrix (rows through one pipeline)', () => {
  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-running-facts-scenarios-'));
    db = cloneDb(tmpDir);
    facts._resetFactRegistryForTest();
    registerRows();
  });

  after(() => {
    try { if (db) db.close(); } catch { /* expected: the fixture handle may already be closed */ }
    facts._resetFactRegistryForTest();
  });

  for (const row of ROWS) {
    it(`${row.kind}: set, refusals, blocking, delivery and expiry`, async () => {
      const session = (tag) => ({ callerSessionId: `sess-${row.kind}-${tag}`, now: BASE });

      // 1. A reported fact is active at once.
      const reported = await setFact(session('r'), argsFor(row, `${row.prefix}r`, row.quiet));
      assert.equal(reported.ok, true, JSON.stringify(reported));
      assert.equal(reported.lifecycle, 'active');
      assert.equal(reported.noop, false);

      // 2. A stated fact waits for proof, then promotes.
      if (row.noisy) {
        const stated = await setFact(session('s'), argsFor(row, `${row.prefix}s`, row.noisy, {
          origin: 'stated', owner_words: `the ${row.kind} is ${row.noisy}`, evidence: [],
        }));
        assert.equal(stated.ok, true, JSON.stringify(stated));
        assert.equal(stated.lifecycle, 'pending_proof');
        // Pending proof is not blocking yet.
        assert.equal((await checkSubject({ kind: row.kind, name: `${row.prefix}s`, aspect: row.aspect, now: BASE })).blocking, false);
        assert.equal((await promoteStated(stated.id)).lifecycle, 'active');
        // The blocking state of this aspect is exactly what blocks (stated + active).
        const blocking = await checkSubject({ kind: row.kind, name: `${row.prefix}s`, aspect: row.aspect, now: BASE });
        assert.equal(blocking.blocking, true, `${row.kind}/${row.noisy} must block`);
        assert.equal(blocking.fact.state, row.noisy);
        // A non-blocking state of the same aspect never blocks, even stated.
        const quietStated = await setFact(session('q'), argsFor(row, `${row.prefix}q`, row.quiet, {
          origin: 'stated', owner_words: `the ${row.kind} is ${row.quiet}`, evidence: [],
        }));
        await promoteStated(quietStated.id);
        assert.equal((await checkSubject({ kind: row.kind, name: `${row.prefix}q`, aspect: row.aspect, now: BASE })).blocking, false);
      } else {
        // The aspect never blocks: reported and stated both stay non-blocking.
        assert.equal((await checkSubject({ kind: row.kind, name: `${row.prefix}r`, aspect: row.aspect, now: BASE })).blocking, false);
      }

      // 3. Refusals, each with its own code.
      const bad = `${row.prefix}x`;
      assert.equal((await setFact(session('r'), argsFor(row, 'definitely-not-a-subject-xyz', row.quiet))).code, 'subject_unknown');
      assert.equal((await setFact(session('r'), { ...argsFor(row, bad, row.quiet), aspect: 'nope' })).code, 'aspect_unknown');
      assert.equal((await setFact(session('r'), argsFor(row, bad, 'sideways'))).code, 'state_invalid');
      assert.equal((await setFact(session('r'), argsFor(row, bad, row.quiet, { evidence: [] }))).code, 'evidence_required');
      assert.equal((await setFact(session('r'), argsFor(row, bad, row.quiet, { origin: 'stated' }))).code, 'owner_words_required');
      // The window end this aspect demands, omitted (only an end-requiring aspect refuses).
      const endState = row.endState || row.quiet;
      const noEnd = { ...argsFor(row, bad, endState) };
      delete noEnd.expected_until;
      const endNeeded = row.directive === true || row.requiresEnd === true
        || (Array.isArray(row.requiresEnd) && row.requiresEnd.includes(endState));
      if (endNeeded) {
        assert.equal(
          (await setFact(session('r'), noEnd)).code,
          row.directive ? 'directive_needs_end' : 'expected_until_required',
          `${row.kind} must demand an end`,
        );
      } else {
        assert.equal((await setFact(session('r'), noEnd)).ok, true, `${row.kind} needs no end`);
      }

      // 4. Delivery: only a touching session — or every session, for a pool row.
      const deliveryName = row.poolId || `${row.prefix}d`;
      const delivery = await setFact(session('d'), argsFor(row, deliveryName, row.quiet));
      assert.equal(delivery.ok, true, JSON.stringify(delivery));

      const untouched = await situationFor({ callerSessionId: `sess-${row.kind}-none`, now: BASE, prompt: 'nothing to see here' });
      const reachesAll = row.pool === true || Boolean(row.poolId);
      assert.equal(
        untouched.facts.some((f) => f.subject.kind === row.kind && f.subject.id === deliveryName),
        reachesAll,
        row.pool === true ? `${row.kind} is a pool row and reaches every session`
          : `${row.kind} reaches a session only by touch`,
      );

      touchFocus(`sess-${row.kind}-touch`, { kind: row.kind, id: deliveryName }, BASE);
      const touched = await situationFor({ callerSessionId: `sess-${row.kind}-touch`, now: BASE, prompt: 'nothing to see here' });
      assert.ok(touched.facts.some((f) => f.subject.kind === row.kind && f.subject.id === deliveryName));
      assert.ok(touched.focus.some((f) => f.kind === row.kind && f.id === deliveryName));

      // 5. Expiry: a fact written 100 h ago whose review window has already passed, with no adapter
      // registered. An end-requiring aspect gets an end just ahead of the sweep's `now`.
      const stale = await setFact({ callerSessionId: `sess-${row.kind}-exp`, now: BASE - 100 * HOUR },
        argsFor(row, `${row.prefix}e`, row.quiet, { expected_until: new Date(BASE - HOUR).toISOString() }));
      assert.equal(stale.ok, true, JSON.stringify(stale));
      const swept = await runFactLifecycle({ now: BASE });
      assert.equal(swept.expired >= 1, true, `${row.kind} must expire with no adapter`);
      assert.equal(listFacts().some((f) => f.id === stale.id), false, 'an expired row is not listed by default');
      assert.equal(listFacts({ includeHistory: true }).find((f) => f.id === stale.id).lifecycle, 'expired');
    });
  }
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// The DELIVERY proof —
// A session is briefed with its OWN running facts (the subjects its tool calls touched,
// the branch/repository/programs/model route it holds, and every pool-class fact) even when the prompt
// never names them, rendered as the generic "Current situation" group.
//
// Every id, path and session in this block is made up (box-a, repo-x, route-r, sess-*); nothing reads
// a name or an id specific to one install. The store is the Map-backed test double
// (`_setFactStoreForTest`) and every subject kind here is a FAKE resolver, so the block runs with no
// brain, no CTM and no network — and it never statically reaches brain.js (the graph ratchets stay put).
// (Folded from the former running-facts-delivery.test.js to hold the test-file-count ceiling.)

// ── the Map-backed store double (no brain.js, no SQLite) ─────────────────────────────────────────
// The store contract running-facts.js calls: listFactRows / getFactRow / insertFactRow / patchFactRow
// (+ `_am`). Rows are the same shape the real `knowledge` rows expose to `_amOf`: an id, a status and
// a `metadata_json` carrying `{ agent_memory: <am> }`.
function makeStore() {
  const rows = new Map();
  let seq = 0;
  const amOf = (row) => {
    if (!row || typeof row.metadata_json !== 'string' || !row.metadata_json) return null;
    try {
      const meta = JSON.parse(row.metadata_json);
      return meta && meta.agent_memory ? meta.agent_memory : null;
    } catch {
      return null;
    }
  };
  return {
    _am: amOf,
    listFactRows: () => [...rows.values()],
    getFactRow: (id) => rows.get(String(id)) || null,
    async insertFactRow({ since, reviewAt, am }) {
      seq += 1;
      const id = `fact-${seq}`;
      rows.set(id, {
        id,
        status: 'active',
        valid_from: since,
        valid_to: reviewAt,
        metadata_json: JSON.stringify({ agent_memory: am }),
      });
      return { id };
    },
    async patchFactRow(id, { am, status, validTo } = {}) {
      const row = rows.get(String(id));
      if (!row) return;
      if (am !== undefined) row.metadata_json = JSON.stringify({ agent_memory: am });
      if (status !== undefined) row.status = status;
      if (validTo !== undefined) row.valid_to = validTo;
    },
  };
}

// ── the fake subject kinds ───────────────────────────────────────────────────────────────────────
// One name -> id resolver per kind, all pure. `machine` resolves the tool argument the hub seam names;
// `branch`/`route`/`owner`/`scope` resolve by their own id so a test can name them directly.
let deliverySeq = 0;
const uid = (prefix) => `${prefix}-${++deliverySeq}`;

function registerKinds() {
  const one = (id, display) => async (name) => (typeof name === 'string' && name === id
    ? { id, display: display || id } : null);
  registerFactSubject({
    kind: 'machine',
    resolve: async (name) => (typeof name === 'string' && name
      ? { id: name, display: name } : null),
    names: async () => [],
    touch: async () => [],
    aspects: {
      availability: { states: ['up', 'degraded', 'down', 'unknown'], blockingStates: ['down'], delivery: 'focus' },
      // Three more focus aspects so the load case can hold 200 DISTINCT active rows over 50
      // subjects (4 aspects x 50 subjects) rather than repeatedly superseding one key.
      mode: { states: ['fast', 'slow', 'unknown'], blockingStates: [], delivery: 'focus' },
      power: { states: ['grid', 'battery', 'unknown'], blockingStates: [], delivery: 'focus' },
      health: { states: ['ok', 'degraded', 'unknown'], blockingStates: [], delivery: 'focus' },
    },
  });
  registerFactSubject({
    kind: 'branch',
    resolve: async (name) => (typeof name === 'string' && name.includes('#')
      ? { id: name, display: name } : null),
    names: async () => [],
    // touch: the branch the SESSION holds (repository id + branch name), never the prompt.
    touch: async (ctx) => {
      const repo = ctx && ctx.repositoryId;
      const branch = ctx && ctx.branch;
      return repo && branch ? [`${repo}#${branch}`] : [];
    },
    aspects: {
      change_window: { states: ['open', 'frozen', 'unknown'], blockingStates: ['frozen'], requiresEnd: true, delivery: 'focus' },
    },
  });
  registerFactSubject({
    kind: 'route',
    resolve: async (name) => (typeof name === 'string' && name ? { id: name, display: name } : null),
    names: async () => [],
    touch: async (ctx) => {
      const route = ctx && ctx.modelRoute;
      return route ? [route] : [];
    },
    aspects: {
      availability: { states: ['up', 'throttled', 'down', 'unknown'], blockingStates: [], delivery: 'focus' },
    },
  });
  registerFactSubject({
    kind: 'owner',
    resolve: one('owner'),
    names: async () => [],
    touch: async () => [],
    aspects: {
      availability: {
        states: ['available', 'limited', 'away', 'unknown'], blockingStates: [],
        requiresEnd: ['limited', 'away'], delivery: 'pool',
      },
    },
  });
  registerFactSubject({
    kind: 'widget',
    resolve: async (name) => (name === 'widget-a' || name === 'Widget'
      ? { id: 'widget-a', display: 'Widget', aliases: ['wid-a'] } : null),
    names: async () => [{ id: 'widget-a', display: 'Widget', aliases: ['wid-a'] }],
    touch: async () => [],
    aspects: { mode: { states: ['on', 'off', 'unknown'], blockingStates: ['off'], delivery: 'focus' } },
  });
}

// A reported fact is `active` immediately (its own evidence), so a delivery test needs no stated-proof
// promotion. `reportedFact(subject, extra)` keeps every write short. `extra.now` overrides the WRITE
// clock: a case whose session focus record is stamped at the WALL CLOCK (that record lives only 6 h, so
// the case must READ at the wall clock, never the fixture epoch) has to WRITE at that same wall clock —
// otherwise review_at (`now + 24 h`) falls past the overdue grace and the fact is not delivered.
function reportedFact(kind, name, aspect, state, extra = {}) {
  const { now = BASE, ...fact } = extra;
  return setFact({ callerSessionId: 'sess-writer', now }, {
    subject: { kind, name },
    aspect,
    state,
    origin: 'reported',
    evidence: [{ kind: 'tool_result', ref: 'tool-1' }],
    ...fact,
  });
}

// Render one session's own situation the way the recall path does: `situationFor` -> the generic
// "Current situation" group. Returns `{ facts, text, includedIds }`.
async function deliver(sessionCtx) {
  const situation = await situationFor(sessionCtx);
  const brief = briefing.format({ notes: [], budget: BRIEF_BUDGET, situation });
  return { facts: situation.facts, text: brief.text, includedIds: brief.included_ids };
}

describe('delivery', () => {
  before(() => {
    facts._resetFactRegistryForTest();
    facts._setFactStoreForTest(makeStore());
    registerKinds();
  });

  after(() => {
    facts._setFactStoreForTest(null);
    facts._resetFactRegistryForTest();
  });

  beforeEach(() => {
    facts._resetFactRegistryForTest();
    facts._setFactStoreForTest(makeStore());
    registerKinds();
  });

  it('runHubTool records the MACHINE it works on, and the next briefing carries it', async () => {
    const machine = uid('box'); // e.g. box-1
    // The seam records the focus at the WALL CLOCK (`Date.now()`) and a focus record lives 6 h — so this
    // case reads the situation at the real now, not the fixture epoch, and must WRITE at it too.
    const now = Date.now();
    const written = await reportedFact('machine', machine, 'availability', 'down', { guidance: 'do not wait', now });
    assert.equal(written.ok, true, JSON.stringify(written));

    const touched = `sess-${uid('m')}`;
    const untouched = `sess-${uid('n')}`;
    // Stub the bridge transport so the seam under test runs with no network; the touch happens BEFORE it.
    // The store is INJECTED through `options.facts` — the same channel later callers reuse.
    const original = hub.callHubBridge;
    hub.callHubBridge = async () => ({ ok: true, body: { ran: true } });
    try {
      // The machine carries a BLOCKING fact (`down`), so the seam's early answer would
      // refuse this call — `force: true` is the caller's "try anyway" and keeps this case about the
      // TOUCH (the refusal path itself is exercised below). The touch is recorded either way: it
      // happens before the early answer.
      await hub.runHubTool('hub_exec', { machine, command: 'uptime', force: true }, touched, { facts });
    } finally {
      hub.callHubBridge = original;
    }

    // The prompt NEVER names the machine — the fact arrives by SUBJECT FOCUS alone.
    const hit = await deliver({ callerSessionId: touched, now, prompt: 'what should I do next' });
    assert.equal(hit.text.includes(briefing.SITUATION_HEADER), true, hit.text);
    assert.equal(hit.text.includes(machine), true, 'the touched machine is briefed');
    assert.equal(hit.includedIds.includes(written.id), true, 'the fact id joins included_ids');
    assert.ok(briefing.situationLine(hit.facts.find((f) => f.id === written.id)));
    assert.match(hit.text, /DOWN/, 'the state is rendered generically');

    const miss = await deliver({ callerSessionId: untouched, now, prompt: 'what should I do next' });
    assert.equal(miss.text.includes(machine), false, 'a non-touching session is not briefed');
  });

  it('an UNRESOLVABLE machine name records nothing (never a fabricated focus)', async () => {
    const session = `sess-${uid('u')}`;
    const original = hub.callHubBridge;
    hub.callHubBridge = async () => ({ ok: true, body: {} });
    try {
      // `''` is the "no machine named" case the seam must ignore.
      await hub.runHubTool('hub_exec', { machine: '', command: 'uptime' }, session, { facts });
    } finally {
      hub.callHubBridge = original;
    }
    const out = await situationFor({ callerSessionId: session, now: BASE, prompt: 'anything' });
    assert.equal(out.focus.some((f) => f.kind === 'machine'), false);
    assert.equal(out.facts.length, 0);
  });

  it('the session BRANCH delivers its frozen fact without the prompt naming it', async () => {
    const repo = uid('repo');
    const branch = uid('feat');
    const branchId = `${repo}#${branch}`;
    const frozen = await reportedFact('branch', branchId, 'change_window', 'frozen', {
      guidance: 'land only fixes', expected_until: BASE + 72 * HOUR,
    });
    assert.equal(frozen.ok, true, JSON.stringify(frozen));

    const onBranch = await deliver({
      callerSessionId: `sess-${uid('b')}`, repositoryId: repo, branch, now: BASE, prompt: 'continue the work',
    });
    assert.equal(onBranch.text.includes(branchId), true, onBranch.text);
    assert.equal(onBranch.includedIds.includes(frozen.id), true);

    const elsewhere = await deliver({
      callerSessionId: `sess-${uid('b')}`, repositoryId: repo, branch: 'other', now: BASE, prompt: 'continue the work',
    });
    assert.equal(elsewhere.text.includes(branchId), false, 'a different branch is not briefed');
  });

  it('the session MODEL ROUTE delivers its throttled fact without the prompt naming it', async () => {
    const route = uid('route');
    const throttled = await reportedFact('route', route, 'availability', 'throttled');
    assert.equal(throttled.ok, true, JSON.stringify(throttled));

    const onRoute = await deliver({
      callerSessionId: `sess-${uid('r')}`, modelRoute: route, now: BASE, prompt: 'keep going',
    });
    assert.equal(onRoute.text.includes(route), true, onRoute.text);
    assert.equal(onRoute.includedIds.includes(throttled.id), true);

    const otherRoute = await deliver({
      callerSessionId: `sess-${uid('r')}`, modelRoute: uid('route'), now: BASE, prompt: 'keep going',
    });
    assert.equal(otherRoute.text.includes(route), false);
  });

  it('a POOL-class fact reaches a session with no touches', async () => {
    const away = await reportedFact('owner', 'owner', 'availability', 'away', {
      guidance: 'decide within your rules', expected_until: BASE + 48 * HOUR,
    });
    assert.equal(away.ok, true, JSON.stringify(away));

    const out = await deliver({ callerSessionId: `sess-${uid('p')}`, now: BASE, prompt: 'nothing relevant at all' });
    assert.equal(out.text.includes(briefing.SITUATION_HEADER), true, out.text);
    assert.equal(out.includedIds.includes(away.id), true, 'a pool fact needs no focus');
    assert.match(out.text, /AWAY/);
  });

  it('an unchanged fact keeps ONE id (no repeat); a new revision gets a NEW id', async () => {
    const machine = uid('box');
    const rev1 = await reportedFact('machine', machine, 'availability', 'down');
    assert.equal(rev1.ok, true, JSON.stringify(rev1));

    const ctx = { callerSessionId: `sess-${uid('d')}`, now: BASE, prompt: 'status please' };
    touchFocus(ctx.callerSessionId, { kind: 'machine', id: machine }, BASE);

    const first = await situationFor(ctx);
    assert.equal(first.facts.length, 1);
    assert.equal(first.facts[0].id, rev1.id, 'unchanged fact keeps its row id');

    // The recall path refuses an id it already delivered — the id is the join key, so the
    // SAME unchanged fact is not delivered twice.
    const excluded = new Set(first.facts.map((f) => f.id));
    const second = await situationFor(ctx);
    assert.equal(second.facts.filter((f) => !excluded.has(f.id)).length, 0, 'no repeat for an unchanged fact');

    // A NEW revision is a NEW row id, so the same exclusion window does not hide it.
    const rev2 = await reportedFact('machine', machine, 'availability', 'up');
    assert.equal(rev2.ok, true, JSON.stringify(rev2));
    assert.notEqual(rev2.id, rev1.id, 'a new revision is a new row');
    const third = await situationFor(ctx);
    const fresh = third.facts.filter((f) => !excluded.has(f.id));
    assert.equal(fresh.length, 1, 'the new revision is delivered again');
    assert.equal(fresh[0].id, rev2.id);
  });

  it('200 facts / 50 subjects / 20 sessions — the group stays <= 700 chars and <= 5 facts', async () => {
    // 200 facts across 50 subjects: 4 distinct ASPECTS per subject (50 x 4 = 200 active rows), plus
    // a pool fact, then 20 sessions all focus the same 50 subjects.
    const load = [
      ['availability', 'down'], ['mode', 'slow'], ['power', 'battery'], ['health', 'degraded'],
    ];
    for (let i = 0; i < 50; i += 1) {
      for (const [aspect, state] of load) {
        const w = await reportedFact('machine', `box-${i}`, aspect, state, {
          guidance: 'a fairly long guidance line so the renderer has real text to fit',
        });
        assert.equal(w.ok, true, JSON.stringify(w));
      }
    }
    await reportedFact('owner', 'owner', 'availability', 'away', {
      guidance: 'decide within your rules', expected_until: BASE + 48 * HOUR,
    });
    assert.equal(listFacts({ now: BASE }).length, 201, 'the load fixture really wrote 201 active rows');

    for (let s = 0; s < 20; s += 1) {
      const session = `sess-load-${s}`;
      for (let k = 0; k < 50; k += 1) touchFocus(session, { kind: 'machine', id: `box-${k}` }, BASE);
      const out = await deliver({ callerSessionId: session, now: BASE, prompt: 'load case' });
      assert.ok(out.facts.length <= SITUATION_LIMIT, `session ${s}: facts ${out.facts.length}`);
      const group = out.text.split('\n')
        .filter((line) => line.startsWith('- ') || line === briefing.SITUATION_HEADER);
      assert.ok(group.join('\n').length <= SITUATION_BUDGET, `session ${s}: group ${group.join('\n').length}`);
      assert.ok(out.text.length <= BRIEF_BUDGET, `session ${s}: briefing ${out.text.length}`);
    }
  });

  it('genericity: a kind the renderer has never seen renders through the SAME generic line', async () => {
    const session = `sess-${uid('w')}`;
    touchFocus(session, { kind: 'widget', id: 'widget-a' }, BASE);
    const w = await setFact({ callerSessionId: 'sess-writer', now: BASE }, {
      subject: { kind: 'widget', name: 'Widget' }, aspect: 'mode', state: 'off',
      origin: 'stated', owner_words: 'the widget is off',
    });
    assert.equal(w.ok, true, JSON.stringify(w));
    await promoteStated(w.id, { now: BASE });
    const promoted = listFacts({ now: BASE }).find((f) => f.subject.kind === 'widget');
    assert.ok(promoted);

    const out = await deliver({ callerSessionId: session, now: BASE, prompt: 'nothing of interest' });
    assert.equal(out.text.includes('Widget'), true, out.text);
    assert.match(out.text, /\(widget · mode\)/, 'the line names the DATA, not a scenario');
    assert.equal(out.includedIds.includes(w.id), true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// The delivered proof
// THROUGH `memda_memory_recall`. A session whose `hub_exec` call touched a machine is briefed with that
// machine's running fact even though the prompt is unrelated — and a second call that names the fact's
// id in `exclude_ids` does not get it again. The FACT store is the Map double (`_setFactStoreForTest`);
// the NOTE store is the real (empty) cloned brain and the outbound CTM scope read is faked, so nothing
// here reaches the live data dir, a port or the network.
describe('delivery end-to-end through executeRecall', () => {
  const E2E_SESSION = 'sess-e2e-1';
  let e2eDir = null;
  let e2eDb = null;

  const makeDeps = () => ({
    ctmContextClient: {
      agentMemoryScope: async () => ({
        ok: true, session_id: E2E_SESSION, provider_session_id: `${E2E_SESSION}-provider`,
        repository_id: 'repo-x', process_generation: 1, client: 'claude',
      }),
    },
    recall: {
      recallAgentMemory: async (a) => agentMemoryRecall.recallAgentMemory(a),
      readAgentMemory: (a) => agentMemoryRecall.readAgentMemory(a),
    },
    briefing,
    readthrough: null,
  });
  const recall = (a = {}) => agentMemoryTools.executeRecall(
    makeDeps(), { parent_agent_session_id: E2E_SESSION, ...a }, {},
  );

  before(() => {
    e2eDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-running-facts-e2e-'));
    e2eDb = cloneDb(e2eDir);
    facts._resetFactRegistryForTest();
    facts._setFactStoreForTest(makeStore());
    registerKinds();
  });

  after(() => {
    try { if (e2eDb) e2eDb.close(); } catch { /* expected: the fixture handle may already be closed */ }
    facts._setFactStoreForTest(null);
    facts._resetFactRegistryForTest();
  });

  it('a touched machine is briefed on an unrelated prompt; exclude_ids drops it next time', async () => {
    // `recall` reads at the wall clock, so the fact must be written at it too (the overdue grace).
    const written = await reportedFact('machine', 'box-a', 'availability', 'down', { guidance: 'do not wait', now: Date.now() });
    assert.equal(written.ok, true, JSON.stringify(written));

    // The session works on box-a through the INJECTED hub seam — the prompt never names it.
    const original = hub.callHubBridge;
    hub.callHubBridge = async () => ({ ok: true, body: { ran: true } });
    try {
      // `force: true` bypasses the early answer the blocking `down` fact would raise; this
      // case is about the delivered briefing, not the refusal.
      await hub.runHubTool('hub_exec', { machine: 'box-a', command: 'uptime', force: true }, E2E_SESSION, { facts });
    } finally {
      hub.callHubBridge = original;
    }

    const first = await recall({ query: 'please continue with the release notes' });
    assert.equal(first.status, 'ok', JSON.stringify(first));
    assert.equal(first.prompt_context.includes(briefing.SITUATION_HEADER), true, first.prompt_context);
    assert.equal(first.prompt_context.includes('box-a'), true, first.prompt_context);
    assert.equal(first.included_ids.includes(written.id), true, JSON.stringify(first.included_ids));

    // The id the caller already saw is excluded on the next prompt, so it is NOT delivered twice.
    const second = await recall({ query: 'please continue with the release notes', exclude_ids: [written.id] });
    assert.equal(second.prompt_context.includes('box-a'), false, second.prompt_context);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// The process that serves
// the MCP tools may never have run the memory job that registers the v1 subject kinds/adapters
// (memory/memory-jobs.js). These cases prove the seam that closes that gap: `memory/fact-tool`'s
// `factStore()` registers them once (idempotent) from an EMPTY registry, and the MCP dispatch is
// handed it (02-build-degraded.js, both the hub seam and the `memda_memory_recall` row) — so a
// recall in a FRESH process still resolves subjects and delivers a touched machine's fact. Every
// reset here undoes the two registration latches too, since `_resetFactRegistryForTest()` alone
// cannot re-arm a one-shot `registerFactSubjects()`.
describe('the v1 registrations reach a fresh process through factStore()', () => {
  const factSubjects = require('../memory/fact-subjects');
  const factAdapters = require('../memory/fact-adapters');
  const factTool = require('../memory/fact-tool');
  const SESSION = 'sess-fresh-1';
  let freshDir = null;
  let freshDb = null;

  const makeDeps = () => ({
    ctmContextClient: {
      agentMemoryScope: async () => ({
        ok: true, session_id: SESSION, provider_session_id: `${SESSION}-provider`,
        repository_id: 'repo-x', process_generation: 1, client: 'claude',
      }),
    },
    recall: {
      recallAgentMemory: async (a) => agentMemoryRecall.recallAgentMemory(a),
      readAgentMemory: (a) => agentMemoryRecall.readAgentMemory(a),
    },
    briefing,
    readthrough: null,
  });
  const recall = (a = {}) => agentMemoryTools.executeRecall(
    makeDeps(), { parent_agent_session_id: SESSION, ...a }, {},
  );

  // A truly fresh process state: no kind, no adapter and no latch left set.
  const freshProcess = () => {
    facts._resetFactRegistryForTest();
    factSubjects._resetForTest();
    factAdapters._resetForTest();
  };

  before(() => {
    freshDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-running-facts-fresh-'));
    freshDb = cloneDb(freshDir);
  });

  after(() => {
    try { if (freshDb) freshDb.close(); } catch { /* expected: the fixture handle may already be closed */ }
    facts._setFactStoreForTest(null);
    facts._resetFactRegistryForTest();
  });

  it('factStore() registers the v1 kinds from an EMPTY registry, and is idempotent', () => {
    freshProcess();
    assert.equal(facts.listFactSubjects().length, 0, 'a fresh registry carries no kind');
    const store = factTool.factStore();
    assert.equal(store, facts, 'factStore() returns the running-facts module');
    const kinds = facts.listFactSubjects().map((k) => k.kind);
    assert.ok(kinds.includes('machine'), JSON.stringify(kinds));
    const count = kinds.length;
    factTool.factStore(); // a second call registers nothing new and must not throw
    assert.equal(facts.listFactSubjects().length, count, 'the registration is idempotent');
  });

  it('from a FRESH registry, an injected hub touch is delivered by executeRecall', async () => {
    // Fresh registry; hermetic FAKE kinds, because the REAL machine resolver reads CTM, which is absent
    // in a hermetic run (only the registry is what this case proves — the touch + recall chain).
    facts._resetFactRegistryForTest();
    facts._setFactStoreForTest(makeStore());
    registerKinds();
    // `executeRecall` reads at the wall clock, so the fact must be written at it too (the overdue grace).
    const written = await reportedFact('machine', 'box-a', 'availability', 'down', { guidance: 'do not wait', now: Date.now() });
    assert.equal(written.ok, true, JSON.stringify(written));

    // The hub seam is handed EXACTLY what 02-build-degraded.js injects: memory/fact-tool#factStore().
    const original = hub.callHubBridge;
    hub.callHubBridge = async () => ({ ok: true, body: { ran: true } });
    try {
      // `force: true` — the `down` fact would otherwise raise the early answer, and this
      // case proves the registration/touch/delivery chain.
      await hub.runHubTool('hub_exec', { machine: 'box-a', command: 'uptime', force: true }, SESSION, { facts: factTool.factStore() });
    } finally {
      hub.callHubBridge = original;
    }

    const out = await recall({ query: 'please continue with the release notes' });
    assert.equal(out.status, 'ok', JSON.stringify(out));
    assert.equal(out.prompt_context.includes(briefing.SITUATION_HEADER), true, out.prompt_context);
    assert.equal(out.prompt_context.includes('box-a'), true, out.prompt_context);
    assert.equal(out.included_ids.includes(written.id), true, JSON.stringify(out.included_ids));
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// The CONSUMER seams —
// the `hub_*` early answer inside `runHubTool` and the hub clause in the Machine context block.
//
// Every store here is a tiny FAKE (`{ checkSubject, touchFocus }`) handed in through the same
// `options.facts` channel `02-build-degraded.js` injects, and every bridge is a stub: nothing below
// touches a brain, a port or the network, and no name is real (`box-a`, `sess-1`). The seam reads
// NOTHING but the answer — in particular no state name — which is what the source scan in
// running-facts-generic.test.js pins.
const BOX_FAST_MS = 200; // The budget for the early answer: it costs no network round-trip.

/** A store double: `{fact, observed, blocking}` from `spec`, plus every call it saw. */
function fakeFacts(spec = {}) {
  const calls = { checkSubject: 0, touchFocus: [], args: null };
  const store = {
    calls,
    async checkSubject(args) {
      calls.checkSubject += 1;
      calls.args = args;
      if (typeof spec.throw === 'string') throw new Error(spec.throw);
      const subject = (spec.fact && spec.fact.subject) || { kind: 'machine', id: args.name, display: args.name };
      return { fact: spec.fact || null, observed: spec.observed || null, blocking: spec.blocking === true, subject };
    },
    touchFocus(session, subject, at) {
      calls.touchFocus.push({ session, subject, at });
    },
  };
  return store;
}

/** Run `fn` with `hub.callHubBridge` stubbed, always restoring the real transport. */
async function withBridgeStub(stub, fn) {
  const original = hub.callHubBridge;
  hub.callHubBridge = stub;
  try {
    return await fn();
  } finally {
    hub.callHubBridge = original;
  }
}

const MACHINE_FACT = {
  id: 'fact-1',
  key: 'machine:box-a:availability',
  revision: 1,
  subject: { kind: 'machine', id: 'box-a', display: 'box-a' },
  aspect: 'availability',
  state: 'down',
  since: '2026-11-20T12:00:00.000Z',
  expected_until: '2026-11-28T12:00:00.000Z',
};

describe('consumers', () => {
  const contract = require('../mcp-protocol-contract');

  it('a blocking fact refuses the call BEFORE the bridge, under 200 ms, and still records the touch', async () => {
    const store = fakeFacts({ fact: MACHINE_FACT, blocking: true, observed: { state: 'up' } });
    let bridged = 0;
    const started = Date.now();
    const error = await withBridgeStub(async () => { bridged += 1; return { ok: true, body: {} }; }, async () => {
      try {
        await hub.runHubTool('hub_exec', { machine: 'box-a', command: 'uptime' }, 'sess-1', { facts: store });
        return null;
      } catch (err) {
        return err;
      }
    });
    const elapsed = Date.now() - started;

    assert.ok(error, 'the call refuses instead of dispatching');
    assert.equal(error.code, 'subject_declared_unavailable');
    assert.equal(error.ok, false);
    assert.deepEqual(error.fact, MACHINE_FACT, 'the refusal carries the fact it refused on');
    assert.deepEqual(error.observed, { state: 'up' }, 'and the live observation it saw');
    assert.equal(error.hint, 'pass force:true to try anyway');
    assert.match(String(error.message), /subject_declared_unavailable/);
    assert.equal(bridged, 0, 'the bridge is never called');
    assert.ok(elapsed < BOX_FAST_MS, `early answer took ${elapsed} ms`);
    // The seam also recorded the TOUCH (with the id checkSubject resolved) for a later prompt.
    assert.deepEqual(store.calls.touchFocus, [
      { session: 'sess-1', subject: { kind: 'machine', id: 'box-a' }, at: store.calls.touchFocus[0].at },
    ]);
    assert.deepEqual(store.calls.args, { kind: 'machine', name: 'box-a', aspect: 'availability' });
  });

  it('force:true dispatches normally and `force` rides neither the op args nor the machine field', async () => {
    const store = fakeFacts({ fact: MACHINE_FACT, blocking: true });
    const seen = [];
    const result = await withBridgeStub(async (payload) => {
      seen.push(payload);
      return { ok: true, body: { ran: true } };
    }, () => hub.runHubTool('hub_exec', { machine: 'box-a', command: 'uptime', force: true }, 'sess-1', { facts: store }));

    assert.deepEqual(result, { ok: true, body: { ran: true } },
      'a forced call returns the bridge result unchanged (the blocking fact is not re-attached)');
    assert.equal(seen.length, 1, 'the bridge IS called');
    assert.equal(seen[0].machine, 'box-a', 'the machine rides the body top-level');
    assert.equal('force' in seen[0].args, false, 'force is never an op arg');
    assert.deepEqual(Object.keys(seen[0].args).sort(), ['command', 'cwd', 'timeout_ms']);
    assert.equal(seen[0].op, 'exec');
  });

  it('an observed non-blocking state proceeds and the fact rides the result as `situation`', async () => {
    const store = fakeFacts({ fact: MACHINE_FACT, blocking: false, observed: { state: 'up' } });
    const result = await withBridgeStub(async () => ({ ok: true, body: { ran: true } }),
      () => hub.runHubTool('hub_exec', { machine: 'box-a', command: 'uptime' }, 'sess-1', { facts: store }));
    assert.equal(result.ok, true);
    assert.deepEqual(result.situation, MACHINE_FACT, 'the non-blocking fact is attached, never swallowed');
    assert.equal(result.body.ran, true, 'the bridge body is untouched');
  });

  it('no fact at all leaves the result byte-identical to the store-less call', async () => {
    const store = fakeFacts({ fact: null, blocking: false });
    const withStore = await withBridgeStub(async () => ({ ok: true, body: { ran: true } }),
      () => hub.runHubTool('hub_exec', { machine: 'box-a', command: 'uptime' }, 'sess-1', { facts: store }));
    const withoutStore = await withBridgeStub(async () => ({ ok: true, body: { ran: true } }),
      () => hub.runHubTool('hub_exec', { machine: 'box-a', command: 'uptime' }, 'sess-1', {}));
    assert.deepEqual(withStore, withoutStore);
    assert.equal('situation' in withStore, false);
  });

  it('a check FAULT is reported and the call proceeds; a machine-less call is never checked', async () => {
    const faulting = fakeFacts({ throw: 'store exploded' });
    const result = await withBridgeStub(async () => ({ ok: true, body: { ran: true } }),
      () => hub.runHubTool('hub_exec', { machine: 'box-a', command: 'uptime' }, 'sess-1', { facts: faulting }));
    assert.deepEqual(result, { ok: true, body: { ran: true } }, 'a faulting check never fails the tool call');
    assert.equal(faulting.calls.checkSubject, 1);

    const unnamed = fakeFacts({ fact: MACHINE_FACT, blocking: true });
    const dispatched = await withBridgeStub(async () => ({ ok: true, body: { ran: true } }),
      () => hub.runHubTool('hub_exec', { command: 'uptime' }, 'sess-1', { facts: unnamed }));
    assert.equal(dispatched.ok, true, 'no machine named: nothing to check, nothing to refuse');
    assert.equal(unnamed.calls.checkSubject, 0, 'only a call carrying args.machine is checked');
  });

  it('MEMDA_FACT_FAIL_FAST=0 disables the early answer while the touch and `situation` still work', async () => {
    const blocking = fakeFacts({ fact: MACHINE_FACT, blocking: true });
    const observed = fakeFacts({ fact: MACHINE_FACT, blocking: false, observed: { state: 'up' } });
    const saved = process.env.MEMDA_FACT_FAIL_FAST;
    process.env.MEMDA_FACT_FAIL_FAST = '0';
    let forced = null;
    let normal = null;
    try {
      forced = await withBridgeStub(async () => ({ ok: true, body: { ran: true } }),
        () => hub.runHubTool('hub_exec', { machine: 'box-a', command: 'uptime' }, 'sess-1', { facts: blocking }));
      normal = await withBridgeStub(async () => ({ ok: true, body: { ran: true } }),
        () => hub.runHubTool('hub_exec', { machine: 'box-a', command: 'uptime' }, 'sess-1', { facts: observed }));
    } finally {
      if (saved === undefined) delete process.env.MEMDA_FACT_FAIL_FAST;
      else process.env.MEMDA_FACT_FAIL_FAST = saved;
    }
    assert.equal(forced.ok, true, 'the flag off means a blocking fact is never refused');
    assert.equal(blocking.calls.touchFocus.length, 1, 'the focus touch still happens');
    assert.deepEqual(normal.situation, MACHINE_FACT, 'a non-blocking fact is still attached');
    assert.equal(observed.calls.touchFocus.length, 1, 'and its touch too');
  });

  it('the Machine context block names the unavailable hub, stays <= 600 chars, and is UNCHANGED with no fact', () => {
    const context = {
      boxName: 'Box Self',
      hubName: 'hub-a',
      hubConnected: false,
      relayMembers: Array.from({ length: 30 }, (unused, index) => `member-with-a-long-name-${index}`),
      reachGaps: [{ name: 'box-c', fix: 'enroll box-c' }],
    };
    const withoutFact = contract.buildBoxContextBlock(context);
    const explicitlyNull = contract.buildBoxContextBlock({ ...context, hubFact: null });
    assert.equal(explicitlyNull, withoutFact, 'an absent or null fact renders the SAME bytes');
    assert.equal(withoutFact.includes('owner says'), false, 'and no clause is invented');

    const clause = " Hub 'box-a': owner says DOWN until 2026-11-28T12:00:00.000Z.";
    const withFact = contract.buildBoxContextBlock({ ...context, hubFact: MACHINE_FACT });
    assert.equal(withFact.includes(clause), true, withFact);
    assert.ok(withFact.length <= contract.BOX_CONTEXT_MAX_CHARS, `${withFact.length} chars`);
    // The clause is RESERVED ahead of the member list: even with 30 members and a reach-gap clause it
    // still survives the cap in FULL (the list, not the clause, is what yields). The
    // connect-time clause rides the tail and survives too; the HEAD's generic prose is what yields.
    assert.ok(withFact.includes('No origin for'), 'the reach-gap clause survives too');
    assert.ok(withFact.endsWith(contract.BOX_LIVE_STATE_CLAUSE), 'and the connect-time clause closes the block');
    assert.equal(withFact.slice(0, contract.BOX_CONTEXT_MAX_CHARS), withFact);

    // On a block with room to spare the clause is ADDED (its own bytes, ahead of the member list),
    // never swapped in for something else. The connect-time clause is reserved in the tail,
    // but this pair of names still leaves the block roomy, so the hub-fact clause's own bytes are what the
    // length difference measures (the assertion is about those bytes, not about any name length).
    const roomy = { boxName: 'Box Self', hubName: 'hub-a', relayMembers: ['mem-1'] };
    const roomyWithout = contract.buildBoxContextBlock(roomy);
    const roomyWith = contract.buildBoxContextBlock({ ...roomy, hubFact: MACHINE_FACT });
    assert.equal(roomyWith.length - roomyWithout.length, clause.length, roomyWith);
    assert.equal(roomyWith, roomyWithout.replace(roomyWithout.slice(0, roomyWithout.indexOf(' Members:')),
      `${roomyWithout.slice(0, roomyWithout.indexOf(' Members:'))}${clause}`));
    assert.equal(roomyWith.includes(' Members: mem-1.'), true, 'the member list is still there');

    // A fact with no window end renders the short form, and a hub-kind context is untouched by the field.
    const noEnd = contract.buildBoxContextBlock({ ...context, hubFact: { ...MACHINE_FACT, expected_until: null } });
    assert.equal(noEnd.includes(" Hub 'box-a': owner says DOWN."), true, noEnd);
  });

  it('boxHubFactClause is generic — any display/state renders, unusable input renders nothing', () => {
    const displayClause = contract.boxHubFactClause({ subject: { display: 'repo-x' }, state: 'frozen', expected_until: 'T' });
    assert.equal(displayClause, " Hub 'repo-x': owner says FROZEN until T.");
    assert.equal(looksLikeMachineId(displayClause), false, 'the clause names the subject, never an id');
    // The subject's `id` is a machine-readable field, never a display — with no `display`
    // the clause renders nothing (the earlier bytes) rather than naming the session by its id.
    assert.equal(contract.boxHubFactClause({ subject: { id: 'sess-1' }, state: 'away' }), '', 'an id-only subject renders no clause');
    assert.equal(contract.boxHubFactClause(null), '');
    assert.equal(contract.boxHubFactClause({}), '');
    assert.equal(contract.boxHubFactClause({ subject: { display: 'box-a' } }), '', 'a state is required');
    assert.equal(contract.boxHubFactClause({ state: 'down' }), '', 'a display is required');
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// Correction: a MACHINE this pool dials as its hub is delivered to EVERY session —
// including one that never touched it — because the machine kind's `poolRole` reads the pool's hub
// from the hub-context probe (`GET /api/hub-bridge/status`, memory/fact-subjects.js). A non-hub
// machine keeps focus delivery, so only the session that touched it is briefed. Fake rows only: the
// pool-role reader is swapped through `_setHubIdsReaderForTest`, so nothing here touches CTM, a port
// or the network, and no name is real (`box-a`, `box-b`, `sess-1`).
describe('a hub machine reaches every session, a non-hub machine only a touching one', () => {
  const factSubjects = require('../memory/fact-subjects');
  const HUB_ID = 'box-a';
  const OTHER_ID = 'box-b';

  // One FAKE machine kind wired to the REAL pool-role reader, so the case exercises the same
  // `poolRole` the v1 registration installs over names the hermetic runner can resolve.
  function registerMachineKind() {
    registerFactSubject({
      kind: 'machine',
      resolve: async (name) => (typeof name === 'string' && name
        ? { id: name, display: name, aliases: [] } : null),
      names: async () => [],
      touch: async (ctx) => {
        const host = ctx && (ctx.hostId || ctx.host || ctx.hostInstanceId);
        return typeof host === 'string' && host ? [host] : [];
      },
      poolRole: factSubjects.machinePoolRole,
      aspects: {
        availability: { states: ['up', 'degraded', 'down', 'unknown'], blockingStates: ['down'], delivery: 'focus' },
      },
    });
  }

  before(() => {
    facts._resetFactRegistryForTest();
    facts._setFactStoreForTest(makeStore());
    registerMachineKind();
  });

  after(() => {
    factSubjects._setHubIdsReaderForTest(); // restore the real probe
    factSubjects._resetForTest();
    facts._setFactStoreForTest(null);
    facts._resetFactRegistryForTest();
  });

  it('the REAL registration wires the machine kind to the pool-role reader', () => {
    // A fresh registry carries no kind; `registerFactSubjects()` installs the v1 kinds, and the machine
    // row's `poolRole` is exactly the hub reader — the wiring, not a behavioural double.
    facts._resetFactRegistryForTest();
    factSubjects._resetForTest();
    assert.equal(facts.listFactSubjects().length, 0, 'a fresh registry carries no kind');
    factSubjects.registerFactSubjects();
    assert.equal(facts.getFactSubject('machine').poolRole, factSubjects.machinePoolRole);
    // Restore this describe's fixtures for the delivery cases below (`_resetFactRegistryForTest()`
    // also drops the store double, so re-install both).
    facts._resetFactRegistryForTest();
    facts._setFactStoreForTest(makeStore());
    registerMachineKind();
  });

  it('a session that never touched the hub is still told the hub is down', async () => {
    factSubjects._setHubIdsReaderForTest(async () => new Set([HUB_ID]));
    const stated = await setFact({ callerSessionId: 'sess-author', now: BASE }, {
      subject: { kind: 'machine', name: HUB_ID },
      aspect: 'availability', state: 'down', origin: 'stated',
      owner_words: `${HUB_ID} is down`, evidence: [],
    });
    assert.equal(stated.ok, true, JSON.stringify(stated));
    assert.equal((await promoteStated(stated.id)).lifecycle, 'active');

    // The session names NO host: its machine focus set is empty, so nothing but pool delivery reaches it.
    const situation = await situationFor({ callerSessionId: 'sess-1', now: BASE });
    const delivered = situation.facts.find((f) => f.subject.id === HUB_ID);
    assert.ok(delivered, JSON.stringify(situation.facts));
    assert.equal(delivered.pool, true, 'a pool-role hub fact rides at pool delivery');
    assert.equal(delivered.state, 'down');

    // …and the whole consumer chain (situation -> brief) names the hub for that untouched session.
    const brief = await deliver({ callerSessionId: 'sess-1', now: BASE });
    assert.equal(brief.text.includes(HUB_ID), true, brief.text);
    assert.equal(brief.includedIds.includes(stated.id), true, JSON.stringify(brief.includedIds));
  });

  it('a non-hub machine fact still needs a touch', async () => {
    factSubjects._setHubIdsReaderForTest(async () => new Set([HUB_ID]));
    const stated = await setFact({ callerSessionId: 'sess-author', now: BASE }, {
      subject: { kind: 'machine', name: OTHER_ID },
      aspect: 'availability', state: 'down', origin: 'stated',
      owner_words: `${OTHER_ID} is down`, evidence: [],
    });
    assert.equal(stated.ok, true, JSON.stringify(stated));
    await promoteStated(stated.id);

    const untouched = await situationFor({ callerSessionId: 'sess-2', now: BASE });
    assert.equal(untouched.facts.some((f) => f.subject.id === OTHER_ID), false,
      'an untouched non-hub machine is never delivered');

    const touched = await situationFor({ callerSessionId: 'sess-3', hostId: OTHER_ID, now: BASE });
    const delivered = touched.facts.find((f) => f.subject.id === OTHER_ID);
    assert.ok(delivered, JSON.stringify(touched.facts));
    assert.equal(delivered.pool, false, 'a non-hub machine keeps focus delivery');
  });

  it('a reader fault or no hub reads as “no hub” — the fact falls back to focus', async () => {
    // A faulting reader must not lift ANY machine to pool delivery: the hub fact is not delivered to a
    // session that never touched it.
    factSubjects._setHubIdsReaderForTest(async () => { throw new Error('no CTM'); });
    const faulted = await situationFor({ callerSessionId: 'sess-4', now: BASE });
    assert.equal(faulted.facts.some((f) => f.subject.id === HUB_ID), false);
    assert.equal(faulted.facts.every((f) => f.pool === false), true, 'no machine is lifted on a fault');
    // A pool with no hub is the same false.
    factSubjects._setHubIdsReaderForTest(async () => new Set());
    const noHub = await situationFor({ callerSessionId: 'sess-5', now: BASE });
    assert.equal(noHub.facts.some((f) => f.subject.id === HUB_ID), false);
    assert.equal(noHub.facts.every((f) => f.pool === false), true, 'no machine is lifted with no hub');
  });
});
