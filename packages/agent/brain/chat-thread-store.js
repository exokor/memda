'use strict';

// Chat thread store — the only writer of
// `chat_threads` (migration 95).
//
// A thread IS a conversation: `chat_threads.id` is exactly
// `chat_messages.session_id`, so there is no join table and no second identity
// to keep in sync. Home is the literal id `'default'`, which is also the
// session id the chat surfaces have always used for the home conversation.
//
// The KIND is derived from the id shape, never stored by the caller:
//
//   default                      -> home  / null
//   review-<ctmSessionId>        -> review/ '<ctmSessionId>'
//   slack-<team>-<ch>-<ts>       -> slack / '<team>:<ch>:<ts>'
//   job-<jobId>                  -> job   / '<jobId>'
//   anything else                -> chat  / null
//
// `ref` is the foreign key into the OTHER system's identity space (a CTM
// session id, a job id, a Slack `team:channel:thread_ts`); it is deliberately
// NOT a local FK, because those owners can be absent, legacy, or archived.
//
// Two transitions and one rule:
//
//   ensure(id, {title, kind, ref})   the live path: called inside the same
//                                    transaction as every chat_messages insert,
//                                    so Slack inbound and review chat get their
//                                    threads without changing their code. An
//                                    existing row keeps its title/kind/ref and
//                                    only moves `updated_at_ms`.
//   create({title, kind, ref})       a new thread with a fresh `chat-<uuid>` id.
//
//   The rule: `'default'` may be renamed but never archived (Home is
//   always reachable). `updateChatThread` throws `chat_thread_home_immutable`
//   for that one case; the HTTP layer turns it into a 409.
//
// Raw `FROM chat_threads` SQL stays in this storage layer, exactly like
// brain/connection-store.js, brain/inbox-store.js and brain/slack-cursor-store.js.
//
// Factory name matters: tests/brain-module-deps-closure.test.js only recognises
// factory deps when the factory matches /function create\w+Module({...})/. The
// module also exports the plain `(db, …)` functions because the migration runner
// holds a raw handle, not a getDb closure.

const { randomUUID } = require('node:crypto');

const HOME_ID = 'default';
const KINDS = Object.freeze(['home', 'chat', 'review', 'job', 'slack']);
const TITLE_MAX = 60;

function invalid(message, code = 'invalid_chat_thread') {
  const error = new Error(message);
  error.code = code;
  return error;
}

// A value crossing the owner IPC boundary must be a NUMBER, never a function (a
// function in the arguments throws DataCloneError in child_process's
// structured-clone serializer) — the same rule brain/connection-store.js's
// epochMs documents.
function epochMs(value, label = 'now') {
  const raw = typeof value === 'function' ? value() : value;
  const ms = Math.trunc(Number(raw == null ? Date.now() : raw));
  if (!Number.isFinite(ms)) throw invalid(`${label} must be a finite epoch-ms number`);
  return ms;
}

function title60(value) {
  if (value == null) return null;
  const text = String(value).replace(/\s+/g, ' ').trim();
  if (!text) return null;
  return text.length > TITLE_MAX ? text.slice(0, TITLE_MAX) : text;
}

function defaultTitle(kind) {
  return kind === 'home' ? 'Home' : 'New chat';
}

/**
 * Derive {kind, ref} from a session id. Pure — no DB, no registry — so the
 * migration, the store, and any client can agree on one classifier.
 */
function classifyThreadId(id) {
  const value = id == null ? '' : String(id);
  if (value === HOME_ID) return { kind: 'home', ref: null };
  if (value.startsWith('review-') && value.length > 'review-'.length) {
    return { kind: 'review', ref: value.slice('review-'.length) };
  }
  if (value.startsWith('slack-')) {
    const rest = value.slice('slack-'.length);
    const parts = rest.split('-');
    if (parts.length >= 3 && parts[0] && parts[1] && parts.slice(2).join('-')) {
      return { kind: 'slack', ref: `${parts[0]}:${parts[1]}:${parts.slice(2).join('-')}` };
    }
    // A legacy Slack session id that does not carry the three segments (Slack
    // legacy rows are 'slack-<team>-<channel>-<ts>' but pre-redesign rows can
    // be shaped differently). Kind stays slack — the OVERRIDE from
    // slack_threads.session_id is authoritative for those — but no ref can be
    // parsed from the id itself.
    return { kind: 'slack', ref: null };
  }
  if (value.startsWith('job-') && value.length > 'job-'.length) {
    return { kind: 'job', ref: value.slice('job-'.length) };
  }
  return { kind: 'chat', ref: null };
}

function rowToThread(row) {
  if (!row) return null;
  const archivedAt = row.archived_at_ms == null ? null : Number(row.archived_at_ms);
  return {
    id: row.id,
    title: row.title,
    kind: row.kind,
    ref: row.ref == null ? null : row.ref,
    pinned: Number(row.pinned) ? 1 : 0,
    archived: archivedAt != null,
    archived_at_ms: archivedAt,
    created_at_ms: Number(row.created_at_ms),
    updated_at_ms: Number(row.updated_at_ms),
  };
}

function requireDb(db) {
  if (!db || typeof db.prepare !== 'function') {
    throw invalid('a better-sqlite3 handle is required', 'invalid_chat_thread_db');
  }
  return db;
}

function getRow(db, id) {
  return requireDb(db).prepare('SELECT * FROM chat_threads WHERE id = ?').get(String(id));
}

/**
 * Ensure a thread row exists for `id`, moving only `updated_at_ms` when it
 * already does (a thread's timestamp moves on every message, its identity
 * and title do not). kind/ref come from `classifyThreadId` unless the caller
 * passes them explicitly — the migration's slack override is the one caller
 * that does.
 */
function ensureChatThread(db, { id, title = null, kind = null, ref = null } = {}, { now = Date.now } = {}) {
  const handle = requireDb(db);
  const threadId = String(id == null ? HOME_ID : id);
  if (!threadId) throw invalid('chat thread id is required');
  const classified = classifyThreadId(threadId);
  const resolvedKind = kind == null ? classified.kind : String(kind);
  if (!KINDS.includes(resolvedKind)) {
    throw invalid(`kind must be one of ${KINDS.join(', ')} (got ${JSON.stringify(resolvedKind)})`, 'invalid_chat_thread_kind');
  }
  const resolvedRef = ref == null ? classified.ref : (ref === '' ? '' : String(ref));
  const at = epochMs(now, 'now');
  const resolvedTitle = title60(title) || defaultTitle(resolvedKind);

  handle.prepare(`
    INSERT INTO chat_threads
      (id, title, kind, ref, pinned, archived_at_ms, created_at_ms, updated_at_ms)
    VALUES
      (@id, @title, @kind, @ref, 0, NULL, @at, @at)
    ON CONFLICT (id) DO UPDATE SET
      updated_at_ms = excluded.updated_at_ms,
      -- A thread still carrying its kind's default title takes the first real
      -- title it is offered (a new chat's first user message, an inbound Slack
      -- message's summary); a title the owner or a producer already set stays,
      -- and Home is always 'Home' unless the owner renames it.
      title = CASE
        WHEN chat_threads.kind <> 'home' AND chat_threads.title = @defaultTitle AND excluded.title <> @defaultTitle THEN excluded.title
        ELSE chat_threads.title
      END
  `).run({
    id: threadId,
    title: resolvedTitle,
    kind: resolvedKind,
    ref: resolvedRef,
    at,
    defaultTitle: defaultTitle(resolvedKind),
  });
  return rowToThread(getRow(handle, threadId));
}

/** Create a brand-new thread with a generated `chat-<uuid>` id. */
function createChatThread(db, { title = null, kind = 'chat', ref = null } = {}, { now = Date.now } = {}) {
  const handle = requireDb(db);
  const resolvedKind = kind == null ? 'chat' : String(kind);
  if (!KINDS.includes(resolvedKind)) {
    throw invalid(`kind must be one of ${KINDS.join(', ')} (got ${JSON.stringify(resolvedKind)})`, 'invalid_chat_thread_kind');
  }
  const id = `chat-${randomUUID()}`;
  return ensureChatThread(handle, {
    id,
    title: title60(title) || defaultTitle(resolvedKind),
    kind: resolvedKind,
    ref: ref == null ? null : String(ref),
  }, { now });
}

/**
 * Home first, then pinned, then most-recently-updated. Archived rows are hidden
 * unless `includeArchived` — the client asks for them behind its own toggle.
 */
function listChatThreads(db, { includeArchived = false, limit = 200 } = {}) {
  const handle = requireDb(db);
  const lim = Math.min(Math.max(Number(limit) || 200, 1), 1000);
  const where = includeArchived ? '' : 'WHERE archived_at_ms IS NULL';
  return handle.prepare(`
    SELECT * FROM chat_threads
    ${where}
    ORDER BY (id = '${HOME_ID}') DESC, pinned DESC, updated_at_ms DESC
    LIMIT ?
  `).all(lim).map(rowToThread);
}

/**
 * Patch one thread. Returns the updated row, or null when the id is unknown.
 * Archiving `'default'` throws `chat_thread_home_immutable` (409 at the HTTP
 * layer): Home is a fixed anchor, not a conversation the owner can lose.
 */
function updateChatThread(db, id, { title, pinned, archived } = {}, { now = Date.now } = {}) {
  const handle = requireDb(db);
  const threadId = String(id == null ? '' : id);
  if (!threadId) throw invalid('chat thread id is required');
  const existing = getRow(handle, threadId);
  if (!existing) return null;

  if (archived !== undefined && archived !== null && archived !== false && threadId === HOME_ID) {
    throw invalid('the Home thread cannot be archived', 'chat_thread_home_immutable');
  }

  const at = epochMs(now, 'now');
  const nextTitle = title === undefined ? null : title60(title);
  const nextPinned = pinned === undefined || pinned === null ? null : (pinned ? 1 : 0);
  const nextArchived = archived === undefined || archived === null
    ? null
    : (archived ? at : null);

  handle.prepare(`
    UPDATE chat_threads
       SET title = COALESCE(@title, title),
           pinned = COALESCE(@pinned, pinned),
           archived_at_ms = CASE WHEN @touched = 0 THEN archived_at_ms ELSE @archived END,
           updated_at_ms = @at
     WHERE id = @id
  `).run({
    title: nextTitle,
    pinned: nextPinned,
    touched: archived === undefined || archived === null ? 0 : 1,
    archived: nextArchived,
    at,
    id: threadId,
  });
  return rowToThread(getRow(handle, threadId));
}

/** The team segment of a `slack-<team>-<channel>-<ts>` id, or '' when it does not parse. */
function slackTeamFromId(id) {
  const classified = classifyThreadId(id);
  if (classified.kind !== 'slack' || !classified.ref) return '';
  return classified.ref.split(':')[0] || '';
}

/**
 * Backfill: give every conversation that predates `chat_threads` a row.
 *
 *   - `'default'` always gets its home row, even with zero messages;
 *   - every DISTINCT `chat_messages.session_id` gets one, and so does every
 *     `slack_threads.session_id` (a Slack thread can exist before any chat
 *     message is persisted for it);
 *   - a session id that appears in `slack_threads.session_id` is kind='slack'
 *     and takes its ref from that row (`<team>:<channel_id>:<thread_ts>`), with
 *     `team` parsed from a `slack-<team>-…` id and the empty string otherwise —
 *     this is the ONE place the id-shape classifier is overridden, because the
 *     slack_threads row is the authority for what was actually walked;
 *   - title = the session's first user message, 60 chars (Home is 'Home');
 *   - created_at_ms / updated_at_ms = min / max message timestamp.
 *
 * `INSERT OR IGNORE`, so re-running is a no-op and a live-path row is never
 * clobbered. Called by migration 95 and by the boot-time schema-ensures list, so
 * a fresh install and an upgraded brain end up identical.
 */
function backfillChatThreads(db, { now = Date.now } = {}) {
  const handle = requireDb(db);
  const at = epochMs(now, 'now');
  const insert = handle.prepare(`
    INSERT OR IGNORE INTO chat_threads
      (id, title, kind, ref, pinned, archived_at_ms, created_at_ms, updated_at_ms)
    VALUES (@id, @title, @kind, @ref, 0, NULL, @created_at_ms, @updated_at_ms)
  `);

  const stats = new Map();
  const statRows = handle.prepare(`
    SELECT session_id,
           MIN(CAST(strftime('%s', created_at) AS INTEGER)) AS min_s,
           MAX(CAST(strftime('%s', created_at) AS INTEGER)) AS max_s
      FROM chat_messages
     WHERE session_id IS NOT NULL AND session_id <> ''
     GROUP BY session_id
  `).all();
  for (const row of statRows) {
    const min = Number(row.min_s);
    const max = Number(row.max_s);
    stats.set(String(row.session_id), {
      createdMs: Number.isFinite(min) ? min * 1000 : at,
      updatedMs: Number.isFinite(max) ? max * 1000 : at,
    });
  }

  const firstUser = new Map();
  const firstRows = handle.prepare(`
    SELECT session_id, content FROM (
      SELECT session_id, content,
             ROW_NUMBER() OVER (
               PARTITION BY session_id
               ORDER BY created_at ASC, session_seq ASC, id ASC
             ) AS rn
        FROM chat_messages
       WHERE role = 'user' AND session_id IS NOT NULL AND session_id <> ''
    ) WHERE rn = 1
  `).all();
  for (const row of firstRows) firstUser.set(String(row.session_id), row.content);

  const slackRows = handle.prepare(`
    SELECT session_id, channel_id, thread_ts
      FROM slack_threads
     WHERE session_id IS NOT NULL AND session_id <> ''
  `).all();
  const slackBySession = new Map();
  for (const row of slackRows) slackBySession.set(String(row.session_id), row);

  const sessionIds = new Set([HOME_ID, ...stats.keys(), ...slackBySession.keys()]);
  let inserted = 0;
  for (const sessionId of sessionIds) {
    const classified = classifyThreadId(sessionId);
    const slack = slackBySession.get(sessionId);
    const kind = slack ? 'slack' : classified.kind;
    const ref = slack
      ? `${slackTeamFromId(sessionId)}:${slack.channel_id == null ? '' : slack.channel_id}:${slack.thread_ts == null ? '' : slack.thread_ts}`
      : classified.ref;
    const timing = stats.get(sessionId) || { createdMs: at, updatedMs: at };
    const title = kind === 'home'
      ? 'Home'
      : (title60(firstUser.get(sessionId)) || 'New chat');
    const result = insert.run({
      id: sessionId,
      title,
      kind,
      ref,
      created_at_ms: timing.createdMs,
      updated_at_ms: timing.updatedMs,
    });
    inserted += result.changes ? 1 : 0;
  }
  return { inserted, total: sessionIds.size };
}

function createChatThreadStoreModule({ getDb }) {
  if (typeof getDb !== 'function') throw invalid('getDb is required', 'invalid_chat_thread_db');
  return {
    ensureChatThread: (input, options) => ensureChatThread(getDb(), input, options),
    createChatThread: (input, options) => createChatThread(getDb(), input, options),
    listChatThreads: (options) => listChatThreads(getDb(), options),
    updateChatThread: (id, patch, options) => updateChatThread(getDb(), id, patch, options),
  };
}

module.exports = createChatThreadStoreModule;
module.exports.HOME_ID = HOME_ID;
module.exports.KINDS = KINDS;
module.exports.TITLE_MAX = TITLE_MAX;
module.exports.classifyThreadId = classifyThreadId;
module.exports.backfillChatThreads = backfillChatThreads;
module.exports.ensureChatThread = ensureChatThread;
module.exports.createChatThread = createChatThread;
module.exports.listChatThreads = listChatThreads;
module.exports.updateChatThread = updateChatThread;
