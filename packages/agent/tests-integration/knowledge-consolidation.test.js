'use strict';

// Consolidate on write. Real temp brain (cloneDb), injected
// extractFn / verdictFn / completeForRole — no provider, no embedding calls, no ports.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain.js');
const think = require('../loops/think');
const { resolveVerdicts, CANDIDATE_CAP } = require('../extraction/consolidation');
const { buildNormalizedKeySql } = require('../brain/knowledge-upsert');
const { cloneDb } = require('../tests/helpers/temp-brain-db');

const OWNER = 'KgOwner';
let tmpDir;
let llm;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-kg-consolidation-'));
  cloneDb(tmpDir, { brainModule: brain });
  brain.setOwner('name', OWNER);
  llm = { calls: 0 };
});
afterEach(() => {
  brain.closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// A stub LLM that answers every candidate listed in the prompt with `verdict` and counts its calls.
function stubCompleteFor(verdict, { candidateId } = {}) {
  return async ({ messages }) => {
    llm.calls += 1;
    const out = [];
    let index = -1;
    for (const line of messages[0].content.split('\n')) {
      const entry = line.match(/<new_entry index="(\d+)">/);
      if (entry) index = Number(entry[1]);
      const cand = line.match(/<existing_knowledge id="([^"]+)">/);
      if (cand) out.push({ entry_index: index, candidate_id: candidateId || cand[1], verdict, reason: 'stub' });
    }
    return { content: JSON.stringify(out) };
  };
}
const verdictFnWith = (completeForRole) => (entries, deps) => resolveVerdicts(entries, { ...deps, completeForRole });
const neverReached = async () => { throw new Error('LLM must not be reached'); };

function triple(subject, predicate, object, confidence, extra = {}) {
  return { category: 'preference', subject, predicate, object, confidence, ...extra };
}

async function runThink(entriesFor, verdictFn) {
  const mem = brain.insertMemory({ source: 'memda-chat', memory_type: 'observation', content: `kg probe ${Math.random()}`, timestamp: new Date().toISOString() });
  const result = await think.runOnce({
    extractFn: async (memories) => {
      const out = entriesFor(memories.map((m) => m.id));
      out._classifications = [];
      return out;
    },
    verdictFn,
  });
  return { result, mem };
}

const active = (subject, predicate) => brain.findKnowledge({ subject, predicate, status: 'active' });

describe('a re-extracted triple confirms instead of duplicating', () => {
  it('second extraction keeps the row count, bumps times_confirmed, advances last_confirmed, takes max confidence', async () => {
    await runThink((ids) => [triple(OWNER, 'likes', 'espresso', 0.7, { source_memory_ids: ids })], verdictFnWith(neverReached));
    brain.getDb().prepare("UPDATE knowledge SET last_confirmed = '2020-01-01T00:00:00.000Z' WHERE subject = ?").run(OWNER);
    const [first] = active(OWNER, 'likes');
    assert.equal(first.times_confirmed, 1);
    const { result } = await runThink((ids) => [triple(OWNER, 'likes', 'Espresso.', 0.9, { source_memory_ids: ids })], verdictFnWith(neverReached));
    const rows = brain.findKnowledge({ subject: OWNER, predicate: 'likes' });
    assert.equal(rows.length, 1, 'no duplicate row');
    assert.equal(rows[0].id, first.id);
    assert.equal(rows[0].times_confirmed, 2);
    assert.ok(rows[0].last_confirmed > first.last_confirmed, 'last_confirmed advanced');
    assert.equal(rows[0].confidence, 0.9);
    assert.equal(JSON.parse(rows[0].source_memory_ids).length, 2, 'source memory ids are merged');
    assert.equal(llm.calls, 0);
    assert.equal(result.confirmed, 1);
    assert.equal(result.added, 0);
  });
});

describe('same-key different-object verdicts', () => {
  const seed = () => brain.insertKnowledge({ category: 'preference', subject: OWNER, predicate: 'prefers_db', object: 'MySQL', confidence: 0.9 });
  const sqlite = (ids) => [triple(OWNER, 'prefers_db', 'SQLite', 0.9, { source_memory_ids: ids })];

  it('supersedes: old row superseded with valid_to and superseded_by, new row active, no question', async () => {
    const old = seed();
    const { result } = await runThink(sqlite, verdictFnWith(stubCompleteFor('supersedes')));
    const oldRow = brain.getKnowledge(old.id);
    const [fresh] = active(OWNER, 'prefers_db');
    assert.equal(oldRow.status, 'superseded');
    assert.ok(oldRow.valid_to);
    assert.equal(oldRow.superseded_by, fresh.id);
    assert.equal(fresh.object, 'SQLite');
    assert.equal(brain.listQuestions({ question_type: 'contradiction' }).length, 0);
    assert.equal(result.superseded, 1);
    assert.equal(result.added, 1);
  });

  it('compatible: both stay active, no question', async () => {
    seed();
    await runThink(sqlite, verdictFnWith(stubCompleteFor('compatible')));
    assert.deepEqual(active(OWNER, 'prefers_db').map((r) => r.object).sort(), ['MySQL', 'SQLite']);
    assert.equal(brain.listQuestions({ question_type: 'contradiction' }).length, 0);
  });

  it('duplicate: confirms the old row, no new row', async () => {
    const old = seed();
    const { result } = await runThink(sqlite, verdictFnWith(stubCompleteFor('duplicate')));
    const rows = brain.findKnowledge({ subject: OWNER, predicate: 'prefers_db' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, old.id);
    assert.equal(rows[0].times_confirmed, 2);
    assert.equal(result.confirmed, 1);
  });

  it('a failing LLM adds the entry with no question', async () => {
    seed();
    const { result } = await runThink(sqlite, verdictFnWith(async () => { throw new Error('llm down'); }));
    assert.equal(active(OWNER, 'prefers_db').length, 2);
    assert.equal(brain.listQuestions({ question_type: 'contradiction' }).length, 0);
    assert.equal(result.added, 1);
  });

  it('two entries superseding the same row: the first wins, the later one is ADDed', async () => {
    const old = seed();
    const { result } = await runThink((ids) => [
      triple(OWNER, 'prefers_db', 'SQLite', 0.9, { source_memory_ids: ids }),
      triple(OWNER, 'prefers_db', 'Postgres', 0.9, { source_memory_ids: ids }),
    ], verdictFnWith(stubCompleteFor('supersedes')));
    assert.equal(brain.getKnowledge(old.id).status, 'superseded');
    assert.equal(result.superseded, 1);
    assert.equal(result.added, 2);
    assert.equal(active(OWNER, 'prefers_db').length, 2);
  });
});

describe('the confidence guard', () => {
  it('a 0.2 entry against a 0.9 row keeps both active and asks exactly one question', async () => {
    const old = brain.insertKnowledge({ category: 'work', subject: OWNER, predicate: 'works_at', object: 'CompanyA', confidence: 0.9 });
    await runThink((ids) => [triple(OWNER, 'works_at', 'CompanyB', 0.2, { category: 'work', source_memory_ids: ids })], verdictFnWith(stubCompleteFor('supersedes')));
    assert.equal(brain.getKnowledge(old.id).status, 'active');
    assert.equal(active(OWNER, 'works_at').length, 2);
    const questions = brain.listQuestions({ status: 'pending', question_type: 'contradiction' });
    assert.equal(questions.length, 1);
    assert.match(questions[0].question, /CompanyB.*conf 0\.20.*CompanyA.*conf 0\.90.*keep which\?/);
  });
});

describe('a verdict naming an unknown candidate is dropped', () => {
  it('commits the batch, ADDs the entry, and counts verdictsDropped', async () => {
    brain.insertKnowledge({ category: 'preference', subject: OWNER, predicate: 'prefers_db', object: 'MySQL', confidence: 0.9 });
    const { result } = await runThink(
      (ids) => [triple(OWNER, 'prefers_db', 'SQLite', 0.9, { source_memory_ids: ids })],
      verdictFnWith(stubCompleteFor('supersedes', { candidateId: 'nope' })),
    );
    assert.equal(result.verdictsDropped, 1);
    assert.equal(result.added, 1);
    assert.equal(active(OWNER, 'prefers_db').length, 2);
    assert.equal(brain.listMemories({ extractionStatus: 'done' }).length, 1, 'the batch committed');
  });
});

describe('the candidate set is bounded and index-served', () => {
  it('caps candidates at 40 and the key lookup plan uses idx_knowledge_active_subject', async () => {
    const db = brain.getDb();
    db.transaction(() => {
      for (let i = 0; i < 1000; i += 1) brain.insertKnowledge({ category: 'technical', subject: 'BigSubject', predicate: `pred_${i}`, object: `obj_${i}`, confidence: 0.5 });
      for (let i = 0; i < 50; i += 1) brain.insertKnowledge({ category: 'technical', subject: 'BigSubject', predicate: 'uses', object: `tool_${i}`, confidence: 0.5 });
    })();
    assert.ok(brain.findKnowledgeByNormalizedKey('bigsubject', 'USES', { limit: 40 }).length <= 40);
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${buildNormalizedKeySql(3, 3)}`).all(...Array(7).fill('x')).map((r) => r.detail).join('\n');
    assert.match(plan, /idx_knowledge_active_subject/);

    const results = await resolveVerdicts(
      [triple('BigSubject', 'uses', 'new_tool', 0.5, { category: 'technical' })],
      { brain, completeForRole: async () => ({ content: '[]' }), ownerName: OWNER, logger: { warn() {}, debug() {} } },
    );
    assert.ok(results[0].candidates.length <= CANDIDATE_CAP);
    assert.equal(results[0].candidates.length, CANDIDATE_CAP);
    assert.equal(results[0].verdict.kind, 'ADD');
  });
});

describe('sliding window: the same facts extracted three times stay one row each', () => {
  it('6 triples x 3 runs leave 6 rows with times_confirmed 3', async () => {
    const extract = (ids) => Array.from({ length: 6 }, (_, i) => triple(OWNER, `trait_${i}`, `value ${i}`, 0.8, { source_memory_ids: ids }));
    for (let run = 0; run < 3; run += 1) await runThink(extract, verdictFnWith(neverReached));
    const rows = brain.findKnowledge({ subject: OWNER, status: 'active' });
    assert.equal(rows.length, 6);
    assert.ok(rows.every((r) => r.times_confirmed === 3), JSON.stringify(rows.map((r) => r.times_confirmed)));
    assert.equal(llm.calls, 0);
  });
});

describe('upsertKnowledgeWithVerdict', () => {
  it('skips a missing or already superseded old id instead of throwing', () => {
    const gone = brain.insertKnowledge({ category: 'technical', subject: 's', predicate: 'p', object: 'o1' });
    const fresh = brain.insertKnowledge({ category: 'technical', subject: 's', predicate: 'p', object: 'o2' });
    brain.supersedeKnowledge(gone.id, fresh.id);
    const out = brain.upsertKnowledgeWithVerdict(
      { category: 'technical', subject: 's', predicate: 'p', object: 'o3', confidence: 0.6, source_memory_ids: [] },
      { kind: 'SUPERSEDE', oldIds: ['missing-id', gone.id, fresh.id] },
    );
    assert.equal(out.verdict, 'superseded');
    assert.deepEqual(out.supersededIds, [fresh.id]);
    assert.equal(out.skippedOldIds, 2);
  });

  it('CONFIRM with an unknown targetId inserts a new row instead of throwing', () => {
    const out = brain.upsertKnowledgeWithVerdict(
      { category: 'technical', subject: 's3', predicate: 'p', object: 'o', confidence: 0.6, source_memory_ids: [] },
      { kind: 'CONFIRM', targetId: 'vanished-id' },
    );
    assert.equal(out.verdict, 'added');
    assert.equal(brain.getKnowledge(out.id).object, 'o');
  });

  it('caps merged source_memory_ids at 20, oldest first', () => {
    const { id } = brain.insertKnowledge({ category: 'technical', subject: 's2', predicate: 'p', object: 'o', source_memory_ids: JSON.stringify(Array.from({ length: 15 }, (_, i) => `a${i}`)) });
    brain.upsertKnowledgeWithVerdict({ subject: 's2', predicate: 'p', object: 'o', confidence: 0.5, source_memory_ids: Array.from({ length: 15 }, (_, i) => `b${i}`) }, { kind: 'CONFIRM', targetId: id });
    const ids = JSON.parse(brain.getKnowledge(id).source_memory_ids);
    assert.equal(ids.length, 20);
    assert.equal(ids[0], 'a10');
    assert.equal(ids[19], 'b14');
  });
});
