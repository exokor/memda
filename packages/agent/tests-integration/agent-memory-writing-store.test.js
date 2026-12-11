'use strict';

// The `writing` note type through the REAL store, the REAL correct
// path, the REAL recall store and the REAL briefing renderer.
//
// The isolated-brain fixture is tests/helpers/temp-brain-db.js (`cloneDb`) — never the live data dir,
// no port, no sleep. Every write goes through the production seam the tool and the job use
// (`brainWrite('commitAgentMemory', …)` behind brain/agent-memory-writing.js's facade), so the door,
// the one immediate transaction and the status transitions are all exercised as shipped.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');
const { cloneDb } = require('../tests/helpers/temp-brain-db');
const { brainWrite } = require('../loops/brain-write');
const { hashSourceContent } = require('../brain/agent-memory-evidence');
const writing = require('../brain/agent-memory-writing');
const agentMemoryRecall = require('../brain/agent-memory-recall');
const agentMemoryBriefing = require('../context/agent-memory-briefing');

const SESSION = 'ctm-writing';
const REPO = '/repo/writing';

// The tool's / the job's write seam: the facade never opens its own connection, it
// rides the caller's own write path.
const notes = writing.createWritingNotes({ brain, commit: (options) => brainWrite('commitAgentMemory', options) });

let testDir = null;

// A stated rule's trusted context: the caller's ordinary identity — deliberately WITHOUT `allow_global`
// (a writing rule's stored scope is global/owner by construction and never needs the caller's grant).
function statedContext() {
  return { session_id: SESSION, repository_id: REPO, allow_global: false, native_memory: null };
}

function recallIdentity(overrides = {}) {
  return { session_id: SESSION, repository_id: REPO, ...overrides };
}

// One owner-attributed source row, plus the evidence reference the door proves the rule against.
function statedSource(content) {
  const memory = brain.insertMemory({
    source: 'memda-chat', memory_type: 'user_message', content, timestamp: '2026-05-01T10:00:00.000Z',
  });
  const row = brain.getMemory(memory.id);
  return { row, evidence: [{ source_id: memory.id, revision: hashSourceContent(row.content), role: 'user', quote: content }] };
}

async function writeStatedRule({ summary, body, surface = 'chat', content = null }) {
  const source = statedSource(content === null ? body : content);
  return notes.writeStated({ summary, body, surface, evidence: source.evidence, context: statedContext() });
}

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

const agentMemoryOf = (id) => JSON.parse(brain.getKnowledge(id).metadata_json).agent_memory;

describe('the writing note type (store, correct path, recall, statuses)', () => {
  before(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-writing-'));
    cloneDb(testDir);
    brain.setOwner('name', 'Test User');
  });

  after(() => {
    try { brain.closeDb(); } catch { /* expected: the fixture brain may already be closed by the runner */ }
    if (testDir) fs.rmSync(testDir, { recursive: true, force: true });
  });

  it('a body that is not a paragraph of its source is refused; a correct one is stored global/owner', async () => {
    const content = 'Keep the closing line short. Do not restate the request. Always end with the next step.';
    // The quote IS the source, but the body is a sentence the source never carries.
    const refused = await writeStatedRule({
      summary: 'Never end with a question', body: 'Never end with a question.', content,
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, 'assertion_content_mismatch');

    // A clipped body (a literal span, but not a whole paragraph) is refused too — never stored.
    const clipped = await writeStatedRule({
      summary: 'Keep the closing line short', body: 'Keep the closing line short.', content,
    });
    assert.equal(clipped.ok, false);

    const written = await writeStatedRule({
      summary: 'Keep the closing line short', body: content, content,
    });
    assert.equal(written.ok, true, `the fixture rule must be stored: ${JSON.stringify(written)}`);
    assert.equal(written.status, 'active');
    assert.equal(written.changed, true);

    // The row is global/owner, and its surface/origin are its own identity — despite allow_global:false.
    const am = agentMemoryOf(written.id);
    assert.deepEqual(am.scope, { kind: 'global', id: 'owner' });
    assert.deepEqual(am.applies_to, { surface: 'chat' });
    assert.equal(am.origin, 'stated');
    assert.equal(am.scope_verified, true);
  });

  it('a plain rule sentence with no "across all sessions" phrase is recalled from an unrelated repository', async () => {
    const body = 'Prefer the shorter verb when the longer one adds nothing.';
    const written = await writeStatedRule({ summary: 'Prefer the shorter verb', body });
    assert.equal(written.ok, true, JSON.stringify(written));

    const store = await agentMemoryRecall.recallAgentMemory({
      query: 'shorter verb adds nothing', identity: recallIdentity({ repository_id: '/repo/unrelated', allow_global: true }),
    });
    assert.equal(store.status, 'ok', `diagnostics: ${JSON.stringify(store.diagnostics)}`);
    const found = store.notes.find((note) => note.id === written.id);
    assert.ok(found, 'an active writing rule is recallable outside its writer repository (its scope is global)');
    assert.equal(found.writing_rule, true);
    assert.deepEqual(found.applies_to, { surface: 'chat' });
    assert.equal(found.origin, 'stated');
    // Its words are the owner's own sentence, so the query matches on content, not on an id.
    assert.match(found.summary, /shorter verb/);
    assert.equal(found.body, undefined, 'a writing rule is not rendered as an owner assertion paragraph');
    assert.equal(found.owner_assertion, undefined);
  });

  it('idempotence: a second writeStated with the same text and surface reuses the row', async () => {
    const body = 'Answer in the order the question was asked.';
    const first = await writeStatedRule({ summary: 'Answer in the order the question was asked', body });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.reused, undefined);

    const second = await writeStatedRule({ summary: 'Answer in the order the question was asked', body });
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(second.id, first.id, 'a replay is the same row, never a second one');
    assert.equal(second.reused, true);

    const listed = notes.listWritingNotes({ statuses: ['active'] });
    assert.equal(listed.notes.filter((note) => note.key === agentMemoryOf(first.id).key).length, 1, 'exactly one row for the key');
  });

  it('a forgotten writing note stays forgotten — the store refuses the same rule again', async () => {
    const body = 'Use the owner\'s own nouns rather than a synonym.';
    const summary = 'Use the owner\'s own nouns';
    const source = statedSource(body);
    const written = await notes.writeStated({
      summary, body, surface: 'chat', evidence: source.evidence, context: statedContext(),
    });
    assert.equal(written.ok, true, JSON.stringify(written));

    const forgotten = await notes.forgetWritingNote(written.id, { reason: 'owner removed this rule' });
    assert.equal(forgotten.ok, true, JSON.stringify(forgotten));
    assert.equal(brain.getKnowledge(written.id).status, 'retracted');

    // The very same source is the owner's own scoped forget: named as a suppression.
    const sameSource = await notes.writeStated({
      summary, body, surface: 'chat', evidence: source.evidence, context: statedContext(),
    });
    assert.equal(sameSource.ok, false, 'a forgotten rule never comes back');
    assert.equal(sameSource.reason, 'suppressed_source', JSON.stringify(sameSource));

    // The same text quoted from a NEW source is refused too — the key, not just the source, is spent.
    const again = await writeStatedRule({ summary, body });
    assert.equal(again.ok, false, 'the same text never comes back either');
    assert.equal(again.reason, 'resurrection_not_supported', JSON.stringify(again));
    assert.equal(brain.getKnowledge(written.id).status, 'retracted');
  });

  it('a summarized rule from any writer other than the job is refused at the door', async () => {
    const note = {
      key: 'writing/chat/measure/words_per_sentence', type: 'writing', summary: 'Median 14 words.',
      body: 'Median 14 words.', why: null, how_to_apply: null,
      scope: { kind: 'global', id: 'owner' }, applies_to: { surface: 'chat' },
      origin: 'summarized', basis: measureBasis(),
    };
    for (const writer of [undefined, 'claude', 'memda-job']) {
      const refused = await brainWrite('commitAgentMemory', {
        action: 'remember', note, evidence: [],
        context: { session_id: SESSION, repository_id: REPO, allow_global: false, native_memory: null, writer },
      });
      assert.equal(refused.ok, false, `writer=${writer} must be refused`);
      assert.equal(refused.reason, 'summarized_writer_refused');
    }
    // The job's own writer is admitted (the facade supplies it — see writeSummarized).
    const admitted = await notes.writeSummarized({
      summary: 'Aim for a median of 14 words a sentence, between 8 and 24, across 2000 messages.',
      how_to_apply: 'Split at the first comma.', surface: 'chat', basis: measureBasis(),
    });
    assert.equal(admitted.ok, true, JSON.stringify(admitted));
  });

  it('a measure rule is refused on write and on update when a numeral is outside its basis', async () => {
    const bad = await notes.writeSummarized({
      summary: 'Aim for a median of 15 words a sentence, between 8 and 24, across 2000 messages.',
      how_to_apply: null, surface: 'email', basis: measureBasis({ surface: 'email' }),
    });
    assert.equal(bad.ok, false);
    assert.equal(bad.reason, 'number_not_in_basis');

    const tooFew = await notes.writeSummarized({
      summary: 'Aim for a median of 14 words a sentence, between 8 and 24, across 2000 messages.',
      how_to_apply: null, surface: 'document', basis: measureBasis({ rows: 30, surface: 'document' }),
    });
    assert.equal(tooFew.ok, false);
    assert.equal(tooFew.reason, 'too_few_rows');

    const belowFloor = await notes.writeSummarized({
      summary: 'Avoid the word "very".', how_to_apply: null, surface: 'email', basis: wordingBasis({ value: 0.4, surface: 'email' }),
    });
    assert.equal(belowFloor.ok, false);
    assert.equal(belowFloor.reason, 'support_below_floor');

    // The same measure note, with every numeral inside the basis, is stored — and its UPDATE is
    // checked the same way.
    const ok = await notes.writeSummarized({
      summary: 'Aim for a median of 14 words a sentence, between 8 and 24, across 2000 messages.',
      how_to_apply: 'Split at the first comma.', surface: 'chat', basis: measureBasis(),
    });
    assert.equal(ok.ok, true, JSON.stringify(ok));
    const updated = await notes.updateSummarized({
      id: ok.id, expected_revision: ok.revision,
      summary: 'Aim for a median of 99 words a sentence, between 8 and 24, across 2000 messages.',
      how_to_apply: null, basis: measureBasis(),
    });
    assert.equal(updated.ok, false);
    assert.equal(updated.reason, 'number_not_in_basis');
    assert.equal(brain.getKnowledge(ok.id).status, 'active', 'a refused update writes nothing');
  });

  // A writing rule is proved by its `basis`, so the numbers are part of its content — two
  // writing notes equal in every field but `basis` are NOT the same note, and every other note type
  // still ignores the field (the door drops it; `_sameNote` never reads it off a non-writing note).
  it('_sameNote compares the basis of a writing note and ignores it for every other type', async () => {
    const RULE = 'Prefer a median of 14 words a sentence.';
    const shifted = () => {
      const basis = measureBasis({ surface: 'text' });
      return { ...basis, measures: [{ ...basis.measures[0], p10: 6 }] };
    };

    const first = await notes.writeSummarized({
      summary: RULE, how_to_apply: null, surface: 'text', basis: measureBasis({ surface: 'text' }),
    });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.changed, true);

    // The same text and the same basis is the same note: a replay reuses the row, it never writes one.
    const replay = await notes.writeSummarized({
      summary: RULE, how_to_apply: null, surface: 'text', basis: measureBasis({ surface: 'text' }),
    });
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assert.equal(replay.changed, false, 'an identical rule is the same note');
    assert.equal(replay.reused, true);
    assert.equal(replay.id, first.id);

    // A note equal in every field BUT its basis is NOT the same note: the write is a correction of the
    // key (which only the job's own update path may make), never a no-op that keeps stale numbers.
    const notTheSame = await notes.writeSummarized({
      summary: RULE, how_to_apply: null, surface: 'text', basis: shifted(),
    });
    assert.equal(notTheSame.ok, false, JSON.stringify(notTheSame));
    assert.equal(notTheSame.reason, 'revision_required');
    assert.equal(brain.getKnowledge(first.id).status, 'active', 'the refused write changed nothing');

    // ... and the correction that DOES reach the store: same text, new basis, revision + 1.
    const corrected = await notes.updateSummarized({
      id: first.id, expected_revision: first.revision, summary: RULE, how_to_apply: null, basis: shifted(),
    });
    assert.equal(corrected.ok, true, JSON.stringify(corrected));
    assert.equal(corrected.changed, true, 'same text, new basis: the correction is applied, not replayed');
    assert.equal(agentMemoryOf(corrected.id).revision, first.revision + 1);
    assert.equal(agentMemoryOf(corrected.id).basis.measures[0].p10, 6, 'the stored numbers are the new ones');
    assert.equal(brain.getKnowledge(first.id).status, 'superseded');

    // Every other note type still ignores `basis` entirely: the door drops the field, so the second
    // write of the same sentence is the same note (a supplied basis cannot fork it).
    const body = 'The owner keeps the release checklist in the shared folder.';
    const plain = (basis) => ({
      key: 'release-checklist', type: 'fact', summary: body.slice(0, 40), body, why: null, how_to_apply: null,
      scope: { kind: 'repository', id: REPO }, ...(basis === undefined ? {} : { basis }),
    });
    const source = statedSource(body);
    const one = await brainWrite('commitAgentMemory', { action: 'remember', note: plain(), evidence: source.evidence, context: statedContext() });
    assert.equal(one.ok, true, JSON.stringify(one));
    assert.equal(one.changed, true, 'the first write is the new row');
    const two = await brainWrite('commitAgentMemory', {
      action: 'remember', note: plain({ kind: 'measure', population: { rows: 10 }, measures: [] }),
      evidence: source.evidence, context: statedContext(),
    });
    assert.equal(two.ok, true, JSON.stringify(two));
    assert.equal(two.changed, false, 'a non-writing note ignores any basis field');
    assert.equal(two.id, one.id);
  });

  it('updateSummarized leaves the old row superseded and the new row at revision + 1', async () => {
    const first = await notes.writeSummarized({
      summary: 'Prefer a median of 14 words, between 8 and 24, across 2000 messages.',
      how_to_apply: null, surface: 'document', basis: measureBasis({ surface: 'document' }),
    });
    assert.equal(first.ok, true, JSON.stringify(first));
    const second = await notes.updateSummarized({
      id: first.id, expected_revision: first.revision,
      summary: 'Prefer a median of 14 words, never above 24, across 2000 messages.',
      how_to_apply: null, basis: measureBasis({ surface: 'document' }),
    });
    assert.equal(second.ok, true, JSON.stringify(second));

    // Both replicated columns, asserted on the stored rows.
    const old = brain.getKnowledge(first.id);
    const next = brain.getKnowledge(second.id);
    assert.equal(old.status, 'superseded');
    assert.equal(old.superseded_by, second.id);
    assert.equal(next.status, 'active');
    assert.equal(agentMemoryOf(second.id).revision, 2);
  });

  it('supersedeInto([a, b], c) supersedes both rows and points them at c', async () => {
    const a = await notes.writeSummarized({ summary: 'Avoid the word "very".', how_to_apply: null, surface: 'chat', basis: wordingBasis() });
    const b = await notes.writeSummarized({ summary: 'Prefer the active voice.', how_to_apply: null, surface: 'chat', basis: wordingBasis() });
    const c = await notes.writeSummarized({ summary: 'Prefer the shorter verb.', how_to_apply: null, surface: 'chat', basis: wordingBasis() });
    assert.deepEqual([a.ok, b.ok, c.ok], [true, true, true], JSON.stringify([a, b, c]));

    const merged = notes.supersedeInto([a.id, b.id], c.id);
    assert.equal(merged.ok, true, JSON.stringify(merged));
    for (const id of [a.id, b.id]) {
      const row = brain.getKnowledge(id);
      assert.equal(row.status, 'superseded');
      assert.equal(row.superseded_by, c.id);
    }
    assert.equal(brain.getKnowledge(c.id).status, 'active');
  });

  it('supersedeInto refuses a stated rule as the target of a summarized successor', async () => {
    const stated = await writeStatedRule({
      summary: 'Always end a message with the next step', body: 'Always end a message with the next step, not a question.',
    });
    assert.equal(stated.ok, true, JSON.stringify(stated));
    const summarized = await notes.writeSummarized({
      summary: 'Prefer the concrete noun.', how_to_apply: null, surface: 'email', basis: wordingBasis({ surface: 'email' }),
    });
    assert.equal(summarized.ok, true, JSON.stringify(summarized));

    const refused = notes.supersedeInto([stated.id], summarized.id);
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, 'stated_rule_immutable');
    assert.equal(brain.getKnowledge(stated.id).status, 'active', 'the owner\'s own rule was not touched');

    // The dedupe allowed here: a learned rule may be absorbed BY the user's own words.
    const absorbed = notes.supersedeInto([summarized.id], stated.id);
    assert.equal(absorbed.ok, true, JSON.stringify(absorbed));
    assert.equal(brain.getKnowledge(summarized.id).status, 'superseded');
    assert.equal(brain.getKnowledge(summarized.id).superseded_by, stated.id);
  });

  it('setShown(id, false) hides a summarized rule from recall and from the active list, and the row survives', async () => {
    const written = await notes.writeSummarized({
      summary: 'Prefer the second person for instructions.', how_to_apply: null, surface: 'chat', basis: wordingBasis(),
    });
    assert.equal(written.ok, true, JSON.stringify(written));
    const identity = recallIdentity({ repository_id: '/repo/unrelated', allow_global: true });
    const query = 'second person instructions';

    const before_ = await agentMemoryRecall.recallAgentMemory({ query, identity });
    assert.equal(before_.status, 'ok', JSON.stringify(before_.diagnostics));
    assert.ok(before_.notes.some((note) => note.id === written.id), 'the active rule is recalled');

    const hidden = notes.setShown(written.id, false);
    assert.equal(hidden.ok, true, JSON.stringify(hidden));
    assert.equal(hidden.status, 'disputed');
    assert.equal(brain.getKnowledge(written.id).status, 'disputed');

    const recalled = await agentMemoryRecall.recallAgentMemory({ query, identity });
    assert.equal(recalled.notes.some((note) => note.id === written.id), false, 'a disputed rule is not delivered');

    const active = notes.listWritingNotes({ statuses: ['active'] });
    assert.equal(active.notes.some((note) => note.id === written.id), false);
    const disputed = notes.listWritingNotes({ statuses: ['disputed'] });
    assert.ok(disputed.notes.some((note) => note.id === written.id), 'it is kept, not deleted');

    // A stated rule may not be hidden at all.
    const stated = await writeStatedRule({ summary: 'Keep the greeting short', body: 'Keep the greeting short and warm.' });
    assert.equal(notes.setShown(stated.id, false).reason, 'stated_rule_immutable');

    const shown = notes.setShown(written.id, true);
    assert.equal(shown.ok, true, JSON.stringify(shown));
    assert.equal(brain.getKnowledge(written.id).status, 'active');
    const back = await agentMemoryRecall.recallAgentMemory({ query, identity });
    assert.ok(back.notes.some((note) => note.id === written.id), 'the same row is delivered again');
    assert.ok(brain.getKnowledge(written.id), 'the row was never deleted');
  });

  it('the rendered line carries the surface and the origin wording', async () => {
    const stated = await writeStatedRule({ summary: 'Keep the sign-off short', body: 'Keep the sign-off short and warm.' });
    assert.equal(stated.ok, true, JSON.stringify(stated));
    const statedRow = brain.getKnowledge(stated.id);
    const date = statedRow.valid_from.slice(0, 10);
    const statedView = notes.listWritingNotes({ statuses: ['active'] }).notes.find((note) => note.id === stated.id);
    assert.ok(statedView, 'the stored rule reads back as a row view');
    const statedLine = agentMemoryBriefing.renderWritingRules([statedView]).split('\n').pop();
    assert.equal(statedLine, `- [${stated.id} r1] writing · chat (you said, ${date}): Keep the sign-off short`);

    const learned = await notes.writeSummarized({
      summary: 'Prefer a median of 14 words a sentence, between 8 and 24, across 2000 messages.',
      how_to_apply: 'Split at the first comma.', surface: 'email', basis: measureBasis({ surface: 'email' }),
    });
    assert.equal(learned.ok, true, JSON.stringify(learned));
    const learnedView = notes.listWritingNotes({ statuses: ['active'] }).notes.find((note) => note.id === learned.id);
    assert.ok(learnedView, 'the stored learned rule reads back as a row view');
    const learnedLine = agentMemoryBriefing.renderWritingRules([learnedView]).split('\n')[1];
    assert.equal(
      learnedLine,
      `- [${learned.id} r1] writing · email (learned from 2,000 of your emails, 2026-11-18): Prefer a median of 14 words a sentence, between 8 and 24, across 2000 messages.`,
    );
    assert.equal(agentMemoryBriefing.WRITING_RULES_LINE,
      'Rules marked "you said" are the owner\'s own words; where a learned rule disagrees, follow what they said.');

    // And the same line is what the recall brief renders for the same note.
    const recalled = await agentMemoryRecall.recallAgentMemory({
      query: 'sign-off short', identity: recallIdentity({ repository_id: '/repo/unrelated', allow_global: true }),
    });
    const formatted = agentMemoryBriefing.format({ notes: recalled.notes });
    assert.ok(formatted.text.includes(`writing · chat (you said, ${date}): Keep the sign-off short`), formatted.text);
  });
});

describe('MEMDA_WRITING_RULES=0', () => {
  let saved = null;
  let offDir = null;

  // This suite needs a LIVE brain (the door is what refuses), so it opens its own fixture after the
  // suite above has closed its own. The env value is set in before() and restored in after().
  before(() => {
    saved = process.env.MEMDA_WRITING_RULES;
    process.env.MEMDA_WRITING_RULES = '0';
    offDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-writing-off-'));
    cloneDb(offDir);
  });

  after(() => {
    try { brain.closeDb(); } catch { /* expected: the fixture brain may already be closed by the runner */ }
    if (offDir) fs.rmSync(offDir, { recursive: true, force: true });
    if (saved === undefined) delete process.env.MEMDA_WRITING_RULES;
    else process.env.MEMDA_WRITING_RULES = saved;
  });

  it('refuses the type at the door and renders nothing for it', async () => {
    const note = {
      key: 'writing/chat/stated/deadbeefdead', type: 'writing', summary: 'Keep it short.',
      body: 'Keep it short, always.', why: null, how_to_apply: null,
      scope: { kind: 'global', id: 'owner' }, applies_to: { surface: 'chat' }, origin: 'stated',
    };
    const refused = await brainWrite('commitAgentMemory', {
      action: 'remember', note, evidence: [],
      context: { session_id: SESSION, repository_id: REPO, allow_global: true, native_memory: null },
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, 'invalid_type');

    assert.equal(agentMemoryBriefing.renderWritingRules([
      { id: 'w-off', revision: 1, origin: 'stated', surface: 'chat', summary: 'Keep it short.' },
    ]), '');
    const formatted = agentMemoryBriefing.format({
      notes: [{ id: 'w-off', revision: 1, origin: 'stated', surface: 'chat', summary: 'Keep it short.', writing_rule: true }],
    });
    assert.equal(formatted.text, '', 'a writing note renders nothing at all with the flag off');
    assert.deepEqual(formatted.included_ids, []);
  });
});
