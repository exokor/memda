'use strict';

// The `memda_get_session` page seam: the validation order, the adapter/uri path guard, the CTM
// database leg and the memory-page fallback for ONE tool call, moved out of mcp-server.js's
// `executeTool` switch unchanged so the tool keeps one thin row there.
//
// Every collaborator is INJECTED by the caller (`executeSessionPage(args, context, deps)`) because
// this module sits in `packages/agent/lib`, whose layer may require nothing but `packages/shared/` and other
// `packages/agent/lib` files (lint/dependency-rules.json) — the same seam pattern as
// lib/agent-memory-tools.js. Nothing here reads a database, starts a request or touches the clock at
// module load; the call itself is the move.
//
// Behaviour is byte-for-byte the case body it replaces: the `include_raw` payload_byte_limit
// requirement is checked first, adapter_id+uri takes the JSONL path guard, `prefer_db` (default on)
// tries the CTM session context and only then the hub pool leg for a remote ref, and a bare
// `source_id` reads the local memory page. No new request, no new fallback, no new argument.
const path = require('node:path');

/**
 * Shape one `memda_get_session` call. `deps` carries the caller's own collaborators:
 * `clampLimit`, `ensureBuiltinSourceAdapters`, `assertJsonlPath`, `sourceRegistry`,
 * `collectDirectSessionPage`, `normalizeByteLimit`, `safeCtmSessionContext`, `sessionPool`,
 * `memorySessionPage` and `DEFAULT_SESSION_PAGE_BYTES`.
 */
async function executeSessionPage(args = {}, context = {}, deps = {}) {
  const {
    clampLimit,
    ensureBuiltinSourceAdapters,
    assertJsonlPath,
    sourceRegistry,
    collectDirectSessionPage,
    normalizeByteLimit,
    safeCtmSessionContext,
    sessionPool,
    memorySessionPage,
    DEFAULT_SESSION_PAGE_BYTES,
  } = deps;
  const limit = clampLimit(args.limit, 50, 200);
  if (args.include_raw
      && (!Number.isFinite(Number(args.payload_byte_limit)) || Number(args.payload_byte_limit) <= 0)) {
    throw new Error('payload_byte_limit is required when include_raw=true');
  }
  if (args.adapter_id && args.uri) {
    ensureBuiltinSourceAdapters();
    assertJsonlPath(args.uri);
    const adapter = sourceRegistry.instantiate(args.adapter_id);
    if (!adapter) throw new Error(`Unknown source adapter: ${args.adapter_id}`);
    const sourceRef = {
      adapterId: args.adapter_id,
      uri: path.resolve(args.uri),
      sourceFile: path.resolve(args.uri),
      sourceId: args.source_id,
    };
    return collectDirectSessionPage(adapter, sourceRef, {
      ...args,
      limit,
      byteLimit: normalizeByteLimit(args.byte_limit),
    });
  }
  const wantsDb = args.prefer_db !== false;
  if (wantsDb && (args.session_ids || args.session_id || args.source_id || args.ref)) {
    const dbContext = await safeCtmSessionContext({
      session_ids: args.session_ids,
      session_id: args.session_id,
      source_id: args.source_id,
      ref: args.ref, // An identity string, not a session id — enough on its own
      limit: args.limit ?? 20,
      turn_limit: args.turn_limit,
      byte_limit: args.byte_limit ?? DEFAULT_SESSION_PAGE_BYTES,
      deadline_ms: args.deadline_ms,
      direction: args.direction || 'older',
      cursor: args.cursor || null,
      include_raw: Boolean(args.include_raw),
      payload_byte_limit: args.payload_byte_limit,
      projection: 'envelope',
      dedupe: args.dedupe !== false,
      format: args.format || 'messages',
    });
    if (dbContext.ok && (dbContext.sessions.length > 0 || dbContext.messages.length > 0)) return dbContext;
    if (args.session_id || args.session_ids || args.ref) return sessionPool.sessionContextViaHub(dbContext, args, context);
  }
  if (!args.source_id) throw new Error('source_id is required when adapter_id and uri are not provided');
  return memorySessionPage(args.source_id, {
    limit,
    cursor: args.cursor,
    byteLimit: normalizeByteLimit(args.byte_limit),
    ctmDbPreferred: wantsDb,
  });
}

module.exports = { executeSessionPage };
