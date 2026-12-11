'use strict';

// The owner-hint route set and the ONE owner resolver.
//
// A box-owned session that is CLOSED has left the box's live catalog, so `getMirrorSessionMachine`
// answers null and the hub used to run its LOCAL image handler (404 `session_image_not_found`). One rule
// makes the answering host stamp its own minted instance id on every session-scoped image URL; a second
// closes the set of routes allowed to read that `?machine=` hint to the two image READS; further rules
// turn the hint into an owner only through the machine registry, never into a dial.
//
// Everything here is PURE: no port, no db, no clock, no global fetch — the HTTP half of the work
// package (the four refusals end to end, and the byte identity of concurrent streams) lives in
// tests-integration/remote-session-forward.test/init/01.js, which needs real sockets.
//
// Fixtures are invented: `sess-1`, `box-a`, `box-b`, a made-up 64-hex content hash.

const test = require('node:test');
const assert = require('node:assert/strict');

const forward = require('../lib/remote-session-forward');

const SID = 'sess-1';
const OWNER_ID = 'box-a';
const OWNER_NAME = 'Box A';
const OTHER_ID = 'box-b';
const LOCAL_ID = 'box-local';
const NAME = 'a'.repeat(64) + '.webp';
const IMAGE_PATH = `/api/sessions/${SID}/images/${NAME}`;

const hintReq = (method, path) => ({ method, url: path });
const asUrl = (pathAndQuery) => new URL(pathAndQuery, 'http://hub.invalid');

/** A catalog that misses for SID (the CLOSED session) and resolves a registry row per named id. */
function catalogFor(rows) {
  return {
    getMirrorSessionMachine: () => null,
    machineRowForMirror: (mirror) => rows[String(mirror && mirror.machineInstanceId)] || null,
  };
}

const ROW_A = { instanceId: OWNER_ID, displayName: OWNER_NAME, url: 'http://box-a.invalid', health: 'reachable', enabled: true };
const ROW_B = { instanceId: OTHER_ID, displayName: 'Box B', url: 'http://box-b.invalid', health: 'reachable', enabled: true };

// ---------------------------------------------------------------------------------------------
// The closed route set, pinned
// ---------------------------------------------------------------------------------------------

test('OWNER_HINT_ROUTES is exactly the two image reads, frozen, and a subset of FORWARDED_SESSION_ROUTES', () => {
  assert.equal(forward.FORWARDED_SESSION_ROUTES.length, 29, 'this change adds no forwarded route (28 + low-connectivity queue-send)');
  assert.equal(forward.OWNER_HINT_ROUTES.length, 2, 'the hint set is the two image reads and nothing else');
  assert.equal(Object.isFrozen(forward.OWNER_HINT_ROUTES), true);
  assert.deepEqual(forward.OWNER_HINT_ROUTES.map(([method]) => method), ['GET', 'HEAD']);
  assert.deepEqual(
    forward.OWNER_HINT_ROUTES.map(([, pattern]) => pattern.source),
    ['^\\/api\\/sessions\\/[^/]+\\/images\\/[^/]+$', '^\\/api\\/sessions\\/[^/]+\\/images\\/[^/]+$'],
  );

  // Subset by construction: every hint row IS a forwarded row with the same method and the same regex
  // SOURCE — a re-spelling of either side (e.g. widening the hint to `/image-drafts`) fails here.
  for (const [method, pattern] of forward.OWNER_HINT_ROUTES) {
    assert.ok(
      forward.FORWARDED_SESSION_ROUTES.some(([m, p]) => m === method && p.source === pattern.source),
      `${method} ${pattern} must be a FORWARDED_SESSION_ROUTES member`,
    );
  }

  // …and the pin is not vacuous: the image-draft family is forwarded but is NOT a hint route.
  assert.equal(
    forward.OWNER_HINT_ROUTES.some(([, pattern]) => pattern.test(`/api/sessions/${SID}/image-drafts`)),
    false,
  );
});

test('isOwnerHintRoute matches only the two image reads, by exact method', () => {
  assert.equal(forward.isOwnerHintRoute('GET', IMAGE_PATH), true);
  assert.equal(forward.isOwnerHintRoute('HEAD', IMAGE_PATH), true);
  assert.equal(forward.isOwnerHintRoute('get', IMAGE_PATH), true, 'the method is normalised upper-case');
  assert.equal(forward.isOwnerHintRoute('POST', IMAGE_PATH), false);
  assert.equal(forward.isOwnerHintRoute('DELETE', IMAGE_PATH), false);
  // A name is ONE path segment: a nested path is a different route.
  assert.equal(forward.isOwnerHintRoute('GET', `/api/sessions/${SID}/images/a/b`), false);
  // The other forwarded session routes never read the hint.
  assert.equal(forward.isOwnerHintRoute('GET', `/api/session/${SID}/scrollback`), false);
  assert.equal(forward.isOwnerHintRoute('GET', `/api/sessions/${SID}/image-drafts`), false);
  assert.equal(forward.isOwnerHintRoute('GET', `/api/sessions/${SID}/images`), false);
  assert.equal(forward.isOwnerHintRoute('GET', ''), false);
  assert.equal(forward.isOwnerHintRoute('', IMAGE_PATH), false);
  assert.equal(forward.isOwnerHintRoute(null, null), false);
});

// ---------------------------------------------------------------------------------------------
// The catalog still wins
// ---------------------------------------------------------------------------------------------

test('a catalog hit wins over the hint and is reported as source catalog', () => {
  const deps = {
    localInstanceId: LOCAL_ID,
    catalog: {
      getMirrorSessionMachine: (sessionId) => (sessionId === SID ? { machineInstanceId: OTHER_ID, machineName: 'Box B' } : null),
      machineRowForMirror: (mirror) => (mirror && mirror.machineInstanceId === OTHER_ID ? ROW_B : null),
    },
  };
  const owner = forward.resolveSessionOwner(hintReq('GET', IMAGE_PATH), asUrl(`${IMAGE_PATH}?machine=${OWNER_ID}`), SID, deps);
  assert.equal(owner.machineInstanceId, OTHER_ID, 'a live catalog row beats a stale hint');
  assert.equal(owner.source, 'catalog');
  assert.equal(forward.isMirrorSessionRequest(hintReq('GET', IMAGE_PATH), asUrl(`${IMAGE_PATH}?machine=${OWNER_ID}`), SID, deps), true);
});

// ---------------------------------------------------------------------------------------------
// The CLOSED session: catalog miss + a registered hint IS the owner
// ---------------------------------------------------------------------------------------------

test('a catalog miss plus a registered hint resolves the owner through the registry', () => {
  const deps = { localInstanceId: LOCAL_ID, catalog: catalogFor({ [OWNER_ID]: ROW_A, [OTHER_ID]: ROW_B }) };
  const owner = forward.resolveSessionOwner(hintReq('GET', IMAGE_PATH), asUrl(`${IMAGE_PATH}?machine=${OWNER_ID}`), SID, deps);
  assert.deepEqual(owner, { machineInstanceId: OWNER_ID, machineName: OWNER_NAME, source: 'owner_hint' });
  // The hint names an ID, never a destination — no url/query/port ever reaches the caller.
  assert.deepEqual(Object.keys(owner).sort(), ['machineInstanceId', 'machineName', 'source']);
  // The dispatch predicate and the forwarder agree (both call the same resolver).
  assert.equal(forward.isMirrorSessionRequest(hintReq('GET', IMAGE_PATH), asUrl(`${IMAGE_PATH}?machine=${OWNER_ID}`), SID, deps), true);
  assert.equal(forward.isMirrorSessionRequest(hintReq('HEAD', IMAGE_PATH), asUrl(`${IMAGE_PATH}?machine=${OWNER_ID}`), SID, deps), true);
});

// ---------------------------------------------------------------------------------------------
// The refusals: unknown, own id, non-hint route
// ---------------------------------------------------------------------------------------------

test('an unregistered hint, an empty hint and this process own id all resolve to nothing', () => {
  const deps = { localInstanceId: LOCAL_ID, catalog: catalogFor({ [OWNER_ID]: ROW_A }) };
  const url = (q) => asUrl(`${IMAGE_PATH}${q}`);
  assert.equal(forward.resolveSessionOwner(hintReq('GET', IMAGE_PATH), url('?machine=box-unknown'), SID, deps), null);
  assert.equal(forward.resolveSessionOwner(hintReq('GET', IMAGE_PATH), url(''), SID, deps), null);
  assert.equal(forward.resolveSessionOwner(hintReq('GET', IMAGE_PATH), url('?machine='), SID, deps), null);
  assert.equal(forward.resolveSessionOwner(hintReq('GET', IMAGE_PATH), url(`?machine=${LOCAL_ID}`), SID, deps), null, 'a local id never dials');
  // The same id IS an owner for a process that is not it — the refusal is about THIS process.
  const remoteDeps = { localInstanceId: 'box-elsewhere', catalog: catalogFor({ [OWNER_ID]: ROW_A }) };
  assert.equal(forward.resolveSessionOwner(hintReq('GET', IMAGE_PATH), url(`?machine=${OWNER_ID}`), SID, remoteDeps).machineInstanceId, OWNER_ID);
  assert.equal(forward.isMirrorSessionRequest(hintReq('GET', IMAGE_PATH), url(`?machine=${LOCAL_ID}`), SID, deps), false);
});

test('the hint is read ONLY on the two image reads — a non-hint forwarded route ignores it', () => {
  const deps = { localInstanceId: LOCAL_ID, catalog: catalogFor({ [OWNER_ID]: ROW_A }) };
  const scrollback = `/api/session/${SID}/scrollback?machine=${OWNER_ID}`;
  assert.equal(forward.isForwardedSessionRoute('GET', `/api/session/${SID}/scrollback`), true, 'the route is forwarded…');
  assert.equal(forward.resolveSessionOwner(hintReq('GET', `/api/session/${SID}/scrollback`), asUrl(scrollback), SID, deps), null, '…but never reads the hint');
  assert.equal(forward.isMirrorSessionRequest(hintReq('GET', `/api/session/${SID}/scrollback`), asUrl(scrollback), SID, deps), false);
  // A hint on the image-collection route (the store/serve family) is not read either.
  const images = `/api/sessions/${SID}/images?machine=${OWNER_ID}`;
  assert.equal(forward.resolveSessionOwner(hintReq('POST', `/api/sessions/${SID}/images`), asUrl(images), SID, deps), null);
});

test('a catalog that cannot answer the registry question resolves nothing, and never throws', () => {
  const bare = { localInstanceId: LOCAL_ID, catalog: { getMirrorSessionMachine: () => null } };
  assert.equal(forward.resolveSessionOwner(hintReq('GET', IMAGE_PATH), asUrl(`${IMAGE_PATH}?machine=${OWNER_ID}`), SID, bare), null);
  // No injected local id: the identity accessor is read lazily and a not-yet-minted identity is '' —
  // never a throw, and never a hostname-derived default.
  assert.doesNotThrow(() => forward.resolveSessionOwner(
    hintReq('GET', IMAGE_PATH),
    asUrl(`${IMAGE_PATH}?machine=${OWNER_ID}`),
    SID,
    { catalog: catalogFor({ [OWNER_ID]: ROW_A }) },
  ));
});
