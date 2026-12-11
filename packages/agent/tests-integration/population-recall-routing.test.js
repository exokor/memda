'use strict';

// The AUTOMATIC per-prompt recall dials ZERO or ONE machine.
//
// Why it matters: the automatic recall runs on every prompt, so its fan-out is a cost the prompt pays.
// Cross-machine recall fan-out returned no notes the asking box did not already have. The pool's
// primary IS the home and a standby is fed a full replica of it, so nothing the fan-out asked for was
// ever missing on the box that asked. The new rule: primary -> no dial, standby (self in
// roots) -> no dial, third member -> exactly one dial, addressed to `roots[0]`, and every other
// surface unchanged.
//
// Everything here runs through the REAL client (lib/population-readthrough.js) over an injected CTM
// transport — no server, no port, no live data dir, no wall-clock assertion (the budget cases are
// causal: a home that never answers can only be ended by the budget it was given).
//
// The counting unit is ONE DIAL = one POST to CTM's read endpoint, i.e. one request this box asked
// another machine's data for. The routing STATUS read (`GET /api/population/status`) is not a dial: it
// is this box's own CTM answering where this box sits, and every read-through leg already makes it.

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');

// The PUBLIC path FIRST: requiring lib/population-readthrough.js installs the read-through api that
// lib/population-recall.js (its leaf) throws without — `setReadthroughApi` runs at the bottom of that
// module's body.
const readthrough = require('../lib/population-readthrough');
// The tool layer, for the surface-label cases below.
const agentMemoryTools = require('../lib/agent-memory-tools');

const PRIMARY = 'ctm-hub-fixture-3456-wp6';
const STANDBY = 'ctm-standby-fixture-3456-wp6';
const MEMBER = 'ctm-box-fixture-3456-wp6'; // THIS box: configured, not a root
const OTHER = 'ctm-member-fixture-3456-wp6';
const DIGEST = 'digest-wp6-a';
const TOKEN = 'ctm-wp6-token';
const READ_PATH = '/api/population/read';
const STATUS_PATH = '/api/population/status';
const SESSION = 'ctm-session-wp6-routing';
const QUERY = 'which indentation style do I prefer';

const HOME_NOTE = 'home-note-1';
const MEMBER_NOTE = 'member-note-1';
const LOCAL_NOTE = 'local-note-1';

function note(id) {
  return { id, revision: `rev-${id}`, kind: 'preference', scope: { kind: 'repository', id: '/repo/wp6' }, sources: [] };
}

/** This box's own replica answer — what the local leg produces when a home is not consulted. */
function localRecall(ids = [LOCAL_NOTE]) {
  return { status: 'ok', notes: ids.map(note), diagnostics: [] };
}

function runtimeBody({ self = MEMBER, roots = [PRIMARY, STANDBY], digest = DIGEST, configured = true } = {}) {
  return { ok: true, runtime: { configured, self, roots, assignmentDigest: digest, revision: 3 } };
}

function jsonTransport(status, body) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
}

function abortError() {
  const err = new Error('aborted');
  err.name = 'AbortError';
  return err;
}

/**
 * A stand-in CTM: it answers the LOCAL status read (where this box sits in the assignment) and both
 * read scopes — `scope: 'members'` (the fan-out) and the ordinary home read. `stallHome` never answers
 * the home read, so only the whole-call budget can end it; `unsupportedFanout` answers a members
 * request the way a CTM that predates the fan-out does (no `members` array).
 */
function createStandInCtm({ self = MEMBER, roots = [PRIMARY, STANDBY], configured = true, stallHome = false, unsupportedFanout = false } = {}) {
  const state = { calls: [] };
  async function fetchStub(target, init = {}) {
    const parsed = new URL(String(target));
    const signal = init.signal;
    if (signal && signal.aborted) throw abortError();
    const body = init.body ? JSON.parse(init.body) : null;
    state.calls.push({ method: init.method, path: parsed.pathname, body });
    if (parsed.pathname === STATUS_PATH) return jsonTransport(200, runtimeBody({ self, roots, configured }));
    if (parsed.pathname !== READ_PATH) throw new Error(`unexpected path ${parsed.pathname}`);
    if (body && body.scope === 'members') {
      if (unsupportedFanout) return jsonTransport(200, { ok: true, operation: body.operation, result: { status: 'ok', notes: [] } });
      return jsonTransport(200, {
        ok: true,
        members: [{ instanceId: OTHER, name: 'box-other', ok: true, ms: 2, result: { status: 'ok', notes: [note(MEMBER_NOTE)] } }],
      });
    }
    if (stallHome) {
      return new Promise((_resolve, reject) => {
        if (signal) signal.addEventListener('abort', () => reject(abortError()), { once: true });
      });
    }
    return jsonTransport(200, {
      ok: true, operation: body && body.operation, result: { status: 'ok', notes: [note(HOME_NOTE)] }, assignmentDigest: DIGEST,
    });
  }
  return {
    fetch: fetchStub,
    calls: () => state.calls,
    /** ONE DIAL = one request this box made for another machine's data. */
    dials: () => state.calls.filter((call) => call.method === 'POST' && call.path === READ_PATH),
    statusReads: () => state.calls.filter((call) => call.path === STATUS_PATH),
  };
}

/** The real client over the stand-in CTM. `env` is injected, so no flag read touches process.env. */
function installClient(ctm, extra = {}) {
  return readthrough.configureForTests({
    fetch: ctm.fetch, baseUrl: 'http://127.0.0.1:3456', token: TOKEN, env: {}, ...extra,
  });
}

const recall = (ctm, options, extra = {}) => {
  installClient(ctm, extra);
  const local = () => localRecall();
  return readthrough.remoteAgentMemoryRecall(
    { query: QUERY, limit: 5, sessionId: SESSION, repositoryId: '/repo/wp6', memoryRepositoryId: null },
    local,
    options,
  );
};

afterEach(() => {
  readthrough._resetForTests();
});

describe('automatic recall routes to zero or one machine', () => {
  it('an automatic recall on the PRIMARY makes no dial at all — it IS the home', async () => {
    const ctm = createStandInCtm({ self: PRIMARY, roots: [PRIMARY, STANDBY] });

    const result = await recall(ctm, { surface: 'automatic' });

    assert.equal(result, null, 'the caller runs its local path: a primary has nothing to read through');
    assert.equal(ctm.dials().length, 0, 'zero dials (the old fan-out made one)');
  });

  it('a STANDBY (self in roots) makes no dial either — it holds a full replica', async () => {
    const ctm = createStandInCtm({ self: STANDBY, roots: [PRIMARY, STANDBY] });

    const result = await recall(ctm, { surface: 'automatic' });

    assert.equal(result, null, 'a standby is fed the home\'s rows: its own answer IS the pool\'s');
    assert.equal(ctm.dials().length, 0, 'zero dials');
  });

  it('a THIRD member makes exactly ONE dial, addressed to roots[0], and answers with it', async () => {
    const ctm = createStandInCtm({ self: MEMBER, roots: [PRIMARY, STANDBY] });

    const result = await recall(ctm, { surface: 'automatic' });

    const dials = ctm.dials();
    assert.equal(dials.length, 1, 'exactly one dial — never the member fan-out');
    assert.equal(dials[0].body.targetInstanceId, PRIMARY, 'the dial is addressed to roots[0]');
    assert.equal(dials[0].body.operation, 'agent_memory.recall');
    assert.equal(dials[0].body.scope, undefined, 'a home read carries no `scope: members` fan-out envelope');
    assert.deepEqual(Object.keys(dials[0].body.payload).sort(),
      ['allow_global', 'limit', 'memory_repository_id', 'query', 'repository_id', 'session_id'],
      'the closed scope projection is unchanged by the routing');
    assert.notEqual(result, null);
    assert.deepEqual(result.result.notes.map((entry) => entry.id), [HOME_NOTE], 'the primary\'s rows are the answer');
    assert.equal(result.partial, undefined, 'a home answer is never marked partial');
    assert.equal(result.readThrough.ok, true);
    assert.equal(result.readThrough.instanceId, PRIMARY);
  });

  it('an unreadable or unconfigured assignment answers locally, never with a fan-out', async () => {
    for (const [name, ctm] of [
      ['unknown (this box has no complete assignment)', createStandInCtm({ self: '', roots: [] })],
      ['legacy (no population configuration)', createStandInCtm({ configured: false })],
    ]) {
      const result = await recall(ctm, { surface: 'automatic' });
      assert.equal(result, null, `${name}: stay local`);
      assert.equal(ctm.dials().length, 0, `${name}: no dial`);
    }
  });

  it('the single dial runs under the caller\'s REMAINING budget — an exhausted one answers locally, partial', async () => {
    const ctm = createStandInCtm({ self: MEMBER, roots: [PRIMARY, STANDBY], stallHome: true });

    // The client's own canvas is huge, so only the caller's nested budget can end this leg.
    const result = await recall(ctm, { surface: 'automatic', budgetMs: 40 }, { recallBudgetMs: 600000 });

    assert.equal(ctm.dials().length, 1, 'the one dial was made');
    assert.equal(result.partial, true, 'the answer is LOUDLY this box\'s own');
    assert.deepEqual(result.result.notes.map((entry) => entry.id), [LOCAL_NOTE], 'the local recall is the answer');
    assert.match(result.readThrough.home_refusal, /^population_read_(timeout|aborted)$/,
      'the refusal names the exhausted whole-call budget');
    assert.deepEqual(result.coverage.gaps.map((gap) => gap.code), ['home_unavailable']);
  });

  it('a non-automatic surface still fans out — and so does a caller that names no surface', async () => {
    for (const [name, options] of [['surface: explicit', { surface: 'explicit' }], ['no surface at all', undefined]]) {
      const ctm = createStandInCtm({ self: MEMBER, roots: [PRIMARY, STANDBY] });

      const result = await recall(ctm, options);

      const dials = ctm.dials();
      assert.equal(dials.length, 1, `${name}: the fan-out is one request to CTM`);
      assert.equal(dials[0].body.scope, 'members', `${name}: the old member fan-out envelope`);
      assert.equal(result.readThrough.mode, 'fanout', `${name}: the fan-out answered`);
      assert.deepEqual(result.result.notes.map((entry) => entry.id).sort(), [LOCAL_NOTE, MEMBER_NOTE],
        `${name}: this box's rows and the member's rows are both served`);
      assert.equal(result.partial, false, `${name}: every member answered, so the answer is not marked partial`);
      assert.equal(result.coverage.complete, true);
    }
  });

  it('a fan-out a CTM that predates it cannot serve still falls back to the ordinary home read', async () => {
    const ctm = createStandInCtm({ self: MEMBER, roots: [PRIMARY, STANDBY], unsupportedFanout: true });

    const result = await recall(ctm, { surface: 'explicit' });

    const dials = ctm.dials();
    assert.equal(dials.length, 2, 'the fan-out attempt, then the ordinary digest-verified home read');
    assert.equal(dials[0].body.scope, 'members');
    assert.equal(dials[1].body.scope, undefined);
    assert.equal(dials[1].body.assignmentDigest, DIGEST);
    assert.deepEqual(result.result.notes.map((entry) => entry.id), [HOME_NOTE]);
  });
});

// Follow-up: the surface ROUTES the read-through (above) and it also
// has to reach the LOCAL recall's identity, because that is the only place the exposure counters look
// for it (`identity.surface`, read by brain/agent-memory-recall.js#_noteExposure). Until this rides
// along, `identity.surface` is undefined on every production path and nothing is counted.
//
// These cases drive the REAL tool layer (lib/agent-memory-tools#executeRecall) with capture spies in
// place of the local store and the read-through leg: no dial, no store, no port, no live data dir.
const IDENTITY_SESSION = 'ctm-session-wp6-surface-identity';
const IDENTITY_REPO = '/repo/wp6/surface-identity';
const READ_NOTE_ID = 'surface-identity-note-1';

function identityScopeRow() {
  return {
    ok: true, session_id: IDENTITY_SESSION, provider_session_id: `${IDENTITY_SESSION}-provider`,
    repository_id: IDENTITY_REPO, process_generation: 1, client: 'claude',
  };
}

/**
 * The dep bundle mcp-server hands executeRecall, with both legs replaced by capture spies. The
 * read-through spy declines (`null`), so executeRecall answers from its own store — which is exactly
 * the identity this block asserts on.
 */
function makeIdentityDeps() {
  const seen = { identities: [], readIdentities: [], readThroughArgs: [] };
  const deps = {
    ctmContextClient: { agentMemoryScope: async () => identityScopeRow() },
    recall: {
      recallAgentMemory: async (args) => { seen.identities.push(args.identity); return localRecall(); },
      readAgentMemory: async (args) => {
        seen.readIdentities.push(args.identity);
        return {
          ok: true, found: true, id: READ_NOTE_ID, revision: 'rev-surface-identity-note-1',
          status: 'active', scope: { kind: 'repository', id: IDENTITY_REPO }, note: 'a note body', evidence: [],
        };
      },
    },
    briefing: {
      format: ({ notes }) => {
        const ids = notes.map((entry) => entry.id);
        return { text: ids.join(','), included_ids: ids, omitted_count: 0 };
      },
    },
    readthrough: {
      remoteAgentMemoryRecall: async (...args) => { seen.readThroughArgs.push(args); return null; },
      remoteAgentMemoryRead: async (...args) => { seen.readThroughArgs.push(args); return null; },
    },
  };
  return { deps, seen };
}

const runIdentityRecall = (deps, context) => agentMemoryTools.executeRecall(
  deps, { parent_agent_session_id: IDENTITY_SESSION, query: QUERY, limit: 5 }, context,
);

describe('the recall SURFACE reaches the local recall identity', () => {
  it('a hook-surface context hands the local recall `automatic`', async () => {
    const { deps, seen } = makeIdentityDeps();

    const result = await runIdentityRecall(deps, { memoryTelemetry: { surface: 'automatic' } });

    assert.equal(result.status, 'ok');
    assert.equal(seen.identities.length, 1, 'the local store was consulted exactly once');
    assert.equal(seen.identities[0].surface, 'automatic');
    assert.equal(seen.identities[0].session_id, IDENTITY_SESSION, 'the proved scope still rides beside it');
    assert.deepEqual(seen.readThroughArgs[0][2], { surface: 'automatic' }, 'the same label routes the leg');
  });

  it('a stdio or explicit context hands it `explicit` — an unlabelled transport is never `automatic`', async () => {
    for (const [name, context] of [
      ['the explicit HTTP door', { memoryTelemetry: { surface: 'explicit' } }],
      ['the stdio transport, which stamps nothing', {}],
      ['a context the transport did not label at all', undefined],
    ]) {
      const { deps, seen } = makeIdentityDeps();

      const result = await runIdentityRecall(deps, context);

      assert.equal(result.status, 'ok', `${name}: the recall still answers`);
      assert.equal(seen.identities.length, 1, `${name}: the local store was consulted exactly once`);
      assert.equal(seen.identities[0].surface, 'explicit', `${name}: the label the exposure counters key on`);
    }
  });

  it('executeRead\'s own identity is unchanged — it carries no surface at all', async () => {
    const { deps, seen } = makeIdentityDeps();

    const result = await agentMemoryTools.executeRead(
      deps, { parent_agent_session_id: IDENTITY_SESSION, id: READ_NOTE_ID },
      { memoryTelemetry: { surface: 'automatic' } },
    );

    assert.equal(result.status, 'ok');
    assert.equal(seen.readIdentities.length, 1);
    assert.equal(Object.hasOwn(seen.readIdentities[0], 'surface'), false,
      'the surface label rides the RECALL only: the explicit read keeps its unlabeled identity');
    assert.equal(seen.readThroughArgs[0].length, 2, 'and its read-through call stays the 2-argument one');
  });
});
