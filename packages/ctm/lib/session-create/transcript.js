'use strict';

const path = require('path');

let _getDeps = null;

function configure(getDeps) {
  if (typeof getDeps !== 'function') throw new TypeError('session-create transcript requires a dependency getter');
  _getDeps = getDeps;
}

// ------------------------------------------------------------------------------------------------
// The boot must never MINT a transcript silently.
//
// A boot create that is a restore (or a resume) is handed the row of a session that already ran, and that row
// carries the transcript path it was written to (`agent_sessions.jsonl_path`, read through
// `dbModule.getSessionIdentity`, the accessor the rest of the boot already uses). The path the boot COMPUTES
// (`deps.memdaTranscriptPathForSession`) is a MINT: the resolver's current spelling under the CURRENT sessions
// dir, which is not where a migrated hub home keeps its transcript (`<sessions>/<project>/<slug>/<id>.jsonl`,
// or the live-data store). Two one-line stubs appearing under `<sessions>/` for sessions whose real transcript
// sat elsewhere, with no log line at all, is what this rules out:
//
//   (a) a stored path whose file is there WINS -- the session is opened on its own transcript and nothing new
//       is written. This is also what feeds the `.bak` twin guard: a stored path whose only surviving
//       file is its `.jsonl.bak` twin is preferred, and the guard restores it before `createSession` runs;
//   (b) a stored path whose file is GONE -- or a restore/resume with no stored path at all -- still creates as
//       today, but says so in ONE line: `session=<row id> reason=<why>`, ids and reasons only, never a file
//       path and never content;
//   (c) a brand-new session -- not a restore, not a resume -- with no stored path is the normal case and stays
//       SILENT. The discriminator is `reuseTranscript` (`msg._isRestore === true || launch.memdaResumeRequest`):
//       a restore/resume is a session that HAD history, a fresh create never did.
//
// A reset create (`reuseTranscript === false`) never reuses a stored path even when its file is there: `createSession`
// truncates a reset, and a fresh create must not truncate a transcript it did not write. That case is reported too
// (`stored_path_ignored_on_reset`) -- the row named a transcript and the run has to be able to see that it was not
// the one opened.
const MINT_REASON = Object.freeze({
  storedPathMissing: 'stored_path_missing',
  noStoredPathWithHistory: 'no_stored_path_with_history',
  storedPathIgnoredOnReset: 'stored_path_ignored_on_reset',
});

/** The transcript path this session's ROW says it was written to, or '' (no row, no such column, no db handle). */
function storedTranscriptPathFor(deps, id) {
  const api = deps && deps.dbModule;
  if (!api || typeof api.getSessionIdentity !== 'function' || !id) return '';
  try {
    const row = api.getSessionIdentity(id) || null;
    return String((row && row.primaryAgent && row.primaryAgent.jsonl_path) || '').trim();
  } catch {
    return ''; /* expected: the DB handle is not open yet at this point of the boot (or this read cannot serve the row); a create with no readable row is the no-stored-path case below */
  }
}

/** Does a transcript FILE exist at `storedPath` (the plain name, or its `.bak` twin)? Two stats, never a walk. */
function transcriptFileExistsAt(deps, storedPath) {
  const api = deps && deps.memdaTranscript;
  const file = String(storedPath || '').trim();
  if (!api || typeof api.sessionTranscriptFileExists !== 'function' || !file) return false;
  const dir = path.dirname(file);
  const base = path.basename(file).replace(/\.jsonl(\.bak)?$/, '');
  return api.sessionTranscriptFileExists(dir, base) === true;
}

/** One line per create, never more: a create can compute its path twice (the requested spelling, then the one the restored meta carries). */
function createMintNotice() {
  let logged = false;
  return {
    log(id, reason) {
      if (logged) return;
      logged = true;
      console.error(`[memda-transcript] minted transcript session=${id} reason=${reason}`);
    },
  };
}

/** The transcript path this create opens, with the rule above applied. See the block comment for why. */
function createTranscriptPath(deps, { id, chatSessionId, reuseTranscript, notice }) {
  const minted = deps.memdaTranscriptPathForSession(id, chatSessionId);
  const stored = storedTranscriptPathFor(deps, id);
  if (!stored) {
    if (reuseTranscript) notice.log(id, MINT_REASON.noStoredPathWithHistory);
    return minted;
  }
  // A stored `.jsonl.bak` row names a twin: the plain name is what the session is written to (the guard
  // restores the twin onto it before createSession runs).
  const storedPlain = stored.endsWith('.jsonl.bak') ? stored.slice(0, -'.bak'.length) : stored;
  if (!transcriptFileExistsAt(deps, storedPlain)) {
    notice.log(id, MINT_REASON.storedPathMissing);
    return minted;
  }
  if (!reuseTranscript) {
    notice.log(id, MINT_REASON.storedPathIgnoredOnReset);
    return minted;
  }
  return storedPlain;
}

async function createMemdaSession(state) {
  if (state.agentType !== 'memda') return false;
  const deps = _getDeps();
  const { msg, ws, id, preparedLaunchPlan, cwd } = state;
  const launch = state.launchParams;
  const existingTitle = launch.existingTitle;
  const hasExplicitClientTitle = launch.hasExplicitClientTitle;
  let label = launch.label;
  let title = launch.title;
  let modelId = launch.model_id;
  let modelProvider = launch.model_provider;
  if (!launch.requestedTitle) label = title = 'Memda session';
  const memdaUserRenamed = !!(existingTitle?.userRenamed || hasExplicitClientTitle);
  // A `titleIntent:'program'` launch names a PROGRAM session (rank 40, user_renamed 0).
  const programTitled = launch.titleIntent === 'program';
  let modelRegistryId = msg.model_registry_id || msg.modelRegistryId || '';
  let modelProviderId = msg.model_provider_id || msg.provider_id || '';
  let modelPinned = false;
  let routingPref = null;
  try {
    const pref = preparedLaunchPlan.modelPreference || null;
    routingPref = pref;
    if (pref?.model_id) {
      modelId = pref.model_id;
      modelProvider = pref.provider_type || modelProvider || null;
      modelRegistryId = pref.registry_id || modelRegistryId || '';
      modelProviderId = pref.provider_id || modelProviderId || '';
      modelPinned = Number(pref.pinned) !== 0;
    }
  } catch (error) {
    deps.logError('[memda-session] model preference restore error:', error.message);
  }
  if (!modelId) {
    const defaults = await deps.resolveMemdaDefaultModelSelectionFromOwner();
    modelId = defaults.model_id || null;
    modelProvider = defaults.model_provider || null;
  }
  const requestedChatSessionId = msg.chatSessionId || deps.memdaTranscript.resolveSessionTranscriptId(id, '');
  const reuseTranscript = msg._isRestore === true || launch.memdaResumeRequest;
  // The row's stored transcript path wins when a file is there; every other mint is reported once (see the
  // MINT_REASON block at the top of this file).
  const mintNotice = createMintNotice();
  let jsonlPath = createTranscriptPath(deps, { id, chatSessionId: requestedChatSessionId, reuseTranscript, notice: mintNotice });
  // An archived log is restored BEFORE its meta is read or createSession runs; when the restore fails the
  // rejection stops the open here and nothing is created. The same rule (`bakTwin`) applies to a log whose only
  // surviving bytes are a `<id>.jsonl.bak` twin -- it comes back (from any spelling the session-id resolver accepts
  // for this session) before `readSessionMeta`, so the boot reads the surviving meta instead of writing a fresh stub
  // beside it, and an ambiguous twin stops the open with a report.
  await deps.memdaTranscript.ensureMemdaTranscriptPlain(jsonlPath, { bakTwin: true });
  const restoredMeta = reuseTranscript ? deps.memdaTranscript.readSessionMeta(jsonlPath) : null;
  const agentMode = msg.agentMode || msg.agent_mode || restoredMeta?.agentMode
    || restoredMeta?.agent_mode || 'coding';
  const agentKind = msg.agentKind || msg.agent_kind || restoredMeta?.agentKind
    || restoredMeta?.agent_kind || (agentMode === 'coding' ? 'memda-coding' : 'memda-chat');
  const taskType = msg.taskType || msg.task_type || restoredMeta?.taskType
    || restoredMeta?.task_type || (agentMode === 'coding' ? 'coding' : 'chat');
  const chatSessionId = msg.chatSessionId || restoredMeta?.chatSessionId || deps.memdaTranscript.resolveSessionTranscriptId(id, '');
  const initialMessage = String(msg.initialMessage || msg.initial_message || '').trim();
  if (chatSessionId !== requestedChatSessionId) {
    // Same rule as above: the row's stored path still wins, so a restored log is never abandoned in favour of a
    // freshly minted file under the meta's spelling. The notice object keeps this to the ONE line per create.
    jsonlPath = createTranscriptPath(deps, { id, chatSessionId, reuseTranscript, notice: mintNotice });
    await deps.memdaTranscript.ensureMemdaTranscriptPlain(jsonlPath, { bakTwin: true });
  }
  const restoredTail = reuseTranscript ? deps.memdaTranscript.readLastEventInfo(jsonlPath) : null;
  const createResult = deps.memdaTranscript.createSession(jsonlPath, {
    reset: !reuseTranscript, sessionId: id, chatSessionId, cwd, label: title,
    modelId: modelId || '', modelProvider: modelProvider || '', agentMode, agentKind, taskType,
  });
  const seeded = deps.memdaTranscript.seedConversation(jsonlPath, {
    sessionId: id, chatSessionId, cwd, parentUuid: createResult?.uuid || null,
    messages: msg.seedMessages || msg.seed_messages || [],
  });
  const legacyNow = deps.now();
  const activitySeed = deps.memdaActivityRecencyEnabled
    ? deps.memdaActivityRecency.durableActivitySeed({
        isRestore: reuseTranscript, now: legacyNow, task: msg, transcriptMeta: restoredMeta,
        transcriptLastEventAt: restoredTail?.activityTimestampMs,
        lastMessageAt: msg.last_message_at || msg.lastMessageAt,
      })
    : {
        createdAtMs: legacyNow, createdAtDurable: false, lastActivityMs: legacyNow,
        lastMeaningfulActivityAtMs: legacyNow, durableEventAtMs: restoredTail?.timestampMs || 0,
      };
  const session = {
    id, type: 'memda', title: title || 'Memda session', label: title || 'Memda session', cwd,
    clients: ws ? [ws] : [], createdAt: activitySeed.createdAtMs,
    _ctmOriginalCreatedAt: activitySeed.createdAtMs, _createdAtDurable: activitySeed.createdAtDurable,
    lastActivity: activitySeed.lastActivityMs,
    lastMeaningfulActivityAt: activitySeed.lastMeaningfulActivityAtMs,
    _lastMemdaDurableEventAt: activitySeed.durableEventAtMs,
    agentSessionId: chatSessionId, agentMode, agentKind, taskType, chatSessionId, jsonlPath,
    abortController: null, model_id: modelId || null, model_provider: modelProvider || null,
    model_registry_id: modelRegistryId, model_provider_id: modelProviderId, model_pinned: modelPinned,
    smart_routing_mode: deps.smartRoutingManager.normalizeAutoRoutingMode(
      routingPref?.smart_routing_mode || routingPref?.smartRoutingMode || 'models',
    ),
    smart_routing_agent_filter: deps.smartRoutingManager.normalizeAgentFilter(
      routingPref?.smart_routing_agent_filter || routingPref?.smartRoutingAgentFilter || '',
    ),
    userRenamed: memdaUserRenamed,
    _attentionDismissedAt: deps.attentionMarkerMs(
      msg._attentionDismissedAt ?? msg.attentionDismissedAt ?? msg.attention_dismissed_at,
      deps.now(), null, 'attentionDismissedAt',
    ),
    _attentionDismissedInputAt: deps.attentionMarkerMs(
      msg._attentionDismissedInputAt ?? msg.attentionDismissedInputAt ?? msg.attention_dismissed_input_at,
      deps.now(), null, 'attentionDismissedInputAt',
    ),
    _lastUserPromptInputAt: deps.attentionMarkerMs(
      msg._lastUserPromptInputAt ?? msg.lastUserPromptInputAt ?? msg.last_user_prompt_input_at,
      deps.now(), null, 'lastUserPromptInputAt',
    ),
    _memdaLastTranscriptUuid: seeded.lastUuid || createResult?.uuid || restoredTail?.uuid
      || deps.memdaTranscript.readLastUuid(jsonlPath) || null,
  };
  deps.setSessionAttentionFields(session, {});
  deps.setSession(id, session);
  deps.setupQueueForSession(id);
  deps.telemetry.track('ctm_session', { type: 'memda' });
  if (createResult) deps.recordMemdaTranscriptAppend(session, createResult);
  for (const record of seeded.records) deps.recordMemdaTranscriptAppend(session, record);
  try {
    // Reusing an existing
    // Memda transcript must not rewrite the row's title or its provenance — the client echoes
    // the displayed name back, and upsertSession keeps the stored value for any omitted
    // title key (or empty titleSource/titleStatus/titleStatusReason), so omit them on a resume
    // of a row that already has a title.
    const preserveTitleProvenance = !msg._isRestore
      && (launch.memdaResumeRequest || launch.isResumeLaunch) && !!existingTitle?.title;
    void deps.detachOwnerMutation('memda-session-created', () => deps.dbModule.upsertSession(id, {
      agentSessionId: chatSessionId, provider: 'memda', cwd, projectPath: cwd,
      ...(preserveTitleProvenance ? {} : {
        title: session.title, userRenamed: !!session.userRenamed,
        titleSource: session.userRenamed ? 'user' : (programTitled ? 'program' : ''),
        titleStatus: session.userRenamed ? 'user_renamed' : (programTitled ? 'program_named' : ''),
        titleStatusReason: session.userRenamed ? 'new_session_title' : '',
      }),
      jsonlPath, fileSize: 0, modifiedAt: '', model: modelId || '', hostname: deps.hostname,
    }));
  } catch (error) {
    deps.logError('[memda-session] index create error:', error.message);
  }
  if (!msg._isRestore) {
    void deps.addStartupTaskWithRetry('memda', [id, session.title, '', [], cwd, modelId, 'memda', chatSessionId]);
  }
  deps.sendMemdaSessionCreated(ws, session, launch.memdaResumeRequest ? { memdaResumed: true } : {});
  if (launch.memdaResumeRequest && ws) {
    deps.sendMemdaSessionHistory(ws, session, { source: 'memda-resume' })
      .catch((error) => deps.sendMemdaHistoryErrorFrame(ws, id, {}, error));
  }
  deps.broadcastSessionList(true, { reason: 'memda-session-created' });
  if (initialMessage) {
    setImmediate(() => {
      deps.handleMemdaMessage(ws, {
        type: 'memda-message', id, text: initialMessage, echoUser: true,
        source: 'new-session', agentMode, agentKind, taskType,
      }).catch((error) => {
        deps.logError('[memda-session] initial prompt failed:', error.message);
        if (ws?.readyState === 1) {
          deps.wsSend(ws, JSON.stringify({
            type: 'memda-error', id, error: error.message || 'Memda initial prompt failed',
          }));
        }
      });
    });
  }
  return true;
}

module.exports = { configure, createMemdaSession };
