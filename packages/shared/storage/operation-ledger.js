'use strict';

const crypto = require('crypto');

function nowIso() {
  return new Date().toISOString();
}

function newOperationId() {
  return `op_${Date.now().toString(36)}_${crypto.randomBytes(8).toString('hex')}`;
}

function hashArgs(args) {
  try {
    return crypto.createHash('sha1').update(JSON.stringify(args == null ? [] : args)).digest('hex').slice(0, 16);
  } catch {
    return null;
  }
}

function errorText(error) {
  if (!error) return null;
  return String(error && error.message ? error.message : error).slice(0, 4000);
}

function normalizeEngine(engine) {
  if (engine === 'postgres') return 'pg';
  return engine === 'pg' ? 'pg' : 'sqlite';
}

function classifyOutcome(row) {
  const sqlite = row && row.sqlite && row.sqlite.status;
  const pg = row && row.pg && row.pg.status;
  const kind = row && row.kind;
  const compared = row && row.compare && row.compare.status;

  if (kind === 'read') {
    if (sqlite === 'ok' && pg === 'ok') {
      if (compared === 'mismatch') return 'read_divergence';
      if (compared === 'match') return 'read_match';
      return 'read_both_ok';
    }
    if (sqlite === 'ok' || pg === 'ok') return 'read_authority_only';
    if (sqlite === 'error' && pg === 'error') return 'read_both_failed';
    if ((sqlite === 'error' && pg === 'skipped') || (pg === 'error' && sqlite === 'skipped')) return 'read_authority_failed_secondary_skipped';
    return 'pending';
  }

  if (sqlite === 'ok' && pg === 'ok') return 'both_committed';
  if (sqlite === 'ok' && pg === 'error') return 'sqlite_only';
  if (sqlite === 'error' && pg === 'ok') return 'pg_orphan';
  if (sqlite === 'error' && pg === 'error') return 'both_failed';
  if (sqlite === 'error' && pg === 'skipped') return 'authority_failed_secondary_skipped';
  if (sqlite === 'ok' && pg === 'skipped') return 'sqlite_only';
  return 'pending';
}

function makeLedgerRecord(input = {}) {
  const ctx = input.ctx || {};
  const args = input.args == null ? [] : input.args;
  return {
    id: input.id || newOperationId(),
    schema: input.schema || null,
    op: ctx.name || input.op || 'unknown',
    kind: ctx.kind || input.kind || 'write',
    equality: ctx.equality || input.equality || null,
    aggregateKey: input.aggregateKey || null,
    argsHash: input.argsHash || hashArgs(args),
    transaction: input.transaction === true,
    authority: normalizeEngine(input.authority || 'sqlite'),
    startMode: input.startMode || 'after-authority',
    visibility: input.visibility || 'direct',
    sqlite: { status: 'pending', startedAt: null, finishedAt: null, ms: null, error: null },
    pg: { status: 'pending', startedAt: null, finishedAt: null, ms: null, error: null },
    compare: { status: 'pending', ms: null, error: null, detail: null },
    outcome: 'pending',
    detail: input.detail || {},
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };
}

class OperationLedger {
  constructor({ max = 10000 } = {}) {
    this._max = Math.max(1, Number(max) || 10000);
    this._records = new Map();
    this._order = [];
  }

  async begin(input = {}) {
    const rec = makeLedgerRecord(input);
    this._records.set(rec.id, rec);
    this._order.push(rec.id);
    while (this._order.length > this._max) {
      const old = this._order.shift();
      this._records.delete(old);
    }
    return rec;
  }

  async markEngine(id, engine, patch = {}) {
    const rec = this._records.get(id);
    if (!rec) return null;
    const key = normalizeEngine(engine);
    const cur = rec[key] || {};
    rec[key] = {
      ...cur,
      ...patch,
      error: patch.error ? errorText(patch.error) : (patch.error === null ? null : cur.error || null),
    };
    rec.outcome = classifyOutcome(rec);
    rec.updatedAt = nowIso();
    return rec;
  }

  async markCompare(id, patch = {}) {
    const rec = this._records.get(id);
    if (!rec) return null;
    rec.compare = {
      ...(rec.compare || {}),
      ...patch,
      error: patch.error ? errorText(patch.error) : (patch.error === null ? null : (rec.compare && rec.compare.error) || null),
    };
    rec.outcome = classifyOutcome(rec);
    rec.updatedAt = nowIso();
    return rec;
  }

  async complete(id, detail = {}) {
    const rec = this._records.get(id);
    if (!rec) return null;
    rec.detail = { ...(rec.detail || {}), ...(detail || {}) };
    rec.outcome = classifyOutcome(rec);
    rec.updatedAt = nowIso();
    return rec;
  }

  get(id) {
    return this._records.get(id) || null;
  }

  recent(n = 50) {
    return this._order.slice(-Math.max(0, Number(n) || 0)).map((id) => this._records.get(id)).filter(Boolean);
  }
}

class PgOperationLedger {
  constructor(pool, { schema = null } = {}) {
    if (!pool) throw new Error('PgOperationLedger requires a pg pool');
    this._pool = pool;
    this._schema = schema;
    this._schemaPromise = null;
  }

  async _ensureSchema() {
    if (!this._schemaPromise) {
      this._schemaPromise = this._pool.query(`
        CREATE SCHEMA IF NOT EXISTS storage;
        CREATE TABLE IF NOT EXISTS storage.dual_ops (
          id TEXT PRIMARY KEY,
          schema_name TEXT,
          op TEXT NOT NULL,
          kind TEXT,
          equality TEXT,
          aggregate_key TEXT,
          args_hash TEXT,
          is_transaction BOOLEAN NOT NULL DEFAULT false,
          authority TEXT NOT NULL,
          start_mode TEXT NOT NULL,
          visibility TEXT NOT NULL,
          sqlite_status TEXT,
          sqlite_started_at TIMESTAMPTZ,
          sqlite_finished_at TIMESTAMPTZ,
          sqlite_ms DOUBLE PRECISION,
          sqlite_error TEXT,
          pg_status TEXT,
          pg_started_at TIMESTAMPTZ,
          pg_finished_at TIMESTAMPTZ,
          pg_ms DOUBLE PRECISION,
          pg_error TEXT,
          compare_status TEXT,
          compare_ms DOUBLE PRECISION,
          compare_error TEXT,
          compare_detail JSONB,
          outcome TEXT NOT NULL DEFAULT 'pending',
          detail JSONB NOT NULL DEFAULT '{}'::jsonb,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE INDEX IF NOT EXISTS dual_ops_outcome_idx ON storage.dual_ops (outcome, updated_at);
        CREATE INDEX IF NOT EXISTS dual_ops_aggregate_idx ON storage.dual_ops (aggregate_key, updated_at);
        CREATE INDEX IF NOT EXISTS dual_ops_op_idx ON storage.dual_ops (op, updated_at);
      `).catch((e) => {
        this._schemaPromise = null;
        throw e;
      });
    }
    return this._schemaPromise;
  }

  async begin(input = {}) {
    await this._ensureSchema();
    const rec = makeLedgerRecord({ schema: this._schema, ...input });
    await this._pool.query(
      `INSERT INTO storage.dual_ops (
         id, schema_name, op, kind, equality, aggregate_key, args_hash, is_transaction,
         authority, start_mode, visibility, sqlite_status, pg_status, compare_status,
         outcome, detail, created_at, updated_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'pending', 'pending', 'pending', 'pending', $12::jsonb, now(), now())
       ON CONFLICT (id) DO NOTHING`,
      [
        rec.id,
        rec.schema,
        rec.op,
        rec.kind,
        rec.equality,
        rec.aggregateKey,
        rec.argsHash,
        rec.transaction,
        rec.authority,
        rec.startMode,
        rec.visibility,
        JSON.stringify(rec.detail || {}),
      ],
    );
    return rec;
  }

  async _statuses(id) {
    const { rows } = await this._pool.query(
      `SELECT kind, sqlite_status, pg_status, compare_status
         FROM storage.dual_ops
        WHERE id = $1`,
      [id],
    );
    const row = rows[0] || {};
    return classifyOutcome({
      kind: row.kind,
      sqlite: { status: row.sqlite_status },
      pg: { status: row.pg_status },
      compare: { status: row.compare_status },
    });
  }

  async markEngine(id, engine, patch = {}) {
    await this._ensureSchema();
    const key = normalizeEngine(engine);
    const prefix = key === 'pg' ? 'pg' : 'sqlite';
    const status = patch.status || 'pending';
    const startedAt = patch.startedAt || null;
    const finishedAt = patch.finishedAt || null;
    const ms = patch.ms == null ? null : Number(patch.ms);
    const error = patch.error ? errorText(patch.error) : null;
    await this._pool.query(
      `UPDATE storage.dual_ops
          SET ${prefix}_status = $2,
              ${prefix}_started_at = COALESCE($3::timestamptz, ${prefix}_started_at),
              ${prefix}_finished_at = COALESCE($4::timestamptz, ${prefix}_finished_at),
              ${prefix}_ms = COALESCE($5::double precision, ${prefix}_ms),
              ${prefix}_error = $6,
              updated_at = now()
        WHERE id = $1`,
      [id, status, startedAt, finishedAt, Number.isFinite(ms) ? ms : null, error],
    );
    const outcome = await this._statuses(id);
    await this._pool.query(
      `UPDATE storage.dual_ops SET outcome = $2, updated_at = now() WHERE id = $1`,
      [id, outcome],
    );
    return { id, engine: key, status, outcome };
  }

  async markCompare(id, patch = {}) {
    await this._ensureSchema();
    const status = patch.status || 'pending';
    const ms = patch.ms == null ? null : Number(patch.ms);
    const error = patch.error ? errorText(patch.error) : null;
    await this._pool.query(
      `UPDATE storage.dual_ops
          SET compare_status = $2,
              compare_ms = COALESCE($3::double precision, compare_ms),
              compare_error = $4,
              compare_detail = COALESCE(compare_detail, '{}'::jsonb) || $5::jsonb,
              updated_at = now()
        WHERE id = $1`,
      [id, status, Number.isFinite(ms) ? ms : null, error, JSON.stringify(patch.detail || {})],
    );
    const outcome = await this._statuses(id);
    await this._pool.query(
      `UPDATE storage.dual_ops SET outcome = $2, updated_at = now() WHERE id = $1`,
      [id, outcome],
    );
    return { id, status, outcome };
  }

  async complete(id, detail = {}) {
    await this._ensureSchema();
    const outcome = await this._statuses(id);
    const { rows } = await this._pool.query(
      `UPDATE storage.dual_ops
          SET outcome = $2,
              detail = COALESCE(detail, '{}'::jsonb) || $3::jsonb,
              updated_at = now()
        WHERE id = $1
        RETURNING id, outcome`,
      [id, outcome, JSON.stringify(detail || {})],
    );
    return rows[0] || null;
  }
}

module.exports = {
  OperationLedger,
  PgOperationLedger,
  classifyOutcome,
  makeLedgerRecord,
  newOperationId,
};
