'use strict';

// The HUB CHOICE for
// door box-lane calls.
//
// The box lane is taken only when THIS machine is not the Chrome host — that is "its own
// owner-profile Chrome has remote debugging on and listening", so a machine whose Chrome is off (box
// or not) forwards every owner-Chrome door call through `lib/hub-bridge-box.js#call`. With more
// than one hub connected that path refuses `hub_ambiguous`. This module picks the ONE hub the
// door should pin the call to, and refuses with a named, fixable code when it cannot:
//
//   1. `CTM_CHROME_HUB` (an instance id or display name) pins it explicitly — it always wins.
//   2. otherwise, the hub whose `chrome.status` reports `chromeHost:true` AND `listening:true`
//      (exactly one such hub is required). A hub that answers `chrome.status` at all IS the host —
//      the op refuses `chrome_not_host` on any other machine — so a plain `{ok:true, listening:true}`
//      answer qualifies.
//   3. none, several, or a pin that names no connected hub -> `chrome_host_ambiguous`, naming every
//      connected hub and carrying the one fix step.
//
// `hub_exec` and every other caller's ambiguity behaviour is UNCHANGED: this module is consulted only
// by lib/api/chrome-door.js's box lane, and only when more than one hub is connected.
//
// Every dependency is injected (`listHubs`, `probeHub`, `now`, `cache`, `flagValue`), so the unit test
// drives it with no hub, no WebSocket and no clock. `probeHub(hub)` answers the box-lane envelope
// `{ ok:true, result }` | `{ ok:false, error }`; the answer is cached 60 s per hub.

const { strFlag } = require('../env-flags');

// One bounded probe per hub, and the answer is reused for a minute.
const PROBE_TIMEOUT_MS = 3000;
const CACHE_TTL_MS = 60000;

// The ONE fix step both the refusal and the notification carry, byte for byte.
const FIX = 'set CTM_CHROME_HUB=<name> on this machine, or disconnect one hub';

// The per-process probe cache: hubInstanceId -> { at, value } where value is `{ chromeHost, listening }`
// or `null` (the hub answered, but is not the Chrome host).
let _cacheStore = new Map();
let _deps = {};

function configure(deps = {}) {
  _deps = { ..._deps, ...(deps || {}) };
  return _deps;
}

/** Drop the probe cache and every injected seam (tests only). */
function _resetForTests() {
  _cacheStore = new Map();
  _deps = {};
}

function _resolve(overrides) {
  const deps = { ..._deps, ...(overrides || {}) };
  return {
    listHubs: deps.listHubs || (() => require('../hub-bridge-box').listHubs()),
    probeHub: deps.probeHub || (() => ({ ok: false, error: { code: 'hub_unreachable', message: 'no probeHub wired' } })),
    now: typeof deps.now === 'function' ? deps.now : () => Date.now(),
    cache: deps.cache instanceof Map ? deps.cache : _cacheStore,
    flagValue: deps.flagValue,
  };
}

/** `id (Display Name)`, or just the id — the same spelling lib/hub-bridge-box.js#_hubLabel uses. */
function hubLabel(entry) {
  const name = String((entry && entry.hubDisplayName) || '').trim();
  return name ? `${entry.hubInstanceId} (${name})` : String((entry && entry.hubInstanceId) || '');
}

/** Instance id first, then display name case-insensitively (lib/hub-bridge-box.js#_matchHub). */
function matchHub(hubs, machine) {
  const wanted = String(machine == null ? '' : machine).trim();
  if (!wanted) return null;
  const lower = wanted.toLowerCase();
  return hubs.find((entry) => String(entry.hubInstanceId || '') === wanted)
    || hubs.find((entry) => String(entry.hubDisplayName || '').toLowerCase() === lower)
    || null;
}

/** The one refusal: `chrome_host_ambiguous`, every connected hub named, the one fix step attached. */
function ambiguous(hubs, cause) {
  const names = hubs.map(hubLabel).join(', ') || '(none)';
  const why = cause ? `${cause}; ` : '';
  return {
    ok: false,
    code: 'chrome_host_ambiguous',
    message: `${why}${hubs.length} hubs are connected: ${names} — none could be chosen as the Chrome host`,
    fix: FIX,
  };
}

/** One cached `chrome.status` probe for one hub. Returns `{ chromeHost, listening }` or null. */
async function hubChromeState(deps, hub) {
  const key = String(hub.hubInstanceId || hub.hubDisplayName || '');
  const cached = key ? deps.cache.get(key) : null;
  if (cached && deps.now() - cached.at < CACHE_TTL_MS) return cached.value;
  let value = null;
  let reply = null;
  try {
    reply = await deps.probeHub(hub);
  } catch {
    // REPORT via a null value: an unreachable hub is simply not the Chrome host here, and the
    // refusal below names every hub it could not choose between.
    reply = null;
  }
  if (reply && reply.ok === true) {
    const result = reply.result && typeof reply.result === 'object' ? reply.result : {};
    // A `chrome.status` answer proves the machine passed its own isChromeHost() gate (otherwise the op
    // throws chrome_not_host) — and the gate is "its own Chrome has remote debugging on and is
    // listening" — so an explicit false is the only thing that disqualifies it.
    value = { chromeHost: result.chromeHost === false ? false : true, listening: result.listening === true };
  }
  if (key) deps.cache.set(key, { at: deps.now(), value });
  return value;
}

/**
 * Choose the hub a door box-lane call should pin to.
 *
 * @returns {Promise<{ok:true, machine:string|null, source:string} | {ok:false, code:string, message:string, fix:string}>}
 *   `machine` is a hub instance id to pass through lib/hub-bridge-box.js#call's `machine` option; null
 *   means "no pinning needed" (one hub or none — today's behaviour, untouched).
 */
async function chooseHub(overrides = {}) {
  const deps = _resolve(overrides);
  let hubs;
  try {
    hubs = await deps.listHubs();
  } catch {
    // REPORT: no roster is no ambiguity to resolve — leave the call to the box lane's own rules.
    hubs = [];
  }
  if (!Array.isArray(hubs) || hubs.length <= 1) return { ok: true, machine: null, source: 'single' };

  const pin = String(deps.flagValue === undefined ? strFlag('CTM_CHROME_HUB', '') : deps.flagValue).trim();
  if (pin) {
    const match = matchHub(hubs, pin);
    if (match) return { ok: true, machine: match.hubInstanceId, source: 'flag' };
    return ambiguous(hubs, `CTM_CHROME_HUB='${pin}' names no connected hub`);
  }

  const qualifying = [];
  for (const hub of hubs) {
    const state = await hubChromeState(deps, hub);
    if (state && state.chromeHost === true && state.listening === true) qualifying.push(hub);
  }
  if (qualifying.length === 1) return { ok: true, machine: qualifying[0].hubInstanceId, source: 'probe' };
  return ambiguous(hubs, qualifying.length > 1 ? 'several hubs report a listening Chrome' : '');
}

module.exports = {
  chooseHub,
  configure,
  _resetForTests,
  hubLabel,
  matchHub,
  ambiguous,
  FIX,
  PROBE_TIMEOUT_MS,
  CACHE_TTL_MS,
};
