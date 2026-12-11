'use strict';

// The TWO pure name helpers (`lib/machine-labels.js`) — the label-uniqueness pass ("Name rules")
// and the relay's ambiguity-refusing resolver ("View + resolver") — plus the ONE registry read that
// must show the result.
//
//   Two rows that both published the same default (the HOSTNAME: every instance on a host
//          publishes it until a name is set) list with ONE bare name and a qualifier word on the
//          other (`<name> (old)` — it used to be `<name> (<instanceId>)`) with
//          `baseDisplayName` holding the original label; a name that appears once is left ALONE.
//          Deterministic: the result depends only on the row rank keys — (proven-old, health,
//          lastSeenAt, createdAt, instanceId) — never on arrival or sort order.
//   The labels `listMachines()` serves — the exact read `/api/machines` maps into its response
//          (`lib/api/machines/parts/01-self-hub.js:788-791`) — are DISTINCT per row. Asserted here on
//          the registry read itself, because building a hermetic hub route for this one field would
//          re-test the route, not the label pass (the brief allows this assertion with that note).
//   The resolver: the unit half is `resolveMemberByName` directly; the op half drives the REAL
//          `createRelayOp` (`lib/hub-bridge-ops.js`) here, NOT beside the dialog cases in
//          tests/hub-bridge-ops.test.js — that file sits exactly on the 1500-line cap
//          (lint/file-size.config.json) and this brief forbids raising a ceiling. That case is
//          covered; only its address changed.
//
// Fixtures: invented host/box names and ids only (EXAMPLEHOST, Spare Box, ctm-EXAMPLEHOST-3456,
// dev-trial-6471) — never a real machine name. The `listMachines()` case runs on the cloned-db
// fixture of tests/machine-row-names.test.js / tests/machine-name-persist.test.js; the relay case
// uses the same injected-deps pattern as tests/hub-bridge-ops.test.js (a temp trust file, no socket,
// no wall clock, no ports).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { withClonedDb } = require('./helpers/temp-db');
const { uniqueMachineLabels, relayLabelsOf, memberNameView, resolveMachineRef, resolveMemberByName } = require('../lib/machine-labels');
// The predicate every owner-facing assertion uses — a refusal sentence never carries an id.
const { looksLikeMachineId } = require('@memda/shared/machine-owner-label');
// The impure name adapter that folds `resolveMachineRef` into a routing decision.
const { canonicalTarget, namedRoute } = require('../lib/machine-ref');
const registry = require('../lib/machine-registry');
const hubBridgeAccess = require('../lib/hub-bridge-access');
const { createRelayOp } = require('../lib/hub-bridge-ops');
// The heavy db.js specifier is built with path.join, exactly as tests/machine-row-names.test.js does.
const db = require(path.join(__dirname, '..', 'db.js'));

// The two boxes that collide: one host name, two instances. Ids and names are invented.
const HOST_NAME = 'Z9EXAMPLEX';
const ID_A = 'ctm-EXAMPLEHOST-3456';
const ID_B = 'dev-trial-6471';
const URL_A = 'http://box-a.example:3456';
const URL_B = 'http://box-b.example:3456';
// `upsertMachineRow` refuses a row with no dial url (db/parts/14-record-sync.js:532), so every seeded
// row carries one — this is the hub box itself, whose name appears exactly once.
const URL_HUB = 'http://hub.example:3456';
const UNIQUE_NAME = 'Spare Box';

const { manifestCache } = require('../lib/machine-registry/state');

test.afterEach(() => {
  manifestCache.reset();
  registry._resetMachineRegistryStateForTests();
});

/* ================================================================================================
 * uniqueMachineLabels()
 * ============================================================================================== */

test('two rows sharing a label keep one bare name and get a qualifier word on the other', () => {
  const shared = { instanceId: ID_A, displayName: HOST_NAME };
  const other = { instanceId: ID_B, displayName: HOST_NAME };
  const unique = { instanceId: 'ctm-hub-instance-1', displayName: UNIQUE_NAME };
  const views = [shared, other, unique];

  const returned = uniqueMachineLabels(views);

  assert.equal(returned, views, 'the pass mutates in place and returns the same array');
  // The qualifier is a WORD, never the instance id (which used to leak here). The rank
  // (health, lastSeenAt, createdAt, then instanceId asc) makes ID_A the primary of the pair.
  assert.equal(shared.displayName, HOST_NAME, 'the primary keeps the bare label');
  assert.equal(other.displayName, `${HOST_NAME} (old)`);
  assert.equal(shared.baseDisplayName, HOST_NAME, 'the original label survives on the row');
  assert.equal(other.baseDisplayName, HOST_NAME);
  assert.equal(new Set(views.map((row) => row.displayName)).size, 3, 'no two rows share a label');
  assert.equal(unique.displayName, UNIQUE_NAME, 'a label that appears once is left exactly as it was');
  assert.equal(unique.baseDisplayName, UNIQUE_NAME, '...and still carries a base label (the resolver reads it)');
});

test('the result depends only on (name, instanceId) — order and case never move a label', () => {
  const forward = [{ instanceId: ID_A, displayName: HOST_NAME }, { instanceId: ID_B, displayName: HOST_NAME }];
  const reversed = [{ instanceId: ID_B, displayName: HOST_NAME }, { instanceId: ID_A, displayName: HOST_NAME }];
  uniqueMachineLabels(forward);
  uniqueMachineLabels(reversed);

  const labelOf = (views, id) => views.find((row) => row.instanceId === id).displayName;
  assert.equal(labelOf(forward, ID_A), labelOf(reversed, ID_A));
  assert.equal(labelOf(forward, ID_B), labelOf(reversed, ID_B));
  assert.notEqual(labelOf(forward, ID_A), labelOf(forward, ID_B), 'the two rows never share a label');
});

test('grouping is case- and whitespace-insensitive, and a nameless row falls back to its id host', () => {
  const rows = [
    { instanceId: ID_A, displayName: `${HOST_NAME} ` },
    { instanceId: ID_B, displayName: HOST_NAME.toLowerCase() },
    { instanceId: 'ctm-nameless-1', displayName: '' },
    { instanceId: 'ctm-nameless-2', displayName: '' },
  ];
  uniqueMachineLabels(rows);

  // Group 1 keys on the trimmed, lower-cased name: ID_A (primary, its own spelling) and ID_B (old).
  assert.equal(rows[0].displayName, HOST_NAME, 'the row keeps its own spelling and is the pair’s primary');
  assert.equal(rows[0].baseDisplayName, HOST_NAME, 'the base label is trimmed');
  assert.equal(rows[1].displayName, `${HOST_NAME.toLowerCase()} (old)`);
  assert.equal(rows[1].baseDisplayName, HOST_NAME.toLowerCase());
  // A row with no name at all falls back to the host parsed from its id, never to the id itself.
  assert.equal(rows[2].displayName, 'nameless', 'the id host is the row’s bare label');
  assert.equal(rows[3].displayName, 'nameless (old)');
  assert.equal(rows[2].baseDisplayName, 'nameless');
  assert.equal(new Set(rows.map((row) => row.displayName)).size, 4, 'no two rows share a label');
});

test('a three-way collision disambiguates every member', () => {
  const rows = [
    { instanceId: ID_A, displayName: HOST_NAME },
    { instanceId: ID_B, displayName: HOST_NAME },
    { instanceId: 'ctm-third-3456', displayName: HOST_NAME },
  ];
  uniqueMachineLabels(rows);
  // Rank order is instanceId ascending: ctm-EXAMPLEHOST-3456 (primary), ctm-third-3456, dev-trial-6471.
  assert.deepEqual(rows.map((row) => row.displayName).sort(), [
    HOST_NAME, `${HOST_NAME} (old)`, `${HOST_NAME} (old 2)`,
  ].sort());
  assert.equal(new Set(rows.map((row) => row.displayName)).size, 3, 'no two rows share a label');
});

test('a non-array or malformed input is a no-op, never a throw', () => {
  assert.deepEqual(uniqueMachineLabels(null), []);
  assert.deepEqual(uniqueMachineLabels(undefined), []);
  const mixed = [null, 'nope', { instanceId: ID_A, displayName: UNIQUE_NAME }];
  assert.equal(uniqueMachineLabels(mixed), mixed);
  assert.equal(mixed[2].baseDisplayName, UNIQUE_NAME);
});

/* ================================================================================================
 * The registry read (/api/machines' own source) serves the distinct labels
 * ============================================================================================== */

test('listMachines() — the read /api/machines maps — serves one distinct label per row', async () => {
  await withClonedDb(async () => {
    db.upsertMachineRow({ instanceId: ID_A, displayName: HOST_NAME, url: URL_A, urls: [URL_A] });
    db.upsertMachineRow({ instanceId: ID_B, displayName: HOST_NAME, url: URL_B, urls: [URL_B] });
    db.upsertMachineRow({ instanceId: 'ctm-hub-instance-1', displayName: UNIQUE_NAME, url: URL_HUB, urls: [URL_HUB] });

    // The Machines API serialises exactly this read (`{machines}` from `listMachines()`, mapped field
    // by field at lib/api/machines/parts/01-self-hub.js:788-791), so a distinct `displayName` here IS
    // the distinct label the page and every other API reader renders.
    const { machines } = registry.listMachines({ db });
    const byId = new Map(machines.map((machine) => [machine.instanceId, machine]));

    assert.equal(byId.get(ID_A).displayName, HOST_NAME, 'the primary keeps the bare label');
    assert.equal(byId.get(ID_B).displayName, `${HOST_NAME} (old)`);
    assert.equal(byId.get(ID_A).baseDisplayName, HOST_NAME, 'the base label rides the view for the resolver');
    assert.equal(byId.get(ID_B).baseDisplayName, HOST_NAME);
    assert.equal(byId.get('ctm-hub-instance-1').displayName, UNIQUE_NAME);
    assert.equal(byId.get('ctm-hub-instance-1').baseDisplayName, UNIQUE_NAME);
    assert.equal(new Set(machines.map((machine) => machine.displayName)).size, machines.length,
      'no two rows the API serves can share a label');
  });
});

test('a manifest name (the peer’s own label) is what collides — not only the stored row name', async () => {
  await withClonedDb(async () => {
    // Both boxes answer with the SAME manifest display name; the stored rows differ. The collision
    // must be detected on the LABEL the view renders (the manifest name), never on the raw row.
    db.upsertMachineRow({ instanceId: ID_A, displayName: 'stale-a', url: URL_A, urls: [URL_A] });
    db.upsertMachineRow({ instanceId: ID_B, displayName: 'stale-b', url: URL_B, urls: [URL_B] });
    manifestCache.cacheHost(ID_A, { displayName: UNIQUE_NAME });
    manifestCache.cacheHost(ID_B, { displayName: UNIQUE_NAME });

    const { machines } = registry.listMachines({ db });
    const byId = new Map(machines.map((machine) => [machine.instanceId, machine]));
    assert.equal(byId.get(ID_A).displayName, UNIQUE_NAME, 'the manifest name is the label, and the primary keeps it');
    assert.equal(byId.get(ID_B).displayName, `${UNIQUE_NAME} (old)`);
    assert.equal(byId.get(ID_A).baseDisplayName, UNIQUE_NAME);
    assert.notEqual(byId.get(ID_A).displayName, byId.get(ID_B).displayName, 'the pair is still disambiguated');
  });
});

/* ================================================================================================
 * (unit half) — resolveMemberByName()
 * ============================================================================================== */

const POOL = [
  { instanceId: ID_A, displayName: `${HOST_NAME} (${ID_A})`, baseDisplayName: HOST_NAME, enabled: true },
  { instanceId: ID_B, displayName: `${HOST_NAME} (${ID_B})`, baseDisplayName: HOST_NAME, enabled: true },
  { instanceId: 'ctm-hub-instance-1', displayName: UNIQUE_NAME, baseDisplayName: UNIQUE_NAME, enabled: true },
];

test('the instance id resolves exactly; the unique base name resolves to its row', () => {
  assert.equal(resolveMemberByName(POOL, ID_A).row.instanceId, ID_A);
  assert.equal(resolveMemberByName(POOL, ID_B).row.instanceId, ID_B);
  assert.equal(resolveMemberByName(POOL, UNIQUE_NAME).row.instanceId, 'ctm-hub-instance-1');
  assert.equal(resolveMemberByName(POOL, UNIQUE_NAME.toLowerCase()).row.instanceId, 'ctm-hub-instance-1',
    'a unique label matches case-insensitively');
});

test('the disambiguated label resolves to exactly that row, ahead of the base label', () => {
  assert.equal(resolveMemberByName(POOL, `${HOST_NAME} (${ID_B})`).row.instanceId, ID_B);
  assert.equal(resolveMemberByName(POOL, `${HOST_NAME} (${ID_A})`.toLowerCase()).row.instanceId, ID_A);
});

test('a bare name shared by two members is machine_ambiguous, naming every label', () => {
  const resolved = resolveMemberByName(POOL, HOST_NAME);
  assert.equal(resolved.row, undefined);
  assert.equal(resolved.code, 'machine_ambiguous');
  // The message names each row by its LABEL and a liveness word — never its id; the
  // ids a caller may retry with stay in the machine-readable `candidates` field (asserted below).
  assert.equal(resolved.message,
    `'${HOST_NAME}' matches 2 pool members: ${HOST_NAME} (live), ${HOST_NAME} (live); name one by its label`);
  assert.equal(/ctm-|MCowBQYD/.test(resolved.message), false);
});

test('the ambiguity refusal carries the candidate ids in a DATA field, not the message', () => {
  const resolved = resolveMachineRef(POOL, HOST_NAME);
  assert.equal(resolved.code, 'machine_ambiguous');
  // Each row's earlier label embedded its id (`Z9EXAMPLEX (ctm-EXAMPLEHOST-3456)`, `Z9EXAMPLEX
  // (dev-trial-6471)`), so the refusal falls back to the base name — the ids live here, in the data.
  assert.deepEqual(resolved.candidates, [
    { instanceId: ID_A, label: HOST_NAME, role: '' },
    { instanceId: ID_B, label: HOST_NAME, role: '' },
  ]);
});

test('an earlier label that embeds an id is never printed — not even a non-`ctm-` id', () => {
  // The old producer appended `(<instanceId>)` to a colliding label, and ID_B is not
  // ctm-shaped, so the guard cannot be "contains ctm-"; it must recognise the id itself.
  const legacy = [
    { instanceId: ID_A, displayName: `${HOST_NAME} (${ID_A})`, baseDisplayName: HOST_NAME },
    { instanceId: ID_B, displayName: `${HOST_NAME} (${ID_B})`, baseDisplayName: HOST_NAME },
  ];
  const ambiguous = resolveMachineRef(legacy, HOST_NAME);
  assert.equal(ambiguous.code, 'machine_ambiguous');
  assert.equal(ambiguous.message, `'${HOST_NAME}' matches 2 pool members: ${HOST_NAME} (live), ${HOST_NAME} (live); name one by its label`);
  assert.equal(/ctm-|MCowBQYD|EXAMPLEHOST|dev-trial-6471/.test(ambiguous.message), false, 'no id in the message');
  const unknown = resolveMachineRef(legacy, 'No Such Box');
  assert.equal(unknown.code, 'machine_unknown');
  assert.equal(unknown.message, `no pool member matches 'No Such Box' (members: ${HOST_NAME}, ${HOST_NAME})`);
  assert.equal(/ctm-|MCowBQYD|EXAMPLEHOST|dev-trial-6471/.test(unknown.message), false, 'no id in the message');
});

test('rows that never ran the name pass behave as if baseDisplayName === displayName', () => {
  const raw = [
    { instanceId: ID_A, displayName: HOST_NAME },
    { instanceId: ID_B, displayName: HOST_NAME },
    { instanceId: 'ctm-hub-instance-1', displayName: UNIQUE_NAME },
  ];
  const shared = resolveMemberByName(raw, HOST_NAME);
  assert.equal(shared.code, 'machine_ambiguous', 'the same refusal an unlabelled raw roster must produce');
  assert.equal(shared.message, `'${HOST_NAME}' matches 2 pool members: ${HOST_NAME} (live), ${HOST_NAME} (live); name one by its label`);
  assert.equal(resolveMemberByName(raw, UNIQUE_NAME).row.instanceId, 'ctm-hub-instance-1');
  assert.equal(resolveMemberByName(raw, ID_B).row.instanceId, ID_B);
});

test('two members whose labels COLLIDE are listed by label + liveness, with the ids in `candidates`', () => {
  // The live "Twin"/"Twin" case: both rows render the SAME label. The refusal forbids printing the
  // ids, so the refusal names the two labels and carries the ids in `candidates` for a retry; a set of
  // DISTINCT labels renders as itself.
  const colliding = resolveMachineRef([
    { instanceId: 'twin-1', displayName: 'Twin' },
    { instanceId: 'twin-2', displayName: 'Twin' },
  ], 'Twin');
  assert.equal(colliding.code, 'machine_ambiguous');
  assert.equal(colliding.message, "'Twin' matches 2 pool members: Twin (live), Twin (live); name one by its label");
  assert.equal(/ctm-|MCowBQYD|twin-1|twin-2/.test(colliding.message), false, 'no id in the message text');
  assert.deepEqual(colliding.candidates.map((c) => c.instanceId), ['twin-1', 'twin-2']);

  const distinct = resolveMemberByName([
    { instanceId: 'twin-1', displayName: 'Twin One', baseDisplayName: 'Twin' },
    { instanceId: 'twin-2', displayName: 'Twin Two', baseDisplayName: 'Twin' },
  ], 'Twin');
  assert.equal(distinct.code, 'machine_ambiguous');
  assert.equal(distinct.message, "'Twin' matches 2 pool members: Twin One (live), Twin Two (live); name one by its label");
});

test('a policy-qualified label is not decorated twice, and a stale row reads (old)', () => {
  // The production shape: a shared BASE name with distinct qualifier words. The candidate fact is the
  // MERGED form (the `(live)`/`(old)` word + the reachability state words): a label the
  // policy already qualified is not stuttered into `… (old) (old)` — its state words follow in their
  // own group — and the row the pool has not qualified gets the `(live)` word. No id is printed.
  const resolved = resolveMemberByName([
    { instanceId: ID_A, displayName: `${HOST_NAME} Two`, baseDisplayName: HOST_NAME, health: 'reachable', labelRole: 'primary' },
    { instanceId: ID_B, displayName: `${HOST_NAME} (old)`, baseDisplayName: HOST_NAME, health: 'unreachable', labelRole: 'old' },
  ], HOST_NAME);
  assert.equal(resolved.code, 'machine_ambiguous');
  assert.equal(resolved.message,
    `'${HOST_NAME}' matches 2 pool members: ${HOST_NAME} Two (live, reachable), ${HOST_NAME} (old) (unreachable); name one by its label`);
  assert.equal(/ctm-|MCowBQYD|EXAMPLEHOST|dev-trial-6471/.test(resolved.message), false, 'no id in the message text');
  assert.equal(looksLikeMachineId(HOST_NAME), false, 'the label the message quotes is a name, never an id');
});

test('a row whose url now answers a DIFFERENT box is machine_replaced, named by LABEL with the ids in data fields', () => {
  // The rotated peer: the row is pinned to box-old, but its url last answered as box-new. Dialling
  // box-old can only fail, so the refusal names the replacement instead of handing back a dead row.
  const rows = [{
    instanceId: 'box-old', displayName: 'old', url: 'http://box-old:3556',
    health: 'unreachable', healthDetail: 'identity_changed', lastSeenAt: Date.UTC(2026, 0, 2),
    peer: { observedInstanceId: 'box-new', observedAt: Date.UTC(2026, 0, 2) },
  }];
  const raw = resolveMachineRef(rows, 'box-old');
  assert.equal(raw.row, undefined);
  assert.equal(raw.code, 'machine_replaced');
  // The sentence names both rows by LABEL. The successor here is no pool row, so it reads the
  // ONE policy's word for a peer this machine holds no row for (`another machine`) — never its id.
  assert.equal(raw.message, 'old changed identity; it now answers as another machine');
  assert.equal(looksLikeMachineId(raw.message), false, 'no id in the owner-facing sentence');
  // The ids a caller needs to retry ride the DATA fields, never the sentence.
  assert.equal(raw.instanceId, 'box-old');
  assert.equal(raw.replacedBy, 'box-new');
  // resolveMemberByName is the relay's pure entry: the same sentence, the data fields dropped.
  const refusal = resolveMemberByName(rows, 'box-old');
  assert.equal(refusal.row, undefined);
  assert.equal(refusal.code, 'machine_replaced');
  assert.equal(refusal.message, raw.message);
  // The new id is not itself a pool member here: the refusal NAMES it in the data, it does not invent a
  // row, so asking for box-new is still machine_unknown (the caller gets a real instruction, not a phantom).
  assert.equal(resolveMemberByName(rows, 'box-new').code, 'machine_unknown');

  // A mismatch with NO answering id names no replacement: nothing to say "use", so the row resolves
  // exactly as before — never a machine_replaced pointing at an empty target.
  assert.equal(
    resolveMemberByName([{ instanceId: 'box-old', displayName: 'old', healthDetail: 'identity_changed' }], 'box-old').row.instanceId,
    'box-old',
  );
  // A row at rest is untouched: only healthDetail === 'identity_changed' triggers the refusal.
  assert.equal(
    resolveMemberByName([{ instanceId: 'box-old', displayName: 'old', health: 'reachable', healthDetail: '' }], 'box-old').row.instanceId,
    'box-old',
  );
});

test('an ambiguous name over rows that carry health state lists each candidate by LABEL and state', () => {
  // Two rows collide on the label `Twin`; both carry health state, so the refusal must be actionable:
  // each candidate by its LABEL, its `(live)`/`(old)` word and its health/detail, and when it was last
  // seen. The predicate forbids the id here — it stays in the machine-readable `candidates` field.
  const rows = [
    { instanceId: 'twin-1', displayName: 'Twin', health: 'unreachable', healthDetail: 'machine_unreachable', lastSeenAt: Date.UTC(2026, 0, 2) },
    { instanceId: 'twin-2', displayName: 'Twin', health: 'reachable', healthDetail: '', lastSeenAt: Date.UTC(2026, 0, 3) },
  ];
  const raw = resolveMachineRef(rows, 'Twin');
  assert.equal(raw.code, 'machine_ambiguous');
  assert.equal(raw.message,
    "'Twin' matches 2 pool members: "
    + 'Twin (old, unreachable/machine_unreachable, last seen 2026-01-02T00:00:00.000Z), '
    + 'Twin (live, reachable, last seen 2026-01-03T00:00:00.000Z); name one by its label');
  // `looksLikeMachineId` is asserted on the LABEL — the predicate's real subject — not on the whole sentence: the
  // sentence carries the state pair `unreachable/machine_unreachable`, and `looksLikeMachineId` reads
  // ANY `/` as id-shaped. That is the repo's own convention for a sentence carrying a path or a
  // `health/detail` pair (tests/disk-reaper-job.test.js:500, tests/coding-prompts.test.js:777); the
  // message itself is pinned to the exact ids it must NOT carry (no `ctm-`).
  for (const candidate of raw.candidates) {
    assert.equal(looksLikeMachineId(candidate.label), false, `no id-shaped label in "${candidate.label}"`);
  }
  assert.equal(/ctm-|MCowBQYD|twin-1|twin-2/.test(raw.message), false, 'no id in the owner-facing sentence');
  assert.deepEqual(raw.candidates.map((c) => c.instanceId), ['twin-1', 'twin-2'], 'the ids ride the data field');
  const refusal = resolveMemberByName(rows, 'Twin');
  assert.equal(refusal.message, raw.message);

  // A candidate that has ROTATED shows the identity-change STATE, never the id it now answers as.
  const rotated = resolveMemberByName([
    { instanceId: 'twin-1', displayName: 'Twin', health: 'unreachable', healthDetail: 'identity_changed', peer: { observedInstanceId: 'twin-9' } },
    { instanceId: 'twin-2', displayName: 'Twin', health: 'reachable', lastSeenAt: Date.UTC(2026, 0, 3) },
  ], 'Twin');
  assert.equal(rotated.code, 'machine_ambiguous');
  assert.match(rotated.message, /Twin \(old, identity_changed\)/);
  assert.equal(looksLikeMachineId(rotated.message), false, 'the rotated target is not printed either');
});

test('canonicalTarget/namedRoute pass a machine_replaced refusal through — known() must not turn it into an ok route', () => {
  const rows = [{
    instanceId: 'box-old', displayName: 'old', url: 'http://box-old:3556',
    health: 'unreachable', healthDetail: 'identity_changed', peer: { observedInstanceId: 'box-new' },
  }];
  // `known()` says the stale id IS a pool member — exactly the case that used to become
  // `{ok:true, instanceId:'box-old', via:'pool_id'}` and be dialled.
  const deps = { rows: () => rows, hubs: () => [], self: () => null, known: (id) => id === 'box-old' };
  const ref = canonicalTarget('box-old', deps);
  assert.equal(ref.ok, false, 'a replaced id is never an ok route');
  assert.equal(ref.code, 'machine_replaced');
  assert.match(ref.message, /^old changed identity; it now answers as another machine$/);
  assert.equal(looksLikeMachineId(ref.message), false, 'no id in the owner-facing sentence');

  // The namedRoute fold answers the refusal NOW instead of returning null (continue to a lane).
  const route = namedRoute(ref, 1, 'box-old');
  assert.ok(route && route.resolve, 'a replaced refusal resolves immediately');
  assert.equal(route.resolve.ok, false);
  assert.equal(route.resolve.error.code, 'machine_replaced');
  assert.equal(route.resolve.error.message, ref.message);

  // The pool_id fallback itself is unchanged for a plain machine_unknown id.
  const unknown = canonicalTarget('box-elsewhere', { rows: () => rows, hubs: () => [], known: (id) => id === 'box-elsewhere' });
  assert.deepEqual(unknown, { ok: true, instanceId: 'box-elsewhere', via: 'pool_id' });
});

/* ================================================================================================
 * A LIVE member wins a label tie
 *
 * The measured incident shape: a display name belongs both to a stale registry row (old id, its probe
 * last saw the new id answer) and to the CONNECTED hub link under the machine's new id. `canonicalTarget`
 * marks the connected candidate (machine-ref.js `_rowSet`), and `resolveMachineRef`'s rule resolves
 * the name to that live member, naming the stale ids it skipped in `resolved_from`.
 * ============================================================================================== */

const D4_LABEL = 'Box Alpha';
const D4_OLD_ID = 'ctm-alpha-old-3456';
const D4_NEW_ID = 'ctm-alpha-new-3456';

/** The incident shape: one stale registry row (old id) + the CONNECTED hub link under the new id. */
function d4Deps(overrides = {}) {
  const stale = {
    instanceId: D4_OLD_ID, displayName: D4_LABEL, baseDisplayName: D4_LABEL,
    health: 'unreachable', healthDetail: 'identity_changed', peer: { observedInstanceId: D4_NEW_ID },
  };
  return {
    rows: () => [stale],
    hubs: () => [{ hubInstanceId: D4_NEW_ID, hubDisplayName: D4_LABEL }],
    self: () => null,
    ...overrides,
  };
}

test('a name matching a stale row + one CONNECTED member resolves to the live id, resolved_from naming the stale id', () => {
  const ref = canonicalTarget(D4_LABEL, d4Deps());
  assert.deepEqual(ref, { ok: true, instanceId: D4_NEW_ID, via: 'display', resolved_from: [D4_OLD_ID] });
  // namedRoute keeps resolved_from so the caller can log why the name mapped to the live id.
  assert.deepEqual(namedRoute(ref, 1, D4_LABEL), { instanceId: D4_NEW_ID, resolved_from: [D4_OLD_ID] });
});

test('a case-folded name resolves the same live member (the match is case-insensitive)', () => {
  assert.deepEqual(canonicalTarget(D4_LABEL.toUpperCase(), d4Deps()), {
    ok: true, instanceId: D4_NEW_ID, via: 'display', resolved_from: [D4_OLD_ID],
  });
});

test('the BASE label of two id-suffixed rows resolves to the connected row, resolved_from naming the stale id', () => {
  // Both rows already carry their disambiguated display label; only the base label collides, so the tie
  // is decided at step 3. The connected row is the NEW id's own registry row, which `_rowSet` marks
  // because its id is a connected hub's id.
  const stale = {
    instanceId: D4_OLD_ID, displayName: `${D4_LABEL} (${D4_OLD_ID})`, baseDisplayName: D4_LABEL,
    healthDetail: 'identity_changed', peer: { observedInstanceId: D4_NEW_ID },
  };
  const live = { instanceId: D4_NEW_ID, displayName: `${D4_LABEL} (${D4_NEW_ID})`, baseDisplayName: D4_LABEL };
  const deps = {
    rows: () => [stale, live],
    hubs: () => [{ hubInstanceId: D4_NEW_ID, hubDisplayName: `${D4_LABEL} (${D4_NEW_ID})` }],
    self: () => null,
  };
  assert.deepEqual(canonicalTarget(D4_LABEL, deps), {
    ok: true, instanceId: D4_NEW_ID, via: 'base', resolved_from: [D4_OLD_ID],
  });
  // resolveMemberByName (the relay's pure entry) carries the same additive `resolved_from`.
  const member = resolveMemberByName([stale, { ...live, connected: true }], D4_LABEL);
  assert.equal(member.row.instanceId, D4_NEW_ID);
  assert.deepEqual(member.resolved_from, [D4_OLD_ID]);
});

test('a `superseded` row also yields to the one connected member', () => {
  const stale = {
    instanceId: D4_OLD_ID, displayName: D4_LABEL, baseDisplayName: D4_LABEL, healthDetail: 'superseded',
  };
  const ref = canonicalTarget(D4_LABEL, d4Deps({ rows: () => [stale] }));
  assert.deepEqual(ref, { ok: true, instanceId: D4_NEW_ID, via: 'display', resolved_from: [D4_OLD_ID] });
});

test('a name matching TWO CONNECTED ids stays machine_ambiguous, each candidate by LABEL and connected state', () => {
  const deps = {
    rows: () => [],
    hubs: () => [
      { hubInstanceId: 'ctm-twin-a-3456', hubDisplayName: 'Twin Box' },
      { hubInstanceId: 'ctm-twin-b-3456', hubDisplayName: 'Twin Box' },
    ],
    self: () => null,
  };
  const refusal = canonicalTarget('Twin Box', deps);
  assert.equal(refusal.ok, false);
  assert.equal(refusal.code, 'machine_ambiguous');
  // `_rowSet` marks both hub links `connected`, and the refusal lists the colliding LABEL
  // twice with that state — never the two ids.
  assert.equal(refusal.message,
    "'Twin Box' matches 2 pool members: Twin Box (live, connected), Twin Box (live, connected); name one by its label");
  assert.equal(looksLikeMachineId(refusal.message), false, 'no id in the owner-facing sentence');
  // The ids a caller retries with ride the resolver's data field, on the same marked rows.
  const rows = [
    { instanceId: 'ctm-twin-a-3456', displayName: 'Twin Box', connected: true },
    { instanceId: 'ctm-twin-b-3456', displayName: 'Twin Box', connected: true },
  ];
  assert.deepEqual(resolveMachineRef(rows, 'Twin Box').candidates.map((c) => c.instanceId),
    ['ctm-twin-a-3456', 'ctm-twin-b-3456']);
});

test('a connected member + a plain UNREACHABLE row stays machine_ambiguous (only replaced/superseded rows yield)', () => {
  const plain = {
    instanceId: 'ctm-dead-3456', displayName: D4_LABEL, baseDisplayName: D4_LABEL,
    health: 'unreachable', healthDetail: 'machine_unreachable',
  };
  const refusal = canonicalTarget(D4_LABEL, d4Deps({ rows: () => [plain] }));
  assert.equal(refusal.ok, false);
  assert.equal(refusal.code, 'machine_ambiguous');
  assert.equal(refusal.message,
    `'${D4_LABEL}' matches 2 pool members: ${D4_LABEL} (old, unreachable/machine_unreachable), ${D4_LABEL} (live, connected); name one by its label`);
  // `looksLikeMachineId` is asserted on the LABEL (the predicate's real subject): the sentence carries the state pair
  // `unreachable/machine_unreachable` and `looksLikeMachineId` reads ANY `/` as id-shaped — the repo's
  // own convention for a sentence with a path or a `health/detail` pair (tests/disk-reaper-job.test.js:500,
  // tests/coding-prompts.test.js:777). The adapter drops `candidates`, so the pure resolver is asked for
  // the same name space to reach the labels (`_rowSet` merges the registry row then the connected hub).
  const pure = resolveMachineRef([plain, { instanceId: D4_NEW_ID, displayName: D4_LABEL, connected: true }], D4_LABEL);
  assert.equal(pure.message, refusal.message, 'the adapter passes the pure sentence through unchanged');
  for (const candidate of pure.candidates) {
    assert.equal(looksLikeMachineId(candidate.label), false, `no id-shaped label in "${candidate.label}"`);
  }
  assert.equal(/ctm-|MCowBQYD|ctm-dead-3456|ctm-alpha-new-3456/.test(refusal.message), false, 'no id in the owner-facing sentence');
});

test('probe: a tie with NO connected candidate stays machine_ambiguous (the rule needs exactly one)', () => {
  const rows = [
    { instanceId: D4_OLD_ID, displayName: D4_LABEL, baseDisplayName: D4_LABEL, healthDetail: 'identity_changed' },
    { instanceId: 'ctm-alpha-old2-3456', displayName: D4_LABEL, baseDisplayName: D4_LABEL, healthDetail: 'superseded' },
  ];
  const refusal = canonicalTarget(D4_LABEL, { rows: () => rows, hubs: () => [], self: () => null });
  assert.equal(refusal.ok, false);
  assert.equal(refusal.code, 'machine_ambiguous');
});

test('probe: one connected + one stale + one plain row stays machine_ambiguous (EVERY other row must be stale)', () => {
  const rows = [
    { instanceId: D4_OLD_ID, displayName: D4_LABEL, baseDisplayName: D4_LABEL, healthDetail: 'identity_changed' },
    { instanceId: 'ctm-alpha-plain-3456', displayName: D4_LABEL, baseDisplayName: D4_LABEL, health: 'reachable' },
  ];
  const refusal = canonicalTarget(D4_LABEL, d4Deps({ rows: () => rows }));
  assert.equal(refusal.ok, false);
  assert.equal(refusal.code, 'machine_ambiguous');
});

test('an exact old id still answers machine_replaced even beside the connected hub link', () => {
  // The successor is the connected hub link, whose own LABEL is what the sentence names.
  const ref = canonicalTarget(D4_OLD_ID, d4Deps({
    hubs: () => [{ hubInstanceId: D4_NEW_ID, hubDisplayName: 'Box Alpha New' }],
  }));
  assert.equal(ref.ok, false);
  assert.equal(ref.code, 'machine_replaced');
  assert.equal(ref.message, `${D4_LABEL} changed identity; it now answers as Box Alpha New`);
  assert.equal(looksLikeMachineId(ref.message), false, 'no id in the owner-facing sentence');
  // The ids ride the resolver's data fields: the stale id the caller asked for, and the one that
  // actually answered, so a tool caller can still retry.
  const raw = resolveMachineRef([
    { instanceId: D4_OLD_ID, displayName: D4_LABEL, baseDisplayName: D4_LABEL, healthDetail: 'identity_changed', peer: { observedInstanceId: D4_NEW_ID } },
    { instanceId: D4_NEW_ID, displayName: 'Box Alpha New', connected: true },
  ], D4_OLD_ID);
  assert.equal(raw.instanceId, D4_OLD_ID);
  assert.equal(raw.replacedBy, D4_NEW_ID);
  const route = namedRoute(ref, 1, D4_OLD_ID);
  assert.ok(route && route.resolve, 'a replaced refusal resolves immediately');
  assert.equal(route.resolve.error.code, 'machine_replaced');
});

test('probe: marking a registry row connected never mutates the caller’s row object', () => {
  const liveRow = { instanceId: D4_NEW_ID, displayName: D4_LABEL, baseDisplayName: D4_LABEL };
  const deps = {
    rows: () => [liveRow],
    hubs: () => [{ hubInstanceId: D4_NEW_ID, hubDisplayName: D4_LABEL }],
    self: () => null,
  };
  assert.deepEqual(canonicalTarget(D4_LABEL, deps), { ok: true, instanceId: D4_NEW_ID, via: 'display' });
  assert.equal('connected' in liveRow, false, 'the resolver reads the row, never writes `connected` back');
});

test('a name no member carries is machine_unknown, naming every member', () => {
  const resolved = resolveMemberByName(POOL, 'No Such Box');
  assert.equal(resolved.code, 'machine_unknown');
  assert.equal(resolved.message,
    `no pool member matches 'No Such Box' (members: ${HOST_NAME}, ${HOST_NAME}, ${UNIQUE_NAME})`);
  assert.equal(/ctm-|MCowBQYD/.test(resolved.message), false);
});

test('an empty name matches nothing (never a nameless row), and blank rows are skipped', () => {
  const pool = [{ instanceId: ID_A, displayName: '' }, null, { instanceId: ID_B, displayName: UNIQUE_NAME }];
  const resolved = resolveMemberByName(pool, '   ');
  assert.equal(resolved.code, 'machine_unknown');
  // A row whose name ladder yields nothing reads as the fixed word, never its id.
  assert.equal(resolved.message, `no pool member matches '' (members: another machine, ${UNIQUE_NAME})`);
  assert.equal(resolveMemberByName(null, ID_B).code, 'machine_unknown');
});

/* ================================================================================================
 * (op half) — the REAL relay op refuses an ambiguous name
 * ============================================================================================== */

const ACTOR_ID = 'ctm-box-a';
const SPARE_ID = 'ctm-spare-3456';
const CALL_CTX = { machineInstanceId: ACTOR_ID, callerSessionId: 'caller-session-1' };
// The rows AS THE REGISTRY SERVES THEM (the name pass already ran): the disambiguated label plus its base.
const SHARED_ROWS = [
  { instanceId: ACTOR_ID, displayName: 'box-a', baseDisplayName: 'box-a', enabled: true },
  { instanceId: ID_A, displayName: `${HOST_NAME} (${ID_A})`, baseDisplayName: HOST_NAME, enabled: true },
  { instanceId: ID_B, displayName: `${HOST_NAME} (${ID_B})`, baseDisplayName: HOST_NAME, enabled: true },
  { instanceId: SPARE_ID, displayName: UNIQUE_NAME, baseDisplayName: UNIQUE_NAME, enabled: true },
];

let relayRoot = '';

/** The relay op's injected deps: a recording forward, a recording local seam, a fixed registry. */
function relayDeps(rows) {
  const forwardCalls = [];
  const forward = async (request) => {
    forwardCalls.push(request);
    return { ok: true, status: 200, text: JSON.stringify({ ok: true, result: { ran: 'on-target' } }) };
  };
  forward.calls = forwardCalls;
  return {
    machineRows: () => rows,
    selfInstanceId: () => 'ctm-hub-instance-1',
    forward,
    runLocalOp: async () => ({ ok: true, result: { ran: 'locally' } }),
    access: hubBridgeAccess,
  };
}

test.before(() => {
  relayRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-machine-labels-relay-'));
});

test.after(() => {
  hubBridgeAccess._resetForTests();
  if (relayRoot) fs.rmSync(relayRoot, { recursive: true, force: true });
});

test.beforeEach(() => {
  fs.rmSync(path.join(relayRoot, hubBridgeAccess.TRUST_FILE), { force: true });
  hubBridgeAccess._resetForTests();
  hubBridgeAccess.configure({ dataDir: relayRoot, now: () => 1_700_000_000_000, randomUUID: () => 'pending-4c' });
});

test('relay finds an ambiguous bare name machine_ambiguous, and never dials it', async () => {
  await hubBridgeAccess.writeTrust({ default: 'ask', machines: { [ACTOR_ID]: 'always', [ID_A]: 'always', [ID_B]: 'always' } });
  const deps = relayDeps(SHARED_ROWS);
  const op = createRelayOp('exec', 'exec', deps);

  await assert.rejects(() => op.run({ target: HOST_NAME, args: { command: 'hostname' } }, CALL_CTX), (error) => {
    assert.equal(error.code, 'machine_ambiguous');
    // Labels + liveness, never an id.
    assert.equal(error.message, `'${HOST_NAME}' matches 2 pool members: `
      + `${HOST_NAME} (live), ${HOST_NAME} (live); name one by its label`);
    assert.equal(/ctm-|MCowBQYD/.test(error.message), false);
    return true;
  });
  assert.equal(deps.forward.calls.length, 0, 'an ambiguous name is never dialled');
});

test('relay resolves the full label and the instance id to that one row', async () => {
  await hubBridgeAccess.writeTrust({
    default: 'ask', machines: { [ACTOR_ID]: 'always', [ID_A]: 'always', [ID_B]: 'always', [SPARE_ID]: 'always' },
  });
  // The caller is still never relayed to, and a name that appears once is unchanged.
  const cases = [
    [`${HOST_NAME} (${ID_B})`, ID_B],
    [`${HOST_NAME} (${ID_A})`.toLowerCase(), ID_A],
    [ID_B, ID_B],
    [UNIQUE_NAME, SPARE_ID],
  ];
  for (const [target, expectedId] of cases) {
    const deps = relayDeps(SHARED_ROWS);
    const op = createRelayOp('exec', 'exec', deps);
    await op.run({ target, args: { command: 'hostname' } }, CALL_CTX);
    assert.equal(deps.forward.calls.length, 1, `target ${JSON.stringify(target)} resolves`);
    assert.equal(deps.forward.calls[0].machine.instanceId, expectedId);
  }
});

test('relay refuses a shared name from a raw roster that never ran the name pass', async () => {
  await hubBridgeAccess.writeTrust({ default: 'ask', machines: { [ACTOR_ID]: 'always', [ID_B]: 'always' } });
  // No `baseDisplayName` at all: the row behaves as if the base label IS its display label, so the two
  // identical raw names collide exactly as the suffixed pair does.
  const deps = relayDeps([
    { instanceId: ACTOR_ID, displayName: 'box-a', enabled: true },
    { instanceId: ID_A, displayName: HOST_NAME, enabled: true },
    { instanceId: ID_B, displayName: HOST_NAME, enabled: true },
  ]);
  const op = createRelayOp('exec', 'exec', deps);
  await assert.rejects(() => op.run({ target: HOST_NAME, args: {} }, CALL_CTX), (error) => {
    assert.equal(error.code, 'machine_ambiguous');
    assert.equal(error.message, `'${HOST_NAME}' matches 2 pool members: ${HOST_NAME} (live), ${HOST_NAME} (live); name one by its label`);
    assert.equal(/ctm-|MCowBQYD/.test(error.message), false);
    return true;
  });
  assert.equal(deps.forward.calls.length, 0);
});

/* ================================================================================================
 * One machine-name resolver: the relay LABEL of an origin, and resolveMachineRef
 * ============================================================================================== */

const RELAY_ID = 'ctm-origin-box-3456';
const RELAY_LABEL = 'origin';
const RELAY_ORIGIN = 'https://origin.relay.test';
const COORD_ID = 'ctm-coord-box-3456';
const PLAIN_ID = 'ctm-plain-box-3456';
// The caller's own machine, as a caller that passes `opts.self` sees it.
const SELF = { instanceId: 'ctm-self-box-3456', displayName: 'self-box', relayOrigins: ['https://self.relay.test'] };

test('relayLabelsOf takes the first host label of each https origin, de-duped and lower-cased', () => {
  const row = {
    instanceId: RELAY_ID,
    displayName: 'origin-box',
    peer: {
      relayOrigins: [
        RELAY_ORIGIN,
        'https://Origin.relay.test',      // same label, different case -> de-duped
        'https://alt.relay.test',          // a second label, kept in order
        'http://plain.relay.test',         // non-https -> skipped
        'not-a-url',                       // unparseable -> skipped
        null,                              // non-string -> skipped
        42,                                // non-string -> skipped
        '',                                // empty label -> skipped
      ],
    },
  };
  assert.deepEqual(relayLabelsOf(row), ['origin', 'alt']);
  assert.deepEqual(relayLabelsOf(row, { excludeLabels: ['ORIGIN'] }), ['alt'], 'exclusion is case-insensitive');
  assert.deepEqual(relayLabelsOf({ relayOrigins: ['https://bare.relay.test'] }), ['bare'], 'a top-level relayOrigins is read too');
  assert.deepEqual(relayLabelsOf(null), []);
  assert.deepEqual(relayLabelsOf({ peer: { relayOrigins: 'nope' } }), []);
});

test('a relay label resolves to its row at step 4, case-insensitively', () => {
  const rows = [{ instanceId: RELAY_ID, displayName: 'origin-box', peer: { relayOrigins: [RELAY_ORIGIN] } }];
  const resolved = resolveMachineRef(rows, RELAY_LABEL);
  assert.equal(resolved.row.instanceId, RELAY_ID);
  assert.equal(resolved.via, 'relay_label');
  assert.equal(resolveMachineRef(rows, RELAY_LABEL.toUpperCase()).row.instanceId, RELAY_ID);
  // ...and the relay's own view resolves it too (two-arg caller unchanged in shape).
  assert.equal(resolveMemberByName(rows, RELAY_LABEL).row.instanceId, RELAY_ID);
});

test('the word "Coordinator" resolves to opts.coordinatorId at step 5', () => {
  const rows = [
    { instanceId: RELAY_ID, displayName: 'origin-box' },
    { instanceId: COORD_ID, displayName: 'coord-box' },
  ];
  const resolved = resolveMachineRef(rows, 'Coordinator', { coordinatorId: COORD_ID });
  assert.equal(resolved.row.instanceId, COORD_ID);
  assert.equal(resolved.via, 'role');
  // with no coordinatorId the role word is not a name at all.
  assert.equal(resolveMachineRef(rows, 'coordinator').code, 'machine_unknown');
});

test('a member whose display name is "coordinator" wins at step 2 over the role word', () => {
  const rows = [
    { instanceId: RELAY_ID, displayName: 'coordinator' },
    { instanceId: COORD_ID, displayName: 'coord-box' },
  ];
  const resolved = resolveMachineRef(rows, 'Coordinator', { coordinatorId: COORD_ID });
  assert.equal(resolved.row.instanceId, RELAY_ID);
  assert.equal(resolved.via, 'display');
});

test('a caller naming itself resolves to {self:true} by id, name or relay label', () => {
  const rows = [{ instanceId: PLAIN_ID, displayName: 'plain-box' }];
  const cases = [[SELF.instanceId, 'id'], ['self-box', 'display'], ['SELF', 'relay_label']];
  for (const [wanted, via] of cases) {
    const resolved = resolveMachineRef(rows, wanted, { self: SELF });
    assert.equal(resolved.self, true, `${wanted} is self`);
    assert.equal(resolved.via, via);
    assert.equal(resolved.row, undefined, 'a self match carries no row');
  }
  // The relay's view maps a self match to the caller refusal (only reachable when opts.self is passed).
  assert.deepEqual(resolveMemberByName(rows, 'self-box', { self: SELF }), {
    code: 'relay_target_is_caller',
    message: "'self-box' is the calling machine; run it locally with Bash/Read",
  });
});

test('two rows sharing a relay label are machine_ambiguous, naming both labels', () => {
  const rows = [
    { instanceId: RELAY_ID, displayName: 'origin-a', peer: { relayOrigins: [RELAY_ORIGIN] } },
    { instanceId: 'ctm-origin-box-3457', displayName: 'origin-b', peer: { relayOrigins: [RELAY_ORIGIN] } },
  ];
  const resolved = resolveMachineRef(rows, RELAY_LABEL);
  assert.equal(resolved.row, undefined);
  assert.equal(resolved.code, 'machine_ambiguous');
  assert.equal(resolved.message, "'origin' matches 2 pool members: origin-a (live), origin-b (live); name one by its label");
  assert.equal(/ctm-|MCowBQYD/.test(resolved.message), false);
  assert.equal(resolveMemberByName(rows, RELAY_LABEL).code, 'machine_ambiguous');
});

test('an excluded relay label matches nothing', () => {
  const rows = [{ instanceId: RELAY_ID, displayName: 'origin-box', peer: { relayOrigins: [RELAY_ORIGIN] } }];
  const resolved = resolveMachineRef(rows, RELAY_LABEL, { excludeLabels: [RELAY_LABEL] });
  assert.equal(resolved.code, 'machine_unknown');
});

test('a miss names every member with its relay labels and the coordinator mark', () => {
  const rows = [
    { instanceId: RELAY_ID, displayName: 'origin-box', peer: { relayOrigins: [RELAY_ORIGIN, 'https://alt.relay.test'] } },
    { instanceId: COORD_ID, displayName: 'coord-box' },
  ];
  const resolved = resolveMachineRef(rows, 'nobody', { coordinatorId: COORD_ID });
  assert.equal(resolved.code, 'machine_unknown');
  assert.equal(resolved.message,
    "no pool member matches 'nobody' (members: origin-box (aka origin, alt), coord-box [coordinator])");
});

test('a 160-char label resolves exactly, and a 160-char miss refuses without a throw', () => {
  const long = 'q'.repeat(160);
  const rows = [{ instanceId: 'ctm-long-box-3456', displayName: long }];
  assert.equal(resolveMachineRef(rows, long).row.instanceId, 'ctm-long-box-3456');
  const miss = resolveMachineRef(rows, 'z'.repeat(160));
  assert.equal(miss.code, 'machine_unknown');
  assert.ok(miss.message.includes('z'.repeat(160)));
});

test('a 64-row roster whose rows collide on one relay label is refused deterministically', () => {
  const rows = [];
  for (let i = 0; i < 64; i += 1) {
    rows.push({
      instanceId: `ctm-origin-box-${3456 + i}`,
      displayName: `origin-${i}`,
      peer: { relayOrigins: [RELAY_ORIGIN] },
    });
  }
  const first = resolveMachineRef(rows, RELAY_LABEL);
  assert.equal(first.row, undefined, 'a 64-way collision never dials one row at random');
  assert.equal(first.code, 'machine_ambiguous');
  assert.ok(first.message.startsWith("'origin' matches 64 pool members: "), first.message);
  assert.equal(new Set([...first.message.matchAll(/origin-\d+/g)].map((m) => m[0])).size, 64);
  assert.equal(resolveMachineRef(rows, RELAY_LABEL).message, first.message, 'the same roster refuses identically');
});

test('a row list that also carries the caller\'s own row still answers self, never ambiguous', () => {
  const self = { instanceId: 'ctm-origin-box-3456', displayName: 'origin-box', relayOrigins: [RELAY_ORIGIN] };
  const rows = [
    { instanceId: 'ctm-origin-box-3456', displayName: 'origin-box', peer: { relayOrigins: [RELAY_ORIGIN] } },
    { instanceId: 'ctm-far-box-3456', displayName: 'far-box' },
  ];
  for (const name of ['ctm-origin-box-3456', 'origin-box', RELAY_LABEL]) {
    assert.equal(resolveMachineRef(rows, name, { self }).self, true, `self by ${name}`);
  }
  assert.equal(resolveMachineRef(rows, 'far-box', { self }).row.instanceId, 'ctm-far-box-3456');
});

/* ================================================================================================
 * Moved here from tests/hub-bridge-ops.test.js,
 * which sits exactly on the 1500-line cap (lint/file-size.config.json). The hub side of the relay must
 * accept the SAME names the box resolves: a member RELAY LABEL, and the phone-alias label excluded.
 * ============================================================================================== */

test('the hub accepts a member RELAY LABEL — `target: \'origin\'` matches https://origin.relay.test', async () => {
  const targetId = 'ctm-laptop-b-local-3456';
  await hubBridgeAccess.writeTrust({ default: 'ask', machines: { [ACTOR_ID]: 'always', [targetId]: 'always' } });
  // Step 4: the label lives only in the advertised origin, so the hub resolves it through the SAME
  // resolver the calling box uses (lib/machine-labels.js `resolveMemberByName`).
  const rows = [
    { instanceId: ACTOR_ID, displayName: 'box-a', enabled: true },
    { instanceId: targetId, displayName: 'box-c', enabled: true, peer: { relayOrigins: [RELAY_ORIGIN] } },
  ];
  const deps = relayDeps(rows);
  const op = createRelayOp('fs.list', 'read', deps);

  const result = await op.run({ target: RELAY_LABEL, args: { path: '/tmp' } }, CALL_CTX);
  assert.deepEqual(result, { ran: 'on-target' });
  assert.equal(deps.forward.calls.length, 1, 'the relay label resolved to the row and the op was forwarded');
  assert.equal(deps.forward.calls[0].machine.instanceId, targetId);

  // The phone-alias label is EXCLUDED: `mac` names no member even though it is a label shape.
  const excluded = createRelayOp('fs.list', 'read', relayDeps(rows));
  await assert.rejects(
    () => excluded.run({ target: 'mac', args: { path: '/tmp' } }, CALL_CTX),
    (error) => error.code === 'machine_unknown',
  );
});

// =============================================================================================
// `memberNameView` — the
// pure status view of one pool member, the names an agent may pass as `machine=`.
// =============================================================================================

test('memberNameView carries instanceId, displayName, relay-label aliases and the coordinator mark', () => {
  const row = { instanceId: 'origin-box-1', displayName: 'origin-box', peer: { relayOrigins: [RELAY_ORIGIN, 'https://origin-b.relay.test'] } };
  assert.deepEqual(memberNameView(row, { coordinatorId: 'origin-box-1' }), {
    instanceId: 'origin-box-1',
    displayName: 'origin-box',
    aliases: ['origin', 'origin-b'],
    coordinator: true,
  });
  // A member that is NOT the coordinator carries coordinator:false.
  assert.equal(memberNameView(row, { coordinatorId: 'other' }).coordinator, false);
});

test('a row with no origin has aliases: [] (never the literal "undefined")', () => {
  assert.deepEqual(memberNameView({ instanceId: 'plain-box', displayName: 'plain' }, {}), {
    instanceId: 'plain-box', displayName: 'plain', aliases: [], coordinator: false,
  });
  assert.deepEqual(memberNameView(null, {}), { instanceId: '', displayName: '', aliases: [], coordinator: false });
});

test('excludeLabels drops the phone alias slug from the visible aliases', () => {
  const row = { instanceId: 'origin-box-1', displayName: 'origin-box', peer: { relayOrigins: ['https://mac.relay.test', RELAY_ORIGIN] } };
  assert.deepEqual(memberNameView(row, { excludeLabels: ['mac'] }).aliases, ['origin']);
});
