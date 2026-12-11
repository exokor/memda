'use strict';

// The one hold for every core.db row deletion or file swap. It stays false until
// the EM clears the release switch; the flip lands in its own one-line commit. Tests and
// the offline reclaim rehearsal pass { released: true } explicitly.
const CORE_DB_RETENTION_RELEASED = false;

// The population-configured sync_outbox DRAIN only. On a
// population-configured box the legacy outbox has no reader — its routes refuse with
// population_protocol_required and the peers/consumer env is unset —
// so the legacy outbox rows are dead weight. The journal (population_history_*)
// and the byte floor stay held behind CORE_DB_RETENTION_RELEASED.
const SYNC_OUTBOX_DRAIN_RELEASED = true;

function retentionReleased(options = {}) {
  return (options && options.released === true) || CORE_DB_RETENTION_RELEASED === true;
}

// The configured-box outbox drain is released independently of the journal/byte hold: an
// explicit { released: true } (tests), the owner constant above, or the global hold.
function outboxDrainReleased(options = {}) {
  return (options && options.released === true) || SYNC_OUTBOX_DRAIN_RELEASED === true || CORE_DB_RETENTION_RELEASED === true;
}

const NOT_RELEASED = Object.freeze({ ok: true, deleted: 0, skipped: 'retention_not_released' });

// The configured-box drain is CUT from pruneSyncOutbox and
// executed as its OWN db-owner mutation, one short call per batch. The single-call loop
// (drainSyncOutboxBatched) held the core writer for the WHOLE sweep — the journal measured one
// 194,656 ms run while every other core write
// timed out at 30 s. Two independent fixes: (1) batching now yields the writer between calls, and
// (2) the cutoff is found by BINARY SEARCH over `seq` instead of a `created_at < ?` scan — the
// `created_at` predicate has no index and `created_at` is stored AFTER `payload`
// (db/parts/06-current-hosted.js), so every visited row walked its ~1.3 MB overflow chain.
const DRAIN_BATCH_ROWS = 50;

/**
 * The largest `seq` whose row is OLDER than `cutoffText`, found without scanning the table.
 * `seq` is AUTOINCREMENT and `created_at` is the insert time, so `created_at` is non-decreasing in
 * `seq`: the old rows are a PREFIX of the seq order. Binary search over the seq VALUE range, probing
 * the first present row at or after the midpoint with a primary-key point read
 * (`SELECT seq, created_at FROM sync_outbox WHERE seq >= ? ORDER BY seq LIMIT 1`) — ~log2(maxSeq)
 * probes, each one row, instead of one pass over every row (and its overflow chain).
 *
 * `options.maxSeq` is the peer watermark cap, applied exactly as before: a returned cutoff never sits
 * above the slowest KNOWN consumer. Returns 0 when nothing is older than the cutoff (or the cap is
 * non-positive), which the caller reads as "no work".
 */
function syncOutboxDrainCutoffSeq(d, cutoffText, options = {}) {
  const maxSeq = Number(d.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM sync_outbox').get()?.seq || 0) || 0;
  if (maxSeq <= 0) return 0;
  const cap = options.maxSeq === undefined || options.maxSeq === null
    ? maxSeq
    : Math.min(maxSeq, Math.max(0, Math.trunc(Number(options.maxSeq) || 0)));
  if (cap <= 0) return 0;
  const probe = d.prepare('SELECT seq, created_at FROM sync_outbox WHERE seq >= ? ORDER BY seq LIMIT 1');
  const boundary = String(cutoffText === undefined || cutoffText === null ? '' : cutoffText);
  // Invariant: every present row with seq <= lo is OLD; every present row with seq >= hi is NEW.
  let lo = 0;
  let hi = maxSeq + 1;
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const row = probe.get(mid);
    if (!row || Number(row.seq) >= hi) { hi = mid; continue; }              // nothing present in [mid, hi)
    if (String(row.created_at || '') < boundary) lo = Number(row.seq);      // old ⇒ so is every earlier row
    else hi = Number(row.seq);                                             // new ⇒ so is every later row
  }
  return Math.min(lo, cap);
}

/**
 * ONE short transaction that deletes at most `batchRows` rows of the OLD prefix, by primary-key
 * `seq` RANGE — never a `created_at` predicate. `fromSeq` is the exclusive lower bound the previous
 * batch advanced to; `throughSeq` the inclusive cutoff the caller got from `syncOutboxDrainCutoffSeq`.
 * Returns `{ deleted, nextFromSeq, done }`: `done` is true on a short/empty batch OR when the batch's
 * last seq already reached `throughSeq`, i.e. the range is exhausted — so the caller never pays an extra
 * empty round-trip at an exact batch boundary. The caller invokes this once per batch, yielding the
 * writer between calls.
 */
function drainSyncOutboxBatch(d, options = {}) {
  const fromSeq = Math.max(0, Math.trunc(Number(options.fromSeq) || 0));
  if (!outboxDrainReleased(options) || options.populationConfigured !== true) {
    return { ...NOT_RELEASED, nextFromSeq: fromSeq, done: true };
  }
  const batchRows = Math.max(1, Math.trunc(Number(options.batchRows)) || DRAIN_BATCH_ROWS);
  const throughSeq = Math.max(0, Math.trunc(Number(options.throughSeq) || 0));
  if (throughSeq <= fromSeq) return { deleted: 0, nextFromSeq: throughSeq, done: true };
  let deleted = 0;
  let nextFromSeq = fromSeq;
  let done = true;
  const txn = d.transaction(() => {
    const rows = d.prepare('SELECT seq FROM sync_outbox WHERE seq > ? AND seq <= ? ORDER BY seq LIMIT ?')
      .all(fromSeq, throughSeq, batchRows);
    if (!rows.length) { nextFromSeq = throughSeq; done = true; return; }
    nextFromSeq = Number(rows[rows.length - 1].seq);
    deleted = d.prepare('DELETE FROM sync_outbox WHERE seq > ? AND seq <= ?').run(fromSeq, nextFromSeq).changes || 0;
    // A short batch is exhausted; so is a FULL batch whose last seq already reached the cutoff (else the
    // caller pays one extra empty owner round-trip at every exact batch boundary).
    done = rows.length < batchRows || nextFromSeq >= throughSeq;
  });
  txn();
  return { deleted, nextFromSeq, done };
}

module.exports = {
  CORE_DB_RETENTION_RELEASED,
  SYNC_OUTBOX_DRAIN_RELEASED,
  retentionReleased,
  outboxDrainReleased,
  DRAIN_BATCH_ROWS,
  syncOutboxDrainCutoffSeq,
  drainSyncOutboxBatch,
  NOT_RELEASED,
};
