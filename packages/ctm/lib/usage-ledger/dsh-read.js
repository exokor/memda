'use strict';

// The read model's dsh rules (design).
// Path arithmetic only: this module opens no file, so lib/usage-ledger/read.js can load it in the read pool.
//
// dsh is the ONE provider whose ledger rows are not keyed by an `agent_sessions.agent_session_id`: the
// model proxy names a session's usage file `<dataDir>/dsh-usage/<ctmSessionId>.jsonl`
// (lib/acp/dsh-usage-log.js), so the ledger's `session_id` IS the CTM session id.
//
// The usage file is NOT the session's `agent_sessions.jsonl_path`. That column names the CTM-owned
// TRANSCRIPT (`<dataDir>/dsh-transcripts/<acpSessionId>.jsonl`), which carries no token usage
// AND whose `{type:'user'}` rows the Claude parser would admit as PROMPTS if it were ever handed to the
// writer as a source. The usage file lives in the sibling directory, named by the CTM session id; it is
// derived from the transcript path so the SCOPE and the CATALOG cannot disagree about where a session's
// dsh rows are. tests-integration/usage-ledger-dsh.test.js proves this path equals the ingested one
// (`coverage.complete` is true only then).

const path = require('node:path');
const { DSH_USAGE_DIR_NAME } = require('./dsh-parse');

const DSH_TRANSCRIPT_DIR_NAME = 'dsh-transcripts';

/**
 * The usage file the ledger stores a dsh session's rows under, or null when the transcript path does not
 * name a `<dataDir>/dsh-transcripts/<acp>.jsonl` file.
 *
 * @param {string|null|undefined} transcriptPath `agent_sessions.jsonl_path` of a dsh row
 * @param {string|null|undefined} ctmSessionId the CTM session id the usage file is named after
 * @returns {string|null}
 */
function dshUsageSourcePath(transcriptPath, ctmSessionId) {
  const id = String(ctmSessionId == null ? '' : ctmSessionId);
  const file = String(transcriptPath == null ? '' : transcriptPath);
  if (!id || !file) return null;
  const transcriptDir = path.dirname(file);
  if (path.basename(transcriptDir) !== DSH_TRANSCRIPT_DIR_NAME) return null;
  const dataDir = path.dirname(transcriptDir);
  if (!dataDir || dataDir === '.' || dataDir === path.sep) return null;
  return path.join(dataDir, DSH_USAGE_DIR_NAME, `${id}.jsonl`);
}

/**
 * A scope entry for a dsh `agent_sessions` row: re-keyed to the CTM session it belongs to, its source the
 * usage file. The core db's size/mtime describe the TRANSCRIPT, so they are reported unknown rather than
 * compared against a different file (which would call every dsh session stale). A session the proxy never
 * wrote a file for reads as no rows, no error.
 */
function dshScopeEntry(row, role, ctmId) {
  const sessionId = row.ctm_session_id == null || row.ctm_session_id === '' ? String(ctmId) : String(row.ctm_session_id);
  return {
    session_id: sessionId,
    provider: 'dsh',
    ctm_session_id: sessionId,
    role,
    source_path: dshUsageSourcePath(row.jsonl_path, sessionId),
    expected_size: null,
    expected_modified_at: null,
    expected_compact_bak_size: null,
  };
}

/**
 * A source-catalog entry for a dsh row, or null when its usage file cannot be named (an empty path is not
 * ingestable). `session_id` stays the row's `agent_session_id` -- the catalog page's cursor key.
 */
function dshCatalogSource(row) {
  const ctmSessionId = row.ctm_session_id == null ? '' : String(row.ctm_session_id);
  const sourcePath = dshUsageSourcePath(row.path, ctmSessionId);
  if (!sourcePath) return null;
  return { provider: 'dsh', session_id: row.session_id == null ? '' : String(row.session_id), path: sourcePath, size: null, modified_at: null };
}

module.exports = { DSH_TRANSCRIPT_DIR_NAME, dshUsageSourcePath, dshScopeEntry, dshCatalogSource };
