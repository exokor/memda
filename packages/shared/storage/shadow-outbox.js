'use strict';

const { opContext } = require('./contract');
const { isCompactedOutboxArgs } = require('./parity');

function parseArgsJson(row) {
  const raw = row && (row.args_json != null ? row.args_json : row.argsJson);
  if (Array.isArray(raw)) return raw;
  if (raw == null) return [];
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return Array.isArray(raw) ? raw : [];
}

function rowId(row) {
  return row && row.id;
}

function rowOp(row) {
  return row && row.op;
}

function rowSource(row) {
  return row && row.source;
}

function rowAttempts(row) {
  return Math.max(0, Number((row && row.attempts) || 0) || 0);
}

function permanentReplayError(error) {
  if (!error) return null;
  const code = String(error.code || '').trim();
  const message = String(error.message || error || '');
  if (code === '42P01' || code === '42703') {
    return {
      permanent: true,
      kind: 'schema',
      code,
      relation: error.relation || null,
      column: error.column || null,
      message,
    };
  }
  if (/relation .* does not exist/i.test(message) || /column .* does not exist/i.test(message)) {
    return {
      permanent: true,
      kind: 'schema',
      code: code || null,
      relation: error.relation || null,
      column: error.column || null,
      message,
    };
  }
  return null;
}

function isTransactionRow(row) {
  if (!row) return false;
  if (row.op === 'transaction') return true;
  const detail = row.detail;
  if (detail && typeof detail === 'object') return detail.transaction === true;
  if (typeof detail === 'string') {
    try { return JSON.parse(detail).transaction === true; } catch { return false; }
  }
  return false;
}

async function replayRow(row, backend, opts = {}) {
  const args = parseArgsJson(row);
  if (isCompactedOutboxArgs(args)) {
    throw new Error('shadow outbox payload was compacted; replay unavailable');
  }
  if (typeof opts.runner === 'function') {
    return opts.runner(row, args);
  }
  if (!backend) throw new Error('shadow outbox replay requires a backend or runner');
  if (isTransactionRow(row)) {
    if (typeof backend.transaction !== 'function') throw new Error('shadow outbox replay backend does not support transactions');
    return backend.transaction(args[0] || []);
  }
  if (typeof backend.run !== 'function') throw new Error('shadow outbox replay backend does not support run()');
  const extra = {};
  if (row.kind) extra.kind = row.kind;
  if (row.equality) extra.equality = row.equality;
  const ctx = opContext(rowOp(row), extra);
  return backend.run(ctx, ...args);
}

async function claimRows(parity, opts) {
  if (typeof parity.claimOutbox === 'function') {
    return parity.claimOutbox(opts);
  }
  if (typeof parity.pendingOutbox === 'function') {
    return parity.pendingOutbox(opts);
  }
  return [];
}

async function replayOutbox({
  parity,
  backend = null,
  runner = null,
  staleCheck = null,
  source = null,
  op = null,
  ops = null,
  status = 'error',
  due = true,
  limit = 100,
  maxAttempts = 10,
  onPermanentError = null,
} = {}) {
  if (!parity) throw new Error('shadow outbox replay requires a parity logger');
  if (typeof parity.markOutbox !== 'function') throw new Error('shadow outbox replay requires markOutbox()');
  const rows = await claimRows(parity, { source, op, ops, status, limit, due });
  const report = { scanned: rows.length, replayed: 0, done: 0, error: 0, dead: 0, skipped: 0 };
  for (const row of rows) {
    const id = rowId(row);
    if (!id) {
      report.skipped += 1;
      continue;
    }
    if (source && rowSource(row) && rowSource(row) !== source) {
      report.skipped += 1;
      continue;
    }
    try {
      const args = parseArgsJson(row);
      if (isCompactedOutboxArgs(args)) {
        await parity.markOutbox(id, 'dead', {
          replay: true,
          compacted: true,
          reason: 'shadow outbox payload was compacted; replay unavailable',
        });
        report.skipped += 1;
        report.dead += 1;
        continue;
      }
      if (typeof staleCheck === 'function') {
        const verdict = await staleCheck(row, args);
        const stale = verdict === false || (verdict && (verdict.stale === true || verdict.ok === false));
        if (stale) {
          const nextStatus = verdict && ['error', 'dead'].includes(verdict.status) ? verdict.status : 'dead';
          await parity.markOutbox(id, nextStatus, {
            replay: true,
            stale: true,
            reason: verdict && verdict.reason ? String(verdict.reason).slice(0, 500) : 'outbox payload is stale',
          });
          report.skipped += 1;
          if (nextStatus === 'dead') report.dead += 1;
          else report.error += 1;
          continue;
        }
      }
      report.replayed += 1;
      await replayRow(row, backend, { runner });
      await parity.markOutbox(id, 'done', { replay: true });
      report.done += 1;
    } catch (e) {
      const permanent = permanentReplayError(e);
      const attempts = row.status === 'running' ? rowAttempts(row) : rowAttempts(row) + 1;
      const terminal = !!permanent || attempts >= Math.max(1, Number(maxAttempts) || 1);
      await parity.markOutbox(id, terminal ? 'dead' : 'error', {
        replay: true,
        error: e && e.message ? e.message : String(e),
        permanent: permanent ? true : undefined,
        code: permanent && permanent.code ? permanent.code : undefined,
        relation: permanent && permanent.relation ? permanent.relation : undefined,
        column: permanent && permanent.column ? permanent.column : undefined,
      });
      if (permanent && typeof onPermanentError === 'function') {
        try { await onPermanentError(row, e, permanent); } catch { /* warning hook is best-effort */ }
      }
      if (terminal) report.dead += 1;
      else report.error += 1;
    }
  }
  return report;
}

module.exports = {
  parseArgsJson,
  permanentReplayError,
  replayOutbox,
  replayRow,
};
