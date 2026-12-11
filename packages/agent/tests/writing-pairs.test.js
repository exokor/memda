'use strict';

// The neutral->original pair store.
//
// Unit tier: the brain is the shared fixture (tests/helpers/temp-brain-db.js `cloneDb`, whose handle
// is used directly -- the same pattern tests/writing-eval.test.js uses) and BOTH impure seams are
// stubs: `complete` (the LLM) and `embed` (the embedder). No network, no real client, no live brain,
// no CLI run against a real store.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
// The CTM side of the scan is a two-column slice of its own store: an in-memory table with
// the real v2 shape (the same fixture shape tests-integration/owner-voice.test.js uses), never a
// live CTM database.
const BetterSqlite3 = require('better-sqlite3');

const writingPairs = require('../memory/writing-pairs');
const writingScorer = require('../memory/writing-scorer');
const acceptedFinals = require('../memory/accepted-finals');
const { cloneDb } = require('./helpers/temp-brain-db');

const {
  NEUTRALIZE_PROMPT, PAIR_TARGET, HELDOUT_SHARE, BATCH, PACK_K, PAIR_SURFACES,
  promptSha, writingPairsEnabled, splitOf, digitKey, parseStringArray,
  farthestPointOrder, candidateUnits, countLivePairs, planBuild, buildTargetFor, buildPairs, selectPairs,
  recordEditPair, EDIT_PAIR_MAX_CHARS,
} = writingPairs;

const AGENT_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'agent.js'), 'utf8');

let dir;
let db;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'writing-pairs-'));
});

after(() => {
  try { if (db) db.close(); } catch { /* expected: a fixture handle that was already released */ }
  fs.rmSync(dir, { recursive: true, force: true });
});

// ------------------------------------------------------------------------------------------------
// helpers

/**
 * One fresh fixture brain per test. `cloneDb` returns the connection handle (and re-points the brain
 * singleton at it), so this file never needs the brain module itself.
 */
function freshBrain(name) {
  db = cloneDb(dir, { name });
  return db;
}

/** Raw insert through the fixture handle -- the same row shape the pack's own tests seed. */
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

/** The generated sentence for fixture row `i` -- 20 prose words, one sentence, unique per i. */
function ownerSentence(i) {
  return `Item ${i} needs one clear owner, a short written plan, and a weekly check-in so the team can move forward together.`;
}

/** The same sentence family, tagged with a cluster letter for the embedding stub. */
function clusterSentence(group, i) {
  return `Group ${group} item ${i} needs one clear owner, a short written plan, and a weekly check-in so the team can move forward together.`;
}

function insertRow(row) {
  const timestamp = row.timestamp || new Date(Date.now() - (row.ageMs || 0)).toISOString();
  insertMemoryRow({
    id: `${row.source_id}:id`,
    source: row.source || 'slack',
    memory_type: row.memory_type || 'message_sent',
    content: row.content,
    timestamp,
    source_id: row.source_id,
    source_channel: row.source_channel || null,
    metadata: row.metadata === undefined ? null : JSON.stringify(row.metadata),
  });
}

function insertOwnerSentences({ count, name, cluster = null }) {
  for (let i = 1; i <= count; i += 1) {
    insertRow({
      content: cluster ? clusterSentence(cluster, i) : ownerSentence(i),
      source_id: `${name}:${i}`,
      ageMs: count - i, // newest first is i = count
    });
  }
}

/** Pull the numbered inputs back out of the prompt the seam receives. */
function extractInputs(messages) {
  const content = String(messages[0].content);
  const marker = `${NEUTRALIZE_PROMPT}\n\n`;
  assert.ok(content.startsWith(marker), 'the prompt is the fixed instruction plus the numbered sentences');
  return content.slice(marker.length).split('\n').map((line) => line.replace(/^\d+\.\s*/, ''));
}

/**
 * A stub `complete`: answers with a deterministic word-reversed "paraphrase" (digit runs intact), and
 * on the FIRST input of the FIRST call shifts a digit when asked, which is exactly the fact-mismatch
 * case the check has to reject.
 */
function makeCompleteStub({ changeFirstDigit = false, reply = null } = {}) {
  const calls = [];
  const seam = async (messages, options = {}) => {
    const inputs = extractInputs(messages);
    calls.push({ count: inputs.length, maxTokens: options.maxTokens });
    if (reply) return reply(inputs, calls.length);
    return JSON.stringify(inputs.map((text, index) => {
      let neutral = text.split(/\s+/).reverse().join(' ');
      if (changeFirstDigit && calls.length === 1 && index === 0) {
        const digit = neutral.match(/\d+/);
        if (digit) neutral = neutral.replace(digit[0], String(Number(digit[0]) + 1));
      }
      return neutral;
    }));
  };
  seam.calls = calls;
  return seam;
}

/** Three tight clusters, far apart, so farthest-point must take one point from each first. */
const CLUSTER_CENTERS = { A: [1, 0], B: [0, 1], C: [-1, -1] };
async function clusterEmbed(texts) {
  return texts.map((text) => {
    const group = /Group ([ABC])/.exec(text);
    const number = Number((text.match(/\d+/) || ['0'])[0]);
    if (group) {
      const center = CLUSTER_CENTERS[group[1]];
      return [center[0] + number * 0.001, center[1] - number * 0.001];
    }
    // Any other fixture text gets a fixed pseudo-vector: enough for the farthest-point path, no
    // cluster structure assumed (the cluster assertions live in the farthest-point sampling test only).
    const hex = crypto.createHash('sha256').update(text, 'utf8').digest('hex');
    return [parseInt(hex.slice(0, 4), 16) / 65535, parseInt(hex.slice(4, 8), 16) / 65535];
  });
}

function groupOf(text) {
  return /Group ([ABC])/.exec(text)[1];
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

/** The split rule, re-derived here from the specification (not from the module). */
function specHeldout(text) {
  return parseInt(crypto.createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 8), 16) % 4 === 0;
}

// ------------------------------------------------------------------------------------------------
// constants and the pure helpers

describe('writing-pairs constants and pure helpers', () => {
  test('the neutralizing instruction is fixed text and promptSha is its first 16 hex', () => {
    assert.equal(
      NEUTRALIZE_PROMPT,
      'Rewrite each numbered sentence in a neutral, standard professional register. '
      + 'Keep the meaning and every fact identical; change only wording, word order and sentence structure as a '
      + 'typical writer would. Return ONLY a JSON array of strings, same order, same count.',
    );
    const expected = crypto.createHash('sha256').update(NEUTRALIZE_PROMPT, 'utf8').digest('hex').slice(0, 16);
    assert.equal(promptSha(), expected);
    assert.match(promptSha(), /^[0-9a-f]{16}$/);
    assert.equal(PAIR_TARGET, 200);
    assert.equal(HELDOUT_SHARE, 0.25);
    assert.equal(BATCH, 50);
    assert.equal(PACK_K, 16);
  });

  test('splitOf is the deterministic ~25% held-out rule; digitKey is the sorted digit sequence', () => {
    let heldout = 0;
    for (let i = 0; i < 400; i += 1) if (splitOf(`sentence ${i} about the rollout`) === 'heldout') heldout += 1;
    assert.ok(heldout > 400 * 0.15 && heldout < 400 * 0.35, `heldout share out of band: ${heldout}/400`);
    assert.equal(splitOf('a fixed sentence'), splitOf('a fixed sentence'));
    assert.equal(digitKey('we shipped 3 of 12 items'), digitKey('12 items were shipped, 3 of them'));
    assert.notEqual(digitKey('we shipped 3 of 12 items'), digitKey('we shipped 4 of 12 items'));
  });

  test('a fenced or prose-wrapped JSON array is parsed, anything else is refused', () => {
    assert.deepEqual(parseStringArray('["a","b"]'), ['a', 'b']);
    assert.deepEqual(parseStringArray('```json\n["a","b"]\n```'), ['a', 'b']);
    assert.equal(parseStringArray('sorry, I cannot'), null);
    assert.equal(parseStringArray('["a", 2]'), null);
    assert.equal(parseStringArray(''), null);
  });

  test('writingPairsEnabled reads MEMDA_WRITING_PAIRS through the shared parser, default ON', () => {
    const before = process.env.MEMDA_WRITING_PAIRS;
    try {
      delete process.env.MEMDA_WRITING_PAIRS;
      assert.equal(writingPairsEnabled(), true, 'unset means ON');
      process.env.MEMDA_WRITING_PAIRS = '0';
      assert.equal(writingPairsEnabled(), false);
      process.env.MEMDA_WRITING_PAIRS = '1';
      assert.equal(writingPairsEnabled(), true);
    } finally {
      if (before === undefined) delete process.env.MEMDA_WRITING_PAIRS;
      else process.env.MEMDA_WRITING_PAIRS = before;
    }
  });

  test('farthest-point starts nearest the centroid and spreads across clusters', () => {
    const vectors = [
      [0, 0], // nearest the centroid of this set
      [10, 0],
      [0, 10],
      [-10, -10],
    ];
    assert.deepEqual(farthestPointOrder(vectors, 3), [0, 3, 1]);
    assert.deepEqual(farthestPointOrder(vectors, vectors.length), [0, 3, 1, 2]);
    assert.deepEqual(farthestPointOrder([], 5), []);
  });

  test('buildTargetFor reads the surface need from the last run, else the default', () => {
    const surface = (evalRecord) => ({ surfaces: { chat: { eval: evalRecord } } });
    // No record, no surface, no eval and a malformed record all give the plain default.
    assert.deepEqual(buildTargetFor('chat', null), { target: PAIR_TARGET, basis: 'default', n_required: null });
    assert.deepEqual(buildTargetFor('chat', {}), { target: 200, basis: 'default', n_required: null });
    assert.deepEqual(buildTargetFor('chat', { surfaces: {} }), { target: 200, basis: 'default', n_required: null });
    assert.deepEqual(buildTargetFor('chat', surface(null)), { target: 200, basis: 'default', n_required: null });
    assert.deepEqual(buildTargetFor('chat', surface({ pairs_vs_neutral: {}, rules_vs_pairs: null })),
      { target: 200, basis: 'default', n_required: null });
    assert.deepEqual(buildTargetFor('chat', surface({ pairs_vs_neutral: { n_required: 'nope' } })),
      { target: 200, basis: 'default', n_required: null });
    // The largest finite n_required over both deltas, held-out share included.
    assert.deepEqual(buildTargetFor('chat', surface({ pairs_vs_neutral: { n_required: 341 }, rules_vs_pairs: { n_required: 18 } })),
      { target: 1364, basis: 'eval_need', n_required: 341 });
    // A need that fits inside PAIR_TARGET keeps the default basis.
    assert.deepEqual(buildTargetFor('chat', surface({ pairs_vs_neutral: { n_required: 30 } })),
      { target: 200, basis: 'default', n_required: 30 });
    // ... and it is read from the surface asked for, never another.
    const run = { surfaces: { chat: { eval: { pairs_vs_neutral: { n_required: 400 } } } } };
    assert.deepEqual(buildTargetFor('email', run), { target: 200, basis: 'default', n_required: null });
  });
});

// ------------------------------------------------------------------------------------------------
// The build itself

describe('buildPairs', () => {
  test('300 eligible sentences -> <=200 rows, deterministic ~25% held-out, idempotent rerun', async () => {
    freshBrain('ac2a.db');
    insertOwnerSentences({ count: 300, name: 'ac2a' });
    assert.equal(candidateUnits({ surface: 'chat', brainDb: db }).length, 300, '300 eligible sentences');

    const first = await buildPairs({
      surface: 'chat',
      target: 200,
      complete: makeCompleteStub({ changeFirstDigit: true }),
      embed: clusterEmbed,
      brainDb: db,
    });
    assert.equal(first.register, 'message');
    assert.equal(first.surface, 'chat');
    assert.ok(first.written <= PAIR_TARGET, `wrote ${first.written} rows, expected <= ${PAIR_TARGET}`);
    // top-up: the run keeps walking the order until `written === shortfall`, so the one refused
    // sentence is replaced by the next candidate and the store still reaches the target exactly.
    assert.equal(first.written, 200, 'one chosen sentence is rejected and replaced by the next candidate');
    assert.equal(first.skipped.fact_mismatch, 1, 'the digit-shifted paraphrase is rejected');
    assert.equal(first.skipped.duplicate, 0);
    assert.equal(first.skipped.llm_error, 0);
    assert.equal(first.diversity, 'farthest_point');
    assert.equal(first.gap, null);

    const rows = pairRows();
    assert.equal(rows.length, first.written);
    let heldout = 0;
    for (const row of rows) {
      const meta = metaOf(row);
      assert.equal(meta.register, 'message');
      assert.equal(meta.origin, 'synthetic');
      assert.equal(meta.built_with.prompt_sha, promptSha());
      assert.equal(meta.revoked_at, null);
      assert.notEqual(meta.neutral, row.content, 'a pair whose neutral equals the original is never stored');
      assert.equal(digitKey(meta.neutral), digitKey(row.content), 'every stored pair preserves its digits');
      // The split is re-derived from the specification, not read back from the module.
      assert.equal(meta.split, specHeldout(row.content) ? 'heldout' : 'train');
      if (meta.split === 'heldout') heldout += 1;
    }
    assert.ok(
      heldout > rows.length * 0.15 && heldout < rows.length * 0.35,
      `held-out share out of band: ${heldout}/${rows.length}`,
    );
    assert.equal(new Set(rows.map((row) => metaOf(row).fp_rank)).size, rows.length, 'fp_rank is unique per row');

    // Rerun at the same target: nothing to do, and the shortfall is counted, not guessed.
    const second = await buildPairs({
      surface: 'chat',
      target: 200,
      complete: makeCompleteStub({ changeFirstDigit: true }),
      embed: clusterEmbed,
      brainDb: db,
    });
    assert.equal(second.written, 0, 'a rerun writes nothing');
    assert.equal(countLivePairs(db, 'chat'), 200, 'the shortfall is measured from the live rows');
    assert.equal(pairRows().length, 200, 'no second copy of any pair');

    // Ask for more than the store holds. The 200 stored candidates are dropped BEFORE
    // ordering, so the run walks only the 100 that have no pair yet and tops the store up to the
    // target; it no longer pays a model call for a pair it already holds and counts it a `duplicate`
    // (the run makes progress instead of standing still).
    const third = await buildPairs({
      surface: 'chat',
      target: 250,
      complete: makeCompleteStub({ changeFirstDigit: true }),
      embed: clusterEmbed,
      brainDb: db,
    });
    assert.equal(third.written, 50, 'the run tops the store up to the target');
    assert.equal(third.already_paired, 200, 'every candidate that already carried a row was dropped first');
    assert.equal(third.skipped.duplicate, 0, 'nothing was sent to the model for a pair already stored');
    assert.equal(countLivePairs(db, 'chat'), 250);
    assert.equal(pairRows().length, 250);
  });

  test('a bad reply is retried once, then the whole batch counts as llm_error', async () => {
    freshBrain('llm-error.db');
    insertOwnerSentences({ count: 6, name: 'llmerr' });
    const calls = [];
    const complete = async (messages, options = {}) => {
      calls.push(extractInputs(messages).length);
      assert.equal(options.maxTokens, writingPairs.MAX_REPLY_TOKENS);
      return 'not json at all';
    };
    const result = await buildPairs({ surface: 'chat', target: 3, complete, embed: clusterEmbed, brainDb: db });
    assert.equal(result.written, 0);
    // top-up: each batch is retried once (2 calls) and then counts its 3 sentences as llm_error;
    // the walk then takes the NEXT 3 candidates as a second batch (the 6-candidate order is 2x the
    // shortfall), so it spends the whole order and stops on the batch bound, having written nothing.
    assert.equal(result.skipped.llm_error, 6);
    assert.equal(result.skipped.fact_mismatch, 0);
    assert.equal(result.batches, 2, 'one batch per call pair, up to the batch bound');
    assert.equal(calls.length, 4, 'each batch is retried exactly once');
    // This seam ANSWERS (`'not json at all'`), so the model layer is up and the gap keeps
    // its old batch_cap label; only a seam whose every call THREW becomes `llm_unavailable`.
    assert.equal(result.gap, 'batch_cap', 'a refusing seam stops at the batch bound');
    assert.equal(pairRows().length, 0, 'nothing is written from a reply nothing was parsed out of');
  });

  test('built_with.model records the seam\'s resolved model, and null when the seam cannot say', async () => {
    freshBrain('model.db');
    insertOwnerSentences({ count: 4, name: 'model' });
    const complete = makeCompleteStub();
    complete.model = 'registry-row:test-model';
    const result = await buildPairs({ surface: 'chat', target: 2, complete, embed: clusterEmbed, brainDb: db });
    assert.equal(result.written, 2);
    assert.ok(pairRows().every((row) => metaOf(row).built_with.model === 'registry-row:test-model'));

    freshBrain('model-null.db');
    insertOwnerSentences({ count: 2, name: 'modelnull' });
    await buildPairs({ surface: 'chat', target: 2, complete: makeCompleteStub(), embed: clusterEmbed, brainDb: db });
    assert.ok(pairRows().every((row) => metaOf(row).built_with.model === null));
  });

  test('the batch size is BATCH sentences per LLM call', async () => {
    freshBrain('batching.db');
    insertOwnerSentences({ count: 120, name: 'batch' });
    const complete = makeCompleteStub();
    const result = await buildPairs({ surface: 'chat', target: 120, complete, embed: clusterEmbed, brainDb: db });
    assert.equal(result.written, 120);
    assert.deepEqual(complete.calls.map((call) => call.count), [50, 50, 20]);
    assert.ok(complete.calls.every((call) => call.maxTokens === writingPairs.MAX_REPLY_TOKENS));
  });
});

// ------------------------------------------------------------------------------------------------
// The production seam passes the brain MODULE, and a build that wrote nothing because every
// batch failed is a job failure.
describe('the seam, the llm_unavailable gap and the weekly job failure', () => {
  const modelRoles = require('../llm/model-roles');
  const jobWith = (build, logged) => writingPairs.writingPairsJobDescriptor({
    runIfHome: (name, fn) => fn(),
    deps: {
      writingPairsEnabled: () => true, buildPairs: build,
      trainScorer: async () => ({ ok: false, code: 'too_few_pairs' }), profileDue: () => false,
    },
    log: { log: (line) => logged.push(line), error: () => {} },
  });

  test('the production defaultComplete passes the brain module, not the raw handle', async () => {
    freshBrain('seam-brain.db');
    insertOwnerSentences({ count: 4, name: 'seambrain' });
    const seen = [];
    const orig = modelRoles.completeForRole;
    modelRoles.completeForRole = async (opts) => { seen.push(opts.brain); return { content: JSON.stringify(['ok']), model: 'seam-model' }; };
    try {
      // No `complete` argument: buildPairs wires its own defaultComplete({ brainDb: db }).
      await buildPairs({ surface: 'chat', target: 2, embed: clusterEmbed, brainDb: db });
    } finally { modelRoles.completeForRole = orig; }
    assert.ok(seen.length > 0, 'the seam reached completeForRole');
    assert.ok(seen.every((b) => typeof b?.getModelDefault === 'function'), 'every call passed the brain MODULE');
    assert.ok(seen.every((b) => typeof b?.prepare !== 'function'), 'never the raw sqlite handle');
  });

  test('an always-throwing seam returns written 0 / gap llm_unavailable', async () => {
    freshBrain('always-throw.db');
    insertOwnerSentences({ count: 6, name: 'alwaysthrow' });
    const complete = async () => { throw new Error('ROLE_BRAIN_INVALID: model unavailable'); };
    const result = await buildPairs({ surface: 'chat', target: 3, complete, embed: clusterEmbed, brainDb: db });
    assert.equal(result.written, 0);
    assert.equal(result.gap, 'llm_unavailable');
    assert.ok(result.skipped.llm_error > 0, 'the refused calls are counted as llm_error');
    assert.equal(pairRows().length, 0, 'nothing is written');
  });

  test('a partial failure (first batch fails, the next succeeds) writes pairs and no gap', async () => {
    freshBrain('partial.db');
    insertOwnerSentences({ count: 6, name: 'partial' });
    let call = 0;
    const complete = async (messages) => {
      call += 1;
      if (call <= 2) throw new Error('transient'); // the first batch's two attempts
      return JSON.stringify(extractInputs(messages).map((text) => text.split(/\s+/).reverse().join(' ')));
    };
    const result = await buildPairs({ surface: 'chat', target: 3, complete, embed: clusterEmbed, brainDb: db });
    assert.ok(result.written > 0, `a partial failure still writes (wrote ${result.written})`);
    assert.notEqual(result.gap, 'llm_unavailable', 'a build that wrote pairs is never llm_unavailable');
    assert.equal(pairRows().length, result.written);
  });

  test('the weekly job throws on a total failure and logs one line per surface', async () => {
    const logged = [];
    const job = jobWith(async ({ surface }) => ({
      written: 0, skipped: { fact_mismatch: 0, duplicate: 0, llm_error: 50 }, surface,
      register: surface === 'document' ? 'document' : 'message', diversity: null,
      gap: surface === 'chat' ? 'llm_unavailable' : 'no_candidates',
    }), logged);
    await assert.rejects(job.run(), /writing-pairs-build: model unavailable for chat/);
    const buildLines = logged.filter((line) => line.startsWith('[memda] Writing pairs build:'));
    assert.equal(buildLines.length, PAIR_SURFACES.length, 'one result line per surface, written=0 included');
    assert.match(buildLines.find((line) => line.includes(' chat ')), /written=0 llm_error=50 gap=llm_unavailable/);
    assert.match(buildLines.find((line) => line.includes(' email ')), /written=0 llm_error=50 gap=no_candidates/);
    assert.equal(logged.some((line) => line.includes('Writing profile')), false, 'the throw precedes scorers/profiles');
  });

  test('a clean run logs every surface and does not throw', async () => {
    const logged = [];
    const job = jobWith(async ({ surface }) => ({ written: 1, skipped: { fact_mismatch: 0, duplicate: 0, llm_error: 0 }, surface, register: 'message', diversity: null, gap: null }), logged);
    const result = await job.run();
    assert.equal(typeof result.surfaces, 'object');
    const buildLines = logged.filter((line) => line.startsWith('[memda] Writing pairs build:'));
    assert.equal(buildLines.length, PAIR_SURFACES.length);
    assert.ok(buildLines.every((line) => /gap=none/.test(line)));
  });
});

// ------------------------------------------------------------------------------------------------
// Only owner-authored text is voice evidence

describe('candidate authorship', () => {
  test('AI-assisted, received, self-DM and owner-instruction rows never become pairs', async () => {
    freshBrain('auth.db');
    const ownerUserId = process.env.SLACK_OWNER_USER_ID;
    try {
      process.env.SLACK_OWNER_USER_ID = 'U0OWNER';
      db.prepare('INSERT OR REPLACE INTO slack_conversation_aliases (user_id, channel_id) VALUES (?, ?)')
        .run('U0OWNER', 'DSELFDM');

      insertRow({ content: ownerSentence(1), source_id: 'auth:owner', timestamp: '2026-01-01T00:00:04Z' });
      insertRow({
        content: ownerSentence(2),
        source_id: 'auth:ai-assisted',
        timestamp: '2026-01-01T00:00:03Z',
        metadata: { ai_assisted: true },
      });
      insertRow({
        content: ownerSentence(3),
        source_id: 'auth:received',
        memory_type: 'message_received',
        timestamp: '2026-01-01T00:00:02Z',
      });
      insertRow({
        content: ownerSentence(4),
        source_id: 'auth:self-dm',
        source_channel: 'DSELFDM',
        timestamp: '2026-01-01T00:00:01Z',
      });
      insertRow({
        content: ownerSentence(5),
        source: 'memda-chat',
        source_id: 'auth:instruction',
        timestamp: '2026-01-01T00:00:00Z',
      });

      const units = candidateUnits({ surface: 'chat', brainDb: db });
      assert.deepEqual(units.map((unit) => unit.text), [ownerSentence(1)], 'only the owner-authored prose survives');

      const result = await buildPairs({
        surface: 'chat',
        target: 10,
        complete: makeCompleteStub(),
        embed: clusterEmbed,
        brainDb: db,
      });
      assert.equal(result.written, 1);
      assert.deepEqual(pairRows().map((row) => row.content), [ownerSentence(1)]);
    } finally {
      if (ownerUserId === undefined) delete process.env.SLACK_OWNER_USER_ID;
      else process.env.SLACK_OWNER_USER_ID = ownerUserId;
    }
  });

  test('text below the exemplar floor and URL-only lines are not candidates', () => {
    freshBrain('floor.db');
    insertRow({ content: 'too short to be voice.', source_id: 'floor:short' });
    insertRow({ content: 'https://example.com/one https://example.com/two https://example.com/three', source_id: 'floor:url' });
    assert.deepEqual(candidateUnits({ surface: 'chat', brainDb: db }), []);
  });
});

// ------------------------------------------------------------------------------------------------
// Farthest-point sampling and the seeded fallback

describe('diversity', () => {
  test('the first 3 chosen candidates come from 3 different clusters', async () => {
    freshBrain('fp.db');
    for (const group of ['A', 'B', 'C']) insertOwnerSentences({ count: 4, name: `fp:${group}`, cluster: group });

    const result = await buildPairs({
      surface: 'chat',
      target: 3,
      complete: makeCompleteStub(),
      embed: clusterEmbed,
      brainDb: db,
    });
    assert.equal(result.written, 3);
    assert.equal(result.diversity, 'farthest_point');
    const groups = pairRows().sort((a, b) => metaOf(a).fp_rank - metaOf(b).fp_rank).map((row) => groupOf(row.content));
    assert.equal(groups.length, 3);
    assert.deepEqual([...groups].sort(), ['A', 'B', 'C'], `the 3 first picks span 3 clusters, got ${groups.join(',')}`);
  });

  test('an embedder that throws falls back to a seeded random sample and the build succeeds', async () => {
    freshBrain('fp-fallback.db');
    for (const group of ['A', 'B', 'C']) insertOwnerSentences({ count: 4, name: `fbf:${group}`, cluster: group });

    const result = await buildPairs({
      surface: 'chat',
      target: 3,
      complete: makeCompleteStub(),
      embed: async () => { throw new Error('embedder down'); },
      brainDb: db,
    });
    assert.equal(result.diversity, 'seeded_random');
    assert.equal(result.written, 3);
    assert.equal(result.gap, null);
    assert.equal(pairRows().length, 3);
  });

  test('an embedder that returns nothing usable (the production degradation) is the same fallback', async () => {
    freshBrain('fp-null.db');
    insertOwnerSentences({ count: 4, name: 'fpnull' });
    const result = await buildPairs({
      surface: 'chat',
      target: 2,
      complete: makeCompleteStub(),
      embed: async () => null,
      brainDb: db,
    });
    assert.equal(result.diversity, 'seeded_random');
    assert.equal(result.written, 2);
  });
});

// ------------------------------------------------------------------------------------------------
// The surface checks: document register, CLI dry-run and the scheduler flag

describe('document register, CLI dry-run and the scheduler flag', () => {
  test('register document writes nothing, reports the gap and never calls the LLM', async () => {
    freshBrain('doc.db');
    insertOwnerSentences({ count: 3, name: 'doc' });
    let calls = 0;
    const complete = async () => { calls += 1; return '[]'; };
    const result = await buildPairs({ surface: 'document', target: 20, complete, embed: clusterEmbed, brainDb: db });
    assert.equal(result.written, 0);
    assert.equal(result.gap, 'no_document_corpus');
    assert.deepEqual(result.skipped, { fact_mismatch: 0, duplicate: 0, llm_error: 0 });
    assert.equal(calls, 0, 'no LLM call for a register with no corpus');
    assert.deepEqual(candidateUnits({ surface: 'document', brainDb: db }), []);
    assert.equal(pairRows().length, 0);
  });

  test('--dry-run reports counts with no LLM call and no write', async () => {
    freshBrain('cli.db');
    insertOwnerSentences({ count: 12, name: 'cli' });
    const { main, parseArgs } = require('../bin/writing-pairs-build');

    const chunks = [];
    const out = { write: (chunk) => { chunks.push(chunk); return true; } };
    const opts = parseArgs(['--surface', 'chat', '--target', '5', '--dry-run', '--json']);
    assert.deepEqual(opts.error, undefined);
    assert.equal(opts.surface, 'chat');
    assert.equal(opts.target, 5);
    assert.equal(opts.dryRun, true);
    assert.equal(parseArgs([]).error, '--surface chat|email|text|document is required');
    assert.equal(parseArgs(['--surface', 'nope']).error, '--surface chat|email|text|document is required');

    await main(['--surface', 'chat', '--target', '5', '--dry-run', '--json'], {
      stdout: out,
      stderr: { write: () => true },
      initBrain: () => db,
      getDb: () => db,
      planBuild,
      // A dry run must not reach the build (and therefore never the LLM).
      buildPairs: () => { throw new Error('dry-run must not build'); },
    });
    const parsed = JSON.parse(chunks.join(''));
    assert.equal(parsed.dry_run, true);
    assert.equal(parsed.surface, 'chat');
    assert.equal(parsed.register, 'message');
    assert.equal(parsed.target, 5);
    assert.equal(parsed.existing, 0);
    assert.equal(parsed.shortfall, 5);
    assert.equal(parsed.candidates, 12);
    assert.equal(pairRows().length, 0, 'a dry run writes nothing');
    assert.equal(process.exitCode, undefined);
  });

  test('a usage error exits 2 and prints the help', async () => {
    const { main } = require('../bin/writing-pairs-build');
    const err = [];
    const previous = process.exitCode;
    try {
      process.exitCode = undefined;
      await main([], { stdout: { write: () => true }, stderr: { write: (chunk) => { err.push(chunk); return true; } } });
      assert.equal(process.exitCode, 2);
      assert.match(err.join(''), /--surface chat\|email\|text\|document is required/);
    } finally {
      process.exitCode = previous;
    }
  });

  test('the scheduler registration is a no-op with MEMDA_WRITING_PAIRS=0', async () => {
    assert.match(AGENT_SOURCE, /require\('\.\/memory\/writing-pairs'\)\.registerWritingPairsJob\(\{ scheduler, runIfHome, deps: \{ scanAcceptedFinals: /,
      'agent.js registers the job through registerWritingPairsJob');
    const block = writingPairs.writingPairsJobDescriptor({ runIfHome: () => 'unused' });
    assert.equal(block.name, 'writing-pairs-build');
    assert.equal(block.placement, 'home');
    assert.equal(block.networkClass, 'llm');
    assert.equal(block.pool, 'llm_background');
    assert.equal(block.lane, 2);
    assert.equal(block.intervalMs, 7 * 24 * 60 * 60 * 1000);
    assert.equal(block.restartCatchupPolicy, 'defer');
    assert.ok(block.startDelayMs >= 10 * 60 * 1000, `startDelayMs ${block.startDelayMs} must be >= 10 minutes`);

    // The flag OFF: the job answers without claiming a home slot and without touching the pair store.
    const homeCalls = [];
    const off = writingPairs.writingPairsJobDescriptor({
      runIfHome: (...args) => { homeCalls.push(args); return 'ran'; },
      deps: { writingPairsEnabled: () => false, buildPairs: () => { throw new Error('must not build'); } },
    });
    assert.deepEqual(await off.run(), { skipped: 'flag_off' });
    assert.equal(homeCalls.length, 0, 'an off flag claims no home slot and does no work');

    // The flag ON: the home callback is the thing that runs the build, one call per PAIR SURFACE in
    // PAIR_SURFACES order, then the scorer and the profile step for each register (both
    // stubbed: the real scorer would reach the embedder and the real profile step would reach the LLM).
    const onCalls = [];
    const scorerCalls = [];
    const profileCalls = [];
    const on = writingPairs.writingPairsJobDescriptor({
      runIfHome: (name, fn) => fn(),
      deps: {
        writingPairsEnabled: () => true,
        buildPairs: async ({ surface }) => { onCalls.push(surface); return { written: 0, skipped: {}, surface, register: surface === 'document' ? 'document' : 'message', diversity: null, gap: null }; },
        trainScorer: async ({ register }) => {
          scorerCalls.push(register);
          return { ok: false, code: 'too_few_pairs', pairs: 3 };
        },
        profileDue: () => true,
        learnProfile: async ({ register }) => {
          profileCalls.push(register);
          return { ok: false, code: 'too_few_pairs' };
        },
      },
      log: { log: () => {}, error: () => {} },
    });
    const onResult = await on.run();
    assert.deepEqual(onCalls, [...PAIR_SURFACES], 'the build awaits the four surfaces in PAIR_SURFACES order');
    assert.deepEqual(PAIR_SURFACES, ['chat', 'email', 'text', 'document']);
    assert.deepEqual(scorerCalls, ['message', 'document'], 'trains one scorer per register');
    assert.deepEqual(profileCalls, ['message', 'document'], 'learns one profile per register');
    assert.deepEqual(Object.keys(onResult).sort(), ['message', 'profiles', 'scorers', 'surfaces']);
    assert.deepEqual(Object.keys(onResult.surfaces).sort(), ['chat', 'document', 'email', 'text']);
    // A `too_few_pairs` scorer is skipped quietly: it never appears in the job's own report.
    assert.deepEqual(onResult.scorers, []);
    // ... and so is a `too_few_pairs` profile step.
    assert.deepEqual(onResult.profiles, []);

    // `writing-pairs-build` is no longer registered here — worker-routed, so it registers (from
    // memory/memory-jobs.js::registerMemoryJobs, spreading the descriptor above in) beside these:
    const registered = [];
    writingPairs.registerWritingPairsJob({ scheduler: { register: (d) => registered.push(d) }, runIfHome: () => null });
    assert.deepEqual(registered.map((d) => d.name),
      ['voice-freshness', 'voice-feedback', 'route-examples', 'router-calibration', 'writing-rules', 'routing-rules']);
  });

  test('the weekly job builds each surface at the target its last eval needs', async () => {
    // The injected read stands in for the `writing-rules:last_run` kv: chat needs 341 held-out items
    // (=> 1364 pairs), email needs 30 (=> inside the 200 default), and text/document have no eval.
    const lastRun = {
      surfaces: {
        chat: { eval: { pairs_vs_neutral: { n_required: 341 }, rules_vs_pairs: { n_required: 18 } } },
        email: { eval: { pairs_vs_neutral: { n_required: 30 } } },
      },
    };
    const calls = [];
    const job = writingPairs.writingPairsJobDescriptor({
      runIfHome: (name, fn) => fn(),
      deps: {
        writingPairsEnabled: () => true,
        readLastRun: () => lastRun,
        buildPairs: async ({ surface, target }) => {
          calls.push({ surface, target });
          return { written: 0, skipped: {}, surface, register: 'message', diversity: null, gap: null };
        },
        trainScorer: async () => ({ ok: false, code: 'too_few_pairs' }),
        profileDue: () => false,
      },
      log: { log: () => {}, error: () => {} },
    });
    const result = await job.run();
    assert.deepEqual(calls, [
      { surface: 'chat', target: 1364 },
      { surface: 'email', target: 200 },
      { surface: 'text', target: 200 },
      { surface: 'document', target: 200 },
    ], 'each surface is built at buildTargetFor(surface, lastRun)');

    // The per-surface result the job returns carries the target and its basis.
    assert.equal(result.surfaces.chat.target, 1364);
    assert.equal(result.surfaces.chat.target_basis, 'eval_need');
    assert.equal(result.surfaces.email.target, 200);
    assert.equal(result.surfaces.email.target_basis, 'default');
    assert.equal(result.surfaces.text.target, 200);
    assert.equal(result.surfaces.text.target_basis, 'default');

    // A read that throws is "no record": the default target, never a failed run.
    const fallbackCalls = [];
    const fallbackJob = writingPairs.writingPairsJobDescriptor({
      runIfHome: (name, fn) => fn(),
      deps: {
        writingPairsEnabled: () => true,
        readLastRun: () => { throw new Error('kv down'); },
        buildPairs: async ({ surface, target }) => {
          fallbackCalls.push(target);
          return { written: 0, skipped: {}, surface, register: 'message', diversity: null, gap: null };
        },
        trainScorer: async () => ({ ok: false, code: 'too_few_pairs' }),
        profileDue: () => false,
      },
      log: { log: () => {}, error: () => {} },
    });
    await fallbackJob.run();
    assert.deepEqual(fallbackCalls, [200, 200, 200, 200], 'a thrown read is the default target');
  });

  test('a target above the available units still ends at the same gap as today', async () => {
    freshBrain('ac4c-gap.db');
    insertOwnerSentences({ count: 4, name: 'gap' });
    const result = await buildPairs({
      surface: 'chat', target: 1364, complete: makeCompleteStub(), embed: clusterEmbed, brainDb: db,
    });
    assert.equal(result.target, 1364, 'the build reports the target it was given');
    assert.equal(result.gap, 'candidates_exhausted', 'the gap is about the units, not the target');
  });
});

// ------------------------------------------------------------------------------------------------
// selectPairs -- the pack's hot path

describe('selectPairs', () => {
  test('16 train rows, edit origins first, then ascending fp_rank, deterministically', () => {
    freshBrain('select.db');
    const prompt_sha = promptSha();
    let sequence = 0;
    const insertPair = (content, metadata) => {
      sequence += 1;
      insertMemoryRow({
        id: `select:${sequence}`,
        source: 'memda-writing',
        memory_type: 'writing_pair',
        content,
        timestamp: metadata.timestamp,
        source_id: `select:${sequence}`,
        metadata: JSON.stringify({ ...metadata, built_with: { model: null, prompt_sha } }),
      });
    };

    // 250 held-out synthetic rows: never served.
    for (let i = 0; i < 250; i += 1) {
      insertPair(`held-out sentence ${i} about the garden rollout`, {
        register: 'message', neutral: `neutral ${i}`, origin: 'synthetic', split: 'heldout', fp_rank: i, revoked_at: null, timestamp: '2026-01-01T00:00:00Z',
      });
    }
    // 745 train synthetic rows in farthest-point order.
    for (let i = 0; i < 745; i += 1) {
      insertPair(`train sentence ${i} about the garden rollout`, {
        register: 'message', neutral: `neutral t${i}`, origin: 'synthetic', split: 'train', fp_rank: i, revoked_at: null, timestamp: '2026-01-01T00:00:00Z',
      });
    }
    // 5 edit/correction rows, timestamped so "newest first" is unambiguous.
    for (let i = 0; i < 5; i += 1) {
      insertPair(`edit sentence ${i} about the garden rollout`, {
        register: 'message', neutral: `neutral e${i}`, origin: i === 4 ? 'correction' : 'edit', split: 'train', fp_rank: 900 + i, revoked_at: null, timestamp: `2026-02-0${i + 1}T00:00:00Z`,
      });
    }
    // A revoked train row and a foreign-register row: neither is live for this register.
    insertPair('revoked sentence about the garden rollout', {
      register: 'message', neutral: 'neutral r', origin: 'synthetic', split: 'train', fp_rank: 4, revoked_at: '2026-01-01T00:00:00Z', timestamp: '2026-01-01T00:00:00Z',
    });
    insertPair('document sentence about the garden rollout', {
      register: 'document', neutral: 'neutral d', origin: 'synthetic', split: 'train', fp_rank: 2, revoked_at: null, timestamp: '2026-01-01T00:00:00Z',
    });

    const pairs = selectPairs({ register: 'message', brainDb: db });

    assert.equal(pairs.length, PACK_K);
    assert.equal(pairs.length, 16);
    assert.deepEqual(
      pairs.slice(0, 5).map((pair) => pair.original),
      ['edit sentence 4 about the garden rollout', 'edit sentence 3 about the garden rollout',
        'edit sentence 2 about the garden rollout', 'edit sentence 1 about the garden rollout',
        'edit sentence 0 about the garden rollout'],
      'edit/correction origins come first, newest first',
    );
    assert.equal(pairs[0].origin, 'correction');
    assert.deepEqual(
      pairs.slice(5).map((pair) => pair.original),
      Array.from({ length: 11 }, (_, i) => `train sentence ${i} about the garden rollout`),
      'synthetic pairs follow in ascending fp_rank',
    );
    for (const pair of pairs) {
      assert.ok(!pair.original.startsWith('held-out'), 'a held-out row is never served');
      assert.ok(!pair.original.startsWith('revoked'), 'a revoked row is never served');
      assert.ok(!pair.original.startsWith('document'), 'another register is never served');
      assert.equal(typeof pair.neutral, 'string');
    }

    assert.deepEqual(selectPairs({ register: 'message', brainDb: db }), pairs, 'selection is deterministic');
    assert.deepEqual(selectPairs({ register: 'message', k: 3, brainDb: db }).map((pair) => pair.original), pairs.slice(0, 3).map((pair) => pair.original));
    assert.equal(selectPairs({ register: 'message', k: 0, brainDb: db }).length, 0);
  });
});

// ------------------------------------------------------------------------------------------------
// planBuild is the CLI's dry-run seam: its test moved to tests/writing-pairs-hygiene.test.js, which
// exists because this file is at the file-size cap.

// ------------------------------------------------------------------------------------------------
// Owner edit pairs -- the corrections and accepted edits.

const NOW_MS = Date.parse('2026-11-14T12:00:00.000Z');
const WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
// A style correction on an invented summary surface: the owner rejects a draft sentence and quotes
// the replacement they would use.
const CORRECTION_TEXT = "It doesn't use my writing style, e.g., I would say 'the summary leads with "
  + "the outcome first' instead.";
const CORRECTION_QUOTE = 'the summary leads with the outcome first';
// The turn the correction is aimed at: a realistic agent draft. The sentence the owner rewrote shares
// {the, summary, leads, with, outcome} with the quote after plural folding (5/10 = 0.5 >= 0.2); the
// other sentences score lower, so the matched "before" side is exactly that sentence.
const SUMMARY_PROMPT = 'draft my executive summary for my manager';
const SUMMARY_SENTENCE = 'The summary leads with the outcome and keeps the detail brief.';
const SUMMARY_DRAFT = 'The adoption curve is steady quarter over quarter. ' + SUMMARY_SENTENCE
  + ' Two reviewers signed off this cycle.';
const PROSE_PROMPT = 'help me write a farewell note for [recipient] in slack';
const CODE_PROMPT = 'write a function that formats the release note string';

/** A deterministic word stream: every word is globally unique, so a shingle can only match where it should. */
function word(i) { return `w${i}alpha`; }

/** The overlap fixture: owner = the draft's first `matches` words + `novel` fresh words. */
function overlapFixture({ from, matches, novel }) {
  const draft = Array.from({ length: matches }, (_, i) => word(from + i)).join(' ');
  const owner = [draft, ...Array.from({ length: novel }, (_, i) => word(from + 5000 + i))].join(' ');
  // (matches - 7) of the owner's (matches + novel - 7) 8-word shingles sit inside the draft.
  return { draft, owner };
}

/** The in-memory CTM store: the v2 columns the scan reads, with explicit item_ids. */
function ctmStore(rows) {
  const ctm = new BetterSqlite3(':memory:');
  ctm.exec(`CREATE TABLE conversation_text_items_v2 (
    item_id INTEGER PRIMARY KEY,
    stable_key TEXT NOT NULL UNIQUE,
    session_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL
  )`);
  const insert = ctm.prepare(
    'INSERT INTO conversation_text_items_v2 (item_id, stable_key, session_id, turn_id, kind, text, created_at_ms)'
    + ' VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  rows.forEach((row, index) => {
    insert.run(
      index + 1, `k${index + 1}`, row.session_id ?? 's1', row.turn_id ?? 't1',
      row.kind, row.text, row.created_at_ms,
    );
  });
  return ctm;
}

/** One owner `message_sent` row, long enough to pass the scan's floor (>= MIN_OWNER_CHARS). */
function insertOwnerSend(content, id = 'wp4a-owner') {
  insertMemoryRow({
    id,
    source: 'slack',
    source_id: `${id}:src`,
    memory_type: 'message_sent',
    content,
    timestamp: new Date(NOW_MS).toISOString(),
  });
}

function scanArgs(ctm, extra = {}) {
  return { brainDb: db, ctmDb: ctm, nowMs: NOW_MS + 2000, windowMs: WINDOW_MS, ...extra };
}

function rowsWithOrigin(origin) {
  return pairRows(`AND json_extract(metadata, '$.origin') = '${origin}'`);
}

function exemplarRows() {
  return db.prepare("SELECT id, content, metadata FROM memories WHERE memory_type = 'writing_exemplar'").all();
}

const TOO_LONG = 'x'.repeat(EDIT_PAIR_MAX_CHARS + 1);

describe('recordEditPair', () => {
  test('one real pair is one writing_pair row through the pair store, idempotent by source_id', async () => {
    freshBrain('edit-pair.db');
    const before = 'We shipped the rollout to every region this week and the numbers look steady.';
    const after = 'We rolled it out everywhere this week; the numbers look steady.';
    const first = await recordEditPair({
      register: 'message', before, after, origin: 'edit', ref: 'ctm:7', brainDb: db,
      timestamp: '2026-03-01T00:00:00.000Z',
    });
    assert.equal(first.ok, true);
    assert.equal(first.duplicate, undefined);
    assert.ok(first.id);

    const rows = pairRows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].content, after, 'content is the owner text (the "after" side)');
    assert.equal(rows[0].timestamp, '2026-03-01T00:00:00.000Z');
    const meta = metaOf(rows[0]);
    assert.equal(meta.register, 'message');
    assert.equal(meta.neutral, before, 'neutral is the draft (the "before" side)');
    assert.equal(meta.origin, 'edit');
    assert.equal(meta.ref, 'ctm:7');
    assert.equal(meta.fp_rank, null);
    assert.equal(meta.revoked_at, null);
    assert.equal(meta.built_with.model, null);
    assert.equal(meta.built_with.prompt_sha, promptSha(), 'the prompt-sha filter keeps a real pair servable');
    assert.equal(meta.split, specHeldout(after) ? 'heldout' : 'train');

    const again = await recordEditPair({ register: 'message', before, after, origin: 'edit', ref: 'ctm:7', brainDb: db });
    assert.equal(again.ok, true);
    assert.equal(again.duplicate, true, 'the deterministic source_id makes a rerun a duplicate');
    assert.equal(again.id, first.id);
    assert.equal(pairRows().length, 1);
  });

  test('an empty, unchanged or over-long side is refused, and a fact change is not', async () => {
    freshBrain('edit-pair-refuse.db');
    const refusals = [
      [{ before: '', after: 'a real sentence here' }, 'empty_side'],
      [{ before: 'a real sentence here', after: '   ' }, 'empty_side'],
      [{ before: 'the same   sentence', after: 'the same sentence' }, 'no_change'],
      [{ before: TOO_LONG, after: 'a real sentence here' }, 'too_long'],
      [{ before: 'a real sentence here', after: TOO_LONG }, 'too_long'],
      [{ before: 'a real sentence here', after: 'another real sentence', origin: 'synthetic' }, 'bad_origin'],
    ];
    for (const [args, code] of refusals) {
      const result = await recordEditPair({ register: 'message', origin: 'edit', brainDb: db, ...args });
      assert.equal(result.ok, false, JSON.stringify(args).slice(0, 60));
      assert.equal(result.code, code, JSON.stringify(args).slice(0, 60));
    }
    assert.equal(pairRows().length, 0, 'a refused pair writes nothing');

    // A user may be correcting a FACT, so unlike a synthetic pair there is no digit check.
    const corrected = await recordEditPair({
      register: 'message', before: 'we shipped 3 of 12 items', after: 'we shipped 4 of 12 items',
      origin: 'correction', ref: 'ctm:9', brainDb: db,
    });
    assert.equal(corrected.ok, true);
    assert.equal(pairRows().length, 1);
  });

  test('a real pair is served before the synthetic ones, newest first', async () => {
    freshBrain('select-edit.db');
    const insertSynthetic = (i) => insertMemoryRow({
      id: `syn:${i}`,
      source: 'memda-writing',
      memory_type: 'writing_pair',
      content: `train sentence ${i} about the garden rollout`,
      timestamp: '2026-01-01T00:00:00Z',
      source_id: `syn:${i}`,
      metadata: JSON.stringify({
        register: 'message',
        neutral: `neutral t${i}`,
        origin: 'synthetic',
        split: 'train',
        fp_rank: i,
        revoked_at: null,
        built_with: { model: null, prompt_sha: promptSha() },
      }),
    });
    for (let i = 0; i < 20; i += 1) insertSynthetic(i);

    // A text the spec's own split rule keeps in the train half, so the pair is actually servable.
    const trainText = (base) => {
      for (let i = 0; ; i += 1) {
        const candidate = `${base} variant ${i}`;
        if (!specHeldout(candidate)) return candidate;
      }
    };
    const editAfter = trainText('I would say the rollout read as steady this week');
    const correctionAfter = trainText(CORRECTION_QUOTE);
    const edits = [
      { after: editAfter, origin: 'edit', timestamp: '2026-03-01T00:00:00.000Z' },
      { after: correctionAfter, origin: 'correction', timestamp: '2026-03-02T00:00:00.000Z' },
    ];
    for (const row of edits) {
      const result = await recordEditPair({
        register: 'message',
        before: 'the neutral draft the agent wrote for this turn',
        after: row.after,
        origin: row.origin,
        ref: 'ctm:1',
        brainDb: db,
        timestamp: row.timestamp,
      });
      assert.equal(result.ok, true);
    }

    const pairs = selectPairs({ register: 'message', brainDb: db });
    assert.equal(pairs.length, PACK_K);
    assert.deepEqual(
      pairs.slice(0, 2).map((pair) => pair.origin),
      ['correction', 'edit'],
      'real pairs come first, newest timestamp first',
    );
    assert.deepEqual(
      pairs.slice(0, 2).map((pair) => pair.original),
      [correctionAfter, editAfter],
    );
    assert.deepEqual(
      pairs.slice(2).map((pair) => pair.original),
      Array.from({ length: PACK_K - 2 }, (_, i) => `train sentence ${i} about the garden rollout`),
      'synthetic pairs follow in ascending fp_rank',
    );
    assert.deepEqual(selectPairs({ register: 'message', brainDb: db }), pairs, 'selection is deterministic');
  });
});

describe('scanAcceptedFinals real pairs', () => {
  test('a partial edit is an edit pair, the exemplar band is unchanged, near-verbatim is neither', async () => {
    // 0.45: the owner rewrote the draft but shares too little to be an exemplar.
    let fixture = overlapFixture({ from: 100, matches: 16, novel: 11 });
    freshBrain('wp4a-edit-045.db');
    insertOwnerSend(fixture.owner);
    let ctm = ctmStore([
      { kind: 'user_prompt', text: PROSE_PROMPT, created_at_ms: NOW_MS },
      { kind: 'assistant_final', text: fixture.draft, created_at_ms: NOW_MS + 1 },
    ]);
    let result = await acceptedFinals.scanAcceptedFinals(scanArgs(ctm));
    assert.equal(
      acceptedFinals.overlapOf(acceptedFinals.shingleSet(fixture.owner), acceptedFinals.shingleSet(fixture.draft)),
      0.45,
      'precondition: the fixture really is a 0.45 edit',
    );
    assert.equal(result.edit_pairs, 1);
    assert.equal(result.matched, 0, 'below the exemplar threshold');
    assert.equal(exemplarRows().length, 0);
    const pair = rowsWithOrigin('edit');
    assert.equal(pair.length, 1);
    assert.equal(pair[0].content, fixture.owner);
    assert.equal(metaOf(pair[0]).neutral, fixture.draft);
    assert.equal(metaOf(pair[0]).register, 'message');

    // 0.7: an exemplar AND the edit pair.
    fixture = overlapFixture({ from: 200, matches: 28, novel: 9 });
    freshBrain('wp4a-edit-070.db');
    insertOwnerSend(fixture.owner);
    ctm = ctmStore([
      { kind: 'user_prompt', text: PROSE_PROMPT, created_at_ms: NOW_MS },
      { kind: 'assistant_final', text: fixture.draft, created_at_ms: NOW_MS + 1 },
    ]);
    result = await acceptedFinals.scanAcceptedFinals(scanArgs(ctm));
    assert.equal(result.edit_pairs, 1);
    assert.equal(result.recorded.length, 1, 'the exemplar rule is unchanged');
    assert.equal(exemplarRows()[0].content, fixture.owner);
    assert.equal(rowsWithOrigin('edit').length, 1);

    // 0.97: the owner sent the draft back, which teaches nothing — the exemplar still lands.
    fixture = overlapFixture({ from: 300, matches: 104, novel: 3 });
    freshBrain('wp4a-edit-097.db');
    insertOwnerSend(fixture.owner);
    ctm = ctmStore([
      { kind: 'user_prompt', text: PROSE_PROMPT, created_at_ms: NOW_MS },
      { kind: 'assistant_final', text: fixture.draft, created_at_ms: NOW_MS + 1 },
    ]);
    result = await acceptedFinals.scanAcceptedFinals(scanArgs(ctm));
    assert.equal(
      acceptedFinals.overlapOf(acceptedFinals.shingleSet(fixture.owner), acceptedFinals.shingleSet(fixture.draft)),
      0.97,
      'precondition: the fixture really is a 0.97 near-verbatim send',
    );
    assert.equal(result.edit_pairs, 0, 'near-verbatim is not a rewrite');
    assert.equal(result.recorded.length, 1);
    assert.equal(rowsWithOrigin('edit').length, 0);
  });

  test('dryRun counts the edit pairs and writes nothing', async () => {
    const fixture = overlapFixture({ from: 400, matches: 28, novel: 9 });
    freshBrain('wp4a-edit-dry.db');
    insertOwnerSend(fixture.owner);
    const ctm = ctmStore([
      { kind: 'user_prompt', text: PROSE_PROMPT, created_at_ms: NOW_MS },
      { kind: 'assistant_final', text: fixture.draft, created_at_ms: NOW_MS + 1 },
    ]);
    const result = await acceptedFinals.scanAcceptedFinals(scanArgs(ctm, { dryRun: true }));
    assert.equal(result.edit_pairs, 1);
    assert.equal(result.matched, 1);
    assert.deepEqual(result.recorded, []);
    assert.equal(pairRows().length, 0, 'a dry run writes nothing');
    assert.equal(exemplarRows().length, 0);
  });

  test('the measured correction becomes one correction pair, and a rerun is a duplicate', async () => {
    freshBrain('wp4a-correction.db');
    const ctm = ctmStore([
      { kind: 'user_prompt', text: SUMMARY_PROMPT, created_at_ms: NOW_MS },
      { kind: 'assistant_final', text: SUMMARY_DRAFT, created_at_ms: NOW_MS + 1 },
      { kind: 'user_prompt', text: CORRECTION_TEXT, created_at_ms: NOW_MS + 1000 },
    ]);
    const first = await acceptedFinals.scanAcceptedFinals(scanArgs(ctm));
    assert.equal(first.correction_pairs, 1);
    const rows = rowsWithOrigin('correction');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].content, CORRECTION_QUOTE, 'the quoted rewrite is the "after" side');
    const meta = metaOf(rows[0]);
    assert.equal(meta.neutral, SUMMARY_SENTENCE, 'the matched draft sentence is the "before" side');
    assert.equal(meta.origin, 'correction');
    assert.equal(meta.ref, 'ctm:3', 'provenance names the prompt item, never the text');
    assert.equal(meta.register, 'document', '"draft my executive summary" is a document surface');
    assert.equal(meta.fp_rank, null);
    assert.equal(meta.revoked_at, null);
    assert.equal(meta.built_with.prompt_sha, promptSha());
    assert.equal(meta.split, specHeldout(CORRECTION_QUOTE) ? 'heldout' : 'train');

    const second = await acceptedFinals.scanAcceptedFinals(scanArgs(ctm));
    assert.equal(second.correction_pairs, 0, 'a rerun writes 0 (duplicate)');
    assert.equal(pairRows().length, 1);
  });

  test('the scan picks the draft sentence with the highest token Jaccard', async () => {
    freshBrain('wp4a-correction-sentence.db');
    const decoy = 'The team shipped the migration on Tuesday and nothing broke.';
    const draft = `${decoy} I would say the summary leads with the outcome first, and that is why I pin the number at the top.`;
    const ctm = ctmStore([
      { kind: 'user_prompt', text: SUMMARY_PROMPT, created_at_ms: NOW_MS },
      { kind: 'assistant_final', text: draft, created_at_ms: NOW_MS + 1 },
      { kind: 'user_prompt', text: CORRECTION_TEXT, created_at_ms: NOW_MS + 1000 },
    ]);
    await acceptedFinals.scanAcceptedFinals(scanArgs(ctm));
    const rows = rowsWithOrigin('correction');
    assert.equal(rows.length, 1);
    const neutral = metaOf(rows[0]).neutral;
    assert.notEqual(neutral, decoy, 'the unrelated opening sentence is not the correction target');
    assert.ok(neutral.endsWith('pin the number at the top.'), `picked the sentence that shares the quote, got ${neutral}`);
    assert.equal(rows[0].content, CORRECTION_QUOTE);
  });

  test('a correction pair is counted (not written) under dryRun', async () => {
    freshBrain('wp4a-correction-dry.db');
    const ctm = ctmStore([
      { kind: 'user_prompt', text: SUMMARY_PROMPT, created_at_ms: NOW_MS },
      { kind: 'assistant_final', text: SUMMARY_DRAFT, created_at_ms: NOW_MS + 1 },
      { kind: 'user_prompt', text: CORRECTION_TEXT, created_at_ms: NOW_MS + 1000 },
    ]);
    const result = await acceptedFinals.scanAcceptedFinals(scanArgs(ctm, { dryRun: true }));
    assert.equal(result.correction_pairs, 1);
    assert.equal(pairRows().length, 0);
  });

  test('a rejection with no quote, or one after a code turn, records nothing', async () => {
    freshBrain('wp4a-negative.db');
    // "this is really bad" IS a voice cue, but it names no replacement.
    let ctm = ctmStore([
      { kind: 'user_prompt', text: CODE_PROMPT, created_at_ms: NOW_MS },
      { kind: 'assistant_final', text: SUMMARY_DRAFT, created_at_ms: NOW_MS + 1 },
      { kind: 'user_prompt', text: 'this is really bad', created_at_ms: NOW_MS + 1000 },
    ]);
    let result = await acceptedFinals.scanAcceptedFinals(scanArgs(ctm));
    assert.equal(result.correction_pairs, 0);
    assert.equal(pairRows().length, 0);

    // The measured correction after a CODE prompt: the previous turn is not the owner's prose.
    ctm = ctmStore([
      { kind: 'user_prompt', text: CODE_PROMPT, created_at_ms: NOW_MS },
      { kind: 'assistant_final', text: SUMMARY_DRAFT, created_at_ms: NOW_MS + 1 },
      { kind: 'user_prompt', text: CORRECTION_TEXT, created_at_ms: NOW_MS + 1000 },
    ]);
    result = await acceptedFinals.scanAcceptedFinals(scanArgs(ctm));
    assert.equal(result.correction_pairs, 0);
    assert.equal(pairRows().length, 0);
  });

  test('a CTM store with no correction turn never reaches the pair store', async () => {
    freshBrain('wp4a-no-ctm.db');
    const fixture = overlapFixture({ from: 500, matches: 28, novel: 9 });
    insertOwnerSend(fixture.owner);
    const result = await acceptedFinals.scanAcceptedFinals({ brainDb: db, ctmDb: null, nowMs: NOW_MS, windowMs: WINDOW_MS });
    assert.equal(result.edit_pairs, 0);
    assert.equal(result.correction_pairs, 0);
    assert.equal(pairRows().length, 0, 'no CTM store means no drafts to pair against');
  });
});

// ------------------------------------------------------------------------------------------------
// The register scorer
//
// The score is a WARNING, never a target. A logistic regression on sentence embeddings can
// tell a set of originals (label 1) from their neutral paraphrases (label 0) well above chance,
// yet the same score is GAMEABLE — short, repetitive text can score high without reading well.
// Everything here is trained on a temp brain through an injected embedder: no network, no real model.

describe('writing-scorer', () => {
  // The training pair texts. Originals and neutrals say the same thing in different words, exactly
  // as the pair store's neutralizer produces them.
  const ORIGINAL = (i) => `Original ${i}: the plan keeps one clear owner and a short written note so the team moves forward together this week.`;
  const NEUTRAL = (i) => `Neutral ${i}: the plan names one owner and a brief written note so the team advances together this week.`;
  // The owner's own held-out text: never trained on (the leak guard), only scored for a baseline.
  const HELDOUT = (i) => `Held out ${i}: I sent the notes over and will follow up with the group next week.`;

  const TRAIN_PAIRS = 120;

  function scorerRow(register = 'message') {
    return db.prepare(
      `SELECT id, content, metadata FROM memories
        WHERE source = 'memda-writing' AND memory_type = 'writing_scorer'
          AND json_extract(metadata, '$.register') = ?`,
    ).all(register);
  }

  function insertPair(id, register, split, original, neutral) {
    insertMemoryRow({
      id,
      source: 'memda-writing',
      source_id: `${id}-src`,
      memory_type: 'writing_pair',
      content: original,
      metadata: JSON.stringify({
        register,
        split,
        neutral,
        origin: 'synthetic',
        built_with: { model: null, prompt_sha: promptSha() },
        revoked_at: null,
      }),
      timestamp: '2026-04-01T00:00:00.000Z',
    });
  }

  /** `count` train pairs plus `heldout` held-out originals, all one register. */
  function seedScorerStore({ count = TRAIN_PAIRS, heldout = 10, register = 'message' } = {}) {
    for (let i = 1; i <= count; i += 1) insertPair(`sc-train-${i}`, register, 'train', ORIGINAL(i), NEUTRAL(i));
    for (let i = 1; i <= heldout; i += 1) insertPair(`sc-held-${i}`, register, 'heldout', HELDOUT(i), `Held out neutral ${i}.`);
  }

  /** A deterministic pseudo-random number in [-1, 1] derived from the text (no clock, no Math.random). */
  function noise(text, salt) {
    const hex = crypto.createHash('sha256').update(`${salt}\u0000${text}`, 'utf8').digest('hex');
    return ((parseInt(hex.slice(0, 8), 16) / 0xffffffff) * 2) - 1;
  }

  /**
   * A stub embedder whose first dimension carries the label plus noise (the separable case);
   * `spread = 0` makes the features indistinguishable from label noise (the ≈0.5 case). It answers in
   * the `{vectors, model}` form, which is how an embedder names the model its vectors belong to.
   */
  function labelEmbed({ spread = 2, salt = 'wp5', model = 'wp5-stub-model' } = {}) {
    const calls = [];
    const seam = async (texts) => {
      calls.push(texts.length);
      return {
        model,
        vectors: texts.map((text) => {
          const label = /\bOriginal\b|\bHeld out\b/.test(text) ? 1 : 0;
          return [label * spread + 0.25 * noise(text, `${salt}-a`), 0.25 * noise(text, `${salt}-b`)];
        }),
      };
    };
    seam.calls = calls;
    return seam;
  }

  test('120 separable train pairs reach cv >= 0.9, and training is deterministic', async () => {
    freshBrain('wp5-train.db');
    seedScorerStore();

    const embed = labelEmbed();
    const first = await writingScorer.trainScorer({ register: 'message', embed, brainDb: db, nowIso: '2026-04-02T00:00:00.000Z' });
    assert.equal(first.ok, true);
    assert.equal(first.register, 'message');
    assert.equal(first.features, 'embedding');
    assert.equal(first.embed_model, 'wp5-stub-model', 'the embedder names its own model');
    assert.equal(first.pairs, TRAIN_PAIRS);
    assert.ok(first.pairwise_acc_cv >= 0.9, `cv accuracy ${first.pairwise_acc_cv} must be >= 0.9`);
    // The held-out originals are the owner's own text, so almost all of them read human.
    assert.equal(first.heldout_baseline.frac_human, 1);
    assert.ok(Number.isFinite(first.heldout_baseline.p10));

    // One row, latest wins, through the shared write door.
    const rows = scorerRow();
    assert.equal(rows.length, 1);
    const meta = metaOf(rows[0]);
    assert.equal(meta.register, 'message');
    assert.equal(meta.features, 'embedding');
    assert.equal(meta.version, 1);
    assert.equal(meta.trained_on.pairs, TRAIN_PAIRS);
    assert.equal(meta.pairwise_acc_cv, first.pairwise_acc_cv);
    assert.deepEqual(meta.heldout_baseline, first.heldout_baseline);
    assert.equal(meta.weights.length, 2, 'the stub embedder is two-dimensional');
    assert.equal(typeof meta.bias, 'number');
    assert.equal(meta.vocab, undefined, 'an embedding scorer carries no vocabulary');
    assert.equal(meta.trained_at, '2026-04-02T00:00:00.000Z');
    assert.equal(meta.embed_model, 'wp5-stub-model');
    assert.match(rows[0].content, /^register scorer: embedding, 120 pairs, cv \d\.\d{3}$/);

    // Determinism: the same store and the same embedder give the same weights, twice.
    const second = await writingScorer.trainScorer({ register: 'message', embed: labelEmbed(), brainDb: db });
    assert.deepEqual(metaOf(scorerRow()[0]).weights, meta.weights, 'zero init + fixed order = the same weights');
    assert.equal(second.pairwise_acc_cv, first.pairwise_acc_cv);
    assert.equal(scorerRow().length, 1, 'a retrain replaces the older row of the same register');
  });

  test('with indistinguishable features the pairwise accuracy is chance', async () => {
    freshBrain('wp5-chance.db');
    seedScorerStore();

    const trained = await writingScorer.trainScorer({
      register: 'message', embed: labelEmbed({ spread: 0, salt: 'noise' }), brainDb: db,
    });
    assert.equal(trained.ok, true);
    assert.ok(
      trained.pairwise_acc_cv >= 0.35 && trained.pairwise_acc_cv <= 0.65,
      `a label-free feature space must sit at chance (got ${trained.pairwise_acc_cv})`,
    );
  });

  test('under 40 train pairs is too_few_pairs, and nothing is stored', async () => {
    freshBrain('wp5-too-few.db');
    seedScorerStore({ count: 39 });

    const trained = await writingScorer.trainScorer({ register: 'message', embed: labelEmbed(), brainDb: db });
    assert.deepEqual(trained, { ok: false, code: 'too_few_pairs', pairs: 39 });
    assert.equal(scorerRow().length, 0, 'no scorer row is written for a store that is too thin');
  });

  test('an embedder that throws at train time falls back to TF-IDF, which scores with no embedder', async () => {
    freshBrain('wp5-tfidf.db');
    seedScorerStore();

    const down = async () => { throw new Error('embedder is down'); };
    const trained = await writingScorer.trainScorer({ register: 'message', embed: down, brainDb: db });
    assert.equal(trained.ok, true);
    assert.equal(trained.features, 'tfidf');
    assert.equal(trained.embed_model, null);

    const rows = scorerRow();
    assert.equal(rows.length, 1);
    const meta = metaOf(rows[0]);
    assert.equal(meta.features, 'tfidf');
    assert.equal(meta.embed_model, null);
    assert.ok(meta.vocab.length > 0 && meta.vocab.length <= writingScorer.TFIDF_VOCAB_SIZE);
    assert.equal(meta.idf.length, meta.vocab.length);
    assert.equal(meta.weights.length, meta.vocab.length);
    assert.match(rows[0].content, /^register scorer: tfidf, 120 pairs, cv \d\.\d{3}$/);

    // Scoring a TF-IDF scorer needs NO embedder: nothing is injected and nothing throws.
    const scored = await writingScorer.scoreDraft({
      text: 'The plan keeps one clear owner and a short written note so the team moves forward together this week.',
      register: 'message',
      brainDb: db,
    });
    assert.equal(scored.ok, true);
    assert.equal(scored.features, 'tfidf');
    assert.equal(scored.paragraphs.length, 1);
    assert.equal(scored.paragraphs[0].index, 0);
    assert.equal(typeof scored.paragraphs[0].score, 'number');
    assert.equal(scored.baseline_frac_human, trained.heldout_baseline.frac_human);
    // A fragment under six words is not a paragraph at all.
    const fragment = await writingScorer.scoreDraft({ text: 'too short here', register: 'message', brainDb: db });
    assert.equal(fragment.paragraphs.length, 0);
  });

  test('a missing scorer, a wrong embed model and a broken row are named codes, never throws', async () => {
    freshBrain('wp5-codes.db');

    const none = await writingScorer.scoreDraft({ text: HELDOUT(1), register: 'message', brainDb: db });
    assert.deepEqual(none, { ok: false, code: 'no_scorer' }, 'no row at all');

    // An embedding scorer whose active model is not the one it was trained under refuses to score.
    seedScorerStore();
    await writingScorer.trainScorer({ register: 'message', embed: labelEmbed(), brainDb: db });
    const mismatch = await writingScorer.scoreDraft({
      text: HELDOUT(1), register: 'message', brainDb: db,
      embed: async (texts) => ({ vectors: texts.map(() => [0, 0]), model: 'a-different-model' }),
    });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.code, 'embed_model_mismatch');
    const down = await writingScorer.scoreDraft({
      text: HELDOUT(1), register: 'message', brainDb: db,
      embed: async () => { throw new Error('down'); },
    });
    assert.equal(down.ok, false);
    assert.equal(down.code, 'embed_unavailable');
  });

  test('an "over-polished" rewrite scores above the owner held-out originals -- the score is gameable, which is why the scorer never optimizes it', async () => {
    // Condition A, reproduced on a fixture: a generic rewrite that is DENSER in the vocabulary the
    // model learned from the training originals outscores the owner's own held-out text, while moving
    // away from the owner's actual wording. That is the whole reason the score is a warning.
    freshBrain('wp5-gameable.db');
    const marker = 'the plan keeps one clear owner and a short written note so the team moves forward together';
    for (let i = 1; i <= 60; i += 1) {
      insertPair(
        `gm-train-${i}`, 'message', 'train',
        `Honestly ${i}: ${marker} this week.`,
        `Neutral ${i}: the plan names one owner and a brief note so the team advances this week.`,
      );
    }
    for (let i = 1; i <= 8; i += 1) {
      insertPair(`gm-held-${i}`, 'message', 'heldout', HELDOUT(i), `Held out neutral ${i}.`);
    }

    const trained = await writingScorer.trainScorer({
      register: 'message', embed: async () => { throw new Error('no embedder'); }, brainDb: db,
    });
    assert.equal(trained.features, 'tfidf');
    // The owner's own held-out text carries none of the vocabulary the model learned from the
    // training originals, so all of it reads "below human" -- and the polished rewrite still beats it.
    assert.equal(trained.heldout_baseline.frac_human, 0);

    const polished = `${marker}, ${marker}, and ${marker}, honestly.`;
    const gameable = await writingScorer.scoreDraft({ text: polished, register: 'message', brainDb: db });
    const ownText = await writingScorer.scoreDraft({
      text: Array.from({ length: 8 }, (_, i) => HELDOUT(i + 1)).join('\n\n'),
      register: 'message',
      brainDb: db,
    });
    assert.equal(gameable.ok, true);
    assert.equal(ownText.ok, true);
    assert.equal(ownText.paragraphs.length, 8);
    const best = Math.max(...ownText.paragraphs.map((paragraph) => paragraph.score));
    assert.ok(
      gameable.paragraphs[0].score > best,
      `the polished rewrite (${gameable.paragraphs[0].score}) must outscore the owner's own text (${best})`,
    );
    assert.ok(gameable.doc_frac_human >= ownText.doc_frac_human, 'and read "more human" by the same fraction');
  });
});
