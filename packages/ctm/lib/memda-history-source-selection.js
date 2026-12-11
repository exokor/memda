'use strict';

function createMemdaHistorySourceSelection({
  cutoverState,
  v2Total,
  legacyTotal,
  importProgress,
  legacyCoversReadableV2,
  legacyMaxTimestampMs,
  v2MaxTimestampMs,
  getLegacyWindow,
  getV2Window,
  // A freshness flip (preferRichProjection) re-routes a `before`/
  // `afterCursor` request to whichever lane the CURRENT freshness snapshot prefers -- but the
  // cursor the client is holding was minted by whichever lane served the window it came from,
  // and the two lanes cannot decode each other's cursors (the structured lane's `v:1`/`v:2`
  // legacy encoding vs the v2 lane's `v:4` encoding). Optional so callers that never pass a
  // decoder keep today's behavior unchanged.
  decodeCursorLane,
}) {
  return function getSelectedMemdaHistoryWindow(d, options = {}) {
    const sessionId = String(options.sessionId || '').trim();
    if (!sessionId) throw new TypeError('sessionId is required');
    const cutover = cutoverState(d, sessionId);
    const readableV2Total = v2Total(d, sessionId);
    const readableLegacyTotal = legacyTotal(d, sessionId);
    const state = String(cutover?.state || 'legacy');
    const generation = Math.max(0, Number(cutover?.import_generation || 0));
    const progress = importProgress(cutover);

    if (state === 'active') {
      // structuredReadable (one grouped aggregate over
      // session_message_rows) is only ever consulted below when cursorLane === 'structured' or
      // preferRichProjection === true -- compute it lazily so a plain no-cursor/no-rich-
      // projection request (the common case) never pays for the aggregate.
      let structuredReadableCache;
      const structuredReadable = () => {
        if (structuredReadableCache === undefined) {
          structuredReadableCache = legacyCoversReadableV2(d, sessionId, {
            legacyTotal: readableLegacyTotal,
            v2Total: readableV2Total,
          });
        }
        return structuredReadableCache;
      };
      // "accept either identity": a cursor request routes to the lane that ENCODED the
      // cursor, regardless of preferRichProjection -- provided that lane is still readable.
      // Requests without a cursor (replace/append) are untouched, keeping today's selection.
      const cursorArg = options.before || options.afterCursor || '';
      const cursorLane = cursorArg && typeof decodeCursorLane === 'function'
        ? decodeCursorLane(cursorArg, sessionId)
        : null;
      const routeStructured = cursorLane === 'structured'
        ? structuredReadable()
        : (cursorLane === 'v2' ? false : (options.preferRichProjection === true && structuredReadable()));
      // The v2 text store remains the completeness authority after cutover, but callers may
      // render the richer projection only after it proves coverage of the exact source cursor.
      if (routeStructured) {
        return {
          ...getLegacyWindow(d, options),
          authoritative: true,
          sourceAuthority: 'structured-projection',
          generation,
          catchingUp: false,
          degraded: false,
          migrationReason: '',
        };
      }
      return {
        ...getV2Window(d, {
          ...options,
          generation,
          authoritative: true,
          sourceAuthority: 'v2',
        }),
        catchingUp: false,
        degraded: false,
        migrationReason: '',
      };
    }

    // Freshness wins while cutover is incomplete. Empty or equally fresh sources fall back to
    // the coverage tiebreaker so the legacy response contract remains unchanged.
    const legacyMaxTs = readableLegacyTotal > 0 ? legacyMaxTimestampMs(d, sessionId) : null;
    const v2MaxTs = readableV2Total > 0 ? v2MaxTimestampMs(d, sessionId) : null;
    const legacyFresher = legacyMaxTs !== null && (v2MaxTs === null || legacyMaxTs > v2MaxTs);
    const v2Fresher = v2MaxTs !== null && (legacyMaxTs === null || v2MaxTs > legacyMaxTs);
    const serveLegacy = legacyFresher
      ? true
      : (v2Fresher ? false : legacyCoversReadableV2(d, sessionId, {
        legacyTotal: readableLegacyTotal,
        v2Total: readableV2Total,
      }));

    if (serveLegacy) {
      const page = getLegacyWindow(d, options);
      if (!cutover && options.includeMigrationMetadata !== true) return page;
      return {
        ...page,
        authoritative: true,
        sourceAuthority: 'legacy',
        generation,
        catchingUp: state !== 'legacy',
        degraded: false,
        migrationReason: state === 'legacy' ? '' : `v2_cutover_${state}`,
        importProgress: progress,
      };
    }

    if (readableV2Total > 0) {
      return {
        ...getV2Window(d, {
          ...options,
          generation,
          authoritative: false,
          sourceAuthority: 'v2-partial',
        }),
        catchingUp: true,
        degraded: true,
        migrationReason: `v2_cutover_${state}`,
        importProgress: progress,
      };
    }

    return {
      __miss: 'migration_pending',
      messages: [],
      total: 0,
      authoritative: false,
      sourceAuthority: 'none',
      generation,
      catchingUp: true,
      degraded: true,
      migrationReason: `v2_cutover_${state}`,
      importProgress: progress,
    };
  };
}

// server.js's own line-count ceiling has essentially no headroom (lint/file-size.config.json
// baseline), so this small helper -- not the self-proving v2/structured-projection branch in
// server.js's _memdaRowHistoryForCtmId -- carries the "empty projection but a non-empty
// transcript exists" detection: the exact shape of the wedge this change fixes, where a v2
// window proves nothing wrong yet still serves zero rows because its cursor points at a stub.
// `resolveSource`/`scheduleCatchUp`/`recordDiagnostic` are server.js's own
// _resolveMemdaHistorySource/_scheduleMemdaSessionRowsCatchUp/recordSessionDiagnostic, injected
// so this module never requires server.js (that would be a cycle).
const _projectionEmptyDiagnosed = new Set();

// server.js's own call site passes its ALREADY-RESOLVED `source` object
// (built by _resolveMemdaHistorySource, which stamps `jsonlPath` on it) -- handing that whole
// object to `resolveSource`/`_resolveMemdaHistorySource` again used to stringify it to
// "[object Object]" (that function only accepts an id string or a `{type:'memda'}` shape), so
// it always returned null and this detector never fired outside tests that stub the resolver.
// Use `source.jsonlPath` directly; only fall back to resolving by id (a string, never the whole
// object) when the caller's source somehow carries no path yet.
async function detectMemdaProjectionEmptyMiss(selectedWindow, source, resolveSource, scheduleCatchUp, recordDiagnostic, loadFallbackRows) {
  const total = Number(selectedWindow?.total || 0);
  const hasRows = Array.isArray(selectedWindow?.messages) && selectedWindow.messages.length > 0;
  if (total > 0 || hasRows) return null;
  const id = String(source?.ctmSessionId || '').trim();
  if (!id) return null;
  let jsonlPath = source?.jsonlPath || '';
  if (!jsonlPath) {
    let resolved = null;
    try { resolved = typeof resolveSource === 'function' ? resolveSource(id) : null; } catch { resolved = null; /* expected: an unresolvable source has no authority to compare against */ }
    jsonlPath = resolved?.jsonlPath || '';
  }
  if (!jsonlPath) return null;
  // (MAIN LOOP sync-IO): this runs on the request path -- only the yes/no
  // "does the transcript have >=1 user row" question matters here, so probe instead of a full
  // count (a live-data file grows every turn, so the fileIdentity cache a full count relies on
  // never hits for an active session).
  const info = require('./memda-transcript').inspectMemdaTranscriptFile(jsonlPath, { probe: 'first-user-row' });
  if (!info || !(info.userRows > 0)) return null;
  if (typeof scheduleCatchUp === 'function') scheduleCatchUp(source, 'projection-empty');
  if (!_projectionEmptyDiagnosed.has(id)) {
    _projectionEmptyDiagnosed.add(id);
    if (typeof recordDiagnostic === 'function') {
      recordDiagnostic(id, 'memda-history-projection-empty', { path: jsonlPath, userRows: info.userRows });
    }
  }
  // Carry the raw fold so the stale lane can serve real rows instead of an empty page.
  // loadFallbackRows is server.js's own _loadMemdaHistoryOffThread -- an off-thread read-pool
  // call, never a sync fold of a multi-MB file on this request thread. Callers only pass it on
  // the allowStale (stale-lane) invocation, so the fresh-lane call never pays for this read.
  let fallbackRows = null;
  if (typeof loadFallbackRows === 'function') {
    try { fallbackRows = await loadFallbackRows(jsonlPath); } catch { fallbackRows = null; /* expected: off-thread read-pool failure degrades to the plain miss, no fallback rows */ }
  }
  return Array.isArray(fallbackRows) && fallbackRows.length > 0
    ? { __miss: 'projection_empty', fallbackRows }
    : { __miss: 'projection_empty' };
}

module.exports = { createMemdaHistorySourceSelection, detectMemdaProjectionEmptyMiss };
