'use strict';

/*
 * review-sources-panel.js — Manage sources panel + per-card Hide.
 *
 * Same shape as file-context-menu.js: a pure render core (node-unit-testable — see the
 * `formatSourcesLine`/`formatSourcesPanel` exports) plus browser-only DOM wiring guarded by
 * `typeof window !== 'undefined'`, attached as `window.ReviewSourcesPanel`.
 *
 * POST /api/reviews/sources (lib/review-sources-api.js) is the single authority for
 * `ui_review_sources` — this module's `bind()` only ever calls that one route and hands the
 * fresh `sources` it returns to the caller's `onChange`; it never writes to the DB itself and
 * never calls `savePref`.
 */

(function initReviewSourcesPanel(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.ReviewSourcesPanel = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildReviewSourcesPanel() {
  // Every attribute below (data-*, title) uses HTML-attribute escaping — a JS-string
  // escaper (the old `_escAttr`, which turned `'` into `\x27`) rendered a bogus attribute
  // value for a path containing an apostrophe, so Remove/Unhide/Hide posted the wrong path.
  function _escHtml(s) {
    return (s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  // The ONE copy of the path rules (public/js/core/fs-path.js, a classic script on
  // the page and require()d by the node tests). globalThis alone left this render core unshortened
  // in a node require(), so the ~/… root/hidden labels fell back to the raw absolute path.
  const _ctmFsPath = (typeof module === 'object' && module.exports)
    ? require('./core/fs-path.js')
    : ((typeof globalThis !== 'undefined' && globalThis.CtmFsPath) || null);
  function _homeShortPath(value) {
    const raw = String(value || '');
    return _ctmFsPath ? _ctmFsPath.shortenHome(raw, _ctmFsPath.flavorForPath(raw)) : raw;
  }

  // --- pure render core -----------------------------------------------------------------
  // Header line format: "Sources: N repos from sessions · Roots: <path>
  // (depth 2)[, …] · Manage sources". The Roots segment only appears when at least one root
  // is configured — zero scanning by default means the common case is just the
  // sessions count and the button.
  function formatSourcesLine(sources, open) {
    const s = sources || {};
    const fromSessions = Number(s.fromSessions) || 0;
    const roots = Array.isArray(s.roots) ? s.roots : [];
    const parts = [`${fromSessions} repo${fromSessions === 1 ? '' : 's'} from sessions`];
    if (roots.length) {
      parts.push(`Roots: ${roots.map((r) => _escHtml(_homeShortPath(r.path || r)) + ' (depth 2)').join(', ')}`);
    }
    return `Sources: ${parts.join(' &middot; ')} &middot; <button type="button" class="cr-manage-sources-btn" data-rsp-action="toggle" aria-expanded="${open ? 'true' : 'false'}">Manage sources</button>`;
  }

  // Manage sources panel body: toggle auto, roots list (+ per-root repo count and Remove),
  // add-folder form, hidden count + Unhide list, the "excluded always" note, and
  // rejected-by-reason counts. Closed (`open` falsy) renders an empty placeholder so the
  // element id it hangs its outerHTML replacement off of always exists in the DOM.
  function formatSourcesPanel(sources, open, error) {
    if (!open) return '<div class="cr-sources-panel" id="cr-sources-panel"></div>';
    const s = sources || {};
    const roots = Array.isArray(s.roots) ? s.roots : [];
    const hiddenPaths = Array.isArray(s.hiddenPaths) ? s.hiddenPaths : [];
    const rejected = Array.isArray(s.rejected) ? s.rejected : [];
    return `<div class="cr-sources-panel open" id="cr-sources-panel">
    <div class="cr-sources-panel-body">
      <label class="cr-sources-auto">
        <input type="checkbox" data-rsp-action="set-auto" ${s.auto !== false ? 'checked' : ''}>
        Discover repos from sessions (auto)
      </label>
      <div class="cr-sources-roots">
        <div class="cr-sources-section-label">Roots (scanned to depth 2):</div>
        ${roots.length
          ? roots.map((r) => `<div class="cr-sources-root-row">
              <span title="${_escHtml(r.path || r)}">${_escHtml(_homeShortPath(r.path || r))}${typeof r.repos === 'number' ? ` <span class="cr-sources-root-count">${r.repos} repo${r.repos === 1 ? '' : 's'}</span>` : ''}</span>
              <button type="button" data-rsp-action="remove-root" data-rsp-value="${_escHtml(r.path || r)}">Remove</button>
            </div>`).join('')
          : '<div class="cr-sources-empty">No roots added</div>'}
        <form class="cr-sources-add-root" data-rsp-action="add-root">
          <input type="text" placeholder="/absolute/path/to/scan" autocomplete="off" spellcheck="false">
          <button type="submit">Add folder</button>
        </form>
      </div>
      <div class="cr-sources-hidden">
        <div class="cr-sources-section-label">Hidden: ${hiddenPaths.length}</div>
        ${hiddenPaths.length ? `<ul class="cr-sources-hidden-list">${hiddenPaths.map((p) => `<li><span title="${_escHtml(p)}">${_escHtml(_homeShortPath(p))}</span><button type="button" data-rsp-action="unhide" data-rsp-value="${_escHtml(p)}">Unhide</button></li>`).join('')}</ul>` : ''}
      </div>
      <div class="cr-sources-excluded-note">Excluded always: temp dirs, node_modules, .cache</div>
      ${rejected.length ? `<div class="cr-sources-rejected">${rejected.map((r) => `${_escHtml(r.reason)}: ${r.count}`).join(', ')}</div>` : ''}
      ${error ? `<div class="cr-sources-error">${_escHtml(error)}</div>` : ''}
    </div>
  </div>`;
  }

  function formatHideButton(projectPath) {
    return `<button class="cr-pc-hide" onclick="event.stopPropagation()" data-rsp-action="hide" data-rsp-value="${_escHtml(projectPath)}" title="Hide" aria-label="Hide">&#x1F441;&#xFE0E;&#x2715;</button>`;
  }

  // --- browser-only state + DOM wiring --------------------------------------------------
  let _isOpen = false;
  let _lastError = '';

  function isOpen() { return _isOpen; }
  function renderHeaderLine(sources) { return formatSourcesLine(sources, _isOpen); }
  function renderPanel(sources) { return formatSourcesPanel(sources, _isOpen, _lastError); }
  function renderHideButton(projectPath) { return formatHideButton(projectPath); }
  function renderChrome(sources) {
    return `<div class="cr-sources-line" id="cr-sources-line">${renderHeaderLine(sources)}</div>${renderPanel(sources)}`;
  }

  function _repaint(rootEl, sources) {
    const header = rootEl.querySelector && rootEl.querySelector('#cr-sources-line');
    if (header) header.innerHTML = renderHeaderLine(sources);
    const panel = rootEl.querySelector && rootEl.querySelector('#cr-sources-panel');
    if (panel) panel.outerHTML = renderPanel(sources);
  }

  async function _post(patch) {
    const token = (typeof window !== 'undefined' && window._ctmState && window._ctmState.token) || '';
    const res = await fetch(`/api/reviews/sources?token=${encodeURIComponent(token)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    let data = null;
    try { data = await res.json(); } catch { /* expected: a non-JSON error body degrades to no reason */ }
    if (!res.ok || (data && data.error)) {
      const err = new Error((data && data.error) || `HTTP ${res.status}`);
      err.data = data;
      throw err;
    }
    return (data && data.sources) || null;
  }

  // Event-delegated wiring, scoped to `rootEl` (the whole chooser container, not just the
  // panel — the per-card Hide button lives on every project card, not inside the panel
  // subtree). Idempotent: `rootEl.innerHTML` gets fully replaced on every hub repaint, but
  // `rootEl` itself is a stable node reference, so binding once is enough — a second bind()
  // call on the same node is a guarded no-op.
  function bind(rootEl, opts) {
    if (!rootEl || rootEl.__reviewSourcesPanelBound) return;
    rootEl.__reviewSourcesPanelBound = true;
    const options = opts || {};
    const getSources = typeof options.getSources === 'function' ? options.getSources : () => null;
    const onChange = typeof options.onChange === 'function' ? options.onChange : () => {};
    const settle = (promise) => {
      promise.then((sources) => { _lastError = ''; onChange(sources); }, (error) => {
        _lastError = (error && error.data && error.data.reason) || (error && error.message) || 'Could not update sources';
        _repaint(rootEl, getSources());
      });
    };
    rootEl.addEventListener('click', (ev) => {
      const target = ev.target.closest && ev.target.closest('[data-rsp-action]');
      if (!target) return;
      const action = target.getAttribute('data-rsp-action');
      if (action === 'toggle') { _isOpen = !_isOpen; _lastError = ''; _repaint(rootEl, getSources()); return; }
      if (action === 'remove-root' || action === 'unhide' || action === 'hide') {
        ev.preventDefault();
        const key = action === 'remove-root' ? 'removeRoot' : action;
        settle(_post({ [key]: target.getAttribute('data-rsp-value') || '' }));
      }
    });
    rootEl.addEventListener('change', (ev) => {
      const target = ev.target.closest && ev.target.closest('[data-rsp-action="set-auto"]');
      if (target) settle(_post({ auto: !!target.checked }));
    });
    rootEl.addEventListener('submit', (ev) => {
      const form = ev.target.closest && ev.target.closest('[data-rsp-action="add-root"]');
      if (!form) return;
      ev.preventDefault();
      const input = form.querySelector('input');
      const value = String((input && input.value) || '').trim();
      if (input) input.value = '';
      if (value) settle(_post({ addRoot: value }));
    });
  }

  // Convenience for the one caller (reviews.js) that always binds the same stable chooser
  // root — finds `#cr-diff-area` itself so the call site doesn't need to thread a DOM lookup
  // through just to pass it in here.
  function mount(opts) {
    if (typeof document !== 'undefined') bind(document.getElementById('cr-diff-area'), opts);
  }

  const core = { formatSourcesLine, formatSourcesPanel, formatHideButton };
  return Object.assign(core, { renderHeaderLine, renderPanel, renderHideButton, renderChrome, isOpen, bind, mount });
});
