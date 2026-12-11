'use strict';

const { contentOnlyRestoreSeed } = require('./restore-seed-modes');

// Owns the restored-scrollback probe/feed transaction. The host supplies archive,
// worker, session, and diagnostic boundaries; this module owns ordering and policy.
function createRestoredScrollbackHydrationRuntime(deps = {}) {
  const worker = deps.worker;
  const getSession = deps.getSession || (() => null);
  const flushArchive = deps.flushArchive || (async () => {});
  const readArchive = deps.readArchive || (async () => ({}));
  const decideAlignment = deps.decideAlignment || (() => ({ aligned: false, reason: 'probe-unavailable' }));
  const scrollDataRows = deps.scrollDataRows || (() => []);
  const computeSeamDrift = deps.computeSeamDrift || (() => ({ recordedSeamRow: null, drift: null }));
  const recordDiagnostic = deps.recordDiagnostic || (() => {});
  const snapshotOutputMarker = deps.snapshotOutputMarker || (() => null);
  const cacheSerializedSnapshot = deps.cacheSerializedSnapshot || (() => ({ stale: false }));
  const normalizeSnapshotScrollbackRows = deps.normalizeSnapshotScrollbackRows || ((value) => value);
  const maxBytes = Math.max(1, Number(deps.maxBytes) || 8 * 1024 * 1024);
  const feedSliceChars = Math.max(1, Number(deps.feedSliceChars) || 64 * 1024);
  const feedYieldMs = Math.max(0, Number(deps.feedYieldMs) || 0);
  const alignedEnabled = deps.alignedEnabled !== false;

  async function probeAlignment(sessionId, scrollData, recordedSeamRow) {
    await flushArchive(sessionId);
    let boundsProbe;
    try {
      boundsProbe = await readArchive('readScrollbackArchive', {
        sessionId, fromRow: 0, count: 1,
      }, {
        requestClass: 'interactive', timeoutMs: 5000, telemetryReason: 'hydration-alignment-bounds',
      });
    } catch {
      return { aligned: false, reason: 'bounds-unreadable', archiveLastRow: null };
    }
    const lastRow = Number.isFinite(boundsProbe?.archiveBounds?.lastRow)
      ? boundsProbe.archiveBounds.lastRow
      : null;
    if (lastRow === null) return { aligned: false, reason: 'archive-empty', archiveLastRow: null };
    const seamRow = Number.isFinite(recordedSeamRow) ? recordedSeamRow : null;
    if (seamRow !== null && seamRow > lastRow) {
      const decision = decideAlignment({ recordedSeamRow: seamRow, archiveLastRow: lastRow });
      return { aligned: false, reason: decision.reason, mode: null, archiveLastRow: lastRow };
    }
    const rowsFrom = seamRow !== null ? seamRow : lastRow;
    let rowsProbe;
    try {
      rowsProbe = await readArchive('readScrollbackArchive', {
        sessionId, fromRow: rowsFrom, count: 20,
      }, {
        requestClass: 'interactive', timeoutMs: 5000, telemetryReason: 'hydration-alignment-rows',
      });
    } catch {
      return { aligned: false, reason: 'bounds-unreadable', archiveLastRow: lastRow };
    }
    const decision = decideAlignment({
      recordedSeamRow: seamRow,
      archiveLastRow: lastRow,
      scrollRows: scrollDataRows(scrollData, 20),
      archiveRows: Array.isArray(rowsProbe?.rows) ? rowsProbe.rows : [],
    });
    return {
      aligned: decision.aligned === true,
      reason: decision.reason,
      mode: decision.mode || null,
      archiveLastRow: lastRow,
    };
  }

  function boundInput(sessionId, scrollData, seedAligned) {
    if (seedAligned) return scrollData;
    const text = String(scrollData || '');
    const byteLength = Buffer.byteLength(text);
    if (byteLength <= maxBytes) return scrollData;
    let tail = Buffer.from(text, 'utf8').subarray(byteLength - maxBytes).toString('utf8');
    const newline = tail.indexOf('\r\n');
    if (newline >= 0 && newline + 2 < tail.length) tail = tail.slice(newline + 2);
    const fedBytes = Buffer.byteLength(tail);
    recordDiagnostic(sessionId, 'hydration-overflow-unarchived', {
      reason: 'misaligned-ceiling', scrollDataBytes: byteLength, fedBytes, droppedBytes: byteLength - fedBytes,
    });
    return tail;
  }

  // Strip the
  // dead process's terminal modes from the seed so the NEW process alone decides the buffer and
  // the mouse. Applied to the whole (already bounded) string so a DECSET is never split across
  // feed slices. Idempotent, so hydrateInBackground (prepareSeed -> feed) records exactly one
  // 'restore-seed-modes' diagnostic -- at whichever stage actually removed a mode.
  // A
  // Claude restore additionally drops the dead process's alternate-screen picture, so a repeated
  // restore no longer stacks the old prompt box / status line / blank padding into history. The
  // count rides in the same diagnostic, which is also recorded when it alone is non-zero.
  // A Claude seed serialized while the alternate screen was active also loses its
  // normal-buffer prefix (residue of a process that never painted into the normal buffer), and the
  // removed length is reported as normalPrefixBytesDropped -- which alone also records the
  // diagnostic.
  function contentOnlySeed(sessionId, scrollData, seedRows, agentType) {
    const cleaned = contentOnlyRestoreSeed(scrollData, seedRows, {
      dropAltPicture: agentType === 'claude',
      dropNormalUnderAlt: agentType === 'claude',
    });
    if (cleaned.altEntersConverted || cleaned.altLeavesDropped || cleaned.mouseEnablesDropped
        || cleaned.altPicturesDropped || cleaned.normalPrefixBytesDropped) {
      recordDiagnostic(sessionId, 'restore-seed-modes', {
        altEntersConverted: cleaned.altEntersConverted,
        altLeavesDropped: cleaned.altLeavesDropped,
        mouseEnablesDropped: cleaned.mouseEnablesDropped,
        altPicturesDropped: cleaned.altPicturesDropped || 0,
        normalPrefixBytesDropped: cleaned.normalPrefixBytesDropped || 0,
        seedRows: seedRows === undefined ? null : seedRows,
      });
    }
    return cleaned.data;
  }

  async function prepareSeed(sessionId, scrollDataIn, opts = {}) {
    let probe = { aligned: false, reason: 'flag-off', archiveLastRow: null };
    if (alignedEnabled) {
      try {
        probe = await probeAlignment(sessionId, scrollDataIn, opts.recordedSeamRow);
      } catch (error) {
        probe = {
          aligned: false,
          reason: `probe-error:${error?.code || error?.message || 'unknown'}`,
          archiveLastRow: null,
        };
      }
    }
    const seam = computeSeamDrift(probe.archiveLastRow, opts.recordedSeamRow);
    recordDiagnostic(sessionId, 'restore-hydration-alignment', {
      aligned: probe.aligned === true,
      reason: probe.reason,
      scrollDataBytes: Buffer.byteLength(String(scrollDataIn || '')),
      archiveLastRow: probe.archiveLastRow,
      recordedSeamRow: seam.recordedSeamRow,
      drift: seam.drift,
    });
    return {
      data: contentOnlySeed(
        sessionId, boundInput(sessionId, scrollDataIn, probe.aligned === true),
        opts.seedRows, opts.agentType,
      ),
      seedAligned: probe.aligned === true,
      forwardDriftSeamRow: probe.mode === 'forward-drift' ? seam.recordedSeamRow : null,
    };
  }

  function feed(sessionId, scrollDataIn, opts = {}) {
    const seedAligned = opts.seedAligned === true;
    const forwardDriftSeamRow = Number.isFinite(opts.forwardDriftSeamRow)
      ? opts.forwardDriftSeamRow
      : null;
    const scrollData = contentOnlySeed(
      sessionId, boundInput(sessionId, scrollDataIn, seedAligned), opts.seedRows, opts.agentType,
    );
    if (!sessionId || !scrollData) {
      opts.onDone?.('empty');
      return;
    }
    let offset = 0;
    let finished = false;
    const finish = (status) => {
      if (finished) return;
      finished = true;
      try { opts.onDone?.(status || 'done'); } catch (observerError) { void observerError; }
    };
    const feedNext = () => {
      const session = getSession(sessionId);
      if (!session) return finish('missing');
      if (offset < scrollData.length) {
        const nextOffset = Math.min(scrollData.length, offset + feedSliceChars);
        worker.postMessage({
          type: 'feed', sessionId, data: scrollData.slice(offset, nextOffset), seed: true,
          seedAligned, forwardDriftSeamRow,
        });
        offset = nextOffset;
        const timer = setTimeout(feedNext, feedYieldMs);
        timer?.unref?.();
        return;
      }
      const requestId = `restore-cache-${sessionId.slice(0, 8)}-${Date.now()}`;
      const marker = snapshotOutputMarker(session);
      const cacheTimer = setTimeout(() => {
        worker.off('message', onRestoreCache);
        finish('timeout');
      }, 30000);
      const onRestoreCache = (response) => {
        if (response.type !== 'serialized' || response.requestId !== requestId) return;
        clearTimeout(cacheTimer);
        worker.off('message', onRestoreCache);
        const latest = getSession(sessionId);
        if (latest && response.data) {
          const stored = cacheSerializedSnapshot(latest, response, marker);
          if (stored.stale) {
            recordDiagnostic(sessionId, 'restore-cache-stale-output-after-request', {
              requestId, marker: stored.marker, current: stored.current,
            });
          }
        }
        finish('serialized');
      };
      cacheTimer?.unref?.();
      worker.on('message', onRestoreCache);
      worker.postMessage({
        type: 'serialize', sessionId, requestId,
        scrollback: normalizeSnapshotScrollbackRows(session._snapshotScrollbackRows),
      });
    };
    const timer = setTimeout(feedNext, feedYieldMs);
    timer?.unref?.();
  }

  function hydrateInBackground(sessionId, scrollData, opts = {}) {
    if (!sessionId || !scrollData) {
      opts.onDone?.('empty');
      return;
    }
    (async () => {
      const prepared = await prepareSeed(sessionId, scrollData, opts);
      feed(sessionId, prepared.data, {
        ...opts,
        seedAligned: prepared.seedAligned,
        forwardDriftSeamRow: prepared.forwardDriftSeamRow,
      });
    })();
  }

  return { probeAlignment, boundInput, prepareSeed, feed, hydrateInBackground };
}

module.exports = { createRestoredScrollbackHydrationRuntime };
