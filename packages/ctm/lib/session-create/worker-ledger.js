'use strict';

// Worker budget ledger helpers: the per-generation terminal record journaled by markWorkerTerminal.
const { createRequestBudgetStore, buildTerminalRecord } = require('../model-proxy/request-budget-store');
const fs = require('node:fs');
const path = require('node:path');
const { baselineChanged, withIncompleteStreams } = require('./worker-observability');
const { isProxiedRecipe } = require('./worker-budget-setup');
const { LEASE_CEILING } = require('../model-proxy/request-budget');
const { nextStepFor } = require('../worker-failure-classify');
const { cliReportedCostUsd: _cliReportedCostUsd, taskSpend: _taskSpend } = require('./worker-task-spend');
const { releaseWorkerTmpRoot } = require('../worker-tmp-root');

// A stored failure written before next_step existed still owes the lead its next step.
// The status read fills it from the one table (code first, then class, then the budget reason)
// instead of re-deriving it at every reader; a failure that already carries one is untouched.
function _statusFailure(failure) {
  if (!failure || typeof failure !== 'object') return failure === undefined ? null : failure;
  if (typeof failure.next_step === 'string' && failure.next_step) return failure;
  return { ...failure, next_step: nextStepFor({ code: failure.code || '', klass: failure.class || '', reason: failure.budget?.reason ?? null }) };
}

// Journal writes are fire-and-forget; tests await terminalJournalSettled() to prove the record landed.
// Every path that can still produce a terminal journal/sentinel write registers here (the writes
// themselves, and the async step before a deferred stamp -- trackTerminalWork). A settled entry
// may have registered another (a deferred stamp starts its writes), so the settle loops until empty.
const _pendingTerminalJournalWrites = new Set();
async function terminalJournalSettled() {
  while (_pendingTerminalJournalWrites.size) await Promise.allSettled([..._pendingTerminalJournalWrites]);
}

// Track work that will (or may) start terminal writes when it settles; the caller keeps its own
// promise and its rejection disposition -- the tracked copy only observes settlement (never rejects).
function trackTerminalWork(promise) {
  const tracked = Promise.allSettled([promise]).finally(() => _pendingTerminalJournalWrites.delete(tracked));
  _pendingTerminalJournalWrites.add(tracked);
  return promise;
}

// The lease a generation ran under: the failure's budget record, else the guard-persisted runtime lease; null for a proxyless worker.
function _lease(failure, runtime) {
  const b = failure && failure.budget;
  if (b && Number.isInteger(b.lease)) return { current: b.lease, ceiling: Number.isInteger(b.lease_ceiling) ? b.lease_ceiling : null };
  const l = runtime && runtime.lease;
  if (l && Number.isInteger(l.lease)) return { current: l.lease, ceiling: Number.isInteger(l.ceiling) ? l.ceiling : null };
  return null;
}

function _generationStartMs(row, runtime, generation) {
  const receipts = Array.isArray(runtime && runtime.continuations) ? runtime.continuations : [];
  for (let i = receipts.length - 1; i >= 0; i--) {
    const item = receipts[i];
    if (item && Number(item.generation) === generation) {
      const ms = Date.parse(item.processStartingAt);
      if (Number.isFinite(ms)) return ms;
    }
  }
  if (generation === 1) {
    const ms = Date.parse(row && row.created_at);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

function _warn(err) {
  console.warn(`[delegate-worker] terminal record not journaled (${(err && (err.code || err.message)) || 'error'})`);
}

// The terminal sentinel lives next to the report, under the same traversal guard as the report/last-message paths.
function terminalPathForSession(deps, ctmSessionId) {
  return terminalPathInDataDir(deps.getDataDir(), ctmSessionId);
}

function terminalPathInDataDir(dataDir, ctmSessionId) {
  return terminalPathInReportsDir(path.resolve(dataDir, 'worker-reports'), ctmSessionId);
}

function terminalPathInReportsDir(reportsDir, ctmSessionId) {
  const resolved = path.resolve(reportsDir, `${ctmSessionId}.terminal.json`);
  if (resolved !== reportsDir && !resolved.startsWith(reportsDir + path.sep)) {
    throw Object.assign(new Error('ctm_session_id resolves outside the worker-reports directory'), { code: 'session_invalid', status: 400 });
  }
  return resolved;
}

// Sentinel IO is async (fs.promises) and tracked like the journal write so tests can await it.
const _sentinelPresent = new Set();
function _track(promise) {
  const tracked = promise.finally(() => _pendingTerminalJournalWrites.delete(tracked));
  _pendingTerminalJournalWrites.add(tracked);
  return tracked;
}

// reportPath is the already-guarded report path; the sentinel is its sibling. With
// beforeGeneration, a sentinel whose generation is that one or newer (the new process already
// stopped) is kept; an unreadable one is treated as stale.
function removeTerminalSentinel(reportPath, ctmSessionId, { beforeGeneration = null } = {}) {
  const file = terminalPathInReportsDir(path.dirname(path.resolve(reportPath)), ctmSessionId);
  return _track((async () => {
    if (beforeGeneration != null) {
      let generation = null;
      try { generation = Number(JSON.parse(await fs.promises.readFile(file, 'utf8')).generation); }
      catch { generation = null; /* expected: a missing or unreadable sentinel is stale */ }
      if (Number.isFinite(generation) && generation >= beforeGeneration) return;
    }
    _sentinelPresent.delete(ctmSessionId);
    await fs.promises.unlink(file);
  })().catch((err) => {
    if (err && err.code !== 'ENOENT') console.warn(`[delegate-worker] terminal sentinel not removed (${err.code || 'error'})`);
  }));
}

// the ONE pure
// predicate both the status reader (delegate-worker/parts/01-read-worker.js) and this sentinel
// writer share, so the two lead-facing channels cannot drift. A generation is FINALIZED iff its
// budget snapshot says phase 'finalizing' at the SAME generation, and
// its final answer is the Codex last-message file's presence or a non-empty trimmed finalText. A
// report file written before finalization can never have been updated after it (the finalizing
// request carries tool_choice: none), so an existing report is superseded by that answer.
// Returns 'finalization' | 'final_answer' | null; NEVER throws (a malformed runtime reads as "not
// superseded"). TWO ways a present report file is superseded, both of which require a final answer:
//
//   'finalization'  -- the request-limit fence. Reliable only when the budget phase is
//                      current, and the row's `requestBudget` is a LAGGING copy of the proxy's live
//                      snapshot (only a guard tick or a proxy-fetching status read persists it), so at
//                      the exit instant -- and at the base status read that runs before the fresher
//                      proxy fetch -- it can still read 'working' for a generation that finalized.
// lag is why such a worker
//                      came back null from here and report_source 'report' from the reader.
//   'final_answer'  -- the mtime rule (provider-neutral): the worker EXITED with a non-empty final
//                      answer, and the report file was last written BEFORE this generation's last
//                      provider request started, so the worker cannot have touched it in its final
//                      turn. Needs no budget snapshot at all.
function reportSupersededBy({ runtime, generation, reportPresent, lastMessagePresent, finalText, reportMtimeMs, lastRequestStartedAtMs, exited = true } = {}) {
  try {
    if (!reportPresent) return null;
    const hasFinalText = lastMessagePresent === true || (typeof finalText === 'string' && finalText.trim() !== '');
    if (!hasFinalText) return null;
    const rb = runtime && runtime.requestBudget;
    if (rb && rb.phase === 'finalizing' && Number(rb.generation) === Number(generation || 1)) return 'finalization';
    if (exited === true && Number.isFinite(reportMtimeMs) && Number.isFinite(lastRequestStartedAtMs)
      && reportMtimeMs < lastRequestStartedAtMs) return 'final_answer';
    return null;
  } catch {
    return null; /* expected: a malformed runtime/budget is "not superseded", never a read failure */
  }
}

// The wall-clock ms at which this generation's LAST provider request began, or null when the runtime
// cannot say. The request budget's live snapshot carries no per-request start time, so it is derived
// from the last observed provider activity (`runtime.lastActivityAt`, stamped on the final Claude
// assistant/result line -- i.e. the request's end) minus that request's own `durationMs`. A future
// snapshot that states the start explicitly wins when present. PURE; never throws.
function lastProviderRequestStartMs(runtime) {
  try {
    const rb = runtime && runtime.requestBudget;
    const explicit = Number(rb && rb.lastRequestStartedAt);
    if (Number.isFinite(explicit) && explicit > 0) return explicit;
    const activity = Number(runtime && runtime.lastActivityAt);
    const duration = Number(rb && rb.lastRequest && rb.lastRequest.durationMs);
    if (Number.isFinite(activity) && activity > 0 && Number.isFinite(duration) && duration >= 0) return activity - duration;
    return null;
  } catch {
    return null; /* expected: a malformed runtime has no request start, never a read failure */
  }
}

function writeTerminalSentinel({ ctmSessionId, row, recipe, runtime, observer, terminalStatus, failure, nowMs, dataDir }, tmpRoot = null) {
  try {
    const file = terminalPathInDataDir(dataDir, ctmSessionId);
    const liveTurns = Number.isInteger(runtime?.turns) ? runtime.turns : (observer ? Number(observer.count || 0) : null);
    const fields = ledgerStatusFields({ runtime, row, recipe, liveTurns, failure, status: String(terminalStatus || '') });
    const b = failure && failure.budget;
    const reportFile = path.resolve(dataDir, 'worker-reports', `${ctmSessionId}.md`);
    const body = {
      v: 1, ctm_session_id: ctmSessionId, generation: Number(row.generation || 1), status: String(terminalStatus || ''),
      failure: failure ? {
        class: failure.class || '', code: failure.code || '', resumable: failure.resumable === true,
        // The sentinel carries the failure's next_step, filled from the table when the
        // failure object predates it, so a lead reading the terminal file knows what to do next.
        next_step: typeof failure.next_step === 'string' && failure.next_step
          ? failure.next_step
          : nextStepFor({ code: failure.code || '', klass: failure.class || '', reason: b?.reason ?? null }),
        budget: b && typeof b === 'object' ? { kind: b.kind ?? null, limit: b.limit ?? null, used: b.used ?? null, unit: b.unit ?? null, lease: b.lease ?? null, lease_ceiling: b.lease_ceiling ?? null, reason: b.reason ?? null } : null,
        // The sentinel names the exit facts (code/signal/kill_reason)
        // so a lead reading the terminal file sees WHY the worker died, not just that it did.
        exit: failure.exit && typeof failure.exit === 'object' ? { code: failure.exit.code ?? null, signal: failure.exit.signal ?? null, kill_reason: failure.exit.kill_reason ?? null } : null,
      } : null,
      // The same task-scoped counts as the status surface (task_turns_so_far is gone).
      task_requests_so_far: fields.task_requests_so_far, task_output_tokens_so_far: fields.task_output_tokens_so_far,
      lease: _sentinelLease(failure, runtime, recipe, fields),
      report_present: false,
      // 'finalization' | 'final_answer' when the report file exists but this
      // generation's final answer supersedes it (the shared predicate above), else null. Computed in
      // the async write below, beside report_present, from the same file probes -- the sentinel writer
      // already uses fs.promises, so no sync fs and no main-thread-lint exemption is needed.
      report_superseded: null, at_ms: nowMs,
      // The outcome of releasing this worker's private TMPDIR root
      // (lib/worker-tmp-root.js), released by recordTerminal as it writes THIS record. The
      // sentinel body is where it lands durably: safeReceiptEvidence (worker-observability.js:469)
      // keeps only its listed number/string keys, so an object dropped into the receipt evidence
      // would not survive.
      ...(tmpRoot && typeof tmpRoot === 'object'
        ? { tmp_root: { removed: tmpRoot.removed === true, reason: String(tmpRoot.reason || '') } }
        : {}),
    };
    const write = (async () => {
      const reportStat = await fs.promises.stat(reportFile).then((s) => s, () => null);
      body.report_present = !!reportStat;
      // The Codex final answer lives in the sibling `<id>.last.md` (resolve-launch-params.js); a
      // present, non-empty file is what the reader's own probe treats as lastMessagePresent.
      const lastMessageFile = path.resolve(dataDir, 'worker-reports', `${ctmSessionId}.last.md`);
      const lastMessagePresent = await fs.promises.stat(lastMessageFile).then((s) => s.isFile() && s.size > 0, () => false);
      body.report_superseded = reportSupersededBy({
        runtime, generation: Number(row.generation || 1), reportPresent: body.report_present, lastMessagePresent, finalText: runtime?.finalText,
        // The mtime rule's two inputs: the report file's own last-write time and the moment this
        // generation's last provider request began. Both come from the SAME row runtime the reader
        // uses, so the sentinel and the reader cannot drift.
        reportMtimeMs: reportStat ? Number(reportStat.mtimeMs) : null,
        lastRequestStartedAtMs: lastProviderRequestStartMs(runtime),
        exited: true,
      });
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      await fs.promises.writeFile(tmp, JSON.stringify(body), { mode: 0o600 });
      await fs.promises.rename(tmp, file);
      _sentinelPresent.add(ctmSessionId);
    })().catch((err) => console.warn(`[delegate-worker] terminal sentinel not written (${(err && (err.code || err.message)) || 'error'})`));
    _track(write);
  } catch (err) {
    console.warn(`[delegate-worker] terminal sentinel not written (${(err && (err.code || err.message)) || 'error'})`);
  }
}

function recordTerminal(args) {
  // RecordTerminal is the ONE sink every worker terminal stamp reaches (PTY
  // exit via delegate-worker.js retireWorkerOnExit -> markWorkerTerminal, memda_stop_worker, and the
  // boot retire), so it is where the worker's private TMPDIR root (lib/worker-tmp-root.js) is
  // released. Only the record-writing call releases (`first` = markWorkerTerminal's
  // `'terminal_at' in patch`): a repeat call for an already-terminal row must not delete a root a
  // resume has since recreated for the NEXT generation, and the generation fence in
  // markWorkerTerminal already keeps a stale generation's exit away from both this call and that
  // row. releaseWorkerTmpRoot never throws -- every refusal comes back as `{ removed, reason }` --
  // so cleanup can never fail the terminal record.
  // `args.workerTmpRoot` ({ parent, fsImpl }) is the test seam and is passed through verbatim;
  // production passes nothing, so the module's own defaults (this instance's /tmp/ctmworkers<uid>/I<8 hex> + the real fs)
  // apply.
  const tmpRoot = args.first ? releaseWorkerTmpRoot(args.ctmSessionId, args.workerTmpRoot) : null;
  if (args.first) { writeTerminalSentinel(args, tmpRoot); journalTerminal(args); }
  const f = args.failure; const b = f && f.budget;
  const lease = _lease(f, args.runtime);
  return {
    // Flat numerics: this spread becomes the terminal receipt's evidence (safeReceiptEvidence keeps numbers and strings only).
    terminal_code: f?.code || '', lease: lease ? lease.current : null, lease_ceiling: lease ? lease.ceiling : null, budget_reason: typeof b?.reason === 'string' ? b.reason : null,
    budget_used: Number.isFinite(b?.used) ? b.used : null, budget_limit: Number.isFinite(b?.limit) ? b.limit : null,
    // The release outcome. NOTE: safeReceiptEvidence (worker-observability.js:469) keeps only
    // its listed number/string keys, so this object is NOT part of the persisted receipt evidence;
    // the durable copy is the terminal sentinel body written just above (`tmp_root`).
    tmp_root: tmpRoot && typeof tmpRoot === 'object'
      ? { removed: tmpRoot.removed === true, reason: String(tmpRoot.reason || '') }
      : null,
  };
}

function journalTerminal({ ctmSessionId, row, recipe, runtime, observer, snapshot, progressRecord, terminalStatus, failure, nowMs, dataDir }) {
  try {
    const generation = Number(row.generation || 1);
    const startMs = _generationStartMs(row, runtime, generation);
    const profileValues = recipe.executionProfile?.values;
    const record = buildTerminalRecord({
      generation, at: nowMs,
      unit: row.agent === 'codex' ? 'request' : 'turn',
      turns: row.agent === 'codex' ? null : (Number.isInteger(runtime.turns) ? runtime.turns : (observer ? Number(observer.count || 0) : null)),
      providerRequests: runtime.requestBudget?.requestCount,
      outputTokens: runtime.requestBudget?.knownOutputTokens,
      durationMs: startMs != null ? Math.max(0, Math.round(nowMs - startMs)) : null,
      status: String(terminalStatus || ''),
      failureClass: failure?.class || '',
      terminalCode: failure?.code || failure?.budget?.kind || '',
      extension: _lease(failure, runtime)?.current ?? 1, // the generation's final lease
      limits: profileValues && typeof profileValues === 'object' ? {
        maxTurns: profileValues.maxTurns, maxProviderRequests: profileValues.maxProviderRequests,
        maxOutputTokensTotal: profileValues.maxOutputTokensTotal, deadlineMs: profileValues.deadlineMs,
      } : null,
      writeToolCalls: observer?.writerActions,
      filesChanged: snapshot?.filesChanged, linesAdded: snapshot?.linesAdded, linesRemoved: snapshot?.linesRemoved,
      baselineChanged: progressRecord ? baselineChanged(progressRecord) : null,
      toolCounts: observer?.toolCounts,
    });
    const store = createRequestBudgetStore({ identity: { ctmSessionId, generation }, dataDir });
    const write = store.append(record).catch(_warn).finally(() => _pendingTerminalJournalWrites.delete(write));
    _pendingTerminalJournalWrites.add(write);
  } catch (err) {
    _warn(err);
  }
}

/**
 * The one object a lead reads to decide a resume.
 * base is the recipe's requestPolicy (base per lease); counts are TASK totals (carry + live), null when unknown.
 */
function leaseHeadroom({ current, ceiling, renewals = [], base, taskRequests, taskOutputTokens }) {
  const baseReq = base && Number.isSafeInteger(base.maxProviderRequests) ? base.maxProviderRequests : null;
  const baseOut = base && Number.isSafeInteger(base.maxOutputTokensTotal) ? base.maxOutputTokensTotal : null;
  const hr = baseReq !== null && Number.isSafeInteger(taskRequests) ? Math.max(0, baseReq * ceiling - taskRequests) : null;
  const ho = baseOut !== null && Number.isSafeInteger(taskOutputTokens) ? Math.max(0, baseOut * ceiling - taskOutputTokens) : null;
  return {
    current, ceiling, renewals: Array.isArray(renewals) ? renewals : [], scope: 'task',
    base_requests: baseReq, base_output_tokens: baseOut,
    task_requests: Number.isSafeInteger(taskRequests) ? taskRequests : null,
    task_output_tokens: Number.isSafeInteger(taskOutputTokens) ? taskOutputTokens : null,
    headroom_requests: hr, headroom_output_tokens: ho,
    // null when either dimension is unknown; a resume at the ceiling is accepted iff both are > 0
    resume_accepted: hr === null || ho === null ? null : (hr > 0 && ho > 0),
  };
}

// Current generation's lease: the guard-persisted one, else lease 1 for a proxied worker; null for a proxyless one.
// The lease covers the whole task; a resume never uses one -- headroom is what a lead reads.
function statusLease(runtime, recipe) {
  if (!isProxiedRecipe(recipe)) return null;
  const l = runtime && runtime.lease;
  const base = recipe.requestPolicy || null;
  const carryReq = Number.isInteger(runtime?.taskCarry?.priorRequests) ? runtime.taskCarry.priorRequests : 0;
  const carryOut = Number.isInteger(runtime?.taskCarry?.priorOutputTokens) ? runtime.taskCarry.priorOutputTokens : 0;
  const liveReq = runtime?.requestBudget?.requestCount, liveOut = runtime?.requestBudget?.knownOutputTokens;
  return leaseHeadroom({
    current: l && Number.isInteger(l.lease) ? l.lease : 1,
    ceiling: l && Number.isInteger(l.ceiling) ? l.ceiling : LEASE_CEILING,
    renewals: l && Array.isArray(l.renewals) ? l.renewals : [],
    base,
    taskRequests: Number.isInteger(liveReq) ? carryReq + liveReq : null,
    taskOutputTokens: Number.isInteger(liveOut) ? carryOut + liveOut : null,
  });
}

// The terminal sentinel carries the same headroom object as the status surface (null for a proxyless worker).
function _sentinelLease(failure, runtime, recipe, fields) {
  const l = _lease(failure, runtime);
  if (!l) return null;
  return leaseHeadroom({
    current: l.current, ceiling: l.ceiling ?? LEASE_CEILING, renewals: runtime?.lease?.renewals,
    base: recipe?.requestPolicy || null,
    taskRequests: fields.task_requests_so_far, taskOutputTokens: fields.task_output_tokens_so_far,
  });
}

const _TERMINAL_STATUSES = new Set(['failed', 'exited', 'report_ready']);

function ledgerStatusFields({ runtime, row, recipe, liveTurns, failure, status, dataDir, ctmSessionId }) {
  const isCodex = row?.agent === 'codex' || recipe?.agent === 'codex';
  const unit = isCodex ? 'request' : 'turn';
  const prior = Array.isArray(runtime?.generations) ? runtime.generations : [];
  const rows = prior.map((g) => ({
    generation: g.generation, unit: g.unit || unit, turns: Number.isInteger(g.turns) ? g.turns : null,
    terminal_code: g.terminalCode || '', lease: Number.isInteger(g.lease) ? g.lease : null,
    requests: Number.isInteger(g.requestBudget?.requestCount) ? g.requestBudget.requestCount : null,
  }));
  const currentRequests = runtime?.requestBudget?.requestCount;
  rows.push({
    generation: Number.isInteger(row?.generation) && row.generation > 0 ? row.generation : 1, unit,
    turns: Number.isInteger(liveTurns) ? liveTurns : null, terminal_code: failure?.code || '', lease: _lease(failure, runtime)?.current ?? null,
    requests: Number.isInteger(currentRequests) ? currentRequests : null,
  });
  let terminalPath = null;
  if (dataDir && ctmSessionId) { try { terminalPath = terminalPathInDataDir(dataDir, ctmSessionId); } catch { terminalPath = null; /* expected: an invalid id has no sentinel path */ } }
  const proxied = isProxiedRecipe(recipe);
  // Task-scoped requests/output-tokens and spend. The counts combine the
  // carry a resume minted with (taskCarry) and this generation's live snapshot; a proxyless
  // worker has no proxy budget, so both stay null. Spend is display-only (spend-never-enforced).
  const carryRequests = Number.isInteger(runtime?.taskCarry?.priorRequests) ? runtime.taskCarry.priorRequests : 0;
  const carryTokens = Number.isInteger(runtime?.taskCarry?.priorOutputTokens) ? runtime.taskCarry.priorOutputTokens : 0;
  const liveCount = runtime?.requestBudget?.requestCount;
  const liveTokens = runtime?.requestBudget?.knownOutputTokens;
  const taskRequests = proxied
    ? (Number.isInteger(liveCount) ? carryRequests + liveCount : null)
    : null;
  const taskTokens = proxied
    ? (Number.isInteger(liveTokens) ? carryTokens + liveTokens : null)
    : null;
  const spend = _taskSpend(runtime, proxied);
  return {
    ...(terminalPath ? { terminal_path: terminalPath, terminal_present: _TERMINAL_STATUSES.has(status) && _sentinelPresent.has(ctmSessionId) } : {}),
    // The status surface's failure, with a next_step filled for rows stored before it
    // existed. This key follows (and so overrides) getWorkerStatus's own `failure` in the
    // spread at the call site, so every status read shows failure.next_step without
    // delegate-worker.js growing a line.
    failure: _statusFailure(failure),
    spend,
    cli_reported_cost_usd: _cliReportedCostUsd(runtime),
    request_budget: withIncompleteStreams(runtime, runtime?.requestBudget || null),
    task_requests_so_far: taskRequests,
    task_output_tokens_so_far: taskTokens,
    lease: statusLease(runtime, recipe),
    // The lead posture this worker was launched/resumed under -- the status
    // echo of the sandbox parity contract (null for a recipe with no stored posture).
    // A confined posture's `reason` is copied when it is a string
    // (absent otherwise), so the confinement is auditable from the record, never only a log.
    lead_posture: recipe && recipe.leadPosture && typeof recipe.leadPosture === 'object' ? {
      source: typeof recipe.leadPosture.source === 'string' ? recipe.leadPosture.source : null,
      sandbox: typeof recipe.leadPosture.sandbox === 'string' ? recipe.leadPosture.sandbox : null,
      network: recipe.leadPosture.network === 'on' || recipe.leadPosture.network === 'off' ? recipe.leadPosture.network : null,
      cwd: typeof recipe.leadPosture.cwd === 'string' ? recipe.leadPosture.cwd : null,
      ...(typeof recipe.leadPosture.reason === 'string' ? { reason: recipe.leadPosture.reason } : {}),
    } : null,
    generations: rows.map(({ generation, unit: u, turns, terminal_code, lease }) => ({ generation, unit: u, turns, terminal_code, lease })),
  };
}

module.exports = { terminalPathForSession, removeTerminalSentinel, recordTerminal, journalTerminal, terminalJournalSettled, trackTerminalWork, ledgerStatusFields, leaseHeadroom, reportSupersededBy, lastProviderRequestStartMs, taskSpend: _taskSpend };
