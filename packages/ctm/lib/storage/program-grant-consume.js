'use strict';

// the ONE guarded grant-consume transaction, lifted out of lib/storage/program-store.js
// whole (tools/file-size-lint.js file-size AND function-size views: that file is at its 1500-line cap and
// `createProgramStore` at its own-line budget). Behaviour and every return value are UNCHANGED.
//
// LIFTED, NOT REWRITTEN. `consumeGrantRow(db, args, helpers)` receives the very helpers the op used to
// capture — the store's required-argument helper, its JSON-column writer and its ISO timestamp helper —
// so no helper is duplicated here and this leaf requires NOTHING at module load (it cannot cycle back
// into program-store.js). program-store.js's `programGrantConsume` is a one-line delegation.
//
// THE GUARD. Read and write sit in ONE transaction, and the UPDATE is guarded by `state = 'active'`, so
// two racing consumes can never both succeed: the loser sees changes 0. max_uses > 1 keeps the grant
// active until the last use; the final use flips it to 'consumed'.
//
// ARMS . A RENEWABLE standing row is passed `renewUsesHeadroom` (int ≥ 1)
// and/or `renewExpiresAt` (ISO). The row then keeps its state, its `max_uses` becomes
// (max_uses, consumed_uses + 1 + headroom) — so the next use is never the last — and its
// `expires_at` slides to MAX(expires_at, the passed time). BOTH args absent leaves the statement and the
// return value exactly as before. SQLite evaluates every SET expression against the OLD row, so
// `consumed_uses + 1` is the new count in each CASE; `expires_at` is a fixed-width UTC ISO string
// (toIso), so MAX() over TEXT orders by time.

/**
 * Consume one use of a grant, in one guarded transaction.
 * @param {object} db a better-sqlite3 handle the caller owns (the store's `handle()`)
 * @param {object} args the op arguments (`id`, optional `result`/`resultJson`, `updatedAt`, and the
 *   renewal pair `renewUsesHeadroom`/`renewExpiresAt`)
 * @param {object} helpers the store's own closures: `{ requireString, jsonColumn, toIso }`
 * @returns {{ok:boolean, changes:number, found:boolean, consumedUses:number, expiresAt?:string}}
 */
function consumeGrantRow(db, args = {}, helpers = {}) {
  const { requireString, jsonColumn, toIso } = helpers;
  const id = requireString(args.id, 'id');
  const resultJson = jsonColumn(args.resultJson === undefined ? args.result : args.resultJson);
  const updatedAt = toIso(args.updatedAt);
  // `undefined`/`null`/blank ⇒ absent ⇒ today's behaviour; a headroom below 1 is not a renewal.
  const renewUsesHeadroom = Number.isInteger(args.renewUsesHeadroom) && args.renewUsesHeadroom >= 1 ? args.renewUsesHeadroom : null;
  const renewExpiresAt = args.renewExpiresAt === undefined || args.renewExpiresAt === null || args.renewExpiresAt === ''
    ? null : String(args.renewExpiresAt);
  const renewing = renewUsesHeadroom !== null || renewExpiresAt !== null;
  const txn = db.transaction(() => {
    const row = db.prepare('SELECT consumed_uses, max_uses FROM program_grants WHERE id = ?').get(id);
    if (!row) return { ok: false, changes: 0, consumedUses: 0, found: false };
    const maxUses = Math.max(Number(row.max_uses) || 1, 1);
    const next = Number(row.consumed_uses || 0) + 1;
    if (!renewing) {
      const changes = db.prepare(`UPDATE program_grants SET
            consumed_uses = consumed_uses + 1,
            state = CASE WHEN consumed_uses + 1 >= max_uses THEN 'consumed' ELSE state END,
            result_json = COALESCE(?, result_json),
            updated_at = ?
          WHERE id = ? AND state = 'active'`).run(resultJson, updatedAt, id).changes || 0;
      return {
        ok: changes > 0, changes, found: true,
        consumedUses: changes > 0 ? Math.min(next, maxUses) : Number(row.consumed_uses || 0),
      };
    }
    const changes = db.prepare(`UPDATE program_grants SET
          consumed_uses = consumed_uses + 1,
          max_uses = CASE WHEN @headroom IS NULL THEN max_uses ELSE MAX(max_uses, consumed_uses + 1 + @headroom) END,
          expires_at = CASE WHEN @expires IS NULL THEN expires_at ELSE MAX(expires_at, @expires) END,
          state = CASE WHEN @headroom IS NOT NULL THEN state
                       WHEN consumed_uses + 1 >= max_uses THEN 'consumed' ELSE state END,
          result_json = COALESCE(@resultJson, result_json),
          updated_at = @updatedAt
        WHERE id = @id AND state = 'active'`).run({
      headroom: renewUsesHeadroom,
      expires: renewExpiresAt,
      resultJson,
      updatedAt,
      id,
    }).changes || 0;
    const after = changes > 0 ? db.prepare('SELECT consumed_uses, max_uses, expires_at FROM program_grants WHERE id = ?').get(id) : null;
    return {
      ok: changes > 0, changes, found: true,
      // The NEW count, with no Math.min clamp — a renewal never reports a capped-down number.
      consumedUses: changes > 0 ? Number(after.consumed_uses) : Number(row.consumed_uses || 0),
      // Only when an expiry was actually passed: a headroom-only renewal sets no expiry.
      ...(changes > 0 && renewExpiresAt !== null ? { expiresAt: String(after.expires_at) } : {}),
    };
  });
  return txn();
}

module.exports = { consumeGrantRow };
