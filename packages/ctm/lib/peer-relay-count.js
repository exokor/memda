'use strict';

// The relay-traffic byte counter for peer-transport's FALLBACK dial — the branch
// that actually crosses the relay (`const fetchFn = fetchImpl || globalThis.fetch`). The pinned LAN
// branch has always reported its bytes; this one counts the request body it sends and the response body
// it hands back, tagged with HOW the dial travelled (`via`) and WHY (`stream` = the dial purpose).
//
// It is an ordinary module, NOT a split part, because `lib/peer-transport/parts/01-note-socket.js` sits
// against the 1,500-line cap (lint/file-size.config.json rule (b)) and a new part cannot be planned for
// that entry. The part owns the url/host/body rules (`_parse`, `_isLanDial`, `_purposeOf`,
// `_bodyByteLength`, `_isWebStreamBody`) and hands them in through `createRelayCounter`, so each rule
// keeps ONE implementation and there is no require cycle back into the split entry.
//
// The ONE source of a row's RELAY hostnames is `member-dial-candidates.relayHostnamesOf` — the very
// rule `classifyDialUrl` labels `kind:'relay'` with — never a second list that could drift.

const { noteBytes } = require('./peer-traffic-accounting');
const { relayHostnamesOf } = require('./member-dial-candidates');
const { getRelayBudget } = require('./relay-budget');

/**
 * Build the counter over the split part's own url/host/body helpers.
 *
 * @param {{parseUrl: Function, isLanDial: Function, purposeOf: Function, bodyByteLength: Function, isWebStreamBody: Function}} host
 *   the part's `_parse` / `_isLanDial` / `_purposeOf` / `_bodyByteLength` / `_isWebStreamBody`
 * @returns {{classifyVia: Function, dialNoteContext: Function, withCountedRequestBody: Function, withCountedResponseBody: Function}}
 */
function createRelayCounter({ parseUrl, isLanDial, purposeOf, bodyByteLength, isWebStreamBody }) {
  /**
   * How one dial travelled — `lan` = a pinned private-LAN dial (the same
   * `_isLanDial` test the pinned branch makes), `relay` = the hostname is one of the peer's relay hosts
   * (supplied as `relayHosts`, produced by `member-dial-candidates.relayHostnamesOf` — the ONE source,
   * so this never keeps a second list), `direct` = any other dial this transport made itself. A url that
   * cannot be parsed is `direct`, never a new value.
   *
   * @param {string} url the dial url
   * @param {{isLanHost?: Function|null, relayHosts?: string[]|null}} [options]
   * @returns {'lan'|'relay'|'direct'}
   */
  function classifyVia(url, { isLanHost = null, relayHosts = null } = {}) {
    const parsed = parseUrl(url);
    if (!parsed) return 'direct';
    const hostname = String(parsed.hostname || '').toLowerCase();
    if (isLanDial(hostname, isLanHost)) return 'lan';
    for (const entry of Array.isArray(relayHosts) ? relayHosts : []) {
      const host = String(entry || '').toLowerCase();
      if (!host) continue;
      // The same relay rule `classifyDialUrl` applies: an exact origin host, or a host UNDER the row's
      // relay base domain (the alias slug's slot).
      if (hostname === host || hostname.endsWith(`.${host}`)) return 'relay';
    }
    return 'direct';
  }

  /** The dial facts every ledger note on this path carries; `{rowId, purpose, via}`. */
  function dialNoteContext(url, init, { row = null, isLanHost = null } = {}) {
    const rowId = row && typeof row === 'object' ? (row.instanceId || row.instance_id || '') : '';
    return { rowId: rowId || '-', purpose: purposeOf(init), via: classifyVia(url, { isLanHost, relayHosts: relayHostnamesOf(row) }) };
  }

  /** The request body's byte length, or 0 for a shape this transport does not measure (a web stream). */
  function requestBodyBytes(dialInit) {
    try {
      return bodyByteLength(dialInit ? dialInit.body : undefined) || 0;
    } catch {
      return 0; // expected: an unmeasurable body is admitted as 0 bytes rather than failing the dial
    }
  }

  /**
   * The relay byte budget's verdict for ONE dial, asked BEFORE `fetch` is called.
   *
   * `lan`/`direct` legs never cross the relay, so they get `null` — no budget call at all (the pinned
   * LAN branch keeps its own accounting). A `relay` leg gets the budget's verdict:
   * `{ok:true, feature, release}` or `{ok:false, feature, reason}` with `reason` one of
   * `relay_policy_never` / `relay_budget_exhausted` / `relay_policy_dev_instance` / `relay_self_dial`.
   * A caller that admits a `send` releases the reservation once the ledger holds the request bytes.
   *
   * @param {{rowId?: string, purpose?: string, via?: string}} ctx the dial note context
   * @param {{host?: string, bodyBytes?: number}} [options] the dial's host and request-body length
   * @returns {{ok: boolean, feature: string, reason?: string, release?: Function}|null}
   */
  function admitRelayDial(ctx, { host = '', bodyBytes = 0 } = {}) {
    if (!ctx || ctx.via !== 'relay') return null;
    try {
      return getRelayBudget().admit({ purpose: ctx.purpose, host, bodyBytes, side: 'send', peerId: ctx.rowId });
    } catch {
      return null; // expected: a budget fault must never fail a dial the budget cannot judge; it is counted anyway
    }
  }

  /** Record one direction of one dial; never throws (accounting is diagnostics). */
  function noteDialBytes(ctx, direction, bytes) {
    if (!ctx || !bytes) return;
    try {
      noteBytes({ peerId: ctx.rowId || '-', stream: ctx.purpose, direction, bytes, via: ctx.via });
    } catch {
      /* expected: accounting is diagnostics and must never block or fail the dial it describes */
    }
  }

  /**
   * A pass-through copy of a web `ReadableStream` that counts the bytes it delivers. Every chunk is
   * enqueued unchanged, so the consumer sees a byte-identical body; `onDone` runs ONCE, when the source
   * ends, errors or is cancelled, which is when the count is trustworthy.
   */
  function countingWebStream(stream, onChunk, onDone) {
    const reader = stream.getReader();
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      try {
        onDone();
      } catch {
        /* expected: a counting fault must never fail the body it describes */
      }
    };
    return new ReadableStream({
      async pull(controller) {
        try {
          const { done: ended, value } = await reader.read();
          if (ended) {
            finish();
            controller.close();
            return;
          }
          if (value && value.byteLength) onChunk(value.byteLength);
          controller.enqueue(value);
        } catch (error) {
          finish();
          controller.error(error); // REPORT: the reader sees the transport failure, exactly as a live stream would
        }
      },
      cancel(reason) {
        finish();
        return reader.cancel(reason);
      },
    });
  }

  /**
   * Count the REQUEST body of a fallback dial. A plain string/Buffer/Uint8Array counts immediately; a
   * web stream is wrapped in a pass-through that counts as it is read; any other shape counts as 0
   * (never guessed). Returns the init to hand to `fetch` — the caller's object is never mutated.
   */
  function withCountedRequestBody(dialInit, ctx) {
    const body = dialInit ? dialInit.body : undefined;
    if (body === undefined || body === null) return dialInit;
    const plain = bodyByteLength(body);
    if (plain) {
      noteDialBytes(ctx, 'out', plain);
      return dialInit;
    }
    if (isWebStreamBody(body)) {
      let seen = 0;
      let counted = false;
      const report = () => {
        if (counted) return;
        counted = true;
        noteDialBytes(ctx, 'out', seen);
      };
      try {
        return { ...dialInit, body: countingWebStream(body, (n) => { seen += n; }, report) };
      } catch {
        return dialInit; // expected: an unreadable body is left exactly as it was, just uncounted
      }
    }
    return dialInit; // any other body shape is not this transport's to measure
  }

  /**
   * Record the RESPONSE body bytes of a fallback dial through a pass-through counting stream, when the
   * body ends/errors/cancels. The Response handed back is byte-identical (same status, statusText,
   * headers and body bytes); only the body's identity changes, so `noteBytes` sees the real count.
   */
  function withCountedResponseBody(response, ctx) {
    try {
      if (!response || !response.body || typeof response.body.getReader !== 'function') return response;
      let seen = 0;
      let counted = false;
      const report = () => {
        if (counted) return;
        counted = true;
        noteDialBytes(ctx, 'in', seen);
      };
      const body = countingWebStream(response.body, (n) => { seen += n; }, report);
      return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    } catch {
      return response; // expected: a body that cannot be tapped is handed back untouched, just uncounted
    }
  }

  return {
    classifyVia,
    dialNoteContext,
    admitRelayDial,
    requestBodyBytes,
    withCountedRequestBody,
    withCountedResponseBody,
  };
}

module.exports = { createRelayCounter };
