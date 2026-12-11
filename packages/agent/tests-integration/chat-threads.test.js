'use strict';

// Chat threads, each with its sources and its stop reason.
//
//   The migration-95 backfill over a legacy brain yields exactly the
//          five expected threads and re-runs as a no-op;
//   The three /api/memda/chat/threads routes plus the history route's
//          required session_id, driven through the real route handler over the
//          real brain;
//   A stubbed-provider turn that calls search_memories stores its
//          provenance, and a turn that trips the tool cap stores
//          stop_reason='tool_budget'.
//
// The brain is a real one on a temp path (the same shape chat.test.js uses), so
// every assertion below runs against the shipped store, its owner-write path,
// and the real route dispatch — no hand-rolled doubles for the behaviour under
// test.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const chatThreadStore = require('../brain/chat-thread-store');
const { handleMemdaChatApi } = require('../http/chat-api');
const { processInboundMessage } = require('../slack/inbound/lanes');
const { drainDrafts } = require('../slack/inbound/draft');

let testDataDir;
let testDbDir;
let brain;
let restoreCtmPermissionBridgeStub;

function call(method, pathname, body) {
  return new Promise((resolve) => {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
    req.method = method;
    req.headers = { 'content-type': 'application/json' };
    const res = {
      statusCode: 200,
      writeHead(code) { this.statusCode = code; },
      end(chunk) { resolve({ status: this.statusCode, body: chunk ? JSON.parse(String(chunk)) : null }); },
    };
    const handled = handleMemdaChatApi(req, res, new URL(`http://localhost${pathname}`), {
      brain,
      ensureBrainInit: () => true,
    });
    if (!handled) resolve({ status: 404, body: null });
  });
}

function seedLegacyConversation({ id, content, createdAt }) {
  brain.getDb().prepare(`
    INSERT INTO chat_messages (id, role, content, channel, session_id, created_at)
    VALUES (?, 'user', ?, 'ctm', ?, ?)
  `).run(`msg-${id}`, content, id, createdAt);
}

describe('chat threads', () => {
  before(() => {
    testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-chat-threads-data-'));
    testDbDir = fs.mkdtempSync(path.join(testDataDir, 'db-'));
    process.env.MEMDA_DATA_DIR = testDataDir;
    process.env.MEMDA_SESSION_DIR = path.join(testDataDir, 'sessions');
    process.env.CODEX_HOME = path.join(testDataDir, 'codex-home');
    // chat.js refuses to run against the embedded brain inside CTM unless this is
    // set; the hermetic env has no CTM, so the embedded brain IS the brain.
    process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
    brain = require('../brain.js');
    brain.initDb(path.join(testDbDir, 'test-brain.db'));
    brain.setOwner('name', 'TestOwner');
    restoreCtmPermissionBridgeStub = require('../tests/helpers/ctm-permission-bridge-stub')
      .installCtmPermissionBridgeStub();
  });

  after(() => {
    try { restoreCtmPermissionBridgeStub(); } catch { /* expected: the stub restore is best-effort during teardown */ }
    try { brain.closeDb(); } catch { /* expected: the db may already be closed by a failed before() */ }
    try { fs.rmSync(testDataDir, { recursive: true, force: true }); } catch { /* expected: temp-root cleanup is best-effort */ }
  });

  it('the migration-95 backfill writes exactly the five legacy threads and re-runs as a no-op', () => {
    const db = brain.getDb();
    // Legacy brains predate chat_threads; drop whatever the fresh-install
    // schema-ensures seed left so the backfill is the only writer here.
    db.prepare('DELETE FROM chat_threads').run();
    seedLegacyConversation({ id: 'plain-session', content: 'Plan the launch checklist for next week', createdAt: '2026-01-02 03:04:05' });
    seedLegacyConversation({ id: 'review-ctm-42', content: 'Review this diff', createdAt: '2026-01-03 03:04:05' });
    seedLegacyConversation({ id: 'slack-T1-C1-1.2', content: 'Slack thread body', createdAt: '2026-01-04 03:04:05' });
    seedLegacyConversation({ id: 'slack-legacy', content: 'Legacy slack thread body', createdAt: '2026-01-05 03:04:05' });
    const slackThread = db.prepare(`
      INSERT INTO slack_threads (id, channel_id, thread_ts, session_id, last_activity)
      VALUES (?, ?, ?, ?, ?)
    `);
    slackThread.run('st-1', 'C1', '1.2', 'slack-T1-C1-1.2', '2026-01-04T03:04:05Z');
    slackThread.run('st-2', 'CHAN-LEGACY', '9.9', 'slack-legacy', '2026-01-05T03:04:05Z');

    const first = chatThreadStore.backfillChatThreads(db);
    assert.deepEqual(first, { inserted: 5, total: 5 });

    const rows = db.prepare('SELECT * FROM chat_threads ORDER BY id').all();
    assert.equal(rows.length, 5);
    const byId = new Map(rows.map((row) => [row.id, row]));
    assert.deepEqual([...byId.keys()].sort(), [
      'default', 'plain-session', 'review-ctm-42', 'slack-T1-C1-1.2', 'slack-legacy',
    ]);
    assert.deepEqual([...new Set(rows.map((row) => row.kind))].sort(), ['chat', 'home', 'review', 'slack']);

    // Home is always there, even with zero messages, titled 'Home' and pinned-eligible.
    assert.equal(byId.get('default').kind, 'home');
    assert.equal(byId.get('default').title, 'Home');
    // A plain conversation is 'chat' with no ref, titled by its first user message.
    assert.equal(byId.get('plain-session').kind, 'chat');
    assert.equal(byId.get('plain-session').ref, null);
    assert.equal(byId.get('plain-session').title, 'Plan the launch checklist for next week');
    // review-<ctmSessionId> carries the CTM session id as its ref.
    assert.equal(byId.get('review-ctm-42').kind, 'review');
    assert.equal(byId.get('review-ctm-42').ref, 'ctm-42');
    // A slack session whose id parses gets team:channel:thread_ts from the id.
    assert.equal(byId.get('slack-T1-C1-1.2').kind, 'slack');
    assert.equal(byId.get('slack-T1-C1-1.2').ref, 'T1:C1:1.2');
    // ...and one whose id does NOT parse takes `<team>:<channel>:<thread_ts>` from
    // the authoritative slack_threads row, with an empty team.
    assert.equal(byId.get('slack-legacy').kind, 'slack');
    assert.equal(byId.get('slack-legacy').ref, ':CHAN-LEGACY:9.9');

    // created_at_ms/updated_at_ms come from the messages' min/max timestamps.
    assert.ok(byId.get('plain-session').created_at_ms > 0);
    assert.equal(byId.get('plain-session').created_at_ms, byId.get('plain-session').updated_at_ms);

    // Idempotent: a second run inserts nothing and moves no timestamp.
    const before = rows.map((row) => `${row.id}:${row.updated_at_ms}`).join('|');
    const second = chatThreadStore.backfillChatThreads(db);
    assert.deepEqual(second, { inserted: 0, total: 5 });
    const after2 = db.prepare('SELECT * FROM chat_threads ORDER BY id').all()
      .map((row) => `${row.id}:${row.updated_at_ms}`).join('|');
    assert.equal(after2, before);
  });

  it('GET/POST/PATCH /api/memda/chat/threads and the history session_id requirement', async () => {
    const created = await call('POST', '/api/memda/chat/threads', { title: 'A brand new chat' });
    assert.equal(created.status, 200);
    assert.ok(created.body.thread.id.startsWith('chat-'), created.body.thread.id);
    assert.equal(created.body.thread.kind, 'chat');
    assert.equal(created.body.thread.title, 'A brand new chat');

    // Only 'chat' is client-creatable.
    const rejected = await call('POST', '/api/memda/chat/threads', { title: 'nope', kind: 'review' });
    assert.equal(rejected.status, 400);

    const listed = await call('GET', '/api/memda/chat/threads', null);
    assert.equal(listed.status, 200);
    const ids = listed.body.threads.map((thread) => thread.id);
    assert.ok(ids.includes(created.body.thread.id));
    assert.ok(ids.includes('default'));
    // default sorts first (Home is pinned by position, not by the pinned column).
    assert.equal(ids[0], 'default');

    // Patch: rename + pin.
    const patched = await call('PATCH', `/api/memda/chat/threads/${encodeURIComponent(created.body.thread.id)}`, {
      title: 'Renamed chat', pinned: true,
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.thread.title, 'Renamed chat');
    assert.equal(patched.body.thread.pinned, 1);

    // Home may be renamed but never archived.
    const renameHome = await call('PATCH', '/api/memda/chat/threads/default', { title: 'Home base' });
    assert.equal(renameHome.status, 200);
    assert.equal(renameHome.body.thread.kind, 'home');
    const archiveHome = await call('PATCH', '/api/memda/chat/threads/default', { archived: true });
    assert.equal(archiveHome.status, 409);

    // An unknown id is a 404, not a silent create.
    const missing = await call('PATCH', '/api/memda/chat/threads/chat-does-not-exist', { pinned: true });
    assert.equal(missing.status, 404);

    // Archive hides the row unless include_archived=1.
    const archived = await call('PATCH', `/api/memda/chat/threads/${encodeURIComponent(created.body.thread.id)}`, { archived: true });
    assert.equal(archived.status, 200);
    assert.equal(archived.body.thread.archived, true);
    const visible = await call('GET', '/api/memda/chat/threads', null);
    assert.ok(!visible.body.threads.map((t) => t.id).includes(created.body.thread.id));
    const withArchived = await call('GET', '/api/memda/chat/threads?include_archived=1', null);
    assert.ok(withArchived.body.threads.map((t) => t.id).includes(created.body.thread.id));

    // /chat/history demands an explicit session_id (no silent 'default').
    const noSession = await call('GET', '/api/memda/chat/history', null);
    assert.equal(noSession.status, 400);
    assert.equal(noSession.body.error, 'session_id required');
    const withSession = await call('GET', '/api/memda/chat/history?session_id=plain-session', null);
    assert.equal(withSession.status, 200);
    assert.ok(Array.isArray(withSession.body.data));
  });

  it('a turn that calls search_memories stores its source; a tool-budget turn stores stop_reason=tool_budget', async () => {
    const chatModule = require('../chat.js');
    const sessionId = `chat-sources-${Date.now()}`;
    brain.insertMemory({
      content: 'The launch checklist lives in the shared drive for the spring release',
      source: 'notes',
      source_id: 'sources-memory-1',
      memory_type: 'note',
      timestamp: '2026-02-01T10:00:00.000Z',
    });
    let turn = 0;
    chatModule._setClient({
      type: 'openai',
      async chat() {
        turn += 1;
        if (turn === 1) {
          return {
            content: 'Let me look that up.',
            toolCalls: [{ id: 'call-1', name: 'search_memories', input: { query: 'launch checklist' } }],
            stopReason: 'tool_use',
            model: 'gpt-5.6-sol',
            provider: 'openai',
          };
        }
        return { content: 'Here is the answer.', toolCalls: [], stopReason: 'end_turn', model: 'gpt-5.6-sol', provider: 'openai' };
      },
    });
    try {
      await chatModule.chat('What is on the launch checklist?', { session_id: sessionId });
      const rows = brain.listChatMessagesWithParts({ session_id: sessionId, limit: 50 });
      const assistant = rows.filter((row) => row.role === 'assistant');
      assert.ok(assistant.length >= 1);
      const sources = assistant.flatMap((row) => row.context_sources || []);
      assert.ok(sources.length >= 1, 'the search_memories result must contribute at least one source');
      assert.ok(sources.every((source) => source.type && source.id && source.label));
      assert.ok(sources.some((source) => source.via === 'tool:search_memories'));
      // Nothing from the memory BODY leaks into the provenance record.
      assert.ok(!JSON.stringify(sources).includes('shared drive'));
    } finally {
      chatModule._setClient(null);
    }

    // Trip the tool cap on the first tool turn: the run must record 'tool_budget'.
    turn = 0;
    const budgetSessionId = `budget-turn-${Date.now()}`;
    chatModule._setClient({
      type: 'openai',
      async chat() {
        turn += 1;
        if (turn === 1) {
          return {
            content: 'Looking it up.',
            toolCalls: [{ id: 'call-1', name: 'search_memories', input: { query: 'launch checklist' } }],
            stopReason: 'tool_use',
            model: 'gpt-5.6-sol',
            provider: 'openai',
          };
        }
        return { content: 'Done.', toolCalls: [], stopReason: 'end_turn', model: 'gpt-5.6-sol', provider: 'openai' };
      },
    });
    try {
      await chatModule.chat('What is on the launch checklist?', { session_id: budgetSessionId, maxToolCalls: 1 });
      const rows = brain.listChatMessagesWithParts({ session_id: budgetSessionId, limit: 50 });
      const assistant = rows.filter((row) => row.role === 'assistant');
      assert.ok(assistant.length >= 1);
      assert.equal(assistant[assistant.length - 1].stop_reason, 'tool_budget');
    } finally {
      chatModule._setClient(null);
    }
  });

  it('a default-titled thread takes its first real title; a set title and Home never change', () => {
    const created = brain.createChatThread({});
    assert.equal(created.title, 'New chat');
    brain.ensureChatThread({ id: created.id, title: 'first question about the garden' });
    assert.equal(brain.listChatThreads({ includeArchived: true }).find(t => t.id === created.id).title, 'first question about the garden');
    brain.ensureChatThread({ id: created.id, title: 'a later message' });
    assert.equal(brain.listChatThreads({ includeArchived: true }).find(t => t.id === created.id).title, 'first question about the garden', 'a set title stays');
    const homeBefore = brain.listChatThreads({ includeArchived: true }).find(t => t.id === 'default').title;
    brain.ensureChatThread({ id: 'default', title: 'hello from home' });
    assert.equal(brain.listChatThreads({ includeArchived: true }).find(t => t.id === 'default').title, homeBefore, 'a message never retitles Home');
    const slackId = 'slack-T0FIXTURE-D0FIXTURE-1700000000.000100';
    brain.ensureChatThread({ id: slackId, title: 'Slack DM from U0FIXTURE', kind: 'slack' });
    brain.ensureChatThread({ id: slackId, title: 'Draft a reply from the owner to the Slack message' });
    assert.equal(brain.listChatThreads({ includeArchived: true }).find(t => t.id === slackId).title, 'Slack DM from U0FIXTURE', 'the inbound title survives the draft turn');
  });

  // -------------------------------------------------------------------------
  // One chat
  // thread per DM CHANNEL, and the draft turn takes its session from the inbox item
  // the lane wrote (so the two derivations can never disagree again).
  // -------------------------------------------------------------------------
  describe('one Slack DM thread per channel', () => {
    const TEAM = 'T0FIXTURE';
    const SELF = 'U0FIXTURE';
    const OTHER = 'U1FIXTURE';
    const DM = 'D0FIXTURE';
    const CHANNEL = 'C0FIXTURE';
    const ROOT_TS = '1799998000.000001';
    const db = () => brain.getDb();
    const writer = () => (method, args = []) => brain[method](...args);

    it('two top-level DMs in one DM channel share one chat_threads row, with two inbox items and two ledger rows', async () => {
      const ctx = { team: TEAM, self: SELF, config: { auto_draft: true }, write: writer() };
      const first = await processInboundMessage(ctx, {
        ts: '1799999001.000001', user: OTHER, username: 'Fixture Person', text: 'first dm', channel: { id: DM, name: 'direct message' },
      }, { lane: 'dms', channelId: DM });
      const second = await processInboundMessage(ctx, {
        ts: '1799999002.000001', user: OTHER, username: 'Fixture Person', text: 'second dm', channel: { id: DM, name: 'direct message' },
      }, { lane: 'dms', channelId: DM });
      assert.deepEqual([first.added, second.added], [true, true]);

      const threads = db().prepare("SELECT * FROM chat_threads WHERE id = ?").all(`slack-${TEAM}-${DM}`);
      assert.equal(threads.length, 1, 'one DM channel is one conversation');
      assert.equal(threads[0].kind, 'slack');
      assert.equal(threads[0].title, 'Fixture Person', 'titled by the sender, not by the message');
      // The inbox items keep their own per-message titles; both file under the channel session.
      const items = db().prepare("SELECT * FROM inbox_items WHERE kind = 'slack_message' ORDER BY created_at_ms, dedupe_key").all();
      assert.equal(items.length, 2);
      assert.deepEqual(items.map((i) => i.thread_id), [`slack-${TEAM}-${DM}`, `slack-${TEAM}-${DM}`]);
      assert.deepEqual([...new Set(items.map((i) => i.title))], ['Slack DM from Fixture Person']);
      assert.equal(db().prepare('SELECT COUNT(*) AS n FROM channel_message_events WHERE conversation_id = ?').get(DM).n, 2);
    });

    it('a threaded DM reply and a mention keep their per-thread session ids', async () => {
      const ctx = { team: TEAM, self: SELF, config: { auto_draft: false }, write: writer() };
      await processInboundMessage(ctx, {
        ts: '1799999003.000001', thread_ts: ROOT_TS, user: OTHER, username: 'Fixture Person', text: 'a threaded dm',
        channel: { id: DM, name: 'direct message' },
      }, { lane: 'dms', channelId: DM });
      await processInboundMessage(ctx, {
        ts: '1799999004.000001', user: OTHER, username: 'Fixture Person', text: 'a mention',
        channel: { id: CHANNEL, name: 'general' },
      }, { lane: 'mentions', channelId: CHANNEL });

      const ids = db().prepare('SELECT id FROM chat_threads').all().map((row) => row.id);
      assert.ok(ids.includes(`slack-${TEAM}-${DM}-${ROOT_TS}`), 'a threaded reply stays with its thread');
      assert.ok(ids.includes(`slack-${TEAM}-${CHANNEL}-1799999004.000001`), 'a mention keeps the per-message id');
      // The threaded DM reply's title is the inbox one.
      assert.equal(
        db().prepare('SELECT title FROM chat_threads WHERE id = ?').get(`slack-${TEAM}-${DM}-${ROOT_TS}`).title,
        'Slack DM from Fixture Person',
      );
    });

    it('a row whose inbox item carries a legacy thread_id drafts into that legacy thread', async () => {
      const ts = '1799999005.000001';
      // Its own team, so the drain below lists this seeded row and nothing a sibling
      // test left `awaiting_draft`.
      const team = 'T5LEGACY';
      const legacySession = `slack-${team}-${DM}-LEGACY-THREAD`;
      const claim = await brain.claimChannelMessageEvent({
        channel: 'slack', accountId: team, conversationId: DM, threadId: ROOT_TS,
        messageId: ts, direction: 'inbound', origin: 'user', source: 'slack.inbound',
        metadata: JSON.stringify({ lane: 'dms' }),
      });
      await brain.completeChannelMessageEvent(claim.id, { status: 'awaiting_draft' });
      await brain.addInboxItem({
        kind: 'slack_message', title: 'Slack DM from Fixture Person', body: 'a pre-upgrade message',
        sourceRef: `slack:${team}:${DM}:${ts}`, threadId: legacySession,
        dedupeKey: `slack:${team}:${DM}:${ts}`,
        payload: { team_id: team, channel_id: DM, ts, thread_ts: ROOT_TS, user: OTHER, sender_name: 'Fixture Person', lane: 'dms' },
      });
      const calls = [];
      const chat = async (prompt, opts = {}) => {
        calls.push({ prompt, opts });
        brain.insertChatMessage({ id: opts.clientMessageId, role: 'user', content: prompt, channel: opts.channel, session_id: opts.session_id });
        for (const part of opts.userMessageParts || []) {
          brain.insertChatMessagePart({
            id: part.id, session_id: opts.session_id, message_id: opts.clientMessageId, part_type: part.part_type, content: part.content,
          });
        }
        return { reply: '' };
      };
      const ctx = {
        team, read: writer(), write: writer(), now: () => Date.now(),
        remainingMs: () => 55000, token: 'xoxp-FIXTURE', signal: null, chat, senders: {},
      };

      await drainDrafts(ctx);

      assert.equal(calls.length, 1);
      assert.equal(calls[0].opts.session_id, legacySession, 'the inbox item is the authority for the session id');
      // …and the reply still threads under the inbound message, not the legacy thread id.
      assert.equal(calls[0].opts.userMessageParts.length, 2);
      assert.equal(JSON.parse(calls[0].opts.userMessageParts[0].content).thread_ts, ROOT_TS);
      assert.equal(db().prepare('SELECT COUNT(*) AS n FROM chat_messages WHERE session_id = ?').get(legacySession).n, 1);
    });
  });

  // -------------------------------------------------------------------------
  // End-to-end: the real chat() writes `userMessageParts` onto the
  // user row it just saved, and the history read returns them.
  // -------------------------------------------------------------------------
  describe('userMessageParts through the real chat()', () => {
    it('links the parts to the user row in both insert branches, and writes none when the option is absent', async () => {
      const chatModule = require('../chat.js');
      const plainSession = `parts-plain-${Date.now()}`;
      const attachSession = `parts-attach-${Date.now()}`;
      const bareSession = `parts-bare-${Date.now()}`;
      chatModule._setClient({
        type: 'openai',
        async chat() { return { content: 'ok', toolCalls: [], stopReason: 'end_turn', model: 'gpt-5.6-sol', provider: 'openai' }; },
      });
      // One part set per turn: the draft part's id is the event's, and a part id is
      // global (a re-write with the same id UPDATES the row, which is exactly how the
      // terminal status upsert moves it), so two sessions must not share one.
      const partsFor = (eventId) => [
        { part_type: 'slack_inbound', content: JSON.stringify({ v: 1, lane: 'dms', text: 'hi' }) },
        { id: `slack-draft:${eventId}`, part_type: 'slack_draft', content: JSON.stringify({ v: 1, status: 'drafting' }) },
      ];
      try {
        await chatModule.chat('fenced prompt (plain)', {
          session_id: plainSession, clientMessageId: 'parts-plain-user', userMessageParts: partsFor('evt-plain'),
        });
        await chatModule.chat('fenced prompt (attachments)', {
          session_id: attachSession,
          clientMessageId: 'parts-attach-user',
          channel: 'slack',
          attachments: [{
            name: 'note.png',
            mediaType: 'image/png',
            type: 'image',
            // A 1×1 PNG: the provider adapter validates that the payload is a
            // non-empty base64 string, so the fixture has to be a real one.
            base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
          }],
          userMessageParts: partsFor('evt-attach'),
        });
        await chatModule.chat('fenced prompt (no parts)', { session_id: bareSession, clientMessageId: 'parts-bare-user' });
      } finally {
        chatModule._setClient(null);
      }

      for (const [sessionId, userId, eventId] of [
        [plainSession, 'parts-plain-user', 'evt-plain'],
        [attachSession, 'parts-attach-user', 'evt-attach'],
      ]) {
        const rows = brain.listChatMessagesWithParts({ session_id: sessionId, limit: 50 });
        const userRow = rows.find((row) => row.id === userId);
        assert.ok(userRow, `${userId} must be persisted`);
        const types = (userRow.parts || []).map((p) => p.part_type).sort();
        assert.deepEqual(types, ['slack_draft', 'slack_inbound'], `${sessionId} must carry both parts on the user row`);
        const draft = userRow.parts.find((p) => p.part_type === 'slack_draft');
        assert.equal(draft.id, `slack-draft:${eventId}`, 'the draft part is upsertable by its own id');
        assert.equal(JSON.parse(draft.content).status, 'drafting');
      }

      const bare = brain.listChatMessagesWithParts({ session_id: bareSession, limit: 50 }).find((row) => row.id === 'parts-bare-user');
      assert.deepEqual(bare.parts, [], 'absent option = no parts at all');
    });
  });
});
