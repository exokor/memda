'use strict';

// The Memda conversation subscriber
// against a fake CTM client and a real temp brain. No server, no ports, no ~/.memda.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain.js');
const { cloneDb } = require('../tests/helpers/temp-brain-db');
const {
  runConversationSubscriberOnce,
  readSubscriberState,
  resetSubscriberBootstrap,
  STATE_KEY,
} = require('../memory/conversation-subscriber');
const { commitConversationProjectionV2 } = require('../memory/conversation-projection-v2');
const { commitAgentMemory } = require('../loops/brain-custom-writes');
const { hashSourceContent } = require('../brain/agent-memory-evidence');
// The fixture's owner proof is produced by the SAME shared modules production uses (never hand-written
// 'proved' JSON): the binder binds one journal row to the projection item's own text and session.
const { sourceTextSha256 } = require('@memda/shared/agent-memory-source');
const { computeAuthorityRevision } = require('@memda/shared/agent-memory-origin-authority');
const { encodeSourceFence, bindPromptOrigins } = require('@memda/shared/agent-memory-source-binding');
// The REAL retained-custody reader the evidence resolver itself calls: the fixture re-reads its own
// minted document with it, so "the source is owner-proved" is proved by production code, not asserted.
const { readStoredSourceAuthority } = require('@memda/shared/agent-memory-stored-authority');
// The REAL routing predicate the write door uses to pick the provenance registrar for a projection ref.
const { isCtmOriginProjection } = require('../memory/projection-artifacts');

let dir = null;
let savedFlag;

function openBrain() {
  brain.closeDb(true);
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-conv-subscriber-')));
  cloneDb(dir, { name: 'brain.db' });
}

test.beforeEach(() => {
  savedFlag = process.env.MEMDA_CONVERSATION_SUBSCRIBER;
  delete process.env.MEMDA_CONVERSATION_SUBSCRIBER;
  openBrain();
});

test.afterEach(() => {
  if (savedFlag === undefined) delete process.env.MEMDA_CONVERSATION_SUBSCRIBER;
  else process.env.MEMDA_CONVERSATION_SUBSCRIBER = savedFlag;
});

test.after(() => {
  brain.closeDb(true);
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

function makeItem(n, overrides = {}) {
  const key = `ctm-key-${String(n).padStart(4, '0')}`;
  return {
    stableKey: key, sessionId: `session-${n % 3}`, turnId: `turn-${n}`,
    kind: n % 2 ? 'user_prompt' : 'assistant_final',
    text: `projectable text number ${n}`,
    provenance: n % 2 ? 'human' : '',
    provider: 'openai', model: 'gpt-5.5', createdAtMs: 1000 + n,
    positionKey: String(n).padStart(6, '0'),
    ...overrides,
  };
}

// A fake CTM: a sorted item store, a programmable change feed, and call recording.
function fakeCtm({ count = 0, epoch = 'epoch-1' } = {}) {
  const store = {
    epoch, maxEventId: 0, maxDeleteId: 0, items: new Map(),
    feed: null, // (args) => response, or null for "nothing new"
    failure: null, // { reason, deferred? } -> the next calls fail
    acks: [], ackThrows: false, calls: [],
  };
  for (let n = 1; n <= count; n += 1) store.items.set(makeItem(n).stableKey, makeItem(n));
  const client = {
    async getConversationItems({ afterKey = '', limit = 200 } = {}) {
      store.calls.push(['items', afterKey]);
      if (store.failure) return { ok: false, ...store.failure };
      const keys = [...store.items.keys()].sort().filter((key) => key > afterKey);
      const page = keys.slice(0, limit);
      return {
        ok: true, epoch: store.epoch, max_event_id: store.maxEventId, max_delete_id: store.maxDeleteId,
        items: page.map((key) => store.items.get(key)),
        next_after_key: page.length ? page[page.length - 1] : afterKey,
        has_more: keys.length > page.length,
      };
    },
    async getConversationChanges(args = {}) {
      store.calls.push(['changes', args.afterEventId, args.afterDeleteId]);
      if (store.failure) return { ok: false, ...store.failure };
      if (store.feed) return store.feed(args);
      return {
        ok: true, epoch: store.epoch, max_event_id: store.maxEventId, max_delete_id: store.maxDeleteId,
        deletes: [], more_deletes: false, events: [],
        next_event_id: Math.max(args.afterEventId, store.maxEventId),
        next_delete_id: args.afterDeleteId, has_more: false,
      };
    },
    async ackConversationChanges(args) {
      store.acks.push(args);
      if (store.ackThrows) throw new Error('ack boom');
      return { ok: true };
    },
  };
  return { store, client };
}

function ctmRows() {
  return brain.getDb().prepare(`SELECT p.stable_key AS k FROM conversation_projection_v2 p
    JOIN conversation_projection_origins_v2 o ON o.stable_key = p.stable_key
    WHERE o.origin = 'ctm' ORDER BY p.stable_key`).all().map((row) => row.k);
}

async function tickUntilDone(client, opts = {}) {
  let last;
  for (let i = 0; i < 50; i += 1) {
    last = await runConversationSubscriberOnce({ brain, client, ...opts });
    if (readSubscriberState(brain).bootstrap.state === 'done') return last;
  }
  throw new Error('bootstrap did not finish');
}

test('bootstrap over several snapshot pages leaves exactly the store, keyed by CTM stable_key', async () => {
  const { store, client } = fakeCtm({ count: 25 });
  const last = await tickUntilDone(client, { pageLimit: 7 });
  assert.equal(last.bootstrapped, true);
  assert.deepEqual(ctmRows(), [...store.items.keys()].sort());
  assert.equal(readSubscriberState(brain).bootstrap.state, 'done');
  assert.equal(brain.getDb().prepare('SELECT COUNT(*) AS n FROM conversation_subscriber_desired_v2').get().n, 0);
});

test('a walk stopped after one page resumes from bootstrap.after_key with no duplicate rows', async () => {
  const { store, client } = fakeCtm({ count: 20 });
  const first = await runConversationSubscriberOnce({ brain, client, maxPages: 1, pageLimit: 6 });
  assert.equal(first.state, 'bootstrap');
  const mid = readSubscriberState(brain);
  assert.equal(mid.bootstrap.state, 'walking');
  assert.ok(mid.bootstrap.after_key, 'after_key recorded');
  store.calls.length = 0;
  await tickUntilDone(client, { pageLimit: 6 });
  assert.equal(store.calls.find((call) => call[0] === 'items')[1], mid.bootstrap.after_key, 'resumed from after_key');
  assert.deepEqual(ctmRows(), [...store.items.keys()].sort());
  assert.equal(brain.getDb().prepare('SELECT COUNT(*) AS n FROM conversation_projection_v2').get().n, 20);
});

test('applying the same feed page twice changes nothing the second time', async () => {
  const { store, client } = fakeCtm({ count: 3 });
  await tickUntilDone(client);
  const edited = makeItem(2, { text: 'edited text two' });
  store.feed = ({ afterEventId }) => ({
    ok: true, epoch: store.epoch, max_event_id: 9, max_delete_id: 0, deletes: [], more_deletes: false,
    events: [{ event_id: 9, change_kind: 'corrected', stable_key: edited.stableKey, session_id: edited.sessionId, visible: 1, item: edited }],
    next_event_id: 9, next_delete_id: 0, has_more: false, _after: afterEventId,
  });
  const one = await runConversationSubscriberOnce({ brain, client });
  assert.equal(one.applied, 1);
  const version = () => brain.getDb().prepare('SELECT content_version FROM conversation_projection_v2 WHERE stable_key = ?').get(edited.stableKey).content_version;
  const before = version();
  const two = await runConversationSubscriberOnce({ brain, client });
  assert.equal(two.applied, 0);
  assert.equal(version(), before);
});

test('a session-wide delete followed by an event re-creating one row leaves exactly that row', async () => {
  const { store, client } = fakeCtm({ count: 9 });
  await tickUntilDone(client);
  const session = 'session-0';
  const inSession = ctmRows().filter((key) => store.items.get(key).sessionId === session);
  assert.ok(inSession.length > 1);
  const keep = store.items.get(inSession[0]);
  store.feed = () => ({
    ok: true, epoch: store.epoch, max_event_id: 5, max_delete_id: 1,
    deletes: [{ delete_id: 1, session_id: session, stable_key: null }], more_deletes: false,
    events: [{ event_id: 5, change_kind: 'new', stable_key: keep.stableKey, session_id: session, visible: 1, item: keep }],
    next_event_id: 5, next_delete_id: 1, has_more: false,
  });
  const result = await runConversationSubscriberOnce({ brain, client });
  assert.equal(result.deleted, inSession.length);
  const left = brain.getDb().prepare('SELECT stable_key FROM conversation_projection_v2 WHERE session_id = ?').all(session);
  assert.deepEqual(left.map((row) => row.stable_key), [keep.stableKey]);
});

test('an event with item === null removes only that CTM row', async () => {
  const { store, client } = fakeCtm({ count: 4 });
  await tickUntilDone(client);
  const gone = makeItem(2);
  store.feed = () => ({
    ok: true, epoch: store.epoch, max_event_id: 6, max_delete_id: 0, deletes: [], more_deletes: false,
    events: [{ event_id: 6, change_kind: 'deleted', stable_key: gone.stableKey, session_id: gone.sessionId, visible: 0, item: null }],
    next_event_id: 6, next_delete_id: 0, has_more: false,
  });
  await runConversationSubscriberOnce({ brain, client });
  assert.deepEqual(ctmRows(), [1, 3, 4].map((n) => makeItem(n).stableKey));
});

test('unreachable and deferred CTM skip without throwing and leave the state document byte-identical', async () => {
  const { store, client } = fakeCtm({ count: 5 });
  await tickUntilDone(client);
  const before = brain.getKv(STATE_KEY);
  store.failure = { reason: 'ctm_api_required' };
  assert.deepEqual(await runConversationSubscriberOnce({ brain, client }),
    { applied: 0, deleted: 0, pages: 0, bootstrapped: false, state: 'skipped', reason: 'ctm_unreachable' });
  store.failure = { reason: 'ctm_session_context_deferred', deferred: true, retry: true };
  assert.equal((await runConversationSubscriberOnce({ brain, client })).reason, 'ctm_deferred');
  assert.equal(brain.getKv(STATE_KEY), before);

  // Same on a brain that has never bootstrapped: nothing is written at all.
  openBrain();
  store.failure = { reason: 'ctm_api_required' };
  const result = await runConversationSubscriberOnce({ brain, client });
  assert.equal(result.reason, 'ctm_unreachable');
  assert.equal(brain.getKv(STATE_KEY), null);

  // A client that throws is also a skip, never a throw.
  const throwing = { getConversationItems: async () => { throw new Error('socket hang up'); } };
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    assert.equal((await runConversationSubscriberOnce({ brain, client: throwing })).reason, 'ctm_unreachable');
  } finally {
    console.warn = origWarn;
  }
});

test('an epoch change re-bootstraps and prunes rows the new store does not hold', async () => {
  const { store, client } = fakeCtm({ count: 6 });
  await tickUntilDone(client);
  store.epoch = 'epoch-2';
  store.items.delete(makeItem(1).stableKey);
  store.items.delete(makeItem(2).stableKey);
  store.items.set(makeItem(7).stableKey, makeItem(7));
  await tickUntilDone(client);
  assert.equal(readSubscriberState(brain).epoch, 'epoch-2');
  // The two dropped keys are KEPT as well: CTM rolled those turns back and the brain row is the last
  // copy, so only a row whose content survives the walk elsewhere may be pruned.
  assert.deepEqual(
    ctmRows(),
    [...store.items.keys(), makeItem(1).stableKey, makeItem(2).stableKey].sort(),
  );
});

test('a max_event_id below the cursor also re-bootstraps; resetSubscriberBootstrap sets pending', async () => {
  const { store, client } = fakeCtm({ count: 3 });
  store.maxEventId = 50;
  await tickUntilDone(client);
  assert.equal(readSubscriberState(brain).event_cursor, 50);
  store.maxEventId = 10;
  store.items.delete(makeItem(3).stableKey);
  await tickUntilDone(client);
  assert.equal(readSubscriberState(brain).event_cursor, 10);
  // Same rule as the epoch change: the re-walk no longer holds this key and its content exists nowhere else,
  // so the row is kept rather than destroyed.
  assert.deepEqual(ctmRows(), [...store.items.keys(), makeItem(3).stableKey].sort());
  await resetSubscriberBootstrap({ brain });
  assert.equal(readSubscriberState(brain).bootstrap.state, 'pending');
});

test('MEMDA_CONVERSATION_SUBSCRIBER=0 disables; unset or any other value runs', async () => {
  const { client } = fakeCtm({ count: 2 });
  process.env.MEMDA_CONVERSATION_SUBSCRIBER = '0';
  assert.equal((await runConversationSubscriberOnce({ brain, client })).reason, 'disabled');
  assert.equal(ctmRows().length, 0);
  process.env.MEMDA_CONVERSATION_SUBSCRIBER = '1';
  assert.notEqual((await runConversationSubscriberOnce({ brain, client })).reason, 'disabled');
  delete process.env.MEMDA_CONVERSATION_SUBSCRIBER;
  const result = await runConversationSubscriberOnce({ brain, client });
  assert.notEqual(result.reason, 'disabled');
  assert.equal(ctmRows().length, 2);
});

test('overlapping ticks report overlap', async () => {
  const { client } = fakeCtm({ count: 2 });
  const [a, b] = await Promise.all([
    runConversationSubscriberOnce({ brain, client }),
    runConversationSubscriberOnce({ brain, client }),
  ]);
  assert.equal([a, b].filter((r) => r.reason === 'overlap').length, 1);
  assert.equal([a, b].filter((r) => r.reason === undefined).length, 1);
});

test('origin safety: memda and unmarked non-jsonl rows survive bootstrap, prune and session-wide deletes; path-B goes only when the walk is done', async () => {
  const db = brain.getDb();
  const memda = makeItem(901, { stableKey: 'memda-owned', sessionId: 'session-0', positionKey: 'w0001' });
  const unmarked = makeItem(902, { stableKey: 'unmarked-plain', sessionId: 'plain-session', positionKey: 'u0001' });
  const pathB = makeItem(903, { stableKey: 'pathb-row', sessionId: 'claude-code-jsonl:abc', positionKey: 'b0001' });
  commitConversationProjectionV2(db, [memda, unmarked, pathB]);
  db.prepare("INSERT INTO conversation_projection_origins_v2(stable_key, origin) VALUES ('memda-owned', 'memda')").run();

  const { store, client } = fakeCtm({ count: 12 });
  await runConversationSubscriberOnce({ brain, client, maxPages: 1, pageLimit: 4 });
  assert.equal(readSubscriberState(brain).bootstrap.state, 'walking');
  const present = (key) => !!db.prepare('SELECT 1 FROM conversation_projection_v2 WHERE stable_key = ?').get(key);
  assert.ok(present('pathb-row'), 'path-B rows keep serving until the walk completes');

  await tickUntilDone(client, { pageLimit: 4 });
  assert.ok(present('memda-owned') && present('unmarked-plain'));
  assert.equal(present('pathb-row'), false, 'path-B removed once bootstrap is done');
  assert.equal(readSubscriberState(brain).pathb_cleanup_done, true);

  // A session-wide delete for every session id, including the memda row's.
  store.feed = () => ({
    ok: true, epoch: store.epoch, max_event_id: 3, max_delete_id: 3, more_deletes: false, events: [],
    deletes: ['session-0', 'session-1', 'session-2', 'plain-session'].map((session_id, i) => ({ delete_id: i + 1, session_id, stable_key: null })),
    next_event_id: 3, next_delete_id: 4, has_more: false,
  });
  await runConversationSubscriberOnce({ brain, client });
  assert.deepEqual(ctmRows(), []);
  assert.ok(present('memda-owned') && present('unmarked-plain'));
});

// shared-agent-memory live repair: a note registered against a subscriber-written
// CTM source is removed by the subscriber's OWN deletion paths — the same feed page, no second
// cleanup job.
//
// FIXTURE: the cited projection source must carry GENUINE owner
// custody, and the note must be the source's own words — a paraphrased body with a clipped quote is
// refused by the write door (`assertion_content_mismatch` / `assertion_not_in_source`). The fake CTM
// here carries no custody column, so this fixture stores the REAL binder's proof on the row the
// subscriber already wrote: one immutable journal row, `authority_revision` computed by the shared
// owner of that rule, bound to the projection item's OWN text and session with the shared fence —
// exactly the string shape the production snapshot path persists. No production module changes.
//
// The window MUST include the turn's assistant closure: `bindPromptOrigins` → `bindOne` →
// `closureFor` (packages/shared/agent-memory-source-binding.js:301-315) refuses a prompt whose assistant answer
// is not inside the read window (`unknownAuthority('window_unclosed')`), and an `unknown` entry is not
// owner proof — the resolver then refuses the source (`source_authority_unproved`), so the write is
// refused `invalid_evidence` and `written.ok` is false. Both sibling helpers that mint custody
// (helpers/conversation-projection-custody-contracts.js, helpers/agent-memory-projection-capture-contracts.js)
// carry that closure item for exactly this reason; so does this fixture.
const PROJECTION_SOURCE_ID = 'src-subscriber';
const PROJECTION_SOURCE_FINGERPRINT = 'd'.repeat(64);
const PROJECTION_PROVIDER = 'provider-subscriber';
// The assistant closure of the turn: it is a SPAN in the window the fixture read, not a stored row —
// the same shape both sibling helpers use.
const PROJECTION_ANSWER = 'the subscriber fixture answer';

// The one proved custody string for a subscriber-written row, or a hard failure (a refused window is a
// fixture defect, never a silently unproved source).
function proveSubscriberRow(row) {
  const sourceCursor = encodeSourceFence({
    v: 1, unit: 'byte', source_id: PROJECTION_SOURCE_ID,
    source_fingerprint: PROJECTION_SOURCE_FINGERPRINT, position: 0,
  });
  const journal = {
    origin_id: `o-${row.stable_key}`, ctm_session_id: row.session_id, provider_session_id: PROJECTION_PROVIDER,
    process_generation: 1, actor: 'owner', source: 'owner_ui', submission_id: null,
    text_sha256: sourceTextSha256(row.text), source_cursor: sourceCursor,
    coverage_epoch: `epoch-${row.stable_key}`, source_repository_id: null,
    source_memory_repository_id: null, matched_stable_key: null, created_at_ms: 7,
  };
  journal.authority_revision = computeAuthorityRevision(journal);
  const windowEnd = row.text.length + PROJECTION_ANSWER.length;
  const bound = bindPromptOrigins({
    items: [
      {
        stable_key: row.stable_key, kind: 'user_prompt', text: row.text,
        source_position_start: 0, source_position_end: row.text.length,
      },
      // The closure the binder pins the prompt's custody to (half-open [start, end), inside the window).
      {
        stable_key: `${row.stable_key}-answer`, kind: 'assistant_final', text: PROJECTION_ANSWER,
        source_position_start: row.text.length, source_position_end: windowEnd,
      },
    ],
    origins: [journal], window_complete: true, window_start: 0, window_end: windowEnd,
    position_unit: 'byte', source_id: PROJECTION_SOURCE_ID, source_fingerprint: PROJECTION_SOURCE_FINGERPRINT,
    ctm_session_id: row.session_id, provider_session_id: PROJECTION_PROVIDER,
  });
  if (bound.state !== 'ok') throw new Error(`the subscriber fixture window was refused: ${bound.reason}`);
  const entry = bound.entries.get(row.stable_key);
  if (entry.authority_json === undefined) throw new Error('the subscriber fixture minted no custody document');
  // A minted entry that is not PROVED is a FIXTURE defect, not a note that "should still write": the
  // resolver refuses a non-proved authority (`source_authority_unproved`), so name the state here
  // instead of letting the writer refuse with a bare `ok:false`.
  const proved = readStoredSourceAuthority(entry.authority_json, {
    stable_key: row.stable_key, text: row.text, ctm_session_id: row.session_id,
  });
  if (proved === null || proved.state !== 'proved' || !proved.origin || proved.origin.actor !== 'owner') {
    throw new Error(`the subscriber fixture custody is not an owner proof: ${proved === null ? 'unreadable' : proved.state}/${proved && proved.origin ? proved.origin.actor : 'no-actor'}`);
  }
  return entry.authority_json;
}

function writeNoteForItem(item) {
  const row = brain.getDb().prepare(
    'SELECT stable_key,session_id,turn_id,kind,text,visible,content_version'
    + ' FROM conversation_projection_v2 WHERE stable_key = ?',
  ).get(item.stableKey);
  const sourceId = `conversation-v2:${item.stableKey}`;
  // PRE-VERIFY the provenance ROUTING invariant with the REAL predicate the writer uses: a CTM-origin
  // projection is registered by memory/projection-artifacts.js#registerProjectionArtifact (which
  // re-checks the exact source/session/turn/revision below); anything else would take the canonical
  // Chat registrar and could never resolve. The row-level checks mirror that registrar's own gates so a
  // failure names the invariant instead of surfacing as `provenance_failed`.
  assert.equal(isCtmOriginProjection(brain.getDb(), sourceId), true,
    'the subscriber marked this projection origin=ctm, so the CTM-projection registrar owns it');
  assert.equal(Number(row.visible), 1, 'the cited projection row is visible');
  assert.equal(row.kind, 'user_prompt', 'the cited projection row is a user prompt');
  assert.ok(row.session_id && row.turn_id, 'the cited projection row has a session and a turn');
  brain.getDb().prepare(
    'UPDATE conversation_projection_v2 SET provenance = ?, authority_json = ? WHERE stable_key = ?',
  ).run('human', proveSubscriberRow(row), item.stableKey);
  return commitAgentMemory({
    action: 'remember',
    note: {
      key: 'subscriber-rule', type: 'preference',
      // A literal subspan of the assertion below — an invented summary is refused.
      summary: 'projectable text',
      // The WHOLE literal source paragraph: the note IS the owner's text, never a paraphrase of it.
      body: row.text, why: null, how_to_apply: null,
      scope: { kind: 'session', id: item.sessionId },
    },
    evidence: [{
      source_id: sourceId,
      // The authorizing quote IS the whole body: a clip can never authorize an assertion.
      revision: hashSourceContent(row.text), role: 'user', quote: row.text,
    }],
    context: { session_id: item.sessionId },
  });
}

const provenanceCount = (artifactId) => brain.getDb().prepare(
  "SELECT COUNT(*) AS n FROM conversation_artifact_provenance WHERE artifact_store='knowledge' AND artifact_id = ?",
).get(artifactId).n;

test('a null feed event removes the note registered against that exact CTM source', async () => {
  const { store, client } = fakeCtm({ count: 3 });
  await tickUntilDone(client);
  const item = makeItem(1);
  const written = writeNoteForItem(item);
  // The refusal reason is named in the failure output: a refused projection write is a FIXTURE defect
  // (custody/routing), never a reason to weaken the writer.
  assert.equal(written.ok, true, `the note must be written: ${JSON.stringify(written)}`);
  assert.equal(provenanceCount(written.id), 1);

  store.feed = () => ({
    ok: true, epoch: store.epoch, max_event_id: 7, max_delete_id: 0, deletes: [], more_deletes: false,
    events: [{ event_id: 7, change_kind: 'deleted', stable_key: item.stableKey, session_id: item.sessionId, visible: 0, item: null }],
    next_event_id: 7, next_delete_id: 0, has_more: false,
  });
  await runConversationSubscriberOnce({ brain, client });
  assert.equal(brain.getKnowledge(written.id), null, 'the note went with its source');
  assert.equal(provenanceCount(written.id), 0, 'and so did its lineage');
  assert.equal(brain.getDb().prepare('SELECT COUNT(*) AS n FROM conversation_sessions WHERE id = ?').get(item.sessionId).n, 0);
});

test('a corrected feed page and a re-bootstrap prune both remove the note with the source', async () => {
  const { store, client } = fakeCtm({ count: 4 });
  await tickUntilDone(client);

  // A source correction through the real feed: the quoted text moved, so the note cannot survive.
  const edited = makeItem(1, { text: 'edited text two' });
  const corrected = writeNoteForItem(makeItem(1));
  assert.equal(corrected.ok, true, `the note must be written: ${JSON.stringify(corrected)}`);
  store.feed = () => ({
    ok: true, epoch: store.epoch, max_event_id: 9, max_delete_id: 0, deletes: [], more_deletes: false,
    events: [{ event_id: 9, change_kind: 'corrected', stable_key: edited.stableKey, session_id: edited.sessionId, visible: 1, item: edited }],
    next_event_id: 9, next_delete_id: 0, has_more: false,
  });
  await runConversationSubscriberOnce({ brain, client });
  assert.equal(brain.getKnowledge(corrected.id), null);

  // A new epoch re-bootstraps; the walk holds this source's exact content under ANOTHER key, so the
  // stale row is a genuine duplicate of content the walk still projects -- prunable, and the note it
  // backed goes with it. (A source whose content the walk no longer holds anywhere would be KEPT.)
  const pruned = writeNoteForItem(makeItem(3));
  assert.equal(pruned.ok, true);
  store.epoch = 'epoch-2';
  store.items.delete(makeItem(3).stableKey);
  store.items.set('ctm-key-0003-twin', makeItem(3, { stableKey: 'ctm-key-0003-twin', positionKey: '00000301' }));
  await tickUntilDone(client);
  assert.equal(brain.getKnowledge(pruned.id), null);
  assert.equal(provenanceCount(pruned.id), 0);
});

test('a CTM item whose key is owned by a memda row is never written over it', async () => {
  const db = brain.getDb();
  commitConversationProjectionV2(db, [makeItem(1, { text: 'memda owned text' })]);
  db.prepare("INSERT INTO conversation_projection_origins_v2(stable_key, origin) VALUES (?, 'memda')").run(makeItem(1).stableKey);
  const { client } = fakeCtm({ count: 2 });
  await tickUntilDone(client);
  assert.equal(db.prepare('SELECT text FROM conversation_projection_v2 WHERE stable_key = ?').get(makeItem(1).stableKey).text, 'memda owned text');
  assert.equal(db.prepare('SELECT origin FROM conversation_projection_origins_v2 WHERE stable_key = ?').get(makeItem(1).stableKey).origin, 'memda');
});

test('ack cadence: two cursor-advancing ticks within ten minutes produce one ack; a throwing ack does not fail the tick', async () => {
  const { store, client } = fakeCtm({ count: 2 });
  store.maxEventId = 4;
  const t0 = 1_000_000_000_000;
  await tickUntilDone(client, { nowMs: t0 });
  assert.equal(store.acks.length, 1);
  assert.deepEqual(store.acks[0], { eventId: 4, deleteId: 0 });

  const advance = (to) => {
    store.feed = () => ({
      ok: true, epoch: store.epoch, max_event_id: to, max_delete_id: 0, deletes: [], more_deletes: false,
      events: [], next_event_id: to, next_delete_id: 0, has_more: false,
    });
  };
  advance(8);
  await runConversationSubscriberOnce({ brain, client, nowMs: t0 + 60_000 });
  assert.equal(store.acks.length, 1, 'within ten minutes');
  advance(12);
  store.ackThrows = true;
  const origWarn = console.warn;
  console.warn = () => {};
  let result;
  try {
    result = await runConversationSubscriberOnce({ brain, client, nowMs: t0 + 11 * 60_000 });
  } finally {
    console.warn = origWarn;
  }
  assert.equal(store.acks.length, 2);
  assert.equal(result.state, 'feed');
  assert.equal(readSubscriberState(brain).event_cursor, 12, 'cursor still committed');
  // The failed ack is retried on the next advancing tick.
  store.ackThrows = false;
  advance(13);
  await runConversationSubscriberOnce({ brain, client, nowMs: t0 + 11 * 60_000 + 1000 });
  assert.equal(store.acks.length, 3);
});

test('one tick commits at most 3 pages; the next tick resumes from the committed cursor, none re-processed or skipped', async () => {
  const { store, client } = fakeCtm({ count: 10 });
  const tick = () => runConversationSubscriberOnce({ brain, client, pageLimit: 1 }); // 10 pages available
  const itemCalls = () => store.calls.filter((call) => call[0] === 'items').map((call) => call[1]);

  const first = await tick();
  assert.equal(first.pages, 3);
  assert.equal(first.state, 'bootstrap');
  const afterFirst = readSubscriberState(brain).bootstrap.after_key;
  assert.equal(afterFirst, [...store.items.keys()].sort()[2], 'the cursor sits on the third page\'s last key');
  assert.equal(ctmRows().length, 3);

  const second = await tick();
  assert.equal(second.pages, 3);
  assert.equal(itemCalls()[3], afterFirst, 'tick 2 starts from the cursor tick 1 committed');
  assert.equal(ctmRows().length, 6);

  for (let i = 0; i < 6 && readSubscriberState(brain).bootstrap.state !== 'done'; i += 1) await tick();
  assert.equal(readSubscriberState(brain).bootstrap.state, 'done');
  const keys = [...store.items.keys()].sort();
  assert.deepEqual(ctmRows(), keys, 'every item applied');
  // Each snapshot page was requested exactly once, in order (afterKey = '' then each previous page's last key).
  assert.deepEqual(itemCalls().slice(0, 10), ['', ...keys.slice(0, 9)], 'no page re-fetched, none skipped');
});

test('a slow page source (6 s per page on the injected clock) stops the tick after 2 pages', async () => {
  const { store, client } = fakeCtm({ count: 10 });
  let now = 1_000_000;
  const slow = { ...client, async getConversationItems(args) { now += 6000; return client.getConversationItems(args); } };
  const result = await runConversationSubscriberOnce({ brain, client: slow, pageLimit: 1, clock: () => now });
  assert.equal(result.pages, 2, '6 s + 6 s crosses the 10 s ceiling before a third page starts');
  assert.equal(ctmRows().length, 2);
  assert.equal(store.calls.filter((call) => call[0] === 'items').length, 2);
  assert.equal(readSubscriberState(brain).bootstrap.after_key, [...store.items.keys()].sort()[1], 'the next tick resumes after page 2');
});

// ── TRUSTED PROJECTION CUSTODY ────────────────────────────
// One cohesive helper, registered ONCE here (criterion 8) with this file's own runner wiring and its
// real temp-brain fixture, so the custody contracts add no `.test.js` file and no second runner wiring.
// The helper owns no hooks of its own: this file's per-test `openBrain()` isolation is what it runs on.
const { registerConversationProjectionCustodyContracts } = require('./helpers/conversation-projection-custody-contracts');
registerConversationProjectionCustodyContracts({ test, assert, brain, openBrain });
