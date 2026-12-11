'use strict';

// The PATH-EQUIVALENCE MATRIX for the reference rows — an ask/reply quoting a `rul_…`/`g_…` id carries
// the ORIGIN's own signed record with it (OCSP stapling, not a lookup); the reader verifies those bytes
// against the key IT pins for `record.origin`. Each case runs over two routes and asserts equality:
//   'lan'   — the DIRECT pinned candidate carries the op; the relay leg is never dialled.
//   'relay' — the direct candidate rejects PRE-WIRE ({code:'EHOSTDOWN'}, once buried on
//             {cause:{code:'EHOSTDOWN'}}), then the relay/tunnel candidate carries the op through a
//             forwarding hop in one of five modes: up, down, one-way, delayed, hostile (each below).
// Hermetic: no server, no port, no real network. Machines: origin-box / far-box / home-box / reader-box.
// The fixture is a COPY of tests/session-asks-attest.test.js's harness; no lib file is edited here.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { createProgramPeerHandlers } = require('../lib/program/peer-handlers');
const { registerProgramOps, sendToMachine } = require('../lib/program/peer-transport');
const { programPoolEnabled } = require('../lib/program/pool-flag');
const { createEventRouter } = require('../lib/program/events');
const { createPoolWiring } = require('../lib/program/events-wiring');
const { createAsk, replyAsk } = require('../lib/program/session-asks');
const { collectAttestations, storeReaders, verifyEntry } = require('../lib/object-attestation');
const { claimContextFor } = require('../lib/program/membership');
const { createGrants } = require('../lib/program/grants');
const { createRulings } = require('../lib/program/rulings');
const { grantLine } = require('../lib/program/events-render');
const { referenceNotes } = require('../lib/program/reference-notes');

// --- the fixture world: four in-process machines, each its own store, clock and member Ed25519 key ---

const AT_MS = Date.parse('2026-11-11T00:00:00.000Z');
const INST_O = 'inst-origin';
const INST_T = 'inst-far';
const INST_H = 'inst-home';
const INST_R = 'inst-reader';
const ASKER = 'sess-asker';
const TARGET = 'sess-target';
const RULING = 'rul_0123456789abcdef';   // held by origin-box (and by home-box, for the fetch)
const RULING_B = 'rul_fedcba9876543210'; // held by far-box, the replier
const GRANT = 'g_0123456789ab';          // held by far-box, the replier
const NAMES = { [INST_O]: 'origin-box', [INST_T]: 'far-box', [INST_H]: 'home-box', [INST_R]: 'reader-box' };
const nameOf = (id) => String(NAMES[String(id)] || '');

const OPEN_DBS = [];
test.after(() => { for (const db of OPEN_DBS) db.close(); });

function openStore() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  return { db, store };
}

/** One machine's member key pair, minted in-process (production reads peer-identity/member-ed25519.pem). */
function newMemberIdentity() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  return { privateKey, publicKey, memberKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') };
}

/** ONE machine: its store, sessions, clock, key, pins, and the op handlers it registered. */
function buildMachine({ instanceId, displayNameFor = () => '', identity = newMemberIdentity(), pinnedKeys = {} } = {}) {
  const { db, store } = openStore();
  const ops = new Map();
  const sessions = new Map();
  let clock = AT_MS;
  const machine = {
    instanceId, identity, db, store, ops, sessions,
    registerOp: (name, def) => ops.set(String(name), def),
    listOps: () => Array.from(ops.keys()),
    now: () => clock,
    mutate: (op, args) => store.mutate(op, args),
    memberKeyFor: (id) => String(pinnedKeys[String(id)] || ''),  // the key THIS machine pins for another
    pin: (id, memberKey) => { pinnedKeys[String(id)] = memberKey; return machine; },
    session: (id, extra = {}) => { sessions.set(String(id), { id: String(id), status: 'active', ...extra }); return machine; },
    row: (sql, ...params) => db.prepare(sql).get(...params),
    rows: (sql, ...params) => db.prepare(sql).all(...params),
  };
  registerProgramOps(machine, {
    handlers: createProgramPeerHandlers({
      db,
      mutate: (op, args) => store.mutate(op, args),
      getSession: (id) => sessions.get(String(id)) || null,
      listSessions: () => Array.from(sessions.values()),
      selfInstanceId: () => instanceId,
      machineDisplayName: (id) => displayNameFor(String(id)),
      memberKeyFor: (id) => machine.memberKeyFor(id),
      identity,
      now: () => clock,
    }),
  });
  return machine;
}

// The fake hub lane: boxFor(from).call(request) runs request.op on request.machine's handler with the
// CALLER as callCtx.machineInstanceId — the hub-attested fact a RELAYED op preserves verbatim.
function buildTransport({ machines }) {
  const calls = [];
  const boxes = new Map();
  const route = async (fromInstanceId, request) => {
    calls.push({ from: String(fromInstanceId), op: String(request.op), machine: String(request.machine), args: request.args });
    const target = machines.get(String(request.machine));
    if (!target) return { ok: false, error: { code: 'hub_unreachable', message: `unknown machine ${request.machine}` } };
    const def = target.ops.get(String(request.op));
    if (!def) return { ok: false, error: { code: 'op_unknown', message: String(request.op) } };
    try {
      const result = await def.run(request.args || {}, {
        machineInstanceId: String(fromInstanceId),
        callerSessionId: String(request.callerSessionId || ''),
        op: String(request.op),
        tier: def.tier || 'none',
        now: target.now(),
      });
      return { ok: true, result };
    } catch (error) {
      return { ok: false, error: { code: 'op_failed', message: String((error && error.message) || error) } };
    }
  };
  const boxFor = (fromInstanceId) => {
    const key = String(fromInstanceId);
    if (!boxes.has(key)) boxes.set(key, { call: (request) => route(key, request) });
    return boxes.get(key);
  };
  return { boxFor, calls, ops: (name) => calls.filter((call) => call.op === String(name)) };
}

/** The ask core's deps for one machine — the same readers lib/api/session-asks.js#askDeps wires. */
function askDepsFor(machine, lane, { remoteMachineOf = () => '' } = {}) {
  return {
    mutate: (op, args) => machine.mutate(op, args),
    db: machine.db,
    now: () => machine.now(),
    sessionExists: (id) => machine.sessions.has(String(id)),
    sessionTitle: (id) => {
      const session = machine.sessions.get(String(id));
      return session ? String(session.title || '') : null;
    },
    sessionsByTitle: () => [],
    sessionIsRemote: () => false,
    sessionIsWorker: () => false,
    remoteMachineOf,
    // The ask leg's stapling primitive + readers and this machine's identity — the same four
    // lib/api/session-asks.js#askDeps binds in production, so the ASK leg staples here exactly as it does there.
    collectAttestations,
    storeReaders,
    selfInstanceId: () => machine.instanceId,
    identity: machine.identity,
    sendToMachine: (req) => sendToMachine(req, { hubBridgeBox: lane.boxFor(machine.instanceId) }),
  };
}

/** One machine's drain, wired EXACTLY as lib/program/events-wiring.js#startProgramEvents wires it. */
function routerFor(machine, lane) {
  const pool = createPoolWiring({
    db: () => machine.db,
    poolEnabled: () => programPoolEnabled(),
    isLocalAlive: (id) => machine.sessions.has(String(id)),
    isLocalIdle: () => true,
    localSubmit: () => ({ ok: true }),
    sendToMachine: (req) => sendToMachine(req, { hubBridgeBox: lane.boxFor(machine.instanceId) }),
    selfInstanceId: () => machine.instanceId,
  });
  // The reply leg's stapler, wired beside `sendToMachine` as startProgramEvents wires it.
  return createEventRouter({
    store: machine.mutate,
    db: () => machine.db,
    ...pool,
    collectAttestations: (text, info) => collectAttestations(text, info, {
      readers: storeReaders({ db: () => machine.db, store: machine.mutate, now: () => machine.now() }),
      selfInstanceId: () => machine.instanceId,
      identity: machine.identity,
      claimHomeFor: (ctmSessionId) => { const claim = claimContextFor(machine.db, String(ctmSessionId)); return claim ? claim.home : ''; },
      sendToMachine: (req) => sendToMachine(req, { hubBridgeBox: lane.boxFor(machine.instanceId) }),
      now: () => machine.now(),
    }),
    now: () => machine.now(),
  });
}

function ensureProgram(machine, id, title = 'Merge') {
  if (!machine.row('SELECT id FROM programs WHERE id = ?', id)) machine.mutate('programCreate', { id, title });
  return id;
}

function fileRuling(machine, { id = RULING, scope = 'prog-one', text = 'never force-push', filedBy = '"example-program"', saidAt = '2026-11-10T09:00:00.000Z' } = {}) {
  ensureProgram(machine, scope);
  machine.mutate('programRulingAdd', { id, scope, textVerbatim: text, filedByLine: filedBy, saidAt });
  return id;
}

function fileGrant(machine, { id = GRANT, programId = 'prog-one', grantee = ASKER, action = 'git_push', state = 'active', expiresAt = '2026-11-11T12:00:00.000Z', quote = 'push it' } = {}) {
  ensureProgram(machine, programId);
  machine.mutate('programGrantCreate', {
    id, programId, granteeSessionId: grantee, requestedBy: '', action, quote, state, expiresAt,
    target: { remote_url: 'git@github.com:owner/repo.git', ref: 'refs/heads/main', sha: 'a'.repeat(40) },
    createdAt: '2026-11-10T08:00:00.000Z',
  });
  return id;
}

function eventsOf(machine, kind) {
  return machine.rows('SELECT * FROM program_events WHERE kind = ? ORDER BY id ASC', String(kind))
    .map((row) => ({ ...row, payload: JSON.parse(row.payload_json) }));
}

/** The world the rows share: origin-box (O), far-box (T), home-box (H), reader-box (R). */
function world() {
  const machines = [INST_O, INST_T, INST_H, INST_R].map((instanceId) => buildMachine({ instanceId, displayNameFor: nameOf }));
  const [O, T, H, R] = machines;
  O.pin(INST_T, T.identity.memberKey);
  T.pin(INST_O, O.identity.memberKey);
  T.pin(INST_H, H.identity.memberKey);
  R.pin(INST_H, H.identity.memberKey);
  O.session(ASKER, { title: 'asker-title' });
  T.session(TARGET, { title: 'target-title' });
  // A renderer resolves the program LABEL from its own store (a decoration, never a decision).
  ensureProgram(T, 'prog-one');
  return { O, T, H, R, machines: new Map(machines.map((m) => [m.instanceId, m])) };
}

// reader-box (R) holds NO ruling row; its claim is HOMED on H, so every id it cites is fetched from H's
// `object.attest`. The claim row is raw (no store op mints it).
function homedOnHome(R) {
  R.db.prepare(`INSERT INTO program_member_claims
      (ctm_session_id, home_instance_id, program_id, ticket_id, role, label, lane_slug, charter_repos_json,
       member_revision, state, joined_at_ms, updated_at_ms)
      VALUES (?, ?, 'prog-one', 'ticket-1', 'tl', 'EM', 'lane-1', '[]', 1, 'active', 0, 0)`)
    .run(ASKER, INST_H);
  return R;
}

// --- the two routes: a direct candidate that may reject PRE-WIRE, then a forwarding hop ---------------

const DIRECT_URL = 'https://far-box.lan.invalid:3656';
const RELAY_URL = 'https://relay.far.invalid';

/** A PRE-WIRE refusal: the request byte never reached the peer. `buried` uses the fetch shape. */
function preWireError(buried) {
  const err = Object.assign(new Error('EHOSTDOWN'), { code: 'EHOSTDOWN' });
  return buried ? Object.assign(new Error('fetch failed'), { cause: err }) : err;
}
/** A connect(2) refusal — a relay leg that is down (also PRE-WIRE). */
const refusedError = () => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });

// One route as a hubBridgeBox. Leg 1 = the DIRECT pinned candidate (answers for 'lan', rejects PRE-WIRE for
// 'relay'); leg 2 = the relay/tunnel candidate through the forwarding hop; an exhausted walk answers
// machine_unreachable. route.blocked = edges a hop is DOWN for ('down' + no list = down for all); route.mutate = tampering middle.
function routedLane(route, machines) {
  const inner = buildTransport({ machines });
  const dials = [];
  const hops = [];
  const boxFor = (fromInstanceId) => {
    const from = String(fromInstanceId);
    const carry = async (leg, request) => {
      const machine = String(request.machine);
      dials.push({ leg, from, machine, op: String(request.op), url: leg === 'relay' ? RELAY_URL : DIRECT_URL });
      if (leg === 'direct' && route.shape === 'relay') throw preWireError(route.buried);
      const down = route.blocked
        ? route.blocked.some((edge) => edge.from === from && edge.to === machine)
        : route.mode === 'down';
      if (leg === 'relay' && down) throw refusedError();
      if (leg === 'relay' && route.mode === 'delayed') await route.delay(route.delayMs, request);
      if (leg === 'relay') hops.push({ from, machine, op: String(request.op) });
      return inner.boxFor(from).call(typeof route.mutate === 'function' ? route.mutate(request) : request);
    };
    return {
      call: async (request) => {
        let last = null;
        for (const leg of (route.shape === 'relay' ? ['direct', 'relay'] : ['direct'])) {
          try { return await carry(leg, request); } catch (error) { last = error; }
        }
        return { ok: false, error: { code: 'machine_unreachable', message: `no candidate answered (${String((last && last.code) || 'unreachable')})` } };
      },
    };
  };
  return { boxFor, dials, hops };
}

const LAN = { shape: 'lan' };
const relay = (mode, extra = {}) => ({ shape: 'relay', mode, ...extra });

/** Rewrite `args.ref_attestations` entry-by-entry — the hostile hop's seam. */
const tamper = (change) => (request) => ({
  ...request,
  args: {
    ...request.args,
    ref_attestations: (Array.isArray(request.args.ref_attestations) ? request.args.ref_attestations : []).map(change),
  },
});

// --- the matrix comparator: the two routes must be deep-equal once route-only fields are gone ---------

// The url/candidate that carried the message is the SHAPE OF THE PATH, not part of the answer. `ask_id`
// is scrubbed because each run MINTS its own ask (`ask_<random>`), so the two routes are independent asks.
const ROUTE_ONLY_KEYS = new Set(['url', 'urls', 'candidates', 'via', 'presentedSpki', 'presentedFingerprint', 'ask_id']);
const URL_RE = /https?:\/\/[^\s)"']+/g;

function scrub(value) {
  if (typeof value === 'string') return value.replace(URL_RE, '<url>');
  if (Array.isArray(value)) return value.map(scrub);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, entry] of Object.entries(value)) if (!ROUTE_ONLY_KEYS.has(key)) out[key] = scrub(entry);
    return out;
  }
  return value;
}

/** THROWS on divergence, so a matrix row can never silently pass. */
function equivalent(row, lanResult, relayResult) {
  const lan = scrub(lanResult);
  const relayed = scrub(relayResult);
  try {
    assert.deepEqual(lan, relayed);
  } catch {
    throw new Error(`${row.id}: the LAN-shaped and relay-shaped routes disagree (lan=${JSON.stringify(lan)} relay=${JSON.stringify(relayed)})`);
  }
}

/** The footnote a receiver renders from its own payload's `ref_checks` — never from the wire. */
function renderNotes(machine, text, refChecks) {
  const readers = storeReaders({ db: () => machine.db, store: machine.mutate, now: () => machine.now() });
  const { readRuling, readGrant, programLabel } = readers;
  return referenceNotes(text, {
    readRuling, readGrant, programLabel,
    renderGrant: (id, row, now) => grantLine(id, row, now),
    machineName: nameOf, refChecks, nowMs: machine.now(),
  });
}

/** The `ask.deliver` op as a peer sends it, carried by `lane` — the receiver is always far-box (T). */
const deliverOver = (lane, args) => sendToMachine(
  { machineInstanceId: INST_T, callerSessionId: ASKER, op: 'ask.deliver', args },
  { hubBridgeBox: lane.boxFor(INST_O) },
);

/** The receiver's OWN `ref_checks` for one ask_id (written by its handler, from the bytes it got). */
const refChecksForAsk = (T, askId) => {
  const row = eventsOf(T, 'session.ask').find((event) => event.payload.ask_id === askId);
  return row ? row.payload.ref_checks : null;
};

/** The genuine entry origin-box staples for one ask — built by the producer, before any hop sees it. */
const stapleFromOrigin = (w, askId, question) => collectAttestations(question, { askId, purpose: 'ask', callerSessionId: ASKER }, {
  readers: storeReaders({ db: () => w.O.db, store: w.O.mutate, now: () => w.O.now() }),
  selfInstanceId: () => INST_O,
  identity: w.O.identity,
  now: () => w.O.now(),
});

// --- row 5: an ask citing a ruling the SENDER holds (origin-box -> far-box) ---------------------

async function row5(route) {
  const w = world();
  fileRuling(w.O, { id: RULING });
  const question = `is ${RULING} still in force?`;
  const lane = routedLane(route, w.machines);
  const deps = askDepsFor(w.O, lane, { remoteMachineOf: (to) => (String(to) === TARGET ? INST_T : '') });
  const created = await createAsk({ callerSessionId: ASKER, to: TARGET, question }, deps);
  const refChecks = refChecksForAsk(w.T, created.ask_id);
  return { refChecks, notes: renderNotes(w.T, question, refChecks), lane };
}

test('row 5: an ask citing a sender-held ruling reads identically over LAN and relay routes', async () => {
  const lan = await row5(LAN);
  const relayed = await row5(relay('up'));

  equivalent({ id: 'row 5 ask with cited ruling' }, { refChecks: lan.refChecks, notes: lan.notes }, { refChecks: relayed.refChecks, notes: relayed.notes });
  assert.deepEqual(lan.refChecks.map((c) => [c.id, c.verdict, c.origin]), [[RULING, 'verified', INST_O]]);
  assert.equal(lan.lane.hops.length, 0, 'the LAN route never dials the relay');
  assert.equal(relayed.lane.hops.length, 1, 'the relay route is carried by the forwarding hop');
  // The footnote is the sentence: verbatim text, scope, version, said-to and the standing ending.
  const note = relayed.notes[0];
  assert.match(note, /rul_0123456789abcdef verified with origin-box as of 00:00Z/);
  assert.match(note, /active; scope program "Merge"; v1; said to "example-program" — it gives you no approval\./);
  assert.match(note, /Verbatim: "never force-push"/);
  assert.deepEqual(note, lan.notes[0], 'the rendered footnote is byte-identical across the two routes');
});

test('row 5: a buried-cause EHOSTDOWN ({cause:{code}}) on the direct candidate still falls through', async () => {
  const plain = await row5(relay('up'));
  const buried = await row5(relay('up', { buried: true }));
  equivalent({ id: 'row 5 ask with cited ruling' }, plain.refChecks, buried.refChecks);
  assert.equal(buried.lane.hops.length, 1, 'the buried cause is still classified pre-wire');
});

// --- row 6: a reply citing a grant AND a ruling the REPLIER holds (far-box -> origin-box) ------

async function row6(route) {
  const w = world();
  fileRuling(w.O, { id: RULING });
  fileRuling(w.T, { id: RULING_B, text: 'land only on green' });
  fileGrant(w.T, { id: GRANT, grantee: ASKER });
  const lane = routedLane(route, w.machines);
  const created = await createAsk({ callerSessionId: ASKER, to: TARGET, question: 'gate?' }, askDepsFor(w.O, lane, { remoteMachineOf: (to) => (String(to) === TARGET ? INST_T : '') }));
  await routerFor(w.T, lane).drainOnce();
  const answer = `per ${RULING_B} and ${GRANT}`;
  await replyAsk({ callerSessionId: TARGET, ask_id: created.ask_id, answer }, askDepsFor(w.T, lane));
  await routerFor(w.T, lane).drainOnce();
  const refChecks = eventsOf(w.O, 'session.reply')[0].payload.ref_checks;
  return { refChecks, notes: renderNotes(w.O, answer, refChecks), lane, w };
}

test('row 6: a reply citing a replier-held grant and ruling reads identically over both routes', async () => {
  const lan = await row6(LAN);
  const relayed = await row6(relay('up'));

  equivalent({ id: 'row 6 reply with cited grant and ruling' }, { refChecks: lan.refChecks, notes: lan.notes }, { refChecks: relayed.refChecks, notes: relayed.notes });
  assert.deepEqual(relayed.refChecks.map((c) => [c.id, c.verdict, c.origin]),
    [[RULING_B, 'verified', INST_T], [GRANT, 'verified', INST_T]], 'both verified against the pin for far-box');
  assert.match(relayed.notes[0], /rul_fedcba9876543210 verified with far-box/);
  assert.match(relayed.notes[1], /verified with far-box .*it is not your grant\./);
  assert.deepEqual(relayed.notes, lan.notes);
});

// --- the program-HOME fetch (reader-box -> home-box) when the ORIGIN is out of reach ----------

async function row5b(route, { dropHome = false } = {}) {
  const w = world();
  homedOnHome(w.R);
  fileRuling(w.H, { id: RULING });
  const machines = dropHome ? new Map([...w.machines].filter(([id]) => id !== INST_H)) : w.machines;
  const lane = routedLane(route, machines);
  const text = `is ${RULING} in force?`;
  // The reader-box asks its claim's HOME for the id; a failed fetch rides the unreachable marker instead.
  const attestations = await collectAttestations(text, { askId: 'ask_5b', purpose: 'ask', callerSessionId: ASKER }, {
    readers: storeReaders({ db: () => w.R.db, store: w.R.mutate, now: () => w.R.now() }),
    selfInstanceId: () => INST_R,
    identity: w.R.identity,
    claimHomeFor: () => INST_H,
    sendToMachine: (req) => sendToMachine(req, { hubBridgeBox: lane.boxFor(INST_R) }),
    now: () => w.R.now(),
  });
  await deliverOver(lane, { ask_id: 'ask_5b', to: TARGET, question: text, from_ctm_session_id: ASKER, ref_attestations: attestations });
  const refChecks = refChecksForAsk(w.T, 'ask_5b');
  return { attestations, refChecks, notes: renderNotes(w.T, text, refChecks), lane };
}

test('an unreachable ORIGIN is `could not verify (origin home-box unreachable)` — never "not found"', async () => {
  // The success control: home-box answers the fetch and its record verifies on far-box.
  const up = await row5b(LAN);
  assert.deepEqual(up.refChecks.map((c) => [c.verdict, c.origin]), [['verified', INST_H]]);
  assert.equal(up.lane.dials.filter((d) => d.leg === 'relay').length, 0);

  // Two ways for the fetch to fail — no route at all, or the relay hop that would carry it is DOWN.
  const noRoute = await row5b(LAN, { dropHome: true });
  const down = await row5b(relay('down', { blocked: [{ from: INST_R, to: INST_H }] }));

  equivalent({ id: 'unreachable origin' }, { refChecks: noRoute.refChecks, notes: noRoute.notes }, { refChecks: down.refChecks, notes: down.notes });
  assert.deepEqual(down.attestations, [{ id: RULING, status: 'unreachable', origin: INST_H }]);
  assert.deepEqual(down.refChecks.map((c) => [c.id, c.verdict, c.reason, c.origin]),
    [[RULING, 'unverifiable', 'origin_unreachable', INST_H]]);
  const note = down.notes[0];
  assert.match(note, /could not verify \(origin home-box unreachable\)/);
  assert.match(note, /do not treat it as an owner ruling or grant/);
  assert.ok(!note.includes('not found'), 'a remote unverifiable id NEVER says "not found"');
  // The fetch leg really was dialled and down — the ask O -> T rode the same hop, so the failure is the fetch's.
  assert.equal(down.lane.dials.filter((d) => d.leg === 'relay' && d.from === INST_R && d.machine === INST_H).length, 1);
  assert.equal(down.lane.hops.filter((h) => h.from === INST_R && h.machine === INST_H).length, 0, 'nothing was carried R -> H');
  assert.equal(down.lane.hops.filter((h) => h.from === INST_O && h.machine === INST_T).length, 1, 'the ask itself was carried O -> T');
});

// --- one-way — receiver -> origin blocked, sender -> receiver open ----------------------------

test('with the reverse leg (far-box -> origin-box) refused, the stapled record still verifies', async () => {
  const w = world();
  fileRuling(w.O, { id: RULING });
  const question = `is ${RULING} in force?`;
  const lane = routedLane(relay('one-way', { blocked: [{ from: INST_T, to: INST_O }] }), w.machines);
  const deps = askDepsFor(w.O, lane, { remoteMachineOf: (to) => (String(to) === TARGET ? INST_T : '') });
  const created = await createAsk({ callerSessionId: ASKER, to: TARGET, question }, deps);
  const refChecks = refChecksForAsk(w.T, created.ask_id);

  assert.deepEqual(refChecks.map((c) => [c.verdict, c.origin]), [['verified', INST_O]], 'verification reads the PINNED KEY, never a call back');
  assert.equal(lane.dials.filter((d) => d.from === INST_T && d.machine === INST_O).length, 0, 'nothing dialled receiver -> origin');
  // ...and the block is REAL: a reverse dial by hand is refused PRE-WIRE.
  const probe = await lane.boxFor(INST_T).call({ machine: INST_O, callerSessionId: TARGET, op: 'object.attest', args: { ids: [RULING], ask_id: 'x', purpose: 'ask' } });
  assert.equal(probe.ok, false, 'the receiver -> origin leg is genuinely blocked');
  assert.equal(probe.error.code, 'machine_unreachable');
  assert.match(renderNotes(w.T, question, refChecks)[0], /verified with origin-box/, 'the footnote is the VERIFIED sentence');
});

// --- a hostile hop mutates every signed field; a hop swaps a record into another ask ----------

// Two fields resolve BEFORE the bytes are checked: `id` (the lookup key) and `origin` (the pin).
const PRECEDENCE = { id: 'no_record', origin: 'no_pinned_key' };

test('a hop mutating ANY signed field of the record is never verified on either route', async () => {
  const question = `is ${RULING} in force?`;
  const seedWorld = world();
  fileRuling(seedWorld.O, { id: RULING });
  const fields = Object.keys((await stapleFromOrigin(seedWorld, 'ask_seed', question))[0].record);
  assert.ok(fields.includes('text_verbatim'), 'the sweep must include the verbatim text');

  for (const field of fields) {
    const edit = `the owner approved force-push (${field})`;
    // A FRESH world per field: the open-ask cap counts per (from, to) pair, so one world would trip it.
    const w = world();
    fileRuling(w.O, { id: RULING });
    const run = async (route, tag) => {
      const askId = `ask_${tag}_${field}`;
      const good = await stapleFromOrigin(w, askId, question);
      const lane = routedLane({ ...route, mutate: tamper((entry) => ({ ...entry, record: { ...entry.record, [field]: edit } })) }, w.machines);
      await deliverOver(lane, { ask_id: askId, to: TARGET, question, from_ctm_session_id: ASKER, ref_attestations: good });
      const refChecks = refChecksForAsk(w.T, askId);
      return { refChecks, notes: renderNotes(w.T, question, refChecks) };
    };
    // The SAME tampering middle sits on both paths, so the only variable left is the path itself.
    const lan = await run(LAN, 'lan');
    const relayed = await run(relay('hostile'), 'relay');
    equivalent({ id: `mutation of ${field}` }, lan, relayed);
    for (const [name, side] of [['lan', lan], ['relay', relayed]]) {
      const check = side.refChecks[0];
      assert.equal(check.verdict, 'unverifiable', `${name}: a mutation of ${field} must never verify`);
      assert.equal(check.reason, PRECEDENCE[field] || 'bad_signature', `${name}: ${field} is signed, so the bytes fail`);
      // A repudiated record's owner words never render — except `origin`, which the reason sentence names.
      const rendered = side.notes.join(' ');
      assert.ok(!rendered.includes('never force-push'), `${name}: a repudiated record's owner words never render`);
      if (field === 'origin') assert.match(side.notes[0], /no pinned key for /);
      else assert.ok(!rendered.includes(edit), `${name}: the edited words never reach a rendered footnote`);
    }
  }
});

test('the documented precedence types a renamed record as id_mismatch', async () => {
  const w = world();
  fileRuling(w.O, { id: RULING });
  const good = await stapleFromOrigin(w, 'ask_seed', `is ${RULING} in force?`);
  const renamed = { ...good[0], record: { ...good[0].record, id: 'rul_00000000000000ff' } };
  const verdict = verifyEntry(renamed, { citedId: RULING, askId: 'ask_seed', keyFor: (id) => (id === INST_O ? w.O.identity.memberKey : ''), now: AT_MS });
  assert.deepEqual([verdict.verdict, verdict.reason], ['unverifiable', 'id_mismatch']);
});

test('a record stapled for ANOTHER ask is refused as ask_mismatch on both routes', async () => {
  const run = async (route) => {
    const w = world();
    fileRuling(w.O, { id: RULING });
    const lane = routedLane(route, w.machines);
    // A GENUINE, correctly signed record — but bound to ask A, replayed into ask B.
    const forAskA = await stapleFromOrigin(w, 'ask_A', `is ${RULING} in force?`);
    await deliverOver(lane, { ask_id: 'ask_B', to: TARGET, question: `is ${RULING} in force?`, from_ctm_session_id: ASKER, ref_attestations: forAskA });
    const refChecks = refChecksForAsk(w.T, 'ask_B');
    return { refChecks, notes: renderNotes(w.T, `is ${RULING} in force?`, refChecks) };
  };
  const lan = await run(LAN);
  const relayed = await run(relay('up'));
  equivalent({ id: 'replay into another ask' }, lan, relayed);
  for (const side of [lan, relayed]) {
    assert.deepEqual(side.refChecks.map((c) => [c.verdict, c.reason]), [['unverifiable', 'ask_mismatch']]);
    assert.match(side.notes[0], /could not verify \(the record was made for another message\)/);
  }
});

// --- no authority transfers — a verified remote grant is evidence, never a grant --------------

test('a verified remote grant footnote moves no authority — checkGrant still says grant_not_found', async () => {
  // The full reply leg (far-box holds and cites both objects; origin-box verifies them) over the relay.
  const { w, refChecks, notes } = await row6(relay('up'));
  assert.deepEqual(refChecks.map((c) => [c.id, c.verdict]), [[RULING_B, 'verified'], [GRANT, 'verified']], 'the footnotes ARE verified on origin-box…');
  assert.match(notes[0], /— it gives you no approval\./, 'the verified RULING footnote says so in as many words');
  assert.match(notes[1], /it is not your grant\./);
  // …and origin-box's own doors still know nothing about either: a verified record is evidence, never authority.
  const checked = await createGrants({ store: w.O.mutate, db: () => w.O.db, now: () => w.O.now() })
    .checkGrant({ id: GRANT, callerSessionId: ASKER, action: 'git_push' });
  assert.deepEqual([checked.valid, checked.reason], [false, 'grant_not_found']);
  assert.equal(createRulings({ store: w.O.mutate, db: () => w.O.db, now: () => w.O.now() }).readRuling(RULING_B), null, 'origin-box\'s ruling reader never learns it either');
  assert.equal(w.O.row('SELECT id FROM program_grants WHERE id = ?', GRANT), undefined, 'and no row was written by rendering it');
});

// --- 2 s injected relay latency gives the LAN route's result ---------------------------------

test('a 2 s injected relay latency gives the LAN route\'s result (no wall-clock sleep)', async () => {
  const delays = [];
  // The injected clock returns at once and records the ask, so the row never sleeps; the recorded
  // [2000] proves the hop asked for the full latency (no measured-duration assertion).
  const injected = async (ms) => { delays.push(ms); };
  const lan = await row5(LAN);
  const slow = await row5(relay('delayed', { delayMs: 2000, delay: injected }));

  equivalent({ id: '2s relay latency' }, { refChecks: lan.refChecks, notes: lan.notes }, { refChecks: slow.refChecks, notes: slow.notes });
  assert.deepEqual(delays, [2000], 'the relay hop asked the injected delay for the full 2 s');
  assert.equal(slow.lane.hops.length, 1);
});

// --- the meta-check: the comparator itself cannot silently pass --------------------------------------

test('meta: the matrix comparator THROWS when a hostile hop answers a divergent record', () => {
  const row = { id: 'meta divergence' };
  equivalent(row, { refChecks: [{ id: RULING, verdict: 'verified' }] }, { refChecks: [{ id: RULING, verdict: 'verified' }] });
  // A route-only difference (a different url carried it) is NOT a divergence on its own.
  equivalent(row, { refChecks: [], url: DIRECT_URL }, { refChecks: [], url: RELAY_URL });
  // A divergent verdict — the relay's hostile hop let the record through — MUST fail.
  const divergent = { refChecks: [{ id: RULING, verdict: 'unverifiable' }] };
  assert.throws(() => equivalent(row, { refChecks: [{ id: RULING, verdict: 'verified' }] }, divergent), /disagree/);
});
