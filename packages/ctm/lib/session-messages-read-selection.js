'use strict';

function createSessionMessagesReadSelection(deps = {}) {
  const useV2History = deps.useV2History;
  const v2TotalFor = deps.v2Total;
  const rowTotalFor = deps.rowTotal;
  const cutoverFor = deps.cutoverState;
  const richProjectionCoversV2 = deps.richProjectionCoversV2;
  // a caller asking for the rich projection whose legacy store fails the coverage gate
  // loses it FOREVER today — nothing ever backfills legacy from the already-correct v2 store.
  // `scheduleLegacyHeal` is an optional, side-effecting hook (never awaited, never on the
  // response path) that the session-messages-page.js caller wires up with its own once-latch +
  // async scheduling; this module stays pure/dependency-injected like its siblings.
  const scheduleLegacyHeal = typeof deps.scheduleLegacyHeal === 'function'
    ? deps.scheduleLegacyHeal : null;

  function select(db, { sessionId, preferRichProjection = false, expectedRowCount } = {}) {
    const id = String(sessionId || '').trim();
    const useV2 = useV2History(db, id);
    const v2Total = useV2 ? v2TotalFor(db, id) : 0;
    const rowTotal = rowTotalFor(db, id);
    const hasExpected = Number.isInteger(Number(expectedRowCount))
      && Number(expectedRowCount) >= 0;
    const expected = hasExpected ? Number(expectedRowCount) : null;
    const cutover = cutoverFor(db, id);
    const cutoverActive = String(cutover?.state || '') === 'active';
    const sourceGeneration = cutoverActive
      ? Math.max(0, Number(cutover?.import_generation || 0))
      : null;
    const richCoverageChecked = preferRichProjection === true && cutoverActive;
    const richCovers = richCoverageChecked
      && richProjectionCoversV2(db, id, { legacyTotal: rowTotal, v2Total });
    const richEligible = richCoverageChecked && richCovers;
    if (richCoverageChecked && !richCovers && scheduleLegacyHeal) {
      scheduleLegacyHeal(db, id);
    }

    if (hasExpected && useV2 && expected === v2Total) {
      return { sourceAuthority: 'v2', total: v2Total, mismatch: false, sourceGeneration };
    }
    if (richEligible && (!hasExpected || expected === rowTotal)) {
      return {
        sourceAuthority: 'structured-projection',
        total: rowTotal,
        mismatch: false,
        sourceGeneration,
      };
    }
    if (!hasExpected && useV2) {
      return { sourceAuthority: 'v2', total: v2Total, mismatch: false, sourceGeneration };
    }
    if (!useV2 && (!hasExpected || expected === rowTotal)) {
      return { sourceAuthority: 'session-message-rows', total: rowTotal, mismatch: false };
    }
    return {
      sourceAuthority: 'none', total: expected ?? 0, mismatch: true, v2Total, rowTotal,
    };
  }

  function decorate(page, selection, includeSelection) {
    if (!includeSelection) return page;
    return {
      ...page,
      sourceAuthority: selection.sourceAuthority,
      ...(selection.sourceGeneration == null
        ? {}
        : { sourceGeneration: Number(selection.sourceGeneration) }),
      readSourceMismatch: selection.mismatch === true,
    };
  }

  function getMessagesHwm(db, {
    sessionId, preferRichProjection = false,
  } = {}) {
    const id = String(sessionId || '').trim();
    const selection = select(db, { sessionId: id, preferRichProjection });
    if (selection.sourceAuthority === 'v2') {
      const row = db.prepare(`
        SELECT COUNT(*) AS rowCount,COALESCE(MAX(i.item_id),0) AS maxRowId,
               COALESCE(MAX(i.item_id),-1) AS maxMessageIndex,
               COALESCE(MAX(i.created_at_ms),0) AS maxCreatedAtMs
          FROM conversation_text_items_v2 i
          JOIN conversation_item_placement_v2 p
            ON p.session_id=i.session_id AND p.stable_key=i.stable_key
         WHERE i.session_id=? AND p.visible=1
      `).get(id) || {};
      return {
        rowCount: Number(row.rowCount || 0),
        maxRowId: Number(row.maxRowId || 0),
        maxMessageIndex: Number(row.maxMessageIndex ?? -1),
        rowMaxTimestamp: Number(row.maxCreatedAtMs || 0) > 0
          ? new Date(Number(row.maxCreatedAtMs)).toISOString() : '',
        projectionEpoch: selection.sourceGeneration == null
          ? 0 : Number(selection.sourceGeneration),
        sourceAuthority: selection.sourceAuthority,
      };
    }
    // The only non-v2 selection outcome reachable now
    // is a row-count mismatch ('none') -- v2 is the sole history source, so there is no
    // legacy row store left to report a HWM from.
    return {
      rowCount: 0, maxRowId: 0, maxMessageIndex: -1, rowMaxTimestamp: '', projectionEpoch: 0,
      sourceAuthority: selection.sourceAuthority,
    };
  }

  return { decorate, getMessagesHwm, select };
}

module.exports = { createSessionMessagesReadSelection };
