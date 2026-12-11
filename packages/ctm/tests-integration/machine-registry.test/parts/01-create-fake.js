'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
// The probe is a PEER DIAL, so its proof is lib/peer-sign.js's — the test holds
// the SAME primitives the production signer/verifier use rather than mirroring the wire format.
const peerSign = require('../../../lib/peer-sign');
const T0 = 1_700_000_000_000;

 // a fixed hub clock; never Date.now()

/** sha-256 of the empty body — every probe leg here is a bodyless GET. */
const EMPTY_BODY_DIGEST = 'sha-256=:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=:';

// --- fakes ---------------------------------------------------------------------------------

/** In-memory stand-in for db.js's machines owner functions (write path via dispatchOwnerMutation). */
function createFakeDb(seed = []) {
  const rows = new Map();
  for (const row of seed) rows.set(row.instanceId, { ...row });
  const calls = [];
  return {
    rows,
    calls,
    writeCalls: () => calls.filter((call) => call.action !== 'listMachineRows'),
    rosterCalls: () => calls.filter((call) => call.action === 'replaceRosterMachines'),
    listMachineRows() {
      return [...rows.values()].map((row) => ({ ...row }));
    },
    upsertMachineRow(row) {
      calls.push({ action: 'upsertMachineRow', row: { ...row } });
      const previous = rows.get(row.instanceId) || { health: 'unknown', healthDetail: '', lastSeenAt: 0, urls: [] };
      rows.set(row.instanceId, {
        instanceId: row.instanceId,
        displayName: row.displayName || '',
        url: row.url,
        // db.js's real upsertMachineRow does not touch urls_json (rewrites only the dial url),
        // so the roster list survives a re-point here too.
        urls: Array.isArray(previous.urls) ? [...previous.urls] : [],
        memdaUrl: row.memdaUrl || '',
        enabled: Number(row.enabled ?? 1) ? 1 : 0,
        health: previous.health,
        healthDetail: previous.healthDetail,
        lastSeenAt: previous.lastSeenAt,
        createdAt: '2026-01-01 00:00:00',
        updatedAt: '2026-01-01 00:00:00',
      });
      return 1;
    },
    recordMachineProbe(instanceId, patch) {
      calls.push({ action: 'recordMachineProbe', instanceId, patch: { ...patch } });
      const row = rows.get(instanceId);
      if (!row) return 0;
      rows.set(instanceId, {
        ...row,
        health: String(patch.health || row.health),
        healthDetail: String(patch.healthDetail || ''),
        lastSeenAt: Number(patch.lastSeenAt ?? row.lastSeenAt) || 0,
        // The attempt stamp is part of the row the walk reads back. Without it the row can
        // never carry the stamp of the probe that just wrote it, so `attemptMoved` is true on every
        // sweep and "a probe that learned nothing writes nothing" (01-probe-agent.js) cannot hold
        // — the same two fields the real machines table now stores.
        lastAttemptAt: Number(patch.attemptAt ?? row.lastAttemptAt) || 0,
        lastProbeCode: String(patch.probeCode ?? row.lastProbeCode ?? ''),
      });
      return 1;
    },
    deleteMachineRow(instanceId) {
      calls.push({ action: 'deleteMachineRow', instanceId });
      return rows.delete(instanceId) ? 1 : 0;
    },
    /** Receive side, mirroring db.js: upsert listed, delete unlisted PRIOR MEMBERS only, NEVER write self. */
    replaceRosterMachines({ members = [], selfInstanceId = '', removable = [] } = {}) {
      calls.push({ action: 'replaceRosterMachines', members: members.map((m) => ({ ...m })), selfInstanceId, removable: [...removable] });
      const listed = members.filter((m) => m.instanceId && m.instanceId !== selfInstanceId);
      for (const member of listed) {
        rows.set(member.instanceId, {
          instanceId: member.instanceId,
          displayName: '',
          url: member.url || (member.urls && member.urls[0]) || '',
          urls: Array.isArray(member.urls) ? [...member.urls] : [],
          memdaUrl: '',
          enabled: 1,
          health: 'unknown',
          healthDetail: '',
          lastSeenAt: 0,
        });
      }
      let deleted = 0;
      const keep = new Set(listed.map((m) => m.instanceId));
      for (const id of removable) {
        if (id === selfInstanceId || keep.has(id) || !rows.has(id)) continue;
        rows.delete(id);
        deleted += 1;
      }
      return { upserted: listed.length, deleted };
    },
  };
}

/**
 * Manifest fetch double. `byHost` maps `host:port` -> instance id ('' = reachable but with no
 * usable instance id, the degraded-payload case). A host that is absent throws, i.e. unreachable.
 */
function manifestFetch(byHost = {}) {
  const calls = [];
  const impl = async (url) => {
    calls.push(url);
    const { host } = new URL(url);
    if (!Object.prototype.hasOwnProperty.call(byHost, host)) throw new Error('ECONNREFUSED');
    return { ok: true, status: 200, json: async () => ({ manifest: { instanceId: byHost[host] } }) };
  };
  impl.calls = calls;
  return impl;
}

function machineRow(overrides = {}) {
  return {
    instanceId: 'box-1', displayName: 'box', url: 'http://box:3556', memdaUrl: '',
    enabled: 1, health: 'unknown', healthDetail: '', lastSeenAt: 0, ...overrides,
  };
}

// --- The box's coding-CLI sign-in truth ---------------------------------------

/**
 * Manifest + login-state + skill-inventory fetch double. `byHost` maps `host:port` -> manifest
 * instance id ('' = the reachable-but-degraded case). `loginByHost` maps `host:port` -> a login-state
 * BODY, an HTTP status NUMBER, or a function returning a raw response (the bad-JSON / throw cases).
 * `inventoryByHost` maps `host:port` -> a `/api/agent-skills/inventory` BODY, a status NUMBER,
 * or a raw-response function; a host with NO entry answers nothing at all, which is exactly what a
 * box running an older CTM does (404 / no route) — the hub must treat that as "no inventory
 * this time", never as "the box has no skills". Every URL asked for is recorded.
 */
function boxFetch(byHost = {}, loginByHost = {}, inventoryByHost = {}, modelsByHost = {}, agentsByHost = {}) {
  const calls = [];
  const impl = async (url) => {
    calls.push(url);
    const { host, pathname } = new URL(url);
    if (pathname === '/api/providers/login-state') {
      const spec = loginByHost[host];
      if (spec === undefined) throw new Error('ECONNREFUSED');
      if (typeof spec === 'number') return { ok: false, status: spec, json: async () => ({}) };
      if (typeof spec === 'function') return spec(url);
      return { ok: true, status: 200, json: async () => spec };
    }
    if (pathname === '/api/agent-skills/inventory') {
      const spec = inventoryByHost[host];
      if (spec === undefined) throw new Error('ECONNREFUSED');
      if (typeof spec === 'number') return { ok: false, status: spec, json: async () => ({}) };
      if (typeof spec === 'function') return spec(url);
      return { ok: true, status: 200, json: async () => spec };
    }
    // A host with no entry answers 404 — exactly what a box running an older CTM
    // does, which must read as `models: null`, never as "this box can reach nothing".
    if (pathname === '/api/models/availability') {
      const spec = modelsByHost[host];
      if (spec === undefined) return { ok: false, status: 404, json: async () => ({}) };
      if (typeof spec === 'number') return { ok: false, status: spec, json: async () => ({}) };
      if (typeof spec === 'function') return spec(url);
      return { ok: true, status: 200, json: async () => spec };
    }
    // A host with no entry answers 404 — a box running a CTM older than this route, which
    // must read as "no verdict this time" (KEEP), never as "the box has no DeepSeek Harness".
    if (pathname === '/api/models/available-agents') {
      const spec = agentsByHost[host];
      if (spec === undefined) return { ok: false, status: 404, json: async () => ({}) };
      if (typeof spec === 'number') return { ok: false, status: spec, json: async () => ({}) };
      if (typeof spec === 'function') return spec(url);
      return { ok: true, status: 200, json: async () => spec };
    }
    if (!Object.prototype.hasOwnProperty.call(byHost, host)) throw new Error('ECONNREFUSED');
    return { ok: true, status: 200, json: async () => ({ manifest: { instanceId: byHost[host] } }) };
  };
  impl.calls = calls;
  impl.loginCalls = () => calls.filter((url) => url.endsWith('/api/providers/login-state'));
  impl.inventoryCalls = () => calls.filter((url) => url.endsWith('/api/agent-skills/inventory'));
  impl.modelsCalls = () => calls.filter((url) => url.endsWith('/api/models/availability'));
  impl.agentsCalls = () => calls.filter((url) => url.endsWith('/api/models/available-agents'));
  return impl;
}

/** The box's own /api/models/available-agents body, in the shape lib/agent-cli-cache.js serves. */
function availableAgentsBody(dsh) {
  return { ok: true, agents: { claude: { available: true, path: '/usr/local/bin/claude' }, dsh: { available: dsh, path: dsh ? '/box/node_modules/@deepseek-ai/dsh/bin/dsh' : null } }, claude: true, dsh };
}

/** A box's `/api/agent-skills/inventory` body in the shape lib/agent-bundle/inventory.js serves. */
function inventoryBody({ platform = 'linux', skills = [], base = { treeHash: null, items: [] }, checkedAt = T0 } = {}) {
  return { platform, checkedAt, roots: [{ agent: 'claude', root: '/box/.claude/skills' }], skills, base };
}

/** One box-side skill row as the inventory reports it (unmanaged unless stated). */
function boxSkillRow(name, itemHash, { agent = 'claude', managed = null, mtimeMs = T0 } = {}) {
  return { agent, name, itemHash, managed, mtimeMs };
}

/** The box's own /api/providers/login-state body, in the shape lib/api/providers.js serves. */
function loginStateBody(claude, codex) {
  return { providers: { claude: { account: { signedIn: claude } }, codex: { account: { signedIn: codex } } } };
}

// ------------------------------------------------------------------------
//
// One faux-box fetch double for every leg the sweep now makes: the manifest (with its executionHost
// block), the coding-CLI login state, the box's own host sample and its pool roster. Every URL is
// recorded, so a test can assert the DIAL ORDER and the per-target credential as facts about the
// wire, not about the implementation.

function machineFetch({ manifests = {}, logins = {}, stats = {}, inventories = {}, models = {}, roster = null } = {}) {
  const calls = [];
  const reply = (body) => ({ ok: true, status: 200, json: async () => body });
  const impl = async (url) => {
    calls.push(url);
    const parsed = new URL(url);
    const spec = (byHost) => {
      if (!Object.prototype.hasOwnProperty.call(byHost, parsed.host)) throw new Error('ECONNREFUSED');
      return byHost[parsed.host];
    };
    if (parsed.pathname === '/api/providers/login-state') {
      const value = spec(logins);
      if (typeof value === 'number') return { ok: false, status: value, json: async () => ({}) };
      return reply(typeof value === 'function' ? value(url) : value);
    }
    // A host with no entry answers nothing (an older box / no such route), which must read as
    // "no inventory this time" rather than as an empty one.
    if (parsed.pathname === '/api/agent-skills/inventory') {
      const value = spec(inventories);
      if (typeof value === 'number') return { ok: false, status: value, json: async () => ({}) };
      return reply(typeof value === 'function' ? value(url) : value);
    }
    // A host with no entry answers 404 — the box predates the route — which must read as
    // `models: null` while every other leg of the sweep carries on unchanged.
    if (parsed.pathname === '/api/models/availability') {
      if (!Object.prototype.hasOwnProperty.call(models, parsed.host)) return { ok: false, status: 404, json: async () => ({}) };
      const value = models[parsed.host];
      if (typeof value === 'number') return { ok: false, status: value, json: async () => ({}) };
      return reply(typeof value === 'function' ? value(url) : value);
    }
    if (parsed.pathname === '/api/host/stats') {
      const value = spec(stats);
      return reply(typeof value === 'function' ? value(url) : value);
    }
    if (parsed.pathname === '/api/pool/roster') {
      if (!roster) throw new Error('ECONNREFUSED');
      return reply(typeof roster === 'function' ? roster(url) : roster);
    }
    const value = spec(manifests);
    return reply(typeof value === 'function' ? value(url) : value);
  };
  impl.calls = calls;
  impl.callsFor = (needle) => calls.filter((url) => url.includes(needle));
  return impl;
}

/** A manifest body in the shape lib/instance-manifest.js serves (executionHost = rev 2 fields). */
function manifestBody(instanceId, executionHost = null) {
  return { manifest: { instanceId, ...(executionHost ? { executionHost } : {}) } };
}

/** The route body: { ok, instanceId, latest: HostSample }. */
function hostStatsBody(sample) {
  return { ok: true, instanceId: 'ignored-by-the-hub', latest: sample };
}

/** Pool double: the real machine-pool comparator + setters, no filesystem. */
function createFakePool({ version = { revision: 1, updatedAt: 1, by: 'them' }, members = [] } = {}) {
  let current = { ...version };
  let currentMembers = [...members];
  return {
    hasPool: () => true,
    isMember: (id) => currentMembers.includes(id),
    token: () => 'ctmpool1_testpool.secret',
    rosterVersion: () => ({ ...current }),
    isNewer(a, b) {
      if (Number(a.revision) !== Number(b.revision)) return Number(a.revision) > Number(b.revision);
      if (Number(a.updatedAt) !== Number(b.updatedAt)) return Number(a.updatedAt) > Number(b.updatedAt);
      return String(a.by || '') > String(b.by || '');
    },
    setRosterVersion: async (next) => { current = { ...next }; return { ...current }; },
    setMembers: async (ids) => { currentMembers = [...ids]; return [...currentMembers]; },
    members: () => [...currentMembers],
    version: () => ({ ...current }),
  };
}

/** A pool-less store — the default for every sweep test that is not about the pool. */
function createNoPool() {
  return { hasPool: () => false };
}

// --- The `models` block -------------

/** A box's `/api/models/availability` body, in the shape lib/model-availability.js serves. */
function availabilityBody({
  routes = [],
  delegateDefaults = [],
  native = { claude: { signedIn: true }, codex: { signedIn: false } },
  checkedAt = new Date(T0).toISOString(),
} = {}) {
  return { ok: true, instanceId: 'ignored-by-the-hub', checkedAt, routes, delegateDefaults, native };
}

function routeRow(id, {
  type = 'deepseek', enabled = true, keyed = true, origin = 'https://api.deepseek.com', reach = 'reachable',
} = {}) {
  const answerable = reach === 'reachable';
  return {
    id,
    type,
    enabled,
    keyed,
    origin,
    reach,
    status: answerable ? 200 : null,
    connectMs: 5,
    probedAt: new Date(T0).toISOString(),
  };
}
/**
 * Assert ONE probe leg is a genuine PEER DIAL. lib/peer-transport.js `peerFetch`
 * runs every dial through lib/peer-sign.js `signPeerDialInit`, so a leg carrying a peer credential also
 * carries the three RFC 9421 headers — and the receiver proves them (lib/auth-context.js
 * `_provePeerCaller`). This asserts the credential + Accept ride the leg, the bodyless-GET digest, a
 * `signature-input` whose keyid is the credential's OWN identity (`X-CTM-Sync-Peer`, else
 * `X-CTM-Forwarded-By` — the derivation lib/peer-sign.js `signOutboundPeerHeaders` documents), and
 * that `verifyRequest` accepts the signature against this process's own member key (the identity that
 * signed it) — i.e. the proof is real, not a header shape.
 */
function assertSignedPeerDial(url, headers, credential) {
  const { 'content-digest': contentDigest, 'signature-input': signatureInput, signature,
    'Accept-Encoding': acceptEncoding, ...rest } = headers;
  assert.equal(acceptEncoding, 'gzip', `${url}: the probe dial asks for gzip (CTM_PEER_GZIP defaults on)`);
  assert.deepEqual(rest, { ...credential, Accept: 'application/json' }, `${url} carries its credential + Accept`);
  assert.equal(contentDigest, EMPTY_BODY_DIGEST, `${url}: the bodyless-GET content digest`);
  const keyid = String(credential['X-CTM-Sync-Peer'] || credential['X-CTM-Forwarded-By'] || '');
  assert.match(
    signatureInput,
    new RegExp(`^peer=\\("@method" "@path" "content-digest"\\);created=\\d+;nonce="[A-Za-z0-9_-]+";keyid="${keyid}";alg="ed25519"$`),
    `${url}: signature-input names the proven keyid and the covered components`,
  );
  assert.match(signature, /^peer=:[A-Za-z0-9+/]+={0,2}:$/, `${url}: signature is one base64 Ed25519 value`);
  const proof = peerSign.verifyRequest({ method: 'GET', path: new URL(url).pathname, headers, keyFor: () => peerSign.selfMemberKey() });
  assert.equal(proof.ok, true, `${url}: the dial's signature verifies against the signer's own key (${proof.code || ''})`);
  assert.equal(proof.keyid, keyid, `${url}: the verified keyid is the credential's own identity`);
}

exports.createFakeDb = createFakeDb;
exports.assertSignedPeerDial = assertSignedPeerDial;
exports.manifestFetch = manifestFetch;
exports.machineRow = machineRow;
exports.boxFetch = boxFetch;
exports.availableAgentsBody = availableAgentsBody;
exports.inventoryBody = inventoryBody;
exports.boxSkillRow = boxSkillRow;
exports.loginStateBody = loginStateBody;
exports.machineFetch = machineFetch;
exports.manifestBody = manifestBody;
exports.hostStatsBody = hostStatsBody;
exports.createFakePool = createFakePool;
exports.createNoPool = createNoPool;
exports.availabilityBody = availabilityBody;
exports.routeRow = routeRow;
