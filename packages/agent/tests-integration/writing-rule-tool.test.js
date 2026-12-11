'use strict';

// The `memda_writing_rule` core MCP tool through the REAL dispatch
// — mcp-server#executeTool -> memory/writing-pack.js#execute -> memory/writing-rule-tool.js — over a
// REAL temp brain, with proved owner prompts minted by the one owner-voice fixture's custody chain.
//
// It opens a real brain, so it lives in tests-integration/. The fixture owns its own temp data dir
// (never the live one), opens no port and starts no service. Every memda module is required INSIDE
// before(), after the env points at that dir: brain.js binds its data dir at load.

const { describe, it, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const { createOwnerVoiceFixture } = require('./helpers/owner-voice-fixture');

// One fixture per test FILE: node:test hooks bind to the file that registers them.
const fixture = createOwnerVoiceFixture();

const SESSION = 'ctm-rule-tool-session';
const OTHER_SESSION = 'ctm-rule-tool-session-other';

// A synthetic paragraph: a wrapped two-line sentence pair, so "the whole containing paragraph" is
// observably MORE than the quoted sentence — and a paragraph follows it, so a paragraph is never
// simply "the rest of the prompt" either.
const PARAGRAPH = 'Use plain words in examples, and lead with the point.\nAdd the next step at the end.';
const PROMPT = `Here is what I mean by my phrasing.\n\n${PARAGRAPH}\n\nCan you hold that for me?`;
const RULE_TEXT = 'Use plain words in examples';

// Words no retained prompt of this file carries: they can only ever be a pending request.
const UNPROVED_TEXT = 'Never open a reply with the word just';

const PENDING_KEY = 'writing-rules:pending';
const LAST_RUN_KEY = 'writing-rules:last_run';
const MAX_PENDING_ITEMS = 50;

let ruleTool = null;
let writingStore = null;
let notes = null;

// The tool is reached the way the server reaches it, with the caller identity on the transport
// context (`ctmSessionId`), exactly as lib/agent-memory-tools#callerSessionId reads it.
function call(args, context = { ctmSessionId: SESSION }) {
  return fixture.mcpServer.executeTool('memda_writing_rule', args, context);
}

function agentMemoryOf(id) {
  return JSON.parse(fixture.brain.getKnowledge(id).metadata_json).agent_memory;
}

function writingRowCount() {
  return fixture.brain.getDb().prepare(
    "SELECT COUNT(*) AS n FROM knowledge WHERE json_valid(metadata_json)"
    + " AND json_extract(metadata_json,'$.agent_memory.type') = 'writing'",
  ).get().n;
}

function pendingItems() {
  const raw = fixture.brain.getKv(PENDING_KEY);
  return typeof raw === 'string' && raw.trim() ? JSON.parse(raw) : [];
}

// A clean store per test: the fixture re-clones its own temp brain, so no test depends on the one
// before it. The handle it opens is closed once, in after().
function resetBrain() {
  fixture.freshBrainDb();
}

// The fixture mints a proved owner prompt through the real custody chain; production ALSO marks the
// rows its own subscriber ingested as CTM-origin in `conversation_projection_origins_v2`, which is the
// predicate the provenance registrar routes on (memory/projection-artifacts.js#isCtmOriginProjection).
// Without the mark the store refuses every write over the projection (`provenance_failed`) — the same
// setup tests-integration/helpers/agent-memory-recall-integrity-contracts.js performs — so the mark is
// part of the fixture, not part of what these tests are measuring.
function commitOwnerPrompt(sessionId, text) {
  fixture.commitProvedOwnerPrompt(sessionId, text);
  const db = fixture.brain.getDb();
  const keys = db.prepare(
    "SELECT stable_key FROM conversation_projection_v2 WHERE session_id = ? AND kind = 'user_prompt'",
  ).all(sessionId);
  const mark = db.prepare("INSERT OR REPLACE INTO conversation_projection_origins_v2(stable_key, origin) VALUES (?, 'ctm')");
  for (const row of keys) mark.run(row.stable_key);
}

// A projected prompt's OWN time is the `created_at_ms` column of
// `conversation_projection_v2` (memory/conversation-projection-v2.js:29, filled from CTM's item at
// :284). The fixture mints one fixed instant for every prompt, so the test moves it to the instant
// under test — the boundary the pending item's own `at` is compared against.
function setPromptTimes(sessionId, createdMs) {
  fixture.brain.getDb().prepare(
    "UPDATE conversation_projection_v2 SET created_at_ms = ? WHERE session_id = ? AND kind = 'user_prompt'",
  ).run(createdMs, sessionId);
}

// The two basis shapes a summarized rule carries (the same literals tests-integration/
// agent-memory-writing-store.test.js seeds through the facade's job path).
function measureBasis({ rows = 2000, to = '2026-11-18', surface = 'chat' } = {}) {
  return {
    kind: 'measure',
    population: { surface, rows, from: '2025-01-01', to, excluded_agent_drafted: true, exclusion: 'overlap' },
    measures: [{ name: 'words_per_sentence', p10: 8, p50: 14, p90: 24 }],
  };
}

function wordingBasis({ value = 0.82, decided = 40, surface = 'chat' } = {}) {
  return {
    kind: 'wording',
    population: { surface, rows: 240, from: '2025-01-01', to: '2026-11-18', excluded_agent_drafted: true, exclusion: 'exemplar_only' },
    support: { value, decided, pairs: 120 },
  };
}

before(() => {
  fixture.setup();
  fixture.freshBrainDb();
  const { brainWrite } = require('../loops/brain-write');
  ruleTool = require('../memory/writing-rule-tool');
  writingStore = require('../brain/agent-memory-writing');
  notes = writingStore.createWritingNotes({ brain: fixture.brain, commit: (options) => brainWrite('commitAgentMemory', options) });
});

after(() => {
  fixture.teardown();
});

describe('memda_writing_rule: set / list / remove over the real dispatch', () => {
  it('set stores the owner\'s own paragraph, proved against this session\'s retained prompt', async () => {
    resetBrain();
    commitOwnerPrompt(SESSION, PROMPT);

    const res = await call({ action: 'set', text: RULE_TEXT, applies_to: 'chat' });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.status, 'live');
    assert.equal(res.applies_to, 'chat');
    assert.equal(typeof res.id, 'string');

    const am = agentMemoryOf(res.id);
    assert.equal(am.summary, RULE_TEXT, 'the summary is the text exactly as it appears');
    assert.equal(am.body, PARAGRAPH, 'the body is the whole containing paragraph, byte for byte');
    assert.equal(am.origin, 'stated');
    assert.equal(am.applies_to.surface, 'chat');
    assert.equal(am.evidence[0].quote, PARAGRAPH);
    assert.equal(am.evidence[0].role, 'user');
    assert.match(am.evidence[0].source_id, /^conversation-v2:/);
    assert.equal(typeof am.evidence[0].revision, 'string');

    // A repeat of the same text on the same surface is the SAME rule (the store reuses the row).
    const again = await call({ action: 'set', text: RULE_TEXT, applies_to: 'chat' });
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(again.id, res.id);
    assert.equal(again.status, 'live');
    assert.equal(writingRowCount(), 1);
  });

  it('text no retained prompt carries stays pending, then promotes once the prompt is retained', async () => {
    resetBrain();

    const set = await call({ action: 'set', text: UNPROVED_TEXT, applies_to: 'email' });
    assert.equal(set.ok, true, JSON.stringify(set));
    assert.equal(set.status, 'pending_proof');
    assert.equal(set.applies_to, 'email');
    // The caller is told the rule is NOT stored yet, and why.
    assert.equal(set.detail, 'not_in_retained_prompts');
    assert.match(set.id, /^pending:[0-9a-f]{12}$/);
    assert.equal(writingRowCount(), 0, 'a pending request is not a stored rule');

    const pendingRow = pendingItems();
    assert.equal(pendingRow.length, 1);
    assert.deepEqual(
      { id: pendingRow[0].id, text: pendingRow[0].text, applies_to: pendingRow[0].applies_to, session_id: pendingRow[0].session_id },
      { id: set.id, text: UNPROVED_TEXT, applies_to: 'email', session_id: SESSION },
    );
    assert.equal(typeof pendingRow[0].at, 'string');

    // list renders it as pending_proof — never as a rule.
    const listed = await call({ action: 'list' });
    assert.equal(listed.ok, true);
    assert.equal(listed.rules.length, 1);
    assert.equal(listed.rules[0].id, set.id);
    assert.equal(listed.rules[0].status, 'pending_proof');
    assert.equal(listed.rules[0].summary, UNPROVED_TEXT);
    assert.equal(listed.rules[0].origin, 'stated');

    // The owner's words are retained afterwards; the NEXT tool call promotes it.
    commitOwnerPrompt(SESSION, `A voice note for you.\n\n${UNPROVED_TEXT}.\n\nCan you keep it?`);
    const afterPromotion = await call({ action: 'list' });
    const live = afterPromotion.rules.filter((rule) => rule.summary === UNPROVED_TEXT);
    assert.equal(live.length, 1);
    assert.equal(live[0].status, 'live');
    assert.equal(live[0].applies_to, 'email');
    assert.equal(pendingItems().length, 0, 'the promoted item is gone from the pending store');
    assert.equal(writingRowCount(), 1);
  });

  it('list reports stated and summarized rules with live / not_shown and filters by surface', async () => {
    resetBrain();
    commitOwnerPrompt(SESSION, PROMPT);

    const stated = await call({ action: 'set', text: RULE_TEXT, applies_to: 'chat' });
    assert.equal(stated.ok, true, JSON.stringify(stated));
    const measure = await notes.writeSummarized({
      summary: 'Aim for a median of 14 words a sentence, between 8 and 24, across 2000 messages.',
      how_to_apply: 'Split at the first comma.', surface: 'email', basis: measureBasis({ surface: 'email' }),
    });
    assert.equal(measure.ok, true, JSON.stringify(measure));
    const wording = await notes.writeSummarized({
      summary: 'Avoid the word "very".', how_to_apply: null, surface: 'document', basis: wordingBasis({ surface: 'document' }),
    });
    assert.equal(wording.ok, true, JSON.stringify(wording));
    const hidden = notes.setShown(wording.id, false);
    assert.equal(hidden.ok, true, JSON.stringify(hidden));

    const listed = await call({ action: 'list' });
    assert.equal(listed.ok, true);
    assert.equal(listed.last_run, null, 'no job has run yet');
    const byId = new Map(listed.rules.map((rule) => [rule.id, rule]));
    assert.equal(byId.size, 3);

    const statedView = byId.get(stated.id);
    assert.equal(statedView.status, 'live');
    assert.equal(statedView.origin, 'stated');
    assert.equal(statedView.applies_to, 'chat');
    assert.equal(statedView.how_to_apply, null);
    assert.equal(statedView.basis, null);
    assert.equal(typeof statedView.updated_at, 'string');

    const measureView = byId.get(measure.id);
    assert.equal(measureView.status, 'live');
    assert.equal(measureView.origin, 'summarized');
    assert.equal(measureView.applies_to, 'email');
    assert.equal(measureView.how_to_apply, 'Split at the first comma.');
    assert.equal(measureView.basis.kind, 'measure');
    assert.equal(measureView.basis.rows, 2000);
    assert.equal(measureView.basis.from, '2025-01-01');
    assert.equal(measureView.basis.to, '2026-11-18');
    assert.equal(measureView.basis.computed_at, null, 'the seeded basis carries no computed_at');
    assert.deepEqual(Object.keys(measureView.basis).sort(), ['computed_at', 'from', 'kind', 'rows', 'to']);

    assert.equal(byId.get(wording.id).status, 'not_shown');

    // The optional surface filter: that surface plus `all`.
    const chatOnly = await call({ action: 'list', applies_to: 'chat' });
    assert.deepEqual(chatOnly.rules.map((rule) => rule.id), [stated.id]);
    const emailOnly = await call({ action: 'list', applies_to: 'email' });
    assert.deepEqual(emailOnly.rules.map((rule) => rule.id), [measure.id]);

    // last_run is the value of the job's own key when it is present.
    fixture.brain.setKv(LAST_RUN_KEY, JSON.stringify({ at: '2026-11-18T06:00:00.000Z', promoted: 1 }));
    const withRun = await call({ action: 'list' });
    assert.equal(withRun.ok, true);
    assert.deepEqual(withRun.last_run, { at: '2026-11-18T06:00:00.000Z', promoted: 1 });
  });

  // `text` is one of the surfaces the owner can state a rule on. The rule is stored on
  // the `text` surface, and a list filtered to `text` returns it together with the `all` rules.
  it('set with applies_to text stores a stated text rule; list returns it and the all rules', async () => {
    resetBrain();
    commitOwnerPrompt(SESSION, PROMPT);
    const ALL_TEXT = 'Add the next step in one short closing line';
    commitOwnerPrompt(SESSION, `One more note about my phrasing.\n\n${ALL_TEXT}.\n\nHold that too.`);

    const text = await call({ action: 'set', text: RULE_TEXT, applies_to: 'text' });
    assert.equal(text.ok, true, JSON.stringify(text));
    assert.equal(text.applies_to, 'text');
    assert.equal(agentMemoryOf(text.id).applies_to.surface, 'text');

    const all = await call({ action: 'set', text: ALL_TEXT, applies_to: 'all' });
    assert.equal(all.ok, true, JSON.stringify(all));

    const listed = await call({ action: 'list', applies_to: 'text' });
    assert.equal(listed.ok, true);
    assert.deepEqual(listed.rules.map((rule) => rule.id).sort(), [text.id, all.id].sort(),
      'the text rule and the `all` rule, and nothing else');
    assert.equal(listed.rules.some((rule) => rule.applies_to === 'chat'), false);
  });

  it('remove of a live rule makes it absent from list, and a later set cannot bring it back', async () => {
    resetBrain();
    commitOwnerPrompt(SESSION, PROMPT);

    const stated = await call({ action: 'set', text: RULE_TEXT, applies_to: 'chat' });
    assert.equal(stated.ok, true, JSON.stringify(stated));

    const gone = await call({ action: 'remove', id: stated.id });
    assert.deepEqual(gone, { ok: true, id: stated.id });
    const listed = await call({ action: 'list' });
    assert.equal(listed.rules.some((rule) => rule.id === stated.id), false);
    assert.equal(writingRowCount(), 1, 'the forgotten row is retracted, never deleted');

    // The store refuses the same rule for good (its suppression record) — asserted, and never left
    // pending: `set` answers the refusal rather than parking it as a pending request (the pending
    // store is for words the prompt store cannot prove yet, not for words it refuses). The prompt is
    // still retained, so the refusal is the store's `suppressed_source` (the exact
    // source_id+revision pair the removal recorded); its sibling for a rule re-stated from elsewhere is
    // `resurrection_not_supported`, and both are the store's "never silently resurrect" reasons.
    const again = await call({ action: 'set', text: RULE_TEXT, applies_to: 'chat' });
    assert.equal(again.ok, false, JSON.stringify(again));
    assert.equal(again.code, 'suppressed_source', JSON.stringify(again));
    assert.equal(pendingItems().length, 0);
    assert.equal(writingRowCount(), 1, 'the refused re-set writes no new row');
  });

  it('another session\'s prompt, a non-human prompt, and an argument session never prove a rule', async () => {
    resetBrain();

    // (1) The words are retained for ANOTHER session: this caller's own store has no such prompt.
    commitOwnerPrompt(OTHER_SESSION, PROMPT);
    const foreign = await call({ action: 'set', text: RULE_TEXT, applies_to: 'chat' });
    assert.equal(foreign.ok, true, JSON.stringify(foreign));
    assert.equal(foreign.status, 'pending_proof');

    // `session_id` is a CLAIM, not an identity: passing the other session's id as an argument does
    // not prove the rule either.
    resetBrain();
    commitOwnerPrompt(OTHER_SESSION, PROMPT);
    const claimed = await call({ action: 'set', text: RULE_TEXT, applies_to: 'chat', session_id: OTHER_SESSION });
    assert.equal(claimed.ok, true, JSON.stringify(claimed));
    assert.equal(claimed.status, 'pending_proof');
    assert.equal(writingRowCount(), 0, 'the claimed session never authorized a write');

    // (2) A prompt of THIS session that is not the owner's (provenance flipped to the agent) never
    // proves a rule: the row is there, the custody is not.
    resetBrain();
    commitOwnerPrompt(SESSION, PROMPT);
    fixture.brain.getDb().prepare(
      "UPDATE conversation_projection_v2 SET provenance = 'agent' WHERE session_id = ? AND kind = 'user_prompt'",
    ).run(SESSION);
    const nonHuman = await call({ action: 'set', text: RULE_TEXT, applies_to: 'chat' });
    assert.equal(nonHuman.ok, true, JSON.stringify(nonHuman));
    assert.equal(nonHuman.status, 'pending_proof');
    assert.equal(writingRowCount(), 0);

    // The pending store is host-local and bounded, but a full store never refuses a new rule — see
    // the full-store test below, which is its own test.
  });

  it('an item whose session later retains a NEWER prompt without the words is dropped; an older one stays', async () => {
    resetBrain();

    const set = await call({ action: 'set', text: UNPROVED_TEXT, applies_to: 'chat' });
    assert.equal(set.status, 'pending_proof', JSON.stringify(set));
    const atMs = Date.parse(pendingItems()[0].at);

    // The session retains a prompt that does NOT carry the words. Its own time decides: the newest
    // retained prompt is the one the item's own turn produced only once a row NEWER than `at` exists.
    commitOwnerPrompt(SESSION, 'Something entirely different that I wrote down.');

    // (1) The prompt's own time is NOT later than the item's: the prompt that was current when the item
    // was made is not provably in yet, so the item stays pending. The comparison is strict.
    setPromptTimes(SESSION, atMs);
    assert.deepEqual(await ruleTool.promotePending({}), { ok: true, promoted: 0, still_pending: 1, dropped: 0 });
    setPromptTimes(SESSION, atMs - 1000);
    assert.deepEqual(await ruleTool.promotePending({}), { ok: true, promoted: 0, still_pending: 1, dropped: 0 });
    assert.equal(pendingItems().length, 1, 'the item is still waiting');

    // (2) A prompt NEWER than the item: ingestion is in order, so everything the session held when the
    // item was made is in — and the words are in none of it. The item is unprovable and is dropped.
    setPromptTimes(SESSION, atMs + 1000);
    assert.deepEqual(await ruleTool.promotePending({}), { ok: true, promoted: 0, still_pending: 0, dropped: 1 });
    assert.equal(pendingItems().length, 0, 'the unprovable item is gone');
    assert.equal(writingRowCount(), 0, 'a dropped item writes no rule');

    // And the drop is not silent: the next tool call reports the same counts through its own pass.
    const next = await call({ action: 'set', text: 'Never start with the word so' });
    assert.equal(next.status, 'pending_proof');
    assert.equal(pendingItems().length, 1);
  });

  it('a full pending store evicts its oldest item and reports it instead of refusing the new set', async () => {
    resetBrain();
    for (let index = 0; index < MAX_PENDING_ITEMS; index += 1) {
      const filled = await call({ action: 'set', text: `Rule number ${index} about how I write` });
      assert.equal(filled.status, 'pending_proof', JSON.stringify(filled));
    }
    assert.equal(pendingItems().length, MAX_PENDING_ITEMS);
    const oldest = pendingItems()[0];

    const overflow = await call({ action: 'set', text: 'One rule past the pending store limit' });
    assert.equal(overflow.ok, true, JSON.stringify(overflow));
    assert.equal(overflow.status, 'pending_proof');
    assert.equal(overflow.detail, 'not_in_retained_prompts');
    assert.equal(overflow.evicted, oldest.id, 'the evicted id is reported, never silent');
    assert.equal(pendingItems().length, MAX_PENDING_ITEMS, 'the store stays at its bound');
    assert.equal(pendingItems().some((item) => item.id === oldest.id), false, 'the oldest item is gone');
    assert.equal(pendingItems().some((item) => item.id === overflow.id), true, 'the new rule took its place');
    assert.equal(writingRowCount(), 0);
  });

  it('bad input is refused with the documented codes and writes nothing', async () => {
    resetBrain();
    commitOwnerPrompt(SESSION, PROMPT);

    assert.deepEqual(await call({ action: 'shout', text: RULE_TEXT }), { ok: false, code: 'invalid_action' });
    assert.deepEqual(await call({}), { ok: false, code: 'invalid_action' });
    assert.deepEqual(await call({ action: 'set' }), { ok: false, code: 'text_required' });
    assert.deepEqual(await call({ action: 'set', text: 'short' }), { ok: false, code: 'text_required' });
    assert.deepEqual(await call({ action: 'set', text: RULE_TEXT, applies_to: 'slack' }), { ok: false, code: 'invalid_applies_to' });
    assert.deepEqual(await call({ action: 'list', applies_to: 'slack' }), { ok: false, code: 'invalid_applies_to' });
    assert.deepEqual(await call({ action: 'remove' }), { ok: false, code: 'id_required' });
    assert.equal(writingRowCount(), 0, 'a refused call writes no row');
    assert.equal(pendingItems().length, 0, 'and no pending item');

    // A pending id can be removed before it is ever proved.
    const pending = await call({ action: 'set', text: UNPROVED_TEXT });
    assert.equal(pending.status, 'pending_proof');
    assert.deepEqual(await call({ action: 'remove', id: pending.id }), { ok: true, id: pending.id });
    assert.equal(pendingItems().length, 0);
    assert.deepEqual(await call({ action: 'remove', id: pending.id }), { ok: false, code: 'not_found' });
  });

  it('promotePending is exported and reports its three counts', async () => {
    resetBrain();
    const pending = await call({ action: 'set', text: UNPROVED_TEXT, applies_to: 'email' });
    assert.equal(pending.status, 'pending_proof');

    const before = await ruleTool.promotePending({});
    assert.deepEqual(before, { ok: true, promoted: 0, still_pending: 1, dropped: 0 });

    commitOwnerPrompt(SESSION, `A voice note for you.\n\n${UNPROVED_TEXT}.\n\nCan you keep it?`);
    const after = await ruleTool.promotePending({});
    assert.deepEqual(after, { ok: true, promoted: 1, still_pending: 0, dropped: 0 });
    assert.equal(writingRowCount(), 1);
  });
});

describe('memda_writing_rule with MEMDA_WRITING_RULES=0', () => {
  let prevFlag = null;

  before(() => {
    prevFlag = process.env.MEMDA_WRITING_RULES;
    process.env.MEMDA_WRITING_RULES = '0';
  });

  after(() => {
    if (prevFlag === undefined) delete process.env.MEMDA_WRITING_RULES;
    else process.env.MEMDA_WRITING_RULES = prevFlag;
  });

  it('every action answers writing_rules_off and nothing is written', async () => {
    resetBrain();
    commitOwnerPrompt(SESSION, PROMPT);

    assert.deepEqual(await call({ action: 'set', text: RULE_TEXT, applies_to: 'chat' }), { ok: false, code: 'writing_rules_off' });
    assert.deepEqual(await call({ action: 'list' }), { ok: false, code: 'writing_rules_off' });
    assert.deepEqual(await call({ action: 'remove', id: 'anything' }), { ok: false, code: 'writing_rules_off' });
    assert.deepEqual(await call({ action: 'nonsense' }), { ok: false, code: 'writing_rules_off' });
    assert.equal(writingRowCount(), 0);
    assert.equal(pendingItems().length, 0, 'the pending store is never touched while the type is off');
  });
});

// ------------------------------------------------------------------------------------------------
// The `memda_routing_rule` tool through the REAL
// dispatch — mcp-server#executeTool -> memory/writing-pack.js#execute -> memory/routing-rule-tool.js.
//
// The CONTRACT refusals are measured first: the flag, the closed vocabulary (model_unknown /
// lane_class_invalid / need_invalid / prefer_invalid), the caller identity and the owner-word proof
// (text_not_owner_words), all of which run BEFORE any write. A successful STATED routing write then
// reaches the `routing` branch at brain/agent-memory.js's write door — one ACTIVE row under
// the code-derived key — which the block below measures end to end.
const ROUTING_MODEL = 'fake-model-x';
const ROUTING_RULE_TEXT = 'Route example lanes that need a lookup to the quick model';
// The synthetic paragraph carrying the routing words verbatim (a prefix of the first sentence, as
// the writing fixture's RULE_TEXT is), so the owner-word proof locates it and the door accepts it.
const ROUTING_PARAGRAPH = 'Route example lanes that need a lookup to the quick model.\nKeep risky lanes on the careful model.';
const ROUTING_PROMPT = `Here is how I want the lanes routed.\n\n${ROUTING_PARAGRAPH}\n\nHold that for me.`;

function callRouting(args, context = { ctmSessionId: SESSION }) {
  return fixture.mcpServer.executeTool('memda_routing_rule', args, context);
}

function routingRowCount() {
  return fixture.brain.getDb().prepare(
    "SELECT COUNT(*) AS n FROM knowledge WHERE json_valid(metadata_json)"
    + " AND json_extract(metadata_json,'$.agent_memory.type') = 'routing'",
  ).get().n;
}

describe('memda_routing_rule: flag, closed vocabulary and the owner-word proof', () => {
  it('is served by the contract, beside memda_writing_rule', () => {
    const { MCP_TOOLS } = require('../mcp-contract');
    const tool = MCP_TOOLS.find((entry) => entry.name === 'memda_routing_rule');
    assert.ok(tool, 'memda_routing_rule is registered in the contract');
    assert.deepEqual(tool.inputSchema.properties.action.enum, ['set', 'list', 'remove']);
    assert.ok(tool.outputSchema, 'it carries an output schema');
  });

  it('refuses an unknown action and a too-short text before anything else', async () => {
    resetBrain();
    assert.deepEqual(await callRouting({ action: 'nonsense' }), { ok: false, code: 'invalid_action' });
    assert.deepEqual(await callRouting({ action: 'set', text: 'short' }), { ok: false, code: 'text_required' });
  });

  it('refuses each argument outside its closed vocabulary', async () => {
    resetBrain();
    const base = { action: 'set', text: ROUTING_RULE_TEXT };
    assert.deepEqual(await callRouting({ ...base, prefer: 'always' }), { ok: false, code: 'prefer_invalid' });
    assert.deepEqual(await callRouting({ ...base, model: '   ' }), { ok: false, code: 'model_unknown' });
    assert.deepEqual(await callRouting({ ...base, lane_class: 'nope' }), { ok: false, code: 'lane_class_invalid' });
    assert.deepEqual(await callRouting({ ...base, need: 'telepathy' }), { ok: false, code: 'need_invalid' });
    assert.deepEqual(await callRouting({ ...base, scope: 'session' }), { ok: false, code: 'invalid_scope' });
    assert.deepEqual(await callRouting({ ...base, scope: 'ticket' }), { ok: false, code: 'invalid_scope' });
  });

  it('refuses an unresolved caller identity', async () => {
    resetBrain();
    assert.deepEqual(
      await callRouting({ action: 'set', text: ROUTING_RULE_TEXT }, {}),
      { ok: false, code: 'caller_unresolved' },
    );
  });

  it('set with words in NO retained prompt of the calling session is refused text_not_owner_words', async () => {
    resetBrain();
    commitOwnerPrompt(SESSION, PROMPT); // a retained prompt that does NOT contain the routing words
    assert.deepEqual(
      await callRouting({ action: 'set', text: ROUTING_RULE_TEXT, model: ROUTING_MODEL, lane_class: 'design', need: 'web_research' }),
      { ok: false, code: 'text_not_owner_words' },
    );
    assert.equal(routingRowCount(), 0, 'nothing is written when the owner words cannot be proved');
  });

  it('list answers an empty set on a clean brain and remove requires an id', async () => {
    resetBrain();
    assert.deepEqual(await callRouting({ action: 'list' }), { ok: true, rules: [] });
    assert.deepEqual(await callRouting({ action: 'remove' }), { ok: false, code: 'id_required' });
  });
});

describe('memda_routing_rule: the stated path writes ONE owner-worded row', () => {
  const ARGS = { action: 'set', text: ROUTING_RULE_TEXT, model: ROUTING_MODEL, lane_class: 'design', need: 'web_research' };

  it('set -> one active/routing/stated row under the code-derived key', async () => {
    resetBrain();
    commitOwnerPrompt(SESSION, ROUTING_PROMPT);
    const expectedKey = writingStore.routingStatedKey(ROUTING_RULE_TEXT);

    const first = await callRouting({ ...ARGS });
    assert.equal(first.ok, true, `the stated write was refused: ${first.code || ''}`);
    assert.equal(first.key, expectedKey);
    assert.equal(first.status, 'live');
    assert.equal(routingRowCount(), 1, 'exactly one routing row is written');

    const stored = agentMemoryOf(first.id);
    assert.equal(stored.type, 'routing');
    assert.equal(stored.key, expectedKey);
    assert.equal(stored.origin, 'stated');
    assert.equal(stored.said, ROUTING_RULE_TEXT, "the owner's own words are stored verbatim");
    assert.equal(stored.routing.origin, 'stated');
    assert.equal(stored.routing.job.class, 'design');
    assert.equal(stored.routing.job.need, 'web_research');
    assert.equal(stored.routing.model, ROUTING_MODEL);
    assert.equal(fixture.brain.getKnowledge(first.id).status, 'active');

    // The SAME words a second time is a REPLAY — one row, the same key, the revision unchanged.
    const second = await callRouting({ ...ARGS });
    assert.equal(second.ok, true);
    assert.equal(second.duplicate, true, 'the replay is reported, not silently re-inserted');
    assert.equal(second.id, first.id);
    assert.equal(second.key, expectedKey);
    assert.equal(routingRowCount(), 1, 'the same words never mint a second row');
    assert.equal(agentMemoryOf(second.id).revision, 1);

    // `list` returns the stored rule; `remove` retracts it and the default list drops it.
    const listed = await callRouting({ action: 'list' });
    assert.equal(listed.ok, true);
    assert.equal(listed.rules.length, 1);
    assert.equal(listed.rules[0].key, expectedKey);
    assert.equal(listed.rules[0].origin, 'stated');

    assert.deepEqual(await callRouting({ action: 'remove', id: first.id }), { ok: true, id: first.id });
    assert.equal(fixture.brain.getKnowledge(first.id).status, 'retracted');
    assert.deepEqual((await callRouting({ action: 'list' })).rules, []);
    const retracted = await callRouting({ action: 'list', status: ['retracted'] });
    assert.equal(retracted.rules.length, 1);
    assert.equal(retracted.rules[0].key, expectedKey);
  });
});

describe('routing store facade: capability and summarized notes persist and read back', () => {
  let routing = null;

  before(() => {
    const { brainWrite } = require('../loops/brain-write');
    routing = require('../memory/routing-rules-store').createRoutingNotes({
      brain: fixture.brain, commit: (options) => brainWrite('commitAgentMemory', options),
    });
  });

  it('writeCapability persists one active routing row keyed by route and tool', async () => {
    resetBrain();
    const result = await routing.writeCapability({ route: '/repo/w', tool: 'web_search', text: 'This route cannot search the web yet' });
    assert.equal(result.ok, true, `capability write refused: ${result.reason || ''}`);
    const am = agentMemoryOf(result.id);
    assert.equal(am.type, 'routing');
    assert.equal(am.origin, 'capability');
    assert.equal(am.key, writingStore.routingCapabilityKey({ route: '/repo/w', tool: 'web_search' }));
    assert.equal(am.routing.verdict, 'lacks');
    assert.equal(am.routing.tool, 'web_search');
    assert.equal(fixture.brain.getKnowledge(result.id).status, 'active');
    assert.ok(routing.listRoutingNotes({}).notes.some((note) => note.id === result.id));
  });

  it('writeSummarized persists one active routing row keyed by role/model/job/verdict', async () => {
    resetBrain();
    const result = await routing.writeSummarized({
      role: 'tl', model: ROUTING_MODEL, laneClass: 'design', need: 'web_research', verdict: 'unfit',
      text: 'The quick model is unfit for example lanes that need a lookup',
    });
    assert.equal(result.ok, true, `summarized write refused: ${result.reason || ''}`);
    const am = agentMemoryOf(result.id);
    assert.equal(am.type, 'routing');
    assert.equal(am.origin, 'summarized');
    assert.equal(am.key, writingStore.routingKey({
      role: 'tl', model: ROUTING_MODEL, jobKey: writingStore.routingJobKey({ laneClass: 'design', need: 'web_research' }), verdict: 'unfit',
    }));
    assert.equal(am.routing.verdict, 'unfit');
    assert.equal(am.routing.job.class, 'design');
    assert.equal(am.routing.job.need, 'web_research');
    assert.equal(fixture.brain.getKnowledge(result.id).status, 'active');
    assert.ok(routing.listRoutingNotes({}).notes.some((note) => note.id === result.id));
  });
});

describe('memda_routing_rule with MEMDA_ROUTING_RULES=0', () => {
  let prevFlag = null;

  before(() => {
    prevFlag = process.env.MEMDA_ROUTING_RULES;
    process.env.MEMDA_ROUTING_RULES = '0';
  });

  after(() => {
    if (prevFlag === undefined) delete process.env.MEMDA_ROUTING_RULES;
    else process.env.MEMDA_ROUTING_RULES = prevFlag;
  });

  it('every action answers routing_rules_off and nothing is written', async () => {
    resetBrain();
    commitOwnerPrompt(SESSION, PROMPT);

    assert.deepEqual(await callRouting({ action: 'set', text: ROUTING_RULE_TEXT }), { ok: false, code: 'routing_rules_off' });
    assert.deepEqual(await callRouting({ action: 'list' }), { ok: false, code: 'routing_rules_off' });
    assert.deepEqual(await callRouting({ action: 'remove', id: 'anything' }), { ok: false, code: 'routing_rules_off' });
    assert.equal(routingRowCount(), 0);
  });
});

// ------------------------------------------------------------------------------------------------
// The `routing` knowledge TYPE through the
// POPULATION read-through. `agent_memory.recall` gained one OPTIONAL closed `type` filter: it can only
// NARROW the candidate set the proved caller already reaches (never widen it), a value outside the
// store's closed TYPES is refused at the wire boundary rather than forwarded into an unfiltered read,
// and a request WITHOUT the field is byte for byte what it always was.
//
// It runs on the same fixture brain as the rest of this file. The member-side machinery is the shape
// tests-integration/population-readthrough-read-surfaces.test.js wires: a stand-in CTM that answers the status
// read and forwards every read to the REAL home dispatcher over the fixture brain, so the box recall
// and the home answer below are the production functions, not a re-implementation.
const POP_SESSION = 'ctm-population-member';
const POP_PROVIDER = 'provider-population';
const POP_REPO = '/repo/population';
const POP_QUERY = 'example lanes lookup quick model';
const POP_PRIMARY = 'ctm-hub-fixture';
const POP_MEMBER = 'ctm-box-fixture';
const POP_DIGEST = 'digest-population-a';
const POP_TOKEN = 'ctm-population-token';
const WIRE_PAYLOAD_KEYS = ['allow_global', 'limit', 'memory_repository_id', 'query', 'repository_id', 'session_id', 'type'];

describe('the routing type through the population read-through', () => {
  let readthrough = null;
  let storageReads = null;
  let popTools = null;
  let popRecall = null;
  let popBriefing = null;
  let popBrainWrite = null;
  let popBrain = null;

  before(() => {
    readthrough = require('../memory/population-readthrough');
    storageReads = require('../memory/population-storage-reads');
    popTools = require('../lib/agent-memory-tools');
    popRecall = require('../brain/agent-memory-recall');
    popBriefing = require('../context/agent-memory-briefing');
    popBrainWrite = require('../loops/brain-write').brainWrite;
    popBrain = require('../brain');
  });

  afterEach(() => { readthrough._resetForTests(); });

  // The stored routing rule the block above proves: written through the REAL tool, so its scope
  // (`global`/owner), key and origin are exactly what production writes.
  async function writeStatedRoutingRule() {
    commitOwnerPrompt(SESSION, ROUTING_PROMPT);
    const result = await callRouting({
      action: 'set', text: ROUTING_RULE_TEXT, model: ROUTING_MODEL, lane_class: 'design', need: 'web_research',
    });
    assert.equal(result.ok, true, `the stated routing write was refused: ${result.code || ''}`);
    return result;
  }

  // The CONTROL: a preference note carrying the SAME owner words, written through the real store. With
  // no type it is served like any other note; with `type:'routing'` it must not be — which is what makes
  // the filter observable rather than a difference in reachability.
  async function writePreferenceControl() {
    const content = ROUTING_PARAGRAPH;
    const memory = popBrain.insertMemory({
      source: 'memda-chat', memory_type: 'user_message', content, timestamp: '2026-05-01T10:00:00.000Z',
    });
    const row = popBrain.getMemory(memory.id);
    const { hashSourceContent } = require('../brain/agent-memory-evidence');
    const result = await popBrainWrite('commitAgentMemory', {
      action: 'remember',
      note: {
        key: 'lane-preference', type: 'preference', summary: content, body: content,
        scope: { kind: 'repository', id: POP_REPO },
      },
      evidence: [{ source_id: memory.id, revision: hashSourceContent(row.content), role: 'user', quote: content }],
      context: { session_id: POP_SESSION, repository_id: POP_REPO, allow_global: false, native_memory: null },
    });
    assert.equal(result.ok, true, `the preference control write was refused: ${JSON.stringify(result)}`);
    return result;
  }

  // The wire envelope the box sends, with the one optional field under test.
  function recallRequest(extra = {}) {
    return {
      v: 1,
      operation: 'agent_memory.recall',
      payload: { query: POP_QUERY, limit: 10, session_id: POP_SESSION, repository_id: POP_REPO, allow_global: true, ...extra },
    };
  }

  function statusBody() {
    return {
      ok: true,
      runtime: { configured: true, self: POP_MEMBER, roots: [POP_PRIMARY], assignmentDigest: POP_DIGEST, revision: 3 },
    };
  }

  function jsonTransport(status, body) {
    return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
  }

  /** A stand-in CTM: answers the local status read, forwards every read to the REAL home dispatcher. */
  function createStandInCtm({ homeStore = null } = {}) {
    const state = { calls: [] };
    async function fetchStub(target, init = {}) {
      const parsed = new URL(String(target));
      const body = init.body ? JSON.parse(init.body) : null;
      state.calls.push({ method: init.method, path: parsed.pathname, body });
      if (parsed.pathname === '/api/population/status') return jsonTransport(200, statusBody());
      if (parsed.pathname !== '/api/population/read') throw new Error(`unexpected path ${parsed.pathname}`);
      const outcome = await storageReads.dispatchPopulationRead(body, homeStore ? { recallAgentMemory: homeStore } : {});
      return outcome.ok
        ? jsonTransport(200, { ok: true, operation: outcome.operation, result: outcome.result, assignmentDigest: POP_DIGEST })
        : jsonTransport(outcome.status || 500, { ok: false, code: outcome.code });
    }
    return { state, fetch: fetchStub, reads: () => state.calls.filter((call) => call.method === 'POST') };
  }

  function installClient(ctm) {
    return readthrough.configureForTests({
      fetch: ctm.fetch, baseUrl: 'http://127.0.0.1:3456', token: POP_TOKEN,
      now: () => Date.now(), env: { MEMDA_POOL_MEMORY_FANOUT: '0' },
    });
  }

  // The dependency bundle lib/agent-memory-tools runs on, with a counted (EMPTY) local replica: the
  // counter proves which side answered, because a home answer never consults the box's own store.
  function makePopDeps() {
    const counts = { local: 0, scopes: 0 };
    return {
      counts,
      deps: {
        ctmContextClient: {
          agentMemoryScope: async () => {
            counts.scopes += 1;
            return {
              ok: true, session_id: POP_SESSION, provider_session_id: POP_PROVIDER,
              repository_id: POP_REPO, process_generation: 1, client: 'claude',
            };
          },
        },
        recall: {
          recallAgentMemory: async () => { counts.local += 1; return { status: 'empty', notes: [], diagnostics: [], observation: null }; },
          readAgentMemory: (args) => { counts.local += 1; return popRecall.readAgentMemory(args); },
        },
        brainWrite: (action, options) => popBrainWrite(action, options),
        briefing: popBriefing,
        readthrough,
      },
    };
  }

  const recallThrough = (deps, args) => popTools.executeRecall(deps, { parent_agent_session_id: POP_SESSION, query: POP_QUERY, ...args }, {});

  it('the home serves the routing row for {type:\'routing\'}, labelled routing_rule', async () => {
    resetBrain();
    const rule = await writeStatedRoutingRule();

    const outcome = await storageReads.dispatchPopulationRead(recallRequest({ type: 'routing' }));
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
    assert.equal(outcome.result.status, 'ok');
    const notes = outcome.result.notes;
    assert.equal(notes.length, 1, 'only the routing rule answers a typed recall');
    assert.equal(notes[0].id, rule.id);
    assert.equal(notes[0].routing_rule, true);
    assert.equal(notes[0].owner_assertion, undefined, 'a stored rule is never labelled an owner assertion');
    assert.equal(notes[0].kind, 'routing');
    assert.equal(notes[0].origin, 'stated');
    assert.equal(notes[0].said, ROUTING_RULE_TEXT, "the owner's own words travel with the rule");
    assert.equal(notes[0].model, ROUTING_MODEL);
    assert.equal(notes[0].role, 'tl');
    assert.deepEqual(notes[0].job, { class: 'design', need: 'web_research' });
    assert.equal(notes[0].verdict, null);
    assert.equal(notes[0].prefer, null);
  });

  it('{type:\'routing\'} only NARROWS — the untyped recall still serves the same-words note', async () => {
    resetBrain();
    const rule = await writeStatedRoutingRule();
    const control = await writePreferenceControl();

    const typed = await storageReads.dispatchPopulationRead(recallRequest({ type: 'routing' }));
    assert.equal(typed.ok, true);
    assert.deepEqual(typed.result.notes.map((entry) => entry.id), [rule.id], 'the typed recall is the routing row alone');

    const untyped = await storageReads.dispatchPopulationRead(recallRequest());
    assert.equal(untyped.ok, true);
    const ids = untyped.result.notes.map((entry) => entry.id);
    assert.ok(ids.includes(control.id), 'without a type the same words ARE served — the type is what excluded them');
    assert.ok(ids.includes(rule.id));
  });

  it('a member-box recall with {type:\'routing\'} carries the filter and returns the HOME\'s row', async () => {
    resetBrain();
    const rule = await writeStatedRoutingRule();

    const seen = [];
    const ctm = createStandInCtm({ homeStore: (args) => { seen.push(args); return popRecall.recallAgentMemory(args); } });
    installClient(ctm);
    const { deps, counts } = makePopDeps();
    const result = await recallThrough(deps, { type: 'routing' });

    assert.equal(result.status, 'ok', JSON.stringify(result));
    assert.deepEqual(result.included_ids, [rule.id], "the HOME's routing rule is the answer");
    assert.match(result.prompt_context, /Route example lanes that need a lookup to the quick model/);
    assert.equal(counts.local, 0, 'a home answer never consults the box replica');
    assert.equal(seen.length, 1, 'the home ran its own recall exactly once');
    assert.equal(seen[0].type, 'routing', 'the home received the filter');
    assert.equal(seen[0].identity.session_id, POP_SESSION);
    assert.equal(seen[0].identity.allow_global, true);
    assert.equal('type' in seen[0].identity, false, 'the filter is an argument, never part of the identity');

    assert.equal(ctm.reads().length, 1, 'exactly one read-through request, no retry');
    const body = ctm.reads()[0].body;
    assert.equal(body.operation, 'agent_memory.recall');
    assert.deepEqual(Object.keys(body.payload).sort(), WIRE_PAYLOAD_KEYS, 'the closed projection, plus the one optional filter');
    assert.equal(body.payload.type, 'routing');
    assert.equal(result.partial, undefined, 'the home answered: no partial marker');
  });

  it('an UNTYPED member recall puts no type on the wire (today\'s bytes)', async () => {
    resetBrain();
    const rule = await writeStatedRoutingRule();

    const ctm = createStandInCtm();
    installClient(ctm);
    const { deps } = makePopDeps();
    const result = await recallThrough(deps, {});

    assert.equal(result.status, 'ok', JSON.stringify(result));
    assert.ok(result.included_ids.includes(rule.id), 'the untyped recall reaches the rule as it always did');
    const body = ctm.reads()[0].body;
    assert.equal('type' in body.payload, false, 'an untyped recall sends exactly the payload it always has');
    assert.deepEqual(
      Object.keys(body.payload).sort(),
      WIRE_PAYLOAD_KEYS.filter((key) => key !== 'type'),
    );
  });

  it('the home refuses a type outside the closed set at the wire boundary', async () => {
    resetBrain();
    assert.deepEqual(
      await storageReads.dispatchPopulationRead(recallRequest({ type: 'nonsense' })),
      { ok: false, code: 'population_read_payload_invalid', status: 400, field: 'type' },
    );
  });

  it('the tool layer refuses an unknown type before any store or wire work', async () => {
    resetBrain();
    const ctm = createStandInCtm();
    installClient(ctm);
    const { deps, counts } = makePopDeps();

    const result = await recallThrough(deps, { type: 'nonsense' });
    assert.equal(result.status, 'refused');
    assert.equal(result.reason, 'invalid_type');
    assert.deepEqual(result.diagnostics, [{ code: 'invalid_type' }]);
    assert.equal(counts.local, 0, 'the store is never consulted');
    assert.equal(ctm.reads().length, 0, 'nothing is dialled');
  });

  it('the tool layer\'s closed type set is pinned to the store\'s own TYPES', () => {
    assert.deepEqual(popTools.RECALL_TYPES, writingStore.TYPES);
    assert.deepEqual([...writingStore.TYPES], ['writing', 'routing']);
  });
});


// Regression: a live lead/EM session calling `memda_routing_rule {action:'set'}` through the stdio MCP
// proxy was refused `caller_unresolved`, while its program tools and `memda_delegate_implementation`
// resolved the same session. The proxy injects `parent_agent_session_id` only for tools in
// llm/worker-mcp-routing.js#CALLER_IDENTITY_TOOLS, the owner-words tools were not on it, and the MCP
// door never fills `context.ctmSessionId` — the tests above pass that context by hand, which no real
// transport does. These drive the SAME path a stdio client takes: the proxy rewrites the tools/call
// message, then the daemon dispatches the rewritten arguments with an EMPTY transport context.
// The prompt and session ids are synthetic.
describe('memda_routing_rule resolves a live stdio caller (proxy-injected identity)', () => {
  const CALLER = 'ctm-synthetic-lead-session';
  const CALLER_RULE = 'use the example model for review workers';
  const CALLER_PROMPT = `Quick routing note.\n\n${CALLER_RULE}, every time.\n\nThanks.`;
  const routing = () => require('../llm/worker-mcp-routing');

  async function viaProxy(name, args, proxyCaller) {
    const message = routing().attachDelegateCallerContext(
      { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args } }, proxyCaller,
    );
    return fixture.mcpServer.executeTool(name, message.params.arguments, {});
  }

  it('the owner-words tools are on the proxy identity gate, off the bearer-gated door', () => {
    for (const name of ['memda_routing_rule', 'memda_writing_rule', 'memda_writing_check', 'memda_claim_state', 'memda_fact']) {
      assert.ok(routing().CALLER_IDENTITY_TOOLS.has(name), `${name} carries the proxy-injected caller identity`);
      assert.ok(routing().OWNER_WORDS_CALLER_TOOLS.has(name), `${name} is an owner-words tool`);
      assert.equal(routing().CALLER_CONTEXT_TOOLS.has(name), false, `${name} stays off the bearer-gated door`);
    }
  });

  it('set from a live session stores the rule (was caller_unresolved)', async () => {
    resetBrain();
    commitOwnerPrompt(CALLER, CALLER_PROMPT);
    const res = await viaProxy('memda_routing_rule', { action: 'set', text: CALLER_RULE, scope: 'global' }, CALLER);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.status, 'live');
    assert.equal(typeof res.id, 'string');
  });

  it('the proxy identity wins over a model-supplied one', async () => {
    resetBrain();
    commitOwnerPrompt(CALLER, CALLER_PROMPT);
    const res = await viaProxy('memda_routing_rule', {
      action: 'set', text: CALLER_RULE, parent_agent_session_id: 'ctm-synthetic-other-session',
    }, CALLER);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.status, 'live');
  });

  it('no proxy identity: a supplied claim is stripped and the call is refused', async () => {
    resetBrain();
    commitOwnerPrompt(CALLER, CALLER_PROMPT);
    const forged = await viaProxy('memda_routing_rule', { action: 'set', text: CALLER_RULE, parent_agent_session_id: CALLER }, '');
    assert.deepEqual(forged, { ok: false, code: 'caller_unresolved' });
    const bare = await viaProxy('memda_routing_rule', { action: 'set', text: CALLER_RULE }, '');
    assert.deepEqual(bare, { ok: false, code: 'caller_unresolved' });
  });
});
