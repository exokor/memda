'use strict';

// the running-facts-situation-memory design: the `memda_fact` MCP tool handler and
// the stated-fact proof pass, plus the managed-instruction sentence.
//
// UNIT-SHAPED, on purpose. The store is the module's own injectable seam (`facts._setFactStoreForTest`
// with a Map-backed double) and the proof pass takes an injectable prover, so the cases below never open a
// database and never read a real path. The proof MECHANISM itself — a retained HUMAN prompt of the SAME
// session, proved through the shared `owner-rows` resolver — is not re-implemented here: `promotePendingFacts`
// calls it, and this file pins the WIRING (which session and which words each fact hands to it, and that a
// null proof leaves the fact pending). Every id, name and session is made up (box-a, sess-1).
//
// The one neighbour this file does reach — memory/conversation-subscriber.js, for its `_promoteAfterPage`
// hook and memory/writing-rule-tool.js, to stub `findProvedPrompt` at the shared boundary — is required
// lazily enough that the store cases need neither.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const facts = require('../brain/running-facts');
const factTool = require('../memory/fact-tool');

const HOUR = 3600 * 1000;
const BASE = Date.parse('2026-11-20T12:00:00.000Z');
const SESSION = 'sess-1';
const OTHER_SESSION = 'sess-2';
// Longer than the shared proof mechanism's 8-character floor, so it is provable in principle.
const OWNER_WORDS = 'box-a is down for maintenance';

// ── the fixture kind (a made-up vocabulary; the tool names no kind itself) ────────────────────────
function registerFixtureKind() {
  facts.registerFactSubject({
    kind: 'gadget',
    resolve: async (name) => (typeof name === 'string' && name.startsWith('gx-')
      ? { id: name, display: name } : null),
    names: async () => [],
    touch: async () => [],
    aspects: {
      mode: { states: ['on', 'off', 'unknown'], blockingStates: ['off'], delivery: 'focus' },
      policy: { states: ['in_force', 'unknown'], blockingStates: [], requiresEnd: true, delivery: 'pool', directive: true },
    },
  });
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

// The tool is reached with the caller identity on the transport context (`ctmSessionId`), exactly as
// lib/agent-memory-tools#callerSessionId reads it — never as an argument.
function call(args, session = SESSION) {
  return factTool.execute(args, { ctmSessionId: session });
}

const stated = (name, extra = {}) => ({
  action: 'set',
  subject: { kind: 'gadget', name },
  aspect: 'mode',
  state: 'off',
  origin: 'stated',
  owner_words: OWNER_WORDS,
  ...extra,
});

const reported = (name, extra = {}) => ({
  action: 'set',
  subject: { kind: 'gadget', name },
  aspect: 'mode',
  state: 'off',
  origin: 'reported',
  evidence: [{ kind: 'tool_result', ref: 'tool-1' }],
  ...extra,
});

let uid = 0;
const gx = () => `gx-${++uid}`;

before(() => {
  facts._resetFactRegistryForTest();
  registerFixtureKind();
});

after(() => {
  facts._setFactStoreForTest(null);
  facts._resetFactRegistryForTest();
});

// A fresh store per case, so one case's fact can never make the next case's write a no-op.
beforeEach(() => { facts._setFactStoreForTest(makeStore()); });

describe('memda_fact tool (generic store seam, no database)', () => {
  it('setFact refusals come back as {ok:false, code}, and directive_needs_end names memda_claim_state', async () => {
    const unknownKind = await call({ action: 'set', subject: { kind: 'nokind', name: 'x' }, aspect: 'mode', state: 'off', origin: 'reported', evidence: [{ kind: 'tool_result', ref: 't' }] });
    assert.equal(unknownKind.ok, false);
    assert.equal(unknownKind.code, 'subject_unknown');

    const noWords = await call({ action: 'set', subject: { kind: 'gadget', name: gx() }, aspect: 'mode', state: 'off', origin: 'stated' });
    assert.deepEqual({ ok: noWords.ok, code: noWords.code }, { ok: false, code: 'owner_words_required' });

    // A policy in force with no end is refused, and the hint names the open-ended-rule door.
    const directive = await call({
      action: 'set', subject: { kind: 'gadget', name: gx() }, aspect: 'policy', state: 'in_force',
      origin: 'reported', evidence: [{ kind: 'tool_result', ref: 't' }], guidance: 'freeze landings',
    });
    assert.equal(directive.ok, false);
    assert.equal(directive.code, 'directive_needs_end');
    assert.equal(typeof directive.hint, 'string');
    assert.ok(directive.hint.includes('memda_claim_state'), directive.hint);

    // resolve passthrough: no active fact for the (subject, aspect) -> the store's own code.
    const resolved = await call({ action: 'resolve', subject: { kind: 'gadget', name: gx() }, aspect: 'mode' });
    assert.deepEqual({ ok: resolved.ok, code: resolved.code }, { ok: false, code: 'no_active_fact' });

    // An action outside the vocabulary is its own refusal (no store call).
    assert.equal((await call({ action: 'bogus' })).code, 'invalid_action');
    assert.equal((await call({})).code, 'invalid_action');
  });

  it('MEMDA_RUNNING_FACTS=0 refuses every action with running_facts_disabled', async () => {
    const saved = process.env.MEMDA_RUNNING_FACTS;
    try {
      process.env.MEMDA_RUNNING_FACTS = '0';
      for (const args of [
        reported(gx()), stated(gx()), { action: 'list' }, { action: 'kinds' },
      ]) {
        const result = await call(args);
        assert.deepEqual({ ok: result.ok, code: result.code }, { ok: false, code: 'running_facts_disabled' }, JSON.stringify(args));
      }
    } finally {
      if (saved === undefined) delete process.env.MEMDA_RUNNING_FACTS;
      else process.env.MEMDA_RUNNING_FACTS = saved;
    }
  });

  it('a stated set is pending_proof until one promotePendingFacts pass proves its session', async () => {
    const name = gx();
    const written = await call(stated(name));
    assert.equal(written.ok, true, JSON.stringify(written));
    assert.equal(written.lifecycle, 'pending_proof');

    // The prover is the shared mechanism's seam: it is handed the fact's OWN session and words.
    const seen = [];
    const prove = async (words, session) => {
      seen.push([words, session]);
      return session === SESSION && words === OWNER_WORDS ? { ref: 'prompt-1' } : null;
    };
    const pass = await facts.promotePendingFacts({ prove });
    assert.deepEqual(seen, [[OWNER_WORDS, SESSION]], 'the pass proves each fact against its own session and words');
    assert.equal(pass.promoted, 1);

    const live = facts.listFacts().find((f) => f.id === written.id);
    assert.equal(live.lifecycle, 'active');
  });

  it('the same words in ANOTHER session never promote the fact', async () => {
    const name = gx();
    const written = await call(stated(name), OTHER_SESSION);
    assert.equal(written.lifecycle, 'pending_proof');

    // Model the shared resolver's session scope: the words exist, but only in SESSION's prompts, so a
    // fact stated in OTHER_SESSION proves nothing and stays pending.
    const prove = async (words, session) => (session === SESSION && words === OWNER_WORDS ? { ref: 'prompt-1' } : null);
    const pass = await facts.promotePendingFacts({ prove });
    assert.equal(pass.promoted, 0);
    assert.equal(pass.still_pending, 1);
    assert.equal(facts.listFacts().find((f) => f.id === written.id).lifecycle, 'pending_proof');
  });

  it('set tries the proof once immediately, so already-retained words make the result active', async () => {
    // Stub the ONE shared proof at its boundary: the store's immediate attempt must route through it.
    const wrt = require('../memory/writing-rule-tool');
    const original = wrt.findProvedPrompt;
    wrt.findProvedPrompt = (text, session) => (text === OWNER_WORDS && session === SESSION ? { ref: 'prompt-1' } : null);
    try {
      const written = await call(stated(gx()));
      assert.equal(written.ok, true, JSON.stringify(written));
      assert.equal(written.lifecycle, 'active', 'the immediate proof is reflected in the result');
    } finally {
      wrt.findProvedPrompt = original;
    }
  });

  it('subscriber leg: _promoteAfterPage runs the pass only for a retained HUMAN prompt page', async () => {
    const subscriber = require('../memory/conversation-subscriber');
    const name = gx();
    await call(stated(name), SESSION);

    const calls = [];
    const original = facts.promotePendingFacts;
    facts.promotePendingFacts = async (...args) => { calls.push(args); return { ok: true, promoted: 0, still_pending: 0 }; };
    try {
      // A non-human item is not an event that can prove anything: no pass at all.
      await subscriber._promoteAfterPage([{ kind: 'user_prompt', provenance: 'agent' }]);
      await subscriber._promoteAfterPage([{ kind: 'tool_result', provenance: 'human' }]);
      assert.equal(calls.length, 0, 'a page without a retained human prompt runs no promotion pass');

      // A retained human prompt is exactly that event.
      await subscriber._promoteAfterPage([{ kind: 'user_prompt', provenance: 'human' }]);
      assert.equal(calls.length, 1, 'a page with a retained human prompt runs one pass');
    } finally {
      facts.promotePendingFacts = original;
    }
  });

  it('words that never appear stay pending_proof, and runFactLifecycle expires them at review_at', async () => {
    const name = gx();
    // Written 100 h ago: a stated fact reviews at +72 h, so it is past its review at BASE.
    const written = await facts.setFact({ callerSessionId: SESSION, now: BASE - 100 * HOUR }, {
      subject: { kind: 'gadget', name }, aspect: 'mode', state: 'off', origin: 'stated', owner_words: OWNER_WORDS,
    });
    assert.equal(written.lifecycle, 'pending_proof');

    const pass = await facts.promotePendingFacts({ prove: async () => null });
    assert.equal(pass.promoted, 0);
    assert.equal(facts.listFacts({ includeHistory: true }).find((f) => f.id === written.id).lifecycle, 'pending_proof');

    const swept = await facts.runFactLifecycle({ now: BASE });
    assert.equal(swept.expired >= 1, true, JSON.stringify(swept));
    assert.equal(facts.listFacts().some((f) => f.id === written.id), false, 'an expired fact leaves the live list');
    assert.equal(facts.listFacts({ includeHistory: true }).find((f) => f.id === written.id).lifecycle, 'expired');
  });

  it('list returns active and contradicted facts with an observed block; kinds lists the registrations', async () => {
    // A live observation source, so every listed fact carries an `observed` block.
    facts.registerFactAdapter({ kind: 'gadget', aspect: 'mode', observe: async () => ({ state: 'on', source: 'fixture' }) });

    // Fact A: reported and active.
    const activeName = gx();
    const activeRow = await call(reported(activeName, { state: 'on' }));
    assert.equal(activeRow.lifecycle, 'active');

    // Fact B: stated, promoted, then contradicted by the disagreeing adapter. The contradiction pass only
    // contradicts once the disagreement has persisted FACT_CONTRADICTION_MS, so this drives two sweeps
    // that far apart (the first starts the disagreement clock, the second crosses the threshold).
    const contradictedName = gx();
    const statedRow = await call(stated(contradictedName), SESSION);
    await facts.promotePendingFacts({ prove: async () => ({ ref: 'prompt-1' }) });
    const base = Date.parse(facts.listFacts().find((f) => f.id === statedRow.id).review_at);
    const opened = [];
    const ask = async (question) => { opened.push(question); return { id: `q-${opened.length}` }; };
    await facts.runFactLifecycle({ now: base, insertQuestion: ask });
    await facts.runFactLifecycle({ now: base + facts.FACT_CONTRADICTION_MS, insertQuestion: ask });
    assert.equal(opened.length, 1, 'the contradiction opens exactly one owner question');

    const listed = await call({ action: 'list' });
    assert.equal(listed.ok, true);
    const byId = new Map(listed.facts.map((f) => [f.id, f]));
    assert.equal(byId.get(activeRow.id).lifecycle, 'active');
    assert.equal(byId.get(statedRow.id).lifecycle, 'contradicted');
    assert.deepEqual(byId.get(activeRow.id).observed, { state: 'on', source: 'fixture' });
    assert.deepEqual(byId.get(statedRow.id).observed, { state: 'on', source: 'fixture' });

    const kinds = await call({ action: 'kinds' });
    assert.equal(kinds.ok, true);
    const gadget = kinds.kinds.find((k) => k.kind === 'gadget');
    assert.ok(gadget, 'kinds lists every registered kind');
    const mode = gadget.aspects.find((a) => a.aspect === 'mode');
    assert.deepEqual(mode.states, ['on', 'off', 'unknown']);
    const policy = gadget.aspects.find((a) => a.aspect === 'policy');
    assert.equal(policy.requires_end, true);
    assert.equal(policy.directive, true);
  });
});

// The dispatch case itself: `memda_fact` must reach ./fact-tool.js through the REAL MCP dispatch —
// mcp-server#executeTool -> memory/writing-pack.js#execute -> memory/fact-tool.js — exactly as
// `memda_claim_state` does. Without the switch case, executeTool falls through its own `default` and
// returns null, which the `tools/call` transport renders as an `isError` "Unknown tool: memda_fact".
// `kinds` is the one action that reads no store, so this stays hermetic (no database, no owner).
describe('memda_fact through the real MCP dispatch', () => {
  it('executeTool answers kinds (not "unknown tool")', async () => {
    const mcpServer = require('../mcp-server');
    const result = await mcpServer.executeTool('memda_fact', { action: 'kinds' }, { ctmSessionId: SESSION });
    assert.ok(result && typeof result === 'object', 'the dispatch must answer, not fall through to null');
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.action, 'kinds');
    assert.ok(Array.isArray(result.kinds), 'kinds returns the registry view');
    assert.ok(result.kinds.some((k) => k.kind === 'gadget'), 'the fixture kind is listed');
  });

  it('tools/call renders the answer, never "Unknown tool"', async () => {
    const mcpServer = require('../mcp-server');
    const out = await mcpServer.handleMcpMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'memda_fact', arguments: { action: 'kinds' } },
    }, { ctmSessionId: SESSION });
    const result = out.response.result;
    assert.equal(result.isError, undefined, JSON.stringify(result));
    assert.ok(!/Unknown tool/.test(JSON.stringify(result)), 'the tool is routed, not unknown');
  });

  // The caller's
  // absolute deadline arrives on `x-memda-deadline-at` and lands on `context.deadlineAt`. When it has
  // already passed -- the daemon's main thread was stalled while the stdio proxy gave up -- the tool
  // is DROPPED, not run for nobody: `deadline_expired_before_start`, one log line, and no call.
  it('an expired deadline drops the call before dispatch, and the tool never runs', async () => {
    const mcpServer = require('../mcp-server');
    const state = require('../mcp-server/state');
    const original = state.executeTool;
    let dispatches = 0;
    state.executeTool = async (...args) => { dispatches += 1; return original(...args); };
    const warns = [];
    const originalWarn = console.warn;
    console.warn = (...args) => { warns.push(args.join(' ')); };
    let out;
    try {
      out = await mcpServer.handleMcpMessage({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'memda_fact', arguments: { action: 'kinds' } },
      }, { ctmSessionId: SESSION, deadlineAt: Date.now() - 40 });
    } finally {
      state.executeTool = original;
      console.warn = originalWarn;
    }
    const result = out.response.result;
    assert.equal(result.isError, true, JSON.stringify(result));
    assert.equal(result.structuredContent.code, 'deadline_expired_before_start');
    assert.ok(result.structuredContent.late_ms >= 40, `late_ms=${result.structuredContent.late_ms}`);
    assert.equal(
      result.content[0].text,
      `memda_fact was not run: its caller's deadline passed ${result.structuredContent.late_ms} ms before Memda could start it.`,
    );
    assert.equal(dispatches, 0, 'a request whose caller has given up is never dispatched');
    assert.deepEqual(warns, [`[mcp] dropped expired memda_fact late_ms=${result.structuredContent.late_ms}`]);
  });

  it('the drop is driven by the x-memda-deadline-at header on the HTTP door', async () => {
    const { callMcp } = require('./helpers/mcp-call');
    const state = require('../mcp-server/state');
    const original = state.executeTool;
    let dispatches = 0;
    state.executeTool = async (...args) => { dispatches += 1; return original(...args); };
    let out;
    try {
      out = await callMcp({
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: { name: 'memda_fact', arguments: { action: 'kinds' } },
      }, { 'x-memda-deadline-at': String(Date.now() - 25) });
    } finally {
      state.executeTool = original;
    }
    assert.equal(out.body.result.structuredContent.code, 'deadline_expired_before_start');
    assert.ok(out.body.result.structuredContent.late_ms >= 25, `late_ms=${out.body.result.structuredContent.late_ms}`);
    assert.equal(dispatches, 0, 'the header alone is enough to drop the call');
  });
});

describe('managed-instruction sentence', () => {
  it('buildManagedAgentInstructions carries the managed-instruction sentence exactly once', () => {
    const { buildManagedAgentInstructions } = require('../mcp-protocol-contract');
    const text = buildManagedAgentInstructions({
      beginMarker: '<!-- memory-routing:begin -->',
      endMarker: '<!-- memory-routing:end -->',
      stdioScript: '/opt/agent-stdio/mcp-stdio.js',
      mcpUrl: 'http://127.0.0.1:4599/mcp',
    });
    const sentence = 'Record changing world state (a machine down, a route throttled, the owner away) with memda_fact; never in CLAUDE.md, AGENTS.md or auto memory.';
    const occurrences = text.split(sentence).length - 1;
    assert.equal(occurrences, 1, 'the managed-instruction sentence appears exactly once');
  });
});
