'use strict';

// Thin SQL layer for model_identity/model_identity_map.
// This file plus packages/agent/llm/model-identity.js are the ONLY writers of these
// tables (enforced by tests/model-identity-single-writer.test.js) — no
// client file, no other server module, ever runs a model-id regex or an
// INSERT/UPDATE against model_identity*.
//
// Pure DB access: every function takes the already-open db handle (better-
// sqlite3-shaped: .prepare().all()/.get()/.run(), .exec()) so callers can
// pass either the live brain's getDb() or a temp-db fixture in tests.

function nowIso() {
  return new Date().toISOString();
}

// The registry rows a rebuild parses: every enabled row (it gets a map row if it
// has none), plus a DISABLED row that already carries one, so a map row never keeps
// an old-shape identity id while its row sleeps and re-enabling it cannot bring an
// old key back. A row whose provider is gone is not a registry row here.
function listRebuildRegistryRows(db) {
  return db.prepare(`
    SELECT r.id AS registry_id, r.model_id, r.display_name, p.type AS provider_type, p.id AS provider_id
      FROM model_registry r
      JOIN model_providers p ON p.id = r.provider_id
     WHERE (r.enabled = 1 AND p.enabled = 1)
        OR EXISTS (SELECT 1 FROM model_identity_map m WHERE m.registry_id = r.id)
  `).all();
}

// A map row whose registry row (or provider) no longer exists is deleted, in
// every status -- nothing can route to it and it would keep its identity alive. Its
// route preference goes with it (repointRoutePrefs drops a preference whose
// registry row has no map row). The corrections table is an append-only audit
// trail and is left alone.
function deleteMapRowsWithoutRegistry(db) {
  return db.prepare(`
    DELETE FROM model_identity_map
     WHERE NOT EXISTS (
       SELECT 1 FROM model_registry r JOIN model_providers p ON p.id = r.provider_id
        WHERE r.id = model_identity_map.registry_id)
  `).run().changes;
}

// Every identity a non-rejected map row still references carries the display
// name `nameOf(identityId)` derives from its own tokens, whether or not this
// rebuild visited it. A rejected row's singleton identity keeps the raw name it
// was created with (it does not depend on the grammar).
function refreshIdentityDisplayNames(db, nameOf) {
  const rows = db.prepare(`
    SELECT i.identity_id AS identity_id, i.display_name AS display_name
      FROM model_identity i
     WHERE EXISTS (SELECT 1 FROM model_identity_map m WHERE m.identity_id = i.identity_id AND m.status != 'rejected')
  `).all();
  const set = db.prepare('UPDATE model_identity SET display_name = ?, updated_at = ? WHERE identity_id = ?');
  let renamed = 0;
  for (const row of rows) {
    const name = nameOf(row.identity_id);
    if (name && name !== row.display_name) {
      set.run(name, nowIso(), row.identity_id);
      renamed += 1;
    }
  }
  return renamed;
}

function getIdentity(db, identityId) {
  return db.prepare('SELECT * FROM model_identity WHERE identity_id = ?').get(identityId) || null;
}

function upsertIdentity(db, { identityId, maker, family, version, tier, displayName }) {
  const now = nowIso();
  db.prepare(`
    INSERT INTO model_identity (identity_id, maker, family, version, tier, display_name, external_ids_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, '[]', ?, ?)
    ON CONFLICT(identity_id) DO UPDATE SET
      maker = excluded.maker,
      family = excluded.family,
      version = excluded.version,
      tier = excluded.tier,
      display_name = excluded.display_name
  `).run(identityId, maker || 'unknown', family || '', version || '', tier || '', displayName || identityId, now, now);
}

function getMapRow(db, registryId) {
  return db.prepare('SELECT * FROM model_identity_map WHERE registry_id = ?').get(registryId) || null;
}

// The ONLY read route-groups.js is allowed to make
// against model_identity_map -- route-groups.js must not embed identity SQL
// of its own. getIdentityForRegistryRow answers "what identity/variant/status
// does this one registry row carry" for generateRouteGroups' pairing key;
// listIdentityMapByRegistryIds is the batch form so a full generate pass
// (potentially hundreds of registry rows) does one query, not N.
function getIdentityForRegistryRow(db, registryId) {
  return db.prepare(
    'SELECT registry_id, identity_id, variant, status FROM model_identity_map WHERE registry_id = ?',
  ).get(registryId) || null;
}

function listIdentityMapByRegistryIds(db, registryIds) {
  const ids = Array.from(new Set((registryIds || []).filter(Boolean)));
  const out = new Map();
  if (!ids.length) return out;
  const rows = db.prepare(`
    SELECT registry_id, identity_id, variant, status
      FROM model_identity_map
     WHERE registry_id IN (${ids.map(() => '?').join(',')})
  `).all(...ids);
  for (const row of rows) out.set(row.registry_id, row);
  return out;
}

// "the pickers group without fetching routes" — the
// registry/coding-catalog read routes (http/model-admin.js) join this in to
// stamp `identity_id`/`identity_display_name` on the rows the pickers
// already load, so the client can group WITHOUT depending on the unfiltered
// identity feed (which carries no routes).
// registry_id -> {identity_id, display_name, region}.
// `region` is model_identity_map's own per-ROW column (Bedrock geography,
// '' when none) — the caller stamps it on the registry row so the catalog's
// route objects carry it. Still one batched query, so it stays cheap on the
// read pool even for the full registry's row count.
function listIdentityDisplayByRegistryIds(db, registryIds) {
  const ids = Array.from(new Set((registryIds || []).filter(Boolean)));
  const out = new Map();
  if (!ids.length) return out;
  const rows = db.prepare(`
    SELECT m.registry_id AS registry_id, m.identity_id AS identity_id, i.display_name AS display_name,
           m.region AS region
      FROM model_identity_map m
      JOIN model_identity i ON i.identity_id = m.identity_id
     WHERE m.registry_id IN (${ids.map(() => '?').join(',')})
  `).all(...ids);
  for (const row of rows) out.set(row.registry_id, { identity_id: row.identity_id, display_name: row.display_name, region: row.region || '' });
  return out;
}

// A rebuild pass never overwrites a row whose status has moved off
// the automatic 'grammar' state — proposed, disputed, confirmed, rejected all
// survive a rebuild untouched. It only ever touches rows still
// in 'grammar', or creates a brand-new row for a registry id it has never
// seen. Skipping unconditionally on any non-'grammar' status keeps
// identity_id/status/variant intact for the verify pipeline's output.
function upsertMapRow(db, row) {
  const existing = getMapRow(db, row.registryId);
  if (existing && existing.status !== 'grammar') {
    return { changed: false, skipped: true };
  }
  const now = nowIso();
  if (existing
    && existing.identity_id === row.identityId
    && existing.variant === (row.variant || '')
    && existing.revision === (row.revision || '')
    && existing.region === (row.region || '')
    && existing.packaging === (row.packaging || '')
    && existing.grammar === row.grammar
    && existing.confidence === row.confidence
    && existing.status === row.status) {
    return { changed: false, skipped: false }; // idempotent: identical parse, no write
  }
  db.prepare(`
    INSERT INTO model_identity_map
      (registry_id, identity_id, kind, variant, revision, region, packaging, grammar, confidence, status, source_kind, source_ref, retrieved_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'grammar', '', ?, ?)
    ON CONFLICT(registry_id) DO UPDATE SET
      identity_id = excluded.identity_id,
      kind = excluded.kind,
      variant = excluded.variant,
      revision = excluded.revision,
      region = excluded.region,
      packaging = excluded.packaging,
      grammar = excluded.grammar,
      confidence = excluded.confidence,
      status = excluded.status,
      source_kind = excluded.source_kind,
      updated_at = excluded.updated_at
  `).run(
    row.registryId, row.identityId, row.kind || 'model', row.variant || '', row.revision || '',
    row.region || '', row.packaging || '', row.grammar, row.confidence, row.status, now, now,
  );
  return { changed: true, skipped: false };
}

// The three re-key steps a rebuild runs inside its transaction,
// after the grammar rows are written. Each is one read plus writes only for
// what changed -- no per-row query -- because the rebuild runs on Memda's
// main loop at boot and after every registry write burst.

// Every route preference follows its OWN registry row to that row's CURRENT
// identity. Two preferences that collapse onto one identity keep the one with
// the latest updated_at; a preference whose registry row has no map row is
// dropped. model_identity_route_pref is keyed by identity_id, so a re-key is a
// delete of the old key and an insert of the new one.
function repointRoutePrefs(db) {
  const prefs = db.prepare(`
    SELECT p.identity_id AS identity_id, p.registry_id AS registry_id, p.updated_at AS updated_at,
           m.identity_id AS current_identity_id
      FROM model_identity_route_pref p
      LEFT JOIN model_identity_map m ON m.registry_id = p.registry_id
  `).all();
  const winners = new Map(); // current identity -> winning pref
  for (const pref of prefs) {
    if (!pref.current_identity_id) continue;
    const held = winners.get(pref.current_identity_id);
    if (!held || pref.updated_at > held.updated_at
      || (pref.updated_at === held.updated_at && pref.registry_id < held.registry_id)) {
      winners.set(pref.current_identity_id, pref);
    }
  }
  const stays = (pref) => pref.current_identity_id === pref.identity_id
    && winners.get(pref.current_identity_id) === pref;
  const remove = prefs.filter((pref) => !stays(pref));
  if (!remove.length) return { repointed: 0, removed: 0 };
  const del = db.prepare('DELETE FROM model_identity_route_pref WHERE identity_id = ?');
  for (const pref of remove) del.run(pref.identity_id);
  const ins = db.prepare('INSERT INTO model_identity_route_pref (identity_id, registry_id, updated_at) VALUES (?, ?, ?)');
  let repointed = 0;
  for (const pref of winners.values()) {
    if (stays(pref)) continue;
    ins.run(pref.current_identity_id, pref.registry_id, pref.updated_at);
    repointed += 1;
  }
  return { repointed, removed: remove.length - repointed };
}

// identity_id of every 'grammar' row, read BEFORE a rebuild rewrites them: the
// old side of the old -> new identity map rekeyNonGrammarRows follows.
function listGrammarIdentityIds(db) {
  return new Map(db.prepare("SELECT registry_id, identity_id FROM model_identity_map WHERE status = 'grammar'")
    .all().map((r) => [r.registry_id, r.identity_id]));
}

function nameTokens(identityId) {
  return String(identityId).replace(/^[^/]*\//, '').split('-').filter(Boolean).sort().join(',');
}

// A rebuild never overwrites a row that moved off 'grammar', but the id
// grammar can change under it. A re-key must never overwrite a human or merge
// decision, so for 'proposed' and 'confirmed' rows, in order:
//   (a) the stored identity was itself re-keyed by this rebuild (the grammar rows
//       that carried it now all carry ONE new id): follow it. This carries a
//       same_as merge proposal and a confirm(identityId) override across an
//       id-shape change;
//   (b) else re-parse the raw id with the stored maker as the hint and use the
//       result only when it is a pure re-spelling: same maker and same token
//       multiset as the stored id;
//   (c) else keep the stored identity (still referenced, so never an orphan).
//   (d) A row whose stored identity row is gone and whose parse names no maker
//       cannot be re-derived: back to 'grammar' with the plain parse and one
//       'rekey_reset' correction (the corrections table is append-only).
//   disputed   the plain grammar identity (it never carried a proposal);
//   rejected   left alone: its singleton identity (provider_type/raw id) does not
//              depend on the grammar, and re-deriving it would undo the rejection.
// `oldGrammarIds` is listGrammarIdentityIds(db) taken before the rebuild wrote.
// `parse(modelId, { providerType, makerHint })` is the grammar's parseModelId,
// injected so this file stays SQL only; `displayNameOf(parsed)` names any
// identity row the re-key has to create (a proposal's identity always exists).
function rekeyNonGrammarRows(db, parse, displayNameOf = (parsed) => parsed.identity.id, oldGrammarIds = new Map()) {
  const rows = db.prepare(`
    SELECT m.registry_id AS registry_id, m.identity_id AS identity_id, m.status AS status,
           r.model_id AS model_id, p.type AS provider_type, i.maker AS stored_maker,
           i.identity_id AS stored_identity_id
      FROM model_identity_map m
      JOIN model_registry r ON r.id = m.registry_id
      JOIN model_providers p ON p.id = r.provider_id
      LEFT JOIN model_identity i ON i.identity_id = m.identity_id
     WHERE m.status IN ('proposed', 'confirmed', 'disputed')
  `).all();
  const result = { rekeyed: 0, reset: 0 };
  if (!rows.length) return result;
  const known = new Set(db.prepare('SELECT identity_id FROM model_identity').all().map((r) => r.identity_id));
  const newIds = new Map(); // old identity id -> Set(new ids of the rows that carried it)
  if (oldGrammarIds.size) {
    for (const r of db.prepare("SELECT registry_id, identity_id FROM model_identity_map WHERE status = 'grammar'").all()) {
      const oldId = oldGrammarIds.get(r.registry_id);
      if (!oldId) continue;
      const set = newIds.get(oldId) || new Set();
      set.add(r.identity_id);
      newIds.set(oldId, set);
    }
  }
  const ensureIdentity = (parsed) => {
    const id = parsed.identity.id;
    if (known.has(id)) return;
    upsertIdentity(db, { identityId: id, ...parsed.identity, displayName: displayNameOf(parsed) });
    known.add(id);
  };
  const setIdentity = db.prepare('UPDATE model_identity_map SET identity_id = ?, updated_at = ? WHERE registry_id = ?');
  const reset = db.prepare(`
    UPDATE model_identity_map
       SET identity_id = ?, kind = ?, variant = ?, revision = ?, region = ?, packaging = ?,
           grammar = ?, confidence = ?, status = 'grammar', source_kind = 'grammar', source_ref = '',
           updated_at = ?
     WHERE registry_id = ?
  `);
  const move = (row, identityId) => {
    if (identityId === row.identity_id) return;
    setIdentity.run(identityId, nowIso(), row.registry_id);
    result.rekeyed += 1;
  };
  for (const row of rows) {
    if (row.status === 'disputed') {
      const plain = parse(row.model_id, { providerType: row.provider_type });
      ensureIdentity(plain);
      move(row, plain.identity.id);
      continue;
    }
    const followed = newIds.get(row.identity_id);
    if (followed && followed.size === 1) { // (a)
      const [target] = followed;
      if (known.has(target)) { move(row, target); continue; }
    }
    const hint = row.stored_maker && row.stored_maker !== 'unknown' ? row.stored_maker : undefined;
    const parsed = parse(row.model_id, { providerType: row.provider_type, makerHint: hint });
    if (!row.stored_identity_id && !parsed.identity.maker) { // (d)
      const plain = parse(row.model_id, { providerType: row.provider_type });
      ensureIdentity(plain);
      reset.run(plain.identity.id, plain.kind || 'model', plain.variant || '', plain.revision || '',
        plain.region || '', plain.packaging || '', plain.grammar, plain.confidence, nowIso(), row.registry_id);
      _insertCorrection(db, {
        registryId: row.registry_id, fromIdentityId: row.identity_id, toIdentityId: plain.identity.id,
        proposedJson: '{}', verdictAJson: '{}', verdictBJson: '{}',
        agreed: false, model: '', provider: '', promptHash: '', decidedBy: 'system', decision: 'rekey_reset',
      });
      result.reset += 1;
      continue;
    }
    const sameMaker = (parsed.identity.maker || 'unknown') === (row.stored_maker || 'unknown');
    if (sameMaker && nameTokens(parsed.identity.id) === nameTokens(row.identity_id)) { // (b)
      ensureIdentity(parsed);
      move(row, parsed.identity.id);
    } // (c) otherwise the stored identity stays
  }
  return result;
}

// Identity rows no map row references any more (a re-key or a registry row
// that went away left them behind).
function deleteOrphanIdentities(db) {
  return db.prepare(`
    DELETE FROM model_identity
     WHERE identity_id NOT IN (SELECT identity_id FROM model_identity_map)
  `).run().changes;
}

function countMapRows(db) {
  return db.prepare('SELECT COUNT(*) AS c FROM model_identity_map').get().c;
}

function countLowConfidence(db, threshold = 0.9) {
  return db.prepare('SELECT COUNT(*) AS c FROM model_identity_map WHERE confidence < ?').get(threshold).c;
}

function countIdentities(db) {
  return db.prepare('SELECT COUNT(*) AS c FROM model_identity').get().c;
}

// The one read query GET /api/models/identity?projection=grouped
// runs. Joins map -> identity -> registry -> providers, enabled rows only,
// and never selects api_key_encrypted/custom_headers/ca_cert_pem (base_url
// is the only provider column needed -- upstreamApisForRow's servable check
// reads type + base_url only, never a secret).
// Adds r.source/r.verification_status (catalogRouteRank's
// two inputs, route-rank.js) and p.name (the "provider name" tiebreak) --
// all non-secret columns already public elsewhere (model-admin's registry/
// provider projections). Still never selects api_key_encrypted/
// custom_headers/ca_cert_pem.
function listIdentityMapProjectionRows(db) {
  return db.prepare(`
    SELECT m.registry_id AS registry_id, m.identity_id AS identity_id, m.kind AS kind,
           m.variant AS variant, m.revision AS revision, m.region AS region,
           m.status AS status, m.confidence AS confidence,
           i.maker AS maker, i.family AS family, i.version AS version, i.tier AS tier,
           i.display_name AS display_name,
           r.model_id AS model_id, r.provider_id AS provider_id,
           r.source AS source, r.verification_status AS verification_status,
           p.type AS provider_type, p.base_url AS base_url, p.name AS provider_name
      FROM model_identity_map m
      JOIN model_identity i ON i.identity_id = m.identity_id
      JOIN model_registry r ON r.id = m.registry_id
      JOIN model_providers p ON p.id = r.provider_id
     WHERE r.enabled = 1 AND p.enabled = 1
  `).all();
}

// The per-identity user route pin. getRoutePref returns the
// pinned registry_id or null; putRoutePref upserts it (PUT
// /api/models/identity/:identity_id/route-pref).
function getRoutePref(db, identityId) {
  const row = db.prepare('SELECT registry_id FROM model_identity_route_pref WHERE identity_id = ?').get(identityId);
  return row ? row.registry_id : null;
}

function putRoutePref(db, identityId, registryId) {
  const now = nowIso();
  db.prepare(`
    INSERT INTO model_identity_route_pref (identity_id, registry_id, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(identity_id) DO UPDATE SET registry_id = excluded.registry_id, updated_at = excluded.updated_at
  `).run(identityId, registryId, now);
  return { ok: true };
}

function listAllRoutePrefs(db) {
  const rows = db.prepare('SELECT identity_id, registry_id FROM model_identity_route_pref').all();
  const out = {};
  for (const row of rows) out[row.identity_id] = row.registry_id;
  return out;
}

// Worker execution profiles: one record per (model identity, harness). An
// absent row means the baseline (the constants every worker ran under before
// profiles existed). Every write to model_identity_exec_profile lives here.
const EXEC_PROFILE_BASELINE = Object.freeze({
  max_turns: 60, max_provider_requests: 128, max_output_tokens_total: 256000,
  deadline_ms: 1800000, no_progress_terminal_turns: 40, source: 'baseline', revision: 0,
});
const EXEC_PROFILE_HARNESSES = Object.freeze(['claude-code', 'codex-cli']);
const EXEC_PROFILE_SOURCES = Object.freeze(['operator', 'calibrated']);
const EXEC_PROFILE_RANGES = Object.freeze({
  max_turns: [1, 1000],
  max_provider_requests: [1, 10000],
  max_output_tokens_total: [1024, 10000000],
  deadline_ms: [60000, 21600000],
  no_progress_terminal_turns: [4, 1000],
});

function execProfileError(field, message) {
  const err = new Error(`${field}: ${message}`);
  err.code = 'exec_profile_invalid';
  err.field = field;
  return err;
}

function execProfileRowToObject(row) {
  let evidence = {};
  try { evidence = JSON.parse(row.evidence_json); } catch { evidence = {}; /* expected: CHECK guarantees valid JSON; defensive */ }
  return {
    identity_id: row.identity_id,
    harness: row.harness,
    max_turns: row.max_turns,
    max_provider_requests: row.max_provider_requests,
    max_output_tokens_total: row.max_output_tokens_total,
    deadline_ms: row.deadline_ms,
    no_progress_terminal_turns: row.no_progress_terminal_turns,
    source: row.source,
    revision: row.revision,
    evidence,
    updated_at: row.updated_at,
  };
}

function getExecProfile(db, identityId, harness) {
  const row = db.prepare('SELECT * FROM model_identity_exec_profile WHERE identity_id = ? AND harness = ?').get(identityId, harness);
  return row ? execProfileRowToObject(row) : null;
}

function putExecProfile(db, identityId, harness, values) {
  if (!EXEC_PROFILE_HARNESSES.includes(harness)) throw execProfileError('harness', 'must be claude-code or codex-cli');
  const v = values && typeof values === 'object' ? values : {};
  for (const [field, [lo, hi]] of Object.entries(EXEC_PROFILE_RANGES)) {
    if (!Number.isInteger(v[field]) || v[field] < lo || v[field] > hi) {
      throw execProfileError(field, `must be an integer between ${lo} and ${hi}`);
    }
  }
  if (v.max_provider_requests < v.max_turns) throw execProfileError('max_provider_requests', 'must be >= max_turns');
  if (!EXEC_PROFILE_SOURCES.includes(v.source)) throw execProfileError('source', 'must be operator or calibrated');
  if (!v.evidence || typeof v.evidence !== 'object' || Array.isArray(v.evidence)) throw execProfileError('evidence', 'must be an object');
  let evidenceJson;
  try { evidenceJson = JSON.stringify(v.evidence); } catch { throw execProfileError('evidence', 'must be JSON-serializable'); }
  if (!db.prepare('SELECT 1 FROM model_identity WHERE identity_id = ?').get(identityId)) {
    const err = new Error(`identity_id: unknown identity ${identityId}`);
    err.code = 'exec_profile_identity_unknown';
    throw err;
  }
  const prior = db.prepare('SELECT revision FROM model_identity_exec_profile WHERE identity_id = ? AND harness = ?').get(identityId, harness);
  const revision = (prior ? prior.revision : 0) + 1;
  db.prepare(`
    INSERT INTO model_identity_exec_profile
      (identity_id, harness, max_turns, max_provider_requests, max_output_tokens_total, deadline_ms,
       no_progress_terminal_turns, source, revision, evidence_json, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(identity_id, harness) DO UPDATE SET
      max_turns = excluded.max_turns, max_provider_requests = excluded.max_provider_requests,
      max_output_tokens_total = excluded.max_output_tokens_total, deadline_ms = excluded.deadline_ms,
      no_progress_terminal_turns = excluded.no_progress_terminal_turns, source = excluded.source,
      revision = excluded.revision, evidence_json = excluded.evidence_json, updated_at = excluded.updated_at
  `).run(identityId, harness, v.max_turns, v.max_provider_requests, v.max_output_tokens_total, v.deadline_ms,
    v.no_progress_terminal_turns, v.source, revision, evidenceJson, nowIso());
  return { ok: true, revision };
}

function deleteExecProfile(db, identityId, harness) {
  const info = db.prepare('DELETE FROM model_identity_exec_profile WHERE identity_id = ? AND harness = ?').run(identityId, harness);
  return { ok: true, deleted: info.changes ? 1 : 0 };
}

function listExecProfiles(db) {
  return db.prepare('SELECT * FROM model_identity_exec_profile ORDER BY identity_id, harness').all().map(execProfileRowToObject);
}

// { [model_id]: { 'claude-code': profile|baseline, 'codex-cli': profile|baseline } }
// for every enabled registry row of one provider.
function execProfilesByModelId(db, providerId) {
  const models = db.prepare(`
    SELECT r.model_id AS model_id, m.identity_id AS identity_id
      FROM model_registry r
      LEFT JOIN model_identity_map m ON m.registry_id = r.id
     WHERE r.provider_id = ? AND r.enabled = 1
     ORDER BY r.model_id
  `).all(providerId);
  const profiles = new Map();
  for (const p of listExecProfiles(db)) profiles.set(`${p.identity_id}\u0000${p.harness}`, p);
  const out = {};
  for (const { model_id: modelId, identity_id: identityId } of models) {
    const entry = {};
    for (const harness of EXEC_PROFILE_HARNESSES) {
      entry[harness] = (identityId && profiles.get(`${identityId}\u0000${harness}`)) || EXEC_PROFILE_BASELINE;
    }
    out[modelId] = entry;
  }
  return out;
}

// { [model_id]: identity_id|null } for every enabled registry row of one
// provider -- the same join execProfilesByModelId uses, for callers that need
// the identity id itself (e.g. model_facts lookup by identity).
function identityIdByModelId(db, providerId) {
  const out = {};
  const rows = db.prepare(`
    SELECT r.model_id AS model_id, m.identity_id AS identity_id
      FROM model_registry r
      LEFT JOIN model_identity_map m ON m.registry_id = r.id
     WHERE r.provider_id = ? AND r.enabled = 1
     ORDER BY r.model_id
  `).all(providerId);
  for (const { model_id: modelId, identity_id: identityId } of rows) out[modelId] = identityId || null;
  return out;
}

// GET /api/models/identity/pending: map rows still awaiting a human
// verdict -- 'proposed' (LLM verdicts agreed) and 'disputed'
// (swap-order disagreement, never routable). 'grammar'/'confirmed'/'rejected'
// rows are never pending. Newest first, at most PENDING_ROWS_LIMIT + 1 rows
// (the extra row lets the caller report `truncated`).
const PENDING_ROWS_LIMIT = 500;
function listPendingMapRows(db) {
  return db.prepare(`
    SELECT m.registry_id AS registry_id, m.identity_id AS identity_id, m.kind AS kind,
           m.variant AS variant, m.revision AS revision, m.region AS region,
           m.status AS status, m.confidence AS confidence, m.source_kind AS source_kind,
           m.source_ref AS source_ref, m.retrieved_at AS retrieved_at, m.updated_at AS updated_at,
           i.display_name AS identity_display_name,
           r.model_id AS model_id, r.provider_id AS provider_id, p.type AS provider_type
      FROM model_identity_map m
      JOIN model_identity i ON i.identity_id = m.identity_id
      JOIN model_registry r ON r.id = m.registry_id
      JOIN model_providers p ON p.id = r.provider_id
     WHERE m.status IN ('proposed', 'disputed')
     ORDER BY m.updated_at DESC
     LIMIT ${PENDING_ROWS_LIMIT + 1}
  `).all();
}

function countPendingMapRows(db) {
  // Same joins as listPendingMapRows, so total always describes the list it truncates.
  return db.prepare(`
    SELECT COUNT(*) AS n
      FROM model_identity_map m
      JOIN model_identity i ON i.identity_id = m.identity_id
      JOIN model_registry r ON r.id = m.registry_id
      JOIN model_providers p ON p.id = r.provider_id
     WHERE m.status IN ('proposed', 'disputed')
  `).get().n;
}

// The append-only audit trail for a set of pending registry ids --
// every proposal/dispute a rebuild or a /verify batch has ever recorded for
// that row, newest first.
function listCorrectionsByRegistryIds(db, registryIds) {
  const ids = Array.from(new Set((registryIds || []).filter(Boolean)));
  if (!ids.length) return [];
  return db.prepare(`
    SELECT * FROM model_identity_corrections
     WHERE registry_id IN (${ids.map(() => '?').join(',')})
     ORDER BY created_at DESC
  `).all(...ids);
}

// Verify-and-correct write/read helpers.
// Still the ONLY file (with llm/model-identity.js, which calls into these)
// allowed to write model_identity*/model_identity_corrections
// (tests/model-identity-single-writer.test.js).

// The deterministic, bounded batch a /verify call processes -- map
// rows still in the automatic 'grammar' state with confidence below the
// threshold, oldest-registry-id-first, capped at `limit`. Never selects
// proposed/confirmed/rejected/disputed rows.
// `registryId`, when given, narrows the batch
// to that ONE map row (delegation-time pre-step -- verify the row the
// resolver is about to hand back, not whichever row happens to be oldest)
// instead of the background pass's usual oldest-registry-id-first sweep.
// A row whose MOST RECENT correction is decision='error'
// (a transport/timeout, not a verdict) created within ERROR_BACKOFF_MS of
// `now` is skipped -- no flood, no paid retry storm.
const ERROR_BACKOFF_MS = 60 * 60 * 1000;
const NOT_RECENTLY_ERRORED = `
  AND NOT EXISTS (
    SELECT 1 FROM model_identity_corrections c
     WHERE c.registry_id = m.registry_id AND c.decision = 'error' AND c.created_at > ?
       AND c.id = (SELECT MAX(c2.id) FROM model_identity_corrections c2 WHERE c2.registry_id = m.registry_id)
  )`;

// A row whose LATEST correction is 'unchanged' (both verifiers
// confirmed the grammar's own identity) is retired from verify permanently --
// unlike the 60-min error backoff, no timestamp ever re-admits it.
const NOT_UNCHANGED = `
  AND NOT EXISTS (
    SELECT 1 FROM model_identity_corrections u
     WHERE u.registry_id = m.registry_id AND u.decision = 'unchanged'
       AND u.id = (SELECT MAX(u2.id) FROM model_identity_corrections u2 WHERE u2.registry_id = m.registry_id)
  )`;

function listVerifyCandidateRows(db, { limit = 20, threshold = 0.9, registryId = null, now = Date.now() } = {}) {
  const errorCutoff = new Date(now - ERROR_BACKOFF_MS).toISOString();
  if (registryId) {
    return db.prepare(`
      SELECT m.registry_id AS registry_id, m.identity_id AS identity_id, m.variant AS variant,
             m.revision AS revision, m.confidence AS confidence, m.grammar AS grammar,
             r.model_id AS model_id, r.display_name AS display_name, p.type AS provider_type
        FROM model_identity_map m
        JOIN model_registry r ON r.id = m.registry_id
        JOIN model_providers p ON p.id = r.provider_id
       WHERE m.status = 'grammar' AND m.confidence < ? AND m.registry_id = ?${NOT_RECENTLY_ERRORED}${NOT_UNCHANGED}
       ORDER BY m.registry_id
       LIMIT ?
    `).all(threshold, registryId, errorCutoff, limit);
  }
  return db.prepare(`
    SELECT m.registry_id AS registry_id, m.identity_id AS identity_id, m.variant AS variant,
           m.revision AS revision, m.confidence AS confidence, m.grammar AS grammar,
           r.model_id AS model_id, r.display_name AS display_name, p.type AS provider_type
      FROM model_identity_map m
      JOIN model_registry r ON r.id = m.registry_id
      JOIN model_providers p ON p.id = r.provider_id
     WHERE m.status = 'grammar' AND m.confidence < ?${NOT_RECENTLY_ERRORED}${NOT_UNCHANGED}
     ORDER BY m.registry_id
     LIMIT ?
  `).all(threshold, errorCutoff, limit);
}

// How many rows a verify run would pick up now (no limit): the panel's
// "unsure names" count and the paid-route estimate. Same filters as the list.
function countVerifyCandidateRows(db, { threshold = 0.9, now = Date.now() } = {}) {
  const errorCutoff = new Date(now - ERROR_BACKOFF_MS).toISOString();
  return db.prepare(`
    SELECT COUNT(*) AS c
      FROM model_identity_map m
      JOIN model_registry r ON r.id = m.registry_id
      JOIN model_providers p ON p.id = r.provider_id
     WHERE m.status = 'grammar' AND m.confidence < ?${NOT_RECENTLY_ERRORED}${NOT_UNCHANGED}
  `).get(threshold, errorCutoff).c;
}

// Candidate blocking's raw-id examples: up to `limit` "model_id
// (provider_type)" style strings drawn from OTHER registry rows already
// mapped to `identityId` -- never a provider secret, id/type only.
function listExampleRowsForIdentity(db, identityId, limit = 3) {
  return db.prepare(`
    SELECT r.model_id AS model_id, p.type AS provider_type
      FROM model_identity_map m
      JOIN model_registry r ON r.id = m.registry_id
      JOIN model_providers p ON p.id = r.provider_id
     WHERE m.identity_id = ?
     ORDER BY m.registry_id
     LIMIT ?
  `).all(identityId, limit);
}

function listAllIdentitiesForBlocking(db) {
  return db.prepare('SELECT identity_id, maker, family, version, tier FROM model_identity').all();
}

function _insertCorrection(db, {
  registryId, fromIdentityId, toIdentityId, proposedJson, verdictAJson, verdictBJson,
  agreed, model, provider, promptHash, decidedBy, decision,
}) {
  db.prepare(`
    INSERT INTO model_identity_corrections
      (registry_id, from_identity_id, to_identity_id, proposed_json, verdict_a_json, verdict_b_json,
       agreed, model, provider, prompt_hash, decided_by, decision, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    registryId, fromIdentityId || '', toIdentityId || '', proposedJson || '{}', verdictAJson || '{}', verdictBJson || '{}',
    agreed ? 1 : 0, model || '', provider || '', promptHash || '', decidedBy, decision, nowIso(),
  );
}

// Every multi-statement write below runs inside db.transaction() so a
// crash mid-write can never leave the map row and its correction row (or,
// for recordVerifyProposed's new-identity path, the identity row) split
// across commit boundaries. Falls back to a plain call when the handle
// doesn't support transactions (a mock in a narrow unit test).
function _txn(db, fn) {
  return typeof db.transaction === 'function' ? db.transaction(fn)() : fn();
}

// A proposal is recorded only when both swap-order verdicts agree.
// Guard: must never flip a 'confirmed' row -- re-checked here, inside
// the same write, against a race with a concurrent /confirm.
//
// Data integrity: when the agreed verdict's same_as was null (a NEW
// identity, not one of the offered candidates), `newIdentity` carries the
// agreed parse -- the identity row is upserted in the SAME transaction as
// the map-row UPDATE, so identity_id can never dangle (there is no
// `PRAGMA foreign_keys=ON` enforcing this at the DB layer).
function recordVerifyProposed(db, { registryId, identityId, variant, revision, verdictA, verdictB, model, provider, promptHash, proposedJson, newIdentity }) {
  return _txn(db, () => {
    const existing = getMapRow(db, registryId);
    if (!existing) return { skipped: true, reason: 'row_not_found' };
    if (existing.status === 'confirmed' || existing.status === 'rejected') return { skipped: true, reason: 'already_decided' };
    if (newIdentity && !getIdentity(db, identityId)) {
      upsertIdentity(db, {
        identityId, maker: newIdentity.maker, family: newIdentity.family,
        version: newIdentity.version, tier: newIdentity.tier, displayName: newIdentity.displayName,
      });
    }
    const now = nowIso();
    db.prepare(`
      UPDATE model_identity_map
         SET identity_id = ?, variant = ?, revision = ?, status = 'proposed',
             source_kind = 'llm', source_ref = ?, retrieved_at = ?, updated_at = ?
       WHERE registry_id = ?
    `).run(identityId, variant || '', revision || existing.revision || '', promptHash || '', now, now, registryId);
    _insertCorrection(db, {
      registryId, fromIdentityId: existing.identity_id, toIdentityId: identityId,
      proposedJson, verdictAJson: JSON.stringify(verdictA), verdictBJson: JSON.stringify(verdictB),
      agreed: true, model, provider, promptHash, decidedBy: 'llm', decision: 'proposed',
    });
    return { skipped: false, row: getMapRow(db, registryId) };
  });
}

// Both verifiers agreed on the row's CURRENT identity. The map
// row is left exactly as it is (status stays 'grammar'); one audit row
// (decision='unchanged', agreed=1, from=to=current) records the outcome.
function recordVerifyUnchanged(db, { registryId, verdictA, verdictB, model, provider, promptHash, proposedJson }) {
  return _txn(db, () => {
    const existing = getMapRow(db, registryId);
    if (!existing) return { skipped: true, reason: 'row_not_found' };
    if (existing.status === 'confirmed' || existing.status === 'rejected') return { skipped: true, reason: 'already_decided' };
    _insertCorrection(db, {
      registryId, fromIdentityId: existing.identity_id, toIdentityId: existing.identity_id,
      proposedJson, verdictAJson: JSON.stringify(verdictA), verdictBJson: JSON.stringify(verdictB),
      agreed: true, model, provider, promptHash, decidedBy: 'llm', decision: 'unchanged',
    });
    return { skipped: false, row: existing };
  });
}

// Routing is UNCHANGED (identity_id/status stay on the
// map row except status flips to 'disputed'), and exactly one audit row is
// written carrying both raw verdicts (agreed=0).
function recordVerifyDisputed(db, { registryId, verdictA, verdictB, model, provider, promptHash, proposedJson }) {
  return _txn(db, () => {
    const existing = getMapRow(db, registryId);
    if (!existing) return { skipped: true, reason: 'row_not_found' };
    if (existing.status === 'confirmed' || existing.status === 'rejected') return { skipped: true, reason: 'already_decided' };
    const now = nowIso();
    db.prepare(`UPDATE model_identity_map SET status = 'disputed', source_ref = ?, retrieved_at = ?, updated_at = ? WHERE registry_id = ?`)
      .run(promptHash || '', now, now, registryId);
    _insertCorrection(db, {
      registryId, fromIdentityId: existing.identity_id, toIdentityId: existing.identity_id,
      proposedJson, verdictAJson: JSON.stringify(verdictA), verdictBJson: JSON.stringify(verdictB),
      agreed: false, model, provider, promptHash, decidedBy: 'llm', decision: 'disputed',
    });
    return { skipped: false, row: getMapRow(db, registryId) };
  });
}

// A caller THROW (transport/timeout) is not a verdict. The
// map row is left untouched (stays 'grammar'); one audit row records the
// error so the backoff query can see it.
function recordVerifyError(db, { registryId, message, model, provider, promptHash }) {
  return _txn(db, () => {
    const existing = getMapRow(db, registryId);
    if (!existing) return { skipped: true, reason: 'row_not_found' };
    if (existing.status === 'confirmed' || existing.status === 'rejected') return { skipped: true, reason: 'already_decided' };
    const err = JSON.stringify({ error: message });
    _insertCorrection(db, {
      registryId, fromIdentityId: existing.identity_id, toIdentityId: existing.identity_id,
      proposedJson: '{}', verdictAJson: err, verdictBJson: err,
      agreed: false, model, provider, promptHash, decidedBy: 'llm', decision: 'error',
    });
    return { skipped: false };
  });
}

// One-off repair. Before the fix the broken default
// caller's throw was stored as 'disputed'; flip those rows back to 'grammar'
// (only when the latest correction carries the destructure error).
function repairErrorDisputes(db) {
  return _txn(db, () => {
    const rows = db.prepare(`
      SELECT m.registry_id AS registry_id FROM model_identity_map m
       WHERE m.status = 'disputed'
         AND (SELECT c.verdict_a_json FROM model_identity_corrections c
               WHERE c.registry_id = m.registry_id ORDER BY c.id DESC LIMIT 1) LIKE '%Cannot destructure%'
    `).all();
    const upd = db.prepare(`UPDATE model_identity_map SET status = 'grammar', updated_at = ? WHERE registry_id = ?`);
    const now = nowIso();
    for (const r of rows) upd.run(now, r.registry_id);
    return rows.length;
  });
}

// POST /:registry_id/confirm: human verdict, always wins. An optional
// `identityId` override lets the human pick a different identity than the
// one currently proposed.
//
// An explicit override must name a REAL model_identity row -- checked
// inside the same transaction as the UPDATE, so a dangling identity_id
// (no FK enforcement on this table) can never be written. Returns
// { ok:false, code:'not_found' } when the registry id has no map row, or
// { ok:false, code:'identity_not_found' } when the override names no
// existing identity, or { ok:true, row }.
function confirmMapRow(db, registryId, { identityId } = {}) {
  return _txn(db, () => {
    const existing = getMapRow(db, registryId);
    if (!existing) return { ok: false, code: 'not_found' };
    if (identityId && !getIdentity(db, identityId)) return { ok: false, code: 'identity_not_found' };
    const finalIdentityId = identityId || existing.identity_id;
    const now = nowIso();
    db.prepare(`UPDATE model_identity_map SET identity_id = ?, status = 'confirmed', source_kind = 'human', source_ref = 'user', retrieved_at = ?, updated_at = ? WHERE registry_id = ?`)
      .run(finalIdentityId, now, now, registryId);
    _insertCorrection(db, {
      registryId, fromIdentityId: existing.identity_id, toIdentityId: finalIdentityId,
      proposedJson: '{}', verdictAJson: '{}', verdictBJson: '{}',
      agreed: true, model: '', provider: '', promptHash: '', decidedBy: 'user', decision: 'confirmed',
    });
    return { ok: true, row: getMapRow(db, registryId) };
  });
}

// POST /:registry_id/reject: the row falls back to its OWN
// singleton identity -- `${provider_type}/${raw_model_id}`, lower-cased --
// rather than staying linked to a rejected candidate. A singleton is never
// wrong, only unlinked; it never merges with another row
// unless a later confirm/rebuild says otherwise.
function rejectMapRow(db, registryId) {
  return _txn(db, () => {
    const row = db.prepare(`
      SELECT m.*, r.model_id AS model_id, r.display_name AS display_name, p.type AS provider_type
        FROM model_identity_map m
        JOIN model_registry r ON r.id = m.registry_id
        JOIN model_providers p ON p.id = r.provider_id
       WHERE m.registry_id = ?
    `).get(registryId);
    if (!row) return null;
    const singletonId = `${row.provider_type}/${row.model_id}`.toLowerCase();
    const now = nowIso();
    db.prepare(`
      INSERT INTO model_identity (identity_id, maker, family, version, tier, display_name, external_ids_json, created_at, updated_at)
      VALUES (?, ?, ?, '', '', ?, '[]', ?, ?)
      ON CONFLICT(identity_id) DO NOTHING
    `).run(singletonId, row.provider_type, row.model_id, row.display_name || row.model_id, now, now);
    db.prepare(`UPDATE model_identity_map SET identity_id = ?, status = 'rejected', source_kind = 'human', source_ref = 'user', retrieved_at = ?, updated_at = ? WHERE registry_id = ?`)
      .run(singletonId, now, now, registryId);
    _insertCorrection(db, {
      registryId, fromIdentityId: row.identity_id, toIdentityId: singletonId,
      proposedJson: '{}', verdictAJson: '{}', verdictBJson: '{}',
      agreed: false, model: '', provider: '', promptHash: '', decidedBy: 'user', decision: 'rejected',
    });
    return getMapRow(db, registryId);
  });
}

module.exports = {
  listRebuildRegistryRows,
  deleteMapRowsWithoutRegistry,
  refreshIdentityDisplayNames,
  getIdentity,
  upsertIdentity,
  getMapRow,
  getIdentityForRegistryRow,
  listIdentityMapByRegistryIds,
  listIdentityDisplayByRegistryIds,
  upsertMapRow,
  listGrammarIdentityIds,
  repointRoutePrefs,
  rekeyNonGrammarRows,
  deleteOrphanIdentities,
  countMapRows,
  countLowConfidence,
  countIdentities,
  listIdentityMapProjectionRows,
  getRoutePref,
  putRoutePref,
  listAllRoutePrefs,
  EXEC_PROFILE_BASELINE,
  getExecProfile,
  putExecProfile,
  deleteExecProfile,
  listExecProfiles,
  execProfilesByModelId,
  identityIdByModelId,
  listPendingMapRows,
  countPendingMapRows,
  PENDING_ROWS_LIMIT,
  listCorrectionsByRegistryIds,
  listVerifyCandidateRows,
  countVerifyCandidateRows,
  listExampleRowsForIdentity,
  listAllIdentitiesForBlocking,
  recordVerifyProposed,
  recordVerifyDisputed,
  recordVerifyUnchanged,
  recordVerifyError,
  repairErrorDisputes,
  ERROR_BACKOFF_MS,
  confirmMapRow,
  rejectMapRow,
};
