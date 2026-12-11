'use strict';

const path = require('node:path');
const transcriptSource = require('./transcript-source');
const { createCancelCadence } = require('./cancel-cadence');
const { encodeClaudeProjectEntry } = require('./resume-cwd');
const { getReadPoolOp } = require('./read-pool-op-registry');
const { homeDir: homeDirectory } = require('@memda/shared/platform/fs-path.js');

function boundedRows(op, rows) {
  if (rows.length <= getReadPoolOp(op).maxRows) return rows;
  const error = new RangeError('Transcript read batch exceeds row limit');
  error.code = 'CTM_READ_POOL_PAGE_TOO_LARGE';
  throw error;
}

function hasTable(db, table) {
  if (!db) return false;
  try {
    // Match the worker schema probe: bound table names need explicit domain routing.
    const target = typeof db.__routeForTable === 'function' ? db.__routeForTable(table) : db;
    return !!target.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
  } catch {
    return false; // expected: optional identity tables may be absent
  }
}

const STAT_ERROR_CODES = new Set([
  'EACCES', 'EPERM', 'EIO', 'EMFILE', 'ENFILE', 'EINVAL', 'ELOOP',
  'ARCHIVE_INDEX_INVALID', 'ARCHIVE_VERIFY_FAILED', 'CACHE_TOO_SMALL',
]);

function assertReadLive(assertLive, error) {
  assertLive();
  if (error && (error.name === 'AbortError' || error.code === 'ABORT_ERR'
    || error.code === 'CTM_READ_POOL_REQUEST_CANCELLED'
    || error.code === 'CTM_READ_POOL_REQUEST_EXPIRED')) throw error;
}

function serializableNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

async function statTranscripts(payload, db, assertLive) {
  assertLive();
  const paths = boundedRows('statTranscripts', Array.isArray(payload.paths) ? payload.paths : []);
  const stats = [];
  for (const requestedPath of paths) {
    assertLive();
    try {
      const view = await transcriptSource.statTranscript(requestedPath, { db });
      assertLive();
      stats.push({
        path: requestedPath, exists: view.exists, state: view.state,
        size: serializableNumber(view.size), mtimeMs: serializableNumber(view.mtimeMs),
        birthtimeMs: serializableNumber(view.birthtimeMs),
      });
    } catch (error) {
      assertReadLive(assertLive, error);
      stats.push({
        path: requestedPath, exists: false, state: 'error', size: 0, mtimeMs: 0, birthtimeMs: 0,
        errorCode: STAT_ERROR_CODES.has(error?.code) ? error.code : 'TRANSCRIPT_STAT_FAILED',
      });
    }
  }
  return { stats };
}

// The legacy read-only identity projection, including requested-agent ordering and optional
// scrollback fields. Requests without items retain exactly the historical identities shape.
function readSessionIdentities(payload, db, assertLive) {
  const d = db;
  if (!hasTable(d, 'ctm_sessions') || !hasTable(d, 'agent_sessions')) {
    return {};
  }
  const ids = Array.isArray(payload.ids) ? [...new Set(payload.ids.filter(Boolean))] : [];
  const identities = {};
  const ctmStmt = d.prepare(
    'SELECT id, cwd, project_path, provider FROM ctm_sessions WHERE id = ?'
  );
  const agentByIdStmt = d.prepare(
    'SELECT agent_session_id, ctm_session_id, jsonl_path, project_path, provider, file_size FROM agent_sessions WHERE agent_session_id = ?'
  );
  const primaryStmt = d.prepare(`
    SELECT agent_session_id, ctm_session_id, jsonl_path, project_path, provider, file_size, git_branch
    FROM agent_sessions
    WHERE ctm_session_id = ?
    ORDER BY COALESCE(NULLIF(modified_at, ''), updated_at, created_at) DESC,
      updated_at DESC,
      created_at DESC
  `);
  const scrollbackStmt = hasTable(d, 'scrollback_identity')
    ? d.prepare(`
        SELECT agent_type, agent_session_id, provider_resume_id, cwd, cmd
        FROM scrollback_identity
        WHERE ctm_session_id = ?
      `)
    : null;
  const cancelCadence = createCancelCadence(assertLive);
  for (let index = 0; index < ids.length; index += 1) {
    const id = ids[index];
    cancelCadence.observe(Buffer.byteLength(String(id || ''), 'utf8'));
    try {
      const cleanId = String(id).trim();
      let ctm = ctmStmt.get(cleanId) || null;
      let requestedAgent = null;
      let ctmSessionId = ctm ? ctm.id : '';
      if (!ctm) {
        requestedAgent = agentByIdStmt.get(cleanId) || null;
        if (requestedAgent && requestedAgent.ctm_session_id) {
          ctmSessionId = requestedAgent.ctm_session_id;
          ctm = ctmStmt.get(ctmSessionId) || null;
        }
      }
      const agents = ctmSessionId ? primaryStmt.all(ctmSessionId) : [];
      const primaryAgent = requestedAgent || agents[0] || null;
      const scrollback = scrollbackStmt?.get(ctmSessionId || cleanId) || null;
      if (!ctm && !requestedAgent && !scrollback) { identities[id] = null; continue; }
      identities[id] = {
        ctmSessionId: ctmSessionId || cleanId,
        primaryAgentSessionId: primaryAgent ? primaryAgent.agent_session_id : '',
        primaryJsonlPath: primaryAgent ? (primaryAgent.jsonl_path || '') : '',
        // agent_sessions has no cwd column — getSessionIdentity's `pa.project_path || pa.cwd`
        // reduces to project_path (pa.cwd is always undefined on the SELECT * row too).
        primaryProjectPath: primaryAgent ? (primaryAgent.project_path || '') : '',
        primaryProvider: primaryAgent ? (primaryAgent.provider || '') : '',
        primaryFileSize: primaryAgent ? Number(primaryAgent.file_size || 0) : 0,
        agentSessionIds: agents.map((agent) => agent.agent_session_id).filter(Boolean),
        agentWorkspaces: agents.map((agent) => ({
          projectPath: agent.project_path || '',
          gitBranch: agent.git_branch || '',
        })).filter((workspace) => workspace.projectPath),
        ctmCwd: ctm ? (ctm.cwd || '') : '',
        ctmProjectPath: ctm ? (ctm.project_path || '') : '',
        ctmProvider: ctm ? (ctm.provider || '') : '',
        scrollbackAgentType: scrollback ? (scrollback.agent_type || '') : '',
        scrollbackAgentSessionId: scrollback ? (scrollback.agent_session_id || '') : '',
        scrollbackProviderResumeId: scrollback ? (scrollback.provider_resume_id || '') : '',
        scrollbackCwd: scrollback ? (scrollback.cwd || '') : '',
        scrollbackCmd: scrollback ? (scrollback.cmd || '') : '',
      };
    } catch {
      assertLive();
      identities[id] = null; // expected: legacy per-id SQL failures yield null
    }
  }

  return identities;
}

async function transcriptExists(candidate, db, assertLive) {
  assertLive();
  const source = await transcriptSource.resolveTranscriptSource(candidate, { db, learnSiblingLength: false });
  assertLive();
  return source.state !== 'missing';
}

async function resolveItemPath(item, identity, homeDir, db, assertLive) {
  try {
    // The legacy batch resolver trusts complete live fields without consulting DB paths.
    // Explicit item paths remain first; stale DB paths only enrich incomplete live items.
    const hasLiveParts = !!(item.agentId && item.cwd);
    const direct = item.directJsonl || (!hasLiveParts && identity?.primaryJsonlPath) || '';
    if (direct && await transcriptExists(direct, db, assertLive)) return direct;
    const agentId = item.agentId || identity?.primaryAgentSessionId || '';
    const cwd = item.cwd || identity?.primaryProjectPath || identity?.ctmCwd || '';
    if (agentId && cwd) {
      const candidate = path.join(homeDir || homeDirectory() || '', '.claude', 'projects',
        encodeClaudeProjectEntry(cwd, { homeDir }), `${agentId}.jsonl`);
      if (await transcriptExists(candidate, db, assertLive)) return candidate;
    }
  } catch (error) {
    assertReadLive(assertLive, error);
    return ''; // expected: legacy path preparation is best-effort per item
  }
  return '';
}

async function getSessionIdentitiesCompact(payload, db, assertLive) {
  assertLive();
  const hasItems = Array.isArray(payload.items);
  const items = boundedRows('getSessionIdentitiesCompact', hasItems ? payload.items : []);
  const ids = hasItems ? boundedRows('getSessionIdentitiesCompact', [...new Set([
    ...(Array.isArray(payload.ids) ? payload.ids : []),
    ...items.filter((item) => item?.id).map((item) => item.id),
  ].filter(Boolean))]) : payload.ids;
  const identityPayload = hasItems ? {
    ...payload,
    ids,
  } : payload;
  const identities = readSessionIdentities(identityPayload, db, assertLive);
  if (!hasItems) return { identities };
  const paths = {};
  for (const item of items) {
    assertLive();
    if (!item?.id) continue;
    const resolvedPath = await resolveItemPath(item, identities[item.id], payload.homeDir, db, assertLive);
    Object.defineProperty(paths, String(item.id), { value: resolvedPath, enumerable: true, configurable: true, writable: true });
    assertLive();
  }
  return { identities, paths };
}

// The evidence read behind the printed-path grant. Only text the user could have been shown counts
// — assistant reasoning and raw tool output are deliberately excluded, because any command
// output can print a path. One instr() clause per needle, bounded to 4 needles and 8
// rows, so a miss on the largest session stays a cheap read on the async DB lane.
const MENTION_KINDS = "'assistant_final','assistant_progress','user_prompt','context_note'";

function findSessionTextMentions(payload, db, assertLive) {
  assertLive();
  const d = db;
  const sessionId = String(payload?.sessionId || '').trim();
  const needles = Array.isArray(payload?.needles)
    ? payload.needles.filter(needle => typeof needle === 'string' && needle.length > 0)
    : [];
  // The caller sends 1..4 needles; anything else is not a request this op serves.
  if (!d || !sessionId || !needles.length || needles.length > 4) return { texts: [] };
  if (!hasTable(d, 'conversation_text_items_v2')) return { texts: [] };
  try {
    const clauses = needles.map(() => 'instr(text, ?) > 0').join(' OR ');
    const rows = d.prepare(
      `SELECT text FROM conversation_text_items_v2
        WHERE session_id = ? AND kind IN (${MENTION_KINDS})
          AND (${clauses}) LIMIT 8`
    ).all(sessionId, ...needles);
    return { texts: rows.map(row => String(row?.text || '')).filter(Boolean) };
  } catch (error) {
    assertReadLive(assertLive, error);
    return { texts: [] }; // HANDLE: an unreadable conversation store counts as a miss (fail closed)
  }
}

module.exports = { statTranscripts, getSessionIdentitiesCompact, findSessionTextMentions };
