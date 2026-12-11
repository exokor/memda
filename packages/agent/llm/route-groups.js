'use strict';

// Several providers for one model, compiled to the gateway's native
// routing where possible, falling back to a client-side executor otherwise.
// The tables are
// model_route_groups (migration 62) and
// model_route_group_members (migration 74); together they hold
// every real (vendor_type, model_id) wire pair an identity-keyed generated
// group serves, since the group row itself only stores its first target's
// pair; see generateRouteGroups/routeGroupFor below, both in
// packages/agent/brain/migrations.js.

const { isPortkeyIntegrationRow, portkeySlugFromRow } = require('./portkey');
const identityStore = require('../brain/model-identity-store');
const { runChunkedWriteTransaction } = require('../lib/bounded-write');

// One live-model read per provider row for a whole generation pass.
// validateRouteGroup -> modelIsLiveOnRow otherwise re-reads a row's models once per
// group (and once per target) it appears in, so a gateway with G groups and T targets
// per group paid G*T reads of the same rows. The memo is exact because the pass is
// read-only over model_registry (generateRouteGroups writes route-group tables only)
// and never mutates the returned arrays. The wrapper's prototype is `brain`, so every
// other method stays live.
function withProviderModelMemo(brain) {
  if (typeof brain?.listModelsByProvider !== 'function') return brain;
  const memo = new Map();
  const wrapper = Object.create(brain);
  wrapper.listModelsByProvider = (...args) => {
    const key = JSON.stringify(args);
    if (!memo.has(key)) memo.set(key, brain.listModelsByProvider(...args));
    return memo.get(key);
  };
  return wrapper;
}

// Map-row statuses that may still join a
// generated group. 'disputed'/'rejected' never join -- disputed
// rows never had a human/agreed verdict and rejected rows were explicitly
// unlinked by a human, so silently routing them together would be exactly
// the "false merge" this guards against.
const IDENTITY_JOINABLE_STATUSES = new Set(['grammar', 'proposed', 'confirmed']);

const VALID_MODES = new Set(['single', 'fallback', 'loadbalance', 'conditional']);

function nowIso() {
  return new Date().toISOString();
}

// Deterministic id for the (vendor_type, model_id) pair — the table's
// UNIQUE constraint already enforces one row per pair, this just makes the id
// predictable so callers never have to look it up before referencing it.
function routeGroupId(vendorType, modelId) {
  return `rg:${vendorType}:${modelId}`;
}

function routeGroupInvalid(detail) {
  const err = new Error(`route group invalid: ${detail}`);
  err.code = 'route_group_invalid';
  err.detail = detail;
  return err;
}

function readIntegrationGatewayId(brain, rowId) {
  if (typeof brain.getKv !== 'function') return null;
  try {
    const raw = brain.getKv(`portkey_integration:${rowId}`);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' ? (parsed.gateway_id || null) : null;
  } catch {
    return null; /* expected: legacy/malformed kv value; treated as unknown gateway */
  }
}

// Which gateway (if any) a provider row belongs to, for the
// "targets must stay within one gateway" save-time rule. Portkey integration
// rows are scoped by their kv-recorded gateway_id (separate credentials are
// separate gateways); OpenRouter is one global service, so every enabled
// 'openrouter' row shares one virtual key — OpenRouter's own
// `provider.order` compiles across however many OpenRouter-type rows a
// group names, since OpenRouter itself (not Memda) does the multi-vendor
// routing. A plain direct/api-key row (the client-side-executor case,
// e.g. two direct 'openai' rows) shares a `direct:<type>` key SCOPED TO ITS
// VENDOR — a single 'direct' key for every vendor would
// have let a saved group silently mix e.g. a direct 'openai' row with a
// direct 'anthropic' row, which is never intended (a fallback ACROSS
// vendors is a Portkey/OpenRouter-gateway feature, not a direct-row one).
function gatewayKeyForRow(brain, row) {
  if (!row) return null;
  if (isPortkeyIntegrationRow(row)) {
    return `portkey:${readIntegrationGatewayId(brain, row.id) || row.id}`;
  }
  const type = String(row.type || '').toLowerCase();
  if (type === 'openrouter') {
    return 'openrouter';
  }
  return `direct:${type}`;
}

function gatewayKindForRow(brain, row) {
  if (!row) return 'none';
  if (isPortkeyIntegrationRow(row)) return 'portkey';
  if (String(row.type || '').toLowerCase() === 'openrouter') return 'openrouter';
  return 'none';
}

function rowById(brain, id) {
  if (!id) return null;
  return brain.getModelProviderWithKey?.(id) || brain.getModelProvider?.(id) || null;
}

function modelIsLiveOnRow(brain, rowId, modelId) {
  const rows = brain.listModelsByProvider?.(rowId) || [];
  return rows.some((row) => row.model_id === modelId && row.enabled);
}

function parseGroupRow(row) {
  if (!row) return null;
  let strategy;
  let targets;
  try { strategy = JSON.parse(row.strategy_json); } catch { strategy = { mode: 'fallback' }; /* expected: malformed strategy_json never surfaces past this parse */ }
  try { targets = JSON.parse(row.targets_json); } catch { targets = []; /* expected: malformed targets_json never surfaces past this parse */ }
  return {
    id: row.id,
    vendorType: row.vendor_type,
    modelId: row.model_id,
    strategy,
    targets: Array.isArray(targets) ? targets : [],
    source: row.source,
    enabled: Boolean(row.enabled),
    updatedAt: row.updated_at,
  };
}

// routeGroupFor(brain, { vendorType, modelId }) -> group | null (enabled only)
//
// An identity-keyed generated group's own
// (vendor_type, model_id) columns hold only its FIRST target's real wire
// pair (the no-ALTER rule forbids a gateway_id column on the enrolled
// model_route_groups table, and this is the ONLY live caller of this
// function -- brain.js:routeGroupFor <- lib/api-read-operations.js -- so
// every OTHER target's raw spelling must still resolve). Every member
// (real vendor_type/model_id pair the group actually serves, one row per
// target) is registered in model_route_group_members by generateRouteGroups;
// this checks members FIRST, then falls back to the exact legacy lookup a
// plain fallback-key or user-created group still satisfies directly.
function routeGroupFor(brain, { vendorType, modelId } = {}) {
  const db = typeof brain.getDb === 'function' ? brain.getDb() : null;
  if (!db || !vendorType || !modelId) return null;
  const member = db.prepare(
    'SELECT group_id FROM model_route_group_members WHERE vendor_type = ? AND model_id = ?',
  ).get(vendorType, modelId);
  if (member) {
    const row = readGroupRowById(db, member.group_id);
    if (row && row.enabled) return parseGroupRow(row);
  }
  const row = db.prepare(
    'SELECT * FROM model_route_groups WHERE vendor_type = ? AND model_id = ? AND enabled = 1',
  ).get(vendorType, modelId);
  return parseGroupRow(row);
}

function readGroupRowById(db, id) {
  return db.prepare('SELECT * FROM model_route_groups WHERE id = ?').get(id);
}

// The (vendor_type, model_id) pair is model_route_groups' actual
// UNIQUE key (upsertRouteGroup's ON CONFLICT target) -- a lookup by id
// alone cannot see a row that lives under a DIFFERENT id but the SAME
// pair, which is exactly the shape a user-authored group takes.
function readGroupRowByPair(db, vendorType, modelId) {
  return db.prepare('SELECT * FROM model_route_groups WHERE vendor_type = ? AND model_id = ?').get(vendorType, modelId);
}

// Member rows for one group_id are always
// replaced as a set (delete-then-insert) -- generateRouteGroups is the only
// writer, and it always knows every target a group currently has.
function replaceRouteGroupMembers(db, groupId, members) {
  db.prepare('DELETE FROM model_route_group_members WHERE group_id = ?').run(groupId);
  if (!members || !members.length) return;
  const insert = db.prepare(`
    INSERT INTO model_route_group_members (vendor_type, model_id, group_id)
    VALUES (?, ?, ?)
    ON CONFLICT(vendor_type, model_id) DO UPDATE SET group_id = excluded.group_id
  `);
  // One statement per member took the cross-process write lock once per
  // row; commit per chunk instead so a group with many targets never holds it for the
  // whole set (see lib/bounded-write.js). When a caller already owns a transaction
  // (regenerateAllRouteGroups wraps its whole pass in one — "one
  // regenerateAllRouteGroups call is one transaction"), the outer transaction already
  // bounds the hold, so the rows are written in it rather than opening a nested one.
  if (db.inTransaction) {
    for (const m of members) insert.run(m.vendorType, m.modelId, groupId);
    return;
  }
  runChunkedWriteTransaction(db, members, (m) => insert.run(m.vendorType, m.modelId, groupId));
}

function deleteRouteGroupMembers(db, groupId) {
  db.prepare('DELETE FROM model_route_group_members WHERE group_id = ?').run(groupId);
}

// Validation at save time.
function validateRouteGroup(brain, group) {
  const targets = Array.isArray(group.targets) ? group.targets : [];
  if (targets.length < 1) throw routeGroupInvalid('at least one target is required');

  const mode = group.strategy && group.strategy.mode;
  if (!VALID_MODES.has(mode)) throw routeGroupInvalid(`unknown strategy mode: ${mode}`);

  // Review fix: `gatewayKey` starts unset via a boolean flag, never via
  // `== null` sentinel — 'direct' targets legitimately share a key, but the
  // OLD `gatewayKey == null` check re-armed itself every time a 'direct' row
  // set gatewayKey back to null, silently never comparing two direct-kind
  // targets against each other. `gatewayKeySet` fixes that: the key is
  // locked in after the FIRST target, full stop.
  let gatewayKey = null;
  let gatewayKeySet = false;
  let gatewayKind = null;
  for (const target of targets) {
    if (!target || !target.provider_row_id) throw routeGroupInvalid('target missing provider_row_id');
    const row = rowById(brain, target.provider_row_id);
    if (!row) throw routeGroupInvalid(`target slug not found: ${target.provider_row_id}`);
    if (!row.enabled) throw routeGroupInvalid(`target row disabled: ${target.provider_row_id}`);
    const kind = gatewayKindForRow(brain, row);
    // The slug must appear in that gateway's last discovery —
    // an integration row only exists once discovery has seen its slug, so a
    // live, enabled integration row of the gateway IS that proof. A 'direct'
    // (kind:'none') row has no discovery concept to prove — the
    // client-side executor is exactly for this case.
    if (kind === 'portkey' && !isPortkeyIntegrationRow(row)) {
      throw routeGroupInvalid(`target slug not discovered by its gateway: ${target.provider_row_id}`);
    }
    const modelId = target.model_id || group.modelId || group.model_id;
    if (!modelIsLiveOnRow(brain, row.id, modelId)) {
      throw routeGroupInvalid(`target model not live on ${target.provider_row_id}: ${modelId}`);
    }
    if (target.weight != null && !(Number(target.weight) > 0)) {
      throw routeGroupInvalid(`target weight must be > 0: ${target.provider_row_id}`);
    }
    const key = gatewayKeyForRow(brain, row);
    if (!gatewayKeySet) { gatewayKey = key; gatewayKind = kind; gatewayKeySet = true; }
    else if (key !== gatewayKey) {
      throw routeGroupInvalid('all targets must belong to the same gateway');
    }
    // Review fix (OpenRouter unverified): record the target's real
    // routing identifier at save time — a Portkey integration row's
    // discovered slug, or the row's own id for anything else (OpenRouter and
    // direct rows have no separate "slug" concept; a served response
    // identifies the provider by row id-shaped strings). compileRouteGroup/
    // attributionFromResponse read target.slug only — never guess a field
    // from row.name/provider_name.
    target.slug = kind === 'portkey' ? portkeySlugFromRow(row) : row.id;
  }

  // conditional compiles only for Portkey — rejected at save elsewhere.
  if (mode === 'conditional' && gatewayKind !== 'portkey') {
    throw routeGroupInvalid('conditional strategy is only valid for Portkey targets');
  }

  return { gatewayKind };
}

// upsertRouteGroup(brain, group, { source = 'user' }) — validates.
function upsertRouteGroup(brain, group, { source = 'user' } = {}) {
  const db = typeof brain.getDb === 'function' ? brain.getDb() : null;
  if (!db) throw routeGroupInvalid('brain has no database handle');
  const vendorType = group.vendorType || group.vendor_type;
  const modelId = group.modelId || group.model_id;
  if (!vendorType || !modelId) throw routeGroupInvalid('vendorType and modelId are required');

  validateRouteGroup(brain, { ...group, vendorType, modelId });

  const id = group.id || routeGroupId(vendorType, modelId);
  const strategyJson = JSON.stringify(group.strategy || { mode: 'fallback' });
  const targetsJson = JSON.stringify(group.targets || []);
  const enabled = group.enabled === false ? 0 : 1;
  const updatedAt = nowIso();

  db.prepare(`
    INSERT INTO model_route_groups (id, vendor_type, model_id, strategy_json, targets_json, source, enabled, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(vendor_type, model_id) DO UPDATE SET
      id = excluded.id,
      strategy_json = excluded.strategy_json,
      targets_json = excluded.targets_json,
      source = excluded.source,
      enabled = excluded.enabled,
      updated_at = excluded.updated_at
  `).run(id, vendorType, modelId, strategyJson, targetsJson, source, enabled, updatedAt);

  return parseGroupRow(readGroupRowById(db, id));
}

function deleteRouteGroup(brain, id) {
  const db = typeof brain.getDb === 'function' ? brain.getDb() : null;
  if (!db) return false;
  deleteRouteGroupMembers(db, id); // a deleted group's members must never dangle
  const result = db.prepare('DELETE FROM model_route_groups WHERE id = ?').run(id);
  return result.changes > 0;
}

function listRouteGroups(brain) {
  const db = typeof brain.getDb === 'function' ? brain.getDb() : null;
  if (!db) return [];
  return db.prepare('SELECT * FROM model_route_groups ORDER BY vendor_type ASC, model_id ASC').all().map(parseGroupRow);
}

// For each pair that appears live under >=2 executable
// integration rows of the same gateway -> upsert a generated fallback group
// in stable slug order. Never touches a user-edited group, and re-running
// with the same input is a no-op (same content is written again, never
// reordered).
//
// The pairing key is now
// `${gatewayId}|${identity_id}|${variant}` for any registry row whose
// model_identity_map row is joinable (status grammar/proposed/confirmed,
// IDENTITY_JOINABLE_STATUSES above) -- this is what lets two DIFFERENT raw
// spellings of one model (e.g. `zai.glm-5` and
// `accounts/fireworks/models/glm-5`) land in ONE generated group.
// Variant is part of the key, so an fp8 row never joins a variant-free
// row of the same identity. A row with NO map row yet (the identity map
// hasn't been rebuilt for it) falls back to the OLD
// `${gatewayId}|${row.type}|${model.model_id}` key so generation never
// silently drops a route while the map catches up -- the resulting
// group is flagged `identityKeyed: false` in this function's return for
// observability (there is no model_route_groups column for it; the no-ALTER rule forbids
// ALTERing an enrolled table, and this flag is generation-time metadata, not
// routing state). A disputed/rejected map row never joins any group
// -- it is dropped from `byPair` entirely, not merely left keyed by
// its old pair.
function generateRouteGroups(brain, { gatewayId } = {}) {
  // Hoist every row's live-model read to the top of the pass (see
  // withProviderModelMemo) so validateRouteGroup's per-target check reuses it.
  brain = withProviderModelMemo(brain);
  const db = typeof brain.getDb === 'function' ? brain.getDb() : null;
  if (!db) return { created: 0, updated: 0, skipped: 0, deleted: 0, groups: [] };

  const allRows = (brain.listModelProviders?.() || [])
    .map((row) => brain.getModelProviderWithKey?.(row.id) || row);
  const integrationRows = allRows.filter((row) => {
    if (!row.enabled) return false;
    if (!isPortkeyIntegrationRow(row)) return false;
    if (gatewayId && readIntegrationGatewayId(brain, row.id) !== gatewayId) return false;
    return true;
  });

  // Collect every live (row, model) pair first so the identity lookup below
  // can be one batched query (listIdentityMapByRegistryIds) instead of one
  // query per model row.
  const liveModelRows = [];
  for (const row of integrationRows) {
    const slug = portkeySlugFromRow(row);
    if (!slug) continue;
    const rowGatewayId = readIntegrationGatewayId(brain, row.id);
    if (!rowGatewayId) continue;
    const models = brain.listModelsByProvider?.(row.id) || [];
    for (const model of models) {
      if (!model.enabled) continue;
      liveModelRows.push({ row, slug, rowGatewayId, model });
    }
  }

  // The ONLY identity read this file makes -- via
  // brain/model-identity-store.js, never a raw model_identity_map query
  // embedded here (the single-writer contract's reciprocal: one reader
  // seam too).
  const identityMap = identityStore.listIdentityMapByRegistryIds(
    db,
    liveModelRows.map(({ model }) => model.id),
  );

  // pairKey -> { entries: [{row, slug, modelId}], identityKeyed, rowGatewayId,
  //              vendorType, modelId (fallback-key model id), identityId, variant }
  const byPair = new Map();
  for (const { row, slug, rowGatewayId, model } of liveModelRows) {
    const mapRow = identityMap.get(model.id);
    if (mapRow && (mapRow.status === 'disputed' || mapRow.status === 'rejected')) {
      continue; // Never joins any group, keyed or not.
    }

    let key;
    let identityKeyed;
    let identityId = null;
    let variant = null;
    if (mapRow && IDENTITY_JOINABLE_STATUSES.has(mapRow.status)) {
      identityId = mapRow.identity_id;
      variant = mapRow.variant || '';
      key = `${rowGatewayId}|${identityId}|${variant}`;
      identityKeyed = true;
    } else {
      // fallback: no map row yet (rebuild hasn't reached this row) --
      // never silently drop the route from generation.
      key = `${rowGatewayId}|${row.type}|${model.model_id}`;
      identityKeyed = false;
    }

    if (!byPair.has(key)) {
      byPair.set(key, {
        entries: [], identityKeyed, rowGatewayId,
        vendorType: row.type, modelId: model.model_id, identityId, variant,
      });
    }
    byPair.get(key).entries.push({ row, slug, modelId: model.model_id });
  }

  // Sort each bucket's entries once (by slug, stable) -- both the group id
  // computation below and the persisted (legacy-lookup) pair need the same
  // deterministic ordering.
  for (const bucket of byPair.values()) {
    bucket.sorted = [...bucket.entries].sort((a, b) => a.slug.localeCompare(b.slug));
  }

  // model_route_groups is
  // an enrolled table (no ALTER) with no gateway_id column, and its
  // ONLY runtime reader (routeGroupFor <- brain.js <- lib/
  // api-read-operations.js) matches (vendor_type, model_id) EXACTLY against
  // the real wire model being requested. Storing (gatewayId, identity_id) in
  // those columns for an identity-keyed group therefore made it
  // unreachable by every real request. The fix: the group's OWN id is
  // `rg:<gatewayId>:<identity_id>[:<variant>]` (a stable identity), but
  // its (vendor_type, model_id) COLUMNS always hold a REAL wire pair --
  // specifically its first (slug-sorted) target's own (provider type, raw
  // model_id) -- so the table's UNIQUE(vendor_type, model_id) constraint and
  // every legacy exact-match reader keep working for at least that one
  // target. Every target (including that first one) is ALSO registered in
  // model_route_group_members (vendor_type, model_id) -> group_id, which
  // routeGroupFor checks first -- that is what makes every spelling in the
  // group (not just the first) resolve.
  function idFor(bucket) {
    return bucket.identityKeyed
      ? `rg:${bucket.rowGatewayId}:${bucket.identityId}${bucket.variant ? `:${bucket.variant}` : ''}`
      : routeGroupId(bucket.vendorType, bucket.modelId);
  }
  function persistedPairFor(bucket) {
    if (bucket.identityKeyed) {
      const primary = bucket.sorted[0];
      return { vendorType: primary.row.type, modelId: primary.modelId };
    }
    return { vendorType: bucket.vendorType, modelId: bucket.modelId };
  }
  function membersFor(bucket) {
    if (!bucket.identityKeyed) return null;
    return bucket.sorted.map(({ row, modelId }) => ({ vendorType: row.type, modelId }));
  }

  let created = 0;
  let updated = 0;
  let skipped = 0;
  const groups = [];

  // Pairs that are still live under >=2 members of THIS run's byPair —
  // used below to find generated groups whose pair has gone stale (dropped
  // below 2 members, or vanished entirely) since the last generate pass.
  const liveKeys = new Set();
  for (const bucket of byPair.values()) {
    if (bucket.entries.length < 2) continue;
    const { vendorType, modelId } = persistedPairFor(bucket);
    liveKeys.add(`${vendorType}|${modelId}`);
  }

  for (const bucket of byPair.values()) {
    if (bucket.entries.length < 2) continue;
    const id = idFor(bucket);
    const { vendorType, modelId } = persistedPairFor(bucket);
    const existing = readGroupRowById(db, id);
    // fix: upsertRouteGroup's ON CONFLICT is keyed on (vendor_type,
    // model_id), not id -- a user-edited group whose pair equals this
    // bucket's persisted (first-target) pair is reachable ONLY through
    // that pair, under a DIFFERENT id (the user's own group id, never
    // `rg:<gateway>:<identity>`). The id-only lookup above misses it
    // entirely, and upsertRouteGroup below would silently convert it to
    // source='generated' and overwrite its strategy/targets. Read by pair
    // too and skip whenever EITHER lookup finds a user row.
    const existingByPair = readGroupRowByPair(db, vendorType, modelId);
    if ((existing && existing.source === 'user') || (existingByPair && existingByPair.source === 'user')) {
      skipped += 1;
      groups.push({ id, identityKeyed: bucket.identityKeyed });
      continue;
    }

    // The persisted pair (first target, slug order) can shift between runs
    // if membership changes -- delete the stale row (and its members) under
    // the OLD pair first, so re-inserting under the SAME id never collides
    // with itself on the PRIMARY KEY(id) while the ON CONFLICT clause below
    // is keyed on (vendor_type, model_id) alone.
    if (existing && (existing.vendor_type !== vendorType || existing.model_id !== modelId)) {
      deleteRouteGroup(brain, id);
    }

    // A target's wire model is always ITS OWN raw model_id, never the
    // group's own model_id (which, for an identity-keyed group, is the
    // identity id and would never resolve on the wire). For a
    // non-identity-keyed (fallback-key) group every target already shares
    // one raw model_id (that's what the fallback key requires), so omitting
    // target.model_id there keeps today's behaviour byte-for-byte
    // (compileRouteGroup falls back to group.modelId, which IS the raw id).
    const targets = bucket.sorted.map(({ row, modelId: rawModelId }) => (
      bucket.identityKeyed ? { provider_row_id: row.id, model_id: rawModelId } : { provider_row_id: row.id }
    ));
    const group = {
      id,
      vendorType,
      modelId,
      strategy: { mode: 'fallback' },
      targets,
      enabled: true,
    };

    const before = existing ? { strategy: existing.strategy_json, targets: existing.targets_json } : null;
    upsertRouteGroup(brain, group, { source: 'generated' });
    if (!existing) created += 1;
    else if (before.strategy !== JSON.stringify(group.strategy) || before.targets !== JSON.stringify(group.targets)) updated += 1;

    const members = membersFor(bucket);
    if (members) replaceRouteGroupMembers(db, id, members);
    else deleteRouteGroupMembers(db, id); // fallback groups never carry members
    groups.push({ id, identityKeyed: bucket.identityKeyed });
  }

  // Delete this gateway's OWN stale generated groups — a generated
  // group whose (vendorType, modelId) pair no longer has >=2 live members in
  // THIS run's byPair, and whose every target is a row owned by this
  // gateway's integrationRows. Never touches source==='user', and never
  // touches a group whose targets belong to a different gateway (deletion
  // requires ALL targets to be owned, not just liveKeys absence).
  const ownedRowIds = new Set(integrationRows.map((row) => row.id));
  let deleted = 0;
  for (const g of listRouteGroups(brain)) {
    if (g.source !== 'generated') continue;
    if (liveKeys.has(`${g.vendorType}|${g.modelId}`)) continue;
    const targets = Array.isArray(g.targets) ? g.targets : [];
    if (targets.length === 0) continue;
    const allOwned = targets.every((t) => t && ownedRowIds.has(t.provider_row_id));
    if (!allOwned) continue;
    if (deleteRouteGroup(brain, g.id)) deleted += 1;
  }

  return { created, updated, skipped, deleted, groups };
}

// Regenerate the generated groups of EVERY
// Portkey gateway that owns an enabled integration row -- what a rebuild,
// confirm or reject needs, because a group's id carries the identity id.
// generateRouteGroups keeps its own user-group guard, so source='user' rows are
// never touched. One gateway's failure is reported and does not stop the rest.
function regenerateAllRouteGroups(brain) {
  const gatewayIds = new Set();
  for (const row of brain.listModelProviders?.() || []) {
    if (!row.enabled || !isPortkeyIntegrationRow(row)) continue;
    const gatewayId = readIntegrationGatewayId(brain, row.id);
    if (gatewayId) gatewayIds.add(gatewayId);
  }
  // listModelsByProvider is read-only here: generateRouteGroups only writes
  // route-group tables, never the model registry, and never mutates the
  // returned arrays, so one memo per call is exact. The memo is
  // shared across every gateway in this pass so a row owned by two gateways
  // is still read once.
  const memoBrain = withProviderModelMemo(brain);
  const runAll = () => {
    for (const gatewayId of gatewayIds) {
      try {
        generateRouteGroups(memoBrain, { gatewayId });
      } catch (err) {
        console.warn(`[route-groups] regeneration for gateway ${gatewayId} failed: ${err && err.message}`);
      }
    }
  };
  // One transaction: ~5,300 separate writes each took the SQLite write lock.
  const db = typeof brain.getDb === 'function' ? brain.getDb() : null;
  if (db && db.transaction && !db.inTransaction) db.transaction(runAll)();
  else runAll();
}

// compileRouteGroup(group, { gatewayKind, rows }) -> gateway-native
// compilation, or { executor: true } when the gateway can't express the
// strategy client-side. `rows` maps provider_row_id -> provider row.
function compileRouteGroup(group, { gatewayKind, rows = {} } = {}) {
  const targets = Array.isArray(group.targets) ? group.targets : [];
  const mode = targets.length === 1 ? 'single' : (group.strategy && group.strategy.mode) || 'fallback';

  // Review fix: prefer the slug recorded at save time
  // (validateRouteGroup); a target built by hand for a test/compile-only
  // call without going through upsertRouteGroup falls back to deriving it
  // from `rows`. Only the Portkey branch below compiles slugs — every other
  // gateway kind goes to the client-side executor.
  const targetSlug = (target) => {
    if (target.slug) return target.slug;
    const row = rows[target.provider_row_id];
    return row ? portkeySlugFromRow(row) : '';
  };

  if (gatewayKind === 'portkey') {
    const compiledTargets = targets.map((target) => {
      const out = { provider: `@${targetSlug(target)}` };
      if (target.weight != null) out.weight = target.weight;
      out.override_params = { model: target.model_id || group.modelId || group.model_id };
      if (target.retry) out.retry = target.retry;
      return out;
    });
    const strategy = { mode };
    if (group.strategy && group.strategy.on_status_codes) strategy.on_status_codes = group.strategy.on_status_codes;
    const config = { strategy, targets: compiledTargets };
    return { header: { 'x-portkey-config': JSON.stringify(config) }, body: {} };
  }

  // OpenRouter has no request-assembly path in this repo —
  // nothing reads a compiled `body`, so returning one silently downgraded the
  // group to an ordinary single-target call while the UI claimed a fallback
  // chain. Until an OpenRouter adapter exists, the client-side executor is the
  // honest compilation ("explicit data only": no unproven request field).
  return { executor: true };
}

// Async function executeRouteGroup(group, attempt, { random })
// attempt(providerRowId, model) => Promise<response>; loadbalance does a
// weighted shuffle (whole draw order, not just the first pick) so a failing
// pick falls through the remaining targets in the same weighted order;
// fallback is ordered as stored; single tries exactly one target and
// rethrows on failure. Returns { response, servedTargetIndex, servedProviderId,
// attempts }. When every target fails, rethrows the last error with
// `.attempts` attached.
async function executeRouteGroup(group, attempt, { random = Math.random } = {}) {
  const targets = Array.isArray(group.targets) ? group.targets : [];
  if (targets.length === 0) throw routeGroupInvalid('no targets to execute');
  const mode = targets.length === 1 ? 'single' : (group.strategy && group.strategy.mode) || 'fallback';

  const order = mode === 'loadbalance' ? weightedOrder(targets, random) : targets.map((_, i) => i);

  const attempts = [];
  let lastError = null;
  for (const idx of order) {
    const target = targets[idx];
    const model = target.model_id || group.modelId || group.model_id;
    try {
      const response = await attempt(target.provider_row_id, model);
      attempts.push({ providerId: target.provider_row_id, status: 'ok' });
      return { response, servedTargetIndex: idx, servedProviderId: target.provider_row_id, attempts };
    } catch (error) {
      attempts.push({ providerId: target.provider_row_id, status: 'error' });
      lastError = error;
      if (mode === 'single') break;
    }
  }
  const err = lastError || routeGroupInvalid('all targets failed');
  err.attempts = attempts;
  throw err;
}

// Weighted shuffle: repeatedly draw (without replacement) from the remaining
// pool, weighted by each target's `weight` (default 1), producing a full
// attempt order.
function weightedOrder(targets, random) {
  const pool = targets.map((target, index) => ({ index, weight: Number(target.weight) > 0 ? Number(target.weight) : 1 }));
  const order = [];
  while (pool.length > 0) {
    const total = pool.reduce((sum, item) => sum + item.weight, 0);
    let draw = random() * total;
    let pick = pool.length - 1;
    for (let i = 0; i < pool.length; i += 1) {
      draw -= pool[i].weight;
      if (draw <= 0) { pick = i; break; }
    }
    order.push(pool[pick].index);
    pool.splice(pick, 1);
  }
  return order;
}

// attributionFromResponse(gatewayKind, response, group, rows) ->
// { servedTargetIndex, servedProviderId }. The abstract signature is
// (gatewayKind, response); this task's resolutions require mapping the
// parsed index back to a provider_row_id, which needs `group` (and, for
// OpenRouter, `rows` to match a served slug back to its row) — both are
// optional trailing params so the 2-arg shape still works when the caller
// only wants the raw index/slug.
function attributionFromResponse(gatewayKind, response, group = null, rows = {}) {
  if (gatewayKind === 'portkey') {
    const headerValue = _headerValue(response, 'x-portkey-last-used-option-index');
    if (headerValue === 'config') {
      const index = 0;
      return { servedTargetIndex: index, servedProviderId: group?.targets?.[index]?.provider_row_id ?? null };
    }
    const match = /^config\.targets\[(\d+)\]$/.exec(headerValue || '');
    if (!match) return { servedTargetIndex: null, servedProviderId: null };
    const index = Number(match[1]);
    return { servedTargetIndex: index, servedProviderId: group?.targets?.[index]?.provider_row_id ?? null };
  }
  if (gatewayKind === 'openrouter') {
    const slug = response && response.provider;
    if (!slug) return { servedTargetIndex: null, servedProviderId: null };
    if (group && Array.isArray(group.targets)) {
      // Review fix: match against the slug recorded at save time
      // (validateRouteGroup) only — never guess from a row display field.
      const index = group.targets.findIndex((target) => target.slug === slug);
      if (index >= 0) return { servedTargetIndex: index, servedProviderId: group.targets[index].provider_row_id };
    }
    return { servedTargetIndex: null, servedProviderId: null };
  }
  return { servedTargetIndex: null, servedProviderId: null };
}

function _headerValue(response, name) {
  if (!response) return null;
  const headers = response.headers;
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) return headers[key];
  }
  return null;
}

module.exports = {
  routeGroupId,
  routeGroupFor,
  upsertRouteGroup,
  deleteRouteGroup,
  listRouteGroups,
  generateRouteGroups,
  regenerateAllRouteGroups,
  compileRouteGroup,
  executeRouteGroup,
  attributionFromResponse,
  gatewayKindForRow,
  gatewayKeyForRow,
};
