'use strict';

// The ONE process-local cache of what a manifest probe already told this hub about a box —
// its `executionHost` block, its `build` stamp, and its `hub` role together with the observed
// runtime readiness the box published beside it.
//
// WHY A FACTORY. `lib/machine-registry.js` is at its size ceiling (lint/file-size.config.json's
// `maxFileLines`), so the three per-instance maps and their lifetime live here and the registry keeps
// only the one-line calls — the same "offset in place" rule the manifest BLOCK readers were moved out
// under. Every entry is keyed by the box's MINTED instance id, so a re-pointed URL can never
// re-key one box's observation onto another.
//
// NO I/O, AND NO CLOCK OF ITS OWN. Callers pass the hub-clock stamp of the ACTUAL probe that produced
// the block, and the read clock back on the way out (the factory's injected `now` is only the
// fallback). Nothing here reads a file, the network or the database.
//
// BOUNDED. Every map holds at most `maxEntries` (1024) keys and evicts the OLDEST on overflow, so a
// fleet that churns instance ids cannot grow this cache without limit. `forget(id)` is the explicit
// removal path, and `reset()` clears all three maps (the test seam).
//
// WHAT A READER GETS IS A COPY. The maps are module state: a caller can never mutate a cached block
// through what it was handed, and `hubFor` copies the nested `observed`/`data` objects and arrays too.
//
// THE AGE SEAM. `hubFor` also states how OLD the block it hands back is: `ageMs` is
// derived AT READ TIME from the STORED `checkedAt` and the read clock (the caller's, else this
// cache's injected `now`, else `Date.now`) — never from the box's own `observedAt`, which is minted
// by ANOTHER host's clock and cannot be subtracted from this one. Nothing is frozen at fetch time and
// nothing is re-stamped on a read, so a probe that FAILED keeps its `checkedAt` and the age it reports
// grows; a `checkedAt` this cache never verified (`0`, or a read clock behind it) reads `null`.
const { normalizeHubObservation, normalizeHubDataReadiness, normalizePhoneOriginFact, normalizePhoneUrlReadiness } = require('./machine-manifest-blocks');

const MAX_ENTRIES = 1024;

function _string(value, max = 1000) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

/** A hub-clock stamp; anything that is not a positive safe integer reads as 0 ("never probed"). */
function _stamp(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

/**
 * The block's age in ms: `readAt - checkedAt`, ONLY when both are real stamps on this hub's clock and
 * the read happens at or after the probe. Anything else (no verified `checkedAt`, a read clock behind
 * it, a clock that is not a finite safe integer) is `null` — "unknown", never a negative or NaN age a
 * card would render as fresh.
 */
function _ageMs(checkedAt, readAt) {
  if (!Number.isSafeInteger(readAt)) return null;
  if (!Number.isSafeInteger(checkedAt) || checkedAt <= 0) return null;
  if (readAt < checkedAt) return null;
  return readAt - checkedAt;
}

/**
 * The canonical cached hub entry: the box's published role block (`lib/machine-manifest-blocks.js
 * #manifestHubBlock`, already bounded and fail-closed by that reader) plus the observation fields and
 * the hub-clock `checkedAt` of the probe that read them. `observed`/`data` are `null` when the box
 * published none — a reader can then say "no observation" instead of inventing one.
 */
function _entry(block, checkedAt) {
  return {
    configured: block.configured === true,
    enabled: block.enabled === true,
    revision: Number.isInteger(block.revision) && block.revision >= 0 ? block.revision : 0,
    state: _string(block.state, 40) || 'unknown',
    historyMode: _string(block.historyMode, 40) || 'existing',
    capabilities: Array.isArray(block.capabilities) ? block.capabilities.map((name) => _string(name, 64)).filter(Boolean) : [],
    coordinatorIds: Array.isArray(block.coordinatorIds) ? block.coordinatorIds.map((id) => _string(id, 160)).filter(Boolean) : [],
    observed: block.observed === undefined ? null : normalizeHubObservation(block.observed),
    data: block.data === undefined ? null : normalizeHubDataReadiness(block.data),
    // The coordinator's phone-name verdict, carried to every hub's row.
    phoneOrigin: block.phoneOrigin === undefined ? null : normalizePhoneOriginFact(block.phoneOrigin),
    // This box's own phone-URL READINESS (`{ready, reason, checkedAt}`), carried to
    // every hub's row so the standby's card can say "Can take over the phone URL: yes/no" and the
    // switch preflight can read the target's answer before the fence.
    phoneOriginReadiness: block.phoneOriginReadiness === undefined ? null : normalizePhoneUrlReadiness(block.phoneOriginReadiness),
    checkedAt: _stamp(checkedAt),
  };
}

function _copyHub(entry) {
  return {
    ...entry,
    capabilities: [...entry.capabilities],
    coordinatorIds: [...entry.coordinatorIds],
    observed: entry.observed ? { ...entry.observed } : null,
    data: entry.data ? { ...entry.data } : null,
    phoneOrigin: entry.phoneOrigin ? { ...entry.phoneOrigin } : null,
    phoneOriginReadiness: entry.phoneOriginReadiness ? { ...entry.phoneOriginReadiness } : null,
  };
}

/**
 * The CHANGE signature of a hub entry: everything except the clocks. A box re-observing the SAME
 * readiness mints a new `observedAt` on every lifecycle pass, and a hub clock advances on every
 * probe — neither is news about the box, and treating them as news would invalidate every snapshot
 * reader on every tick (the same rule that keeps a build stamp out of the revision).
 */
function _signature(entry) {
  return JSON.stringify({
    ...entry,
    checkedAt: 0,
    observed: entry.observed ? { ...entry.observed, observedAt: 0 } : null,
    data: entry.data ? { ...entry.data, observedAt: 0 } : null,
    // The verdict's tick time is a clock, not news (the stored entry still carries it for staleness).
    phoneOrigin: entry.phoneOrigin ? { ...entry.phoneOrigin, checkedAt: null } : null,
    // Same rule for the readiness fact — its `checkedAt` is a publishing clock, so a box that
    // re-states the SAME readiness must not churn the signature.
    phoneOriginReadiness: entry.phoneOriginReadiness ? { ...entry.phoneOriginReadiness, checkedAt: null } : null,
  });
}

/**
 * The manifest cache. `onChanged` is called when a cached HOST block's machine-owned display fields
 * change (registry news, exactly as before this extraction) or when a cached HUB role — or the
 * readiness VERDICT beside it — changes, so a reader that keeps a snapshot must re-read rather than
 * show a stale role. A build stamp change and a moved observation/poll CLOCK are deliberately NOT
 * news (a version stamp and a timestamp are not machine identity).
 */
function createMachineManifestCache(options = {}) {
  const opts = options || {};
  const onChanged = typeof opts.onChanged === 'function' ? opts.onChanged : null;
  const maxEntries = Number.isSafeInteger(opts.maxEntries) && opts.maxEntries > 0 ? opts.maxEntries : MAX_ENTRIES;
  const readClock = typeof opts.now === 'function' ? opts.now : Date.now;
  const hosts = new Map();
  const builds = new Map();
  const hubs = new Map();

  function _put(map, id, value) {
    if (map.has(id)) map.delete(id); // re-insert: the newest write is also the freshest for eviction
    map.set(id, value);
    while (map.size > maxEntries) {
      const oldest = map.keys().next();
      if (oldest.done) break;
      map.delete(oldest.value);
    }
  }

  function _notify() {
    if (onChanged) onChanged();
  }

  /** The cached `executionHost` block, or null when this hub has never read a manifest from the box. */
  function hostFor(instanceId) {
    const host = hosts.get(_string(instanceId, 160)) || null;
    return host ? { ...host } : null;
  }

  /** The cached `build` block, or null when this hub has never read a manifest from the box. */
  function buildFor(instanceId) {
    const build = builds.get(_string(instanceId, 160)) || null;
    return build ? { ...build } : null;
  }

  /**
   * The cached canonical hub entry (role + observed + data + checkedAt + ageMs), or null (no published
   * block). `now` is the READ clock — the caller's own, so a row read can state its age against the
   * same clock the probe stamped `checkedAt` with; it falls back to this cache's injected clock.
   */
  function hubFor(instanceId, now) {
    const entry = hubs.get(_string(instanceId, 160)) || null;
    if (!entry) return null;
    const copy = _copyHub(entry);
    copy.ageMs = _ageMs(entry.checkedAt, now === undefined ? Number(readClock()) : Number(now));
    return copy;
  }

  /** Cache the manifest's executionHost block; a display/settings CHANGE is registry news. */
  function cacheHost(instanceId, host) {
    const id = _string(instanceId, 160);
    if (!id || !host) return;
    const previous = hosts.get(id) || null;
    _put(hosts, id, host);
    if (!previous) return; // a first read is not news (the registration already bumped the revision)
    if (previous.displayName !== host.displayName || previous.favorite !== host.favorite
      || previous.hidden !== host.hidden || previous.os !== host.os
      || previous.arch !== host.arch || previous.hostname !== host.hostname) {
      _notify();
    }
  }

  /** Cache the manifest's `build` block. A build change is deliberately NOT registry news. */
  function cacheBuild(instanceId, build) {
    const id = _string(instanceId, 160);
    if (!id || !build) return;
    _put(builds, id, build);
  }

  /**
   * Cache the identity-verified manifest's `hub` block under the SAME instance id and on the SAME
   * successful read as the host/build blocks. `block === null` (a valid manifest that published no hub
   * block — an older box) CLEARS any previous entry, so a box that stops publishing a role reads as
   * legacy instead of keeping a stale `ready`. A failed probe never calls this at all (the last
   * real answer, and its `checkedAt`, stay exactly where they were).
   */
  function cacheHub(instanceId, block, checkedAt) {
    const id = _string(instanceId, 160);
    if (!id) return;
    if (!block) {
      // A box that STOPPED publishing a role is a role change too: drop the entry and say so, rather
      // than let a snapshot reader keep showing the role it no longer publishes.
      if (hubs.delete(id)) _notify();
      return;
    }
    const next = _entry(block, checkedAt);
    const previous = hubs.get(id) || null;
    _put(hubs, id, next);
    if (previous && _signature(previous) === _signature(next)) return;
    _notify();
  }

  /** Removal cleanup: drop every cached block for a machine this hub no longer knows. */
  function forget(instanceId) {
    const id = _string(instanceId, 160);
    if (!id) return;
    hosts.delete(id);
    builds.delete(id);
    hubs.delete(id);
  }

  /** The test seam: drop every cached block (all three maps, nothing else). */
  function reset() {
    hosts.clear();
    builds.clear();
    hubs.clear();
  }

  return { hostFor, buildFor, hubFor, cacheHost, cacheBuild, cacheHub, forget, reset, maxEntries };
}

module.exports = { createMachineManifestCache, MAX_ENTRIES };
