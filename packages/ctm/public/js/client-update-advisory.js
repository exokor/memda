(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.ClientUpdateAdvisory = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  function decideClientUpdateAdvisory(input = {}) {
    if (!input.pending) return 'none';
    if (!input.visible) return 'defer-hidden';
    if (!input.painted) return 'defer-paint';
    if (!input.idle) return 'defer-busy';
    return 'show';
  }

  function advisoryTargetAlreadyAdopted(diskEpoch, reloadDetail) {
    const target = String(diskEpoch || '').trim();
    if (!target || !reloadDetail || typeof reloadDetail !== 'object') return false;
    return String(reloadDetail.reason || '') === 'static-asset-epoch-drift'
      && String(reloadDetail.assetEpochTarget || '').trim() === target;
  }

  // The server now pairs its `client-update-available` advisory with `action:'reload'` +
  // `graceMs` for the one scenario where the tab is actually on a stale, deleted-protocol
  // asset bundle (server.js handleClientInfo / lib/stale-client-build-close.js) and closes
  // 4012 `stale-client-reload` after the grace window if the tab never reloads on its own.
  // The functions below are the pure client-side half: decide whether to reload, gate it to
  // at most once per disk epoch (a client-info re-send or a rebroadcast must never reload
  // twice for the same target), and persist in-progress composer drafts across the reload so
  // the user does not lose an unsent message.
  const STALE_RELOAD_DRAFTS_KEY = 'ctm_stale_reload_drafts_v1';

  // `hasReloadedForEpoch` used to return false whenever storage threw
  // (private mode, quota, a locked-down webview), so a tab with unavailable sessionStorage
  // reloaded on EVERY advisory instead of once -- an in-process reload loop indistinguishable
  // from the very bug this fixes. This in-memory Set is the fallback of record: consulted FIRST
  // on every read (so it wins even if storage becomes intermittently available), and written
  // whenever a storage write fails, so at most one reload happens per diskEpoch even with dead
  // storage for the lifetime of this page load.
  const _reloadedEpochsFallback = new Set();

  function shouldReloadForClientUpdate(msg) {
    return !!(msg && msg.action === 'reload');
  }

  function staleReloadStorageKey(diskEpoch) {
    return 'ctm_stale_reload_' + String(diskEpoch || '').trim();
  }

  function hasReloadedForEpoch(storage, diskEpoch) {
    const key = staleReloadStorageKey(diskEpoch);
    if (_reloadedEpochsFallback.has(key)) return true;
    if (!storage || typeof storage.getItem !== 'function') return false;
    try {
      return storage.getItem(key) === '1';
    } catch (_) {
      return false; // expected: the in-memory fallback above already covers a throwing storage
    }
  }

  function markReloadedForEpoch(storage, diskEpoch) {
    const key = staleReloadStorageKey(diskEpoch);
    if (!storage || typeof storage.setItem !== 'function') {
      _reloadedEpochsFallback.add(key);
      return false;
    }
    try {
      storage.setItem(key, '1');
      return true;
    } catch (_) {
      // expected: storage write failed -- fall back to in-memory so THIS page load still
      // reloads at most once per diskEpoch, even though the mark won't survive a real reload
      _reloadedEpochsFallback.add(key);
      return false;
    }
  }

  // `sessionDrafts` is an iterable of [id, text] pairs (e.g. Map entries). Empty/blank drafts
  // are dropped so an all-empty composer set never writes a payload at all.
  function collectStaleReloadDrafts(sessionDrafts) {
    const out = {};
    for (const pair of sessionDrafts || []) {
      const id = String((pair && pair[0]) || '').trim();
      const text = String((pair && pair[1]) || '');
      if (id && text) out[id] = text;
    }
    return out;
  }

  function persistStaleReloadDrafts(storage, drafts) {
    if (!storage || typeof storage.setItem !== 'function') return false;
    const hasAny = drafts && typeof drafts === 'object' && Object.keys(drafts).some((k) => drafts[k]);
    try {
      if (!hasAny) {
        if (typeof storage.removeItem === 'function') storage.removeItem(STALE_RELOAD_DRAFTS_KEY);
        return false;
      }
      storage.setItem(STALE_RELOAD_DRAFTS_KEY, JSON.stringify(drafts));
      return true;
    } catch (_) {
      return false; // expected: draft persistence is a UX nicety -- a storage failure must never block the reload
    }
  }

  // One-shot consumption: reads and clears the drafts payload so a later reload (a genuine
  // fresh app-updated banner, say) never re-applies a stale draft set.
  function consumeStaleReloadDrafts(storage) {
    if (!storage || typeof storage.getItem !== 'function') return {};
    let raw = null;
    try {
      raw = storage.getItem(STALE_RELOAD_DRAFTS_KEY);
    } catch (_) {
      return {}; // expected: inaccessible storage just means no drafts to restore
    }
    if (!raw) return {};
    try {
      if (typeof storage.removeItem === 'function') storage.removeItem(STALE_RELOAD_DRAFTS_KEY);
    } catch (_) { /* expected: best-effort clear -- a leftover key is harmless, it's overwritten next time */ }
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (_) {
      return {}; // expected: corrupt/foreign JSON must not throw during boot
    }
  }

  // Orchestrates the whole client contract for one `client-update-available` message:
  // reload at most once per diskEpoch, persisting drafts immediately before reloading.
  // Returns true iff a reload was actually issued.
  function planClientReload({ msg, storage, sessionDrafts, reload } = {}) {
    if (!shouldReloadForClientUpdate(msg)) return false;
    const diskEpoch = String((msg && msg.diskEpoch) || '').trim();
    if (!diskEpoch) return false;
    if (hasReloadedForEpoch(storage, diskEpoch)) return false;
    persistStaleReloadDrafts(storage, collectStaleReloadDrafts(sessionDrafts));
    markReloadedForEpoch(storage, diskEpoch);
    if (typeof reload === 'function') reload();
    return true;
  }

  function _resetStaleReloadFallbackForTests() {
    _reloadedEpochsFallback.clear();
  }

  return {
    decideClientUpdateAdvisory,
    advisoryTargetAlreadyAdopted,
    STALE_RELOAD_DRAFTS_KEY,
    shouldReloadForClientUpdate,
    staleReloadStorageKey,
    hasReloadedForEpoch,
    markReloadedForEpoch,
    collectStaleReloadDrafts,
    persistStaleReloadDrafts,
    consumeStaleReloadDrafts,
    planClientReload,
    _resetStaleReloadFallbackForTests,
  };
});
