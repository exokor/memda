'use strict';

// The OPTIONAL
// filter `claimEventsForTarget` may take, so a caller that wants only some of a target's pending rows
// leases only those and touches no other row at all — no lease, no `attempt_count` bump, no release.
// Two forms, both plain data (they cross the DB-owner mutation boundary):
//
//   kinds      a plain `kind` allow-list — `kind IN (?, …)`
//   rideClaim  the EXACT ride predicate lib/program/delivery-class.js#rideClaim() derives from the
//              producer registry: the ride kinds, each with the reason match its registry keys state
//              (`prefix` for `kind:prefix*`, literal `values` otherwise, read from the same field table
//              `reasonOf` uses) plus the landing-attention carve-out. It is the only exact form: four of
//              the five ride kinds mix verdicts inside one `kind` (`lane.stage:reply/*` rides,
//              `lane.stage:person/*` is a PUSH), so a `kind` list alone would still lease — and bump —
//              rows the ordinary drain owns. The RIDE carrier (lib/program/events.js#takeRideNotices)
//              passes this form.
//
// Rendered with bound parameters, never interpolated values, and only the payload FIELD NAMES reach the
// SQL text — through the identifier check below — so a caller cannot smuggle SQL through either form.
//
// LIFTED OUT of lib/storage/program-store.js unchanged (tools/file-size-lint.js file-size view: that file
// is at its 1500-line cap). The bodies below are byte-identical to the ones that lived there, and
// `createProgramEventClaimOps` receives the very helpers the claim used to capture — the store's
// error/argument/coercion helpers, the two event limits, the lease predicate, the row claim and the
// shared row mapper — and returns `claimEventsForTarget`, which program-store.js's OPS table exposes as
// `programEventClaimForTarget` exactly as before.
const CLAIM_FIELD_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Build the per-target claim over the program store's closure helpers.
 * @param {object} ctx
 * @param {function} ctx.storeError the `ProgramStoreError` factory
 * @param {function} ctx.requireString the required-argument helper
 * @param {function} ctx.toInt integer coercion
 * @param {number} ctx.EVENT_MAX_LEASE_MS the lease ceiling
 * @param {number} ctx.EVENT_CLAIM_LIMIT the per-claim row default
 * @param {string} ctx.EVENT_LEASE_FREE the shared "free or expired" lease predicate
 * @param {function} ctx.claimEventIds the SELECT-then-guarded-UPDATE row claim
 * @param {function} ctx.toEventRow the row mapper both claim ops share
 */
function createProgramEventClaimOps(ctx) {
  const {
    storeError, requireString, toInt, EVENT_MAX_LEASE_MS, EVENT_CLAIM_LIMIT, EVENT_LEASE_FREE,
    claimEventIds, toEventRow,
  } = ctx;

  /** `json_extract(payload_json, '$.field')`, guarded by `json_valid` so one malformed row cannot throw. */
  function claimJsonField(field) {
    const name = String(field === undefined || field === null ? '' : field);
    if (!CLAIM_FIELD_RE.test(name)) {
      throw storeError('invalid_args', `unknown payload field in a claim filter: ${name}`, { field: 'rideClaim' });
    }
    return `json_extract(payload_json, '$.${name}')`;
  }

  /**
   * The reason expression of one ride entry — the SQL twin of delivery-class.js#reasonOf: the first
   * non-empty field wins, and a row whose payload is not JSON has no reason at all ('' — never a match).
   * Kept in text form: a non-string reason renders as its JSON text, which can never equal a registry key,
   * exactly as `String(value)` never can.
   */
  function claimReasonExpr(fields) {
    const reads = fields.map((field) => `NULLIF(${claimJsonField(field)}, '')`);
    return `CASE WHEN json_valid(payload_json) THEN COALESCE(${reads.join(', ')}, '') ELSE '' END`;
  }

  /** One `('kind = ? AND <reason matches>')` clause per ride entry: a prefix or a literal value list. */
  function claimReasonClause(entry, params) {
    // A ride KIND with no reason field (or no reason value) cannot be rendered exactly, and a predicate
    // that quietly dropped it would strand those rows — refuse rather than guess.
    if (!Array.isArray(entry.fields) || !entry.fields.length || !(entry.prefix || (entry.values || []).length)) {
      throw storeError('invalid_args', `rideClaim entry names no reason: ${String(entry.kind)}`, { field: 'rideClaim' });
    }
    const expr = claimReasonExpr(entry.fields);
    if (entry.prefix) {
      // `substr` rather than LIKE: LIKE is case-insensitive for ASCII, which would take `Reply/ok` as a
      // ride where verdictFor does not.
      params.push(entry.kind, entry.prefix);
      return `(kind = ? AND substr(${expr}, 1, ${Number(entry.prefix.length)}) = ?)`;
    }
    if (!entry.values.length) return null;
    params.push(entry.kind, ...entry.values);
    return `(kind = ? AND ${expr} IN (${entry.values.map(() => '?').join(', ')}))`;
  }

  /** The ` AND …` fragment (and its parameters) for `args.kinds` / `args.rideClaim`; empty when neither. */
  function claimFilterSql(args) {
    const clauses = [];
    const params = [];
    if (args.kinds !== undefined) {
      const kinds = Array.isArray(args.kinds) ? args.kinds : null;
      if (!kinds || !kinds.length || kinds.some((kind) => typeof kind !== 'string' || kind === '')) {
        throw storeError('invalid_args', 'kinds must be a non-empty array of non-empty strings', { field: 'kinds' });
      }
      clauses.push(`kind IN (${kinds.map(() => '?').join(', ')})`);
      params.push(...kinds);
    }
    if (args.rideClaim !== undefined) {
      const claim = args.rideClaim && typeof args.rideClaim === 'object' ? args.rideClaim : null;
      const always = claim && Array.isArray(claim.always) ? claim.always : null;
      const reasons = claim && Array.isArray(claim.reasons) ? claim.reasons : null;
      if (!always || !reasons) {
        throw storeError('invalid_args', 'rideClaim must be the object lib/program/delivery-class.js#rideClaim() returns', { field: 'rideClaim' });
      }
      // A ride row is ANY of these — the registry's own disjunction — so the entries OR together inside
      // one group; a caller that passes several of them separately must still see the union.
      const rides = [];
      for (const entry of reasons) {
        const clause = claimReasonClause(entry || {}, params);
        if (clause) rides.push(clause);
      }
      if (always.length) {
        params.push(...always);
        rides.push(`kind IN (${always.map(() => '?').join(', ')})`);
      }
      if (!rides.length) {
        // An empty predicate must never mean "everything": a caller asking for the ride class and getting
        // the whole target queue is the very defect this filter exists to close.
        throw storeError('invalid_args', 'rideClaim names no ride rows', { field: 'rideClaim' });
      }
      clauses.push(`(${rides.join(' OR ')})`);
      for (const carve of Array.isArray(claim.exclude) ? claim.exclude : []) {
        params.push(String(carve.kind), String(carve.value));
        // COALESCE, not a bare `=`: a row with no such field reads NULL, and `NULL = 'landing'` is NULL —
        // a WHERE that keeps nothing, which would silently drop every ride row the carve-out does not name.
        clauses.push(`NOT (kind = ? AND COALESCE(CASE WHEN json_valid(payload_json) THEN ${claimJsonField(carve.field)} END, '') = ?)`);
      }
    }
    if (!clauses.length) return { sql: '', params: [] };
    return { sql: ` AND ${clauses.join(' AND ')}`, params };
  }

  // Claim EVERY pending row for ONE
  // target whose lease is free or expired, IGNORING next_retry_at_ms. The starvation came from the
  // per-row backoff above: an older row could sit behind a newer one for hours because only the newer
  // one's timer had expired in the tick the target was idle. Backoff still decides WHEN a target is
  // tried (drainOnce); it no longer decides which of the target's rows go together.
  //
  // `args.kinds` / `args.rideClaim` are OPTIONAL and a caller that passes neither gets exactly the
  // earlier claim above (every pending row for the target) — the filter only ever narrows it.
  function claimEventsForTarget(db, args = {}) {
    const target = requireString(args.targetCtmSessionId, 'targetCtmSessionId');
    const owner = requireString(args.leaseOwner, 'leaseOwner');
    const now = toInt(args.nowMs, Date.now());
    const leaseMs = Math.min(Math.max(toInt(args.leaseMs, 60_000), 1), EVENT_MAX_LEASE_MS);
    const limit = Math.max(toInt(args.limit, EVENT_CLAIM_LIMIT), 1);
    const filter = claimFilterSql(args);
    const ids = claimEventIds(db, {
      selectSql: `SELECT id FROM program_events
          WHERE state = 'pending' AND kind <> 'program.join' AND target_ctm_session_id = ? AND ${EVENT_LEASE_FREE}${filter.sql} -- join rows: the reconciler's alone
          ORDER BY id ASC LIMIT ?`,
      params: [target, now, ...filter.params, limit],
      owner, leaseExpiresAtMs: now + leaseMs, now,
    });
    if (!ids.length) return [];
    const placeholders = ids.map(() => '?').join(', ');
    return db.prepare(`SELECT * FROM program_events WHERE id IN (${placeholders}) ORDER BY id ASC`)
      .all(...ids).map(toEventRow);
  }

  return { claimEventsForTarget };
}

module.exports = { createProgramEventClaimOps };
