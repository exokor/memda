'use strict';

const { normalizeAgentType } = require('./agent-capabilities');
const { encodeClaudeProjectSegment } = require('./resume-cwd');
const sessionEmpty = require('./session-empty');
const { queryAllSessionsData } = require('./all-sessions-query');
const { compatibilityModelFact } = require('./coding-session-model-projection');
const { shouldIncludeRecentSession } = require('./recent-session-visibility');

function inferModelProvider(model) {
  const value = String(model || '');
  if (!value || /^<[^>]+>$/.test(value)) return '';
  if (value.startsWith('claude-')) return 'anthropic';
  if (value.startsWith('codex-') || value.startsWith('gpt-') || /^(?:o1|o3|o4)-/.test(value)) return 'openai';
  if (value.startsWith('gemini-')) return 'google';
  if (value.startsWith('deepseek-')) return 'deepseek';
  if (value.startsWith('kimi-') || value.startsWith('moonshot-')) return 'moonshot';
  if (value.startsWith('glm-')) return 'zai';
  return 'unknown';
}

// A session's stored `first_message` can be a legacy CTM/peer delivery — the
// v2→agent_sessions backfill (db/parts/28-get-session-4.js) takes the first `kind='user_prompt'` row
// with no provenance test, and the transcript parser has the same gap. The predicate is the read
// side of that rule: a text it rates `session` is dropped here so the caller falls through to the next
// field it already has (last_user_content / first_assistant_text).
const { messageOrigin } = require('../public/js/core/message-origin');

function _ownerFirstMessage(value) {
  const text = String(value || '');
  if (!text) return '';
  return messageOrigin({ role: 'user', text }).origin === 'owner' ? text : '';
}

// The local envelope classifier and display-title picker are DELETED —
// the envelope rule (`/^<[a-z_-]+>$/`, rank ≤ 20) and the precedence live only in
// lib/session-title/policy.js#resolveTitleView. `isEnvelopeTitle` is imported for the legacy `title`
///`aiTitle` compat fields ONLY (they keep the stored-title meaning old phone caches read); the
// owner predicate on `first_message` (`_ownerFirstMessage`, above) is NOT a title rule and stays.
const { resolveTitleView, membershipForRow, isEnvelopeTitle } = require('./session-title/policy');

function providerChildFields(row) {
  return {
    threadSource: String(row?.thread_source || row?.threadSource || '').trim().toLowerCase(),
    parentAgentSessionId: String(
      row?.parent_agent_session_id || row?.parentAgentSessionId
      || row?.parent_thread_id || row?.parentThreadId || '',
    ).trim(),
  };
}

function isProviderChildAgentRow(row) {
  const fields = providerChildFields(row);
  return !!fields.parentAgentSessionId && fields.threadSource === 'subagent';
}

function isProviderChildSessionRow(row) {
  const agents = Array.isArray(row?.agent_sessions) ? row.agent_sessions : [];
  return agents.length > 0 ? agents.every(isProviderChildAgentRow) : isProviderChildAgentRow(row);
}

function rowAgentSessionIds(row) {
  const ids = [];
  const add = (value) => {
    const clean = String(value || '').trim();
    if (clean && !ids.includes(clean)) ids.push(clean);
  };
  if (Array.isArray(row?.agent_session_ids)) row.agent_session_ids.forEach(add);
  else String(row?.agent_session_ids || '').split(',').forEach(add);
  add(row?.agent_session_id);
  return ids;
}

function normalizeTimestamp(value) {
  if (value == null || value === '') return '';
  const clean = String(value).trim();
  if (/^\d+(?:\.\d+)?$/.test(clean)) {
    const numeric = Number(clean);
    return Number.isFinite(numeric) && numeric > 0 ? new Date(numeric).toISOString() : '';
  }
  return Number.isFinite(Date.parse(clean)) ? clean : '';
}

// The rebuild reads the DURABLE columns only, so
// a migrated or hook-first `agent_sessions` row — `_handleClaudeWatcherNew`'s already-indexed OWNER
// branch (server.js:15142-15148) writes the transcript LINK and nothing else, and only a full
// `?rescan=1` pass backfills the rest — served `firstMessage: ''`, `userMsgCount: 0`, `gitBranch: ''`,
// `model: ''` while the transcript it already points at still carried all four. The persisted snapshot
// is a projection of the LIVE scan, which derives them from that transcript (session-utils
// `parseSessionFile`), which is why the two disagreed. Re-derive them the same way, here.
//
// Bounded by construction: a row with its summary (first message and user turns) is never read, and a
// read is cached per transcript path behind a TTL + stat signature, so a rebuild costs at most one
// stat per incomplete row per TTL window and one parse per transcript CHANGE (never once per poll). Bounds and eviction are
// the whole point: the durable columns exist precisely so a catalog rebuild does not re-parse the corpus.
const TRANSCRIPT_FACTS_TTL_MS = 30_000;
const TRANSCRIPT_FACTS_MAX_ENTRIES = 512;
const _transcriptFactsCache = new Map(); // transcript path -> { at, statKey, facts }

/**
 * The transcript-derived recent-session facts for one file, or `null` when it cannot be read.
 * Keyed by the logical path; a missing, archived, rotated or virtual transcript yields `null` so the
 * caller keeps the durable columns. `parseSessionFile` is the SAME parser the live scan uses, so the
 * rebuild and the live list cannot drift on what a transcript says.
 *
 * @param {string} jsonlPath the row's `jsonl_path`
 * @param {string} [projectPath] the row's project/cwd — the parser's fallback for a transcript with no `cwd`
 * @returns {{firstMessage:string,userMsgCount:number,gitBranch:string,model:string,modelProvider:string}|null}
 */
function readTranscriptFacts(jsonlPath, projectPath) {
  const key = String(jsonlPath || '');
  if (!key) return null;
  const now = Date.now();
  const cached = _transcriptFactsCache.get(key);
  if (cached && now - cached.at < TRANSCRIPT_FACTS_TTL_MS) return cached.facts;
  let entry = { at: now, statKey: '', facts: null };
  try {
    // The stat goes through lib/transcript-source.js (the one module allowed to touch a transcript
    // path) so an archived/trashed original still reports its real identity; the parse stays with the
    // live scan's own reader.
    const stat = require('./transcript-source').statTranscriptSync(key, {});
    const statKey = `${stat.exists}:${stat.size}:${stat.mtimeMs}:${stat.dev}:${stat.ino}`;
    if (cached && cached.statKey === statKey) {
      cached.at = now;
      return cached.facts;
    }
    const parsed = stat.exists ? require('../session-utils').parseSessionFile(key, projectPath || '', '') : null;
    entry = {
      at: now,
      statKey,
      facts: parsed ? {
        firstMessage: parsed.firstMessage || '',
        userMsgCount: Number(parsed.userMsgCount) || 0,
        gitBranch: parsed.gitBranch || '',
        model: parsed.model || '',
        modelProvider: parsed.modelProvider || '',
      } : null,
    };
  } catch {
    /* expected: missing/rotated/virtual transcript — the durable columns stay the answer */
  }
  if (_transcriptFactsCache.size >= TRANSCRIPT_FACTS_MAX_ENTRIES && !_transcriptFactsCache.has(key)) {
    _transcriptFactsCache.delete(_transcriptFactsCache.keys().next().value);
  }
  _transcriptFactsCache.set(key, entry);
  return entry.facts;
}

/**
 * The transcript-derived facts for an agent row whose transcript SUMMARY is incomplete
 * (`null` for a row that already has its first message and user-turn count, which is never read).
 *
 * This used to read only a row that carried NO durable fact at all. A row whose
 * session has a transcript-turn model_state already carries the MODEL — the model-state writer
 * mirrors the observed turn into `model` / `model_last_turn` (and a later turn can bump
 * `user_msg_count`) — but nothing on that path writes `first_message` or `git_branch`, so the
 * "any durable fact" guard skipped the read and the catalog served the model with an empty summary.
 * Whether to read is decided by the summary alone; each field then falls back on its own (the model
 * still prefers the durable/model_state value). `git_branch` alone does not trigger a read (a non-git
 * project has none for good); it rides along whenever the transcript is read.
 */
function transcriptFactsForAgent(agent) {
  if (agent?.first_message && Number(agent?.user_msg_count || 0) > 0) return null;
  return readTranscriptFacts(agent?.jsonl_path, agent?.project_path);
}

function mapAgent(agent, parentRow, options = {}) {
  const project = agent?.project_path || parentRow?.project_path || parentRow?.cwd || '';
  const provider = normalizeAgentType(agent?.provider || parentRow?.provider || '')
    || agent?.provider || parentRow?.provider || '';
  const isMemda = provider === 'memda';
  // The durable `agent_sessions.model` column can still be
  // EMPTY for a session that already reported model facts (a hook-first write records
  // model_source/model_last_turn from the first turn but not the resolved column, and nothing
  // backfills it). The persisted snapshot — a projection of the live, transcript-derived list —
  // carries the model, so the DB rebuild must name the same model instead of `''`. The observed
  // last turn is the model this session actually ran; prefer it over reporting no model at all.
  // The rule above recovered the model from the
  // OBSERVED-TURN columns. A migrated or hook-first row has neither those nor the four durable
  // facts — `_handleClaudeWatcherNew`'s already-indexed OWNER branch (server.js:15142-15148) writes
  // the transcript LINK and nothing else, so `first_message` / `user_msg_count` / `git_branch` /
  // `model` stay empty for the life of the row (the creating branch at server.js:15184-15189 writes
  // them, and only a full `?rescan=1` pass backfills the rest). The transcript the row points at
  // still has them, which is why the persisted snapshot — a projection of the live scan — carries
  // them and the DB rebuild did not. Read them back through the SAME parser the live scan uses,
  // behind the TTL + stat cache above, for a row whose summary (first message, user turns) is
  // incomplete — a row WITH a model, e.g. mirrored from a transcript-turn model_state,
  // still needs its summary.
  const facts = transcriptFactsForAgent(agent);
  const model = agent?.model || agent?.model_last_turn || facts?.model || '';
  // Same rule for the host. `mapRecentSessionRow` already falls back to this host
  // (`row.hostname || primary?.hostname || <this host>`); a nested agent row that never got a
  // hostname stamped must not contradict its own parent row by reporting `''`.
  const hostname = String(agent?.hostname || parentRow?.hostname || options.hostname || '');
  const lastMessageAt = isMemda ? '' : (agent?.last_message_at || '');
  const createdAt = agent?.created_at || '';
  return {
    agentSessionId: agent?.agent_session_id || '',
    providerResumeId: agent?.provider_resume_id || '',
    ctmSessionId: agent?.ctm_session_id || parentRow?.id || '',
    provider,
    agent: provider,
    project,
    projectEntry: project ? encodeClaudeProjectSegment(project) : '',
    jsonlPath: agent?.jsonl_path || '',
    firstMessage: _ownerFirstMessage(agent?.first_message) || _ownerFirstMessage(facts?.firstMessage) || '',
    userMsgCount: Math.max(Number(agent?.user_msg_count || 0), Number(facts?.userMsgCount || 0)),
    fileSize: Number(agent?.file_size || 0),
    modifiedAt: isMemda ? (lastMessageAt || createdAt) : (agent?.modified_at || ''),
    fileModifiedAt: isMemda ? '' : (agent?.modified_at || ''),
    lastMessageAt,
    lastActivityAt: lastMessageAt,
    hostname,
    model,
    // The read query ALIASES `model_provider` to the AGENT TYPE when the durable column is
    // empty (`COALESCE(NULLIF(a.model_provider, ''), a.provider)` — lib/all-sessions-query.js), so a
    // claude-code row reported the agent name (`claude`) where the snapshot reports the MODEL's
    // provider (`anthropic`). The model is the truth for this field; the aliased column is the
    // fallback for a row that names no model at all.
    modelProvider: inferModelProvider(model) || agent?.model_provider || '',
    modelSelected: agent?.model_selected || '',
    modelSource: agent?.model_source || '',
    modelObservedAt: Number(agent?.model_observed_at) || 0,
    modelLastTurn: agent?.model_last_turn || '',
    gitBranch: agent?.git_branch || facts?.gitBranch || '',
    slug: agent?.slug || '',
    threadSource: agent?.thread_source || '',
    parentAgentSessionId: agent?.parent_agent_session_id || '',
    agentNickname: agent?.agent_nickname || '',
    agentRole: agent?.agent_role || '',
    createdAt,
    updatedAt: agent?.updated_at || '',
  };
}

/**
 * The OWNER of a catalog row — the
 * instance that executes it, falling back to its current owner. Unlike `machineFactsForRecentRow`
 * this is unconditional: a box has no registered machines at all, so the tag path yields nothing
 * there, and owner truth is exactly what a forwarded `owner=self` request filters on. Exported so
 * the search projection (lib/api/session-messages.js) reads the same expression.
 */
function recentRowOwnerInstanceId(row) {
  return String(row?.execution_host_instance_id || row?.current_owner_instance_id || '').trim();
}

/**
 * The machine tag for a recent row — the row's EXECUTION host
 * (falling back to its current owner) when that id names a REGISTERED machine and is not this host
 * or its lineage (`machineTags.localIds`). `machineHealth` is deliberately not stamped on recents:
 * they are history.
 *
 * `machineTags` is main's cheap registry snapshot (`{machines, localIds}`), passed through the
 * read-pool op input. With NO machines the result is null, so the row gains no key at all and the
 * response stays byte-identical to the earlier projection.
 */
function machineFactsForRecentRow(row, options = {}) {
  const tags = options && options.machineTags;
  const machines = Array.isArray(tags?.machines) ? tags.machines : null;
  if (!machines || machines.length === 0) return null;
  const id = String(row?.execution_host_instance_id || row?.current_owner_instance_id || '').trim();
  if (!id) return null;
  const localIds = Array.isArray(tags.localIds) ? tags.localIds : [];
  if (localIds.includes(id)) return null;
  const machine = machines.find((candidate) => candidate && String(candidate.instanceId || '') === id);
  if (!machine) return null;
  return { machine: id, machineName: String(machine.displayName || '') };
}

function mapRecentSessionRow(row, options = {}) {
  const hostname = String(options.hostname || '');
  const agentSessions = (Array.isArray(row?.agent_sessions) ? row.agent_sessions : [])
    .map((agent) => mapAgent(agent, row, options))
    .filter((agent) => agent.agentSessionId);
  const primary = agentSessions.find((agent) => agent.agentSessionId === row?.agent_session_id)
    || agentSessions[0] || null;
  const project = row?.project_path || row?.cwd || primary?.project || '';
  const provider = normalizeAgentType(row?.provider || primary?.provider || '')
    || row?.provider || primary?.provider || undefined;
  const isMemda = provider === 'memda';
  const modelFact = compatibilityModelFact(row?.model_state);
  const model = modelFact?.value || (row?.model_state ? '' : row?.model || primary?.model || '');
  const modelProvider = row?.model_state
    ? (modelFact?.providerId || (modelFact?.value === row?.model ? row?.model_provider || '' : '') || '')
    : (row?.model_provider || primary?.modelProvider || inferModelProvider(model));
  const userMsgCount = Math.max(0, Number(row?.user_msg_count || 0),
    ...agentSessions.map((agent) => Number(agent.userMsgCount || 0)));
  const fileSize = Number(row?.file_size || primary?.fileSize || 0);
  const fileModifiedAt = isMemda ? '' : (row?.modified_at || primary?.fileModifiedAt || '');
  const lastMessageAt = isMemda ? '' : (row?.last_message_at || primary?.lastMessageAt || '');
  const createdAt = isMemda
    ? (normalizeTimestamp(row?.startup_created_at) || row?.created_at || primary?.createdAt || '')
    : (row?.created_at || primary?.createdAt || '');
  const activityAt = isMemda
    ? (normalizeTimestamp(row?.startup_activity_at) || createdAt)
    : lastMessageAt;
  // The one resolver over the row's own stored title fields. The owner
  // predicate is still applied to `first_message` (an envelope delivery is not a prompt). `program`
  // is not yet stamped at this point (lib/program/payload-program.js#annotateProgramRows runs after
  // this map), so membership from the row is null here.
  // The session's own resolved first message: the row's durable column when it carries a human
  // prompt, else the newest agent row's (transcript-derived). The fallback chain must
  // read the SAME value the payload exposes, or a migrated row (durable `first_message` empty,
  // transcript on disk) would resolve an empty title while the live row resolves the prompt.
  const firstMessage = _ownerFirstMessage(row.first_message) || primary?.firstMessage || '';
  const titleView = resolveTitleView(
    { ...row, first_message: firstMessage },
    membershipForRow(row),
  );
  const storedTitle = typeof row?.title === 'string' ? row.title : '';
  const legacyStoredTitle = storedTitle !== '' && !isEnvelopeTitle(storedTitle) ? storedTitle : '';
  const session = {
    sessionId: row.id,
    project,
    projectEntry: project ? encodeClaudeProjectSegment(project) : '',
    cwd: row.cwd || project,
    firstMessage,
    // The one resolver produces `titleView`; `displayTitle` is its `text`.
    // The legacy `title`/`aiTitle` keep their old stored-title meaning (an envelope stored title is
    // not a title) because the visibility rule reads them for a row whose only content is its name —
    // deriving them from the resolver would drop a rank-0 named row as empty.
    titleView,
    title: legacyStoredTitle,
    aiTitle: legacyStoredTitle,
    displayTitle: titleView.text,
    titleSource: titleView.source,
    isEmpty: true,
    userMsgCount,
    userRenamed: !!row.user_renamed,
    starred: !!row.starred,
    renameName: row.rename_name || '',
    modifiedAt: isMemda
      ? activityAt
      : (fileModifiedAt || primary?.modifiedAt || row.updated_at || row.created_at || ''),
    fileModifiedAt,
    lastMessageAt,
    lastActivityAt: activityAt,
    timestamp: createdAt,
    version: '',
    gitBranch: row.git_branch || primary?.gitBranch || '',
    fileSize,
    agent: provider,
    provisionalId: row.id,
    agentSessionId: primary && primary.agentSessionId !== row.id ? primary.agentSessionId : undefined,
    agentSessionIds: agentSessions.map((agent) => agent.agentSessionId),
    agentSessions,
    model,
    modelProvider,
    modelSelected: row.model_state ? row.model_state.selection?.value || '' : row.model_selected || primary?.modelSelected || '',
    modelSource: modelFact?.source || row.model_state?.selection?.source || row.model_source || primary?.modelSource || '',
    modelObservedAt: Number(modelFact?.observedAtMs ?? row.model_state?.selection?.observedAtMs ?? row.model_observed_at ?? primary?.modelObservedAt ?? 0) || 0,
    modelLastTurn: row.model_state ? row.model_state.lastCompletedTurn?.value || '' : row.model_last_turn || primary?.modelLastTurn || '',
    model_state: row?.model_state || null,
    modelState: row?.model_state || null,
    hostname: row.hostname || primary?.hostname || hostname,
    threadSource: row.thread_source || primary?.threadSource || '',
    parentAgentSessionId: row.parent_agent_session_id || primary?.parentAgentSessionId || '',
    agentNickname: row.agent_nickname || primary?.agentNickname || '',
    agentRole: row.agent_role || primary?.agentRole || '',
    // Owner truth, unconditionally — a box registers no machines, so the machine tag
    // above never fires there and `owner=self` filters on THIS key. Empty string = unknown owner.
    ownerInstanceId: recentRowOwnerInstanceId(row),
    // The machine tag, only when this row's execution host is a registered box.
    ...(machineFactsForRecentRow(row, options) || {}),
  };
  return sessionEmpty.applyRecentSessionEmptyState(session, row);
}

function mapRecentSessionRows(rows, options = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const claimedAgentIds = new Set();
  for (const row of list) {
    for (const id of rowAgentSessionIds(row)) if (id && id !== row.id) claimedAgentIds.add(id);
  }
  return list
    .filter((row) => !isProviderChildSessionRow(row) && !claimedAgentIds.has(row.id))
    .map((row) => ({ row, session: mapRecentSessionRow(row, options) }))
    .filter(({ row, session }) => session?.sessionId && shouldIncludeRecentSession(row, session, options))
    .map(({ session }) => session);
}

async function mapRecentSessionRowsCooperatively(rows, options = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const sliceMs = Math.max(1, Number(options.sliceMs || 8));
  let sliceStartedAt = Date.now();
  const yieldIfNeeded = async () => {
    if (Date.now() - sliceStartedAt < sliceMs) return;
    await new Promise((resolve) => setImmediate(resolve));
    sliceStartedAt = Date.now();
  };
  const claimedAgentIds = new Set();
  for (const row of list) {
    for (const id of rowAgentSessionIds(row)) if (id && id !== row.id) claimedAgentIds.add(id);
    await yieldIfNeeded();
  }
  const mapped = [];
  for (const row of list) {
    if (!isProviderChildSessionRow(row) && !claimedAgentIds.has(row.id)) {
      const session = mapRecentSessionRow(row, options);
      if (session?.sessionId && shouldIncludeRecentSession(row, session, options)) mapped.push(session);
    }
    await yieldIfNeeded();
  }
  return mapped;
}

function queryRecentCatalogSessions(db, options = {}) {
  return mapRecentSessionRows(queryAllSessionsData(db), options);
}

module.exports = {
  isProviderChildAgentRow,
  isProviderChildSessionRow,
  machineFactsForRecentRow,
  mapRecentSessionRow,
  mapRecentSessionRows,
  mapRecentSessionRowsCooperatively,
  queryRecentCatalogSessions,
  recentRowOwnerInstanceId,
  rowAgentSessionIds,
};
