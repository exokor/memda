'use strict';

// Retained history belongs to the reader's hub, independently of the member's current health.
// All mutations cross the DB-owner proxy. No handles, timers or network work at require time.
const { PEER_HOST_HISTORY_WINDOW_MS: WINDOW, PEER_HOST_HISTORY_MAX_SAMPLES: MAX } = require('./migrations/peer-host-history');
const LIVE_MS = 60000;
const STATS_PATH = '/api/host/stats';
const flights = new WeakMap();

function historyError(message, status, code) {
  return Object.assign(new Error(message), { status, code });
}

function clock(now) {
  const value = now === undefined ? Date.now() : (typeof now === 'function' ? now() : now);
  if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError('now must be positive integer milliseconds');
  return value;
}

function atOf(sample) {
  if (!sample || typeof sample !== 'object' || Array.isArray(sample) || sample.at == null || typeof sample.at === 'boolean') return 0;
  const at = Number(sample.at);
  return Number.isSafeInteger(at) && at > 0 ? at : 0;
}

function newestAt(samples) { return samples.length ? atOf(samples[samples.length - 1]) : 0; }

function storeError(action, error) {
  return historyError(`peer history ${action} failed: ${error.message}`, 500, 'history_store_failed');
}

async function readStored(db, machineId, sinceMs, untilMs) {
  try {
    return await db.readPeerHostHistory({ machineId, sinceMs, untilMs, limit: MAX });
  } catch (error) {
    throw storeError('read', error); // RETHROW: storage faults are not an empty history.
  }
}

async function refreshMachineHistory(machine, { db, now, readRemote } = {}) {
  const id = machine && machine.instanceId;
  if (typeof id !== 'string' || !id) throw new TypeError('machine.instanceId is required');
  if (!db || typeof db.readPeerHostHistory !== 'function' || typeof db.recordPeerHostSamples !== 'function') {
    throw new TypeError('owner history operations are required');
  }
  if (typeof readRemote !== 'function') throw new TypeError('readRemote is required');
  let inflight = flights.get(db);
  if (!inflight) { inflight = new Map(); flights.set(db, inflight); }
  if (inflight.has(id)) return inflight.get(id);
  const task = (async () => {
    const t = clock(now);
    const floor = Math.max(0, t - WINDOW);
    const retained = await readStored(db, id, floor, t);
    const cursor = newestAt(retained.samples) || floor;
    let response;
    try { response = await readRemote(cursor); } catch (error) {
      throw historyError(`member history transport failed: ${error.message}`, 502, 'transport_failed'); // RETHROW
    }
    if (!response) throw historyError('member history transport returned no response', 502, 'transport_failed');
    const status = Number(response.status);
    if (response.ok === false || status >= 400) {
      throw historyError(response.error || 'member history request failed', status >= 400 ? status : 502,
        response.code || (status >= 400 ? 'history_unavailable' : 'transport_failed'));
    }
    if (status >= 300) throw historyError('member history redirect refused', 502, 'history_invalid');
    const body = response.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw historyError('invalid member history', 502, 'history_invalid');
    if (body.instanceId !== id) throw historyError('member history identity mismatch', 502, 'machine_identity_mismatch');
    if (!Array.isArray(body.samples)) throw historyError('member history samples missing', 502, 'history_invalid');
    const latest = atOf(body.latest) > 0 ? body.latest : null;
    const samples = body.samples.filter(sample => atOf(sample) > 0);
    if (latest && atOf(latest) > newestAt(retained.samples) && !samples.some(sample => atOf(sample) === atOf(latest))) samples.push(latest);
    try {
      await db.recordPeerHostSamples({ machineId: id, samples, checkedAt: t, now: t });
    } catch (error) {
      throw storeError('write', error); // RETHROW: do not report persistence success when the owner failed.
    }
    const stored = await readStored(db, id, floor, t);
    return { latest, samples: stored.samples, checkedAt: stored.checkedAt };
  })();
  inflight.set(id, task);
  try { return await task; } finally { if (inflight.get(id) === task) inflight.delete(id); }
}

// Preserve the registry's sample|null contract and its existing fake/older-db seam.
async function probeHostStats(url, { db, instanceId, now, readJson, ...transport } = {}) {
  if (!db || typeof db.readPeerHostHistory !== 'function' || typeof db.recordPeerHostSamples !== 'function') {
    const legacy = await readJson(url, STATS_PATH + '?latest=1', transport);
    const latest = legacy && legacy.ok !== false && legacy.body && legacy.body.latest;
    return latest && typeof latest === 'object' && !Array.isArray(latest) ? latest : null;
  }
  try {
    return (await refreshMachineHistory({ instanceId }, { db, now,
      readRemote: since => readJson(url, STATS_PATH + '?since=' + since, transport) })).latest;
  } catch (error) {
    // HANDLE: a failed probe leaves the registry's old sample and checkedAt intact.
    if (error.code === 'history_store_failed') console.warn('[machine-history] persistence failed: ' + error.message);
    return null;
  }
}

/**
 * The newest persisted sample this hub
 * holds for a box, for seeding the registry's in-memory cache — the data the sparkline already reads,
 * so a box card's CPU/MEM numbers survive a hub restart instead of printing "—" until the next sweep.
 * Read-through on a MISS and once per id; `limit: 1` is the newest row (the store reads `ORDER BY at
 * DESC` then reverses). Never throws: a missing store or a failed read is an EMPTY seed.
 *
 * @returns {{sample: object|null, checkedAt: number}}
 */
function latestPersistedSample(db, instanceId, { now = Date.now() } = {}) {
  if (!db || typeof db.readPeerHostHistory !== 'function' || !instanceId) return { sample: null, checkedAt: 0 };
  try {
    const { samples, checkedAt } = db.readPeerHostHistory({ machineId: instanceId, untilMs: now, limit: 1 });
    const sample = Array.isArray(samples) && samples.length ? samples[samples.length - 1] : null;
    return { sample, checkedAt: sample ? (Number(checkedAt) || Number(sample.at) || 0) : 0 };
  } catch (error) {
    console.warn('[machine-history] seed read failed: ' + error.message); // REPORT: the card falls back to "never read"
    return { sample: null, checkedAt: 0 };
  }
}

function senderFor(res, options) {
  if (typeof options.sendJsonResponse === 'function') return (status, payload) => options.sendJsonResponse(res, status, payload);
  return (status, payload) => {
    const text = JSON.stringify(payload);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
    res.end(text);
  };
}

function statusForError(error) {
  if (error.status >= 400 && error.status < 500) return error.status;
  if (['history_invalid', 'machine_identity_mismatch'].includes(error.code)) return 502;
  if (error.code === 'peer_credential_missing') return 503;
  if (error.code === 'history_store_failed') return 500;
  return 0;
}

async function handleRemoteHistory(req, res, url, options = {}) {
  const parsed = url instanceof URL ? url : new URL(String(url), 'http://localhost');
  const since = parsed.searchParams.get('since');
  // Match remote-machine-proxy's query/header normalization before deciding local versus remote.
  const normalizeId = value => String(value == null ? '' : value).trim().slice(0, 160);
  const headersIn = req.headers || {};
  const id = normalizeId(parsed.searchParams.get('machine')) || normalizeId(headersIn['x-ctm-machine'] || headersIn['X-CTM-Machine']);
  if (!since || !id || id === options.localInstanceId) return false;
  const send = senderFor(res, options);
  const db = options.db;
  const registry = options.registry;
  if (options.forwardedByOf(req)) {
    send(400, { ok: false, code: 'machine_forward_loop', error: 'machine_forward_loop', machine: id });
    return true;
  }
  const listed = await registry.listMachines({ db });
  const target = (listed.machines || []).find(machine => machine.instanceId === id);
  if (!target) {
    send(404, { ok: false, code: 'machine_unknown', error: 'machine_unknown', machine: id });
    return true;
  }
  const headers = options.buildPeerControlHeaders(options.env || process.env, { instanceId: id });
  if (!headers || !Object.keys(headers).length) {
    send(503, { ok: false, code: 'peer_credential_missing', error: 'peer_credential_missing', machine: id });
    return true;
  }
  const t = clock(options.now);
  const floor = Math.max(0, t - WINDOW);
  const n = Number(since);
  const windowStart = Number.isFinite(n) ? Math.min(Math.max(Math.trunc(n), floor), t) : floor;
  let retained;
  try { retained = await readStored(db, id, floor, t); } catch (error) {
    send(500, { ok: false, code: 'history_store_failed', error: 'history_store_failed', machine: id });
    return true; // HANDLE: preserve the storage failure rather than answering empty data.
  }
  const respond = (state, samples, checkedAt) => send(200, {
    ok: true, instanceId: id, latest: samples.length ? samples[samples.length - 1] : null,
    samples: samples.filter(sample => atOf(sample) >= windowStart && atOf(sample) <= t),
    history: { state, checkedAt, lastSampleAt: newestAt(samples) },
  });
  const checkedAt = Number(retained.checkedAt) || 0;
  const fresh = checkedAt > 0 && t >= checkedAt && t - checkedAt < LIVE_MS;
  const reachable = target.health === 'reachable';
  if (retained.samples.length) {
    respond(reachable && fresh ? 'live' : 'cached', retained.samples, checkedAt);
    return true;
  }
  if (!reachable) { respond('unavailable', [], checkedAt); return true; }
  if (fresh) { respond('empty', [], checkedAt); return true; }
  const forward = options.forwardMachineHttp;
  const readRemote = async cursor => {
    let result;
    try {
      result = await forward({ machine: target, pathname: STATS_PATH, search: '?since=' + cursor, method: 'GET', deps: options });
    } catch (error) {
      return { ok: false, status: 502, code: 'transport_failed' }; // HANDLE: typed transport failure; retained data is unaffected.
    }
    if (!result) return { ok: false, status: 502, code: 'transport_failed' };
    if (result.ok === false || result.status >= 400) return result;
    if (result.status >= 300) return { ok: false, status: 502, code: 'history_invalid' };
    let body;
    try { body = JSON.parse(result.text); } catch {
      return { ok: false, status: 502, code: 'history_invalid' }; // HANDLE: parse failures do not become successful empty reads.
    }
    return { ok: true, status: result.status, body };
  };
  try {
    const refreshed = await refreshMachineHistory({ instanceId: id }, { db, now: t, readRemote });
    respond(refreshed.samples.length ? 'live' : 'empty', refreshed.samples, refreshed.checkedAt);
  } catch (error) {
    // HANDLE: only availability failures may degrade to unavailable; identity/auth/storage faults remain refusals.
    const status = statusForError(error);
    if (status) send(status, { ok: false, error: error.code, code: error.code, machine: id });
    else respond('unavailable', [], checkedAt);
  }
  return true;
}

module.exports = { refreshMachineHistory, probeHostStats, handleRemoteHistory, latestPersistedSample };
