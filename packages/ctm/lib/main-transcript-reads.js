'use strict';

// Main orchestration only: transcript metadata is resolved in the existing read pool. Creating the
// boundary performs no IO; supplied closures capture the server's current DB path/timeout policy.
const { getReadPoolOp } = require('./read-pool-op-registry');
const { OWNER_STATES } = require('./codex-thread-ownership');
const path = require('node:path');

function unavailable() {
  return Object.assign(new Error('Transcript metadata is unavailable; retry shortly'), {
    code: 'READ_POOL_UNAVAILABLE', statusCode: 503,
  });
}

const STATES = new Set(['plain', 'archived', 'trashed', 'missing', 'error']);

// A selected Codex restore target is exactly three nonempty strings; this module holds no
// ownership policy
// of its own, it only refuses to translate a classification it does not understand
// (lib/codex-thread-ownership.js#OWNER_STATES).
const RESTORE_TARGET_KEYS = ['ctmSessionId', 'agentSessionId', 'resumeSessionId'];
const CODEX_OWNER_STATES = new Set(OWNER_STATES);

// The hook-sourced Codex telemetry link is a single attempt (lib/telemetry-receiver.js
// stores the token before the link, so a later hook cannot re-try), and that attempt is lost when
// the session's launch plan moves under the prepare (a boot restore re-planning it) or when the
// read pool cannot answer. The tab then keeps agentSessionId null for its lifetime. A bounded
// retry chain per session+thread restores the observation without changing the caller's latency:
// the caller still receives the FIRST attempt's promise.
const CODEX_TELEMETRY_LINK_RETRY_DELAYS_MS = Object.freeze([500, 2000, 5000, 15000, 30000, 60000]);
// Retryable: `stale` (the launch plan moved under the prepare), `unavailable` (the preparation
// rejected, e.g. READ_POOL_UNAVAILABLE) and `not_found` (the preparation resolved nothing to
// link yet). Terminal: `blocked` (another CTM session owns the thread), `missing_rollout` (the
// rollout materializer owns that case) and any other status.
const CODEX_TELEMETRY_LINK_RETRY_STATUSES = new Set(['stale', 'unavailable', 'not_found']);
const CODEX_TELEMETRY_LINK_ERROR_STATUS = 'error';

function codexTelemetryLinkRetryable(status) {
  return status === CODEX_TELEMETRY_LINK_ERROR_STATUS || CODEX_TELEMETRY_LINK_RETRY_STATUSES.has(status);
}

function validRow(row, requested) {
  return row && typeof row === 'object' && requested.has(row.path)
    && typeof row.exists === 'boolean' && STATES.has(row.state)
    && row.exists === (row.state !== 'missing' && row.state !== 'error')
    && row.size >= 0
    && ['size', 'mtimeMs', 'birthtimeMs'].every((key) => Number.isFinite(row[key]));
}

function createMainTranscriptReads({ runReadPoolOp, getDbPath, getTimeoutMs,
  getHomeDir = () => '', getClaudeConfigDir = () => '', getResolveTimeoutMs = getTimeoutMs,
  getSession, getLiveSessionIds = () => [], applyCodexLink, reportError = () => {} }) {
  async function listClaudeProjectDirectoryNames() {
    try {
      const result = await runReadPoolOp('resolveSessionFiles', {
        dbPath: getDbPath(), homeDir: getHomeDir(), listClaudeProjectDirectoryNames: true,
      }, { timeoutMs: getResolveTimeoutMs(), heavy: true });
      const names = result?.projectDirectoryNames;
      if (!Array.isArray(names) || new Set(names).size !== names.length
          || names.some((name) => typeof name !== 'string' || !name || name === '.' || name === '..'
            || name.includes('\0') || path.basename(name) !== name)) throw unavailable();
      return names;
    } catch {
      // expected: attach must defer unknown directory preparation, never discover on main
      throw unavailable();
    }
  }
  async function observeClaudeWatcher(input) {
    try {
      const result = await runReadPoolOp('parseSessionMetaBatch', {
        ...input, dbPath: getDbPath(), homeDir: getHomeDir(), claudeConfigDir: getClaudeConfigDir(),
      }, { timeoutMs: getTimeoutMs(), heavy: true });
      const row = result?.results?.[0];
      const observation = row?.observation;
      const validStat = (stat) => stat && typeof stat.exists === 'boolean' && STATES.has(stat.state)
        && stat.state !== 'error' && stat.exists === (stat.state !== 'missing')
        && ['size', 'mtimeMs', 'birthtimeMs'].every((key) => Number.isFinite(stat[key])) && stat.size >= 0;
      if (!Array.isArray(result?.results) || result.results.length !== 1 || row.filePath !== input.items?.[0]?.filePath
          || typeof row.projectPath !== 'string' || !row.projectPath || observation?.available !== true
          || !validStat(observation.live) || !observation.live.exists || !validStat(observation.bak)
          || typeof observation.bak.path !== 'string' || !observation.bak.path
          || !Number.isFinite(observation.fileSize) || observation.fileSize !== observation.live.size + observation.bak.size
          || observation.compactBakSize !== observation.bak.size || typeof observation.modifiedAt !== 'string'
          || !Array.isArray(observation.verifiedCandidateIds) || observation.verifiedCandidateIds.some((id) => typeof id !== 'string')
          || (observation.predecessorAgentId !== null && typeof observation.predecessorAgentId !== 'string')) return null;
      return row;
    } catch {
      // expected: optional watcher metadata skips unknown observations; it never source-reads on main
      return null;
    }
  }

  async function prepareProjectEntries(items) {
    try {
      if (!Array.isArray(items)) throw unavailable();
      const prepared = [];
      const maxRows = getReadPoolOp('statTranscripts').maxRows;
      for (let start = 0; start < items.length; start += maxRows) {
        const batch = items.slice(start, start + maxRows);
        const result = await runReadPoolOp('parseSessionMetaBatch', {
          projectEntries: batch, dbPath: getDbPath(), homeDir: getHomeDir(), claudeConfigDir: getClaudeConfigDir(),
        }, { timeoutMs: getTimeoutMs(), heavy: true });
        if (!Array.isArray(result?.projects) || result.projects.length !== batch.length
            || result.projects.some((row, index) => !row || row.projectEntry !== batch[index].projectEntry
              || typeof row.projectPath !== 'string' || !row.projectPath.trim())) throw unavailable();
        prepared.push(...result.projects);
      }
      return prepared;
    } catch {
      // expected: a required rules listing never presents unknown paths as an empty fresh list
      throw unavailable();
    }
  }
  async function prepareCodexLink(input) {
    try {
      const result = await runReadPoolOp('findCodexThreadForSession', {
        ...input, dbPath: getDbPath(), homeDir: getHomeDir(),
      }, { timeoutMs: getResolveTimeoutMs(), heavy: true });
      const statuses = ['found', 'unknown_thread', 'state_db_unavailable', 'rollout_missing', 'invalid_id', 'not_found'];
      if (!result || !statuses.includes(result.status) || typeof result.known !== 'boolean'
          || (result.thread !== null && (!result.thread || typeof result.thread.id !== 'string' || !result.thread.id))
          || (result.resolved !== null && (!result.resolved || typeof result.resolved.agentSessionId !== 'string'
            || !result.resolved.agentSessionId || typeof result.resolved.rolloutPath !== 'string'))) throw unavailable();
      return result;
    } catch {
      // expected: required hydration never substitutes a main-thread source lookup
      throw unavailable();
    }
  }

  function restoreIdentityRejection(reason) {
    try {
      reportError(Object.assign(new Error(`Codex restore identity rejected: ${reason}`), {
        code: 'CTM_CODEX_RESTORE_IDENTITY_MISMATCH',
      }));
    } catch {
      // The reported reason is bounded (no ids, paths or transcript text); a failing reporter is
      // visible here while the caller still receives the unavailable failure returned below.
      console.error('[main-transcript-reads] CODEX_RESTORE_IDENTITY_REPORTER_FAILED');
    }
    return unavailable();
  }

  // A Codex choice taken from agent_sessions is copied in as {agentSessionId, resumeSessionId}
  // and re-prepared through the EXISTING exact operation (threadId) -- never through cwd/time
  // discovery, which returns the nearer rollout in the same cwd. A reply that does not match the
  // selection is unavailable: the caller defers, it never launches another conversation.
  async function prepareCodexRestoreLink(input = {}) {
    const target = input && typeof input === 'object' ? input : {};
    const invalidKey = RESTORE_TARGET_KEYS.find((key) => typeof target[key] !== 'string' || !target[key].trim());
    if (invalidKey) throw restoreIdentityRejection(`invalid_target_${invalidKey}`);
    const { ctmSessionId, agentSessionId, resumeSessionId } = target;
    const result = await prepareCodexLink({
      ctmSessionId, threadId: resumeSessionId,
      liveAgentSessionId: agentSessionId, liveCtmSessionIds: getLiveSessionIds(),
    });
    // No known target: no recovered link, and no heuristic call to rediscover one.
    if (!result.known) return { recoveredCodex: null };
    const resolved = result.resolved;
    if (!resolved || typeof resolved !== 'object' || typeof resolved.agentSessionId !== 'string'
        || !resolved.agentSessionId) throw restoreIdentityRejection('missing_resolved');
    // Exact preparation always emits a string alias ('' when the canonical rollout id is already
    // the CLI target). A falsy non-string (0/false/null) is malformed worker output, never a
    // canonical self-resume, so it is refused before the effective resume id is compared -- the
    // `||` fallback below would otherwise silently accept it.
    if (typeof resolved.providerResumeId !== 'string') throw restoreIdentityRejection('malformed_alias');
    if (resolved.agentSessionId !== agentSessionId) throw restoreIdentityRejection('canonical_mismatch');
    if ((resolved.providerResumeId || resolved.agentSessionId) !== resumeSessionId) throw restoreIdentityRejection('resume_mismatch');
    const thread = result.thread || null;
    if (thread && (typeof thread.id !== 'string' || thread.id !== resumeSessionId)) throw restoreIdentityRejection('thread_mismatch');
    // The owner observation is translated, never spread: exact preparation names the requester's
    // own id even for a non-blocking result, while the legacy recoveredCodex contract carries an
    // owner only for a block and reclaim only for a self-link.
    const ownership = resolved.ownership;
    if (!ownership || typeof ownership !== 'object' || Array.isArray(ownership)
        || !CODEX_OWNER_STATES.has(ownership.state)
        || typeof ownership.ownerCtmSessionId !== 'string') throw restoreIdentityRejection('malformed_ownership');
    // Known state-only preparation (no thread row) keeps the existing exact-API policy: the
    // identity is the CLI target, the source stays empty -- it is never borrowed from elsewhere.
    const selectedThread = thread || { id: resumeSessionId };
    if (ownership.state === 'owned_by_other') {
      if (!ownership.ownerCtmSessionId) throw restoreIdentityRejection('malformed_ownership');
      return { recoveredCodex: { ...resolved, thread: selectedThread, blocked: true,
        reason: 'agent-owned-by-other-ctm', ownerCtmSessionId: ownership.ownerCtmSessionId } };
    }
    const selfLinked = ownership.state === 'self_linked';
    return { recoveredCodex: { ...resolved, thread: selectedThread, reclaim: selfLinked,
      ownerCtmSessionId: selfLinked ? '' : undefined } };
  }

  function beginPreparedCodexLink(id, session, source, prepare) {
    const captured = {
      provider: session._providerId, agent: session._claudeSessionId, resume: session._providerResumeId,
      generation: Number(session._launchPlanGeneration || 0), cmd: session.cmd, cwd: session.cwd,
      model: session.model_id, createdAt: session.createdAt, liveIds: getLiveSessionIds(),
    };
    const initialOwner = getSession(id) === session;
    let outer;
    outer = Promise.resolve().then(async () => {
      const prepared = await prepare(captured);
      if (!initialOwner || getSession(id) !== session || session._providerId !== captured.provider
          || session._claudeSessionId !== captured.agent || session._providerResumeId !== captured.resume
          || Number(session._launchPlanGeneration || 0) !== captured.generation
          || session.cmd !== captured.cmd || session.cwd !== captured.cwd || session._agentMappingPromise !== outer) {
        return { linked: false, status: 'stale' };
      }
      const { thread, resolved, skipStatus } = prepared;
      if (skipStatus) return { linked: false, status: skipStatus, thread, resolved };
      if (!applyCodexLink(id, session, thread, source, resolved)) return { linked: false, status: 'blocked', thread, resolved };
      const ownerPromise = session._agentMappingPromise;
      if (!ownerPromise || ownerPromise === outer || typeof ownerPromise.then !== 'function') {
        throw new Error('Codex link did not install its durable owner promise');
      }
      const published = {
        provider: session._providerId, agent: session._claudeSessionId, resume: session._providerResumeId,
        generation: Number(session._launchPlanGeneration || 0), cmd: session.cmd, cwd: session.cwd,
      };
      await ownerPromise;
      // The write already admitted by the linker may finish after this lifetime was superseded.
      // Keep its optimistic publication/write, but never acknowledge a stale link to restore.
      if (getSession(id) !== session || session._providerId !== published.provider
          || session._claudeSessionId !== published.agent || session._providerResumeId !== published.resume
          || Number(session._launchPlanGeneration || 0) !== published.generation
          || session.cmd !== published.cmd || session.cwd !== published.cwd || session._agentMappingPromise !== ownerPromise) {
        return { linked: false, status: 'stale' };
      }
      return { linked: true, status: 'linked', thread, resolved };
    });
    session._agentMappingPromise = outer;
    outer.catch((error) => {
      try { reportError(error, source); }
      catch {
        // Reporter failure is visible, while private paths and the detached rejection stay out
        // of this diagnostic. The caller still receives the original owner/preparation error.
        console.error('[main-transcript-reads] CODEX_LINK_REPORTER_FAILED');
      }
    });
    return outer;
  }

  function queueCodexLink(id, session, { kind, threadId, source } = {}) {
    return beginPreparedCodexLink(id, session, source, async (captured) => {
      if (!['resume', 'detect', 'telemetry', 'materialize'].includes(kind)) throw new TypeError('Invalid Codex link kind');
      const result = await prepareCodexLink({
        ctmSessionId: id, liveAgentSessionId: captured.agent || '', liveCtmSessionIds: captured.liveIds,
        cwd: captured.cwd || '', createdAtMs: captured.createdAt, maxDelaySec: 300,
        ...(kind === 'detect' ? {} : { threadId }),
        ...(kind === 'telemetry' ? { includeModelTruth: true } : {}),
      });
      let thread = result.thread;
      if (kind === 'materialize' && !result.resolved?.rolloutPath) return { ...result, skipStatus: 'missing_rollout' };
      if (!thread && kind !== 'detect' && (kind !== 'resume' || result.known)) {
        thread = { id: threadId, cwd: captured.cwd || '',
          model: kind === 'telemetry' ? (result.modelTruth?.model_id || '') : (captured.model || '') };
      }
      return { thread, resolved: result.resolved, ...(!thread?.id ? { skipStatus: 'not_found' } : {}) };
    });
  }

  function queueCodexResolvedLink(id, session, prepareResolver, source) {
    return beginPreparedCodexLink(id, session, source, async () => {
      const result = await prepareResolver();
      if (!result || typeof result !== 'object' || Array.isArray(result)) return { skipStatus: 'unavailable' };
      const resolved = result?.recoveredCodex;
      if (!resolved?.agentSessionId) return { skipStatus: 'not_found' };
      const thread = resolved.thread?.id ? resolved.thread : { id: resolved.providerResumeId || resolved.agentSessionId };
      return { thread, resolved, ...(resolved.blocked ? { skipStatus: 'blocked' } : {}) };
    });
  }

  // A successful link is published by `_linkCodexThreadToSession` (server/parts/23-load-messages.js)
  // as the canonical agent session id and the provider resume alias; the restore seed writes the
  // same pair. Both require the durable agent_sessions row, so either naming this thread means a
  // retry has nothing left to do. `_codexRolloutPathCache` is deliberately NOT part of the test:
  // server/parts/46-heartbeat-token.js also writes it without a durable row (the very state this
  // retry exists to repair), so trusting it would end the chain on a still-missing link.
  function codexTelemetryLinkLinkedTo(session, threadId) {
    if (!threadId) return false;
    return session._claudeSessionId === threadId || session._providerResumeId === threadId;
  }

  function codexTelemetryLinkStatus(outcome) {
    if (outcome?.linked === true) return 'linked';
    return outcome && typeof outcome.status === 'string' && outcome.status
      ? outcome.status : CODEX_TELEMETRY_LINK_ERROR_STATUS;
  }

  // Returns the FIRST attempt's promise (callers and their latency are unchanged) and keeps one
  // bounded retry chain per session+thread on the side. A second call for the same thread while a
  // chain is pending joins it; a call for another thread clears the old timer and starts afresh.
  function queueCodexTelemetryLink(id, session, { threadId = '', source = '', delaysMs } = {}) {
    const first = queueCodexLink(id, session, { kind: 'telemetry', threadId, source });
    if (!session || typeof session !== 'object') return first;
    const delays = Array.isArray(delaysMs) ? delaysMs : CODEX_TELEMETRY_LINK_RETRY_DELAYS_MS;
    const pending = session._codexTelemetryLinkRetry;
    if (pending && pending.threadId === threadId) return first;
    if (pending?.timer) clearTimeout(pending.timer);
    const state = { threadId, attempt: 0, timer: null };
    session._codexTelemetryLinkRetry = state;
    const label = String(id || '').slice(0, 8);
    const ownsSession = () => getSession(id) === session;
    const canRetry = () => session._codexTelemetryLinkRetry === state && ownsSession() && !codexTelemetryLinkLinkedTo(session, threadId);
    const finish = () => {
      if (session._codexTelemetryLinkRetry === state) delete session._codexTelemetryLinkRetry;
    };
    const reportChainFailure = (error) => {
      try { reportError(error, source); }
      catch {
        // The retry chain's own failure is reported through the same sink as a link attempt; a
        // failing reporter is visible here while the caller's first attempt stays untouched.
        console.error('[main-transcript-reads] CODEX_TELEMETRY_RETRY_REPORTER_FAILED');
      }
    };
    const attemptStatus = (error) => (error?.code === 'READ_POOL_UNAVAILABLE' ? 'unavailable' : CODEX_TELEMETRY_LINK_ERROR_STATUS);
    // A restore, resume or materialize link may be mid-prepare and holding `_agentMappingPromise`.
    // A retry REPLACES that promise, which would make the in-flight link read as stale, so wait for
    // it to settle and re-check before issuing this attempt.
    const runRetryAttempt = async () => {
      await Promise.resolve(session._agentMappingPromise).catch(() => {
        // expected: the in-flight link reports its own failure; waiting only needs its settlement
      });
      if (!canRetry()) return finish();
      return queueCodexLink(id, session, { kind: 'telemetry', threadId, source })
        .then(onOutcome, (error) => onOutcome({ linked: false, status: attemptStatus(error) }));
    };
    const onOutcome = (outcome) => {
      const status = codexTelemetryLinkStatus(outcome);
      if (!codexTelemetryLinkRetryable(status)) return finish();
      const delay = delays[state.attempt];
      if (!Number.isFinite(delay) || delay < 0) {
        console.warn(`[codex-link] telemetry link gave up after ${delays.length} retries: ${status} (${label})`);
        return finish();
      }
      if (!canRetry()) return finish();
      state.attempt += 1;
      console.log(`[codex-link] telemetry link ${status}; retry ${state.attempt}/${delays.length} in ${delay}ms (${label})`);
      state.timer = setTimeout(() => {
        state.timer = null;
        void runRetryAttempt().catch(reportChainFailure);
      }, delay);
      if (typeof state.timer?.unref === 'function') state.timer.unref();
    };
    first.then(onOutcome, (error) => {
      onOutcome({ linked: false, status: attemptStatus(error) });
    }).catch(reportChainFailure);
    return first;
  }

  async function statPaths(paths, { requireAvailable = false } = {}) {
    const unique = [...new Set((Array.isArray(paths) ? paths : [])
      .filter((p) => typeof p === 'string' && p.trim()))];
    if (!unique.length) return new Map();
    try {
      const dbPath = getDbPath();
      const maxRows = getReadPoolOp('statTranscripts').maxRows;
      const stats = new Map();
      for (let start = 0; start < unique.length; start += maxRows) {
        const batch = unique.slice(start, start + maxRows);
        const result = await runReadPoolOp('statTranscripts', { dbPath, paths: batch }, {
          timeoutMs: getTimeoutMs(), heavy: true,
        });
        if (!result || typeof result !== 'object' || Array.isArray(result) || !Array.isArray(result.stats)
            || result.stats.length !== batch.length) throw unavailable();
        const requested = new Set(batch);
        const rows = new Map();
        for (const row of result.stats) {
          if (!validRow(row, requested) || rows.has(row.path)) throw unavailable();
          rows.set(row.path, row);
        }
        // The public Map keeps request order even if a worker changes its response row order.
        for (const p of batch) stats.set(p, rows.get(p));
      }
      return stats;
    } catch {
      // expected: optional readers preserve cached presentation; required mutations defer instead
      if (requireAvailable) throw unavailable();
      return null;
    }
  }
  async function prepareRestoreSelection(task, agentType) {
    try {
      const result = await runReadPoolOp('resolveSessionFiles', {
        dbPath: getDbPath(), homeDir: getHomeDir(), claudeConfigDir: getClaudeConfigDir(),
        restoreTask: { ...task, ctm_session_id: task.session_id }, restoreAgentType: agentType,
      }, { timeoutMs: getResolveTimeoutMs(), heavy: true });
      const selection = result?.restoreSelection;
      if (!selection || typeof selection !== 'object' || Array.isArray(selection)
          || !selection.choice || typeof selection.choice !== 'object' || Array.isArray(selection.choice)
          || !Array.isArray(selection.choice.args) || selection.choice.args.some((arg) => typeof arg !== 'string')
          || (selection.choice.invalidAgentSessionIds !== undefined && (!Array.isArray(selection.choice.invalidAgentSessionIds)
            || selection.choice.invalidAgentSessionIds.some((id) => typeof id !== 'string')))
          || !selection.cwdChoice || typeof selection.cwdChoice !== 'object' || Array.isArray(selection.cwdChoice)
          || typeof selection.cwdChoice.changed !== 'boolean'
          || (selection.cwdChoice.changed && (typeof selection.cwdChoice.cwd !== 'string' || !selection.cwdChoice.cwd))) throw unavailable();
      return selection;
    } catch {
      // expected: required preparation never fabricates choices or invalid identity rows
      throw unavailable();
    }
  }

  async function prepareRestoreBackups(candidates, { requireAvailable = false } = {}) {
    if (Array.isArray(candidates) && candidates.length === 0) return [];
    try {
      if (!Array.isArray(candidates)) throw unavailable();
      const captured = candidates.map(({ livePath, bakPath }) => ({ livePath, bakPath }));
      const decisions = [];
      const dbPath = getDbPath();
      for (let start = 0; start < captured.length; start += 64) {
        const batch = captured.slice(start, start + 64);
        const result = await runReadPoolOp('resolveSessionFiles', {
          dbPath, homeDir: getHomeDir(), claudeConfigDir: getClaudeConfigDir(), restoreBakCandidates: batch,
        }, { timeoutMs: getResolveTimeoutMs(), heavy: true });
        const observed = result?.restoreBakDecisions;
        if (!Array.isArray(observed) || observed.length !== batch.length
            || observed.some((decision, index) => !decision || typeof decision.eligible !== 'boolean'
              || decision.livePath !== batch[index].livePath || decision.bakPath !== batch[index].bakPath)) throw unavailable();
        decisions.push(...observed);
      }
      return decisions;
    } catch {
      // expected: optional index recovery skips unavailable preparation; required attach defers
      if (requireAvailable) throw unavailable();
      return null;
    }
  }

  return { statPaths, prepareRestoreSelection, prepareRestoreBackups, prepareCodexLink, prepareCodexRestoreLink,
    queueCodexLink, queueCodexTelemetryLink, queueCodexResolvedLink, observeClaudeWatcher, prepareProjectEntries,
    listClaudeProjectDirectoryNames };
}

module.exports = { createMainTranscriptReads };
