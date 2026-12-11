'use strict';
/*
 * Rewrite the server→page WebSocket frames that carry ONE session's inventory row, at the
 * transport boundary (Playwright routeWebSocket + connectToServer), so the page ingests the
 * fixture's row shape through its real handlers (onCreated / onSessionsList) and no in-page write
 * is needed.
 *
 * MUST be called before openCTM(page): Playwright routes only WebSockets created after the call
 * (playwright-core types.d.ts, page.routeWebSocket). The desktop client opens `${origin}/` or
 * `${origin}?token=…` (public/js/desktop-auth-bootstrap.js:602-610), hence `url.pathname === '/'`.
 *
 * Every page→server message is forwarded verbatim. Every server→page message goes through
 * rewriteFrameText(): a frame is rewritten only when it is a JSON object and either
 * `type === 'created' && id === sessionId`, or it carries the row in a `sessions` array
 * (`type:'sessions'`) or in a `sessions-delta` frame's `upsert` array — the page declares
 * `caps: ['sessions-delta']`, so after the first full list the row now travels as a delta. Everything
 * else is forwarded as the SAME string instance.
 */

const { createSessionListObserver, loadSessionListDeltaApi } = require('./session-list-frames');

/** The three authority keys (public/js/coding-session-model-presentation.js:297). */
const AUTHORITY_KEYS = ['model_owner', 'model_observation_health', 'model_switch_event'];

/**
 * The legacy Claude row the model-selector-focus case asserts: authority keys ABSENT (so
 * authorityOfSession() is null and the legacy chip contract paints), legacy facts PRESENT.
 * model_observed_at is a constant: the case never asserts it and fixtures are clock-free.
 */
const LEGACY_CLAUDE_ROW = Object.freeze({
  model_id: 'claude-opus-5', model_selected: 'opusplan', model_source: 'hook:PostModelSwitch', model_observed_at: 1700000000000,
});

function legacyClaudeRow(row) {
  for (const key of AUTHORITY_KEYS) delete row[key];
  return Object.assign(row, LEGACY_CLAUDE_ROW);
}

/**
 * Pure. Returns `{ text, rewritten, type }`; `text` is the SAME instance when nothing applies.
 * @param {string|Buffer} text
 * @param {string} sessionId
 * @param {(row: object, frame: { type: string }) => object} rewriteRow
 */
function rewriteFrameText(text, sessionId, rewriteRow) {
  if (typeof text !== 'string' || text.charCodeAt(0) !== 123 /* '{' */) return { text, rewritten: false, type: null };
  let frame;
  try { frame = JSON.parse(text); } catch { return { text, rewritten: false, type: null }; }
  if (!frame || typeof frame !== 'object' || Array.isArray(frame)) return { text, rewritten: false, type: null };
  const type = typeof frame.type === 'string' ? frame.type : null;
  if (type === 'created' && frame.id === sessionId) {
    return { text: JSON.stringify(rewriteRow(frame, frame)), rewritten: true, type };
  }
  if (Array.isArray(frame.sessions) && frame.sessions.some((row) => row && row.id === sessionId)) {
    frame.sessions = frame.sessions.map((row) => (row && row.id === sessionId ? rewriteRow({ ...row }, frame) : row));
    return { text: JSON.stringify(frame), rewritten: true, type };
  }
  // After the page's first full
  // list the server sends `sessions-delta` frames, so a session's row now reaches the page inside a
  // delta's `upsert` array — the same row shape, rewritten by the same transform. A delta whose base
  // the page's cursor does not name never reaches `onSessionsList` at all, so a row the page cannot
  // apply is correctly left alone here.
  if (Array.isArray(frame.upsert) && frame.upsert.some((row) => row && row.id === sessionId)) {
    frame.upsert = frame.upsert.map((row) => (row && row.id === sessionId ? rewriteRow({ ...row }, frame) : row));
    return { text: JSON.stringify(frame), rewritten: true, type };
  }
  return { text, rewritten: false, type };
}

// A page under a row rewrite
// must keep the pre-delta contract that EVERY inventory frame carries the rewritten row. With
// `sessions-delta`, a broadcast that changes only another session omits the fixture row, and the page
// rebuilds it from its own cursor -- an older rewritten copy that then overwrites state the case set
// since (observed: chip facts reverted under load). So each socket's route runs the shared delta
// core (createSessionListObserver) on the RAW server stream and forwards every resolvable delta as the
// equivalent full `sessions` frame, which the page simply re-seeds from. A gap (null) is forwarded
// untouched, so the page's own resync (`{type:'list'}` -> a full list) still runs.
function fullListFrameText(text, observer) {
  if (typeof text !== 'string' || text.charCodeAt(0) !== 123 /* '{' */) return text;
  let frame;
  try { frame = JSON.parse(text); } catch { return text; }
  if (!frame || (frame.type !== 'sessions' && frame.type !== 'sessions-delta')) return text;
  const resolved = observer.resolve(frame);
  if (frame.type === 'sessions' || !resolved) return text;
  const { baseSeq, upsert, remove, order, patch, ...rest } = resolved;
  return JSON.stringify({ ...rest, type: 'sessions' });
}

/**
 * @param {import('@playwright/test').Page} page
 * @param {{ sessionId: string, rewriteRow: (row: object, frame: { type: string }) => object }} opts
 * @returns {Promise<{ counts(): { rewritten: number, forwarded: number, byType: Record<string, number> } }>}
 */
async function installSessionRowRewrite(page, { sessionId, rewriteRow } = {}) {
  if (typeof sessionId !== 'string' || !sessionId) throw new Error('installSessionRowRewrite: sessionId required');
  if (typeof rewriteRow !== 'function') throw new Error('installSessionRowRewrite: rewriteRow required');
  const counts = { rewritten: 0, forwarded: 0, byType: {} };
  await page.routeWebSocket((url) => url.pathname === '/', (ws) => {
    const server = ws.connectToServer();
    const observer = createSessionListObserver(loadSessionListDeltaApi());
    ws.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      const out = rewriteFrameText(fullListFrameText(message, observer), sessionId, rewriteRow);
      if (out.rewritten) { counts.rewritten += 1; counts.byType[out.type] = (counts.byType[out.type] || 0) + 1; }
      else counts.forwarded += 1;
      ws.send(out.text);
    });
  });
  return { counts: () => ({ rewritten: counts.rewritten, forwarded: counts.forwarded, byType: { ...counts.byType } }) };
}

/**
 * The seeded-rows variant: `rowsById` is a Map(sessionId → fields) the CASE fills while it runs
 * (after openCTM), and every later server→page frame that carries one of those rows has the fields
 * merged in. Use it when a case writes row fields in-page after the socket is open: onSessionsList
 * replaces meta from every `sessions` row (`existing.meta = { ...sess }`, public/index.html), so an
 * in-page write alone lasts only until the next inventory frame, which under load can land after it.
 * With an empty map only a `sessions-delta` frame changes (into its full list, see fullListFrameText).
 * MUST be called before openCTM(page), like installSessionRowRewrite.
 * @param {import('@playwright/test').Page} page
 * @param {Map<string, object>} rowsById
 */
async function installSeededRowsRewrite(page, rowsById) {
  if (!(rowsById instanceof Map)) throw new Error('installSeededRowsRewrite: rowsById Map required');
  await page.routeWebSocket((url) => url.pathname === '/', (ws) => {
    const server = ws.connectToServer();
    const observer = createSessionListObserver(loadSessionListDeltaApi());
    ws.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      let text = fullListFrameText(message, observer);
      for (const [sessionId, fields] of rowsById) {
        text = rewriteFrameText(text, sessionId, (row) => Object.assign(row, fields)).text;
      }
      ws.send(text);
    });
  });
}

// The page declares
// `caps: ['sessions-delta']`, so after its first full list a fixture row travels inside a
// `sessions-delta` frame's `upsert` array. "The rewrite saw a frame carrying the fixture row" is
// therefore either wire type (rewriteFrameText rewrites both).
function rewrittenListFrames(counts) {
  return (counts.byType.sessions || 0) + (counts.byType['sessions-delta'] || 0);
}

module.exports = { installSessionRowRewrite, installSeededRowsRewrite, rewriteFrameText, fullListFrameText, rewrittenListFrames, legacyClaudeRow, LEGACY_CLAUDE_ROW, AUTHORITY_KEYS };
