'use strict';

function installTerminalMarkerBufferProbe(options = {}, environment = {}) {
  const root = environment.root || globalThis;
  const doc = environment.document || root.document;
  const Observer = environment.MutationObserver || root.MutationObserver;
  const now = environment.now || (() => root.performance.now());
  const schedule = environment.setTimeout || root.setTimeout.bind(root);
  const cancel = environment.clearTimeout || root.clearTimeout.bind(root);
  const sessionId = String(options.sessionId || '');
  const marker = String(options.marker || '');
  if (!sessionId || !marker || !doc || typeof Observer !== 'function') return false;
  const store = root.__ctmTerminalMarkerBufferProbe
    || (root.__ctmTerminalMarkerBufferProbe = { entries: {}, order: [] });
  const disposeEntry = (id) => {
    const prior = store.entries[id];
    if (!prior) return;
    if (prior.writeDisposable) prior.writeDisposable.dispose();
    if (prior.observer) prior.observer.disconnect();
    if (prior.timer) cancel(prior.timer);
    delete store.entries[id];
    store.order = store.order.filter((value) => value !== id);
  };
  disposeEntry(sessionId);
  const maxSessions = Math.max(1, Math.min(8, Number(options.maxSessions) || 4));
  while (store.order.length >= maxSessions) disposeEntry(store.order[0]);
  const maxRows = Math.max(1, Math.min(2000, Number(options.maxRows) || 500));
  const lifetimeMs = Math.max(1000, Math.min(120000, Number(options.lifetimeMs) || 15000));
  const entry = {
    t0: null,
    observedAt: null,
    scans: 0,
    term: null,
    termAtClick: null,
    writeDisposable: null,
    observer: null,
    timer: null,
  };
  entry.scan = () => {
    if (entry.t0 === null || entry.observedAt !== null || !entry.term?.buffer?.active) return false;
    entry.scans += 1;
    const buffer = entry.term.buffer.active;
    const start = Math.max(0, Number(buffer.length || 0) - maxRows);
    for (let index = start; index < Number(buffer.length || 0); index += 1) {
      const line = buffer.getLine(index);
      if (line && String(line.translateToString(true) || '').includes(marker)) {
        entry.observedAt = now();
        return true;
      }
    }
    return false;
  };
  entry.tryAttach = () => {
    const term = root._ctmState?.sessions?.get(sessionId)?.term || null;
    if (!term || term === entry.term) return false;
    if (entry.writeDisposable) entry.writeDisposable.dispose();
    entry.term = term;
    entry.writeDisposable = typeof term.onWriteParsed === 'function'
      ? term.onWriteParsed(() => entry.scan()) : null;
    entry.scan();
    return true;
  };
  entry.beginClick = (t0) => {
    entry.t0 = Number(t0);
    entry.observedAt = null;
    entry.scans = 0;
    entry.termAtClick = root._ctmState?.sessions?.get(sessionId)?.term || null;
  };
  entry.afterClick = () => {
    const current = root._ctmState?.sessions?.get(sessionId)?.term || null;
    if (current !== entry.termAtClick) entry.tryAttach();
  };
  entry.tryAttach();
  const observeTarget = typeof doc.getElementById === 'function' && doc.getElementById('terminal-area')
    || doc.body || doc.documentElement;
  if (!observeTarget) return false;
  entry.observer = new Observer(() => entry.tryAttach());
  entry.observer.observe(observeTarget, { childList: true, subtree: true });
  store.entries[sessionId] = entry;
  store.order.push(sessionId);
  entry.timer = schedule(() => disposeEntry(sessionId), lifetimeMs);
  return true;
}

function readTerminalMarkerBufferProbe(sessionId, environment = {}) {
  const root = environment.root || globalThis;
  const entry = root.__ctmTerminalMarkerBufferProbe?.entries?.[String(sessionId || '')];
  if (!entry) return null;
  return {
    bufferDeltaMs: entry.t0 !== null && entry.observedAt !== null
      ? entry.observedAt - entry.t0 : null,
    observedAt: entry.observedAt,
    scans: entry.scans,
  };
}

function disposeTerminalMarkerBufferProbe(sessionId, environment = {}) {
  const root = environment.root || globalThis;
  const cancel = environment.clearTimeout || root.clearTimeout.bind(root);
  const store = root.__ctmTerminalMarkerBufferProbe;
  const id = String(sessionId || '');
  const entry = store?.entries?.[id];
  if (!entry) return null;
  const snapshot = {
    bufferDeltaMs: entry.t0 !== null && entry.observedAt !== null
      ? entry.observedAt - entry.t0 : null,
    observedAt: entry.observedAt,
    scans: entry.scans,
  };
  if (entry.writeDisposable) entry.writeDisposable.dispose();
  if (entry.observer) entry.observer.disconnect();
  if (entry.timer) cancel(entry.timer);
  delete store.entries[id];
  store.order = store.order.filter((value) => value !== id);
  return snapshot;
}

module.exports = {
  installTerminalMarkerBufferProbe,
  readTerminalMarkerBufferProbe,
  disposeTerminalMarkerBufferProbe,
};
