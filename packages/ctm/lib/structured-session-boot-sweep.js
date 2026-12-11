'use strict';

// Boot sweep for CTM's non-PTY ("structured") sessions. Extracted verbatim from server.js so
// server.js keeps its
// zero-headroom line count while the same sweep can later also close out an interrupted DeepSeek
// Harness turn (that strategy lands next to the Memda one below).
//
// Boot sweep. Incident class B: a Memda turn that died mid-retry across a restart writes
// NO terminal record, so the durable transcript permanently looks "running"
// Closes those out at the next
// boot: bounded to memda sessions active in the last 7 days, off the main thread for both the recency
// check and the jsonl read (reuses the SAME read-pool ops the restore-interruption detector already
// uses), never a synchronous DB query, and scheduled by server.js via the existing
// _scheduleAfterStartupMaintenanceQuiet deferral so it never competes with the restore storm on the
// boot critical path.
//
// Every server global the two functions use arrives as a dep; the two limit values (one of them
// env-derived) are read in server.js because the flag lint forbids new raw process.env reads here.
//
// Adds the DeepSeek Harness strategy beside the Memda one. A dsh turn that was
// in flight when CTM went down wrote its user row and nothing after it, so the durable transcript
// permanently looks "running". At the next boot the dsh strategy re-reads that transcript off-thread,
// and — when the last row is a `user` row — appends exactly ONE `dsh_turn_interrupted` row through the
// SAME writer the live path uses (append-only, async, ordered). That row is
// `assistant`-shaped (an API-error row) so Conv renders it. It is naturally
// idempotent: the row it writes is itself terminal, so a second sweep finds nothing open.

const { createDshTranscriptWriter, dshTranscriptDir, findOpenDshTurn } = require('./acp/dsh-transcript');
const path = require('node:path');

/**
 * @param {object} deps
 * @param {Map} deps.sessions
 * @param {Function} deps.offthreadRead                 // server.js _offthreadRead
 * @param {object} deps.restoreInterruptionBreaker
 * @param {Function} deps.findLastMemdaTurnTerminal
 * @param {Function} deps.detectOpenMemdaTurn
 * @param {Function} deps.appendMemdaTurnTerminal       // server.js _appendMemdaTurnTerminal
 * @param {object} deps.runtimeWorkRegistry
 * @param {Function} deps.statFilesOffThread            // server.js _statFilesOffThread
 * @param {number} deps.maxSessions
 * @param {number} deps.maxAgeMs
 * @param {Function} [deps.getDataDir]                  // lib/data-dir.js's getDataDir()
 * @param {Function} [deps.log]
 * @param {Function} [deps.warn]
 * @param {Function} [deps.error]
 */
function createStructuredSessionBootSweep(deps = {}) {
  const {
    sessions,
    offthreadRead,
    restoreInterruptionBreaker,
    findLastMemdaTurnTerminal,
    detectOpenMemdaTurn,
    appendMemdaTurnTerminal,
    runtimeWorkRegistry,
    statFilesOffThread,
    maxSessions,
    maxAgeMs,
    getDataDir,
    log = (...args) => console.log(...args),
    warn = (...args) => console.warn(...args),
    error = (...args) => console.error(...args),
  } = deps;

  async function sweepMemdaSessionOpenTurn(session) {
    if (!session || !session.jsonlPath || session.abortController) return null;
    const tail = await offthreadRead({
      breaker: restoreInterruptionBreaker,
      op: 'restoreInterruptionTail',
      payload: { path: session.jsonlPath },
      timeoutMs: 15000,
      onSuccess: (res) => res || null,
      onFail: () => null,
    });
    const entries = tail && Array.isArray(tail.entries) ? tail.entries : null;
    if (!entries || !entries.length) return null;
    const lastTerminal = findLastMemdaTurnTerminal(entries);
    if (lastTerminal) {
      session._memdaLastTurnTerminal = lastTerminal;
      session._memdaTurnTerminalWrittenFor = lastTerminal.turnId || '';
    }
    const openTurn = detectOpenMemdaTurn(entries);
    if (!openTurn.open) return null;
    // Re-check liveness right before writing — this session's off-thread tail read may
    // have raced a fresh turn starting (auto-resume, a queued send) while it was in
    // flight. Never slam the door on a turn that's actually running.
    if (session.abortController) return null;
    const appended = appendMemdaTurnTerminal(session, openTurn.turnId, {
      status: 'interrupted_infra',
      reason: 'boot_sweep_open_turn',
      source: 'boot_sweep',
      detectedBy: 'boot_sweep',
      message: 'Memda restarted before this turn finished — nothing is running now.',
      lastActivityAt: openTurn.lastActivityAt || '',
    });
    if (!appended) return null;
    const retired = runtimeWorkRegistry.retireTurnWithoutHydration({
      sessionId: session.id,
      turnId: openTurn.turnId,
      status: 'stopped',
      summary: 'Interrupted by CTM restart',
    });
    if (retired?.persisted && typeof retired.persisted.then === 'function') {
      await retired.persisted;
    }
    return appended;
  }

  async function runMemdaBootTurnSweep() {
    try {
      const candidates = [];
      for (const session of sessions.values()) {
        if (session && session.type === 'memda' && session.jsonlPath) candidates.push(session);
        if (candidates.length >= maxSessions) break;
      }
      if (!candidates.length) return;
      const stats = await statFilesOffThread(candidates.map((s) => s.jsonlPath), 20000);
      if (!stats) {
        warn('[memda-boot-sweep] off-thread stat unavailable — skipping this boot (next boot retries).');
        return;
      }
      const cutoff = Date.now() - maxAgeMs;
      const recent = candidates.filter((session) => {
        const st = stats.get(session.jsonlPath);
        return st && st.exists && Number(st.mtimeMs || 0) >= cutoff;
      });
      let closed = 0;
      for (const session of recent) {
        try {
          const result = await sweepMemdaSessionOpenTurn(session);
          if (result) closed += 1;
        } catch (e) {
          error('[memda-boot-sweep] session sweep failed:', session.id, e && e.message);
        }
      }
      if (recent.length) {
        log(`  [memda-boot-sweep] checked ${recent.length} recent Memda session(s); closed ${closed} silently-open turn(s).`);
      }
    } catch (e) {
      error('[memda-boot-sweep] failed:', e && e.message);
    }
  }

  // The transcript a dsh session's rows live in: the placeholder's own `jsonlPath` when the restore
  // loop set one, else the path derived from the stored ACP session id.
  function transcriptPathForDsh(session) {
    if (!session) return '';
    if (session.jsonlPath) return session.jsonlPath;
    const acpSessionId = String(session.agentSessionId || (session._restoreTask && session._restoreTask.chat_session_id) || '');
    if (!acpSessionId || typeof getDataDir !== 'function') return '';
    return path.join(dshTranscriptDir(getDataDir()), `${acpSessionId}.jsonl`);
  }

  // One dsh session: read the transcript tail, and close a silently-open turn with ONE interrupted row.
  async function sweepDshSessionOpenTurn(session) {
    const jsonlPath = transcriptPathForDsh(session);
    if (!jsonlPath) return null;
    // A session whose child is LIVE right now owns its own writer and an actually-running turn; the
    // sweep only ever closes a turn that died with the CTM process.
    if (session._dshTranscript) return null;
    const tail = await offthreadRead({
      breaker: restoreInterruptionBreaker,
      op: 'restoreInterruptionTail',
      payload: { path: jsonlPath },
      timeoutMs: 15000,
      onSuccess: (res) => res || null,
      onFail: () => null,
    });
    const entries = tail && Array.isArray(tail.entries) ? tail.entries : null;
    if (!entries || !entries.length) return null;
    if (!findOpenDshTurn(entries)) return null;
    // Re-check liveness right before writing: this session's off-thread tail read may have raced a
    // fresh wake (attach, queued Send) while it was in flight. Never slam a running turn shut.
    if (session._dshTranscript) return null;
    const acpSessionId = String(session.agentSessionId || (session._restoreTask && session._restoreTask.chat_session_id) || '');
    if (!acpSessionId) return null;
    // Reopen the SAME file append-only. This writer is throwaway: it exists only to land the one row,
    // and it re-seeds its parentUuid from the file's own tail so the chain stays unbroken.
    const writer = createDshTranscriptWriter({
      dataDir: typeof getDataDir === 'function' ? getDataDir() : '',
      acpSessionId,
      cwd: session.cwd || '',
    });
    if (typeof writer.appendTurnInterrupted !== 'function') return null;
    const row = writer.appendTurnInterrupted();
    if (typeof writer.whenIdle === 'function') await writer.whenIdle();
    return row || null;
  }

  async function runDshBootTurnSweep() {
    try {
      const candidates = [];
      for (const session of sessions.values()) {
        if (session && session.type === 'dsh' && transcriptPathForDsh(session)) candidates.push(session);
        if (candidates.length >= maxSessions) break;
      }
      if (!candidates.length) return;
      const stats = await statFilesOffThread(candidates.map((s) => transcriptPathForDsh(s)), 20000);
      if (!stats) {
        warn('[dsh-boot-sweep] off-thread stat unavailable — skipping this boot (next boot retries).');
        return;
      }
      const cutoff = Date.now() - maxAgeMs;
      const recent = candidates.filter((session) => {
        const st = stats.get(transcriptPathForDsh(session));
        return st && st.exists && Number(st.mtimeMs || 0) >= cutoff;
      });
      let closed = 0;
      for (const session of recent) {
        try {
          const result = await sweepDshSessionOpenTurn(session);
          if (result) closed += 1;
        } catch (e) {
          error('[dsh-boot-sweep] session sweep failed:', session.id, e && e.message);
        }
      }
      if (recent.length) {
        log(`  [dsh-boot-sweep] checked ${recent.length} recent DeepSeek Harness session(s); closed ${closed} silently-open turn(s).`);
      }
    } catch (e) {
      error('[dsh-boot-sweep] failed:', e && e.message);
    }
  }

  // The one call server.js makes at boot: both non-PTY strategies, Memda first (unchanged order).
  async function runStructuredBootTurnSweep() {
    await runMemdaBootTurnSweep();
    await runDshBootTurnSweep();
  }

  return { runStructuredBootTurnSweep, runMemdaBootTurnSweep, sweepMemdaSessionOpenTurn, runDshBootTurnSweep, sweepDshSessionOpenTurn };
}

module.exports = { createStructuredSessionBootSweep };
