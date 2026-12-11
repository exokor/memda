'use strict';

// The target-owned hub role — the singleton role row, its lifecycle operations and the two
// fleet RESPONSIBILITIES (memory home / update coordinator).
//
// WHY AN ENSURE-ONLY MODULE (no ladder step). The CTM migration ladder is frozen at v61
// (packages/shared/release-schema.json `domains.ctm.versions`), and this feature ships its tables exactly the
// way v62-session-edit-paths.js / v63-machine-self-outbound-only.js / v64-program-store.js do: the
// DDL lives in lib/migrations/** — the sanctioned home for DDL outside the runner
// (lint/ddl-outside-runner.config.json) — and lib/storage/hub-role-store.js reaches it on first use
// through its ensureOnce(). The boot ensure catalog also creates these EMPTY tables before domain
// reconciliation; this enables no role and establishes no assignment.
//
// DOMAIN. Every table is classified 'core' in lib/db-domain-tables.js: the hub's own role state sits
// beside the machines/settings rows it names, so one core handle serves the whole feature. The table
// names are therefore declared here and this file is a SCHEMA_SOURCE_FILE
// (lib/db-schema-source-files.js) — the domain-tagging gate requires the two lists to agree in both
// directions.
//
// OWNERSHIP. Every statement runs INSIDE the DB-owner worker: db.js binds the single closed action
// `hubRoleStoreMutate` (lib/storage/hub-role-store.js), so the serving thread never issues SQL for a
// role read or a role write.
//
// It adds ONE table to the same ensure-only module (still no ladder step): the owner-pinned
// POPULATION ASSIGNMENT — the fixed, constant-size `{poolId, authorityId, revision, coordinatorIds}`
// the later runtime reads instead of every hub polling the whole roster. It is
// a singleton beside the role row, held by the same closed owner action, so this remains ONE schema
// source and ONE mutation surface.
//
// It also adds ONE more table to the same ensure-only module (still no ladder step): the durable
// POPULATION ORIGIN BINDING — the fixed root that says "in THIS pool and domain, this source CTM
// instance has exactly ONE origin identity". It is the prerequisite for own-origin upload without
// cloning (a second claim on either side of the pair is a coded conflict, never a silent migration of
// somebody else's data), so the two UNIQUE sides are a structural invariant, not a store-side check.
// Same core file/domain as the role rows, held by the same closed owner action — no new action, no
// ladder step, no serving-thread SQL.
//
// It also adds ONE more table to the same ensure-only module (still no ladder step): the durable
// coordinator switch operation (`coordinator_switch`), one row per machine-role, which the switch
// store ops read and write. Same core file/domain as the role rows, held by the
// same closed owner action — no new action, no ladder step, no serving-thread SQL.
//
// It also adds ONE more table to the
// same ensure-only module (still no ladder step): the durable MACHINE-ID ALIAS — the proven old→new
// mapping a re-minted pool member leaves behind, so a current-owner pointer that still names the dead
// id can be re-keyed to the successor (and the alias itself survives a restart). Same core file/domain
// as the role rows, held by the same closed owner action — no new action, no ladder step, no
// serving-thread SQL.
//
// NO EXISTING SETTING IS TOUCHED. machine_self keeps displayName/favorite/hidden/outboundOnly; the
// deployment role (manifest `role`/`primary`) keeps its meaning and is NOT derived from this table.
// Idempotent by construction: every statement is IF NOT EXISTS.

const HUB_ROLE_DDL = `
    -- The singleton target-owned role. id = 1 is enforced by the CHECK, so there can never be a
    -- second row a reader might pick up. enabled IS NULL means "never configured" (legacy), which is
    -- a different state from enabled = 0 (explicitly a box) — the distinction the UI needs.
    CREATE TABLE IF NOT EXISTS hub_role (
      id                   INTEGER PRIMARY KEY CHECK (id = 1),
      enabled              INTEGER,
      revision             INTEGER NOT NULL DEFAULT 0,
      history_mode         TEXT NOT NULL DEFAULT 'existing',
      coordinator_ids_json TEXT NOT NULL DEFAULT '[]',
      state                TEXT NOT NULL DEFAULT 'unconfigured',
      updated_at           INTEGER NOT NULL DEFAULT 0
    );

    -- One row per commit attempt, keyed by the caller's request id: the idempotency key. A retry
    -- with the same request id returns THIS row (the actor, the original preflight id and the
    -- expected revision are all persisted, so a restart can still honour the retry), and never
    -- produces a second effect.
    CREATE TABLE IF NOT EXISTS hub_role_operations (
      request_id            TEXT PRIMARY KEY,
      actor_principal_id    TEXT NOT NULL,
      request_sha256        TEXT NOT NULL,
      preflight_id          TEXT NOT NULL,
      target_instance_id    TEXT NOT NULL,
      expected_revision     INTEGER NOT NULL,
      resulting_revision    INTEGER NOT NULL,
      desired_enabled       INTEGER NOT NULL,
      desired_history_mode  TEXT NOT NULL,
      coordinator_ids_json  TEXT NOT NULL DEFAULT '[]',
      state                 TEXT NOT NULL,
      details_json          TEXT NOT NULL DEFAULT '{}',
      created_at            INTEGER NOT NULL,
      updated_at            INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS hub_role_operations_actor ON hub_role_operations(actor_principal_id);

    -- The two fleet responsibilities are EXPLICIT and stable, and they do NOT follow the hub
    -- role — promotion never writes either row. Only these two names exist; the CHECK is what keeps
    -- the set closed.
    CREATE TABLE IF NOT EXISTS machine_responsibilities (
      name                 TEXT PRIMARY KEY CHECK (name IN ('memory-home','fleet-updates')),
      assignee_instance_id TEXT NOT NULL DEFAULT '',
      revision             INTEGER NOT NULL DEFAULT 0,
      updated_at           INTEGER NOT NULL DEFAULT 0
    );

    -- The owner-pinned POPULATION ASSIGNMENT — one primary coordinator and at
    -- most one standby, a fixed bound independent of N and H. id = 1 is enforced by the CHECK, so a
    -- reader can never pick up a second row. revision is the LOCAL owner CAS counter; the
    -- assignment's own revision is a DIFFERENT number (authority_revision), because the owner may
    -- re-affirm the same pool-wide assignment without a local write churning a revision.
    -- authority_id is the owner's pinned configuration label, NOT a signed consensus proof.
    CREATE TABLE IF NOT EXISTS population_assignment (
      id                   INTEGER PRIMARY KEY CHECK (id = 1),
      revision             INTEGER NOT NULL,
      pool_id              TEXT NOT NULL,
      authority_id         TEXT NOT NULL,
      authority_revision   INTEGER NOT NULL,
      coordinator_ids_json TEXT NOT NULL,
      updated_at           INTEGER NOT NULL
    );

    -- The durable ORIGIN IDENTITY binding — the fixed root mapping one source CTM instance in
    -- one (pool, domain) to exactly ONE origin identity. BOTH sides are unique on purpose and the
    -- pair is the row key: the composite PK is what makes the exact same binding a retry (INSERT then
    -- conflict-free re-read) rather than a duplicate row, and UNIQUE(pool_id, domain,
    -- origin_instance_id) is what makes "two sources claim the same origin" impossible even when two
    -- writers race — the loser gets a constraint failure, never a second row or an overwrite.
    --
    -- There is deliberately NO delete path: a binding is a durable identity fact, so nothing in this
    -- module (or the store above it) removes a row when a role, an assignment or a configuration
    -- changes. The domain column is a CLOSED set — a CHECK, not prose — because a typo'd domain would
    -- otherwise become a silently separate namespace.
    CREATE TABLE IF NOT EXISTS population_origin_bindings (
      pool_id            TEXT NOT NULL,
      domain             TEXT NOT NULL CHECK (domain IN ('brain','conversation')),
      source_instance_id TEXT NOT NULL,
      origin_instance_id TEXT NOT NULL,
      PRIMARY KEY (pool_id, domain, source_instance_id),
      UNIQUE (pool_id, domain, origin_instance_id)
    );

    -- The
    -- durable SWITCH OPERATION. ONE table, identical on every machine, and the row's role column is
    -- what makes it three different facts: 'orchestrator' is the row the owner's CTM owns (phase, ids,
    -- revisions, progress samples, per-member apply status), 'target' is the new coordinator's claim
    -- ("I am being made coordinator by switch S from orchestrator O") and 'source' is the old
    -- coordinator's fence (from 'fenced' on, or when superseded). The composite PRIMARY KEY is
    -- therefore (switch_id, role): one row per machine-role, so a retry of the same start is a re-read
    -- of the SAME row rather than a second one, and two different rows can never describe one role of
    -- one switch.
    --
    -- role, kind and phase are CLOSED sets — CHECK constraints, not prose — because a typo'd value
    -- would otherwise be a silently unreachable state. final_revision is NULL for an orchestrator row
    -- (only a target claim or a source fence is CLOSED by an applied assignment) and is what the
    -- monotonic assignment write in lib/storage/hub-role-store.js compares against. prior_ids_json is
    -- the coordinatorIds list from BEFORE the switch, kept so a cancel can restore the previous list
    -- at a higher revision. Times are INTEGER milliseconds, like every sibling table.
    CREATE TABLE IF NOT EXISTS coordinator_switch (
      switch_id        TEXT NOT NULL,
      role             TEXT NOT NULL CHECK (role IN ('orchestrator','target','source')),
      kind             TEXT NOT NULL CHECK (kind IN ('switch','takeover','initial','backup')),
      pool_id          TEXT NOT NULL,
      orchestrator_id  TEXT NOT NULL,
      old_primary_id   TEXT,
      target_id        TEXT NOT NULL,
      prior_ids_json   TEXT NOT NULL,
      base_revision    INTEGER NOT NULL,
      final_revision   INTEGER,            -- target/source rows: the assignment revision that closes this row
      phase            TEXT NOT NULL CHECK (phase IN ('preparing','copying','ready','fenced','done','cancelled')),
      reason           TEXT NOT NULL DEFAULT '',
      details_json     TEXT NOT NULL DEFAULT '{}',
      created_at       INTEGER NOT NULL,
      updated_at       INTEGER NOT NULL,
      PRIMARY KEY (switch_id, role)
    );

    -- The "is a switch running, in this role?" lookup the start path makes before every insert.
    CREATE INDEX IF NOT EXISTS coordinator_switch_active ON coordinator_switch(role, phase);

    -- The durable MACHINE-ID
    -- ALIAS — the proven old→new mapping a re-minted pool member leaves behind ("this instance id WAS
    -- this other id, on the same machine"). It is the ONLY durable record of a successor; before it, a
    -- re-mint was a console line (lib/machine-successor.js) and every current-owner pointer kept naming
    -- the dead id for ever. It is a DURABLE IDENTITY FACT, not a cache: there is deliberately NO delete
    -- path (nothing in this module or the store above it removes a row), so a later reader can always
    -- walk the graph. prior_id is the PRIMARY KEY — one successor per prior id, so a repeated proof is
    -- an idempotent re-read, never a second row; proof is a CLOSED set (a CHECK, not prose) recording
    -- HOW the successor was proven, because the four proofs are not interchangeable to a consumer.
    -- Times are INTEGER milliseconds, like every sibling table.
    CREATE TABLE IF NOT EXISTS machine_id_aliases (
      prior_id     TEXT PRIMARY KEY,
      successor_id TEXT NOT NULL,
      proof        TEXT NOT NULL CHECK (proof IN ('probe','receive','self','owner')),
      proven_at    INTEGER NOT NULL
    );
`;

// Idempotent schema ensure: boot catalog before reconciliation, and store once per handle.
function ensureHubRoleSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  db.exec(HUB_ROLE_DDL);
  return db;
}

module.exports = { ensureHubRoleSchema, HUB_ROLE_DDL };
