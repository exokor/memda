'use strict';
// GET /api/session/:id/painted-rows?epoch=<int>&from=<int, may be negative>&count=<1..500>[&capture=<int>[&tokens=1]][&trace=1]
// Rows the session host's painted-row recorder kept
// (lib/painted-row-recorder.js), by document index. The HOST answers ('painted-read' op, lib/headless-term-service.js);
// this route never goes through the read pool and never reads a file. An `epoch` other than the current one answers
// with the current state and no rows, so a viewer learns the numbering was rebased instead of receiving rows of another one.
//   200 { ok: true, epoch, top, pinned, floor, revision, revisedFrom, breaks, from, rows: string[] }  (revision: rows the viewer may hold
//       changed when it grew; revisedFrom: the lowest index the latest revision changed, null when none; breaks: [{ at, reason }]) (+ captures: { total, kept }, capture: the n-th kept
//       restart capture or null, only when `capture` was given: the recorder's exact inputs at a restart, for offline replay;
//       with `tokens=1` (valid only together with `capture`) the capture is the committable text-free form, every distinct row
//       replaced by a token: lib/painted-row-recorder.js tokenizeCapture; with `trace=1` the body carries `trace`: the recorder's last sample
//       decisions (diagnostics, host env CTM_PAINTED_TRACE_MAX; [] when tracing is off) -- an empty array is a valid answer)
//   400 { ok: false, reason: 'bad-request' }       invalid session id, or epoch / from / count is not a plain integer (from may be negative), or tokens is not 1 / is given without capture, or trace is not 1
//   404 { ok: false, reason: 'no-session' }        unknown session, or the host reports no mirror / no recorder
//   503 { ok: false, reason: 'host-unavailable' }  the host did not answer in time
const PAINTED_ROWS_MAX = 500;
const PAINTED_ASK_TIMEOUT_MS = 1500;
const PLAIN_INTEGER_RE = /^\d{1,15}$/;
const SIGNED_INTEGER_RE = /^-?\d{1,15}$/;

// The bounded ask (same shape as activation-topup.js createMirrorStatusReader): resolves the host's reply, or
// { known: false, unavailable: true } when the host does not answer in time or cannot be posted to. The deadline is
// an AbortSignal (no timer of ours to clear); the listener is removed on every path.
function createPaintedRowsReader({ headlessWorker, timeoutMs = PAINTED_ASK_TIMEOUT_MS }) {
  return function readPaintedRows(sessionId, query) {
    return new Promise((resolve) => {
      const requestId = `painted-read-${String(sessionId).slice(0, 8)}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const deadline = AbortSignal.timeout(timeoutMs);
      const finish = (value) => { deadline.removeEventListener('abort', onDeadline); headlessWorker.off('message', onMessage); resolve(value); };
      const onDeadline = () => finish({ known: false, unavailable: true });
      const onMessage = (response) => {
        if (!response || response.type !== 'painted-read-result' || response.sessionId !== sessionId || response.requestId !== requestId) return;
        finish(response);
      };
      deadline.addEventListener('abort', onDeadline, { once: true });
      headlessWorker.on('message', onMessage);
      try {
        headlessWorker.postMessage({ type: 'painted-read', sessionId, requestId, epoch: query.epoch, from: query.from, count: query.count, ...(Number.isFinite(query.afterMs) ? { afterMs: query.afterMs } : {}), ...(Number.isFinite(query.fenceMs) ? { fenceMs: query.fenceMs } : {}), ...(Number.isFinite(query.capture) ? { capture: query.capture } : {}), ...(query.tokens === true ? { tokens: true } : {}), ...(query.trace === true ? { trace: true } : {}) });
      } catch {
        finish({ known: false, unavailable: true }); // HANDLE: the host cannot be reached; the caller answers 503
      }
    });
  };
}

function reply(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

// The whole route. `read` is createPaintedRowsReader's function (or a stub); `sessionIdRe` is server.js's SESSION_ID_RE.
async function servePaintedRows(res, url, encodedSessionId, { read, sessionIdRe }) {
  let sessionId = '';
  try { sessionId = decodeURIComponent(encodedSessionId || ''); } catch { sessionId = ''; /* HANDLE: a malformed escape is a bad request below */ }
  const [epochParam, fromParam, countParam] = ['epoch', 'from', 'count'].map((name) => url.searchParams.get(name));
  if (!sessionIdRe.test(sessionId) || !PLAIN_INTEGER_RE.test(String(epochParam)) || !SIGNED_INTEGER_RE.test(String(fromParam)) || !PLAIN_INTEGER_RE.test(String(countParam))) return reply(res, 400, { ok: false, reason: 'bad-request' });
  const [epoch, from, count] = [epochParam, fromParam, countParam].map(Number);
  const captureParam = url.searchParams.get('capture');
  if (captureParam !== null && !PLAIN_INTEGER_RE.test(captureParam)) return reply(res, 400, { ok: false, reason: 'bad-request' });
  const capture = captureParam === null ? null : Number(captureParam);
  const tokensParam = url.searchParams.get('tokens');
  if (tokensParam !== null && (tokensParam !== '1' || capture === null)) return reply(res, 400, { ok: false, reason: 'bad-request' });
  const traceParam = url.searchParams.get('trace');
  if (traceParam !== null && traceParam !== '1') return reply(res, 400, { ok: false, reason: 'bad-request' });
  if (count < 1) return reply(res, 400, { ok: false, reason: 'bad-request' });
  const result = await read(sessionId, { epoch, from, count: Math.min(count, PAINTED_ROWS_MAX), ...(capture !== null ? { capture } : {}), ...(tokensParam !== null ? { tokens: true } : {}), ...(traceParam === '1' ? { trace: true } : {}) });
  if (result && result.unavailable === true) return reply(res, 503, { ok: false, reason: 'host-unavailable' });
  if (!result || result.known !== true) return reply(res, 404, { ok: false, reason: 'no-session' });
  const rows = Array.isArray(result.rows) ? result.rows.map(String) : [];
  return reply(res, 200, { ok: true, epoch: result.epoch, top: result.top, pinned: result.pinned, floor: result.floor, revision: result.revision, revisedFrom: result.revisedFrom ?? null, breaks: Array.isArray(result.breaks) ? result.breaks : [], from: result.from, rows, ...(capture !== null ? { captures: result.captures || { total: 0, kept: 0 }, capture: result.capture || null } : {}), ...(traceParam === '1' ? { trace: result.trace || [] } : {}) });
}

module.exports = { createPaintedRowsReader, servePaintedRows, PAINTED_ROWS_MAX };
