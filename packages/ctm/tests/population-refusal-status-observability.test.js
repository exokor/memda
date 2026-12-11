'use strict';

// B2: the refusal's HTTP STATUS and its BRAND-HEADER FACT must reach the reason ring AND the
// replication line.
//
// WHY. Without the refusal's HTTP status and brand-header fact on disk, nothing says WHICH status
// was received, nor whether the reply's brand header was ABSENT or DIFFERENT — the one fact that
// separates "the peer refused us" from "we refused a brand-less reply". The transport ALREADY
// knows both facts and hands them over in the refusal's `extra`:
//
//   lib/population-data-transport.js:288
//     return refusal('storage_brand_mismatch', { status, brandHeader: <'absent'|'differs'> });
//
// …and the producer DROPPED them twice: `_reason(code)` (lib/population-data.js:146-149) kept only
// `{ code, at }`, and `recordNativeOutcome` (lib/population-data.js:1198-1208) never forwarded them
// to the replication recorder, so `replication-outcomes.js#record` (the `_emit` line at :139) could
// only ever print the code.
//
// THE TWO FACTS ARE CLOSED. `status` is a POSITIVE safe integer and `brandHeader` is exactly one of
// the two words `absent` / `differs`. Everything else is DROPPED: the ring must never be able to
// hold a URL, a body, a token or a header VALUE.
//
// NO PORT, NO CHILD PROCESS, NO DB, NO CLOCK — every case below is unit tier: the real producer
// (lib/population-data.js), the real transport (lib/population-data-transport.js) with an injected
// `fetchImpl`, and the real recorder (lib/replication-outcomes.js) with an injected log sink.

const test = require('node:test');
const assert = require('node:assert/strict');

const populationData = require('../lib/population-data');
const replicationOutcomes = require('../lib/replication-outcomes');

const NOW = 1_700_000_000_000;
const SELF = 'ctm-leaf-b2';
const PRIMARY = 'ctm-hub-b2';
const STANDBY = 'ctm-standby-b2';
const SELF_BRAIN = 'brain-leaf-b2';
const POOL = 'pool-b2';
const DIGEST = 'b'.repeat(64);
const BRAND_HEADER = 'x-ctm-storage-brand';
const FOREIGN_BRAND = 'otherbrand-b2';
// lib/population-data.js:39 — `REASON_LIMIT`: the bound `_reason` applies (oldest evicted first).
const REASON_LIMIT = 12;

/** A fresh recorder with a captured log sink, so each case owns its own lines. */
function freshRecorder() {
  replicationOutcomes._resetForTests();
  const lines = [];
  replicationOutcomes.configure({ log: (line) => lines.push(line), now: () => NOW });
  return lines;
}

/* ------------------------------------------------------------------------------------------------
 * The recorder itself (lib/replication-outcomes.js): the line and the ring.
 * ---------------------------------------------------------------------------------------------- */

test('B2/replication-outcomes: a refusal carrying status+brandHeader puts BOTH on the ring entry and the line', () => {
  const lines = freshRecorder();

  const result = replicationOutcomes.record({
    path: 'native-upload', peer: PRIMARY, domain: 'brain', ok: false,
    code: 'storage_brand_mismatch', status: 409, brandHeader: 'absent',
  });

  assert.deepEqual(result, { ok: true, state: 'storage_brand_mismatch' });
  const entry = replicationOutcomes.snapshot().groups[0].ring[0];
  // The CLOSED set: exactly today's keys plus the two new ones — nothing else.
  assert.deepEqual(entry, {
    ok: false, code: 'storage_brand_mismatch', pages: 0, applied: 0, at: NOW,
    status: 409, brandHeader: 'absent',
  });
  assert.deepEqual(lines, [
    `[replication] ${PRIMARY} brain native-upload: (start) -> storage_brand_mismatch status=409 brand=absent`,
  ]);
  replicationOutcomes._resetForTests();
});

test('B2/replication-outcomes: an entry WITHOUT the two facts prints EXACTLY today\'s line', () => {
  const lines = freshRecorder();

  replicationOutcomes.record({
    path: 'native-upload', peer: PRIMARY, domain: 'brain', ok: false, code: 'population_setup_required',
  });

  // Byte-for-byte today's line: no trailing separator, no `status=`, no `brand=`, no `undefined`.
  assert.deepEqual(lines, [
    `[replication] ${PRIMARY} brain native-upload: (start) -> population_setup_required`,
  ]);
  assert.equal(lines[0].endsWith(' '), false, 'no trailing separator');
  assert.equal(lines[0].includes('undefined'), false, 'no `undefined`');
  assert.equal(lines[0].includes('status='), false);
  assert.equal(lines[0].includes('brand='), false);

  const entry = replicationOutcomes.snapshot().groups[0].ring[0];
  assert.deepEqual(entry, { ok: false, code: 'population_setup_required', pages: 0, applied: 0, at: NOW });
  assert.equal('status' in entry, false, 'a factless entry does not even gain the KEY');
  assert.equal('brandHeader' in entry, false);

  // A malformed status (0, negative, fractional, a string) and an unknown brand word are DROPPED, so
  // the line stays today's line.
  replicationOutcomes._resetForTests();
  const second = freshRecorder();
  replicationOutcomes.record({
    path: 'native-feed', peer: PRIMARY, domain: 'brain', ok: false, code: 'population_transport_failed',
    status: 0, brandHeader: 'not-a-brand-word',
  });
  assert.deepEqual(second, [
    `[replication] ${PRIMARY} brain native-feed: (start) -> population_transport_failed`,
  ]);
  replicationOutcomes._resetForTests();
});

test('B2/replication-outcomes: junk extra keys never reach the ring entry or the line', () => {
  const lines = freshRecorder();

  replicationOutcomes.record({
    path: 'native-upload', peer: PRIMARY, domain: 'brain', ok: false,
    code: 'storage_brand_mismatch', status: 409, brandHeader: 'differs',
    // Adversarial: a caller that tries to smuggle a URL, a token, a body and a header VALUE through
    // the recorder. None of these is a parameter of `record`.
    url: 'http://leak.example/secret', token: 'tok-leak', body: { secret: 'leak' },
    headers: { 'X-CTM-Storage-Brand': 'leaked-brand' }, stack: 'Error: leak',
  });

  const entry = replicationOutcomes.snapshot().groups[0].ring[0];
  assert.deepEqual(Object.keys(entry).sort(), ['applied', 'at', 'brandHeader', 'code', 'ok', 'pages', 'status']);
  assert.deepEqual(entry, {
    ok: false, code: 'storage_brand_mismatch', pages: 0, applied: 0, at: NOW,
    status: 409, brandHeader: 'differs',
  });
  const line = lines[0];
  for (const leak of ['leak.example', 'tok-leak', 'leaked-brand', 'secret', 'Error:']) {
    assert.equal(line.includes(leak), false, `the line must not carry ${leak}: ${line}`);
  }
  replicationOutcomes._resetForTests();
});

/* ------------------------------------------------------------------------------------------------
 * The producer (lib/population-data.js) driven through the REAL transport, with an injected
 * `fetchImpl` — the refusal is the transport's own, produced by a peer reply.
 * ---------------------------------------------------------------------------------------------- */

function runtimeFacts(over = {}) {
  return {
    configured: true,
    self: SELF,
    poolId: POOL,
    roots: [PRIMARY, STANDBY],
    admittedPeerIds: [PRIMARY, STANDBY],
    assignmentDigest: DIGEST,
    acknowledgedTargets: [PRIMARY],
    revision: 1,
    ...over,
  };
}

/** The local front the brain domain reads: a seeded own-origin vector with this box's membership. */
function localBrainFront() {
  return {
    async requestJson() {
      return {
        status: 200,
        json: { instanceId: SELF_BRAIN, clockSeedDone: true, membership: { homeInstanceId: SELF_BRAIN } },
      };
    },
  };
}

/** The conversation domain's local read, through the injected owner-action runner. */
async function conversationLocal(action) {
  if (action === 'conversationSyncVector') return { instanceId: SELF, seedDone: true };
  return null;
}

/** A peer reply with either NO brand header (`null`) or a DIFFERENT one. */
function peerReply({ status, brand = null, body = {} }) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name) => (String(name).toLowerCase() === BRAND_HEADER ? brand : null),
    },
    text: async () => JSON.stringify(body),
  };
}

/**
 * A NON-PRIMARY producer (self !== roots[0]) whose one admitted, enabled primary row is dialable, so
 * `_nonPrimaryDomain` reaches `transport.getVector` and the peer reply decides the refusal.
 */
function producer(replyFor, runtimeOver = {}) {
  const facts = runtimeFacts(runtimeOver);
  const population = {
    snapshot: () => ({ ...facts }),
    isAdmittedPeer: (id) => facts.admittedPeerIds.includes(id),
  };
  const dialled = [];
  const instance = populationData.createPopulationData({
    runtime: () => population,
    hubRole: () => ({
      currentMachineResponsibilities: () => ({ 'memory-home': { name: 'memory-home', assigneeInstanceId: PRIMARY } }),
    }),
    originBinding: () => ({ readOrigin: async () => ({ binding: null }), bindOrigin: async () => ({ ok: true }) }),
    db: null,
    memda: () => localBrainFront(),
    runOwnerAction: conversationLocal,
    machineRow: (peerId) => (peerId === PRIMARY ? { instanceId: PRIMARY, url: 'http://hub.example', enabled: true } : null),
    fetchImpl: async (url, options = {}) => {
      dialled.push({ url: String(url), method: options.method || 'GET' });
      return replyFor(String(url), options);
    },
    now: () => NOW,
  });
  return { instance, population, dialled };
}

function tickOnce(harness) {
  return harness.instance.tick({ selfInstanceId: SELF, population: harness.population });
}

test('B2/producer: the transport refusal\'s HTTP status reaches the reason ring and the replication line', async () => {
  const lines = freshRecorder();
  // A 403 with NO brand header is the PEER'S OWN refusal (B1), so the transport names it from the
  // status alone — and the status is the one fact nothing on disk used to carry.
  const harness = producer(() => peerReply({ status: 403, body: {} }));

  const result = await tickOnce(harness);

  assert.equal(result.results.brain.code, 'population_peer_http_403', JSON.stringify(result.results.brain));
  assert.equal(result.results.conversation.code, 'population_peer_http_403');
  const snapshot = harness.instance.snapshot();
  assert.deepEqual(snapshot.reasons, [
    { code: 'population_peer_http_403', at: NOW, status: 403 },
    { code: 'population_peer_http_403', at: NOW, status: 403 },
  ]);
  // …and `counts.reasons` is the SAME entries (the status route publishes this field).
  assert.deepEqual(snapshot.counts.reasons, snapshot.reasons);
  assert.deepEqual(lines, [
    `[replication] ${PRIMARY} brain native-upload: (start) -> population_peer_http_403 status=403`,
    `[replication] ${PRIMARY} conversation native-upload: (start) -> population_peer_http_403 status=403`,
  ]);
  replicationOutcomes._resetForTests();
});

test('B2/producer: a brand refusal whose reply carried NO brand header records brandHeader "absent"', async () => {
  const lines = freshRecorder();
  // The peer's own 409 brand refusal: the reply named another brand in its BODY and carried no
  // brand HEADER — the "we refused a brand-less reply" half of the fact.
  const harness = producer(() => peerReply({ status: 409, body: { error: 'storage_brand_mismatch', mine: FOREIGN_BRAND, theirs: null } }));

  const result = await tickOnce(harness);

  assert.equal(result.results.brain.code, 'storage_brand_mismatch', JSON.stringify(result.results.brain));
  assert.deepEqual(harness.instance.snapshot().reasons, [
    { code: 'storage_brand_mismatch', at: NOW, status: 409, brandHeader: 'absent' },
    { code: 'storage_brand_mismatch', at: NOW, status: 409, brandHeader: 'absent' },
  ]);
  assert.deepEqual(lines, [
    `[replication] ${PRIMARY} brain native-upload: (start) -> storage_brand_mismatch status=409 brand=absent`,
    `[replication] ${PRIMARY} conversation native-upload: (start) -> storage_brand_mismatch status=409 brand=absent`,
  ]);
  replicationOutcomes._resetForTests();
});

test('B2/producer: a genuine brand refusal whose header DIFFERED records brandHeader "differs"', async () => {
  const lines = freshRecorder();
  // A reply that DID carry a brand header, naming another brand.
  const harness = producer(() => peerReply({ status: 403, brand: FOREIGN_BRAND, body: {} }));

  const result = await tickOnce(harness);

  assert.equal(result.results.brain.code, 'storage_brand_mismatch', JSON.stringify(result.results.brain));
  assert.deepEqual(harness.instance.snapshot().reasons, [
    { code: 'storage_brand_mismatch', at: NOW, status: 403, brandHeader: 'differs' },
    { code: 'storage_brand_mismatch', at: NOW, status: 403, brandHeader: 'differs' },
  ]);
  assert.deepEqual(lines, [
    `[replication] ${PRIMARY} brain native-upload: (start) -> storage_brand_mismatch status=403 brand=differs`,
    `[replication] ${PRIMARY} conversation native-upload: (start) -> storage_brand_mismatch status=403 brand=differs`,
  ]);
  // The header VALUE never travels — only the closed word.
  assert.equal(lines.join('\n').includes(FOREIGN_BRAND), false, 'no header value on the line');
  replicationOutcomes._resetForTests();
});

test('B2/producer: a refusal with NO status keeps EXACTLY today\'s line', async () => {
  const lines = freshRecorder();
  // A transport FAULT (the dial itself threw): the transport's refusal carries no status at all.
  const harness = producer(() => { throw new Error('dial failed'); });

  const result = await tickOnce(harness);

  assert.equal(result.results.brain.code, 'population_transport_failed', JSON.stringify(result.results.brain));
  assert.deepEqual(harness.instance.snapshot().reasons, [
    { code: 'population_transport_failed', at: NOW },
    { code: 'population_transport_failed', at: NOW },
  ]);
  assert.deepEqual(lines, [
    `[replication] ${PRIMARY} brain native-upload: (start) -> population_transport_failed`,
    `[replication] ${PRIMARY} conversation native-upload: (start) -> population_transport_failed`,
  ]);
  for (const line of lines) {
    assert.equal(line.endsWith(' '), false, `no trailing separator: ${line}`);
    assert.equal(line.includes('undefined'), false, `no \`undefined\`: ${line}`);
  }
  replicationOutcomes._resetForTests();
});

test('B2/producer: junk carried by a refusal reaches NEITHER the ring entry NOR the emitted line', async () => {
  const lines = freshRecorder();
  // The `population_moved` refusal is the real leak vector: the transport attaches a `movedTo` object
  // built from the reply BODY, and a hostile body can carry anything next to the two closed fields.
  const harness = producer(() => peerReply({
    status: 409,
    body: {
      error: 'population_moved',
      primaryInstanceId: 'ctm-elsewhere-b2',
      assignmentRevision: 3,
      url: 'http://leak.example/moved',
      token: 'tok-leak',
      body: { secret: 'leak' },
    },
  }));

  const result = await tickOnce(harness);

  assert.equal(result.results.brain.code, 'population_moved', JSON.stringify(result.results.brain));
  const snapshot = harness.instance.snapshot();
  assert.deepEqual(snapshot.reasons, [
    { code: 'population_moved', at: NOW, status: 409 },
    { code: 'population_moved', at: NOW, status: 409 },
  ]);
  assert.deepEqual(lines, [
    `[replication] ${PRIMARY} brain native-upload: (start) -> population_moved status=409`,
    `[replication] ${PRIMARY} conversation native-upload: (start) -> population_moved status=409`,
  ]);
  const joined = lines.join('\n');
  for (const leak of ['leak.example', 'tok-leak', 'secret', 'ctm-elsewhere-b2', 'movedTo']) {
    assert.equal(joined.includes(leak), false, `the line must not carry ${leak}: ${joined}`);
  }
  replicationOutcomes._resetForTests();
});

test('B2/producer: a LOCAL permission refusal records its code and NO status', async () => {
  const lines = freshRecorder();
  // The primary is not acknowledged, so the box refuses BEFORE the dial — no wire exchange happened,
  // so there is no HTTP status to record; the code alone is the whole fact.
  const harness = producer(() => peerReply({ status: 403, body: {} }), { acknowledgedTargets: [] });

  const result = await tickOnce(harness);

  assert.equal(result.results.brain.code, 'population_primary_ack_required', JSON.stringify(result.results.brain));
  assert.deepEqual(harness.instance.snapshot().reasons, [
    { code: 'population_primary_ack_required', at: NOW },
    { code: 'population_primary_ack_required', at: NOW },
  ]);
  assert.deepEqual(lines, [
    `[replication] ${PRIMARY} brain native-upload: (start) -> population_primary_ack_required`,
    `[replication] ${PRIMARY} conversation native-upload: (start) -> population_primary_ack_required`,
  ]);
  assert.deepEqual(harness.dialled, [], 'a local refusal never dials');
  replicationOutcomes._resetForTests();
});

test('B2/producer: a non-positive status is DROPPED, not printed as `status=0`', async () => {
  const lines = freshRecorder();
  // A reply that carries no usable status at all: the transport names the code from the 0 and attaches
  // `{ status: 0 }`. Zero is NOT a status a reader may trust, so the closed-set filter drops it and the
  // entry/line keep today's shape.
  const harness = producer(() => peerReply({ status: 0, body: {} }));

  const result = await tickOnce(harness);

  assert.equal(result.results.brain.code, 'population_peer_http_0', JSON.stringify(result.results.brain));
  assert.deepEqual(harness.instance.snapshot().reasons, [
    { code: 'population_peer_http_0', at: NOW },
    { code: 'population_peer_http_0', at: NOW },
  ]);
  assert.deepEqual(lines, [
    `[replication] ${PRIMARY} brain native-upload: (start) -> population_peer_http_0`,
    `[replication] ${PRIMARY} conversation native-upload: (start) -> population_peer_http_0`,
  ]);
  assert.equal(lines.join('\n').includes('status='), false);
  replicationOutcomes._resetForTests();
});

test('B2/producer: the reason ring stays bounded at REASON_LIMIT entries', async () => {
  const lines = freshRecorder();
  const harness = producer(() => peerReply({ status: 403, body: {} }));

  // Two entries per tick (one per domain); seven ticks is fourteen refusals.
  for (let i = 0; i < 7; i += 1) await tickOnce(harness); // eslint-disable-line no-await-in-loop

  const reasons = harness.instance.snapshot().reasons;
  assert.equal(reasons.length, REASON_LIMIT, `bounded at ${REASON_LIMIT}: ${reasons.length}`);
  assert.equal(harness.instance.snapshot().counts.reasons.length, REASON_LIMIT);
  assert.ok(reasons.every((entry) => entry.code === 'population_peer_http_403' && entry.status === 403));
  // The OLDEST entries were evicted, and every surviving entry still `at` its own refusal.
  assert.deepEqual(reasons.map((entry) => entry.at), Array(REASON_LIMIT).fill(NOW));
  assert.equal(lines.length, 2, 'one line per {path,peer,domain} state change, never per tick');
  replicationOutcomes._resetForTests();
});
