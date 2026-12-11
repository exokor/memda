'use strict';

// The phone session view's HONEST unreachable banner
// and its cached-transcript renderer.
//
// THE DEFECT. When the hub refuses a mirror-session transcript read (a box that is asleep, off the
// network, or restarting), public/m/app.js's timeline showed the raw 503 sentence over an EMPTY
// transcript. The page said nothing about WHEN the box last answered, WHICH path the hub looked on,
// WHAT failed, or that the hub holds a saved copy at all.
//
// WHAT THIS MODULE OWNS. The banner's copy and the cached-transcript block's markup, in one pure,
// node-testable module (UMD, loaded before /m/app.js exactly like public/m/reachability-notice.js), so
// app.js — which is at its freeze ceiling — gains only the two call sites, never a second renderer.
// `noticeOf` classifies an error; `renderNotice` builds the banner; `renderCached` builds the rows.
// Every interpolated value goes through the caller's escaper, so the app keeps its ONE escaping rule.
//
// It is READ-ONLY front-end glue: it renders a `cached` snapshot the server already decided to send,
// and it never fetches, never writes and never widens a permission. A refusal with no `cached` block
// is rendered as "No saved copy on this hub" — the honest absence, never an empty transcript.
(function initSessionUnreachable(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMSessionUnreachable = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this), function buildSessionUnreachable() {
  const REFUSAL_CODES = ['machine_unreachable', 'machine_restarting'];

  function _string(value, max = 400) {
    return String(value == null ? '' : value).slice(0, max);
  }

  // A caller that forgets to pass `esc` still gets escaped output, never raw HTML.
  function _escapeHtml(v) {
    return _string(v).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  }

  function _identity(value) {
    return typeof value === 'function' ? value : _escapeHtml;
  }

  /**
   * The refusal descriptor for an error, or `null` when this is not a machine refusal. Reads the same
   * fields the hub writes (`code`, `machineName`, `since`, `last_error`, `path`, `hint`, `cached`),
   * from either the error itself or its parsed `body`.
   */
  function noticeOf(err) {
    if (!err || typeof err !== 'object') return null;
    const body = (err.body && typeof err.body === 'object') ? err.body : {};
    const code = _string(err.code || body.code, 40);
    if (!REFUSAL_CODES.includes(code)) return null;
    return {
      code,
      machineName: _string(body.machineName || err.machineName, 200),
      machine: _string(body.machine || err.machine, 160),
      since: _string(body.since, 40),
      last_error: _string(body.last_error, 120),
      path: _string(body.path, 40),
      hint: _string(body.hint, 400),
      cached: (err.cached && typeof err.cached === 'object') ? err.cached
        : ((body.cached && typeof body.cached === 'object') ? body.cached : null),
    };
  }

  /** A dial/probe code in plain words; an unknown code passes through with its underscores opened up. */
  function plainReason(code) {
    const value = _string(code, 120);
    if (!value) return '';
    if (value === 'machine_tls_handshake_timeout') return 'TLS handshake timed out';
    if (value === 'machine_tls_pin_missing' || value === 'machine_tls_pin_mismatch') return 'its TLS certificate did not match the pin';
    if (value === 'timeout') return 'the read timed out';
    if (value === 'fetch_unavailable') return 'this hub has no usable dial transport';
    if (value === 'machine_unreachable') return 'the last probe found no answer';
    return value.replace(/_/g, ' ');
  }

  /** The path the hub looked on, in words. 'health_probe' = the registry's own verdict, no dial made. */
  function pathLabel(path) {
    const value = _string(path, 40);
    if (value === 'lan') return 'the local network';
    if (value === 'relay') return 'the relay';
    if (value === 'link') return 'its box link';
    if (value === 'health_probe') return 'the health probe';
    return '';
  }

  /** The machine label, never a blank: an unnamed machine is still "the machine that owns this session". */
  function labelOf(refusal) {
    return _string(refusal && refusal.machineName, 200) || 'The machine that owns this session';
  }

  /** A cached `as_of` / `since` stamp as the phone's LOCAL wall clock (HH:MM), or '' when unusable. */
  function formatClock(value) {
    const raw = _string(value, 40);
    if (!raw) return '';
    const ms = Date.parse(raw);
    if (!Number.isFinite(ms)) return '';
    try {
      return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    } catch {
      return '';
    }
  }

  /**
   * The banner HTML. A machine refusal gets the honest sentence (name, when, why, the path, the
   * action, and whether a saved copy is shown); every other error keeps today's exact one-line banner.
   * The Retry button keeps the existing `data-detail-retry-messages` hook, so app.js's ONE delegated
   * handler is still the only retry entry point.
   */
  /**
   * The shared-store ×, appended inside the notice div. `id`/`key` are the
   * caller's (one caller passes `unreachable:<sessionId>` and `machine|code|since`; another passes the pause
   * kind); a caller that passes neither still gets a text-keyed ×. Absent store ⇒ today's exact HTML.
   */
  function withDismiss(html, options, esc, text) {
    const store = (typeof globalThis !== 'undefined' && globalThis.CtmNoticeDismiss) || null;
    if (!store || typeof store.isDismissed !== 'function') return html;
    const id = _string(options.dismissId, 160) || 'detail-notice';
    const key = _string(options.dismissKey, 400) || _string(text, 400);
    if (store.isDismissed(id, key)) return '';
    const chrome = (typeof globalThis !== 'undefined' && globalThis.CTMSessionChrome) || null;
    if (!chrome || typeof chrome.noticeDismissHtml !== 'function') return html;
    const dismiss = chrome.noticeDismissHtml({ id, key, label: 'Unreachable', esc });
    return html.replace(/<\/div>$/, dismiss + '</div>');
  }

  function renderNotice(options = {}) {
    const esc = _identity(options.esc);
    const refusal = options.refusal;
    // The caller may name its OWN action
    // control — `{ attribute, label }` — so the identity pause can render "Check again" over the one
    // banner while every other failure keeps today's `data-detail-retry-messages` Retry exactly.
    const actionControl = options.action && typeof options.action === 'object' ? options.action : null;
    const retry = actionControl
      ? `<button type="button" ${_string(actionControl.attribute, 80) || 'data-detail-retry-messages'}>${esc(actionControl.label || 'Retry')}</button>`
      : '<button type="button" data-detail-retry-messages>Retry</button>';
    if (!refusal) {
      const oneLine = `<div class="timeline-history-error" role="alert"><span>${esc(options.error || 'Could not load conversation.')}</span>${retry}</div>`;
      return withDismiss(oneLine, options, esc, options.error || 'Could not load conversation.');
    }
    const name = labelOf(refusal);
    const restarting = refusal.code === 'machine_restarting';
    const when = formatClock(refusal.since);
    const why = plainReason(refusal.last_error);
    const path = pathLabel(refusal.path);
    const cached = refusal.cached;
    const savedLine = cached
      ? ` Showing the last copy saved on ${esc(_string(cached.hubName, 200) || 'this hub')}.`
      : ' No saved copy on this hub.';
    const head = restarting
      ? `${name} is restarting`
      : `${name} has not answered`;
    const sinceClause = when ? ` since ${esc(when)}` : '';
    const whyClause = why ? ` (${esc(why)})` : '';
    const body = restarting
      ? `${name} is restarting — try again in a few seconds.`
      : `${head}${sinceClause}${whyClause}. It may be asleep or off the network.${savedLine}`;
    const pathLine = path
      ? `<p class="mp-unreachable-path dim" data-failed-path="${esc(refusal.path)}">Looked via ${esc(path)}.</p>`
      : `<p class="mp-unreachable-path dim" data-failed-path="${esc(refusal.path)}">The hub could not tell which path failed.</p>`;
    const action = restarting
      ? 'Retry in a few seconds — the live transcript returns when the box is back.'
      : 'Retry when the machine is back — the live transcript replaces this saved copy then.';
    return withDismiss('<div class="timeline-history-error mp-unreachable" role="alert"'
      + ` data-refusal-code="${esc(refusal.code)}">`
      + `<span class="mp-unreachable-body">${esc(body)}</span>`
      + pathLine
      + `<p class="mp-unreachable-action dim">${esc(action)}</p>`
      + retry
      + '</div>', options, esc, body);
  }

  /**
   * The cached transcript block, or '' when there is nothing to show. `label` is the small
   * "Saved copy from <hub>, as of <local time>" line; a row is never a click target — this is a
   * read-only snapshot.
   */
  function renderCached(options = {}) {
    const esc = _identity(options.esc);
    const cached = options.refusal && options.refusal.cached;
    const messages = (cached && Array.isArray(cached.messages)) ? cached.messages : [];
    if (!messages.length) return '';
    const hub = _string(cached.hubName, 200) || 'this hub';
    const asOf = formatClock(cached.as_of);
    const label = asOf ? `Saved copy from ${hub}, as of ${asOf}` : `Saved copy from ${hub}`;
    return `<div class="cached-transcript" data-cached-transcript="1">`
      + `<div class="cached-transcript-label dim">${esc(label)}</div>`
      + `<div class="cached-transcript-rows">${messages.map((message) => rowHtml(message, esc)).join('')}</div>`
      + '</div>';
  }

  /** One cached row: the role label, then the text. An unreadable row renders as an empty row, never a throw. */
  function rowHtml(message, esc) {
    const row = (message && typeof message === 'object') ? message : {};
    const role = _string(row.role || row.kind || row.type, 60) || 'message';
    const text = _string(textOf(row), 4000);
    return `<div class="cached-transcript-row" data-cached-row="${esc(role)}">`
      + `<span class="cached-transcript-role">${esc(role)}</span>`
      + `<span class="cached-transcript-text">${esc(text)}</span>`
      + '</div>';
  }

  function textOf(item) {
    if (item == null) return '';
    if (typeof item === 'string') return item;
    const direct = item.text ?? item.message ?? item.summary ?? item.output;
    if (typeof direct === 'string') return direct;
    const content = item.content ?? item.data?.content ?? item.data?.text ?? item.data?.message;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content.map((part) => (typeof part === 'string' ? part : (part?.text || part?.content || ''))).filter(Boolean).join('\n');
    }
    if (content && typeof content === 'object') return content.text || content.message || '';
    return '';
  }

  return {
    REFUSAL_CODES,
    noticeOf,
    plainReason,
    pathLabel,
    labelOf,
    formatClock,
    renderNotice,
    renderCached,
    rowHtml,
    textOf,
  };
});
