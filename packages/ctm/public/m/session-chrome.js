'use strict';

// The phone's ONE notice foundation and the header path split. A "notice" is the compact box every
// band in the session view will render through: a title, an optional one-line
// detail, an optional status line, zero or more notes, and at most two actions, all laid out by
// public/m/session-chrome.css. `splitPathTail` / `headerMetaHtml` are the header half: the path is
// cut in the MIDDLE so the worktree name (the last segment) never shrinks away.
//
// Classic script, like public/m/wake-status.js: public/m/index.html loads it before /m/wake-status.js
// and /m/app.js, public/m/sw.js precaches it, and server/init/12.js names it in MOBILE_SHELL_FILES.
// Nothing here reads app state or the DOM directly — `applyNotice` receives the element and the
// escaper, so the whole module is measurable without a browser.
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMSessionChrome = api;
})(typeof window !== 'undefined' ? window : globalThis, function createSessionChromeModule(root) {
  'use strict';

  const CONSTANTS = Object.freeze({
    TONES: Object.freeze(['neutral', 'info', 'warn', 'danger']),
    VARIANTS: Object.freeze(['banner', 'strip', 'stacked']),
    MAX_ACTIONS: 2,            // (Primer: "A maximum of 2 actions")
    ACTION_LABEL_MAX: 12,
    DETAIL_MAX: 40,            // Enforced by the unit test on every call site's copy, not at runtime
  });

  // The last-resort escaper, used only when a caller passes none. app.js passes its own `esc`, so the
  // real page escapes with the shell's one rule; the unit tests pass a spy.
  function fallbackEsc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[ch]));
  }

  function escaper(esc) {
    return typeof esc === 'function' ? esc : fallbackEsc;
  }

  // The class list for the container: 'phone-notice phone-notice--<variant> phone-notice--<tone>'.
  // An unknown tone/variant falls back to the defaults (neutral, banner) rather than emitting a class
  // no stylesheet knows.
  function noticeClass(spec) {
    const source = spec || {};
    const tone = CONSTANTS.TONES.includes(source.tone) ? source.tone : 'neutral';
    const variant = CONSTANTS.VARIANTS.includes(source.variant) ? source.variant : 'banner';
    return `phone-notice phone-notice--${variant} phone-notice--${tone}`;
  }

  // ── The phone's × for
  //    the ONE shared dismiss store (public/js/core/notice-dismiss.js, loaded by public/m/index.html
  //    in <head>). The phone paints notices as HTML strings, so the store's DOM closeButton() cannot
  //    be used here; these helpers emit the same `data-notice-dismiss` markup and delegate the click.
  //    Every helper is a no-op without the store, so a page (or harness) that loads this file alone
  //    still renders — just without a × (the store's absence degrades, it never throws).

  // The × button's click target. `closest` walks up to this to find the one notice the click hides.
  const DISMISS_SELECTOR = '[data-notice-dismiss]';
  const DISMISS_CONTAINER_SELECTOR = [
    '.phone-notice', '.error-state', '.app-reload-banner', '.home-access-row', '.home-access-strip',
    '.mobile-auth-recovery-card', '.mobile-health-card', '.restart-notice', '.mp-unreachable',
    '.timeline-history-error', '.pool-from-banner', '.phone-screen-banner',
  ].join(', ');

  function storeOf() {
    try { return root && root.CtmNoticeDismiss ? root.CtmNoticeDismiss : null; } catch { return null; }
  }

  // The content key. Falls back to the store's own normalisation when the store is absent.
  function keyOf(text) {
    const store = storeOf();
    if (store && typeof store.normalizeKey === 'function') return store.normalizeKey(text);
    return String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  }

  function noticeTextOf(source) {
    const s = source || {};
    return [s.title, s.detail].filter((value) => value != null && value !== '').join(' ');
  }

  function noticeDismissed(id, key) {
    const store = storeOf();
    if (!store || typeof store.isDismissed !== 'function') return false;
    return store.isDismissed(String(id == null ? '' : id), String(key == null ? '' : key));
  }

  function clearNoticeDismiss(id) {
    const store = storeOf();
    if (store && typeof store.clear === 'function') store.clear(String(id == null ? '' : id));
  }

  /** The × markup: same class and data attributes the store's closeButton() sets. '' without an id. */
  function noticeDismissHtml(options) {
    const o = options || {};
    const id = String(o.id == null ? '' : o.id);
    if (!id) return '';
    const esc = escaper(o.esc);
    const key = String(o.key == null ? '' : o.key);
    const label = String(o.label == null ? '' : o.label);
    return `<button type="button" class="ctm-notice-dismiss" data-notice-dismiss="${esc(id)}" data-notice-dismiss-key="${esc(key)}" aria-label="${esc('Dismiss: ' + label)}">×</button>`;
  }

  /** Hide the one notice a dismissed × belongs to (its nearest known container, else its parent). */
  function hideNoticeContainer(node) {
    if (!node) return;
    const container = (typeof node.closest === 'function' && node.closest(DISMISS_CONTAINER_SELECTOR)) || node.parentElement || node;
    // A host with an id (#app-reload-banner, #host-dead-banner, an applyNotice host) is looked up again
    // on the next render, so it is hidden, never removed: a changed warning must be able to re-show.
    if (container.id || typeof container.remove !== 'function') container.hidden = true;
    else container.remove();
  }

  /** One delegated click handler: dismiss through the store, then hide (or call the host's own path). */
  function noticeDismissClick(event, onDismiss) {
    const target = event && event.target;
    const button = target && typeof target.closest === 'function' ? target.closest(DISMISS_SELECTOR) : null;
    if (!button) return false;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    if (typeof event.stopPropagation === 'function') event.stopPropagation();
    const read = (name) => (typeof button.getAttribute === 'function' ? (button.getAttribute(name) || '') : '');
    const id = read('data-notice-dismiss');
    const key = read('data-notice-dismiss-key');
    const store = storeOf();
    if (store && typeof store.dismiss === 'function') store.dismiss(id, key);
    if (typeof onDismiss === 'function') {
      try { onDismiss(button, id, key); } catch { /* expected: a host's own hide path must never break the store */ }
    } else {
      hideNoticeContainer(button);
    }
    return true;
  }

  /** Delegation on a host element: "wire the click by delegation on the host element". */
  function bindNoticeDismiss(host, onDismiss) {
    if (!host || typeof host.addEventListener !== 'function') return false;
    if (host.__ctmNoticeDismissBound === true) return true;
    host.__ctmNoticeDismissBound = true;
    host.addEventListener('click', (event) => { noticeDismissClick(event, onDismiss); });
    return true;
  }

  /** One document/window-level delegation for every phone surface whose host changes on re-render. */
  function installNoticeDismiss(target) {
    const host = target || (root && typeof root.addEventListener === 'function' ? root : null);
    if (!host || host.__ctmNoticeDismissInstalled === true) return false;
    host.__ctmNoticeDismissInstalled = true;
    return bindNoticeDismiss(host);
  }

  /** Mount (once) and refresh the × inside a DOM banner whose host survives re-renders. */
  function mountNoticeDismiss(host, options) {
    const o = options || {};
    if (!host || typeof host.querySelector !== 'function') return null;
    const html = noticeDismissHtml(o);
    if (!html) return null;
    let button = host.querySelector('.ctm-notice-dismiss');
    if (button) {
      button.setAttribute('data-notice-dismiss', String(o.id));
      button.setAttribute('data-notice-dismiss-key', String(o.key == null ? '' : o.key));
      button.setAttribute('aria-label', `Dismiss: ${String(o.label == null ? '' : o.label)}`);
      return button;
    }
    if (typeof host.insertAdjacentHTML !== 'function') return null;
    host.insertAdjacentHTML('beforeend', html);
    bindNoticeDismiss(host);
    return host.querySelector('.ctm-notice-dismiss');
  }

  // One action's markup: `<button type="button" class="phone-notice-action control-btn[ primary]">`.
  // `attrs` values render as attributes (a `true` value is a bare attribute), then aria-label, title,
  // aria-describedby and disabled. The visible label is escaped last.
  function actionHtml(action, esc) {
    const label = String(action.label == null ? '' : action.label);
    if (label.length > CONSTANTS.ACTION_LABEL_MAX) {
      throw new TypeError(`notice action label exceeds ${CONSTANTS.ACTION_LABEL_MAX} characters: ${label}`);
    }
    const classes = `phone-notice-action control-btn${action.primary ? ' primary' : ''}`;
    let attrs = '';
    const rawAttrs = action.attrs && typeof action.attrs === 'object' ? action.attrs : {};
    for (const [name, value] of Object.entries(rawAttrs)) {
      if (value === true) attrs += ` ${name}`;
      else if (value === false || value == null) continue;
      else attrs += ` ${name}="${esc(value)}"`;
    }
    if (action.ariaLabel) attrs += ` aria-label="${esc(action.ariaLabel)}"`;
    if (action.title) attrs += ` title="${esc(action.title)}"`;
    if (action.describedBy) attrs += ` aria-describedby="${esc(action.describedBy)}"`;
    if (action.disabled) attrs += ' disabled';
    return `<button class="${classes}" type="button"${attrs}>${esc(label)}</button>`;
  }

  /** Pure. Returns the container's inner HTML. Every string goes through esc; attrs values too.
   *  Throws TypeError when actions.length > MAX_ACTIONS or a label is longer than ACTION_LABEL_MAX. */
  function noticeHtml(spec, esc) {
    const source = spec || {};
    const escape = escaper(esc);
    const actions = Array.isArray(source.actions) ? source.actions : [];
    if (actions.length > CONSTANTS.MAX_ACTIONS) {
      throw new TypeError(`notice has ${actions.length} actions; the maximum is ${CONSTANTS.MAX_ACTIONS}`);
    }
    // Column 1: the copy — title, then detail, status and notes, each its own line.
    let copy = `<strong class="phone-notice-title">${source.spinner ? '<i class="control-spinner" aria-hidden="true"></i>' : ''}${escape(source.title == null ? '' : source.title)}</strong>`;
    if (source.detail != null && source.detail !== '') copy += `<span class="phone-notice-detail">${escape(source.detail)}</span>`;
    if (source.status && typeof source.status === 'object') {
      const status = source.status;
      const kind = status.kind ? ` ${escape(status.kind)}` : '';
      const id = status.id ? ` id="${escape(status.id)}"` : '';
      const role = status.role ? ` role="${escape(status.role)}"` : '';
      // aria-live is the status line's fixed politeness (the app's own control-status markup), not a
      // per-call field; an empty status renders `:empty` and takes 0 height.
      copy += `<span${id} class="phone-notice-status control-status${kind}"${role} aria-live="polite">${escape(status.text == null ? '' : status.text)}</span>`;
    }
    const notes = Array.isArray(source.notes) ? source.notes : [];
    for (const note of notes) {
      const id = note.id ? ` id="${escape(note.id)}"` : '';
      const role = note.role ? ` role="${escape(note.role)}"` : '';
      copy += `<span${id} class="phone-notice-note"${role}>${escape(note.text == null ? '' : note.text)}</span>`;
    }
    // Column 2: the actions, then the dismiss ×. A warn/danger notice whose dismiss
    // id is known carries the × inline, so it can never push the actions onto a second line. The
    // container is omitted entirely when there is neither an action nor a ×.
    const tone = CONSTANTS.TONES.includes(source.tone) ? source.tone : 'neutral';
    const dismiss = (tone === 'warn' || tone === 'danger') && source.dismissId
      ? noticeDismissHtml({
        id: source.dismissId,
        key: source.dismissKey != null ? source.dismissKey : keyOf(noticeTextOf(source)),
        label: source.title,
        esc: escape,
      })
      : '';
    const actionsInner = actions.map((action) => actionHtml(action, escape)).join('') + dismiss;
    const actionsHtml = actionsInner
      ? `<div class="phone-notice-actions">${actionsInner}</div>`
      : '';
    return `<div class="phone-notice-copy">${copy}</div>${actionsHtml}`;
  }

  /** DOM shell. spec === null → el.hidden = true, el.innerHTML = '', and the phone-notice classes are
   *  removed. Otherwise the phone-notice* classes are replaced (other classes and the id are kept),
   *  innerHTML = noticeHtml(spec, esc), and hidden = false. */
  function applyNotice(el, spec, esc) {
    if (!el) return;
    for (const cls of [...el.classList]) if (cls.startsWith('phone-notice')) el.classList.remove(cls);
    if (spec == null) {
      // A notice whose condition ended clears its derived id, so an identical next occurrence
      // shows again instead of staying dismissed (the producer's own hide path is the resolve signal).
      const resolvedId = el && el.id ? `notice:${String(el.id)}` : '';
      if (resolvedId) clearNoticeDismiss(resolvedId);
      el.hidden = true;
      el.innerHTML = '';
      return;
    }
    // A warn/danger notice is dismissable; the id is the caller's, else derived from
    // the host element's id (its text-derived fallback keeps a caller-owned, id-less host honest).
    const tone = CONSTANTS.TONES.includes(spec.tone) ? spec.tone : 'neutral';
    let source = spec;
    if ((tone === 'warn' || tone === 'danger') && !spec.dismissId && storeOf()) {
      const hostId = el && el.id ? String(el.id) : '';
      source = { ...spec, dismissId: hostId ? `notice:${hostId}` : `notice:${keyOf(noticeTextOf(spec))}` };
    }
    const dismissible = (tone === 'warn' || tone === 'danger') && !!source.dismissId;
    if (dismissible) {
      const key = source.dismissKey != null ? source.dismissKey : keyOf(noticeTextOf(source));
      if (noticeDismissed(source.dismissId, key)) {
        for (const cls of noticeClass(source).split(' ')) el.classList.add(cls);
        el.hidden = true;
        el.innerHTML = '';
        return;
      }
    }
    for (const cls of noticeClass(source).split(' ')) el.classList.add(cls);
    el.innerHTML = noticeHtml(source, esc);
    el.hidden = false;
    if (dismissible) bindNoticeDismiss(el);
  }

  /** Pure. Splits a display path at its last separator ('/' or '\\'). A trailing separator is ignored
   *  for the split, so it stays at the end of the tail. */
  function splitPathTail(path) {
    const value = String(path == null ? '' : path);
    let end = value.length;
    if (end > 0 && (value[end - 1] === '/' || value[end - 1] === '\\')) end -= 1;
    let index = -1;
    for (let i = end - 1; i >= 0; i -= 1) {
      const ch = value[i];
      if (ch === '/' || ch === '\\') { index = i; break; }
    }
    return { head: value.slice(0, index + 1), tail: value.slice(index + 1) };
  }

  /** Pure. The header subtitle's inner HTML: the agent + the path's head ellipsize together, the tail
   *  (last segment) never shrinks. agent '' → no 'agent · ' prefix; path '' → the agent alone. */
  function headerMetaHtml(input, esc) {
    const escape = escaper(esc);
    const source = input || {};
    const agent = String(source.agent == null ? '' : source.agent);
    const { head, tail } = splitPathTail(source.path == null ? '' : source.path);
    const headText = [agent, head].filter(Boolean).join(' · ');
    return `<span class="meta-head">${escape(headText)}</span><span class="meta-tail">${escape(tail)}</span>`;
  }

  // ── The header path FIT ─────────────
  // The path renders ONE of three forms, chosen from measured widths (CSS cannot know whether text
  // fits): (a) the whole "agent · path"; (b) a head that ellipsizes plus the whole tail, shown only
  // while the head keeps META_HEAD_MIN_CHARS characters before its ellipsis; (c) the tail alone,
  // whole, prefixed "…/" while the toggle can hold the prefix. The head is HIDDEN in (c), so at most
  // one of .meta-head/.meta-tail is ever cut and the head never paints a sliver. fitHeaderMeta()
  // writes the chosen form as a class on #detail-meta and the path floor (--meta-floor) on the title
  // block, so the title is capped only by what the path floor needs (the title shrinks last).

  const META_FORMS = Object.freeze({ WHOLE: 'whole', HEAD: 'head', TAIL: 'tail' });
  const META_HEAD_MIN_CHARS = 6;
  const META_FORM_CLASSES = Object.freeze([
    `meta-form-${META_FORMS.WHOLE}`, `meta-form-${META_FORMS.HEAD}`, `meta-form-${META_FORMS.TAIL}`,
  ]);

  /** Pure. Chooses the header path form from measured widths.
   *  widths = { available, whole, tail, ellipsis, headMin } — the width the path may use, the natural
   *  width of the whole "agent · path", of the tail alone, of the "…" glyph, and the least a head may
   *  keep (META_HEAD_MIN_CHARS characters plus the ellipsis). Returns 'whole' | 'head' | 'tail'. */
  function metaForm(widths) {
    const source = widths || {};
    const num = (value) => { const n = Number(value); return Number.isFinite(n) ? n : 0; };
    const available = num(source.available);
    const ellipsis = num(source.ellipsis);
    const tail = num(source.tail);
    const headMin = Math.max(num(source.headMin), ellipsis);
    if (num(source.whole) <= available) return META_FORMS.WHOLE;
    if (tail + headMin <= available) return META_FORMS.HEAD;
    return META_FORMS.TAIL;
  }

  // One text string measured in the row's own font, out of flow, so it never moves layout.
  function measureText(hostEl, referenceEl, text) {
    const doc = hostEl.ownerDocument;
    const probe = doc.createElement('span');
    probe.setAttribute('aria-hidden', 'true');
    probe.style.position = 'absolute';
    probe.style.visibility = 'hidden';
    probe.style.whiteSpace = 'nowrap';
    probe.style.pointerEvents = 'none';
    const cs = root.getComputedStyle(referenceEl);
    if (cs) {
      probe.style.fontFamily = cs.fontFamily;
      probe.style.fontSize = cs.fontSize;
      probe.style.fontWeight = cs.fontWeight;
      probe.style.letterSpacing = cs.letterSpacing;
    }
    hostEl.appendChild(probe);
    probe.textContent = text;
    const width = probe.getBoundingClientRect().width;
    probe.remove();
    return width;
  }

  // The natural widths of the row's two spans, cached on #detail-meta by the text they carry (the
  // spans are rebuilt on every header render, so the cache key changes with them).
  function metaWidths(metaEl, headEl, tailEl) {
    const headText = headEl.textContent || '';
    const tailText = tailEl.textContent || '';
    const measure = (text) => measureText(metaEl, headEl, text);
    const tail = measure(tailText);
    const ellipsis = measure('…');
    return {
      key: `${headText}\u0000${tailText}`,
      head: measure(headText),
      tail,
      ellipsis,
      ellipsisSlash: measure('…/'),
      headMin: measure(headText.slice(0, META_HEAD_MIN_CHARS)) + ellipsis,
    };
  }

  /** Fits the header path: writes the form class on #detail-meta and the path floor (--meta-floor) on
   *  the title block, and installs its own ResizeObserver on the toggle the first time it runs. Every
   *  value is derived from widths that do NOT depend on the chosen form, and a write happens only when
   *  the value changes, so re-fitting a resize converges instead of looping. Returns the form, or null
   *  when there is nothing to measure at all (no element, no DOM, no platform). A row that measures 0
   *  wide still gets a form — (c) — so the header never falls back to a cut-at-both-ends render. */
  function fitHeaderMeta(toggleEl) {
    if (!toggleEl || typeof toggleEl.querySelector !== 'function') return null;
    if (!toggleEl.__ctmMetaObserver && typeof root.ResizeObserver === 'function') {
      try {
        const observer = new root.ResizeObserver(() => { fitHeaderMeta(toggleEl); });
        observer.observe(toggleEl);
        toggleEl.__ctmMetaObserver = observer;
      } catch { /* expected: an unavailable observer only costs a re-fit on the caller's next render */ }
    }
    const metaEl = toggleEl.querySelector('#detail-meta');
    if (!metaEl || !metaEl.ownerDocument || typeof root.getComputedStyle !== 'function') return null;
    const headEl = metaEl.querySelector('.meta-head');
    const tailEl = metaEl.querySelector('.meta-tail');
    if (!headEl || !tailEl) return null;
    // `Math.max(0, ...)`: a path area that measures 0 (a collapsed row, or a chip that took the whole
    // toggle) still gets a form — form (c), the tail alone — so the header never falls back to the
    // base rule and paints a cut head beside a cut tail. The floor write is skipped there: with no
    // measured width the title keeps the 45 % default, which the cap would clamp to anyway.
    const available = Math.max(0, metaEl.clientWidth);
    const key = `${headEl.textContent || ''}\u0000${tailEl.textContent || ''}`;
    let widths = metaEl.__ctmMetaWidths;
    if (!widths || widths.key !== key) {
      widths = metaWidths(metaEl, headEl, tailEl);
      // An unlaid-out row (the view is still display:none) has NO font metrics: every probe measures 0.
      // Caching that would pin the form to "whole" for the life of the text, so leave the cache cold —
      // the caller's next render, or the observer once the row is shown, fits for real.
      if (!(widths.ellipsis > 0)) return null;
      metaEl.__ctmMetaWidths = widths;
    }
    const form = metaForm({
      available, whole: widths.head + widths.tail, tail: widths.tail, ellipsis: widths.ellipsis, headMin: widths.headMin,
    });
    META_FORM_CLASSES.forEach((cls) => {
      const want = cls === `meta-form-${form}`;
      if (metaEl.classList.contains(cls) !== want) metaEl.classList.toggle(cls, want);
    });
    const prefix = form === META_FORMS.TAIL && widths.tail + widths.ellipsisSlash <= available;
    if (metaEl.classList.contains('meta-prefix') !== prefix) metaEl.classList.toggle('meta-prefix', prefix);
    const blockEl = toggleEl.parentElement;
    if (blockEl && blockEl.style && available > 0) {
      const chrome = Math.max(0, toggleEl.clientWidth - available);
      const blockStyle = root.getComputedStyle(blockEl);
      const gap = parseFloat(blockStyle.columnGap) || parseFloat(blockStyle.gap) || 0;
      const floor = widths.tail + chrome + gap;
      const cap = blockEl.clientWidth ? blockEl.clientWidth * 0.45 : floor;
      const value = `${Math.round(Math.min(floor, cap) * 100) / 100}px`;
      if (blockEl.style.getPropertyValue('--meta-floor') !== value) blockEl.style.setProperty('--meta-floor', value);
    }
    return form;
  }

  return Object.freeze({
    CONSTANTS,
    META_FORMS,
    META_HEAD_MIN_CHARS,
    noticeHtml,
    noticeClass,
    applyNotice,
    noticeDismissHtml,
    noticeDismissed,
    clearNoticeDismiss,
    noticeDismissClick,
    bindNoticeDismiss,
    installNoticeDismiss,
    mountNoticeDismiss,
    splitPathTail,
    headerMetaHtml,
    metaForm,
    fitHeaderMeta,
  });
});
