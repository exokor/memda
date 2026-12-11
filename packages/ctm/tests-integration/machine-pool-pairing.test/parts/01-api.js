'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const Database = require('better-sqlite3');
const CODE_SHAPE = /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/;
const LEGACY_STUB_ID = 'legacy-env-box-1';
const POP_RUNTIME_SELF = 'pop-box-self';
const POP_RUNTIME_POOL = 'poppoolintegration1';
const POP_RUNTIME_T = 1_700_000_000_000;



function api(host, method, pathname, body, extraHeaders = null) {
  const target = typeof host === 'string' ? S.hosts[host].server : host;
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  const headers = { ...(extraHeaders || {}) };
  if (payload !== null) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = payload.length;
  }
  return new Promise((resolve, reject) => {
    const req = http.request(`${target.url}${pathname}`, {
      method,
      agent: false,
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        S.seenBodies.push(text);
        let json = null;
        try { json = JSON.parse(text); } catch { json = null; } // expected: a non-JSON body is asserted on as text
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('error', reject);
    req.end(payload === null ? undefined : payload);
  });
}

async function readInstanceId(host) {
  const res = await api(host, 'GET', '/api/instance/manifest');
  assert.equal(res.status, 200, `GET /api/instance/manifest on ${host}: ${res.status} ${res.text.slice(0, 300)}`);
  const id = String((res.json && (res.json.instanceId || (res.json.manifest && res.json.manifest.instanceId))) || '');
  assert.ok(id, `the manifest names the box's minted instance id: ${res.text.slice(0, 300)}`);
  return id;
}

/**
 * One request whose body is sent VERBATIM — the legacy-refusal cases need a body the JSON
 * reader would reject, so "refused BEFORE the body is parsed" is actually exercised rather than
 * described. `api()` above JSON-stringifies, which can only ever produce a parseable body.
 */
function rawApi(host, method, pathname, rawBody) {
  const target = typeof host === 'string' ? S.hosts[host].server : host;
  const payload = rawBody === undefined || rawBody === null ? null : Buffer.from(String(rawBody));
  const headers = {};
  if (payload !== null) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = payload.length;
  }
  return new Promise((resolve, reject) => {
    const req = http.request(`${target.url}${pathname}`, { method, agent: false, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        S.seenBodies.push(text);
        let json = null;
        try { json = JSON.parse(text); } catch { json = null; }
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('error', reject);
    req.end(payload === null ? undefined : payload);
  });
}

/** The box's own act: show a code. Records it so the scan can grep for it later. */
async function mintOffer(host) {
  const res = await api(host, 'POST', '/api/machine-pairing/offers', {});
  if (res.status === 201 && res.json && CODE_SHAPE.test(String(res.json.code || ''))) S.mintedCodes.push(res.json.code);
  return res;
}

/** The member side: redeem a code at the box, over the box's own URL. */
function pairFrom(host, { code, url }) {
  return api(host, 'POST', '/api/machines/pair', { code, url });
}

/**
 * The OWNER-PINNED population assignment, written through the real owner
 * route — coordinatorIds[0] is the primary, an optional [1] is the standby, and the bound is fixed at
 * two regardless of fleet size. The poolId is this box's OWN pool, read from the pool file the pairing
 * flow just wrote, so the write is never a claim about a pool the box does not hold.
 */
function configurePopulation(host, { coordinatorIds, revision = 1 }) {
  return api(host, 'PUT', '/api/population-assignment', {
    expectedRevision: 0,
    assignment: {
      poolId: S.poolIdOf(readPool(host).token),
      authorityId: 'fixture-fleet-1',
      revision,
      coordinatorIds,
    },
  });
}

/**
 * The pairing table, read-only, while the server is up. `fn` gets the better-sqlite3 handle.
 * The pairing ops are DB-OWNER mutations, so the child has already committed them by the time the
 * HTTP response lands — a readonly connection sees the same rows the handler acted on.
 */
function withPairingDb(host, fn) {
  const db = new Database(path.join(S.hosts[host].dir, 'core.db'), { readonly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

/**
 * The PRE-AUTH identity probe, optionally under the "holds no credential of this box" posture.
 * `remote` sends `x-ctm-test-remote: 1`, which CTM_AUTH_TRUST_TEST_REMOTE_HEADER=1 turns into a
 * NON-loopback request for that one call (lib/auth-context.js `shouldForceRemoteForTest`).
 */
function identity(host, { remote = false } = {}) {
  return api(host, 'GET', '/api/machine-pairing/identity', undefined, remote ? { 'x-ctm-test-remote': '1' } : null);
}

/** A pre-auth join POST, exactly as a joining member sends it. One `machine_pair` token per call. */
function join(host, body) {
  return api(host, 'POST', '/api/machine-pairing/join', body);
}

/**
 * This case needs a machine that is a registry ROW on A but never a pool member. No real CTM in this fixture
 * can play that role once A holds a secret: every box A can reach either IS a member or refuses A's
 * pool bearer on the manifest probe (`_syncCredentialPresented` — a bearer on an /api/sync/* path
 * disables the loopback shortcut, so a box that cannot verify the secret answers 401, which is the
 * "pool bearer is for members only" rule working as designed). This stub answers the probe
 * anonymously and is exactly the legacy env-token box: reachable, registered, and not in the pool.
 * It records what A dials, which is what makes the second half of that assertion possible.
 */
async function startLegacyStub() {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: String(req.url || '') });
    const manifest = String(req.url || '') === '/api/sync/manifest';
    const payload = manifest ? JSON.stringify({ instanceId: LEGACY_STUB_ID, displayName: 'legacy-stub' }) : '{}';
    res.writeHead(manifest ? 200 : 404, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
    res.end(payload);
  });
  const lease = await S.pickPort();
  if (lease.server) await new Promise((resolve, reject) => lease.server.close((err) => (err ? reject(err) : resolve())));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(lease.port, '127.0.0.1', resolve);
  });
  return { server, seen, url: `http://127.0.0.1:${lease.port}` };
}

function poolFile(host) {
  return path.join(S.hosts[host].dir, 'machine-pool.json');
}

function readPool(host) {
  return JSON.parse(fs.readFileSync(poolFile(host), 'utf8'));
}

function machineIds(rows) {
  return (Array.isArray(rows) ? rows : []).map((row) => String(row.instanceId || '')).sort();
}

async function listedMachines(host) {
  const res = await api(host, 'GET', '/api/machines');
  assert.equal(res.status, 200, `GET /api/machines on ${host}: ${res.status} ${res.text.slice(0, 300)}`);
  return res.json.machines;
}

/** The pool secret in every form it takes: the prefix and the four members' actual tokens. */
function tokenNeedles() {
  const out = [S.TOKEN_PREFIX];
  for (const host of S.HOSTS) {
    const file = poolFile(host);
    if (fs.existsSync(file)) out.push(JSON.parse(fs.readFileSync(file, 'utf8')).token);
  }
  return [...new Set(out.filter(Boolean))];
}

/** The pairing codes this run showed, in both the display and the normalized spelling. */
function codeNeedles() {
  const out = [];
  for (const code of S.mintedCodes) out.push(code, S.normalizeCode(code));
  return [...new Set(out.filter(Boolean))];
}

/** Everything that must not survive anywhere: the token, the pairing-string prefix, and the codes. */
function needles() {
  return [...tokenNeedles(), 'ctmpair1:', ...codeNeedles()];
}

const POOL_FILE = 'machine-pool.json';

/**
 * The pool file is written atomically: the secret lands in a same-dir temp file that is fsync'd and
 * then renamed onto `machine-pool.json` (lib/machine-pool.js `_defaultWriteAtomic`, name
 * `.<file>.<pid>.<uuid>.tmp`). Between those two steps the temp file legitimately holds the token,
 * and a scan that runs in that window reads it and reports a file that is about to BECOME the
 * sanctioned home — a pure race, not a leak. Skip the writer's own
 * temp files; a persistent non-temp copy (`.bak`, a stray `machine-pool.json.orig`) is still caught.
 */
function isPoolAtomicTemp(entryName) {
  if (!entryName.endsWith('.tmp')) return false;
  return entryName.startsWith(`.${POOL_FILE}.`) || entryName.startsWith(`${POOL_FILE}.`);
}

/**
 * Every byte of every file in a box's data dir, minus the one sanctioned home for the secret.
 * A file that vanished mid-scan (the child rotates its own -wal / write-lock files) cannot leak.
 */
function scanDataDir(name) {
  const offenders = [];
  const all = needles();
  for (const entry of fs.readdirSync(S.hosts[name].dir, { withFileTypes: true })) {
    if (!entry.isFile() || entry.name === POOL_FILE || isPoolAtomicTemp(entry.name)) continue;
    const full = path.join(S.hosts[name].dir, entry.name);
    let bytes = null;
    try {
      bytes = fs.readFileSync(full);
    } catch (error) {
      // expected: the child rotates its own `-wal` / write-lock files while this scan runs
      if (!error || error.code !== 'ENOENT') throw error;
      continue;
    }
    for (const needle of all) {
      if (needle && bytes.includes(needle)) offenders.push(`${name}/${entry.name} contains ${needle.slice(0, 24)}`);
    }
  }
  return offenders;
}

/** The production handler module over a DI runtime: a fake registry, a fake monotonic clock. */
function popRuntimeDeps() {
  const rows = new Map([
    ['pop-box-a', { instanceId: 'pop-box-a', enabled: 1, url: 'http://pop-box-a:3560' }],
    ['pop-box-b', { instanceId: 'pop-box-b', enabled: 1, url: 'http://pop-box-b:3560' }],
    ['pop-box-off', { instanceId: 'pop-box-off', enabled: 0, url: 'http://pop-box-off:3560' }],
  ]);
  const assignment = { poolId: POP_RUNTIME_POOL, authorityId: 'owner-pinned', revision: 1, coordinatorIds: [POP_RUNTIME_SELF, 'pop-box-a'] };
  const runtime = S.populationRuntimeModule.createPopulationRuntime({
    configuration: () => ({ configured: true, revision: 1, assignment, updatedAt: POP_RUNTIME_T }),
    selfInstanceId: () => POP_RUNTIME_SELF,
    poolId: () => POP_RUNTIME_POOL,
    role: () => ({ configured: true, enabled: true, state: 'ready', revision: 1 }),
    machineRow: (id) => rows.get(String(id)) || null,
    allowAmbient: () => true,
    now: () => POP_RUNTIME_T,
    wallNow: () => POP_RUNTIME_T,
    sendInterest: async () => ({ ok: false, code: 'population_transport_failed' }),
  });
  return { runtime, assignment, digest: runtime.snapshot().assignmentDigest };
}

/** The peer bearer's auth context: an authenticated pool member with a resolved instance id. */
function peerAuth(peerInstanceId, extra = {}) {
  return { authenticated: true, isLoopback: true, scopes: new Set(['sync', 'peer-control']), source: 'machine-pool', peerInstanceId, ...extra };
}

/** One in-process request through the REAL router, with an explicit auth context and raw body. */
async function popCall(method, pathname, auth, body) {
  const payload = body === undefined ? '' : (typeof body === 'string' ? body : JSON.stringify(body));
  const req = S.Readable.from([Buffer.from(payload)]);
  req.method = method;
  req.headers = { 'content-type': 'application/json' };
  req.ctmAuth = auth;
  const res = {
    status: 0,
    body: null,
    writeHead(status) { this.status = status; return this; },
    end(value) { this.body = value ? JSON.parse(value) : null; return this; },
  };
  const handled = await S.dispatchApi(req, res, new URL(`http://localhost${pathname}`), {});
  return { handled, res };
}
exports.api = api;
exports.readInstanceId = readInstanceId;
exports.rawApi = rawApi;
exports.mintOffer = mintOffer;
exports.pairFrom = pairFrom;
exports.configurePopulation = configurePopulation;
exports.withPairingDb = withPairingDb;
exports.identity = identity;
exports.join = join;
exports.startLegacyStub = startLegacyStub;
exports.poolFile = poolFile;
exports.readPool = readPool;
exports.machineIds = machineIds;
exports.listedMachines = listedMachines;
exports.tokenNeedles = tokenNeedles;
exports.codeNeedles = codeNeedles;
exports.needles = needles;
exports.scanDataDir = scanDataDir;
exports.popRuntimeDeps = popRuntimeDeps;
exports.peerAuth = peerAuth;
exports.popCall = popCall;
