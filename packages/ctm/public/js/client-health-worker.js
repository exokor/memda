'use strict';

// This worker observes the client. It never commands rendering, input, reconnect, or navigation.
importScripts('client-health-core.js');

const TICK_MS = 1000;
const CLOCK_PROBE_MS = 60_000;
const STORE_NAME = 'incidents';
const RETRY_LIMIT = 10;
const PERFORMANCE_EVIDENCE_FIELDS = ['longAnimationFrames', 'longTasks', 'events', 'renderSpans'];
const SCOPED_DATABASE_NAME = /^ctm-private-v1-[a-f0-9]{64}-client-health$/u;

let config = null;
let latest = null;
let lastTickAt = performance.now();
let activeIncident = null;
let nextIncident = 1;
let clock = { offsetMs: 0, rttMs: 0, measuredAt: 0 };
let retries = [];

function now() { return performance.timeOrigin + performance.now(); }
function isCurrent(ownerConfig) { return Boolean(ownerConfig && ownerConfig.active && config === ownerConfig); }
function incidentId(ownerConfig) { return `${ownerConfig?.tabId || 'tab'}-${Math.floor(now()).toString(36)}-${nextIncident++}`; }

function closeDatabase(ownerConfig, db) {
  if (!db) return;
  ownerConfig.databases.delete(db);
  try { db.close(); } catch { return; }
}

function retireConfig(ownerConfig) {
  if (!ownerConfig || !ownerConfig.active) return false;
  ownerConfig.active = false;
  for (const controller of ownerConfig.controllers) {
    try { controller.abort(); } catch { /* expected: request may already be complete */ }
  }
  ownerConfig.controllers.clear();
  for (const transaction of ownerConfig.transactions) {
    try { transaction.abort(); } catch { /* expected: transaction may already be complete */ }
  }
  ownerConfig.transactions.clear();
  for (const db of ownerConfig.databases) closeDatabase(ownerConfig, db);
  ownerConfig.retries.length = 0;
  return true;
}

function resetRunState() {
  latest = null;
  lastTickAt = performance.now();
  activeIncident = null;
  nextIncident = 1;
  clock = { offsetMs: 0, rttMs: 0, measuredAt: 0 };
  retries = [];
}

function openDb(ownerConfig) {
  return new Promise((resolve, reject) => {
    if (!isCurrent(ownerConfig) || typeof indexedDB === 'undefined') return reject(new Error('indexeddb unavailable'));
    let request;
    try { request = indexedDB.open(ownerConfig.databaseName, 1); }
    catch (error) { reject(error); return; }
    ownerConfig.openRequests.add(request);
    const removeRequest = () => ownerConfig.openRequests.delete(request);
    let settled = false;
    const rejectOnce = error => {
      if (settled) return false;
      settled = true;
      removeRequest();
      reject(error);
      return true;
    };
    request.onupgradeneeded = () => {
      if (settled || !isCurrent(ownerConfig)) {
        try { request.transaction?.abort(); } catch { /* expected: a stale open may already be aborting. */ }
        rejectOnce(new Error('stale client-health config'));
        return;
      }
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME, { keyPath: 'incidentId' });
      }
    };
    request.onsuccess = () => {
      removeRequest();
      const db = request.result;
      if (settled) {
        try { db?.close?.(); } catch { /* expected: this late handle was never adopted. */ }
        return;
      }
      if (!isCurrent(ownerConfig)) {
        try { db?.close?.(); } catch { /* expected: a retired config may have closed this handle. */ }
        rejectOnce(new Error('stale client-health config'));
        return;
      }
      settled = true;
      ownerConfig.databases.add(db);
      db.onversionchange = () => closeDatabase(ownerConfig, db);
      resolve(db);
    };
    request.onerror = () => {
      rejectOnce(request.error || new Error('indexeddb open failed'));
    };
    request.onblocked = () => {
      rejectOnce(new Error('indexeddb open blocked'));
    };
  });
}

async function persist(row, ownerConfig = config) {
  if (!isCurrent(ownerConfig)) return false;
  let db = null;
  let transaction = null;
  try {
    db = await openDb(ownerConfig);
    if (!isCurrent(ownerConfig)) { closeDatabase(ownerConfig, db); return false; }
    transaction = db.transaction(STORE_NAME, 'readwrite');
    ownerConfig.transactions.add(transaction);
    const done = new Promise((resolve, reject) => {
      transaction.oncomplete = resolve;
      transaction.onerror = () => reject(transaction.error || new Error('indexeddb write failed'));
      transaction.onabort = () => reject(transaction.error || new Error('indexeddb write aborted'));
    });
    if (!isCurrent(ownerConfig)) {
      try { transaction.abort(); } catch { ownerConfig.transactions.delete(transaction); }
      return false;
    }
    transaction.objectStore(STORE_NAME).put({ ...row, recordedAt: Number(row.recordedAt || now()) });
    await done;
    return isCurrent(ownerConfig);
  } catch {
    return false;
  } finally {
    if (transaction) ownerConfig.transactions.delete(transaction);
    if (db) closeDatabase(ownerConfig, db);
  }
}

function envelopeFor(incident, phase, ownerConfig = config) {
  if (!isCurrent(ownerConfig)) return null;
  const snapshot = latest || {};
  return {
    schemaVersion: 1,
    incidentId: incident.id,
    tabId: ownerConfig.tabId,
    runId: ownerConfig.runId,
    phase: phase === 'closed' ? 'recovered' : phase,
    observedAt: now(),
    activeSessionId: snapshot.activeSessionId || '',
    incident: {
      kind: incident.kind,
      confidence: incident.confidence,
      startedAt: incident.startedAt,
      endedAt: incident.endedAt || 0,
      mainGapMs: incident.mainGapMs || 0,
      workerTickDeltaMs: incident.workerTickDeltaMs || 0,
      wake: snapshot.wake ? 1 : 0,
    },
    lifecycle: snapshot.lifecycle || {},
    clock: { ...clock },
    websocket: snapshot.websocket || {},
    clientBuild: snapshot.clientBuild || {},
    stateSync: snapshot.stateSync || [],
    deliveryGap: snapshot.deliveryGap || null,
    wake: snapshot.wake || null,
    paint: snapshot.paint || null,
    performance: snapshot.performance || {},
    renderer: snapshot.renderer || {},
    errors: snapshot.errors || [],
  };
}

async function sendEnvelope(envelope) {
  const ownerConfig = config;
  if (!isCurrent(ownerConfig) || !ownerConfig.reportUrl || ownerConfig.ownerAuthBlocked) return false;
  const url = ownerConfig.reportUrl;
  const requestHeaders = { 'content-type': 'application/json', ...ownerConfig.requestHeaders };
  const body = JSON.stringify(envelope);
  let controller = null;
  try {
    controller = typeof AbortController === 'function' ? new AbortController() : null;
    if (controller) ownerConfig.controllers.add(controller);
    const response = await fetch(url, {
      method: 'POST', headers: requestHeaders, body,
      credentials: 'same-origin', keepalive: true,
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!isCurrent(ownerConfig) || ownerConfig.ownerAuthBlocked) return false;
    if (response.ok) return true;
    if (ownerConfig.ownerMode && (response.status === 401 || response.status === 403)) {
      let code = '';
      if (typeof response.clone === 'function') {
        const payload = await response.clone().json().then(value => value, () => null);
        if (!isCurrent(ownerConfig)) return false;
        const candidate = String(payload && (payload.code || payload.error) || '');
        if (/^[a-z0-9_]{1,64}$/u.test(candidate)) code = candidate;
      }
      if (!isCurrent(ownerConfig)) return false;
      ownerConfig.ownerAuthBlocked = response.status === 401
        || !['owner_action_denied', 'owner_scope_required'].includes(code);
      if (ownerConfig.ownerAuthBlocked) ownerConfig.retries.length = 0;
      if (isCurrent(ownerConfig)) self.postMessage({ type: 'owner-auth-failure', status: response.status, code });
      return false;
    }
  } catch {
    if (!isCurrent(ownerConfig)) return false;
  } finally {
    if (controller) ownerConfig.controllers.delete(controller);
  }
  if (!isCurrent(ownerConfig) || ownerConfig.ownerAuthBlocked) return false;
  const retries = ownerConfig.retries;
  retries.push(envelope);
  if (retries.length > RETRY_LIMIT) retries.splice(0, retries.length - RETRY_LIMIT);
  return false;
}

async function flushRetry(ownerConfig = config) {
  if (!isCurrent(ownerConfig)) return;
  const retries = ownerConfig.retries;
  if (!retries.length) return;
  const rows = retries.splice(0, retries.length);
  for (const row of rows) {
    if (!isCurrent(ownerConfig)) return;
    await sendEnvelope(row);
  }
}

async function measureClock(ownerConfig = config) {
  if (!isCurrent(ownerConfig) || !ownerConfig.pingUrl) return;
  const url = ownerConfig.pingUrl;
  const started = now();
  let controller = null;
  try {
    controller = typeof AbortController === 'function' ? new AbortController() : null;
    if (controller) ownerConfig.controllers.add(controller);
    const response = await fetch(url, {
      cache: 'no-store', ...(controller ? { signal: controller.signal } : {}),
    });
    if (!isCurrent(ownerConfig)) return;
    const body = await response.json();
    if (!isCurrent(ownerConfig)) return;
    const ended = now();
    const serverAt = Number(body?.serverNow || body?.now || 0);
    if (serverAt > 0) clock = { offsetMs: serverAt - ((started + ended) / 2), rttMs: ended - started, measuredAt: ended };
  } catch { return; }
  finally { if (controller) ownerConfig.controllers.delete(controller); }
}

function closeActiveIncident(at, ownerConfig = config) {
  if (!isCurrent(ownerConfig) || !activeIncident) return;
  const incident = activeIncident;
  incident.endedAt = at;
  const envelope = envelopeFor(incident, 'closed', ownerConfig);
  if (!isCurrent(ownerConfig)) return;
  activeIncident = null;
  if (!envelope) return;
  void persist(envelope, ownerConfig);
  void sendEnvelope(envelope);
}

function classify(snapshot, tickDeltaMs) {
  const lifecycle = snapshot.lifecycle || {};
  const paint = snapshot.paint || {};
  const shared = { ...snapshot, now: now(), workerTickDeltaMs: tickDeltaMs };
  return ClientHealthCore.classifyWatchdogTick({
    ...shared,
    lastMainHeartbeatAt: snapshot.at,
    visibility: lifecycle.visibility,
    lifecycle: lifecycle.state,
  }) || ClientHealthCore.classifyPaintLiveness({
    ...shared,
    visible: lifecycle.visibility === 'visible',
    lifecycleActive: paint.lifecycleActive === true && lifecycle.state === 'active',
    lastPaintProgressAt: Number(paint.lastPresentedAtMs || paint.visibleSinceMs || snapshot.at || 0),
  });
}

function mergeHeartbeatSnapshot(snapshot) {
  if (!snapshot) return null;
  const previousPerformance = latest?.performance || {};
  const incomingPerformance = snapshot.performance || {};
  const performance = { ...previousPerformance, ...incomingPerformance };
  for (const field of PERFORMANCE_EVIDENCE_FIELDS) {
    if (Object.hasOwn(incomingPerformance, field)) {
      performance[field] = Array.isArray(incomingPerformance[field]) ? incomingPerformance[field].slice() : [];
    } else if (Array.isArray(previousPerformance[field])) {
      performance[field] = previousPerformance[field].slice();
    }
  }
  return { ...snapshot, performance };
}

function tick() {
  const ownerConfig = config;
  if (!isCurrent(ownerConfig)) return;
  const tickAt = performance.now();
  const tickDeltaMs = Math.max(0, tickAt - lastTickAt);
  lastTickAt = tickAt;
  if (!latest) return;
  const result = classify(latest, tickDeltaMs);
  if (!isCurrent(ownerConfig)) return;
  if (!result) {
    if (activeIncident?.kind !== 'interaction_stall' && now() - Number(latest.at || 0) < 2000) {
      closeActiveIncident(now(), ownerConfig);
    }
    return;
  }
  if (!activeIncident || activeIncident.kind !== result.kind) {
    closeActiveIncident(now(), ownerConfig);
    if (!isCurrent(ownerConfig)) return;
    activeIncident = {
      id: incidentId(ownerConfig),
      ...result,
      startedAt: Number(latest.at) > 0 ? Number(latest.at) : now(),
      endedAt: 0,
    };
    const envelope = envelopeFor(activeIncident, 'detected', ownerConfig);
    if (!isCurrent(ownerConfig) || !envelope) return;
    void persist(envelope, ownerConfig);
    void sendEnvelope(envelope);
    if (isCurrent(ownerConfig)) postMessage({ type: 'incident-reported', ...envelope });
  }
  void flushRetry(ownerConfig);
}

function init(message) {
  const previous = config;
  config = null;
  retireConfig(previous);
  resetRunState();
  const databaseName = String(message.databaseName || '');
  if (!SCOPED_DATABASE_NAME.test(databaseName)) return;
  const csrf = String(message.requestHeaders?.['X-CTM-CSRF'] || '');
  const requestHeaders = message.ownerMode === true && csrf.length > 0 && csrf.length <= 512
    ? { 'X-CTM-CSRF': csrf } : {};
  const next = {
    active: true,
    databaseName,
    tabId: String(message.tabId || ''),
    runId: String(message.runId || ''),
    reportUrl: String(message.reportUrl || ''),
    pingUrl: String(message.pingUrl || ''),
    ownerMode: message.ownerMode === true,
    requestHeaders,
    ownerAuthBlocked: false,
    controllers: new Set(),
    transactions: new Set(),
    databases: new Set(),
    openRequests: new Set(),
    retries: [],
  };
  config = next;
  retries = next.retries;
  void persist({ incidentId: `run-${next.runId}`, recordType: 'run', tabId: next.tabId, runId: next.runId, openedAt: now(), closedAt: 0 }, next);
  void measureClock(next);
}

self.onmessage = event => {
  const message = event.data || {};
  if (message.type === 'init') { init(message); return; }
  const ownerConfig = config;
  if (!isCurrent(ownerConfig)) return;
  if (message.type === 'owner-auth-blocked') {
    ownerConfig.ownerAuthBlocked = true;
    ownerConfig.retries.length = 0;
    return;
  }
  if (message.type === 'heartbeat') {
    latest = mergeHeartbeatSnapshot(message.snapshot);
  } else if (message.type === 'clean-close') {
    closeActiveIncident(now(), ownerConfig);
    if (!isCurrent(ownerConfig)) return;
    void persist({ incidentId: `run-${ownerConfig.runId}`, recordType: 'run', tabId: ownerConfig.tabId, runId: ownerConfig.runId, openedAt: 0, closedAt: now() }, ownerConfig);
  } else if (message.type === 'probe-now') {
    void measureClock(ownerConfig);
  } else if (message.type === 'interaction') {
    const interaction = { ...(message.interaction || {}), visibility: message.visibility || message.interaction?.visibility };
    if (!latest) return;
    const performance = latest.performance = { ...(latest.performance || {}) };
    const events = Array.isArray(performance.events) ? performance.events.slice() : [];
    ClientHealthCore.boundedPush(events, {
      at: Number(interaction.at || 0),
      type: String(interaction.type || ''),
      duration: Number(interaction.duration || 0),
      interactionId: Number(interaction.interactionId || 0),
    }, 30);
    performance.events = events;
    if (!isCurrent(ownerConfig)) return;
    const result = ClientHealthCore.classifyInteractionTiming?.(interaction);
    if (!result || !isCurrent(ownerConfig)) return;
    if (result.action === 'recover') {
      if (activeIncident?.kind === result.kind) closeActiveIncident(now(), ownerConfig);
      return;
    }
    if (result.action !== 'open' || activeIncident?.kind === result.kind) return;
    closeActiveIncident(now(), ownerConfig);
    if (!isCurrent(ownerConfig)) return;
    activeIncident = {
      id: incidentId(ownerConfig),
      kind: result.kind,
      confidence: result.confidence,
      startedAt: Math.max(0, Number(result.at || now()) - Number(result.durationMs || 0)),
      endedAt: 0,
      mainGapMs: result.durationMs || 0,
      workerTickDeltaMs: 0,
    };
    const envelope = envelopeFor(activeIncident, 'detected', ownerConfig);
    if (!isCurrent(ownerConfig) || !envelope) return;
    void persist(envelope, ownerConfig);
    void sendEnvelope(envelope);
    if (isCurrent(ownerConfig)) postMessage({ type: 'incident-reported', ...envelope });
  } else if (message.type === 'lifecycle-transition') {
    const marker = message.marker;
    if (marker?.eventId && isCurrent(ownerConfig)) {
      void persist({ ...marker, incidentId: `lifecycle-${marker.eventId}`, recordType: 'lifecycle' }, ownerConfig);
    }
  }
};

setInterval(tick, TICK_MS);
setInterval(() => { const ownerConfig = config; if (isCurrent(ownerConfig)) void measureClock(ownerConfig); }, CLOCK_PROBE_MS);
