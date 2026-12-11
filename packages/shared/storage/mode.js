'use strict';

const { opContext } = require('./contract');
const { ShadowBackend, FORWARDED_ID_OPS } = require('./shadow-backend');
const { FanoutStorageBackend } = require('./fanout-backend');
const { nullParity } = require('./parity');

const MODES = ['sqlite', 'shadow-pg', 'shadow-sqlite', 'postgres', 'fanout-sqlite-pg', 'fanout-pg-sqlite'];
const FANOUT_MODES = new Set(['fanout-sqlite-pg', 'fanout-pg-sqlite']);

/*
 * buildBackend(mode, deps) — translate a *_DB_BACKEND flag into a StorageBackend.
 *   deps = { sqlite, pg?, parity?, sampleRate?, failMode?, ledger? }
 *
 * `sqlite` remains the default and direct source-of-truth path. Postgres,
 * primary/secondary shadowing, and concurrent fanout modes are explicit opt-ins
 * and fail loud when a Postgres backend is not supplied.
 */
function buildBackend(mode, deps = {}) {
  const m = mode || 'sqlite';
  if (!MODES.includes(m)) {
    throw new Error(`[storage] unknown *_DB_BACKEND="${m}" (expected one of: ${MODES.join(', ')})`);
  }
  const { sqlite } = deps;
  if (!sqlite) throw new Error('[storage] buildBackend requires a sqlite backend');

  if (m === 'sqlite') return sqlite;

  // Every other mode needs a Postgres backend, which does not exist until Chunk 2.
  if (!deps.pg) {
    throw new Error(`[storage] mode "${m}" requires a Postgres backend (not available in this build)`);
  }
  const parity = deps.parity || nullParity;
  const sampleRate = deps.sampleRate == null ? 0.05 : deps.sampleRate;
  const failMode = deps.failMode || 'log';
  const executorOptions = deps.executorOptions || {};
  const pgVisibility = deps.pgVisibility || 'direct';
  const shadowOptions = {
    recheckMs: deps.recheckMs,
    parityDetailMode: deps.parityDetailMode,
    compareSelf: deps.compareSelf,
    deferKey: deps.deferKey,
    divergenceLogRateLimitMs: deps.divergenceLogRateLimitMs,
    durableOps: deps.durableOps,
  };

  if (m === 'postgres') return deps.pg;
  if (m === 'shadow-pg') {
    return new ShadowBackend({ primary: sqlite, secondary: deps.pg, parity, sampleRate, failMode, executorOptions, ...shadowOptions });
  }
  if (FANOUT_MODES.has(m) && pgVisibility !== 'direct') {
    throw new Error(`[storage] mode "${m}" requires *_DB_PG_VISIBILITY=direct; "${pgVisibility}" is not implemented`);
  }
  if (m === 'fanout-sqlite-pg') {
    return new FanoutStorageBackend({
      sqlite,
      pg: deps.pg,
      parity,
      sampleRate,
      executorOptions,
      ledger: deps.ledger,
      ledgerRequired: deps.ledgerRequired,
      responseAuthority: 'sqlite',
      startMode: deps.fanoutStartMode,
      pgVisibility,
      awaitSecondary: deps.awaitCompare,
    });
  }
  if (m === 'fanout-pg-sqlite') {
    return new FanoutStorageBackend({
      sqlite,
      pg: deps.pg,
      parity,
      sampleRate,
      executorOptions,
      ledger: deps.ledger,
      ledgerRequired: deps.ledgerRequired,
      responseAuthority: 'pg',
      startMode: deps.fanoutStartMode,
      pgVisibility,
      awaitSecondary: deps.awaitCompare,
    });
  }
  // shadow-sqlite: Postgres primary, SQLite the mirror/fallback.
  return new ShadowBackend({ primary: deps.pg, secondary: sqlite, parity, sampleRate, failMode, executorOptions, ...shadowOptions });
}

/*
 * buildOverrides(backend, { ops, allow }) — produce the per-op override map the
 * db-async / brain-async seam's configure({ overrides }) expects. Only ops on
 * the allowlist are routed through the backend; everything else stays pure
 * passthrough to the underlying module.
 *
 *   ops   : op names this backend knows how to run (e.g. the migrated slice)
 *   allow : '*' (all of `ops`) or an array of names to permit (incremental rollout)
 *
 * In `sqlite` mode the backend is SqliteBackend, so a routed op is identical to
 * calling the module function directly — this is the zero-behavior-change path
 * we exercise end-to-end as the Chunk 1 proof.
 */
function buildOverrides(backend, { ops = [], allow = '*', passthrough = false } = {}) {
  if (passthrough) return {};
  const overrides = {};
  const allowAll = allow === '*' || (Array.isArray(allow) && allow.includes('*'));
  const allowSet = Array.isArray(allow) ? new Set(allow) : null;
  for (const name of ops) {
    if (allowAll || (allowSet && allowSet.has(name))) {
      overrides[name] = (...args) => backend.run(opContext(name), ...args);
    }
  }
  return overrides;
}

// Parse a comma-separated allowlist flag ("a,b,c" | "*" | "" ) into '*' | string[].
function parseAllow(flag) {
  if (flag == null || flag === '' || flag === '*') return '*';
  return String(flag).split(',').map((s) => s.trim()).filter(Boolean);
}

/*
 * readStorageEnv(prefix) — read the storage flags for a project from the
 * environment, following the existing inline `process.env.<PREFIX>_*` convention
 * (CTM_*, MEMDA_*). Returns a normalized config used by the boot wiring.
 *   <PREFIX>_DB_BACKEND       sqlite | shadow-pg | shadow-sqlite | postgres   (default sqlite)
 *                             | fanout-sqlite-pg | fanout-pg-sqlite
 *   <PREFIX>_DB_PG_URL        Postgres connection string                      (default null)
 *   <PREFIX>_DB_SHADOW_SAMPLE read-compare sample rate                        (default 0.05)
 *   <PREFIX>_DB_SHADOW_OPS    op allowlist, comma-separated or '*'            (default '*')
 *   <PREFIX>_DB_SHADOW_FAIL   log | alert                                     (default log)
 *   <PREFIX>_DB_SHADOW_CONCURRENCY max async mirror tasks                     (default 16)
 *   <PREFIX>_DB_SHADOW_MAX_PENDING max queued/running mirror tasks            (default 5000)
 *   <PREFIX>_DB_SHADOW_TIMEOUT_MS per-task timeout in milliseconds            (default 30000)
 *   <PREFIX>_DB_FANOUT_START  after-authority | parallel                      (default after-authority)
 *   <PREFIX>_DB_PG_VISIBILITY direct | staged                                 (default direct; staged is not implemented)
 *   <PREFIX>_DB_FANOUT_LEDGER_REQUIRED fail the operation if ledger fails      (default false)
 *   <PREFIX>_DB_PG_POOL_MAX   node-postgres pool max clients                  (default 3 * shadowConcurrency + 2)
 *   <PREFIX>_DB_PG_STATEMENT_TIMEOUT_MS server-side statement timeout         (default 15000)
 *   <PREFIX>_DB_PG_TELEMETRY_POOL_MAX separate parity/outbox pool max clients  (default 4)
 */
function readStorageEnv(prefix, env = process.env) {
  const p = (k) => env[`${prefix}_${k}`];
  const sampleRaw = p('DB_SHADOW_SAMPLE');
  const sample = sampleRaw == null || sampleRaw === '' ? 0.05 : Number(sampleRaw);
  const intOrNull = (value) => {
    if (value == null || value === '') return null;
    const n = Math.trunc(Number(value));
    return Number.isFinite(n) ? n : null;
  };
  const boundedInt = (value, fallback, min, max) => {
    const n = intOrNull(value);
    if (n == null) return fallback;
    return Math.max(min, Math.min(n, max));
  };
  const backend = p('DB_BACKEND') || 'sqlite';
  const primaryShaped = !env.DEV_CTM_PORT && (
    env.CTM_MANAGED_BY_LAUNCHD === '1'
    || env.MEMDA_MANAGED_BY_LAUNCHD === '1'
    || env.CTM_PROCESS_ROLE === 'ctm-server'
  );
  if (backend === 'shadow-pg' && primaryShaped && env.CTM_ALLOW_PG_SHADOW_ON_PRIMARY !== '1') {
    const error = new Error(
      '[storage] shadow-pg is refused in a primary-shaped environment; '
      + 'set CTM_ALLOW_PG_SHADOW_ON_PRIMARY=1 only for an intentional deployment',
    );
    error.code = 'CTM_PG_SHADOW_PRIMARY_REFUSED';
    throw error;
  }
  const allow = parseAllow(p('DB_SHADOW_OPS'));
  const fanoutStartMode = p('DB_FANOUT_START') === 'parallel' ? 'parallel' : 'after-authority';
  const pgVisibility = p('DB_PG_VISIBILITY') === 'staged' ? 'staged' : 'direct';
  const ledgerRequired = /^(1|true|yes|on)$/i.test(String(p('DB_FANOUT_LEDGER_REQUIRED') || ''));
  const boolFlag = (value) => /^(1|true|yes|on)$/i.test(String(value || ''));
  const defaultOnFlag = (value) => String(value == null || value === '' ? '1' : value) !== '0';
  const shadowConcurrency = boundedInt(p('DB_SHADOW_CONCURRENCY'), 16, 1, 1024);
  const defaultStatementTimeoutMs = boundedInt(p('DB_PG_STATEMENT_TIMEOUT_MS'), 15000, 0, 24 * 60 * 60 * 1000);
  const defaultQueryTimeoutMs = Math.min(
    24 * 60 * 60 * 1000,
    defaultStatementTimeoutMs > 0 ? defaultStatementTimeoutMs + 2000 : 0,
  );
  const appStem = prefix === 'MEMDA' ? 'memda' : String(prefix || 'storage').toLowerCase();
  const poolOptions = (stem, defaults = {}) => ({
    max: boundedInt(p(`${stem}_POOL_MAX`), defaults.max == null ? null : defaults.max, 1, 1024),
    connectionTimeoutMillis: boundedInt(p(`${stem}_CONNECTION_TIMEOUT_MS`), defaults.connectionTimeoutMillis == null ? 5000 : defaults.connectionTimeoutMillis, 0, 24 * 60 * 60 * 1000),
    idleTimeoutMillis: boundedInt(p(`${stem}_IDLE_TIMEOUT_MS`), defaults.idleTimeoutMillis == null ? null : defaults.idleTimeoutMillis, 0, 24 * 60 * 60 * 1000),
    maxUses: boundedInt(p(`${stem}_MAX_USES`), defaults.maxUses == null ? null : defaults.maxUses, 1, 1000000),
    maxLifetimeSeconds: boundedInt(p(`${stem}_MAX_LIFETIME_SECONDS`), defaults.maxLifetimeSeconds == null ? null : defaults.maxLifetimeSeconds, 1, 24 * 60 * 60),
    statementTimeoutMillis: boundedInt(p(`${stem}_STATEMENT_TIMEOUT_MS`), defaults.statementTimeoutMillis == null ? defaultStatementTimeoutMs : defaults.statementTimeoutMillis, 0, 24 * 60 * 60 * 1000),
    queryTimeoutMillis: boundedInt(p(`${stem}_QUERY_TIMEOUT_MS`), defaults.queryTimeoutMillis == null ? defaultQueryTimeoutMs : defaults.queryTimeoutMillis, 0, 24 * 60 * 60 * 1000),
    applicationName: p(`${stem}_APPLICATION_NAME`) || defaults.applicationName || null,
  });

  // Wildcard-activation guard. `*` means "shadow every implemented op", which is
  // the widest possible live write load on the primary. The landmine: the plist
  // can carry `*` while the running process still has a narrow allowlist, so ANY
  // restart — including one triggered by a sibling worktree session — would
  // silently arm full shadow at an unchosen moment. So a wildcard is honored in
  // a shadow/postgres mode ONLY when it is explicitly confirmed, decoupling
  // "restart" from "widen shadow scope". An explicit named allowlist is never
  // gated; sqlite mode is a no-op and never gated.
  const wildcardRequested = allow === '*';
  const wildcardConfirmed = boolFlag(p('DB_SHADOW_ALLOW_WILDCARD'));
  const wildcardBlocked = backend !== 'sqlite' && wildcardRequested && !wildcardConfirmed;
  const durableFlag = p('DB_SHADOW_DURABLE_OPS');
  const durableOps = parseAllow(durableFlag == null || durableFlag === ''
    ? [...FORWARDED_ID_OPS].sort().join(',')
    : durableFlag);
  const parityDetailRaw = String(p('DB_PARITY_DETAIL') || '').trim().toLowerCase();

  return {
    backend,
    pgUrl: p('DB_PG_URL') || null,
    sampleRate: Number.isFinite(sample) ? sample : 0.05,
    allow: wildcardBlocked ? [] : allow,
    wildcardRequested,
    wildcardBlocked,
    failMode: p('DB_SHADOW_FAIL') || 'log',
    fanoutStartMode,
    pgVisibility,
    ledgerRequired,
    fastpathSqlite: defaultOnFlag(p('DB_SHADOW_FASTPATH_SQLITE')),
    deferKey: defaultOnFlag(p('DB_SHADOW_DEFER_KEY')),
    pipeline: defaultOnFlag(p('DB_SHADOW_PIPELINE')),
    nativePipeline: defaultOnFlag(p('DB_SHADOW_NATIVE_PIPELINE')),
    nativePipelineSize: boundedInt(p('DB_SHADOW_NATIVE_PIPELINE_SIZE'), 2, 1, 16),
    nativePipelineTimeoutMs: boundedInt(p('DB_SHADOW_NATIVE_PIPELINE_TIMEOUT_MS'), defaultQueryTimeoutMs, 100, 120000),
    readCacheMs: boundedInt(p('DB_SHADOW_READ_CACHE_MS'), 0, 0, 60 * 1000),
    preparedStatements: boolFlag(p('DB_PG_PREPARED_TOP5')),
    recheckMs: boundedInt(p('DB_SHADOW_RECHECK_MS'), 500, 0, 60 * 1000),
    parityDetailMode: parityDetailRaw === 'values' ? 'values' : 'hash',
    compareSelf: boolFlag(p('DB_SHADOW_COMPARE_SELF')),
    divergenceLogRateLimitMs: boundedInt(p('DB_SHADOW_DIVERGENCE_LOG_RATE_LIMIT_MS'), 60 * 1000, 0, 24 * 60 * 60 * 1000),
    durableOps,
    pgPoolOptions: poolOptions('DB_PG', { max: Math.min(1024, (shadowConcurrency * 3) + 2), applicationName: `${appStem}-shadow` }),
    pgTelemetryPoolOptions: poolOptions('DB_PG_TELEMETRY', { max: 4, applicationName: `${appStem}-shadow-telemetry` }),
    executorOptions: {
      maxConcurrent: intOrNull(p('DB_SHADOW_CONCURRENCY')),
      maxPending: intOrNull(p('DB_SHADOW_MAX_PENDING')),
      timeoutMs: intOrNull(p('DB_SHADOW_TIMEOUT_MS')),
    },
  };
}

/*
 * A loud, single-line summary of the resolved storage boot, so the active shadow
 * scope is always visible in the log instead of being inferred. `allowedCount`
 * is how many ops are actually routed through the backend (post-guard).
 */
function describeStorageBoot(prefix, env, { opsCount, allowedCount } = {}) {
  const scope = env.allow === '*' ? 'ALL' : `${allowedCount == null ? (Array.isArray(env.allow) ? env.allow.length : '?') : allowedCount}/${opsCount == null ? '?' : opsCount}`;
  let msg = `[storage] ${prefix} backend=${env.backend} shadow-scope=${scope} ops`;
  if (env.backend !== 'sqlite' && env.pgPoolOptions) {
    const pool = env.pgPoolOptions;
    msg += ` pg-pool=max:${pool.max == null ? 'default' : pool.max},connect:${pool.connectionTimeoutMillis == null ? 'default' : pool.connectionTimeoutMillis}ms,statement:${pool.statementTimeoutMillis == null ? 'default' : pool.statementTimeoutMillis}ms,query:${pool.queryTimeoutMillis == null ? 'default' : pool.queryTimeoutMillis}ms,app:${pool.applicationName || 'default'}`;
  }
  if (env.wildcardBlocked) {
    msg += ` — WILDCARD BLOCKED: '*' requested but not confirmed; shadowing 0 ops. Set ${prefix}_DB_SHADOW_ALLOW_WILDCARD=1 to enable full shadow.`;
  }
  return msg;
}

module.exports = { buildBackend, buildOverrides, parseAllow, readStorageEnv, describeStorageBoot, MODES };
