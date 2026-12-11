'use strict';

// unit coverage for the render-faithful, versioned phone transcript cache in public/m/private-cache.js.
//
// A cached row, rendered, classifies and folds exactly like the server row it came from —
//   messageOrigin(normalize(row)) deep-equals messageOrigin(row) for every origin class, the fold gives
//   the same entry types, and timestamps survive (a row with none gets none).
// A v1 key present before the first access is removed and never painted.
// A setItem that always throws QuotaExceededError removes the session's entry and returns false.
// Optimistic, live-tail and provisional rows are never written.
// Entry shape: readDetailTimelineEntry returns the etag/windowSig that were persisted.
//
// The module is dual-mode (module.exports for node), and the classifier (public/js/core/message-origin.js)
// plus the fold (public/js/core/turn-activity-fold.js) are loaded the way the phone page loads them:
// the fold resolves `messageOrigin` off the global the classifier publishes, so it is set here first.

const test = require('node:test');
const assert = require('node:assert/strict');

const MessageOrigin = require('../public/js/core/message-origin.js');
globalThis.messageOrigin = MessageOrigin.messageOrigin;
globalThis.MessageOrigin = MessageOrigin;
const TurnActivityFold = require('../public/js/core/turn-activity-fold.js');
const ProviderUserContextPatterns = require('../public/js/core/provider-user-context-patterns.js');
const { createMobilePrivateCache } = require('../public/m/private-cache.js');

// ── The app's own dependencies, copied verbatim from public/m/app.js so the test does not
// re-implement the phone's row shape (app.js:10330 messageText, :9651 mobileReviewRole,
// :8522 shouldSuppressTimelineMessage, :8539 timelineTimestampRaw, :8497 optimistic, :8505 durable). ──
function messageText(item) {
  if (item == null) return '';
  if (typeof item === 'string') return item;
  const direct = item.text ?? item.message ?? item.summary ?? item.output;
  if (typeof direct === 'string') return direct;
  const content = item.content ?? item.data?.content ?? item.data?.text ?? item.data?.message;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (typeof part === 'string') return part;
      return part?.text || part?.content || part?.message || '';
    }).filter(Boolean).join('\n');
  }
  if (content && typeof content === 'object') return content.text || content.message || '';
  return '';
}
function mobileReviewRole(item) {
  const data = item?.data || {};
  const raw = String(item?.role || item?.eventType || data.type || item?.type || '').toLowerCase();
  if (raw === 'user' || raw === 'human' || raw === 'phone') return 'user';
  if (raw === 'summary') return 'summary';
  if (raw === 'system' || raw.includes('tool') || raw.includes('activity')) return 'system';
  return 'assistant';
}
function timelineTimestampRaw(item) {
  if (!item || typeof item !== 'object') return item;
  for (const key of ['timestamp', 'created_at', 'createdAt', 'time', 'ts']) {
    if (item[key] != null && item[key] !== '') return item[key];
  }
  const data = item.data && typeof item.data === 'object' ? item.data : null;
  if (data) {
    for (const key of ['timestamp', 'created_at', 'createdAt', 'time', 'ts']) {
      if (data[key] != null && data[key] !== '') return data[key];
    }
  }
  return '';
}
function isOptimisticPhoneTimelineMessage(item) {
  const data = item?.data || {};
  const id = String(item?.uuid || data.uuid || item?.eventId || data.eventId || item?.parentUuid || data.parentUuid || '');
  return /^phone-(?:queued|sent|outbox|submission)-/.test(id);
}
function isProviderGeneratedUserContext(text) {
  const cleaned = String(text || '').trim();
  if (!cleaned) return false;
  const patterns = ProviderUserContextPatterns.PROVIDER_GENERATED_USER_CONTEXT_PATTERNS;
  if (ProviderUserContextPatterns.TURN_ABORTED_PATTERN.test(cleaned)) return true;
  return patterns.some((pattern) => pattern.test(cleaned));
}
function shouldSuppressTimelineMessage(item, text = messageText(item)) {
  return mobileReviewRole(item) === 'user' && isProviderGeneratedUserContext(text);
}
function durableTranscriptMessages(messages = []) {
  return (Array.isArray(messages) ? messages : []).filter((item) => !isOptimisticPhoneTimelineMessage(item));
}

/** A cache over a Map-backed store, exactly like tests/mobile-skill-picker.test.js builds one. */
function makeHarness(options = {}) {
  const store = new Map();
  const lease = { id: 'lease-phone-private-cache' };
  const renders = [];
  const storage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => {
      const shouldFail = typeof options.failSetItem === 'function' ? options.failSetItem(key, value) : options.failSetItem === true;
      if (shouldFail) throw new DOMException('simulated quota', 'QuotaExceededError');
      store.set(key, String(value));
    },
    removeItem: (key) => { store.delete(key); },
  };
  const cache = createMobilePrivateCache({
    state: {},
    getCapturedStorage: () => ({ lease, storage }),
    isCurrent: (candidate) => candidate === lease,
    dependencies: {
      isOptimisticPhoneTimelineMessage, messageText, shouldSuppressTimelineMessage,
      mobileReviewRole, timelineTimestampRaw, durableTranscriptMessages,
      renderMessages: (messages, opts) => renders.push({ messages, opts }),
    },
  });
  return { cache, store, renders, storage };
}

// ── fixtures: one row per messageOrigin class ────────────────────────────────────────────────
const OWNER_PROMPT = {
  role: 'user', kind: 'user_prompt', provenance: 'human', type: 'user_prompt',
  text: 'Please make the flaky test deterministic.', timestamp: '2026-11-28T09:00:00.000Z',
  stableKey: 'sk-owner', uuid: 'uuid-owner',
};
const PEER_SESSION_ASK = {
  role: 'user', kind: 'context_note', provenance: 'peer',
  text: '<session-ask id="x" from="y">Can you take the cache task?</session-ask>',
  timestamp: '2026-11-28T09:01:00.000Z', stableKey: 'sk-peer',
};
const AUTOMATION_UPDATE = {
  role: 'user', kind: 'user_prompt', provenance: 'human',
  text: '[program lane] 2 updates\n- one\n- two', timestamp: '2026-11-28T09:02:00.000Z',
  automation: { sender: 'ctm', kind: 'program_update' }, stableKey: 'sk-automation',
};
const HARNESS_NOTICE = {
  role: 'user', kind: 'context_note', provenance: 'harness_context',
  text: '<recommended_plugins>\n- a plugin\n</recommended_plugins>', timestamp: '2026-11-28T09:03:00.000Z',
  stableKey: 'sk-harness',
};
const ASSISTANT_REPLY = {
  role: 'assistant', kind: 'assistant_final', final: true,
  text: 'Done — the test is deterministic now.', timestamp: '2026-11-28T09:04:00.000Z',
  stableKey: 'sk-reply', createdAtMs: 1764315840000,
};
const ALL_ROWS = [OWNER_PROMPT, PEER_SESSION_ASK, AUTOMATION_UPDATE, HARNESS_NOTICE, ASSISTANT_REPLY];

test('messageOrigin(normalize(row)) deep-equals messageOrigin(row) for every origin class', () => {
  const { cache } = makeHarness();
  for (const row of ALL_ROWS) {
    const cached = cache.normalizeCachedTimelineMessage(row);
    assert.ok(cached, `row ${JSON.stringify(row.text).slice(0, 40)} normalizes`);
    assert.deepEqual(MessageOrigin.messageOrigin(cached), MessageOrigin.messageOrigin(row),
      `classification matches for ${JSON.stringify(row.text).slice(0, 40)}`);
  }
  // The three rows the v1 cache misread now read as the session's, not the owner's.
  assert.deepEqual(MessageOrigin.messageOrigin(cache.normalizeCachedTimelineMessage(PEER_SESSION_ASK)), { origin: 'session', kind: 'ctm_update', sender: 'session ask', needsOwner: false });
  assert.equal(MessageOrigin.messageOrigin(cache.normalizeCachedTimelineMessage(AUTOMATION_UPDATE)).origin, 'session');
  assert.deepEqual(MessageOrigin.messageOrigin(cache.normalizeCachedTimelineMessage(HARNESS_NOTICE)), { origin: 'system', kind: 'harness', sender: 'notices', needsOwner: false });
});

test('type is the server value (item.type ?? item.kind ?? role), never the role', () => {
  const { cache } = makeHarness();
  assert.equal(cache.normalizeCachedTimelineMessage(PEER_SESSION_ASK).type, 'context_note');
  assert.equal(cache.normalizeCachedTimelineMessage(HARNESS_NOTICE).type, 'context_note');
  assert.equal(cache.normalizeCachedTimelineMessage(OWNER_PROMPT).type, 'user_prompt');
  const bare = { role: 'assistant', text: 'no kind or type here' };
  assert.equal(cache.normalizeCachedTimelineMessage(bare).type, 'assistant');
});

test('the kept classifier fields survive the round trip', () => {
  const { cache } = makeHarness();
  const peer = cache.normalizeCachedTimelineMessage(PEER_SESSION_ASK);
  assert.equal(peer.kind, 'context_note');
  assert.equal(peer.provenance, 'peer');
  const automation = cache.normalizeCachedTimelineMessage(AUTOMATION_UPDATE);
  assert.deepEqual(automation.automation, { sender: 'ctm', kind: 'program_update' });
  // metadata is bounded to the two classifier keys; an unrelated key is dropped.
  const withMeta = cache.normalizeCachedTimelineMessage({
    role: 'user', kind: 'context_note', provenance: 'peer', text: 'peer note',
    metadata: { automation: { sender: 'session' }, provenanceLabel: 'queue(session)', turnId: 'turn-9', secret: 'x'.repeat(50) },
  });
  assert.deepEqual(withMeta.metadata, { automation: { sender: 'session' }, provenanceLabel: 'queue(session)' });
});

test('timestamps survive unchanged, and a row with no timestamp gets none', () => {
  const { cache } = makeHarness();
  for (const row of ALL_ROWS) assert.equal(cache.normalizeCachedTimelineMessage(row).timestamp, row.timestamp);
  const noTime = cache.normalizeCachedTimelineMessage({ role: 'assistant', text: 'no timestamp at all' });
  assert.equal(Object.hasOwn(noTime, 'timestamp'), false);
  // ...and the normalizer never invents one (the v1 `new Date()` stamp).
  assert.equal(JSON.stringify(noTime).includes('T'), false);
});

test('the fold gives the same entry types for the cached list and the server list', () => {
  const { cache } = makeHarness();
  // The renderer's turn-body walker turns rows into ordered entries by kind (app.js
  // renderMobileConversationTurns -> MR.buildTurns._turnBucketFor, 02-functions.js:275-286).
  const entryOf = (record) => {
    const kind = String(record.kind || '');
    const type = kind === 'context_note' || kind === 'assistant_context_summary' || kind === 'compact_summary'
      ? 'context' : (kind === 'assistant_reasoning' || kind === 'reasoning_hidden' ? 'reasoning' : 'responses');
    return { type, record };
  };
  const project = (rows) => TurnActivityFold.foldTurnActivity(rows.map(entryOf)).map((entry) => (
    entry.type === 'activity' ? { type: 'activity', header: entry.header } : { type: entry.type, latestReply: entry.latestReply === true }
  ));
  const server = project(ALL_ROWS);
  const cached = project(ALL_ROWS.map((row) => cache.normalizeCachedTimelineMessage(row)));
  assert.deepEqual(cached, server);
  // The fold really did fold a tail (a peer note + harness notice after the owner prompt), kept the
  // latest real reply out of the strip and counted the machine rows.
  assert.deepEqual(server.map((entry) => entry.type), ['responses', 'activity', 'responses']);
  assert.equal(server[2].latestReply, true);
  assert.equal(server[1].header.messages, 2);
  assert.equal(server[1].header.replies, 1);
});

test('a v1 key present before the first access is removed and never returned', () => {
  const { cache, store } = makeHarness();
  store.set('detailTimeline.v1', JSON.stringify({
    version: 1, updatedAt: Date.now(),
    sessions: [{ sessionId: 's1', updatedAt: Date.now(), messages: [{ role: 'user', text: 'stale v1 row', timestamp: '2026-01-01T00:00:00.000Z' }] }],
  }));
  assert.equal(cache.readDetailTimelineEntry('s1'), null, 'v1 is never read');
  assert.equal(store.has('detailTimeline.v1'), false, 'the v1 key is removed on first access');
  assert.deepEqual(cache.readDetailTimelineCache(), { sessions: [] });
  // A restore paints nothing from v1 either.
  assert.deepEqual(cache.restoreDetailTimelineSnapshot({ id: 's1' }), { restored: false, etag: null });
});

test('the bare (un-namespaced) v1 key is removed too', () => {
  const { cache } = makeHarness();
  const removed = [];
  const previous = globalThis.localStorage;
  globalThis.localStorage = { removeItem: (key) => { removed.push(key); }, getItem: () => null, setItem: () => {} };
  try {
    cache.readDetailTimelineCache();
    cache.readDetailTimelineCache();
  } finally {
    if (previous === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previous;
  }
  assert.deepEqual(removed, ['detailTimeline.v1'], 'the bare v1 key is removed exactly once');
});

test('a setItem that always throws QuotaExceededError removes the entry and returns false', () => {
  const harness = makeHarness();
  const { cache, store } = harness;
  const row = { role: 'user', kind: 'user_prompt', provenance: 'human', text: 'durable row', timestamp: '2026-11-28T09:00:00.000Z' };
  assert.equal(cache.persistDetailTimelineSnapshot('s1', [row], { etag: '"sm1-one"' }), true);
  const key = [...store.keys()].find((name) => name.includes('detailTimeline.v2'));
  assert.ok(key, 'the v2 key exists after a normal write');
  assert.ok(cache.readDetailTimelineEntry('s1'));

  // Every setItem now throws: the write cannot store the new entry after halving.
  const failing = makeHarness({ failSetItem: true });
  failing.store.set(key, store.get(key));
  assert.equal(failing.cache.persistDetailTimelineSnapshot('s1', [row], { etag: '"sm1-two"' }), false);
  assert.equal(failing.cache.readDetailTimelineEntry('s1'), null, "the session's entry is gone");
  assert.equal([...failing.store.keys()].includes(key), false, 'the stale v2 key was removed');
});

test('optimistic, live-tail and provisional rows are never persisted', () => {
  const { cache } = makeHarness();
  const optimistic = { uuid: 'phone-queued-1', role: 'user', text: 'optimistic phone prompt', timestamp: '2026-11-28T09:00:00.000Z' };
  const provisional = { role: 'assistant', text: 'provisional final reply', metadata: { provisional: true }, timestamp: '2026-11-28T09:01:00.000Z' };
  const liveTail = { role: 'assistant', text: 'live terminal tail', source: 'terminal-tail', metadata: { provisional: true }, timestamp: '2026-11-28T09:02:00.000Z' };
  const liveActivity = { role: 'system', text: 'Memda is working on this prompt.', liveActivity: true, timestamp: '2026-11-28T09:03:00.000Z' };
  const durable = { role: 'assistant', text: 'durable answer', timestamp: '2026-11-28T09:04:00.000Z' };

  for (const row of [optimistic, provisional, liveTail, liveActivity]) {
    assert.equal(cache.normalizeCachedTimelineMessage(row), null, `not normalized: ${row.text}`);
  }
  cache.persistDetailTimelineSnapshot('s1', [optimistic, provisional, liveTail, liveActivity, durable]);
  const entry = cache.readDetailTimelineEntry('s1');
  assert.deepEqual(entry.messages.map((message) => message.text), ['durable answer']);
});

test('entry shape: readDetailTimelineEntry returns the etag and windowSig that were persisted', () => {
  const { cache } = makeHarness();
  const row = { role: 'user', kind: 'user_prompt', provenance: 'human', text: 'durable row', timestamp: '2026-11-28T09:00:00.000Z' };
  assert.equal(cache.persistDetailTimelineSnapshot('s1', [row], { etag: '"sm1-abc"', windowSig: 'w:12:4' }), true);
  const entry = cache.readDetailTimelineEntry('s1');
  assert.equal(entry.etag, '"sm1-abc"');
  assert.equal(entry.windowSig, 'w:12:4');
  assert.ok(entry.savedAt > 0);
  assert.equal(entry.messages.length, 1);
  assert.equal(entry.messages[0].kind, 'user_prompt');
  // A caller that passes no third argument still works, with a null etag.
  assert.equal(cache.persistDetailTimelineSnapshot('s2', [row]), true);
  assert.equal(cache.readDetailTimelineEntry('s2').etag, null);
  assert.equal(cache.readDetailTimelineEntry('nope'), null);
});

test('restore: returns {restored, etag} and paints the cache with persist:false', () => {
  const { cache, renders } = makeHarness();
  const row = { role: 'user', kind: 'user_prompt', provenance: 'human', text: 'durable row', timestamp: '2026-11-28T09:00:00.000Z' };
  cache.persistDetailTimelineSnapshot('s1', [row], { etag: '"sm1-xyz"' });
  renders.length = 0;
  const result = cache.restoreDetailTimelineSnapshot({ id: 's1' }, { forceBottom: false });
  assert.deepEqual(result, { restored: true, etag: '"sm1-xyz"' });
  assert.equal(renders.length, 1);
  assert.equal(renders[0].opts.persist, false);
  assert.equal(renders[0].opts.forceBottom, false);
  assert.equal(renders[0].messages[0]._fromDetailCache, true);
  assert.equal(renders[0].messages[0].kind, 'user_prompt');
  // forceBottom defaults to true, and an unknown session restores nothing.
  renders.length = 0;
  assert.equal(cache.restoreDetailTimelineSnapshot({ id: 's1' }).restored, true);
  assert.equal(renders[0].opts.forceBottom, true);
  assert.deepEqual(cache.restoreDetailTimelineSnapshot({ id: 'missing' }), { restored: false, etag: null });
});
