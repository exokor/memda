(function (root, factory) {
  // The namespace observation carrier is a metadata-only dependency: a real CommonJS
  // dependency error is never masked, while a classic bundle that does not load the carrier
  // script keeps its exact legacy page (no field is manufactured from an absent module).
  const api = factory(typeof module === 'object' && module.exports
    ? require('./history-view-observation-fields')
    : (root
      ? (root.CTMHistoryViewObservation
        || (root.window && root.window.CTMHistoryViewObservation))
      : null));
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMConversationPageContract = api;
})(typeof window !== 'undefined' ? window : globalThis, function (historyObservation) {
  'use strict';

  function finiteOr(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
  }

  function hasOwn(object, key) {
    return !!object && Object.prototype.hasOwnProperty.call(object, key);
  }

  function normalizeConversationHwm(value) {
    const source = value?.rowHwm && typeof value.rowHwm === 'object'
      ? value.rowHwm
      : (value && typeof value === 'object' ? value : null);
    if (!source) return null;
    const hasSignal = hasOwn(source, 'projectionEpoch')
      || hasOwn(source, 'contentEpoch')
      || hasOwn(source, 'rangeEpoch')
      || hasOwn(source, 'durableRowCount')
      || hasOwn(source, 'maxRowUuid')
      || hasOwn(source, 'maxRowId')
      || hasOwn(source, 'rowMaxId')
      || hasOwn(source, 'maxMessageIndex')
      || hasOwn(source, 'rowMaxMessageIndex')
      || hasOwn(source, 'rowCount')
      || hasOwn(source, 'rowMaxTimestamp');
    if (!hasSignal) return null;
    return {
      projectionEpoch: (source.projectionEpoch ?? source.contentEpoch) == null
        ? null
        : Math.max(0, finiteOr(source.projectionEpoch ?? source.contentEpoch, 0)),
      ...(hasOwn(source, 'rangeEpoch') ? {
        rangeEpoch: source.rangeEpoch == null
          ? null
          : Math.max(0, finiteOr(source.rangeEpoch, 0)),
      } : {}),
      maxRowId: Math.max(0, finiteOr(source.maxRowId ?? source.rowMaxId, 0)),
      maxMessageIndex: finiteOr(source.maxMessageIndex ?? source.rowMaxMessageIndex, -1),
      rowCount: Math.max(0, finiteOr(source.rowCount ?? source.durableRowCount, 0)),
      ...(hasOwn(source, 'maxRowUuid') ? { maxRowUuid: String(source.maxRowUuid || '') } : {}),
      rowMaxTimestamp: String(source.rowMaxTimestamp || ''),
    };
  }

  // Contract v4 (lib/conversation-page-v4.js): whole turns, explicit edge verdicts. The compat
  // fields (`messages`, `has_more`, `coverage`, `result`, `catchingUp`) let the freshness / HWM /
  // prompt-nav machinery that predates v4 read a v4 page; `messages` is filled by the caller
  // (stream-view) from the turns.
  function normalizeConversationPageV4(source) {
    const status = String(source.status || 'ready');
    const turns = Array.isArray(source.turns) ? source.turns : [];
    const rowHwm = normalizeConversationHwm(source);
    const hasOlder = source.hasOlder === true;
    const hasNewer = source.hasNewer === true;
    const olderCursor = source.olderCursor ? String(source.olderCursor) : null;
    const newerCursor = source.newerCursor ? String(source.newerCursor) : null;
    const turnCount = Number.isFinite(Number(source.turnCount)) ? Number(source.turnCount) : turns.length;
    const page = {
      contractVersion: 4,
      legacy: false,
      status,
      generation: source.generation == null ? null : String(source.generation),
      turns,
      hasOlder,
      olderCursor,
      hasNewer,
      newerCursor,
      turnCount,
      // Human prompts CTM holds for the session (null on an older envelope).
      humanTurns: typeof source.humanTurns === 'number' && Number.isFinite(source.humanTurns) ? source.humanTurns : null,
      outline: Array.isArray(source.outline) ? source.outline : null,
      reprimeAround: Number.isInteger(source.reprimeAround) ? source.reprimeAround : null,
      rowHwm,
      messages: [],
      total: turnCount,
      has_more: hasOlder,
      partial: false,
      transient: false,
      catchingUp: status === 'syncing',
      cacheFresh: true,
      freshnessEnvelope: null,
      result: { status, source: 'v4', reason: '', transient: false },
      coverage: { kind: 'turns', authoritative: status === 'ready', hasOlder, olderCursor, newerCursor },
      protocol: { missingFields: [], error: '', errorCause: '' },
    };
    // Revision 4 is normalized against the conversation-v4 observation view. The legacy 25
    // fields above are built and read exactly as before; the carrier (when loaded) only APPENDS
    // its own typed copy, so content, cursors, HWM, status and coverage are untouched and an
    // unqualified pair is at most an own null beside a literal marker. A classic facade that is
    // present but carries no callable method is the same metadata downgrade as an absent one.
    if (historyObservation
        && typeof historyObservation.historyViewObservationFields === 'function') {
      Object.assign(
        page,
        historyObservation.historyViewObservationFields(source, 'conversation-v4'),
      );
    }
    return page;
  }

  // The only non-v4 body a v4 request can still get is the server's degraded PENDING envelope
  // (lib/conversation-read-protocol.js pendingConversationEnvelope: 200, result.transient, a
  // retryAfterMs): not content and not an error, the caller's retry ladder owns it. Anything else
  // that is not v4 is an unexpected contract (transient:false, zero turns) and the caller rejects it.
  function normalizeConversationPagePending(body) {
    const source = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const resultValue = source.result && typeof source.result === 'object' ? source.result : {};
    const transient = resultValue.transient === true;
    const retryAfterMs = finiteOr(source.retryAfterMs, 0);
    return {
      contractVersion: finiteOr(source.contractVersion, 0),
      legacy: true,
      status: transient ? 'pending' : 'unexpected',
      generation: null,
      turns: [],
      hasOlder: false,
      olderCursor: null,
      hasNewer: false,
      newerCursor: null,
      turnCount: 0,
      outline: null,
      reprimeAround: null,
      rowHwm: null,
      messages: [],
      total: 0,
      has_more: false,
      partial: false,
      transient,
      retryAfterMs,
      catchingUp: false,
      cacheFresh: false,
      freshnessEnvelope: null,
      result: {
        status: String(resultValue.status || 'unavailable'),
        source: String(resultValue.source || ''),
        reason: String(resultValue.reason || ''),
        transient,
      },
      coverage: { kind: 'turns', authoritative: false, hasOlder: false, olderCursor: null, newerCursor: null },
      protocol: { missingFields: [], error: '', errorCause: '' },
    };
  }

  function normalizeConversationPage(body) {
    if (body && typeof body === 'object' && !Array.isArray(body) && Number(body.contractVersion) === 4) {
      return normalizeConversationPageV4(body);
    }
    return normalizeConversationPagePending(body);
  }

  return {
    normalizeConversationHwm,
    normalizeConversationPage,
  };
});
