'use strict';

// The ONE owner-row deferral condition, shared with the ROUTED carrier
// (provider-process/parts/01-read-codex.js) so the two can never drift: only a genuinely NEW session
// lacks its `ctm_sessions` row at preparation time.
const { defersOwnerRowsToSessionCreate } = require('./lead-route-owner-rows');

async function prepareSubagentLaunch(input, _getDeps) {
  const { msg, id, cmd, queueReceipt, createAgentType, leadRoute, subagentOwnerContext, getDataDir, resolvedProviderThreadId, transitionSignal, signal, args, cwd, env, releaseLeadRouteLifetime, revokeLeadRouteForSession, _prepareLeadWorkerProxy, _writeRoleFileIfAbsent, recordSessionDiagnostic, modelProcessGeneration, ptyStartupAttempt, dbModule } = input;
  // A Claude/Codex LEAD
  // launch reads the Memda delegate pick and applies a native/inherit pick to THIS spawn's env/argv
  // only. The OpenCode
  // lead uses that same gate: its pick is projected into OPENCODE_CONFIG_CONTENT instead of subagent env
  // vars (see subagent-pick.opencodeLaunchProjection). The RESOLVER comes through the deps getter
  // (never a require fallback): when it is absent (every existing test harness) nothing happens -- no
  // Memda read, zero change, and unit tests stay off the live Memda. The PURE planner is
  // required lazily inside that guard.
  let subagentPick = null;
  let subagentPlan = null;
  let appliedSubagentPick = null;
  let nativeLeadTokenOwnership = null;
  // The private lifetime capture travels EXPLICITLY alongside the ownership through the
  // private preparation/runtime objects. It is never spread into a session DTO, an ownership copy or a
  // recipe, and the mutable `session._leadRouteTokenOwnership` is NOT how a later exit path finds it.
  let nativeLeadLifetimeCapture = null;
  // A BRAND-NEW session has no `ctm_sessions` row until the create transaction below runs (AFTER the
  // spawn), so the native owner row cannot be written at preparation time -- its FK would fail. The
  // launcher hands back the exact payload (non-enumerable) and it rides the create transaction as
  // `leadTokenRow` instead. A restore/relaunch keeps the old write-before-injection path exactly.
  let nativeLeadOwnerRow = null;
  // The native attempt's own current-generation fence, captured at preparation time and carried
  // through the private runtime state so the PRE-SPAWN rechecks (after every late transform) can still
  // refuse an attempt that went stale while the launch plan ran.
  let nativeLaunchGenerationFence = null;
  if (msg.agentRole !== 'worker'
      && (createAgentType === 'claude' || createAgentType === 'codex' || createAgentType === 'opencode')) {
    const resolvePick = _getDeps().resolveSubagentPick;
    if (typeof resolvePick === 'function') {
      try {
        subagentPick = await resolvePick({ ctmSessionId: id, agent: createAgentType, leadRoute,
          processGeneration: subagentOwnerContext.processGeneration, harness: subagentOwnerContext.harness,
          providerThreadId: subagentOwnerContext.providerThreadId, clock: msg._leadChainClock });
      } catch (error) {
        /* HANDLE: ordinary leads retain their failed-read behavior. */
        subagentPick = { kind: 'none', reason: 'read_failed', detail: String(error && error.message || error).slice(0, 200) };
      }
      // Enables a routed pick for Claude or Codex alike. Both project through the same PURE
      // planner: a routed Codex pick yields the `-c` role args naming the worker alias, which the
      // proxy's per-request swap re-targets to the pick -- a Codex child always keeps the
      // parent's provider, so the routed lead's own `ctm-lead` route carries it. Only a NATIVE
      // Claude lead needs a lead token on the built-in `anthropic-oauth` alias so its subagent's
      // worker-alias request can reach the proxy; every other case leaves `leadProxy` null.
      if (subagentPick && subagentPick.kind === 'routed') {
        const { planSubagentLaunch } = require('./subagent-pick');
        subagentPlan = planSubagentLaunch(subagentPick, { agent: createAgentType, leadRoute, dataDir: getDataDir() });
        if (subagentPlan && subagentPlan.leadProxy) {
          const prepareWorkerProxy = _getDeps().prepareLeadWorkerProxy || _prepareLeadWorkerProxy;
          // The coordinator's PURE current-generation accessor, bound to THIS
          // attempt's prepared plan generation. Absent (every existing test harness) means no fence,
          // never a synthetic one — so an un-fenced call keeps its current no-I/O semantics.
          const isLaunchGenerationCurrent = typeof _getDeps().isLaunchGenerationCurrent === 'function'
            ? _getDeps().isLaunchGenerationCurrent : null;
          let lr = null;
          try {
            const proxyTarget = { sessionId: id,
              plannedGeneration: subagentOwnerContext.processGeneration,
              processGeneration: subagentOwnerContext.processGeneration,
              providerThreadId: resolvedProviderThreadId,
              signal: transitionSignal || signal || null,
              // The same condition under which `createSessionWithStartupTaskWithRetry` runs below: only
              // a genuinely NEW session lacks its `ctm_sessions` row at preparation time.
              deferOwnerRowToSessionCreate: defersOwnerRowsToSessionCreate(msg),
              // A freshly spawned proxy child has an EMPTY route table, and the supervisor only
              // pushes routes on spawn via `_replayLeadTokens`, which returns early while no lead tokens
              // exist. This brand-new native session's routed pick is exactly that first user, so its
              // `validateLeadWorkerTarget` saw no target deployment and refused the Agent child with
              // `deployment_revision_mismatch`. The launcher pushes THIS alias's routes before use.
              pickRouteAlias: subagentPick.alias, clock: msg._leadChainClock,
              args,
              cwd,
              env,
            };
            if (isLaunchGenerationCurrent) {
              proxyTarget.isCurrentGeneration = () => isLaunchGenerationCurrent(id, subagentOwnerContext.processGeneration) === true;
            }
            lr = await prepareWorkerProxy(proxyTarget);
            // The fence that must still hold at the REAL spawn is not only the launcher's own
            // post-prepare check — it is the native generation fence AND the transition/signal fences this
            // attempt was admitted under. It is captured here, while the prepared plan generation is known,
            // and carried through the private runtime state to the pre-spawn rechecks.
            if (isLaunchGenerationCurrent) {
              nativeLaunchGenerationFence = () => isLaunchGenerationCurrent(id, subagentOwnerContext.processGeneration) === true;
            }
          } catch (error) {
            /* HANDLE: a throwing registration is a failed proxy -> zero injection, never a blocked launch. */
            lr = { ok: false, reason: 'token_failed', detail: String((error && error.message) || error).slice(0, 200) };
          }
          if (!lr || !lr.ok) {
            if (typeof recordSessionDiagnostic === 'function') {
              recordSessionDiagnostic(id, 'subagent-pick-proxy-unavailable', { reason: (lr && lr.reason) || 'token_failed', detail: (lr && lr.detail) || '' });
            }
            subagentPlan = null;
          } else {
            nativeLeadTokenOwnership = lr.ownership || null;
            nativeLeadLifetimeCapture = lr.lifetimeCapture || null;
            // Non-enumerable on the result, so a spread/JSON copy above never carries the token.
            nativeLeadOwnerRow = lr.ownerRow || null;
            subagentPlan.env = { ...subagentPlan.env, ...lr.env };
          }
        }
      }
      // An unservable Codex pick is
      // planned too -- the plan carries the deny prefix (roleFile null) and the fact is recorded on the pick.
      let codexVersion = '';
      if (subagentPick && (subagentPick.kind === 'native' || subagentPick.kind === 'inherit'
          || subagentPick.kind === 'unservable')) {
        const { planSubagentLaunch } = require('./subagent-pick');
        codexVersion = await denialVersion({ subagentPick, cmd, signal, id, recordSessionDiagnostic }, _getDeps);
        // An OpenCode pick is projected into inline runtime config, so the planner needs the
        // launch env's CURRENT OPENCODE_CONFIG_CONTENT to merge over rather than replace. Nothing else
        // reads it -- a claude/codex plan ignores the option entirely.
        subagentPlan = planSubagentLaunch(subagentPick, { agent: createAgentType, leadRoute, dataDir: getDataDir(), codexVersion,
          existingConfigContent: env && env.OPENCODE_CONFIG_CONTENT });
        if (subagentPlan && subagentPlan.nativeSubagents) {
          subagentPick = { ...subagentPick, nativeSubagents: subagentPlan.nativeSubagents };
        }
      }
      if (typeof recordSessionDiagnostic === 'function') {
        if (subagentPick && subagentPick.kind === 'none' && subagentPick.reason === 'read_failed') {
          recordSessionDiagnostic(id, 'subagent-pick-read-failed', { detail: subagentPick.detail });
        } else if (subagentPick && subagentPick.kind === 'unservable') {
          recordSessionDiagnostic(id, 'subagent-pick-unservable', {
            reason: subagentPick.reason,
            nativeSubagents: subagentPlan ? subagentPlan.nativeSubagents : '',
            codexVersion,
          });
        }
      }
      if (subagentPlan && subagentPlan.roleFile) {
        try {
          await _writeRoleFileIfAbsent(subagentPlan.roleFile);
        } catch (error) {
          // A failed role-file write must not block the launch -- fall back to no injection.
          if (typeof recordSessionDiagnostic === 'function') {
            recordSessionDiagnostic(id, 'subagent-pick-role-file-failed', { message: String(error && error.message || error).slice(0, 200) });
          }
          // An unconsumed native attempt releases BOTH obligations through its own record (exact
          // token/row revoke + private files). Firing the legacy sync revoke here as well would make the
          // row delete report "nothing removed", and the (correct) failed-revoke rule would then retain
          // the files of an attempt that was never consumed.
          if (nativeLeadLifetimeCapture) {
            void releaseLeadRouteLifetime(nativeLeadLifetimeCapture, { preserveFiles: false }).catch(() => undefined);
            nativeLeadLifetimeCapture = null;
            nativeLeadTokenOwnership = null;
          } else if (nativeLeadTokenOwnership) {
            revokeLeadRouteForSession(id, nativeLeadTokenOwnership);
            nativeLeadTokenOwnership = null;
          }
          subagentPlan = null;
          // The pick is dropped before the spawn: the deferred owner row must never ride the create
          // transaction (the lifetime release above already revoked the exact grant).
          nativeLeadOwnerRow = null;
        }
      }
      appliedSubagentPick = subagentPick;
      if (subagentPick && ['native', 'inherit', 'routed'].includes(subagentPick.kind) && !subagentPlan) {
        appliedSubagentPick = { kind: 'none', reason: 'launch_apply_failed' };
        recordSessionDiagnostic?.(id, 'subagent-pick-launch-not-applied', { reason: 'preparation_failed' });
      }
      if (appliedSubagentPick === subagentPick && subagentPlan) {
        // Say it when the spawn's applied pick came from CTM's local mirror rather than a
        // live Memda read, so the stale-by-definition source is traceable beside launch truth.
        if (subagentPick.origin === 'mirror') {
          recordSessionDiagnostic?.(id, 'subagent-pick-mirror-used', {
            scope_key: subagentPick.source === 'session' ? 'session:' + id : 'default:' + createAgentType,
            mirrored_at: subagentPick.mirroredAt || '',
          });
        }
        recordSessionDiagnostic?.(id, 'subagent-pick-launch', {
          agent: createAgentType, kind: subagentPick.kind, model: subagentPick.model, source: subagentPick.source,
          origin: subagentPick.origin || '', ...(subagentPick.routeId ? { route_id: subagentPick.routeId } : {}),
        });
      }
      // Publish the actual launch class before spawn, so the first request can use its routed
      // entry. Failed preparation is recorded as an explicit no-pick state. Cleanup on later spawn
      // failure remains generation-conditional. REPORT: bookkeeping never blocks a launch.
      try {
        await require('./subagent-pick-table').noteLaunch(id, appliedSubagentPick, subagentOwnerContext);
      } catch (error) {
        process.stderr.write(`[subagent-pick] noteLaunch failed session=${id}: ${String((error && error.message) || error).slice(0, 200)}\n`);
      }
    }
  }

  return { subagentPick, subagentPlan, appliedSubagentPick, nativeLeadTokenOwnership, nativeLeadLifetimeCapture, nativeLeadOwnerRow, nativeLaunchGenerationFence, queueReceipt };
}

async function denialVersion({ subagentPick, cmd, signal, id, recordSessionDiagnostic }, getDeps) {
  if (!require('./subagent-pick').nativeSubagentsDenied(subagentPick)) return '';
  try {
    const probe = getDeps().probeCodexVersion || ((binary, sig) =>
      require('../codex-cli-version-cache').codexCliVersionCached(binary, { signal: sig }));
    return String(await probe(cmd, signal) || '');
  } catch (error) {
    // Ordinary unservable picks preserve their existing unknown-version baseline.
    recordSessionDiagnostic?.(id, 'subagent-pick-version-probe-failed', {
      detail: String((error && error.message) || error).slice(0, 200) });
    return '';
  }
}

function initialAgentIdentity({ agent, claudeResumeId, injectedSessionId, injectedOpencodeId }) {
  return agent === 'codex'
    ? ''
    : (claudeResumeId || injectedSessionId || injectedOpencodeId || '');
}

module.exports = { prepareSubagentLaunch, initialAgentIdentity };
