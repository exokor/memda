'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const T0 = 1_700_000_000_000;
const SENTINEL_TOKEN = 'test-sentinel-token-123';
const fsp = require('node:fs/promises');



function createFakeDb(seed = []) {
  const rows = new Map();
  for (const row of seed) rows.set(row.instanceId, { ...row });
  return {
    rows,
    listMachineRows: () => [...rows.values()].map((row) => ({ ...row })),
    upsertMachineRow(row) {
      const previous = rows.get(row.instanceId) || { health: 'unknown', healthDetail: '', lastSeenAt: 0 };
      rows.set(row.instanceId, {
        instanceId: row.instanceId,
        displayName: row.displayName || '',
        url: row.url,
        memdaUrl: row.memdaUrl || '',
        enabled: Number(row.enabled ?? 1) ? 1 : 0,
        health: previous.health,
        healthDetail: previous.healthDetail,
        lastSeenAt: previous.lastSeenAt,
      });
      return 1;
    },
    recordMachineProbe(instanceId, patch) {
      const row = rows.get(instanceId);
      if (!row) return 0;
      rows.set(instanceId, {
        ...row,
        health: patch.health,
        healthDetail: patch.healthDetail || '',
        lastSeenAt: Number(patch.lastSeenAt ?? row.lastSeenAt) || 0,
      });
      return 1;
    },
    deleteMachineRow: (instanceId) => (rows.delete(instanceId) ? 1 : 0),
  };
}

function fakeRes() {
  return {
    status: 0,
    body: null,
    payload: null,
    writeHead(status) { this.status = status; return this; },
    end(payload) { this.payload = payload; this.body = payload ? JSON.parse(payload) : null; return this; },
  };
}

function fakeReq(method, body) {
  const req = new S.EventEmitter();
  req.method = method;
  req.headers = {};
  req.on('error', () => {});
  if (body !== undefined) {
    setImmediate(() => { req.emit('data', Buffer.from(body)); req.emit('end'); });
  } else {
    setImmediate(() => req.emit('end'));
  }
  return req;
}

/** Read a JSON request body the way server.js's readJsonRequestBody does. */
function readJsonRequestBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) { reject(new Error('payload_too_large')); req.resume(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (err) { reject(new Error('invalid_json')); }
    });
    req.on('error', reject);
  });
}

function sendJsonResponse(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function configure(db, overrides = {}) {
  S.machinesApi.configure({
    db,
    registry: S.registry,
    readJsonRequestBody,
    sendJsonResponse,
    dataDir: path.join(S.wpTmpDir, 'data'),
    hubHomeDir: path.join(S.wpTmpDir, 'hub-home'),
    hubEnv: {},
    now: () => T0,
    ...overrides,
  });
}

async function fetchWith(byHost) {
  return async (url) => {
    const { host } = new URL(url);
    if (!Object.prototype.hasOwnProperty.call(byHost, host)) throw new Error('ECONNREFUSED');
    return { ok: true, status: 200, json: async () => ({ manifest: { instanceId: byHost[host] } }) };
  };
}

async function call(method, pathname, body) {
  const url = new URL(`http://localhost${pathname}`);
  const res = fakeRes();
  const handled = await S.dispatchApi(fakeReq(method, body), res, url, {});
  return { handled, res };
}

// GET /api/machines gained ONE additive per-list `selfHub` block beside the unchanged
// rows + sweep verdict. Its role/data/traffic semantics are owned by
// tests-integration/machine-hub-observations.test.js (injected doubles); here only its additive
// top-level shape is pinned.
function assertSelfHubBlock(selfHub) {
  assert.deepEqual(Object.keys(selfHub).sort(), ['bulk', 'displayName', 'hub', 'instanceId', 'phoneOrigin', 'phoneOriginReadiness', 'population', 'responsibilities', 'switch', 'traffic', 'uplink']);
  assert.equal(typeof selfHub.instanceId, 'string');
  // The machine's own name for the promotion dialog title; '' when machine-self is unset.
  assert.equal(typeof selfHub.displayName, 'string');
  assert.ok(selfHub.hub && typeof selfHub.hub === 'object');
  assert.equal(typeof selfHub.population.configured, 'boolean');
  assert.deepEqual(Object.keys(selfHub.responsibilities).sort(), ['fleet-updates', 'memory-home']);
  assert.equal(selfHub.traffic.partial, true);
  assert.ok(selfHub.bulk === null || typeof selfHub.bulk === 'object');
  // `phoneOrigin` is ALWAYS present, like `uplink` — null is "no follow wired
  // yet", an object is a ticked follow. This harness boots none, so null is the honest reading.
  assert.ok(selfHub.phoneOrigin === null || typeof selfHub.phoneOrigin === 'object');
}

/** A box home + hub home pair, each with `.claude/skills/<name>` present. */
async function previewHomes(name) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'ctm-preview-'));
  const boxHome = path.join(root, 'box-home');
  const hubHome = path.join(root, 'hub-home');
  await fsp.mkdir(path.join(boxHome, '.claude', 'skills', name), { recursive: true });
  await fsp.mkdir(path.join(hubHome, '.claude', 'skills', name), { recursive: true });
  return { root, boxHome, hubHome };
}

/** The box's answer as `_fetchJson` sees it: the real export body, or a status-only refusal. */
function exportFetchStub(boxHome, name) {
  return async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname !== '/api/agent-skills/export') {
      return { ok: false, status: 404, json: async () => ({ code: 'not_found' }) };
    }
    try {
      const body = await S.skillTransfer.exportBoxSkill({
        homeDir: boxHome, env: {}, agent: parsed.searchParams.get('agent'), name: parsed.searchParams.get('name'),
      });
      return { ok: true, status: 200, json: async () => body };
    } catch (error) {
      if (error instanceof S.skillTransfer.AgentSkillError) return { ok: false, status: error.status, json: async () => ({ code: error.code }) };
      throw error; // RETHROW: a fixture fault must not read as a box refusal
    }
  };
}

/** The preview row every test dials. `apeer` is the id the env credential is minted against. */
function previewRow(instanceId = 'box-prev') {
  return createFakeDb([{
    instanceId, displayName: 'prev', url: 'http://127.0.0.1:3556', memdaUrl: '',
    enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: T0,
  }]);
}

/** Run `body` with the peer credential present, restoring whatever the suite had. */
async function withCredential(body) {
  const saved = process.env.CTM_SYNC_PEER_TOKEN;
  process.env.CTM_SYNC_PEER_TOKEN = SENTINEL_TOKEN;
  try {
    return await body();
  } finally {
    if (saved === undefined) delete process.env.CTM_SYNC_PEER_TOKEN;
    else process.env.CTM_SYNC_PEER_TOKEN = saved;
  }
}

// ---------------------------------------------------------------------------------------------
// "Remove from <box>".
//
//   BOX  POST /api/models/remove                       { routeIds } -> { ok, removed, missing }
//   HUB  POST /api/machines/:instanceId/models/remove  { routeIds } -> the box's status + body
//
// The hub never writes another machine's rows: it validates, dials the box ONCE with this
// hub's own credential for it, and relays the box's answer verbatim. What is pinned here is that
// route — the auth rows on both ends, the ordering of 404/409/400, the forward, the verbatim relay,
// the named 503 for a box that does not answer, and the cache invalidation the answer triggers.
// ---------------------------------------------------------------------------------------------

/** One machine row that the hub may dial. */
function modelsRow(instanceId = 'box-models') {
  return createFakeDb([{
    instanceId, displayName: 'models-box', url: 'http://127.0.0.1:3556', memdaUrl: '',
    enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: T0,
  }]);
}

/** The box's answer as `_fetchJson` sees it. `calls` records every dial the hub made. */
function boxAnswer({ status = 200, body = null, refuse = false } = {}) {
  const calls = [];
  const impl = async (url, options = {}) => {
    calls.push({ url: String(url), method: String((options && options.method) || 'GET'), headers: (options && options.headers) || {}, body: options && options.body });
    if (refuse) throw new Error('ECONNREFUSED');
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  impl.calls = calls;
  return impl;
}

/** The hub's own Memda: the provider LIST (key-stripped) and the loopback EXPORT leaf. */
function hubMemdaStub({ providers = [], exportRow = S.COPY_HUB_ROW, exportStatus = 200 } = {}) {
  const calls = [];
  return {
    calls,
    exports() { return calls.filter((call) => call.pathname.startsWith('/api/memda/internal/provider-export')); },
    requestJson: async (pathname, options = {}) => {
      calls.push({ pathname, method: String((options && options.method) || 'GET'), body: (options && options.body) || null });
      if (pathname.startsWith('/api/memda/internal/provider-export')) {
        return exportRow ? { status: exportStatus, json: { ok: true, row: exportRow } } : { status: 404, json: { error: 'Provider not found' } };
      }
      return { status: 200, json: { providers } };
    },
  };
}

/** The availability body a swept box answers with — the hub's only source for the box's routes. */
function boxAvailability(routes) {
  return {
    ok: true,
    instanceId: 'box-models',
    checkedAt: new Date(T0).toISOString(),
    routes,
    delegateDefaults: [],
    native: { claude: { signedIn: true }, codex: { signedIn: false } },
  };
}

function boxRoute(id, { type = 'openai', origin = 'https://gw.corp.test', reach = 'reachable', enabled = true, keyed = true } = {}) {
  return { id, type, enabled, keyed, origin, reach, status: reach === 'reachable' ? 200 : null, connectMs: 5, probedAt: new Date(T0).toISOString() };
}

/** Sweep one box so `machineRegistry.modelsFor(instanceId)` holds a real models block. */
async function sweepBox(db, instanceId, availability) {
  const saved = global.fetch;
  global.fetch = async (url) => {
    const { pathname } = new URL(url);
    if (pathname === '/api/models/availability') return { ok: true, status: 200, json: async () => availability };
    return { ok: true, status: 200, json: async () => ({ manifest: { instanceId } }) };
  };
  try {
    // Zero the stamp first, so a test may sweep the SAME box twice at one instant (the block's own
    // ORIGIN_TTL_MS gate would otherwise reuse the first read).
    S.registry.markMachineModelsStale(instanceId);
    await S.registry.probeMachinesOnce({ fetchImpl: global.fetch }, { db, now: () => T0 });
  } finally {
    if (saved === undefined) delete global.fetch; else global.fetch = saved;
  }
}
exports.createFakeDb = createFakeDb;
exports.fakeRes = fakeRes;
exports.fakeReq = fakeReq;
exports.readJsonRequestBody = readJsonRequestBody;
exports.sendJsonResponse = sendJsonResponse;
exports.configure = configure;
exports.fetchWith = fetchWith;
exports.call = call;
exports.assertSelfHubBlock = assertSelfHubBlock;
exports.previewHomes = previewHomes;
exports.exportFetchStub = exportFetchStub;
exports.previewRow = previewRow;
exports.withCredential = withCredential;
exports.modelsRow = modelsRow;
exports.boxAnswer = boxAnswer;
exports.hubMemdaStub = hubMemdaStub;
exports.boxAvailability = boxAvailability;
exports.boxRoute = boxRoute;
exports.sweepBox = sweepBox;
