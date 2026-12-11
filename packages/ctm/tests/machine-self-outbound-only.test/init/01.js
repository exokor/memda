'use strict';
const S = require('../state');
const phubRole = require('../parts/01-hub-role');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const HUB_T0 = 1_700_000_000_000;



// @test-inputs: ../../../lib/migrations/v63-machine-self-outbound-only.js ../../../lib/machine-self.js ../../../lib/api/machine-pool.js ../../../lib/instance-manifest.js ../../../db.js ../../../public/js/app/machines-page.js ../../../public/js/app/machines-reach.js ../../../lib/population-contract.js ../../../lib/population-configuration.js ../../../lib/storage/hub-role-store.js ../../../lib/migrations/hub-role.js ../../../db/ ../../../lib/api/machine-pool/

// The explicit, owner-set, per-machine
// "this machine accepts no inbound connections from other machines or the internet" marker — the
// v63 column `machine_self.outbound_only`, the `POST /api/machine-self { outboundOnly }` patch field,
// the lib/machine-self.js cache field, and the manifest's `executionHost.outboundOnly`.
//
// Tier: unit. Every module below is the REAL one, driven through the seam it already has:
//   * the real migration against an in-memory SQLite file (the shape tests/migration-v60-*.test.js
//     uses — the v56 table it ALTERs is built by the real v56 migration, not by a copy of its DDL);
//   * the real lib/machine-self.js cache over an injected handle (lib/machine-self.js:configure);
//   * the real POST handler from lib/api/machine-pool.js, configured the way server.js configures it;
//   * the real, pure manifest builder.
// No port is bound, no child process is spawned, no process.env is written, and nothing outside the
// in-memory database is touched.
//
// WHY THE DB HANDLE IS A DOUBLE. tools/classify-test-tier.js sends a unit-tier file that
// `require('../db')` to the integration tier (HEAVY_REQUIRE_RE), so a tests/ file may not load the
// real db.js. The double below records exactly what lib/machine-self.js hands the store, which is
// this module's half of the contract; the db.js half (the SELECT/INSERT that carries the
// column through `getMachineSelf`/`setMachineSelf`) is explained at the end of this file and
// reported as a blocker.







{ const __split_t = require('../../../lib/migrations/v63-machine-self-outbound-only'); S.ensureMachineSelfOutboundOnly = __split_t.ensureMachineSelfOutboundOnly; }
{ const __split_t = require('../../../lib/migrations/v56-host-samples-and-machine-pool'); S.migrateToV56 = __split_t.migrateToV56; }
S.machineSelf = require('../../../lib/machine-self');
S.machinePoolApi = require('../../../lib/api/machine-pool');
{ const __split_t = require('../../../lib/instance-manifest'); S.buildInstanceManifest = __split_t.buildInstanceManifest; }

S.QUIET = { log() {} };
S.OPEN_DBS = [];

test.after(() => {
  for (const db of S.OPEN_DBS) db.close();
});

test.beforeEach(() => {
  S.machineSelf._resetForTests();
});

S.migrationDeps = (db, stamped = []) => ({
  getDb: () => db,
  setSchemaVersion: (version) => stamped.push(version),
  log: S.QUIET,
});

S.columns = (db, table = 'machine_self') => db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);

// --- The migration ---------------------------------------------------------------------

test('an existing machine_self gains outbound_only = 0, and a second ensure is a no-op', () => {
  const db = phubRole.v62Db();
  assert.equal(S.columns(db).includes('outbound_only'), false, 'the v56 fixture has no marker column yet');
  db.prepare("INSERT INTO machine_self (id, display_name) VALUES (1, 'Box A 128G')").run();

  assert.equal(S.ensureMachineSelfOutboundOnly(db), 1);
  const row = db.prepare('SELECT display_name, outbound_only FROM machine_self WHERE id = 1').get();
  assert.equal(row.display_name, 'Box A 128G', 'the ALTER preserves the existing row');
  assert.equal(row.outbound_only, 0, 'an existing machine is NOT marked outbound-only');

  assert.equal(S.ensureMachineSelfOutboundOnly(db), 0, 'the second ensure writes nothing');
  assert.equal(S.columns(db).filter((name) => name === 'outbound_only').length, 1, 'the column is never added twice');
});

test('before v56 there is nothing to alter, and the ensure retries once the table exists', () => {
  const db = phubRole.openDb();
  assert.equal(S.ensureMachineSelfOutboundOnly(db), 0, 'no machine_self table yet');
  S.migrateToV56(S.migrationDeps(db));
  assert.equal(S.ensureMachineSelfOutboundOnly(db), 1, 'not remembered while the table was missing');
  db.prepare('INSERT INTO machine_self (id) VALUES (1)').run();
  assert.equal(db.prepare('SELECT outbound_only FROM machine_self WHERE id = 1').get().outbound_only, 0);
});

test('{outboundOnly:true} reaches the store as outbound_only = 1, and the reader and manifest report true', async () => {
  const dbDouble = phubRole.createDbDouble();
  S.machineSelf.configure({ db: dbDouble });
  const captured = phubRole.configureRoutes(dbDouble, { outboundOnly: true });

  await S.machinePoolApi.handleMachineSelfPost({ headers: {} }, {});

  assert.equal(captured.status, 200);
  assert.equal(captured.json.ok, true);
  assert.equal(dbDouble.calls.length, 1, 'one write');
  assert.equal(dbDouble.calls[0].outbound_only, 1, 'the handler maps the boolean onto the row column');
  assert.equal(captured.json.self.outboundOnly, true, 'the handler answers with the store\'s value');

  // The cache the manifest reads (no DB round-trip on the manifest path).
  assert.equal(S.machineSelf.current().outboundOnly, true);
  await S.machineSelf.load();
  assert.equal(S.machineSelf.current().outboundOnly, true, 'a reload of the one row keeps the marker');

  const manifest = S.buildInstanceManifest({ machineSelf: S.machineSelf.current() });
  assert.equal(manifest.executionHost.outboundOnly, true);
  assert.equal(manifest.executionHost.favorite, false, 'no other machine-self field changes');
  assert.equal(manifest.executionHost.hidden, false);
});

test('{outboundOnly:false} clears the marker and leaves the other fields alone', async () => {
  const dbDouble = phubRole.createDbDouble();
  S.machineSelf.configure({ db: dbDouble });
  phubRole.configureRoutes(dbDouble, { outboundOnly: true });
  await S.machinePoolApi.handleMachineSelfPost({ headers: {} }, {});

  // A partial patch: clearing the marker must not clear the name ("only the given fields").
  const named = phubRole.configureRoutes(dbDouble, { displayName: 'Laptop', outboundOnly: false });
  await S.machinePoolApi.handleMachineSelfPost({ headers: {} }, {});
  assert.equal(named.status, 200);
  assert.equal(dbDouble.calls[1].outbound_only, 0);
  assert.equal(named.json.self.outboundOnly, false);
  assert.equal(named.json.self.displayName, 'Laptop', 'the merge keeps the untouched field');
  assert.equal(S.machineSelf.current().outboundOnly, false);

  const manifest = S.buildInstanceManifest({ machineSelf: S.machineSelf.current() });
  assert.equal(manifest.executionHost.outboundOnly, false);
  assert.equal(manifest.executionHost.displayName, 'Laptop');

  // A body without the key is not a write of the marker: the patch carries `undefined` for it
  // exactly as it does for favorite/hidden (lib/machine-self.js always forwards the field, and
  // `undefined` is what "not given" looks like on that path).
  const untouched = phubRole.configureRoutes(dbDouble, { displayName: 'Laptop' });
  await S.machinePoolApi.handleMachineSelfPost({ headers: {} }, {});
  assert.equal(untouched.status, 200);
  assert.equal(dbDouble.calls[2].outbound_only, undefined, 'an absent key is never invented');
  assert.equal(S.machineSelf.current().outboundOnly, false, 'the stored value stands');
});

test('the reader takes the marker from a snake_case or camelCase row, and defaults to false', async () => {
  // The row spelling the migration produces (machine_self.outbound_only = 1).
  S.machineSelf.configure({ db: { getMachineSelf: async () => ({ displayName: 'Box', outbound_only: 1 }) } });
  await S.machineSelf.load();
  assert.equal(S.machineSelf.current().outboundOnly, true);

  S.machineSelf._resetForTests();
  S.machineSelf.configure({ db: { getMachineSelf: async () => ({ displayName: 'Box', outboundOnly: true }) } });
  await S.machineSelf.load();
  assert.equal(S.machineSelf.current().outboundOnly, true, 'the camelCase spelling is accepted too');

  S.machineSelf._resetForTests();
  S.machineSelf.configure({ db: { getMachineSelf: async () => ({ displayName: 'Box' }) } });
  await S.machineSelf.load();
  assert.equal(S.machineSelf.current().outboundOnly, false);

  S.machineSelf._resetForTests();
  assert.equal(S.machineSelf.current().outboundOnly, false, 'the pre-load default is false');
  assert.equal(S.buildInstanceManifest({}).executionHost.outboundOnly, false, 'and the manifest default is false');
});

// The db.js half (persistence through the real store) is asserted end to end in
// tests-integration/machine-pool-routes.test.js (POST /api/machine-self {outboundOnly} -> manifest).

// --- The client toggle is the only writer, and the page stays size-frozen -----------

S.ROOT = path.join(S.__dirname, '..');
S.MACHINES_PAGE = path.join(S.ROOT, 'public', 'js', 'app', 'machines-page.js');

test('machines-page.js did not grow past its file-size freeze', () => {
  // The ceiling comes from the freeze ledger: frozen files only shrink, so a pinned number goes stale.
  const freeze = JSON.parse(fs.readFileSync(path.join(S.ROOT, 'lint', 'file-size-freeze.json'), 'utf8')).files['public/js/app/machines-page.js'];
  const lines = fs.readFileSync(S.MACHINES_PAGE, 'utf8').split('\n');
  // A trailing newline ends the last element; the file's line count is that minus one.
  const count = lines[lines.length - 1] === '' ? lines.length - 1 : lines.length;
  assert.ok(Number.isFinite(freeze), 'machines-page.js has a freeze entry');
  assert.ok(count <= freeze, `machines-page.js ${count} lines > freeze ${freeze}`);
});

test('the marker is written in a patch object only at lib/api/machine-pool.js, and only allow-listed files name it', () => {
  const libDir = path.join(S.ROOT, 'lib');
  const files = phubRole.listJsFiles(libDir, libDir);
  // Read reality first: which files name the identifier at all (comment-masked).
  const names = [];
  const patchSites = [];
  for (const rel of files) {
    const masked = phubRole.maskComments(fs.readFileSync(path.join(libDir, rel), 'utf8'));
    if (masked.indexOf('outbound_only') === -1) continue;
    // Report the split ENTRY the walked file belongs to (a split's code now lives in its emitted
    // parts/init), so the row still names the module that writes the marker, not the part it moved to.
    const named = phubRole.asRepoEntry('lib/' + rel);
    names.push(named);
    masked.split('\n').forEach((line) => {
      if (/patch\.outbound_only\s*=/.test(line)) patchSites.push(named);
    });
  }
  // Exactly one site builds the write patch: the POST /api/machine-self handler. (lib/access-methods-apply.js
  // is a second, allow-listed WRITER of the marker, but it hands an inline object to machineSelf.setSelf
  // rather than assigning `patch.outbound_only`, so it is not a `patch` site here.)
  assert.deepStrictEqual(patchSites, ['lib/api/machine-pool.js']);

  // The allow-list is the reality above: the self store and the route handler that write it, the reader,
  // and the access-methods apply adapter (the feature's newer owner switch path) — all of them go through
  // the SAME lib/machine-self.js store seam. lib/api/setup-network.js READS it (an outbound-only
  // machine refuses relay enroll/install) and reports it as `outbound_only`; it never writes it.
  const ALLOW = new Set(['lib/machine-self.js', 'lib/api/machine-pool.js', 'lib/api/setup-network.js',
    // lib/access-methods-apply.js WRITES the marker through machineSelf.setSelf({ outbound_only }) and reads
    // a row's `blockedBy`; it is the access-methods feature's apply path, not a third marker home.
    'lib/access-methods-apply.js']);
  // Files that NAME the identifier without reading or writing the DB marker:
  //  * lib/remote-relay-store.js — the unrelated same-named relay field.
  //  * lib/machine-access-status.js / lib/relay-setup-op.js — name outbound_only_machine as a refusal
  //    reason; neither reads nor writes the DB marker. (lib/hosted-primary-runtime.js was named as a
  //    candidate but names the identifier nowhere.)
  //  * lib/server-config.js — names it ONLY as a substring of the outbound-only downgrade LOG TOKEN
  //    `bind_downgraded_outbound_only host=<class>`, whose text is fixed.
  //  * lib/access-methods.js — the METHOD ID `outbound_only` (label / blockedBy / reason map); its state
  //    comes from an injected outboundOnlyInForce dep, so it never touches the row itself.
  //  * lib/access-method-prefs.js — METHOD_ID_RE accepts `outbound_only` as a method id.
  //  * lib/connection-health.js — the `outbound_only_machine` refusal token; reads via lib/outbound-only.js.
  const EXCLUDED = new Set(['lib/remote-relay-store.js', 'lib/hosted-primary-runtime.js', 'lib/machine-access-status.js',
    'lib/relay-setup-op.js', 'lib/server-config.js', 'lib/access-methods.js', 'lib/access-method-prefs.js',
    'lib/connection-health.js']);
  const offenders = names.filter((rel) => !ALLOW.has(rel) && !EXCLUDED.has(rel) && !rel.startsWith('lib/migrations/'));
  assert.deepStrictEqual(offenders, [],
    'a file outside the allow-list names outbound_only; the marker has a second reader/writer');
});

// ===============================================================================================
// The target-owned hub role — the bounded manifest reader, the cached facade and the owner store.
//
// Same tier and the same seam style as everything above: the REAL modules, an in-memory SQLite file
// and an injected owner-action boundary. No port, no child process, no `require('../db')`, no clock.
//
// The contract these tests pin:
//   * lib/machine-manifest-blocks.js#manifestHubBlock — the bounded READER of another box's `hub`
//     block. A malformed block (unknown state, non-integer/negative revision, unknown history mode,
//     more than two coordinators) reads as `state: 'unknown'`, never as ready.
//   * lib/instance-manifest.js — the `hub` block is ADDITIVE: `role`/`primary` (the deployment role)
//     keep their exact current meaning.
//   * lib/hub-role.js — the singleton cache/facade. Unconfigured defaults, copied reads, and a
//     machine-self write that can never alter the role.
//   * lib/storage/hub-role-store.js — the closed owner-op store: revision CAS, the same-request retry
//     returning the ORIGINAL operation, a differing hash/actor conflict, monotonic advance and the
//     responsibility CAS (initial pin allowed, changing a non-empty home refused migration_required).
// ===============================================================================================

{ const __split_t = require('../../../lib/machine-manifest-blocks'); S.manifestHubBlock = __split_t.manifestHubBlock; }
S.hubRole = require('../../../lib/hub-role');
{ const __split_t = require('../../../lib/storage/hub-role-store'); S.createHubRoleStore = __split_t.createHubRoleStore; }



test('manifestHubBlock reads a well-formed hub block and never reports a malformed one as ready', () => {
  const valid = { manifest: { hub: {
    configured: true, enabled: true, revision: 7, state: 'ready',
    historyMode: 'on-demand', capabilities: ['hub-role-v1', 'catalog-interest-v1'],
    coordinatorIds: ['box-a', 'box-b'],
  } } };
  assert.deepEqual(S.manifestHubBlock(valid), {
    configured: true, enabled: true, revision: 7, state: 'ready',
    historyMode: 'on-demand', capabilities: ['hub-role-v1', 'catalog-interest-v1'],
    coordinatorIds: ['box-a', 'box-b'],
  });

  // No block at all = an older box, not a configured role; `null` is the honest answer.
  assert.equal(S.manifestHubBlock({ manifest: { role: 'mirror' } }), null);
  assert.equal(S.manifestHubBlock(null), null);

  // Every malformed shape reads as `state: 'unknown'` with `enabled: false` — never ready.
  const malformed = [
    { revision: 7, state: 'supreme', enabled: true },
    { revision: -1, state: 'ready', enabled: true },
    { revision: 1.5, state: 'ready', enabled: true },
    { revision: 7, state: 'ready', enabled: 'yes' },
    { revision: 7, state: 'ready', enabled: true, historyMode: 'forever' },
    { revision: 7, state: 'ready', enabled: true, coordinatorIds: ['a', 'b', 'c'] },
    { revision: 7, state: 'ready', enabled: true, coordinatorIds: ['a', 'a'] },
  ];
  for (const hub of malformed) {
    const read = S.manifestHubBlock({ manifest: { hub } });
    assert.equal(read.state, 'unknown', JSON.stringify(hub));
    assert.equal(read.enabled, false, JSON.stringify(hub));
    assert.deepEqual(read.coordinatorIds, [], JSON.stringify(hub));
  }

  // Capabilities are bounded: an unknown name is dropped, never echoed through.
  const bounded = S.manifestHubBlock({ manifest: { hub: {
    configured: true, enabled: true, revision: 1, state: 'promoting',
    historyMode: 'existing', capabilities: ['hub-role-v1', 'socket-copy', 'x'.repeat(500)],
  } } });
  assert.deepEqual(bounded.capabilities, ['hub-role-v1']);
});

test('the manifest hub block is additive: the deployment role and primary flag are untouched', () => {
  const withRole = S.buildInstanceManifest({
    env: { CTM_INSTANCE_ROLE: 'mirror' },
    hubRole: {
      configured: true, enabled: true, revision: 3, state: 'ready',
      historyMode: 'on-demand', coordinatorIds: ['box-a'], updatedAt: HUB_T0,
    },
  });
  assert.equal(withRole.role, 'mirror', 'the deployment role is not rewritten by the hub role');
  assert.equal(withRole.primary, false);
  assert.equal(withRole.hub.enabled, true);
  assert.equal(withRole.hub.revision, 3);
  assert.equal(withRole.hub.historyMode, 'on-demand');
  assert.deepEqual(withRole.hub.capabilities, ['hub-role-v1', 'catalog-interest-v1']);

  // No cached role supplied (the boot order before the first load) = explicitly unconfigured.
  const bare = S.buildInstanceManifest({ env: {} });
  assert.equal(bare.role, 'primary');
  assert.equal(bare.primary, true);
  assert.equal(bare.hub.configured, false);
  assert.equal(bare.hub.enabled, false);
  assert.equal(bare.hub.revision, 0);
  assert.equal(bare.hub.state, 'unconfigured');
  assert.equal(bare.hub.historyMode, 'existing');
  assert.deepEqual(bare.hub.coordinatorIds, []);
});

test('the role cache starts unconfigured, returns copies, and a machine-self write cannot alter it', async () => {
  S.hubRole._resetForTests();
  const dbModule = phubRole.hubRoleDbDouble();
  S.hubRole.configure({ db: dbModule, selfInstanceId: 'box-self', now: () => HUB_T0, randomUUID: phubRole.uuidSeq(), onChanged: () => {} });

  const loaded = await S.hubRole.load();
  assert.deepEqual(S.hubRole.currentHubRole(), {
    configured: false, enabled: false, revision: 0, state: 'unconfigured',
    historyMode: 'existing', coordinatorIds: [], updatedAt: 0,
    capabilities: ['hub-role-v1', 'catalog-interest-v1'],
  }, 'an absent table/config is unconfigured, never assumed');
  assert.equal(loaded.state, 'unconfigured');

  // Reads are copies: a caller cannot corrupt the cache it was handed.
  const first = S.hubRole.currentHubRole();
  first.enabled = true;
  first.coordinatorIds.push('box-a');
  assert.equal(S.hubRole.currentHubRole().enabled, false);
  assert.deepEqual(S.hubRole.currentHubRole().coordinatorIds, []);

  // The machine-self path is a DIFFERENT cache on a different table: writing settings can never
  // mint a role (only the target's own role store commits a role).
  S.machineSelf.configure({ db: phubRole.createDbDouble() });
  await S.machineSelf.setSelf({ displayName: 'Box A 128G', favorite: true });
  assert.deepEqual(S.hubRole.currentHubRole(), {
    configured: false, enabled: false, revision: 0, state: 'unconfigured',
    historyMode: 'existing', coordinatorIds: [], updatedAt: 0,
    capabilities: ['hub-role-v1', 'catalog-interest-v1'],
  }, 'a machine-self write leaves the role exactly as it was');
  S.hubRole._resetForTests();
});

test('the store commits one revision winner per expectedRevision and replays the SAME operation for the same request', async () => {
  S.hubRole._resetForTests();
  const dbModule = phubRole.hubRoleDbDouble();
  S.hubRole.configure({ db: dbModule, selfInstanceId: 'box-self', now: () => HUB_T0, randomUUID: phubRole.uuidSeq(), onChanged: () => {} });
  await S.hubRole.load();

  const preflight = await S.hubRole.preflightHubRole(
    { enabled: true, historyMode: 'on-demand', expectedRevision: 0 },
    { principalId: 'owner-1', isOwner: true },
  );
  assert.ok(preflight.preflightId, 'a preflight mints an id');

  const first = await S.hubRole.setHubRole(
    { preflightId: preflight.preflightId, requestId: 'req-1', expectedRevision: 0 },
    { principalId: 'owner-1', isOwner: true },
  );
  assert.equal(first.operation.requestId, 'req-1');
  assert.equal(first.operation.resultingRevision, 1);
  assert.equal(first.operation.state, 'promoting', 'a saved configuration is not ready yet');
  assert.equal(first.role.revision, 1);
  assert.equal(first.role.state, 'promoting');

  // A retry with the SAME request id and expected revision returns the ORIGINAL operation, even
  // though it is not a fresh preflight any more (no new id, no duplicate effect).
  const retry = await S.hubRole.setHubRole(
    { preflightId: preflight.preflightId, requestId: 'req-1', expectedRevision: 0 },
    { principalId: 'owner-1', isOwner: true },
  );
  assert.deepEqual(retry.operation, first.operation, 'the same request id resolves to the same operation');
  assert.equal((await S.hubRole.currentHubRole()).revision, 1, 'a retry never bumps the revision again');

  // A DIFFERENT actor with the same request id is a conflict, not a second effect.
  await assert.rejects(
    () => S.hubRole.setHubRole(
      { preflightId: preflight.preflightId, requestId: 'req-1', expectedRevision: 0 },
      { principalId: 'owner-2', isOwner: true },
    ),
    (error) => error.code === 'request_id_reused' && error.status === 400,
  );

  // A stale expectedRevision loses the CAS race: one winner per revision.
  await assert.rejects(
    () => S.hubRole.setHubRole(
      { preflightId: preflight.preflightId, requestId: 'req-2', expectedRevision: 0 },
      { principalId: 'owner-1', isOwner: true },
    ),
    (error) => error.code === 'role_revision_conflict' && error.status === 409,
  );
  assert.equal((await S.hubRole.currentHubRole()).revision, 1);

  // The operation is readable by id, with its own actor/principal recorded, and unknown ids are null.
  const read = await S.hubRole.getHubRoleOperation('req-1', { principalId: 'owner-1', isOwner: true });
  assert.equal(read.operation.requestId, 'req-1');
  assert.equal(read.operation.actorPrincipalId, 'owner-1');
  assert.equal(await S.hubRole.getHubRoleOperation('req-none', { principalId: 'owner-1', isOwner: true }), null);

  // …and the pending operation survives a cache reset (a reload reads it back off the store).
  S.hubRole._resetForTests();
  S.hubRole.configure({ db: dbModule, selfInstanceId: 'box-self', now: () => HUB_T0, randomUUID: phubRole.uuidSeq(), onChanged: () => {} });
  await S.hubRole.load();
  assert.equal((await S.hubRole.currentHubRole()).state, 'promoting', 'a pending operation survives a reload');
  assert.equal((await S.hubRole.getHubRoleOperation('req-1', { principalId: 'owner-1', isOwner: true })).operation.state, 'promoting');
  S.hubRole._resetForTests();
});

test('the store advance is monotonic and rejected for a stale operation revision', async () => {
  S.hubRole._resetForTests();
  const dbModule = phubRole.hubRoleDbDouble();
  S.hubRole.configure({ db: dbModule, selfInstanceId: 'box-self', now: () => HUB_T0, randomUUID: phubRole.uuidSeq(), onChanged: () => {} });
  await S.hubRole.load();
  const preflight = await S.hubRole.preflightHubRole(
    { enabled: true, historyMode: 'on-demand', expectedRevision: 0 },
    { principalId: 'owner-1', isOwner: true },
  );
  await S.hubRole.setHubRole(
    { preflightId: preflight.preflightId, requestId: 'req-adv', expectedRevision: 0 },
    { principalId: 'owner-1', isOwner: true },
  );

  const ready = await S.hubRole.advanceHubRoleOperation(
    { requestId: 'req-adv', expectedRevision: 1, state: 'ready', details: { reconciled: 2 } },
    { principalId: 'owner-1', isOwner: true },
  );
  assert.equal(ready.operation.state, 'ready');
  assert.equal(ready.role.state, 'ready');

  // promoting -> draining is not a legal edge (only degrading or failing out of promoting).
  await assert.rejects(
    () => S.hubRole.advanceHubRoleOperation(
      { requestId: 'req-adv', expectedRevision: 1, state: 'draining', details: {} },
      { principalId: 'owner-1', isOwner: true },
    ),
    (error) => error.code === 'role_invalid',
  );

  // A stale operation revision is a 409 — the role moved on, so the step is not applied.
  await assert.rejects(
    () => S.hubRole.advanceHubRoleOperation(
      { requestId: 'req-adv', expectedRevision: 0, state: 'failed', details: {} },
      { principalId: 'owner-1', isOwner: true },
    ),
    (error) => error.code === 'role_revision_conflict',
  );
  assert.equal((await S.hubRole.currentHubRole()).state, 'ready');
  S.hubRole._resetForTests();
});

test('the responsibility CAS pins an initial home, is idempotent for the same home and refuses a different non-empty home', async () => {
  S.hubRole._resetForTests();
  const dbModule = phubRole.hubRoleDbDouble();
  S.hubRole.configure({ db: dbModule, selfInstanceId: 'box-self', now: () => HUB_T0, randomUUID: phubRole.uuidSeq(), onChanged: () => {} });
  await S.hubRole.load();

  const pinned = await S.hubRole.setMachineResponsibility(
    { name: 'memory-home', assigneeInstanceId: 'box-a', expectedRevision: 0 },
    { principalId: 'owner-1', isOwner: true },
  );
  assert.equal(pinned.responsibility.name, 'memory-home');
  assert.equal(pinned.responsibility.assigneeInstanceId, 'box-a');
  assert.equal(pinned.responsibility.revision, 1);

  // The same home again is idempotent (no revision churn).
  const again = await S.hubRole.setMachineResponsibility(
    { name: 'memory-home', assigneeInstanceId: 'box-a', expectedRevision: 1 },
    { principalId: 'owner-1', isOwner: true },
  );
  assert.equal(again.responsibility.revision, 1, 're-pinning the same home changes nothing');

  // A DIFFERENT home is a migration, not an edit.
  await assert.rejects(
    () => S.hubRole.setMachineResponsibility(
      { name: 'memory-home', assigneeInstanceId: 'box-b', expectedRevision: 1 },
      { principalId: 'owner-1', isOwner: true },
    ),
    (error) => error.code === 'migration_required' && error.status === 409,
  );
  assert.equal((await S.hubRole.readMachineResponsibility('memory-home', { principalId: 'owner-1', isOwner: true })).assigneeInstanceId, 'box-a');

  // The update coordinator is an INDEPENDENT responsibility (it does not follow the hub role).
  const updates = await S.hubRole.setMachineResponsibility(
    { name: 'fleet-updates', assigneeInstanceId: 'box-c', expectedRevision: 0 },
    { principalId: 'owner-1', isOwner: true },
  );
  assert.equal(updates.responsibility.assigneeInstanceId, 'box-c');

  // An unknown responsibility name is refused; nothing else is settable.
  await assert.rejects(
    () => S.hubRole.setMachineResponsibility(
      { name: 'root-of-all', assigneeInstanceId: 'box-a', expectedRevision: 0 },
      { principalId: 'owner-1', isOwner: true },
    ),
    (error) => error.code === 'role_invalid',
  );

  // A garbage revision is refused BEFORE the owner RPC: NaN would fall through to the store's toInt
  // fallback (0) and could create the FIRST assignment from a request that never named a revision.
  for (const bad of [undefined, null, '1', 1.5, -1, NaN, Infinity]) {
    await assert.rejects(
      () => S.hubRole.setMachineResponsibility(
        { name: 'fleet-updates', assigneeInstanceId: 'box-z', expectedRevision: bad },
        { principalId: 'owner-1', isOwner: true },
      ),
      (error) => error.code === 'role_invalid' && error.status === 400,
      `expectedRevision ${String(bad)}`,
    );
  }
  // …and so is an assignee that is not a non-empty bounded string.
  for (const bad of [undefined, null, 42, '', 'x'.repeat(161)]) {
    await assert.rejects(
      () => S.hubRole.setMachineResponsibility(
        { name: 'memory-home', assigneeInstanceId: bad, expectedRevision: 0 },
        { principalId: 'owner-1', isOwner: true },
      ),
      (error) => error.code === 'role_invalid' && error.status === 400,
      `assigneeInstanceId ${String(bad)}`,
    );
  }
  // Nothing was created by any of those: the fleet-updates row is still the one pinned above.
  assert.equal((await S.hubRole.readMachineResponsibility('fleet-updates', { principalId: 'owner-1', isOwner: true })).assigneeInstanceId, 'box-c');
  S.hubRole._resetForTests();
});

// --- Fixes: identity accessor, preflight revision, CAS race, expiry/reload retry, assignment ---

test('a FUNCTION selfInstanceId is resolved per call (never stringified into a bogus id)', async () => {
  S.hubRole._resetForTests();
  const dbModule = phubRole.hubRoleDbDouble();
  let minted = '';
  S.hubRole.configure({ db: dbModule, selfInstanceId: () => minted, now: () => HUB_T0, randomUUID: phubRole.uuidSeq() });
  assert.equal(S.hubRole.selfInstanceId(), '', 'an unminted identity reads empty');
  minted = 'box-minted-1';
  assert.equal(S.hubRole.selfInstanceId(), 'box-minted-1', 'the accessor is read at call time');
  const preflight = await S.hubRole.preflightHubRole(
    { enabled: true, historyMode: 'on-demand', expectedRevision: 0 },
    { principalId: 'owner-1', isOwner: true },
  );
  assert.equal(preflight.channel.targetInstanceId, 'box-minted-1', 'the target identity is the resolved id');
  S.hubRole._resetForTests();
});

test('preflight itself checks the owner revision exactly, and two fresh preflights still race to ONE winner', async () => {
  S.hubRole._resetForTests();
  const dbModule = phubRole.hubRoleDbDouble();
  S.hubRole.configure({ db: dbModule, selfInstanceId: 'box-self', now: () => HUB_T0, randomUUID: phubRole.uuidSeq() });
  await S.hubRole.load();

  // A preflight naming a revision the target has already moved past is a revision conflict, not a
  // stale preflight, and it is refused AT PREFLIGHT time.
  await assert.rejects(
    () => S.hubRole.preflightHubRole({ enabled: true, historyMode: 'on-demand', expectedRevision: 3 }, { principalId: 'owner-1', isOwner: true }),
    (error) => error.code === 'role_revision_conflict' && error.status === 409 && error.currentRevision === 0,
  );

  // Two FRESH preflights at the same revision: both are valid previews, but the store CAS lets only
  // one commit win and the loser is a 409 — never a second effect, never a bumped revision.
  const first = await S.hubRole.preflightHubRole({ enabled: true, historyMode: 'on-demand', expectedRevision: 0 }, { principalId: 'owner-1', isOwner: true });
  const second = await S.hubRole.preflightHubRole({ enabled: true, historyMode: 'on-demand', expectedRevision: 0 }, { principalId: 'owner-1', isOwner: true });
  assert.notEqual(first.preflightId, second.preflightId);
  const won = await S.hubRole.setHubRole({ preflightId: first.preflightId, requestId: 'req-race-1', expectedRevision: 0 }, { principalId: 'owner-1', isOwner: true });
  assert.equal(won.role.revision, 1);
  await assert.rejects(
    () => S.hubRole.setHubRole({ preflightId: second.preflightId, requestId: 'req-race-2', expectedRevision: 0 }, { principalId: 'owner-1', isOwner: true }),
    (error) => error.code === 'role_revision_conflict',
  );
  assert.equal((await S.hubRole.currentHubRole()).revision, 1, 'exactly one winner');
  S.hubRole._resetForTests();
});

test('an expired preflight is stale, yet the ORIGINAL request still replays after a reload', async () => {
  S.hubRole._resetForTests();
  const dbModule = phubRole.hubRoleDbDouble();
  let now = HUB_T0;
  S.hubRole.configure({ db: dbModule, selfInstanceId: 'box-self', now: () => now, randomUUID: phubRole.uuidSeq() });
  await S.hubRole.load();

  const live = await S.hubRole.preflightHubRole({ enabled: true, historyMode: 'on-demand', expectedRevision: 0 }, { principalId: 'owner-1', isOwner: true });
  const committed = await S.hubRole.setHubRole({ preflightId: live.preflightId, requestId: 'req-exp-1', expectedRevision: 0 }, { principalId: 'owner-1', isOwner: true });
  assert.equal(committed.role.revision, 1);

  // A NEW request with an expired/missing preflight is refused as stale (after the revision check).
  now = HUB_T0 + S.hubRole.PREFLIGHT_TTL_MS + 1;
  await assert.rejects(
    () => S.hubRole.setHubRole({ preflightId: live.preflightId, requestId: 'req-exp-2', expectedRevision: 1 }, { principalId: 'owner-1', isOwner: true }),
    (error) => error.code === 'preflight_stale' && error.status === 409,
  );

  // …but the ORIGINAL request replays: reload the facade (as a restart would) and retry it exactly.
  S.hubRole._resetForTests();
  S.hubRole.configure({ db: dbModule, selfInstanceId: 'box-self', now: () => now, randomUUID: phubRole.uuidSeq() });
  await S.hubRole.load();
  assert.equal((await S.hubRole.currentHubRole()).state, 'promoting');
  const replay = await S.hubRole.setHubRole({ preflightId: live.preflightId, requestId: 'req-exp-1', expectedRevision: 0 }, { principalId: 'owner-1', isOwner: true });
  assert.equal(replay.replayed, true, 'the persisted operation is the retry, not the preflight');
  assert.equal(replay.operation.requestId, 'req-exp-1');
  assert.equal((await S.hubRole.currentHubRole()).revision, 1, 'a replay never bumps the revision');
  S.hubRole._resetForTests();
});

test('the population assignment keeps PRIMARY/STANDBY order and a change between preflight and commit is a 409', async () => {
  S.hubRole._resetForTests();
  const dbModule = phubRole.hubRoleDbDouble();
  let assignment = { authorityId: 'authority-1', revision: 1, coordinatorIds: ['box-primary', 'box-standby'] };
  S.hubRole.configure({
    db: dbModule,
    selfInstanceId: 'box-self',
    now: () => HUB_T0,
    randomUUID: phubRole.uuidSeq(),
    effects: () => ({ activeViewers: 1, pendingRequests: 0, alternateHubs: [], coordinatorBlockers: [], populationAssignment: assignment }),
  });
  await S.hubRole.load();

  // An exact ORDERED match is required: the order IS the protocol (primary first, then standby).
  await assert.rejects(
    () => S.hubRole.preflightHubRole({ enabled: true, historyMode: 'on-demand', coordinatorIds: ['box-standby', 'box-primary'], expectedRevision: 0 }, { principalId: 'owner-1', isOwner: true }),
    (error) => error.code === 'coordinator_assignment_required' && error.status === 409,
  );
  // Three roots are REFUSED, never truncated into the two the protocol allows.
  await assert.rejects(
    () => S.hubRole.preflightHubRole({ enabled: true, historyMode: 'on-demand', coordinatorIds: ['a', 'b', 'c'], expectedRevision: 0 }, { principalId: 'owner-1', isOwner: true }),
    (error) => error.code === 'role_invalid' && error.status === 400,
  );

  const preflight = await S.hubRole.preflightHubRole(
    { enabled: true, historyMode: 'on-demand', coordinatorIds: ['box-primary', 'box-standby'], expectedRevision: 0 },
    { principalId: 'owner-1', isOwner: true },
  );
  assert.equal(preflight.setupRequired, false, 'a verified assignment is not setup-required');

  // The owner's preview is invalidated by a reassignment: the commit is refused, not silently applied.
  assignment = { authorityId: 'authority-1', revision: 2, coordinatorIds: ['box-primary'] };
  await assert.rejects(
    () => S.hubRole.setHubRole({ preflightId: preflight.preflightId, requestId: 'req-assign-1', expectedRevision: 0 }, { principalId: 'owner-1', isOwner: true }),
    (error) => error.code === 'preflight_stale' && error.status === 409,
  );

  assignment = { authorityId: 'authority-1', revision: 1, coordinatorIds: ['box-primary', 'box-standby'] };
  const committed = await S.hubRole.setHubRole({ preflightId: preflight.preflightId, requestId: 'req-assign-2', expectedRevision: 0 }, { principalId: 'owner-1', isOwner: true });
  assert.deepEqual(committed.role.coordinatorIds, ['box-primary', 'box-standby'], 'the ordered assignment is persisted as given');
  S.hubRole._resetForTests();
});

test('an oversized / non-string assignment field is refused BEFORE normalization (no identity truncation)', async () => {
  const owner = { principalId: 'owner-1', isOwner: true };
  const tooLong = 'x'.repeat(161);
  const cases = [
    { authorityId: 'a'.repeat(161), revision: 1, coordinatorIds: ['box-a'] },       // authority too long
    { authorityId: '', revision: 1, coordinatorIds: ['box-a'] },                    // empty authority
    { authorityId: 'auth', revision: 0, coordinatorIds: ['box-a'] },                // non-positive revision
    { authorityId: 'auth', revision: 1.5, coordinatorIds: ['box-a'] },              // non-integer revision
    { authorityId: 'auth', revision: '1', coordinatorIds: ['box-a'] },              // revision not a number
    { authorityId: 'auth', revision: 1, coordinatorIds: [tooLong] },                // id too long
    { authorityId: 'auth', revision: 1, coordinatorIds: [12345] },                  // id not a string
    { authorityId: 'auth', revision: 1, coordinatorIds: [{ instanceId: 'box-a' }] }, // id not a string
    { authorityId: 'auth', revision: 1, coordinatorIds: ['box-a', 'box-a'] },       // duplicate
  ];
  for (const populationAssignment of cases) {
    phubRole.hubRoleWithEffects(() => ({ populationAssignment }));
    // The request names the TRUNCATED/NORMALIZED form of the same value: a normalizing validator
    // would admit it, which is exactly the identity confusion this refuses.
    const supplied = String(populationAssignment.coordinatorIds[0]).slice(0, 160) || 'box-a';
    await assert.rejects(
      () => S.hubRole.preflightHubRole(
        { enabled: true, historyMode: 'on-demand', coordinatorIds: [supplied], expectedRevision: 0 },
        owner,
      ),
      (error) => error.code === 'coordinator_assignment_required' && error.status === 409,
      JSON.stringify(populationAssignment),
    );
  }

  // And the honest control: a fully valid, ordered assignment IS admitted (setupRequired false).
  phubRole.hubRoleWithEffects(() => ({ populationAssignment: { authorityId: 'auth-1', revision: 3, coordinatorIds: ['box-primary', 'box-standby'] } }));
  const ok = await S.hubRole.preflightHubRole(
    { enabled: true, historyMode: 'on-demand', coordinatorIds: ['box-primary', 'box-standby'], expectedRevision: 0 },
    owner,
  );
  assert.equal(ok.setupRequired, false);
  S.hubRole._resetForTests();
});

test('only the memory home is sticky: fleet-updates is reassignable under an explicit CAS', async () => {
  S.hubRole._resetForTests();
  S.hubRole.configure({ db: phubRole.hubRoleDbDouble(), selfInstanceId: 'box-self', now: () => HUB_T0, randomUUID: phubRole.uuidSeq() });
  const owner = { principalId: 'owner-1', isOwner: true };
  await S.hubRole.load();

  const first = await S.hubRole.setMachineResponsibility({ name: 'fleet-updates', assigneeInstanceId: 'box-a', expectedRevision: 0 }, owner);
  assert.equal(first.responsibility.revision, 1);
  // Same assignee is still idempotent.
  const same = await S.hubRole.setMachineResponsibility({ name: 'fleet-updates', assigneeInstanceId: 'box-a', expectedRevision: 1 }, owner);
  assert.equal(same.responsibility.revision, 1);
  // A DIFFERENT update coordinator is an explicit reassignment, not a migration…
  const moved = await S.hubRole.setMachineResponsibility({ name: 'fleet-updates', assigneeInstanceId: 'box-b', expectedRevision: 1 }, owner);
  assert.equal(moved.responsibility.assigneeInstanceId, 'box-b');
  assert.equal(moved.responsibility.revision, 2, 'the CAS revision advances');
  // …and a stale expected revision still conflicts.
  await assert.rejects(
    () => S.hubRole.setMachineResponsibility({ name: 'fleet-updates', assigneeInstanceId: 'box-c', expectedRevision: 1 }, owner),
    (error) => error.code === 'role_revision_conflict' && error.status === 409,
  );
  assert.equal((await S.hubRole.readMachineResponsibility('fleet-updates', owner)).assigneeInstanceId, 'box-b');

  // The memory home keeps its sticky rule.
  await S.hubRole.setMachineResponsibility({ name: 'memory-home', assigneeInstanceId: 'box-a', expectedRevision: 0 }, owner);
  await assert.rejects(
    () => S.hubRole.setMachineResponsibility({ name: 'memory-home', assigneeInstanceId: 'box-b', expectedRevision: 1 }, owner),
    (error) => error.code === 'migration_required' && error.status === 409,
  );
  S.hubRole._resetForTests();
});

test('the SERVER manifest seam publishes the cached hub role (pure, no DB read)', () => {
  const { buildServerInstanceManifest } = require('../../../lib/instance-manifest-runtime');
  const manifest = buildServerInstanceManifest({
    db: {}, // no identity readers: the runtime skips them and never touches SQLite
    env: {},
    hubRole: { configured: true, enabled: true, revision: 5, state: 'promoting', historyMode: 'offline', coordinatorIds: ['box-primary', 'box-standby'] },
  });
  assert.equal(manifest.role, 'primary', 'the deployment role keeps its own meaning');
  assert.equal(manifest.primary, true);
  assert.deepEqual(manifest.hub, {
    configured: true,
    enabled: true,
    revision: 5,
    state: 'promoting',
    historyMode: 'offline',
    capabilities: ['hub-role-v1', 'catalog-interest-v1'],
    coordinatorIds: ['box-primary', 'box-standby'],
  });
  // With nothing cached the block is the explicit unconfigured default.
  const bare = buildServerInstanceManifest({ db: {}, env: {} });
  assert.equal(bare.hub.configured, false);
  assert.equal(bare.hub.state, 'unconfigured');
});

test('the owner-channel transport bounds the body, settles on abort/close, and refuses a cross-product route', async () => {
  const { EventEmitter } = require('events');
  const { ownerChannelRequest, buildOwnerChannelRoute } = require('../../../lib/owner-machine-channel');
  const channel = { kind: 'forward', targetInstanceId: 'box-fwd', port: 3556, hostHeader: 'box-fwd.localhost:3556' };

  function fakeHttp({ statusCode = 200, body = '{"ok":true}', abort = false, endWithoutComplete = false } = {}) {
    const calls = [];
    const httpRequest = (options, cb) => {
      calls.push(options);
      const req = new EventEmitter();
      req.write = () => {};
      req.destroy = () => {};
      req.end = () => {
        const res = new EventEmitter();
        res.statusCode = statusCode;
        res.complete = false;
        cb(res);
        if (abort) { res.emit('aborted'); res.emit('close'); return; }
        if (body !== null) res.emit('data', Buffer.from(body));
        if (endWithoutComplete) { res.emit('close'); return; }
        res.complete = true;
        res.emit('end');
      };
      return req;
    };
    return { calls, httpRequest };
  }

  const happy = fakeHttp();
  const ok = await ownerChannelRequest(channel, buildOwnerChannelRoute('roleOperation', { requestId: 'req-op-1' }), undefined, { httpRequest: happy.httpRequest });
  assert.deepEqual([ok.ok, ok.status, ok.json], [true, 200, { ok: true }]);
  assert.equal(happy.calls[0].method, 'GET');
  assert.equal(happy.calls[0].path, '/api/hub-role/operations/req-op-1');
  assert.equal(happy.calls[0].host, '127.0.0.1', 'the forward always dials loopback');
  assert.equal(happy.calls[0].headers.host, 'box-fwd.localhost:3556', 'with the row Host header');
  assert.equal(happy.calls[0].headers.authorization, undefined, 'no credential ever rides the owner channel');

  // A stream that aborts (or closes) without `end` is a FAILURE, never an empty success.
  const aborted = fakeHttp({ abort: true });
  const abortedResult = await ownerChannelRequest(channel, 'manifest', undefined, { httpRequest: aborted.httpRequest });
  assert.equal(abortedResult.ok, false);
  assert.equal(abortedResult.status, 502);
  const closed = fakeHttp({ endWithoutComplete: true });
  const closedResult = await ownerChannelRequest(channel, 'manifest', undefined, { httpRequest: closed.httpRequest });
  assert.equal(closedResult.ok, false);
  assert.equal(closedResult.status, 502);

  // The response bound holds, and no chunk is buffered after the limit.
  const oversize = fakeHttp({ body: `{"pad":"${'x'.repeat(2 * 1024 * 1024)}"}` });
  const oversizeResult = await ownerChannelRequest(channel, 'manifest', undefined, { httpRequest: oversize.httpRequest });
  assert.equal(oversizeResult.ok, false);
  assert.equal(oversizeResult.code, 'owner_channel_response_too_large');

  // EXACT (method, path) pairs: a GET on the PUT route is refused, and nothing is dialled.
  const cross = fakeHttp();
  const crossResult = await ownerChannelRequest(channel, { method: 'GET', path: '/api/hub-role' }, undefined, { httpRequest: cross.httpRequest });
  assert.equal(crossResult.status, 400);
  assert.equal(crossResult.code, 'owner_channel_route_invalid');
  assert.deepEqual(cross.calls, []);

  // An unknown/unsafe route NAME resolves to nothing at all.
  assert.equal(buildOwnerChannelRoute('roleOperation', { requestId: '../etc/passwd' }), null);
  assert.equal(buildOwnerChannelRoute('nope', {}), null);
});

// ===============================================================================================
// The two PURE hub-role cases, moved here from tests-integration/machine-pool-routes.test.js
// (lead-authorized tier correction: both are pure URL logic — no OS network, no child process, no
// real HTTP and no lib/api-router). Every assertion and title is preserved verbatim.
//
// The third case (the INJECTED body reader asserted through the real router) needs
// lib/api-router and therefore belongs to the integration tier; it lives in
// tests-integration/machine-pool-routes.test.js.
// ===============================================================================================

{ const __split_t = require('../../../lib/owner-machine-channel'); S.resolveOwnerMachineChannel = __split_t.resolveOwnerMachineChannel; }

test('resolveOwnerMachineChannel is pure: self, a verified <name>.localhost forward, or no channel', () => {
  const self = S.resolveOwnerMachineChannel({ machine: { instanceId: 'box-self', url: 'http://192.0.2.9:3556' }, selfInstanceId: 'box-self' });
  assert.equal(self.kind, 'self');
  assert.equal(self.targetInstanceId, 'box-self');

  const forward = S.resolveOwnerMachineChannel({ machine: { instanceId: 'box-a', url: 'http://box-a.localhost:3556' }, selfInstanceId: 'box-self' });
  assert.equal(forward.kind, 'forward');
  assert.equal(forward.targetInstanceId, 'box-a');
  assert.equal(forward.host, '127.0.0.1', 'the forward always dials loopback with a Host header');
  assert.equal(forward.port, 3556);

  // A LAN address, a reach/public name or garbage is NOT an owner channel, and the refusal
  // names the safe action instead of guessing one.
  for (const url of ['http://192.0.2.9:3556', 'http://box-a.invalid:3556', 'https://hub.example.com', '', 'not a url']) {
    const none = S.resolveOwnerMachineChannel({ machine: { instanceId: 'box-a', url }, selfInstanceId: 'box-self' });
    assert.equal(none.kind, 'none', `${url} is not an owner channel`);
    assert.equal(none.reason, 'owner_channel_required');
    assert.equal(none.targetInstanceId, 'box-a');
  }
});

test('resolveOwnerMachineChannel refuses a row URL that could reach a DIFFERENT service', () => {
  const base = { machine: { instanceId: 'box-a' }, selfInstanceId: 'box-self' };
  const refused = [
    'http://user:pw@box-a.localhost:3556',   // a credential in the row URL
    'http://box-a.localhost:3556/?x=1',      // a query
    'http://box-a.localhost:3556/#frag',     // a fragment
    'http://box-a.localhost:3556/api/x',     // a non-root path
    'javascript:alert(1)',
    'not a url',
    '',
  ];
  for (const url of refused) {
    const resolved = S.resolveOwnerMachineChannel({ ...base, machine: { instanceId: 'box-a', url } });
    assert.equal(resolved.kind, 'none', url);
    assert.equal(resolved.reason, 'owner_channel_required', url);
  }
  assert.equal(S.resolveOwnerMachineChannel({ ...base, machine: { instanceId: 'box-a', url: 'http://box-a.localhost:3556/' } }).kind, 'forward');
});

// ===============================================================================================
// The hub-role facade's RESPONSIBILITY cache — the two target-owned rows
// (`memory-home`, `fleet-updates`) the memory/join fences and the fleet-leader check read. The REAL
// store is driven through the one closed owner action; the accessor is synchronous (no store read on
// the caller's thread) and hands out copies.
// ===============================================================================================

S.ALL_NULL_RESPONSIBILITIES = { 'memory-home': null, 'fleet-updates': null };
S.OWNER_CTX = { isOwner: true, principalId: 'owner-1' };

test('boot load seeds both responsibility names from the store read op, and the accessor hands out copies', async () => {
  S.hubRole._resetForTests();
  const dbModule = phubRole.recordingHubRoleDb();
  S.hubRole.configure({ db: dbModule, selfInstanceId: 'box-self', now: () => HUB_T0, randomUUID: phubRole.uuidSeq() });
  assert.deepEqual(S.hubRole.currentMachineResponsibilities(), S.ALL_NULL_RESPONSIBILITIES, 'unconfigured authority reads as null, never a throw');

  await S.hubRole.load();
  assert.deepEqual(S.hubRole.currentMachineResponsibilities(), S.ALL_NULL_RESPONSIBILITIES);
  assert.deepEqual(dbModule.ops, ['read'], 'the boot read carries both rows — no per-name round trip');

  await dbModule.hubRoleStoreMutate('responsibilitySet', { name: 'fleet-updates', assigneeInstanceId: 'hub-1', expectedRevision: 0, at: HUB_T0 });
  dbModule.ops.length = 0;
  await S.hubRole.load();
  assert.deepEqual(S.hubRole.currentMachineResponsibilities(), {
    'memory-home': null,
    'fleet-updates': { name: 'fleet-updates', assigneeInstanceId: 'hub-1', revision: 1, updatedAt: HUB_T0 },
  });
  assert.deepEqual(dbModule.ops, ['read']);

  const handed = S.hubRole.currentMachineResponsibilities();
  handed['fleet-updates'].assigneeInstanceId = 'hijacked';
  handed.extra = { name: 'extra' };
  delete handed['fleet-updates'].revision;
  assert.equal(S.hubRole.currentMachineResponsibilities()['fleet-updates'].assigneeInstanceId, 'hub-1', 'a caller cannot mutate permissions');
  assert.equal(dbModule.ops.length, 1, 'the synchronous accessor performs no store call');
  S.hubRole._resetForTests();
});

test('the owner responsibility read hands out a COPY of the cached row', async () => {
  S.hubRole._resetForTests();
  const dbModule = phubRole.hubRoleDbDouble();
  S.hubRole.configure({ db: dbModule, selfInstanceId: 'box-self', now: () => HUB_T0 });
  await dbModule.hubRoleStoreMutate('responsibilitySet', { name: 'memory-home', assigneeInstanceId: 'hub-1', expectedRevision: 0, at: HUB_T0 });

  const read = await S.hubRole.readMachineResponsibility('memory-home', S.OWNER_CTX);
  assert.equal(read.assigneeInstanceId, 'hub-1');
  read.assigneeInstanceId = 'hijacked';
  read.revision = 99;
  assert.equal(S.hubRole.currentMachineResponsibilities()['memory-home'].assigneeInstanceId, 'hub-1', 'mutating the owner read result cannot change the authority the fences see');
  assert.equal(S.hubRole.currentMachineResponsibilities()['memory-home'].revision, 1);
  S.hubRole._resetForTests();
});

test('a failed or empty boot read clears authority AND the role, and reset clears it too', async () => {
  S.hubRole._resetForTests();
  // A previously CONFIGURED role: the boot read below must not leave it in place.
  const configuredRole = { enabled: true, revision: 4, historyMode: 'on-demand', coordinatorIds: [], state: 'ready', updatedAt: HUB_T0 };
  const configured = {
    role: configuredRole,
    responsibilities: { 'memory-home': { name: 'memory-home', assigneeInstanceId: 'hub-1', revision: 1, updatedAt: HUB_T0 }, 'fleet-updates': null },
  };
  S.hubRole.configure({ db: { hubRoleStoreMutate: async () => configured }, selfInstanceId: 'box-self', now: () => HUB_T0 });
  await S.hubRole.load();
  assert.equal(S.hubRole.currentHubRole().revision, 4, 'the configured role was read once');
  assert.equal(S.hubRole.currentMachineResponsibilities()['memory-home'].assigneeInstanceId, 'hub-1');

  // A store whose read fails (owner RPC down, pre-migration handle) retains NOTHING: the reload is the
  // boot truth, so the role falls back to unconfigured and the authority to unassigned.
  S.hubRole.configure({ db: { hubRoleStoreMutate: async () => { throw new Error('owner rpc down'); } }, selfInstanceId: 'box-self' });
  await S.hubRole.load();
  assert.deepEqual(S.hubRole.currentMachineResponsibilities(), S.ALL_NULL_RESPONSIBILITIES, 'a failed boot read is never another configuration');
  assert.equal(S.hubRole.currentHubRole().revision, 0, 'the failed read does not keep the OLD role alive');
  assert.equal(S.hubRole.currentHubRole().configured, false);

  // A store that answers with no rows at all is the same all-null answer.
  S.hubRole.configure({ db: phubRole.hubRoleDbDouble(), selfInstanceId: 'box-self' });
  await S.hubRole.load();
  assert.deepEqual(S.hubRole.currentMachineResponsibilities(), S.ALL_NULL_RESPONSIBILITIES);

  S.hubRole._resetForTests();
  assert.deepEqual(S.hubRole.currentMachineResponsibilities(), S.ALL_NULL_RESPONSIBILITIES, 'reset clears the cache');
});

test('an owner responsibility read/set refreshes the cache, and set still notifies role listeners', async () => {
  S.hubRole._resetForTests();
  const dbModule = phubRole.hubRoleDbDouble();
  const notified = [];
  S.hubRole.configure({ db: dbModule, selfInstanceId: 'box-self', now: () => HUB_T0, onChanged: (...args) => notified.push(args) });
  await dbModule.hubRoleStoreMutate('responsibilitySet', { name: 'fleet-updates', assigneeInstanceId: 'hub-1', expectedRevision: 0, at: HUB_T0 });
  await S.hubRole.load();

  const read = await S.hubRole.readMachineResponsibility('fleet-updates', S.OWNER_CTX);
  assert.equal(read.assigneeInstanceId, 'hub-1');
  assert.equal(S.hubRole.currentMachineResponsibilities()['fleet-updates'].revision, 1, 'the owner read refreshed the cache');

  const set = await S.hubRole.setMachineResponsibility({ name: 'fleet-updates', assigneeInstanceId: 'hub-2', expectedRevision: 1 }, S.OWNER_CTX);
  assert.equal(set.ok, true);
  assert.equal(S.hubRole.currentMachineResponsibilities()['fleet-updates'].assigneeInstanceId, 'hub-2', 'the set refreshed the cache');
  assert.equal(notified.length, 1, 'a successful set notifies the existing role listeners');
  assert.equal(typeof notified[0][0].revision, 'number', 'the role object stays the first listener argument');
  S.hubRole._resetForTests();
});