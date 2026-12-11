'use strict';

// The owner's Fix action for a PEER box, over TWO REAL CTM instances.
//
// Topology (the pairing tests-integration/hub-bridge-two-instance.test.js uses, via
// tests/helpers/remote-pair.js):
//   hub A  the owner's own box. It holds a registry row for B whose URL has the OWNER-MACHINE-CHANNEL
//          FORWARD shape `http://box-b.localhost:<box port>`: lib/owner-machine-channel.js
//          `resolveOwnerMachineChannel` resolves it to kind `forward` — dial 127.0.0.1, send
//          `Host: box-b.localhost:<port>`, send NO credential (that channel is authorized by being
//          the target's own loopback). No pool membership and no pairing is needed.
//   box B  its own data dir, the same CTM_SYNC_PEER_TOKENS so it authorizes A's peer bearer, and so
//          its own plugin-parity runtime, boot reconcile and Fix handler.
//
// Nothing is stubbed and no handler is called directly: the Fix travels A's real HTTP gate, the real
// auth wall, the real router, lib/api/hub-role.js `forwardOwnerRoute`'s real manifest identity probe,
// a real socket to B, B's real auth wall and B's real Fix handler — which runs B's OWN runtime.
//
// POST A/api/pool/plugins/fix { machineId: B } -> 200 whose body is B's own summary
//          (`machineId === B`, `forwardedTo === B`, `summary.trigger === 'fix'`), and A's own runtime
//          did not produce it: the handler's two branches are exclusive and distinguishable — the
//          local branch stamps THIS machine's own id and never sets `forwardedTo` (asserted directly
//          in the control test below), so an answer naming B cannot have come from A's runtime.
// the SAME call made directly to B bearing A's peer credential but WITHOUT the owner-machine
//          channel admission (no Ed25519 signature, so the caller proves no owner identity) is refused
//          403 `peer_signature_required`. `CTM_PEER_PROVEN_IDENTITY` is pinned to '1' on both hosts —
//          the production default (lib/env-flags.js) — because with the flag OFF the auth wall admits
//          ANY peer-control caller on a `peerOwner` row (the documented mixed-version behaviour in
//          lib/auth-rules/parts/01-rule.js), which would make this refusal untestable.
//
// Scope note: the per-box `reconcile` cell of `GET /api/pool/plugins` is NOT
// observable here — with no pool expectation configured, lib/plugin-parity/drift.js short-circuits
// every box to `no_expectation` with `reconcile: null`, on both hosts, whatever the runtime did. The
// Fix response body is therefore the observable this file pins.
//
// Fixtures are synthetic only: host label `box-b`, never a real machine, plugin or repo.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { hangGuardMsFor } = require('../../../tools/wait-for');
const { startServer } = require('../tests/helpers/server-fixture');
const {
  HUB_TAG,
  BOX_TAG,
  PEER_TOKENS,
  hostEnv,
  api,
  readInstanceId,
} = require('../tests/helpers/remote-pair');
const { apiWithHeaders } = require('../tests/helpers/peer-proof-fixture');

const HANG_GUARD_MS = hangGuardMsFor(__filename);

// The hub's OWN peer bearer, straight out of the shared credential map: what a direct, non-owner-channel
// caller presents. The map is the product's (`tests/helpers/remote-pair.js`), never a new secret.
const HUB_PEER_TOKEN = Object.fromEntries(PEER_TOKENS.split(',').map((pair) => pair.split('=')))[HUB_TAG];
// The row's host label: the `*.localhost` forward the owner channel dials. Synthetic.
const BOX_HOST_LABEL = 'box-b';

let tmpRoot = '';
let hubDir = '';
let boxDir = '';
let hub = null;
let box = null;
let hubInstanceId = '';
let boxInstanceId = '';

/** One fixture host's env: the shared peer map plus the proven-identity flag pinned ON (the default). */
function parityEnv(tag) {
  return (port, url) => ({
    ...hostEnv(tag),
    CTM_CANONICAL_PUBLIC_ORIGIN: url,
    CTM_PEER_PROVEN_IDENTITY: '1',
  });
}

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-plugin-parity-peer-fix-'));
  hubDir = path.join(tmpRoot, 'hub');
  boxDir = path.join(tmpRoot, 'box');
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(boxDir, { recursive: true });

  box = await startServer({ dataDir: boxDir, env: parityEnv(BOX_TAG), readyTimeoutMs: HANG_GUARD_MS });
  hub = await startServer({ dataDir: hubDir, env: parityEnv(HUB_TAG), readyTimeoutMs: HANG_GUARD_MS });

  hubInstanceId = await readInstanceId(hub);
  boxInstanceId = await readInstanceId(box);
  assert.notEqual(hubInstanceId, boxInstanceId, 'the two hosts are distinct machines');

  // The REAL registration pin: the row's identity is the manifest the box itself serves. Its URL
  // is spelled as the owner-machine-channel FORWARD (`<name>.localhost:<port>`), so
  // lib/owner-machine-channel.js resolves the row to kind `forward` — the channel that carries no
  // credential and so needs neither pool membership nor a pairing.
  const registered = await api(hub, 'POST', '/api/machines', {
    url: `http://${BOX_HOST_LABEL}.localhost:${box.port}`,
    displayName: BOX_HOST_LABEL,
  });
  assert.equal(registered.status, 200, `POST /api/machines: ${registered.status} ${registered.text.slice(0, 400)}`);
  assert.equal(registered.body.machine.instanceId, boxInstanceId, 'the row is keyed by the box\'s own minted id');
  assert.equal(registered.body.machine.health, 'reachable', 'the manifest probe reached the box over the forward URL');
});

after(async () => {
  for (const server of [box, hub]) {
    if (!server) continue;
    try {
      await server.stop();
    } catch {
      // expected: teardown is best-effort; removing the temp dir below is the real cleanup
    }
  }
  box = null;
  hub = null;
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('the owner\'s Fix for a peer box runs on the PEER and answers with the peer\'s own summary', async () => {
  const res = await api(hub, 'POST', '/api/pool/plugins/fix', { machineId: boxInstanceId });
  assert.equal(res.status, 200, `POST /api/pool/plugins/fix: ${res.status} ${res.text.slice(0, 400)}`);
  assert.equal(res.body.ok, true, `the Fix succeeded: ${res.text.slice(0, 400)}`);
  // The forwarded branch is the ONLY one that stamps `forwardedTo` (lib/api/plugin-parity.js
  // `_forwardFix`); the local branch returns before it and answers with `machineId: self`.
  assert.equal(res.body.forwardedTo, boxInstanceId, 'the body names the box the Fix was forwarded to');
  assert.equal(res.body.machineId, boxInstanceId, 'the summary is the BOX\'s own, not this machine\'s');
  assert.notEqual(res.body.machineId, hubInstanceId, 'the hub did not run its own runtime for the peer id');
  const summary = res.body.summary;
  assert.ok(summary && typeof summary === 'object', `the box returned its own ReconcileSummary: ${res.text.slice(0, 400)}`);
  assert.equal(summary.trigger, 'fix', 'the box ran its OWN fix reconcile (not its boot pass)');
  assert.ok(summary.at !== undefined && summary.at !== null, `the summary is stamped: ${JSON.stringify(summary)}`);
});

test('control: a Fix for THIS box is answered locally — its own id, and no `forwardedTo`', async () => {
  // The two branches are distinguishable, which is what makes the test above evidence rather than a
  // coincidence: a self Fix (this box's own id) never travels the owner channel.
  const res = await api(hub, 'POST', '/api/pool/plugins/fix', { machineId: hubInstanceId });
  assert.equal(res.status, 200, `a self Fix: ${res.status} ${res.text.slice(0, 400)}`);
  assert.equal(res.body.machineId, hubInstanceId, 'the local branch stamps this machine\'s own id');
  assert.equal(res.body.forwardedTo, undefined, 'a local Fix is never reported as forwarded');
  assert.equal(res.body.summary.trigger, 'fix', 'the local runtime reconciled');
});

test('the same call bearing the hub\'s peer credential but no signature is refused 403', async () => {
  // The owner machine channel is authorized by BEING the target's own loopback (no credential at all)
  // or by a PROVEN owner machine's Ed25519 signature. A bare peer bearer is neither: it authenticates
  // as the peer it names (`sync-peer-token`, lib/auth-context.js), proves nothing, and a `peerOwner`
  // row refuses it before the handler — so no peer can drive another box's reconcile by relay.
  const res = await apiWithHeaders(box, 'POST', '/api/pool/plugins/fix', { machineId: boxInstanceId }, {
    Authorization: `Bearer ${HUB_PEER_TOKEN}`,
    'X-CTM-Sync-Peer': HUB_TAG,
  });
  assert.equal(res.status, 403, `the direct peer call is refused: ${res.status} ${res.text.slice(0, 400)}`);
  assert.equal(res.body.error, 'peer_signature_required',
    'an unsigned owner-channel row caller is told to sign, not silently admitted');
});

test('a machine id the hub does not know is 404, never a local reconcile for another box', async () => {
  const res = await api(hub, 'POST', '/api/pool/plugins/fix', { machineId: 'box-not-registered' });
  assert.equal(res.status, 404, `an unknown machine id: ${res.status} ${res.text.slice(0, 400)}`);
  assert.equal(res.body.code, 'unknown_machine');
});
