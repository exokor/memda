'use strict';

const path = require('node:path');
const remoteSubmissionObserver = require('./remote-submission-observer');

const HEALABLE_STATUSES = new Set([
  'received',
  'typed_to_pty',
  'enter_sent',
  'observing',
  'blocked',
  'failed',
  'needs_attention',
]);

function canHealRow(row) {
  return !!row
    && row.last_error !== 'orphaned_restart'
    && HEALABLE_STATUSES.has(row.status)
    && !!String(row.text_preview || '').trim();
}

function directSourcePaths(session) {
  return [
    session?.jsonlPath,
    session?.jsonl_path,
    session?._tokenJsonlPath,
    session?.rolloutPath,
    session?._codexRolloutPathCache?.path,
    session?._claudeProjectDir && session?._claudeSessionId
      ? path.join(session._claudeProjectDir, `${session._claudeSessionId}.jsonl`)
      : '',
  ].map(value => String(value || '').trim()).filter(Boolean);
}

function existingNonemptyPaths(filePaths, stats) {
  if (!stats) return [];
  return filePaths.filter(filePath => stats.get(filePath)?.exists
    && Number(stats.get(filePath)?.size || 0) > 0);
}

function createRemoteSubmissionDurability(deps = {}) {
  const {
    getSession,
    loadPromptMessages,
    resolveAllSessionFiles,
    statFiles,
    readOffThread,
    runWithConcurrency,
    recordDiagnostic,
    breaker,
    maxPromptBytes,
  } = deps;

  async function loadSourceTailMessages(sessionId) {
    const session = getSession(sessionId);
    let filePaths = Array.from(new Set(directSourcePaths(session)));
    let stats = filePaths.length > 0 ? await statFiles(filePaths, 5000) : null;
    let existingPaths = existingNonemptyPaths(filePaths, stats);

    if (existingPaths.length === 0) {
      filePaths = await resolveAllSessionFiles(sessionId, session?._claudeProjectDir || '');
      filePaths = Array.from(new Set(filePaths.map(value => String(value || '').trim()).filter(Boolean)));
      stats = filePaths.length > 0 ? await statFiles(filePaths, 5000) : null;
      existingPaths = existingNonemptyPaths(filePaths, stats);
    }

    if (existingPaths.length === 0) return [];
    const maxBytes = (maxPromptBytes * 2) + (256 * 1024);
    const messageGroups = await runWithConcurrency(existingPaths, 2, async (filePath) => {
      const fileSize = Number(stats.get(filePath)?.size || 0);
      return readOffThread({
        breaker,
        op: 'parseJsonlTail',
        payload: { path: filePath, size: fileSize, maxBytes },
        timeoutMs: 5000,
        requestClass: 'interactive',
        onSuccess: result => Array.isArray(result?.messages) ? result.messages : [],
        onFail: () => [],
      });
    });
    return messageGroups.flat();
  }

  async function loadEvidenceSources(sessionId) {
    const [details, sourceTailMessages] = await Promise.all([
      loadPromptMessages(sessionId, { noCache: true }).catch((err) => {
        recordDiagnostic(sessionId, 'remote-submission-prompt-index-read-error', {
          error: err && err.message ? err.message : String(err || ''),
        });
        return null;
      }),
      loadSourceTailMessages(sessionId).catch((err) => {
        recordDiagnostic(sessionId, 'remote-submission-source-tail-read-error', {
          error: err && err.message ? err.message : String(err || ''),
        });
        return [];
      }),
    ]);
    return {
      indexedMessages: Array.isArray(details?.promptMessages) ? details.promptMessages : [],
      sourceTailMessages,
    };
  }

  async function match(sessionId, text, options = {}) {
    try {
      const { evidenceSources: providedEvidenceSources, ...matchOptions } = options;
      const evidenceSources = providedEvidenceSources || await loadEvidenceSources(sessionId);
      return remoteSubmissionObserver.durablePromptEvidence({
        ...evidenceSources,
        submitted: text,
        ...matchOptions,
      });
    } catch (err) {
      recordDiagnostic(sessionId, 'remote-submission-durable-check-error', {
        error: err && err.message ? err.message : String(err || ''),
      });
      return { matched: false };
    }
  }

  return { canHealRow, loadEvidenceSources, loadSourceTailMessages, match };
}

module.exports = { canHealRow, createRemoteSubmissionDurability, directSourcePaths };
