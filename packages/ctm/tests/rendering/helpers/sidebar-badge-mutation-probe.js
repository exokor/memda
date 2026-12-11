'use strict';

function installSidebarBadgeMutationProbe(options = {}, environment = {}) {
  const root = environment.root || globalThis;
  const doc = environment.document || root.document;
  const Observer = environment.MutationObserver || root.MutationObserver;
  const now = environment.now || (() => root.performance.now());
  const schedule = environment.setTimeout || root.setTimeout.bind(root);
  const cancel = environment.clearTimeout || root.clearTimeout.bind(root);
  const sessionId = String(options.sessionId || '');
  if (!sessionId || !doc || typeof Observer !== 'function') return false;
  const escaped = root.CSS && typeof root.CSS.escape === 'function' ? root.CSS.escape(sessionId) : sessionId;
  const selector = `.session-item[data-session-id="${escaped}"]`;
  const row = doc.querySelector(selector);
  if (!row) return false;
  const observeTarget = typeof doc.getElementById === 'function' && doc.getElementById('session-list')
    || doc.body || doc.documentElement || row.parentNode || row;

  const store = root.__ctmSidebarBadgeMutationProbe
    || (root.__ctmSidebarBadgeMutationProbe = { entries: {}, order: [] });
  const disposeEntry = (id) => {
    const prior = store.entries[id];
    if (!prior) return;
    if (prior.observer) prior.observer.disconnect();
    if (prior.timer) cancel(prior.timer);
    delete store.entries[id];
    store.order = store.order.filter((value) => value !== id);
  };
  disposeEntry(sessionId);
  const maxSessions = Math.max(1, Math.min(8, Number(options.maxSessions) || 8));
  while (store.order.length >= maxSessions) disposeEntry(store.order[0]);
  const maxSamples = Math.max(1, Math.min(64, Number(options.maxSamples) || 32));
  const lifetimeMs = Math.max(1000, Math.min(30000, Number(options.lifetimeMs) || 15000));
  const entry = {
    t0: null,
    firstResumingAt: null,
    firstRunningAt: null,
    samples: [],
    observer: null,
    timer: null,
  };
  entry.capture = () => {
    if (entry.t0 === null) return;
    const currentRow = doc.querySelector(selector);
    const status = currentRow && currentRow.querySelector('.status-tag');
    const text = String(status && status.textContent || '').trim();
    const at = now();
    const last = entry.samples[entry.samples.length - 1];
    if (!last || last.text !== text) {
      if (entry.samples.length >= maxSamples) entry.samples.shift();
      entry.samples.push({ atMs: at - entry.t0, text });
    }
    if (text === 'Resuming' && entry.firstResumingAt === null) entry.firstResumingAt = at;
    if (text === 'Running' && entry.firstRunningAt === null) entry.firstRunningAt = at;
  };
  entry.observer = new Observer(() => entry.capture());
  entry.observer.observe(observeTarget, { childList: true, characterData: true, subtree: true });
  store.entries[sessionId] = entry;
  store.order.push(sessionId);
  if (options.manualCleanup !== true) entry.timer = schedule(() => disposeEntry(sessionId), lifetimeMs);
  return true;
}

function dispatchSidebarBadgeClick(options = {}, environment = {}) {
  const root = environment.root || globalThis;
  const doc = environment.document || root.document;
  const now = environment.now || (() => root.performance.now());
  const wallNow = environment.wallNow || (() => Date.now());
  const Pointer = environment.PointerEvent || root.PointerEvent;
  const sessionId = String(options.sessionId || '');
  const store = root.__ctmSidebarBadgeMutationProbe;
  const entry = store && store.entries && store.entries[sessionId];
  if (!entry) throw new Error('sidebar badge mutation probe not installed for ' + sessionId);
  const escaped = root.CSS && typeof root.CSS.escape === 'function' ? root.CSS.escape(sessionId) : sessionId;
  const row = doc && doc.querySelector(`.session-item[data-session-id="${escaped}"]`);
  if (!row) throw new Error('sidebar row not found for ' + sessionId);
  const t0 = now();
  const dateNowAtClick = wallNow();
  entry.t0 = t0;
  const markerEntry = root.__ctmTerminalMarkerBufferProbe?.entries?.[sessionId] || null;
  if (markerEntry) markerEntry.beginClick(t0);
  row.dispatchEvent(new Pointer('pointerdown', { bubbles: true, cancelable: true, button: 0 }));
  entry.capture();
  if (markerEntry) markerEntry.afterClick();
  return { t0, dateNowAtClick };
}

function readSidebarBadgeMutationProbe(sessionId, environment = {}) {
  const root = environment.root || globalThis;
  const entry = root.__ctmSidebarBadgeMutationProbe?.entries?.[String(sessionId || '')];
  if (!entry) return null;
  return {
    firstResumingDeltaMs: entry.t0 !== null && entry.firstResumingAt !== null
      ? entry.firstResumingAt - entry.t0 : null,
    firstResumingAt: entry.firstResumingAt,
    firstRunningDeltaMs: entry.t0 !== null && entry.firstRunningAt !== null
      ? entry.firstRunningAt - entry.t0 : null,
    firstRunningAt: entry.firstRunningAt,
    samples: entry.samples.map((sample) => ({ ...sample })),
  };
}

function disposeSidebarBadgeMutationProbe(sessionId, environment = {}) {
  const root = environment.root || globalThis;
  const cancel = environment.clearTimeout || root.clearTimeout.bind(root);
  const store = root.__ctmSidebarBadgeMutationProbe;
  const id = String(sessionId || '');
  const entry = store?.entries?.[id];
  if (!entry) return null;
  const snapshot = {
    firstResumingDeltaMs: entry.t0 !== null && entry.firstResumingAt !== null
      ? entry.firstResumingAt - entry.t0 : null,
    firstResumingAt: entry.firstResumingAt,
    firstRunningDeltaMs: entry.t0 !== null && entry.firstRunningAt !== null
      ? entry.firstRunningAt - entry.t0 : null,
    firstRunningAt: entry.firstRunningAt,
    samples: entry.samples.map((sample) => ({ ...sample })),
  };
  if (entry.observer) entry.observer.disconnect();
  if (entry.timer) cancel(entry.timer);
  delete store.entries[id];
  store.order = store.order.filter((value) => value !== id);
  return snapshot;
}

module.exports = {
  installSidebarBadgeMutationProbe,
  dispatchSidebarBadgeClick,
  readSidebarBadgeMutationProbe,
  disposeSidebarBadgeMutationProbe,
};
