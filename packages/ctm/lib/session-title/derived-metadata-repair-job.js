'use strict';

// The PERIODIC
// half of the DERIVED `agent_sessions` repair.
//
// WHY THIS EXISTS. `agent_sessions.first_message` / `user_msg_count` are DERIVED caches of Conversation
// Store v2 with exactly ONE owner — db/parts/28-get-session-4.js
// `repairCodexSessionMetadataFromConversations` — and lib/session-title/candidates.js gates its 'first'
// candidates on both (`first_message != ''` AND `user_msg_count >= 1`), while the drift rule reads the
// count (`user_msg_count >= max(2n, n+4)`). That owner used to be reached only from the boot repair
// (`runBootRepairs`) and from `GET /api/sessions?rescan=1`, so a session CTM created AFTER boot kept
// `first_message = ''` / `user_msg_count = 0` for the life of the process and could never be titled.
// The live lanes do see the prompts — the commit path (lib/conversation-sync.js ->
// lib/conversation-store-v2.js) writes the store rows, and the 10-minute jsonl-reconciliation job parses
// the transcript — but neither touches these two CORE columns: the reconciliation job's EXISTING-file
// branch (lib/session-jobs.js `refreshExistingMetadata`) pushes only file_size/modified_at, and the
// parse's own firstMessage/userMsgCount are used only for a file the scan has never seen (a CTM-created
// session is claimed by its tab first).
//
// WHAT THIS DOES. Nothing new is written: the job runs the SAME single owner through the EXISTING closed
// db-owner mutation surface (`runDbMutation` + OP_META `writer:'base'`), with a small bounded `limit`.
//
// An earlier version called the owner with `{ limit }` and the DEFAULT
// `scope: 'all'`, whose candidate read has no LIMIT — so every 60 s tick re-scanned the whole boot
// backlog (arms (a) `first_message = ''` and (b) provider codex), not just the rows this job can act on.
// Measured in production: repeated 60 s ticks held the base DB-owner writer for tens of seconds
// each; the phone's device-token writes (`mobileAuth.resolveDeviceToken`/`insertAudit`,
// also writer=base, 30 s budget) queued behind it and expired repeatedly. The job now passes `scope: 'recent'`, so its candidate read is ONLY the
// recency arm and is SQL-LIMIT-ed to `DERIVED_REPAIR_RECENT_SCAN_CEILING` rows (400) — the two backlog
// arms stay with the boot repair (`runBootRepairs`) and `GET /api/sessions?rescan=1`, which call the
// owner with no args and keep the default. The job's own stated purpose is unchanged: a session created
// after boot gets its `first_message`, and an ACTIVE session's `user_msg_count` follows new prompts —
// both are rows touched inside the recency window.
//
// CONTINUED — the time budget, because `scope` alone does not explain production. A read-only
// probe measured scope 'all' as far heavier than scope 'recent' —
// the same op still ran tens of seconds in production at high load, i.e. far above the quiet
// per-lookup cost, cause not yet established. So the tick is bounded by TIME as well as rows (`DERIVED_METADATA_REPAIR_BUDGET_MS`),
// and a tick that blows either bound says so ONCE, with its own `timing` breakdown, so the next
// investigation starts from the tick's own record instead of a guess.
//
// HOMED HERE (and not in lib/session-jobs.js) because this is the title pipeline's input repair:
// session-jobs.js sits at its file-size ceiling and `registerSessionJobs` at its function-size ratchet,
// so the job body lives beside the title pass it feeds and the caller keeps a single folded registration
// line — the same convention that function already documents for its other module-registered jobs.

// How many derived-column repairs one tick may write. Deliberately small: the boot repair's own pass is
// 500, and this job's whole purpose is the session the owner just created, not a second backlog sweep —
// a tick that never finishes is worse than a tick that catches up over a few minutes.
const DERIVED_METADATA_REPAIR_LIMIT = 200;

// The candidate read is narrowed to the recency arm (`scope: 'recent'`), so the
// tick never re-scans the boot backlog arms (a)/(b) — the base-writer hold. The
// read-side SQL ceiling (`DERIVED_REPAIR_RECENT_SCAN_CEILING`, db/parts/28-get-session-4.js) is the
// function's own bound; nothing here needs to pass it.
const REPAIR_MUTATION_SCOPE = 'recent';

// How long one tick may spend COLLECTING candidates before it stops and writes
// what it has. This job runs on the BASE DB-owner writer, the same single writer the phone's sign-in
// shares (`mobileAuth.resolveDeviceToken`/`insertAudit`, a 30 s request budget), so a tick must stay far
// under one interactive op's patience: 250 ms is well under that budget and still far above the
// quiet probe's whole 'recent' tick (on a quiet box 250 ms covers the full read). Recency order means a stopped tick only defers the OLDEST in-window rows to the next
// 60 s tick — a new session and an active session are always collected first.
const DERIVED_METADATA_REPAIR_BUDGET_MS = 250;

// A tick whose own timing adds up to this is worth one log line even when it never hit the budget —
// the production ticks and the quiet probe disagree by orders of magnitude, and this is where that shows up.
const DERIVED_METADATA_REPAIR_SLOW_TICK_MS = 1000;

// The closed mutation-surface name (db/init/02.js `DB_OWNER_MUTATION_ACTIONS`): the repair's one owner,
// reached with `{ limit, scope: 'recent', budgetMs }` so the tick is bounded on the read, the write AND
// the clock.
const REPAIR_MUTATION_ACTION = 'repairCodexSessionMetadataFromConversations';

/**
 * Register the derived-metadata repair job on the scheduler.
 *
 * `priority: 6` + `startDelayMs: 25s` put it BEFORE auto-title (priority 7, delay 30 s) on the same
 * 60 s cadence: lib/scheduler.js dispatches a tick's due jobs in ascending `priority`, so the columns
 * the candidate read gates on are fresh before the pass reads them.
 *
 * @param {{register: Function}} scheduler
 * @param {{runDbOwnerOp?: Function, shouldRun?: Function}} [deps]
 * @returns {boolean} true when the job was registered
 */
function registerDerivedMetadataRepairJob(scheduler, { runDbOwnerOp, shouldRun } = {}) {
  if (!scheduler || typeof scheduler.register !== 'function') return false;
  scheduler.register({
    name: 'session-metadata-repair',
    intervalMs: 60 * 1000,
    startDelayMs: 25 * 1000,
    priority: 6,
    pool: 'io',
    shouldRun,
    run: async () => {
      if (typeof runDbOwnerOp !== 'function') return { done: true, skipped: 'no_db_owner_op' };
      try {
        const result = await runDbOwnerOp('runDbMutation', {
          action: REPAIR_MUTATION_ACTION,
          args: [{
            limit: DERIVED_METADATA_REPAIR_LIMIT,
            scope: REPAIR_MUTATION_SCOPE,
            budgetMs: DERIVED_METADATA_REPAIR_BUDGET_MS,
          }],
        });
        // `runDbMutation` returns the mutation action's own value (the repair report); a typed op
        // wrapper would nest the same object under `metadataRepair`. Accept both shapes.
        const repair = result?.metadataRepair || result || null;
        // The repair's OWN time accounting (db/parts/28-get-session-4.js `timing`). Absent only
        // when the op returned nothing, in which case there is nothing to attribute.
        const timing = repair?.timing || { selectMs: 0, lookupMs: 0, writeMs: 0 };
        const totalMs = Number(timing.selectMs || 0) + Number(timing.lookupMs || 0) + Number(timing.writeMs || 0);
        const budgetExhausted = !!repair?.budgetExhausted;
        const report = {
          done: true,
          repaired: Number(repair?.repaired || 0),
          checked: Number(repair?.checked || 0),
          // Candidate rows READ by the (LIMIT-ed) recency arm — the read-side bound, distinct from
          // `checked` (rows that survived the store gate).
          scanned: Number(repair?.scanned || 0),
          budgetExhausted,
          timing: { selectMs: timing.selectMs, lookupMs: timing.lookupMs, writeMs: timing.writeMs },
        };
        // ONE line, only for a tick that hit the time budget or spent a second in total. This is
        // the record the next slow-tick investigation reads: which of select / lookup / write held the
        // base writer, and whether the budget cut the tick short.
        if (budgetExhausted || totalMs >= DERIVED_METADATA_REPAIR_SLOW_TICK_MS) {
          console.warn('[session-metadata-repair] slow tick', {
            scanned: report.scanned,
            checked: report.checked,
            repaired: report.repaired,
            budgetExhausted,
            timing: report.timing,
          });
        }
        return report;
      } catch (error) {
        // REPORT: a failed refresh must never take down the tick — the title pass still runs against
        // whatever the columns hold, and the next tick retries (the write is a max-guard UPDATE, so a
        // repeat tick is idempotent).
        console.warn('[session-metadata-repair] owner op failed:', error?.message || error);
        return { done: true, skipped: 'db_owner_unavailable' };
      }
    },
  });
  return true;
}

module.exports = {
  registerDerivedMetadataRepairJob,
  DERIVED_METADATA_REPAIR_LIMIT,
  DERIVED_METADATA_REPAIR_BUDGET_MS,
  DERIVED_METADATA_REPAIR_SLOW_TICK_MS,
  REPAIR_MUTATION_ACTION,
  REPAIR_MUTATION_SCOPE,
};
