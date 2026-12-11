'use strict';

// The pack golden: one synthetic brain holds every junk shape the pack has to tolerate
// — a Slack app footer, a legacy `Files: …` suffix naming a case, three copies of
// one link-only post, an assistant prompt in a self-DM, a "you are welcome
// to ask" note, a case-timing note, an ingest copy of the one good note — plus the
// accepted-final provenance fixture (two exemplars off ONE assistant draft).
//
// All text here is synthetic: placeholder words, example.com links and U0…-style ids. No real names,
// messages or ids ever appear in this file.

const {
  describe, test, before, after,
} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');
const { cloneDb } = require('../tests/helpers/temp-brain-db');
const { cleanExemplarText } = require('../lib/exemplar-text');
const packModule = require('../memory/writing-pack');
const writingPairs = require('../memory/writing-pairs');
const writingScorer = require('../memory/writing-scorer');
const writingProfile = require('../memory/writing-profile');
const acceptedFinals = require('../memory/accepted-finals');
const backfill = require('../memory/relabel-backfill');

const FLAG = 'MEMDA_VOICE_EXEMPLAR_FILTERS';
const OWNER_ID = 'U0OWNERTEST';
const SELF_DM = 'D0SELFDMTEST';
const NOW_MS = Date.parse('2026-11-10T12:00:00.000Z');

const FOOTER = '\n\n*Sent using* <@U0BOTTEST|Claude>';

// The one good celebration note (it carries the footer the Slack app appends server-side).
const GOOD_NOTE = 'Congratulations on five years with the team! Watching you untangle the ingest bugs '
  + 'this week has been the best part of my month, and the calm way you handle a plan that moves '
  + 'twice is something everybody here notices. Thank you for making the hard weeks feel ordinary, and '
  + 'enjoy the long weekend, you have earned every hour of it.';

// The legacy Slack ingester appended a "Files:" line to the body; the filename is the ONLY celebration
// term in the row, which is exactly how a link-only post reached the pack.
const LINK_POST = '<https://example.com/shared/garden-club-deck|garden-club-deck> (shared with the team)'
  + '\nFiles: Copy of Team Congrats Deck.pptx (ID: F1, application/pdf, 320 KB)';

// The owner talking to an agent in their own Slack DM — instruction, never voice.
const SELF_DM_PROMPT = 'can you draft a short congrats note for the planning workshop please, keep it warm '
  + 'and mention the migration week, and nothing too long';

// "you are welcome to ask" is not a welcome note.
const WELCOME_NOTE = 'You are welcome to ask me anything about the launch process whenever you need a '
  + 'hand with the rollout plan or the checklist for this release.';

// A sensitive topic: never an exemplar, for any venue.
const SENSITIVE_NOTE = 'Congrats on the launch — I want to walk through the medical leave timing with '
  + 'you before the team meets next week, and then confirm who files the paperwork.';

// The ingest copy: the same note with the sender-name prefix the old parser added (J = 0.923).
const INGEST_COPY = `Name: ${GOOD_NOTE}`;

// The accepted-final provenance fixture: ONE assistant draft, two owner sends, overlaps 0.9/0.7.
const PAIR_WINNER_TEXT = 'Team, a short note on the migration: the cutover went smoothly and I am '
  + 'grateful for every late night you all put in this week. Enjoy the weekend, you earned it.';
const PAIR_LOSER_TEXT = `${PAIR_WINNER_TEXT} (older copy)`;

// The direct writeExemplar fixture uses its own draft so it cannot perturb the seeded pair.
const DIRECT_DRAFT_TEXT = 'Team, a short note on the launch: the rollout went smoothly and I am '
  + 'grateful for every early morning you all put in this month. Enjoy the weekend, you earned it.';
const DIRECT_OWNER_TEXT = 'Team, a short note on the launch: the rollout went smoothly and I am so '
  + 'grateful for every early morning you all put in this month. Enjoy the weekend, you earned it.';
const DIRECT_OWNER_TEXT_LOWER = 'Team, a note on the launch: the rollout went smoothly.';
const DIRECT_OWNER_TEXT_BEST = `${DIRECT_OWNER_TEXT} Truly.`;

function withFlag(value, fn) {
  const saved = process.env[FLAG];
  if (value === undefined) delete process.env[FLAG]; else process.env[FLAG] = value;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env[FLAG]; else process.env[FLAG] = saved;
  }
}

describe('exemplar pack quality and provenance', () => {
  let dir = null;
  let db = null;
  let prevOwnerId = null;

  const insertMemory = (row) => db.prepare(
    `INSERT INTO memories
       (id, source, source_id, source_channel, memory_type, direction, content, metadata, timestamp, occurred_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id, row.source, row.source_id, row.source_channel ?? null, row.memory_type, 'outbound',
    row.content, row.metadata ?? null, row.timestamp, Date.parse(row.timestamp) || null,
  );

  const exemplarMetadata = (extra) => JSON.stringify({
    origin: 'accepted_final',
    genre: 'celebration',
    surface: 'slack_thread',
    venue: 'public',
    recipient: null,
    draft_ref: null,
    edit_diff: null,
    revoked_at: null,
    ...extra,
  });

  const rowFor = (content) => db.prepare(
    "SELECT * FROM memories WHERE source = ? AND memory_type = ? AND source_id = ?",
  ).get(packModule.VOICE_SOURCE, packModule.EXEMPLAR_TYPE, acceptedFinals.exemplarSourceId(content));

  const metadataOf = (id) => JSON.parse(
    db.prepare('SELECT metadata FROM memories WHERE id = ?').get(id).metadata,
  );

  const packArgs = (extra = {}) => ({
    genre: 'celebration', surface: 'slack_thread', venue: 'public', buildIndex: false, ...extra,
  });

  before(() => {
    prevOwnerId = process.env.SLACK_OWNER_USER_ID;
    process.env.SLACK_OWNER_USER_ID = OWNER_ID;
    delete process.env[FLAG]; // the filters default ON; only the flag-OFF test sets it
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-pack-quality-'));
    brain.closeDb(true);
    db = cloneDb(dir, { name: 'brain.db', brainModule: brain });

    // The one good note (with the footer) and the ingest copy of it.
    insertMemory({
      id: 'ex-good', source: packModule.VOICE_SOURCE, source_id: 'ex-good-src',
      memory_type: packModule.EXEMPLAR_TYPE, content: `${GOOD_NOTE}${FOOTER}`,
      metadata: exemplarMetadata({}), timestamp: '2026-11-05T09:00:00.000Z',
    });
    insertMemory({
      id: 'ex-ingest', source: packModule.VOICE_SOURCE, source_id: 'ex-ingest-src',
      memory_type: packModule.EXEMPLAR_TYPE, content: INGEST_COPY,
      metadata: exemplarMetadata({ origin: 'seed' }), timestamp: '2026-11-04T09:00:00.000Z',
    });

    // Three copies of the link-only post.
    for (let i = 1; i <= 3; i += 1) {
      insertMemory({
        id: `ex-link-${i}`, source: 'slack', source_id: `ex-link-src-${i}`, source_channel: '#team-test',
        memory_type: 'message_sent', content: LINK_POST,
        timestamp: `2026-11-0${i}T08:00:00.000Z`,
      });
    }

    // The self-DM agent prompt: the user's own words, in the channel their alias resolves to.
    insertMemory({
      id: 'ex-selfdm', source: 'slack', source_id: 'ex-selfdm-src', source_channel: SELF_DM,
      memory_type: 'message_sent', content: SELF_DM_PROMPT, timestamp: '2026-10-30T08:00:00.000Z',
    });
    insertMemory({
      id: 'ex-welcome', source: 'slack', source_id: 'ex-welcome-src', source_channel: '#team-test',
      memory_type: 'message_sent', content: WELCOME_NOTE, timestamp: '2026-10-29T08:00:00.000Z',
    });
    insertMemory({
      id: 'ex-sensitive', source: 'slack', source_id: 'ex-sensitive-src', source_channel: '#team-test',
      memory_type: 'message_sent', content: SENSITIVE_NOTE, timestamp: '2026-10-28T08:00:00.000Z',
    });

    // Two exemplars off ONE assistant draft, overlaps 0.7 and 0.9.
    insertMemory({
      id: 'ex-dr42-07', source: packModule.VOICE_SOURCE, source_id: 'ex-dr42-07-src',
      memory_type: packModule.EXEMPLAR_TYPE, content: PAIR_LOSER_TEXT,
      metadata: JSON.stringify({
        origin: 'accepted_final', genre: 'thanks', surface: 'email', venue: null,
        draft_ref: '42', edit_diff: { added: 3, removed: 3, overlap: 0.7 }, revoked_at: null,
      }),
      timestamp: '2026-10-01T09:00:00.000Z',
    });
    insertMemory({
      id: 'ex-dr42-09', source: packModule.VOICE_SOURCE, source_id: 'ex-dr42-09-src',
      memory_type: packModule.EXEMPLAR_TYPE, content: PAIR_WINNER_TEXT,
      metadata: JSON.stringify({
        origin: 'accepted_final', genre: 'thanks', surface: 'email', venue: null,
        draft_ref: '42', edit_diff: { added: 1, removed: 1, overlap: 0.9 }, revoked_at: null,
      }),
      timestamp: '2026-10-02T09:00:00.000Z',
    });

    // The alias: owner id -> their self-DM channel.
    db.prepare('INSERT INTO slack_conversation_aliases (user_id, channel_id, updated_at) VALUES (?, ?, ?)')
      .run(OWNER_ID, SELF_DM, new Date(NOW_MS).toISOString());

    // Fixture preconditions the counts below depend on.
    assert.ok(LINK_POST.length >= 120 && LINK_POST.length <= 199, 'the link post is a priority-2 row, not a priority-3 one');
    assert.ok(SELF_DM_PROMPT.length >= 120, 'the self-DM prompt is a priority-2 row');
    assert.ok(WELCOME_NOTE.length < 200 && SENSITIVE_NOTE.length < 200, 'the two notes stay out of priority 3');
  });

  // The write-audit JSONL stream is opened lazily on the first write and closed by closeDb(), whose
  // own `audit.close()` is fire-and-forget — an open still in flight when the directory goes away
  // reports ENOENT on stderr. Yield a few turns first (the pattern brain-sync-v2.test.js uses).
  async function settle() {
    for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  }

  after(async () => {
    try { brain.closeDb(true); } catch { /* expected: a failed setup may leave the handle closed */ }
    await settle();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    if (prevOwnerId === undefined) delete process.env.SLACK_OWNER_USER_ID;
    else process.env.SLACK_OWNER_USER_ID = prevOwnerId;
  });

  test('no junk shape survives, and coverage.filtered counts exactly what was seeded', () => {
    const pack = packModule.buildVoicePack(packArgs({ k: 5 }));
    const texts = pack.exemplars.map((exemplar) => exemplar.text);

    assert.equal(pack.exemplars.length, 1, 'only the good note is left');
    assert.equal(texts[0], GOOD_NOTE, 'the footer is gone');
    assert.ok(!texts[0].includes('Sent using'), 'no Slack app footer in the returned text');
    assert.ok(!texts.some((text) => text.includes('Copy of Team Congrats Deck')), 'no link-only post');
    assert.ok(!texts.some((text) => text.includes('Files:')), 'no parser-appended Files: line');
    assert.ok(!texts.includes(SELF_DM_PROMPT), 'the self-DM agent prompt is never a voice exemplar');
    assert.ok(!texts.includes(SENSITIVE_NOTE), 'a sensitive-topic note is never an exemplar');
    assert.ok(!texts.includes(WELCOME_NOTE), '"you are welcome to ask" is not a welcome note');
    assert.ok(!texts.some((text) => text.startsWith('Name: ')), 'the ingest copy is a near duplicate');
    assert.equal(texts.filter((text) => text === GOOD_NOTE).length, 1, 'exactly one copy of the good note');

    assert.deepEqual(pack.coverage.filtered, {
      too_short: 0, mostly_links: 3, sensitive: 1, pii: 0, self_dm: 1, near_duplicate: 1, genre_miss: 1,
      other_surface: 0,
    });
    assert.equal(
      pack.coverage.gaps.some((gap) => gap.code === 'self_dm_unresolved'), false,
      'the alias row resolves the self-DM, so there is no gap',
    );
    // The stored rows are never rewritten: the footer is still on disk.
    assert.ok(
      db.prepare("SELECT content FROM memories WHERE id = 'ex-good'").get().content.endsWith(FOOTER),
      'cleaning happens at read time only',
    );
  });

  test('every returned exemplar text is cleanExemplarText of itself', () => {
    const pack = packModule.buildVoicePack(packArgs({ k: 8 }));
    assert.ok(pack.exemplars.length > 0, 'precondition: the pack is not empty');
    for (const exemplar of pack.exemplars) {
      assert.equal(exemplar.text, cleanExemplarText(exemplar.text));
    }
    // The band is measured on the cleaned text too.
    assert.ok(pack.band && Array.isArray(pack.band.warm_per_100w));
  });

  test('with the flag off the legacy pack comes back (junk included, no filtered key)', () => {
    const pack = withFlag('0', () => packModule.buildVoicePack(packArgs({ k: 8 })));
    assert.equal(
      Object.prototype.hasOwnProperty.call(pack.coverage, 'filtered'), false,
      'the flag-off pack carries no filtered counters',
    );
    assert.equal(
      pack.coverage.gaps.some((gap) => gap.code === 'self_dm_unresolved'), false,
      'the flag-off pack has no self-DM leg at all',
    );
    const texts = pack.exemplars.map((exemplar) => exemplar.text);
    assert.ok(texts.some((text) => text.includes('Sent using')), 'the footer is back');
    assert.ok(texts.some((text) => text.includes('Copy of Team Congrats Deck')), 'the link-only post is back');
    assert.ok(texts.some((text) => text.includes('Files:')), 'the parser-appended Files: line is back');
    assert.ok(texts.includes(SELF_DM_PROMPT), 'the self-DM prompt is back');
    assert.ok(texts.includes(WELCOME_NOTE), 'the "you are welcome to ask" note is back');
    assert.ok(texts.includes(SENSITIVE_NOTE), 'the sensitive-topic note is back');
    assert.ok(texts.includes(INGEST_COPY), 'the ingest copy is back');

    // ...and every text is the stored row, untouched by the primitive.
    for (const exemplar of pack.exemplars) {
      const stored = db.prepare('SELECT content FROM memories WHERE id = ?').get(exemplar.id).content;
      assert.equal(exemplar.text, stored);
    }
  });

  test('with no alias row the pack reports self_dm_unresolved and still answers', () => {
    db.prepare('DELETE FROM slack_conversation_aliases WHERE user_id = ?').run(OWNER_ID);
    try {
      const pack = packModule.buildVoicePack(packArgs({ k: 5 }));
      const gap = pack.coverage.gaps.find((entry) => entry.code === 'self_dm_unresolved');
      assert.ok(gap, 'the gap is named');
      assert.equal(gap.next, null);
      assert.match(gap.detail, /self-DM/);
      // The pack still answers, and it does not guess: with the channel unknown there is nothing to
      // exclude, so the self-DM row is only kept out by the gates that do not need it.
      const texts = pack.exemplars.map((exemplar) => exemplar.text);
      assert.ok(texts.includes(GOOD_NOTE), 'the good note is still returned');
      assert.equal(pack.coverage.filtered.self_dm, 0, 'nothing was excluded by the self-DM rule');
    } finally {
      db.prepare('INSERT INTO slack_conversation_aliases (user_id, channel_id, updated_at) VALUES (?, ?, ?)')
        .run(OWNER_ID, SELF_DM, new Date(NOW_MS).toISOString());
    }
  });

  test('exemplar_dedupe dry-run reports 1 revoke; apply revokes it and revert restores it', async () => {
    const loserId = 'ex-dr42-07';
    const dry = await backfill.runRelabelBackfill({
      brainDb: db, nowMs: NOW_MS, mode: 'dry-run', steps: ['exemplar_dedupe'],
    });
    assert.equal(dry.mode, 'dry-run');
    assert.equal(dry.steps.exemplar_dedupe.groups, 1, 'the seeded pair is one draft_ref group');
    assert.equal(dry.steps.exemplar_dedupe.revoke, 1, 'the lower-overlap row is the loser');
    assert.equal(metadataOf(loserId).revoked_at, null, 'a dry run writes nothing');

    const logPath = path.join(dir, 'exemplar-dedupe.jsonl');
    const applied = await backfill.runRelabelBackfill({
      brainDb: db, nowMs: NOW_MS, mode: 'apply', logPath, steps: ['exemplar_dedupe'],
    });
    assert.equal(applied.steps.exemplar_dedupe.revoke, 1);
    assert.ok(metadataOf(loserId).revoked_at, 'the 0.7 row is revoked');
    assert.equal(metadataOf('ex-dr42-09').revoked_at, null, 'the 0.9 row is kept');
    assert.equal(metadataOf('ex-dr42-09').draft_ref, '42', 'and its metadata is untouched');
    assert.equal(fs.readFileSync(logPath, 'utf8').trim().split('\n').length, 1, 'one log line per revoked row');

    const reverted = await backfill.runRelabelBackfill({ brainDb: db, mode: 'revert', logPath });
    assert.equal(reverted.reverted.restored, 1);
    assert.equal(metadataOf(loserId).revoked_at, null, 'revert restores the original metadata');
  });

  test('writeExemplar keeps one exemplar per assistant draft', () => {
    const stats = { draft_ref_taken: 0, superseded: 0 };
    const draft = {
      item_id: '99',
      session_id: 'ex-session',
      genre: 'celebration',
      surface: 'slack_thread',
      venue: 'public',
      text: DIRECT_DRAFT_TEXT,
    };
    const write = (content, overlap, timestamp) => acceptedFinals.writeExemplar(db, {
      ownerRow: { id: `mem:${content.length}`, content, timestamp },
      draft,
      overlap,
      stats,
    });

    const first = write(DIRECT_OWNER_TEXT, 0.9, '2026-11-06T09:00:00.000Z');
    assert.ok(first, 'the first exemplar for this draft is stored');
    assert.equal(rowFor(DIRECT_OWNER_TEXT).content, DIRECT_OWNER_TEXT);

    const lower = write(DIRECT_OWNER_TEXT_LOWER, 0.7, '2026-11-07T09:00:00.000Z');
    assert.equal(lower, null, 'a lower-overlap sibling of the same draft is refused');
    assert.equal(stats.draft_ref_taken, 1);
    assert.equal(rowFor(DIRECT_OWNER_TEXT_LOWER), undefined, 'and nothing was written for it');

    const better = write(DIRECT_OWNER_TEXT_BEST, 1, '2026-11-08T09:00:00.000Z');
    assert.ok(better, 'a better edit of the same draft wins');
    assert.equal(stats.superseded, 1);
    const stored = rowFor(DIRECT_OWNER_TEXT);
    assert.ok(JSON.parse(stored.metadata).revoked_at, 'the loser is revoked, never deleted');
    assert.equal(rowFor(DIRECT_OWNER_TEXT_BEST).metadata.includes('"draft_ref":"99"'), true);
  });

  test('scanAcceptedFinals drops the self-DM owner rows and exposes the counters', async () => {
    assert.equal(
      acceptedFinals.exemplarSourceId(GOOD_NOTE), packModule.voiceSourceId(GOOD_NOTE),
      'one row shape means one id: the scan and the pack must dedup against each other',
    );
    const window = 30 * 24 * 60 * 60 * 1000;
    const args = { brainDb: db, ctmDb: null, nowMs: NOW_MS, windowMs: window };
    const all = await acceptedFinals.scanAcceptedFinals(args);
    const withoutSelfDm = await acceptedFinals.scanAcceptedFinals({ ...args, selfDmChannel: SELF_DM });
    assert.equal(all.scanned - withoutSelfDm.scanned, 1, 'exactly the self-DM send is excluded');
    // No CTM store here, so nothing can match a draft: the counters exist and are zero.
    assert.equal(all.matched, 0);
    assert.deepEqual(withoutSelfDm.recorded, []);
    assert.equal(withoutSelfDm.draft_ref_taken, 0);
    assert.equal(withoutSelfDm.superseded, 0);
  });

  test('recordVoice refuses an accepted_final that cannot be an exemplar', async () => {
    // Memory integrity: evidence must sit in a PRIMARY owner send — a derived writing_exemplar
    // row (the only place GOOD_NOTE lives here) never proves owner words — so quote the owner's own
    // Slack send of the welcome note.
    const ownerQuote = WELCOME_NOTE.slice(0, 40);
    const before = db.prepare("SELECT COUNT(*) AS n FROM memories WHERE memory_type = 'writing_exemplar'").get().n;
    const refused = await packModule.recordVoice({
      kind: 'accepted_final',
      text: 'Thanks so much, that was really kind of you.',
      genre: 'thanks',
      evidence_quote: ownerQuote,
    });
    assert.deepEqual(refused, { ok: false, code: 'exemplar_low_quality', detail: 'too_short' });
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM memories WHERE memory_type = 'writing_exemplar'").get().n, before,
      'a refused record writes nothing',
    );

    const longEnough = 'Thank you for covering the on-call week while I was away with family, it made '
      + 'the whole month calmer and I really do appreciate it.';
    const accepted = await packModule.recordVoice({
      kind: 'accepted_final',
      text: longEnough,
      genre: 'thanks',
      evidence_quote: ownerQuote,
    });
    assert.equal(accepted.ok, true, 'a real note still records');
    assert.equal(rowFor(longEnough).content, longEnough, 'and it is stored cleaned');
  });
});

// ---------------------------------------------------------------------------------------------
// The pack serves the user's own `neutral -> original` PAIRS, per register, and the
// two measured request failures are fixed: a free-text genre was matched exactly, and the
// `doc` surface had no source at all. Every fixture here is synthetic.
// ---------------------------------------------------------------------------------------------

describe('pairs in the pack', () => {
  let dir = null;
  let db = null;

  const PAIRS_FLAG = 'MEMDA_WRITING_PAIRS';
  const LEARNED_FLAG = 'MEMDA_VOICE_LEARNED_BAND';
  const PROMPT_SHA = writingPairs.promptSha();
  // The instruction text, verbatim.
  const INSTRUCTION = 'Draft the content neutrally, then rewrite it by applying the neutral→original transformation the pairs show. Keep every fact.';
  const PAIRS_HEADING = '### Pairs (how this person rewrites neutral text)';
  // A second celebration exemplar, and the untyped document exemplar the hub request has to reach.
  const OWNER_NOTE_TWO = 'Big congrats to the whole team on the launch. The calm way you all handled a '
    + 'week that moved twice is still the thing I brag about, and I am glad to be on this side of it.';
  const DOC_NOTE = 'The garden notes are ready. I will share the recipe card before the weekend so '
    + 'everyone can read it in their own time, and I will bring the open questions to the club on Thursday.';

  function withPairsFlag(value, fn) {
    const saved = process.env[PAIRS_FLAG];
    if (value === undefined) delete process.env[PAIRS_FLAG]; else process.env[PAIRS_FLAG] = value;
    try {
      return fn();
    } finally {
      if (saved === undefined) delete process.env[PAIRS_FLAG]; else process.env[PAIRS_FLAG] = saved;
    }
  }

  /** The same helper for a check that is now async: the flag is restored after it settles. */
  async function withPairsFlagAsync(value, fn) {
    const saved = process.env[PAIRS_FLAG];
    if (value === undefined) delete process.env[PAIRS_FLAG]; else process.env[PAIRS_FLAG] = value;
    try {
      return await fn();
    } finally {
      if (saved === undefined) delete process.env[PAIRS_FLAG]; else process.env[PAIRS_FLAG] = saved;
    }
  }

  // The constant anchor cap exists only while the learned band is off (`factBudgetFor`
  // drops `max_anchors` otherwise), so every assertion about "today's anchor rule" has to say so.
  function withLearnedBandFlag(value, fn) {
    const saved = process.env[LEARNED_FLAG];
    if (value === undefined) delete process.env[LEARNED_FLAG]; else process.env[LEARNED_FLAG] = value;
    try {
      return fn();
    } finally {
      if (saved === undefined) delete process.env[LEARNED_FLAG]; else process.env[LEARNED_FLAG] = saved;
    }
  }

  /** The same for the async check: the flag survives until the promise settles. */
  async function withLearnedBandFlagAsync(value, fn) {
    const saved = process.env[LEARNED_FLAG];
    if (value === undefined) delete process.env[LEARNED_FLAG]; else process.env[LEARNED_FLAG] = value;
    try {
      return await fn();
    } finally {
      if (saved === undefined) delete process.env[LEARNED_FLAG]; else process.env[LEARNED_FLAG] = saved;
    }
  }

  /** One fresh brain per test, so a fixture never reaches another test's counts. */
  function freshBrain(name) {
    brain.closeDb(true);
    db = cloneDb(dir, { name, brainModule: brain });
    return db;
  }

  function insertRow(row) {
    db.prepare(
      `INSERT INTO memories
         (id, source, source_id, source_channel, memory_type, direction, content, metadata, timestamp, occurred_at_ms)
       VALUES (?, ?, ?, ?, ?, 'outbound', ?, ?, ?, ?)`,
    ).run(
      row.id, row.source, `${row.id}-src`, row.source_channel ?? null, row.memory_type,
      row.content, row.metadata === undefined ? null : JSON.stringify(row.metadata),
      row.timestamp, Date.parse(row.timestamp) || null,
    );
  }

  const pairRow = (id, original, meta) => insertRow({
    id,
    source: packModule.VOICE_SOURCE,
    memory_type: 'writing_pair',
    content: original,
    metadata: { built_with: { model: null, prompt_sha: PROMPT_SHA }, surface: 'chat', ...meta },
    timestamp: meta.timestamp,
  });

  const exemplarRow = (id, text, meta) => insertRow({
    id,
    source: packModule.VOICE_SOURCE,
    memory_type: packModule.EXEMPLAR_TYPE,
    content: text,
    metadata: { origin: 'accepted_final', revoked_at: null, ...meta },
    timestamp: meta.timestamp ?? '2026-11-01T00:00:00.000Z',
  });

  const pairArgs = (extra = {}) => ({
    genre: 'celebration', surface: 'slack_thread', buildIndex: false, ...extra,
  });

  async function settle() {
    for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  }

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-pairs-pack-'));
  });

  after(async () => {
    try { brain.closeDb(true); } catch { /* expected: a failed setup may leave the handle closed */ }
    await settle();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  // 30 train synthetic + 10 train edit/correction + 10 held-out rows: the shape the seed builds. Short
  // enough that the sixteen served pairs fit the pairs' own 3,000-character cap.
  function seedPairStore() {
    for (let i = 1; i <= 10; i += 1) {
      pairRow(`held-${i}`, `held-out ${i}: the rollout plan moved to the next release for the team.`, {
        register: 'message', neutral: `neutral held-out ${i}: the rollout plan moved to the next release.`,
        origin: 'synthetic', split: 'heldout', fp_rank: i, revoked_at: null, timestamp: '2026-01-01T00:00:00.000Z',
      });
    }
    for (let i = 1; i <= 30; i += 1) {
      pairRow(`train-${i}`, `train ${i}: we shipped the rollout on Friday and the room stayed calm.`, {
        register: 'message', neutral: `neutral train ${i}: the rollout was deployed on Friday without incident.`,
        origin: 'synthetic', split: 'train', fp_rank: i, revoked_at: null, timestamp: '2026-01-01T00:00:00.000Z',
      });
    }
    for (let i = 1; i <= 10; i += 1) {
      pairRow(`edit-${i}`, `edit ${i}: I tightened the rollout note and kept every number in it.`, {
        register: 'message', neutral: `neutral edit ${i}: the rollout note was tightened with its numbers kept.`,
        origin: i % 5 === 0 ? 'correction' : 'edit', split: 'train', fp_rank: 900 + i, revoked_at: null,
        timestamp: `2026-02-${String(i).padStart(2, '0')}T00:00:00.000Z`,
      });
    }
  }

  test('16 train pairs, edit/correction first, then ascending fp_rank, deterministically', () => {
    freshBrain('pairs.db');
    seedPairStore();

    const pack = packModule.buildVoicePack(pairArgs());
    assert.equal(pack.register, 'message');
    assert.equal(pack.genre_resolved, 'celebration');
    assert.equal(pack.instruction, INSTRUCTION);
    assert.equal(pack.pairs.length, writingPairs.PACK_K);
    assert.equal(pack.pairs.length, 16);
    assert.ok(
      !pack.pairs.some((pair) => pair.original.startsWith('held-out ')),
      'a held-out pair is the eval harness own set and is never served',
    );
    assert.deepEqual(
      pack.pairs.slice(0, 10).map((pair) => pair.original),
      Array.from({ length: 10 }, (_, i) => `edit ${10 - i}: I tightened the rollout note and kept every number in it.`),
      'edit/correction origins come first, newest first',
    );
    assert.ok(pack.pairs.slice(0, 10).every((pair) => pair.origin === 'edit' || pair.origin === 'correction'));
    assert.deepEqual(
      pack.pairs.slice(10).map((pair) => pair.original),
      Array.from({ length: 6 }, (_, i) => `train ${i + 1}: we shipped the rollout on Friday and the room stayed calm.`),
      'synthetic pairs follow in ascending fp_rank',
    );
    for (const pair of pack.pairs) {
      assert.deepEqual(Object.keys(pair).sort(), ['neutral', 'origin', 'original'], 'a pair is exactly {neutral, original, origin}');
    }

    // Deterministic: the same brain answers the same sixteen pairs, in the same order.
    assert.deepEqual(packModule.buildVoicePack(pairArgs()).pairs, pack.pairs);
  });

  test('MEMDA_WRITING_PAIRS=0 is the legacy pack (no pairs, no instruction, today\'s anchors)', () => {
    freshBrain('flag.db');
    seedPairStore();
    exemplarRow('flag-ex-1', GOOD_NOTE, { genre: 'celebration', surface: 'slack_thread', venue: 'public' });

    const args = pairArgs({ venue: null });
    const flagOn = packModule.buildVoicePack(args);
    const flagOff = withPairsFlag('0', () => packModule.buildVoicePack(args));

    assert.equal(Object.prototype.hasOwnProperty.call(flagOff, 'pairs'), false, 'no pairs key at all');
    assert.equal(Object.prototype.hasOwnProperty.call(flagOff, 'instruction'), false, 'no instruction line');
    assert.deepEqual(
      Object.keys(flagOff),
      ['exemplars', 'rules', 'band', 'fact_budget', 'coverage', 'register', 'genre_resolved'],
      'the flag-off object is the legacy one plus the two documented readings',
    );
    // Byte for byte: the flag-off pack is the flag-on pack with the pairs leg removed. The two fixes
    // this change keeps on regardless (genre normalization, venue-scoped forbid) are
    // therefore identical in both, and are asserted on their own below.
    const { pairs, instruction, ...flagOnRest } = flagOn;
    assert.ok(pairs.length > 0 && instruction === INSTRUCTION, 'precondition: the flag-on pack serves the pairs');
    assert.deepEqual(flagOff, flagOnRest, 'the pairs never take the exemplars budget or change the selection');

    // The one register-based change is gated too. A later change replaced the constant cap with the
    // learned `band.anchors_per_100w`, so it is asserted under the flag-off pack that still has one.
    const docArgs = pairArgs({ surface: 'doc' });
    assert.equal(
      Object.prototype.hasOwnProperty.call(packModule.buildVoicePack(docArgs).fact_budget, 'max_anchors'),
      false,
      'with the learned band on there is no constant anchor cap at all',
    );
    const docOff = withLearnedBandFlag('0', () => withPairsFlag('0', () => packModule.buildVoicePack(docArgs)));
    assert.equal(docOff.fact_budget.max_anchors, 8, 'flag off: the venue rule decides the cap');
    assert.equal(Object.prototype.hasOwnProperty.call(docOff, 'pairs'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(docOff, 'instruction'), false);
  });

  test('the forbid list is venue-scoped', () => {
    freshBrain('forbid.db');

    const isPublic = packModule.buildVoicePack(pairArgs({ venue: 'public' }));
    assert.deepEqual(isPublic.fact_budget.forbid, packModule.FORBID_FACTS, 'a public venue keeps every entry');
    assert.ok(isPublic.fact_budget.forbid.includes('compensation, calibration or health topics'));

    // private, unspecified, and a document venue: "calibration" is part of the work and is dropped.
    for (const args of [
      { genre: 'evaluation', surface: 'doc', venue: 'private' },
      { genre: 'evaluation', surface: 'doc', venue: null },
      { genre: 'evaluation', surface: 'doc' },
    ]) {
      const pack = packModule.buildVoicePack(pairArgs(args));
      assert.equal(pack.fact_budget.forbid.some((entry) => entry.includes('calibration')), false, JSON.stringify(args));
      assert.ok(pack.fact_budget.forbid.includes('compensation numbers or health topics'), JSON.stringify(args));
      assert.equal(pack.fact_budget.forbid.length, packModule.FORBID_FACTS.length, 'exactly one entry differs');
    }
    // A public DOCUMENT venue is still public, and a document request is a document register.
    const publicDoc = packModule.buildVoicePack(pairArgs({ surface: 'doc', venue: 'public' }));
    assert.equal(publicDoc.register, 'document');
    assert.deepEqual(publicDoc.fact_budget.forbid, packModule.FORBID_FACTS);

    // The fix is not gated by the pairs flag.
    const off = withPairsFlag('0', () => packModule.buildVoicePack(pairArgs({ surface: 'doc', venue: 'private' })));
    assert.equal(off.fact_budget.forbid.some((entry) => entry.includes('calibration')), false);
  });

  test('a free-text document request normalizes the genre and is filled from message pairs', () => {
    freshBrain('wp2b-hub.db');

    // The hub shape: 2 celebration/slack_thread, 3 other/email, 1 other/doc exemplar, 0 rules and
    // message pairs only.
    exemplarRow('hub-c1', GOOD_NOTE, { genre: 'celebration', surface: 'slack_thread', venue: 'public' });
    exemplarRow('hub-c2', OWNER_NOTE_TWO, { genre: 'celebration', surface: 'slack_thread', venue: 'public' });
    for (let i = 1; i <= 3; i += 1) {
      exemplarRow(`hub-o${i}`, `Owner mail ${i}: the planning workshop agenda covers the planning session, the `
        + `release walkthrough and the ${i} garden club notes, and I will circulate the handout afterwards.`, {
        genre: 'other', surface: 'email', venue: null, timestamp: `2026-10-1${i}T00:00:00.000Z`,
      });
    }
    exemplarRow('hub-doc', DOC_NOTE, { genre: 'other', surface: 'doc', venue: null, timestamp: '2026-10-05T00:00:00.000Z' });
    seedPairStore();

    const pack = packModule.buildVoicePack(pairArgs({ genre: 'a garden note', surface: 'doc' }));
    assert.equal(pack.genre_resolved, 'other', 'the free text is normalized onto the classifier vocabulary');
    assert.equal(pack.register, 'document', 'a doc surface is the document register');
    assert.equal(
      Object.prototype.hasOwnProperty.call(pack.fact_budget, 'max_anchors'),
      false,
      'a document carries no message-sized anchor cap',
    );
    assert.ok(
      pack.exemplars.some((exemplar) => exemplar.id === 'hub-doc'),
      'the untyped other/doc exemplar answers the request',
    );
    assert.ok(
      !pack.exemplars.some((exemplar) => exemplar.id === 'hub-c1' || exemplar.id === 'hub-c2'),
      'the celebration rows are not this genre',
    );
    const gap = pack.coverage.gaps.find((entry) => entry.code === 'pairs_thin');
    assert.ok(gap, 'the document register says it was filled from message pairs');
    assert.equal(gap.detail, '0 document pairs; filled from message pairs');
    assert.equal(gap.next, null);
    assert.deepEqual(pack.coverage.gaps.map((entry) => entry.code).includes('no_pairs'), false);
    assert.equal(pack.pairs.length, 16, 'the message register fills the request');
    assert.ok(pack.pairs.every((pair) => pair.original.startsWith('edit ') || pair.original.startsWith('train ')));

    // The same pack with the genre the classifier resolved to: normalization is the only difference.
    const typed = packModule.buildVoicePack(pairArgs({ genre: 'other', surface: 'doc' }));
    assert.deepEqual(typed.exemplars, pack.exemplars);
    assert.deepEqual(typed.pairs, pack.pairs);
  });

  test('a document draft is never reported over the fact budget', async () => {
    freshBrain('check.db');
    seedPairStore();
    const draft = Array.from({ length: 12 }, (_, i) => (
      `Week ${i + 1} shipped ${i + 2} services and ${i + 3} dashboards`
      + ` for the ${i + 1} regional launch.`
    )).join(' ');

    // runWritingCheck is async (it reads the register scorer through a deadline).
    const checked = await packModule.runWritingCheck({
      draft, genre: 'evaluation', surface: 'doc', venue: 'private',
    });
    assert.ok(checked.metrics.anchors >= 12, `precondition: the draft carries 12+ facts (${checked.metrics.anchors})`);
    assert.deepEqual(checked.violations.filter((violation) => violation.code === 'over_fact_budget'), []);

    // Non-vacuity: with BOTH the pairs leg and the learned band off (today's anchor rule)
    // the SAME draft IS over the venue cap.
    const messageSized = await withLearnedBandFlagAsync('0', () => withPairsFlagAsync('0', () => packModule.runWritingCheck({
      draft, genre: 'evaluation', surface: 'doc', venue: 'private',
    })));
    assert.equal(messageSized.violations.some((violation) => violation.code === 'over_fact_budget'), true);
  });

  test('the recall block stays inside its budget with 16 long pairs, whole pairs only', () => {
    freshBrain('budget.db');
    const long = (i) => `Long pair ${i}: the note about the rollout keeps a clear owner, a short written `
      + 'plan, and a weekly check-in so the team can move forward together without carrying the whole '
      + `timeline in their heads, and number ${i} is the one to watch.`;
    for (let i = 1; i <= 16; i += 1) {
      pairRow(`long-${i}`, long(i), {
        register: 'message', neutral: `Neutral long pair ${i}: the rollout note names an owner, a written plan and a weekly check-in.`,
        origin: 'synthetic', split: 'train', fp_rank: i, revoked_at: null, timestamp: '2026-03-01T00:00:00.000Z',
      });
    }

    const pack = packModule.buildVoicePack(pairArgs());
    assert.ok(pack.pairs.length < 16, 'the pairs own 3,000-character cap truncates whole pairs');
    assert.ok(pack.pairs.length > 0);

    const rendered = packModule.renderVoiceRecallBlock(pack, { budget: 1800 });
    assert.ok(rendered.length <= 1800, `the recall block stays inside its budget (${rendered.length} <= 1800)`);
    assert.ok(rendered.includes(PAIRS_HEADING));
    assert.ok(rendered.includes(INSTRUCTION), 'the instruction is reserved for, not starved by the pairs');

    const shown = pack.pairs.filter((pair) => rendered.includes(`you wrote: ${pair.original}`)).length;
    assert.ok(shown > 0, 'at least one pair is served');
    assert.ok(shown < pack.pairs.length, 'the render truncates the pairs rather than overflowing');
    const missing = pack.pairs[shown];
    assert.ok(missing, 'precondition: a pair did not fit');
    assert.equal(rendered.includes(missing.original), false, 'a pair that does not fit is dropped whole');
    assert.equal(
      rendered.includes(missing.original.slice(0, 24)), false,
      'and no pair is ever cut mid-line',
    );

    // A budget too small for the head still answers with nothing rather than overflowing.
    assert.ok(packModule.renderVoiceRecallBlock(pack, { budget: 120 }).length <= 120);
  });
});

// ---------------------------------------------------------------------------------------------
// -- the register score inside `memda_writing_check`.
//
// The score is a warning, never a target and never a violation. It is trained here on a temp
// brain through the TF-IDF fallback (an embedder that throws) or an injected stub embedder, so the
// whole file stays hermetic: no live brain, no network, no real model.
// ---------------------------------------------------------------------------------------------

describe('register score in the check', () => {
  let dir = null;
  let db = null;

  const PAIRS_FLAG = 'MEMDA_WRITING_PAIRS';
  const PROMPT_SHA = writingPairs.promptSha();
  // The training register: originals say "honestly", their neutrals say "accordingly".
  const ORIGINAL = (i) => `Honestly, item ${i} keeps one clear owner and a short written plan so the team moves forward together this week.`;
  const NEUTRAL = (i) => `Accordingly, item ${i} names one owner and a concise written plan so the team advances together this week.`;
  const HELD_OUT = (i) => `Honestly, the rollout for item ${i} keeps one clear owner and a short written plan for the team this week.`;
  // A draft written in the NEUTRALS' vocabulary, carrying one violation of its own so the check has
  // something to compare the register score against. A later change took both the AI_ISMS list and its regex
  // member (`NOT_ONLY_PATTERN`) out of the verdict, so the surviving trigger is the appendix heading
  // (`APPENDIX_HEAD_RE`). One newline -- never a blank line -- so the
  // draft stays ONE scored paragraph.
  const BELOW_BASELINE = 'Accordingly, the item names one owner and a concise written plan, and we will '
    + 'keep the team advancing together this week.\nNotes: keep the item current through the cycle.';

  const noEmbedder = async () => { throw new Error('no embedder configured'); };

  async function withPairsFlagAsync(value, fn) {
    const saved = process.env[PAIRS_FLAG];
    if (value === undefined) delete process.env[PAIRS_FLAG]; else process.env[PAIRS_FLAG] = value;
    try {
      return await fn();
    } finally {
      if (saved === undefined) delete process.env[PAIRS_FLAG]; else process.env[PAIRS_FLAG] = saved;
    }
  }

  function freshBrain(name) {
    brain.closeDb(true);
    db = cloneDb(dir, { name, brainModule: brain });
    return db;
  }

  function insertPair(id, original, meta) {
    db.prepare(
      `INSERT INTO memories
         (id, source, source_id, source_channel, memory_type, direction, content, metadata, timestamp, occurred_at_ms)
       VALUES (?, ?, ?, ?, ?, 'outbound', ?, ?, ?, ?)`,
    ).run(
      id, packModule.VOICE_SOURCE, `${id}-src`, null, 'writing_pair', original, JSON.stringify(meta),
      meta.timestamp, Date.parse(meta.timestamp) || null,
    );
  }

  /** 48 train pairs (>= the scorer's 40-pair floor) plus 10 held-out originals, one register. */
  function seedScorerStore({ count = 48, heldout = 10 } = {}) {
    for (let i = 1; i <= count; i += 1) {
      insertPair(`train-${i}`, ORIGINAL(i), {
        register: 'message', neutral: NEUTRAL(i), origin: 'synthetic', split: 'train', fp_rank: i,
        revoked_at: null, built_with: { model: null, prompt_sha: PROMPT_SHA }, timestamp: '2026-05-01T00:00:00.000Z',
      });
    }
    for (let i = 1; i <= heldout; i += 1) {
      insertPair(`held-${i}`, HELD_OUT(i), {
        register: 'message', neutral: `Held out neutral ${i}.`, origin: 'synthetic', split: 'heldout',
        fp_rank: 500 + i, revoked_at: null, built_with: { model: null, prompt_sha: PROMPT_SHA },
        timestamp: '2026-05-01T00:00:00.000Z',
      });
    }
  }

  const checkArgs = (extra = {}) => ({
    genre: 'celebration', surface: 'slack_thread', venue: null, ...extra,
  });

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-register-score-'));
  });

  after(async () => {
    try { brain.closeDb(true); } catch { /* expected: a failed setup may leave the handle closed */ }
    for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a draft below the owner baseline gets the warning note -- never a violation, never an ok flip', async () => {
    freshBrain('check.db');
    seedScorerStore();
    const trained = await writingScorer.trainScorer({ register: 'message', embed: noEmbedder, brainDb: db });
    assert.equal(trained.ok, true);
    assert.equal(trained.features, 'tfidf');
    assert.ok(trained.heldout_baseline.frac_human > 0, 'precondition: the owner held-out text reads human');

    const args = checkArgs({ draft: BELOW_BASELINE });
    const on = await packModule.runWritingCheck(args);
    const off = await withPairsFlagAsync('0', () => packModule.runWritingCheck(args));

    // The below-baseline warning is a note on the flag-on result only.
    const note = on.notes.find((entry) => entry.code === 'register_below_baseline');
    assert.ok(note, 'the below-baseline warning rides as a note');
    assert.equal(
      note.text,
      '1 of 1 paragraphs read less like your own writing than your usual text; this is a warning, not a target',
    );
    assert.equal(on.violations.some((violation) => violation.code === 'register_below_baseline'), false);
    assert.equal(off.notes.some((entry) => entry.code === 'register_below_baseline'), false);

    // The score changes neither the violations nor the verdict.
    assert.deepEqual(on.violations, off.violations);
    assert.equal(on.ok, off.ok);
    assert.equal(on.ok, false, 'precondition: the draft carries its own appendix_present violation');
    assert.deepEqual(on.violations.map((entry) => entry.code), ['appendix_present'],
      'precondition: the one finding is the appendix heading');

    assert.equal(on.register_score.features, 'tfidf');
    assert.equal(on.register_score.doc_frac_human, 0);
    assert.equal(on.register_score.baseline_frac_human, trained.heldout_baseline.frac_human);
    assert.deepEqual(on.register_score.low_paragraphs, [0]);

    // Paragraph-level: the owner-shaped paragraph is not "low", the neutral-shaped one is.
    const mixed = await packModule.runWritingCheck(checkArgs({ draft: `${ORIGINAL(7)}\n\n${BELOW_BASELINE}` }));
    assert.equal(mixed.register_score.doc_frac_human, 0.5, 'one of the two paragraphs reads human');
    assert.deepEqual(mixed.register_score.low_paragraphs, [1], 'indexes are the scored paragraphs, in order');
    assert.equal(
      mixed.notes.find((entry) => entry.code === 'register_below_baseline').text,
      '1 of 2 paragraphs read less like your own writing than your usual text; this is a warning, not a target',
    );
  });

  test('no scorer -- and a hung embedder -- are notes with a code, and the check stays inside its deadline', async (t) => {
    freshBrain('unavailable.db');
    const args = checkArgs({ draft: ORIGINAL(1) });

    // No scorer row at all: the pack builds, the check answers, nothing is scored.
    const missing = await packModule.runWritingCheck(args);
    assert.equal(missing.register_score, null);
    assert.deepEqual(
      missing.notes.find((entry) => entry.code === 'register_score_unavailable'),
      { code: 'register_score_unavailable', text: 'no_scorer' },
    );
    assert.equal(missing.ok, true, 'a missing scorer never flips ok');
    assert.equal(missing.violations.some((violation) => String(violation.code).startsWith('register_')), false);

    // An embedding scorer plus an embedder that NEVER answers: the read is abandoned at the
    // PRODUCTION deadline (3,000 ms, untouched). The clock is faked and ticked past it, so the check
    // returning at all -- with `timeout` on the note -- is the proof it went through the deadline,
    // and nothing here waits on or asserts a real duration.
    seedScorerStore();
    const trained = await writingScorer.trainScorer({
      register: 'message',
      embed: async (texts) => ({ model: 'stub-model', vectors: texts.map(() => [1, 0.2]) }),
      brainDb: db,
    });
    assert.equal(trained.features, 'embedding');
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const pending = packModule.runWritingCheck(args, { embed: () => new Promise(() => {}) });
    t.mock.timers.tick(3000);
    const timedOut = await pending;
    t.mock.timers.reset();
    assert.equal(timedOut.register_score, null);
    assert.deepEqual(
      timedOut.notes.find((entry) => entry.code === 'register_score_unavailable'),
      { code: 'register_score_unavailable', text: 'timeout' },
    );
    assert.equal(timedOut.ok, true);
  });

  test('MEMDA_WRITING_PAIRS=0 leaves the check exactly as it was before the register score', async () => {
    freshBrain('flag.db');
    seedScorerStore();
    await writingScorer.trainScorer({ register: 'message', embed: noEmbedder, brainDb: db });

    const args = checkArgs({ draft: BELOW_BASELINE });
    const on = await packModule.runWritingCheck(args);
    const off = await withPairsFlagAsync('0', () => packModule.runWritingCheck(args));

    assert.ok(on.register_score, 'precondition: the flag-on check carries a register score');
    assert.deepEqual(
      // The keys later packages added -- `evidence`/`evidence_notice` + `budget_ms`/`skipped_phases`
      // and `rules`/`rule_surface` -- are filtered out.
      Object.keys(off).filter((key) => !['evidence', 'evidence_notice', 'budget_ms', 'skipped_phases', 'rules', 'rule_surface'].includes(key)),
      ['ok', 'metrics', 'violations', 'notes', 'band', 'coverage'],
      'the flag-off result is the legacy object, with no key added',
    );
    assert.equal(Object.prototype.hasOwnProperty.call(off, 'register_score'), false, 'no register_score key at all');
    assert.deepEqual(
      off.notes,
      on.notes.filter((entry) => !String(entry.code).startsWith('register_')),
      'the flag-off notes are the legacy ones',
    );
  });
});

// ---------------------------------------------------------------------------------------------
// -- the learned profile in the pack.
// The profile row is seeded directly (the learner's own
// tests are the unit tier); nothing here reaches an LLM, and the pairs block reuses the same shape
// the fixtures use so the two artifacts are asserted side by side.
// ---------------------------------------------------------------------------------------------

describe('learned profile in the pack', () => {
  let dir = null;
  let db = null;

  const PAIRS_FLAG = 'MEMDA_WRITING_PAIRS';
  const PROMPT_SHA = writingPairs.promptSha();
  const PROTECTED_NOTE = 'I have both today and tomorrow open, and I am happy to move our meetup to '
    + 'whatever hour the room is free, so long as the agenda lands before the weekend.';
  const PAIRS_HEADING = '### Pairs (how this person rewrites neutral text)';
  const INSTRUCTION = 'Draft the content neutrally, then rewrite it by applying the neutral→original transformation the pairs show. Keep every fact.';
  const PROFILE_STATEMENTS = [
    { text: 'The original opens with the item name.', support: 0.8 },
    { text: 'The original closes with a short hedge.', support: 0.65 },
  ];

  function withPairsFlag(value, fn) {
    const saved = process.env[PAIRS_FLAG];
    if (value === undefined) delete process.env[PAIRS_FLAG]; else process.env[PAIRS_FLAG] = value;
    try {
      return fn();
    } finally {
      if (saved === undefined) delete process.env[PAIRS_FLAG]; else process.env[PAIRS_FLAG] = saved;
    }
  }

  function freshBrain(name) {
    brain.closeDb(true);
    db = cloneDb(dir, { name, brainModule: brain });
    return db;
  }

  function insertRow(row) {
    db.prepare(
      `INSERT INTO memories
         (id, source, source_id, source_channel, memory_type, direction, content, metadata, timestamp, occurred_at_ms)
       VALUES (?, ?, ?, ?, ?, 'outbound', ?, ?, ?, ?)`,
    ).run(
      row.id, row.source, `${row.id}-src`, row.source_channel ?? null, row.memory_type,
      row.content, row.metadata === undefined ? null : JSON.stringify(row.metadata),
      row.timestamp, Date.parse(row.timestamp) || null,
    );
  }

  const pairRow = (id, original, meta) => insertRow({
    id,
    source: packModule.VOICE_SOURCE,
    memory_type: packModule.PAIR_TYPE,
    content: original,
    metadata: { built_with: { model: null, prompt_sha: PROMPT_SHA }, surface: 'chat', ...meta },
    timestamp: meta.timestamp,
  });

  /** One stored profile row: the shape `learnProfile` writes, seeded straight into the fixture. */
  function profileRow(id, statements, { register = 'message', createdAt = '2026-05-01T00:00:00.000Z' } = {}) {
    return insertRow({
      id,
      source: packModule.VOICE_SOURCE,
      memory_type: packModule.PROFILE_TYPE,
      content: writingProfile.profileText(statements),
      metadata: {
        register,
        statements,
        eval: { delta_chrf: 0.4, ci95: [0.1, 0.7], n: 20 },
        built_with: { model: null, task: 'writing-profile' },
        revoked_at: null,
        created_at: createdAt,
      },
      timestamp: createdAt,
    });
  }

  function seedPairStore() {
    for (let i = 1; i <= 30; i += 1) {
      pairRow(`train-${i}`, `train ${i}: we shipped the rollout on Friday and the room stayed calm.`, {
        register: 'message', neutral: `neutral train ${i}: the rollout was deployed on Friday without incident.`,
        origin: 'synthetic', split: 'train', fp_rank: i, revoked_at: null, timestamp: '2026-01-01T00:00:00.000Z',
      });
    }
  }

  /** The pack arguments every test here uses: a message request (so the register matches). */
  const args = (extra = {}) => ({ genre: 'celebration', surface: 'slack_thread', buildIndex: false, ...extra });

  // The profile is stored in the legacy artifact store: this describe pins the pack with the note store OFF (flag 0).
  let rulesFlagSaved = null;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-profile-pack-'));
    rulesFlagSaved = process.env.MEMDA_WRITING_RULES;
    process.env.MEMDA_WRITING_RULES = '0';
  });

  after(async () => {
    if (rulesFlagSaved === undefined) delete process.env.MEMDA_WRITING_RULES; else process.env.MEMDA_WRITING_RULES = rulesFlagSaved;
    try { brain.closeDb(true); } catch { /* expected: a failed setup may leave the handle closed */ }
    for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  test('the pack carries the profile and renders every statement with its support', () => {
    freshBrain('pack.db');
    seedPairStore();
    profileRow('pack-profile', PROFILE_STATEMENTS);

    const pack = packModule.buildVoicePack(args());
    assert.deepEqual(pack.profile, { statements: PROFILE_STATEMENTS, id: 'pack-profile' });
    assert.equal(pack.pairs.length, writingPairs.PACK_K, 'precondition: the pairs block is served');

    const rendered = packModule.renderVoicePack(pack, { budget: 6000 });
    assert.ok(rendered.includes(writingProfile.PROFILE_HEADING), 'the profile renders under its own heading');
    assert.ok(
      rendered.indexOf(writingProfile.PROFILE_HEADING) > rendered.indexOf(PAIRS_HEADING),
      'the profile comes AFTER the pairs block',
    );
    for (const statement of PROFILE_STATEMENTS) {
      assert.ok(
        rendered.includes(`- ${statement.text} (support ${statement.support.toFixed(2)})`),
        `statement with its support is shown: ${statement.text}`,
      );
    }

    // The same profile rides the recall block the recipe renders (heading + check line included).
    const recall = packModule.renderVoiceRecallBlock(pack, { budget: 6000 });
    assert.ok(recall.includes(writingProfile.PROFILE_HEADING));
    assert.ok(recall.includes(packModule.VOICE_CHECK_LINE));
    assert.ok(recall.indexOf(writingProfile.PROFILE_HEADING) > recall.indexOf(PAIRS_HEADING));

    // The other register has no profile of its own: the pack is per-register.
    profileRow('doc-profile', PROFILE_STATEMENTS, { register: 'document' });
    assert.equal(packModule.buildVoicePack(args({ surface: 'doc' })).profile.id, 'doc-profile');
    assert.equal(packModule.buildVoicePack(args()).profile.id, 'pack-profile');
  });

  test('revoking the profile id empties the next pack; revoking a pair id stops serving it', async () => {
    freshBrain('revoke.db');
    seedPairStore();
    const revocablePair = 'I keep one clear owner on the rollout note and a date beside it.';
    pairRow('revocable-pair', revocablePair, {
      register: 'message', neutral: 'the rollout note names one owner and a date',
      origin: 'synthetic', split: 'train', fp_rank: 0, revoked_at: null, timestamp: '2026-03-01T00:00:00.000Z',
    });
    profileRow('revoke-profile', PROFILE_STATEMENTS);

    const before = packModule.buildVoicePack(args());
    assert.equal(before.profile.id, 'revoke-profile');
    assert.ok(before.pairs.some((pair) => pair.original === revocablePair), 'precondition: the pair is served');

    // The profile revokes through the SAME door rules and exemplars use (`memda_writing_record`).
    const revokedProfile = await packModule.recordVoice({ kind: 'revoke', target_id: 'revoke-profile' });
    assert.equal(revokedProfile.ok, true);
    const afterProfile = packModule.buildVoicePack(args());
    assert.equal(Object.prototype.hasOwnProperty.call(afterProfile, 'profile'), false, 'a revoked profile is gone');
    assert.equal(Object.prototype.hasOwnProperty.call(afterProfile, 'pairs'), true, 'the pairs are untouched');
    assert.deepEqual(afterProfile.pairs, before.pairs);

    // A pair row revokes the same way (both artifacts are user-deletable).
    const revokedPair = await packModule.recordVoice({ kind: 'revoke', target_id: 'revocable-pair' });
    assert.equal(revokedPair.ok, true);
    const afterPair = packModule.buildVoicePack(args());
    assert.equal(afterPair.pairs.some((pair) => pair.original === revocablePair), false, 'a revoked pair is never served');
    assert.equal(afterPair.pairs.length, writingPairs.PACK_K, 'the next pair in rank fills the slot');

    // A row that is not a voice artifact is still refused.
    insertRow({
      id: 'not-voice', source: 'slack', memory_type: 'message_sent',
      content: PROTECTED_NOTE, timestamp: '2026-03-02T00:00:00.000Z',
    });
    assert.deepEqual(await packModule.recordVoice({ kind: 'revoke', target_id: 'not-voice' }), {
      ok: false, code: 'not_revocable', detail: 'message_sent rows are not voice rows',
    });
  });

  test('MEMDA_WRITING_PAIRS=0 carries no profile and is the legacy pack byte for byte', () => {
    freshBrain('flag.db');
    seedPairStore();
    profileRow('flag-profile', PROFILE_STATEMENTS);

    const on = packModule.buildVoicePack(args());
    const off = withPairsFlag('0', () => packModule.buildVoicePack(args()));

    assert.ok(on.profile, 'precondition: the flag-on pack carries the profile');
    assert.equal(Object.prototype.hasOwnProperty.call(off, 'profile'), false, 'no profile key at all');
    const { pairs, instruction, profile, ...rest } = on;
    assert.ok(pairs.length > 0 && instruction === INSTRUCTION && profile);
    assert.deepEqual(off, rest, 'the flag-off pack is the flag-on pack with the pairs leg and the profile removed');
    // Nothing else about the pack moved: the seeded profile cannot change the exemplars or the budget.
    assert.deepEqual(off.fact_budget, on.fact_budget);
    assert.deepEqual(off.exemplars, on.exemplars);
    assert.equal(packModule.renderVoicePack(off, { budget: 6000 }).includes(writingProfile.PROFILE_HEADING), false);
  });

  test('a pack with no profile row carries no profile key', () => {
    freshBrain('none.db');
    seedPairStore();
    const pack = packModule.buildVoicePack(args());
    assert.equal(Object.prototype.hasOwnProperty.call(pack, 'profile'), false);
    assert.equal(packModule.renderVoicePack(pack, { budget: 6000 }).includes(writingProfile.PROFILE_HEADING), false);
    // A profile row for the OTHER register is not this request's profile either.
    profileRow('none-doc', PROFILE_STATEMENTS, { register: 'document' });
    assert.equal(Object.prototype.hasOwnProperty.call(packModule.buildVoicePack(args()), 'profile'), false);
  });

  test('a tight budget takes the profile back before the pairs, whole statements only', () => {
    freshBrain('budget.db');
    for (let i = 1; i <= 3; i += 1) {
      pairRow(`budget-pair-${i}`, `Pair ${i}: I keep the note short and put the date beside it.`, {
        register: 'message', neutral: `neutral ${i}: the note is short and carries a date.`,
        origin: 'synthetic', split: 'train', fp_rank: i, revoked_at: null, timestamp: '2026-03-01T00:00:00.000Z',
      });
    }
    const many = Array.from({ length: 12 }, (_, i) => ({
      text: `Statement ${i + 1}: the original keeps one clear owner and one short written plan beside it, and says so plainly.`,
      support: 0.7,
    }));
    profileRow('budget-profile', many);

    const pack = packModule.buildVoicePack(args());
    assert.equal(pack.pairs.length, 3, 'precondition: the pairs block is small enough to be reserved whole');
    assert.ok(pack.profile.statements.length > 3, 'precondition: more statements than a tight budget holds');

    const rendered = packModule.renderVoicePack(pack, { budget: 1200 });
    assert.ok(rendered.length <= 1200, `the render stays inside its budget (${rendered.length})`);
    assert.ok(rendered.includes(PAIRS_HEADING), 'the pairs block is reserved first');
    assert.ok(rendered.includes(INSTRUCTION), 'and so is the instruction');
    for (const pair of pack.pairs) {
      assert.ok(rendered.includes(`you wrote: ${pair.original}`), 'every pair the pack carries is rendered whole');
    }

    const shown = pack.profile.statements.filter((statement) => rendered.includes(`- ${statement.text} (`));
    assert.ok(shown.length > 0, 'at least one statement is served');
    assert.ok(shown.length < pack.profile.statements.length, 'the profile is what the budget takes back');
    const missing = pack.profile.statements[shown.length];
    assert.ok(missing, 'precondition: a statement did not fit');
    assert.equal(rendered.includes(missing.text), false, 'a statement that does not fit is dropped whole');
    assert.equal(rendered.includes(missing.text.slice(0, 24)), false, 'and no statement is ever cut mid-line');
  });

  // The other half of the scheduling contract: what the weekly job does with a stored
  // profile. The learner itself is the unit tier's; this is the read the pack and the job share.

  test('profileDue is true with no row, false while fresh, true past 30 days, true when revoked', () => {
    freshBrain('due.db');
    assert.equal(writingProfile.profileDue({ register: 'message', brainDb: db }), true);
    assert.equal(writingProfile.liveProfile({ register: 'message', brainDb: db }), null);
    assert.equal(writingProfile.packProfile({ register: 'message', brainDb: db }), null);
    assert.equal(packModule.buildVoicePack(args()).profile, undefined, 'no row, no profile key');

    const createdAt = '2026-05-01T00:00:00.000Z';
    profileRow('due-profile', PROFILE_STATEMENTS, { createdAt });
    const live = writingProfile.liveProfile({ register: 'message', brainDb: db });
    assert.equal(live.id, 'due-profile');
    assert.equal(live.created_at, createdAt);
    assert.deepEqual(writingProfile.packProfile({ register: 'message', brainDb: db }), {
      statements: PROFILE_STATEMENTS, id: 'due-profile',
    });

    const base = Date.parse(createdAt);
    const day = 24 * 60 * 60 * 1000;
    assert.equal(writingProfile.profileDue({ register: 'message', brainDb: db, nowMs: base + 29 * day }), false);
    assert.equal(writingProfile.profileDue({ register: 'message', brainDb: db, nowMs: base + 31 * day }), true);
    assert.equal(writingProfile.profileDue({ register: 'document', brainDb: db, nowMs: base }), true, 'the other register has none');

    // A revoked profile is not live, so the next weekly run learns it again.
    db.prepare("UPDATE memories SET metadata = json_set(metadata, '$.revoked_at', '2026-06-01T00:00:00.000Z') WHERE id = 'due-profile'").run();
    assert.equal(writingProfile.liveProfile({ register: 'message', brainDb: db }), null);
    assert.equal(writingProfile.profileDue({ register: 'message', brainDb: db, nowMs: base }), true);
    assert.equal(packModule.buildVoicePack(args()).profile, undefined);
  });

  test('the weekly job learns a profile per register, only when one is due', async () => {
    const learned = [];
    const logged = [];
    const stored = {
      ok: true,
      statements: [{ text: PROFILE_STATEMENTS[0].text, support: 0.8 }],
      eval: { delta_chrf: 0.4, ci95: [0.1, 0.7], gate: 'pass' },
      stored: true,
      id: 'profile-id',
    };
    const jobDeps = (overrides = {}) => ({
      writingPairsEnabled: () => true,
      buildPairs: async ({ surface }) => ({ written: 0, skipped: {}, surface, gap: null }),
      trainScorer: async () => ({ ok: false, code: 'too_few_pairs', pairs: 0 }),
      profileDue: () => true,
      learnProfile: async ({ register }) => {
        learned.push(register);
        return { ...stored, register };
      },
      ...overrides,
    });
    const job = (deps) => writingPairs.writingPairsJobDescriptor({
      runIfHome: (name, fn) => fn(),
      deps: jobDeps(deps),
      log: { log: (line) => logged.push(line), error: () => {} },
    });

    const result = await job({ profileDue: ({ register }) => register === 'document' }).run();
    assert.deepEqual(learned, ['document'], 'a fresh message profile is not re-learned');
    assert.deepEqual(result.profiles, [{ register: 'document', gate: 'pass', statements: 1, stored: true }]);
    assert.ok(logged.some((line) => line.includes('Writing profile learned: document')), logged.join('\n'));
    assert.deepEqual(Object.keys(result).sort(), ['message', 'profiles', 'scorers', 'surfaces'], 'one result per pair surface, plus the scorer, profile and message steps');

    // `too_few_pairs` is quiet, another code is reported, and a throw is a gap -- never a job failure.
    const thin = await job({
      learnProfile: async ({ register }) => (register === 'message' ? { ok: false, code: 'too_few_pairs' } : { ok: false, code: 'llm_error' }),
    }).run();
    assert.deepEqual(thin.profiles, [{ register: 'document', skipped: 'llm_error' }]);

    const broken = await job({ learnProfile: async () => { throw new Error('profile transport down'); } }).run();
    assert.deepEqual(broken.profiles, [
      { register: 'message', error: 'profile transport down' },
      { register: 'document', error: 'profile transport down' },
    ]);
    assert.ok(broken.surfaces.chat && broken.surfaces.document, 'the pair build still reports its own result per surface');

    // refreshProfiles is the exported step the descriptor calls: nothing due is nothing claimed.
    const out = await writingPairs.refreshProfiles({
      learn: async ({ register }) => { learned.push(register); return { ok: false, code: 'no_statements' }; },
      due: () => true,
      log: { log: () => {}, error: () => {} },
    });
    assert.deepEqual(out, [
      { register: 'message', skipped: 'no_statements' },
      { register: 'document', skipped: 'no_statements' },
    ]);
    assert.deepEqual(await writingPairs.refreshProfiles({ learn: async () => { throw new Error('must not run'); }, due: () => false, log: {} }), []);
  });
});
// ---------------------------------------------------------------------------------------------
// -- the check returns rewrite material.
// The measured failure: the check returned band+coverage only, so an agent that never called the
// pack saw no owner pair at all. A failing check now hands back the owner's OWN pairs, ranked per
// target paragraph. Every text here is synthetic; the two "poisoned" pairs only prove the store's own
// hygiene filter holds (neither may ever reach a rewrite block).
// ---------------------------------------------------------------------------------------------

describe('check returns rewrite material', () => {
  const { containsPii } = require('../lib/exemplar-text');
  const voiceBand = require('../memory/voice-band');
  const schemas = require('../lib/mcp-writing-schemas');

  let dir = null;
  let db = null;

  const PAIR_COUNT = 22;
  const NOW_MS = Date.parse('2026-11-10T12:00:00.000Z');
  const WORDS = /[\p{L}][\p{L}\p{N}'’-]*/gu;
  const wordsOf = (text) => text.match(WORDS) || [];
  // Three owner exemplars in the owner's own warm register: a COLD draft falls below their band
  // (`band_warm_low`), which is what makes a check fail with no scorer row at all.
  const WARM_EXEMPLAR = (i) => `Thank you everyone for the calm week ${i}: I am grateful for the way this `
    + 'team keeps the plan moving, and I appreciate every late note that made the rollout land. Proud '
    + `of this group, and glad to be on this side of it with you all, number ${i}.`;
  const COLD_DRAFT = [
    'The agenda for the planning workshop covers the planning session and the release walkthrough for each team.',
    'The garden notes list the open questions and the owners for every item on the rollout checklist.',
    'A short migration note: the cutover moved and the runbook follows it.',
    'The handout carries the timeline, the named owners and the dates for the two remaining checkpoints.',
  ].join('\n\n');
  const WARM_DRAFT = [
    'Thank you everyone for the week: I am grateful for the calm way this team kept the plan moving.',
    'I appreciate every late note that made the rollout land, and I am proud of the way you all helped.',
    'Thank you for the two checkpoints you carried, and for the generous way you made the handoff easy.',
    'Glad to be on this side of it with you all, and grateful for the best kind of ordinary week.',
  ].join('\n\n');

  const insertRow = (row) => db.prepare(
    `INSERT INTO memories
       (id, source, source_id, source_channel, memory_type, direction, content, metadata, timestamp, occurred_at_ms)
     VALUES (?, ?, ?, NULL, ?, 'outbound', ?, ?, ?, ?)`,
  ).run(row.id, row.source, `${row.id}-src`, row.memory_type, row.content, row.metadata ?? null,
    row.timestamp, Date.parse(row.timestamp) || null);

  const insertExemplar = (i) => insertRow({
    id: `ex-${i}`, source: packModule.VOICE_SOURCE, memory_type: packModule.EXEMPLAR_TYPE,
    content: WARM_EXEMPLAR(i), timestamp: `2026-11-0${i}T09:00:00.000Z`,
    metadata: JSON.stringify({
      origin: 'accepted_final', genre: 'thanks', surface: 'slack_thread', venue: null, revoked_at: null,
    }),
  });

  const insertPair = (i, original, neutral, origin = 'synthetic') => insertRow({
    id: `pair-${i}`, source: packModule.VOICE_SOURCE, memory_type: packModule.PAIR_TYPE,
    content: original, timestamp: new Date(NOW_MS - i * 60_000).toISOString(),
    metadata: JSON.stringify({
      register: 'message', split: 'train', neutral, origin, fp_rank: i, revoked_at: null,
      built_with: { model: null, prompt_sha: writingPairs.promptSha() },
    }),
  });

  /** One fixture brain: the exemplars the band comes off, plus PAIR_COUNT live train pairs. */
  function freshFixture(name) {
    voiceBand._resetOwnerBandCacheForTests(); // the band cache is per (family, register) for an hour
    db = cloneDb(dir, { name, brainModule: brain });
    for (let i = 1; i <= 3; i += 1) insertExemplar(i);
    for (let i = 1; i <= PAIR_COUNT; i += 1) {
      insertPair(i, `Rollout note ${i}: I kept every number and tightened the wording.`,
        `Neutral rollout note ${i}: every number is kept and the wording is tighter.`);
    }
    return db;
  }

  const checkArgs = (extra = {}) => ({
    draft: COLD_DRAFT, genre: 'thanks', surface: 'slack_thread', venue: 'private', ...extra,
  });

  before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-rewrite-material-')); });
  after(() => {
    try { brain.closeDb(true); } catch { /* expected: a fixture handle that was already released */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a failing check hands back owner pairs for its target paragraphs', async () => {
    freshFixture('fail.db');
    // Two poisoned pairs: an address in one, quoted/forwarded material in the other. The store's
    // hygiene filter is what keeps them out of the rewrite block ("already hygiene-filtered").
    insertPair(90, 'Forwarded material: write to owner@example.com about the rollout plan for the team.',
      'Neutral forwarded note: contact the owner about the rollout plan for the team.');
    insertPair(91, 'Rollout note: my reply follows.\n\n> On Monday, someone wrote:\n> the rollout moved.',
      'Neutral rollout note: the reply follows and the rollout moved.');
    assert.equal(containsPii('write to owner@example.com about the rollout'), true, 'precondition: PII is detectable');
    assert.notEqual(cleanExemplarText('a note\n> quoted line'), 'a note\n> quoted line'.trim(),
      'precondition: quoted material is detectable');

    const checked = await packModule.runWritingCheck(checkArgs());
    assert.equal(checked.ok, false, 'precondition: the fixture draft fails the check');
    assert.ok(checked.violations.some((violation) => violation.code === 'band_warm_low'),
      'precondition: it fails on a band violation, which is what names paragraphs to rewrite');

    assert.ok(checked.rewrite, 'a failing check carries rewrite material');
    assert.equal(checked.rewrite.instruction, packModule.PAIRS_INSTRUCTION, 'the pack\'s own instruction');
    const paragraphs = checked.rewrite.paragraphs;
    assert.ok(Array.isArray(paragraphs) && paragraphs.length > 0 && paragraphs.length <= 5, '1..5 paragraphs');
    assert.deepEqual(paragraphs.map((paragraph) => paragraph.index), [0, 1, 3],
      'the three longest paragraphs in document order, the shortest left out');
    assert.equal(paragraphs[0].text, COLD_DRAFT.split(/\n[ \t]*\n/)[0].trim());

    const served = new Set();
    for (const paragraph of paragraphs) {
      assert.ok(paragraph.pairs.length > 0 && paragraph.pairs.length <= 3, 'at most 3 pairs each');
      for (const pair of paragraph.pairs) {
        assert.equal(containsPii(pair.neutral) || containsPii(pair.original), false, 'no PII');
        assert.equal(cleanExemplarText(pair.original), pair.original.trim(), 'no quoted/forwarded text');
        assert.equal(served.has(pair.original), false, 'no pair is repeated across paragraphs');
        served.add(pair.original);
      }
    }
    assert.ok(served.size >= 3, 'the fixture store has more than one pair to rank');
    const live = new Set(writingPairs.selectPairs({ register: 'message', surface: 'slack_thread', brainDb: db })
      .map((pair) => pair.original));
    for (const original of served) {
      assert.ok(live.has(original), `"${original.slice(0, 40)}" is a live owner pair`);
      assert.equal(/>/.test(original) || /forwarded material/i.test(original), false,
        'no quoted or forwarded material reaches the rewrite block');
    }
  });

  test('a passing check carries no rewrite key at all', async () => {
    freshFixture('pass.db');
    const checked = await packModule.runWritingCheck(checkArgs({ draft: WARM_DRAFT }));
    assert.equal(checked.ok, true, 'precondition: the warm draft passes');
    assert.deepEqual(checked.violations, []);
    assert.equal(Object.prototype.hasOwnProperty.call(checked, 'rewrite'), false, 'no rewrite key');
    assert.ok(checked.band, 'the band still rides back with the verdict');
  });

  test('low paragraphs are ranked and capped, never repeated; the fallbacks are null', async () => {
    freshFixture('targets.db');
    const embed = async (texts) => ({ model: null, vectors: texts.map((text) => [
      /rollout/i.test(text) ? 1 : 0, /changelog/i.test(text) ? 1 : 0, /recipe/i.test(text) ? 1 : 0,
    ]) });
    // The pair pool is injected by the caller (the dependency cycle writing-pairs -> writing-scorer
    // forbids the scorer reading the store itself), so that is how a direct caller reads it too.
    const pool = () => writingPairs.selectPackPairs(db, 'message', 'slack_thread').pairs;
    const run = (args) => writingScorer.rewriteMaterial({
      register: 'message', surface: 'slack_thread', embed, pairs: pool(),
      instruction: packModule.PAIRS_INSTRUCTION, ...args,
    });

    const explicit = await run({ text: COLD_DRAFT, lowParagraphs: [3, 1], violations: [], k: 2 });
    assert.deepEqual(explicit.paragraphs.map((paragraph) => paragraph.index), [1, 3], 'document order');
    assert.ok(explicit.paragraphs.every((paragraph) => paragraph.pairs.length === 2), 'k is honoured');
    const first = explicit.paragraphs[0].pairs[0].original;
    assert.equal(explicit.paragraphs[1].pairs.some((pair) => pair.original === first), false,
      'a pair is never served twice');

    // The ranking really is the embedder's cosine similarity: the paragraph's own vocabulary picks the
    // pair that carries it. The two markers are 'edit' origin rows, the store's own first tier, so
    // they are inside the 16-pair pack (a synthetic pair with fp_rank 80 would be cut).
    insertPair(80, 'Changelog note: the changelog lists every fix the team shipped this release.',
      'Neutral changelog note: the changelog lists every fix the team shipped.', 'edit');
    insertPair(81, 'Recipe note: the recipe card kept every step and tightened the wording.',
      'Neutral recipe note: the recipe card kept every step and the wording is tighter.', 'edit');
    const best = async (text) => (await run({ text, lowParagraphs: [0], k: 1 })).paragraphs[0].pairs[0].original;
    assert.equal(await best('Changelog note: the changelog lists every fix the team shipped this release.'),
      'Changelog note: the changelog lists every fix the team shipped this release.');
    assert.equal(await best('Recipe note: the recipe card kept every step and tightened the wording.'),
      'Recipe note: the recipe card kept every step and tightened the wording.');

    // No low paragraphs: a band/fact violation names the three longest, any other code names nothing.
    assert.deepEqual(
      (await run({ text: COLD_DRAFT, violations: [{ code: 'over_fact_budget', span: '', detail: 'x' }] }))
        .paragraphs.map((paragraph) => paragraph.index),
      [0, 1, 3],
    );
    assert.equal(await run({ text: COLD_DRAFT, violations: [{ code: 'ai_ism', span: 'leverage', detail: 'x' }] }), null);

    // No embedder: token overlap ranks instead, and it still answers.
    const fallback = await run({
      text: 'Rollout note 3: I kept every number and tightened the wording.', lowParagraphs: [0], k: 1,
      embed: async () => { throw new Error('embedder down'); },
    });
    assert.equal(fallback.paragraphs[0].pairs[0].original,
      'Rollout note 3: I kept every number and tightened the wording.');

    // Never a throw: no pairs, no paragraphs, an unknown register, no target paragraphs.
    assert.equal(await run({ text: COLD_DRAFT, pairs: [] }), null);
    assert.equal(await run({ text: COLD_DRAFT, register: 'nope' }), null);
    assert.equal(await run({ text: '  \n\n ', lowParagraphs: [0] }), null);
    assert.equal(await run({ text: COLD_DRAFT, lowParagraphs: [] }), null);
  });

  test('the tool schema describes the learned bar, not "4 anchors"', () => {
    assert.equal(/4 anchors|default 6/.test(JSON.stringify(schemas)), false, 'the retired constant is gone');
    const venues = schemas.WRITING_TOOLS
      .flatMap((tool) => Object.values(tool.inputSchema.properties))
      .filter((property) => Array.isArray(property.enum) && property.enum.includes('public'));
    assert.ok(venues.length >= 2, 'precondition: both writing tools take a venue');
    for (const property of venues) {
      assert.match(property.description, /forbid/, 'the venue selects the privacy forbid list');
      assert.match(property.description, /learned from the owner/, 'the anchor bar is learned, not fixed');
    }

    const check = schemas.WRITING_TOOLS.find((tool) => tool.name === 'memda_writing_check');
    assert.match(check.description, /rewrite the listed paragraphs using their pairs/);
    const rewrite = schemas.VOICE_CHECK_OUTPUT_SCHEMA.properties.rewrite;
    assert.ok(rewrite, 'the check output schema carries `rewrite`');
    assert.deepEqual(rewrite.anyOf.map((entry) => entry.type), ['object', 'null']);
    assert.deepEqual(rewrite.anyOf[0].required, ['instruction', 'paragraphs']);
    assert.equal(schemas.VOICE_CHECK_OUTPUT_SCHEMA.required.includes('rewrite'), false,
      'a passing check simply omits it');
  });
});
