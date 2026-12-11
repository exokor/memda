'use strict';

// The `routing` agent-memory rule type's
// PURE rules and the store facade's shape.
//
// No database, no brain, no port, no clock: everything runs through the REAL modules
// (brain/agent-memory-writing.js and memory/routing-rules-store.js) against fixtures built in the
// test body. The store facade is driven with an injected `commit` seam and an injected `brain`, so
// the exact note it hands the write owner is observable without opening a database — which is also
// how the production tool uses it (the MCP process's brain handle is read-only on the standalone
// path, so writes ride the owner seam, never local SQL).
//
// The flag is read through lib/env-flags.js, whose `boolFlag` re-reads process.env on EVERY call, so
// a value set in before() is visible immediately and restored in after() (test hygiene rule
// never set process.env at module top level).

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const routing = require('../brain/agent-memory-writing');
const {
  ROUTING_TYPE, ROUTING_RULES_JOB, ROUTING_PROOF_SCOPE, ROUTING_SCOPE_GLOBAL,
  ROUTING_LANE_CLASSES, ROUTING_NEEDS, ROUTING_PREFERENCES, ROUTING_ROLES,
  routingRulesEnabled, routingJobKey, routingKey, routingCapabilityKey, routingStatedKey,
  routingProof, validateRoutingNote, isRoutingRow, routingView, MEASURED_STATES,
} = routing;
const { createRoutingNotes } = require('../memory/routing-rules-store');

// ── fixtures ────────────────────────────────────────────────────────────────────────────────────
// One stored `routing` agent-memory row, exactly as the door writes it: the structured payload in
// `agent_memory.routing` (persisted verbatim), `agent_memory.type` = 'routing', scope_verified.
function routingRow({ id = 'k1', routing: payload = {}, status = 'active', validFrom = '2026-11-19T00:00:00.000Z' } = {}) {
  const am = {
    type: ROUTING_TYPE, kind: ROUTING_TYPE, key: payload.key || 'routing/stated/deadbeef', scope_verified: true,
    summary: payload.text || 'x', body: payload.text || 'x', revision: 1, scope: { kind: 'global', id: 'owner' },
    routing: payload,
  };
  return { id, status, valid_from: validFrom, extraction_method: 'agent-memory', metadata_json: JSON.stringify({ agent_memory: am }) };
}

// A tiny brain double: `getKnowledge` for the transitions and a `prepare().all()` for the list read.
function stubBrain(rows = []) {
  return {
    getKnowledge: (id) => rows.find((row) => row.id === id) || null,
    getDb: () => ({ prepare: () => ({ all: () => rows }) }),
  };
}

// A commit double that records every call and answers `reply`.
function stubCommit(reply = null) {
  const calls = [];
  const commit = async (options) => { calls.push(options); return reply === null ? { ok: true, id: 'row-1', revision: 1, status: 'active', changed: true } : reply; };
  commit.calls = calls;
  return commit;
}

// ── code-derived keys ────────────────────────────────────────────────────────────────────────
describe('routing keys (code, never a model, derives identity)', () => {
  it('routingKey is routing/<role>/<model>/<jobKey>/<verdict>', () => {
    const jobKey = routingJobKey({ laneClass: 'design', need: 'web_research' });
    assert.equal(jobKey, 'class=design+need=web_research');
    assert.equal(
      routingKey({ role: 'tl', model: 'example-model-a', jobKey, verdict: 'unfit' }),
      'routing/tl/example-model-a/class=design+need=web_research/unfit',
    );
  });

  it('routingJobKey joins only the members that are present', () => {
    assert.equal(routingJobKey({}), '');
    assert.equal(routingJobKey({ laneClass: 'risky' }), 'class=risky');
    assert.equal(routingJobKey({ shape: 'single', need: 'long_context' }), 'shape=single+need=long_context');
  });

  it('routingCapabilityKey is keyed by ROUTE, never by model', () => {
    assert.equal(
      routingCapabilityKey({ route: 'openai', tool: 'WebSearch' }),
      'routing/capability/openai/lacks/WebSearch',
    );
  });

  it('routingStatedKey is routing/stated/<sha12(normaliseStatement(text))>', () => {
    const key = routingStatedKey('Send design work to deepseek.');
    assert.match(key, /^routing\/stated\/[0-9a-f]{12}$/);
    // Same words, re-wrapped whitespace and outer padding -> the SAME key (identity is the words).
    assert.equal(routingStatedKey('  Send   design work to deepseek.\n'), key);
    assert.notEqual(routingStatedKey('Send design work to gpt.'), key);
  });
});

// ── routingCellKey + the calibrated cell note at the door ───────────────────────────

// A pair key built by hashing two NAMES — never a hex literal sitting beside a `*Key` name.
const pairKey = `p_${require('node:crypto').createHash('sha256').update('pair-x\u0000pair-y').digest('hex').slice(0, 12)}`;

describe('routingCellKey — the cell calibration identity', () => {
  const { routingCellKey, CELL_STATES, LEAD_ROLES } = routing;

  it('is routing/cell/<pair_key>/<cell>, with `*/nature/risk` the parent form', () => {
    assert.equal(routingCellKey({ pairKey, cell: 'bugfix/recipe/ordinary' }), `routing/cell/${pairKey}/bugfix/recipe/ordinary`);
    assert.equal(routingCellKey({ pairKey, cell: '*/recipe/ordinary' }), `routing/cell/${pairKey}/*/recipe/ordinary`);
  });

  it('refuses a malformed pair key or cell (returns null, never mints a key)', () => {
    assert.equal(routingCellKey({ pairKey: 'p_zzz', cell: 'bugfix/recipe/ordinary' }), null);
    assert.equal(routingCellKey({ pairKey: 'pair-key-not-prefixed', cell: 'bugfix/recipe/ordinary' }), null);
    assert.equal(routingCellKey({ pairKey: '', cell: 'bugfix/recipe/ordinary' }), null);
    assert.equal(routingCellKey({ pairKey, cell: 'bugfix/recipe' }), null, 'two parts');
    assert.equal(routingCellKey({ pairKey, cell: 'bugfix/recipe/ordinary/extra' }), null, 'four parts');
    assert.equal(routingCellKey({ pairKey, cell: 'bugfix//ordinary' }), null, 'an empty part');
    assert.equal(routingCellKey({ pairKey, cell: null }), null);
    assert.equal(routingCellKey({}), null);
  });

  it('the cell STATES and LEAD ROLES are the rule’s closed sets', () => {
    assert.deepEqual([...CELL_STATES], ['fixed', 'default', 'probation', 'calibrated', 'demoted']);
    assert.deepEqual([...LEAD_ROLES], ['strong', 'economy']);
  });
});

describe('the write door accepts a calibrated CELL note', () => {
  const cell = 'bugfix/recipe/ordinary';
  const note = () => ({
    key: `routing/cell/${pairKey}/${cell}`, origin: 'calibrated', role: 'tl', model: null,
    job: cell, verdict: 'calibrated', prefer: 'economy',
    counts: { n: 17, bad: 0, escapes: 0, mean_rounds: 1, upper95: 0.1951, lower95: 0, breakeven: 0.2 },
    summary: 'Cell bugfix/recipe/ordinary takes the economy lead (calibrated).', body: 'Cell bugfix/recipe/ordinary takes the economy lead (calibrated).',
  });

  it('carries the cell STATE, the LEAD, the string job and the counts through', () => {
    const result = validateRoutingNote(note(), {});
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.note.routing.origin, 'calibrated');
    assert.equal(result.note.routing.verdict, 'calibrated');
    assert.equal(result.note.routing.prefer, 'economy');
    assert.equal(result.note.routing.model, null);
    assert.equal(result.note.routing.job, cell);
    assert.equal(result.note.routing.counts.n, 17);
  });

  it('refuses a state or lead outside the cell’s closed sets', () => {
    assert.deepEqual(validateRoutingNote({ ...note(), verdict: 'fit' }, {}), { ok: false, reason: 'verdict_invalid' });
    assert.deepEqual(validateRoutingNote({ ...note(), prefer: 'delegate' }, {}), { ok: false, reason: 'prefer_invalid' });
    assert.deepEqual(validateRoutingNote({ ...note(), verdict: undefined }, {}), { ok: false, reason: 'verdict_invalid' });
    assert.equal(validateRoutingNote({ ...note(), verdict: 'demoted', prefer: 'strong' }, {}).ok, true);
  });
});

// ── validateRoutingNote at the door/in the correct path ──────────────────────────────────────
describe('validateRoutingNote', () => {
  const base = { key: 'routing/stated/abc', origin: 'stated', summary: 'Use deepseek here', body: 'Use deepseek here' };

  it('normalises an omitted scope to the owner scope and carries the payload through', () => {
    const result = validateRoutingNote({ ...base, role: 'tl', prefer: 'delegate', model: 'example-model-a', job: { class: 'design', need: 'web_research' } }, {});
    assert.equal(result.ok, true);
    assert.equal(result.note.type, ROUTING_TYPE);
    assert.deepEqual(result.note.scope, { ...ROUTING_SCOPE_GLOBAL });
    assert.equal(result.note.origin, 'stated');
    assert.equal(result.note.said, base.summary, 'a stated rule carries its verbatim words');
    assert.deepEqual(result.note.routing.job, { class: 'design', need: 'web_research' });
    assert.equal(result.note.routing.verdict, null);
    assert.equal(result.note.routing.prefer, 'delegate');
  });

  it('accepts a ticket scope and refuses any other scope (invalid_scope)', () => {
    const ticket = validateRoutingNote({ ...base, scope: { kind: 'ticket', id: 'ticket-42' } }, {});
    assert.equal(ticket.ok, true);
    assert.deepEqual(ticket.note.scope, { kind: 'ticket', id: 'ticket-42' });
    assert.deepEqual(validateRoutingNote({ ...base, scope: { kind: 'repository', id: 'r' } }, {}), { ok: false, reason: 'invalid_scope' });
    assert.deepEqual(validateRoutingNote({ ...base, scope: { kind: 'ticket', id: '' } }, {}), { ok: false, reason: 'invalid_scope' });
  });

  it('refuses an unknown origin and an unknown role', () => {
    assert.deepEqual(validateRoutingNote({ ...base, origin: 'guessed' }, {}), { ok: false, reason: 'invalid_origin' });
    assert.deepEqual(validateRoutingNote({ ...base, role: 'em' }, {}), { ok: false, reason: 'role_invalid' });
    assert.ok(ROUTING_ROLES.includes('tl'));
  });

  it('refuses a verdict/prefer/model outside its closed vocabulary', () => {
    assert.deepEqual(validateRoutingNote({ ...base, verdict: 'maybe' }, {}), { ok: false, reason: 'verdict_invalid' });
    assert.deepEqual(validateRoutingNote({ ...base, prefer: 'always' }, {}), { ok: false, reason: 'prefer_invalid' });
    assert.deepEqual(validateRoutingNote({ ...base, model: '   ' }, {}), { ok: false, reason: 'model_unknown' });
    for (const prefer of ROUTING_PREFERENCES) {
      assert.equal(validateRoutingNote({ ...base, prefer }, {}).ok, true, prefer);
    }
  });

  it('refuses a malformed job member, never silently dropping it', () => {
    assert.deepEqual(validateRoutingNote({ ...base, job: { class: 'nope' } }, {}), { ok: false, reason: 'lane_class_invalid' });
    assert.deepEqual(validateRoutingNote({ ...base, job: { shape: '  ' } }, {}), { ok: false, reason: 'shape_invalid' });
    assert.deepEqual(validateRoutingNote({ ...base, job: { need: 'telepathy' } }, {}), { ok: false, reason: 'need_invalid' });
    for (const laneClass of ROUTING_LANE_CLASSES) {
      assert.equal(validateRoutingNote({ ...base, job: { class: laneClass } }, {}).ok, true, laneClass);
    }
    for (const need of ROUTING_NEEDS) {
      assert.equal(validateRoutingNote({ ...base, job: { need } }, {}).ok, true, need);
    }
  });

  it('a capability rule needs a route and a tool, and its verdict is forced to lacks', () => {
    const note = { key: 'routing/capability/openai/lacks/WebSearch', origin: 'capability', summary: 'openai lacks WebSearch', body: 'openai lacks WebSearch', route: 'openai', tool: 'WebSearch', verdict: 'fit' };
    const ok = validateRoutingNote(note, {});
    assert.equal(ok.ok, true);
    assert.equal(ok.note.routing.verdict, 'lacks');
    assert.equal(ok.note.routing.tool, 'WebSearch');
    assert.deepEqual(validateRoutingNote({ ...note, route: undefined }, {}), { ok: false, reason: 'route_required' });
    assert.deepEqual(validateRoutingNote({ ...note, tool: undefined }, {}), { ok: false, reason: 'tool_required' });
  });

  it('a summarized rule is refused unless the writer is the routing job', () => {
    const note = { key: 'routing/tl/m/class=design/unfit', origin: 'summarized', summary: 'x', body: 'x', verdict: 'unfit' };
    assert.deepEqual(validateRoutingNote(note, {}), { ok: false, reason: 'summarized_writer_refused' });
    assert.deepEqual(validateRoutingNote(note, { writer: 'claude' }), { ok: false, reason: 'summarized_writer_refused' });
    assert.equal(validateRoutingNote(note, { writer: ROUTING_RULES_JOB }).ok, true);
  });

  it('refuses an empty summary or body', () => {
    assert.deepEqual(validateRoutingNote({ ...base, summary: '   ' }, {}), { ok: false, reason: 'invalid_summary' });
    assert.deepEqual(validateRoutingNote({ ...base, body: '' }, {}), { ok: false, reason: 'invalid_body' });
  });
});

// ── the flag (ON unless '0') ───────────────────────────────────────────────────────────────
describe('MEMDA_ROUTING_RULES defaults ON and is refused at the door when off', () => {
  const before0 = process.env.MEMDA_ROUTING_RULES;
  after(() => {
    if (before0 === undefined) delete process.env.MEMDA_ROUTING_RULES;
    else process.env.MEMDA_ROUTING_RULES = before0;
  });

  it('is on with the flag unset, and off only at exactly 0', () => {
    delete process.env.MEMDA_ROUTING_RULES;
    assert.equal(routingRulesEnabled(), true);
    process.env.MEMDA_ROUTING_RULES = '1';
    assert.equal(routingRulesEnabled(), true);
    process.env.MEMDA_ROUTING_RULES = '0';
    assert.equal(routingRulesEnabled(), false);
    assert.deepEqual(
      validateRoutingNote({ key: 'k', origin: 'stated', summary: 'x', body: 'x' }, {}),
      { ok: false, reason: 'invalid_type' },
    );
  });
});

// ── the stated proof (the owner's own words, under the owner-routing scope) ────────────
describe('stated proof runs under the fixed owner-routing scope', () => {
  const SENTENCE = 'Send design work with web research to deepseek, not the default model.';
  const source = () => [{ source_id: 'mem-1', quote: SENTENCE, content: SENTENCE }];

  it('ROUTING_PROOF_SCOPE is the one fixed proof scope', () => {
    assert.deepEqual(ROUTING_PROOF_SCOPE, { kind: 'session', id: 'owner-routing' });
  });

  it('proves a plain stated rule sentence (no "across all sessions" phrase required)', () => {
    const result = routingProof({ body: SENTENCE, summary: SENTENCE, why: null, how_to_apply: null }, source());
    assert.equal(result.ok, true, `a plain stated routing sentence must be provable: ${JSON.stringify(result)}`);
    assert.equal(typeof result.value.assertion_fingerprint, 'string');
  });

  it('the same sentence under the stored GLOBAL scope is refused — why the proof scope is fixed', () => {
    const { validateWriteFidelity } = require('../brain/agent-memory-write-fidelity');
    const refused = validateWriteFidelity({ note: { body: SENTENCE, summary: SENTENCE }, scope: { kind: 'global', id: 'owner' }, sources: source() });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, 'global_not_generalized');
  });
});

// ── the store facade ────────────────────────────────────────────────────────────────────────────
describe('createRoutingNotes facade', () => {
  const WORDS = 'Send design work with web research to deepseek.';

  it('(key level): the same words twice produce the SAME note key, changed:false replayed as reused', async () => {
    const commit = stubCommit(null);
    const notes = createRoutingNotes({ commit, brain: stubBrain([]) });
    const first = await notes.writeStated({ text: WORDS, prefer: 'delegate', context: { session_id: 's1' } });
    assert.equal(first.ok, true);
    assert.equal(first.key, undefined); // the id/revision come from the door; the key rides the note
    const noteA = commit.calls[0].note;
    assert.equal(noteA.key, routingStatedKey(WORDS));
    assert.equal(noteA.type, ROUTING_TYPE);
    assert.equal(noteA.origin, 'stated');
    assert.deepEqual(noteA.scope, { ...ROUTING_SCOPE_GLOBAL });
    assert.equal(noteA.said, WORDS);
    // Second write of the same words -> the SAME key handed to the door (so the door replays one row).
    await notes.writeStated({ text: WORDS, prefer: 'delegate', context: { session_id: 's1' } });
    assert.equal(commit.calls[1].note.key, commit.calls[0].note.key);
  });

  it('a replay (changed:false) is reported reused', async () => {
    const commit = stubCommit({ ok: true, id: 'row-9', revision: 1, status: 'active', changed: false });
    const notes = createRoutingNotes({ commit, brain: stubBrain([]) });
    const result = await notes.writeStated({ text: WORDS });
    assert.equal(result.reused, true);
  });

  it('carries a ticket scope through, and refuses an unknown scope', async () => {
    const commit = stubCommit(null);
    const notes = createRoutingNotes({ commit, brain: stubBrain([]) });
    await notes.writeStated({ text: WORDS, scope: 'ticket', ticketId: 'ticket-7' });
    assert.deepEqual(commit.calls[0].note.scope, { kind: 'ticket', id: 'ticket-7' });
    assert.deepEqual(await notes.writeStated({ text: WORDS, scope: 'nope' }), { ok: false, reason: 'invalid_scope' });
    assert.deepEqual(await notes.writeStated({ text: '' }), { ok: false, reason: 'text_required' });
  });

  it('passes the door its source-custody evidence refs unmodified', async () => {
    const commit = stubCommit(null);
    const notes = createRoutingNotes({ commit, brain: stubBrain([]) });
    const refs = [{ source_id: 'mem-1', revision: 'r1', role: 'user', quote: WORDS }];
    await notes.writeStated({ text: WORDS, evidenceRefs: refs, context: { session_id: 's1' } });
    assert.equal(commit.calls[0].action, 'remember');
    assert.deepEqual(commit.calls[0].evidence, refs);
  });

  it('a stated rule is immutable: updateSummarized refuses it (stated_rule_immutable)', async () => {
    const row = routingRow({ id: 'k1', routing: { key: 'routing/stated/abc', origin: 'stated', text: WORDS } });
    const notes = createRoutingNotes({ commit: stubCommit(null), brain: stubBrain([row]) });
    assert.deepEqual(await notes.updateSummarized({ id: 'k1', expected_revision: 1, text: 'new' }), { ok: false, reason: 'stated_rule_immutable' });
  });

  it('forgetRoutingNote refuses a row that is not a routing rule (not_found)', async () => {
    const other = { id: 'k2', status: 'active', metadata_json: JSON.stringify({ agent_memory: { type: 'writing', scope_verified: true } }) };
    const notes = createRoutingNotes({ commit: stubCommit(null), brain: stubBrain([other]) });
    assert.deepEqual(await notes.forgetRoutingNote('k2'), { ok: false, reason: 'not_found' });
    assert.deepEqual(await notes.forgetRoutingNote('missing'), { ok: false, reason: 'not_found' });
  });

  it('listRoutingNotes keeps only active/disputed rows by default and reads them through routingView', () => {
    const rows = [
      routingRow({ id: 'a', status: 'active', routing: { key: 'routing/stated/a', origin: 'stated', text: 'A' } }),
      routingRow({ id: 'b', status: 'disputed', routing: { key: 'routing/stated/b', origin: 'stated', text: 'B' } }),
      routingRow({ id: 'c', status: 'retracted', routing: { key: 'routing/stated/c', origin: 'stated', text: 'C' } }),
      { id: 'w', status: 'active', metadata_json: JSON.stringify({ agent_memory: { type: 'writing', scope_verified: true } }) },
    ];
    const notes = createRoutingNotes({ commit: null, brain: stubBrain(rows) });
    assert.deepEqual(notes.listRoutingNotes().notes.map((n) => n.id).sort(), ['a', 'b']);
    assert.deepEqual(notes.listRoutingNotes({ statuses: ['retracted'] }).notes.map((n) => n.id), ['c']);
    assert.equal(isRoutingRow(rows[0]), true);
    assert.deepEqual(routingView(rows[0]).scope, { kind: 'global', id: 'owner' });
  });
});

// ── writeCell: ONE row per cell key, stated beats calibrated ────────────────────────
describe('writeCell upserts by key through the one door', () => {
  const cell = 'bugfix/recipe/ordinary';
  const cellKey = `routing/cell/${pairKey}/${cell}`;

  // A STATEFUL brain+commit pair: `remember` appends a row, `correct` rewrites the row in place — so a
  // second write on the SAME key is observable as ONE row carrying the newest payload.
  function stateful() {
    const rows = [];
    let next = 1;
    const brain = {
      getKnowledge: (id) => rows.find((row) => row.id === id) || null,
      getDb: () => ({ prepare: () => ({ all: () => rows }) }),
    };
    const commit = async (options) => {
      if (options.action === 'remember') {
        const id = `row-${next}`;
        next += 1;
        rows.push(routingRow({ id, routing: options.note, status: 'active' }));
        return { ok: true, id, revision: 1, status: 'active', changed: true };
      }
      if (options.action === 'correct') {
        const row = rows.find((entry) => entry.id === options.id);
        row.routing = options.note;
        const am = JSON.parse(row.metadata_json).agent_memory;
        row.metadata_json = JSON.stringify({ agent_memory: { ...am, key: options.note.key, routing: options.note } });
        return { ok: true, id: options.id, revision: 1, status: 'active', changed: true };
      }
      return { ok: true };
    };
    const calls = [];
    const recording = async (options) => { calls.push(options); return commit(options); };
    recording.calls = calls;
    return { rows, brain, commit: recording };
  }

  it('writes once, then CORRECTS in place — a re-run leaves one row carrying the newest counts', async () => {
    const { rows, brain, commit } = stateful();
    const notes = createRoutingNotes({ commit, brain });

    const first = await notes.writeCell({
      key: cellKey, cell, state: 'calibrated', lead: 'economy',
      counts: { n: 10, bad: 0, escapes: 0 }, text: 'Cell bugfix/recipe/ordinary takes the economy lead.',
    });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(commit.calls.length, 1);
    assert.equal(commit.calls[0].action, 'remember');
    assert.equal(commit.calls[0].note.key, cellKey);
    assert.equal(commit.calls[0].note.origin, 'calibrated', 'the note rides the calibrated origin');
    assert.equal(commit.calls[0].note.model, null, 'a cell rule names no model');
    assert.equal(commit.calls[0].note.job, cell, 'the job IS the cell string');
    assert.equal(commit.calls[0].note.verdict, 'calibrated');
    assert.equal(commit.calls[0].note.prefer, 'economy');

    const second = await notes.writeCell({
      key: cellKey, cell, state: 'demoted', lead: 'strong',
      counts: { n: 12, bad: 2, escapes: 0 }, text: 'Cell bugfix/recipe/ordinary is demoted to the strong lead.',
    });
    assert.equal(second.ok, true);
    assert.equal(commit.calls.length, 2);
    assert.equal(commit.calls[1].action, 'correct', 'the second write corrects the existing row, never duplicates');
    assert.equal(commit.calls[1].id, 'row-1', 'the correct names the row it rewrites');

    assert.equal(rows.length, 1, 'ONE row for the key');
    const stored = JSON.parse(rows[0].metadata_json).agent_memory.routing;
    assert.equal(stored.key, cellKey);
    assert.equal(stored.verdict, 'demoted', 'the newest state wins');
    assert.equal(stored.counts.n, 12, 'the newest counts win');
    assert.equal(stored.job, cell);
  });

  it('refuses a missing key or cell (cell_incomplete), writing nothing', async () => {
    const { commit, brain } = stateful();
    const notes = createRoutingNotes({ commit, brain });
    assert.deepEqual(await notes.writeCell({ cell, state: 'calibrated', lead: 'economy' }), { ok: false, reason: 'cell_incomplete' });
    assert.deepEqual(await notes.writeCell({ key: cellKey, state: 'calibrated', lead: 'economy' }), { ok: false, reason: 'cell_incomplete' });
    assert.equal(commit.calls.length, 0, 'an incomplete cell rule never reaches the door');
  });

  it('an owner-STATED rule on the key is refused UNTOUCHED — stated beats calibrated', async () => {
    const stated = routingRow({ id: 'k1', routing: { key: cellKey, origin: 'stated', text: 'Owner says so.' } });
    const commit = stubCommit(null);
    const notes = createRoutingNotes({ commit, brain: stubBrain([stated]) });

    const result = await notes.writeCell({ key: cellKey, cell, state: 'calibrated', lead: 'economy', counts: { n: 10 } });
    assert.deepEqual(result, { ok: false, reason: 'stated_rule_immutable' });
    assert.equal(commit.calls.length, 0, 'the stated row is never handed to the door');
    const untouched = JSON.parse(stated.metadata_json).agent_memory.routing;
    assert.equal(untouched.origin, 'stated');
    assert.equal(untouched.verdict, undefined, 'the stated payload is untouched');
  });
});

// ── The recall projection carries the cell ──────────────────────────────────────────
describe('noteProjectionForRow carries a cell rule’s string job and its key', () => {
  const { noteProjectionForRow } = require('../brain/agent-memory-recall');
  const cell = 'bugfix/recipe/ordinary';
  const cellKey = `routing/cell/${pairKey}/${cell}`;

  it('projects a CALIBRATED cell rule’s string job verbatim, and includes its key', () => {
    const row = routingRow({
      id: 'c1',
      routing: {
        key: cellKey, origin: 'calibrated', role: 'tl', model: null, job: cell, verdict: 'calibrated',
        prefer: 'economy', counts: { n: 17, bad: 0, escapes: 0 },
      },
    });
    const projected = noteProjectionForRow(row);
    assert.equal(projected.routing_rule, true);
    assert.equal(projected.key, cellKey, 'the code-derived key rides the projection');
    assert.equal(projected.job, cell, 'the CELL STRING is NOT flattened to {}');
    assert.equal(projected.origin, 'calibrated');
    assert.equal(projected.verdict, 'calibrated');
    assert.equal(projected.prefer, 'economy');
    assert.equal(projected.counts.n, 17);
  });

  it('projects a LEARNED rule’s object job exactly as before', () => {
    const key = 'routing/tl/example-model-a/class=design+need=web_research/unfit';
    const row = routingRow({
      id: 'l1',
      routing: {
        key, origin: 'summarized', role: 'tl', model: 'example-model-a',
        job: { class: 'design', need: 'web_research' }, verdict: 'unfit',
      },
    });
    const projected = noteProjectionForRow(row);
    assert.equal(projected.key, key);
    assert.deepEqual(projected.job, { class: 'design', need: 'web_research' }, 'an object job is unchanged');
    assert.equal(projected.origin, 'summarized');
    assert.equal(projected.verdict, 'unfit');
  });

  it('projects a CAPABILITY rule with no job as an empty object (the pre-existing shape)', () => {
    const key = 'routing/capability/openai/lacks/WebSearch';
    const row = routingRow({ id: 'p1', routing: { key, origin: 'capability', role: 'tl', model: null, route: 'openai', tool: 'WebSearch', job: {}, verdict: 'lacks' } });
    const projected = noteProjectionForRow(row);
    assert.equal(projected.key, key);
    assert.deepEqual(projected.job, {});
    assert.equal(projected.route, 'openai');
  });
});

// ── anti-goals (no keyword/cue lists, no hard-coded model names) ────────────────────────────
describe('anti-goals', () => {
  it('neither the tool nor the store keeps a vocabulary list of its own', () => {
    for (const rel of ['memory/routing-rule-tool.js', 'memory/routing-rules-store.js']) {
      const source = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
      assert.equal(/const\s+(LANE_CLASSES|NEEDS|PREFERENCES|ROLES)\s*=/.test(source), false, `${rel} defines no vocabulary of its own`);
    }
  });

  it('the tool gates lane_class/need on exactly the brain module vocabulary', () => {
    const tool = require('../memory/routing-rule-tool');
    assert.deepEqual(tool.resolveScope({ scope: 'global' }), { ok: true, scope: 'global', ticketId: null });
    assert.deepEqual(tool.resolveScope({}), { ok: true, scope: 'global', ticketId: null });
    assert.deepEqual(tool.resolveScope({ scope: 'ticket', ticket_id: 'ticket-1' }), { ok: true, scope: 'ticket', ticketId: 'ticket-1' });
    assert.deepEqual(tool.resolveScope({ scope: 'ticket' }), { ok: false, code: 'invalid_scope' });
    assert.deepEqual(tool.resolveScope({ scope: 'session', ticket_id: 'ticket-1' }), { ok: false, code: 'invalid_scope' });
    assert.deepEqual(tool.resolveStatuses(['active', 'nope', 'disputed']), ['active', 'disputed']);
    assert.equal(tool.resolveStatuses([]), null);
  });
});

// ── the measured rule's list fields and its veto ────────────────────

describe('measured list fields and the owner’s veto', () => {
  const tool = require('../memory/routing-rule-tool');
  const measuredKey = 'routing/measured/reviewer/bugfix/judgement/ordinary/tools=probe';
  const SUMMARY = 'Reviewer, bugfix/judgement/ordinary with tools=probe: prefer model-challenger over model-incumbent.';
  const payload = () => ({
    key: measuredKey, origin: 'measured', role: 'reviewer', job: 'bugfix/judgement/ordinary',
    condition_key: 'tools=probe', verdict: 'active', prefer: 'model-challenger',
    incumbent: { model: 'model-incumbent', route: '' },
    counts: { n: 24, excluded: 3, p_non_inferior: 0.99521, cost_ratio: 0.18 },
  });

  // A stateful brain+commit pair whose `forget` retracts the row — the store door's own veto path.
  function vetoStore() {
    const rows = [];
    let next = 1;
    const brain = {
      getKnowledge: (id) => rows.find((row) => row.id === id) || null,
      getDb: () => ({ prepare: () => ({ all: () => rows }) }),
    };
    const commit = async (options) => {
      if (options.action === 'remember') {
        const id = `row-${next}`;
        next += 1;
        rows.push(routingRow({ id, routing: options.note, status: 'active' }));
        return { ok: true, id, revision: 1, status: 'active', changed: true };
      }
      if (options.action === 'forget') {
        const row = rows.find((entry) => entry.id === options.id);
        if (row) row.status = 'retracted';
        return { ok: true, id: options.id, status: 'retracted' };
      }
      return { ok: true };
    };
    return { rows, brain, commit };
  }

  it('a measured note renders state, incumbent, prefer, n, excluded and the cost ratio', () => {
    const view = routingView(routingRow({ id: 'k1', routing: payload() }));
    assert.deepEqual(tool.measuredFieldsOf(view), {
      state: 'active',
      prefer: 'model-challenger',
      incumbent: { model: 'model-incumbent', route: '' },
      condition: 'tools=probe',
      n_judgeable: 24,
      excluded: 3,
      p_non_inferior: 0.99521,
      cost_ratio: 0.18,
    });
  });

  it('a RETRACTED measured note renders state `vetoed`; every other origin renders null', () => {
    const vetoed = routingView(routingRow({ id: 'k1', status: 'retracted', routing: payload() }));
    assert.equal(tool.measuredFieldsOf(vetoed).state, 'vetoed');
    for (const origin of ['stated', 'summarized', 'capability', 'calibrated']) {
      const view = routingView(routingRow({ id: 'k1', routing: { key: 'routing/x', origin } }));
      assert.equal(tool.measuredFieldsOf(view), null, `${origin} lists exactly as before`);
    }
    assert.equal(tool.measuredFieldsOf(null), null);
  });

  it('a missing counts block renders 0/n-a, never a fabricated number', () => {
    const view = routingView(routingRow({ id: 'k1', routing: { ...payload(), counts: null } }));
    assert.deepEqual(tool.measuredFieldsOf(view), {
      state: 'active', prefer: 'model-challenger', incumbent: { model: 'model-incumbent', route: '' },
      condition: 'tools=probe', n_judgeable: 0, excluded: 0, p_non_inferior: null, cost_ratio: null,
    });
  });

  it('remove retracts the measured rule — it lists vetoed and the door refuses the next write', async () => {
    const { brain, commit } = vetoStore();
    const notes = createRoutingNotes({ commit, brain });
    const write = () => notes.writeMeasured({
      key: measuredKey, role: 'reviewer', job: 'bugfix/judgement/ordinary', conditionKey: 'tools=probe',
      state: 'active', prefer: 'model-challenger', incumbent: { model: 'model-incumbent', route: '' },
      summary: SUMMARY, counts: { n: 24 }, rule: { text: SUMMARY },
    });
    assert.equal((await write()).ok, true, 'the rule is written once');

    const listed = notes.listRoutingNotes({ statuses: ['active', 'disputed', 'retracted'] }).notes;
    assert.equal(listed.length, 1, 'ONE row for the key');
    const removed = await notes.forgetRoutingNote(listed[0].id);
    assert.equal(removed.ok, true, JSON.stringify(removed));

    const after = notes.listRoutingNotes({ statuses: ['active', 'disputed', 'retracted'] }).notes;
    assert.equal(after[0].status, 'retracted');
    assert.equal(after[0].verdict, 'vetoed', 'the owner’s remove IS the veto');
    assert.equal(tool.measuredFieldsOf(after[0]).state, 'vetoed');

    // The next job fold on this key writes nothing — the door answers `vetoed`.
    assert.deepEqual(await write(), { ok: false, reason: 'vetoed' });
  });
});

// ── the `demoted` state the live-demotion step writes ──────────────────────────────
//
// The demotion is an ordinary measured write whose STATE is `demoted` — one of `RULE_STATES`
// (`MEASURED_STATES`), the same closed vocabulary the door validates. These pin that the production
// write path accepts it (the write the demotion step depends on) and that nothing invents a state
// outside that set.

describe('a `demoted` measured rule round-trips through the door', () => {
  const tool = require('../memory/routing-rule-tool');
  const measuredKey = 'routing/measured/worker/class=design/tools=probe';
  const SUMMARY = 'Worker, class=design with tools=probe: prefer model-challenger over model-incumbent.';
  const counts = { n: 24, quality_demotion: 'applied', roi_demotion: 'none', demotion: { reasons: ['quality'], redone: 2 } };

  // A stateful brain+commit pair whose `correct` overwrites the row in place — the fold's own upsert path.
  function liveStore() {
    const rows = [];
    let next = 1;
    const brain = {
      getKnowledge: (id) => rows.find((row) => row.id === id) || null,
      getDb: () => ({ prepare: () => ({ all: () => rows }) }),
    };
    const commit = async (options) => {
      if (options.action === 'remember') {
        const id = `row-${next}`;
        next += 1;
        rows.push(routingRow({ id, routing: options.note, status: 'active' }));
        return { ok: true, id, revision: 1, status: 'active', changed: true };
      }
      if (options.action === 'correct') {
        const row = rows.find((entry) => entry.id === options.id);
        const am = JSON.parse(row.metadata_json).agent_memory;
        row.metadata_json = JSON.stringify({ agent_memory: { ...am, routing: options.note } });
        return { ok: true, id: options.id, revision: 2, status: 'active', changed: true };
      }
      return { ok: true };
    };
    return { rows, brain, commit };
  }

  it('writes `demoted` (MEASURED_STATES’ own value), corrects in place, and lists the state', async () => {
    assert.ok(MEASURED_STATES.includes('demoted'), '`demoted` is the rule’s own state');
    const { brain, commit } = liveStore();
    const notes = createRoutingNotes({ commit, brain });
    const write = (state) => notes.writeMeasured({
      key: measuredKey, role: 'worker', job: 'class=design', conditionKey: 'tools=probe',
      state, prefer: 'model-challenger', incumbent: { model: 'model-incumbent', route: '' },
      summary: SUMMARY, counts, rule: { text: SUMMARY },
    });
    assert.equal((await write('active')).ok, true, 'the activation writes first');
    assert.equal((await write('demoted')).ok, true, 'the door accepts `demoted`');

    const listed = notes.listRoutingNotes({ statuses: ['active', 'disputed'] }).notes.filter((note) => note.key === measuredKey);
    assert.equal(listed.length, 1, 'ONE row for the key — the demotion corrects in place');
    assert.equal(listed[0].verdict, 'demoted');
    assert.equal(tool.measuredFieldsOf(listed[0]).state, 'demoted', 'the owner reads the demoted state');
    assert.equal(listed[0].counts.quality_demotion, 'applied', 'the demotion reading rides the stored counts');
  });

  it('refuses a state outside MEASURED_STATES (never mints a new vocabulary)', () => {
    const note = {
      key: measuredKey, type: ROUTING_TYPE, origin: 'measured', role: 'worker', model: null, route: null,
      job: 'class=design', condition_key: 'tools=probe', incumbent: { model: 'model-incumbent', route: '' },
      verdict: 'demoted', prefer: 'model-challenger', scope: { kind: 'global' },
      summary: SUMMARY, body: SUMMARY, counts, evidence: [],
    };
    assert.equal(validateRoutingNote(note, {}).ok, true);
    assert.deepEqual(validateRoutingNote({ ...note, verdict: 'paused' }, {}), { ok: false, reason: 'verdict_invalid' });
  });
});
