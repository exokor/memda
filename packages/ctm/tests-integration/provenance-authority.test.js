'use strict';

// END-TO-END proof, on TWO REAL CTM processes, that a prompt the owner typed on the hub and CTM
// relayed to a box session counts as the owner's OWN words — and that the SAME prompt is refused
// when the chain is missing or tampered.
//
// Topology: ONE hub H + ONE box B, both real `server.js` children through tests/helpers/
// server-fixture.js, driven over real HTTP/WS (tests/helpers/remote-pair.js). The phone's device
// token is issued on H's own data dir (lib/mobile-auth-store.js), the phone's `session.send_message`
// reaches H's ONE owner-routing choke point (lib/phone-owner-route.js), which mints + SIGNS the
// origin stamp and forwards the envelope to B's own `POST /api/remote/messages`. B runs it on its
// real session pipeline and records the `phone-forward` provenance row (lib/api/remote-sessions/
// parts/01-functions.js#_recordPhoneForwardProvenance) after a REAL lib/prompt-origin-sign.js
// `verifyOriginChain` against the PINNED `peer.memberKey` of H's registry row.
//
// What is asserted, in order:
//   * ACCEPT (the real hub drive) — the phone's message really reaches the box, which records the
//     ledger row and the `phone-forward` provenance row with the door facts (`claimed_actor = 'owner'`,
//     `claimed_source = 'owner_phone'`, `surface_kind = 'phone'`, `surface_machine_id` = the hub,
//     `hops_json = [hub]`, `attested_by` === the hub, `text_sha256` = sha256 of the delivered text),
//     `chain_verified = 1` / `verify_code = NULL`, and whose `submission_id` is the SAME id the ledger
//     row carries. The REAL owner-evidence read over the box's REAL data
//     (lib/owner-evidence-rows.js#collectOwnerEvidence) then marks that submission `ownerDevice: true`,
//     so the REAL `matchOwnerWordsRow` accepts the owner's words where it otherwise answers
//     `programmatic_match`.
//   * REFUSE (stripped) — the same words posted to the box with NO `body.originStamp` record no
//     provenance row at all, so the entry is not authority.
//   * REFUSE (tampered) — a stamp signed over the same public id H signs over, whose signature bytes
//     were flipped, records `chain_verified = 0` / `verify_code = 'bad_sig'`, so the entry is not
//     authority.
//   * REFUSE (untrusted) — a FULLY signed two-hop chain GHOST→H whose origin is a
//     PINNED but untrusted relay member records `chain_verified = 0` / `verify_code = 'untrusted'`: the
//     chain authenticates a machine, and only the trust boundary (trusted `always`, or one of this
//     hub's own boxes) makes a machine the owner. The box trusts H `always` (a fixture-written
//     `hub-bridge-trust.json`) and pins GHOST's key, so the refusal is the boundary, not the shape.
//   * CONTROL — with the consumer's switch off, the very row the real hub drive verified grants nothing.
//
// WHERE THE END-TO-END DRIVE STOPS today: nowhere on the chain. The REAL hub drive below reaches
// `chain_verified = 1` on the box, with no hand-signed frame anywhere in the ACCEPT arm — the phone's
// device token, the hub's own signing, the hub→box forward, the box's verify, the provenance row, the
// ledger row and the owner-words match are all the product's.
//   * Why it verifies: lib/phone-owner-route.js#_phoneOriginStamp signs `submissionId: envelope.id` —
//     the phone's PUBLIC wire id — and the box now verifies over that SAME public id, resolved from the
//     receipt row the coordinator wrote for the pinned envelope
//     (lib/api/remote-sessions/parts/01-functions.js#_recordPhoneForwardProvenance ->
//     lib/remote-command-queries.js#getRemoteCommandPublicIdentity). Before this change the box compared
//     the phone's public id against the coordinator's PINNED `remote-v2:<sha256>` receipt id
//     (lib/remote-command-coordinator.js's `dispatch({...message, id: receiptId})`), which answered
//     `binding` on every phone forward. lib/root-prompt-flow.js always bound the public id this way
//     (`submissionId: committed.metadata.commandId` to verify, `committed.metadata.receiptId` to
//     record), so both owner lanes now compare like with like.
//   * The REFUSE arms below post straight at the box's own ingress (no stamp at all; and a hub-key
//     signature whose bytes were flipped) because the hub cannot be made to emit a broken chain — the
//     ACCEPT arm is the one that must ride the real hub path, and it does.
//   * The box session is a real `/bin/cat` pty, so no provider transcript is ever ingested for it —
//     `conversation_text_items_v2` stays empty. The suite therefore writes the owner's transcript
//     rows into the box's REAL transcript tables as a fixture (the `user_prompt` + placement shape
//     lib/conversation-store-v2.js defines and lib/program/transcript-recent.js reads), and the
//     assertions run over those real tables through the real readers. Everything else — the ledger
//     row, the provenance row, the verify verdict, the authority predicate and the match — is the
//     product's own, produced by the box process itself.
//   * The box's pin for the hub (`machines.peer_json.memberKey`) is written by the fixture after the
//     box's own `POST /api/machines` registers H as a real row: in production that pin lands on the
//     ambient probe sweep (`lib/machine-registry/parts/01-probe-agent.js#probeMachinesOnce`), which a
//     pool-less fixture never runs. The value written is the key H really publishes in
//     `GET /api/instance/manifest` (`peer.memberKey`), and it is read back through the real registry
//     (`pinnedMemberKeyOf()`), so the trust root under test is the production one.
//   * The two machines share ONE env peer token (`CTM_SYNC_PEER_TOKEN` on the hub, the per-peer map
//     `CTM_SYNC_PEER_TOKENS` on the box), not the fixture's two-token map on both. This is a REAL
//     product constraint, not a convenience: lib/auth-context.js#resolveAuthContext resolves ANY
//     presented bearer through `resolveSyncPeerToken` BEFORE the device-token resolver, and with a
//     non-empty `CTM_SYNC_PEER_TOKENS` map and no `X-CTM-Sync-Peer` header that resolver answers
//     `sync-peer-id-required` (401) — so a machine holding a per-peer map can never authenticate a
//     phone's device token at all. The hub is therefore booted the way a REAL hub is (one legacy
//     shared secret, no map), which is also what a pool-bearing hub gets for free (no map, pool
//     branch). Both identity headers still ride: the hub dials as `ctm-hub`, the box as `ctm-box`.
//
// Machine names are the neutral placeholders the repo's privacy rule asks for (ctm-hub / ctm-box);
// every sentence and id below is made up.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const Database = require('better-sqlite3');

const { startServer } = require('../tests/helpers/server-fixture');
const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');
const tempDb = require('../tests/helpers/temp-db');
const mobileAuthStore = require('../lib/mobile-auth-store');
const peerIdentity = require('../lib/peer-identity');
const stampMod = require('../lib/prompt-origin-stamp');
const sign = require('../lib/prompt-origin-sign');
const remoteCommandStore = require('../lib/remote-command-store');
const { collectOwnerEvidence } = require('../lib/owner-evidence-rows');
const { matchOwnerWordsRow, normalizeQuoteText } = require('../lib/program/owner-words-match');
const { sourceTextSha256 } = require('@memda/shared/agent-memory-source');
const {
  HUB_TAG, BOX_TAG, configureRemotePair, hostEnv, api, readInstanceId, createOnBox, liveCreateFrame,
} = require('../tests/helpers/remote-pair');

const HANG_GUARD_MS = hangGuardMsFor(__filename);
const DB_WAIT_MS = 20_000;
// The box-owned session the hub's browser created ON the box (the hub then holds its mirror row).
const BOX_SID = 'a8d00000-1111-4222-8333-8d0000000001';
// The owner's three sentences: the one the real hub drives (ACCEPT), the one whose chain is
// stripped, and the tampered one. ACCEPT is the single authority drive — the chain completeness and
// the flag-off control are both asserted over that same real row.
const ACCEPT_TEXT = 'Restart the boxes when they go quiet, then keep going';
const STRIPPED_TEXT = 'Move the release to Friday and tell me when it ships';
const TAMPERED_TEXT = 'Draft the note and leave it in my drafts folder';
const UNTRUSTED_TEXT = 'Check the backups and tell me if anything failed';
const ACCEPT_ID = 'wp8b-phone-accept-1';
const STRIPPED_ID = 'wp8b-phone-stripped-1';
const TAMPERED_ID = 'wp8b-phone-tampered-1';
const UNTRUSTED_ID = 'wp8b-phone-untrusted-1';
// A machine the box has a PINNED key for but does NOT trust to speak for the
// owner — a relay member outside the trust boundary. Its origin signature makes the chain
// cryptographically perfect, so the ONLY thing that can refuse it is `trustedHop`.
const GHOST_INSTANCE = 'a8d00000-1111-4222-8333-8d00000000ff';

// The ONE env peer token both machines share (see the header): the hub presents it as its own
// identity (`CTM_SYNC_PEER_TOKEN`), the box accepts it for `ctm-hub` in its per-peer map.
const SHARED_PEER_TOKEN = 'wp8b-shared-peer-token-1';
const HUB_ENV = {
  ...hostEnv(HUB_TAG),
  CTM_SYNC_PEER_TOKENS: '',
  CTM_SYNC_PEER_TOKEN: SHARED_PEER_TOKEN,
  CTM_AUTH_TRUST_TEST_REMOTE_HEADER: '1',
};
const BOX_ENV = {
  ...hostEnv(BOX_TAG),
  CTM_SYNC_PEER_TOKENS: `${HUB_TAG}=${SHARED_PEER_TOKEN},${BOX_TAG}=${SHARED_PEER_TOKEN}`,
};

let tmpRoot = '';
let hubDir = '';
let boxDir = '';
let ghostDir = '';
let hub = null;
let box = null;
let hubInstanceId = '';
let boxInstanceId = '';
let hubMemberKey = '';
let ghostMemberKey = '';
let phoneToken = '';
let seededAtMs = 0;

// ── HTTP helpers ────────────────────────────────────────────────────────────────────────────────

/** One JSON round trip with explicit headers (the shared `api()` carries none, and the phone needs two). */
function request(server, method, pathname, { body, headers } = {}) {
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request(`${server.url}${pathname}`, {
      method,
      agent: false,
      headers: { ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}), ...(headers || {}) },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* expected: a non-JSON error body */ }
        resolve({ status: res.statusCode, body: json, text });
      });
    });
    req.on('error', (error) => reject(new Error(`${method} ${pathname} on ${server.url}: ${error.code || '?'}: ${error.message}`, { cause: error })));
    req.end(payload || undefined);
  });
}

// ── the box's real data files (read-only, both domain layouts) ──────────────────────────────────

/** The open, read-only handle of whichever domain file holds `table` in `dataDir` (or null). */
function openTable(dataDir, table) {
  for (const name of ['core.db', 'task-manager.db', 'telemetry.db']) {
    const file = path.join(dataDir, name);
    if (!fs.existsSync(file)) continue;
    let handle = null;
    try {
      handle = new Database(file, { readonly: true, fileMustExist: true, timeout: 5000 });
      if (handle.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(table)) return handle;
    } catch {
      // expected: this domain file is locked or mid-checkpoint — try the next one
    }
    try { if (handle) handle.close(); } catch { /* expected: already closed */ }
  }
  return null;
}

/** Read rows for an assertion, over the box's real files. */
function readRows(dataDir, table, sql, params = []) {
  const handle = openTable(dataDir, table);
  if (!handle) return [];
  try {
    return handle.prepare(sql).all(...params);
  } finally {
    try { handle.close(); } catch { /* expected: already closed */ }
  }
}

/**
 * The REAL owner-evidence read over the box's REAL data files, one handle per source (the production
 * shape: transcript/firehose base, and the core sibling for the ledger, the device table and the
 * provenance rows). Synchronous and read-only, like the read-pool worker's own call.
 */
function evidenceFor(dataDir, sessionId) {
  const transcriptDb = openTable(dataDir, 'conversation_text_items_v2');
  const coreDb = openTable(dataDir, 'ctm_remote_submissions');
  const provenanceDb = openTable(dataDir, 'ctm_prompt_provenance');
  try {
    return collectOwnerEvidence({
      transcriptDb, ledgerDb: coreDb, programDb: null, deviceDb: coreDb, provenanceDb,
    }, { sessionId, sinceMs: 0, nowMs: Date.now() });
  } finally {
    for (const handle of [transcriptDb, coreDb, provenanceDb]) {
      try { if (handle) handle.close(); } catch { /* expected: already closed */ }
    }
  }
}

function matchFor(dataDir, sessionId, text) {
  const evidence = evidenceFor(dataDir, sessionId);
  return {
    evidence,
    matched: matchOwnerWordsRow({
      transcriptRows: evidence.transcriptRows,
      programmaticSubmissions: evidence.programmaticSubmissions,
      quoteNorm: normalizeQuoteText(text),
    }),
  };
}

// ── the box's OWN private receipt id for a wire command id (see the STOP note) ──────────────────

/**
 * The peer namespace the box resolved for the hub's credential — read off the receipt rows the box
 * itself wrote. Every frame in this file rides the ONE hub-peer credential, so one row answers for
 * all of them (`UNIQUE (namespace_hash, command_id)` per lib/migrations/v47-remote-command-receipts.js).
 */
function peerNamespaceHash() {
  const rows = readRows(boxDir, 'ctm_remote_command_receipts',
    'SELECT namespace_hash FROM ctm_remote_command_receipts LIMIT 1');
  assert.equal(rows.length, 1, 'the box has recorded at least one hub-peer command receipt');
  return String(rows[0].namespace_hash);
}

/** The box's private receipt id for a wire command id, via the PRODUCTION derivation. */
function boxReceiptId(wireId) {
  return remoteCommandStore.remoteCommandReceiptId(peerNamespaceHash(), wireId);
}

/**
 * A forward frame a machine holding the hub's real member key could have produced, bound to exactly
 * what lib/phone-owner-route.js#_phoneOriginStamp binds (the session, the text hash, and the PUBLIC
 * wire id). `breakSignature` flips one character, so the signature no longer verifies against the
 * pinned key while the binding still matches — i.e. the refusal is the SIGNATURE, not the shape.
 */
function hubSignedStamp(wireId, text, { breakSignature = false } = {}) {
  const stamp = stampMod.mintPhoneForwardStamp({
    auth: { source: 'device-token', authenticated: true, isLoopback: false, deviceId: 'wp8b-device' },
    selfInstanceId: hubInstanceId,
  });
  assert.ok(stamp, 'the phone door mints a stamp');
  const signed = sign.signOriginStamp(stamp, {
    targetSessionId: BOX_SID, textSha256: sourceTextSha256(text), submissionId: wireId,
  }, { dataDir: hubDir });
  assert.equal(signed.sigs.length, 1, 'the hub signs');
  if (!breakSignature) return signed;
  return {
    ...signed,
    sigs: [{ ...signed.sigs[0], sig: (signed.sigs[0].sig[0] === 'A' ? 'B' : 'A') + signed.sigs[0].sig.slice(1) }],
  };
}

/**
 * A FULLY SIGNED two-hop chain a relay member OUTSIDE the trust boundary could produce: GHOST signs as
 * the origin surface, the hub countersigns as the forwarder. Every signature is real and GHOST's key is
 * PINNED on the box, so the chain is cryptographically perfect — the ONLY thing that can refuse it is
 * the box's trust boundary (`trustedHop`), which admits the hub but not GHOST.
 */
function ghostThenHubStamp(wireId, text) {
  const stamp = stampMod.mintPhoneForwardStamp({
    auth: { source: 'device-token', authenticated: true, isLoopback: false, deviceId: 'wp8b-ghost-device' },
    selfInstanceId: GHOST_INSTANCE,
  });
  assert.ok(stamp, 'the ghost door mints a stamp');
  const signed = sign.signOriginStamp(stamp, {
    targetSessionId: BOX_SID, textSha256: sourceTextSha256(text), submissionId: wireId,
  }, { dataDir: ghostDir });
  assert.equal(signed.sigs.length, 1, 'the ghost signs as the origin');
  const forwarded = sign.countersignOriginStamp(signed, { selfInstanceId: hubInstanceId }, { dataDir: hubDir });
  assert.equal(forwarded.sigs.length, 2, 'the hub countersigns as the forwarder');
  assert.deepEqual(forwarded.hops, [GHOST_INSTANCE, hubInstanceId], 'the origin is the ghost, the forwarder the hub');
  return forwarded;
}

/** One `session.send_message` frame posted straight at the box's own ingress as the hub peer. */function postToBox(wireId, text, { originStamp } = {}) {
  const body = { session_id: BOX_SID, text };
  if (originStamp !== undefined) body.originStamp = originStamp;
  return request(box, 'POST', '/api/remote/messages', {
    headers: { authorization: `Bearer ${SHARED_PEER_TOKEN}`, 'x-ctm-sync-peer': HUB_TAG },
    body: { message: { id: wireId, type: 'session.send_message', version: 1, created_at: new Date().toISOString(), body } },
  });
}

// ── fixture setup ───────────────────────────────────────────────────────────────────────────────

/** Issue one real paired phone device token into the hub's own data dir, before the hub boots. */
function issuePhoneToken(dataDir) {
  const dbModule = require('../db');
  const setupDb = tempDb.cloneDb(dataDir, { name: 'task-manager.db', dbModule });
  mobileAuthStore.ensureMobileAuthSchema(setupDb);
  const claim = mobileAuthStore.createDeviceClaim(setupDb, {
    label: 'Phone fixture', scopes: ['read', 'respond'], origin: 'https://phone.fixture.invalid',
  });
  const finished = mobileAuthStore.finishDeviceClaim(setupDb, {
    claimId: claim.id,
    secret: claim.secret,
    rpId: 'phone.fixture.invalid',
    origin: 'https://phone.fixture.invalid',
    credential: { id: 'credential-wp8b-phone', publicKey: Buffer.from('fixture-public-key') },
    userAgent: 'phone fixture',
  });
  dbModule.closeDb({ checkpointMode: 'NONE' });
  return finished.token;
}

/**
 * Write the box's pin for the hub: the SAME `machines.peer_json` block the ambient probe sweep
 * persists (`{memberKey, relayOrigins}`). The row itself is created by the box's real
 * `POST /api/machines`; this only fills the identity advertisement, which the sweep would.
 */
function writeHubPin(dataDir, instanceId, memberKey) {
  const handle = new Database(path.join(dataDir, 'core.db'), { timeout: 5000 });
  try {
    handle.prepare(`INSERT INTO machines (instance_id, display_name, url, enabled, health, last_seen_at, peer_json)
        VALUES (?, ?, ?, 1, 'reachable', ?, ?)
        ON CONFLICT(instance_id) DO UPDATE SET peer_json = excluded.peer_json, health = 'reachable'`)
      .run(instanceId, 'Hub fixture', `http://127.0.0.1:1`, Date.now(), JSON.stringify({ memberKey }));
  } finally {
    try { handle.close(); } catch { /* expected: already closed */ }
  }
}

/** The owner's own transcript rows on the box: the `user_prompt` + placement shape v2 defines. */
function seedTranscript(dataDir, sessionId, texts) {
  const file = path.join(dataDir, 'task-manager.db');
  const handle = new Database(file, { timeout: 5000 });
  try {
    texts.forEach((text, index) => {
      const stableKey = `wp8b-item-${index + 1}`;
      handle.prepare(`INSERT OR REPLACE INTO conversation_text_items_v2
          (stable_key, session_id, turn_id, kind, text, content_hash, provenance, provider, model,
           source_event_digest, provider_message_digest, created_at_ms)
          VALUES (?, ?, ?, 'user_prompt', ?, ?, 'human', 'claude', NULL, '', '', ?)`)
        .run(stableKey, sessionId, `turn-${index + 1}`, text, Buffer.alloc(32), seededAtMs);
      handle.prepare(`INSERT OR REPLACE INTO conversation_item_placement_v2
          (session_id, stable_key, position_key, visible) VALUES (?, ?, ?, 1)`)
        .run(sessionId, stableKey, `wp8b-pos-${index + 1}`);
    });
  } finally {
    try { handle.close(); } catch { /* expected: already closed */ }
  }
}

before(async () => {
  tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wp8b-authority-')));
  hubDir = path.join(tmpRoot, 'hub-data');
  boxDir = path.join(tmpRoot, 'box-data');
  ghostDir = path.join(tmpRoot, 'ghost-data');
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(boxDir, { recursive: true });
  fs.mkdirSync(ghostDir, { recursive: true });
  seededAtMs = Date.now() + 1000;

  // The phone's device token is minted on the HUB's data dir before the hub boots (the fixture
  // pattern tests-integration/remote-relay.test.js uses). The hub must force the remote path so the
  // phone's auth carries `isLoopback: false` — the exact door `mintPhoneForwardStamp` demands.
  phoneToken = issuePhoneToken(hubDir);

  box = await startServer({ dataDir: boxDir, env: { ...BOX_ENV }, readyTimeoutMs: HANG_GUARD_MS });
  hub = await startServer({ dataDir: hubDir, env: { ...HUB_ENV }, readyTimeoutMs: HANG_GUARD_MS });
  boxInstanceId = await readInstanceId(box);
  hubInstanceId = await readInstanceId(hub);
  configureRemotePair({ hangGuardMs: HANG_GUARD_MS, wsUrl: `ws://127.0.0.1:${hub.port}`, boxInstanceId });

  // H learns B (the real add-by-URL the fixture uses), so a phone command for a box-owned session
  // routes.
  const registered = await api(hub, 'POST', '/api/machines', { url: box.url, displayName: 'Box fixture' });
  assert.equal(registered.status, 200, `POST /api/machines on the hub: ${registered.status} ${registered.text.slice(0, 400)}`);

  // H's own published member identity — the key B pins for it.
  const hubManifest = await manifest(hub);
  hubMemberKey = String((hubManifest.peer && hubManifest.peer.memberKey) || '');
  assert.ok(hubMemberKey, 'the hub publishes its member key in GET /api/instance/manifest');

  // B learns H through its OWN real add-by-URL (the row + its url/health), then the identity
  // advertisement the ambient probe sweep would persist.
  const reverse = await api(box, 'POST', '/api/machines', { url: hub.url, displayName: 'Hub fixture' });
  assert.equal(reverse.status, 200, `POST /api/machines on the box: ${reverse.status} ${reverse.text.slice(0, 400)}`);
  writeHubPin(boxDir, hubInstanceId, hubMemberKey);
  assert.equal(sign.pinnedMemberKeyOf()(hubInstanceId), '', 'the test process itself pins nothing');

  // The box TRUSTS the hub to speak for the owner ('always'). Without this the
  // box's trust-boundary predicate refuses even a cryptographically perfect chain `untrusted`, so the
  // ACCEPT arm below could not verify. The store is re-read per decision (mtime+size cached), so a
  // post-boot write applies to the next forward; the box never read it before, and the missing-file
  // default is 'ask'.
  fs.writeFileSync(path.join(boxDir, 'hub-bridge-trust.json'),
    JSON.stringify({ v: 1, default: 'ask', machines: { [hubInstanceId]: 'always' }, grants: [] }), { mode: 0o600 });

  // ...and PIN the ghost machine's key WITHOUT trusting it: a relay member the box can check
  // cryptographically but does not admit to speak for the owner. A chain naming it is refused
  // `untrusted`, never `bad_sig`/`unknown_key` — the boundary, not the shape.
  ghostMemberKey = peerIdentity.loadMemberIdentity({ dataDir: ghostDir }).memberKey;
  assert.ok(ghostMemberKey, 'the ghost machine mints a member key');
  writeHubPin(boxDir, GHOST_INSTANCE, ghostMemberKey);
});

async function manifest(server) {
  const res = await api(server, 'GET', '/api/instance/manifest');
  assert.equal(res.status, 200, `GET /api/instance/manifest on ${server.url}: ${res.status} ${res.text.slice(0, 300)}`);
  return res.body || {};
}

after(async () => {
  for (const server of [hub, box]) {
    try { if (server) await server.stop(); } catch { /* expected: already stopped */ }
  }
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// ── the box session + the owner's transcript (fixture tails of the real drive) ───────────────────

test('setup: the hub creates a session ON the box, and the owner\'s rows exist in the box transcript', async (t) => {
  const created = await createOnBox(t, liveCreateFrame({ id: BOX_SID, cwd: '/tmp' }), 'the box created the session');
  assert.equal(created.frame.type, 'created', JSON.stringify(created.frame));
  assert.equal(created.frame.id, BOX_SID);

  seedTranscript(boxDir, BOX_SID, [ACCEPT_TEXT, STRIPPED_TEXT, TAMPERED_TEXT, UNTRUSTED_TEXT]);
  const rows = readRows(boxDir, 'conversation_text_items_v2',
    'SELECT stable_key, kind, provenance FROM conversation_text_items_v2 WHERE session_id = ? ORDER BY stable_key', [BOX_SID]);
  assert.equal(rows.length, 4, JSON.stringify(rows));
  assert.deepEqual(rows.map((row) => row.kind), ['user_prompt', 'user_prompt', 'user_prompt', 'user_prompt']);
  assert.deepEqual(rows.map((row) => row.provenance), ['human', 'human', 'human', 'human']);
});

// ── ACCEPT (1): the REAL hub drive, and the verdict the box really reaches ──────────────────────

test('accept (real hub drive): the box records H\'s phone-forward row, and the chain verdict it reaches', async () => {
  const posted = await request(hub, 'POST', '/api/remote/messages', {
    headers: { authorization: `Bearer ${phoneToken}`, 'x-ctm-test-remote': '1' },
    body: {
      message: {
        id: ACCEPT_ID,
        type: 'session.send_message',
        version: 1,
        created_at: new Date().toISOString(),
        session_id: BOX_SID,
        text: ACCEPT_TEXT,
        body: { session_id: BOX_SID, text: ACCEPT_TEXT },
      },
    },
  });
  assert.equal(posted.status, 200, `the hub relays the box's own answer: ${posted.status} ${posted.text.slice(0, 500)}`);
  assert.equal(posted.body.forwarded, true, `the answer is the BOX's, tagged: ${posted.text.slice(0, 400)}`);
  assert.equal(posted.body.ok, true, JSON.stringify(posted.body).slice(0, 400));

  // The box's own receipt row for the forwarded command: it is what pins the wire id to the box's
  // PRIVATE receipt id (the id the ledger row and the provenance row both carry).
  const receipt = await waitFor(() => {
    const found = readRows(boxDir, 'ctm_remote_command_receipts',
      'SELECT receipt_id, namespace_hash, command_id, state FROM ctm_remote_command_receipts WHERE command_id = ?',
      [ACCEPT_ID]);
    return found.length ? found[0] : false;
  }, { timeoutMs: DB_WAIT_MS, intervalMs: 100, label: 'the box recorded the hub-peer command receipt' });
  assert.equal(receipt.command_id, ACCEPT_ID);
  assert.equal(receipt.state, 'completed');
  const receiptId = String(receipt.receipt_id);
  assert.equal(receiptId, remoteCommandStore.remoteCommandReceiptId(receipt.namespace_hash, ACCEPT_ID),
    'the box pinned the wire id to its own derived receipt id — the id an origin cannot know');
  assert.notEqual(receiptId, ACCEPT_ID, 'and it is NOT the phone\'s public wire id');

  // The box's OWN provenance row, under that receipt id, with the real verify verdict on it.
  const row = await waitFor(() => {
    const found = readRows(boxDir, 'ctm_prompt_provenance',
      'SELECT * FROM ctm_prompt_provenance WHERE submission_id = ?', [receiptId]);
    return found.length ? found[0] : false;
  }, { timeoutMs: DB_WAIT_MS, intervalMs: 100, label: 'the box recorded the phone-forward provenance row' });
  assert.equal(row.delivery_path, 'phone-forward');
  assert.equal(row.ctm_session_id, BOX_SID);
  assert.equal(row.claimed_actor, 'owner', 'the phone door claims the owner');
  assert.equal(row.claimed_source, 'owner_phone');
  assert.equal(row.surface_kind, 'phone');
  assert.equal(row.surface_machine_id, hubInstanceId, 'the surface is the hub the phone talks to');
  assert.equal(row.text_sha256, sourceTextSha256(ACCEPT_TEXT), 'bound to the delivered text');
  const hops = JSON.parse(row.hops_json);
  assert.equal(hops[hops.length - 1], hubInstanceId, 'the signing machine is the hub');
  assert.equal(row.attested_by, hops[hops.length - 1], 'the authenticated delivering peer is the last signer');
  assert.equal(Number(row.chain_verified), 1, `the real hub drive must verify: ${row.verify_code}`);
  assert.equal(row.verify_code, null);

  // The ledger row is the SAME submission (the predicate's join is real, not assumed).
  const ledger = await waitFor(() => {
    const found = readRows(boxDir, 'ctm_remote_submissions', 'SELECT * FROM ctm_remote_submissions WHERE message_id = ?', [receiptId]);
    return found.length ? found[0] : false;
  }, { timeoutMs: DB_WAIT_MS, intervalMs: 100, label: 'the box recorded the submission' });
  assert.equal(ledger.session_id, BOX_SID);

  // ...and the REAL owner-evidence read + REAL match over the box's REAL data: the
  // chain verified end to end on the REAL hub drive, so the owner's relayed words ARE the owner's own.
  const { evidence, matched } = matchFor(boxDir, BOX_SID, ACCEPT_TEXT);
  const entry = evidence.programmaticSubmissions.find((row2) => row2.text === ACCEPT_TEXT);
  assert.ok(entry, `the ledger entry is evidence: ${JSON.stringify(evidence.programmaticSubmissions)}`);
  assert.notEqual(entry.deviceId, '', 'the peer credential names a synthetic device id');
  assert.equal(readRows(boxDir, 'ctm_device_tokens', 'SELECT id FROM ctm_device_tokens WHERE id = ?', [entry.deviceId]).length, 0,
    'and it names NO paired device, so `ownerDevice` can only come from the signed chain');
  assert.equal(entry.ownerDevice, true, 'a fully verified owner chain is the owner typing');
  assert.equal(matched.ok, true, JSON.stringify(matched));
  assert.equal(matched.row.provenance, 'human');
});

// ── REFUSE (stripped): the same door, no chain at all ───────────────────────────────────────────

test('refuse (stripped): a phone forward with no origin stamp records no chain and is refused', async () => {
  // Straight at the box's own ingress, wearing the hub's peer credential (the forward's real
  // principal) — but with NO `body.originStamp`: exactly what a local phone action, or an earlier
  // coordinator, delivers.
  const posted = await postToBox(STRIPPED_ID, STRIPPED_TEXT);
  assert.equal(posted.status, 200, `${posted.status} ${posted.text.slice(0, 400)}`);
  assert.equal(posted.body.ok, true, JSON.stringify(posted.body).slice(0, 400));

  const receiptId = boxReceiptId(STRIPPED_ID);
  const ledger = await waitFor(() => {
    const found = readRows(boxDir, 'ctm_remote_submissions', 'SELECT * FROM ctm_remote_submissions WHERE message_id = ?', [receiptId]);
    return found.length ? found[0] : false;
  }, { timeoutMs: DB_WAIT_MS, intervalMs: 100, label: 'the box recorded the un-stamped submission' });
  assert.equal(ledger.session_id, BOX_SID);
  assert.deepEqual(readRows(boxDir, 'ctm_prompt_provenance',
    'SELECT submission_id FROM ctm_prompt_provenance WHERE submission_id = ?', [receiptId]), [],
    'no stamp ⇒ no provenance row at all');

  const { evidence, matched } = matchFor(boxDir, BOX_SID, STRIPPED_TEXT);
  const entry = evidence.programmaticSubmissions.find((row2) => row2.text === STRIPPED_TEXT);
  assert.equal(entry.ownerDevice, false, 'nothing but the ledger row is evidence');
  assert.equal(matched.ok, false, JSON.stringify(matched));
  assert.equal(matched.reason, 'programmatic_match', 'the human row IS carried by CTM\'s own delivery');
});

// ── REFUSE (tampered): a well-formed stamp whose signature no longer verifies ───────────────────

test('refuse (tampered): a stamp with a broken signature records chain_verified=0 and is refused', async () => {
  // A frame bound to exactly what the origin signs (the session, the text hash, and the PUBLIC wire
  // id — the same triple H signs on the real drive), signed with the hub's real key, then edited in
  // flight so the signature no longer verifies against that pinned key. The binding still matches, so
  // the refusal is the SIGNATURE, not the shape.
  const posted = await postToBox(TAMPERED_ID, TAMPERED_TEXT, {
    originStamp: hubSignedStamp(TAMPERED_ID, TAMPERED_TEXT, { breakSignature: true }),
  });
  assert.equal(posted.status, 200, `${posted.status} ${posted.text.slice(0, 400)}`);
  assert.equal(posted.body.ok, true, JSON.stringify(posted.body).slice(0, 400));

  const receiptId = boxReceiptId(TAMPERED_ID);
  const row = await waitFor(() => {
    const found = readRows(boxDir, 'ctm_prompt_provenance', 'SELECT * FROM ctm_prompt_provenance WHERE submission_id = ?', [receiptId]);
    return found.length ? found[0] : false;
  }, { timeoutMs: DB_WAIT_MS, intervalMs: 100, label: 'the box recorded the tampered stamp' });
  assert.equal(Number(row.chain_verified), 0, `a broken signature is not verified: ${row.verify_code}`);
  assert.equal(row.verify_code, 'bad_sig', 'the refusal names the signature, not the shape');
  assert.equal(row.claimed_actor, 'owner', 'the frame still CLAIMS the owner — the verdict is what refuses it');

  const { evidence, matched } = matchFor(boxDir, BOX_SID, TAMPERED_TEXT);
  const entry = evidence.programmaticSubmissions.find((row2) => row2.text === TAMPERED_TEXT);
  assert.equal(entry.ownerDevice, false, 'a failed verify is never authority');
  assert.equal(matched.ok, false, JSON.stringify(matched));
  assert.equal(matched.reason, 'programmatic_match');
});

// ── REFUSE (untrusted): a PERFECT chain whose origin is a pinned but untrusted relay member ─────

test('refuse (untrusted): a fully signed chain whose origin is outside the trust boundary records chain_verified=0', async () => {
  // A real two-hop chain GHOST→hub: every signature verifies and GHOST's key is PINNED, so the refusal
  // can only be the trust boundary. The box trusts the hub `always` but not GHOST, so the chain
  // authenticates a MACHINE the owner never admitted — exactly the gap this closes.
  const posted = await postToBox(UNTRUSTED_ID, UNTRUSTED_TEXT, {
    originStamp: ghostThenHubStamp(UNTRUSTED_ID, UNTRUSTED_TEXT),
  });
  assert.equal(posted.status, 200, `${posted.status} ${posted.text.slice(0, 400)}`);
  assert.equal(posted.body.ok, true, JSON.stringify(posted.body).slice(0, 400));

  const receiptId = boxReceiptId(UNTRUSTED_ID);
  const row = await waitFor(() => {
    const found = readRows(boxDir, 'ctm_prompt_provenance', 'SELECT * FROM ctm_prompt_provenance WHERE submission_id = ?', [receiptId]);
    return found.length ? found[0] : false;
  }, { timeoutMs: DB_WAIT_MS, intervalMs: 100, label: 'the box recorded the untrusted-origin stamp' });
  assert.equal(Number(row.chain_verified), 0, `an untrusted hop is not verified: ${row.verify_code}`);
  assert.equal(row.verify_code, 'untrusted', 'the refusal names the trust boundary, not the shape or the signature');
  assert.equal(row.claimed_actor, 'owner', 'the frame still CLAIMS the owner — the verdict is what refuses it');
  const hops = JSON.parse(row.hops_json);
  assert.deepEqual(hops, [GHOST_INSTANCE, hubInstanceId], 'the chain really names the untrusted origin and the trusted hub');

  const { evidence, matched } = matchFor(boxDir, BOX_SID, UNTRUSTED_TEXT);
  const entry = evidence.programmaticSubmissions.find((row2) => row2.text === UNTRUSTED_TEXT);
  assert.equal(entry.ownerDevice, false, 'a chain outside the trust boundary is never authority');
  assert.equal(matched.ok, false, JSON.stringify(matched));
  assert.equal(matched.reason, 'programmatic_match', 'exactly today\'s behaviour: delivery alone is not the owner\'s words');
});

// ── the acceptance is the chain's doing, not the fixture's ──────────────────────────────────────

test('control: with the authority path off, the same verified chain from the real drive grants nothing', async () => {
  const saved = process.env.CTM_PROVENANCE_AUTHORITY;
  process.env.CTM_PROVENANCE_AUTHORITY = '0';
  try {
    // The verified row the REAL hub drive produced is still there — only the CONSUMER's verdict
    // changes. This is what makes the ACCEPT above the chain's doing, not the fixture's.
    const row = readRows(boxDir, 'ctm_prompt_provenance',
      'SELECT chain_verified FROM ctm_prompt_provenance WHERE submission_id = ?', [boxReceiptId(ACCEPT_ID)])[0];
    assert.equal(Number(row.chain_verified), 1, 'the row is untouched by the switch');
    const { evidence, matched } = matchFor(boxDir, BOX_SID, ACCEPT_TEXT);
    assert.equal(evidence.programmaticSubmissions.find((r2) => r2.text === ACCEPT_TEXT).ownerDevice, false);
    assert.equal(matched.ok, false, JSON.stringify(matched));
    assert.equal(matched.reason, 'programmatic_match', 'the switch restores today\'s behaviour exactly');
  } finally {
    if (saved === undefined) delete process.env.CTM_PROVENANCE_AUTHORITY;
    else process.env.CTM_PROVENANCE_AUTHORITY = saved;
  }
});
