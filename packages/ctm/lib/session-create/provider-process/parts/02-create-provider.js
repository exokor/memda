'use strict';
const S = require('../state');
const readCodex = require('./01-read-codex');

// The Codex 250k auto-compact cap (design rule, part A) is NOT
// applied in this file any more: its ONE site is the prepared-plan path, lib/launch-plan-worker.js
// (`applyCodexCompactCap`, called on the plan argv next to this file's codex-guard twin). Every codex
// create/restore/resume/auto-restart is plan-backed -- a create without a trusted plan is refused
// before any spawn by lib/session-create/identity.js#prepareCreate, and parts/01-read-codex.js refuses
// a codex plan with no durable generation -- so `args` here already carries the pair, exactly once.
// The comment lives OUTSIDE `createProviderSession` on purpose: the function is 558 own-lines over its
// budget at the merge-base, so any line added inside it fails tools/file-size-lint.js.

// A FRESH Claude lead create — not a restore, not a delegated worker, not a routed lead — launches on an
// EXPLICIT model source instead of on whatever the Claude CLI's mutable global `settings.json` happens to
// hold: the create pick (`msg.model_id`, rung b) first, else the box's OWNER default
// (`claude_lead_default_model`, lib/lead-default-model.js, rung c). The caller's own rungs — a
// `--model`/`-m` already in argv, or a non-blank ANTHROPIC_MODEL in the launch env — are
// `applyLaunchModelPin`'s own refusals (rung a) and are left exactly as they are.
//
// When the pin APPLIED, the same path (i) writes the session's lead-model pin (`source: 'ctm-default'`,
// at THIS spawn's reserved generation) so every later restore replays the chosen model, and (ii)
// records the resolved model on `state.model_id` — but only when that was empty — which is the value
// `startup_tasks.model_id` and the session object are built from a few lines below, so the chip reads it
// before the first turn.
//
// Nothing here throws and nothing blocks the spawn: a default-read failure is one bounded
// `lead-model-default-read-failed` diagnostic, and a pin-write failure is one bounded
// `lead-model-default-pin-failed` (the write is detached through `_detachOwnerMutation`, like every
// other owner write in this file). Returns the argv to spawn — the caller's own array when nothing
// applied. A restore, a delegated worker, a routed lead and a non-Claude agent are all returned
// untouched.
//
// It is its OWN top-level function because `createProviderSession` is over its size budget and must not
// grow (tools/file-size-lint.js); the call site is the single statement below the pin-replay block.
function resolveFreshCreateLeadModel({ state, dbModule, insertLeadModelPinIfAbsent, _detachOwnerMutation, recordSessionDiagnostic, sessionRegistry, launchArgs }) {
  const { msg, createAgentType, leadRoute, id, env, modelProcessGeneration } = state;
  if (msg?._isRestore === true || msg?.agentRole === 'worker' || createAgentType !== 'claude' || leadRoute) return launchArgs;
  let pick = null;
  if (S.isValidOverrideModel(msg?.model_id)) pick = { model: String(msg.model_id), rung: 'create_pick' };
  else {
    // The request-zone-safe snapshot reader (server/init/10.js getLeadDefaultSetting) first: a create runs
    // inside the WS request zone, where a raw dbModule.getSetting throws CTM_MAIN_DB_REQUEST_FORBIDDEN.
    // A missing reader (a harness) is "no default", exactly like an unset row — readLeadDefault never throws.
    const { getLeadDefaultSetting } = (0, S._getDeps)() || {};
    const ownerDefault = S.readLeadDefault({
      getSetting: typeof getLeadDefaultSetting === 'function' ? getLeadDefaultSetting
        : (typeof dbModule?.getSetting === 'function' ? (key, fallback) => dbModule.getSetting(key, fallback) : undefined),
      onError: (error) => recordSessionDiagnostic?.(id, 'lead-model-default-read-failed', { message: String((error && error.message) || error).slice(0, 200) }),
    });
    if (ownerDefault) pick = { model: ownerDefault.model, rung: 'owner_default' };
  }
  if (!pick) return launchArgs;
  const resolved = S.applyLaunchModelPin({ agentType: 'claude', args: launchArgs, pin: pick.model, env });
  recordSessionDiagnostic?.(id, 'lead-model-launch-default', { applied: resolved.applied, reason: resolved.reason, model: pick.model, rung: pick.rung });
  if (!resolved.applied) return resolved.args;
  if (typeof insertLeadModelPinIfAbsent === 'function') {
    const write = () => insertLeadModelPinIfAbsent({ ctmSessionId: id, model: pick.model, evidenceId: null, source: 'ctm-default', processGeneration: modelProcessGeneration });
    const reportWriteFailure = (error) => recordSessionDiagnostic?.(id, 'lead-model-default-pin-failed', { message: String((error && error.message) || error).slice(0, 200) });
    deferLeadModelPinWrite({ id, write, reportWriteFailure, sessionRegistry, _detachOwnerMutation });
  }
  if (!state.model_id) state.model_id = pick.model;
  return resolved.args;
}

// Intermittent `FOREIGN KEY constraint failed`: the pin write is a
// CHILD row (`session_lead_model.ctm_session_id` -> `ctm_sessions(id)`), and its FK parent is committed
// only by `createSessionWithStartupTaskWithRetry` — the promise `createProviderSession` exposes on the
// live session as `session._startupPersistence` (parts/02-create-provider.js:932), set just before that
// (fully synchronous, no `await`) function returns. `resolveFreshCreateLeadModel` runs at its top, well
// BEFORE the row lands, so firing the write there raced the insert on roughly half of the observed
// creates. The write therefore WAITS: one microtask is scheduled here, which runs only after
// `createProviderSession` has returned and registered the session
// (`sessionRegistry.set(id, session)`, :753, before the return), then awaits that exact promise.
// A missing session/promise (a failed spawn never registers one) or a rejected promise is REPORTed as
// one `lead-model-default-pin-failed`; nothing here throws and nothing blocks the spawn.
function deferLeadModelPinWrite({ id, write, reportWriteFailure, sessionRegistry, _detachOwnerMutation }) {
  queueMicrotask(() => {
    const session = sessionRegistry?.get?.(id);
    const persistence = session?._startupPersistence;
    if (!session || !persistence || typeof persistence.then !== 'function') {
      reportWriteFailure(new Error('session row never landed (no _startupPersistence) — pin write skipped'));
      return;
    }
    persistence.then(() => {
      const pending = typeof _detachOwnerMutation === 'function'
        ? _detachOwnerMutation('create-session-lead-model-default', write)
        : (() => { try { return write(); } catch (error) { reportWriteFailure(error); return null; } })();
      if (pending && typeof pending.catch === 'function') pending.catch(reportWriteFailure);
    }, (error) => reportWriteFailure(error));
  });
}

// `titleIntent:'program'` (lane launch, delegate worker) names a PROGRAM session, stored
// with source 'program' / status 'program_named' / user_renamed 0 — never tier 1.
function createProviderSession(state) {
  const { sessionInputAuthority } = (0, S._getDeps)();
  const { CODEX_RESUME_CWD_GUARD_ENABLED, RESUME_FIRSTBYTE_MS, RESUME_LIFECYCLE_V2_ENABLED, _armResumeHardCeiling, _attentionMarkerMs, _detachOwnerMutation, _fireResumeFirstByteWatchdog, _fireResumeLoadingSafetyTimeout, _isAgentWorktreePath, _markRestoreInterruptionWaiting, _markRestoredHeadlessSeedApplied, _perfTracker, _prepareScrollbackForSession, _providerIdFromCmd, _reportWorkerIpc, _resumeAttemptTracker, _resumeLifecycleCoordinator, _resumeLoadingAgentEnabled, _resumeLoadingMaxMs, _resumeLoadingServerCore, _retireResumeGenerationLocalState, _sessionMcpProfileSetting, _sessionStream, _setSessionAttentionFields, _spawnSessionPty, _providerRunningHoldMsForSession, _stateSyncCreateSubscriptionOptions, _resyncViewingForSession, _stripAgentWorktreePath, _subscribeStateSyncClient, _useSessionHostProcessForPty, _viewerArbitration, _wsSend, broadcastSessionList, claudeProjectDirForCwd, codexConfigGuard, codexPaths, createPtyStartupReservation, createSessionWithStartupTaskWithRetry, crypto, dbModule, detectAgentType, encodeClaudeProjectEntry, encodeProjectEntry, execFileCb, headlessWorker, insertLeadModelPinIfAbsent, normalizeAgentType, parseSessionStartMs, path, recordSessionDiagnostic, resolveResumeGeneration, restoreRuntime, seedClaudeModel, serverConfig, sessionEvents, sessionHostManager, sessionRegistry, statusHooks, telemetry } = (0, S._getDeps)();
  const { _approvalHookEnabled, _approvalHookToken, _codexResumeCwdToHeal, _handleCreateStartedAt, _injectedSessionId, claudeResumeId, cmd, codexApprovalProxyOwnsApprovals, cols, createAgentType, cwd, env, existingTitle, hasExplicitClientTitle, id, isResumeLaunch, label, leadRoute, modelProcessGeneration: capturedModelProcessGeneration, nativeLeadTokenOwnership, nativeLeadLifetimeCapture: capturedNativeLifetime, nativeLeadOwnerRow: capturedNativeOwnerRow, nativeLaunchGenerationFence: capturedNativeGenerationFence, model_provider, msg, nativeConfigReceipt, preparedLaunchPlan, ptyStartupAttempt, restoreLaunchFence, restoreSeedPrepared, restoreSeedSnapshot, rows, sourceRecoveryEnvironment, queueReceipt, subagentPick, appliedSubagentPick, subagentPlan, spawnBundle, title, ws } = state;
  const preparedLeadTokenOwner = leadRoute?.ownership || leadRoute?.preparedPlan?.ownership || nativeLeadTokenOwnership || null; const programTitled = state?._launchParams?.titleIntent === 'program';
  // Never `_injectedSessionId` — the Claude-only JSONL/project-dir side effects below key on it.
  const _injectedOpencodeSessionId = readCodex.injectedOpencodeSessionId(state);
  // An EXACT captured native owner has exactly ONE cleanup obligation — the
  // private lifetime record owns both phases of it (the exact token/row revoke AND the files), and the
  // module decides whether the files may go (an UNCONSUMED attempt) or must be retained until a real
  // exit proof (a consumed one). A path that also fired the legacy sync revoke against the same token
  // would make the row delete report "nothing removed" and the failed-revoke rule would then retain an
  // attempt forever. Non-native (routed-primary / legacy / Codex) owners keep the sync revoke unchanged.
  const releasePreparedLeadOwner = () => {
    require('../../../queue-session-policy').abandonAttempt(queueReceipt);
    if (capturedNativeLifetime) {
      void Promise.resolve(S.releaseLeadRouteLifetime(capturedNativeLifetime, { proof: false, reason: 'pre-spawn-abandon' })).catch(() => undefined);
      return;
    }
    if (preparedLeadTokenOwner) S.revokeLeadRouteForSession(id, preparedLeadTokenOwner);
  };
  // The combined admission fence, re-checked at every remaining pre-spawn boundary — the native
  // generation fence (when the provider deps supplied one) AND the transition/restore fence the attempt
  // was admitted under. A stale attempt must never reach `_spawnSessionPty`.
  const nativePreSpawnFence = (finalSpawn = null) => {
    if (queueReceipt) {
      try {
        require('../../../queue-session-policy').assertReceipt(queueReceipt, id, capturedModelProcessGeneration);
        if (finalSpawn) {
          const protectedLaunch = require('../../../queue-session-policy').protectSpawn(queueReceipt, finalSpawn);
          launchArgs = protectedLaunch.args;
          spawnEnv = protectedLaunch.env;
        }
      } catch (error) {
        recordSessionDiagnostic?.(id, 'queue-launch-refused', { code: error.code || 'queue_launch_changed' });
        require('../../../queue-session-policy').abandonAttempt(queueReceipt);
        return false;
      }
    }
    if (restoreLaunchFence && !restoreLaunchFence()) return false;
    if (typeof capturedNativeGenerationFence === 'function') {
      try { return capturedNativeGenerationFence() === true; }
      catch { return false; }
    }
    return true;
  };
  let { args } = state;
  const sameCwd = [...sessionRegistry.values()].filter(s => s.cwd === cwd && s.id !== id && s.type !== 'memda' && readCodex.isLiveForCwdConflict(s));
    if (sameCwd.length > 0 && ws) {
      _wsSend(ws, JSON.stringify({
        type: 'cwd-conflict', id,
        existing: sameCwd.map(s => ({ id: s.id, label: s.label })),
      }));
    }

    const restoreSeedData = restoreSeedSnapshot?.data || '';
    // Option B restore: seed the headless mirror from the saved snapshot for an instant first paint, but the
    // mirror must ALSO ingest the agent's resume-repaint — we do NOT suppress the PTY→mirror feed. The
    // authoritative mirror has to track the agent's REAL screen: if we froze it on the seed, the agent's own
    // repaint (at its own cursor/scroll position) would diverge, and the first keystroke's cursor-relative
    // updates would land on the wrong rows (the composer-box shredding seen under flag-on). Browser
    // double-paint is decoupled and handled by HOLDING frame delivery until the repaint settles, then
    // sending a keyframe (see _markRestoredHeadlessSeedApplied / _scheduleStateSyncRestoreHoldRelease).
    // A PREPARED seed counts as applied even when the claude clean strips it to ''.
    // The archive probe has already completed in prepareProviderSession. Its bounded result is seeded before the PTY starts, which retains probe-before-seed while
    // preventing a delayed seed from overwriting newly resumed output.
    const restoreSeedForHeadless = String(restoreSeedPrepared?.data || '');
    const terminalOutputEpoch = crypto.randomUUID();

    // Codex MCP transport guard. The Codex desktop app periodically rewrites ~/.codex/config.toml
    // with app-only MCP servers that declare NO transport (no command/url) — the standalone codex CLI
    // CTM spawns rejects those ("invalid transport in `mcp_servers.X`") and EVERY resume dies before
    // the session loads. Hand each transport-less server an inert, DISABLED stdio transport via -c
    // overrides (enabled=false ⇒ never spawned) so the CLI loads. No-op on a healthy config, and the
    // real ~/.codex is never touched. Placed after all resume-arg rewriting so the -c pairs (which
    // mean "config override" to codex) can't be misread by the resume-target extraction above.
    if (!preparedLaunchPlan && createAgentType === 'codex' && serverConfig.CTM_CODEX_MCP_TRANSPORT_GUARD !== '0') {
      try {
        const guardArgs = codexConfigGuard.codexMcpTransportGuardArgs(codexPaths.codexHome());
        if (guardArgs.length) {
          args = [...guardArgs, ...args];
          console.log(`[codex-guard] neutralized ${guardArgs.length / 4} transport-less mcp_server(s) in config.toml for ${String(id).slice(0, 8)}`);
        }
      } catch (e) { console.warn('[codex-guard] skipped:', e.message); }
    }

    if (!nativePreSpawnFence()) {
      // Nothing was spawned, so a native attempt is UNCONSUMED: its files may be removed.
      releasePreparedLeadOwner();
      return null;
    }

    // Legacy PTYs share the main headless worker. Put create + prepared seed on
    // that worker port before the PTY can emit; MessagePort ordering makes every
    // later live feed follow the seed. Hosted PTYs enforce the same sequence in
    // their own process before `pty.spawn`.
    const legacyHeadlessCreated = !_useSessionHostProcessForPty();
    if (legacyHeadlessCreated) {
      // The worker's 'create' handler (lib/headless-term-service.js) reads none of a
      // visibility/visible/background field any more -- viewer seeding is the per-socket 'view'
      // declaration relayed via 'set-viewing' below (server.js's _pushViewingToWorker), not a
      // one-shot flag at create time.
      headlessWorker.postMessage({
        type: 'create', sessionId: id, cols, rows,
        outputEpoch: terminalOutputEpoch,
      });
      if (restoreSeedForHeadless) {
        headlessWorker.postMessage({
          type: 'feed', sessionId: id, data: restoreSeedForHeadless, seed: true,
          seedAligned: restoreSeedPrepared?.seedAligned === true,
          forwardDriftSeamRow: restoreSeedPrepared?.forwardDriftSeamRow,
        });
      }
    }

    // Lead-model switch: the one-shot model override reaches THIS spawn's argv only
    // (`args`/startup_tasks never carry it; a later restore replays the stored pin). The OpenCode
    // line rides along so a 2.x relaunch drops `--model` (its target is the inline config + plugin).
    const launchOverride = msg._isRestore === true
      ? S.applyLaunchModelOverride({ agentType: normalizeAgentType(createAgentType), args, model: msg._launchModelOverride, ...(normalizeAgentType(createAgentType) === 'opencode' ? { line: require('../../../opencode-cli').peekOpencodeLine() } : {}) })
      : { args, applied: false, reason: 'none' };
    if (msg._launchModelOverride) recordSessionDiagnostic(id, 'lead-model-launch-override', { applied: launchOverride.applied, reason: launchOverride.reason, agent: createAgentType });

    // Lead effort: neither CLI keeps a chosen effort on a plain resume, so every
    // launch of a claude/codex lead re-applies the stored session_lead_effort row. A lead-switch
    // relaunch carries its own value (`_launchEffortOverride`: a level, or '' = model default, which
    // strips any flag and ignores a stale row). Never for a delegated worker (own --effort path).
    // Like the model override, it reaches this spawn's argv only, never session.args/startup_tasks.
    let launchArgs = launchOverride.args;

    // Replay the
    // session's stored Claude lead-model pin as `--model <pin>` on THIS spawn's argv only. A managed
    // policy (`model=opusplan`) makes a plain `claude --resume` restart an Opus session on Sonnet, so
    // the model the user explicitly chose is re-applied here. Ladder: one-shot switch override >
    // caller argv / ANTHROPIC_MODEL > pin > native — `launchOverride.applied` / `_launchModelOverride`
    // are rung 1 and the helper itself refuses rung 2. The pin is never stored back and never reaches
    // session.args / startup_tasks.
    if (msg._isRestore === true && msg.agentRole !== 'worker' && createAgentType === 'claude'
        && !leadRoute && !launchOverride.applied && !msg._launchModelOverride) {
      let pin = null;
      try { if (typeof dbModule?.getSessionLeadModel === 'function') pin = dbModule.getSessionLeadModel(id); }
      catch (error) { if (typeof recordSessionDiagnostic === 'function') recordSessionDiagnostic(id, 'lead-model-pin-read-failed', { message: String(error && error.message || error).slice(0, 200) }); /* REPORT: an unreadable pin never blocks the launch; the argv stays native */ }
      if (pin) {
        const pinned = S.applyLaunchModelPin({ agentType: 'claude', args: launchArgs, pin, env });
        launchArgs = pinned.args;
        if (typeof recordSessionDiagnostic === 'function') recordSessionDiagnostic(id, 'lead-model-launch-pin', { applied: pinned.applied, reason: pinned.reason, model: String(pin.model ?? '') });
      }
    }
    launchArgs = resolveFreshCreateLeadModel({ state, dbModule, insertLeadModelPinIfAbsent, _detachOwnerMutation, recordSessionDiagnostic, sessionRegistry, launchArgs }); /* The fresh-create rung, immediately after the restore pin replay. This statement REPLACES the blank separator line on purpose: `createProviderSession` is over its size budget and must not grow (tools/file-size-lint.js). */
    const effortAgent = createAgentType;
    if (msg._isRestore === true && msg.agentRole !== 'worker' && (effortAgent === 'claude' || effortAgent === 'codex')) {
      let effortValue = typeof msg._launchEffortOverride === 'string' ? msg._launchEffortOverride : undefined;
      if (effortValue === undefined) {
        try { if (typeof dbModule?.getSessionLeadEffort === 'function') effortValue = dbModule.getSessionLeadEffort(id)?.effort; }
        catch (error) { if (typeof recordSessionDiagnostic === 'function') recordSessionDiagnostic(id, 'lead-effort-read-failed', { message: String(error && error.message || error).slice(0, 200) }); /* REPORT: launch proceeds on the model default */ }
      }
      if (effortValue !== undefined) {
        const effortOverride = S.applyLaunchEffortOverride(launchArgs, effortAgent, effortValue);
        launchArgs = effortOverride.args;
        if (typeof recordSessionDiagnostic === 'function') recordSessionDiagnostic(id, 'lead-effort-launch-override', { applied: effortOverride.applied, reason: effortOverride.reason, agent: effortAgent });
      }
    }

    // Apply the resolved lead route's argv transform and env to THIS spawn only.
    // `args` (what becomes session.args / startup_tasks) and `env` (the state object) stay clean.
    const leadApplied = readCodex._applyLeadRouteToSpawn({ launchArgs, env, leadRoute });
    launchArgs = leadApplied.launchArgs;
    // The host receipt carries only whether the original per-session overrides were empty or
    // require a surviving private owner. Storage roots and TMPDIR projected into the launch context
    // (`launchEnvironmentOverrides`) are launch context, not private overrides: for EVERY spawn, not
    // only a host restore, they are dropped before the receipt is computed, so a projected HOME/TMPDIR
    // never turns an otherwise empty override set into a private environment. The spawned child still
    // receives them (`launchEnvOverrides` below).
    const trustedCapturedEmptySourceEnvironment = msg._isRestore === true
      && S.hasCapturedEmptySourceEnvironmentRestore(msg);
    // The ONE input both the spawn receipt and the host-carried record are built from.
    const privateSourceEnv = sourceRecoveryEnvironment
      ? S.privateOverridesFromEnv(sourceRecoveryEnvironment.environment)
      : trustedCapturedEmptySourceEnvironment ? {}
        : S.privateOverridesFromEnv(msg.env && typeof msg.env === 'object' ? msg.env : {});
    const sourceOverrideCapture = S.capturePrivateSourceEnvironment(privateSourceEnv);
    // The SAME input drives the host-carried record, so the record's state/reason can never
    // drift from the spawn receipt's `sourceEnvironmentReference` below.
    const launchEnvironmentRecord = S.captureLaunchEnvironment(privateSourceEnv);
    const sourceEnvironmentReference = trustedCapturedEmptySourceEnvironment ? 'captured-empty'
      : sourceOverrideCapture.state === 'captured'
        ? (Object.keys(sourceOverrideCapture.values || {}).length === 0 ? 'captured-empty' : 'private-owner-required')
        : undefined;
    const launchEnvOverrides = sourceRecoveryEnvironment
      ? { ...(msg.env && typeof msg.env === 'object' ? msg.env : {}), ...sourceRecoveryEnvironment.environment }
      : (msg.env && typeof msg.env === 'object' ? { ...msg.env } : {});
    if (sourceRecoveryEnvironment) {
      const capturedKeys = sourceOverrideCapture.state === 'captured' ? sourceOverrideCapture.values : {};
      for (const key of Object.keys(S.modelStorageRootsFromEnv(msg.env))) {
        if (!Object.hasOwn(capturedKeys, key)) delete launchEnvOverrides[key];
      }
      if (sourceOverrideCapture.state === 'captured') Object.assign(launchEnvOverrides, sourceOverrideCapture.values);
    } else if (trustedCapturedEmptySourceEnvironment) {
      for (const key of Object.keys(S.modelStorageRootsFromEnv(msg.env))) delete launchEnvOverrides[key];
    }
    const launchEnvOverridesCaptureState = sourceEnvironmentReference === 'captured-empty' ? 'captured-empty'
      : sourceEnvironmentReference === 'private-owner-required' ? 'captured'
        : sourceOverrideCapture.state;
    const modelProcessGeneration = capturedModelProcessGeneration;
    const executionRecipe = readCodex.modelExecutionRecipeForSpawn({ sessionId: id, processGeneration: modelProcessGeneration,
      agent: createAgentType, launchPlan: preparedLaunchPlan, leadRoute, transition: msg._leadModelTransition || null,
      sourceEnvironmentReference, nativeConfigReceipt, providerThreadId: readCodex.launchProviderThreadId({ agent: createAgentType,
        launchPlan: preparedLaunchPlan, claudeResumeId, injectedSessionId: _injectedSessionId,
        injectedOpencodeId: _injectedOpencodeSessionId, args: launchArgs }) });
    let spawnEnv = { ...readCodex.applyModelExecutionRecipeToSpawnEnv(leadApplied.spawnEnv, executionRecipe,
      { sessionId: id, processGeneration: modelProcessGeneration }), CTM_MODEL_PROCESS_GENERATION: String(modelProcessGeneration) };
    // Apply this session's
    // subagent pick to THIS spawn only. The stored `args` and `env` (state) stay untouched, so a
    // later restore relaunches plain and the pick is re-resolved.
    const pickApplied = readCodex._applySubagentPickToSpawn({ launchArgs, spawnEnv, plan: subagentPlan });
    launchArgs = pickApplied.launchArgs;
    spawnEnv = pickApplied.spawnEnv;
    // An OpenCode LEAD gets the Memda MCP server INLINE, for THIS spawn only -- CTM never writes
    // OpenCode's own config (~/.config/opencode/*). The entry comes through the deps getter
    // (opencodeMemdaMcp); absent (every existing test harness) means byte-identical behaviour. It is
    // merged AFTER the subagent pick so it never replaces the pick's `agent.*.model` config -- both
    // ride the same OPENCODE_CONFIG_CONTENT document (subagent-pick.opencodeMemdaMcpProjection).
    // A throw from the dep is REPORTED and the launch proceeds without it.
    if (msg.agentRole !== 'worker' && createAgentType === 'opencode') {
      const opencodeMemdaMcp = (0, S._getDeps)().opencodeMemdaMcp;
      if (typeof opencodeMemdaMcp === 'function') {
        let memdaMcpEntry = null;
        try {
          memdaMcpEntry = opencodeMemdaMcp();
        } catch (error) {
          recordSessionDiagnostic?.(id, 'opencode-memda-mcp-failed', { message: String((error && error.message) || error).slice(0, 200) });
        }
        if (memdaMcpEntry) {
          const { opencodeMemdaMcpProjection } = require('../../subagent-pick');
          const content = opencodeMemdaMcpProjection({
            existingConfigContent: spawnEnv.OPENCODE_CONFIG_CONTENT,
            memdaMcp: memdaMcpEntry,
          });
          if (content !== null) spawnEnv = { ...spawnEnv, OPENCODE_CONFIG_CONTENT: content };
        }
      }
    }
    // An OpenCode ROUTED lead's `ctm-lead`
    // provider entry is merged into the SAME OPENCODE_CONFIG_CONTENT blob its subagent pick (:942) and
    // Memda MCP server (:951-973) ride. It is merged LAST -- after BOTH -- because the pick's
    // projection REPLACES the value (`{...spawnEnv, OPENCODE_CONFIG_CONTENT: <its own>}`), so only here
    // is the document final. One writer, one blob: provider['ctm-lead'] + agent.general/explore +
    // mcp['memda'] together, with the token appearing only as {env:CTM_LEAD_TOKEN}.
    // The `delete spawnEnv.ANTHROPIC_API_KEY` behaviour stays in _applyLeadRouteToSpawn, unchanged.
    if (createAgentType === 'opencode' && leadRoute && leadRoute.configPatch) {
      const { opencodeLeadRouteProjection } = require('../../subagent-pick');
      const content = opencodeLeadRouteProjection({
        existingConfigContent: spawnEnv.OPENCODE_CONFIG_CONTENT,
        configPatch: leadRoute.configPatch,
      });
      if (content !== null) spawnEnv = { ...spawnEnv, OPENCODE_CONFIG_CONTENT: content };
    }
    // A prompted OpenCode 1.x tab's switch relaunch carries the model carrier; a no-op otherwise.
    const v1CarrierEnv = require('../../subagent-pick').opencodeV1CarrierEnv({
      agentType: createAgentType, isRestore: msg._isRestore === true, agentRole: msg.agentRole,
      line: require('../../../opencode-cli').peekOpencodeLine(), nativeModel: msg._launchModelOverride,
      launchLeadRoute: msg._launchLeadRoute, launchArgs, spawnEnv,
    });
    if (v1CarrierEnv !== spawnEnv) {
      spawnEnv = v1CarrierEnv;
      recordSessionDiagnostic?.(id, 'opencode-v1-model-carrier', { target: spawnEnv.CTM_OPENCODE_SWITCH_MODEL, session_id: spawnEnv.CTM_OPENCODE_SWITCH_SESSION });
    }
    // Every OpenCode 2.x LEAD launch carries the CTM status plugin inline; on a restore that same entry also carries `switch_model` (the switch). No-op otherwise.
    const v2PluginEnv = require('../../subagent-pick').opencodeV2PluginEnv({
      agentType: createAgentType, isRestore: msg._isRestore === true, agentRole: msg.agentRole,
      line: require('../../../opencode-cli').peekOpencodeLine(), nativeModel: msg._launchModelOverride,
      launchLeadRoute: msg._launchLeadRoute, launchArgs, spawnEnv,
    });
    if (v2PluginEnv !== spawnEnv) {
      spawnEnv = v2PluginEnv;
      recordSessionDiagnostic?.(id, 'opencode-v2-plugin', { session_id: require('../../subagent-pick').opencodeResumeSessionId(launchArgs), switch_model: require('../../subagent-pick').opencodeV2SwitchModelOf(v2PluginEnv) });
    }
    // Applied to THIS spawn's argv/env only — `args`/state env keep their
    // originals, fence after it; adds the role and this cwd + home (`serverConfig.HOME`).
    const bundleApplied = S.applyAgentBundleToSpawn({ launchArgs, spawnEnv: require('../../../lead-session-policy').leadSpawnEnv(spawnEnv, { agentRole: msg.agentRole, agentType: createAgentType, sessionId: id }), agentType: createAgentType, bundle: spawnBundle, agentRole: msg.agentRole, cwd, homeDir: serverConfig.HOME, dataDir: require('../../../data-dir').getDataDir() }); /* The policy env is computed ONCE by the call above and recorded for a Claude LEAD only — the row the census reads, never a spawn dependency (the recorder cannot throw). Recorded from `bundleApplied.spawnEnv`, i.e. the env assigned to `spawnEnv` on the next line (the bundle carries the two policy keys through verbatim). One physical line: `createProviderSession` is over its size budget, so it must not grow. */ if (createAgentType === 'claude' && msg.agentRole !== 'worker') require('../../../lead-session-policy').recordLeadPolicyApplied({ sessionId: id, spawnEnv: bundleApplied.spawnEnv, isRestore: msg._isRestore === true, ownerEnv: spawnEnv, recordSessionDiagnostic });
    require('../../../queue-session-policy').sealWorkerBundle(queueReceipt, launchArgs, bundleApplied.launchArgs);
    launchArgs = bundleApplied.launchArgs;
    spawnEnv = bundleApplied.spawnEnv;
    if (bundleApplied.applied) recordSessionDiagnostic?.(id, 'agent-bundle-applied', { treeHash: spawnBundle.treeHash, hubPeerId: spawnBundle.hubPeerId, projectRoots: bundleApplied.projectRoots });
    if (leadRoute && typeof recordSessionDiagnostic === 'function') {
      const token = String(leadRoute.token || '');
      recordSessionDiagnostic(id, 'lead-route-launch', { agent: createAgentType, route_id: leadRoute.alias, model: leadRoute.model, token_suffix: token.slice(-4) });
    }
    let ptyProcess;
    let spawnGithubCapture;
    // The combined fence is re-checked after EVERY remaining await/transform (the codex guard, the
    // headless seeding, the model/effort/subagent transforms and the config/readiness work above), so a
    // stale attempt is refused as close to the real spawn as the seam allows.
    if (!nativePreSpawnFence()) {
      if (legacyHeadlessCreated) headlessWorker.postMessage({ type: 'destroy', sessionId: id, outputEpoch: terminalOutputEpoch });
      releasePreparedLeadOwner();
      return null;
    }
    if (msg._leadModelTransition && createAgentType === 'codex') {
      const expectedThread = preparedLaunchPlan?.resume?.providerResumeId
        || preparedLaunchPlan?.resume?.providerResumeID || preparedLaunchPlan?.resume?.sessionId || '';
      const actualThread = S.extractResumeTarget(createAgentType, launchArgs)?.sessionId || '';
      if (!expectedThread || actualThread !== expectedThread) {
        if (legacyHeadlessCreated) headlessWorker.postMessage({ type: 'destroy', sessionId: id, outputEpoch: terminalOutputEpoch });
        releasePreparedLeadOwner();
        recordSessionDiagnostic?.(id, 'lead-transition-target-resume-mismatch', { stage: 'pre-spawn' });
        return null;
      }
    }
    // The private mTLS settings rewrite is the LAST argv transformation, applied to
    // the argv that is ACTUALLY spawned (after the lead-route, model, effort and subagent transforms
    // above) and never in place of them. It is PURE: it re-locates the caller's effective `--settings`
    // source against this argv and refuses rather than spawning a configuration nobody prepared. The
    // generated settings path therefore appears in the spawn argv ONLY — `state.args`, `session.args`,
    // `startup_tasks`, `msg.env`, `_launchEnvOverrides` and the execution recipe keep their originals.
    if (capturedNativeLifetime) {
      const applied = S.applyLeadRouteLifetimeArgs(capturedNativeLifetime, launchArgs);
      if (applied.ok) {
        launchArgs = applied.args;
      } else {
        // A caller whose settings source moved or disappeared is a typed refusal, not a silent spawn
        // with the wrong configuration. Nothing was consumed, and the exact owner is released.
        if (legacyHeadlessCreated) headlessWorker.postMessage({ type: 'destroy', sessionId: id, outputEpoch: terminalOutputEpoch });
        releasePreparedLeadOwner();
        recordSessionDiagnostic?.(id, 'native-lead-settings-argv-refused', { code: String(applied.code || '').slice(0, 64), stage: 'pre-spawn' });
        if (ws) _wsSend(ws, JSON.stringify({ type: 'error', message: `Failed to spawn: native settings argv refused (${String(applied.code || 'unknown').slice(0, 64)})` }));
        return;
      }
    }
    // The LAST pre-spawn boundary, immediately before `_spawnSessionPty` — the argv rewrite above
    // is pure and may itself have taken a turn, so the fence is checked again here.
    if (!nativePreSpawnFence({ cmd, args: launchArgs, env: spawnEnv, cwd })) {
      if (legacyHeadlessCreated) headlessWorker.postMessage({ type: 'destroy', sessionId: id, outputEpoch: terminalOutputEpoch });
      releasePreparedLeadOwner();
      return null;
    }
    // The private account context is captured from the ACTUAL spawn env BEFORE the PTY
    // starts. It is deliberately OUTSIDE the spawn try: a planned-vs-spawn mismatch must REFUSE the
    // launch (the create's own rollback + error frame), never be recorded after a successful spawn.
    spawnGithubCapture = S.captureSpawnGithubContext({ preparedLaunchPlan, spawnEnv });
    try {
      ptyProcess = _perfTracker.runSyncProbed('handleCreate:spawnSessionPty', () => (
        _spawnSessionPty({
          sessionId: id,
          cmd,
          args: launchArgs,
          cols,
          rows,
          cwd,
          env: spawnEnv, launchEnvironment: launchEnvironmentRecord,
          initialHeadlessData: restoreSeedForHeadless || undefined,
          initialHeadlessSeedAligned: restoreSeedPrepared?.seedAligned === true,
          initialHeadlessForwardDriftSeamRow: restoreSeedPrepared?.forwardDriftSeamRow,
          outputEpoch: terminalOutputEpoch,
          // Never suppress: the mirror must ingest the resume repaint so it tracks the agent's real screen.
          suppressPtyHeadlessUntilInput: false,
        })
      ), {
        thresholdMs: 75,
        context: () => ({
          id: id.slice(0, 8),
          agent: createAgentType || 'shell',
          hosted: _useSessionHostProcessForPty() ? 1 : 0,
          pooled: sessionHostManager.isPooled?.() ? 1 : 0,
        }),
      });
    } catch (e) {
      // Legacy mirrors are now allocated before spawn for seed-before-live ordering.
      // If spawn fails, release only the mirror created by this still-uncommitted attempt.
      if (legacyHeadlessCreated) headlessWorker.postMessage({ type: 'destroy', sessionId: id, outputEpoch: terminalOutputEpoch });
      // No process exists, so nothing consumed the private files: an UNCONSUMED attempt releases.
      releasePreparedLeadOwner();
      if (ws) _wsSend(ws, JSON.stringify({ type: 'error', message: `Failed to spawn: ${e.message}` }));
      return;
    }
    ptyStartupAttempt.ptyProcess = ptyProcess;
    // One cohesive synchronous spawn-boundary operation — commit the
    // consumed lease, then install the independent exit observer — before the startup reservation exists.
    if (capturedNativeLifetime) {
      // ONE cohesive call — commit, install the independent observer, report a typed failure.
      S.commitAndBindLeadRouteLifetimeToProcess(capturedNativeLifetime, ptyProcess, {
        hosted: !!_useSessionHostProcessForPty(),
        report: (event, detail) => recordSessionDiagnostic?.(id, event, detail),
      });
    }
    try {
      // Own both event streams at the spawn boundary. The full handlers are defined later in
      // handleCreate, but provider output/exit can race that synchronous setup work. Buffering
      // here makes the commit lossless and lets the prepared caller roll back any thrown setup.
      ptyStartupAttempt.reservation = createPtyStartupReservation(ptyProcess, {
        onHandlerError: (error) => _reportWorkerIpc('pty-startup-handler', error, id),
      });
    } catch (error) {
      try { S.killSessionProcess({ id, ptyProcess }, 'spawn_rollback'); } catch (error) { void error; }
      // The reservation/rollback seams may request a kill, abort the reservation or destroy the route —
      // none of which proves the process exited. A CONSUMED attempt therefore RETAINS its committed
      // files until the independent observer above sees the actual exit.
      releasePreparedLeadOwner();
      throw error;
    }

    // Detect branch asynchronously — execFileSync would block the event loop
    let branch = null;
    const cwdIsDirectory = preparedLaunchPlan.cwdIsDirectory === true;
    if (cwdIsDirectory) {
      execFileCb('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8', timeout: 3000 }, (err, stdout) => {
        if (!err && stdout) {
          const b = stdout.trim();
          const s = sessionRegistry.get(id);
          if (s) {
            s.branch = b;
            void _detachOwnerMutation('create-session-branch', () => dbModule.updateStartupTaskBranch(id, b, s.worktree_path));
          }
        }
      });
    }

    // Detect worktree path
    let worktreePath = null;
    if (_isAgentWorktreePath(cwd)) {
      worktreePath = cwd;
    }

    const sessionSpawnedAt = Date.now();
    const sessionClients = ws
      ? [ws]
      : (Array.isArray(msg._resumeClients)
          ? msg._resumeClients.filter((client) => client && client.readyState === 1 && typeof client.send === 'function')
          : []);
    const sessionOriginalCreatedAt = parseSessionStartMs(msg._ctmOriginalCreatedAt || msg._createdAtMs || msg.created_at || msg.createdAt) || sessionSpawnedAt;
    const session = {
      id,
      title,
      label,
      cmd,
      args,
      cwd,
      // Explicit per-session overrides are part of the launch recipe. Keep them private to the
      // in-memory runtime so an automatic replacement PTY has the same HOME/provider controls,
      // but never project or persist them because they may contain credentials.
      _launchEnvOverrides: launchEnvOverrides,
      _launchEnvOverridesCaptureState: launchEnvOverridesCaptureState,
      pid: ptyProcess.pid,
      ptyProcess,
      // The PTY's process generation start time, used by
      // the fresh-process adopt-client-grid window (shouldAdoptClientGrid) and the fresh-process
      // resize path — a resize shortly after spawn is nearly free (nothing painted yet), so it
      // should not go through the 30s streaming-defer hold.
      _ptySpawnedAt: sessionSpawnedAt,
      _modelProcessGeneration: modelProcessGeneration,
      _modelExecutionRecipe: S.modelExecutionRecipeMetadata(executionRecipe,
        { sessionId: id, processGeneration: modelProcessGeneration }).modelExecutionRecipe || null,
      // The PRIVATE launch capture (see provider-launch-context.js).
      ...S.buildProviderLaunchCapture({ agentType: createAgentType, preparedLaunchPlan, cmd, args, cwd, spawnEnv,
        serverHome: serverConfig.HOME, executionRecipe, processGeneration: modelProcessGeneration, nativeConfigReceipt, codexPaths, githubCapture: spawnGithubCapture }),
      clients: sessionClients,
      _primaryWs: null,
      // scrollback removed — headless terminal is source of truth (Phase 3D)
      createdAt: sessionSpawnedAt,
      _ctmOriginalCreatedAt: sessionOriginalCreatedAt,
      lastActivity: msg._isRestore ? sessionOriginalCreatedAt : sessionSpawnedAt,
      lastPtyActivity: 0,
      _restoredFromStartup: !!msg._isRestore,
      // Class at birth (lib/session-class.js): stamped before any lifecycle policy can read it.
      ...(msg.agentRole === 'worker' ? { agentRole: 'worker' } : {}),
      _restoreStarting: false,
      _restoreStartingUntil: 0,
      _restoreActivitySuppressUntil: 0,
      _restoreStartedAt: 0,
      _restoreInterruption: msg._restoreInterruption || null,
      _restoreInterruptionClearedAt: 0,
      _ptyCols: cols,
      _ptyRows: rows,
      model_id: state.model_id,
      model_provider,
      // The route this session's lead CLI runs
      // against, projected to the client as `{ route_id, model }`. A native launch leaves it null
      // (every launch builds a fresh session object, so a relaunch that drops the route projects
      // null rather than a stale value). The token / env / base URL are deliberately absent.
      lead_route: leadRoute
        ? { route_id: String(leadRoute.routeId || leadRoute.alias || ''), model: String(leadRoute.model || '') }
        : null,
      _leadRouteTokenOwnership: preparedLeadTokenOwner,
      // The spawn-time subagent pick. A `none` from a
      // FAILED read projects `{kind:'none', reason:'read_failed'}` (the picker can then say Memda did
      // not answer) instead of a bare null; a `none` with no failure is still null.
      subagent_pick: S.projectSubagentPick(state.appliedSubagentPick),
      userRenamed: !!(existingTitle?.userRenamed || hasExplicitClientTitle),
      // Protocol-level approver governs this session (PreToolUse hook injected at
      // spawn). The scrape-based approver stands down for it (no double-acting).
      _approvalHookEnabled,
      _approvalHookToken,
      _claudeSessionId: claudeResumeId || _injectedSessionId || null,
      _providerResumeId: createAgentType === 'codex' ? (claudeResumeId || null) : null,
      _providerId: normalizeAgentType(createAgentType) || _providerIdFromCmd(cmd || '') || 'shell',
      _codexApprovalProxyOwnsApprovals: codexApprovalProxyOwnsApprovals === true,
      _launchPlanGeneration: resolveResumeGeneration(preparedLaunchPlan.generation),
      _terminalOutputEpoch: terminalOutputEpoch,
      _codexResumeIntendedCwd: CODEX_RESUME_CWD_GUARD_ENABLED
        ? String(preparedLaunchPlan.intendedCwd || '')
        : '',
      _attentionDismissedAt: _attentionMarkerMs(msg._attentionDismissedAt ?? msg.attentionDismissedAt ?? msg.attention_dismissed_at, sessionSpawnedAt, null, 'attentionDismissedAt'),
      _attentionDismissedInputAt: _attentionMarkerMs(msg._attentionDismissedInputAt ?? msg.attentionDismissedInputAt ?? msg.attention_dismissed_input_at, sessionSpawnedAt, null, 'attentionDismissedInputAt'),
      _lastUserPromptInputAt: _attentionMarkerMs(msg._lastUserPromptInputAt ?? msg.lastUserPromptInputAt ?? msg.last_user_prompt_input_at, sessionSpawnedAt, null, 'lastUserPromptInputAt'),
      lastMeaningfulActivityAt: Math.max(0, Number(msg.last_meaningful_activity_at ?? msg.lastMeaningfulActivityAt ?? sessionOriginalCreatedAt) || sessionOriginalCreatedAt),
      _lifecyclePinned: !!(msg.lifecycle_pinned ?? msg.lifecyclePinned),
      _lifecycleState: 'live',
      _wakeStartedAt: Number(msg._wakeStartedAt || 0),
      _wakeBusyAt: Number(msg._wakeBusyAt || 0),
      // Default the phase-attribution anchor to this function's own entry time (the
      // earliest server-side clock available for a plain handleCreate resume, before pty spawn) —
      // a lazy-wake activation's earlier, real click-time anchor in msg._wakePhases wins over it.
      _wakePhases: { activationRequestedAt: _handleCreateStartedAt, ...(msg._wakePhases || {}) },
      _wakeAttributionTimer: msg._wakeAttributionTimer || null,
      // The launch-plan worker's
      // measured pre-spawn suspect durations (rollout-index lookup, codex config parse, SKILL.md
      // walk) — read-only, surfaced on the [resume] line by _resumePhaseFields below.
      _preSpawnTimings: preparedLaunchPlan.preSpawnTimings || null,
      // The MCP profile the launch planner actually resolved for THIS launch, carried onto the
      // session so /api/diagnostics/session-resources can report it per session. Read-only —
      // it describes the argv this process was spawned with and must never be recomputed from
      // current settings, which can change under a session that is already running.
      _mcpProfile: preparedLaunchPlan.mcpProfile || null,
      _mcpProfileSource: preparedLaunchPlan.mcpProfileSource || null,
      _mcpProfileApplied: preparedLaunchPlan.mcpProfileApplied === true,
      // Carried over from the deferred placeholder (_startDeferredRestoreSessionNow)
      // when it admitted this resume through the storm budget, so _clearResumeLoading /
      // the pty onExit handler release the SAME slot on THIS (the new, live) session object.
      _resumeStormBudgetHeld: !!msg._resumeStormBudgetHeld,
      _resumeStormBudgetTicket: msg._resumeStormBudgetTicket || null,
      // When we injected --session-id, the JSONL path is deterministic. Setting
      // _claudeProjectDir now lets the post-spawn detection timers short-circuit
      // (they check `if (session._claudeSessionId) return true`) and ensures
      // SessionStream.linkSession can find the file once it's created.
      _claudeProjectDir: _injectedSessionId
        ? claudeProjectDirForCwd(cwd)
        : null,
      _autoRestartCount: msg._autoRestartCount || 0,
      _fallbackApplied: !!msg._fallbackApplied,
      _exitDisposition: null,
      _ptyLifecycleAttached: false,
      _renderedFrameProbeCarry: '',
      branch,
      worktree_path: worktreePath,
    };
    // Persist the launch truth (every kind, `none` included) so a CTM restart
    // that ADOPTS this PTY can project what the process was actually spawned with instead of nothing.
    // Comes through the deps getter exactly like resolveSubagentPick: a harness without the dep writes
    // nothing. REPORT, never throw -- launch truth is bookkeeping and must never fail a launch.
    if (appliedSubagentPick) {
      try {
        const mirror = (0, S._getDeps)().delegatePrefMirror;
        if (mirror && typeof mirror.setLaunch === 'function') {
          const write = mirror.setLaunch({
            ctmSessionId: id, agent: createAgentType, kind: appliedSubagentPick.kind,
            model: appliedSubagentPick.model || '', source: appliedSubagentPick.source || '',
            origin: appliedSubagentPick.origin || '', reason: appliedSubagentPick.reason || '',
            // The effort this spawn actually wrote into a Codex native-child
            // role file -- a native OR routed Codex pick ('' = the pick named no effort, i.e. a KNOWN
            // "no role override"; that is not a promise the child runs at its model default). Claude
            // -- native, inherit or routed -- is env-only and none/unservable applies nothing, so
            // those persist null rather than claiming a native-role effort.
            effort: S.appliedNativeEffort(appliedSubagentPick),
            // What THIS spawn did about native sub-agents; the plan is the authority ('' = known not denied).
            nativeSubagents: subagentPlan ? subagentPlan.nativeSubagents : '',
            routeId: appliedSubagentPick.routeId || '', processGeneration: modelProcessGeneration,
            harness: executionRecipe?.harness || (createAgentType === 'codex' ? 'codex-cli' : 'claude-code'),
            providerThreadId: executionRecipe?.providerThreadId ?? null,
          });
          Promise.resolve(write).catch((error) => {
            process.stderr.write(`[subagent-pick] setLaunch failed session=${id}: ${String((error && error.message) || error).slice(0, 200)}\n`);
          });
        }
      } catch (error) {
        /* REPORT: a mirror write failure is never a launch failure. */
        process.stderr.write(`[subagent-pick] setLaunch failed session=${id}: ${String((error && error.message) || error).slice(0, 200)}\n`);
      }
    }
    _setSessionAttentionFields(session, {});
    // Resume readiness is authoritative for every resumable provider. Claude/Codex remain covered
    // through startup diagnostics until their cursor-addressed TUI frame arrives; providers without
    // a frame detector release on their first non-noise output.
    // A delegated worker never enters interactive resume readiness: its `-p --resume` / `exec resume`
    // continuation is headless, and its liveness belongs to the worker progress guard.
    if (isResumeLaunch && S.sessionPolicy(session).resumeReadiness && _resumeLoadingServerCore({
      agentType: createAgentType,
      isResume: true,
      enabled: _resumeLoadingAgentEnabled(createAgentType),
    })) {
      const resumeFileSize = createAgentType === 'codex'
        ? Number(preparedLaunchPlan.resume?.rolloutInfo?.fileSize || 0)
        : (createAgentType === 'claude'
            ? Number(preparedLaunchPlan.resume?.preflight?.transcriptSize || 0)
            : 0);
      // Reuse the mtime already captured by the resume preflight/rollout stat (no new
      // fs.stat call) so predictResumeInterstitial can flag a likely Claude Code resume-cost
      // interstitial before spawn.
      const resumeFileMtimeMs = S.resumeTranscriptMtimeMs(createAgentType, preparedLaunchPlan);
      session._resumeLoading = true;
      session._resumeAgentType = createAgentType;
      session._resumeLoadingFileSize = resumeFileSize;
      session._resumeLoadingFileMtimeMs = resumeFileMtimeMs;
      session._resumeLoadingStartedAt = sessionSpawnedAt;
      // The estimate rides on the create MESSAGE (handleCreatePrepared computes it and hands it
      // over), never on the plan: the plan is deep-frozen by the launch-plan pool, so a property
      // write on it throws in a strict-mode module. `null` = no estimate was computed.
      session._resumeReadyEstimate = msg._resumeReadyEstimate || null;
      session._resumeTranscriptPath = String(
        preparedLaunchPlan.resume?.rolloutInfo?.rolloutPath
          || preparedLaunchPlan.resume?.preflight?.transcriptPath
          || '',
      );
      session._resumeAttemptOutput = '';
      session._resumeLoadingLastOutputAt = 0;
      session._resumeAttemptFailed = false;
      session._resumeAttemptBaseSnapshot = {
        agentSessionId: String(restoreSeedSnapshot?.agentSessionId || ''),
        bytes: String(restoreSeedSnapshot?.data || restoreSeedData || '').length,
        ts: Number(restoreSeedSnapshot?.ts || 0),
      };
      const attempt = _resumeAttemptTracker.begin(id, {
        agentType: createAgentType,
        startedAt: sessionSpawnedAt,
        fileSize: resumeFileSize,
        generation: session._launchPlanGeneration,
      });
      session._resumeAttempt = Number(attempt?.attempt || 1);
      recordSessionDiagnostic(id, 'resume-attempt', {
        agentType: createAgentType,
        attempt: session._resumeAttempt,
        outcome: 'started',
        fileSize: resumeFileSize,
        generation: session._launchPlanGeneration,
      });
      if (!RESUME_LIFECYCLE_V2_ENABLED) {
        clearTimeout(session._resumeLoadingTimer);
        session._resumeLoadingTimer = setTimeout(
          () => _fireResumeLoadingSafetyTimeout(session), _resumeLoadingMaxMs(createAgentType),
        );
        clearTimeout(session._resumeFirstByteWatchdogTimer);
        session._resumeFirstByteWatchdogTimer = setTimeout(
          () => _fireResumeFirstByteWatchdog(session, id), RESUME_FIRSTBYTE_MS,
        );
      }
      if (serverConfig.CTM_RESUME_LOADING_TRACE === '1' || serverConfig.CTM_CODEX_RESUME_LOADING_TRACE === '1') {
        console.log(`[resume-loading] agent=${createAgentType} id=${String(id).slice(0, 8)} stamped size=${resumeFileSize}`);
      }
    }
    if (msg._isRestore) {
      restoreRuntime.beginRestoreState(session, {
        now: sessionSpawnedAt,
        runningHoldMs: _providerRunningHoldMsForSession(session),
      });
      _markRestoreInterruptionWaiting(session, sessionSpawnedAt, 'restore-create');
    }

    sessionRegistry.set(id, session);
    // Seed the per-session Claude model-truth ledger from the DB the instant a
    // restored/resumed Claude session is live, so the payload never shows a blank
    // model-source gap before the first model-sync tick reaches its transcript. Always
    // 'db:restore' provenance (never outranks a live observation) — best-effort, never blocks
    // session creation.
    if (createAgentType === 'claude' && typeof seedClaudeModel === 'function') {
      try {
        const seedRow = (typeof dbModule.getSessionRowMetadata === 'function' && dbModule.getSessionRowMetadata(id))
          || { model_id: state.model_id || msg.model_id || '' };
        seedClaudeModel(id, seedRow);
      } catch (error) {
        recordSessionDiagnostic?.(id, 'claude-model-truth-seed-failed', {
          code: String(error?.code || 'seed_failed').slice(0, 64),
        });
      }
    }
    sessionInputAuthority.observeProvider({ sessionId: id, status: 'ready' });
    _viewerArbitration(session, id);
    // A committed PTY owns a new process generation even when it is not a provider resume. Retire
    // every wait-state artifact from older same-ID processes before detection begins for this one.
    _retireResumeGenerationLocalState(session, { all: true });
    if (session._resumeLoading && RESUME_LIFECYCLE_V2_ENABLED) {
      _resumeLifecycleCoordinator.begin(session, {
        generation: session._launchPlanGeneration,
        provider: session._providerId,
        startedAt: sessionSpawnedAt,
        fileMtimeMs: session._resumeLoadingFileMtimeMs,
        // The CLI gates its resume-cost menu on SESSION age, not file mtime — a session
        // streaming until a restart has a fresh mtime but still gets the menu, so the
        // predictor needs the original creation time too (restores carry it in msg).
        sessionCreatedAtMs: sessionOriginalCreatedAt,
        ...(session._resumeReadyEstimate || {}),
      });
      // Arm the hard ceiling alongside the coordinator it backstops — same population
      // (a real, tracked resume attempt), independent mechanism (see _armResumeHardCeiling above).
      _armResumeHardCeiling(session);
    }
    if (restoreSeedPrepared) {
      _markRestoredHeadlessSeedApplied(session, {
        ...restoreSeedSnapshot,
        data: restoreSeedForHeadless,
      });
    }
    if (typeof ptyProcess.onStarted === 'function') {
      ptyProcess.onStarted((started = {}) => {
        session.pid = started.pid || session.pid || ptyProcess.pid;
        session._hostPid = ptyProcess.hostPid || null;
        if (started.windowsPty) session.windowsPty = started.windowsPty; // The ConPTY descriptor the attach payloads forward
        if (session._wakeStartedAt) {
          session._wakePhases = { ...(session._wakePhases || {}), ptyStartedAt: Date.now() };
        }
        broadcastSessionList(true, { reason: 'pty-started' });
      });
    }
    // The creator was already subscribed atomically by subscribeOnCreate() at function entry
    // (attachment authority; tests/create-subscribe-race.test.js) — that closes the
    // create->subscribe race (formerly documented here at length: output is filtered per-ws
    // by isSubscribed(ws, id), and a creating client that only sent 'subscribe' after the
    // create/created round-trip could lose early PTY output to a faster child). This call
    // remains for its other side effects (worker-attach notification, reconnect-ladder reset);
    // the Set.add it also performs is now a harmless no-op for the creator.
    _subscribeStateSyncClient(
      ws, id, 'session-create', _stateSyncCreateSubscriptionOptions(ws, id),
    );
    // A (re)created mirror starts with no viewers; tell it the current set now
    // instead of waiting for the next view change (an unchanged set would never be re-posted).
    _resyncViewingForSession(id);
    sessionEvents.emit('session:created', { id, title, label: title, cmd, args, cwd });
    telemetry.track('ctm_session', { type: ({ claude: 'claude', codex: 'codex' })[detectAgentType(cmd)] || 'shell' });

    // With --session-id injected, the JSONL path is known before Claude even starts
    // writing. Link the session stream eagerly so the ring buffer / conversation
    // view / approval engine have a target from T+0 (they'll no-op until the file
    // materialises, then the fs.watch delivers events normally).
    if (_injectedSessionId && _sessionStream) {
      try {
        _sessionStream.linkSession(id, _injectedSessionId, path.join(session._claudeProjectDir, `${_injectedSessionId}.jsonl`));
      } catch (e) { console.error('[session-stream] eager linkSession error:', e.message); }
    }

    // Register with status-hook state bus (idle/busy/waiting_input transitions).
    try {
      session._providerId = _providerIdFromCmd(cmd);
      statusHooks.registerSession(id, { providerId: session._providerId, cwd, branch, tabTitle: session.title || session.label });
    } catch (e) { console.error('[status-hooks] register failed:', e.message); }

    // Track the last project where the user intentionally created a session
    // (ws !== null means user-initiated, not restore or auto-restart)
    // Skip worktree paths — store the repo root instead
    if (ws && cwd) {
      const projectCwd = _stripAgentWorktreePath(cwd);
      void _detachOwnerMutation('last-active-project', () => dbModule.setSetting('last_active_project', projectCwd));
    }

    // Persist to startup_tasks + ctm_sessions/agent_sessions atomically. Skip on
    // restore — the startup_tasks row already exists with the original
    // created_at, and re-inserting would clobber it. A cmd that is not a known agent CLI is a plain terminal and the row says so — `'unknown'` was a lie every reader had to special-case (the client defaulted it to `claude`, so a Resume on a shell dialled `claude --resume` into a deterministic `missing_claude_transcript`). `'shell'` is the key lib/agent-capabilities.js normalizes to, and every other use of sessionAgentType in this function (`:1527`, `:1586`, `:1592` pre-change) already takes its non-claude/non-codex branch for it.
    let startupPersistence = Promise.resolve(true);
    if (!msg._isRestore) {
      const sessionAgentType = detectAgentType(cmd) || 'shell';
      // An OpenCode 2.x create persists its minted id (at most one of the three is set).
      const initialAgentSessionId = require('../../subagent-launch-preparation').initialAgentIdentity({ agent: sessionAgentType, claudeResumeId, injectedSessionId: _injectedSessionId, injectedOpencodeId: _injectedOpencodeSessionId });
      // Msg here is preparedMsg (handleCreatePrepared spreads it verbatim into
      // handleCreate), so a client-supplied `mcp_profile` on the WS create message survives
      // to this point unmodified. Normalizes through the same function the launch-plan
      // resolution itself uses — an unrecognized value collapses to '' ("no opinion"), never
      // to a guessed profile.
      const mcpProfileSetting = _sessionMcpProfileSetting(msg);
      const persistPostCreateMetadata = () => {
        require('../../../queue-session-policy').markCommitted(queueReceipt);
        const liveSession = sessionRegistry.get(id) || session;
        const persistedBranch = liveSession.branch || branch;
        const persistedWorktreePath = liveSession.worktree_path || worktreePath;
        // Best-effort updates to the startup_tasks row created above. Failure here
        // is non-fatal: the row exists with default values and can be patched on
        // the next event.
        if (persistedBranch) {
          void _detachOwnerMutation('create-session-startup-branch', () =>
            dbModule.updateStartupTaskBranch(id, persistedBranch, persistedWorktreePath));
        }
        // If we injected --session-id, persist the claude_session_id IMMEDIATELY so
        // a crash/restart between now and Claude's first JSONL write still resumes
        // correctly. The JSONL path is deterministic: <projectEntry>/<id>.jsonl.
        if (_injectedSessionId) {
          const projectDir = liveSession._claudeProjectDir || claudeProjectDirForCwd(cwd);
          void _detachOwnerMutation('create-session-injected-agent', () =>
            dbModule.updateStartupTaskClaudeSession(id, _injectedSessionId, projectDir));
        }
        // Persist an explicit per-session MCP-profile setting onto the startup_tasks
        // row created above, so a deferred restore's _sessionMcpProfileSetting(task) read
        // (server.js ~65136) sees the same setting this launch resolved. '' (no setting, or a
        // garbage value normalizeMcpProfile already collapsed to '') is deliberately NOT
        // written — the column's own DEFAULT '' already means "no opinion", and old rows must
        // keep reading that way.
        if (mcpProfileSetting) {
          void _detachOwnerMutation('create-session-mcp-profile', () =>
            dbModule.updateStartupTaskMcpProfile(id, mcpProfileSetting));
        }
      };
      startupPersistence = createSessionWithStartupTaskWithRetry({
        sessionId: id, label: title, cmd, args, cwd, model_id: state.model_id,
        // A delegate-worker's identity now rides the SAME atomic
        // ctm_sessions+agent_sessions+worker_sessions write as `workerRow` (db.js's
        // insertWorkerSession, inside createSessionWithStartupTask's one transaction)
        // instead of the four agent_sessions fields used to stamp below (agent_role/
        // parent_agent_session_id/model_provider/model_selected on agent_sessions never
        // carried the worker's identity again after this -- one table, one writer). '' /
        // null for every ordinary (non-delegate) create, since
        // lib/session-create/delegate-worker.js is the only caller that ever sets this on
        // the create msg.
        workerRow: msg.workerRow || null,
        queueOriginCertificate: require('../../../queue-session-policy').certificateForCreate(queueReceipt, id, capturedModelProcessGeneration),
        // The lead token row for a BRAND-NEW session rides THIS
        // transaction, after `upsertSession` has written the `ctm_sessions` row its FK needs. Null on
        // every path where no native preparation was applied (restore, no pick, dropped pick, failure).
        leadTokenRow: capturedNativeOwnerRow || null,
        sessionData: {
          agentSessionId: initialAgentSessionId,
          provider: sessionAgentType,
          providerResumeId: sessionAgentType === 'codex' ? (claudeResumeId || '') : '',
          cwd,
          // A resume of a titled row keeps its title + provenance (upsertSession keeps omitted keys).
          ...(isResumeLaunch && existingTitle?.title ? {} : { title: session.title || session.label, userRenamed: !!session.userRenamed,
            titleSource: session.userRenamed ? 'user' : (programTitled ? 'program' : ''), titleStatus: session.userRenamed ? 'user_renamed' : (programTitled ? 'program_named' : ''),
            titleStatusReason: session.userRenamed ? 'new_session_title' : '' }),
          projectEntry: sessionAgentType === 'claude' ? encodeClaudeProjectEntry(cwd) : encodeProjectEntry(cwd),
          projectPath: cwd,
        },
      }, 0, persistPostCreateMetadata);
    } else if (_codexResumeCwdToHeal) {
      void _detachOwnerMutation('codex-resume-cwd', () => dbModule.updateStartupTaskCwd(id, _codexResumeCwdToHeal));
    }
    // Expose the (possibly still-in-flight, possibly retrying) persistence
    // promise on the live session object so a caller that needs to know the ctm_sessions/
    // agent_sessions row actually landed (delegate-worker.js's identity check) can await the
    // SAME promise createSessionWithStartupTaskWithRetry already owns and retries internally
    // -- never a caller-invented polling timer.
    session._startupPersistence = startupPersistence;
    _prepareScrollbackForSession(id, session, msg._isRestore ? 'restore-create' : 'create', {
      cmd,
      args,
      cwd,
      // handleCreate never consumes the synchronous inspection result. The
      // db-owner preparation owns cleanup for both new and restored sessionRegistry.
      deferInspect: true,
    });
  return { ...state, branch, ptyProcess, session, startupPersistence, args, agentBundleTreeHash: S.treeHex(spawnBundle?.treeHash) }; // The tree THIS spawn applied (hex; null = no tree)
}
exports.createProviderSession = createProviderSession;
