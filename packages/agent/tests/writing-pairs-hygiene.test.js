'use strict';

// Pair-store hygiene: structured personal data and quoted /
// forwarded text never become a candidate or a served pair, and a request is served from its own
// channel family first (lib/exemplar-text.js containsPii / cleanExemplarText / familyTier). Its own
// file because tests/writing-pairs.test.js is at the file-size cap.
//
// This file also holds the per-SURFACE build/plan/read tests
// (and the moved `planBuild` test), for the same reason — the build's own
// file is at the cap.
//
// Unit tier: the brain is the shared fixture (tests/helpers/temp-brain-db.js `cloneDb`); no network,
// no LLM, no live brain.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  NEUTRALIZE_PROMPT, PAIR_SURFACES, BATCH, PACK_K, candidateUnits, promptSha, selectPairs,
  selectPackPairs, buildPairs, planBuild, livePairCounts, countLivePairs, splitOf,
  writingPairsJobDescriptor, recordEditPair, EDIT_PAIR_MAX_CHARS, MIN_SENTENCE_WORDS, EDIT_FLOOR_ORIGIN,
} = require('../memory/writing-pairs');
const writingProfile = require('../memory/writing-profile');
const { pairSurfacePredicate, pairSurfacesOf, ruleSurfacePredicate } = require('../memory/owner-rows');
const { pairSurfaceOfFamily, pairSurfaceOfRow, rowFamily } = require('../lib/exemplar-text');
const { pairsForSurface } = require('../memory/writing-rules');
const { cloneDb } = require('./helpers/temp-brain-db');

let dir;
let db;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'writing-pairs-hygiene-'));
});

after(() => {
  try { if (db) db.close(); } catch { /* expected: a fixture handle that was already released */ }
  fs.rmSync(dir, { recursive: true, force: true });
});

function freshBrain(name) {
  try { if (db) db.close(); } catch { /* expected: the previous fixture handle was already released */ }
  db = cloneDb(dir, { name });
  return db;
}

function insertMemoryRow(row) {
  db.prepare(
    `INSERT INTO memories
       (id, source, source_id, source_channel, memory_type, direction, content, metadata, timestamp, occurred_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id, row.source, row.source_id, row.source_channel ?? null, row.memory_type, 'outbound',
    row.content, row.metadata ?? null, row.timestamp, Date.parse(row.timestamp) || null,
  );
}

function insertRow(row) {
  insertMemoryRow({
    id: `${row.source_id}:id`,
    source: row.source || 'slack',
    memory_type: row.memory_type || 'message_sent',
    content: row.content,
    timestamp: row.timestamp || new Date(Date.now() - (row.ageMs || 0)).toISOString(),
    source_id: row.source_id,
    metadata: row.metadata === undefined ? null : JSON.stringify(row.metadata),
  });
}

/** The generated sentence for fixture row `i` -- 20 prose words, one sentence, unique per i. */
function ownerSentence(i) {
  return `Item ${i} needs one clear owner, a short written plan, and a weekly check-in so the team can move forward together.`;
}

function insertOwnerSentences({ count, name }) {
  for (let i = 1; i <= count; i += 1) {
    insertRow({ content: ownerSentence(i), source_id: `${name}:${i}`, ageMs: count - i });
  }
}

function pairRows(where = '') {
  return db.prepare(
    `SELECT id, content, metadata, timestamp FROM memories
      WHERE source = 'memda-writing' AND memory_type = 'writing_pair' ${where}`,
  ).all();
}

function metaOf(row) {
  return JSON.parse(row.metadata);
}

/** Pull the numbered inputs back out of the prompt the seam receives. */
function extractInputs(messages) {
  const content = String(messages[0].content);
  const marker = `${NEUTRALIZE_PROMPT}\n\n`;
  assert.ok(content.startsWith(marker), 'the prompt is the fixed instruction plus the numbered sentences');
  return content.slice(marker.length).split('\n').map((line) => line.replace(/^\d+\.\s*/, ''));
}

/**
 * A deterministic, offline embedding seam: a fixed pseudo-vector per text, so `buildPairs` takes the
 * farthest-point path without a provider.
 */
async function fixedEmbed(texts) {
  return texts.map((text) => {
    const hex = crypto.createHash('sha256').update(text, 'utf8').digest('hex');
    return [parseInt(hex.slice(0, 4), 16) / 65535, parseInt(hex.slice(4, 8), 16) / 65535];
  });
}

/**
 * A deterministic `complete` stub: the word-reversed paraphrase of every input (digits intact). With
 * `mismatchEvery = k`, every k-th input of the whole walk (positions k-1, 2k-1, ...) has its first
 * digit shifted, which the fact check must refuse.
 */
function reverseStub({ mismatchEvery = 0 } = {}) {
  let position = 0;
  const calls = [];
  const seam = async (messages) => {
    const inputs = extractInputs(messages);
    calls.push({ count: inputs.length });
    return JSON.stringify(inputs.map((text) => {
      const at = position;
      position += 1;
      let neutral = text.split(/\s+/).reverse().join(' ');
      if (mismatchEvery && at % mismatchEvery === mismatchEvery - 1) {
        const digit = neutral.match(/\d+/);
        if (digit) neutral = neutral.replace(digit[0], String(Number(digit[0]) + 1));
      }
      return neutral;
    }));
  };
  seam.calls = calls;
  return seam;
}

describe('candidate hygiene', () => {
  test('a sentence with personal data, and forwarded text, never becomes a candidate', () => {
    freshBrain('pii.db');
    insertRow({
      content: 'Thanks for the quick turnaround on the vendor review this week. You can reach me at 555-010-0199 any time after lunch today.',
      source_id: 'pii:phone',
    });
    insertRow({
      content: 'Sharing this for context before our sync. ---------- Forwarded message --------- From: Someone Else <someone@example.com> Subject: the whole garden plan for the club members and its many tasks',
      source_id: 'pii:fwd',
    });
    const texts = candidateUnits({ surface: 'chat', brainDb: db }).map((unit) => unit.text);
    assert.deepEqual(texts, ['Thanks for the quick turnaround on the vendor review this week.']);
  });
});

describe('selectPairs serve-time hygiene and channel order', () => {
  test('personal data and quoted text are never served; a Slack request gets Slack pairs first', () => {
    freshBrain('select-hygiene.db');
    const prompt_sha = promptSha();
    const source = (id, src, type) => insertMemoryRow({
      id, source: src, memory_type: type, content: `source row ${id}`, timestamp: '2026-01-01T00:00:00Z', source_id: id,
    });
    source('src-slack', 'slack', 'message_sent');
    source('src-text', 'imessage', 'message_sent');
    source('src-email', 'email', 'email_sent');
    let sequence = 0;
    const pair = (content, src, fp_rank, neutral = `neutral ${fp_rank}`) => {
      sequence += 1;
      insertMemoryRow({
        id: `hyg:${sequence}`,
        source: 'memda-writing',
        memory_type: 'writing_pair',
        content,
        timestamp: '2026-01-01T00:00:00Z',
        source_id: `hyg:${sequence}`,
        metadata: JSON.stringify({
          register: 'message', neutral, origin: 'synthetic', split: 'train', fp_rank, revoked_at: null,
          source_memory_id: src, built_with: { model: null, prompt_sha },
        }),
      });
    };
    pair('text message sentence about dinner plans tonight', 'src-text', 0);
    pair('email sentence about the vendor contract renewal', 'src-email', 1);
    pair('slack sentence about the rollout plan this week', 'src-slack', 2);
    pair('reach me at 555-010-0199 after the standup', 'src-slack', 3);
    pair('slack sentence with a neutral that leaks', 'src-slack', 4, 'write to a.person@example.com');
    pair('FYI ---------- Forwarded message --------- From: Someone', 'src-email', 5);

    const plain = selectPairs({ register: 'message', brainDb: db }).map((p) => p.original);
    assert.deepEqual(plain, [
      'text message sentence about dinner plans tonight',
      'email sentence about the vendor contract renewal',
      'slack sentence about the rollout plan this week',
    ], 'no surface: stored fp_rank order, personal data and quoted text dropped');

    assert.deepEqual(selectPairs({ register: 'message', surface: 'slack_dm', brainDb: db }).map((p) => p.original), [
      'slack sentence about the rollout plan this week',
      'text message sentence about dinner plans tonight',
      'email sentence about the vendor contract renewal',
    ], 'slack first, the rest keep fp_rank order');

    assert.deepEqual(selectPairs({ register: 'message', surface: 'doc', brainDb: db }).map((p) => p.original), [
      'email sentence about the vendor contract renewal',
      'slack sentence about the rollout plan this week',
      'text message sentence about dinner plans tonight',
    ], 'a document prefers email, then Slack, prose');
  });

  test('a document pair is neither helped nor hurt by having a live source row', () => {
    freshBrain('doc-tier.db');
    const prompt_sha = promptSha();
    // A live drive chunk row, plus a pair whose source row is gone. Both are `document` PAIRS for the
    // pair surfaces; neither is a serving FAMILY (`rowFamily` keeps its own vocabulary), so both take
    // the same "unknown family" tier and the stored fp_rank order decides -- the earlier behaviour.
    insertMemoryRow({
      id: 'doc-src', source: 'drive', memory_type: 'drive_doc_chunk',
      content: 'the document chunk', timestamp: '2026-01-01T00:00:00Z', source_id: 'doc-src',
    });
    let sequence = 0;
    const pair = (src, fp_rank) => {
      sequence += 1;
      insertMemoryRow({
        id: `doctier:${sequence}`,
        source: 'memda-writing',
        memory_type: 'writing_pair',
        content: `document sentence number ${sequence} about the garden and the planting plan`,
        timestamp: '2026-01-01T00:00:00Z',
        source_id: `doctier:${sequence}`,
        metadata: JSON.stringify({
          register: 'document', neutral: `neutral doctier ${sequence}`, origin: 'synthetic', split: 'train',
          fp_rank, revoked_at: null, source_memory_id: src, built_with: { model: null, prompt_sha },
        }),
      });
    };
    pair('doc-src', 0); // the source row exists
    pair('doc-gone', 1); // the source row is gone

    assert.deepEqual(selectPairs({ register: 'document', surface: 'doc', brainDb: db }).map((p) => p.original), [
      'document sentence number 1 about the garden and the planting plan',
      'document sentence number 2 about the garden and the planting plan',
    ], 'one tier for both document pairs, so the stored fp_rank order survives');
  });
});

// ------------------------------------------------------------------------------------------------
// A thin MESSAGE surface is visible to the
// drafter. `selectPackPairs` reports `pairs_thin` with `{have, want}` when the request surface's own
// pairs are fewer than PACK_K, even though another message surface fills the pack.

describe('a thin message surface reports its own gap', () => {
  const prompt_sha = promptSha();

  /** One source row per channel family a pair can point at (email, Slack/chat). */
  function insertSurfaceSources() {
    insertMemoryRow({
      id: 'src-email', source: 'email', memory_type: 'email_sent',
      content: 'email source row', timestamp: '2026-01-01T00:00:00Z', source_id: 'src-email',
    });
    insertMemoryRow({
      id: 'src-slack', source: 'slack', memory_type: 'message_sent',
      content: 'slack source row', timestamp: '2026-01-01T00:00:00Z', source_id: 'src-slack',
    });
  }

  let sequence = 0;
  /** A synthetic train pair whose surface comes from its SOURCE row (cyc: 'email' -> email, else chat). */
  function insertPair(family, fp_rank) {
    sequence += 1;
    const src = family === 'email' ? 'src-email' : 'src-slack';
    insertMemoryRow({
      id: `seed:${sequence}`,
      source: 'memda-writing',
      memory_type: 'writing_pair',
      content: `sentence ${sequence} about the garden rollout and the helpers who carry it`,
      timestamp: '2026-01-01T00:00:00Z',
      source_id: `seed:${sequence}`,
      metadata: JSON.stringify({
        register: 'message', neutral: `neutral ${sequence}`, origin: 'synthetic', split: 'train',
        fp_rank, revoked_at: null, source_memory_id: src, built_with: { model: null, prompt_sha },
      }),
    });
  }

  test('5 email + 20 chat pairs -> a thin email surface is named with have/want', () => {
    freshBrain('message-gap.db');
    sequence = 0;
    insertSurfaceSources();
    for (let i = 0; i < 5; i += 1) insertPair('email', i);
    for (let i = 0; i < 20; i += 1) insertPair('chat', 100 + i);

    const thin = selectPackPairs(db, 'message', 'email');
    assert.equal(thin.gap.code, 'pairs_thin', 'the email surface is thin and says so');
    assert.equal(thin.gap.have, 5, 'have counts only the request surface\'s own pairs');
    assert.equal(thin.gap.want, PACK_K);
    assert.equal(thin.gap.next, null);
    assert.match(thin.gap.detail, /email/, 'the detail names the surface');
    assert.match(thin.gap.detail, /filled from other message surfaces/);
    assert.equal(thin.pairs.length, PACK_K, 'the other message surfaces still fill the pack');
    assert.deepEqual(
      thin.pairs.slice(0, 5).map((pair) => pair.original),
      [1, 2, 3, 4, 5].map((i) => `sentence ${i} about the garden rollout and the helpers who carry it`),
      'the request surface\'s own pairs sort first, then the chat filler',
    );
    for (const pair of thin.pairs) {
      assert.deepEqual(Object.keys(pair).sort(), ['neutral', 'origin', 'original'],
        'the pack keeps its {neutral, original, origin} pair shape; surface is a selection aid only');
    }
  });

  test('20 email pairs -> the email surface is full, so no gap at all', () => {
    freshBrain('message-full.db');
    sequence = 0;
    insertSurfaceSources();
    for (let i = 0; i < 20; i += 1) insertPair('email', i);

    const full = selectPackPairs(db, 'message', 'email');
    assert.equal(full.gap, null, 'PACK_K own pairs is not thin');
    assert.equal(full.pairs.length, PACK_K);
  });

  test('no surface counts every served message pair; an empty store reports no gap either', () => {
    freshBrain('message-nosurface.db');
    sequence = 0;
    insertSurfaceSources();
    for (let i = 0; i < 3; i += 1) insertPair('email', i);
    for (let i = 0; i < 2; i += 1) insertPair('chat', 100 + i);

    const noSurface = selectPackPairs(db, 'message');
    assert.equal(noSurface.gap.code, 'pairs_thin');
    assert.equal(noSurface.gap.have, 5, 'with no surface, have is every served message pair');
    assert.equal(noSurface.gap.want, PACK_K);

    freshBrain('message-empty.db');
    assert.equal(selectPackPairs(db, 'message', 'email').gap, null, 'zero message pairs: no gap (today\'s answer)');
    assert.equal(selectPackPairs(db, 'message').gap, null, 'zero message pairs, no surface: no gap either');
  });
});

// ------------------------------------------------------------------------------------------------
// ONE definition of "which surface is this pair", and a build that works on one surface.

describe('one pair-surface definition', () => {
  test('a fixture row per pair surface matches its predicate AND its family, and the rule and pair predicates are one', () => {
    freshBrain('one-definition.db');
    // One source row per PAIR SURFACE, in the row shape that surface owns.
    const fixtures = [
      { surface: 'chat', row: { source: 'slack', memory_type: 'message_sent' }, family: 'slack' },
      { surface: 'email', row: { source: 'email', memory_type: 'email_sent' }, family: 'email' },
      { surface: 'text', row: { source: 'imessage', memory_type: 'message_sent' }, family: 'text' },
      { surface: 'document', row: { source: 'drive', memory_type: 'drive_doc_chunk' }, family: 'document' },
    ];
    assert.deepEqual(fixtures.map((fixture) => fixture.surface), [...PAIR_SURFACES]);
    for (const fixture of fixtures) {
      insertMemoryRow({
        id: `one:${fixture.surface}`,
        source: fixture.row.source,
        memory_type: fixture.row.memory_type,
        content: `the source row for ${fixture.surface}`,
        timestamp: '2026-01-01T00:00:00Z',
        source_id: `one:${fixture.surface}`,
      });
    }

    for (const fixture of fixtures) {
      const predicate = pairSurfacePredicate(fixture.surface);
      assert.equal(predicate.family, fixture.family, `${fixture.surface} carries its own family`);
      const selected = db.prepare(`SELECT id FROM memories WHERE ${predicate.sql}`).all().map((row) => row.id);
      assert.deepEqual(selected, [`one:${fixture.surface}`], `${fixture.surface} selects exactly its own fixture row`);
      const sourceRow = db.prepare('SELECT source, memory_type FROM memories WHERE id = ?').get(`one:${fixture.surface}`);
      assert.equal(pairSurfaceOfRow(sourceRow), fixture.surface, `${fixture.surface} is the same surface both ways`);
    }

    // The pair vocabulary and the RULE vocabulary are ONE list, so the two predicates agree for
    // every surface (`text` included) and both refuse a name neither knows.
    assert.equal(pairSurfacePredicate('nope'), null);
    assert.equal(ruleSurfacePredicate('nope'), null);
    for (const surface of PAIR_SURFACES) {
      assert.deepEqual(ruleSurfacePredicate(surface), pairSurfacePredicate(surface),
        `${surface} is the same predicate whichever door reads it`);
    }
    assert.equal(pairSurfaceOfFamily('nope'), null);
    assert.equal(pairSurfaceOfRow({ source: 'other', memory_type: 'other' }), null);
    // A document chunk is a pair surface, never a channel family (serving reads `rowFamily`).
    assert.equal(rowFamily({ source: 'drive', memory_type: 'drive_doc_chunk' }), null);
  });

  test('every surface in SURFACES has its predicate, noun, inventory entry and MCP enum', () => {
    // The lists are read from their OWN modules — never spelled a second time here — so a surface
    // added to the vocabulary without its sites fails this test.
    const { SURFACES } = require('../brain/agent-memory-writing');
    const { WRITING_SURFACE_NOUN } = require('../context/agent-memory-briefing');
    const { OWNER_SENT_SURFACES } = require('../lib/writing-inventory');
    const { VOICE_CHECK_OUTPUT_SCHEMA, WRITING_RULE_OUTPUT_SCHEMA, WRITING_TOOLS } = require('../lib/mcp-writing-schemas');

    const enums = [
      VOICE_CHECK_OUTPUT_SCHEMA.properties.rule_surface.anyOf[0].enum,
      WRITING_RULE_OUTPUT_SCHEMA.properties.applies_to.enum,
      WRITING_TOOLS.find((tool) => tool.name === 'memda_writing_rule').inputSchema.properties.applies_to.enum,
    ];
    // The two `applies_to` enums carry the `all` wildcard; the check result's `rule_surface` never did.
    const wildcardEnums = enums.slice(1);
    const inventoryKeys = OWNER_SENT_SURFACES.map((entry) => entry.key);

    assert.equal(SURFACES, PAIR_SURFACES, 'one vocabulary, not two lists that can drift');
    for (const surface of SURFACES) {
      const predicate = ruleSurfacePredicate(surface);
      assert.ok(predicate, `${surface} has a rule predicate`);
      assert.deepEqual(predicate, pairSurfacePredicate(surface), `${surface}: the rule predicate IS the pair predicate`);
      assert.equal(typeof predicate.sql, 'string', `${surface} carries SQL`);
      assert.equal(typeof predicate.family, 'string', `${surface} carries a family`);
      assert.equal(typeof WRITING_SURFACE_NOUN[surface], 'string', `${surface} has a briefing noun`);
      assert.ok(inventoryKeys.includes(surface), `${surface} is counted by the inventory`);
      for (const [index, list] of enums.entries()) {
        assert.ok(list.includes(surface), `${surface} is missing from MCP enum ${index}: ${JSON.stringify(list)}`);
      }
    }
    // `all` stays the wildcard wherever it was, and it is never a SURFACES member.
    assert.equal(SURFACES.includes('all'), false);
    for (const list of wildcardEnums) assert.ok(list.includes('all'), 'the wildcard is kept');
  });

  // `exemplarSurfaceSql` maps a family to the accepted-final
  // exemplar predicate. Only `document` names doc/card_doc; `text` (and any other family) matches
  // NOTHING, so a text read can never pull a document exemplar into its newest-N window.
  test('exemplarSurfaceSql refuses a non-document family, and the text read excludes document exemplars', () => {
    const { exemplarSurfaceSql, selectOwnerSurfaceRows } = require('../memory/owner-rows');

    assert.equal(exemplarSurfaceSql('text'), '0', 'text has no exemplar family — it matches nothing');
    const docSql = exemplarSurfaceSql('document');
    assert.ok(docSql.includes("'doc'"), `document still names doc: ${docSql}`);
    assert.ok(docSql.includes("'card_doc'"), `document still names card_doc: ${docSql}`);

    freshBrain('exemplar-surface-sql.db');
    // One accepted-final DOCUMENT exemplar (its `metadata.surface` is `card_doc`) plus one imessage
    // sent row. A `text` read must return only the imessage row — never the doc exemplar.
    insertMemoryRow({
      id: 'doc-ex', source: 'memda-writing', source_id: 'card-doc-1', memory_type: 'writing_exemplar',
      content: 'a made-up card_doc exemplar line', metadata: JSON.stringify({ surface: 'card_doc' }),
      timestamp: '2026-01-02T00:00:00Z',
    });
    insertMemoryRow({
      id: 'text-1', source: 'imessage', source_id: 'text-1', memory_type: 'message_sent',
      content: 'running late, ten minutes out', timestamp: '2026-01-03T00:00:00Z',
    });

    const textRead = selectOwnerSurfaceRows(db, 'text', 10);
    assert.equal(textRead.family, 'text');
    assert.deepEqual(textRead.rows.map((row) => row.id), ['text-1'],
      'the text read returns only the imessage row, never the document exemplar');

    // The exemplar is real and reachable — the DOCUMENT read still sees it — so the exclusion above
    // is the family predicate doing its job, not an empty fixture.
    const docRead = selectOwnerSurfaceRows(db, 'document', 10);
    assert.deepEqual(docRead.rows.map((row) => row.id), ['doc-ex']);
  });

  test('pairSurfacesOf is the ONE resolver — a stored surface is trimmed, a legacy row is read once', () => {
    freshBrain('pair-surfaces-of.db');
    const prompt_sha = promptSha();
    // A legacy pair: no stored surface, so only its source row (an email row) can say what it is.
    insertMemoryRow({
      id: 'legacy-src', source: 'email', memory_type: 'email_sent',
      content: 'the email source row', timestamp: '2026-01-01T00:00:00Z', source_id: 'legacy-src',
    });

    // The stored surface carries stray case and spaces; `pairSurfaceOf` trims and lower-cases it, and
    // the resolver must see that too (the three inlined copies it replaces did not).
    const metas = [
      { surface: ' Email ', source_memory_id: 'does-not-exist' },
      { register: 'message', source_memory_id: 'legacy-src' },
      { register: 'message', source_memory_id: 'missing-row' },
      null,
    ];
    // Count what the resolver reads. `selectRowsById` binds its ids on `.all(...)`, so the wrapper
    // records both the SQL and the ids it was bound with.
    const reads = [];
    const counting = {
      prepare: (text) => ({
        all: (...bound) => { reads.push({ text, args: bound }); return db.prepare(text).all(...bound); },
      }),
    };
    const surfaces = pairSurfacesOf(counting, metas);
    assert.deepEqual(surfaces, ['email', 'email', null, null], 'both email pairs resolve; the others carry no surface');

    const idReads = reads.filter((read) => /FROM memories WHERE id IN/.test(read.text));
    assert.equal(idReads.length, 1, 'one source-row read for the whole list');
    assert.deepEqual(idReads[0].args, ['legacy-src', 'missing-row'], 'only the pairs that recorded no surface are looked up');
    assert.ok(!idReads[0].args.includes('does-not-exist'), 'a stored surface costs no source-row read');
  });

  test('four OLDER email rows still yield candidates and pairs beside 300 newer chat rows', async () => {
    freshBrain('starvation.db');
    // 300 Slack rows, every one of them NEWER than the four email rows.
    for (let i = 1; i <= 300; i += 1) {
      insertRow({
        content: `Chat item ${i} needs one clear owner, a short written plan, and a weekly check-in so the team can move forward together.`,
        source_id: `star:chat:${i}`,
        ageMs: 300 - i,
      });
    }
    for (let i = 1; i <= 4; i += 1) {
      insertRow({
        source: 'email',
        memory_type: 'email_sent',
        content: `Email item ${i} needs one clear owner, a short written plan, and a weekly check-in so the team can move forward together.`,
        source_id: `star:email:${i}`,
        ageMs: 1000 + i,
      });
    }

    // `limit` is smaller than the chat row count: the read is scoped to the surface, so the chat
    // budget cannot swallow the email rows.
    const email = candidateUnits({ surface: 'email', limit: 200, brainDb: db });
    assert.equal(email.length, 4, 'all four email sentences are candidates');
    assert.ok(email.every((unit) => unit.text.startsWith('Email item ')), 'the email read returns email rows');
    assert.equal(candidateUnits({ surface: 'chat', limit: 200, brainDb: db }).length, 200, 'chat keeps its own budget');

    // Before the split the read was ONE mixed scan -- the newest 200 rows of
    // `memory_type IN ('message_sent','email_sent')`. All 300 chat rows are newer than every email
    // row, so that window held no email row at all and the build wrote no email pair.
    const oldWindow = db.prepare(
      `SELECT source FROM memories
        WHERE memory_type IN ('message_sent','email_sent')
        ORDER BY timestamp DESC LIMIT 200`,
    ).all();
    assert.equal(oldWindow.length, 200, 'the old mixed window was full');
    assert.ok(oldWindow.every((row) => row.source === 'slack'), 'and it held chat rows only');

    const built = await buildPairs({
      surface: 'email',
      target: 4,
      complete: reverseStub(),
      embed: fixedEmbed,
      brainDb: db,
    });
    assert.equal(built.written, 4, 'the email surface writes its own pairs');
    assert.equal(built.register, 'message');
    assert.equal(built.gap, null);
    const rows = pairRows();
    assert.equal(rows.length, 4);
    assert.ok(rows.every((row) => row.content.startsWith('Email item ')));
    assert.ok(rows.every((row) => metaOf(row).surface === 'email'));
  });

  test('every stored pair carries metadata.surface (the build surface) and metadata.register', async () => {
    freshBrain('surface-meta.db');
    insertOwnerSentences({ count: 3, name: 'surfacemeta' });
    const built = await buildPairs({
      surface: 'chat', target: 3, complete: reverseStub(), embed: fixedEmbed, brainDb: db,
    });
    assert.equal(built.written, 3);
    for (const row of pairRows()) {
      const meta = metaOf(row);
      assert.equal(meta.surface, 'chat');
      assert.equal(meta.register, 'message');
    }

    // The document surface stores its own pair, with the document register.
    freshBrain('surface-meta-doc.db');
    const sentence = 'The garden plan for next month focuses on planting the new flower beds along every path.';
    insertMemoryRow({
      id: 'surfacemeta-doc-chunk',
      source: 'drive',
      memory_type: 'drive_doc_chunk',
      content: sentence,
      timestamp: '2026-01-01T00:00:00Z',
      source_id: 'surfacemeta-doc-chunk',
      metadata: JSON.stringify({ authorship: 'solo', voice_paragraphs: [0] }),
    });
    const doc = await buildPairs({
      surface: 'document', target: 1, complete: reverseStub(), embed: fixedEmbed, brainDb: db,
    });
    assert.equal(doc.written, 1);
    const [stored] = pairRows();
    assert.equal(stored.content, sentence);
    assert.equal(metaOf(stored).surface, 'document');
    assert.equal(metaOf(stored).register, 'document');
  });

  test('a legacy pair resolves through its source row; a gone source row is unresolved', () => {
    freshBrain('legacy-surface.db');
    const prompt_sha = promptSha();
    const fixtures = [
      ['src-chat', 'slack', 'message_sent'],
      ['src-email', 'email', 'email_sent'],
      ['src-text', 'imessage', 'message_sent'],
      ['src-doc', 'drive', 'drive_doc_chunk'],
    ];
    for (const [id, source, memory_type] of fixtures) {
      insertMemoryRow({
        id, source, memory_type, content: `the source row for ${id}`, timestamp: '2026-01-01T00:00:00Z', source_id: id,
      });
      // Legacy shape: no `metadata.surface` at all -- only the source row says which surface it is.
      insertMemoryRow({
        id: `legacy:${id}`,
        source: 'memda-writing',
        memory_type: 'writing_pair',
        content: `legacy original for ${id}`,
        timestamp: '2026-01-02T00:00:00Z',
        source_id: `legacy:${id}`,
        metadata: JSON.stringify({
          register: 'message', neutral: `neutral for ${id}`, origin: 'synthetic', split: 'train',
          fp_rank: 1, revoked_at: null, source_memory_id: id, built_with: { model: null, prompt_sha },
        }),
      });
    }
    insertMemoryRow({
      id: 'legacy:gone',
      source: 'memda-writing',
      memory_type: 'writing_pair',
      content: 'legacy original with no source row left',
      timestamp: '2026-01-02T00:00:00Z',
      source_id: 'legacy:gone',
      metadata: JSON.stringify({
        register: 'message', neutral: 'neutral with no source row left', origin: 'synthetic', split: 'train',
        fp_rank: 5, revoked_at: null, source_memory_id: 'missing-row', built_with: { model: null, prompt_sha },
      }),
    });

    assert.deepEqual(livePairCounts(db), { chat: 1, email: 1, text: 1, document: 1, unresolved: 1 });

    for (const [surface, id] of [['chat', 'src-chat'], ['email', 'src-email'], ['text', 'src-text'], ['document', 'src-doc']]) {
      const read = pairsForSurface(db, surface);
      assert.deepEqual(read.train.map((pair) => pair.original), [`legacy original for ${id}`], `${surface} resolves through its source row`);
      assert.deepEqual(read.heldout, []);
      assert.deepEqual(read.other, { text: surface === 'text' ? 0 : 1, unresolved: 1 }, `${surface} counts the rest as other`);
    }
    // Nothing resolves the gone row, so no surface claims it.
    assert.equal(pairsForSurface(db, 'chat').train.length + pairsForSurface(db, 'document').train.length, 2);
  });

  test('the run tops up to the target, stops at the batch bound, and reports an exhausted order', async () => {
    // (a) one refusal in every five: the walk still reaches target 100 inside the batch bound.
    freshBrain('topup.db');
    insertOwnerSentences({ count: 200, name: 'topup' });
    const complete = reverseStub({ mismatchEvery: 5 });
    const built = await buildPairs({ surface: 'chat', target: 100, complete, embed: fixedEmbed, brainDb: db });
    assert.equal(built.written, 100, 'the run writes exactly the target');
    assert.equal(built.batches, 4, 'at most 2 * ceil(100 / 50) batches');
    assert.equal(built.skipped.fact_mismatch, 24, 'every fifth sentence was refused and replaced');
    assert.equal(built.gap, null);
    assert.equal(pairRows().length, 100);
    assert.equal(new Set(pairRows().map((row) => row.content)).size, 100, 'the top-up never stores a pair twice');

    // (b) a seam that refuses everything stops at the batch bound.
    freshBrain('topup-cap.db');
    insertOwnerSentences({ count: 200, name: 'topupcap' });
    const refuse = async () => 'not json at all';
    const capped = await buildPairs({ surface: 'chat', target: 100, complete: refuse, embed: fixedEmbed, brainDb: db });
    assert.equal(capped.written, 0);
    assert.equal(capped.batches, 2 * Math.ceil(100 / BATCH), 'the batch bound is 2 * ceil(target / BATCH)');
    assert.equal(capped.skipped.llm_error, 200, 'every walked sentence of every batch is counted');
    assert.equal(capped.gap, 'batch_cap');
    assert.equal(pairRows().length, 0);

    // (c) too few candidates ends with an exhausted order, not a batch bound.
    freshBrain('topup-short.db');
    insertOwnerSentences({ count: 60, name: 'topupshort' });
    const short = await buildPairs({ surface: 'chat', target: 100, complete: reverseStub(), embed: fixedEmbed, brainDb: db });
    assert.equal(short.written, 60, 'the run writes every candidate it has');
    assert.equal(short.gap, 'candidates_exhausted');
    assert.equal(short.batches, 2);
    assert.equal(short.already_paired, 0);
  });
});

describe('planBuild', () => {
  test('a store holding 60 pairs of a target of 100 writes the 40 it is missing', async () => {
    freshBrain('topup-rerun.db');
    insertOwnerSentences({ count: 100, name: 'rerun' });
    const first = await buildPairs({ surface: 'chat', target: 60, complete: reverseStub(), embed: fixedEmbed, brainDb: db });
    assert.equal(first.written, 60);
    const firstRanks = pairRows().map((row) => metaOf(row).fp_rank);
    assert.equal(Math.min(...firstRanks), 0, 'a first run on an empty store starts its stored rank at 0');

    // The rerun makes progress: the 60 already-paired candidates are dropped BEFORE ordering (counted
    // `already_paired`), so the 40 that remain are written and NOTHING is sent to the model twice.
    const second = await buildPairs({ surface: 'chat', target: 100, complete: reverseStub(), embed: fixedEmbed, brainDb: db });
    assert.equal(second.written, 40, 'the run writes exactly the shortfall');
    assert.equal(second.already_paired, 60, 'every stored candidate was dropped first');
    assert.equal(second.skipped.duplicate, 0, 'no call is paid for a pair the store already holds');
    assert.equal(countLivePairs(db, 'chat'), 100);
    assert.equal(pairRows().length, 100);

    // The stored rank continues across runs, so the pack's ascending-fp_rank sort never ties a
    // later run's pair against an earlier one's.
    const ranks = pairRows().map((row) => metaOf(row).fp_rank).sort((a, b) => a - b);
    const newRanks = ranks.filter((rank) => rank >= 60);
    assert.equal(newRanks.length, 40, 'the 40 new pairs rank after the 60 already stored');
    assert.equal(newRanks[0], 60, 'the lowest rank this run wrote is exactly the count the store already held');
    assert.deepEqual(ranks, Array.from({ length: 100 }, (_, i) => i), 'ranks run 0..59 then 60..99, with no tie');

    // A third run has nothing to do at all: the target is already met, so buildPairs returns before it
    // reads candidates or reaches the model (already_paired is 0 for the same reason — nothing was
    // walked) and the store is untouched.
    const idle = reverseStub();
    const third = await buildPairs({ surface: 'chat', target: 100, complete: idle, embed: fixedEmbed, brainDb: db });
    assert.equal(third.written, 0);
    assert.equal(idle.calls.length, 0, 'a store at its target pays for no completion call');
    assert.equal(countLivePairs(db, 'chat'), 100);
    assert.equal(pairRows().length, 100);
  });

  test('planBuild counts candidates without an LLM call or a write', () => {
    freshBrain('plan.db');
    insertOwnerSentences({ count: 7, name: 'plan' });
    const plan = planBuild({ surface: 'chat', target: 5, brainDb: db });
    assert.equal(plan.surface, 'chat');
    assert.equal(plan.register, 'message');
    assert.equal(plan.existing, 0);
    assert.equal(plan.shortfall, 5);
    assert.equal(plan.candidates.length, 7);
    assert.equal(plan.already_paired, 0);
    assert.equal(plan.gap, null);
    assert.equal(pairRows().length, 0);
  });
});

// ------------------------------------------------------------------------------------------------
// The wording judge. The judge is shown ONE sentence at a time and answers yes / no;
// acceptance is a test against chance (the 95% Wilson lower bound above 0.5). Every seam here is a
// stub: no network, no model, no live brain.

describe('wording judge: the acceptance rule', () => {
  const { acceptSupport, wilsonLower } = writingProfile;

  test('9/10, 15/20 and 27/40 pass; 8/10, 14/20 and 26/40 fail on chance', () => {
    for (const [supports, discordant] of [[9, 10], [15, 20], [27, 40]]) {
      const { ok, reason, wilson_low } = acceptSupport({ supports, discordant });
      assert.deepEqual({ ok, reason }, { ok: true, reason: null }, `${supports}/${discordant} passes`);
      // The rule also reports the bound it read; the eval's voice axis reports that number as it
      // is instead of recomputing it (one comparison stays in memory/writing-profile.js).
      assert.ok(wilson_low > 0.5, `${supports}/${discordant} reports a bound above chance (${wilson_low})`);
      assert.ok(Math.abs(wilson_low - wilsonLower(supports, discordant)) < 1e-4, 'the reported bound is wilsonLower');
    }
    for (const [supports, discordant] of [[8, 10], [14, 20], [26, 40]]) {
      const { ok, reason, wilson_low } = acceptSupport({ supports, discordant });
      assert.deepEqual({ ok, reason },
        { ok: false, reason: 'support_not_above_chance' }, `${supports}/${discordant} has no headroom over chance`);
      assert.ok(wilson_low <= 0.5, `${supports}/${discordant} reports its sub-chance bound (${wilson_low})`);
    }
  });

  test('9/9 is refused for too few discordant pairs, not for its ratio', () => {
    const { ok, reason, wilson_low } = acceptSupport({ supports: 9, discordant: 9 });
    assert.deepEqual({ ok, reason },
      { ok: false, reason: 'discordant_below_min' }, '9 decided pairs is below the floor');
    assert.equal(reason, 'discordant_below_min');
    assert.ok(wilson_low > 0.5, 'the bound it read is still reported (nothing is decided on it)');
    // Nothing discordant at all: the bound is 0, never NaN.
    assert.deepEqual(acceptSupport({ supports: 0, discordant: 0 }),
      { ok: false, reason: 'discordant_below_min', wilson_low: 0 });
  });

  test('wilsonLower is 0 with no pairs and monotone in the successes', () => {
    assert.equal(wilsonLower(0, 0), 0);
    assert.ok(wilsonLower(9, 10) > wilsonLower(8, 10), 'more successes is a higher lower bound');
    assert.equal(wilsonLower(10, 10) <= 1, true);
  });
});

describe('wording judge: one sentence at a time', () => {
  function fortyPairs() {
    const pairs = [];
    for (let index = 0; index < 40; index += 1) {
      pairs.push({ id: `p${index}`, original: `original ${index} keeps one clear owner`, neutral: `neutral ${index} names one owner` });
    }
    return pairs;
  }

  test('40 pairs are judged in 4 calls of 20 numbered single sentences, never an A:/B: pair', async () => {
    const sent = [];
    const complete = async (messages) => {
      sent.push(String(messages[0].content));
      const lines = String(messages[0].content).split('\n\n')[1].split('\n');
      return JSON.stringify(new Array(lines.length).fill('yes'));
    };
    const result = await writingProfile.judgeStatement({
      statement: 'The original names one owner.', pairs: fortyPairs(), complete,
    });

    assert.equal(sent.length, 4, '4 calls of 20 sentences for a 40-pair sample');
    assert.equal(result.calls, 4);
    let sawOriginal = false;
    let sawNeutral = false;
    for (const content of sent) {
      assert.ok(content.startsWith('Statement: The original names one owner.\n'), 'the statement heads the message');
      assert.ok(content.includes(writingProfile.JUDGE_QUESTION), 'the fixed question is asked');
      const body = content.split('\n\n')[1].split('\n');
      assert.equal(body.length, 20, 'each call carries JUDGE_BATCH numbered sentences');
      body.forEach((line, index) => {
        assert.match(line, new RegExp(`^${index + 1}\\. (?:original|neutral) \\d+ `), 'a numbered single sentence');
      });
      assert.equal(/\bA: |\bB: /.test(content), false, 'no A:/B: pair form survives');
      assert.equal(content.includes('\nA:'), false, 'no A: label');
      assert.equal(content.includes('\nB:'), false, 'no B: label');
      sawOriginal = sawOriginal || body.some((line) => /^\d+\. original /.test(line));
      sawNeutral = sawNeutral || body.some((line) => /^\d+\. neutral /.test(line));
    }
    assert.ok(sawOriginal && sawNeutral, 'both sides are shown, shuffled together (the side is never named)');
    assert.equal(result.supports + result.opposes + result.both_yes + result.both_no, 40, 'every pair is tallied once');
    assert.equal(result.pairs, 40);
  });

  test('an empty statement or an empty sample makes no call', async () => {
    let calls = 0;
    const complete = async () => { calls += 1; return '["yes"]'; };
    assert.equal((await writingProfile.judgeStatement({ statement: '', pairs: fortyPairs(), complete })).reason, 'discordant_below_min');
    assert.equal((await writingProfile.judgeStatement({ statement: 'x', pairs: [], complete })).reason, 'discordant_below_min');
    assert.equal(calls, 0, 'no model call for nothing to judge');
  });
});

describe('the folds', () => {
  test('400 train originals split between 160 and 240 per fold', () => {
    const train = [];
    for (let index = 0; train.length < 400; index += 1) {
      const original = `Train sentence ${index} keeps one clear owner on the plan`;
      if (splitOf(original) !== 'train') continue;
      train.push({ id: `f${index}`, original, neutral: `Neutral variant ${index} names one owner` });
    }
    assert.equal(train.length, 400);
    assert.equal(new Set(train.map((pair) => pair.original)).size, 400, 'the originals are distinct');
    const folds = writingProfile.partitionFolds(train);
    assert.ok(folds.a.length >= 160 && folds.a.length <= 240, `fold A holds ${folds.a.length}`);
    assert.ok(folds.b.length >= 160 && folds.b.length <= 240, `fold B holds ${folds.b.length}`);
    assert.equal(folds.a.length + folds.b.length, 400, 'the folds partition the train set');
  });

  test('foldOf is the parity of hash characters 8..16, not the split rule\'s 0..8', () => {
    const hash = (value) => crypto.createHash('sha256').update(value, 'utf8').digest('hex');
    let readFromSplit = 0;
    for (let index = 0; index < 200; index += 1) {
      const text = `Fold probe sentence ${index} keeps one clear owner on the plan`;
      const expected = parseInt(hash(text).slice(8, 16), 16) % 2 === 0 ? 'a' : 'b';
      assert.equal(writingProfile.foldOf(text), expected, `"${text}" reads slice 8..16`);
      if (expected !== (parseInt(hash(text).slice(0, 8), 16) % 2 === 0 ? 'a' : 'b')) readFromSplit += 1;
    }
    assert.ok(readFromSplit > 50, 'the fold is not just the split rule\'s parity (independent slices)');
  });
});

// ------------------------------------------------------------------------------------------------
// The learned, VERIFIED profile. These tests live here, not in
// tests/writing-pairs.test.js, which is at the
// file-size cap, and they run on the single-sentence judge. Every seam is injected.

const PROFILE_ORIGINAL = (i) => `Item ${i} keeps one clear owner on the plan, honestly.`;
const PROFILE_NEUTRAL = (i) => `Neutral variant ${i}: the plan names one owner and a brief written note.`;
// The proposing stub's two statements: the first is supported on 32 of the 40 fold-B pairs (support
// 0.8, kept); the second is a tie on every pair (dropped).
const STATEMENT_KEPT = 'The original names the item first and closes with a hedge.';
const STATEMENT_DROPPED = 'The original is always longer than the neutral version.';

/** `train` train + `heldout` held-out pairs of one register, in the pair store's own row shape. */
function seedProfileStore({ train = 80, heldout = 20, prefix = 'prof' } = {}) {
  const insert = (i, split) => insertMemoryRow({
    id: `${prefix}-${split}-${i}`,
    source: 'memda-writing',
    memory_type: 'writing_pair',
    content: PROFILE_ORIGINAL(i),
    timestamp: '2026-05-01T00:00:00.000Z',
    source_id: `${prefix}-${split}-${i}`,
    metadata: JSON.stringify({
      register: 'message', neutral: PROFILE_NEUTRAL(i), origin: 'synthetic', split, fp_rank: i,
      revoked_at: null, built_with: { model: null, prompt_sha: promptSha() },
    }),
  });
  for (let i = 1; i <= train; i += 1) insert(i, 'train');
  for (let i = train + 1; i <= train + heldout; i += 1) insert(i, 'heldout');
}

function profileRows() {
  return db.prepare("SELECT id, content, metadata, timestamp FROM memories WHERE memory_type = 'writing_profile'").all();
}

/** The 40 pairs `partitionFolds` puts in fold B of this fixture -- the sample `judgeStatement` reads. */
function profileFoldB() {
  const train = [];
  for (let i = 1; i <= 80; i += 1) train.push({ id: `p${i}`, original: PROFILE_ORIGINAL(i), neutral: PROFILE_NEUTRAL(i) });
  return writingProfile.partitionFolds(train).b.slice(0, writingProfile.VERIFY_PAIRS);
}

/**
 * The one LLM seam: a yes / no judge that reads the SENTENCES it is shown (never a side label). The
 * statement `STATEMENT_KEPT` is supported on 32 of the 40 fold-B pairs (a `yes` on the ORIGINAL, a `no`
 * on its NEUTRAL) and opposed on the 8 OPPOSING pairs, so its support is exactly 0.8; `STATEMENT_DROPPED`
 * is a tie on every pair, so it is never decided. `improves:false` makes the rewrite ignore the
 * profile -- the case PROSE says must not ship.
 */
function makeProfileComplete({ improves = true, proposal = [STATEMENT_KEPT, STATEMENT_DROPPED] } = {}) {
  const opposing = new Set(profileFoldB().slice(0, 8).map((pair) => Number((pair.original.match(/\d+/) || ['0'])[0])));
  const calls = [];
  const judgeReply = (content) => {
    const supports = content.includes(STATEMENT_KEPT);
    const body = content.slice(content.indexOf('\n\n') + 2);
    return JSON.stringify(body.split('\n').map((line) => {
      const sentence = line.replace(/^\d+\.\s*/, '');
      if (!supports) return 'yes'; // a tie on both sides -> not decided
      const number = Number((sentence.match(/\d+/) || ['0'])[0]);
      const isOriginal = /^Item \d/.test(sentence);
      return (isOriginal === !opposing.has(number)) ? 'yes' : 'no';
    }));
  };
  const seam = async (messages, options = {}) => {
    const content = String(messages[0].content);
    calls.push({ content, maxTokens: options.maxTokens });
    if (content.startsWith(writingProfile.PROPOSE_PROMPT)) return JSON.stringify(proposal);
    if (content.startsWith('Statement: ')) return judgeReply(content);
    if (content.includes('Inputs:')) {
      const tail = content.slice(content.indexOf('Inputs:') + 'Inputs:'.length);
      const inputs = tail.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => line.replace(/^\d+\.\s*/, ''));
      if (!improves || !content.includes("The person's own description of how they write:")) return JSON.stringify(inputs);
      return JSON.stringify(inputs.map((text) => PROFILE_ORIGINAL((String(text).match(/\d+/) || [''])[0])));
    }
    throw new Error(`unexpected prompt: ${content.slice(0, 80)}`);
  };
  seam.calls = calls;
  return seam;
}

/**
 * The voice judge seam: a deterministic stub for the eval's pairwise judge, so `learnProfile`'s
 * judge run never reaches a provider. Every item answers "A", which the swap-and-agree rule
 * turns into a tie on every item — a judge_invalid axis, exactly the "it decides nothing" case these
 * tests are about. Its prompts are recorded, never asserted on here (the judge has its own file).
 */
function makeJudgeComplete() {
  const calls = [];
  const seam = async (messages, options = {}) => {
    const content = String(messages[0].content);
    calls.push({ content, maxTokens: options.maxTokens });
    const items = (content.match(/^Item \d+: /gm) || []).length;
    return JSON.stringify(new Array(items).fill('A'));
  };
  seam.calls = calls;
  return seam;
}

describe('learnProfile keeps a statement through judgeStatement', () => {
  test('the gate decides whether the profile is stored, and a stored row carries it all', async () => {
    freshBrain('prof-store.db');
    seedProfileStore({ prefix: 'prof-store' });

    // A profile that makes no difference on the held-out pairs is never stored.
    const flat = await writingProfile.learnProfile({
      register: 'message',
      complete: makeProfileComplete({ improves: false }),
      judgeComplete: makeJudgeComplete(),
      brainDb: db,
    });
    assert.equal(flat.ok, true, 'a failed gate is a verdict, not an error');
    assert.deepEqual(flat.statements, [{ text: STATEMENT_KEPT, support: 0.8 }], 'the statement was still verified by the judge');
    assert.deepEqual({ gate: flat.eval.gate, lower: flat.eval.ci95[0], stored: flat.stored, id: flat.id },
      { gate: 'fail', lower: 0, stored: false, id: undefined });
    assert.equal(flat.eval.basis, 'chrf', 'this stub judge never decides, so the chrF rule is the basis');
    assert.equal(profileRows().length, 0, 'nothing is stored when the gate fails');

    // A profile that beats the pairs alone is stored: one row, latest wins.
    const stored = await writingProfile.learnProfile({
      register: 'message',
      complete: makeProfileComplete(),
      judgeComplete: makeJudgeComplete(),
      brainDb: db,
      seed: 1,
      nowIso: '2026-05-01T00:00:00.000Z',
    });
    assert.equal(stored.ok, true);
    assert.equal(stored.register, 'message');
    assert.equal(stored.stored, true);
    assert.equal(stored.eval.gate, 'pass');
    assert.equal(stored.eval.basis, 'chrf', 'an invalid judge falls back to the chrF rule');
    assert.ok(stored.eval.delta_chrf > 0, `the profile must add chrF (got ${stored.eval.delta_chrf})`);
    assert.ok(stored.eval.ci95[0] > 0, `the lower 95% bound must be > 0 (got ${stored.eval.ci95[0]})`);
    assert.deepEqual(stored.statements, [{ text: STATEMENT_KEPT, support: 0.8 }]);

    const rows = profileRows();
    assert.equal(rows.length, 1, 'exactly one writing_profile row');
    assert.equal(rows[0].id, stored.id);
    assert.equal(rows[0].timestamp, '2026-05-01T00:00:00.000Z');
    assert.equal(rows[0].content, `- ${STATEMENT_KEPT}`, 'the content is the statements as "- " lines');
    const meta = JSON.parse(rows[0].metadata);
    assert.deepEqual(meta, {
      register: 'message',
      statements: [{ text: STATEMENT_KEPT, support: 0.8 }],
      eval: { delta_chrf: stored.eval.delta_chrf, ci95: stored.eval.ci95, n: 20, basis: 'chrf' },
      built_with: { model: null, task: 'writing-profile' },
      revoked_at: null,
      created_at: '2026-05-01T00:00:00.000Z',
    });

    // A rerun replaces the row of the register rather than accumulating one per run.
    await writingProfile.learnProfile({
      register: 'message', complete: makeProfileComplete(), judgeComplete: makeJudgeComplete(), brainDb: db,
    });
    assert.deepEqual(profileRows().map((row) => row.id), [stored.id], 'the row is the same deterministic id');
  });

  test('32 of 40 fold-B pairs keeps a statement at 0.8, a tie drops it, folds never mix', async () => {
    freshBrain('prof-verify.db');
    seedProfileStore({ prefix: 'prof-verify' });
    const complete = makeProfileComplete();

    const result = await writingProfile.learnProfile({
      register: 'message', complete, judgeComplete: makeJudgeComplete(), brainDb: db,
    });
    assert.deepEqual(result.statements, [{ text: STATEMENT_KEPT, support: 0.8 }], 'only the supported statement is kept');

    const propose = complete.calls.find((call) => call.content.startsWith(writingProfile.PROPOSE_PROMPT));
    const judgeCalls = complete.calls.filter((call) => call.content.startsWith('Statement: '));
    assert.ok(propose, 'one proposing call carries the fixed instruction');
    assert.equal(judgeCalls.length, 8, 'four judge calls of 20 sentences per proposed statement');
    assert.ok([propose, ...judgeCalls].every((call) => call.maxTokens === writingProfile.MAX_REPLY_TOKENS));
    // Only the KEPT statement reaches the eval prompt: a dropped statement never ships.
    const gate = complete.calls.find((call) => call.content.includes("The person's own description of how they write:"));
    assert.ok(gate, 'the gate condition really carries the profile text');
    assert.deepEqual([STATEMENT_KEPT, STATEMENT_DROPPED].map((s) => gate.content.includes(s)), [true, false]);

    // Fold A and fold B are disjoint -- no pair is ever proposed and judged on -- and every judged
    // sentence is one of the stored TRAIN pairs, never a held-out one.
    const lines = (content) => content.split('\n');
    const proposed = lines(propose.content).filter((line) => line.startsWith('ORIGINAL: '))
      .map((line) => line.slice('ORIGINAL: '.length));
    const judged = new Set(judgeCalls
      .flatMap((call) => call.content.split('\n\n')[1].split('\n'))
      .map((line) => line.replace(/^\d+\.\s*/, '')));
    assert.ok(proposed.length > 0 && judged.size > 0, 'precondition: both folds were sampled');
    for (const original of proposed) assert.equal(judged.has(original), false, `"${original}" is in both folds`);
    for (const sentence of judged) {
      const index = Number((sentence.match(/\d+/) || ['0'])[0]);
      assert.ok([PROFILE_ORIGINAL(index), PROFILE_NEUTRAL(index)].includes(sentence), `"${sentence}" is not a stored pair`);
      assert.ok(index <= 80, `"${sentence}" is a held-out pair, which is never used to judge`);
    }
    // The two sides are really shuffled together (a fixed order would be a positional shortcut): the
    // first call holds at least one ORIGINAL and one NEUTRAL, and neither side is always first.
    const firstBody = judgeCalls[0].content.split('\n\n')[1].split('\n').map((line) => line.replace(/^\d+\.\s*/, ''));
    assert.ok(firstBody.some((s) => /^Item \d/.test(s)), 'an ORIGINAL is judged');
    assert.ok(firstBody.some((s) => /^Neutral variant \d/.test(s)), 'a NEUTRAL is judged');
    assert.equal(/^Item \d/.test(firstBody[0]) && firstBody.every((s) => /^Item \d/.test(s)), false, 'the sides are mixed, not blocked');
  });

  test('below 60 train / 20 heldout pairs is too_few_pairs, with no LLM call and no row', async () => {
    const calls = [];
    const complete = async (messages) => { calls.push(messages); return '["a statement"]'; };
    for (const [name, counts] of [['prof-t59', [59, 20]], ['prof-h19', [60, 19]]]) {
      freshBrain(`${name}.db`);
      seedProfileStore({ train: counts[0], heldout: counts[1], prefix: name });
      assert.deepEqual(
        await writingProfile.learnProfile({ register: 'message', complete, brainDb: db }),
        { ok: false, code: 'too_few_pairs' },
        `${counts[0]} train / ${counts[1]} heldout is below the floor`,
      );
    }

    assert.equal(calls.length, 0, 'the floors are checked before the seam is ever built');
    assert.equal(profileRows().length, 0, 'a thin store stores nothing');
    // No seam at all is required below the floor.
    assert.deepEqual(await writingProfile.learnProfile({ register: 'message', brainDb: db }), { ok: false, code: 'too_few_pairs' });
  });
});

// ------------------------------------------------------------------------------------------------
// The profile gate decides on the VOICE axis. The gate reads the verdict OBJECT `runEval` returns, never a seam, so
// these tests hand `learnProfile` an exact verdict through a stub of that one call and assert which
// rule decided (`eval.basis`) and whether a row was written. No provider, no live brain.

/**
 * An exact `runEval` verdict, shaped like the real one and carrying only the keys the gate reads.
 * `comparison:false` models a valid judge that reported no `profile_vs_pairs` (the "incomplete on this
 * register" case that falls through to the chrF fallback); `profileKept`/`pairsKept` are the two
 * `numbers_kept` the content condition compares.
 */
function verdictOf({ judge = 'valid', verdict = 'better', gate = 'pass', profileKept = 1, pairsKept = 1, comparison = true } = {}) {
  const voice = {
    judge,
    reason: judge === 'valid' ? null : 'support_not_above_chance',
    validity: { supports: 20, opposes: 0, ties: 0, wilson_low: 0.83 },
  };
  if (comparison) voice.profile_vs_pairs = { supports: 12, opposes: 3, ties: 5, wilson_low: 0.55, verdict };
  return {
    gate,
    // The judge here is a DIFFERENT model from the rewriter, so the verdict gates on it
    // (`profileGatePasses` reads the judge only when `voice_gates === true`). The invalid/incomplete
    // cases still fall through to the chrF rule, exactly as the assertions below expect.
    voice_gates: true,
    n: 20,
    delta_profile_vs_pairs: gate === 'pass' ? { mean: 0.05, ci95: [0.01, 0.09] } : { mean: -0.05, ci95: [-0.09, -0.01] },
    axes: { wording: {}, voice },
    conditions: { neutral: { numbers_kept: 1 }, pairs: { numbers_kept: pairsKept }, profile: { numbers_kept: profileKept } },
  };
}

/** Run `fn` with `runEval` replaced by one verdict, restoring the real harness afterwards. */
async function withVerdict(verdict, fn) {
  const evalModule = require('../memory/writing-eval');
  const original = evalModule.runEval;
  evalModule.runEval = async () => verdict;
  try {
    return await fn();
  } finally {
    evalModule.runEval = original;
  }
}

/** One seeded store, the profile seams, and the stubbed verdict -- everything but the gate held fixed. */
function learnWithVerdict(verdict) {
  return withVerdict(verdict, () => writingProfile.learnProfile({
    register: 'message', complete: makeProfileComplete(), judgeComplete: makeJudgeComplete(), brainDb: db,
  }));
}

describe('learnProfile gate decides on the voice axis', () => {
  test('judge valid, better, numbers kept equal -> stored on the voice axis (basis judge)', async () => {
    freshBrain('case-a.db');
    seedProfileStore({ prefix: 'case-a' });

    const stored = await learnWithVerdict(verdictOf({ verdict: 'better', profileKept: 1, pairsKept: 1 }));
    assert.equal(stored.ok, true);
    assert.equal(stored.stored, true, 'the judge says better, so the profile is served');
    assert.equal(stored.eval.basis, 'judge');
    assert.deepEqual(stored.statements, [{ text: STATEMENT_KEPT, support: 0.8 }]);

    const rows = profileRows();
    assert.equal(rows.length, 1, 'a stored profile is exactly one row');
    assert.equal(JSON.parse(rows[0].metadata).eval.basis, 'judge', 'the row records the judge basis');
  });

  test('the voice axis carries a profile the chrF gate alone would refuse', async () => {
    freshBrain('case-a-override.db');
    seedProfileStore({ prefix: 'case-a-override' });

    // `gate:'fail'` -- the chrF delta is not above zero -- yet a valid judge that says `better` stores.
    const stored = await learnWithVerdict(verdictOf({ verdict: 'better', gate: 'fail' }));
    assert.equal(stored.eval.gate, 'fail');
    assert.equal(stored.stored, true, 'the voice axis decides, not the chrF delta');
    assert.equal(stored.eval.basis, 'judge');
    assert.equal(profileRows().length, 1);
  });

  test('judge valid, no_difference, chrF gate pass -> NOT stored (the voice axis decides)', async () => {
    freshBrain('case-b.db');
    seedProfileStore({ prefix: 'case-b' });

    const result = await learnWithVerdict(verdictOf({ verdict: 'no_difference', gate: 'pass' }));
    assert.equal(result.ok, true);
    assert.equal(result.eval.gate, 'pass', 'the chrF rule alone would have stored it');
    assert.equal(result.eval.basis, 'judge');
    assert.equal(result.stored, false, 'the voice axis has standing here and reports no difference');
    assert.equal(profileRows().length, 0, 'nothing is stored when the voice axis refuses');
  });

  test('judge invalid (or incomplete, or no comparison) -> stored on the chrF rule (basis chrf)', async () => {
    for (const [name, verdict] of [
      ['case-c-invalid', verdictOf({ judge: 'judge_invalid', gate: 'pass' })],
      ['case-c-incomplete', verdictOf({ judge: 'incomplete', gate: 'pass' })],
      ['case-c-nocomparison', verdictOf({ judge: 'valid', gate: 'pass', comparison: false })],
    ]) {
      freshBrain(`${name}.db`);
      seedProfileStore({ prefix: name });
      const result = await learnWithVerdict(verdict);
      assert.equal(result.stored, true, `${name}: today's chrF behaviour is kept where the judge has no standing`);
      assert.equal(result.eval.basis, 'chrf');
      const rows = profileRows();
      assert.equal(rows.length, 1);
      assert.equal(JSON.parse(rows[0].metadata).eval.basis, 'chrf');
    }
  });

  test('an invalid judge with a FAILING chrF gate is still not stored', async () => {
    freshBrain('case-c-fail.db');
    seedProfileStore({ prefix: 'case-c-fail' });

    const result = await learnWithVerdict(verdictOf({ judge: 'judge_invalid', gate: 'fail' }));
    assert.equal(result.stored, false, 'the fallback keeps the old rule exactly, refusals included');
    assert.equal(result.eval.basis, 'chrf');
    assert.equal(profileRows().length, 0);
  });

  test('judge valid, better, but profile numbers_kept lower -> NOT stored', async () => {
    freshBrain('case-d.db');
    seedProfileStore({ prefix: 'case-d' });

    const result = await learnWithVerdict(verdictOf({ verdict: 'better', gate: 'pass', profileKept: 0.5, pairsKept: 0.9 }));
    assert.equal(result.ok, true);
    assert.equal(result.eval.basis, 'judge', 'the judge decided; its own content condition refused');
    assert.equal(result.stored, false, 'a profile that keeps less content than the pairs is never served');
    assert.equal(profileRows().length, 0);
  });
});

// ------------------------------------------------------------------------------------------------
// One surface
// failing no longer aborts the other surfaces of the weekly pair build. The build loop catches a
// per-surface throw, records it, logs the failure line for that surface too, and continues; after the
// loop ONE aggregate error names every failed surface.

describe('one failed surface never stops the other surfaces of the weekly build', () => {
  const jobWith = (build, logged, extraDeps = {}) => writingPairsJobDescriptor({
    runIfHome: (name, fn) => fn(),
    deps: {
      writingPairsEnabled: () => true,
      buildPairs: build,
      readLastRun: () => null,
      trainScorer: async () => ({ ok: false, code: 'too_few_pairs' }),
      learnProfile: async () => ({ ok: false, code: 'too_few_pairs' }),
      profileDue: () => false,
      ...extraDeps,
    },
    log: { log: (line) => logged.push(line), error: () => {} },
  });

  const buildLines = (logged) => logged.filter((l) => l.startsWith('[memda] Writing pairs build:'));

  test('a thrown surface is recorded, every surface still builds, one line each, code shared', async () => {
    const logged = [];
    const seen = [];
    const job = jobWith(async ({ surface }) => {
      seen.push(surface);
      if (surface === 'chat') {
        const err = new Error('database is locked');
        err.code = 'SQLITE_WRITE_LOCK_BUSY';
        throw err;
      }
      return { written: 3, skipped: {}, gap: null };
    }, logged);

    await assert.rejects(job.run(), (err) => {
      assert.equal(err.code, 'SQLITE_WRITE_LOCK_BUSY', 'every thrown surface shared one code');
      assert.match(err.message, /^writing-pairs-build: failed surfaces /, 'no unavailable surface -> no model-unavailable clause');
      assert.match(err.message, /chat\(SQLITE_WRITE_LOCK_BUSY\)/, 'the message names the failed surface');
      assert.equal(err.surfaces.chat.written, 0);
      assert.equal(err.surfaces.chat.error.code, 'SQLITE_WRITE_LOCK_BUSY');
      assert.equal(err.surfaces.email.written, 3, 'the other surfaces still built');
      return true;
    });

    assert.deepEqual(seen, [...PAIR_SURFACES], 'build is called for EVERY entry of PAIR_SURFACES');

    const lines = buildLines(logged);
    assert.equal(lines.length, PAIR_SURFACES.length, 'one failure line per surface, the failed one included');
    assert.match(lines.find((l) => l.includes(' chat ')), /error=SQLITE_WRITE_LOCK_BUSY/);
    assert.match(lines.find((l) => l.includes(' email ')), /written=3/);
  });

  test('an llm_unavailable surface plus a thrown surface -> no code, both named', async () => {
    const logged = [];
    const job = jobWith(async ({ surface }) => {
      if (surface === 'chat') {
        const err = new Error('database is locked');
        err.code = 'SQLITE_WRITE_LOCK_BUSY';
        throw err;
      }
      if (surface === 'email') return { written: 0, skipped: { llm_error: 5 }, gap: 'llm_unavailable' };
      return { written: 1, skipped: {}, gap: null };
    }, logged);

    await assert.rejects(job.run(), (err) => {
      assert.equal(err.code, undefined, 'a mixed cause never claims one shared code');
      assert.match(err.message, /chat\(SQLITE_WRITE_LOCK_BUSY\)/);
      assert.match(err.message, /email\(llm_unavailable\)/);
      assert.match(err.message, /model unavailable for email/, 'the model-unavailable clause is kept');
      return true;
    });
  });

  test('every surface succeeds -> resolves as today with scorers and profiles, no throw', async () => {
    const logged = [];
    const scorerCalls = [];
    const profileCalls = [];
    const job = jobWith(
      async ({ surface }) => ({ written: 2, skipped: {}, gap: null, surface }),
      logged,
      {
        trainScorer: async ({ register }) => { scorerCalls.push(register); return { ok: false, code: 'too_few_pairs' }; },
        learnProfile: async ({ register }) => { profileCalls.push(register); return { ok: false, code: 'too_few_pairs' }; },
        profileDue: () => true,
      },
    );

    const result = await job.run();
    assert.deepEqual(Object.keys(result.surfaces).sort(), ['chat', 'document', 'email', 'text']);
    assert.deepEqual(scorerCalls, ['message', 'document'], 'both scorers still run');
    assert.deepEqual(profileCalls, ['message', 'document'], 'both profiles still run');
    const lines = buildLines(logged);
    assert.equal(lines.length, PAIR_SURFACES.length);
    assert.ok(lines.every((l) => !l.includes(' error=')), 'a clean surface logs no error=');
  });
});

// ------------------------------------------------------------------------------------------------
// Voice-store rows are written through the brain's single-writer seam. `writeMemoryRow`
// used to call `brain.insertMemory` directly on the caller's own handle; on the Memda daemon main
// thread that handle's cross-process write lock is 0 ms fail-fast, so any overlap with the brain-owner
// worker threw `SQLITE_WRITE_LOCK_BUSY` at once. It now routes through `brainWrite('insertMemory', …)`,
// which resolves to the shared owner client when one is installed — even when the local handle is
// writable — so the write reaches the single writer instead of racing it.

describe('writeMemoryRow writes through the brain owner seam', () => {
  test('a writable local handle still sends insertMemory to the owner client and returns its id', async () => {
    const { setSharedBrainOwnerClient, getSharedBrainOwnerClient } = require('../lib/brain-owner-worker-client');
    const { writeMemoryRow } = require('../memory/voice-rows');

    freshBrain('voice-rows-owner-seam.db');
    // The daemon's exact state: a READ-WRITE local handle, so the old direct write would have been taken.
    assert.equal(db.readonly, false, 'the local handle is writable');

    const calls = [];
    const previous = getSharedBrainOwnerClient();
    // The one writer, over the RPC, exactly as workers/brain-owner-worker.js `case 'insertMemory'` does:
    // it owns the `memories` insert (deduped on the deterministic id, like brain/memories.js'
    // `INSERT OR IGNORE`) and answers the result. The fixture handle is the same file the brain module
    // opened, so `writeMemoryRow`'s local duplicate read sees the row this client wrote.
    setSharedBrainOwnerClient({
      isDegraded: () => false,
      brainCall: (method, args) => {
        calls.push({ method, args });
        if (method !== 'insertMemory') return Promise.resolve({ result: null });
        const row = args[0];
        const id = `${row.source}:${row.source_id}`;
        try {
          insertMemoryRow({
            id,
            source: row.source,
            source_id: row.source_id,
            memory_type: row.memory_type,
            content: row.content,
            metadata: row.metadata,
            timestamp: row.timestamp,
          });
          return Promise.resolve({ result: { id } });
        } catch (error) {
          // expected: the deterministic id already exists, so the owner answers the dedup (null) the
          // same way `INSERT OR IGNORE` does.
          if (String(error.code || '').startsWith('SQLITE_CONSTRAINT')) return Promise.resolve({ result: null });
          throw error;
        }
      },
    });
    try {
      const mem = {
        source: 'memda-writing',
        direction: 'outbound',
        memory_type: 'writing_pair',
        content: 'the seam carries this row to the owner',
        timestamp: new Date().toISOString(),
        source_id: 'owner-seam-1',
        metadata: JSON.stringify({ register: 'message', neutral: 'x' }),
      };

      const first = await writeMemoryRow(mem);
      assert.equal(calls.length, 1, 'the write went through the owner client, never a direct insert');
      assert.equal(calls[0].method, 'insertMemory', 'and it was the insertMemory op');
      assert.equal(calls[0].args[0].source_id, 'owner-seam-1');
      assert.equal(first.duplicate, false, 'a fresh row is not a duplicate');
      assert.equal(typeof first.id, 'string');

      const second = await writeMemoryRow(mem);
      assert.equal(calls.length, 2, 'the repeat also went through the owner client');
      assert.equal(second.duplicate, true, 'the same source/source_id is a duplicate');
      assert.equal(second.id, first.id, 'and it answers the existing id');
    } finally {
      setSharedBrainOwnerClient(previous);
    }
  });
});

// ------------------------------------------------------------------------------------------------
// A real EDIT pair is SENTENCE scale. Before this, `recordEditPair`
// refused only `empty_side`, `no_change` and `too_long`, so a 4-character `after` was stored -- and
// because REAL_EDIT_ORIGINS are served FIRST it then crowded out a whole-sentence pair. The floor
// counts with the SAME counter the sentence units use (`exemplarQuality(...).prose_words`), so it is
// the window the build already applies (writing-pairs.js:227), not a second definition of "word".
//
// EDIT ONLY: a `correction`'s `after` is the SPAN the owner quoted while rejecting a draft, so a
// short one is the owner's own wording and the floor is never applied to it.
// ------------------------------------------------------------------------------------------------
describe('the real-edit floor', () => {
  const DRAFT = 'We will ship the migration to every region this week and watch the numbers.';
  // Six prose words, six whitespace tokens -- passes under either counter.
  const WHOLE = 'Six short words make a sentence';
  // Four characters, one prose word.
  const FRAGMENT = 'Done';

  test('a 4-character after is refused too_short, a 6-word after is stored', async () => {
    freshBrain('edit-pair-floor.db');

    const stored = await recordEditPair({
      register: 'message', before: DRAFT, after: WHOLE, origin: 'edit', brainDb: db,
    });
    assert.equal(stored.ok, true);
    assert.ok(stored.id);
    assert.equal(pairRows().length, 1, 'a whole-sentence edit is stored');
    assert.equal(FRAGMENT.length, 4);

    const refused = await recordEditPair({
      register: 'message', before: DRAFT, after: FRAGMENT, origin: 'edit', brainDb: db,
    });
    assert.deepEqual(refused, { ok: false, code: 'too_short' });
    assert.equal(pairRows().length, 1, 'a refused fragment writes nothing');
    assert.deepEqual(
      pairRows().map((row) => row.content), [WHOLE],
      'and the whole-sentence pair is the only row',
    );
  });

  test('the floor counts PROSE words, so a digits-only after is a fragment too', async () => {
    freshBrain('edit-pair-floor-counter.db');
    // Five whitespace tokens, ONE prose word: `proseWordCount` drops tokens with no letter, which is
    // the rule the 6-40 window uses. A raw whitespace-token count would call this 5 and store it.
    const digits = await recordEditPair({
      register: 'message', before: DRAFT, after: '4 of 12 items', origin: 'edit', brainDb: db,
    });
    assert.deepEqual(digits, { ok: false, code: 'too_short' });
    assert.equal(pairRows().length, 0);
  });

  test('the floor is EDIT only -- a short correction span is stored, not refused', async () => {
    freshBrain('edit-pair-floor-origins.db');
    const refused = await recordEditPair({
      register: 'message', before: DRAFT, after: FRAGMENT, origin: 'edit', brainDb: db,
    });
    assert.deepEqual(refused, { ok: false, code: 'too_short' }, 'origin edit is floored');
    assert.equal(pairRows().length, 0);

    // The SAME 4-character span as a correction is the owner's own quoted replacement, so it is
    // exempt: refusing it would drop exactly the signal the correction store exists to keep.
    const stored = await recordEditPair({
      register: 'message', before: DRAFT, after: FRAGMENT, origin: 'correction', brainDb: db,
    });
    assert.equal(stored.ok, true, 'a correction is never refused for its length');
    assert.ok(stored.id);
    assert.equal(pairRows().length, 1);
    assert.equal(metaOf(pairRows()[0]).origin, 'correction');
    assert.equal(pairRows()[0].content, FRAGMENT);
    assert.equal(MIN_SENTENCE_WORDS, 6);
    assert.equal(EDIT_FLOOR_ORIGIN, 'edit');
  });

  test('an over-long side still reports too_long (the floor is checked after it)', async () => {
    freshBrain('edit-pair-floor-precedence.db');
    const tooLong = await recordEditPair({
      register: 'message',
      before: 'x'.repeat(EDIT_PAIR_MAX_CHARS + 1),
      after: FRAGMENT,
      origin: 'edit',
      brainDb: db,
    });
    assert.deepEqual(tooLong, { ok: false, code: 'too_long' });
    assert.equal(pairRows().length, 0);
  });
});
