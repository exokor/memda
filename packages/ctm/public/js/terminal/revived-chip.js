'use strict';

// Restart/resume a session the restore loop REVIVED (`claude --resume` after its host died)
// is announced via `session-wake-ready source:'revived'` with `interruption: { interrupted, kind, at }`. This is
// the single owner of the "turn interrupted by restart" chip. It mounts inside that session's own pane
// (#term-<id>), pending until the pane exists/is shown, once per session for source:'revived' &&
// interruption.interrupted. The user can dismiss it (the (id, at) pair is remembered in localStorage); it also
// clears on the first keystroke or when the session goes busy. Never for adopted/handed-off sessions.
// No auto "continue" prompt (anti-goal).
(function initRevivedChip(root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CtmRevivedChip = api;
})(typeof window !== 'undefined' ? window : null, function factory(root) {
  const shown = new Set();
  const pending = new Map();
  const mounted = new Map(); // id -> chip element (a detached pane's chip is invisible to getElementById)
  const DISMISS_KEY = 'ctm.revivedChip.dismissed';
  const DISMISS_MAX = 50;
  let dismissedCache = null; // in-memory mirror used when storage is unavailable

  function storage() {
    try { return (root && root.localStorage) || null; } catch (_e) { /* expected: storage accessor can throw (private window / blocked site data) */ return null; }
  }

  function readDismissed() {
    const out = dismissedCache ? dismissedCache.slice() : [];
    try {
      const st = storage();
      const raw = st ? st.getItem(DISMISS_KEY) : null;
      const arr = raw ? JSON.parse(raw) : [];
      if (Array.isArray(arr)) for (const k of arr) if (typeof k === 'string' && !out.includes(k)) out.push(k);
    } catch (_e) { /* expected: unreadable/corrupt storage means nothing is remembered as dismissed */ }
    return out;
  }

  function dismissKey(id, at) { return String(id || '') + ':' + (Number(at) || 0); }

  function isDismissed(id, at) { return readDismissed().includes(dismissKey(id, at)); }

  function atOf(msg) { return Number(msg && msg.interruption && msg.interruption.at) || 0; }

  function shouldShow(msg) {
    return !!msg && msg.type === 'session-wake-ready' && msg.source === 'revived'
      && !!msg.interruption && msg.interruption.interrupted === true
      && !isDismissed(msg.id, atOf(msg));
  }

  function chipId(id) { return 'ctm-revived-chip-' + String(id); }

  function paneFor(key) {
    const doc = root && root.document;
    return doc && doc.getElementById ? doc.getElementById('term-' + key) : null;
  }

  function mount(key, at, givenPane = null) {
    const doc = root && root.document;
    const pane = givenPane || paneFor(key);
    if (!doc || !pane) return false;
    const el = doc.createElement('div');
    el.id = chipId(key);
    el.className = 'ctm-revived-chip';
    el.setAttribute('role', 'status');
    el.style.cssText = 'position:absolute;right:12px;bottom:12px;z-index:20;display:flex;align-items:center;gap:6px;'
      + 'padding:4px 6px 4px 10px;border-radius:12px;font-size:12px;background:var(--bg-tertiary,#333);'
      + 'color:var(--text-primary,#eee);opacity:.92;pointer-events:none';
    const label = doc.createElement('span');
    label.textContent = 'turn interrupted by restart';
    el.appendChild(label);
    const btn = doc.createElement('button');
    btn.className = 'ctm-revived-chip-dismiss';
    btn.setAttribute('type', 'button');
    btn.setAttribute('aria-label', 'Dismiss');
    btn.textContent = '\u00d7';
    btn.style.cssText = 'pointer-events:auto;background:none;border:0;color:inherit;cursor:pointer;font-size:14px;line-height:1;padding:0 4px';
    btn.onclick = (ev) => { if (ev && ev.stopPropagation) ev.stopPropagation(); dismiss(key); };
    el.appendChild(btn);
    el._ctmAt = at;
    pane.appendChild(el);
    mounted.set(key, el);
    return true;
  }

  function show(id, at = 0) {
    const key = String(id || '');
    if (!key || shown.has(key)) return false;
    shown.add(key);
    if (!(root && root.document)) return true;
    if (!mount(key, Number(at) || 0)) pending.set(key, { id: key, at: Number(at) || 0 });
    return true;
  }

  function mountPending(id, pane = null) {
    const key = String(id || '');
    const p = pending.get(key);
    const target = pane || paneFor(key);
    if (!p || !target) return false;
    pending.delete(key);
    return mount(key, p.at, target);
  }

  function clear(id) {
    const key = String(id || '');
    const had = pending.delete(key);
    const doc = root && root.document;
    const el = mounted.get(key) || (doc && doc.getElementById ? doc.getElementById(chipId(key)) : null);
    mounted.delete(key);
    if (el && el.parentNode) el.parentNode.removeChild(el);
    return el != null || had;
  }

  function dismiss(id) {
    const key = String(id || '');
    const doc = root && root.document;
    const el = mounted.get(key) || (doc && doc.getElementById ? doc.getElementById(chipId(key)) : null);
    const p = pending.get(key);
    const at = el && el._ctmAt != null ? el._ctmAt : (p ? p.at : 0);
    const r = clear(key);
    const list = readDismissed();
    const k = dismissKey(key, at);
    if (!list.includes(k)) list.push(k);
    const kept = list.slice(-DISMISS_MAX);
    dismissedCache = kept;
    try {
      const st = storage();
      if (st) st.setItem(DISMISS_KEY, JSON.stringify(kept));
    } catch (_e) { /* expected: storage write can fail; the in-memory cache still honors the dismissal this page-load */ }
    return r;
  }

  function onSessionBusy(id) { return clear(id); }

  function onWakeReady(msg) {
    if (!shouldShow(msg)) return false;
    return show(msg.id, atOf(msg));
  }

  function _resetForTest() { shown.clear(); pending.clear(); mounted.clear(); dismissedCache = null; }

  return { shouldShow, show, mountPending, clear, dismiss, onSessionBusy, onWakeReady, _resetForTest };
});
