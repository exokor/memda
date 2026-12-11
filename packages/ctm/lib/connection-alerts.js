'use strict';

// A connection that breaks ALERTS THE OWNER.
//
// A silent connectivity failure can run for hours with nobody told. Two reasons, both fixed outside
// this file: the relay probe could only ever report `degraded` (plugins/relay/src/health.js), and
// health was computed ONLY when a client asked (server/parts/27-state-sync.js, 10 s cache), so
// nothing watched it. This module is the missing watcher: every `intervalMs` it asks for the
// health payload and turns each record whose state IS `BROKEN` (`lib/connection-health.js:44`,
// {expired, offline, error}) into ONE desktop notice plus ONE high-severity phone push — once per
// break (per broken STATE, see below).
//
// The push travels to the browser push service (Apple), never through the relay — so the alert
// saying "phone access is down" is delivered by the one path that still works while the relay is
// down.
//
// Dedupe reads the RECORDS, NOT `payload.transitions`. That is deliberate defence in depth, and it
// stays: the record's own `state` is in the payload whatever else the caller did with the payload.
//
// Cannot ride the transitions array: `_applyTransitions` returned the ok→error edge to
// whichever caller computed it first, so a phone polling /api/setup/connection-health or
// /api/phone/health in the same window STOLE the edge and this watcher's tick saw
// `transitions: []` — the exact failure this guard exists to remove. The fix removes the theft at its
// root: the watcher asks as its own consumer (server/init/05.js passes
// `consumer: 'connection-alerts'`), so each reader owns its own transition cache and sees every
// edge once. This module still reads the RECORDS rather than the array, because a record's `state`
// is evidence on its own and does not depend on which reader got there first.
//
// The dedupe
// used to be an IN-MEMORY `alerted` Set keyed `connection-broken:<method>:<since>`, and `since` is
// what made it idempotent inside one process — `_applyTransitions` carries it forward unchanged for
// as long as the state does. Across a restart it is worthless: `_applyTransitions` restamps `since`
// whenever its transition cache is empty, i.e. on every boot, so `connection-broken:<method>:<since>`
// was a NEW key on every boot and the hub re-sent the same desktop notice + phone push for a state
// that had not changed (`tailscale connection is down / certificate expired`, on each of ~90 boots
// on). The identity is now what the state IS — `${method}|${state}|${pairing_block_reason}`
// — persisted per method in `<configDir>/connection-alerts-state.json`, so one broken state is one
// alert however many times the process restarts. `since` is still the key the DISPATCHER sees (it
// names this particular break for its own dedupe table), but it no longer decides whether to alert.
// A healthy record still deletes the method's persisted entry, so a later re-break alerts again.

const fs = require('fs');
const path = require('path');

// The BROKEN set lives in lib/connection-health.js:44 (`BROKEN = new Set(['expired','offline',
// 'error'])`) and is exported, so this watcher cannot drift from what core itself calls broken.
const { BROKEN } = require('./connection-health');

/** The durable alert map's file name inside `configDir`. */
const STATE_FILE_NAME = 'connection-alerts-state.json';

/** The record union of a `connection-health.js` payload (`methods`, accepted `records` too). */
function _recordsOf(payload) {
  if (!payload) return [];
  if (Array.isArray(payload.methods)) return payload.methods;
  if (Array.isArray(payload.records)) return payload.records;
  return [];
}

/** The desktop title. The relay is the phone's PHONE ACCESS path, so it says so by name. */
function _desktopTitle(method) {
  return method === 'memda' ? 'CTM: phone access is down' : `CTM: ${method} connection is down`;
}

/**
 * What a broken state IS, for the durable map: the method, the state, and — when the probe named
 * one — why pairing is blocked.
 *
 * Deliberately NOT `since`/`checked_at` (restamped by a fresh process, which is the whole defect)
 * and NOT the free-text `detail` (it changes with probe wording, not with the state, so keying on
 * it would re-alert on a reworded sentence for the same broken state).
 *
 * @param {string} method
 * @param {object} record
 * @returns {string}
 */
function _identityKey(method, record) {
  const state = String((record && record.state) || '');
  const reason = (record && record.pairing_block_reason) || '';
  return `${method}|${state}|${reason}`;
}

/**
 * Build the connection-alert watcher. Every effect is injected (the clock functions, the health
 * source, both notifiers, the logger, the persistence seam) so a test drives it with a fake health
 * payload and fake timers, and nothing here reads a port, a socket or the real clock.
 *
 * @param {{ getHealth: () => Promise<object>,
 *           dispatchMobile: (notification: object) => mixed,
 *           notifyDesktop: (title: string, body: string) => mixed,
 *           setInterval: Function, clearInterval: Function,
 *           intervalMs?: number, log?: object,
 *           configDir?: string,
 *           loadAlerted?: () => object | Promise<object>,
 *           saveAlerted?: (map: object) => void | Promise<void> }} deps
 * @returns {{ start: () => void, stop: () => void, tick: () => Promise<void> }}
 */
function createConnectionAlerts({
  getHealth,
  dispatchMobile,
  notifyDesktop,
  setInterval,
  clearInterval,
  intervalMs = 60000,
  log = console,
  configDir = null,
  loadAlerted,
  saveAlerted,
} = {}) {
  let timer = null;
  // One warn line per process for the persistence seam: a corrupt or unreadable
  // state file is a REPORT, not a reason to warn on every 60 s tick forever.
  let stateWarned = false;

  function _warn(message, error) {
    if (log && typeof log.warn === 'function') {
      log.warn(message, error && error.message ? error.message : error);
    }
  }

  function _warnOnce(message, error) {
    if (stateWarned) return;
    stateWarned = true;
    _warn(message, error);
  }

  /**
   * The persistence seam — ASYNC on purpose. The watcher runs on CTM's main thread, so a blocking
   * `readFileSync`/`writeFileSync`/`renameSync` here is a sync-api on the event loop, which the
   * main-thread lint (rightly) refuses; every file call below is `fs.promises` and every caller
   * awaits it. An injected `loadAlerted`/`saveAlerted` wins (a test drives the map directly) and may
   * be sync or async — the call sites `await` either; otherwise a `configDir` buys the JSON-file
   * store below; with neither the watcher keeps the previous process-local behaviour and never
   * touches the filesystem.
   */
  function _storeFor() {
    if (typeof loadAlerted === 'function' || typeof saveAlerted === 'function') {
      // A sync throw and a rejected promise are the same failure to the caller (`_loadOnce` /
      // `_persist` own the ONE warn line for it), so these stay thin.
      return {
        async load() {
          if (typeof loadAlerted !== 'function') return {};
          return loadAlerted();
        },
        async save(map) {
          if (typeof saveAlerted !== 'function') return;
          await saveAlerted(map);
        },
      };
    }
    if (!configDir) return null;
    const file = path.join(configDir, STATE_FILE_NAME);
    // One write at a time, coalescing: a save that arrives while a write is in flight only replaces
    // `pending`, and the running loop picks it up — so two ticks can never interleave tmp/rename and
    // the LAST state always wins.
    let pending = null;
    let inFlight = null;
    return {
      file,
      async load() {
        try {
          const parsed = JSON.parse(await fs.promises.readFile(file, 'utf8'));
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
          return parsed;
        } catch (error) {
          // ENOENT is the normal first-run case, not a fault — no warn for it.
          if (error && error.code === 'ENOENT') return {};
          throw error;
        }
      },
      save(map) {
        pending = map;
        if (inFlight) return inFlight;
        inFlight = (async () => {
          try {
            while (pending) {
              const next = pending;
              pending = null;
              // tmp + rename: a crash mid-write leaves the previous state file intact, never a half
              // file that the next boot would fail open on.
              const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
              await fs.promises.writeFile(tmp, JSON.stringify(next), { mode: 0o600 });
              await fs.promises.rename(tmp, file);
            }
          } finally {
            inFlight = null;
          }
        })();
        return inFlight;
      },
    };
  }

  const store = _storeFor();

  // Every method this box has already alerted about, across restarts: `method -> { key, alertedAt }`.
  // Seeded ONCE from the store (the pre-restart state) before the first tick decides, then written
  // through on every change, so later ticks compare against what this process just wrote. Without a
  // store the map's key is the process-local `stateKey` below, which is exactly the previous
  // behaviour.
  const alerted = new Map();
  let loadPromise = null;

  /**
   * Seed `alerted` from the store, ONCE per process (the cached promise is what makes the read
   * happen before the first tick's decision, not per tick). Never rejects: an unreadable or corrupt
   * state file is a REPORT and the watcher FAILS OPEN — an empty map costs one duplicate notice,
   * while refusing to alert would cost the alert itself.
   */
  function _loadOnce() {
    if (!store) return Promise.resolve(alerted);
    return (async () => {
      let raw;
      try {
        raw = await store.load();
      } catch (error) {
        /* REPORT: fail open (above) — one warn line for the process, then the next write repairs
           the file. This is the only load disposition; the store rethrows ENOENT-free failures. */
        _warnOnce('[connection-alerts] alert state unreadable — starting from an empty map', error);
        return alerted;
      }
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return alerted;
      for (const [method, row] of Object.entries(raw)) {
        if (!row || typeof row !== 'object') continue;
        if (typeof row.key !== 'string' || !row.key) continue;
        alerted.set(String(method), { key: row.key, alertedAt: row.alertedAt || null });
      }
      return alerted;
    })();
  }

  /** The cached seed promise: the first tick awaits it, every later tick awaits the same one. */
  function _ready() {
    if (!loadPromise) loadPromise = _loadOnce();
    return loadPromise;
  }

  /** `since` when the probe stamped one, else the payload's own timestamp, else ''. */
  function _stateKey(method, record, payload) {
    const since = (record && record.since) || (record && record.checked_at)
      || (payload && payload.checked_at) || '';
    return `connection-broken:${method}:${since}`;
  }

  /** Durable identity where the box can remember it; the (method, `since`) key where it cannot. */
  function _identityFor(method, record, payload) {
    return store ? _identityKey(method, record) : _stateKey(method, record, payload);
  }

  /**
   * Write the map through, awaited by the tick. Never rejects: the store's own save serializes
   * (one in-flight tmp/rename, later saves coalesce), and an injected saver that throws or rejects
   * is REPORTED here — a rejection escaping into `tick()` would be an unhandled rejection out of the
   * interval callback, exactly the failure class this module exists to remove.
   */
  async function _persist() {
    if (!store) return;
    const map = {};
    for (const [method, row] of alerted) map[method] = { key: row.key, alertedAt: row.alertedAt };
    try {
      await store.save(map);
    } catch (error) {
      /* REPORT: the write is best-effort — losing it costs at most one duplicate notice after the
         next restart, and it must never stop the watcher. */
      _warnOnce('[connection-alerts] alert state save failed', error);
    }
  }

  function _alert(method, key, detail) {
    // The key is recorded by the caller BEFORE the calls: it is the identity of this break, and an
    // alert that failed to send must not turn into one attempt per tick (the dispatcher's own
    // retry/dedupe owns delivery).
    try {
      dispatchMobile({
        category: 'connection_broken',
        stateKey: key,
        privatePreview: detail,
        deepLink: '/m/#more',
      });
    } catch (error) {
      /* REPORT: the push is best-effort (Web Push goes through Apple, not the relay) — the
         desktop notice below still fires, and the next tick is unaffected. */
      _warn(`[connection-alerts] mobile dispatch failed (${method})`, error);
    }
    try {
      notifyDesktop(_desktopTitle(method), detail);
    } catch (error) {
      /* REPORT: lib/desktop-notify is best-effort by contract (osascript, darwin only) — a
         refusal or a missing binary must never stop the watcher. */
      _warn(`[connection-alerts] desktop notice failed (${method})`, error);
    }
  }

  /**
   * One watcher pass: ask for health, alert on every record that is broken and whose broken state
   * this box has not alerted about yet (the persisted identity decides, the process-local
   * `stateKey` does not).
   *
   * Never rejects: a probe that throws, a push that throws and a desktop notice that throws are
   * each logged and the pass continues, because an alerting path that dies on its own error is
   * exactly the failure this module exists to remove.
   */
  async function tick() {
    // The persisted map decides below, so it must be LOADED before the first decision — one cached
    // read per process, awaited by every tick, never a blocking read on the main thread.
    await _ready();
    let payload;
    try {
      payload = await getHealth();
    } catch (error) {
      /* REPORT: the probe could not answer — logged and retried next tick; a rejected tick would
         also surface as an unhandled rejection out of the interval callback. */
      _warn('[connection-alerts] health probe failed', error);
      return;
    }
    const alertedThisTick = new Set();
    for (const record of _recordsOf(payload)) {
      if (!record || !record.method) continue;
      const method = String(record.method);
      if (!BROKEN.has(String(record.state || ''))) {
        // Healthy (or merely degraded): this method is not broken any more, so the NEXT break gets
        // its own alert. The persisted entry goes with it — a restart between the recovery and the
        // next break must not silence that break.
        if (alerted.delete(method)) await _persist();
        continue;
      }
      // One payload may carry the same method twice (or a caller may hand us a union of readers):
      // never alert more than once per method per tick.
      if (alertedThisTick.has(method)) continue;
      const identity = _identityFor(method, record, payload);
      const seen = alerted.get(method);
      if (seen && seen.key === identity) continue;
      alertedThisTick.add(method);
      alerted.set(method, { key: identity, alertedAt: new Date().toISOString() });
      await _persist();
      _alert(method, _stateKey(method, record, payload), (record && record.detail) || '');
    }
  }

  /** Idempotent: the timer is owned here, so a second start is a no-op, never a second ticker. */
  function start() {
    if (timer) return;
    timer = setInterval(() => {
      tick().catch((error) => _warn('[connection-alerts] tick failed', error));
    }, intervalMs);
    // Never a reason for the process to stay alive on its own (the interval is a watcher, not work).
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  function stop() {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
  }

  return { start, stop, tick };
}

// --- The phone origin is not on the coordinator -------------------------------------------
//
// "on the coordinator, blocked for > 5 min
// raises connection_broken (one record per (reason, since), the same keying as
// lib/connection-alerts.js)". The follow reconciler (lib/phone-origin-follow.js) already reports one
// status per tick; this is the watcher that turns a PERSISTENT block into ONE alert.
//
// Same keying and the same two effects as `createConnectionAlerts` above — `connection-broken:<kind>`
// with the break's own `since` appended, one high-severity phone push and one desktop notice, each
// best-effort — but the "record" is the follow's status, not a connection-health method. The `kind`
// carries the reason so two different refusals are two different records.
const PHONE_ORIGIN_KIND = 'phone-origin';
// "for more than 5 min": the block must have lasted longer than this, not merely be present.
const PHONE_ORIGIN_THRESHOLD_MS = 5 * 60 * 1000;

/**
 * The phone-origin alert. `check(status)` is idempotent per `(reason, since)`: a block that is
 * already true when the watcher starts still alerts once (the owner needs to hear about it), and a
 * block that follows a held/claiming period alerts again because the healthy status CLEARS the keys —
 * the same rule the health watcher applies per method.
 *
 * @param {{ dispatchMobile: (notification: object) => mixed,
 *           notifyDesktop: (title: string, body: string) => mixed,
 *           thresholdMs?: number, log?: object }} deps
 * @returns {{ check: (status: object|null) => string|null }}
 */
function createPhoneOriginAlert({
  dispatchMobile,
  notifyDesktop,
  thresholdMs = PHONE_ORIGIN_THRESHOLD_MS,
  log = console,
} = {}) {
  const alerted = new Set();

  function _warn(message, error) {
    if (log && typeof log.warn === 'function') {
      log.warn(message, error && error.message ? error.message : error);
    }
  }

  /** The break's identity: `connection-broken:phone-origin:<reason>:<since>`, one record per pair. */
  function stateKeyFor(reason, since) {
    return `connection-broken:${PHONE_ORIGIN_KIND}:${reason}:${since}`;
  }

  /**
   * One check. Returns the `stateKey` when this call raised the alert, else null. Never throws: the
   * push and the desktop notice are each caught, because an alerting path that dies on its own error
   * is the failure this watcher exists to remove.
   */
  function check(status) {
    if (!status || status.state !== 'blocked' || !status.reason) {
      // Held, claiming, not_coordinator (or nothing wired yet): not a break, so the next one is new.
      alerted.clear();
      return null;
    }
    const reason = String(status.reason);
    const since = Number(status.since);
    if (!Number.isFinite(since) || since <= 0) return null;
    // "more than 5 min": a block that started at `since` and is still true now.
    if ((Date.now() - since) <= thresholdMs) return null;
    const key = stateKeyFor(reason, since);
    if (alerted.has(key)) return null;
    // Recorded BEFORE the calls: the key is this break's identity, so an alert that failed to send
    // does not turn into one attempt per tick (the dispatcher's own retry/dedupe owns delivery).
    alerted.add(key);
    const detail = `Phone URL is not on the coordinator: ${reason}`;
    try {
      dispatchMobile({ category: 'connection_broken', stateKey: key, privatePreview: detail, deepLink: '/m/#more' });
    } catch (error) {
      /* REPORT: the push is best-effort (Web Push goes through Apple) — the desktop notice below
         still fires, and the next tick is unaffected. */
      _warn('[phone-origin-alert] mobile dispatch failed', error);
    }
    try {
      notifyDesktop('CTM: phone access is down', detail);
    } catch (error) {
      /* REPORT: lib/desktop-notify is best-effort by contract (osascript, darwin only) — a refusal
         or a missing binary must never stop the watcher. */
      _warn('[phone-origin-alert] desktop notice failed', error);
    }
    return key;
  }

  return { check, stateKeyFor };
}

module.exports = { createConnectionAlerts, STATE_FILE_NAME, createPhoneOriginAlert, PHONE_ORIGIN_KIND, PHONE_ORIGIN_THRESHOLD_MS };
