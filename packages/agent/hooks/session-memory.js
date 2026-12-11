'use strict';

// Session hooks (session-start / stop / precompact). One-transcript-ingestor: CTM is the
// only parser of coding transcripts and Memda pulls them through the change feed
// (memory/conversation-subscriber.js, a scheduler job in the daemon), so a hook never reads or
// ingests a Claude Code or Codex transcript. This process is a host-spawned CLI that holds no brain
// and has no brain owner to route through, so it cannot run the subscriber itself; for those
// harnesses the stop/precompact hooks acknowledge and leave the pull to the scheduled subscriber.
// Only the Memda harness keeps real work here: its own coding-journal replay and recovery, which
// read Memda's own session directory.

const fs = require('node:fs');
const path = require('node:path');

const { defaultSessionsDir } = require('../coding/workspace-replay');

const SUPPORTED_HARNESSES = new Set(['claude-code', 'codex', 'memda']);

function parseHarnessInput(data = {}, harness = 'memda') {
  if (!SUPPORTED_HARNESSES.has(harness)) throw new Error(`Unsupported harness: ${harness}`);
  const transcriptPath = data.transcript_path
    || data.transcriptPath
    || data.transcript
    || data.session_file
    || data.sessionFile
    || data.path
    || data.file
    || '';
  const cwd = data.cwd || data.workspace || data.project_dir || data.projectDir || '';
  return {
    harness,
    transcriptPath,
    cwd,
    sessionId: data.session_id || data.sessionId || data.id || '',
    stopHookActive: Boolean(data.stop_hook_active || data.stopHookActive),
  };
}

function validateTranscriptPath(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== 'string') {
    throw new Error('transcript path is required');
  }
  if (transcriptPath.split(/[\\/]+/).includes('..')) {
    throw new Error('transcript path must not contain traversal segments');
  }
  if (!transcriptPath.endsWith('.jsonl')) {
    throw new Error('transcript path must end in .jsonl');
  }
  return path.resolve(transcriptPath);
}

function memdaSessionRoots(env = process.env) {
  const configured = env.MEMDA_SESSIONS_DIR
    || env.MEMDA_SESSION_DIR;
  const root = configured || defaultSessionsDir(env);
  try { return [fs.realpathSync(path.resolve(root))]; }
  catch { return [path.resolve(root)]; }
}

async function handleSessionStart(data = {}, {
  harness = 'memda',
  journalDispatcher = null,
  replayJournalRetries = null,
  backstopDir = null,
  env = process.env,
} = {}) {
  parseHarnessInput(data, harness);
  let journalReplay = null;
  if (harness === 'memda') {
    const journal = require('../coding/session-journal');
    journalReplay = journal.scheduleJournalRetryReplay({
      replay: replayJournalRetries || journal.replayJournalRetryMarkers,
      dispatcher: journalDispatcher,
      backstopDir,
      env,
    });
  }
  return { ok: true, action: 'session_start', harness, journalReplay };
}

// The acknowledgement a Claude Code / Codex hook gets: CTM parses those transcripts and the
// daemon's conversation-subscriber job pulls them, so there is nothing for this process to do.
function ctmChangeFeedAck(action, harness) {
  return { ok: true, action, harness, reason: 'ctm_change_feed_owns_coding_transcripts' };
}

async function handleStop(data = {}, {
  harness = 'memda',
  journalDispatcher = null,
  allowedTranscriptRoots = null,
  backstopDir = null,
  env = process.env,
} = {}) {
  const parsed = parseHarnessInput(data, harness);
  if (parsed.stopHookActive) return { ok: true, action: 'skip_active_stop_hook' };
  if (harness !== 'memda') return ctmChangeFeedAck('stop_delegated_to_ctm', harness);

  const sourceFile = validateTranscriptPath(parsed.transcriptPath);
  const roots = allowedTranscriptRoots || memdaSessionRoots(env);
  let openedTranscript;
  try {
    const { openRecoveryTranscript } = require('../coding/session-journal');
    openedTranscript = openRecoveryTranscript(sourceFile, { allowedTranscriptRoots: roots });
  } catch (error) {
    return {
      ok: true,
      action: 'skip_unsafe_source',
      reason: error?.code || 'MEMDA_JOURNAL_TRANSCRIPT_UNSAFE',
      sourceFile,
    };
  }
  try {
    let journalRecovery;
    try {
      const { recoverTerminalJournalFromTranscript } = require('../coding/session-journal');
      journalRecovery = await recoverTerminalJournalFromTranscript({
        transcriptPath: sourceFile,
        sessionId: parsed.sessionId,
        cwd: parsed.cwd,
      }, {
        dispatcher: journalDispatcher,
        backstopDir,
        env,
        allowedTranscriptRoots: roots,
        openedTranscript,
      });
    } catch (error) {
      journalRecovery = { recovered: false, reason: 'recovery_error', error: error?.message || String(error) };
    }
    return { ok: true, action: 'journal_recovery', harness, sourceFile, journalRecovery };
  } finally {
    try { fs.closeSync(openedTranscript.fd); } catch { /* expected: the descriptor is closed once; a failed close leaves nothing to recover */ }
  }
}

async function handlePrecompact(data = {}, { harness = 'memda' } = {}) {
  parseHarnessInput(data, harness);
  return ctmChangeFeedAck('precompact_delegated_to_ctm', harness);
}

module.exports = {
  SUPPORTED_HARNESSES,
  handlePrecompact,
  handleSessionStart,
  handleStop,
  parseHarnessInput,
  validateTranscriptPath,
  memdaSessionRoots,
};
