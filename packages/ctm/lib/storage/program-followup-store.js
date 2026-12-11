'use strict';

// the writes the
// program follow-up record needs — the "pending next" item an ended lane (source_kind='lane_end'), an
// (source_kind='em') or a ready report carrying push files (source_kind='lane_ready_push') files
// and the guarded UPDATE that moves one row through the state machine.
//
// LIFTED OUT of lib/storage/program-store.js, exactly the move program-owner-question-store.js made for
// the owner-question writes (and program-peer-store.js before it): that factory stays inside its own
// 1500-line budget (tools/file-size-lint.js, file-size view) while the op vocabulary stays one closed
// set. Behaviour is unchanged — `createFollowupOps` receives the very closure helpers the ops would
// have captured — the store's ensured db getter (`handle`), the id mint (`newId`), the
// error/argument/coercion helpers — and returns the four functions the store's OPS table composes (via
// `siblingOps` in program-store.js). The reads the core module needs are plain SELECTs on the same
// handle, which is why the GET/LIST ops live here too: the serving process never holds a write handle,
// and every program store read the store needs is reachable through the one op vocabulary.
//
// ONE TRANSACTION . `programFollowupAdd` reads and inserts inside a single
// `db.transaction`, so a second `lane_ready_push` for the same (source_ticket_id, source_ref) — the
// push sha the ready report carried — returns the row the first one filed with `reused: true` instead
// of racing a second insert. The unique index v97 creates (`idx_program_followups_ready_push`) is the
// backstop; the SELECT is what makes the duplicate a `reused` answer, never a throw.

// The columns `programFollowupUpdate` may touch. The map is camelCase patch key -> snake_case column;
// it is deliberately a CLOSED set (the settled fields plus the bookkeeping the core module
// writes), so a patch naming `id`/`program_id`/`created_at`/`source_*` is ignored rather than silently
// rewriting the record's identity.
const FOLLOWUP_UPDATE_COLUMNS = Object.freeze({
  state: 'state',
 // The owner flag can be dropped
  // WITHOUT moving the row's state — a push a usable grant already covers stops needing the owner
  // while it stays open as the EM's/LT's own item.
  needsOwner: 'needs_owner',
  successorTicketId: 'successor_ticket_id',
  settleNote: 'settle_note',
  settledBy: 'settled_by',
  settledAt: 'settled_at',
  ownerQuestionId: 'owner_question_id',
  rulingsListedJson: 'rulings_listed_json',
  pushCount: 'push_count',
  clockBaseMs: 'clock_base_ms',
  updatedAt: 'updated_at',
});

// Every row-selecting op returns the same snake_case row the table holds; the core module maps it to the
// wire shape. One helper, so GET/LIST/UPDATE cannot disagree about column order.
function _row(db, id) {
  return db.prepare('SELECT * FROM program_followups WHERE id = ?').get(String(id)) || null;
}

/**
 * One patch value in the SQLite type its COLUMN holds. `needs_owner` is the table's 0/1 flag (the
 * INSERT path already normalizes it with `? 1 : 0`), and the callers pass it as the BOOLEAN the
 * code names (`patch:{needsOwner:false}`) — which better-sqlite3 refuses to bind ("can only bind
 * numbers, strings, bigints, buffers, and null"), throwing out of the write instead of dropping the
 * flag. Every other column is bound as written. Kept HERE, beside the closed column map, so the two
 * cannot drift.
 */
function _bindable(column, value) {
  return column === 'needs_owner' ? (value ? 1 : 0) : value;
}

/**
 * Build the program follow-up ops over the program store's closure helpers.
 * @param {object} ctx
 * @param {function} ctx.handle the store's db getter (throws `no_core_handle`, ensures the schema)
 * @param {function} ctx.newId `${prefix}_${16 hex}` id mint
 * @param {function} ctx.requireString the required-argument helper
 * @param {function} ctx.optionalText text coercion that keeps an absent value NULL
 * @param {function} ctx.toInt integer coercion
 * @param {function} ctx.toIso timestamp coercion (ISO text)
 */
function createFollowupOps(ctx) {
  const { handle, newId, requireString, optionalText, toInt, toIso } = ctx;

  // One INSERT. The row arrives OPEN — `state` has a table default and 'open' is the only
  // state a fresh record can be in — and every settled field starts NULL. A caller may pass an `id`
  // (a test, or the transaction that files the row with its lane_end write); otherwise one is
  // minted here. `clock_base_ms` is the age origin, defaulting to `created_at` so a caller that
  // names only a timestamp still gets a coherent clock.
  function programFollowupAdd(args = {}) {
    const db = handle();
    const atMs = toInt(args.clockBaseMs, null);
    const row = {
      id: args.id ? String(args.id) : newId('fu'),
      program_id: requireString(args.programId, 'programId'),
      source_kind: requireString(args.sourceKind, 'sourceKind'),
      source_ticket_id: optionalText(args.sourceTicketId),
      source_ref: optionalText(args.sourceRef),
      kind: requireString(args.kind, 'kind'),
      text: requireString(args.text, 'text'),
      needs_owner: args.needsOwner ? 1 : 0,
      owner_question_id: optionalText(args.ownerQuestionId),
      rulings_listed_json: optionalText(args.rulingsListedJson),
      clock_base_ms: atMs === null ? toInt(args.createdAt, null) : atMs,
      created_at: toIso(args.createdAt),
      updated_at: toIso(args.createdAt),
    };
    if (row.clock_base_ms === null) row.clock_base_ms = Date.now();
    return db.transaction(() => {
      // The same push (ticket, sha) on a `lane_ready_push` IS that follow-up — return the row the
      // first ready filed. `IS` — not `=` — so a NULL source_ref is a comparable value, not "no match".
      if (row.source_kind === 'lane_ready_push') {
        const existing = db.prepare(`SELECT * FROM program_followups
            WHERE source_kind = 'lane_ready_push' AND source_ticket_id IS ? AND source_ref IS ?`)
          .get(row.source_ticket_id, row.source_ref);
        if (existing) return { reused: true, row: existing };
      }
      db.prepare(`INSERT INTO program_followups
          (id, program_id, source_kind, source_ticket_id, source_ref, kind, text, needs_owner,
           owner_question_id, state, successor_ticket_id, settle_note, settled_by, rulings_listed_json,
           push_count, clock_base_ms, created_at, updated_at, settled_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', NULL, NULL, NULL, ?, 0, ?, ?, ?, NULL)`).run(
        row.id, row.program_id, row.source_kind, row.source_ticket_id, row.source_ref, row.kind, row.text,
        row.needs_owner, row.owner_question_id, row.rulings_listed_json, row.clock_base_ms,
        row.created_at, row.updated_at,
      );
      return { reused: false, row: _row(db, row.id) };
    })();
  }

  // One guarded UPDATE over the CLOSED column map above. A patch with no known key writes
  // nothing and returns the current row (a caller that passed only `updatedAt` still gets its answer).
  // The core module validates the transition BEFORE it calls this; the store writes what it is told.
  function programFollowupUpdate(args = {}) {
    const db = handle();
    const id = requireString(args.id, 'id');
    const patch = args.patch && typeof args.patch === 'object' ? args.patch : {};
    const sets = [];
    const params = [];
    for (const [key, column] of Object.entries(FOLLOWUP_UPDATE_COLUMNS)) {
      if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
      sets.push(`${column} = ?`);
      params.push(_bindable(column, patch[key]));
    }
    if (sets.length) {
      params.push(id);
      db.prepare(`UPDATE program_followups SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    }
    return _row(db, id);
  }

  // One row by id — the read every core-module transition starts from. An unknown id is `null`, never a
  // throw: the caller answers `followup_unknown`.
  function programFollowupGet(args = {}) {
    const db = handle();
    if (!args.id) return null;
    return _row(db, args.id);
  }

  // The program's rows, oldest-first. `states` names the states to keep; an absent/empty list means
  // every state (the board wants 'em all, the open readers pass ['open']).
  function programFollowupList(args = {}) {
    const db = handle();
    const programId = requireString(args.programId, 'programId');
    const states = Array.isArray(args.states) ? args.states.map(String) : [];
    if (states.length) {
      const placeholders = states.map(() => '?').join(', ');
      return db.prepare(`SELECT * FROM program_followups
          WHERE program_id = ? AND state IN (${placeholders})
          ORDER BY created_at ASC, rowid ASC`).all(programId, ...states);
    }
    return db.prepare(`SELECT * FROM program_followups
        WHERE program_id = ? ORDER BY created_at ASC, rowid ASC`).all(programId);
  }

  return Object.freeze({
    programFollowupAdd, programFollowupUpdate, programFollowupGet, programFollowupList,
  });
}

module.exports = { createFollowupOps, FOLLOWUP_UPDATE_COLUMNS };
