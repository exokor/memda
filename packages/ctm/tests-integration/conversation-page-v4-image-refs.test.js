'use strict';

// Conversation v4 image refs — server gate
//
// Contract v4 (`?conversationContract=4`) used to drop the thumbnail of a prompt that had a
// pasted image: v2/v3 read the session-image manifests, v4 never did. This file pins the restored
// path end to end:
//   a page built from v4 rows + a real manifest list carries prompt.image_refs, an image-free
//       page is byte-identical with and without manifests, and an absent/empty list adds no key;
//   the SESSION-GLOBAL candidate set makes the stableKey->url map independent of
//       how the session is paged — and a page-local candidate set would differ;
//   image_refs are counted by the turn byte budget and elision still works;
//   the manifest directory reader skips a corrupt manifest and yields [] for a missing dir.
//
// The DB is a raw better-sqlite3 file carrying the real conversation v2 store DDL
// (ensureConversationStoreV2), the same shape tests-integration/conversation-page-v4.test.js's
// createWalInterleaveWorld uses — explicit rows give exact control over created_at_ms, which is
// what the timestamp matcher joins on.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');

const { buildConversationPageV4, runWorkerOp, IMAGE_PROMPTS_SQL } = require('../lib/conversation-page-v4');
const { ensureConversationStoreV2, commitConversationBatchV2 } = require('../lib/conversation-store-v2');
const { buildSessionImageRefs, imageRefsByPromptKey } = require('../lib/session-image-refs');
const { readSessionImageRefsFromDir } = require('../lib/session-image-ref-reader');
const { projectSessionMessagesPage } = require('../lib/session-messages-projection');

const ISO = (ms) => new Date(ms).toISOString();
const BASE_MS = Date.UTC(2026, 8, 20, 10, 0, 0, 0);

// A manifest list in the exact shape buildSessionImageRefs produces (the matcher's input).
function manifestAt(submittedAtMs, filename, label = '[Image #1]') {
  return buildSessionImageRefs([
    { created_at: ISO(submittedAtMs), links: [{ label, filename, mime_type: 'image/png' }] },
  ]);
}

// Manifest submit slugs are `YYYYMMDDTHHMMSSmmmZ` (see _manifestTimestampMs).
function submittedSlug(ms) {
  return ISO(ms).replace(/[-:.]/g, '');
}

function createWorld(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-v4-image-refs-${name}-`));
  const db = new Database(path.join(dir, 'task-manager.db'));
  db.pragma('journal_mode = WAL');
  ensureConversationStoreV2(db);
  t.after(() => {
    try { db.close(); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  const sessionId = `v4-image-${name}`;
  const commit = (rows) => commitConversationBatchV2(db, {
    items: rows.map((row, i) => ({
      stableKey: row.stableKey, sessionId, turnId: row.turnId, kind: row.kind, text: row.text,
      provenance: row.provenance || (row.kind === 'user_prompt' ? 'human' : ''),
      provider: 'memda', model: '', createdAtMs: row.createdAtMs,
      positionKey: row.positionKey || `p${String(i).padStart(4, '0')}`,
    })),
    cursor: {
      sourceId: `memda:${sessionId}`, provider: 'memda', sourceFingerprint: 'synthetic',
      byteOffset: 1, sourceSize: 1, parserVersion: 2,
    },
    nowMs: 1_000,
  });
  return { db, dir, sessionId, commit };
}

// stableKey -> the first served url on that prompt's image_refs.
function refsByStableKey(page) {
  const out = new Map();
  for (const turn of page.turns) {
    const prompt = turn.prompt;
    if (prompt && Array.isArray(prompt.image_refs) && prompt.image_refs.length) {
      out.set(prompt.stableKey, prompt.image_refs[0].url);
    }
  }
  return out;
}

test('a v4 page attaches image_refs to the matching prompt, never to an image-free prompt', (t) => {
  const world = createWorld(t, 't2');
  const promptAt = BASE_MS + 60_000;
  world.commit([
    { key: 'image', turnId: 't-image', kind: 'user_prompt', text: 'why is this broken? [Image #3]', createdAtMs: promptAt },
    { key: 'a0', turnId: 't-image', kind: 'assistant_final', text: 'working on it', createdAtMs: promptAt + 800 },
    { key: 'plain', turnId: 't-plain', kind: 'user_prompt', text: 'plain follow-up, no image', createdAtMs: promptAt + 120_000 },
    { key: 'a1', turnId: 't-plain', kind: 'assistant_final', text: 'ok', createdAtMs: promptAt + 120_800 },
  ].map((row) => ({ ...row, stableKey: `${world.sessionId}-${row.key}` })));

  const manifests = manifestAt(promptAt + 1_200, 'sha-abc.png');
  const page = buildConversationPageV4(world.db, { sessionId: world.sessionId, limitTurns: 30, imageManifests: manifests });

  assert.equal(page.status, 'ready');
  const imageTurn = page.turns.find((turn) => turn.turnId === 't-image');
  assert.equal(imageTurn.prompt.image_refs.length, 1);
  assert.equal(imageTurn.prompt.image_refs[0].url, '/api/images/file/sha-abc.png');
  assert.equal(imageTurn.prompt.image_refs[0].kind, 'image');
  // The prompt's own session-accumulated token wins over the per-submission manifest label.
  assert.equal(imageTurn.prompt.image_refs[0].label, '[Image #3]');

  const plainTurn = page.turns.find((turn) => turn.turnId === 't-plain');
  assert.equal(Object.hasOwn(plainTurn.prompt, 'image_refs'), false, 'a token-free prompt never gains the key');

  // An image-free page is byte-identical with and without a manifest list (the extra read
  // runs only when the page itself holds an image token).
  const newestOnly = { sessionId: world.sessionId, limitTurns: 1 };
  const withoutManifests = buildConversationPageV4(world.db, newestOnly);
  const withManifests = buildConversationPageV4(world.db, { ...newestOnly, imageManifests: manifests });
  assert.equal(withoutManifests.turns.length, 1);
  assert.equal(withoutManifests.turns[0].turnId, 't-plain');
  assert.deepEqual(withManifests, withoutManifests);

  // null / undefined / [] all mean "no enrichment" — the key stays absent.
  for (const empty of [null, undefined, []]) {
    const p = buildConversationPageV4(world.db, { sessionId: world.sessionId, limitTurns: 30, imageManifests: empty });
    assert.equal(Object.hasOwn(p.turns.find((turn) => turn.turnId === 't-image').prompt, 'image_refs'), false);
  }

  // IMAGE_PROMPTS_SQL is the session-global, visible, image-token candidate query.
  const rows = world.db.prepare(IMAGE_PROMPTS_SQL).all(world.sessionId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].stable_key, `${world.sessionId}-image`);
  assert.equal(rows[0].text, 'why is this broken? [Image #3]');
  assert.equal(Number(rows[0].created_at_ms), promptAt);
});

test('end to end: manifests read from a temp session-images dir reach the page through runWorkerOp', async (t) => {
  const world = createWorld(t, 'e2e');
  const promptAt = BASE_MS + 5_000;
  world.commit([
    { key: 'u0', turnId: 't0', kind: 'user_prompt', text: 'check this [Image #1]', stableKey: `${world.sessionId}-u0`, createdAtMs: promptAt },
    { key: 'a0', turnId: 't0', kind: 'assistant_final', text: 'ok', stableKey: `${world.sessionId}-a0`, createdAtMs: promptAt + 500 },
  ]);

  const sessionImagesDir = path.join(world.dir, 'session-images');
  const manifestDir = path.join(sessionImagesDir, world.sessionId);
  fs.mkdirSync(manifestDir, { recursive: true });
  fs.writeFileSync(path.join(manifestDir, `${submittedSlug(promptAt + 400)}-manifest.json`), JSON.stringify({
    submitted_at: submittedSlug(promptAt + 400),
    links: [{ label: '[Image #1]', filename: 'sha-e2e.png', mime_type: 'image/png' }],
  }));

  const imageManifests = await readSessionImageRefsFromDir(sessionImagesDir, world.sessionId);
  assert.equal(imageManifests.length, 1);
  const out = runWorkerOp(world.db, { sessionId: world.sessionId, limitTurns: 5, imageManifests });
  assert.equal(typeof out.body, 'string', 'the worker op returns the serialized page');
  const page = JSON.parse(out.body);
  assert.equal(page.status, 'ready');
  // The reader
  // stamps the SESSION-SCOPED url, so a hub rendering this box-owned page can route the thumbnail to
  // the owner. Before this change it was the host-relative /api/images/file/sha-e2e.png, which the
  // hub could not serve.
  assert.equal(page.turns[0].prompt.image_refs[0].url, `/api/sessions/${world.sessionId}/images/sha-e2e.png`);
});

test('v3: the paginated projection carries the session-scoped url too', async (t) => {
  const world = createWorld(t, 'v3');
  const promptAt = BASE_MS + 9_000;
  world.commit([
    { key: 'u0', turnId: 't0', kind: 'user_prompt', text: 'v3 check this [Image #1]', stableKey: `${world.sessionId}-u0`, createdAtMs: promptAt },
    { key: 'a0', turnId: 't0', kind: 'assistant_final', text: 'ok', stableKey: `${world.sessionId}-a0`, createdAtMs: promptAt + 500 },
  ]);

  const sessionImagesDir = path.join(world.dir, 'session-images');
  const manifestDir = path.join(sessionImagesDir, world.sessionId);
  fs.mkdirSync(manifestDir, { recursive: true });
  fs.writeFileSync(path.join(manifestDir, `${submittedSlug(promptAt + 400)}-manifest.json`), JSON.stringify({
    submitted_at: submittedSlug(promptAt + 400),
    links: [{ label: '[Image #1]', filename: 'sha-v3.png', mime_type: 'image/png' }],
  }));

  const imageManifests = await readSessionImageRefsFromDir(sessionImagesDir, world.sessionId);
  const projected = projectSessionMessagesPage({
    baseMessages: [{ role: 'user', kind: 'user_prompt', text: 'v3 check this [Image #1]', timestamp: ISO(promptAt) }],
    imageManifests,
  });
  const prompt = projected.messages.find((message) => message.role === 'user');
  assert.equal(prompt.image_refs.length, 1);
  assert.equal(prompt.image_refs[0].url, `/api/sessions/${world.sessionId}/images/sha-v3.png`);
});

test('the stableKey->url map is identical however the session is paged (session-global candidates)', (t) => {
  const world = createWorld(t, 't3');
  const TURN_COUNT = 30;
  // Six image prompts 60 s apart, six manifests 60–135 s apart: every manifest sits inside every
  // prompt's 5 min window, so a page-local candidate set could hand a manifest to the wrong prompt.
  const IMAGE_TURNS = new Map([[2, 0], [7, 1], [12, 2], [17, 3], [22, 4], [27, 5]]);
  const PROMPT_OFFSETS_S = [70, 130, 190, 250, 310, 370];
  const MANIFEST_OFFSETS_MS = [0, 135_000, 195_000, 255_000, 315_000, 375_000];

  const rows = [];
  let clock = BASE_MS;
  for (let i = 0; i < TURN_COUNT; i += 1) {
    if (IMAGE_TURNS.has(i)) clock = BASE_MS + PROMPT_OFFSETS_S[IMAGE_TURNS.get(i)] * 1000;
    else clock += 1_000;
    const turnId = `t${i}`;
    const image = IMAGE_TURNS.has(i);
    rows.push({
      key: `u${i}`, turnId, kind: 'user_prompt',
      text: image ? `prompt ${i} with a screenshot [Image #${i}]` : `plain prompt ${i}`,
      stableKey: `${world.sessionId}-u${i}`, createdAtMs: clock,
    });
    rows.push({
      key: `a${i}`, turnId, kind: 'assistant_final', text: `answer ${i}`,
      stableKey: `${world.sessionId}-a${i}`, createdAtMs: clock + 500,
    });
  }
  world.commit(rows);

  const manifests = MANIFEST_OFFSETS_MS.flatMap((offset, i) => manifestAt(BASE_MS + offset, `sha-${i}.png`));
  assert.equal(manifests.length, 6);

  const singlePage = buildConversationPageV4(world.db, { sessionId: world.sessionId, limitTurns: 30, imageManifests: manifests });
  assert.equal(singlePage.turns.length, TURN_COUNT);
  const expected = refsByStableKey(singlePage);
  assert.equal(expected.size, 6, 'every image prompt matches exactly one manifest');

  for (const limitTurns of [1, 2, 5, 30]) {
    const seen = new Map();
    let cursor = null;
    for (let guard = 0; ; guard += 1) {
      assert.ok(guard < 60, 'the walk must terminate');
      const page = buildConversationPageV4(world.db, {
        sessionId: world.sessionId, limitTurns, imageManifests: manifests, ...(cursor ? { before: cursor } : {}),
      });
      for (const [key, url] of refsByStableKey(page)) seen.set(key, url);
      if (!page.hasOlder) break;
      cursor = page.olderCursor;
    }
    assert.deepEqual(
      [...seen.entries()].sort(),
      [...expected.entries()].sort(),
      `limitTurns=${limitTurns} must give the same stableKey->url map as the single 30-turn page`,
    );
  }

  // Contrast: a PAGE-LOCAL run (only the prompts on one page) assigns differently. This is
  // the reason session-global candidates are used, so the fixture must actually show
  // the difference — assert it rather than describing it.
  const oneTurn = buildConversationPageV4(world.db, { sessionId: world.sessionId, around: '2', limitTurns: 1 });
  assert.equal(oneTurn.turns.length, 1);
  const pageLocal = imageRefsByPromptKey(
    oneTurn.turns.map((turn) => ({
      stableKey: turn.prompt.stableKey, text: turn.prompt.text, createdAtMs: turn.prompt.createdAtMs,
    })),
    manifests,
  );
  const localKey = oneTurn.turns[0].prompt.stableKey;
  const globalUrl = expected.get(localKey);
  const localUrl = pageLocal.get(localKey);
  assert.ok(globalUrl && localUrl, 'both runs must match the visible prompt');
  assert.notEqual(localUrl[0].url, globalUrl, 'a page-local candidate set would point at a different image');
  assert.equal(globalUrl, '/api/images/file/sha-0.png');
  assert.equal(localUrl[0].url, '/api/images/file/sha-1.png');
});

test('image_refs are inside the turn byte budget and elision still works', (t) => {
  const world = createWorld(t, 't4');
  const promptAt = BASE_MS;
  const rows = [{ key: 'u0', turnId: 't0', kind: 'user_prompt', text: 'look [Image #1]', stableKey: `${world.sessionId}-u0`, createdAtMs: promptAt }];
  // A reasoning row splits the assistant run into two answer entries: the LAST answer of a turn is
  // never elidable, so a single-run turn can never elide (conversation-page-v4.js _foldTurn).
  for (let n = 0; n < 2; n += 1) {
    rows.push({ key: `a${n}`, turnId: 't0', kind: 'assistant_final', text: 'x'.repeat(400), stableKey: `${world.sessionId}-a${n}`, createdAtMs: promptAt + 100 * (n + 1) });
    rows.push({ key: `r${n}`, turnId: 't0', kind: 'assistant_reasoning', text: 'y'.repeat(200), stableKey: `${world.sessionId}-r${n}`, createdAtMs: promptAt + 100 * (n + 1) + 50 });
  }
  rows.push({ key: 'a2', turnId: 't0', kind: 'assistant_final', text: 'z'.repeat(400), stableKey: `${world.sessionId}-a2`, createdAtMs: promptAt + 500 });
  world.commit(rows);
  const manifests = manifestAt(promptAt + 400, 'sha-bytes.png');

  const pageAt = (maxBytes, imageManifests) => buildConversationPageV4(world.db, {
    sessionId: world.sessionId, limitTurns: 5, ...(maxBytes ? { maxBytes } : {}), ...(imageManifests ? { imageManifests } : {}),
  });
  const withRefs = pageAt(0, manifests);
  const withoutRefs = pageAt(0, null);
  const turnWith = withRefs.turns[0];
  const turnWithout = withoutRefs.turns[0];
  const promptDelta = Buffer.byteLength(JSON.stringify(turnWith.prompt), 'utf8')
    - Buffer.byteLength(JSON.stringify(turnWithout.prompt), 'utf8');
  assert.ok(promptDelta > 0, 'the refs must grow the serialized prompt');

  // The turn record grows by EXACTLY the prompt delta — the byte sizer stringifies the same
  // prompt object, so nothing else in the turn changed.
  assert.equal(
    Buffer.byteLength(JSON.stringify(turnWith), 'utf8') - Buffer.byteLength(JSON.stringify(turnWithout), 'utf8'),
    promptDelta,
  );

  // The page budget is `ENVELOPE + sum(turn bytes)`, and elision happens iff the page exceeds it,
  // so the smallest maxBytes a page fits in IS its page byte count. The difference between the two
  // page byte counts must therefore be exactly the prompt delta: the refs are inside the budget.
  const elides = (page) => page.turns.some((turn) => Object.hasOwn(turn, 'elided'));
  const minFittingBytes = (imageManifests) => {
    let lo = 1;
    let hi = 1 << 22; // 4 MiB: a page this small always fits
    assert.equal(elides(pageAt(lo, imageManifests)), true, 'a 1-byte budget must elide the answers');
    assert.equal(elides(pageAt(hi, imageManifests)), false, 'a 4 MiB budget must not elide');
    while (lo + 1 < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (elides(pageAt(mid, imageManifests))) lo = mid; else hi = mid;
    }
    return hi;
  };
  assert.equal(minFittingBytes(manifests) - minFittingBytes(null), promptDelta);

  const tight = pageAt(1, manifests);
  const victim = tight.turns.find((turn) => Object.hasOwn(turn, 'elided'));
  assert.ok(victim, 'a tight budget still elides its elidable entries');
  const entries = buildConversationPageV4(world.db, { sessionId: world.sessionId, entries: victim.elided.entriesCursor });
  assert.equal(entries.entries.length, victim.elided.count);
});

test('runWorkerOp without imageManifests serves image-free prompts with status ready', (t) => {
  const world = createWorld(t, 'worker');
  const promptAt = BASE_MS;
  world.commit([
    { key: 'u0', turnId: 't0', kind: 'user_prompt', text: 'screenshot [Image #1]', stableKey: `${world.sessionId}-u0`, createdAtMs: promptAt },
    { key: 'a0', turnId: 't0', kind: 'assistant_final', text: 'ok', stableKey: `${world.sessionId}-a0`, createdAtMs: promptAt + 500 },
  ]);
  const manifests = manifestAt(promptAt + 300, 'sha-worker.png');

  const bare = runWorkerOp(world.db, { sessionId: world.sessionId, limitTurns: 5 });
  assert.equal(typeof bare.body, 'string');
  assert.equal(bare.metadata.status, 'ready');
  const barePage = JSON.parse(bare.body);
  assert.equal(barePage.status, 'ready');
  assert.equal(Object.hasOwn(barePage.turns[0].prompt, 'image_refs'), false);

  // And the payload passthrough the worker op exists to provide.
  const enriched = runWorkerOp(world.db, { sessionId: world.sessionId, limitTurns: 5, imageManifests: manifests });
  const enrichedPage = JSON.parse(enriched.body);
  assert.equal(enrichedPage.status, 'ready');
  assert.equal(enrichedPage.turns[0].prompt.image_refs[0].url, '/api/images/file/sha-worker.png');
});

test('the manifest reader skips a corrupt manifest and yields [] for a missing dir', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-v4-image-dir-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sessionId = 'reader-session';
  const refDir = path.join(dir, sessionId);
  fs.mkdirSync(refDir, { recursive: true });
  fs.writeFileSync(path.join(refDir, '20260602T221735974Z-broken.json'), '{ this is not valid json');
  fs.writeFileSync(path.join(refDir, '20260529T213037914Z-good.json'), JSON.stringify({
    submitted_at: '20260529T213037914Z',
    links: [{ label: '[Image #1]', filename: 'good.png', mime_type: 'image/png' }],
  }));

  const refs = await readSessionImageRefsFromDir(dir, sessionId);
  assert.equal(refs.length, 1, 'the good manifest must survive its corrupt neighbour');
  // The reader now stamps the
  // session-scoped url of the directory it read (the reader has the sid in scope).
  assert.equal(refs[0].links[0].url, `/api/sessions/${sessionId}/images/good.png`);
  assert.deepEqual(await readSessionImageRefsFromDir(dir, 'no-such-session'), []);
  assert.deepEqual(await readSessionImageRefsFromDir(path.join(dir, 'missing-root'), sessionId), []);
  assert.deepEqual(await readSessionImageRefsFromDir('', sessionId), []);
});

test('the v4 Review op hands the answering host\'s owner id to the image reader', async () => {
  // The v4 page op is the Review read, so the owner the
  // main thread put on the payload must reach the reader that stamps `?machine=` onto image urls.
  const { runConversationPageOp } = require('../workers/read-pool-worker/conversation-page-ops');
  const seen = [];
  const stop = new Error('stop-after-read');
  const deps = {
    _readSessionImageRefs: async (...args) => { seen.push(args); throw stop; },
    _readonlyDb: () => { throw new Error('the reader must run first'); },
  };
  await assert.rejects(
    runConversationPageOp('buildConversationPageV4', { sessionImagesDir: '/tmp/example-images', imageSessionId: 'sess-1', imageOwnerInstanceId: 'box-a' }, {}, deps),
    (error) => error === stop,
  );
  assert.deepEqual(seen, [['/tmp/example-images', 'sess-1', 'box-a']]);
});
