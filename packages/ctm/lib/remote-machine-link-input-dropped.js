'use strict';

// "a refused relayed keystroke is never silent".
//
// The box charges a hub viewer's relayed keystroke (`input`) to the per-`(principal, session)`
// `terminal-input` rate kind, so a
// fast typer — or one unspaced paste — can be REFUSED. That refusal arrives here as an ordinary
// `auth-error` carrying `messageType: 'input'` and the session id in `payload.id` (the box's
// `_sendWsAuthFailure`). Because a keystroke is deliberately NOT in `REMEMBER_TYPES` (it has no reply
// to correlate, lib/remote-machine-link.js), no pending origin exists to route the refusal to — so
// before the keystroke simply vanished and the viewer's typing silently stopped.
//
// What this module does: deliver the EXISTING client frame `{type:'input-dropped', id, reason}` (s2c
// row: public/js/protocol.js; the consumer `onInputDropped` in public/js/terminal/runtime-19.js reads
// `id` and `reason`) to every hub socket VIEWING that mirror session on this link, at most ONCE per
// (session, socket) per second — a 600-frame paste refused inside one tick becomes ONE frame on the
// wire, not 600. A session nobody views, or a refusal naming no session, delivers nothing and never
// throws.
//
// WHY IT IS BESIDE THE LINK, NOT INSIDE IT. lib/remote-machine-link.js was exactly at its 1,500-line
// cap (tools/file-size-lint.js) before and the call site pushed it over. This is the
// sanctioned remedy — a PURE EXTRACTION into its own module (same frames, byte-identical behaviour),
// never a raised ceiling. Like its siblings (remote-machine-link-delivery.js,
// remote-machine-link-sinks.js) it is DI'd from the link and never requires it back, so lib/** stays
// acyclic.

// The coalescing window: one `input-dropped` per (session, hub socket) per second. The box's
// `terminal-input` refill is 6,000/min, so a viewer can never meaningfully exceed this without the
// refusal being a sustained overrun — one frame per second is enough for the client's toast.
const INPUT_DROPPED_COALESCE_MS = 1000;

// The three NEW reasons a
// hub-side input-ledger refusal names — an entry too old / evicted at a bound (`relay_replay_overflow`),
// still held when the link was destroyed, or held toward a box that does not advertise `relayInputDedupe`.
// A refusal is NEVER silent: each reaches every viewing socket through the same coalescer below (the
// client's `onInputDropped`/toast reads `id` + `reason`), plus one `relay-upstream-drop` record. The
// coalescing window and the socket-keyed dedupe are UNCHANGED by this list.
//
// The fourth is
// `relay_superseded` — a held keystroke the BOX's admission arbiter refused because newer direct input at
// the box won (lib/relay-held-order.js). The box answers it on the same socket
// (server/parts/36-image-delivery.js) and the hub frees that exact ledger seq as refused. It joins this
// registry so the reason is a named, known one on both sides.
const RELAY_INPUT_DROP_REASONS = Object.freeze(['relay_link_lost', 'relay_replay_overflow', 'relay_box_no_dedupe', 'relay_superseded']);

/**
 * Build the router over the link's own helpers (injected, so this module never requires the link
 * back — lib/** stays acyclic).
 *
 * @param {object} deps
 * @param {(value: unknown, max: number) => string} deps._string the link's bounded string coercion
 * @param {(frame: object) => string} deps._frameSessionId the link's frame -> session-id reader
 * @param {(ctx: object, frame: object, d: object) => void} deps._sendFrame the link's per-socket sender
 * @returns {{ routeInputDropped: (link: object, frame: object, d: object) => void }}
 */
function createInputDroppedRouter({ _string, _frameSessionId, _sendFrame }) {
  /**
   * The box refused a relayed `input` for a session this link views. Tell every hub socket viewing
   * that session, at most once per (session, socket) per second.
   */
  function routeInputDropped(link, frame, d) {
    const sessionId = _frameSessionId(frame);
    const viewers = sessionId ? link.viewers.get(sessionId) : null;
    if (!viewers || viewers.size === 0) return;
    // A box auth-error names its verdict in `code`/`error`; a hub-ledger refusal passes the
    // reason directly. Either way the emitted frame keeps the client's shape `{ type, id, reason }`.
    const reason = _string(frame.reason || frame.code || frame.error, 40) || 'rate_limited';
    const now = d.now();
    for (const ctx of viewers) {
      if (!ctx || !ctx.ws) continue;
      // Coalesce on the SOCKET (process-lifetime state hung on the ws object, keyed by session), so
      // two sessions viewed through one socket keep their own windows and a reconnecting socket
      // starts fresh. The map is created lazily — nothing else puts it there.
      if (!(ctx.ws._ctmInputDroppedAt instanceof Map)) ctx.ws._ctmInputDroppedAt = new Map();
      const last = Number(ctx.ws._ctmInputDroppedAt.get(sessionId)) || 0;
      if (now - last < INPUT_DROPPED_COALESCE_MS) continue;
      ctx.ws._ctmInputDroppedAt.set(sessionId, now);
      _sendFrame(ctx, { type: 'input-dropped', id: sessionId, reason }, d);
    }
  }

  return { routeInputDropped };
}

module.exports = { createInputDroppedRouter, INPUT_DROPPED_COALESCE_MS, RELAY_INPUT_DROP_REASONS };
