'use strict';
const S = require('../state');
const path = require('node:path');
const fs = require('node:fs/promises');
const crypto = require('node:crypto');
// The ONE owner-row deferral condition (lib/session-create/lead-route-owner-rows.js): a BRAND-NEW
// session has no `ctm_sessions` row until the create transaction inserts one, so its FK-bound lead rows
// travel to that transaction instead of being written at prepare time.
const { defersOwnerRowsToSessionCreate } = require('../../lead-route-owner-rows');
// The `[resume-prep]` line — wall time of each await below, before the PTY
// spawn. Timing only; see lib/session-create/resume-prep-timing.js for the format and the gate.
const { withResumePrepTiming } = require('../../resume-prep-timing');
// Two self-contained steps of the prep chain, moved out so the chain itself fits
// its function-size budget; identical order, refusal semantics and marks.
const { prepareQueueSteps, sourceRecoveryRejectsRestore, runLeadModelPinBackfill } = require('./01b-prepare-steps');



async function readCodexConfigReceipt(codexHome, onCleanupError = () => {}) {
  if (typeof codexHome !== 'string' || !path.isAbsolute(codexHome)) return { state: 'unknown' };
  let handle;
  try {
    handle = await fs.open(path.join(codexHome, 'config.toml'),
      S.fsConstants.O_RDONLY | (S.fsConstants.O_NOFOLLOW || 0));
    const before = await handle.stat();
    if (!before.isFile() || before.size > S.MAX_CODEX_CONFIG_BYTES) return { state: 'unknown' };
    const bytes = await handle.readFile();
    const after = await handle.stat();
    if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size
        || after.mtimeMs !== before.mtimeMs || bytes.byteLength !== before.size) return { state: 'unknown' };
    return { state: 'present', sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
  } catch (error) {
    if (error?.code === 'ENOENT') return { state: 'missing', sha256: null };
    return { state: 'unknown' };
  } finally {
    if (handle) {
      try { await handle.close(); }
      catch (error) { onCleanupError(error); }
    }
  }
}

// Merge a resolved lead route's env and argv into the SPAWN-only env/args. The input
// `env` object is never mutated (a fresh object is returned), and ANTHROPIC_API_KEY is deleted so
// the route token is the only Anthropic auth. `launchArgs` is returned transformed when a route
// carries an argsTransform, else untouched.
function _applyLeadRouteToSpawn({ launchArgs, env, leadRoute }) {
  const base = { ...env };
  if (!leadRoute) return { launchArgs, spawnEnv: base };
  const spawnEnv = { ...base, ...(leadRoute.env || {}) };
  delete spawnEnv.ANTHROPIC_API_KEY;
  const nextArgs = typeof leadRoute.argsTransform === 'function' ? leadRoute.argsTransform(launchArgs) : launchArgs;
  return { launchArgs: nextArgs, spawnEnv };
}

function applyModelExecutionRecipeToSpawnEnv(env, recipe, expected = {}) {
  const next = { ...(env || {}) };
  delete next[S.RECIPE_ENV_KEY];
  const validated = S.modelExecutionRecipeMetadata(recipe, expected).modelExecutionRecipe;
  if (!validated) return next;
  const encoded = JSON.stringify(validated);
  if (Buffer.byteLength(encoded, 'utf8') <= S.MAX_RECIPE_BYTES) next[S.RECIPE_ENV_KEY] = encoded;
  return next;
}

function modelExecutionRecipeForSpawn({ sessionId, processGeneration, agent, launchPlan, leadRoute, transition,
  sourceEnvironmentReference, providerThreadId: explicitProviderThreadId, nativeConfigReceipt }) {
  const routeId = leadRoute ? String(leadRoute.routeId || leadRoute.alias || '') : null;
  const profile = leadRoute?.profile || leadRoute?.preparedPlan?.profile || null;
  const ownership = leadRoute?.ownership || leadRoute?.preparedPlan?.ownership || null;
  if (routeId && (!profile?.fingerprint || !profile?.factsRevision)) return null;
  const resume = launchPlan?.resume || null;
  const providerThreadId = explicitProviderThreadId || resume?.providerResumeId || resume?.providerResumeID || resume?.sessionId
    || resume?.agentSessionId || null;
  return {
    version: 1, ctmSessionId: sessionId, processGeneration,
    harness: agent === 'codex' ? 'codex-cli' : agent === 'claude' ? 'claude-code' : null,
    providerThreadId, routeId,
    wireModelId: routeId ? (leadRoute.model || null) : null,
    profileFingerprint: routeId ? (profile.fingerprint || ownership?.profileFingerprint || null) : null,
    factsRevision: routeId ? (profile.factsRevision || ownership?.factsRevision || null) : null,
    transitionId: transition?.transitionId || leadRoute?.transitionId || ownership?.transitionId || null,
    ...(sourceEnvironmentReference ? { sourceEnvironmentReference } : {}),
    ...(nativeConfigReceipt && ['present', 'missing'].includes(nativeConfigReceipt.state)
      ? { nativeConfigReceipt: { state: nativeConfigReceipt.state, sha256: nativeConfigReceipt.sha256 ?? null } } : {}),
  };
}

function explicitClaudeSessionId(args) {
  const values = [];
  const list = Array.isArray(args) ? args : [];
  for (let i = 0; i < list.length; i += 1) {
    const arg = String(list[i] || '');
    if (arg === '--session-id') {
      if (typeof list[i + 1] === 'string' && list[i + 1]) values.push(list[++i]);
    } else if (arg.startsWith('--session-id=')) {
      const value = arg.slice('--session-id='.length);
      if (value) values.push(value);
    }
  }
  const unique = [...new Set(values)];
  return unique.length === 1 ? unique[0] : unique.length === 0 ? null : '';
}

// The OpenCode v2 session id
// resolve-launch-params minted, carried in the `_launchParams` bag server.js forwards.
function injectedOpencodeSessionId(state) {
  const value = state?._injectedOpencodeSessionId || state?._launchParams?._injectedOpencodeSessionId;
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function launchProviderThreadId({ agent, launchPlan, claudeResumeId, injectedSessionId, injectedOpencodeId, args }) {
  const resume = launchPlan?.resume || {};
  const explicit = agent === 'claude' ? explicitClaudeSessionId(args) : null;
  if (explicit === '') return null;
  const candidates = [resume.providerResumeId, resume.providerResumeID, resume.sessionId, resume.agentSessionId,
    claudeResumeId, injectedSessionId, injectedOpencodeId, explicit,
    S.extractResumeTarget(agent, args)?.sessionId].filter((value) => typeof value === 'string' && value.length > 0);
  const unique = [...new Set(candidates)];
  return unique.length === 1 ? unique[0] : null;
}

// A subagent pick's env and
// Codex `-c` roles apply to THIS spawn only. An empty plan returns the inputs unchanged. The input
// env object and argv array are never mutated (fresh copies are returned). The Codex `-c` items are
// PREPENDED: `-c` is a root option, so it stays valid before `resume` or any prompt, and the lead's
// own `-m` flag survives (insertBeforeCodexResume would strip it).
function _applySubagentPickToSpawn({ launchArgs, spawnEnv, plan }) {
  if (!plan) return { launchArgs, spawnEnv };
  const nextEnv = { ...spawnEnv, ...plan.env };
  for (const key of plan.deleteEnv) delete nextEnv[key];
  const nextArgs = plan.codexArgs.length ? [...plan.codexArgs, ...launchArgs] : launchArgs;
  return { launchArgs: nextArgs, spawnEnv: nextEnv };
}

// The Codex role file is content-addressed (its name is a hash of model+effort), so an
// existing file already has the right contents -- skip the write. Otherwise write to a pid-scoped
// temp name and rename into place so a concurrent launch never reads a half-written file.
async function _writeRoleFileIfAbsent(roleFile) {
  const dir = path.dirname(roleFile.path);
  await fs.mkdir(dir, { recursive: true });
  try {
    await fs.access(roleFile.path);
    return;
  } catch (error) {
    /* expected: ENOENT means the content-addressed role file is not written yet */
    if (error && error.code !== 'ENOENT') throw error;
  }
  const tmp = roleFile.path + '.' + process.pid + '.tmp';
  await fs.writeFile(tmp, roleFile.contents);
  await fs.rename(tmp, roleFile.path);
}

function _cleanupPreparedLeadOwner(sessionId, owner, lifetimeCapture = null) {
  // Every native cleanup goes through the ONE captured-record phase API — no doubled row delete,
  // no generic revoke racing the record. The module decides whether the files may go (an UNCONSUMED
  // attempt) or must be retained until a real exit proof (a consumed one).
  if (lifetimeCapture) {
    void Promise.resolve(S.releaseLeadRouteLifetime(lifetimeCapture, { proof: false, reason: 'preparation-abandoned' })).catch(() => undefined);
    return;
  }
  if (!owner) return;
  const active = S.getLeadTokenOwnership(sessionId);
  if ((active?.token === owner.token && active.processGeneration === owner.processGeneration) || owner.staged) {
    S.revokeLeadRouteForSession(sessionId, owner);
  }
}

// WHICH lead-route target this spawn runs on — the switch's own one-shot
// `msg._launchLeadRoute` when the create carried one (an object -> routed, `null` -> explicitly native),
// else the session's persisted `session_lead_route` row. A row read that throws is `readFailed` (the
// spawn is refused, never silently downgraded to native) and is reported once, here.
// PURE apart from that one diagnostic callback. Moved out of `prepareProviderSession` verbatim so that
// function stays inside its own size budget.
function _resolveLeadRouteTarget({ msg, id, dbModule, recordSessionDiagnostic }) {
  if (Object.hasOwn(msg, '_launchLeadRoute')) return { target: msg._launchLeadRoute || null, readFailed: false };
  try {
    const row = typeof dbModule?.getSessionLeadRoute === 'function' ? dbModule.getSessionLeadRoute(id) : null;
    return { target: row ? { routeId: row.route_id, model: row.model, contextWindow: row.context_window } : null, readFailed: false };
  } catch (error) {
    if (typeof recordSessionDiagnostic === 'function') recordSessionDiagnostic(id, 'lead-route-read-failed', { message: String(error && error.message || error).slice(0, 200) });
    return { target: null, readFailed: true };
  }
}

function configure(getDeps) {
  if (typeof getDeps !== 'function') throw new TypeError('session-create provider requires a dependency getter');
  S._getDeps = getDeps;
}

// The two NATIVE-lead model gates, applied before any spawn. Extracted from the seam itself so
// `prepareProviderSession` stays inside its frozen size (tools/file-size-lint.js).
//
//   * Codex: a native `codex resume T` loads
//     the provider STORED IN T, so the gate refuses or repairs the route from the journal.
//   * Claude (lib/session-create/claude-native-model-gate.js): the DURABLE record (`startup_tasks.model_id`
//     through resolve-launch-params, the same field the model-truth seed reads) can name a ROUTE-ONLY
//     wire model — one only a provider route can serve. Neither Claude nor Codex gets a `--model` from
//     resolve-launch-params.js, so a native relaunch would resume that wire model against
//     api.anthropic.com and answer "model may not exist" on EVERY turn. The gate re-applies the
//     session's own routed pick when that pick proves this lead's model came from a route, and refuses
//     deterministically when the proof exists but the route is gone.
//
// An EXPLICIT `_launchLeadRoute` (the lead-model switch already resolved servability itself) is never
// second-guessed here, and an errored route read leaves the launch to its own error path.
async function _nativeLeadGateTarget({ target, readFailed, createAgentType, msg, state, resolvedProviderThreadId, id,
  env, preparedLaunchPlan, dbModule, recordSessionDiagnostic, markSessionResumeBlocked, ws, wsSend }) {
  if (target || readFailed || Object.hasOwn(msg, '_launchLeadRoute')) return { target, refused: false };
  if (createAgentType === 'codex' && resolvedProviderThreadId) {
    const gated = await S.codexNativeProviderGate.gateNativeCodexLaunch({ sessionId: id, threadId: resolvedProviderThreadId,
      env, preparedLaunchPlan, dbModule, recordSessionDiagnostic, markSessionResumeBlocked, ws, wsSend });
    return { target: gated.target || null, refused: gated.refused === true };
  }
  if (createAgentType !== 'claude') return { target, refused: false };
  const gated = await require('../../claude-native-model-gate').gateNativeClaudeLaunch({
    sessionId: id, model: state.model_id || msg.model_id, dbModule, recordSessionDiagnostic,
    markSessionResumeBlocked, ws, wsSend,
  });
  return { target: gated.target || null, refused: gated.refused === true };
}

// The prep chain itself. The `[resume-prep]` timer rides in as `_prepTiming` — null for a non-restore
// create, so every mark below is a no-op there — and the line is emitted ONCE, on every exit, by the
// `withResumePrepTiming` wrapper the export below applies (lib/session-create/resume-prep-timing.js).
async function prepareProviderSession(state, _prepTiming) {
  const {
    CTM_CODEX_APPROVAL_PROXY_CANARY,
    CTM_CODEX_APPROVAL_PROXY_SHADOW,
    approvalAgent,
    beginCodexApprovalProxyPreparation,
    bindCodexApprovalProxyToPty,
    dbModule,
    getDataDir,
    getSession,
    leadRouteDeps,
    handleCreate,
    insertLeadModelPinIfAbsent,
    _prepareRestoredScrollbackSeed,
    _wsSend,
    recordSessionDiagnostic,
    harnessModelProfileLoader,
    markSessionResumeBlocked, // The deterministic refusal hook (server.js)
  } = (0, S._getDeps)();
  let { args, cmd, createAgentType, cwd, env, id, msg, preparedLaunchPlan, restoreSeedSnapshot, ws, signal,
    claudeResumeId, _injectedSessionId } = state;
  const _injectedOpencodeSessionId = injectedOpencodeSessionId(state);
  const transitionSignal = Object.hasOwn(state, 'transitionSignal')
    ? (state.transitionSignal || null) : (msg?._transitionSignal || null);
  // A provider
  // process only ever exists under a DURABLE generation. `Date.now()` used to stand in when the
  // launch plan carried none, which is precisely the counter/timestamp mixing that let a live
  // process's real generation disagree with the durable owner — and a timestamp is not a
  // reservation, so it could also silently outrank an already-retired owner. A missing or
  // malformed plan generation is now a typed refusal AFTER zero spawns: no approval-proxy
  // preparation, no PTY, no token.
  const modelProcessGeneration = Number.isSafeInteger(preparedLaunchPlan?.generation) && preparedLaunchPlan.generation > 0
    ? preparedLaunchPlan.generation : 0;
  if (modelProcessGeneration === 0) {
    recordSessionDiagnostic?.(id, 'launch-generation-unavailable', { reason: 'prepared_launch_plan_generation_required' });
    if (ws && typeof _wsSend === 'function') {
      _wsSend(ws, JSON.stringify({
        type: 'error',
        code: 'launch_generation_unavailable',
        message: 'Launch refused: no durable process generation was reserved for this session.',
      }));
    }
    return { handled: true, result: null };
  }
  const resolvedProviderThreadId = launchProviderThreadId({ agent: createAgentType, launchPlan: preparedLaunchPlan,
    claudeResumeId, injectedSessionId: _injectedSessionId, injectedOpencodeId: _injectedOpencodeSessionId, args });
  const subagentOwnerContext = {
    processGeneration: modelProcessGeneration,
    harness: createAgentType === 'codex' ? 'codex-cli' : 'claude-code',
    providerThreadId: resolvedProviderThreadId || null,
  };
  const sourceRecoveryEnvironment = S.getPrivateSourceRecoveryEnvironment(msg);
  // The owner check itself lives in 01b-prepare-steps.js (moved out for the function-size budget); the
  // refusal it reports is the same one this branch returned inline.
  if (sourceRecoveryEnvironment
      && sourceRecoveryRejectsRestore({ sourceRecoveryEnvironment, msg, id, createAgentType, resolvedProviderThreadId, recordSessionDiagnostic })) {
    return { handled: false, providerState: null };
  }
  // Capture before the FIRST admission await: a same-id/same-generation replacement is still a new owner.
  const restoreOwnerAtPrepareStart = restoreSeedSnapshot?.data ? (getSession(id) || null) : null;
  const queueReceipt = await prepareQueueSteps({ id, modelProcessGeneration, ptyStartupAttempt: state.ptyStartupAttempt,
    state, dbModule, getDeps: S._getDeps, prepTiming: _prepTiming });
  if (restoreSeedSnapshot?.data && (getSession(id) || null) !== restoreOwnerAtPrepareStart) {
    require('../../../queue-session-policy').abandonAttempt(queueReceipt);
    if (msg._codexApprovalProxyRuntime) await msg._codexApprovalProxyRuntime.close();
    recordSessionDiagnostic(id, 'restore-seed-prepare-superseded', { plannedGeneration: modelProcessGeneration });
    return { handled: false, providerState: null };
  }
  cmd = state.cmd;
  const preparation = beginCodexApprovalProxyPreparation({
    enabled: createAgentType === 'codex'
      && (CTM_CODEX_APPROVAL_PROXY_SHADOW || CTM_CODEX_APPROVAL_PROXY_CANARY),
    mode: CTM_CODEX_APPROVAL_PROXY_CANARY ? 'canary' : 'shadow',
    msg,
    sessionId: id,
    generation: preparedLaunchPlan?.generation || 0,
    dataDir: getDataDir(),
    cmd,
    args,
    cwd,
    env,
    approvalAgent,
    getSession,
    recordDiagnostic: recordSessionDiagnostic,
    logger: console,
    resume: () => handleCreate(ws, msg),
  });
  if (preparation) return { handled: true, result: await preparation };

  const runtime = msg._codexApprovalProxyRuntime || null;
  // Probe and bound the saved seed before the PTY exists. The eventual mirror owner
  // receives this prepared seed before it can receive a live PTY byte, so an archive
  // read cannot let stale history overtake a resumed screen.
  let restoreSeedData = String(restoreSeedSnapshot?.data || '');
  // The
  // recompose half was ruled out (the row store imports ~90s after boot, behind restore
  // admission — server.js's import ordering), so this is truth, not repair — mark the seam
  // when the transcript file on disk is newer than the seed it is about to sit in front of,
  // using the SAME mtime the resume preflight/rollout stat already captured (no new fs.stat).
  const transcriptMtimeMs = S.resumeTranscriptMtimeMs(createAgentType, preparedLaunchPlan);
  const seedStalenessResult = S.seedStaleness({
    composedAt: restoreSeedSnapshot?.composedAt, ts: restoreSeedSnapshot?.ts, transcriptMtimeMs,
  });
  if (seedStalenessResult.stale) {
    restoreSeedData = S.markSeamNewerTranscript(restoreSeedData, { ageMs: seedStalenessResult.ageMs });
    recordSessionDiagnostic(id, 'restore-seed-stale', {
      seedComposedAt: transcriptMtimeMs - seedStalenessResult.ageMs, transcriptMtimeMs, ageMs: seedStalenessResult.ageMs,
      agentType: createAgentType,
    });
  }
  let restoreSeedPrepared = null;
  try {
    restoreSeedPrepared = restoreSeedData
      ? await _prepareRestoredScrollbackSeed(id, restoreSeedData, {
        recordedSeamRow: Number.isFinite(restoreSeedSnapshot?.archiveSeamRow)
          ? restoreSeedSnapshot.archiveSeamRow : null,
        seedRows: restoreSeedSnapshot?.rows, agentType: createAgentType, // snapshot rows; agent gates the alt-picture drop
      })
      : null;
    if (restoreSeedData) _prepTiming?.mark('seedMs');
  } catch (error) {
    if (runtime) await runtime.close();
    recordSessionDiagnostic(id, 'restore-seed-prepare-failed', { message: String(error?.message || error) });
    return { handled: false, providerState: null };
  }
  const plannedGeneration = Number(preparedLaunchPlan?.generation || 0);
  const current = getSession(id);
  if ((restoreSeedData && (current || null) !== restoreOwnerAtPrepareStart)
      || (current && plannedGeneration > 0 && Number(current._launchPlanGeneration || 0) > plannedGeneration)) {
    if (runtime) await runtime.close();
    recordSessionDiagnostic(id, 'restore-seed-prepare-superseded', { plannedGeneration });
    return { handled: false, providerState: null };
  }

  // A Claude/Codex LEAD launch whose
  // session has a persisted lead route runs its CLI against CTM's model proxy. Never for a worker
  // (own route path) and never for a non claude/codex agent. The target comes from the switch's own
  // msg._launchLeadRoute when present (object, or null = explicitly native), else the DB row.
  // An OpenCode LEAD rides the SAME preparation --
  // same token, ownership, persistence, revocation -- only its last step (the OPENCODE_CONFIG_CONTENT
  // provider patch merged below) differs, exactly as Codex's `-c` block already does.
  let leadRoute = null;
  if (msg.agentRole !== 'worker' && (createAgentType === 'claude' || createAgentType === 'codex' || createAgentType === 'opencode')) {
    const resolvedTarget = _resolveLeadRouteTarget({ msg, id, dbModule, recordSessionDiagnostic });
    let target = resolvedTarget.target;
    const readFailed = resolvedTarget.readFailed;
    // Both native-lead model gates in ONE call — see _nativeLeadGateTarget (Codex, Claude route-only).
    const gate = await _nativeLeadGateTarget({
      target, readFailed, createAgentType, msg, state, resolvedProviderThreadId, id,
      env, preparedLaunchPlan, dbModule, recordSessionDiagnostic, markSessionResumeBlocked, ws, wsSend: _wsSend,
    });
    _prepTiming?.mark('leadGateMs');
    target = gate.target;
    if (gate.refused) { if (runtime) await runtime.close(); return { handled: true, providerState: null }; }
    if (target && !readFailed) {
      let lr;
      if (target.preparedPlan) {
        const prepared = target.preparedPlan;
        const transitionId = target.transitionId || null;
        const transition = transitionId && typeof dbModule?.getCodingModelTransition === 'function'
          ? dbModule.getCodingModelTransition(transitionId) : null;
        const owner = prepared.ownership || null;
        const valid = transition && transition.state === 'handing_off'
          && Number(transition.revision) === Number(target.transitionRevision)
          && Number(transition.source_generation) === Number(target.sourceGeneration)
          && Number(transition.target_generation) === plannedGeneration
          && Number(target.targetGeneration) === plannedGeneration
          && transition.target_recipe?.routeId === target.routeId
          && transition.target_recipe?.wireModelId === target.model
          && transition.target_recipe?.providerThreadId === target.providerThreadId
          && transition.target_recipe?.profileFingerprint === prepared.profile?.fingerprint
          && transition.target_recipe?.factsRevision === prepared.profile?.factsRevision
          && owner?.transitionId === transitionId && owner.processGeneration === plannedGeneration
          && owner.profileFingerprint === prepared.profile?.fingerprint
          && owner.factsRevision === prepared.profile?.factsRevision
          && target.profileFingerprint === prepared.profile?.fingerprint
          && target.factsRevision === prepared.profile?.factsRevision;
        if (transitionSignal?.aborted || signal?.aborted || !valid) {
          if (owner) S.revokeLeadRouteForSession(id, owner);
          if (runtime) await runtime.close();
          return { handled: false, providerState: null };
        }
        lr = { ...prepared, ok: true, routeId: target.routeId };
      } else if (target.transitionId) {
        if (runtime) await runtime.close();
        return { handled: false, providerState: null };
      } else {
        lr = await S.prepareLeadRoute({
          sessionId: id, agent: createAgentType, ...target,
          binaryPath: cmd,
          artifactRoot: path.join(getDataDir(), 'model-profiles'),
          plannedGeneration,
          providerThreadId: resolvedProviderThreadId,
          signal: transitionSignal || signal || new AbortController().signal,
          deferOwnerRowToSessionCreate: defersOwnerRowsToSessionCreate(msg), // only a NEW session defers
        }, { ...(leadRouteDeps || {}), profileLoader: harnessModelProfileLoader,
          recordLeadRouteLaunchOwnership: dbModule?.recordLeadRouteLaunchOwnership });
        _prepTiming?.mark('leadRouteMs');
      }
      if (!lr.ok) {
        const routeId = target.routeId;
        if (typeof recordSessionDiagnostic === 'function') recordSessionDiagnostic(id, 'lead-route-unavailable', { route_id: routeId, model: target.model, reason: lr.reason, detail: lr.detail });
        if (ws && typeof _wsSend === 'function') {
          _wsSend(ws, JSON.stringify({ type: 'error', message: `Lead route ${routeId} is unavailable: ${lr.reason}${lr.detail ? ' — ' + lr.detail : ''}. Choose another lead model.` }));
        }
        if (runtime) await runtime.close();
        return { handled: false, providerState: null };
      }
      // Carry the route id alongside the resolved
      // launch recipe so the session can project `lead_route: { route_id, model }` to the client.
      // The token/env/base URL stay private to the spawn and are never projected.
      leadRoute = { ...lr, routeId: target.routeId };
      // The DEFERRED owner rows (`{ tokenRow, routeRow }`) ride the native carrier's PRIVATE channel:
      // NON-ENUMERABLE, so no spread, JSON round-trip or diagnostic dump can carry a live lead token —
      // and, being non-enumerable, the spread above DROPS them, so they are carried back EXPLICITLY.
      if (lr.routedOwnerRows) Object.defineProperty(leadRoute, 'routedOwnerRows', { value: lr.routedOwnerRows, enumerable: false, writable: false, configurable: false });
    }
    if (readFailed) {
      if (runtime) await runtime.close();
      return { handled: false, providerState: null };
    }
  }

  // The restore-time model-pin backfill (and,
  // beside the pin row, the recorded no-echo scan offset). Moved verbatim to 01b-prepare-steps.js —
  // same guard, same order, same `pinBackfillMs` mark — to keep this function under its budget; the
  // comment that explains WHY it runs is in that module's own header.
  await runLeadModelPinBackfill({ msg, leadRoute, createAgentType, id, preparedLaunchPlan, claudeResumeId,
    args, transitionSignal, signal, dbModule, insertLeadModelPinIfAbsent, prepTiming: _prepTiming,
    backfillLeadModelPin: S.backfillLeadModelPin, explicitClaudeSessionId, recordSessionDiagnostic });

  const transitionClaim = msg._leadModelTransition || null;
  const transitionTarget = msg._launchLeadRoute || null;
  const transitionFence = transitionClaim ? () => {
    if (transitionSignal?.aborted || signal?.aborted) return false;
    const transitionId = String(transitionClaim.transitionId || '');
    // The source boundary: generations here are RAW safe integers (the same rule as
    // deferred-restore-attempt.js). The canonical SOURCE may be a real 0, so the old
    // `Number(x || 0)` + `< 1` floor is gone: a null/undefined/string/negative/fractional/unsafe
    // source or target is NOT a generation and never becomes one. The newly reserved TARGET stays a
    // positive safe integer strictly newer than its source, and the raw prepared-plan/claim values
    // must agree exactly.
    const targetGeneration = preparedLaunchPlan?.generation;
    const sourceGeneration = transitionClaim.sourceGeneration;
    if (!transitionId
        || !Number.isSafeInteger(sourceGeneration) || sourceGeneration < 0
        || !Number.isSafeInteger(targetGeneration) || targetGeneration < 1 || targetGeneration <= sourceGeneration
        || targetGeneration !== transitionClaim.targetGeneration) return false;
    const current = getSession(id);
    const deferredAttemptAuthority = S.validateDeferredRestoreAttempt(msg._ptyStartupAttempt, {
      sessionId: id, launchPlan: preparedLaunchPlan, generation: targetGeneration,
      signal: transitionSignal || null, currentSession: current || null, transitionClaim,
    });
    if (!deferredAttemptAuthority || deferredAttemptAuthority.sourceGeneration !== sourceGeneration) return false;
    if (createAgentType === 'codex') {
      const capturedConfigReceipt = deferredAttemptAuthority.nativeConfigReceipt;
      if (!capturedConfigReceipt || !['present', 'missing'].includes(capturedConfigReceipt.state)
          || capturedConfigReceipt.state !== nativeConfigReceipt?.state
          || (capturedConfigReceipt.state === 'present' && capturedConfigReceipt.sha256 !== nativeConfigReceipt.sha256)) return false;
    }
    let transition, stagedToken = null;
    try {
      transition = dbModule?.getCodingModelTransition?.(transitionId) || null;
      if (transition?.target_recipe?.routeId) stagedToken = dbModule?.getCodingModelTransitionStagedToken?.({
        ctmSessionId: id, transitionId, generation: targetGeneration,
      }) || null;
    } catch { return false; }
    const targetRecipe = transition?.target_recipe || {};
    const prepared = transitionTarget?.preparedPlan || null;
    const ownership = prepared?.ownership || null;
    if (!transition || transition.ctm_session_id !== id || transition.state !== 'handing_off'
        || Number(transition.revision) !== Number(transitionClaim.revision)
        || transition.source_generation !== sourceGeneration
        || transition.target_generation !== targetGeneration
        || targetRecipe.processGeneration !== targetGeneration
        || targetRecipe.providerThreadId !== resolvedProviderThreadId
        || (typeof msg._launchModelOverride === 'string'
          && msg._launchModelOverride !== String(transition.request?.modelId || ''))
        || (targetRecipe.routeId && msg._launchModelOverride !== targetRecipe.wireModelId)) return false;
    if (!targetRecipe.routeId) return !transitionTarget && !stagedToken;
    const targetThreadId = String(targetRecipe.providerThreadId || '');
    const profileFingerprint = targetRecipe.profileFingerprint || null;
    const factsRevision = targetRecipe.factsRevision || null;
    const tokenEnvKey = targetRecipe.harness === 'codex-cli' ? 'CTM_LEAD_TOKEN'
      : targetRecipe.harness === 'claude-code' ? 'ANTHROPIC_AUTH_TOKEN' : null;
    const preparedToken = tokenEnvKey ? prepared?.env?.[tokenEnvKey] : null;
    return transitionTarget?.routeId === targetRecipe.routeId
      && transitionTarget.model === targetRecipe.wireModelId
      && transitionTarget.transitionId === transitionId
      && Number(transitionTarget.transitionRevision) === Number(transition.revision)
      && transitionTarget.sourceGeneration === sourceGeneration
      && transitionTarget.targetGeneration === targetGeneration
      && transitionTarget.providerThreadId === targetThreadId
      && transitionTarget.profileFingerprint === profileFingerprint
      && transitionTarget.factsRevision === factsRevision
      && prepared?.alias === targetRecipe.routeId && prepared?.model === targetRecipe.wireModelId
      && prepared?.profile?.fingerprint === profileFingerprint && prepared?.profile?.factsRevision === factsRevision
      && (targetRecipe.compactHash ?? null) === (prepared?.profile?.compactionHash ?? null)
      && (targetRecipe.compactHashStatus ?? null) === (prepared?.profile?.compactionHashStatus ?? null)
      && (targetRecipe.compactHashSchemaReceipt ?? null) === (prepared?.profile?.compactionHashSchemaReceipt ?? null)
      && (targetRecipe.catalogSha256 ?? null) === (prepared?.profile?.catalogSha256 ?? null)
      && ownership?.staged === true && ownership.transitionId === transitionId
      && ownership.processGeneration === targetGeneration && ownership.routeId === targetRecipe.routeId
      && ownership.model === targetRecipe.wireModelId && ownership.providerThreadId === targetThreadId
      && ownership.profileFingerprint === profileFingerprint && ownership.factsRevision === factsRevision
      && typeof preparedToken === 'string' && preparedToken.length > 0 && preparedToken === ownership.token
      && stagedToken?.token === ownership.token && stagedToken?.transition_id === transitionId
      && stagedToken?.process_generation === targetGeneration
      && stagedToken?.route_id === targetRecipe.routeId && stagedToken?.alias === prepared.alias
      && stagedToken?.model === targetRecipe.wireModelId && stagedToken?.provider_thread_id === targetThreadId
      && stagedToken?.profile_fingerprint === profileFingerprint && stagedToken?.facts_revision === factsRevision;
  } : null;

  const configHome = env.CODEX_HOME || (env.HOME ? path.join(env.HOME, '.codex') : null);
  const nativeConfigReceipt = createAgentType === 'codex' ? await readCodexConfigReceipt(configHome, (error) => {
    recordSessionDiagnostic?.(id, 'codex-config-receipt-close-failed', { code: String(error?.code || 'close_failed').slice(0, 64) });
  }) : null;
  if (transitionSignal?.aborted || signal?.aborted || (transitionFence && !transitionFence())) {
    const ownership = transitionTarget?.preparedPlan?.ownership;
    if (ownership) S.revokeLeadRouteForSession(id, ownership);
    if (runtime) await runtime.close();
    recordSessionDiagnostic?.(id, 'lead-transition-spawn-fenced', { stage: 'post-config-read' });
    return { handled: false, providerState: null };
  }
  const { subagentPick, subagentPlan, appliedSubagentPick, nativeLeadTokenOwnership, nativeLeadLifetimeCapture, nativeLeadOwnerRow, nativeLaunchGenerationFence } = await require('../../subagent-launch-preparation').prepareSubagentLaunch({
    msg, id, cmd: state.cmd, queueReceipt, createAgentType, leadRoute, subagentOwnerContext, getDataDir, resolvedProviderThreadId, transitionSignal, signal, args, cwd, env, releaseLeadRouteLifetime: S.releaseLeadRouteLifetime, revokeLeadRouteForSession: S.revokeLeadRouteForSession, _prepareLeadWorkerProxy: S._prepareLeadWorkerProxy, _writeRoleFileIfAbsent, recordSessionDiagnostic, modelProcessGeneration, ptyStartupAttempt: state.ptyStartupAttempt, dbModule,
  }, S._getDeps);
  _prepTiming?.mark('subagentPickMs');

  // The hub's bundle, read while we are still async (the spawn tail is
  // synchronous). Resolved per spawn, so a restore picks up the CURRENT tree; never persisted.
  const spawnBundle = createAgentType === 'claude'
    ? await S.resolveSpawnBundleForSession(id, { report: (event, details) => recordSessionDiagnostic?.(id, event, details), timing: _prepTiming })
    : null;
  if (createAgentType === 'claude') _prepTiming?.mark('spawnBundleMs');

  const providerStateInput = {
    ...state,
    // Carry only the already-validated private capability across the async preparation boundary.
    // It is used for in-memory source recipe bookkeeping, never reapplied to the sanitized spawn env.
    sourceRecoveryEnvironment,
    modelProcessGeneration,
    leadRoute,
    nativeLeadTokenOwnership,
    nativeLeadLifetimeCapture,
    // The DEFERRED owner-row payload the create transaction writes: the native carrier's bare `ownerRow`,
    // or a ROUTED lead's `{ tokenRow, routeRow }` pair — both through the create's EXISTING
    // `leadTokenRow` argument (lib/storage/session-create-transaction.js#writeDeferredOwnerRows).
    nativeLeadOwnerRow: nativeLeadOwnerRow || (leadRoute && leadRoute.routedOwnerRows) || null,
    nativeLaunchGenerationFence,
    nativeConfigReceipt, queueReceipt,
    restoreLaunchFence: () => (!restoreSeedData || (getSession(id) || null) === restoreOwnerAtPrepareStart)
      && (!transitionFence || transitionFence()),
    subagentPick,
    subagentPlan,
    restoreSeedPrepared,
    args: runtime?.ready ? runtime.args : args,
    codexApprovalProxyOwnsApprovals: runtime?.ready === true && runtime.mode === 'canary',
    appliedSubagentPick, spawnBundle,
  };
  let providerState;
  try {
    providerState = S.createProviderSession(providerStateInput);
  } catch (error) {
    await require('../../subagent-pick-table').forget(id, subagentOwnerContext);
    _cleanupPreparedLeadOwner(id, leadRoute?.ownership || leadRoute?.preparedPlan?.ownership || nativeLeadTokenOwnership, nativeLeadLifetimeCapture);
    if (runtime) await runtime.close();
    throw error;
  }
  if (!providerState) {
    await require('../../subagent-pick-table').forget(id, subagentOwnerContext);
    _cleanupPreparedLeadOwner(id, leadRoute?.ownership || leadRoute?.preparedPlan?.ownership || nativeLeadTokenOwnership, nativeLeadLifetimeCapture);
    if (runtime) void runtime.close();
    return { handled: false, providerState: null };
  }
  providerState.session._codexApprovalProxyExitDisposable = bindCodexApprovalProxyToPty(
    runtime,
    providerState.ptyProcess,
  );
  return { handled: false, providerState };
}


// The cwd-conflict toast exists for two LIVE agents editing one checkout; closed, closing,
// exited and deferred/parked placeholders are not editing anything.
function isLiveForCwdConflict(s) {
  return !s._userCloseAccepted && !s._closing && !s._intentionalKill && !s._exited
    && !s._restoreDeferred && s._lifecycleState !== 'deferred' && s._lifecycleState !== 'exited';
}
exports.readCodexConfigReceipt = readCodexConfigReceipt;
exports._applyLeadRouteToSpawn = _applyLeadRouteToSpawn;
exports.applyModelExecutionRecipeToSpawnEnv = applyModelExecutionRecipeToSpawnEnv;
exports.modelExecutionRecipeForSpawn = modelExecutionRecipeForSpawn;
exports.explicitClaudeSessionId = explicitClaudeSessionId;
exports.injectedOpencodeSessionId = injectedOpencodeSessionId;
exports.launchProviderThreadId = launchProviderThreadId;
exports._applySubagentPickToSpawn = _applySubagentPickToSpawn;
exports._writeRoleFileIfAbsent = _writeRoleFileIfAbsent;
exports._cleanupPreparedLeadOwner = _cleanupPreparedLeadOwner;
exports.configure = configure;
// The exported seam is the timing wrapper around the chain above, so the
// `[resume-prep]` line is emitted once per RESTORE create on every exit — success, refusal or throw.
exports.prepareProviderSession = withResumePrepTiming(prepareProviderSession);
exports.isLiveForCwdConflict = isLiveForCwdConflict;
