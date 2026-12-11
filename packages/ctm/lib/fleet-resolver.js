'use strict';
// The fleet-sync resolver — pure decisions, an injected-effect start sequence, the
// resolver state file, and the session's first prompt.
//
// The trigger is a `land sync` verdict. CTM's origin follower reads
// `<common>/landing/sync-state.json`#lastSync after every tick; when that verdict is `conflict` or
// `gate_failed` for a `kind:"sync"` job, this module decides whether a resolver session must start,
// starts it through injected effects, and writes `<common>/landing/resolver.json`.
//
// Everything decision-shaped here is PURE: `decide()` reads no fs and no clock (the caller passes
// `now`), so the whole rule table is a table test. The effects (`prepareWorkspace`, `resolvePick`,
// `createSession`, `notify`) are injected by the caller — this module never touches server.js, never
// creates a session on its own, and never pushes or moves `main` (anti-goal: the resolver's
// text names `git push` exactly once, on its Never line).
//
// dedupe: one resolver per box, keyed per (local main tip, origin tip) — `key = base..tip`.
// A key that is live is never started twice; a key that already ended (in `history`, or a `current`
// record with an ended state) never restarts itself. A live record whose origin moved is kept as-is
// (no queue nudge — the brief's own step 4 re-runs `land sync`), and a resolver with no
// progress past its deadline follows the existing give-up path.
//
// The SAME `key` can also be owned from outside CTM. The `/fleet-sync` skill resolves the
// sync in the USER's own session and marks the key first (`land resolve <job> --claim`, which writes
// `owner: "session:<id>"` into this file); `decide()` then returns the no-op `keep`/`claimed` for it
// so no second resolver is ever started for that conflict.

const fsp = require('node:fs/promises');
const path = require('node:path');

// The ONE door a session
// may be created through. The resolver's spawn goes through it, so the intent row is written before
// the workspace exists and bin/oneoff-door-lint.js finds no second spawner here.
const { spawnOneOff } = require('./oneoff/spawn');
// The line the next attempt's brief carries about the last one.
const { priorAttemptNoteOf } = require('./oneoff/ledger');

const { CONTRACT, HISTORY_LIMIT, claimedBySession } = require('./fleet-resolver-record');
// `resolveMaxMinutes` default — the caller's normalized publish block wins.
const DEFAULT_RESOLVE_MAX_MINUTES = 120;
// Default resolver agent when the config omits one.
const DEFAULT_RESOLVE_AGENT = 'claude';
// A `current` record in one of these states owns the box's resolver slot.
const LIVE_STATES = Object.freeze(['starting', 'resolving']);
// The two verdicts that make a sync job a resolver candidate.
const CANDIDATE_VERDICTS = Object.freeze(['conflict', 'gate_failed']);
// A verdict in this set, recorded after the resolver started, means the sync finished under it.
const SETTLED_VERDICTS = Object.freeze(['in_sync', 'pulled', 'pushed', 'published']);

// The old queue nudge is gone — a live record whose origin moved is simply
// KEPT (the `origin_moved` rule in `decide()`); there is no second prompt to queue and no per-key
// bookkeeping on the record.

// Fast gate for a resolver's own merge commit, and the verify gate it runs afterwards.
const RESOLVER_BRANCH_PREFIX = 'sync/origin-';
const WORKTREE_NAME_PREFIX = 'sync-origin-';

/** `<common>/landing/resolver.json` — the one resolver state file. */
function resolverPath(commonDir) {
  return path.join(String(commonDir || ''), 'landing', 'resolver.json');
}

/** The empty state every reader gets for a missing or corrupt file (never a throw). */
function emptyState(warning) {
  const state = { contract: CONTRACT, current: null, history: [] };
  if (warning) state.warning = warning;
  return state;
}

/** The 12-char short form used in branch names and the session title. */
function short12(sha) {
  return String(sha == null ? '' : sha).slice(0, 12);
}

/** The dedupe key of a (local main tip, origin tip) pair. */
function jobKey(job) {
  if (!job || !job.base || !job.tip) return '';
  return `${job.base}..${job.tip}`;
}

/** The branch a resolver for this tip runs on, and the pre-commit hook reads it. */
function branchFor(tip) {
  return `${RESOLVER_BRANCH_PREFIX}${short12(tip)}`;
}

/** The worktree NAME (not path) a resolver runs in. */
function worktreeNameFor(tip) {
  return `${WORKTREE_NAME_PREFIX}${short12(tip)}`;
}

/** `now` is the only clock `decide()` may read; accept ms epoch, Date, or ISO string. */
function nowToMs(now) {
  if (typeof now === 'number') return now;
  if (now instanceof Date) return now.getTime();
  const t = Date.parse(String(now));
  if (!Number.isFinite(t)) throw new TypeError('fleet-resolver: `now` must be a ms epoch, a Date, or an ISO string');
  return t;
}

function isoOf(ms) {
  return new Date(ms).toISOString();
}

// --- state file (atomic write, tolerant read) -----------------------------------------------------

/**
 * Read `<common>/landing/resolver.json`. A missing file is the empty state with no warning; a file
 * that cannot be parsed (or is not an object) is the empty state plus a `warning` — REPORTED, never
 * thrown, so one torn file can never stop the follower's tick.
 */
async function readState(commonDir) {
  const file = resolverPath(commonDir);
  let raw;
  try {
    raw = await fsp.readFile(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return emptyState();
    return emptyState(`resolver state unreadable at ${file}: ${error && error.message ? error.message : String(error)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return emptyState(`resolver state corrupt at ${file}: ${error && error.message ? error.message : String(error)}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return emptyState(`resolver state corrupt at ${file}: not a JSON object`);
  }
  return {
    contract: CONTRACT,
    current: parsed.current && typeof parsed.current === 'object' ? parsed.current : null,
    history: Array.isArray(parsed.history) ? parsed.history : [],
  };
}

/**
 * Write the state atomically: `resolver.json.tmp-<pid>` then `fs.rename` (same directory, so
 * the rename is atomic — a reader never sees a half-written file). `history` is trimmed to the last
 * 20 ended records, newest first. A `warning` read off disk is never persisted.
 */
async function writeState(commonDir, state) {
  const file = resolverPath(commonDir);
  const payload = {
    contract: CONTRACT,
    current: state && state.current ? state.current : null,
    history: state && Array.isArray(state.history) ? state.history.slice(0, HISTORY_LIMIT) : [],
  };
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  await fsp.writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`);
  await fsp.rename(tmp, file);
  return payload;
}

/** The full on-disk state object for a write of one `current` record plus the history we read. */
function stateWith(prev, current) {
  return { contract: CONTRACT, current, history: prev && Array.isArray(prev.history) ? prev.history : [] };
}

// --- decide() -------------------------------------------------------------------------------------

function none(reason, record) {
  return { action: 'none', reason, record: record || null };
}

/** The normalized publish block: missing `resolve` means a session, missing keys take the defaults. */
function publishPolicy(publish) {
  const p = publish && typeof publish === 'object' ? publish : null;
  if (!p) return null;
  const resolve = p.resolve === undefined || p.resolve === null ? 'session' : p.resolve;
  const maxMinutes = Number.isFinite(p.resolveMaxMinutes) && p.resolveMaxMinutes > 0
    ? p.resolveMaxMinutes
    : DEFAULT_RESOLVE_MAX_MINUTES;
  const agent = typeof p.resolveAgent === 'string' && p.resolveAgent ? p.resolveAgent : DEFAULT_RESOLVE_AGENT;
  return { resolve, maxMinutes, agent };
}

/** Is this sync job a resolver candidate at all? */
function candidateJob(syncState, job) {
  const verdict = syncState && syncState.lastSync ? syncState.lastSync.verdict : null;
  if (!CANDIDATE_VERDICTS.includes(verdict)) return null;
  if (!job || job.kind !== 'sync') return null;
  if (job.state !== 'blocked' && job.state !== 'failed') return null;
  if (!job.base || !job.tip) return null;
  return { verdict, key: jobKey(job) };
}

/** Has this key already been handled — live, ended, or in the history? */
function alreadyHandled(key, current, history) {
  if (current && current.key === key) return true;
  return (history || []).some((row) => row && row.key === key);
}

/** The fresh `current` record a `start` begins with. */
function newRecord({ job, verdict, nowMs, maxMinutes, agent }) {
  const startedAt = isoOf(nowMs);
  return {
    key: jobKey(job),
    trigger: verdict,
    jobId: job.id || job.jobId || null,
    conflictPaths: Array.isArray(job.conflictPaths) ? job.conflictPaths : [],
    gateLog: job.gateLog === undefined ? null : job.gateLog,
    base: job.base,
    tip: job.tip,
    sessionId: null,
    branch: branchFor(job.tip),
    worktree: null,
    agent,
    model: '',
    modelSource: '',
    state: 'starting',
    startedAt,
    deadlineAt: isoOf(nowMs + maxMinutes * 60 * 1000),
    updatedAt: startedAt,
    reason: '',
  };
}

/**
 * The whole decision table, first match wins.
 *
 * `syncState`  parsed `<common>/landing/sync-state.json` (`{ lastSync: { verdict, at, jobId } }`);
 * `job`        the job record for `lastSync.jobId` (or null);
 * `publish`    normalized `config.publish` (`resolve`, `resolveAgent`, `resolveMaxMinutes`);
 * `now`        ms epoch | Date | ISO string — the ONLY clock read here;
 * `sessionAlive(id)` → boolean, for a live record's session.
 *
 * Returns `{ action, reason, record }`. A live record whose `owner` is `session:<id>` (a
 * claim written by `land resolve <job> --claim`) is `keep`/`claimed`: the follower starts nothing.
 * PURE — no fs, no `Date.now()`.
 */
function decide({ syncState, resolverState, job, publish, now, sessionAlive } = {}) {
  const policy = publishPolicy(publish);
  if (!policy || policy.resolve === 'off') return none('resolve_off');

  const nowMs = nowToMs(now);
  const state = resolverState && typeof resolverState === 'object' ? resolverState : emptyState();
  const current = state.current && typeof state.current === 'object' ? state.current : null;
  const history = Array.isArray(state.history) ? state.history : [];
  const lastSync = syncState && syncState.lastSync ? syncState.lastSync : null;

  // A live record owns the slot: finish it, end it, keep it, or leave it alone.
  if (current && LIVE_STATES.includes(current.state)) {
    if (lastSync && SETTLED_VERDICTS.includes(lastSync.verdict)
      && lastSync.at && current.startedAt
      && Date.parse(lastSync.at) > Date.parse(current.startedAt)) {
      return {
        action: 'finish',
        reason: 'sync_settled',
        record: { ...current, state: 'done', reason: '', updatedAt: isoOf(nowMs) },
      };
    }
    // A claimed record is never ended by session liveness — the claiming session's id is
    // not necessarily in CTM's map at all (a shell/other-provider session can claim), so
    // `session_closed` would drop a live claim on the very next tick and start the second resolver
    // this rule exists to prevent. Its deadline below still retires it.
    if (!claimedBySession(current) && typeof sessionAlive === 'function' && !sessionAlive(current.sessionId)) {
      return {
        action: 'give_up',
        reason: 'session_closed',
        record: { ...current, state: 'gave_up', reason: 'session_closed', updatedAt: isoOf(nowMs) },
      };
    }
    if (current.deadlineAt && nowMs >= Date.parse(current.deadlineAt)) {
      return {
        action: 'give_up',
        reason: 'deadline',
        record: { ...current, state: 'gave_up', reason: 'deadline', updatedAt: isoOf(nowMs) },
      };
    }
    // The key is owned by the user's own session — the follower starts nothing. The
    // no-op action is the existing `keep`, so `apply()` writes nothing and `start()` is never
    // reached; only the reason distinguishes a claim from a live resolver whose origin moved.
    if (claimedBySession(current)) return { action: 'keep', reason: 'claimed', record: current };
    const moved = candidateJob(syncState, job);
    if (moved && moved.key && moved.key !== current.key) {
      // The record is LEFT in its live state and nothing is written — no queue nudge
      // (the old path had the same Enter defect as the start prompt). The brief's own
      // step 4 re-runs `land sync` after `land resolve`, which picks up an origin that moved.
      return { action: 'keep', reason: 'origin_moved', record: current };
    }
    return none('resolving', current);
  }

  // No live record: is this a brand-new candidate?
  const candidate = candidateJob(syncState, job);
  if (!candidate) return none('no_candidate', current);
  if (alreadyHandled(candidate.key, current, history)) return none('already_handled', current);

  return {
    action: 'start',
    reason: 'candidate',
    record: newRecord({ job, verdict: candidate.verdict, nowMs, maxMinutes: policy.maxMinutes, agent: policy.agent }),
  };
}

// --- briefFor() -----------------------------------------------------------------------------------

/**
 * The resolver session's first prompt — deterministic from the record alone. `git push`
 * appears exactly once, on the Never line (tools/landing-rule-lint.js fixture).
 *
 * @param {object} record the resolver record
 * @param {string} [priorNote] what the PREVIOUS attempt on this same
 *   sync job left behind — `Prior attempt's commits: <archive ref or none>. It got stuck on: <reason>.`
 *   (lib/oneoff/ledger.js#priorAttemptNoteOf). Empty for a first attempt or an attempt that did not
 *   get stuck. The job stays open either way — the resolver keeps owning it until finish/give_up.
 */
function briefFor(record, priorNote = '') {
  const r = record || {};
  const base12 = short12(r.base);
  const tip12 = short12(r.tip);
  const lines = [];
  lines.push(`You are this box's fleet-sync resolver. Job ${r.jobId}: local main ${base12} and origin/main ${tip12}`);
  if (r.trigger === 'gate_failed') {
    lines.push(`merge is clean but the gate failed; log: ${r.gateLog == null ? 'unknown' : r.gateLog}`);
  } else {
    lines.push(`conflict in: ${(Array.isArray(r.conflictPaths) ? r.conflictPaths : []).join(', ')}`);
  }
  if (String(priorNote || '')) lines.push(String(priorNote));
  // Unconditional resolver policy for the lead.
  // No model/state/queue change, no prompt suffix.
  lines.push('Policy (read before acting):');
  lines.push('- READ the available design-doc and delegate skills, then follow them; they are required workflow, not optional reading.');
  lines.push('- DIAGNOSE from the actual phase log and the real root cause; a timeout alone is not evidence of a code failure, so name the evidence you used.');
  lines.push('- Invoke the design-doc skill BEFORE any systemic or unsupported repair; if you cannot ground the fix, stop and report the blocker instead of guessing.');
  lines.push('- You are the LEAD: you own diagnosis, design, review, the final aggregate gate, the TL commit, and this land resolve/sync; you delegate none of those.');
  lines.push('- EXECUTE the resolve, the wait, the sync and the post-land verification yourself, in THIS session, within the authority you already have: the owner gets your one-line verdicts and a report, never a command list to run on your behalf, and no step of this brief waits on the owner doing your work.');
  lines.push('- A `--wait` that returns `timeout` with the job still queued or in_progress is PENDING, not completion: make sure a durable watcher is armed for that job (the landing-watch hook wakes this session when it reaches a terminal state) or re-arm the wait, and continue on the terminal wake — never re-report the same still-running job as if it had finished.');
  lines.push('- If a permission, auth or sandbox refusal is all that blocks you, report that EXACT refusal (the command, its code, its error text) and stop there; do not turn it into "run this yourself" for the owner. Nothing here adds authority: the Never line below is unchanged.');
  lines.push('- DELEGATE routine implementation and focused tests, and read-only census and review work, via memda_delegate_implementation using the stored pick - pass no model and no route, with the agent that matches your harness.');
  lines.push('- Every delegate brief is self-contained: exclusive files, acceptance criteria, exact commands, required evidence; do not hand two writers overlapping files, and workers do not delegate further (no nested delegation).');
  lines.push('- Wait for the worker to reach a terminal state, inspect the diff and its evidence, then resume it for any needed correction; a process start is never completion.');
  lines.push('- A worker that hits a ratchet stops and reports it: the lead authorizes the scope, a mechanical split, or a new brief - no cap raise, no compaction, no dropped tests, no hand-edited ledger.');
  lines.push('- A shared-fixture R2 split plans first with `node tools/split-file.js plan <file> --layout shared-entry` and requires zero refusals before running `node tools/split-file.js apply --plan <plan> --ledgers`, then verifies with `node tools/split-file.js verify --plan <plan> --tree .`; keep the plan plus the before/after test results, test titles and cleanup as evidence.');
  lines.push('- A file-size warning (`tools/file-size-lint.js` at 70% of a limit, first at 1050/1500) is an owned next step: check whether a split is already owned and join it, or take the focused split yourself before adding more code to that file; delegate the bounded mechanical split, send an unsupported or systemic split through the design-doc skill, and never spawn a duplicate split worker, compact to fit, raise a limit, or block an unrelated integration.');
  lines.push('- Do not repeat the same failure without verified progress; preserve artifacts and report the blocker.');
  lines.push('- If a tool fails to start, stop repeating startup probes and report the limitation; keep doing the diagnostic reads the task needs. A delegate refusal or sandbox failure is reported explicitly - no silent model substitute.');
  lines.push('- Incident reminder: a raw `git` fast-forward aborted by a hook can leave the incoming index staged. Diagnose HEAD, index and worktree before any cleanup; retry `land sync` for origin updates instead of a duplicate commit; do not `reset`/`stash` genuine user edits.');
  lines.push(`1. In this worktree run \`git merge --no-ff ${r.tip}\` (ledger merge drivers and the .ctm.json landing.refresh commands run; never hand-edit a ledger — regenerate it with the command .ctm.json names).`);
  lines.push('2. Resolve keeping BOTH sides\' intent; never drop either side\'s change; for append-only registries keep every row.');
  lines.push('3. `git commit` (for a conflict the hook runs the fast resolver lane automatically). Never `--no-verify`.');
  lines.push(`4. \`node packages/ctm/bin/land.js resolve ${r.jobId} --worktree "$PWD" --wait --json\`, then \`node packages/ctm/bin/land.js sync --wait --json\`. If either reports conflict/publish_contended: run \`land sync\` again and repeat from 1 on the new tips.`);
  if (r.trigger === 'conflict') {
    lines.push(`5. After it is published, verify with the full gate on what landed: \`node tools/bounded.js --deadline-ms 5400000 -- bash tools/test-gate.sh --commit --plan-base ${r.base}\`. On FAIL: fix on this branch, commit (normal gate), \`land submit\`, then \`land sync\`.`);
  }
  lines.push('Never: git push, git merge into main, update-ref main, --force, --no-verify, restarting CTM.');
  lines.push('Report each verdict in one line.');
  return `${lines.join('\n')}\n`;
}

// --- start() / apply() — injected effects ---------------------------------------------------------

function reasonOf(error) {
  if (!error) return 'unknown';
  return error.code || error.message || String(error);
}

/**
 * Start one resolver session, in this exact order —
 *   prepareWorkspace(baseRef = record.base) → resolvePick → briefFor(record) →
 *   createSession(title `fleet-sync: resolve <tip12>`, argv, prompt = the brief) →
 *   writeState(state `resolving`).
 * The brief is built BEFORE the session exists and rides the launch argv as the CLI's positional
 * prompt; there is no queue, no PTY typing and no Enter, so nothing can sit unsubmitted.
 * Any step throwing ends the record `failed` with the error's code/message, writes it, notifies
 * once, and returns the record — `start` NEVER throws (a failed resolver cannot kill the tick).
 */
async function start({ record, repoRoot, commonDir, deps }) {
  const effects = deps || {};
  const tip12 = short12(record && record.tip);
  const prev = await readState(commonDir);
  let current = { ...record, state: 'starting', updatedAt: isoOf(Date.now()) };
  try {
    // Built from the record alone, so it is known before the session exists.
    // Plus the ONE cross-attempt fact — what the last attempt on this same job left behind
    // (its archive ref and why it stopped), read from the ledger when this process has one.
    const brief = briefFor(current, priorAttemptNoteOf(effects.ledger || null, [jobKey(current)]));
    // The spawn goes through the door — intent row, then prepareWorkspace → resolvePick →
    // createSession → bind (the exact order asserts), and a throwing step ends the row
    // `dropped/spawn_failed:<code>` before the failure below is recorded in resolver.json.
    const spawned = await spawnOneOff({
      family: 'fleet_resolver',
      workKind: 'sync_job',
      workKeys: [jobKey(current)],
      landingRoot: path.join(String(commonDir || ''), 'landing'),
      repoRoot,
      baseRef: current.base,
      worktreeName: worktreeNameFor(current.tip),
      branchName: current.branch,
      title: `fleet-sync: resolve ${tip12}`,
      label: `Resolving sync conflict with origin @ ${tip12}`,
      brief,
      agent: current.agent,
    }, {
      // Production wiring (lib/api/fleet.js) passes the ledger; a unit/integration test that drives
      // start() with fakes and no database omits it, and the door then only runs the effects.
      ledger: effects.ledger || null,
      effects,
      logger: console,
    });
    const pick = spawned.pick || {};
    current = {
      ...current,
      worktree: spawned.worktreePath || null,
      branch: spawned.branch || current.branch,
      model: pick.model ? pick.model : '',
      modelSource: pick.source ? pick.source : '',
      sessionId: spawned.ctmSessionId || null,
    };

    current = { ...current, state: 'resolving', updatedAt: isoOf(Date.now()) };
    await writeState(commonDir, stateWith(prev, current));
    return current;
  } catch (error) {
    const failed = { ...current, state: 'failed', reason: reasonOf(error), updatedAt: isoOf(Date.now()) };
    await writeState(commonDir, stateWith(prev, failed));
    try {
      if (typeof effects.notify === 'function') {
        await effects.notify({
          title: 'fleet sync resolver failed',
          body: `could not start the resolver for job ${failed.jobId}: ${failed.reason}`,
          sessionId: failed.sessionId || null,
        });
      }
    } catch { /* expected: the failure notice is itself best-effort — start() never throws */ }
    return failed;
  }
}

/**
 * The resolver's session is a one-off ATTEMPT, and its work item
 * (the sync job) just reached a terminal verdict — so the attempt ends here, with that verdict.
 *
 * `ledger.end`, not `beginEnd`: the resolver's decision IS the disposition (the sync settled → the
 * attempt landed; it gave up → the attempt is dropped), so routing it through `ending` would add a
 * tick of latency and a second decision point that has no more information than this one. The
 * reaper then closes the session (`oneoff_landed`/`oneoff_dropped`) and releases what is left.
 *
 * Best-effort and REPORTED: resolver.json is already the durable record, and the reaper's own
 * work-item step ends any attempt whose row was missed here.
 */
function endAttemptRow(record, result, deps) {
  const ledger = deps && deps.ledger;
  if (!ledger || typeof ledger.bySession !== 'function' || typeof ledger.end !== 'function') return;
  const sessionId = record && record.sessionId ? String(record.sessionId) : '';
  if (!sessionId) return;
  try {
    const row = ledger.bySession(sessionId);
    if (!row) return;
    ledger.end(row.id, {
      state: result.action === 'finish' ? 'landed' : 'dropped',
      reason: String(result.reason || result.action || 'resolver_done'),
    });
  } catch (error) {
    // REPORT: an attempt row that could not be ended is retried by the next tick's own decision (and
    // by the reaper's work-item check); the resolver's state file is already written, so no work item
    // is lost either way.
    console.warn(`[fleet-resolver] attempt for ${sessionId} not ended: ${(error && error.message) || error}`);
  }
}

/**
 * execute one `decide` result.
 *   start        → start(); the new record.
 *   finish/give_up → move `current` to `history` with that state, writeState;
 *                    give_up also notifies once.
 *   keep/none → nothing (the nudge path is gone, so a live `origin_moved` record is a
 *                  pure no-op — no prompt, no state write).
 */
async function apply({ decision, repoRoot, commonDir, deps } = {}) {
  const effects = deps || {};
  const result = decision || { action: 'none' };
  const prev = await readState(commonDir);

  if (result.action === 'start') {
    return start({ record: result.record, repoRoot, commonDir, deps: effects });
  }

  if (result.action === 'finish' || result.action === 'give_up') {
    const ended = result.record || {};
    const record = { ...ended, state: result.action === 'finish' ? 'done' : 'gave_up', updatedAt: isoOf(Date.now()) };
    const history = [record, ...(prev.history || [])].slice(0, HISTORY_LIMIT);
    await writeState(commonDir, { contract: CONTRACT, current: null, history });
    endAttemptRow(record, result, effects);
    if (result.action === 'give_up' && typeof effects.notify === 'function') {
      const paths = (Array.isArray(record.conflictPaths) ? record.conflictPaths : []).join(', ');
      await effects.notify({
        title: 'fleet sync needs you',
        body: `conflict in ${paths} on ${short12(record.tip)} — resolver ${result.reason}`,
        sessionId: record.sessionId || null,
      });
    }
    return record;
  }

  // `keep` (origin_moved) and `none` write nothing: the live record stays exactly as it is.
  return null;
}

module.exports = {
  CONTRACT,
  DEFAULT_RESOLVE_MAX_MINUTES,
  DEFAULT_RESOLVE_AGENT,
  HISTORY_LIMIT,
  resolverPath,
  jobKey,
  branchFor,
  worktreeNameFor,
  claimedBySession,
  readState,
  writeState,
  decide,
  start,
  apply,
  briefFor,
};
