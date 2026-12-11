# Storage abstraction — SQLite ↔ Postgres

One async backend contract that both CTM (`db.js`) and Memda (`brain.js`) bind
to, so the rest of the app never learns which engine answered. SQLite and
Postgres are **permanent peers** (SQLite = local/offline; Postgres = central /
multi-device / multi-tenant), selected per deployment by a flag. `dev/pg-default-url.js`
and `dev/schema-port.js` are the development helpers shipped with this tree.

## Modes (the shadow ladder)

A single env flag per service selects the engine. Migrate **one operation at a
time** via the allowlist; every rung keeps a trusted fallback and is reversible.

```
sqlite ──parity ok──▶ shadow-pg ──promote──▶ shadow-sqlite ──cutover──▶ postgres
  (default)            SQLite truth,           Postgres truth,            Postgres
                       Pg shadow + diff        SQLite mirror              only
```

| Flag (prefix `CTM_` / `MEMDA_`) | Default | Meaning |
|---|---|---|
| `*_DB_BACKEND` | `sqlite` | `sqlite` \| `shadow-pg` \| `shadow-sqlite` \| `postgres` |
| `*_DB_PG_URL` | — | Postgres connection string (pgbouncer endpoint in prod) |
| `*_DB_SHADOW_SAMPLE` | `0.05` | fraction of reads also run against the secondary + diffed |
| `*_DB_SHADOW_OPS` | `*` | comma-list of ops allowed through the backend (incremental rollout) |
| `*_DB_SHADOW_FAIL` | `log` | `log` \| `alert` — what a secondary failure does (never throws) |
| `*_DB_SHADOW_CONCURRENCY` | `16` | max concurrent background shadow tasks |
| `*_DB_SHADOW_MAX_PENDING` | `5000` | max queued/running background shadow tasks |
| `*_DB_SHADOW_TIMEOUT_MS` | `30000` | per-task timeout for secondary work |
| `*_DB_SHADOW_FASTPATH_SQLITE` | `1` | install no storage overrides for a bare SQLite backend; set `0` to restore routed passthrough |
| `*_DB_SHADOW_DEFER_KEY` | `1` | defer full argument hashing to the shadow executor; set `0` to restore caller-tick hashing |
| `*_DB_SHADOW_PIPELINE` | `1` | coalesce independent non-durable mirror writes into a batch |
| `*_DB_SHADOW_NATIVE_PIPELINE` | `1` | use libpq wire-level pipeline mode for audited one-statement batches when the optional native binding is available; otherwise use one `pg` transaction |
| `*_DB_SHADOW_NATIVE_PIPELINE_SIZE` | `2` | independent libpq pipeline lanes (bounded `1..16`) |
| `*_DB_SHADOW_NATIVE_PIPELINE_TIMEOUT_MS` | query timeout | hard timeout for one libpq pipeline flush (bounded `100..120000`) |
| `*_DB_SHADOW_READ_CACHE_MS` | `0` | opt-in TTL for the five bounded hot-read caches; `0` disables |
| `*_DB_PG_PREPARED_TOP5` | off | opt in to named prepared statements for the five hottest fixed-shape reads |

Native pipeline support is an optional capability: `libpq@1.11.0` is listed in
`optionalDependencies`, so installation still succeeds on hosts without libpq
headers. At runtime the storage layer fails open to the existing transaction
batch when the binding is unavailable or a handler is not in the audited
single-statement set. Set `*_DB_SHADOW_NATIVE_PIPELINE=0` to force that fallback.
Pipeline failures discard the native connection and the normal shadow retry /
outbox path handles each original write independently.

`*_DB_PG_PREPARED_TOP5` requires PgBouncer 1.21 or newer with
`max_prepared_statements` configured when transaction pooling is used. It stays
off by default because prepared statements are connection-local and parse time
is not the current latency bottleneck.

The secondary is **best-effort**: a secondary write/read failure logs to
`storage.parity_log` and never fails the user's request or blocks the primary.
Promotion evidence is tracked separately in `storage.parity_stats` so compare
and write-error counters can survive process restarts. Per-minute latency /
throughput buckets live in `storage.shadow_metrics`; rollout coverage lives in
`storage.shadow_coverage`; failed mirror writes are replayable through
`storage.shadow_outbox` via explicit `replayOutbox()` calls.

## What's implemented & proven (in code)

| Area | Module | Proof |
|---|---|---|
| Contract + SQLite backend + seams | `contract`, `sqlite-backend` | unit suites; zero behavior change |
| Postgres backend + shadow dual-write/read-diff | `pg-backend`, `shadow-backend`, `parity` | unit suites |
| Equality classes (exact/set/rank/vector, by id) | `compare` | unit suites |
| FTS5 → tsvector | `pg-backend` | unit suites |
| CTM prompt CRUD/read shadow slice | `pg-backend`, `direct-shadow` | unit suites; direct taps for legacy sync paths |
| CTM chain + permission shadow slices | `pg-backend`, `direct-shadow` | unit suites; direct taps with generated ID propagation |
| Memda memory read/search/update shadow slice | `pg-backend`, `direct-shadow` | unit suites; insert held for cleaner-aware mirroring |
| Memda knowledge/checkpoint/location/scheduler shadow slices | `pg-backend`, `direct-shadow` | unit suites; timestamp values passed from SQLite where needed |
| sqlite-vec int8 → pgvector halfvec | `pg-backend` | unit suites; store/has/stats/search/delete round trips |
| Atomic multi-op transactions (both engines) | `sqlite` / `pg` / `shadow-backend` | unit suites |
| Promotion gate (one-way door) | `gate` | unit suites |
| db-per-user tenant router (fail-closed, bounded LRU) | `tenant-router` | unit suites; physical isolation |
| Automated schema scaffold (introspect → Postgres DDL) | `schema-port` | unit suites |
| Automated data backfill (paged rows + count/checksum verify) | `schema-port`, `pg-backend` | unit suites |
| Bounded shadow executor + per-key ordering | `shadow-executor`, `direct-shadow`, `shadow-backend` | unit suites |
| Native libpq pipeline + transaction fallback | `libpq-pipeline`, `pg-backend`, `direct-shadow` | protocol unit suites; real atomic rollback through a transaction pooler |
| PgBouncer transaction pooling | `pg-backend` | prepared reads, bounded server pool, and native pipeline integration |
| Filtered pgvector HNSW | `pg-backend`, `schema-sync` | a large-vector `EXPLAIN (ANALYZE)` selects the memory partial HNSW index with no vector seq scan |
| Durable shadow outbox + coverage counters + opt-in replay | `parity`, `shadow-outbox` | unit suites |
| Static full-shadow inventory with inferred gates/table hints | `parity` | unit suites |
| Runtime PG handler coverage | `pg-backend` | every current `PG_HANDLERS` entry executes against one disposable migrated database; no historical allowance |

Latest static inventory: the count of exported storage functions, those that
need PG coverage, any missing PG handlers, SQLite-only or
never-shadowed exports, and unclassified exports. The real-engine fixture
executes every current PG handler; there is no historical missing-handler
allowance. Wildcard shadow still means "all implemented handlers"; promotion
also requires fixture parity and a clean live soak, not just handler presence.

## Dev helpers

Two development helpers ship here: `dev/schema-port.js` (introspect a SQLite
schema and emit the Postgres DDL for it) and `dev/pg-default-url.js` (resolve the
dev connection string). Both take their connection details as arguments; see each
file's header.

The dev database target is the `pgvector/pgvector:pg18` image with
`io_method=worker`. If an older PG17 dev volume exists, recreate the throwaway
volume or use a dump/restore/`pg_upgrade` path before re-running parity work.

## Remaining productionization (infra / rollout — not mechanism)

These are operational steps on top of the proven mechanisms, not new abstractions:

1. **Parity breadth** — use the static parity inventory as the source of truth,
   then keep every newly exported durable op at 0 missing / 0 unclassified.
   Each new op needs an equality class in `OP_META`, a PG handler or documented
   sqlite-only classification, a backfill dependency, and tests before widening
   production shadow.
2. **Hosted Postgres** — stand up the real instance + pgbouncer (transaction
   pooling); point a deployment at it via `*_DB_PG_URL` only after explicitly
   setting `*_DB_BACKEND` away from the default `sqlite`; run `shadow-pg` until
   the promotion gate (`promotionVerdict`) clears, then `shadow-sqlite`, then
   `postgres`. (Local Docker Postgres is the current target — see above.)
3. **Multi-tenant central server** — back `TenantRouter.resolve` with a real
   tenant registry + auth (per-request tenant identity), and provision a
   database per user.
4. **Backup / restore model** — standard Postgres WAL archiving and PITR are
   cluster-level tools. If the central server keeps database-per-user inside one
   cluster, per-user restore needs either logical dumps (`pg_dump`/`pg_restore`)
   or restore-to-temp-cluster plus extraction. Offboarding must account for
   backup/WAL retention; it is not just deleting one live S3 prefix. Schema
   migrations fan out across tenant databases (a runner that iterates the
   registry). This is deployment config, not application code.

### Migrating a real database into local Postgres

The schema port is automated and runs against an existing SQLite database
read-only (safe even while the app has it open). `dev/schema-port.js` takes the
database path and a target schema name — point it at the CTM or Memda database in
the default data directory.

`schema-port` skips FTS5/vec0 virtual tables (FTS rebuilds from base tables via
tsvector; vectors go through the embedding pipeline). A data backfill opens
SQLite read-only, resumes by `rowid`, upserts by primary key, and records
progress in `storage.backfill_progress`. Operators can enable bounded checksum
verification through the exported `verifyBackfillTable` / `backfillLive` options
before widening a subsystem.

**Freezes caveat (unchanged):** none of this is required to fix UI freezes — the
Phase 0 async seam already captures most of that. This work buys remote /
multi-device access and the multi-tenant central server.
