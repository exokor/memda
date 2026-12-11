// A phone whose private-scope identity read (`GET /api/auth/identity`, the ONE read the scope proves
// itself with) fails can be shown "not paired with this computer yet" even though it IS paired: the
// not-paired verdict comes from an EMPTY failure reason (public/m/app.js `missingToken = !reason || …`)
// while the scope snapshot holds the real cause (`private_scope_auth_unavailable`, httpStatus 503).
//
// This module is the ONE place that turns the evidence the phone already holds into the copy, the
// connection chip and the actions a blocked page may show, and the ONE blocked card's markup.
// It is a classic script, loaded by public/m/index.html before /m/app.js and named in the
// MOBILE asset epoch (server/init/12.js), UMD exactly like public/m/reachability-notice.js. Nothing
// here reads the DOM, app state or the network: app.js hands the evidence and its own escaper in, so
// app.js (line-frozen) gains no second classifier and no second renderer.
(function(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMPhoneBlockedState = api;
})(typeof window !== 'undefined' ? window : globalThis, function createPhoneBlockedStateModule() {
  'use strict';

  // The ONLY codes that mean "this phone holds no usable pairing for THIS origin". Moved out of
  // app.js so no renderer can spell its own fallback and re-invent "empty reason ⇒ not paired".
  const MISSING_AUTH_CODES = new Set(['unauthorized', 'missing_token', 'missing-token', 'auth_required']);

  // Rule 5: the server said the pairing existed and no longer does. A terminal code is never a
  // "pair again" claim on its own — the card keeps the re-check and names the phone URL.
  const TERMINAL_AUTH_CODES = new Set([
    'token_revoked', 'token_expired', 'invalid_token', 'signed_out',
    'device_revoked', 'device_expired', 'iphone_revoked',
  ]);

  // Rule 6: the scope proved this phone but the origin's instance/identity moved underneath it.
  const IDENTITY_CHANGED_CODES = new Set(['instance_changed', 'identity_mismatch']);

  // The ONE sentence the not-paired state may say. It is a literal, never an interpolation, and it
  // lives ONLY here — tests/phone-blocked-state.test.js asserts app.js no longer contains it.
  const NOT_PAIRED_COPY = 'This phone is not paired with this computer yet.';
  // Every "the private data did not load" card says this much: nothing left the phone.
  const NOTHING_SENT_COPY = 'Saved sessions and queued actions were not opened or sent.';
  // The relay EDGE answered its apex, so the reset we saw is a relay refusal — this
  // computer is probably up. Literal copy, never interpolated.
  const RELAY_REFUSED_DETAIL = "The relay service is up, but it reset this phone's connection to this computer's address. The computer is probably still running — this usually means the relay's data allowance is used up, or the relay is limiting this address. Saved sessions and queued actions were not opened or sent.";
  // The relay did not answer at all — this is the phone's own network, not the computer.
  const EDGE_SILENT_DETAIL = "This phone can't reach the relay service at all. Check this phone's internet connection. Saved sessions and queued actions were not opened or sent.";
  // Today's copy for a page with no phone token at all (app.js's third ad-hoc fallback).
  const NO_TOKEN_COPY = 'No CTM phone token was sent for this URL. Open the paired phone URL or pair this origin from your computer.';
  // A HELD transient auth failure whose read DID reach the server (a 503 retry code, an ambiguous
  // 401): an auth problem, but one that is retrying on its own — never a pairing verdict. One
  // literal: app.js reads it back for its two other transient-auth renders, so the copy cannot drift.
  const RECONNECTING_COPY = 'CTM is reconnecting this phone. Your pairing is kept, and CTM will retry automatically.';

  /** Codes arrive dashed or underscored depending on the producer; one spelling for every comparison. */
  function normalizeCode(value) {
    return String(value == null ? '' : value).trim().replace(/-/g, '_');
  }

  /** Rule 5 accepts the three named codes plus the whole `device_token_*` family. */
  function isTerminalAuthCode(code) {
    return TERMINAL_AUTH_CODES.has(code) || code.startsWith('device_token_');
  }

  /** What the card may call this origin: the machine's display name, else the host, else nothing. */
  function machineLabel(evidence) {
    return String(evidence.machineName || '').trim() || String(evidence.host || '').trim();
  }

  /**
   * The blocked-state classifier — precedence is first-match-wins and every branch names its evidence.
   * An empty `authActionReason` can never reach `not_paired`: only a server-stated
   * MISSING_AUTH_CODES value on this origin's own identity read does.
   *
   * @param {object} evidence
   * @param {string}  evidence.authActionReason  state.authActionReason ('' when none)
   * @param {string}  evidence.privateScopeError state.privateScopeError ('' when none)
   * @param {number}  evidence.httpStatus        mobilePrivateStateRuntime.snapshot()?.httpStatus (0 = network/timeout; NaN = unknown)
   * @param {object|null} evidence.transientAuth state.transientAuth
   * @param {'pending'|'skipped'|'edge_answers'|'edge_silent'|undefined} [evidence.edgeCheck] the relay-apex probe's verdict
   * @param {boolean} evidence.authenticated     state.auth?.authenticated === true
   * @param {boolean} evidence.online            navigator.onLine !== false
   * @param {string}  evidence.host              location.host
   * @param {string}  evidence.machineName       this origin's display name ('' if unknown)
   * @returns {{kind: 'offline'|'unreachable'|'relay_refused'|'restarting'|'locked'|'not_paired'|'signed_out'|'identity_changed'|'paused',
   *            chip: string, title: string, detail: string, code: string,
   *            actions: Array<'retry'|'pair'|'sign_in'>, host: string, machineName: string}}
   */
  function classifyPhoneBlockedState(evidence) {
    const e = evidence && typeof evidence === 'object' ? evidence : {};
    const code = normalizeCode(e.authActionReason);
    const scopeCode = normalizeCode(e.privateScopeError);
    const status = Number(e.httpStatus);
    const host = String(e.host || '');
    const label = machineLabel(e);
    const edgeCheck = e.edgeCheck;
    const shared = { host, machineName: label };

    // 1 — no transport at all. Nothing was sent anywhere; this is not an auth verdict.
    if (e.online === false) {
      return Object.assign({
        kind: 'offline', chip: 'Offline', title: "You're offline", code: code || scopeCode || 'offline',
        detail: 'Saved sessions and queued actions were not opened or sent. CTM will retry when this phone is back online.',
        actions: ['retry'],
      }, shared);
    }

    // 2 — the origin (or its relay) did not answer: a held TRANSPORT failure, or no HTTP status at
    // all. A `machine_restarting` answer is the planned-restart flavour of the same fact.
    const transportFailure = typeof globalThis.CTMReachabilityNotice?.isTransportFailure === 'function'
      && globalThis.CTMReachabilityNotice.isTransportFailure(e.transientAuth);
    if (transportFailure || status === 0) {
      if (code === 'machine_restarting' || scopeCode === 'machine_restarting') {
        return Object.assign({
          kind: 'restarting', chip: 'Restarting', title: `${label} is restarting`, code: code || scopeCode,
          detail: 'Reconnecting automatically. Your pairing is kept.', actions: ['retry'],
        }, shared);
      }
      // The relay's APEX answered the probe, so the reset is a relay REFUSAL — this
      // computer is probably still running. Never the offline claim, never a pairing verdict.
      if (edgeCheck === 'edge_answers') {
        return Object.assign({
          kind: 'relay_refused', chip: 'Relay refused', title: `The relay is refusing connections to ${label}`, code: code || scopeCode || 'relay_refused',
          detail: RELAY_REFUSED_DETAIL, actions: ['retry'],
        }, shared);
      }
      // The relay did not answer either — this phone cannot reach the relay service. Same
      // card as the unreachable state, with the phone's own connection named as the cause. An absent,
      // skipped or still-pending probe keeps the historical copy byte-for-byte.
      return Object.assign({
        kind: 'unreachable', chip: "Can't reach", title: `Can't reach ${label}`, code: code || scopeCode || 'unreachable',
        detail: edgeCheck === 'edge_silent'
          ? EDGE_SILENT_DETAIL
          : 'This computer or its relay connection is offline. Saved sessions and queued actions were not opened or sent.',
        actions: ['retry'],
      }, shared);
    }

    // 2b — the server DID answer, and the app is already holding that answer for a retry (a 503 retry
    // code, an ambiguous 401). The evidence names an auth fact that is retrying by itself, so this is
    // NOT the transport verdict above and NOT a pairing verdict: it keeps today's reconnecting copy
    // (mobile-pwa.spec.js "retries transient token lookup failures", mobile-unreachable.spec.js).
    if (e.transientAuth && typeof e.transientAuth === 'object') {
      return Object.assign({
        kind: 'paused', chip: 'Retrying', title: 'Private phone data is paused.', code: code || 'device_token_lookup_failed',
        detail: RECONNECTING_COPY, actions: ['retry'],
      }, shared);
    }

    // 2c — a 5xx that no held retry explains: the box behind this origin is not serving. Same card as
    // the transport outage, because from the phone's seat that is the same fact.
    if (Number.isFinite(status) && status >= 500) {
      if (code === 'machine_restarting' || scopeCode === 'machine_restarting') {
        return Object.assign({
          kind: 'restarting', chip: 'Restarting', title: `${label} is restarting`, code: code || scopeCode,
          detail: 'Reconnecting automatically. Your pairing is kept.', actions: ['retry'],
        }, shared);
      }
      return Object.assign({
        kind: 'unreachable', chip: "Can't reach", title: `Can't reach ${label}`, code: code || scopeCode || 'unreachable',
        detail: 'This computer or its relay connection is offline. Saved sessions and queued actions were not opened or sent.',
        actions: ['retry'],
      }, shared);
    }

    // 3 — the server answered, with a lock.
    if (code === 'ip_locked') {
      return Object.assign({
        kind: 'locked', chip: 'Locked', title: 'CTM is temporarily locked.', code,
        detail: 'Your pairing is kept, and CTM will retry when the lock ends.', actions: ['retry'],
      }, shared);
    }

    // 4 — the server said there is no pairing for this origin. The only path to "not paired".
    if (MISSING_AUTH_CODES.has(code)) {
      return Object.assign({
        kind: 'not_paired', chip: 'Sign in', title: NOT_PAIRED_COPY, code,
        detail: NOTHING_SENT_COPY, actions: ['pair', 'retry'],
      }, shared);
    }

    // 5 — the pairing existed and the server no longer honours it.
    if (isTerminalAuthCode(code)) {
      return Object.assign({
        kind: 'signed_out', chip: 'Sign in', title: 'This phone was signed out.', code,
        detail: `This phone's pairing for this computer is no longer valid. Open the paired phone URL from ${label} to pair it again.`,
        actions: ['retry'],
      }, shared);
    }

    // 6 — the scope proved the phone but the origin's instance or identity moved under it.
    if (IDENTITY_CHANGED_CODES.has(scopeCode)) {
      return Object.assign({
        kind: 'identity_changed', chip: 'Paused', title: 'Private phone data is paused.', code: scopeCode,
        detail: 'CTM could not verify the current phone and instance identity.', actions: ['retry'],
      }, shared);
    }

    // 7 — anything else: an honest "paused" that NAMES the code, never a pairing claim.
    const fallbackCode = scopeCode || code || 'private_scope_unavailable';
    return Object.assign({
      kind: 'paused', chip: 'Paused', title: 'Private phone data is paused.', code: fallbackCode,
      detail: e.authenticated === true
        ? `CTM could not start this phone's private data (code: ${fallbackCode}).`
        : NO_TOKEN_COPY,
      actions: ['retry'],
    }, shared);
  }

  /** The card's buttons, from the verdict's own action list. */
  function renderActionsHtml(actions, esc) {
    const list = Array.isArray(actions) ? actions : [];
    const pair = list.includes('pair')
      ? '<button class="primary-action compact" type="button" data-mobile-auth-action="pair">Pair this phone</button>' : '';
    const retry = list.includes('retry')
      ? '<button class="secondary-btn compact" type="button" data-private-scope-retry>Retry identity check</button>' : '';
    return `<div class="phone-blocked-actions">${pair}${retry}</div>`;
  }

  /**
   * The ONE blocked card. Kinds `unreachable` and `relay_refused` reuse
   * public/m/reachability-notice.js's own notice markup — its button and last-check line — so there is
   * no second reach sentence; every other kind draws this module's copy. The failover roster, when the
   * caller has one, is placed INSIDE the card, which is the only host that sits in `.app-main`'s flow.
   *
   * @param {object} verdict  the object classifyPhoneBlockedState returned
   * @param {{ esc?: (value: unknown) => string, rosterHtml?: string, lastCheckAt?: number, checking?: boolean }} options
   * @returns {string}
   */
  function renderPhoneBlockedCard(verdict, options) {
    const opts = options && typeof options === 'object' ? options : {};
    const v = verdict && typeof verdict === 'object' ? verdict : {};
    const esc = typeof opts.esc === 'function' ? opts.esc : (value) => String(value == null ? '' : value);
    const kind = String(v.kind || 'paused');
    const roster = String(opts.rosterHtml || '');
    const rosterBlock = roster ? `<div class="phone-blocked-roster" data-phone-blocked-roster>${roster}</div>` : '';
    const open = `<div class="phone-blocked-card" data-phone-blocked-kind="${esc(kind)}" role="status">`;
    const notice = globalThis.CTMReachabilityNotice;
    if (kind === 'unreachable' && typeof notice?.renderUnreachable === 'function') {
      // Name the machine AND the origin behind it ("coord-box (coord.relay.example.test)"); a phone with no
      // roster name keeps the bare host, which is exactly what that spec asserts.
      const label = String(v.machineName || '').trim();
      const host = String(v.host || '').trim();
      const html = notice.renderUnreachable({
        host: label && host ? `${label} (${host})` : (label || host), detail: v.detail, lastCheckAt: opts.lastCheckAt, checking: opts.checking === true, esc,
      });
      return `${open}${html}${rosterBlock}</div>`;
    }
    // The relay-refusal card is the same shape as the unreachable one (Try again + last
    // check), drawn with this verdict's own title and detail.
    if (kind === 'relay_refused' && typeof notice?.renderBlockedNotice === 'function') {
      const html = notice.renderBlockedNotice({
        title: String(v.title || ''), detail: String(v.detail || ''), lastCheckAt: opts.lastCheckAt, checking: opts.checking === true, esc,
      });
      return `${open}${html}${rosterBlock}</div>`;
    }
    return `${open}<strong class="phone-blocked-title">${esc(v.title || '')}</strong>`
      + `<p class="phone-blocked-detail">${esc(v.detail || '')}</p>`
      + renderActionsHtml(v.actions, esc)
      + rosterBlock
      + '</div>';
  }

  /**
   * The ONE place an ACTION's 401 is judged, called from the private
   * transport's error tail instead of the page-level `handleMobileAuthError`. An action's
   * refusal is scoped to its card: it must never tear the page down, so nothing here retires a lease.
   *
   * Only an OWN-origin 401 is checked (`deps.verifyOnce()`, the page's single-flight identity read);
   * a RELAYED refusal — one the coordinator stamped with another machine's `answeredBy` — is
   * never a reason to check this phone's sign-in, so it verifies nothing. A 403 is never a
   * "re-check the token" signal either (RFC 6750: `insufficient_scope` is not a 401), so it is ignored.
   *
   * @param {{status?: number, payload?: object}} err  the refusal the transport is about to throw
   * @param {{selfInstanceId?: string, verifyOnce?: Function}} [deps]
   * @returns {'ignored'|'relayed'|'verifying'}
   */
  function noteActionAuthRefusal(err, deps) {
    const d = deps && typeof deps === 'object' ? deps : {};
    if (Number(err && err.status) !== 401) return 'ignored';
    const by = String((err && err.payload && err.payload.answeredBy) || '');
    if (by && by !== String(d.selfInstanceId || '')) return 'relayed';
    if (typeof d.verifyOnce === 'function') d.verifyOnce();
    return 'verifying';
  }

  return {
    MISSING_AUTH_CODES,
    TERMINAL_AUTH_CODES,
    IDENTITY_CHANGED_CODES,
    NOT_PAIRED_COPY,
    RECONNECTING_COPY,
    normalizeCode,
    classifyPhoneBlockedState,
    renderPhoneBlockedCard,
    noteActionAuthRefusal,
  };
});
