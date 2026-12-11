'use strict';

// @test-inputs: ../lib/reach-offers.js ../lib/api/reach.js ../lib/reach-grants.js ../lib/reach-links.js ../lib/reach-dialer.js ../lib/auth-rules.js ../lib/reach-ingress.js ../lib/machine-pairing.js ../lib/api/machine-pairing.js ../lib/auth-rules/

// The ONE-TIME CODE, on two REAL
// CTM processes that share NOTHING — no pool, no bearer, no registry row on either side.
//
//   H  the outbound-only machine: it GRANTS, mints the grant, and dials B.
//   B  the reached machine: it MINTS the code, shows it to its owner, redeems it once, and carries the
//      link (its loopback egress port is the door back into H's API).
//
// This is the pool-free twin of tests-integration/reverse-reach-link.test.js, and the difference is
// the whole point: there `writePoolFile()` gave both machines the same ctmpool1_ token, which is what
// lets path M's handover ride the peer leg. Here no pool file exists at all, so the ONLY thing that
// can establish the relationship is the code the owner reads off B's screen, and neither
// machine's code can be redeemed by the other machine's flow while five wrong guesses burn
// every live code.
//
// Every wait is a `waitFor`; there is no sleep, and no port is ever 3456/3457
// (tests/helpers/server-fixture.js leases them).

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');
const { startServer } = require('../tests/helpers/server-fixture');
const { hostEnv, HUB_TAG, BOX_TAG } = require('../tests/helpers/remote-pair');
const { OFFER_TTL_MS } = require('../lib/reach-offers');
const { TOKEN_PREFIX } = require('../lib/machine-pool');

const HANG_GUARD_MS = hangGuardMsFor(__filename);
// A well-formed GRANT token — never minted by either process here. `/api/reach/join` only checks its
// shape, and H is the side that would hold the real one.
const JOIN_GRANT_TOKEN = `${'ctmreach1_'}wxyz234567ab.cmV2ZXJzZS1yZWFjaC10ZXN0LXNlY3JldA`;
// A code that is in the alphabet and is not any code either machine minted (the burn loop's guess).
const WRONG_CODE = 'VWXZ-VWXZ';

/** One HTTP request, one fresh connection (never a pooled socket under a test's feet). */
function request(url, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request(url, {
      method,
      agent: false,
      headers: {
        ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { json = null; } // expected: an empty/non-JSON body
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    req.end(payload || undefined);
  });
}

/** The refusal code a failed request reports (the wall puts the source in `auth_error`). */
function failureCode(res) {
  const body = res.json || {};
  return String(body.auth_error || body.error || body.code || '');
}

/** B's link file — the durable half, read straight off B's data dir (the grant token and the port). */
function readLinksFile(dataDir) {
  const file = path.join(dataDir, 'reach', 'links.json');
  if (!fs.existsSync(file)) return { v: 1, links: [] };
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

async function manifestInstanceId(server) {
  const res = await request(`${server.url}/api/instance/manifest`);
  assert.equal(res.status, 200, `GET /api/instance/manifest: ${res.status} ${res.text.slice(0, 200)}`);
  const id = String((res.json && (res.json.instanceId || (res.json.manifest && res.json.manifest.instanceId))) || '');
  assert.ok(id, 'a booted instance names its minted id');
  return id;
}

/** Path C step 1: B shows a code. Returns the offer response body. */
async function showCodeOn(server) {
  const offered = await request(`${server.url}/api/reach/offers`, { method: 'POST', body: {} });
  assert.equal(offered.status, 200, `POST /api/reach/offers: ${offered.status} ${offered.text.slice(0, 300)}`);
  assert.equal(offered.json.ok, true);
  return offered.json;
}

/** One POST /api/reach/join, the way H's own dialog-driven flow would send it. */
function joinWith(server, code, { grantorInstanceId, grantorName = 'Reach Hub' } = {}) {
  return request(`${server.url}/api/reach/join`, {
    method: 'POST',
    body: { code, grantorInstanceId, grantorName, grantToken: JOIN_GRANT_TOKEN },
  });
}

let tmpRoot = '';
let hubDir = '';
let boxDir = '';
let hub = null;
let box = null;
let hubId = '';
let boxId = '';
let grantId = '';

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-reverse-reach-code-'));
  hubDir = path.join(tmpRoot, 'hub');
  boxDir = path.join(tmpRoot, 'box');
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(boxDir, { recursive: true });

  // NO machine-pool.json in either dir: these two machines are not a pool, and path C must not need
  // one. B first only so H can be told B's address (nothing about identity is exchanged here).
  box = await startServer({ dataDir: boxDir, env: hostEnv(BOX_TAG), readyTimeoutMs: HANG_GUARD_MS });
  boxId = await manifestInstanceId(box);
  hub = await startServer({ dataDir: hubDir, env: hostEnv(HUB_TAG), readyTimeoutMs: HANG_GUARD_MS });
  hubId = await manifestInstanceId(hub);
  assert.notEqual(hubId, boxId, 'the two processes really are two instances');
  // Fixture: neither machine registered the other, so no peer leg and no registry row exists.
  const machines = await request(`${hub.url}/api/machines`);
  assert.deepEqual(((machines.json && machines.json.machines) || []).length, 0, 'H knows of no machine at all');
});

after(async () => {
  for (const server of [hub, box]) {
    try { if (server) await server.stop(); } catch { /* expected: already stopped */ }
  }
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------

test('B shows a code, H grants with {url, code}, H dials in, and H answers through B’s egress', async () => {
  // 1. B mints the one-time code. `url` is the address B would tell its owner to type into H — read
  //    from the same source the pairing dialog advertises (lib/api/machine-pool.js `selfUrls()`), so a
  //    machine that HAS a dialable address advertises it here and this loopback-only fixture has none.
  const offered = await showCodeOn(box);
  assert.match(String(offered.code), /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/, `XXXX-XXXX (got ${offered.code})`);
  assert.equal(offered.expiresAt, Number(offered.expiresAt), 'expiresAt is a number');
  const window = Number(offered.expiresAt) - Date.now();
  assert.ok(window > OFFER_TTL_MS - 60_000 && window <= OFFER_TTL_MS, `ten minutes from now (got ${window} ms)`);
  // The advertised address is `selfUrls()`'s (this machine's dialable IPv4s, then its canonical
  // origin) and in THIS harness it is truthfully EMPTY: tests/helpers/server-fixture binds
  // CTM_HOST=127.0.0.1, `boundListenerUrls()` drops every loopback listener (lib/api/machine-pool.js)
  // and no public origin is configured, so `selfUrls()` is [] — there is no address another machine
  // could dial. The route's contract is `url: urls[0] || ''` (lib/api/reach.js `handleOffers`), so the
  // field is present, a string, and exactly '' here. It must NOT be a fabricated LAN candidate for an
  // interface nothing is bound to: the honest answer to "what address do I type?" is the manual one,
  // and step 2 below does exactly that with this fixture's own loopback URL.
  assert.equal(typeof offered.url, 'string', 'the offer always carries a url field');
  assert.equal(offered.url, '', 'a loopback-only machine advertises no dialable address');

  // 2. H mints the grant with NO peerInstanceId: path C, where H learns who B is from B's reply.
  //
  // The dial target is the fixture's own loopback URL, typed by hand: there is no advertised address
  // to use because this is a SAME-HOST harness — both processes bind 127.0.0.1, which no other machine
  // can dial (the honest limitation tests-integration/machine-pool-pairing.test.js records). That is
  // precisely what path C's manual address field is for, and `box.url` is the address that works here.
  const minted = await request(`${hub.url}/api/reach/grants`, {
    method: 'POST',
    body: { url: box.url, code: offered.code, scope: 'read', expiry: 'never' },
  });
  assert.equal(minted.status, 200, `POST /api/reach/grants: ${minted.status} ${minted.text.slice(0, 400)}`);
  assert.equal(minted.json.ok, true);
  grantId = String(minted.json.grant.grantId);
  assert.ok(grantId, 'the public grant names its id');
  assert.equal(minted.json.grant.peerInstanceId, boxId, 'H learned the peer from B’s own join response');
  assert.deepEqual(minted.json.grant.urls, [box.url], 'and recorded the address it proved');
  assert.equal(minted.json.grant.attachToken, undefined, 'the mint response never carries the attach token');
  assert.equal(minted.text.includes('ctmreach1_'), false, 'the mint response never echoes the token');

  // 3. H dials B. No short deadline on the wait: the file's hang guard is the deadline.
  await waitFor(async () => {
    const listed = await request(`${hub.url}/api/reach/grants`);
    const row = (listed.json.dialer || []).find((entry) => entry.grantId === grantId);
    return row && row.state === 'connected' ? row : false;
  }, { label: 'H dialer state=connected (path C)' });

  // 4. B created exactly one link for H, and it is live.
  const live = await waitFor(async () => {
    const listed = await request(`${box.url}/api/reach/links`);
    const links = (listed.json && listed.json.links) || [];
    return links.length === 1 && links[0].live === true ? links[0] : false;
  }, { label: 'B link live (path C)' });
  assert.equal(live.grantorInstanceId, hubId, 'the link belongs to the machine that asked for it');

  // 5. The DURABLE half of the attach. `live` above is RAM-only and flips true the instant the session
  //    is in `liveAttach`; the egress port reaches disk through an ASYNCHRONOUS queued write
  //    (`_enqueueWrite()` in lib/reach-links.js), so reading links.json the moment `live` is true can
  //    still catch the earlier record the create() queued with `egressPort: null` — and then the hello
  //    below would dial the literal port `null`. Wait for the persisted row named by this link's id,
  //    and accept it only once it carries this link's real port: disk completion is not live status.
  const stored = await waitFor(() => {
    const row = readLinksFile(boxDir).links.find((link) => link.linkId === live.linkId);
    if (!row) return false;
    const port = Number(row.egressPort);
    return Number.isInteger(port) && port > 0 && port === live.egressPort ? row : false;
  }, { label: 'B persisted attach record with egress port (path C)' });
  assert.ok(String(stored.grantToken).startsWith('ctmreach1_'), 'B stored the grant token it must present');
  assert.equal(String(stored.attachHash).includes('ctmattach1_'), false, 'B stored only the attach hash');

  // 6. Through B's egress port, H's grant resolves H's own identity — the link really carries traffic.
  const hello = await request(`http://127.0.0.1:${stored.egressPort}/api/reach/hello`, {
    headers: { authorization: `Bearer ${stored.grantToken}` },
  });
  assert.equal(hello.status, 200, `GET /api/reach/hello over the link: ${hello.status} ${hello.text.slice(0, 300)}`);
  assert.equal(hello.json.ok, true);
  assert.equal(hello.json.instanceId, hubId, 'the probe answers H’s instance id');
});

test('a pool code cannot be spent as a reach code, and a reach code cannot be spent as a pool code', async () => {
  // (a) B mints a REAL machine-pairing offer, then H tries to spend it at /api/reach/join.
  const poolOffer = await request(`${box.url}/api/machine-pairing/offers`, { method: 'POST', body: {} });
  assert.equal(poolOffer.status, 201, `POST /api/machine-pairing/offers: ${poolOffer.status} ${poolOffer.text.slice(0, 300)}`);
  const poolCode = String(poolOffer.json.code || '');
  assert.match(poolCode, /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/, `a real pool code (got ${poolCode})`);
  const joined = await joinWith(box, poolCode, { grantorInstanceId: hubId, grantorName: 'Reach Hub' });
  assert.equal(joined.status, 403, `a pool code at /api/reach/join: ${joined.status} ${joined.text.slice(0, 300)}`);
  assert.equal(failureCode(joined), 'pairing_code_invalid', `a pool code at /api/reach/join: ${joined.text.slice(0, 300)}`);
  // ...and B still holds only the first test's link: a refused code creates nothing.
  assert.equal(readLinksFile(boxDir).links.length, 1, 'only the first test’s link exists on B');

  // (b) The other direction: a REACH code offered by B cannot be redeemed at H's pool join. H has no
  //     pool at all, so the redeem misses and the pool route answers its own pairing_code_invalid.
  const reachOffer = await showCodeOn(box);
  const poolJoin = await request(`${hub.url}/api/machine-pairing/join`, {
    method: 'POST',
    body: { code: reachOffer.code, token: `${TOKEN_PREFIX}wxyz234567ab.cmV2ZXJzZS1yZWFjaC10ZXN0LXNlY3JldA`, version: 1, members: [] },
  });
  assert.equal(poolJoin.status, 410, `a reach code at /api/machine-pairing/join: ${poolJoin.status} ${poolJoin.text.slice(0, 300)}`);
  assert.equal(failureCode(poolJoin), 'pairing_code_invalid', `a reach code at /api/machine-pairing/join: ${poolJoin.text.slice(0, 300)}`);
  // H's refusal never reached B: the code it offered is still live there (the burn test proves it by burning
  // whatever is live, and B still holds exactly one link).
  assert.equal(readLinksFile(boxDir).links.length, 1, 'B is untouched by H’s refusal');
});

test('five wrong codes burn every live reach code, and the real one then fails too', async () => {
  const offered = await showCodeOn(box);
  for (let i = 1; i <= 5; i += 1) {
    const joined = await joinWith(box, WRONG_CODE, { grantorInstanceId: hubId });
    assert.equal(joined.status, 403, `wrong code ${i} at /api/reach/join: ${joined.status} ${joined.text.slice(0, 300)}`);
    assert.equal(failureCode(joined), 'pairing_code_invalid', `wrong code ${i}: ${joined.text.slice(0, 300)}`);
  }
  const real = await joinWith(box, offered.code, { grantorInstanceId: hubId });
  assert.equal(real.status, 403, `the real code after the burn: ${real.status} ${real.text.slice(0, 300)}`);
  assert.equal(failureCode(real), 'pairing_code_invalid', `the real code after the burn: ${real.text.slice(0, 300)}`);
  assert.equal(readLinksFile(boxDir).links.length, 1, 'and no link was created by any of the six attempts');
});
