'use strict';

// Both writers that end a lane settle its open questions in the same write; this file's
// programAdoptCompensate is the second one, so it shares the store's withdrawal helper.
const { withdrawLaneQuestions } = require('../program/lane-question-settle');

// The BOX side of a remote lane
// create — the ticket-keyed launch receipt a box answers a resend from, and the `origin` column that
// tells a launched claim from an adopted one. Both writes below run through THIS file's ops so they
// compose into the store's OPS table (lib/storage/program-store.js#siblingOps) exactly like the six
// two-sided-membership ops beside them.
//
// WHY THE RECEIPT IS WRITTEN WITH PLAIN DML HERE — AND WHY THIS FILE REQUIRES NO SCHEMA MODULE. Both
// writes belong to the ONE transaction below, in the db-owner process, so they cannot be delegated to a
// caller; but requiring lib/storage/program-launch-store (or lib/migrations/v103-program-launch) from
// HERE would drag both into the FORWARD CLOSURE of packages/ctm/db.js — the `dbForwardClosure` ratchet
// (tools/test-reach-lint.js, ceiling 662) counts exactly that, and program-store.js is on the db.js path.
// The schema is therefore ensured by the CALLER that owns the launch path
// (lib/program/peer-handlers-lane.js#laneLaunchHandler / lib/storage/program-launch-store.js#ensureProgramLaunchStore),
// and this file holds only the DML: `INSERT ... ON CONFLICT DO UPDATE` is not DDL, so nothing here needs
// the migration's home either. The two statements are the same UPSERT the thin store's
// `writeLaunchReceipt` runs — one shape, two callers, no divergence in the columns written.
const LAUNCH_RECEIPT_STATES = Object.freeze(['in_progress', 'launched', 'refused']);

// The six
// two-sided-membership ops of the program store, lifted out of lib/storage/program-store.js's
// `createProgramStore` so that factory stays inside its own-line budget (tools/file-size-lint.js,
// function-size export view). Behaviour is byte-identical: `createProgramPeerOps` receives the very
// closure helpers the ops used to capture — the store's ensured db getter (`handle`), the id mint
// (`newId`), the error/argument/coercion helpers and the two CHECK lists — and returns the same six
// functions the store's OPS table composes.
//
// The HOME side writes its lane + members row + `program.join` outbox event in ONE transaction
// (`programAdoptRemote`) and moves the saga state (`programLaneJoinState`, `programAdoptCompensate`);
// the MEMBER side writes its claim + inbox + relay event in one transaction (`programClaimApply`,
// `programClaimRelease`). `programLaneMemberRevisionBump` is the "bumped when label/charter
// repos/slug/ended change" writer — atomic, so two ends of the same lane cannot lose a revision.

/**
 * Build the membership + delivery ops over the program store's closure helpers.
 * @param {object} ctx
 * @param {function} ctx.handle the store's db getter (throws `no_core_handle`, ensures the schema)
 * @param {function} ctx.newId `${prefix}_${16 hex}` id mint
 * @param {function} ctx.storeError the `ProgramStoreError` factory
 * @param {function} ctx.requireString the required-argument helper
 * @param {function} ctx.toIso ISO timestamp coercion
 * @param {function} ctx.toInt integer coercion
 * @param {ReadonlyArray<string>} ctx.JOIN_STATES the saga states on program_lanes
 * @param {ReadonlyArray<string>} ctx.CLAIM_STATES the claim states
 */
function createProgramPeerOps(ctx) {
  const { handle, newId, storeError, requireString, toIso, toInt, JOIN_STATES, CLAIM_STATES } = ctx;

  /** ONE transaction — the joining lane row, the home-side membership row and the
   *  `program.join` outbox event. Nothing else may interleave: a lane the member never heard of is
   *  exactly the half-state the saga exists to make impossible. */
  function programAdoptRemote(args = {}) {
    const db = handle();
    const ticketId = args.ticketId ? String(args.ticketId) : newId('lane');
    const at = toIso(args.createdAt);
    const programId = requireString(args.programId, 'programId');
    const sessionId = requireString(args.ctmSessionId, 'ctmSessionId');
    const slug = requireString(args.slug, 'slug');
    const laneClass = requireString(args.laneClass, 'laneClass');
    const whySession = requireString(args.whySession, 'whySession');
    // The member's brief rides the join event (the payload is fixed when the source row is
    // written, so a resend reuses it verbatim).
    const payloadJson = JSON.stringify({
      brief_text: String(args.briefText == null ? '' : args.briefText),
      label: String(args.label == null ? '' : args.label),
      lane_slug: slug,
      charter_repos: Array.isArray(args.charterRepos) ? args.charterRepos.map((repo) => String(repo)) : [],
    });
    const nextRetryAtMs = toInt(args.nextRetryAtMs, Date.now());
    const txn = db.transaction(() => {
      db.prepare(`INSERT INTO program_lanes
          (ticket_id, program_id, slug, title, lane_class, why_session, scope_md, source_md, repo_root,
           ctm_session_id, machine_id, harness, model_choice_json, placement_json, waiting_on_json,
           stall_count, delivery_error, ended_json, join_state, member_revision, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 'joining', 1, ?, ?)`).run(
        ticketId,
        programId,
        slug,
        String(args.title == null || args.title === '' ? slug : args.title),
        laneClass,
        whySession,
        String(args.scopeMd || ''),
        String(args.sourceMd || ''),
        String(args.repoRoot || ''),
        sessionId,
        args.machineId === undefined || args.machineId === null ? null : String(args.machineId),
        args.harness === undefined || args.harness === null ? null : String(args.harness),
        typeof args.modelChoiceJson === 'string' ? args.modelChoiceJson : JSON.stringify(args.modelChoice || {}),
        args.placementJson === undefined ? null : (typeof args.placementJson === 'string' ? args.placementJson : JSON.stringify(args.placementJson)),
        args.waitingOnJson === undefined ? null : (typeof args.waitingOnJson === 'string' ? args.waitingOnJson : JSON.stringify(args.waitingOnJson)),
        toInt(args.stallCount, 0),
        at, at,
      );
      db.prepare(`INSERT INTO program_members
          (ctm_session_id, program_id, role, ticket_id, rulings_seen_version, joined_at)
          VALUES (?, ?, 'tl', ?, 0, ?)
          ON CONFLICT(ctm_session_id) DO UPDATE SET
            program_id = excluded.program_id,
            role = excluded.role,
            ticket_id = excluded.ticket_id`).run(sessionId, programId, ticketId, at);
      const event = db.prepare(`INSERT INTO program_events
          (program_id, target_ctm_session_id, kind, payload_json, state, attempt_count, next_retry_at_ms,
           lease_owner, lease_expires_at_ms, last_error, created_at_ms, delivered_at_ms)
          VALUES (?, ?, 'program.join', ?, 'pending', 0, ?, NULL, NULL, NULL, ?, NULL)`).run(
        programId, sessionId, payloadJson, nextRetryAtMs, nextRetryAtMs,
      );
      return Number(event.lastInsertRowid);
    });
    return { ticket_id: ticketId, event_id: txn() };
  }

  /** The saga state of ONE lane. THE only writer of `join_state`. */
  function programLaneJoinState(args = {}) {
    const db = handle();
    const joinState = requireString(args.joinState, 'joinState');
    if (!JOIN_STATES.includes(joinState)) throw storeError('invalid_args', `unknown join state: ${joinState}`, { field: 'joinState' });
    const result = db.prepare('UPDATE program_lanes SET join_state = ?, updated_at = ? WHERE ticket_id = ?')
      .run(joinState, toIso(args.updatedAt), requireString(args.ticketId, 'ticketId'));
    return { changes: result.changes || 0 };
  }

  /**
   * "Bumped when label/charter repos/slug/ended change": the ONE revision writer. A
   * single `member_revision = member_revision + 1` statement, never a read-modify-write: two ends of
   * the same lane (an EM release and a re-seat) racing each other must not both write revision 2.
   */
  function programLaneMemberRevisionBump(args = {}) {
    const db = handle();
    const result = db.prepare(`UPDATE program_lanes SET member_revision = member_revision + 1, updated_at = ?
        WHERE ticket_id = ?`).run(toIso(args.updatedAt), requireString(args.ticketId, 'ticketId'));
    return { changes: result.changes || 0 };
  }

  /**
   * A refusal at the member compensates the whole adopt — the lane ends `dropped`
   * with the refusal code and the host-side membership row is deleted. ONE transaction: a
   * memberless-but-live lane is exactly the state the board must never see. The same
   * transaction withdraws the lane's still-open questions, so a dropped lane leaves none behind.
   */
  function programAdoptCompensate(args = {}) {
    const db = handle();
    const ticketId = requireString(args.ticketId, 'ticketId');
    const code = requireString(args.code, 'code');
    const at = toIso(args.updatedAt);
    const endedJson = JSON.stringify({ at, by: 'em', outcome: 'dropped', reason: code });
    const txn = db.transaction(() => {
      const lane = db.prepare('SELECT ctm_session_id FROM program_lanes WHERE ticket_id = ?').get(ticketId);
      const changes = db.prepare(`UPDATE program_lanes
            SET join_state = 'join_failed', ended_json = ?, updated_at = ? WHERE ticket_id = ?`)
        .run(endedJson, at, ticketId).changes || 0;
      withdrawLaneQuestions(db, ticketId, at); // the lane ends here too — no open question may outlive it
      let members = 0;
      if (lane && lane.ctm_session_id) {
        members = db.prepare('DELETE FROM program_members WHERE ctm_session_id = ?').run(String(lane.ctm_session_id)).changes || 0;
      }
      return { changes, members };
    });
    const outcome = txn();
    return { changes: outcome.changes, members_deleted: outcome.members, code };
  }

  /**
   * The receipt UPSERT — the same statement lib/storage/program-launch-store.js#writeLaunchReceipt runs
   * (see the header: this file holds the DML, the thin store holds the ensure + the reader). `state` is
   * validated against the three the table's CHECK declares.
   */
  function _writeLaunchReceipt(db, { ticketId, homeInstanceId, state, result, nowMs }) {
    const id = requireString(ticketId, 'launchReceipt.ticketId');
    const wanted = String(state || '');
    if (!LAUNCH_RECEIPT_STATES.includes(wanted)) {
      throw storeError('invalid_args', `unknown launch receipt state: ${wanted}`, { field: 'state' });
    }
    const resultJson = typeof result === 'string' ? result : JSON.stringify(result === undefined ? {} : result);
    const ms = toInt(nowMs, Date.now());
    const date = new Date(ms);
    const at = Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
    db.prepare(`INSERT INTO program_launch_receipts (ticket_id, home_instance_id, state, result_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(ticket_id) DO UPDATE SET
          home_instance_id = excluded.home_instance_id,
          state = excluded.state,
          result_json = excluded.result_json,
          updated_at = excluded.updated_at`).run(
      id,
      String(homeInstanceId == null ? '' : homeInstanceId),
      wanted,
      resultJson,
      at,
      at,
    );
    return { ticket_id: id, state: wanted };
  }

  /**
   * The upsert the member side writes, shared by apply (state 'active') and release ('released').
   *
   * `origin` is named ONLY for a claim that says 'launched' (the launch path) and is left out
   * of the statement otherwise. Both halves of that are load-bearing:
   *   * the column is ensure-only (lib/migrations/v103-program-launch.js) and only the LAUNCH path
   *     guarantees its ensure has run (lib/program/peer-handlers-lane.js#laneLaunchHandler) — an adopt
   *     `program.join` on a box that has never launched a lane must not reach a statement naming a
   *     column that does not exist on its database;
   *   * the column's own default ('joined') is exactly what an adopted claim means, so omitting it is
   *     the truthful write — and a release can no longer reset a launched lane's origin back to it.
   */
  function _claimUpsert(db, claim, state, atMs) {
    if (!CLAIM_STATES.includes(state)) throw storeError('invalid_args', `unknown claim state: ${state}`, { field: 'state' });
    const launched = String(claim.origin == null ? '' : claim.origin).trim() === 'launched';
    const values = {
      ctmSessionId: requireString(claim.ctmSessionId, 'claim.ctmSessionId'),
      homeInstanceId: String(claim.homeInstanceId == null ? '' : claim.homeInstanceId),
      programId: requireString(claim.programId, 'claim.programId'),
      ticketId: requireString(claim.ticketId, 'claim.ticketId'),
      label: String(claim.label == null ? '' : claim.label),
      laneSlug: String(claim.laneSlug == null ? '' : claim.laneSlug),
      charterReposJson: typeof claim.charterReposJson === 'string'
        ? claim.charterReposJson
        : JSON.stringify(Array.isArray(claim.charterRepos) ? claim.charterRepos : []),
      memberRevision: toInt(claim.memberRevision, 1),
      state,
      joinedAtMs: toInt(claim.joinedAtMs, atMs),
      updatedAtMs: atMs,
    };
    if (launched) values.origin = 'launched';
    db.prepare(`INSERT INTO program_member_claims
        (ctm_session_id, home_instance_id, program_id, ticket_id, role, label, lane_slug,
         charter_repos_json, member_revision, state${launched ? ', origin' : ''}, joined_at_ms, updated_at_ms)
        VALUES (@ctmSessionId, @homeInstanceId, @programId, @ticketId, 'tl', @label, @laneSlug,
                @charterReposJson, @memberRevision, @state${launched ? ', @origin' : ''}, @joinedAtMs, @updatedAtMs)
        ON CONFLICT(ctm_session_id) DO UPDATE SET
          home_instance_id = excluded.home_instance_id,
          program_id = excluded.program_id,
          ticket_id = excluded.ticket_id,
          label = excluded.label,
          lane_slug = excluded.lane_slug,
          charter_repos_json = excluded.charter_repos_json,
          member_revision = excluded.member_revision,
          state = excluded.state,${launched ? '\n          origin = excluded.origin,' : ''}
          updated_at_ms = excluded.updated_at_ms`).run(values);
  }

  /** The outbox row a member-side op writes (`program.relay`), in the caller's transaction. */
  function _relayEventInsert(db, relayEvent, atMs) {
    if (!relayEvent || typeof relayEvent !== 'object') return null;
    // The kind is `program.relay` for every member-side carry (join brief, delivery, release
    // notice, notice) — the one kind the drain delivers VERBATIM. The override exists so a
    // later member-side carry can reuse this writer without a second INSERT; it is never peer-supplied.
    const kind = relayEvent.kind === undefined || relayEvent.kind === null ? 'program.relay' : String(relayEvent.kind);
    const result = db.prepare(`INSERT INTO program_events
        (program_id, target_ctm_session_id, kind, payload_json, state, attempt_count, next_retry_at_ms,
         lease_owner, lease_expires_at_ms, last_error, created_at_ms, delivered_at_ms)
        VALUES (?, ?, ?, ?, 'pending', 0, ?, NULL, NULL, NULL, ?, NULL)`).run(
      String(relayEvent.programId == null ? '' : relayEvent.programId),
      requireString(relayEvent.targetCtmSessionId, 'relayEvent.targetCtmSessionId'),
      kind,
      JSON.stringify({
        text: String(relayEvent.text == null ? '' : relayEvent.text),
        clientMessageId: String(relayEvent.clientMessageId == null ? '' : relayEvent.clientMessageId),
      }),
      toInt(relayEvent.nextRetryAtMs, atMs),
      atMs,
    );
    return Number(result.lastInsertRowid);
  }

  /**
   * The member-side carry that is NOT a membership change — `program.deliver`
   * (the home's coalesced prompt for one of its lanes here) and `program.notice` (a plain notice to
   * any local session). ONE transaction: the optional `program.relay` outbox row, then the inbox row
   * that makes a re-sent delivery the stored answer. A delivery id already in the inbox writes
   * NOTHING.
   */
  function programInboxApply(args = {}) {
    const db = handle();
    const deliveryId = requireString(args.deliveryId, 'deliveryId');
    const kind = requireString(args.kind, 'kind');
    const atMs = toInt(args.nowMs, Date.now());
    const resultJson = typeof args.resultJson === 'string' ? args.resultJson : JSON.stringify(args.result === undefined ? {} : args.result);
    const txn = db.transaction(() => {
      const hit = db.prepare('SELECT result_json FROM program_inbox WHERE delivery_id = ?').get(deliveryId);
      if (hit) return { applied: false, deduped: true, resultJson: String(hit.result_json) };
      const eventId = _relayEventInsert(db, args.relayEvent, atMs);
      // LAST: the inbox row is the commit point of the effect above it.
      db.prepare('INSERT INTO program_inbox (delivery_id, kind, result_json, applied_at_ms) VALUES (?, ?, ?, ?)')
        .run(deliveryId, kind, resultJson, atMs);
      return { applied: true, deduped: false, resultJson, eventId };
    });
    return txn();
  }

  /**
   * Release a claimed event WITHOUT counting an attempt, re-arming its retry
   * clock. The drain needs this for a row only another writer may deliver (`program.join`, the
   * reconciler): `programEventSettle` with state 'pending' increments `attempt_count` because that is
   * the home's own delivery history, and this drain made no delivery attempt.
   */
  function programEventReleaseLease(args = {}) {
    const db = handle();
    const result = db.prepare(`UPDATE program_events SET
          next_retry_at_ms = COALESCE(@nextRetryAtMs, next_retry_at_ms),
          lease_owner = NULL,
          lease_expires_at_ms = NULL
        WHERE id = @id`).run({
      id: requireString(args.id, 'id'),
      nextRetryAtMs: args.nextRetryAtMs === undefined || args.nextRetryAtMs === null ? null : toInt(args.nextRetryAtMs, null),
    });
    return { changes: result.changes || 0 };
  }

  /**
   * Apply ONE `program.join` delivery on the MEMBER machine — the claim, the delivery
   * inbox row and the `program.relay` brief, in ONE transaction. A delivery id already in the inbox
   * is answered from its stored `result_json` and writes NOTHING (the exactly-once effect).
   */
  function programClaimApply(args = {}) {
    const db = handle();
    const deliveryId = requireString(args.deliveryId, 'deliveryId');
    const kind = requireString(args.kind, 'kind');
    const atMs = toInt(args.nowMs, Date.now());
    const resultJson = typeof args.resultJson === 'string' ? args.resultJson : JSON.stringify(args.result === undefined ? {} : args.result);
    // A `program.lane_launch` claim also settles the box's own launch RECEIPT ('launched')
    // in THIS transaction — the two rows must not be able to disagree, or a resend after a crash could
    // read a `launched` receipt with no claim behind it. The `program_launch_receipts` table and the
    // claim's ensure-only `origin` column are created by the CALLER (the box's own launch handler, via
    // lib/storage/program-launch-store.js#ensureProgramLaunchStore) — this file holds the DML only, so it
    // stays off the db.js forward closure (see the header).
    const launchReceipt = args.launchReceipt && typeof args.launchReceipt === 'object' ? args.launchReceipt : null;
    const txn = db.transaction(() => {
      const hit = db.prepare('SELECT result_json FROM program_inbox WHERE delivery_id = ?').get(deliveryId);
      if (hit) return { applied: false, deduped: true, resultJson: String(hit.result_json) };
      _claimUpsert(db, args.claim && typeof args.claim === 'object' ? args.claim : {}, 'active', atMs);
      if (launchReceipt) {
        _writeLaunchReceipt(db, {
          ticketId: launchReceipt.ticketId,
          homeInstanceId: launchReceipt.homeInstanceId,
          state: 'launched',
          result: launchReceipt.result === undefined ? resultJson : launchReceipt.result,
          nowMs: atMs,
        });
      }
      const eventId = _relayEventInsert(db, args.relayEvent, atMs);
      // LAST: the inbox row is the commit point of the effect above it.
      db.prepare('INSERT INTO program_inbox (delivery_id, kind, result_json, applied_at_ms) VALUES (?, ?, ?, ?)')
        .run(deliveryId, kind, resultJson, atMs);
      return { applied: true, deduped: false, resultJson, eventId };
    });
    return txn();
  }

  /**
   * The box's launch receipt OUTSIDE the claim transaction — `in_progress`
   * before the workspace step so a concurrent duplicate is answered rather than raced, and `refused`
   * when a step after it fails, so a resend returns the SAME refusal instead of cutting a second
   * worktree. The `launched` write happens in `programClaimApply` above, atomically with the claim.
   * @param {object} args {ticketId, homeInstanceId, state:'in_progress'|'refused', result|resultJson, nowMs}
   * @returns {{written:boolean, state:string, deduped:boolean}}
   */
  function programLaunchReceipt(args = {}) {
    const db = handle();
    const ticketId = requireString(args.ticketId, 'ticketId');
    const state = String(args.state || '').trim();
    if (state !== 'in_progress' && state !== 'refused') {
      throw storeError('invalid_args', `programLaunchReceipt: state must be in_progress or refused`, { field: 'state' });
    }
    const result = typeof args.resultJson === 'string' ? args.resultJson : (args.result === undefined ? {} : args.result);
    _writeLaunchReceipt(db, {
      ticketId,
      homeInstanceId: args.homeInstanceId,
      state,
      result,
      nowMs: args.nowMs,
    });
    return { written: true, state, deduped: false };
  }

  /**
   * `program.release`: the home ended the lane, so the member's claim becomes 'released'
   * and the session is told once. Same ONE-transaction/inbox-dedupe shape as `programClaimApply`.
   */
  function programClaimRelease(args = {}) {
    const db = handle();
    const deliveryId = requireString(args.deliveryId, 'deliveryId');
    const sessionId = requireString(args.sessionId, 'sessionId');
    const atMs = toInt(args.nowMs, Date.now());
    const resultJson = typeof args.resultJson === 'string' ? args.resultJson : JSON.stringify(args.result === undefined ? { released: true } : args.result);
    const txn = db.transaction(() => {
      const hit = db.prepare('SELECT result_json FROM program_inbox WHERE delivery_id = ?').get(deliveryId);
      if (hit) return { applied: false, deduped: true, resultJson: String(hit.result_json) };
      const changes = db.prepare(`UPDATE program_member_claims SET state = 'released', updated_at_ms = ?
            WHERE ctm_session_id = ?`).run(atMs, sessionId).changes || 0;
      const eventId = _relayEventInsert(db, {
        programId: args.programId,
        targetCtmSessionId: sessionId,
        text: args.text,
        clientMessageId: deliveryId,
        nextRetryAtMs: atMs,
      }, atMs);
      db.prepare('INSERT INTO program_inbox (delivery_id, kind, result_json, applied_at_ms) VALUES (?, ?, ?, ?)')
        .run(deliveryId, 'program.release', resultJson, atMs);
      return { applied: true, deduped: false, changes, eventId, resultJson };
    });
    return txn();
  }

  /**
   * Apply the HOME's answers to this machine's own claims ("digest then diff") —
   * the member half of the reconciler. ONE transaction, two effects, both already decided by the
   * caller (lib/program/reconcile.js#planDigest): the newer fields for a claim whose revision the home
   * has moved past, and 'released' for a claim the home answered `ended`/`unknown`.
   *
   * A claim the caller did not name is NOT TOUCHED — that is the store's own shape: silence
   * about a claim is never a reason to change it (the reconciler omits every claim the home did not
   * answer). `updated_at_ms` moves only where the row actually changed.
   * @param {object} args {nowMs, updates:[{ctmSessionId, label, laneSlug, charterRepos|charterReposJson,
   *   memberRevision}], releases:[ctmSessionId]}
   * @returns {{updated:number, released:number}}
   */
  function programClaimDigestApply(args = {}) {
    const db = handle();
    const atMs = toInt(args.nowMs, Date.now());
    const updates = Array.isArray(args.updates) ? args.updates : [];
    const releases = Array.isArray(args.releases) ? args.releases : [];
    const txn = db.transaction(() => {
      let updated = 0;
      for (const update of updates) {
        const sessionId = requireString(update && update.ctmSessionId, 'update.ctmSessionId');
        // `state = 'active'` in the WHERE: a claim the member has already released is not resurrected
        // by a stale digest answer (the row is gone from the member's index anyway, but the guard keeps
        // the store's own invariant — released is terminal for this delivery).
        updated += db.prepare(`UPDATE program_member_claims SET
              label = @label, lane_slug = @laneSlug, charter_repos_json = @charterReposJson,
              member_revision = @memberRevision, updated_at_ms = @updatedAtMs
            WHERE ctm_session_id = @ctmSessionId AND state = 'active'`).run({
          ctmSessionId: sessionId,
          label: String(update.label == null ? '' : update.label),
          laneSlug: String(update.laneSlug == null ? '' : update.laneSlug),
          charterReposJson: typeof update.charterReposJson === 'string'
            ? update.charterReposJson
            : JSON.stringify(Array.isArray(update.charterRepos) ? update.charterRepos.map((repo) => String(repo)) : []),
          memberRevision: toInt(update.memberRevision, 1),
          updatedAtMs: atMs,
        }).changes || 0;
      }
      let released = 0;
      for (const raw of releases) {
        const sessionId = String(raw == null ? '' : raw).trim();
        if (!sessionId) continue;
        released += db.prepare(`UPDATE program_member_claims SET state = 'released', updated_at_ms = ?
              WHERE ctm_session_id = ? AND state = 'active'`).run(atMs, sessionId).changes || 0;
      }
      return { updated, released };
    });
    return txn();
  }

  /**
   * The delivery inbox's retention sweep — "rows older than 30 days are deleted".
   * ONE bounded statement: the ids are chosen by `applied_at_ms` (the column's own index,
   * `program_inbox_applied`) with a LIMIT, so a long-neglected inbox is swept in chunks by the next
   * ticks rather than in one unbounded DELETE.
   * @param {object} args {beforeMs, limit}
   * @returns {{deleted:number}}
   */
  function programInboxPrune(args = {}) {
    const db = handle();
    const beforeMs = toInt(args.beforeMs, 0);
    const limit = Math.max(toInt(args.limit, 500) || 500, 1);
    const result = db.prepare(`DELETE FROM program_inbox WHERE delivery_id IN (
          SELECT delivery_id FROM program_inbox WHERE applied_at_ms < ? ORDER BY applied_at_ms ASC LIMIT ?
        )`).run(beforeMs, limit);
    return { deleted: result.changes || 0 };
  }

  /**
   * Record that a session was CONTINUED FROM another one ("fork, never move").
   * `ctm_sessions.continued_from_session_id` (added by db.js's `_safeAlterAddColumn` ladder step)
   * had no writer: `upsertSession` does not carry the column, and the serving process holds no SQL of
   * its own — so the link rides the core handle this store already writes program rows on.
   *
   * A column write, not a membership: the source session is deliberately NOT a program member,
   * and this op touches nothing but the one column on the one row. `changes = 0` means the fork's
   * session row is not there, which is a caller error rather than a silent no-op.
   * @param {object} args {ctmSessionId, continuedFromSessionId}
   * @returns {{changes:number}}
   */
  function programContinuedFromSet(args = {}) {
    const db = handle();
    const ctmSessionId = requireString(args.ctmSessionId, 'ctmSessionId');
    const result = db.prepare('UPDATE ctm_sessions SET continued_from_session_id = ? WHERE id = ?')
      .run(String(args.continuedFromSessionId == null ? '' : args.continuedFromSessionId).trim(), ctmSessionId);
    if (!result.changes) {
      throw storeError('session_not_found', `No ctm_sessions row ${ctmSessionId} to link`, { ctmSessionId });
    }
    return { changes: result.changes };
  }

  return Object.freeze({
    programAdoptRemote,
    programLaneJoinState,
    programAdoptCompensate,
    programClaimApply,
    programClaimRelease,
    programLaneMemberRevisionBump,
    // The member-side carry that is not a membership change, and the drain's
    // non-counting lease release.
    programInboxApply,
    programEventReleaseLease,
    // The member half of the reconciler (the home's digest answers applied to this
    // machine's claims) and the inbox retention sweep.
    programClaimDigestApply,
    programInboxPrune,
    // The continued-from link on the fork's own session row.
    programContinuedFromSet,
    // The box's launch receipt outside the claim transaction (`in_progress` before the
    // workspace step, `refused` after a failure); the `launched` write rides `programClaimApply` above.
    programLaunchReceipt,
  });
}

module.exports = { createProgramPeerOps };
