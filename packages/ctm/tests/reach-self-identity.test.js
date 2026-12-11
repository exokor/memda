'use strict';

// @test-inputs: ../lib/api/reach.js ../server/init/13.js ../lib/instance-manifest.js ../lib/machine-self.js

//   The reach identity's DISPLAY NAME must be the server's canonical manifest build — the same name
//   the machine pool, the hub bridge and /api/instance publish — never lib/api/reach.js's own bare
//   `buildInstanceManifest({ machineSelf })`. That bare build reads `process.env.HOSTNAME` directly,
//   and the raw env of a systemd/launchd box (the Box Alpha: CTM_INSTANCE_ID=ctm-gpu-box-1-3456,
//   no HOSTNAME) does not carry it, so the builder falls back to the literal "Local CTM" — every
//   peer was told this machine is called "Local CTM". server/init/13.js therefore injects
//   `selfIdentity`, keeping the reach instanceId EXACTLY as `_defaultSelfIdentity()` returns it
//   (Existing links pin on it) and replacing only the name.
//
// What each case asserts, and why it is the seam it is:
//   The injected identity is what a peer actually reads: the hello's `displayName`, the
//          path-C handover body's `grantorName` (captured off the injected fetch), and the join
//          reply's `peerName` (the name B hands back to H).
//   The composed identity's `instanceId` IS `_defaultSelfIdentity()`'s — proof the id was
//          not silently re-derived from the canonical manifest.
//   A canonical build that THROWS keeps the fallback name and never throws.
//   server/init/13.js really wires it: the reach `boot(` argument object is EXTRACTED from
//          the logical source and its `deps.selfIdentity` is CALLED with stubbed collaborators, so
//          a text-only edit (a comment mentioning selfIdentity) cannot pass this.
//
// Tier: unit. One node:test process, no port bound, no child process, no file written outside the
// temp dir. `HOSTNAME` is removed in `before()` and restored in `after()`.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { readLogicalSource, maskStringsAndComments } = require('./helpers/source-slice');
const { REPO_ROOT, projectDirs } = require('../../../tools/lib-repo-layout');

const reachApi = require('../lib/api/reach');
const { GRANT_PREFIX } = require('../lib/reach-grants');

const INJECTED = { instanceId: 'ctm-x-3456', displayName: 'gpu-box-1' };
const RETIRED_HOSTNAME = process.env.HOSTNAME;

before(() => {
  // The Box Alpha's raw env has no HOSTNAME. Removing it makes the bare `_defaultSelfIdentity()`
  // build fall back to "Local CTM", so only the injected identity can answer 'gpu-box-1'.
  delete process.env.HOSTNAME;
});

after(() => {
  if (RETIRED_HOSTNAME === undefined) delete process.env.HOSTNAME;
  else process.env.HOSTNAME = RETIRED_HOSTNAME;
  // Drop the injected deps (the module has no reset seam for `_deps`); every dep goes back to null
  // and therefore back to its own lazy default.
  reachApi.configure({});
});

/** A response recorder — `_send` is driven through the injected writer, never a real ServerResponse. */
function recorder() {
  return {
    res: {},
    sendJsonResponse(res, status, payload) {
      res.status = status;
      res.body = payload;
    },
  };
}

/** `configure()` for this file's cases: the injected reach identity plus the seams under test. */
function configureReach({ selfIdentity = () => INJECTED, ...rest } = {}) {
  const rec = recorder();
  reachApi.configure({ selfIdentity, sendJsonResponse: rec.sendJsonResponse, ...rest });
  return rec;
}

// ---------------------------------------------------------------------------------------------
// A peer reads the injected name
// ---------------------------------------------------------------------------------------------

test('handleHello answers the injected reach display name', async () => {
  const rec = configureReach();
  await reachApi.handleHello({ ctmAuth: null }, rec.res);
  assert.equal(rec.res.status, 200);
  assert.equal(rec.res.body.displayName, 'gpu-box-1');
  assert.equal(rec.res.body.instanceId, 'ctm-x-3456');
});

test('the path-C handover body carries the injected name as grantorName', async () => {
  const dialed = [];
  const rec = configureReach({
    readJsonRequestBody: async () => ({ url: 'http://192.0.2.10:3456', code: 'ABCD-EFGH', scope: 'read', expiry: 'never' }),
    fetchImpl: async (url, init) => {
      dialed.push({ url, body: JSON.parse(init.body) });
      return { status: 200, text: async () => JSON.stringify({ ok: true, linkId: 'l-1', attachToken: 'a-1' }) };
    },
    store: {
      mint: () => ({ grantId: 'g-1', token: 'tok-1' }),
      setPeer: () => {},
      setAttach: () => {},
      flush: async () => {},
      revoke: () => {},
      list: () => [],
    },
    // The success path kicks the dialer; a stub keeps this case off the real one.
    dialer: { kick: () => {} },
  });
  await reachApi.handleGrantsMint({}, rec.res);
  assert.equal(rec.res.status, 200);
  assert.equal(dialed.length, 1, 'the handover dialed B exactly once');
  assert.equal(dialed[0].url, 'http://192.0.2.10:3456/api/reach/join');
  assert.equal(dialed[0].body.grantorName, 'gpu-box-1');
  assert.equal(dialed[0].body.grantorInstanceId, 'ctm-x-3456');
});

test('the join reply hands the peer the injected name as peerName', async () => {
  const rec = configureReach({
    readJsonRequestBody: async () => ({ code: 'ABCD-EFGH', grantorInstanceId: 'ctm-h-3456', grantorName: 'hub', grantToken: `${GRANT_PREFIX}tok-h` }),
    reachOffers: { redeem: () => true },
    linkStore: { create: () => ({ linkId: 'l-1', attachToken: 'a-1' }), flush: async () => {} },
  });
  await reachApi.handleJoin({}, rec.res);
  assert.equal(rec.res.status, 200);
  assert.equal(rec.res.body.peerName, 'gpu-box-1');
  assert.equal(rec.res.body.peerInstanceId, 'ctm-x-3456');
});

// ---------------------------------------------------------------------------------------------
// The production wiring, read out of server/init/13.js
// ---------------------------------------------------------------------------------------------

const CTM_DIR = path.join(REPO_ROOT, projectDirs().ctm);
const BOOT_ENTRY = path.join('server', 'init', '13.js');
const BOOT_SOURCE = readLogicalSource(BOOT_ENTRY, { root: CTM_DIR });

/** The balanced slice starting at `openIndex` (comments/strings masked for the scan only). */
function sliceBalanced(source, masked, openIndex) {
  let depth = 0;
  for (let index = openIndex; index < masked.length; index += 1) {
    if (masked[index] === '{') depth += 1;
    else if (masked[index] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(openIndex, index + 1);
    }
  }
  throw new Error(`unbalanced object literal at ${openIndex}`);
}

/** The literal argument object of server/init/13.js's reach `boot(` call. */
function reachBootArgumentSource() {
  const masked = maskStringsAndComments(BOOT_SOURCE);
  // Never the variable's SPELLING: the identifier 13.js binds lib/api/reach to, read off its own
  // require line, then that identifier's `.boot(` call.
  const bindings = [...BOOT_SOURCE.matchAll(/(?:const|let|var)\s+(\w+)\s*=\s*require\(['"][^'"]*lib\/api\/reach['"]\)/g)]
    .map((match) => match[1]);
  assert.equal(bindings.length, 1, 'server/init/13.js requires lib/api/reach exactly once');
  const callIndex = masked.indexOf(`${bindings[0]}.boot(`);
  assert.ok(callIndex >= 0, `${bindings[0]}.boot( is the reach boot call`);
  const openParen = masked.indexOf('(', callIndex);
  const openBrace = masked.indexOf('{', openParen);
  assert.ok(openBrace > openParen, 'the reach boot call passes an options object');
  return sliceBalanced(BOOT_SOURCE, masked, openBrace);
}

/**
 * Evaluate the production boot argument with stubbed collaborators. `reachApi` is the REAL module
 * (so `_defaultSelfIdentity()` is the real fallback), `refreshSession` is the stub whose
 * `_buildInstanceManifest` stands in for the canonical build.
 */
function bootArgument({ buildInstanceManifest }) {
  const factory = new Function('reachApi', 'refreshSession', 'S', `"use strict"; return (${reachBootArgumentSource()});`);
  return factory(
    reachApi,
    { _buildInstanceManifest: buildInstanceManifest },
    { _listenerServers: [], _ctmStartTime: Date.now() - 60_000 },
  );
}

test('the reach boot passes deps.selfIdentity, whose instanceId IS the reach default', () => {
  const boots = [];
  // The boot call itself must not run its side effects: only the argument object is under test.
  const argument = bootArgument({
    buildInstanceManifest: () => { boots.push(1); return { executionHost: { displayName: 'gpu-box-1' } }; },
  });
  assert.equal(typeof argument.deps?.selfIdentity, 'function', 'boot({ deps: { selfIdentity } })');
  assert.equal(typeof argument.getHttpServer, 'function', 'the pre-existing getHttpServer dep is untouched');

  const fallback = reachApi._defaultSelfIdentity();
  const identity = argument.deps.selfIdentity();
  assert.equal(boots.length, 1, 'the canonical manifest build is the source of the name');
  assert.equal(identity.instanceId, fallback.instanceId, 'the reach instance id is unchanged');
  assert.notEqual(identity.instanceId, '', 'the pinned id is a real id, not an empty string');
  assert.equal(identity.displayName, 'gpu-box-1', 'the canonical display name wins');
});

test('a canonical build that throws keeps the fallback identity and never throws', () => {
  const argument = bootArgument({
    buildInstanceManifest: () => { throw new Error('canonical build unavailable'); },
  });
  const fallback = reachApi._defaultSelfIdentity();
  let identity = null;
  assert.doesNotThrow(() => { identity = argument.deps.selfIdentity(); });
  assert.deepEqual(identity, fallback);
});

test('a canonical build with no display name keeps the fallback name', () => {
  const argument = bootArgument({ buildInstanceManifest: () => ({}) });
  const fallback = reachApi._defaultSelfIdentity();
  assert.equal(argument.deps.selfIdentity().displayName, fallback.displayName);
});
