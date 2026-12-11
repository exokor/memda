'use strict';

// DDL for the three new model-identity tables plus
// model_identity_route_pref. Lives in its own file (not inlined into
// migrations.js) because migrations.js is already at its file-size ratchet
// cap — see packages/agent/lint/file-size-baseline.json. Required from both the
// fresh-install baseline path (createTaskLedgerTables's tail) and migration
// 72's body, exactly like ensureModelRouteGroupsSchema's migration-62
// precedent. CREATE TABLE IF NOT EXISTS only — never ALTERs an enrolled
// table (model_registry/model_providers stay untouched).
// The delegate_model_prefs scope_key CHECK is generated from the store's own AGENTS/task-class
// lists (brain/delegate-model-prefs-schema.js), so the fresh-install text below and migration 117's
// rebuild of an existing table are the same predicate -- what migration-baseline-parity compares.
const { scopeKeyCheckSql } = require('./delegate-model-prefs-schema');

function ensureModelIdentitySchema(d) {
  d.exec(`
    CREATE TABLE IF NOT EXISTS model_identity (
      identity_id      TEXT PRIMARY KEY,
      maker            TEXT NOT NULL,
      family           TEXT NOT NULL,
      version          TEXT NOT NULL DEFAULT '',
      tier             TEXT NOT NULL DEFAULT '',
      display_name     TEXT NOT NULL,
      external_ids_json TEXT NOT NULL DEFAULT '[]',
      created_at       TEXT NOT NULL,
      updated_at       TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS model_identity_map (
      registry_id      TEXT PRIMARY KEY REFERENCES model_registry(id) ON DELETE CASCADE,
      identity_id      TEXT NOT NULL REFERENCES model_identity(identity_id),
      kind             TEXT NOT NULL DEFAULT 'model',
      variant          TEXT NOT NULL DEFAULT '',
      revision         TEXT NOT NULL DEFAULT '',
      region           TEXT NOT NULL DEFAULT '',
      packaging        TEXT NOT NULL DEFAULT '',
      grammar          TEXT NOT NULL,
      confidence       REAL NOT NULL,
      status           TEXT NOT NULL,
      source_kind      TEXT NOT NULL,
      source_ref       TEXT NOT NULL DEFAULT '',
      retrieved_at     TEXT NOT NULL,
      updated_at       TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS model_identity_map_identity ON model_identity_map(identity_id);
    CREATE TABLE IF NOT EXISTS model_identity_corrections (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      registry_id      TEXT NOT NULL,
      from_identity_id TEXT NOT NULL DEFAULT '',
      to_identity_id   TEXT NOT NULL DEFAULT '',
      proposed_json    TEXT NOT NULL,
      verdict_a_json   TEXT NOT NULL,
      verdict_b_json   TEXT NOT NULL,
      agreed           INTEGER NOT NULL,
      model            TEXT NOT NULL,
      provider         TEXT NOT NULL,
      prompt_hash      TEXT NOT NULL,
      decided_by       TEXT NOT NULL,
      decision         TEXT NOT NULL,
      created_at       TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS model_identity_route_pref (
      identity_id      TEXT PRIMARY KEY,
      registry_id      TEXT NOT NULL,
      updated_at       TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS model_identity_exec_profile (
      identity_id                TEXT NOT NULL REFERENCES model_identity(identity_id) ON DELETE CASCADE,
      harness                    TEXT NOT NULL CHECK (harness IN ('claude-code','codex-cli')),
      max_turns                  INTEGER NOT NULL CHECK (max_turns BETWEEN 1 AND 1000),
      max_provider_requests      INTEGER NOT NULL CHECK (max_provider_requests BETWEEN 1 AND 10000),
      max_output_tokens_total    INTEGER NOT NULL CHECK (max_output_tokens_total BETWEEN 1024 AND 10000000),
      deadline_ms                INTEGER NOT NULL CHECK (deadline_ms BETWEEN 60000 AND 21600000),
      no_progress_terminal_turns INTEGER NOT NULL CHECK (no_progress_terminal_turns BETWEEN 4 AND 1000),
      source                     TEXT NOT NULL CHECK (source IN ('operator','calibrated')),
      revision                   INTEGER NOT NULL CHECK (revision > 0),
      evidence_json              TEXT NOT NULL CHECK (json_valid(evidence_json) AND json_type(evidence_json) = 'object'),
      updated_at                 TEXT NOT NULL,
      PRIMARY KEY (identity_id, harness)
    );
    CREATE TABLE IF NOT EXISTS delegate_model_prefs (
      scope_key    TEXT PRIMARY KEY CHECK (${scopeKeyCheckSql()}),
      lane         TEXT NOT NULL CHECK (lane IN ('native','routed','inherit')),
      model        TEXT NOT NULL DEFAULT '',
      identity_id  TEXT NOT NULL DEFAULT '',
      route_id     TEXT NOT NULL DEFAULT '',
      display      TEXT NOT NULL DEFAULT '',
      effort       TEXT NOT NULL DEFAULT '',
      updated_at   TEXT NOT NULL
    );
  `);
}

// Identity: migration 74's body. Rewrites
// every EXISTING source='generated' route group whose targets all agree on
// one gateway + one joinable (grammar/proposed/confirmed) identity+variant
// into the identity-keyed shape: `id` = `rg:<gatewayId>:<identityId>
// [:<variant>]`, but the row's (vendor_type, model_id)
// COLUMNS are always its first (provider_row_id-sorted) target's REAL wire
// pair (provider type, raw model_id) -- never the gateway/identity, per the
// controller's fix: model_route_groups has no gateway_id column (no
// ALTER) and is matched EXACTLY by its only runtime reader
// (routeGroupFor <- lib/api-read-operations.js), so a non-wire pair there
// makes the whole group unreachable. Every target (not just the first) is
// registered in model_route_group_members so every spelling resolves. A
// `source='user'` group is never touched.
//
// Detection works uniformly across three input shapes: (a) a row,
// where every target shares the row's own raw model_id (the old pairing
// key, so `target.model_id` is absent and falls back to `group.model_id`);
// (b) an already-correct identity-keyed row from a PRIOR run of this same
// function (idempotent no-op: same id, same pair, same members); (c) a
// legacy-buggy row from before this fix (id already identity-keyed, but
// vendor_type/model_id hold gatewayId/identity_id and no members exist) --
// repaired the same way, because detection reads each target's OWN
// `target.model_id` first rather than
// trusting `group.model_id` to be a raw id.
//
// Because two OLD groups (kept apart only by differing raw spellings) can
// resolve to the SAME gateway+identity+variant, this can MERGE rows: every
// old group is bucketed by its NEW (gatewayId, identityId, variant) key, and
// a bucket with more than one old group writes ONE merged row (targets
// unioned) and deletes every other old row (and its members).
//
// A group whose targets do NOT all agree on one joinable identity+variant --
// or whose gateway can't be determined -- is left exactly as it was. The
// NEXT generateRouteGroups pass (the identity-keyed pairing) naturally
// regenerates it correctly (or drops it if it's no longer live); this
// migration never merges or splits a group by guessing.
function renameGeneratedRouteGroupIdsToIdentity(d) {
  const groups = d.prepare(`SELECT * FROM model_route_groups WHERE source = 'generated'`).all();
  if (!groups.length) return;

  const mapRows = d.prepare('SELECT registry_id, identity_id, variant, status FROM model_identity_map').all();
  const identityByRegistryId = new Map(mapRows.map((r) => [r.registry_id, r]));

  const registryRows = d.prepare('SELECT id, provider_id, model_id FROM model_registry').all();
  const registryIdFor = new Map();
  for (const r of registryRows) registryIdFor.set(`${r.provider_id}|${r.model_id}`, r.id);

  const providerTypeById = new Map(d.prepare('SELECT id, type FROM model_providers').all().map((r) => [r.id, r.type]));

  const gatewayIdCache = new Map();
  function gatewayIdFor(providerRowId) {
    if (gatewayIdCache.has(providerRowId)) return gatewayIdCache.get(providerRowId);
    const row = d.prepare('SELECT value FROM kv_store WHERE key = ?').get(`portkey_integration:${providerRowId}`);
    let gw = null;
    if (row) {
      try {
        const parsed = JSON.parse(row.value);
        gw = (parsed && parsed.gateway_id) || null;
      } catch {
        gw = null; /* expected: malformed portkey_integration kv value at migration time; row is left un-renamed */
      }
    }
    gatewayIdCache.set(providerRowId, gw);
    return gw;
  }

  const JOINABLE = new Set(['grammar', 'proposed', 'confirmed']);
  const now = new Date().toISOString();
  // newKey (`${gatewayId}\u0000${identityId}\u0000${variant}`) -> merge bucket.
  const buckets = new Map();

  for (const group of groups) {
    let targets;
    try { targets = JSON.parse(group.targets_json); } catch { targets = null; /* expected: malformed targets_json; group left un-renamed */ }
    if (!Array.isArray(targets) || targets.length === 0) continue;

    let gatewayId = null;
    let identityId = null;
    let variant = null;
    let ok = true;
    for (const target of targets) {
      if (!target || !target.provider_row_id) { ok = false; break; }
      const gw = gatewayIdFor(target.provider_row_id);
      if (!gw) { ok = false; break; }
      if (gatewayId === null) gatewayId = gw;
      else if (gatewayId !== gw) { ok = false; break; }

      // Trust each target's OWN raw model_id when present (set correctly by
      // an earlier pass); only a row with no per-target model_id at
      // all falls back to the group's own (raw) model_id.
      const rawModelId = target.model_id || group.model_id;
      const registryId = registryIdFor.get(`${target.provider_row_id}|${rawModelId}`);
      const mapRow = registryId ? identityByRegistryId.get(registryId) : null;
      if (!mapRow || !JOINABLE.has(mapRow.status)) { ok = false; break; }
      if (identityId === null) { identityId = mapRow.identity_id; variant = mapRow.variant || ''; }
      else if (identityId !== mapRow.identity_id || (variant || '') !== (mapRow.variant || '')) { ok = false; break; }
    }
    if (!ok || !gatewayId || !identityId) continue; // left exactly as it was

    const newId = `rg:${gatewayId}:${identityId}${variant ? `:${variant}` : ''}`;
    const newKey = `${gatewayId}\u0000${identityId}\u0000${variant}`;

    if (!buckets.has(newKey)) {
      buckets.set(newKey, { id: newId, strategyJson: group.strategy_json, targetsByRow: new Map(), oldIds: [] });
    }
    const bucket = buckets.get(newKey);
    bucket.oldIds.push(group.id);
    for (const target of targets) {
      // Pin each target's own raw model_id explicitly -- the group's
      // own model_id column no longer carries a raw id for every target
      // (only its first/primary target's, below).
      const rawModelId = target.model_id || group.model_id;
      bucket.targetsByRow.set(target.provider_row_id, { ...target, model_id: rawModelId });
    }
  }

  if (buckets.size === 0) return;

  const deleteGroupById = d.prepare('DELETE FROM model_route_groups WHERE id = ?');
  const deleteMembersByGroup = d.prepare('DELETE FROM model_route_group_members WHERE group_id = ?');
  const insertGroup = d.prepare(`
    INSERT INTO model_route_groups (id, vendor_type, model_id, strategy_json, targets_json, source, enabled, updated_at)
    VALUES (?, ?, ?, ?, ?, 'generated', 1, ?)
    ON CONFLICT(vendor_type, model_id) DO UPDATE SET
      id = excluded.id,
      strategy_json = excluded.strategy_json,
      targets_json = excluded.targets_json,
      updated_at = excluded.updated_at
  `);
  const insertMember = d.prepare(`
    INSERT INTO model_route_group_members (vendor_type, model_id, group_id)
    VALUES (?, ?, ?)
    ON CONFLICT(vendor_type, model_id) DO UPDATE SET group_id = excluded.group_id
  `);

  for (const bucket of buckets.values()) {
    const sortedTargets = Array.from(bucket.targetsByRow.entries())
      .map(([providerRowId, target]) => ({ providerRowId, target, vendorType: providerTypeById.get(providerRowId) || '' }))
      .sort((a, b) => a.providerRowId.localeCompare(b.providerRowId));
    const primary = sortedTargets[0];
    const targetsJson = JSON.stringify(sortedTargets.map((t) => t.target));
    const wantedMembers = sortedTargets
      .map((t) => `${t.vendorType}\u0000${t.target.model_id}`)
      .filter((v, i, arr) => arr.indexOf(v) === i) // de-dupe (two targets can share one real wire pair)
      .sort();

    // Fix: the INSERT below's ON CONFLICT is keyed on (vendor_type,
    // model_id) alone. If a user-authored group already owns that exact
    // pair under a DIFFERENT id, the conflict clause would overwrite its
    // id/strategy_json/targets_json (source is preserved, but the row's
    // shape is destroyed) -- leave this bucket exactly as it was, same as
    // generateRouteGroups' own user-group guard.
    const conflictingRow = d.prepare(
      'SELECT source FROM model_route_groups WHERE vendor_type = ? AND model_id = ? AND id != ?',
    ).get(primary.vendorType, primary.target.model_id, bucket.id);
    if (conflictingRow && conflictingRow.source === 'user') continue;

    // Idempotence (AC): if this bucket already resolves to exactly one old
    // row (itself) whose columns and members already match the wanted
    // end-state, skip the write entirely -- a no-op re-run must never touch
    // updated_at or reissue a delete+insert.
    if (bucket.oldIds.length === 1 && bucket.oldIds[0] === bucket.id) {
      const currentRow = d.prepare('SELECT vendor_type, model_id, targets_json FROM model_route_groups WHERE id = ?').get(bucket.id);
      const currentMembers = d.prepare('SELECT vendor_type, model_id FROM model_route_group_members WHERE group_id = ?')
        .all(bucket.id).map((r) => `${r.vendor_type}\u0000${r.model_id}`).sort();
      if (
        currentRow
        && currentRow.vendor_type === primary.vendorType
        && currentRow.model_id === primary.target.model_id
        && currentRow.targets_json === targetsJson
        && currentMembers.length === wantedMembers.length
        && currentMembers.every((v, i) => v === wantedMembers[i])
      ) {
        continue; // already correct; leave updated_at and every row untouched
      }
    }

    // Every old row this bucket subsumes is cleared FIRST (group + members),
    // including bucket.id itself when it already existed (a legacy-buggy
    // or already-correct-but-stale row sharing this exact id) -- the plain
    // ON CONFLICT(vendor_type, model_id) below cannot see a collision on the
    // PRIMARY KEY(id) alone, so leaving the old row in place would abort the
    // insert whenever its stored pair differs from the freshly computed one.
    for (const oldId of bucket.oldIds) {
      deleteMembersByGroup.run(oldId);
      deleteGroupById.run(oldId);
    }

    insertGroup.run(bucket.id, primary.vendorType, primary.target.model_id, bucket.strategyJson, targetsJson, now);
    for (const t of sortedTargets) {
      insertMember.run(t.vendorType, t.target.model_id, bucket.id);
    }
  }
}

module.exports = { ensureModelIdentitySchema, renameGeneratedRouteGroupIdsToIdentity };
