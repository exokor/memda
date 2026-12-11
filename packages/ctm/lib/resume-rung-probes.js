'use strict';

// Probes for resolveResumeRung (lib/resume-from-store.js). Runs inside the read-pool worker: it holds
// read-only database handles and may touch the filesystem. The pure ladder stays in
// lib/resume-from-store.js; this file only answers its questions.

const fs = require('node:fs');
const path = require('node:path');
const { transcriptHasConversation, findClaudeResumeTranscript } = require('./resume-preflight');
const manifestStore = require('./transcript-manifest-store');
const { loadTrashIndex } = require('./session-identity-guard');
const { findTrashedTranscript } = require('./session-transcript-trash');
const { buildResumeContext, resolveResumeRung } = require('./resume-from-store');
// The one definition of "the manifest owns this live path and a `.bak` must not be copied over it"
// (lib/transcript-source.js, `planned`/`hot`/no-row included). Asked here, never re-listed.
const { manifestBlocksBakCopy } = require('./transcript-source');
const { claudeResumeTargetPath } = require('./resume-target-path');

// Builder failures that mean "the store cannot seed a resume right now" rather than a broken worker.
const _STORE_UNAVAILABLE = new Set(['turn_index_missing']);

async function _statPlain(provider, filePath) {
  let st;
  try {
    st = await fs.promises.stat(filePath);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return { exists: false, size: 0, hasTurn: false };
    throw err;
  }
  if (!st.isFile()) return { exists: false, size: 0, hasTurn: false };
  // A Codex rollout has no Claude-style turn lines; a non-empty rollout counts as present.
  const hasTurn = provider === 'codex' ? st.size > 0 : transcriptHasConversation(filePath);
  return { exists: true, size: st.size, hasTurn };
}

// The installed Codex writes a legacy rollout as one flat `rollout-*.jsonl` file.
function _isLegacyCodexRollout(filePath) {
  return /^rollout-.*\.jsonl$/.test(path.basename(String(filePath || '')));
}

// What the conversation store holds for the session, for every rung: human turns and all turns in
// conversation_turn_index_v2. The owner id is resolved the way buildResumeContext resolves it (an agent id maps
// through agent_sessions.ctm_session_id when `coreDb` is handed in; otherwise the id is the owner). A missing
// table, or any read failure, is { human: 0, total: 0 }: the card then says the store holds nothing.
function _storeTurns(baseDb, coreDb, requestedId) {
  const zero = { human: 0, total: 0, known: false };
  try {
    if (!baseDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_turn_index_v2'").get()) return zero;
    let owner = String(requestedId || '');
    if (coreDb) {
      const mapped = coreDb.prepare("SELECT ctm_session_id FROM agent_sessions WHERE agent_session_id = ? AND ctm_session_id IS NOT NULL AND ctm_session_id != '' LIMIT 1").get(owner);
      if (mapped && mapped.ctm_session_id) owner = String(mapped.ctm_session_id);
    }
    const human = Number(baseDb.prepare("SELECT COUNT(*) AS n FROM conversation_turn_index_v2 WHERE session_id = ? AND kind = 'human'").get(owner).n) || 0;
    const total = Number(baseDb.prepare('SELECT COUNT(*) AS n FROM conversation_turn_index_v2 WHERE session_id = ?').get(owner).n) || 0;
    return { human, total, known: true };
  } catch (error) {
    console.warn('[resume-rung] store turn count failed:', error && (error.code || error.message)); // HANDLE: reported as an empty store
    return zero;
  }
}

// input: { ctmSessionId, agentSessionId, provider, jsonlPath }; handles: { baseDb, coreDb }.
async function resolveRungWithHandles(input, { baseDb, coreDb, trashRoot }) {
  const provider = String(input.provider || 'claude');
  const plainPath = String(input.jsonlPath || '');
  // The stored `jsonl_path` may be the `.bak` twin, but a resume always targets the LIVE
  // `<id>.jsonl` (the twin stays a read source for history). The manifest and trash lookups are keyed
  // to that live path, never to the `.bak`.
  const livePath = claudeResumeTargetPath(plainPath);
  const fileName = livePath ? path.basename(livePath) : '';
  const trashed = fileName && trashRoot && loadTrashIndex(trashRoot).has(fileName)
    ? await findTrashedTranscript({ trashRoot, fileName })
    : null;
  let resolvedPath = plainPath;
  let plain = plainPath ? await _statPlain(provider, plainPath) : { exists: false, size: 0, hasTurn: false };
  const manifestRow = livePath ? (manifestStore.readRows(baseDb, [livePath])[0] || null) : null;
  // A live path the manifest owns (archived/trashed/cold/corrupt) is the restore ladder's to
  // bring back. Recovering the `.bak` twin here would answer `native` and hide the archived copy, so
  // the twin is not a resume source for this path -- the ladder evaluates the LIVE path instead.
  const manifestOwnsLive = livePath ? manifestBlocksBakCopy(livePath, { db: baseDb }) : false;
  if (manifestOwnsLive) {
    resolvedPath = livePath;
    plain = await _statPlain(provider, livePath);
  } else if (provider === 'claude' && !(plain.exists && plain.hasTurn)) {
    // Match Claude's launch preflight for backups and moved transcripts. Discovery stays in this worker;
    // the probe only reads files. A live stub must not hide a content-bearing .bak sibling.
    const stubLive = plain.exists && !plain.hasTurn && plainPath.endsWith('.jsonl');
    const found = findClaudeResumeTranscript({
      resumeId: input.agentSessionId,
      jsonlPath: stubLive ? `${plainPath}.bak` : plainPath,
    });
    if (found && found.path && found.path !== plainPath) {
      const recovered = await _statPlain(provider, found.path);
      if (recovered.hasTurn) { plain = recovered; resolvedPath = found.path; }
    }
  }
  let built = null; // one builder run serves both "does the store have a human prompt" and the coverage
  let storeError = '';
  const build = () => {
    if (built || storeError) return built;
    try {
      built = buildResumeContext(baseDb, { ctmSessionId: input.ctmSessionId, coreDb });
    } catch (err) {
      if (!_STORE_UNAVAILABLE.has(err && err.code)) throw err;
      storeError = err.code; // HANDLE: reported in detail.storeError, the ladder sees an empty store
    }
    return built;
  };
  // Only the native probe uses the recovered path; the manifest row and the trash entry are keyed to the
  // LIVE path read above, never to the `.bak` twin.
  const result = resolveResumeRung({ ...input, provider, jsonlPath: resolvedPath }, {
    statPlain: () => plain,
    manifestState: () => (manifestRow ? manifestRow.state : null),
    trashEntry: () => trashed,
    storeHasHuman: () => { const b = build(); return !!b && b.messages.some((m) => m.role === 'user'); },
    isLegacyCodexRollout: _isLegacyCodexRollout,
    coverage: () => { const b = build(); return b ? b.coverage : null; },
  });
  if (storeError) result.detail.storeError = storeError;
  result.detail.storeTurns = _storeTurns(baseDb, coreDb, input.ctmSessionId);
  return result;
}

module.exports = { resolveRungWithHandles };
