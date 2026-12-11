'use strict';

// @test-inputs: ../server/parts/48-api-instance.js

//
// Covers:
//   - the manifest gate: every %instance_id% column in the live schema is classified
//     ('live' | 'provenance' | 'live-peer' | 'self') in lib/instance-id-ownership-manifest.js,
//     and every 'live' column is either restamped or has a documented lineage read-fallback
//     (proves the gate actually trips on an unlisted column).
//   - after a simulated re-mint, all seven live ownership pointers resolve to the current
//     id, and the eight named provenance columns are unchanged.
//   - restampOwnerLineage is idempotent — a second run reports 0 changes.
//   - a workspace-binding lookup with a lineage-sibling host id returns the binding
//     instead of failing, even before restampOwnerLineage has run.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const dbModule = require('../db');
const { createMediaStore } = require('../lib/media-store');
const relayStore = require('../lib/remote-relay-store');
const {
  INSTANCE_ID_COLUMN_MANIFEST,
  VALID_CLASSIFICATIONS,
  findManifestEntry,
} = require('../lib/instance-id-ownership-manifest');
const { ensureHubRoleSchema } = require('../lib/migrations/hub-role');
const { LIVE_PEER_OWNER_COLUMNS } = require('../lib/storage/hub-role-store');

// A /:
// the hub-role and population-history ensure-only modules (lib/migrations/hub-role.js,
// lib/migrations/population-history.js) added the %instance_id% columns of the hub/population identity
// namespaces, and added the
// `_ids_json` coordinator columns. Each entry is an explicit [table, column, classification]
// expectation. The operation receipt is provenance; a PROVEN-successor current-owner pointer is
// live-peer-owner; every other namespace is a peer-owned identity a local re-mint must never rewrite;
// and the two `_ids_json` columns that hold NON-instance ids are classified `non-instance-ids` (they
// are enumerated only because the sweep matches the suffix).
const HUB_POPULATION_IDENTITY_COLUMNS = [
  ['hub_role_operations', 'target_instance_id', 'provenance'],
  ['machine_responsibilities', 'assignee_instance_id', 'live-peer-owner'],
  ['population_origin_bindings', 'source_instance_id', 'live-peer'],
  ['population_origin_bindings', 'origin_instance_id', 'live-peer'],
  ['population_history_entries', 'source_instance_id', 'live-peer'],
  ['population_history_sources', 'source_instance_id', 'live-peer'],
  ['population_history_fanout', 'source_instance_id', 'live-peer'],
  ['population_history_replicas', 'primary_instance_id', 'live-peer'],
  ['population_history_file_seed', 'source_instance_id', 'live-peer'],
  // the coordinator id-lists the successor re-key repairs (live-peer-owner), the two
  // historical snapshots of a coordinator list (provenance), and the two `_ids_json` collateral
  // columns that name no machine at all.
  ['hub_role', 'coordinator_ids_json', 'live-peer-owner'],
  ['population_assignment', 'coordinator_ids_json', 'live-peer-owner'],
  ['hub_role_operations', 'coordinator_ids_json', 'provenance'],
  ['coordinator_switch', 'prior_ids_json', 'provenance'],
  ['ctm_runtime_goal_evidence', 'requirement_ids_json', 'non-instance-ids'],
  ['usage_observations', 'canonical_member_observation_ids_json', 'non-instance-ids'],
  // The AUTHORITY-written copy of a
  // population assignment's coordinator list is an immutable historical record (a local re-key keeps
  // the working list and leaves this one byte-for-byte), i.e. provenance — never a local restamp target.
  ['population_assignment', 'authority_coordinator_ids_json', 'provenance'],
  // reverse join (outbound-only-pool-member): the requester peer's own
  // instance id, written verbatim from the inbound join body — a peer-owned identity, never restamped.
  ['machine_pairing_requests', 'instance_id', 'live-peer'],
];

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// Host rename ≠ clone: a hostname change on the same machine, port and data dir is now a
// provable RENAME that keeps the instance id. These fixtures use a hostname change only to force a
// RE-MINT, so they lose the identity file first: with no stored host locator the rename cannot be
// proven and the fingerprint verdict re-mints exactly as before.
function loseIdentityFile(dir) {
  fs.rmSync(path.join(dir, 'instance-id.json'), { force: true });
}

function cleanup(dir) {
  try { dbModule.closeDb(); } catch { /* expected: best-effort teardown */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort cleanup */ }
}

// Shared audit logic: enumerate every column matching `%instance_id%` OR `%_ids_json%` in `db`'s live
// schema and check it against the manifest. extended the sweep to `_ids_json`: a JSON ARRAY
// of instance ids is the same kind of pointer, and the coordinator re-key (store op `successorRekey`)
// rewrites exactly those columns — so the gate must enumerate them or a future coordinator-list column
// could ship unclassified. Exported implicitly via this file so can run it against a throwaway
// raw handle without touching the real db.js schema.
function isInstancePointerColumn(name) {
  const n = String(name).toLowerCase();
  return n.includes('instance_id') || n.endsWith('_ids_json');
}

function auditInstanceIdColumns(db) {
  const tables = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
  ).all().map((r) => r.name).filter((name) => !name.startsWith('_retired_split__'));
  const found = [];
  for (const table of tables) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all();
    for (const c of cols) {
      if (isInstancePointerColumn(c.name)) found.push({ table, column: c.name });
    }
  }
  const unclassified = [];
  const missingFallback = [];
  for (const { table, column } of found) {
    const entry = findManifestEntry(table, column);
    if (!entry) { unclassified.push(`${table}.${column}`); continue; }
    if (!VALID_CLASSIFICATIONS.has(entry.classification)) {
      unclassified.push(`${table}.${column} (invalid classification '${entry.classification}')`);
      continue;
    }
    if (entry.classification === 'live' && !entry.restamped && !entry.readFallback) {
      missingFallback.push(`${table}.${column}`);
    }
  }
  return { found, unclassified, missingFallback };
}

test('manifest entries all have a valid classification and no duplicates', () => {
  const seen = new Set();
  for (const entry of INSTANCE_ID_COLUMN_MANIFEST) {
    const key = `${entry.table}.${entry.column}`;
    assert.equal(seen.has(key), false, `duplicate manifest entry for ${key}`);
    seen.add(key);
    assert.ok(VALID_CLASSIFICATIONS.has(entry.classification), `${key} has invalid classification '${entry.classification}'`);
    if (entry.classification === 'live') {
      assert.ok(entry.restamped === true || !!entry.readFallback,
        `${key} is classified 'live' but has neither restamped:true nor a readFallback`);
    }
  }
});

test('every %instance_id% column in the live schema is classified, and every live one is restamped or has a lineage read-fallback', () => {
  const dir = tempDir('ctm-manifest-gate-');
  const previousDomainSplit = process.env.CTM_DB_DOMAIN_SPLIT;
  process.env.CTM_DB_DOMAIN_SPLIT = '0';
  try {
    dbModule.initDb(path.join(dir, 'task-manager.db'));
    // ctm_remote_audit_log.instance_id is only created lazily on first remote-relay use — force
    // it so the census is exhaustive, not just what a bare initDb() happens to create.
    relayStore.ensureRemoteRelaySchema(dbModule.getDb());
    // the hub-role ensure-only tables are created by the store's first use / the boot
    // catalog; force them here so the census always sees hub_role / hub_role_operations /
    // population_assignment / coordinator_switch (their `_ids_json` columns must be classified).
    ensureHubRoleSchema({ getDb: () => dbModule.getDb() });
    const { unclassified, missingFallback, found } = auditInstanceIdColumns(dbModule.getDb());
    assert.deepEqual(unclassified, [], `unclassified %instance_id%/%_ids_json% column(s) found: ${unclassified.join(', ')}`);
    assert.deepEqual(missingFallback, [], `'live' column(s) with neither restamp nor lineage fallback: ${missingFallback.join(', ')}`);
    assert.ok(found.length >= 30, `sanity: expected the full schema census to find >=30 instance-pointer columns, found ${found.length}`);
    assert.ok(found.some((c) => c.column.endsWith('_ids_json')),
      'sanity: the census must enumerate %_ids_json% columns too (widened the sweep)');
    // A/every hub/population identity column is classified EXPLICITLY, from
    // the LIVE census (not from the manifest alone), and none of them is a local restamp target.
    const liveColumnKeys = new Set(found.map((c) => `${c.table}.${c.column}`));
    for (const [table, column, classification] of HUB_POPULATION_IDENTITY_COLUMNS) {
      const key = `${table}.${column}`;
      assert.ok(liveColumnKeys.has(key),
        `${key} must be present in the live schema census (its ensure-only module is boot-reachable)`);
      const entry = findManifestEntry(table, column);
      assert.ok(entry, `${key} must have an explicit manifest entry`);
      assert.equal(entry.classification, classification, `${key} must be classified '${classification}'`);
      assert.notEqual(entry.restamped, true,
        `${key} is a peer-owned/historical identity namespace — a local re-mint must never restamp it`);
      assert.ok(typeof entry.note === 'string' && entry.note.trim().length > 0,
        `${key} must carry a descriptive factual note`);
    }
  } finally {
    if (previousDomainSplit === undefined) delete process.env.CTM_DB_DOMAIN_SPLIT;
    else process.env.CTM_DB_DOMAIN_SPLIT = previousDomainSplit;
    cleanup(dir);
  }
});

test('the gate DOES fail when a new %instance_id% column is added without a manifest entry', () => {
  // A throwaway raw handle, not db.js's real schema — proves the audit function itself trips,
  // without needing to (destructively) add a real column to the production schema.
  const raw = new Database(':memory:');
  try {
    raw.exec(`
      CREATE TABLE totally_new_widget (
        id INTEGER PRIMARY KEY,
        widget_owner_instance_id TEXT NOT NULL DEFAULT ''
      )
    `);
    const { unclassified } = auditInstanceIdColumns(raw);
    assert.deepEqual(unclassified, ['totally_new_widget.widget_owner_instance_id'],
      'a column added without a manifest entry must be reported as unclassified');
  } finally {
    raw.close();
  }
});

test('the gate ALSO trips on an unclassified %_ids_json% column (the widened sweep)', () => {
  // Same throwaway raw handle, but the column names an ARRAY of machine ids: the successor re-key
  // rewrites exactly this shape, so the sweep must enumerate it. A future coordinator-list column that
  // ships without a manifest entry must fail the gate, not pass silently because it is not `*instance_id*`.
  const raw = new Database(':memory:');
  try {
    raw.exec(`
      CREATE TABLE totally_new_widget (
        id INTEGER PRIMARY KEY,
        widget_owner_ids_json TEXT NOT NULL DEFAULT '[]'
      )
    `);
    const { found, unclassified } = auditInstanceIdColumns(raw);
    assert.deepEqual(found, [{ table: 'totally_new_widget', column: 'widget_owner_ids_json' }],
      'a %_ids_json% column is enumerated by the census');
    assert.deepEqual(unclassified, ['totally_new_widget.widget_owner_ids_json'],
      'a %_ids_json% column added without a manifest entry must be reported as unclassified');
  } finally {
    raw.close();
  }
});

test('the manifest classifies exactly the store\'s live-peer-owner column set, and the store re-keys exactly those', () => {
  // The store op `successorRekey` exports the exact [table, column] pairs it rewrites. The manifest
  // must call EVERY one of them a proven-successor current-owner pointer (`live-peer-owner`) and no
  // other column in that class — so the gate's promise and the op's reach can never drift apart.
  const storeSet = LIVE_PEER_OWNER_COLUMNS.map(([table, column]) => `${table}.${column}`).sort();
  const manifestSet = INSTANCE_ID_COLUMN_MANIFEST
    .filter((entry) => entry.classification === 'live-peer-owner')
    .map((entry) => `${entry.table}.${entry.column}`)
    .sort();
  assert.deepEqual(manifestSet, storeSet,
    'the manifest\'s live-peer-owner entries must equal the store\'s exported re-key column set');
  assert.deepEqual(manifestSet, [
    'hub_role.coordinator_ids_json',
    'machine_responsibilities.assignee_instance_id',
    'population_assignment.coordinator_ids_json',
  ]);
  // The two alias columns are a peer-owned identity NAMESPACE (the recorded proof), classified
  // `live-peer` so no local re-mint ever rewrites a proven edge out from under the graph.
  for (const column of ['prior_id', 'successor_id']) {
    const entry = findManifestEntry('machine_id_aliases', column);
    assert.ok(entry, `machine_id_aliases.${column} must have an explicit manifest entry`);
    assert.equal(entry.classification, 'live-peer', `machine_id_aliases.${column} must be classified 'live-peer'`);
  }
});

test('restampOwnerLineage covers all seven live pointers, leaves the eight named provenance columns untouched, and is idempotent', async () => {
  const sourceDir = tempDir('ctm-wp5-restamp-source-');
  const cloneDir = tempDir('ctm-wp5-restamp-clone-');
  const previousDomainSplit = process.env.CTM_DB_DOMAIN_SPLIT;
  process.env.CTM_DB_DOMAIN_SPLIT = '0';
  let mediaStore;
  try {
    const sourceDb = path.join(sourceDir, 'task-manager.db');
    dbModule.initDb(sourceDb);
    const original = dbModule.getOrCreateInstanceIdentity({ hostname: 'wp5-restamp-host', port: 4200 });
    dbModule.closeDb({ checkpointMode: 'NONE' });

    dbModule.initDb(sourceDb);
    loseIdentityFile(path.dirname(sourceDb));
    const flapped = dbModule.getOrCreateInstanceIdentity({ hostname: 'wp5-restamp-host-renamed', port: 4200 });
    assert.equal(flapped.clone_detected, true, 'sanity: re-mint happened');
    // (cross-host lineage fence): the hostname rename above is only how this fixture forces a
    // re-mint; it is fingerprint-indistinguishable from a cross-machine DB copy, so the edge minted
    // records cross_host=1 and restamp would (correctly) refuse to claim. This test is about
    // SAME-HOST restamp coverage, so stamp the same-host verdict explicitly.
    dbModule.getDomainDb('core').prepare('UPDATE instance_lineage SET cross_host = 0').run();

    const d = dbModule.getDomainDb('core');
    const staleId = original.instance_id;
    const currentId = flapped.instance_id;

    // Seed every live pointer with the now-stale id, and every named provenance column with the
    // ORIGINAL id (which must survive untouched — origin is who created it, not who owns it now).
    d.prepare(
      "INSERT INTO ctm_sessions (id, title, current_owner_instance_id, execution_host_instance_id, origin_instance_id) VALUES (?, ?, ?, ?, ?)"
    ).run('wp5-session-1', 'Restamp Me', staleId, staleId, staleId);
    dbModule.addStartupTask('wp5-session-1', 'Restamp Me', 'echo', [], '/tmp');
    d.prepare(
      'UPDATE startup_tasks SET current_owner_instance_id = ?, ctm_instance_id = ?, origin_instance_id = ? WHERE ctm_session_id = ?'
    ).run(staleId, staleId, staleId, 'wp5-session-1');

    d.prepare(
      `INSERT INTO terminal_draft_images
         (attachment_id, session_id, owner_host_instance_id, working_path, current_filename, current_hash)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run('wp5-attachment-1', 'wp5-session-1', staleId, '/tmp/draft.png', 'draft.png', 'deadbeef');

    d.prepare(
      `INSERT INTO workspace_bindings (logical_id, host_instance_id, host_path, created_at, updated_at)
       VALUES (?, ?, ?, datetime('now'), datetime('now'))`
    ).run('wp5-logical', staleId, '/tmp/wp5-workspace');

    d.prepare(
      `INSERT INTO resource_leases (resource_type, resource_id, holder_instance_id, generation, lease_seconds, renewed_at)
       VALUES (?, ?, ?, 1, 30, datetime('now'))`
    ).run('wp5-resource', 'wp5-resource-1', staleId);

    d.prepare(
      "INSERT INTO agent_sessions (agent_session_id, ctm_session_id, origin_instance_id) VALUES (?, ?, ?)"
    ).run('wp5-agent-session-1', 'wp5-session-1', staleId);
    d.prepare(
      "INSERT INTO runtime_tasks (task_id, ctm_session_id, origin_instance_id, kind, status, started_at, updated_at) VALUES (?, ?, ?, 'test', 'open', ?, ?)"
    ).run('wp5-runtime-task-1', 'wp5-session-1', staleId, Date.now(), Date.now());
    d.prepare(
      "INSERT INTO prompts (title, content, origin_instance_id) VALUES (?, ?, ?)"
    ).run('Prompt', 'content', staleId);
    d.prepare(
      "INSERT INTO folders (name, origin_instance_id) VALUES (?, ?)"
    ).run('Folder', staleId);
    d.prepare(
      `INSERT INTO ctm_runtime_events (event_id, idempotency_key, ctm_session_id, origin_instance_id, adapter, event_type, created_at_ms)
       VALUES (?, ?, ?, ?, 'test', 'test_event', ?)`
    ).run('wp5-event-1', 'wp5-idem-1', 'wp5-session-1', staleId, Date.now());
    d.prepare(
      `INSERT INTO ctm_runtime_route_snapshots (route_id, ctm_session_id, origin_instance_id, created_at_ms)
       VALUES (?, ?, ?, ?)`
    ).run('wp5-route-1', 'wp5-session-1', staleId, Date.now());

    // This is the certificate ISSUER, not a current-holder pointer. Preserve the complete
    // stored certificate across the same-host restamp and reject its use by the new owner.
    d.prepare(`INSERT INTO session_queue_origin
      (ctm_session_id, root_ctm_session_id, parent_ctm_session_id, birth_generation,
       owner_instance_id, source_kind, evidence_sha256, created_at)
      VALUES (?, ?, '', 1, ?, 'automatic', ?, ?)`)
      .run('wp5-session-1', 'wp5-session-1', staleId, 'a'.repeat(64), '2026-11-11T00:00:00.000Z');
    const originStore = require('../lib/storage/session-queue-origin-store').createSessionQueueOriginStore({
      getCoreDb: () => d, getOwnerInstanceId: () => currentId,
    });
    const certificateBefore = originStore.get('wp5-session-1');
    const classification = findManifestEntry('session_queue_origin', 'owner_instance_id');
    assert.equal(classification?.classification, 'provenance');
    assert.notEqual(classification.restamped, true);

    const result = dbModule.restampOwnerLineage({ currentId });
    assert.equal(result.ok, true);
    assert.equal(result.restamped.ctm_sessions, 1);
    assert.equal(result.restamped.startup_tasks, 1);
    assert.equal(result.restamped.ctm_sessions_execution_host, 1);
    assert.equal('terminal_draft_images' in result.restamped, false,
      'draft ownership is normalized by the journal owner, never an independent SQL allocator');
    assert.equal(result.restamped.workspace_bindings, 1);
    assert.equal(result.restamped.workspace_bindings_conflicts_resolved, 0);
    assert.equal(result.restamped.startup_tasks_ctm_instance, 1);
    assert.equal(result.restamped.resource_leases, 1, 'resource_leases.holder_instance_id (found during the census) must be restamped too');

    const lease = d.prepare('SELECT holder_instance_id FROM resource_leases WHERE resource_id = ?').get('wp5-resource-1');
    assert.equal(lease.holder_instance_id, currentId);

    // - all seven live pointers now resolve to currentId ---
    const session = d.prepare(
      'SELECT current_owner_instance_id, execution_host_instance_id, origin_instance_id FROM ctm_sessions WHERE id = ?'
    ).get('wp5-session-1');
    assert.equal(session.current_owner_instance_id, currentId);
    assert.equal(session.execution_host_instance_id, currentId);
    const task = d.prepare('SELECT current_owner_instance_id, ctm_instance_id, origin_instance_id FROM startup_tasks WHERE ctm_session_id = ?').get('wp5-session-1');
    assert.equal(task.current_owner_instance_id, currentId);
    assert.equal(task.ctm_instance_id, currentId);
    assert.equal(d.prepare('SELECT owner_host_instance_id FROM terminal_draft_images WHERE attachment_id = ?')
      .get('wp5-attachment-1').owner_host_instance_id, staleId, 'the generic restamp leaves the draft owner untouched');
    mediaStore = await createMediaStore({
      dataDir: sourceDir, bootId: 'wp5-draft-lineage', currentOwnerId: currentId,
      isSameOwnerLineage: dbModule.isSameOwnerLineage, assertDraftOwner: () => currentId,
      loadUploadRequests: async () => [], loadDrafts: async () => dbModule.loadTerminalDraftRegistry(d),
      projectEntry: async entry => dbModule.applyMediaJournalEntry(entry),
    });
    const draft = d.prepare('SELECT owner_host_instance_id, state_version FROM terminal_draft_images WHERE attachment_id = ?')
      .get('wp5-attachment-1');
    assert.equal(draft.owner_host_instance_id, currentId);
    assert.equal(draft.state_version, 1, 'the sole draft allocator journals and commits the lineage change');
    const binding = d.prepare('SELECT host_instance_id FROM workspace_bindings WHERE logical_id = ?').get('wp5-logical');
    assert.equal(binding.host_instance_id, currentId);

    // - the eight named provenance columns are unchanged ---
    assert.equal(session.origin_instance_id, staleId, 'ctm_sessions.origin_instance_id is provenance');
    assert.equal(task.origin_instance_id, staleId, 'startup_tasks.origin_instance_id is provenance');
    assert.equal(d.prepare('SELECT origin_instance_id FROM agent_sessions WHERE agent_session_id = ?').get('wp5-agent-session-1').origin_instance_id, staleId, 'agent_sessions.origin_instance_id is provenance');
    assert.equal(d.prepare('SELECT origin_instance_id FROM runtime_tasks WHERE task_id = ?').get('wp5-runtime-task-1').origin_instance_id, staleId, 'runtime_tasks.origin_instance_id is provenance');
    assert.equal(d.prepare('SELECT origin_instance_id FROM prompts WHERE title = ?').get('Prompt').origin_instance_id, staleId, 'prompts.origin_instance_id is provenance');
    assert.equal(d.prepare('SELECT origin_instance_id FROM folders WHERE name = ?').get('Folder').origin_instance_id, staleId, 'folders.origin_instance_id is provenance');
    assert.equal(d.prepare('SELECT origin_instance_id FROM ctm_runtime_events WHERE event_id = ?').get('wp5-event-1').origin_instance_id, staleId, 'ctm_runtime_events.origin_instance_id is provenance');
    assert.equal(d.prepare('SELECT origin_instance_id FROM ctm_runtime_route_snapshots WHERE route_id = ?').get('wp5-route-1').origin_instance_id, staleId, 'ctm_runtime_route_snapshots.origin_instance_id is provenance');

    assert.deepEqual(originStore.get('wp5-session-1'), certificateBefore,
      'a local re-mint preserves every field of the issuing-owner certificate');
    await assert.rejects(require('../lib/queue-session-policy').readOrigin('wp5-session-1', {
      getSessionQueueOrigin: id => originStore.get(id), getCurrentHostedInstanceId: () => currentId,
    }), { code: 'queue_origin_unproven' }, 'a lineage restamp cannot transfer queue-origin authority');

    // - idempotent ---
    const second = dbModule.restampOwnerLineage({ currentId });
    assert.equal(second.restamped.ctm_sessions, 0);
    assert.equal(second.restamped.startup_tasks, 0);
    assert.equal(second.restamped.ctm_sessions_execution_host, 0);
    assert.equal(second.restamped.workspace_bindings, 0);
    assert.equal(second.restamped.workspace_bindings_conflicts_resolved, 0);
    assert.equal(second.restamped.startup_tasks_ctm_instance, 0);
    assert.equal(second.restamped.resource_leases, 0, 'idempotent: second run leaves the already-restamped lease alone');
  } finally {
    if (previousDomainSplit === undefined) delete process.env.CTM_DB_DOMAIN_SPLIT;
    else process.env.CTM_DB_DOMAIN_SPLIT = previousDomainSplit;
    if (mediaStore) await mediaStore.close();
    cleanup(sourceDir);
    cleanup(cloneDir);
  }
});

// AC-Cd ("media draft normalization across a cross-host edge leaves drafts"). The
// boot normalization above is a READ closure that WRITES: it hands the media store a
// `isSameOwnerLineage` predicate, and the store journals an owner rewrite for every draft it
// accepts. With the predicate stops at a cross_host = 1 edge, so a draft owned by the id on
// the far side of that edge belongs to ANOTHER machine and must come out of the boot byte-for-byte
// as it went in: same owner, same state_version (a non-candidate is never journaled at all).
test('AC-Cd: boot draft normalization leaves a cross-host prior id\'s draft untouched', async () => {
  const sourceDir = tempDir('ctm-wpc-draft-cross-host-');
  const previousDomainSplit = process.env.CTM_DB_DOMAIN_SPLIT;
  process.env.CTM_DB_DOMAIN_SPLIT = '0';
  let mediaStore;
  try {
    const sourceDb = path.join(sourceDir, 'task-manager.db');
    dbModule.initDb(sourceDb);
    const original = dbModule.getOrCreateInstanceIdentity({ hostname: 'wpc-draft-host', port: 4230 });
    dbModule.closeDb({ checkpointMode: 'NONE' });

    dbModule.initDb(sourceDb);
    loseIdentityFile(path.dirname(sourceDb));
    const cloned = dbModule.getOrCreateInstanceIdentity({ hostname: 'wpc-draft-host-renamed', port: 4230 });
    assert.equal(cloned.clone_detected, true, 'sanity: the rename re-minted the id');

    const d = dbModule.getDomainDb('core');
    const staleId = original.instance_id;
    const currentId = cloned.instance_id;
    // state_version is pinned to a distinctive value so "unchanged" is provable (a raw INSERT would
    // otherwise sit at the column default 0, which a normalized row also passes through).
    d.prepare(
      `INSERT INTO terminal_draft_images
         (attachment_id, session_id, owner_host_instance_id, working_path, current_filename, current_hash, state_version)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run('wpc-cross-host-draft', 'wpc-draft-session', staleId, '/tmp/cross-host.png', 'cross-host.png', 'deadbeef', 3);

    // The case under test: this edge was minted across MACHINES, i.e. the stale id
    // belongs to the machine this data dir was copied FROM.
    d.prepare('UPDATE instance_lineage SET cross_host = 1').run();
    assert.equal(dbModule.isSameOwnerLineage(staleId, currentId), false,
      'sanity: the fixture edge really reads cross-host (otherwise this test proves nothing)');

    mediaStore = await createMediaStore({
      dataDir: sourceDir, bootId: 'wpc-draft-cross-host', currentOwnerId: currentId,
      isSameOwnerLineage: dbModule.isSameOwnerLineage, assertDraftOwner: () => currentId,
      loadUploadRequests: async () => [], loadDrafts: async () => dbModule.loadTerminalDraftRegistry(d),
      projectEntry: async entry => dbModule.applyMediaJournalEntry(entry),
    });

    const draft = d.prepare('SELECT owner_host_instance_id, state_version FROM terminal_draft_images WHERE attachment_id = ?')
      .get('wpc-cross-host-draft');
    assert.equal(draft.owner_host_instance_id, staleId,
      "another machine's draft is never claimed by this host's boot");
    assert.equal(draft.state_version, 3,
      'and never journaled: the sole draft allocator allocated no version for a foreign draft');
  } finally {
    if (previousDomainSplit === undefined) delete process.env.CTM_DB_DOMAIN_SPLIT;
    else process.env.CTM_DB_DOMAIN_SPLIT = previousDomainSplit;
    if (mediaStore) await mediaStore.close();
    cleanup(sourceDir);
  }
});

test('workspace_bindings.host_instance_id restamp resolves a PK conflict by deleting the stale duplicate', () => {
  const dir = tempDir('ctm-wp5-workspace-pk-conflict-');
  const previousDomainSplit = process.env.CTM_DB_DOMAIN_SPLIT;
  process.env.CTM_DB_DOMAIN_SPLIT = '0';
  try {
    const dbPath = path.join(dir, 'task-manager.db');
    dbModule.initDb(dbPath);
    const original = dbModule.getOrCreateInstanceIdentity({ hostname: 'wp5-pk-host', port: 4210 });
    dbModule.closeDb({ checkpointMode: 'NONE' });

    dbModule.initDb(dbPath);
    loseIdentityFile(path.dirname(dbPath));
    const flapped = dbModule.getOrCreateInstanceIdentity({ hostname: 'wp5-pk-host-renamed', port: 4210 });
    assert.equal(flapped.clone_detected, true);
    // (cross-host lineage fence): stamp the same-host verdict on the rename-minted edge —
    // see the comment in the test above.
    dbModule.getDomainDb('core').prepare('UPDATE instance_lineage SET cross_host = 0').run();

    const d = dbModule.getDomainDb('core');
    // Stale binding under the OLD id, and a DIFFERENT host_path already registered under the
    // CURRENT id for the same logical_id — this is exactly the PK-conflict shape a naive
    // `UPDATE ... SET host_instance_id` would violate.
    d.prepare(
      `INSERT INTO workspace_bindings (logical_id, host_instance_id, host_path, created_at, updated_at)
       VALUES ('wp5-pk-logical', ?, '/tmp/stale-path', datetime('now'), datetime('now'))`
    ).run(original.instance_id);
    d.prepare(
      `INSERT INTO workspace_bindings (logical_id, host_instance_id, host_path, created_at, updated_at)
       VALUES ('wp5-pk-logical', ?, '/tmp/current-path', datetime('now'), datetime('now'))`
    ).run(flapped.instance_id);

    const result = dbModule.restampOwnerLineage({ currentId: flapped.instance_id });
    assert.equal(result.ok, true);
    assert.equal(result.restamped.workspace_bindings_conflicts_resolved, 1, 'the stale duplicate must be resolved as a conflict, not silently swallowed or thrown');
    assert.equal(result.restamped.workspace_bindings, 0, 'nothing left to rename after the conflicting duplicate was removed');

    const rows = d.prepare('SELECT host_instance_id, host_path FROM workspace_bindings WHERE logical_id = ?').all('wp5-pk-logical');
    assert.equal(rows.length, 1, 'exactly one binding survives — no duplicate row, no lost binding beyond the one already superseded');
    assert.equal(rows[0].host_instance_id, flapped.instance_id);
    assert.equal(rows[0].host_path, '/tmp/current-path', 'the CURRENT-id binding (the one this process itself wrote after re-minting) is the one that survives');
  } finally {
    if (previousDomainSplit === undefined) delete process.env.CTM_DB_DOMAIN_SPLIT;
    else process.env.CTM_DB_DOMAIN_SPLIT = previousDomainSplit;
    cleanup(dir);
  }
});

test('listHostedWorkspaceBindings with a lineage-sibling host id returns the binding instead of binding_not_available', () => {
  const dir = tempDir('ctm-wp5-workspace-lineage-read-');
  const previousDomainSplit = process.env.CTM_DB_DOMAIN_SPLIT;
  process.env.CTM_DB_DOMAIN_SPLIT = '0';
  try {
    const dbPath = path.join(dir, 'task-manager.db');
    dbModule.initDb(dbPath);
    const original = dbModule.getOrCreateInstanceIdentity({ hostname: 'wp5-read-host', port: 4220 });
    dbModule.closeDb({ checkpointMode: 'NONE' });

    dbModule.initDb(dbPath);
    loseIdentityFile(path.dirname(dbPath));
    const flapped = dbModule.getOrCreateInstanceIdentity({ hostname: 'wp5-read-host-renamed', port: 4220 });
    assert.equal(flapped.clone_detected, true);

    // Do NOT restamp — this test proves the READ path tolerates a lineage sibling even before
    // restampOwnerLineage has ever run (e.g. mid-boot, before the migration ladder reaches it).
    dbModule.upsertHostedWorkspaceBinding({
      logicalId: 'wp5-read-logical',
      hostInstanceId: original.instance_id,
      hostPath: '/tmp/wp5-read-workspace',
    });

    // Sanity: the OLD behavior (exact match only) would return zero rows here.
    const before = dbModule.listHostedWorkspaceBindings(flapped.instance_id);
    assert.equal(before.length, 1, 'a lineage-sibling lookup must return the binding, not binding_not_available');
    assert.equal(before[0].hostPath, '/tmp/wp5-read-workspace');
    assert.equal(before[0].hostInstanceId, original.instance_id, 'the stored row itself is untouched by the read — only the query is lineage-tolerant');

    // An unrelated, non-lineage-linked instance id must still see nothing (no over-broad
    // acceptance — mirrors the "unrelated instance id still fails" contract in
    // local-remote-state-ownership.test.js).
    const unrelated = dbModule.listHostedWorkspaceBindings('ctm-completely-unrelated-instance-id');
    assert.equal(unrelated.length, 0);
  } finally {
    if (previousDomainSplit === undefined) delete process.env.CTM_DB_DOMAIN_SPLIT;
    else process.env.CTM_DB_DOMAIN_SPLIT = previousDomainSplit;
    cleanup(dir);
  }
});

// -------------------------------------------------------------------------
// raw-owner evidence. `_cacheSessionOwnershipProjection` NORMALIZES the raw row for display:
// a blank raw current owner is replaced by THIS instance's id, so a foreign startup mirror with no
// recorded owner is displayed as local. That display default must never be read as EXPORT proof
// (missing owner data is shown as unavailable/partial, never relabeled as synchronized), so
// lib/catalog-owner-evidence.js records the RAW explicit owner privately — a WeakMap keyed by the
// projection object — without adding a single field to the projection.
//
// These cases drive the REAL `_cacheSessionOwnershipProjection` body (tests/helpers/source-slice.js)
// and the REAL evidence module against an isolated S (its own cache Map, its own identity, its own
// prune helper from the same file). No server boot, no primary instance, no DB, no timers.
// -------------------------------------------------------------------------
const vm = require('node:vm');
const { extractFunctionSource, readLogicalSource } = require('../tests/helpers/source-slice');
const catalogOwnerEvidenceStore = require('../lib/catalog-owner-evidence');

// The CTM project's own directory comes from the ONE layout table (tools/lib-repo-layout.js):
// the older single-package layout's name in this tree, `packages/ctm` in the OSS export. A literal spelling would
// name a directory the exported tree does not have (tools/layout-literal-lint.js).
const { projectDirs } = require('../../../tools/lib-repo-layout');
const CTM_DIR = projectDirs().ctm;

// Repo-relative, because that is the base readLogicalSource() resolves against; still a REAL read of
// the split files (the logical source), never a loader stub.
const EVIDENCE_MODULE_PATH = path.join(CTM_DIR, 'lib', 'catalog-owner-evidence.js');
const OWNERSHIP_PART_PATH = path.join(CTM_DIR, 'server', 'parts', '48-api-instance.js');
const EVIDENCE_CURRENT_INSTANCE = 'ctm-evidence-current';
const EVIDENCE_PRIOR_INSTANCE = 'ctm-evidence-prior'; // same host, older id — a lineage sibling
const EVIDENCE_FOREIGN_INSTANCE = 'ctm-evidence-foreign';
const EVIDENCE_SESSION_ID = 'wp4-evidence-session';

// The production body itself, plus the helpers it calls (prune + its rate-limited line, the sticky
// live owner proof, the live-null counter, and the evidence-change announcement). Nothing here copies
// the normalization. The extracted helpers read three module-scope rate-limit counters, which a
// function extraction cannot carry, so they are declared ahead of the bodies.
const EVIDENCE_CACHE_FN_SOURCE = [
  'let _ownerProofPruneLoggedAt = 0;',
  'let _ownerProofLiveNullCount = 0;',
  'let _ownerProofLiveNullLoggedAt = 0;',
  ...[
    '_pruneSessionOwnershipProjectionCache',
    '_noteOwnerProofPrune',
    '_catalogOwnerExportProof',
    '_liveOwnerProof',
    '_noteLiveNullProof',
    '_announceCatalogOwnerEvidenceChange',
    '_cacheSessionOwnershipProjection',
  ]
    .map((name) => extractFunctionSource(readLogicalSource(OWNERSHIP_PART_PATH), name, { kind: 'function' }).text),
].join('\n');

function driveOwnershipCache(raw, opts = {}) {
  const cache = opts.cache || new Map();
  const sessions = opts.sessions || new Map();
  const notifications = opts.notifications || [];
  const evidenceCalls = opts.evidenceCalls || [];
  const sandbox = {
    catalogOwnerEvidence: opts.stubEvidence
      // A COMPLETE evidence dependency, not a remember-only fake: production reads BOTH module
      // functions (the liveness announcement added a `catalogOwnerEvidence` read inside the cache
      // body), and a partial object is a broken fixture rather than a narrower seam — it throws
      // `catalogOwnerEvidence is not a function` from the production body. `remember` is WRAPPED
      // (captured, then delegated to the real one) so this arm can still prove the record call
      // changes nothing about the projection object it is handed.
      ? {
        ...catalogOwnerEvidenceStore,
        rememberCatalogOwnerEvidence: (value, raw) => {
          evidenceCalls.push({ value, raw });
          return catalogOwnerEvidenceStore.rememberCatalogOwnerEvidence(value, raw);
        },
      }
      : catalogOwnerEvidenceStore,
    // The existing debounced broadcast, stubbed: the announcement must go through heartbeatToken
    // (never a new timer of its own), so this recorder is the whole notification surface.
    heartbeatToken: {
      broadcastSessionList: (immediate, fields) => {
        notifications.push({ immediate, reason: fields && fields.reason });
      },
    },
    S: {
      _SESSION_OWNERSHIP_PROJECTION_TTL_MS: 60_000,
      _sessionOwnershipProjectionCache: cache,
      _instanceIdentityAccess: { getInstanceIdentity: () => ({ instanceId: EVIDENCE_CURRENT_INSTANCE }) },
      sessions,
      // Boot-order peer fields the announcement guards on; `undefined` in opts means "already booted".
      _peerCatalogPayload: opts.peerCatalogPayload === undefined ? { wiring: true } : opts.peerCatalogPayload,
      wss: opts.wss === undefined ? { clients: new Set() } : opts.wss,
      errorSink: { report: (tag, err) => { notifications.push({ errorTag: tag, message: err && err.message }); } },
    },
  };
  const cacheSessionOwnershipProjection = vm.runInNewContext(
    `${EVIDENCE_CACHE_FN_SOURCE}\n_cacheSessionOwnershipProjection`,
    sandbox,
    { filename: '48-api-instance.js#ownership-evidence' }
  );
  return { value: cacheSessionOwnershipProjection(EVIDENCE_SESSION_ID, raw), cache, sessions, notifications };
}

test('evidence: a raw explicit current owner is recorded as-is, while display normalization is unchanged', () => {
  const cases = [
    ['raw local', { currentOwnerInstanceId: EVIDENCE_CURRENT_INSTANCE }, EVIDENCE_CURRENT_INSTANCE],
    ['raw lineage-prior id', { currentOwnerInstanceId: EVIDENCE_PRIOR_INSTANCE }, EVIDENCE_PRIOR_INSTANCE],
    ['raw foreign (snake_case alias)', { current_owner_instance_id: EVIDENCE_FOREIGN_INSTANCE }, EVIDENCE_FOREIGN_INSTANCE],
    ['raw foreign (camelCase alias)', { currentOwnerInstanceId: EVIDENCE_FOREIGN_INSTANCE }, EVIDENCE_FOREIGN_INSTANCE],
    ['both aliases agreeing', {
      currentOwnerInstanceId: EVIDENCE_FOREIGN_INSTANCE,
      current_owner_instance_id: EVIDENCE_FOREIGN_INSTANCE,
    }, EVIDENCE_FOREIGN_INSTANCE],
    ['blank camel alias + explicit snake alias', {
      currentOwnerInstanceId: '',
      current_owner_instance_id: EVIDENCE_FOREIGN_INSTANCE,
    }, EVIDENCE_FOREIGN_INSTANCE],
  ];
  for (const [label, raw, expectedOwner] of cases) {
    const { value } = driveOwnershipCache(raw);
    assert.equal(value.ownerInstanceId, expectedOwner, `${label}: the display projection is unchanged`);
    assert.equal(value.currentOwnerInstanceId, expectedOwner, `${label}: both display spellings unchanged`);
    const evidence = catalogOwnerEvidenceStore.catalogOwnerEvidence(value);
    assert.ok(evidence, `${label}: evidence was recorded for the projection object`);
    assert.equal(evidence.ownerInstanceId, expectedOwner,
      `${label}: the evidence keeps the ORIGINAL raw owner (never the normalized default)`);
  }
});

test('evidence: blank/absent/malformed/conflicting raw owner is a KNOWN lack of proof, never the display default', () => {
  const oversize = 'x'.repeat(161);
  const cases = [
    ['blank owner', { currentOwnerInstanceId: '' }, EVIDENCE_CURRENT_INSTANCE],
    ['blank owner + foreign origin/execution host', {
      currentOwnerInstanceId: '',
      originInstanceId: EVIDENCE_FOREIGN_INSTANCE,
      executionHostInstanceId: EVIDENCE_FOREIGN_INSTANCE,
    }, EVIDENCE_CURRENT_INSTANCE],
    ['all-blank legacy row', {
      currentOwnerInstanceId: '',
      current_owner_instance_id: '',
      originInstanceId: '',
      executionHostInstanceId: '',
      syncStatus: 'in_sync',
    }, EVIDENCE_CURRENT_INSTANCE],
    ['absent owner field', { ctmSessionId: EVIDENCE_SESSION_ID }, EVIDENCE_CURRENT_INSTANCE],
    ['non-string owner', { currentOwnerInstanceId: { toString: () => EVIDENCE_CURRENT_INSTANCE } }, EVIDENCE_CURRENT_INSTANCE],
    ['numeric owner', { currentOwnerInstanceId: 42 }, '42'],
    ['padded owner', { currentOwnerInstanceId: ` ${EVIDENCE_CURRENT_INSTANCE} ` }, EVIDENCE_CURRENT_INSTANCE],
    ['oversize owner', { currentOwnerInstanceId: oversize }, oversize],
    ['conflicting aliases', {
      currentOwnerInstanceId: EVIDENCE_CURRENT_INSTANCE,
      current_owner_instance_id: EVIDENCE_FOREIGN_INSTANCE,
    }, EVIDENCE_CURRENT_INSTANCE],
  ];
  for (const [label, raw, displayOwner] of cases) {
    const { value } = driveOwnershipCache(raw);
    assert.equal(value.ownerInstanceId, displayOwner, `${label}: display normalization is untouched`);
    const evidence = catalogOwnerEvidenceStore.catalogOwnerEvidence(value);
    assert.ok(evidence, `${label}: a record exists (known lack of proof, NOT "no record")`);
    assert.equal(evidence.ownerInstanceId, null, `${label}: no raw explicit owner, so no export proof`);
  }
  // The whole point: a blank raw owner is displayed local but must NOT be reported as proof of local.
  const { value: blankRow } = driveOwnershipCache({ currentOwnerInstanceId: '', originInstanceId: EVIDENCE_FOREIGN_INSTANCE });
  assert.equal(blankRow.ownerInstanceId, EVIDENCE_CURRENT_INSTANCE, 'display stays local');
  assert.equal(catalogOwnerEvidenceStore.catalogOwnerEvidence(blankRow).ownerInstanceId, null, 'evidence stays unknown');
});

test('evidence: recording adds no own property and no JSON change to the projection', () => {
  // The projection's PRE-EVIDENCE field set, pinned: the sidecar must add nothing to the value (a
  // later "just put the proof on the projection" change fails here), and this pin does not depend on
  // the two arms below agreeing with each other.
  const PROJECTION_KEYS = [
    'ctmSessionId', 'currentInstanceId', 'current_instance_id', 'ownerInstanceId',
    'currentOwnerInstanceId', 'current_owner_instance_id', 'originInstanceId', 'origin_instance_id',
    'executionHostInstanceId', 'execution_host_instance_id', 'syncStatus', 'sync_status',
    'continuedFromSessionId', 'continued_from_session_id', 'handoffTargetSessionId',
    'handoff_target_session_id', 'readOnly', 'readonly', 'mode',
  ].sort();
  const raws = [
    { currentOwnerInstanceId: EVIDENCE_CURRENT_INSTANCE },
    { currentOwnerInstanceId: '' },
    { current_owner_instance_id: EVIDENCE_FOREIGN_INSTANCE },
  ];
  for (const raw of raws) {
    const withEvidence = driveOwnershipCache(raw).value;
    const evidenceCalls = [];
    const wrappedEvidence = driveOwnershipCache(raw, { stubEvidence: true, evidenceCalls }).value;
    assert.deepEqual(Object.getOwnPropertyNames(withEvidence).sort(), PROJECTION_KEYS,
      'the projection carries exactly its pre-evidence own properties (enumerable or not)');
    assert.deepEqual(Object.keys(withEvidence), Object.keys(wrappedEvidence),
      'no extra enumerable property (same function body, evidence dependency wrapped vs real)');
    assert.equal(JSON.stringify(withEvidence), JSON.stringify(wrappedEvidence),
      'the serialized projection is byte-identical');
    assert.deepEqual(Object.getOwnPropertyNames(withEvidence).sort(), Object.getOwnPropertyNames(wrappedEvidence).sort(),
      'no extra non-enumerable property either');
    // The wrapper captured the record call: it received the very object that is returned, and that
    // object already held exactly the pre-evidence fields when it was recorded.
    assert.equal(evidenceCalls.length, 1, 'the wrapped evidence dependency is called exactly once');
    assert.equal(evidenceCalls[0].value, wrappedEvidence, 'the record call receives the returned projection object');
    assert.deepEqual(Object.getOwnPropertyNames(evidenceCalls[0].value).sort(), PROJECTION_KEYS);
  }
});

test('evidence: typed/getter failures fail closed, non-object keys refuse, and a read copy cannot mutate the record', () => {
  // A throwing getter proves nothing: unknown, never a fallback to an origin/execution-host field.
  const throwingProbe = {};
  catalogOwnerEvidenceStore.rememberCatalogOwnerEvidence(throwingProbe, {
    get currentOwnerInstanceId() { throw new Error('boom'); },
    originInstanceId: EVIDENCE_FOREIGN_INSTANCE,
    executionHostInstanceId: EVIDENCE_FOREIGN_INSTANCE,
  });
  assert.equal(catalogOwnerEvidenceStore.catalogOwnerEvidence(throwingProbe).ownerInstanceId, null,
    'a throwing raw getter is an unknown owner');

  // Non-object keys cannot be WeakMap keys: refuse, never throw.
  for (const key of [null, undefined, 42, 'projection', true]) {
    assert.equal(catalogOwnerEvidenceStore.rememberCatalogOwnerEvidence(key, { currentOwnerInstanceId: EVIDENCE_CURRENT_INSTANCE }), key);
    assert.equal(catalogOwnerEvidenceStore.catalogOwnerEvidence(key), null);
  }
  // An object that was never recorded answers null — "no evidence", a different answer from "unknown".
  assert.equal(catalogOwnerEvidenceStore.catalogOwnerEvidence({}), null);

  const { value } = driveOwnershipCache({ currentOwnerInstanceId: EVIDENCE_FOREIGN_INSTANCE });
  const copy = catalogOwnerEvidenceStore.catalogOwnerEvidence(value);
  assert.equal(Object.isFrozen(copy), true, 'the returned evidence is frozen');
  try { copy.ownerInstanceId = 'mutated'; } catch { /* expected: the write is refused */ }
  const reread = catalogOwnerEvidenceStore.catalogOwnerEvidence(value);
  assert.equal(reread.ownerInstanceId, EVIDENCE_FOREIGN_INSTANCE, 'the stored record is unreachable from the copy');
  assert.notEqual(reread, copy, 'each read is a fresh copy');
});

test('evidence: the cache prune bounds retention and a caller-held projection keeps its evidence', () => {
  const cache = new Map();
  const { value } = driveOwnershipCache({ currentOwnerInstanceId: EVIDENCE_FOREIGN_INSTANCE }, { cache });
  for (let i = 0; i < 600; i += 1) cache.set(`filler-${i}`, { at: 0, value: null });
  // This insert runs the production prune helper from the SAME extracted source.
  driveOwnershipCache({ currentOwnerInstanceId: EVIDENCE_FOREIGN_INSTANCE }, { cache });
  assert.ok(cache.size <= 500, `the existing prune bounded the projection cache (size ${cache.size})`);
  assert.equal(cache.has(EVIDENCE_SESSION_ID), false, 'the evicted projection is gone from the cache map');
  assert.equal(catalogOwnerEvidenceStore.catalogOwnerEvidence(value).ownerInstanceId, EVIDENCE_FOREIGN_INSTANCE,
    'evidence for a projection the caller still holds survives the prune (no id-keyed side table to outlive it)');

  const moduleSource = readLogicalSource(EVIDENCE_MODULE_PATH);
  assert.deepEqual(Object.keys(catalogOwnerEvidenceStore).sort(),
    ['catalogOwnerEvidence', 'rawExplicitOwner', 'rememberCatalogOwnerEvidence'],
    'the module exports only its two evidence functions and the pure raw-owner reader');
  assert.match(moduleSource, /new WeakMap\(\)/, 'the one side table is a WeakMap');
  assert.doesNotMatch(moduleSource, /new Map\(|setTimeout|setInterval|setImmediate/, 'no id-keyed map, no timers');
  assert.doesNotMatch(moduleSource, /require\(\s*['"][^'"]*server\//, 'the module never imports back into server code');
  assert.doesNotMatch(moduleSource, /node:fs|readFileSync|writeFileSync|process\.env/, 'no filesystem or env reads');
});

// -------------------------------------------------------------------------
// COLD-OWNER-HYDRATION LIVENESS.
//
// A cold owner read returning no row caches the projection with an UNKNOWN proof. The hydration that
// follows only reaches `_cacheSessionOwnershipProjection`, the 3 s live-status heartbeat sends a
// status token rather than a catalog build, and the peer stream's healthy baseline then skips its
// polls — so the session would stay missing from the peer catalog until an unrelated event. These
// cases pin the announcement (`heartbeatToken.broadcastSessionList(false, ...)`, the EXISTING
// debounce) on the proof CHANGING and on nothing else, plus the single-session memo invalidation.
// -------------------------------------------------------------------------
test('liveness: cold unknown proof then a local hydration notifies exactly once and drops only that session memo', () => {
  const cache = new Map();
  const sessions = new Map();
  const notifications = [];
  const manager = { id: EVIDENCE_SESSION_ID, _lightPayloadMemo: { key: 'stale-owner' } };
  const other = { id: 'wp4-other-session', _lightPayloadMemo: { key: 'other-owner' } };
  sessions.set(EVIDENCE_SESSION_ID, manager);
  sessions.set(other.id, other);

  // 1. Cold read: no row at all → the id is cached with NO export proof (display stays local).
  const cold = driveOwnershipCache(null, { cache, sessions, notifications });
  assert.equal(cold.value, null);
  assert.equal(notifications.length, 0, 'unknown -> unknown is silent');

  // 2. The async hydration for the SAME id: an explicit local owner.
  const hydrated = driveOwnershipCache({ currentOwnerInstanceId: EVIDENCE_CURRENT_INSTANCE }, { cache, sessions, notifications });
  assert.equal(catalogOwnerEvidenceStore.catalogOwnerEvidence(hydrated.value).ownerInstanceId, EVIDENCE_CURRENT_INSTANCE);
  assert.equal(notifications.length, 1, 'unknown -> known announces exactly once');
  assert.equal(notifications[0].immediate, false, 'debounced mode: the existing debounce coalesces');
  assert.equal(notifications[0].reason, 'catalog-owner-evidence-changed');
  assert.equal(cache.get(EVIDENCE_SESSION_ID).value, hydrated.value, 'the cache holds the returned projection object itself');
  assert.equal(manager._lightPayloadMemo, undefined, 'the changed session memo is dropped so the flush republishes its row');
  assert.equal(other._lightPayloadMemo.key, 'other-owner', 'only the changed session is invalidated');
});

test('liveness: a same-owner TTL refresh and unknown -> unknown add zero broadcasts', () => {
  const cache = new Map();
  const sessions = new Map();
  const notifications = [];
  driveOwnershipCache({ currentOwnerInstanceId: EVIDENCE_FOREIGN_INSTANCE }, { cache, sessions, notifications });
  assert.equal(notifications.length, 1, 'the first proof for this id is unknown -> known');
  driveOwnershipCache({ currentOwnerInstanceId: EVIDENCE_FOREIGN_INSTANCE }, { cache, sessions, notifications });
  driveOwnershipCache({ current_owner_instance_id: EVIDENCE_FOREIGN_INSTANCE }, { cache, sessions, notifications });
  assert.equal(notifications.length, 1, 'an unchanged explicit owner (TTL refresh) never re-announces');

  const blankCache = new Map();
  const blankNotifications = [];
  driveOwnershipCache({ currentOwnerInstanceId: '' }, { cache: blankCache, notifications: blankNotifications });
  driveOwnershipCache({ currentOwnerInstanceId: '', originInstanceId: EVIDENCE_FOREIGN_INSTANCE }, { cache: blankCache, notifications: blankNotifications });
  assert.equal(blankNotifications.length, 0, 'unknown -> unknown stays silent, whatever the origin/execution host says');
});

test('liveness: known -> unknown/foreign and the raw-null branch announce; a pre-boot call does not', () => {
  const cache = new Map();
  const sessions = new Map();
  const notifications = [];
  const step = (raw, label) => {
    const before = notifications.length;
    const result = driveOwnershipCache(raw, { cache, sessions, notifications });
    return { result, added: notifications.length - before, label };
  };
  assert.equal(step({ currentOwnerInstanceId: EVIDENCE_CURRENT_INSTANCE }).added, 1, 'first proof: unknown -> known');
  assert.equal(step({ currentOwnerInstanceId: EVIDENCE_CURRENT_INSTANCE }).added, 0, 'same owner: silent');
  assert.equal(step({ currentOwnerInstanceId: EVIDENCE_FOREIGN_INSTANCE }).added, 1, 'local -> foreign announces');
  assert.equal(step({ currentOwnerInstanceId: EVIDENCE_FOREIGN_INSTANCE }).added, 0, 'same foreign owner: silent');
  assert.equal(step(null).added, 1, 'foreign -> raw-null branch loses the known owner, so it announces');
  assert.equal(step(null).added, 0, 'nothing known -> null stays silent');
  assert.equal(step({ currentOwnerInstanceId: '' }).added, 0, 'null -> blank is still unknown');
  assert.equal(step({ currentOwnerInstanceId: EVIDENCE_FOREIGN_INSTANCE }).added, 1, 'unknown -> known announces again');

  // Boot order: before the peer catalog stream / ws server exist there is nothing to repair and
  // nothing may throw — the first post-boot catalog build already carries the hydrated state.
  const preBoot = [];
  driveOwnershipCache({ currentOwnerInstanceId: EVIDENCE_CURRENT_INSTANCE }, { notifications: preBoot, peerCatalogPayload: null });
  driveOwnershipCache({ currentOwnerInstanceId: EVIDENCE_CURRENT_INSTANCE }, { notifications: preBoot, wss: null });
  assert.equal(preBoot.length, 0, 'the announcement checks boot readiness instead of assuming it');
});

// -------------------------------------------------------------------------
// COMMIT-TIME REPUBLISH.
//
// The create path sends the optimistic `created` frame and the initial session-list broadcast
// BEFORE the atomic startup/ownership write settles (lib/session-create/response.js). An
// ownership read taken in that window caches an UNKNOWN proof that then stays "fresh" for the whole
// TTL, and a healthy empty peer baseline elides its polls — so the session would stay withheld from
// the peer catalog until some unrelated event. `_refreshCommittedSessionOwnershipProjection`
// (server/parts/48-api-instance.js) is the ONE post-commit re-read: it waits on the EXISTING
// persistence promise, drains a stale pre-commit in-flight read, then takes exactly ONE fresh
// authoritative read through the existing `_refreshSessionOwnershipProjection` ->
// `_cacheSessionOwnershipProjection` -> changed-proof announcement path.
//
// These cases drive the REAL function bodies (tests/helpers/source-slice.js + vm): no server boot,
// no DB, no timers, and the raw read fixture states its own authoritative return.
//
// The refresh body composes THREE announcements — the cache write's raw-proof announcement above, and
// the projection-change pair (`_ownershipProjectionSignature` / `_notifyOwnershipProjectionChanged`)
// the refresh itself owns. All three are the REAL bodies here: a fixture that stubbed them would
// answer its own question, and one that omitted them (as this fixture first did) throws
// `_ownershipProjectionSignature is not defined` the moment a commit-time read lands a change.
// -------------------------------------------------------------------------
const COMMITTED_REFRESH_FN_SOURCE = [
  EVIDENCE_CACHE_FN_SOURCE,
  ...[
    '_ownershipProjectionSignature',
    '_notifyOwnershipProjectionChanged',
    '_refreshSessionOwnershipProjection',
    '_refreshCommittedSessionOwnershipProjection',
  ]
    .map((name) => extractFunctionSource(readLogicalSource(OWNERSHIP_PART_PATH), name, { kind: 'function' }).text),
].join('\n');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

// `read(index)` is the raw fixture's own authoritative return: a raw row, null/undefined (no row),
// an Error (a failed read), or a promise for full control of when it settles.
function driveCommittedRefresh(opts = {}) {
  const cache = opts.cache || new Map();
  const inflight = opts.inflight || new Map();
  const sessions = opts.sessions || new Map();
  const notifications = opts.notifications || [];
  const reports = opts.reports || [];
  const reads = opts.reads || [];
  const events = opts.events || [];
  const read = opts.read || (() => null);
  const sandbox = {
    // The production body reads CTM_SESSION_OWNERSHIP_READ_TIMEOUT_MS through this global.
    process: { env: {} },
    catalogOwnerEvidence: catalogOwnerEvidenceStore,
    heartbeatToken: {
      broadcastSessionList: (immediate, fields) => notifications.push({ immediate, reason: fields && fields.reason }),
    },
    runCtm: {
      _runReadPoolOp: (op, payload, options) => {
        const index = reads.length;
        reads.push({ op, payload, options });
        events.push(`read:${index}`);
        const result = read(index, payload);
        if (result instanceof Error) return Promise.reject(result);
        if (result && typeof result.then === 'function') return result;
        return Promise.resolve({ ownership: result === undefined ? null : result });
      },
    },
    S: {
      _SESSION_OWNERSHIP_PROJECTION_TTL_MS: 60_000,
      _sessionOwnershipProjectionCache: cache,
      _sessionOwnershipProjectionInflight: inflight,
      _instanceIdentityAccess: { getInstanceIdentity: () => ({ instanceId: EVIDENCE_CURRENT_INSTANCE }) },
      sessions,
      // The memo invalidation the projection announcement performs goes through the production
      // `S.getSession` seam (server/state.js), so the fixture injects that ONE accessor rather than
      // making the production body reach into `S.sessions` directly.
      getSession: (id) => sessions.get(id) || null,
      _peerCatalogPayload: { wiring: true },
      wss: { clients: new Set() },
      dbModule: { getDbPath: () => '/tmp/ctm-committed-ownership.db' },
      errorSink: { report: (tag, err, fields) => reports.push({ tag, message: err && err.message, fields }) },
    },
  };
  const scope = vm.runInNewContext(
    `${COMMITTED_REFRESH_FN_SOURCE}\n({ _cacheSessionOwnershipProjection, _refreshSessionOwnershipProjection, _refreshCommittedSessionOwnershipProjection })`,
    sandbox,
    { filename: '48-api-instance.js#committed-ownership-refresh' }
  );
  return {
    refreshCommitted: scope._refreshCommittedSessionOwnershipProjection,
    // The REAL pre-commit read: it owns the in-flight map entry and its own `finally` clears it.
    startOwnershipRead: scope._refreshSessionOwnershipProjection,
    cacheProjection: scope._cacheSessionOwnershipProjection,
    cache,
    inflight,
    sessions,
    notifications,
    reports,
    reads,
    events,
    sessionSet: (id, extra) => {
      const session = { id, ...(extra || {}) };
      sessions.set(id, session);
      return session;
    },
  };
}

test('commit refresh: the stale pre-commit read is drained through its REAL cleanup, and the ONE post-commit read starts only after it settles', async () => {
  const staleRead = deferred();
  const events = [];
  const f = driveCommittedRefresh({
    events,
    read: (index) => (index === 0 ? staleRead.promise : { currentOwnerInstanceId: EVIDENCE_CURRENT_INSTANCE }),
  });
  f.sessionSet(EVIDENCE_SESSION_ID);
  // The pre-commit path (the REAL `_refreshSessionOwnershipProjection`) started read 0 for this id
  // and has not settled it: only ITS OWN `finally` clears the in-flight entry, which is exactly why
  // the commit-time helper must drain it rather than accept the entry as its own fresh read.
  f.startOwnershipRead(EVIDENCE_SESSION_ID);
  staleRead.promise.then(() => { events.push('stale-read-settled'); }, () => { events.push('stale-read-settled'); });
  assert.equal(f.inflight.has(EVIDENCE_SESSION_ID), true, 'the real pre-commit read owns the in-flight entry');
  assert.equal(f.reads.length, 1, 'read 0 is the stale pre-commit read');

  const commit = deferred();
  const done = f.refreshCommitted(EVIDENCE_SESSION_ID, commit.promise);
  // Pre-commit, synchronously: the commit promise is unresolved, so the hook has read nothing.
  assert.equal(f.reads.length, 1, 'nothing is read on the pre-commit window');
  assert.equal(f.cache.has(EVIDENCE_SESSION_ID), false, 'nothing is cached on the pre-commit window');

  commit.resolve(true);
  // Causal barrier: the SAME commit promise, awaited after the hook registered its own await on it.
  // The stale read is still pending, so no second read can have been issued yet.
  await commit.promise;
  assert.equal(f.reads.length, 1, 'no read is issued while the stale pre-commit read is still in flight');

  staleRead.resolve({ ownership: null });
  await done;
  assert.deepEqual(events, ['read:0', 'stale-read-settled', 'read:1'],
    'the stale read settles BEFORE the one fresh post-commit read starts');
  assert.equal(f.reads.length, 2, 'exactly one fresh authoritative read after the commit');
  assert.equal(f.reads[1].op, 'readSessionOwnership');
  assert.equal(f.reads[1].payload.sessionId, EVIDENCE_SESSION_ID);
  assert.equal(f.inflight.has(EVIDENCE_SESSION_ID), false, "the real read's finally cleared the in-flight entry");
  assert.equal(f.cache.get(EVIDENCE_SESSION_ID).value.ownerInstanceId, EVIDENCE_CURRENT_INSTANCE);
});

test('commit refresh: a stale pre-commit read that FAILS is still drained through its real cleanup, and the fresh read still runs', async () => {
  const staleRead = deferred();
  const events = [];
  const f = driveCommittedRefresh({
    events,
    read: (index) => (index === 0 ? staleRead.promise : { currentOwnerInstanceId: EVIDENCE_CURRENT_INSTANCE }),
  });
  f.sessionSet(EVIDENCE_SESSION_ID);
  const stale = f.startOwnershipRead(EVIDENCE_SESSION_ID);
  stale.catch(() => {}); // the hook drains this same promise; this handle is only so the fixture holds no unhandled rejection
  staleRead.promise.then(() => { events.push('stale-read-settled'); }, () => { events.push('stale-read-settled'); });

  const done = f.refreshCommitted(EVIDENCE_SESSION_ID, Promise.resolve(true));
  assert.equal(f.reads.length, 1, 'nothing is read while the stale pre-commit read is pending');
  staleRead.reject(new Error('stale pre-commit read failed'));
  await done;
  assert.deepEqual(events, ['read:0', 'stale-read-settled', 'read:1'],
    'the failed stale read settles BEFORE the one fresh post-commit read starts');
  assert.equal(f.reads.length, 2, "the stale failure is not this caller's problem — the fresh read still runs");
  assert.equal(f.inflight.has(EVIDENCE_SESSION_ID), false, "the real read's finally cleared the in-flight entry");
  assert.deepEqual(f.reports, [], 'the ignored stale failure is not reported as this hook failing');
  assert.equal(f.cache.get(EVIDENCE_SESSION_ID).value.ownerInstanceId, EVIDENCE_CURRENT_INSTANCE);
});

test('commit refresh: the committed raw explicit local owner replaces the withheld proof and announces through the existing broadcast', async () => {
  const f = driveCommittedRefresh({ read: () => ({ currentOwnerInstanceId: EVIDENCE_CURRENT_INSTANCE }) });
  const manager = f.sessionSet(EVIDENCE_SESSION_ID, { _lightPayloadMemo: { key: 'stale-owner' } });
  // The pre-commit cold read (the OLD path) found no row: a KNOWN lack of proof, silent, fresh for
  // the whole TTL — this is exactly the state the commit-time re-read has to lift.
  f.cacheProjection(EVIDENCE_SESSION_ID, null);
  assert.equal(catalogOwnerEvidenceStore.catalogOwnerEvidence(f.cache.get(EVIDENCE_SESSION_ID).value), null);
  assert.deepEqual(f.notifications, [], 'the cold unknown proof announces nothing');

  assert.equal(await f.refreshCommitted(EVIDENCE_SESSION_ID, Promise.resolve(true)), null);
  const projection = f.cache.get(EVIDENCE_SESSION_ID).value;
  assert.equal(catalogOwnerEvidenceStore.catalogOwnerEvidence(projection).ownerInstanceId, EVIDENCE_CURRENT_INSTANCE,
    'the committed raw explicit owner is the export proof (never this instance id as a fallback)');
  assert.equal(f.notifications.length, 1, 'unknown -> known announces exactly once');
  assert.equal(f.notifications[0].immediate, false, 'debounced mode: the EXISTING debounce coalesces');
  assert.equal(f.notifications[0].reason, 'catalog-owner-evidence-changed');
  assert.equal(manager._lightPayloadMemo, undefined,
    'the changed session memo is dropped so the debounced flush republishes its row');
  assert.deepEqual(f.reports, [], 'a clean commit-time refresh reports nothing');
});

test('commit refresh: one refresh that moves BOTH the raw proof and the projection announces exactly once', async () => {
  // The duplicate this pins: the cache write already announces a MOVED raw proof
  // (`catalog-owner-evidence-changed`), so the refresh's own projection-change announcement must
  // stand down — one landed change is one broadcast, whichever part notices it.
  const f = driveCommittedRefresh({
    read: () => ({
      currentOwnerInstanceId: EVIDENCE_FOREIGN_INSTANCE,
      originInstanceId: 'wp4-origin-new',
      executionHostInstanceId: 'wp4-host-new',
    }),
  });
  const manager = f.sessionSet(EVIDENCE_SESSION_ID);
  f.cacheProjection(EVIDENCE_SESSION_ID, {
    currentOwnerInstanceId: EVIDENCE_CURRENT_INSTANCE,
    originInstanceId: '',
    executionHostInstanceId: '',
    syncStatus: '',
  });
  manager._lightPayloadMemo = { key: 'stale-both' };
  f.notifications.length = 0;

  assert.equal(await f.refreshCommitted(EVIDENCE_SESSION_ID, Promise.resolve(true)), null);
  const projection = f.cache.get(EVIDENCE_SESSION_ID).value;
  assert.equal(projection.originInstanceId, 'wp4-origin-new', 'the projection really did move');
  assert.equal(catalogOwnerEvidenceStore.catalogOwnerEvidence(projection).ownerInstanceId, EVIDENCE_FOREIGN_INSTANCE,
    'the private raw proof is the committed explicit owner');
  assert.equal(f.reads.length, 1, 'still exactly one authoritative read');
  assert.deepEqual(f.notifications.map((n) => n.reason), ['catalog-owner-evidence-changed'],
    'the proof announcement is the one broadcast — the projection announcement must not add a second');
  assert.equal(f.notifications[0].immediate, false, 'debounced mode: the EXISTING debounce coalesces');
  assert.equal(manager._lightPayloadMemo, undefined, 'the moved session memo is dropped exactly as before');
});

test('commit refresh: an unchanged raw proof with a changed projection announces exactly once as ownership-projection', async () => {
  // The other half: when only the DISPLAY projection moves (origin/executionHost), nothing in the
  // evidence path fires, so exactly one `ownership-projection` broadcast must still reach the row —
  // the behavior, now pinned through the commit-time path.
  const f = driveCommittedRefresh({
    read: () => ({
      currentOwnerInstanceId: EVIDENCE_FOREIGN_INSTANCE,
      originInstanceId: 'wp4-origin-new',
      executionHostInstanceId: 'wp4-host-new',
      syncStatus: 'synced',
    }),
  });
  const manager = f.sessionSet(EVIDENCE_SESSION_ID);
  f.cacheProjection(EVIDENCE_SESSION_ID, {
    currentOwnerInstanceId: EVIDENCE_FOREIGN_INSTANCE,
    originInstanceId: 'wp4-origin-old',
    executionHostInstanceId: 'wp4-host-old',
    syncStatus: 'in_sync',
  });
  manager._lightPayloadMemo = { key: 'stale-origin' };
  f.notifications.length = 0;

  assert.equal(await f.refreshCommitted(EVIDENCE_SESSION_ID, Promise.resolve(true)), null);
  const projection = f.cache.get(EVIDENCE_SESSION_ID).value;
  assert.equal(projection.originInstanceId, 'wp4-origin-new', 'the corrected origin landed in the cache');
  assert.equal(projection.executionHostInstanceId, 'wp4-host-new', 'the corrected execution host landed too');
  assert.equal(catalogOwnerEvidenceStore.catalogOwnerEvidence(projection).ownerInstanceId, EVIDENCE_FOREIGN_INSTANCE,
    'the raw export proof is unchanged, so the evidence path stays silent');
  assert.equal(f.reads.length, 1, 'exactly one authoritative read');
  assert.deepEqual(f.notifications.map((n) => n.reason), ['ownership-projection'],
    'a projection-only move announces exactly once, through the projection path');
  assert.equal(f.notifications[0].immediate, false, 'debounced mode: the EXISTING debounce coalesces');
  assert.equal(manager._lightPayloadMemo, undefined, 'the memo is dropped so the debounced flush republishes its row');
  assert.deepEqual(f.reports, [], 'a clean commit-time refresh reports nothing');
});

test('commit refresh: a false/rejected persistence or a vanished session reads nothing and fabricates no proof', async () => {
  const f = driveCommittedRefresh({ read: () => ({ currentOwnerInstanceId: EVIDENCE_CURRENT_INSTANCE }) });
  f.sessionSet(EVIDENCE_SESSION_ID);

  assert.equal(await f.refreshCommitted(EVIDENCE_SESSION_ID, Promise.resolve(false)), null);
  assert.deepEqual(f.reads, [], 'a startup record that failed to persist is never re-read');
  assert.equal(f.cache.has(EVIDENCE_SESSION_ID), false, 'no proof is fabricated for it');

  assert.equal(await f.refreshCommitted(EVIDENCE_SESSION_ID, Promise.reject(new Error('startup_tasks write failed'))), null);
  assert.deepEqual(f.reads, [], 'a rejected persistence is not a commit either');
  assert.equal(f.cache.has(EVIDENCE_SESSION_ID), false);
  assert.deepEqual(f.reports.map((report) => report.tag), ['session-ownership:startup-persistence-failed']);
  assert.equal(f.reports[0].message, 'startup_tasks write failed');
  assert.equal(f.reports[0].fields.sessionId, EVIDENCE_SESSION_ID);
  assert.deepEqual(f.notifications, [], 'nothing is exported (or announced) for an uncommitted row');

  // A session that is no longer live (torn down / never registered) is not re-read either.
  assert.equal(await f.refreshCommitted('wp4-absent-session', Promise.resolve(true)), null);
  assert.deepEqual(f.reads, []);

  // …and one that goes away WHILE the stale read drains is re-checked before the fresh read: the
  // live-session gate answers "present" at the commit and "gone" only afterwards, so its SECOND
  // answer (plus the read count) is the proof — a counter, never a guessed microtask count.
  const staleRead = deferred();
  const hasAnswers = [];
  const vanished = driveCommittedRefresh({
    sessions: { has: (id) => { hasAnswers.push(id); return hasAnswers.length === 1; }, get: () => undefined },
    read: (index) => (index === 0 ? staleRead.promise : { currentOwnerInstanceId: EVIDENCE_CURRENT_INSTANCE }),
  });
  vanished.startOwnershipRead(EVIDENCE_SESSION_ID);
  const drained = vanished.refreshCommitted(EVIDENCE_SESSION_ID, Promise.resolve(true));
  assert.deepEqual(hasAnswers, [], 'the hook cannot have run yet — it awaits the commit first');
  staleRead.resolve({ ownership: null });
  assert.equal(await drained, null);
  assert.deepEqual(hasAnswers, [EVIDENCE_SESSION_ID, EVIDENCE_SESSION_ID],
    'the live-session gate is consulted again AFTER the drain');
  assert.equal(vanished.reads.length, 1, 'and no fresh read is issued for a session that went away');
});

test('commit refresh: a failed authoritative read is reported through the error sink, caches nothing, and never rejects', async () => {
  const f = driveCommittedRefresh({ read: () => new Error('read pool unavailable') });
  f.sessionSet(EVIDENCE_SESSION_ID);
  // The session is already running: the hook resolves, it never fails the create path.
  assert.equal(await f.refreshCommitted(EVIDENCE_SESSION_ID, Promise.resolve(true)), null);
  assert.equal(f.reads.length, 1, 'the one read was attempted');
  assert.equal(f.cache.has(EVIDENCE_SESSION_ID), false,
    'a failed read caches NOTHING — never this instance id as a permissive fallback owner');
  assert.deepEqual(f.reports.map((report) => report.tag), ['session-ownership:committed-refresh-failed']);
  assert.equal(f.reports[0].message, 'read pool unavailable');
  assert.equal(f.reports[0].fields.sessionId, EVIDENCE_SESSION_ID);
  assert.deepEqual(f.notifications, [], 'a failed read announces nothing');
});

test('commit refresh: the create path fires the hook AFTER the commit without blocking the optimistic created frame or the initial broadcast', async () => {
  // Require the ACTUAL production orchestration wrapper (server/parts/34-api-resume.js -> service),
  // not the inner response module, so this case proves the real create-path lifecycle.
  const { finalizeProviderSession } = require('../lib/session-create/service');
  const startup = deferred();
  const hooked = deferred();
  const hookCalls = [];
  const frames = [];
  const broadcasts = [];
  const session = { id: 'wp4-hook-session', title: 'Hook', label: 'Hook', cwd: '/tmp' };
  const runtime = {
    LAUNCH_PLAN_CACHE_ENABLED: true,
    setupQueueForSession: () => {},
    detectAgentType: () => 'shell',
    extractResumeTarget: () => null,
    _detachOwnerMutation: () => {},
    _queueCodexSessionLink: async () => ({ thread: null }),
    _materializeRestoredSessionIndex: () => {},
    _persistSessionRenameOnDbOwner: () => {},
    _sessionPayload: () => ({ agentType: 'shell' }),
    _sessionStream: null,
    _wsSend: (ws, value) => frames.push(JSON.parse(value)),
    broadcastSessionList: (immediate, fields) => broadcasts.push({ immediate, reason: fields && fields.reason }),
    dbModule: {},
    path,
    recordSessionDiagnostic: () => {},
    getAgentCapabilities: () => ({}),
    // The production dependency (init/10 -> parts/48). It is invoked, never awaited, and its own
    // await on the SAME persistence promise is what makes its read "after commit".
    refreshCommittedSessionOwnership: async (id, persistence) => {
      const call = { id, persistence, committed: undefined };
      hookCalls.push(call);
      call.committed = await persistence;
      hooked.resolve(call.committed);
    },
  };
  finalizeProviderSession(runtime, {
    args: [], branch: '', cmd: 'bash', createAgentType: 'shell', cwd: '/tmp', existingTitle: null,
    hasExplicitClientTitle: false, id: session.id, msg: {}, preparedLaunchPlan: {},
    ptyProcess: { pid: 4242 }, session, startupPersistence: startup.promise, title: 'Hook', ws: { readyState: 1 },
  });

  // Synchronous, pre-commit: the optimistic `created` frame and the initial session-list broadcast
  // are already out, and the hook was invoked with the EXISTING promise — never awaited.
  assert.equal(frames.length, 1);
  assert.equal(frames[0].type, 'created');
  assert.equal(frames[0].id, session.id);
  assert.equal(broadcasts.length, 1);
  assert.equal(broadcasts[0].reason, 'session-create');
  assert.equal(hookCalls.length, 1);
  assert.equal(hookCalls[0].id, session.id);
  assert.equal(hookCalls[0].persistence, startup.promise,
    'the hook receives the EXISTING persistence promise, never a new one');
  assert.equal(hookCalls[0].committed, undefined,
    'pre-commit, synchronously: the hook has not resumed past its await, so it has done no work');

  startup.resolve(true);
  assert.equal(await hooked.promise, true, 'the hook resumes exactly once the commit settles');
  assert.equal(hookCalls[0].committed, true);
});
