'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const SELF = 'self-0001';
const FIXED_URL = 'http://directory.example.test:3456';

 // RFC 6761 reserved hostnames, never a real private address

// ------------------------------------------------------------------------------------------------
// Fixtures: an in-memory machine-row table, a pool store, and a recording transport.
// ------------------------------------------------------------------------------------------------

function makeRows(initial = []) {
  const rows = initial.map((row) => ({ ...row, urls: [...(row.urls || [])] }));
  return {
    rows,
    listMachineRows: () => rows,
    upsertMachineRow: async (row) => {
      const found = rows.find((entry) => entry.instanceId === row.instanceId);
      const target = found || { instanceId: row.instanceId, displayName: row.displayName, url: row.url, urls: [...row.urls], health: 'unknown', lastSeenAt: 0, enabled: 1 };
      target.displayName = row.displayName;
      target.url = row.url;
      target.urls = [...row.urls];
      // The same "a write without it keeps the stored value" guard the real columns use — an
      // absent lanTls/peer/recordRev is never written back as null or erased.
      if (row.lanTls !== undefined) target.lanTls = row.lanTls;
      if (row.peer !== undefined) target.peer = row.peer;
      if (Number.isSafeInteger(row.recordRev) && row.recordRev > 0) target.recordRev = row.recordRev;
      if (!found) rows.push(target);
      return 1;
    },
    deleteMachineRow: async (instanceId) => {
      const index = rows.findIndex((entry) => entry.instanceId === instanceId);
      if (index < 0) return 0;
      rows.splice(index, 1);
      return 1;
    },
  };
}

function makePool({ members = [], token = 'ctmpool1_fixture.token', revision = 1 } = {}) {
  const state = { members: [...members], token, revision };
  return {
    state,
    hasPool: () => true,
    poolId: () => 'fixturepool',
    isMember: (id) => state.members.includes(String(id)),
    members: () => [...state.members],
    addMember: async (id) => { const wanted = String(id); if (wanted && !state.members.includes(wanted)) state.members.push(wanted); return [...state.members]; },
    removeMember: async (id) => { state.members = state.members.filter((member) => member !== String(id)); return [...state.members]; },
    rosterVersion: () => ({ revision: state.revision, updatedAt: 10, by: SELF }),
    setRosterVersion: async (next) => { state.revision = Number(next && next.revision) || state.revision; return { revision: state.revision, updatedAt: 10, by: SELF }; },
    bumpRoster: async (by) => { state.revision += 1; return { revision: state.revision, updatedAt: 10, by: String(by || '') }; },
    isCurrent: (bearer) => bearer === state.token,
    isNewer: (a, b) => Number(a && a.revision) > Number(b && b.revision),
    token: () => state.token,
  };
}

/**
 * A fetch Response as PRODUCTION sees one. lib/population-directory.js's `_readBoundedJson` reads
 * `res.body.getReader()` (the streaming ceiling) and falls back to `res.text()`; lib/api/
 * machine-directory-pairing.js's `_fetchJson` reads `res.json()`. A fixture that answered with ONLY
 * `{ json() }` therefore had NO body and NO `text()`: every correct bounded read threw and was
 * refused as `directory_response_invalid` — a fixture artefact, never a service verdict (the
 * production fetch is the global one, which always carries a real stream body).
 *
 * The JSON is encoded ONCE and served on every channel, so a case cannot pass one reader and fail
 * the other.
 */
function makeFakeResponse({ ok, status, json } = {}) {
  let pending = null;
  const parsed = () => {
    if (!pending) pending = Promise.resolve(typeof json === 'function' ? json() : (json === undefined ? null : json));
    return pending;
  };
  const text = async () => JSON.stringify((await parsed()) ?? null);
  const response = {
    ok: !!ok,
    status: Number(status) || 0,
    json: async () => parsed(),
    text,
    body: null,
  };
  if (typeof ReadableStream === 'function' && typeof TextEncoder === 'function') {
    response.body = new ReadableStream({
      start(controller) {
        text().then(
          (encoded) => { controller.enqueue(new TextEncoder().encode(encoded)); controller.close(); },
          (error) => controller.error(error),
        );
      },
    });
  }
  return response;
}

/** A recording fetch: never a socket, and every call is inspectable. */
function makeTransport({ respond = null } = {}) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    const body = options && options.body ? JSON.parse(options.body) : null;
    calls.push({ url, method: options.method, body, redirect: options.redirect, headers: options.headers });
    const answer = respond
      ? respond({ url, options, body, calls })
      : { ok: true, status: 200, json: async () => ({ ok: true, directoryState: { state: 'ok' } }) };
    return makeFakeResponse(answer);
  };
  return { calls, fetchImpl };
}

/** The assignment every configured case uses. */
function assignmentOf(coordinatorIds, revision = 1) {
  return { poolId: 'fixturepool', authorityId: 'fixture-authority', revision, coordinatorIds };
}

/** N fixed-width machine ids: a bounded payload's encoded size must not depend on N. */
function fixedIds(count) {
  return Array.from({ length: count }, (_, index) => `machine-${String(index).padStart(4, '0')}`);
}

function assertRefusal(fn, code) {
  assert.throws(fn, (error) => {
    assert.equal(error.code, code);
    assert.equal(error.status, S.directory.statusForCode(code));
    return true;
  });
}

// ------------------------------------------------------------------------------------------------
// The receiver's guards, in order.
// ------------------------------------------------------------------------------------------------

function configuredReceiver({ role = 'primary', members = [] } = {}) {
  const ids = fixedIds(6);
  const roots = role === 'standby' ? [ids[0], SELF] : [SELF];
  const table = [
    { instanceId: SELF, urls: [FIXED_URL], enabled: 1 },
    { instanceId: ids[0], urls: ['http://standby.example.test:3456'], enabled: 1 },
    { instanceId: 'source-0001', urls: ['http://source.example.test:3456'], enabled: 1 },
  ];
  S.directory.configure({
    configuration: () => ({ configured: true, revision: 1, assignment: assignmentOf(roots), updatedAt: 1 }),
    listRows: () => table,
    isPoolMember: (id) => members.includes(String(id)),
    selfInstanceId: () => SELF,
  });
  return { assignment: assignmentOf(roots), table };
}

// ------------------------------------------------------------------------------------------------
// At the ROUTE level: 304 before enumeration, and exactly one proxy from a non-root.
// ------------------------------------------------------------------------------------------------

function makeRouteRes() {
  const state = { status: 0, payload: null, headers: {}, ended: false };
  return {
    state,
    res: {
      writeHead: (status, headers) => { state.status = status; Object.assign(state.headers, headers || {}); },
      setHeader: (name, value) => { state.headers[name] = value; },
      end: (raw) => { state.ended = true; if (raw !== undefined) state.payload = JSON.parse(raw); },
    },
  };
}

// ------------------------------------------------------------------------------------------------
// review: the removal's constant one-id DELTA result is not thrown away. A delta that does not
// land still rotates the secret (never leave the OLD one valid on a member the owner just removed),
// and it is named in the answer instead of being reported as complete membership coherence.
// ------------------------------------------------------------------------------------------------

function removalFixture({ respond }) {
  const remaining = ['member-0001', 'member-0002'];
  const rows = makeRows([
    { instanceId: SELF, displayName: 'self', url: FIXED_URL, urls: [FIXED_URL], enabled: 1 },
    { instanceId: remaining[0], displayName: remaining[0], url: 'http://directory.example.test:3456', urls: ['http://directory.example.test:3456'], enabled: 1 },
    { instanceId: remaining[1], displayName: remaining[1], url: 'http://standby.example.test:3456', urls: ['http://standby.example.test:3456'], enabled: 1 },
    { instanceId: 'victim-001', displayName: 'victim', url: 'http://newbox.example.test:3456', urls: ['http://newbox.example.test:3456'], enabled: 1 },
  ]);
  const pool = makePool({ members: [SELF, ...remaining, 'victim-001'] });
  pool.rotate = async () => 'ctmpool1_rotated.token';
  const sent = [];
  const transport = makeTransport({ respond });
  S.pairingApi.configure({
    db: rows,
    pool,
    registry: { noteRegistryChanged() {} },
    sendJsonResponse: (res, status, payload) => { sent.push({ status, payload }); },
    fetchImpl: transport.fetchImpl,
    instanceId: () => SELF,
    rosterMembers: () => rows.rows.map((row) => ({ instanceId: row.instanceId, urls: row.urls })),
  });
  S.directory.configure({
    configuration: () => ({ configured: true, revision: 1, assignment: assignmentOf([SELF]), updatedAt: 1 }),
    listRows: () => rows.rows,
    isPoolMember: (id) => pool.isMember(id),
    selfInstanceId: () => SELF,
  });
  return { remaining, rows, pool, sent, transport };
}

// ------------------------------------------------------------------------------------------------
// review: lookupMember admits a row ONLY for the EXACT raw id that was asked for, in the closed
// member shape with bounded URLs — and never writes a cache, an upsert, or a second query.
// ------------------------------------------------------------------------------------------------

function leafLookupFixture({ respond }) {
  // The PINNED ROOT must be a truthful registered row here (`enabled: 1`, a real dial URL): a
  // non-root leaf dials the primary through `pinnedRootBase`, which only resolves a row this machine
  // actually holds. A fixture without that row answers `directory_unavailable` and never reaches the
  // primary read the case is about — the refusal would look like a pass for the wrong reason.
  const rows = makeRows([
    { instanceId: 'root-0001', displayName: 'primary', url: 'http://directory.example.test:3456', urls: ['http://directory.example.test:3456'], enabled: 1 },
    { instanceId: 'machine-0003', displayName: 'target', url: FIXED_URL, urls: [FIXED_URL], enabled: 1 },
  ]);
  const transport = makeTransport({ respond });
  S.directory.configure({
    configuration: () => ({ configured: true, revision: 1, assignment: assignmentOf(['root-0001', 'root-0002']), updatedAt: 1 }),
    listRows: () => rows.rows,
    isPoolMember: () => true,
    selfInstanceId: () => 'leaf-0001',
    fetchImpl: transport.fetchImpl,
  });
  return { rows, transport };
}

// ------------------------------------------------------------------------------------------------
// review: POST /api/pool/roster — `mode` is a CLOSED set. A present-but-unrecognized value is a
// 400 BEFORE any roster/version/row/pool mutation; an omitted mode keeps the legacy full replace.
// ------------------------------------------------------------------------------------------------

function rosterFakes({ members = ['box-a'], revision = 1, token = 'ctmpool1_fixture.token' } = {}) {
  const calls = { deletes: [], replaces: [], setRosterVersion: [], setMembers: [], notified: 0 };
  const state = { members: [...members], revision };
  const rows = new Map(members.map((id) => [id, { instanceId: id }]));
  return {
    calls,
    state,
    db: {
      listMachineRows: () => [...rows.values()],
      deleteMachineRow: async (id) => {
        calls.deletes.push(id);
        if (!rows.has(id)) return 0;
        rows.delete(id);
        return 1;
      },
      replaceRosterMachines: async (args) => {
        calls.replaces.push(args);
        return { upserted: args.members.length, deleted: 0 };
      },
    },
    pool: {
      hasPool: () => true,
      poolId: () => 'fixturepool',
      isMember: (id) => state.members.includes(String(id)),
      members: () => [...state.members],
      removeMember: async (id) => { state.members = state.members.filter((member) => member !== String(id)); return [...state.members]; },
      addMember: async (id) => { if (!state.members.includes(String(id))) state.members.push(String(id)); return [...state.members]; },
      setMembers: async (ids) => { calls.setMembers.push(ids); return ids; },
      setRosterVersion: async (next) => {
        calls.setRosterVersion.push(next);
        state.revision = Number(next && next.revision) || state.revision;
        return { revision: state.revision, updatedAt: 1, by: 'self' };
      },
      rosterVersion: () => ({ revision: state.revision, updatedAt: 1, by: 'self' }),
      isNewer: (a, b) => Number(a && a.revision) > Number(b && b.revision),
      isCurrent: (bearer) => bearer === token,
    },
    registry: { noteRegistryChanged: () => { calls.notified += 1; } },
  };
}

async function postRoster(body, fakes) {
  const sent = [];
  S.machinePoolApi.configure({
    db: fakes.db,
    pool: fakes.pool,
    registry: fakes.registry,
    readJsonRequestBody: async () => body,
    sendJsonResponse: (res, status, payload) => { sent.push({ status, payload }); },
  });
  await S.machinePoolApi.handleRosterPost({
    headers: { authorization: 'Bearer ctmpool1_fixture.token' },
    ctmAuth: { scopes: new Set(['peer-control']) },
  }, {});
  return sent[0];
}
exports.makeRows = makeRows;
exports.makePool = makePool;
exports.makeFakeResponse = makeFakeResponse;
exports.makeTransport = makeTransport;
exports.assignmentOf = assignmentOf;
exports.fixedIds = fixedIds;
exports.assertRefusal = assertRefusal;
exports.configuredReceiver = configuredReceiver;
exports.makeRouteRes = makeRouteRes;
exports.removalFixture = removalFixture;
exports.leafLookupFixture = leafLookupFixture;
exports.rosterFakes = rosterFakes;
exports.postRoster = postRoster;
