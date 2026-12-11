'use strict';

// tests/reach-links-known-peer.test.js
//
// The coordinator's `POST /api/reach/links` (`lib/api/reach.js` `handleLinksCreate`) accepted any
// self-asserted id — it checked only `grantorInstanceId === auth.peerInstanceId`, and that value is the
// caller's own `x-ctm-sync-peer` header under the pool bearer. Nothing checked that the id was not the
// env-derived PLACEHOLDER, so a wrong id was filed silently instead of refused.
//
// The coordinator refuses a pool link whose id is built from the `unknown-host` FALLBACK
// (`lib/instance-manifest.js` `resolveInstanceId`: 141-148 — `ctm-unknown-host-<port>`) with 409
// `reach_link_peer_unknown`, and creates nothing. The check is deliberately NARROW: a REAL member id
// is filed exactly as before, even one this hub holds no registry row for yet (the designed path-M
// join and the pool uplink both legitimately arrive before the row exists).
//
// The handler is driven through `configure({...})` with a real in-memory link store under `os.tmpdir()`
// (the stubbing pattern the other reach route tests use).
//
// @test-inputs: ../lib/api/reach.js ../lib/reach-links.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const reachApi = require('../lib/api/reach');
const { createLinkStore, getLinkStore, _resetLinkStoreForTests } = require('../lib/reach-links');
const { createGrantStore } = require('../lib/reach-grants');
const registryReach = require('../lib/machine-registry-reach')({
  // Reads the link store only; these two are the factory's loud-contract deps and are never
  // reached by `appendLinkOnlyMachines`.
  dialUrls: () => [],
  getJsonBox: async () => ({ ok: false, error: 'not_used' }),
});

const POOL_TOKEN = 'ctmpool1_knownpeer.d3AtdGVzdC1zZWNyZXQ';
const PLACEHOLDER = 'ctm-unknown-host-3456';

/** Configure the reach API against a fresh in-memory link store; capture responses + the store. */
function rig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-reach-known-peer-'));
  const store = createLinkStore({ dataDir: dir });
  const sent = [];
  reachApi.configure({
    linkStore: store,
    readJsonRequestBody: async (req) => req._body || {},
    sendJsonResponse: (res, status, payload) => { sent.push({ status, payload }); },
    warn: () => {},
  });
  return { dir, store, sent };
}

/** One `POST /api/reach/links` as the pool leg sends it: a pool principal + the named grantor. */
function createReq({ peer, body }) {
  return { method: 'POST', ctmAuth: { source: 'machine-pool', peerInstanceId: peer }, _body: body };
}

test('a pool announce under the env FALLBACK id is refused 409 and files nothing', async () => {
  const { dir, store, sent } = rig();
  try {
    await reachApi.handleLinksCreate(createReq({
      peer: 'ctm-unknown-host-3456',
      body: { grantorInstanceId: 'ctm-unknown-host-3456', grantorName: 'Placeholder', grantToken: POOL_TOKEN },
    }), {});
    assert.equal(sent.length, 1, 'exactly one response');
    assert.equal(sent[0].status, 409, 'the placeholder id is refused');
    assert.equal(sent[0].payload.ok, false);
    assert.equal(sent[0].payload.error, 'reach_link_peer_unknown');
    assert.deepEqual(store.list(), [], 'no link was created (the old code filed it silently)');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the fallback shape is matched on the port, not one hard-coded id', async () => {
  const { dir, store, sent } = rig();
  try {
    for (const id of ['ctm-unknown-host-3456', 'ctm-unknown-host-6600', 'ctm-unknown-host-1']) {
      await reachApi.handleLinksCreate(createReq({
        peer: id,
        body: { grantorInstanceId: id, grantorName: 'Placeholder', grantToken: POOL_TOKEN },
      }), {});
    }
    assert.deepEqual(sent.map((r) => r.status), [409, 409, 409], 'every `ctm-unknown-host-<port>` is refused');
    assert.deepEqual(store.list(), [], 'nothing filed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('any OTHER id is filed as before — even one with no registry row here', async () => {
  const { dir, store, sent } = rig();
  try {
    // A real member id this hub has never met (the designed path-M join / pool uplink arrive before
    // the row exists) must still be filed — the correction that keeps the reverse-reach flow working.
    await reachApi.handleLinksCreate(createReq({
      peer: 'member-a',
      body: { grantorInstanceId: 'member-a', grantorName: 'Member A', grantToken: POOL_TOKEN },
    }), {});
    assert.equal(sent.length, 1);
    assert.equal(sent[0].status, 200, `a real id is filed as today (got ${JSON.stringify(sent[0].payload)})`);
    assert.equal(sent[0].payload.ok, true);
    assert.ok(sent[0].payload.linkId, 'the created link id is returned');
    assert.ok(sent[0].payload.attachToken, 'the one-time attach token is returned');
    assert.deepEqual(store.list().map((row) => row.grantorInstanceId), ['member-a'], 'the row was filed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an id that merely CONTAINS the fallback text is not the fallback', async () => {
  const { dir, store, sent } = rig();
  try {
    // `ctm-unknown-host-x-3456` and `ctm-unknown-host-3456-x` are not the resolveInstanceId shape.
    for (const id of ['ctm-unknown-host-x-3456', 'ctm-unknown-host-3456-x', 'ctm-host-a-3456']) {
      await reachApi.handleLinksCreate(createReq({
        peer: id,
        body: { grantorInstanceId: id, grantorName: 'Box Alpha', grantToken: POOL_TOKEN },
      }), {});
    }
    assert.deepEqual(sent.map((r) => r.status), [200, 200, 200], 'only the exact fallback shape is refused');
    assert.equal(store.list().length, 3, 'all three real-ish ids filed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('two different real ids each keep their own link (no eviction)', async () => {
  const { dir, store, sent } = rig();
  try {
    await reachApi.handleLinksCreate(createReq({
      peer: 'member-a',
      body: { grantorInstanceId: 'member-a', grantorName: 'A', grantToken: POOL_TOKEN },
    }), {});
    await reachApi.handleLinksCreate(createReq({
      peer: 'member-b',
      body: { grantorInstanceId: 'member-b', grantorName: 'B', grantToken: POOL_TOKEN },
    }), {});
    assert.deepEqual(sent.map((r) => r.status), [200, 200]);
    const ids = store.list().map((row) => row.grantorInstanceId).sort();
    assert.deepEqual(ids, ['member-a', 'member-b'], 'both links stand — two real ids could not collide');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the pre-existing refusals are unchanged and come first', async () => {
  const { dir, store, sent } = rig();
  try {
    // No pool principal: the caller is not a peer at all.
    await reachApi.handleLinksCreate({ ctmAuth: null, _body: { grantorInstanceId: 'member-a' } }, {});
    assert.equal(sent[0].status, 403);
    assert.equal(sent[0].payload.error, 'reach_link_peer_required');

    // A mismatched grantor is refused BEFORE the fallback check, even for the placeholder id.
    await reachApi.handleLinksCreate(createReq({
      peer: 'member-a',
      body: { grantorInstanceId: 'ctm-unknown-host-3456', grantorName: 'X', grantToken: POOL_TOKEN },
    }), {});
    assert.equal(sent[1].status, 403);
    assert.equal(sent[1].payload.error, 'reach_link_peer_mismatch');

    // …and a missing grantor id is still the 400 it always was.
    await reachApi.handleLinksCreate(createReq({ peer: 'member-a', body: {} }), {});
    assert.equal(sent[2].status, 400);

    assert.deepEqual(store.list(), [], 'none of the three controls created a link');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// The read half and the boot sweep
// ---------------------------------------------------------------------------------------------
//
// The refusal stopped NEW placeholder links at the door; a link filed BEFORE that refusal (or by any build
// that predates it) was still materialised by `appendLinkOnlyMachines` as a duplicate "Placeholder Hub" row on
// every read. These two cases pin both halves: the read skips the placeholder grantor, and the
// boot sweep deletes what is already on disk (and revokes the grant filed beside it).

/**
 * Point the process link-store singleton at a throwaway dir, run `fn`, always restore.
 *
 * Hardening: the singleton has NO explicit dataDir — `getLinkStore()`
 * calls `createLinkStore()` bare — so its dir re-resolves at every write (`lib/reach-links.js` `_dir`:
 * explicit dataDir, else `CTM_DATA_DIR`, else `MEMDA_DATA_DIR`, else the fallback data home). A write
 * still queued when the env is restored below would therefore re-resolve onto the FALLBACK data home,
 * escaping the temp dir — the escape the refusal used to be the only thing standing against.
 *
 * Flushing the singleton HERE — inside the `try`, while `CTM_DATA_DIR` still names this temp dir —
 * settles every write this fixture queued before the env moves, so the fixture no longer depends on
 * the refusal (nor on the runner's `NODE_TEST_CONTEXT` stamp) for its hermeticity.
 */
async function withLinkStoreSingleton(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-reach-placeholder-'));
  const saved = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dir;
  _resetLinkStoreForTests();
  try {
    const store = getLinkStore();
    const result = await fn(store, dir);
    // The hardening: resolve+write every queued record while the dir is still `dir`.
    await store.flush();
    return result;
  } finally {
    _resetLinkStoreForTests();
    if (saved === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = saved;
    // The singleton store's own writes land in this dir; a retry turns a teardown race (ENOTEMPTY
    // on an rmSync that started between a queued write's mkstemp and its rename) into a short wait.
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
}

test('appendLinkOnlyMachines skips a link filed under the placeholder id', async () => {
  await withLinkStoreSingleton(async (store) => {
    store.create({ grantorInstanceId: PLACEHOLDER, grantorName: 'Placeholder Hub', grantToken: POOL_TOKEN });
    store.create({ grantorInstanceId: 'member-one', grantorName: 'Box Alpha', grantToken: POOL_TOKEN });

    const rows = registryReach.appendLinkOnlyMachines([{ instanceId: 'self-hub' }]);
    assert.deepEqual(rows.map((row) => row.instanceId), ['self-hub', 'member-one'],
      'the placeholder grantor is skipped; the kept link-only row is still appended');
  });
});

test('the boot sweep forgets placeholder links and revokes their grants, idempotently', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-reach-sweep-'));
  try {
    const links = createLinkStore({ dataDir: dir });
    const grants = createGrantStore({ dataDir: dir });
    links.create({ grantorInstanceId: PLACEHOLDER, grantorName: 'Placeholder Hub', grantToken: POOL_TOKEN });
    links.create({ grantorInstanceId: 'member-one', grantorName: 'Box Alpha', grantToken: POOL_TOKEN });
    const placeholderGrant = grants.mint({ peerInstanceId: PLACEHOLDER, scope: ['read'] });
    const keptGrant = grants.mint({ peerInstanceId: 'member-one', scope: ['read'] });

    const log = [];
    const options = { isPlaceholder: (id) => reachApi.FALLBACK_INSTANCE_ID_RE.test(String(id)), grants, log: (line) => log.push(line) };
    const first = links.forgetPlaceholderLinks(options);
    assert.deepEqual(first.forgotten, [PLACEHOLDER], 'the placeholder link was forgotten');
    assert.deepEqual(first.revoked, [placeholderGrant.grantId], 'its grant was revoked through revoke()');
    assert.equal(log.length, 1, 'one audit line for the sweep');

    assert.deepEqual(links.list().map((row) => row.grantorInstanceId), ['member-one'], 'the kept link stands');
    const byId = new Map(grants.list().map((g) => [g.grantId, g]));
    assert.ok(byId.get(placeholderGrant.grantId).revokedAt > 0, 'the placeholder grant carries revokedAt');
    assert.equal(byId.get(keptGrant.grantId).revokedAt, null, 'the real grant is untouched');

    const second = links.forgetPlaceholderLinks(options);
    assert.deepEqual(second, { forgotten: [], revoked: [] }, 'a second sweep is a no-op');
    assert.equal(log.length, 1, 'and logs nothing');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

test('a missing predicate or grant store is a no-op, never a throw', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-reach-sweep-noop-'));
  try {
    const links = createLinkStore({ dataDir: dir });
    links.create({ grantorInstanceId: PLACEHOLDER, grantorName: 'Placeholder Hub', grantToken: POOL_TOKEN });
    assert.deepEqual(links.forgetPlaceholderLinks({}), { forgotten: [], revoked: [] });
    assert.equal(links.list().length, 1, 'nothing was pruned without a predicate');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});
