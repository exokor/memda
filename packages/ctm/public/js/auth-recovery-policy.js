'use strict';
/*
 * auth-recovery-policy.js — the ONE pure auth vocabulary shared by the phone claim page, the
 * phone app and the desktop owner access.
 *
 * The ONE recovery vocabulary, and its exact interfaces. The observed defect it replaces: the
 * server closes an auth failure with 4004 while the phone app understood only 4001, and
 * unstructured edge 401 is not proof that this CTM token is invalid.
 *
 * Properties this module is required to keep:
 *   - pure: no DOM, no fetch, no storage, no clock, no module state. Same arguments, same result,
 *     in a browser, in a service worker and in a Node test.
 *   - fail closed: an unknown string never becomes a terminal or authenticated verdict, and a
 *     transport/429/5xx answer is retry even when its body carried a terminal-looking code.
 *   - no cookie mutation is ever implied by a classification; callers act on `kind`.
 *
 * UMD: CommonJS for `require()`, `window.CTMAuthRecoveryPolicy` in the browser.
 */
(function initCtmAuthRecoveryPolicy(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else if (root) root.CTMAuthRecoveryPolicy = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildAuthRecoveryPolicy() {
  'use strict';

  // The two credentials this contract speaks about: a paired phone device token and a Microsoft
  // owner session. `loopback` is the desktop's own localhost principal, which is genuinely
  // authenticated and must never be reported as a recovery case.
  const IDENTITY_SOURCES = new Set([
    'device-token',
    'microsoft-owner-session',
    'loopback',
  ]);

  // Reasons that mean "no accepted credential was presented". Production reaches this as a 401:
  // every HTTP row is authenticated-or-401 (lib/auth-rules.js:1089 in `authorize()` runs before the
  // handler), so `GET /api/auth/me` answers `401 {error:'unauthorized'}` without a cookie — it does
  // NOT answer 200 with `authenticated:false`. `auth_required` is the owner runtime's spelling of
  // the same state. The table names this row's canonical output as missing_token.
  const MISSING_ALIASES = new Map([
    ['missing_token', 'missing_token'],
    ['unauthorized', 'missing_token'],
    ['auth_required', 'missing_token'],
  ]);

  // A definitive refusal of THIS credential, emitted as a 401. Only these may sign a caller out /
  // re-pair. Sources: server/parts/11-authorize-ws.js:522,530 (device_token_revoked,
  // device_token_expired), lib/auth-context.js:447,515 (legacy-remote-disabled, invalid-token),
  // lib/microsoft-owner-runtime.js:561,563 and lib/owner-policy.js:49 (owner_auth_required), and the
  // owner-session terminal codes the desktop bootstrap already routes to owner sign-in
  // (public/js/desktop-auth-bootstrap.js:33-45, :653-668).
  const TERMINAL_ALIASES = new Map([
    ['invalid_token', 'invalid_token'],
    ['token_revoked', 'token_revoked'],
    ['token_expired', 'token_expired'],
    ['legacy_remote_disabled', 'legacy_remote_disabled'],
    ['device_token_revoked', 'token_revoked'],
    ['device_token_expired', 'token_expired'],
    ['device_token_not_found', 'invalid_token'],
    // Owner sessions stay owner-routed: a phone must never be sent to device pairing for these
    // (owner_auth_required included — the owner runtime's own 401 for "not a verified owner").
    ['owner_auth_required', 'owner_auth_required'],
    ['owner_session_expired', 'owner_session_expired'],
    ['owner_session_invalid', 'owner_session_invalid'],
    ['owner_session_revoked', 'owner_session_revoked'],
    ['owner_wrong_account', 'owner_wrong_account'],
    ['owner_auth_wrong_account', 'owner_auth_wrong_account'],
    ['owner_denied', 'owner_denied'],
    ['owner_not_configured', 'owner_not_configured'],
    ['owner_auth_unconfigured', 'owner_auth_unconfigured'],
    ['owner_login_cancelled', 'owner_login_cancelled'],
    ['owner_auth_cancelled', 'owner_auth_cancelled'],
    ['signed_out', 'signed_out'],
  ]);

  // A permission refusal: the credential is fine, the action is not allowed. Never a sign-out.
  // DEVICE_ACTION_DENIED_CODES is the existing desktop set (desktop-auth-bootstrap.js:11-14);
  // owner_action_denied / owner_scope_required are the desktop's own 403 refusals (:653);
  // `forbidden` is the server's generic 403 code (_sendAuthFailure's `decision?.code || 'forbidden'`).
  // Known permanent 403 refusals the server itself emits: `origin_not_allowed`
  // (server/parts/11-authorize-ws.js:424) and the owner runtime's own 403 set
  // (lib/microsoft-owner-runtime.js:66-73 — owner_origin_not_allowed, owner_csrf_invalid,
  // owner_host_not_allowed; :684 sends owner_csrf_invalid). `owner_wrong_account` is also
  // terminal on a 401 (codeVerdict checks TERMINAL first); its known 403 is a denial.
  const DENIED_ALIASES = new Map([
    ['scope_required', 'scope_required'],
    ['passkey_required', 'passkey_required'],
    ['admin_required', 'admin_required'],
    ['insufficient_scope', 'insufficient_scope'],
    ['loopback_only', 'loopback_only'],
    ['bootstrap_local_required', 'bootstrap_local_required'],
    ['auth_rule_missing', 'auth_rule_missing'],
    ['owner_action_denied', 'owner_action_denied'],
    ['owner_scope_required', 'owner_scope_required'],
    ['origin_not_allowed', 'origin_not_allowed'],
    ['owner_csrf_invalid', 'owner_csrf_invalid'],
    ['owner_host_not_allowed', 'owner_host_not_allowed'],
    ['owner_origin_not_allowed', 'owner_origin_not_allowed'],
    ['owner_wrong_account', 'owner_wrong_account'],
    ['forbidden', 'forbidden'],
  ]);

  // Availability, not identity. The caller retries through the existing edge/retry policy.
  // `device_token_lookup_failed` is the server's only transient auth-failure source
  // (server/init/06.js:187, TRANSIENT_AUTH_FAILURE_SOURCES).
  const UNAVAILABLE_ALIASES = new Map([
    ['auth_unavailable', 'auth_unavailable'],
    ['device_token_lookup_failed', 'device_token_lookup_failed'],
    ['device_auth_unavailable', 'device_auth_unavailable'],
    ['owner_auth_unavailable', 'owner_auth_unavailable'],
    ['owner_unavailable', 'owner_unavailable'],
    ['owner_session_unavailable', 'owner_session_unavailable'],
    ['rate_limited', 'rate_limited'],
    ['service_unavailable', 'service_unavailable'],
  ]);

  const MISSING_CODES = new Set(MISSING_ALIASES.values());
  const TERMINAL_CODES = new Set(TERMINAL_ALIASES.values());
  const DENIED_CODES = new Set(DENIED_ALIASES.values());
  const UNAVAILABLE_CODES = new Set(UNAVAILABLE_ALIASES.values());
  const KNOWN_ALIASES = new Map([
    ...MISSING_ALIASES, ...TERMINAL_ALIASES, ...DENIED_ALIASES, ...UNAVAILABLE_ALIASES,
  ]);

  // A code is a machine enum, never a sentence: `ws.close(4004, 'Device token revoked')` carries
  // human text in its reason and that reason is NOT an auth code.
  const CODE_SHAPE = /^[A-Za-z0-9_-]{1,64}$/u;

  function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  function normalizeStatus(value) {
    const status = Number(value);
    return Number.isFinite(status) && status > 0 ? Math.trunc(status) : 0;
  }

  // string; safe normalized enum, unknown -> ''
  function normalizeAuthCode(value) {
    if (typeof value !== 'string' && typeof value !== 'number') return '';
    const raw = String(value).trim();
    if (!raw || !CODE_SHAPE.test(raw)) return '';
    const snake = raw.toLowerCase().replace(/-/gu, '_');
    return KNOWN_ALIASES.get(snake) || '';
  }

  function firstCode(candidates) {
    for (const candidate of candidates) {
      const code = normalizeAuthCode(candidate);
      if (code) return code;
    }
    return '';
  }

  // The server's own reason for an identity answer. Production is the 401 CTM JSON body from
  // `_sendAuthFailure` (`{error, auth_error}` — e.g. `{error:'unauthorized'}` for a caller with no
  // accepted credential); a 200 identity object carries the same reason in `auth.source`
  // (lib/auth-context.js:515,529) and is supported defensively.
  function payloadCode(payload) {
    if (!isPlainObject(payload)) return '';
    const auth = isPlainObject(payload.auth) ? payload.auth : null;
    return firstCode([
      payload.auth_error,
      payload.authError,
      payload.error,
      payload.code,
      auth ? auth.source : '',
      auth ? auth.code : '',
    ]);
  }

  function identitySource(payload) {
    if (!isPlainObject(payload) || !isPlainObject(payload.auth)) return '';
    const source = payload.auth.source;
    return typeof source === 'string' && IDENTITY_SOURCES.has(source) ? source : '';
  }

  function retryCode(code) {
    return UNAVAILABLE_CODES.has(code) ? code : 'auth_unavailable';
  }

  // Statuses that are availability, never identity: a 5xx/429/transport answer is retry even when
  // its body carried a terminal-looking code ("503 with misleading terminal payload remains
  // retry"). Nothing here can produce `authenticated`.
  function isUnavailableStatus(status) {
    return status === 0 || status === 429 || status >= 500;
  }

  // The verdict for one raw identity read (`GET /api/auth/me`). Pure and fail closed: an
  // unreadable body, an unknown code or an unrecognized source is `retry` — never a sign-out.
  // `missing`/`terminal` come from the credential channel only (a 401, or the defensive
  // 200-with-`authenticated:false` shape); a 403 yields `denied` for a KNOWN permission code and
  // `retry` otherwise: an unknown or non-JSON failure is retry whatever status carried it.
  function classifyIdentityResponse(input = {}) {
    const source = isPlainObject(input) ? input : {};
    const status = normalizeStatus(source.status);
    const payload = isPlainObject(source.payload) ? source.payload : null;
    const code = payloadCode(payload);
    // The notice a local proxy/origin refusal carried on the body rides on the
    // verdict it produced. It never moves `kind`/`code`, so a retry stays a retry and a refusal stays
    // exactly the refusal it was.
    const notice = refusalNotice(payload);

    if (isUnavailableStatus(status)) return { kind: 'retry', code: retryCode(code) };
    if (status >= 200 && status < 300) {
      // Defensive support only: production refuses an unauthenticated caller with a 401 before the
      // handler runs (lib/auth-rules.js:1089), so this 200-with-`authenticated:false` shape is not
      // an observed production answer. It is classified the same way when it does appear.
      if (!payload || !isPlainObject(payload.auth)) return { kind: 'retry', code: retryCode(code) };
      if (payload.auth.authenticated === true) {
        return identitySource(payload)
          ? { kind: 'authenticated', code: '' }
          : { kind: 'retry', code: retryCode(code) };
      }
      if (payload.auth.authenticated !== false) return { kind: 'retry', code: retryCode(code) };
      return codeVerdict(code, notice);
    }
    // 401: the credential channel — a known code decides (missing/terminal/denied), anything else
    // retries. 403: a KNOWN permission refusal is `denied` (preserve the credential, never
    // auto-pair); an unknown code or a non-JSON body is `retry`, never an invented refusal.
    if (status === 401) return codeVerdict(code, notice);
    if (status === 403) return DENIED_CODES.has(code) ? withNotice({ kind: 'denied', code }, notice) : { kind: 'retry', code: retryCode(code) };
    return { kind: 'retry', code: retryCode(code) };
  }

  // Egress: a local 401/403 that a proxy or an invalid browser Origin explains carries the
  // server's own refusal notice on the body — `hint`, an optional `origin` value CLASS (`null` /
  // `malformed`, never the raw header) and the one-line `message` to show the user. The policy never
  // invents a notice and never renders one; it only carries `hint`/`message` onto the verdict so the
  // surface that already prints a sentence for this failure can prefer the server's. A body with no
  // `hint` yields `null`, so every unhinted verdict keeps its exact previous shape.
  function refusalNotice(value) {
    if (!isPlainObject(value)) return null;
    if (typeof value.hint !== 'string' || !value.hint) return null;
    const notice = { hint: value.hint };
    if (typeof value.origin === 'string' && value.origin) notice.origin = value.origin;
    if (typeof value.message === 'string' && value.message) notice.message = value.message;
    return notice;
  }

  function withNotice(verdict, notice) {
    return notice ? { ...verdict, ...notice } : verdict;
  }

  function codeVerdict(code, notice = null) {
    if (TERMINAL_CODES.has(code)) return withNotice({ kind: 'terminal', code }, notice);
    if (DENIED_CODES.has(code)) return withNotice({ kind: 'denied', code }, notice);
    if (MISSING_CODES.has(code)) return withNotice({ kind: 'missing', code }, notice);
    return withNotice({ kind: 'retry', code: retryCode(code) }, notice);
  }

  // The verdict for an action failure or a WebSocket auth close. A 401 (or an application close
  // 4001/4004) is ambiguous: the caller fetches the raw identity ONCE through the recovery owner
  // and lets classifyIdentityResponse decide. No cookie mutation, ever, from this function.
  function classifyAuthSignal(input = {}) {
    const source = isPlainObject(input) ? input : {};
    const status = normalizeStatus(source.status);
    const code = normalizeAuthCode(source.code);
    const socketCode = normalizeStatus(source.socketCode);
    // Egress: a 403 that a proxy or an invalid Origin explains may carry the notice on the
    // signal. It rides on the refusal verdict only — a verify/none/retry verdict is unchanged.
    const notice = refusalNotice(source);

    // An explicit HTTP availability verdict is the least ambiguous signal there is.
    if (status === 429 || status >= 500) return { kind: 'retry', code: retryCode(code) };
    if (socketCode === 4001 || socketCode === 4004) return { kind: 'verify', code };
    if (status === 0) return { kind: 'retry', code: retryCode(code) };
    if (status >= 200 && status < 300) return { kind: 'none', code: '' };
    if (status === 403) return withNotice({ kind: 'denied', code: DENIED_CODES.has(code) ? code : '' }, notice);
    if (status === 401) return { kind: 'verify', code };
    return { kind: 'none', code: '' };
  }

  return { normalizeAuthCode, classifyIdentityResponse, classifyAuthSignal };
});
