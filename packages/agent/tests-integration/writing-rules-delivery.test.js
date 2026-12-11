'use strict';

// Rules reach the agent from writing NOTES, by surface, through all three doors — the pack, the check
// result and the pushed voice block — which render the SAME lines from the SAME renderer.
//
// Integration tier: a REAL temp brain (the one owner-voice fixture owns its disposable data dir, so no
// live brain is ever touched), no network, no live CTM, no model call. Every brain-bound module is
// required from before(), after the fixture has pointed MEMDA_DATA_DIR at that dir, and the
// handles are closed once, in after().

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createOwnerVoiceFixture } = require('./helpers/owner-voice-fixture');

const fixture = createOwnerVoiceFixture();

const SESSION = 'ctm-delivery-session';
const PENDING_TEXT = 'Say the number once and never repeat it in the same line.';
const PROMPT_TAIL = 'Thanks, hold that for me.';
const LEGACY_TEXT = 'Quote the owner exactly, never a paraphrase of what they said.';
const TS = '2026-11-01T00:00:00.000Z';

// The owner's stated rules, one per surface. Each is inside the store's own bounds (8..200 characters)
// and carries no numeral: a summarized rule's proof is its support score, never a measurement.
const CHAT_RULE = 'Keep the note to two short lines and name one owner for the next step.';
const EMAIL_RULE = 'Open with the decision itself and put the supporting detail underneath it.';
const ALL_RULE = 'Never stack three closing lines where one plain sign-off says it better.';
const DOC_RULE = 'Lead the section with the point and let the detail follow underneath it.';
const TEXT_RULE = 'Keep a text to one plain line and skip the formal sign-off entirely.';
const LEARNED_RULE = 'Prefer the plain verb over the nominalisation the draft reaches for first.';

let brain = null;
let pack = null;
let checkRun = null;
let ruleTool = null;
let notes = null;
let agentMemoryTools = null;
let writingRules = null;
let writingServe = null;
let briefing = null;
let subscriber = null;
// The OTHER side of the parity pins below (the eval, and the pair store its pack reads), plus
// the two cycle-free modules BOTH sides now read (one order, one rule renderer).
let writingEval = null;
let writingPairs = null;
let pairOrder = null;
let rulesRender = null;

const db = () => fixture.brain.getDb();
const resetBrain = () => fixture.freshBrainDb();

// The fixture mints a proved owner prompt through the real custody chain. Production ALSO marks the
// rows its subscriber ingested `origin='ctm'`, which is the predicate the provenance registrar routes
// on (memory/projection-artifacts.js#isCtmOriginProjection); without the mark the note store refuses
// every write over the projection (`provenance_failed`), so the mark is part of the fixture.
function commitOwnerPrompt(sessionId, text) {
  fixture.commitProvedOwnerPrompt(sessionId, text);
  const keys = db().prepare(
    "SELECT stable_key FROM conversation_projection_v2 WHERE session_id = ? AND kind = 'user_prompt'",
  ).all(sessionId);
  const mark = db().prepare(
    "INSERT OR REPLACE INTO conversation_projection_origins_v2(stable_key, origin) VALUES (?, 'ctm')",
  );
  for (const row of keys) mark.run(row.stable_key);
}

/** One stated rule, through the tool's own door (memory/writing-rule-tool.js#recordStatedRule). */
async function stateRule(text, surface, session = SESSION) {
  commitOwnerPrompt(session, text);
  const out = await ruleTool.recordStatedRule({ text, surface, sessionId: session });
  assert.equal(out.ok, true, `the stated rule was refused: ${JSON.stringify(out)}`);
  return out;
}

function wordingBasis({ value = 0.9, decided = 40, surface = 'chat' } = {}) {
  return {
    kind: 'wording',
    population: { surface, rows: 240, from: '2025-01-01', to: '2026-11-18', excluded_agent_drafted: true, exclusion: 'exemplar_only' },
    support: { value, decided, pairs: 120 },
  };
}

/** One learned (job-summarized) rule, through the store's own job door. */
async function learnedRule(summary, surface = 'chat') {
  const out = await notes.writeSummarized({ summary, surface, basis: wordingBasis({ surface }) });
  assert.equal(out.ok, true, `the learned rule was refused: ${JSON.stringify(out)}`);
  return out;
}

/**
 * Write the serve record a passing daily run would write for `surface`, so the pack serves
 * that surface's learned rules. The fingerprint is the store's own
 * (`memory/writing-serve.js#learnedRulesFingerprint`) over the surface's current active learned notes,
 * so it matches by construction — the test drives the serve DOOR, never weakens the pack's assertions.
 */
function serveLearned(surface = 'chat') {
  const learned = notes.listWritingNotes({ surface, statuses: ['active'] }).notes
    .filter((note) => note.origin !== 'stated');
  writingServe.writeServeRecord(fixture.brain, surface, {
    serve: true, basis: 'chrf', rules_fp: writingServe.learnedRulesFingerprint(learned),
    rules: learned.length, n: learned.length, available: learned.length, delta: null, judge: null,
    reason: null, at: TS,
  });
}

/** The `### Rules` lines of a rendered block (the pack's render, or the pushed block). */
function rulesSectionLines(rendered) {
  const lines = String(rendered || '').split('\n');
  const at = lines.indexOf('### Rules');
  if (at < 0) return [];
  const out = [];
  for (let i = at + 1; i < lines.length; i += 1) {
    if (!lines[i].trim() || lines[i].startsWith('### ')) break;
    out.push(lines[i]);
  }
  return out;
}

// The `### Rules` entry lines of a render, or of an already-extracted section.
const ruleEntryLines = (rendered) => (Array.isArray(rendered) ? rendered : rulesSectionLines(rendered))
  .filter((line) => line.startsWith('- ['));
const notedLines = (lines, marker) => lines.filter((line) => line.includes(marker));

function packRender(surface, budget = 6000) {
  return pack.renderVoicePack(pack.buildVoicePack({ genre: 'other', surface, buildIndex: false }), { budget });
}

function runCheck(surface, draft = 'Here is the draft that has to be checked before it is sent.') {
  return checkRun.runWritingCheck({ draft, surface, evidence: false });
}

function pushedDeps() {
  return {
    ...fixture.recallDeps(),
    routeTask: async () => ({ label: 'owner_prose', source: 'knn', probability: 0.9 }),
  };
}

/** Drive the PUSHED voice block: the recall door with CTM's owner-prose route on the request. */
async function pushedBlock({ surface = null, budget = undefined, budgets = null } = {}) {
  const args = { query: 'help me write the note', parent_agent_session_id: SESSION };
  if (surface) args.prior_route = { label: 'owner_prose', surface };
  if (budget !== undefined) args.budget = budget;
  if (budgets) args.budgets = budgets;
  const out = await agentMemoryTools.executeRecall(
    pushedDeps(), args, { memoryTelemetry: { client: 'claude', surface: 'automatic' } },
  );
  assert.equal(out.status, 'ok', `the pushed block was not delivered: ${JSON.stringify(out).slice(0, 400)}`);
  return out.prompt_context;
}

function legacyRuleRow({ id, text, quote = '', ref = '', session = '', revokedAt = null }) {
  db().prepare(
    `INSERT INTO memories
       (id, source, source_id, source_channel, memory_type, direction, content, metadata, timestamp, occurred_at_ms)
     VALUES (?, 'memda-writing', ?, NULL, 'writing_rule', 'outbound', ?, ?, ?, ?)`,
  ).run(id, `${id}-src`, text, JSON.stringify({
    kind: 'dont', evidence_quote: quote, evidence_ref: ref, session_id: session, genre: null, avoid: [], revoked_at: revokedAt,
  }), TS, Date.parse(TS));
}

function legacyProfileRow(id) {
  db().prepare(
    `INSERT INTO memories
       (id, source, source_id, source_channel, memory_type, direction, content, metadata, timestamp, occurred_at_ms)
     VALUES (?, 'memda-writing', ?, NULL, 'writing_profile', 'outbound', ?, ?, ?, ?)`,
  ).run(id, `${id}-src`, 'a profile summary', JSON.stringify({ register: 'message', statements: [], revoked_at: null }),
    TS, Date.parse(TS));
}

function legacyRowCount(memoryType) {
  return db().prepare('SELECT COUNT(*) AS n FROM memories WHERE source = ? AND memory_type = ?')
    .get('memda-writing', memoryType).n;
}

function storedNoteSummaries() {
  return notes.listWritingNotes({ surface: null, statuses: ['active', 'disputed', 'superseded', 'retracted'] })
    .notes.map((note) => note.summary);
}

function pendingItems() {
  const raw = fixture.brain.getKv(ruleTool.PENDING_KEY);
  return typeof raw === 'string' && raw.trim() ? JSON.parse(raw) : [];
}

async function withRulesFlag(value, fn) {
  const saved = process.env.MEMDA_WRITING_RULES;
  process.env.MEMDA_WRITING_RULES = value;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.MEMDA_WRITING_RULES; else process.env.MEMDA_WRITING_RULES = saved;
  }
}

// The subscriber's own snapshot page: ONE human prompt (with the binder's custody string) plus the
// assistant closure the binder requires, in CTM's wire shape, at `origin_schema: 1`.
function subscriberClient({ stableKey, sessionId, text }) {
  const { sourceTextSha256 } = require('@memda/shared/agent-memory-source');
  const { computeAuthorityRevision } = require('@memda/shared/agent-memory-origin-authority');
  const { encodeSourceFence, bindPromptOrigins } = require('@memda/shared/agent-memory-source-binding');
  const answerKey = `${stableKey}-answer`;
  const answer = 'acknowledged';
  const fingerprint = 'e'.repeat(64);
  const origin = {
    origin_id: `o-${stableKey}`, ctm_session_id: sessionId, provider_session_id: `${sessionId}-prov`,
    process_generation: 1, actor: 'owner', source: 'owner_ui', submission_id: null,
    text_sha256: sourceTextSha256(text),
    source_cursor: encodeSourceFence({ v: 1, unit: 'byte', source_id: 'src-delivery', source_fingerprint: fingerprint, position: 0 }),
    coverage_epoch: `epoch-${stableKey}`, source_repository_id: null, source_memory_repository_id: null,
    matched_stable_key: null, created_at_ms: 7,
  };
  origin.authority_revision = computeAuthorityRevision(origin);
  const windowEnd = text.length + answer.length;
  const bound = bindPromptOrigins({
    items: [
      { stable_key: stableKey, kind: 'user_prompt', text, source_position_start: 0, source_position_end: text.length },
      { stable_key: answerKey, kind: 'assistant_final', text: answer, source_position_start: text.length, source_position_end: windowEnd },
    ],
    origins: [origin], window_complete: true, window_start: 0, window_end: windowEnd,
    position_unit: 'byte', source_id: 'src-delivery', source_fingerprint: fingerprint,
    ctm_session_id: sessionId, provider_session_id: `${sessionId}-prov`,
  });
  assert.equal(bound.state, 'ok', `the subscriber fixture custody window was refused: ${bound.reason}`);
  const items = [
    {
      stableKey, sessionId, turnId: `turn-${stableKey}`, kind: 'user_prompt', text, provenance: 'human',
      provider: 'claude', model: null, createdAtMs: 1, positionKey: String(1).padStart(6, '0'),
      authority: bound.entries.get(stableKey).authority_json,
    },
    {
      stableKey: answerKey, sessionId, turnId: `turn-${stableKey}`, kind: 'assistant_final', text: answer,
      provenance: 'assistant', provider: 'claude', model: null, createdAtMs: 2, positionKey: String(2).padStart(6, '0'),
    },
  ];
  return {
    async getConversationItems() {
      return {
        ok: true, epoch: 'epoch-delivery', max_event_id: 0, max_delete_id: 0,
        // `origin_schema: 1` is the page's own custody flag, and it is what makes the authority strings
        // above readable as proof at all (a literal 1, never `'1'`/`true`).
        items, next_after_key: '', has_more: false, origin_schema: 1,
      };
    },
    async getConversationChanges(args) {
      return {
        ok: true, epoch: 'epoch-delivery', max_event_id: 0, max_delete_id: 0, deletes: [], more_deletes: false, events: [],
        next_event_id: args.afterEventId, next_delete_id: args.afterDeleteId, has_more: false,
      };
    },
    async ackConversationChanges() { return { ok: true }; },
  };
}

before(() => {
  fixture.setup();
  brain = fixture.brain;
  pack = fixture.writingTools;
  agentMemoryTools = fixture.agentMemoryTools;
  briefing = fixture.briefing;
  ruleTool = require('../memory/writing-rule-tool');
  checkRun = require('../memory/writing-check-run');
  writingRules = require('../memory/writing-rules');
  writingServe = require('../memory/writing-serve');
  writingEval = require('../memory/writing-eval');
  writingPairs = require('../memory/writing-pairs');
  pairOrder = require('../memory/writing-pair-order');
  rulesRender = require('../memory/writing-rules-render');
  subscriber = require('../memory/conversation-subscriber');
  const { brainWrite } = require('../loops/brain-write');
  notes = require('../brain/agent-memory-writing').createWritingNotes({
    brain,
    commit: (options) => brainWrite('commitAgentMemory', options),
  });
});

after(() => {
  fixture.teardown();
});

describe('rules reach the agent from notes, by surface', () => {
  it('the pack for slack_dm lists the chat and all rules and none for email', async () => {
    resetBrain();
    await stateRule(CHAT_RULE, 'chat');
    await stateRule(EMAIL_RULE, 'email');
    await stateRule(ALL_RULE, 'all');

    const rules = pack.buildVoicePack({ genre: 'other', surface: 'slack_dm', buildIndex: false }).rules;
    const summaries = rules.map((note) => note.summary);
    assert.ok(summaries.includes(CHAT_RULE), 'the chat rule governs a slack_dm request');
    assert.ok(summaries.includes(ALL_RULE), 'the `all` rule governs every surface');
    assert.equal(summaries.includes(EMAIL_RULE), false, 'an email rule never reaches a chat surface');
    assert.deepEqual(rules.map((note) => note.surface).sort(), ['all', 'chat']);
  });

  it('the pack, the check and the pushed block render the same lines, stated first', async () => {
    resetBrain();
    await stateRule(CHAT_RULE, 'chat');
    await stateRule(ALL_RULE, 'all');
    await learnedRule(LEARNED_RULE, 'chat');
    serveLearned('chat'); // A learned rule needs its surface's recording serving run

    const fromPack = rulesSectionLines(packRender('chat'));
    const check = await runCheck('chat');
    const fromBlock = rulesSectionLines(await pushedBlock({ surface: 'chat' }));

    assert.ok(fromPack.length >= 3, `the pack renders the rules section: ${JSON.stringify(fromPack)}`);
    assert.deepEqual(check.rules, fromPack, 'the check result carries the pack\'s own lines');
    assert.deepEqual(fromBlock, fromPack, 'the pushed block carries the pack\'s own lines');
    assert.equal(check.rules[0], briefing.WRITING_RULES_LINE, 'the section opens with the one preamble');

    const entries = ruleEntryLines(fromPack);
    assert.equal(entries.length, 3, JSON.stringify(entries));
    assert.equal(entries.filter((line) => line.includes('you said')).length, 2, 'both stated rules are shown');
    const firstLearnedAt = entries.findIndex((line) => line.includes('learned from'));
    assert.equal(firstLearnedAt, 2, 'the learned rule is LAST, after every stated one');
  });

  it('the check names the rule surface, and an unknown surface lists nothing', async () => {
    resetBrain();
    await stateRule(CHAT_RULE, 'chat');
    await stateRule(DOC_RULE, 'document');
    await stateRule(ALL_RULE, 'all');

    const doc = await runCheck('doc');
    assert.equal(doc.rule_surface, 'document', 'the pack sink `doc` maps onto the rule surface `document`');
    const entries = ruleEntryLines(doc.rules);
    assert.equal(entries.length, 2, `the document and the \`all\` rule, and nothing else: ${JSON.stringify(entries)}`);
    assert.ok(entries.join('\n').includes(DOC_RULE), 'the document rule governs a document');
    assert.ok(entries.join('\n').includes(ALL_RULE), 'and the `all` rule travels everywhere');
    assert.deepEqual(doc.rules, rulesSectionLines(packRender('doc')), 'the pack agrees for the same surface');
    assert.equal(doc.rules.some((line) => line.includes(CHAT_RULE)), false);

    const unknown = await runCheck('no_such_surface');
    assert.equal(unknown.rule_surface, null, 'a surface no rule can govern is named null');
    assert.deepEqual(unknown.rules, [], 'and lists NOTHING rather than widening to a default surface');
  });

  // `text` is a rule surface, so its spellings map onto it — and the sink map is
  // UNCHANGED, because no send tool publishes a text (there is no publish gate for one).
  it('the text spellings map to the text rule surface; the sink map is unchanged', async () => {
    resetBrain();
    const { sinkOfRuleSurface, ruleSurfaceOf, RULE_SURFACE_OF_SINK } = require('@memda/shared/owner-sinks');
    for (const name of ['imessage', 'sms', 'text']) assert.equal(ruleSurfaceOf(name), 'text', name);
    assert.deepEqual({ ...RULE_SURFACE_OF_SINK }, { slack: 'chat', email: 'email', doc: 'document' },
      'no SINK is added for text; nothing can publish one');
    assert.equal(sinkOfRuleSurface('text'), null, 'a text has no representative sink');

    await stateRule(TEXT_RULE, 'text');
    await stateRule(ALL_RULE, 'all');
    const check = await runCheck('imessage');
    assert.equal(check.rule_surface, 'text', 'the check names the text rule surface');
    assert.deepEqual(check.rules, rulesSectionLines(packRender('imessage')), 'the pack agrees for the same surface');
    const entries = ruleEntryLines(check.rules).join('\n');
    assert.ok(entries.includes(TEXT_RULE), 'the text rule governs a text');
    assert.ok(entries.includes(ALL_RULE), 'and the `all` rule travels everywhere');
    assert.equal(entries.includes(CHAT_RULE), false, 'no chat rule is listed for a text');

    const unknown = await runCheck('no_such_surface');
    assert.equal(unknown.rule_surface, null);
    assert.deepEqual(unknown.rules, []);
  });

  // The pack is asked in ITS sink vocabulary. `imessage` maps onto the text rule
  // surface; a Slack DM stays a chat and never picks up a text rule.
  it('memda_writing_pack serves the text rules for `imessage` and none for `slack_dm`', async () => {
    resetBrain();
    await stateRule(TEXT_RULE, 'text');
    await stateRule(CHAT_RULE, 'chat');
    await stateRule(ALL_RULE, 'all');

    const textEntries = ruleEntryLines(packRender('imessage')).join('\n');
    assert.ok(textEntries.includes(TEXT_RULE), 'the text rule reaches an imessage draft');
    assert.ok(textEntries.includes(ALL_RULE), 'and the `all` rule');
    assert.equal(textEntries.includes(CHAT_RULE), false, 'a chat rule is not listed for a text');

    const chatEntries = ruleEntryLines(packRender('slack_dm')).join('\n');
    assert.ok(chatEntries.includes(CHAT_RULE), 'the chat rule reaches a Slack DM');
    assert.ok(chatEntries.includes(ALL_RULE), 'and the `all` rule');
    assert.equal(chatEntries.includes(TEXT_RULE), false, 'a text rule is not listed for a Slack DM');
  });

  it('the pushed block uses the ROUTE\'s surface, and never assumes slack', async () => {
    resetBrain();
    await stateRule(CHAT_RULE, 'chat');
    await stateRule(EMAIL_RULE, 'email');
    await stateRule(ALL_RULE, 'all');

    const chat = ruleEntryLines(await pushedBlock({ surface: 'chat' })).join('\n');
    assert.ok(chat.includes(CHAT_RULE), 'the route\'s chat surface carries the chat rule');
    assert.ok(chat.includes(ALL_RULE), 'and the `all` rule');
    assert.equal(chat.includes(EMAIL_RULE), false);

    const none = ruleEntryLines(await pushedBlock({ surface: null })).join('\n');
    assert.ok(none.includes(ALL_RULE), 'no surface at all carries the `all` rules');
    assert.equal(none.includes(CHAT_RULE), false, 'it never falls back to slack');
    assert.equal(none.includes(EMAIL_RULE), false);
  });

  it('a disputed note appears in none of the three paths', async () => {
    resetBrain();
    await stateRule(CHAT_RULE, 'chat');
    const learned = await learnedRule(LEARNED_RULE, 'chat');
    const hidden = notes.setShown(learned.id, false);
    assert.equal(hidden.ok, true, `the note was not hidden: ${JSON.stringify(hidden)}`);
    assert.equal(storedNoteSummaries().includes(LEARNED_RULE), true, 'a hidden note is still STORED');

    const fromPack = rulesSectionLines(packRender('chat')).join('\n');
    const check = await runCheck('chat');
    const fromBlock = ruleEntryLines(await pushedBlock({ surface: 'chat' })).join('\n');
    for (const [where, text] of [['pack', fromPack], ['check', check.rules.join('\n')], ['pushed block', fromBlock]]) {
      assert.ok(text.includes(CHAT_RULE), `the ${where} still renders the active stated rule`);
      assert.equal(text.includes(LEARNED_RULE), false, `the disputed note is not listed in the ${where}`);
    }
    assert.equal(check.rules.some((line) => line.includes(LEARNED_RULE)), false);
  });

  // The pack is the SERVE door. A learned rule is served only while its surface's
  // record says so and matches the surface's current learned rules; a stated rule is always served.
  // The owner's management listing (`memory/writing-rule-tool.js`) is never filtered.
  it('the pack withholds an unserved learned rule and always serves a stated one; the rule tool lists them all', async () => {
    resetBrain();
    await stateRule(CHAT_RULE, 'chat');
    const learned = await learnedRule(LEARNED_RULE, 'chat');
    const chatLines = () => ruleEntryLines(packRender('chat')).join('\n');
    const activeLearned = () => notes.listWritingNotes({ surface: 'chat', statuses: ['active'] }).notes
      .filter((note) => note.origin !== 'stated');

    // No record at all: the learned rule is withheld, the stated rule is served.
    assert.ok(chatLines().includes(CHAT_RULE), 'a stated rule is served with no record');
    assert.equal(chatLines().includes(LEARNED_RULE), false, 'no record withholds the learned rule');

    // serve:false with a matching fingerprint: still withheld.
    writingServe.writeServeRecord(fixture.brain, 'chat', {
      serve: false, basis: 'chrf', rules_fp: writingServe.learnedRulesFingerprint(activeLearned()),
      rules: 1, n: 1, available: 1, delta: null, judge: null, reason: null, at: TS,
    });
    assert.equal(chatLines().includes(LEARNED_RULE), false, 'serve:false withholds the learned rule');

    // serve:true with a matching fingerprint: served.
    serveLearned('chat');
    assert.ok(chatLines().includes(LEARNED_RULE), 'serve:true with a matching fingerprint serves the learned rule');

    // The learned note is revised AFTER the record: the fingerprint no longer matches, so it is withheld.
    const revisedText = 'Never bury the ask after a subordinate clause that already answers it.';
    const revised = await notes.updateSummarized({
      id: learned.id, expected_revision: 1, summary: revisedText, basis: wordingBasis({ surface: 'chat' }),
    });
    assert.equal(revised.ok, true, `the learned rule was not revised: ${JSON.stringify(revised)}`);
    assert.equal(chatLines().includes(LEARNED_RULE), false, 'a record from before the revision withholds the rule');
    assert.equal(chatLines().includes(revisedText), false, 'and its new revision too');
    assert.ok(chatLines().includes(CHAT_RULE), 'the stated rule is untouched by the fingerprint mismatch');

    // The owner's management listing still shows every rule, served or not.
    const listed = await ruleTool.execute({ action: 'list' }, { ctmSessionId: SESSION });
    const summaries = listed.rules.map((rule) => rule.summary);
    assert.ok(summaries.includes(CHAT_RULE), 'the rule tool lists the stated rule');
    assert.ok(summaries.includes(revisedText), 'and the unserved learned rule');
  });

  it('the block fits its recipe, states the omitted count, and never drops a stated rule for a learned one', async () => {
    resetBrain();
    for (let i = 1; i <= 6; i += 1) await stateRule(`${CHAT_RULE} Variant ${i}.`, 'chat');
    await learnedRule(LEARNED_RULE, 'chat');
    serveLearned('chat'); // The learned rule yields to the stated ones only when it is served

    const roomy = ruleEntryLines(await pushedBlock({ surface: 'chat', budget: 4000 }));
    assert.equal(notedLines(roomy, 'you said').length, 6, 'every stated rule is shown when it fits');
    assert.equal(notedLines(roomy, 'learned from').length, 1, 'and so is the learned rule');

    // A tight recipe renders FEWER rules, never more, and the ones it drops are the RANKED TAIL: the
    // learned rule goes first, and the count of what was left out is stated on a trailing line that is
    // itself inside the budget.
    const tight = await pushedBlock({ surface: 'chat', budgets: { owner_prose: 1500 } });
    assert.ok(tight.length <= 1500, `the pushed block fits its recipe (${tight.length} > 1500)`);
    const section = rulesSectionLines(tight);
    assert.ok(section.length >= 2, `the tight block still renders a rules section: ${JSON.stringify(section)}`);
    const kept = ruleEntryLines(section);
    assert.ok(kept.length >= 1 && kept.length < roomy.length, `some rules were left out: ${JSON.stringify(kept)}`);
    assert.deepEqual(kept, roomy.slice(0, kept.length), 'what is kept is the top of the ranked list');
    assert.equal(kept.filter((line) => line.includes('learned from')).length, 0, 'the learned tail yields first');
    assert.match(section[section.length - 1], /^\((\d+) more rules? not shown for space\.\)$/, 'the count is stated');
    assert.equal(
      Number(section[section.length - 1].match(/^\((\d+)/)[1]), roomy.length - kept.length,
      'and it is exactly the number of rules left out',
    );
    assert.equal(section[0], briefing.WRITING_RULES_LINE, 'the one preamble opens the section');

    // The same ranking holds on the pack's own render at any width (the pack door cuts the same tail).
    for (const width of [800, 1200, 2000]) {
      const rendered = packRender('chat', width);
      assert.ok(rendered.length <= width, `the pack render fits its budget (${rendered.length} > ${width})`);
      const entries = ruleEntryLines(rendered);
      assert.ok(
        notedLines(entries, 'learned from').length === 0 || notedLines(entries, 'you said').length === 6,
        `at ${width} a learned rule is only shown once every stated rule is: ${JSON.stringify(entries)}`,
      );
    }
  });

  it('the subscriber\'s own page makes a pending request live, with no further tool call', async () => {
    resetBrain();
    const set = await ruleTool.execute({ action: 'set', text: PENDING_TEXT, applies_to: 'chat' }, { ctmSessionId: SESSION });
    assert.equal(set.status, 'pending_proof', `the rule should wait for proof: ${JSON.stringify(set)}`);
    assert.equal(pendingItems().length, 1);

    const out = await subscriber.runConversationSubscriberOnce({
      brain,
      client: subscriberClient({ stableKey: 'delivery-1', sessionId: SESSION, text: `${PENDING_TEXT} ${PROMPT_TAIL}` }),
    });
    assert.ok(out.applied >= 1, `the page was committed: ${JSON.stringify(out)}`);
    assert.equal(pendingItems().length, 0, 'the pending request was promoted by the ingest itself');
    assert.ok(storedNoteSummaries().includes(PENDING_TEXT), 'and the rule is live in the store');
  });

  it('memda_writing_record {kind: rule} and the rule tool set produce the same note', async () => {
    resetBrain();
    commitOwnerPrompt(SESSION, CHAT_RULE);
    const viaRecord = await pack.recordVoice({
      kind: 'rule', text: CHAT_RULE, applies_to: 'chat', evidence_quote: CHAT_RULE, session_id: SESSION,
    });
    assert.equal(viaRecord.ok, true, JSON.stringify(viaRecord));
    assert.equal(typeof viaRecord.note_id, 'string', 'the new note id rides back on the record door');

    const viaTool = await ruleTool.execute({ action: 'set', text: CHAT_RULE, applies_to: 'chat' }, { ctmSessionId: SESSION });
    assert.equal(viaTool.ok, true, JSON.stringify(viaTool));
    assert.equal(viaTool.id, viaRecord.note_id, 'one note, whichever door stated it');
    assert.equal(viaTool.status, 'live');
    assert.deepEqual(storedNoteSummaries(), [CHAT_RULE], 'one row, not two');

    // The same words stated again from ANOTHER session are still the same note (the note's key is its
    // destination and its words, not the session that said them).
    const again = await stateRule(CHAT_RULE, 'chat', 'ctm-delivery-other-session');
    assert.equal(again.id, viaTool.id);
    assert.deepEqual(storedNoteSummaries(), [CHAT_RULE]);
  });

  it('the migration is per row and idempotent: a proved old rule moves once, the rest are counted, a later-proved row moves on a later run', async () => {
    resetBrain();
    const LATE_TEXT = 'Never send a note that names no next step.';
    commitOwnerPrompt(SESSION, `Please hold this for me: ${LEGACY_TEXT}`);
    legacyRuleRow({ id: 'delivery-old-proved', text: LEGACY_TEXT, quote: LEGACY_TEXT, session: SESSION });
    legacyRuleRow({ id: 'delivery-old-unproved', text: LATE_TEXT, quote: LATE_TEXT, session: SESSION });
    legacyProfileRow('delivery-old-profile');

    const first = await writingRules.migrateOldRules({ db: db() });
    assert.deepEqual(first, {
      rules_migrated: 1, rules_already: 0, rules_unproved: 1, rules_revoked: 0, rules_refused: 0, profiles_left: 1,
    }, 'one proved rule becomes a stated note; the unproved rule and the profile are left and counted');
    assert.ok(storedNoteSummaries().includes(LEGACY_TEXT), 'the proved rule is now a stated note');
    assert.equal(legacyRowCount('writing_rule'), 2, 'nothing is deleted');
    assert.equal(legacyRowCount('writing_profile'), 1, 'a profile row is counted, never migrated');

    // A migrated rule is a note for EVERY surface (the old row governed all of them).
    assert.ok(pack.buildVoicePack({ genre: 'other', surface: 'email', buildIndex: false })
      .rules.some((note) => note.summary === LEGACY_TEXT));

    // A second run creates nothing: the store's own key replays the rule (no run-once stamp).
    const second = await writingRules.migrateOldRules({ db: db() });
    assert.deepEqual(
      { migrated: second.rules_migrated, already: second.rules_already, unproved: second.rules_unproved },
      { migrated: 0, already: 1, unproved: 1 },
    );
    assert.equal(storedNoteSummaries().filter((text) => text === LEGACY_TEXT).length, 1, 'no second note');

    // The row that was unprovable becomes provable (its prompt is retained now): the NEXT run moves it.
    commitOwnerPrompt(SESSION, `One more to remember: ${LATE_TEXT}`);
    const third = await writingRules.migrateOldRules({ db: db() });
    assert.deepEqual(
      { migrated: third.rules_migrated, already: third.rules_already, unproved: third.rules_unproved },
      { migrated: 1, already: 1, unproved: 0 },
      'a row proved after the first run is not stranded',
    );
    assert.ok(storedNoteSummaries().includes(LATE_TEXT));
    assert.equal(legacyRowCount('writing_rule'), 2, 'still nothing deleted');
  });

  it('with MEMDA_WRITING_RULES=0 the pack, the check and the pushed block are the legacy ones', async () => {
    resetBrain();
    await stateRule(CHAT_RULE, 'chat');

    await withRulesFlag('0', async () => {
      commitOwnerPrompt(SESSION, `Please keep this one: ${LEGACY_TEXT}`);
      const written = await pack.recordVoice({
        kind: 'rule', text: LEGACY_TEXT, applies_to: 'chat', evidence_quote: LEGACY_TEXT, session_id: SESSION,
      });
      assert.equal(written.ok, true, `the flag-off rule write was refused: ${JSON.stringify(written)}`);
      assert.equal(legacyRowCount('writing_rule'), 1, 'the flag-off door still writes the legacy row');

      const flagged = pack.buildVoicePack({ genre: 'other', surface: 'chat', buildIndex: false });
      assert.equal(flagged.rules.some((rule) => rule.text === CHAT_RULE), false, 'the note store is not read');
      assert.ok(flagged.rules.some((rule) => rule.text === LEGACY_TEXT), 'the stored rule row still is');

      const check = await runCheck('chat');
      assert.equal(Object.prototype.hasOwnProperty.call(check, 'rules'), false, 'no `rules` key is added');
      assert.equal(Object.prototype.hasOwnProperty.call(check, 'rule_surface'), false, 'no `rule_surface` key either');

      const block = await pushedBlock({ surface: 'chat' });
      assert.equal(block.includes(CHAT_RULE), false, 'the pushed block carries no note');
      assert.ok(block.includes(LEGACY_TEXT), 'it renders the stored rule row exactly as before');
      assert.equal(block.includes('Rules marked "you said"'), false, 'and never the rules section');
    });
  });

  it('the owner\'s avoid phrases ride a stated rule through both doors, and the check enforces them', async () => {
    resetBrain();
    const AVOID_RULE = 'Do not write "circle back" in a reply, say when you will answer instead.';
    commitOwnerPrompt(SESSION, AVOID_RULE);
    const viaTool = await ruleTool.execute(
      { action: 'set', text: AVOID_RULE, applies_to: 'chat', avoid: ['circle back', 'a phrase the owner never wrote'] },
      { ctmSessionId: SESSION },
    );
    assert.equal(viaTool.ok, true, JSON.stringify(viaTool));
    assert.equal(viaTool.avoid_dropped, 1, 'a phrase that is not in the owner\'s paragraph is dropped and counted');

    const listed = await ruleTool.execute({ action: 'list' }, { ctmSessionId: SESSION });
    assert.deepEqual(listed.rules.find((rule) => rule.id === viaTool.id).avoid, ['circle back']);

    // The same words and the same phrases through the record door are the same note.
    const viaRecord = await pack.recordVoice({
      kind: 'rule', text: AVOID_RULE, applies_to: 'chat', evidence_quote: AVOID_RULE, session_id: SESSION,
      avoid: ['circle back'],
    });
    assert.equal(viaRecord.note_id, viaTool.id);
    assert.deepEqual(storedNoteSummaries(), [AVOID_RULE]);

    const flagged = await runCheck('slack', 'Thanks for the note, I will circle back on this next week with more.');
    assert.ok(
      flagged.violations.some((violation) => violation.code === 'rule_dont' && /circle back/.test(violation.detail)),
      `expected rule_dont, got ${JSON.stringify(flagged.violations)}`,
    );
    // A chat rule does not govern an email.
    const email = await runCheck('email', 'Thanks for the note, I will circle back on this next week with more.');
    assert.equal(email.violations.some((violation) => violation.code === 'rule_dont'), false);
  });

  it('a rule recorded through the record door is revoked by its id and leaves all three paths', async () => {
    resetBrain();
    const GONE_RULE = 'Do not write "touch base" in a reply, name the question you have instead.';
    commitOwnerPrompt(SESSION, GONE_RULE);
    const recorded = await pack.recordVoice({
      kind: 'rule', text: GONE_RULE, applies_to: 'chat', evidence_quote: GONE_RULE, session_id: SESSION, avoid: ['touch base'],
    });
    assert.equal(recorded.ok, true, JSON.stringify(recorded));
    assert.ok(rulesSectionLines(packRender('slack')).join('\n').includes(GONE_RULE));

    const revoked = await pack.recordVoice({ kind: 'revoke', target_id: recorded.note_id });
    assert.deepEqual(revoked, { ok: true, id: recorded.note_id });

    assert.equal(rulesSectionLines(packRender('slack')).join('\n').includes(GONE_RULE), false, 'the pack');
    const checked = await runCheck('slack', 'I wanted to touch base about the plan for the next two weeks.');
    assert.equal(checked.rules.join('\n').includes(GONE_RULE), false, 'the check result');
    assert.equal(checked.violations.some((violation) => violation.code === 'rule_dont'), false, 'and its verdict');
    assert.equal((await pushedBlock({ surface: 'chat' })).includes(GONE_RULE), false, 'the pushed block');
    assert.deepEqual(await pack.recordVoice({ kind: 'revoke', target_id: 'no-such-id' }), { ok: false, code: 'not_found' });
  });

  it('a document route builds the pushed block for a document, with the document rules', async () => {
    resetBrain();
    await stateRule(DOC_RULE, 'document');
    await stateRule(CHAT_RULE, 'chat');

    const { sinkOfRuleSurface, ruleSurfaceOf } = require('@memda/shared/owner-sinks');
    assert.deepEqual(['chat', 'email', 'document', 'all', 'constructor'].map(sinkOfRuleSurface), ['slack', 'email', 'doc', null, null]);
    for (const rule of ['chat', 'email', 'document']) assert.equal(ruleSurfaceOf(sinkOfRuleSurface(rule)), rule);

    // The pack is asked in ITS vocabulary: `doc`, never the route's `document` (which it would read as a message).
    const deps = pushedDeps();
    const real = deps.writingPack;
    const asked = [];
    deps.writingPack = Object.create(real);
    deps.writingPack.buildVoicePack = (args) => { asked.push(args.surface); return real.buildVoicePack(args); };
    const out = await agentMemoryTools.executeRecall(
      deps,
      { query: 'help me write the section', parent_agent_session_id: SESSION, prior_route: { label: 'owner_prose', surface: 'document' } },
      { memoryTelemetry: { client: 'claude', surface: 'automatic' } },
    );
    assert.equal(out.status, 'ok');
    assert.deepEqual([...new Set(asked)], ['doc']);
    const lines = ruleEntryLines(out.prompt_context).join('\n');
    assert.ok(lines.includes(DOC_RULE), 'the document rule is in the block');
    assert.equal(lines.includes(CHAT_RULE), false, 'a chat rule is not');
  });

  it('with the note store on, the cue-word capture writes no candidate row', async () => {
    resetBrain();
    const { AUTOMATIC } = require('./helpers/owner-voice-fixture.js');
    const out = await agentMemoryTools.executeRecall(fixture.recallDeps(), fixture.correctionArgs(), AUTOMATIC);
    assert.equal(out.recorded_rule_id, undefined, 'no candidate id rides back');
    assert.equal(legacyRowCount('writing_rule'), 0, 'and no old rule row is written that nothing would serve');
  });

  it('the moved functions have one definition each, and every caller requires it', () => {
    const root = path.join(__dirname, '..');
    const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
    const ownerRows = read('memory/owner-rows.js');
    for (const name of ['surfaceSourceFilter', 'selectOwnerRows', 'findSessionProjectionEvidence']) {
      assert.equal(
        (ownerRows.match(new RegExp(`^function ${name}\\(`, 'gm')) || []).length, 1,
        `${name} has one definition, in memory/owner-rows.js`,
      );
      for (const rel of ['memory/writing-pack.js', 'memory/writing-rules.js', 'memory/writing-rule-tool.js']) {
        assert.equal(
          new RegExp(`^function ${name}\\(`, 'm').test(read(rel)), false,
          `${rel} must not restate ${name}`,
        );
      }
    }
    for (const rel of ['memory/writing-pack.js', 'memory/writing-rules.js', 'memory/writing-rule-tool.js']) {
      assert.ok(/require\('\.\/owner-rows'\)/.test(read(rel)), `${rel} reads the one module`);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// The voice eval scores the PACK's own material. The order and
// the rule renderer moved to the cycle-free `memory/writing-pair-order.js` and
// `memory/writing-rules-render.js`, so the eval no longer holds a second copy — but the pair store
// (`writing-eval.js -> writing-pairs.js -> writing-profile.js -> writing-eval.js` is still a require
// cycle, cycle ceiling 0 in `npm run lint`) can still not be imported BY the eval, so these pins import
// both sides and hold the shared functions and the store's own selection against each other.
describe('the voice eval scores the pack\'s own material', () => {
  const os = require('node:os');
  const Database = require('better-sqlite3');
  const { cloneDb } = require('../tests/helpers/temp-brain-db');
  let dir = null;

  before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-parity-')); });
  after(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

  // One stored pair, written the way the pair store writes it (`built_with.prompt_sha` included, since
  // `selectPairs` serves only rows built with the CURRENT prompt sha).
  function seedPairs(name, rows) {
    const d = cloneDb(dir, { name });
    try {
      rows.forEach((row, index) => {
        const id = row.id || `${name}-${index}`;
        d.prepare('INSERT INTO memories (id, source, source_id, memory_type, content, metadata, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(id, 'memda-writing', id, 'writing_pair', row.original, JSON.stringify({
            register: row.register || 'message',
            neutral: row.neutral,
            split: row.split || 'train',
            surface: row.surface || 'email',
            origin: row.origin || 'synthetic',
            built_with: { prompt_sha: writingPairs.promptSha() },
            ...(row.fp_rank === undefined ? {} : { fp_rank: row.fp_rank }),
          }), row.timestamp || TS);
      });
    } finally { d.close(); }
    return path.join(dir, name);
  }

  const SYNTHETIC = 18;
  // `fp_rank` is deliberately NOT in store order, so the pack's ordering (not the row order) decides.
  const fpOf = (index) => ((index * 7) % SYNTHETIC) + 1;

  const emailRows = ({ withChat = false } = {}) => ([
    // edit/correction pairs sort FIRST, newest first (the pack's own rule)
    { id: 'e-edit-old', original: 'Edit pair about the rollout, written first.', neutral: 'Neutral about the rollout, first.', origin: 'edit', timestamp: '2026-01-02T00:00:00.000Z' },
    { id: 'e-edit-new', original: 'Edit pair about the rollout, written last and kept short.', neutral: 'Neutral about the rollout, last.', origin: 'correction', timestamp: '2026-01-05T00:00:00.000Z' },
    // synthetic pairs sort by ascending fp_rank, and there are enough of them for the pack's own k
    ...Array.from({ length: SYNTHETIC }, (_, index) => ({
      id: `e-syn-${index}`,
      original: `Synthetic email pair number ${index} about the garden club newsletter.`,
      neutral: `Neutral email sentence number ${index} about the garden club newsletter.`,
      fp_rank: fpOf(index),
    })),
    ...(withChat ? [
      { id: 'c-1', original: 'Chat pair that must not be shown for an email request.', neutral: 'Neutral chat one.', surface: 'chat', fp_rank: 1 },
      { id: 'c-2', original: 'Second chat pair that must not be shown either.', neutral: 'Neutral chat two.', surface: 'chat', fp_rank: 2 },
    ] : []),
    // held-out rows never appear in any prompt
    ...Array.from({ length: 12 }, (_, index) => ({
      id: `h-${index}`,
      split: 'heldout',
      original: `Held-out original number ${index} about the garden plan and its numbers 1${index}.`,
      neutral: `Held-out neutral number ${index} about the garden plan.`,
    })),
  ]);

  /** A `complete` seam that records every prompt and echoes one rewrite per input. */
  function recordingStub(prompts) {
    return async (messages) => {
      const content = messages[0].content;
      prompts.push(content);
      const count = (content.split('Inputs:')[1] || '').split('\n').filter((line) => /^\d+\. /.test(line)).length;
      return JSON.stringify(new Array(count).fill('Rewritten sentence about the garden plan.'));
    };
  }

  const shownOriginals = (prompt) => prompt.split('\n')
    .filter((line) => line.startsWith('original: ')).map((line) => line.slice('original: '.length));

  it('the eval shows exactly the pack\'s own selection for the surface, in the pack\'s order', () => {
    const dbPath = seedPairs('eval-pairs.db', emailRows());
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      const packShown = writingPairs.selectPairs({
        register: 'message', surface: 'email', k: pairOrder.PACK_K, brainDb: db,
      }).map((pair) => pair.original);
      const pool = writingEval.loadPairsFromBrain(db, 'message', 'email').filter((pair) => pair.split === 'train');
      // The ONE shared functions (writing-pair-order.js), which `writingPairs.selectPairs` itself calls:
      // the eval's shown set is the pack's own order, walked by the pack's own character cap.
      const evalShown = pairOrder.withinPairsBudget(
        pairOrder.orderPairs(pool, 'email').slice(0, pairOrder.PACK_K),
      ).map((pair) => pair.original);
      assert.equal(evalShown.length, pairOrder.PACK_K, 'the pack\'s k pairs are shown');
      assert.deepEqual(evalShown, packShown, 'the eval shows what the pack would serve, in that order');
      assert.deepEqual(evalShown.slice(0, 4), [
        'Edit pair about the rollout, written last and kept short.',
        'Edit pair about the rollout, written first.',
        'Synthetic email pair number 0 about the garden club newsletter.',
        'Synthetic email pair number 13 about the garden club newsletter.',
      ], 'edit/correction first (newest first), then synthetic pairs by ascending fp_rank');
    } finally { db.close(); }
  });

  it('two seeds show the same pairs (the seed no longer decides what is shown)', async () => {
    const dbPath = seedPairs('eval-seeds.db', emailRows({ withChat: true }));
    const run = async (seed) => {
      const prompts = [];
      const verdict = await writingEval.runEval({
        surface: 'email', db: dbPath, seed, samples: 1, judge: false, complete: recordingStub(prompts),
      });
      return { verdict, shown: shownOriginals(prompts[0]) };
    };
    const first = await run(1);
    const second = await run(2);
    assert.equal(first.shown.length, pairOrder.PACK_K, 'precondition: the full k is shown');
    assert.deepEqual(second.shown, first.shown, 'the seed does not change the pairs');
    assert.equal(first.verdict.k, pairOrder.PACK_K, 'an omitted k is the pack\'s k');
    assert.equal(first.shown.includes('Chat pair that must not be shown for an email request.'), false,
      'a chat pair is never shown for an email surface');
    assert.equal(first.verdict.lengths.n, first.verdict.n, 'lengths cover the scored items');
  });

  it('with profileRules the prompt carries the pack renderer\'s lines at the pack room, and no `k: 16` is left', async () => {
    const dbPath = seedPairs('eval-rules.db', emailRows());
    // The note VIEWS the rule store serves (`listWritingNotes` shape), built here so this pin needs no
    // store handle of its own.
    const views = [
      { id: 'r-a', summary: 'Prefer the concrete noun in a sentence.', revision: 1, surface: 'chat', origin: 'stated' },
      { id: 'r-b', summary: 'Keep the first clause short and name one owner.', revision: 1, surface: 'chat', origin: 'stated' },
      { id: 'r-c', summary: 'Never stack three closing lines where one sign-off says it better.', revision: 2, surface: 'chat', origin: 'learned', basis: { support: { value: 0.9 } } },
    ];
    const prompts = [];
    await writingEval.runEval({
      surface: 'email', db: dbPath, seed: 1, samples: 1, judge: false,
      complete: recordingStub(prompts), profileRules: views,
    });
    const full = rulesRender.renderedWritingRules(views, { budget: rulesRender.DEFAULT_BUDGET });
    assert.equal(full.length, views.length + 1, 'the preamble line plus one line per rule');
    const block = [rulesRender.RULES_HEADER, ...full].join('\n');
    // `samples: 1` runs the pairs arm first and the P+rules arm second, so the profile block is in the
    // SECOND prompt — and it is the pack's render of the same views, under the pack's own header.
    assert.ok(prompts[1].includes(block), 'the P+rules prompt carries the pack\'s render verbatim');
    assert.equal(prompts[0].includes('### Rules'), false, 'the pairs-only arm carries no rules');

    // The renderer is the pack's: WHOLE rules only, cut from the (ranked) tail, with the omitted count
    // stated on a line that is itself inside the budget — and nothing at all when not even that fits.
    const keep = 2;
    const omitted = `(${views.length - keep} more rule not shown for space.)`;
    const kept = full.slice(0, keep + 1); // the preamble line, then one line per kept rule
    const cap = [...kept, omitted].join('\n').length;
    assert.deepEqual(rulesRender.renderedWritingRules(views, { budget: cap }), [...kept, omitted]);
    // One character less: the renderer keeps one rule FEWER rather than dropping the section.
    assert.deepEqual(rulesRender.renderedWritingRules(views, { budget: cap - 1 }),
      [full[0], full[1], `(${views.length - 1} more rules not shown for space.)`]);
    // And nothing at all when not even the first rule fits: a section with no rule in it would only
    // spend budget to say nothing.
    assert.deepEqual(rulesRender.renderedWritingRules(views, { budget: full[0].length }), []);

    // One definition each. The pair store and the rules job must not restate the order or
    // the renderer — they call the shared modules the eval also calls.
    const pairsSource = fs.readFileSync(path.join(__dirname, '..', 'memory', 'writing-pairs.js'), 'utf8');
    assert.equal(/^function (orderPairs|withinPairsBudget)\(/m.test(pairsSource), false,
      'writing-pairs.js must not restate the pair order (writing-pair-order.js owns it)');
    const rulesSource = fs.readFileSync(path.join(__dirname, '..', 'memory', 'writing-rules.js'), 'utf8');
    assert.equal(/k: 16/.test(rulesSource), false, 'the literal k: 16 is gone from writing-rules.js');
  });

  it('the verdict carries lengths and voice_gates, and the gate ignores a judge that is not independent', async () => {
    const dbPath = seedPairs('eval-gates.db', emailRows());
    const verdict = await writingEval.runEval({
      surface: 'email', db: dbPath, seed: 1, samples: 1, judge: false, complete: recordingStub([]),
    });
    assert.equal(verdict.voice_gates, false, 'no judge call means no judge gate');
    assert.deepEqual(Object.keys(verdict.lengths).sort(),
      ['n', 'neutral_over_original_p50', 'rewrite_over_original_p50']);
    assert.ok(verdict.lengths.n > 0);
    assert.ok(Number.isFinite(verdict.lengths.neutral_over_original_p50), 'computed from the strings');
    assert.ok(Number.isFinite(verdict.lengths.rewrite_over_original_p50));

    const { profileGatePasses } = require('../memory/writing-profile');
    const judgeSaysWorse = {
      gate: 'pass',
      voice_gates: false,
      axes: { voice: { judge: 'valid', profile_vs_pairs: { verdict: 'worse' } } },
      conditions: { profile: { numbers_kept: 2 }, pairs: { numbers_kept: 2 } },
    };
    assert.deepEqual(profileGatePasses(judgeSaysWorse), { pass: true, basis: 'chrf' },
      'a same-model judge does not gate, so the chrF rule decides');
    const independent = { ...judgeSaysWorse, voice_gates: true };
    assert.deepEqual(profileGatePasses(independent), { pass: false, basis: 'judge' },
      'an independent judge that says "worse" fails the gate even though chrF passes');
    assert.deepEqual(profileGatePasses({
      ...independent, axes: { voice: { judge: 'valid', profile_vs_pairs: { verdict: 'better' } } },
    }), { pass: true, basis: 'judge' });
  });
});
