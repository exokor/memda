'use strict';
const S = require('../state');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
// The brokered child-process seam. `processLaunch.execFile` is the async,
// main-thread-safe form (lib/process-launch.js) -- a raw `execFile` call here would be a new unledgered
// process-launch site in bin/main-thread-lint.js, and a sync one is refused outright.
const processLaunch = require('../../../process-launch');
// The ext: lead resolver the create
// path uses in place of resolveParentCtmSessionId, with the latter injected as its base resolver
// (external-lead.js never requires this module back, so there is no cycle).
const { resolveDelegateLead } = require('../../external-lead');
// The status payload's
// `completeness` field rides only while the related-sites flag is on, so '0' restores today's
// payload byte for byte. Read through the ONE flag module, never a raw env read.
const { relatedSitesEnabled } = require('../../../lane-review/final-review-flag');
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;



// Read at most WORKER_REPORT_TEXT_CAP_BYTES of a report/last-message file, decode as UTF-8
// and drop a trailing U+FFFD left by a split multi-byte sequence -- byte-for-byte the semantics
// lib/api/sessions.js:931 applies to an ?include_report=1 read. A throw (ENOENT/EACCES/EISDIR)
// is the caller's to classify: getWorkerStatus turns it into report_read_error, never a failure.
function _readBoundedReportText(filePath) {
  const bytes = fs.readFileSync(filePath);
  return bytes.subarray(0, S.WORKER_REPORT_TEXT_CAP_BYTES).toString('utf8').replace(/\uFFFD$/, '');
}

function _assertValidSessionId(id) {
  if (!SESSION_ID_RE.test(String(id || ''))) {
    throw new S.DelegateError('session_invalid', 400, 'ctm_session_id is not a valid session id');
  }
}

function configure(deps) {
  S._deps = deps;
  S.setLeadRouteReadiness(S._readiness);
}

function _requireDeps() {
  if (!S._deps) throw new Error('delegate-worker: configure(deps) was never called');
  return S._deps;
}

function _readWorkerRuntime(workerRow) {
  if (!workerRow || typeof workerRow.runtime_json !== 'string' || !workerRow.runtime_json) return null;
  try {
    const runtime = JSON.parse(workerRow.runtime_json);
    return runtime && typeof runtime === 'object' && !Array.isArray(runtime) ? runtime : null;
  } catch {
    return null; // expected: malformed legacy/runtime data is unknown, never a status-read failure
  }
}

function _readWorkerLaunchRecipe(workerRow) {
  if (!workerRow || typeof workerRow.launch_json !== 'string' || !workerRow.launch_json) return {};
  try {
    const recipe = JSON.parse(workerRow.launch_json);
    return recipe && typeof recipe === 'object' && !Array.isArray(recipe) ? recipe : {};
  } catch {
    return {};
  }
}

// The newest
// attention fact for the status/Wait answer is read through the ONE flattener the writer's module
// exports (`newestAttentionFact`) -- lib/session-create/worker-attention.js is the only writer of
// `runtime_json.attention`, and "the wake is one line; the truth is in status" holds because this
// payload names the same fact. PURE: an unreadable value reads as `null`, never a read failure.
const { newestAttentionFact } = require('../../worker-attention');

function _normalizeWorkerRequest(opts = {}) {
  try { return S.normalizeWorkerRequest(opts); }
  catch (error) { throw new S.DelegateError(error.code || 'worker_profile_invalid', 400, error.message); }
}

// Write the
// per-worker Codex catalog beside the report and return its path (null on every non-catalog lane).
// The helper owns the harness + translate decision so create and resume cannot drift, and a
// failure is fatal: an unwritten catalog would leave Codex on its
// unknown-slug fallback with no apply_patch. `deployment` rides the resolved route so the
// catalog's window comes from the deployment profile; an unknown context keeps its own
// `model_context_unknown` (409) -- the same fail-closed verdict the lead path throws -- never a
// catalog written on a guessed window.
async function _writeWorkerCatalog({ harness, resolved, reportPath }) {
  try {
    return await S.writeRoutedCodexCatalogIfNeeded({ harness, resolved, reportPath });
  } catch (err) {
    if (err && err.code === 'model_context_unknown') {
      throw new S.DelegateError('model_context_unknown', 409, `could not resolve codex worker model catalog: ${err.message}`);
    }
    throw new S.DelegateError('session_setup_failed', 500, `could not write codex worker model catalog: ${err.message}`);
  }
}

async function _validateBriefInput(validate, value) {
  try { return await validate(value); }
  catch (error) { throw new S.DelegateError(error.code || 'brief_missing', 400, error.message); }
}

async function _validateBriefRealpath(briefPath, cwd) {
  try { return await S.validateBriefRealpathInsideCwd(briefPath, cwd); }
  catch (error) { throw new S.DelegateError(error.code || 'brief_missing', 400, error.message); }
}

// The pre-check moved to lib/codex-sandbox-home.js and now judges the EFFECTIVE CODEX_HOME
// (the value the Codex child inherits), not the real ~/.codex -- the old real-home check said
// "allowed" on a dev instance and launched workers whose every command then failed.

// The readiness helpers (resolveRoute/waitForProxyHealth/pushRoutesIfNeeded/probeUpstream)
// now live in proxy-route-readiness.js and are aliased to _resolveRoute / _waitForProxyHealth /
// _pushRoutesIfNeeded / _probeUpstream above, so every call site and _internals export is unchanged.

// The report path is a pure function of the ctm_session_id -- never persisted (no
// worker_report_path column), always recomputed the same way on write and on read.
//
// Security fix (path traversal, see SESSION_ID_RE above): a second, independent check --
// the id shape check at each call site is the primary guard, but this resolves the final
// path and asserts it is still inside <dataDir>/worker-reports/ (defence in depth; both
// checks stay, neither replaces the other).
function _reportPathForSession(deps, ctmSessionId) {
  const reportsDir = path.resolve(deps.getDataDir(), 'worker-reports');
  const resolved = path.resolve(reportsDir, `${ctmSessionId}.md`);
  if (resolved !== reportsDir && !resolved.startsWith(reportsDir + path.sep)) {
    throw new S.DelegateError('session_invalid', 400, 'ctm_session_id resolves outside the worker-reports directory');
  }
  return resolved;
}

// the Codex launch argv's `--output-last-message <reportsDir>/<id>.last.md` (resolve-launch-
// params.js) is the fallback getWorkerStatus reads when the report itself never lands --
// same traversal guard as _reportPathForSession above, same reportsDir, neither check
// replaces the other.
function _lastMessagePathForSession(deps, ctmSessionId) {
  const reportsDir = path.resolve(deps.getDataDir(), 'worker-reports');
  const resolved = path.resolve(reportsDir, `${ctmSessionId}.last.md`);
  if (resolved !== reportsDir && !resolved.startsWith(reportsDir + path.sep)) {
    throw new S.DelegateError('session_invalid', 400, 'ctm_session_id resolves outside the worker-reports directory');
  }
  return resolved;
}

// canonicalises whatever the caller sent as `parentAgentSessionId` (the MCP resolver's
// CODEX_THREAD_ID/CTM_SESSION_ID env-order pick -- an INPUT only, never the stored value)
// into a CTM session id, in this exact precedence:
//   1. parentInput IS already a live CTM session id -> it (`parent_resolution: 'live'`).
//   2. parentInput is a Codex thread id (or provider_resume_id) whose agent_sessions row
//      is owned by some ctm_session_id P -> P (`parent_resolution: 'owner'`).
//   3. otherwise -> '' (`parent_resolution: 'unresolved'`).
// classifyCodexThreadOwner's own query already matches BOTH agent_session_id = parentInput
// and provider_resume_id = parentInput in one statement (lib/codex-thread-ownership.js),
// so no second lookup is needed for the "thread id via provider_resume_id" case.
function resolveParentCtmSessionId(deps, parentInput) {
  const input = String(parentInput || '').trim();
  if (!input) return { parent_ctm_session_id: '', parent_resolution: 'unresolved' };
  if (typeof deps.getSession === 'function' && deps.getSession(input)) {
    return { parent_ctm_session_id: input, parent_resolution: 'live' };
  }
  try {
    const coreDb = deps.dbModule.getDomainDb('core');
    const classification = S.classifyCodexThreadOwner(coreDb, { agentSessionId: input });
    // self_linked (a thread linked to its own tab id with no live tab) is a reclaimable
    // stale link, not an owner: only a requester/other owner is a real parent.
    if ((classification.state === 'owned_by_requester' || classification.state === 'owned_by_other')
      && classification.ownerCtmSessionId) {
      return { parent_ctm_session_id: classification.ownerCtmSessionId, parent_resolution: 'owner' };
    }
  } catch {
    // expected: an unreadable core db must never block a worker create -- fall through to
    // unresolved below, the same fail-open rationale classifyCodexThreadOwner's other
    // callers already use for a thrown owner-lookup query.
  }
  return { parent_ctm_session_id: '', parent_resolution: 'unresolved' };
}

/**
 * @param {object} opts { briefPath, cwd, route, model, agent, parentAgentSessionId,
 *   allowedTools, maxTurns, title,
 *   mcpServers: string[] - opt-in named MCP servers (resolved from the parent's
 *                               effective config); unknown name -> DelegateError
 *                               mcp_server_unknown (400), before any token is minted.
 *   inheritUserSettings: bool - true -> `--setting-sources user,project,local`
 *                               default `project,local` (no MCP-adjacent user settings).
 *   effort: string - plumbing: one of low|medium|high|xhigh, else
 *                               DelegateError effort_invalid (400).
 *   task: object - task card { class, size, risk, files?, summary? }. An
 *                               absent/null card defaults class from workerProfile
 *                               (review -> explore, else implement) with null size/risk,
 *                               no files and an empty summary; a malformed one refuses with
 *                               DelegateError task_invalid (400) before any token or row.
 *   routeReason: string - the lead's reason for an explicit route/model override
 *                               (<= 200 chars); stored as launch_json.routeDecision.reason.
 *   routeSource: 'explicit' - the override marker from Memda; 'explicit' records
 *                               launch_json.routeDecision.source='override', anything else
 *                               records 'champion'.
 *   championRoute: string - the
 *   championModel: string       champion pair Memda folded for this call; recorded on
 *                               launch_json.routeDecision.champion when either half is non-empty.
 *   routeBasis: object|null - {basis, basis_ref} for an override the gate verified
 *                               (owner_words|ruling|champion_unservable); recorded verbatim. }
 * @returns {Promise<{ctm_session_id, agent_session_id, report_path, route, model, agent,
 *   identity, parent_ctm_session_id, parent_resolution, task}>}
 */
// Two edits to
// createWorkerSession live here rather than inside it, because that function is frozen by the
// function-size ratchet (comments and code count alike):
//
//   * `_cleanupPeriodDaysFor` — the transcript-retention window its `--settings` needs, extracted
//     verbatim so the extraction pays for the line below;
//   * `launch_json.browser` — the ONE durable record of "this worker's lead asked for the owner's
//     Chrome". The resume path reads it back (lib/session-create/worker-continuation.js#_resume) and
//     re-mounts the SAME token path instead of re-deriving the grant that already keys on this worker
//     session id. Absent — every non-browser worker — the key is not written at all, so an old row
//     reads exactly as it did.
function _cleanupPeriodDaysFor(agent) {
  return agent === 'claude'
    ? require('../../../transcript-retention-check').effectiveCleanupPeriodDays()
    : undefined;
}

// The champion Memda reported for
// this call, or null when it reported none (an older Memda, or a call that never folded the ladder).
// `{route, model}` are always both present on the wire, each '' when that half does not exist — a
// native champion has no route, which is why EITHER half is enough to record one. PURE.
function _championFromOpts(opts = {}) {
  const route = typeof opts.championRoute === 'string' ? opts.championRoute : '';
  const model = typeof opts.championModel === 'string' ? opts.championModel : '';
  return route || model ? { route, model } : null;
}

// The `launch_json.routeDecision` record. It lives here rather than inside
// createWorkerSession for the same reason `_cleanupPeriodDaysFor` does — that function is at its
// size ceiling — and it is the ONE place the record is shaped. `champion` rides every launch Memda
// reported one for (override AND champion, so a caller can render the difference); `basis`/`basis_ref`
// ride ONLY an override the gate verified, and the owner's own words are never copied.
function _routeDecisionFor(opts = {}) {
  const champion = _championFromOpts(opts);
  const basis = opts.routeBasis && opts.routeBasis.basis ? opts.routeBasis : null;
  return {
    source: opts.routeSource === 'explicit' ? 'override' : 'champion',
    reason: typeof opts.routeReason === 'string' ? opts.routeReason.slice(0, 200) : '',
    ...(champion ? { champion } : {}),
    ...(basis ? { basis: basis.basis, basis_ref: basis.basis_ref === undefined ? null : basis.basis_ref } : {}),
  };
}

// The caller-authority opts.
// It lives outside createWorkerSession (which is at its size ceiling) purely so the ext: fields can
// ride in without growing that function. Every ext: field is undefined on the CTM-started path, so
// checkCallerAuthority behaves there exactly as before.
function _callerAuthorityOpts(opts, cwd) {
  return {
    parentAgentSessionId: opts.parentAgentSessionId || '',
    cwd,
    checkCwd: true,
    callerLead: opts.callerLead,
    remoteIsLoopback: opts.remoteIsLoopback,
    requireEvidence: opts.requireEvidence,
    externalLeadState: opts.externalLeadState,
  };
}

// The review worker's read-only-shell
// decision, resolved HERE and nowhere else. Both halves are async -- the capability probe
// (probeReviewShellCapability) and the git read below -- and the baselined builder may not
// take a sync spawn (bin/main-thread-lint.js), so resolveWorkerLaunchParams receives only the
// decision. Only the Claude harness has the native sandbox (codex and dsh review workers are
// unchanged), so every other launch returns null and the builder's argv AND env stay byte-identical
// to the earlier golden. `result` is the delegate result's `review_shell` field;
// `reviewShell` is what the launch and the brief take.
async function _reviewShellFor({ agent, workerProfile, cwd, reportPath }) {
  if (agent !== 'claude' || workerProfile !== 'review') return null;
  const probe = await require('../../worker-launch-sandbox').probeReviewShellCapability();
  // Fail closed on a non-git cwd: validateWorkerCwd accepts one, but a granted shell needs the git
  // common dir as its third denyWrite root (reviewWorkerSandbox throws without it), so an unavailable
  // dir degrades to NO shell with its own reason instead of failing the whole review delegate.
  const gitCommonDir = probe.available ? await _gitCommonDir(cwd) : null;
  // Fail closed on a worker with no private tmp root too. The block's ONE writable
  // root IS that tmp root, and reviewWorkerSandbox THROWS on a null -- so without this check the brief
  // would promise a shell and the delegate would then die on a TypeError half a second later. `null`
  // is what `workerScratchRoot` returns for the CTM_WORKER_PRIVATE_TMPDIR=0 kill switch (worker-tmp-
  // root), read through the SAME helper the launch builds its rule from, so the two cannot
  // disagree. Both reasons ride the one decision, so the brief sentence and `review_shell` match.
  const tmpRoot = probe.available ? require('../../../create/resolve-launch-params').workerScratchRoot(reportPath) : null;
  const granted = !!probe.available && gitCommonDir !== null && tmpRoot !== null;
  const reason = !probe.available ? probe.reason
    : gitCommonDir === null ? 'git_common_dir_unavailable'
      : tmpRoot === null ? 'worker_tmpdir_disabled'
        : probe.reason;
  return {
    reviewShell: {
      granted,
      reason,
      // A prefix is only ever carried by a GRANT (the env builder also gates on `granted`, so a
      // denied probe can never smuggle a PATH entry into the launch).
      pathPrefix: granted && probe.hostFix === 'installed' ? path.dirname(probe.bwrapPath) : undefined,
    },
    gitCommonDir,
    result: { granted, reason, host_fix: probe.hostFix ?? null, fixit: probe.fixit ?? null },
  };
}

// `<git-common-dir>`, absolute, or null when git cannot be asked (not a repository, no git). The one
// caller is reviewShellSandbox's third denyWrite root, and a null there would make the sandbox builder
// throw -- so the caller degrades to NO shell (`git_common_dir_unavailable`) rather than running a
// reviewer with a hole in its confinement or failing the delegate. Async only, via the brokered seam:
// the server main thread never blocks on a child process.
async function _gitCommonDir(cwd) {
  return await new Promise((resolve) => {
    processLaunch.execFile('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd, encoding: 'utf8', timeout: 5000 }, (error, stdout) => {
      // HANDLE: no git / not a repository -> null, and the caller's sandbox builder refuses.
      const dir = error ? '' : String(stdout || '').trim();
      resolve(dir ? path.resolve(cwd, dir) : null);
    });
  });
}

// `titleIntent:'program'` below names the worker's session as a PROGRAM name (rank 40,
// `user_renamed` 0), never the owner's own tier-1 rename.
async function createWorkerSession(opts = {}) {
  const deps = _requireDeps();
  if (!S.boolFlag('CTM_DELEGATED_WORKERS', true)) {
    throw new S.DelegateError('feature_off', 400, 'CTM_DELEGATED_WORKERS is off');
  }
  const cwd = String(opts.cwd || '').trim();
  await _validateBriefInput(S.validateWorkerCwd, cwd);
  await _validateBriefInput(S.validateBriefPath, opts.briefPath);

  // The caller
  // authority check runs FIRST -- before brief rendering, route lookup, admission, proxy
  // startup, token mint or any DB row. An unresolved caller -> 403 caller_unresolved
  // (reason + next_step); a worker caller -> 403; a cwd outside the lead's -> 400; a
  // read-only lead -> 403.
  let callerAuthority;
  try {
    callerAuthority = await S.checkCallerAuthority(deps, _callerAuthorityOpts(opts, cwd), { resolveParent: (d, input) => resolveDelegateLead(d, input, resolveParentCtmSessionId) });
  } catch (error) {
    throw new S.DelegateError(error.code, error.statusCode || 400, error.message, error.cwd ? { cwd: error.cwd, lead_cwd: error.lead_cwd, lead_scope: error.lead_scope } : error.lead_posture ? { lead_posture: error.lead_posture } : (error.reason || error.next_step) ? { reason: error.reason, next_step: error.next_step, ...(error.failed ? { failed: error.failed } : {}) } : null);
  }

  const { agent, harness, workerProfile } = _normalizeWorkerRequest(opts);
  // The worker TABLE names a dsh worker's harness `'dsh-acp'`, but every
  // proxy-facing decision below (route servability/execution profile, worker-capability records, the
  // minted token's binding) is keyed by the WIRE FACE the child speaks. A dsh child speaks
  // `/v1/messages`, exactly a routed Claude lead's face, so the proxy side is `'claude-code'`;
  // an `'dsh-acp'` capability/binding could never match it (lib/acp/dsh-route-patch.js DSH_HARNESS is
  // the same literal for the same reason). The worker table and the launch recipe keep `'dsh-acp'`.
  const proxyHarness = agent === 'dsh' ? 'claude-code' : harness;
  if (opts.effort !== undefined && !S.EFFORT_VALUES.has(opts.effort)) {
    throw new S.DelegateError('effort_invalid', 400, `effort must be one of low|medium|high|xhigh, got "${opts.effort}"`);
  }

  // The card is re-checked after workerProfile resolves and
  // before any brief render, route lookup, token or row -- a malformed card refuses having created nothing.
  const taskCard = S.checkTaskCard(opts.task, { workerProfile });

  if (agent === 'codex') {
    const sandboxHome = S.assessCodexSandboxHome({ homedir: deps.homedir });
    if (!sandboxHome.usable) {
      throw new S.DelegateError('codex_home_symlinked', 400, sandboxHome.message, {
        reason: sandboxHome.reason, codex_home: sandboxHome.codexHome,
        user_codex_dir: sandboxHome.userCodexDir, relocated: sandboxHome.relocated,
      });
    }
  }

  // Resolve one canonical worker/report identity and validate/render the original brief
  // before route lookup, proxy startup, admission, token minting, or session creation.
  const id = crypto.randomUUID();
  // The ID exists before minting the generation token and is committed with the
  // accepted worker row. It identifies this spawn operation, not a provider turn.
  const delegationInvocationId = crypto.randomUUID();
  const reportPath = _reportPathForSession(deps, id);
  const renderedBriefPath = S.renderedBriefPathForSession(reportPath, id, (message) => new S.DelegateError('session_invalid', 400, message));
  const { realBrief } = await _validateBriefRealpath(opts.briefPath, cwd);
  let renderedBrief; let ownedPaths = [];
  try {
    renderedBrief = await S.loadWorkerBrief(realBrief, { reportPath, cwd });
    // review keeps the legacy swallow here (a brief with no `## Files owned` is fine); a
    // non-empty list is refused just below, outside this catch.
    try { ownedPaths = S.parseOwnedPaths(renderedBrief.renderedText, cwd); } catch (e) { if (workerProfile === 'implementation' || e.code !== 'brief_owned_files_missing') throw e; }
  } catch (error) {
    if (error.code === 'brief_report_path_conflict') throw new S.DelegateError('brief_report_path_conflict', 400, error.message);
    if (error.code === 'brief_report_path_invalid') throw new S.DelegateError('brief_report_path_invalid', 400, error.message);
    if (error.code === 'brief_too_large') throw new S.DelegateError('brief_too_large', 413, error.message);
    throw new S.DelegateError(error.code || 'brief_missing', error.status || 400, error.message, error.details);
  }
  // A review worker owns NO files. It is placed
  // AFTER the brief try/catch above -- that catch re-wraps any error's code/status, so a
  // DelegateError raised inside it would be re-created rather than propagated as-is. A review
  // worker's `ownedPaths` is always [] (never a silent scope) and a non-empty parse is a caller
  // error naming the fix.
  if (workerProfile === 'review') {
    if (ownedPaths.length) throw new S.DelegateError('review_brief_owns_files', 400, 'a review worker owns no files; remove "## Files owned" or use worker_profile implementation');
    ownedPaths = [];
  }
  const overlap = S.findScopeOverlap(ownedPaths, cwd, deps.dbModule.listLiveWorkerSessions?.() || []);
  if (overlap) throw new S.DelegateError('worker_scope_overlap', 409, `brief owns file(s) a live worker already owns: ${overlap.paths.join(', ')} (worker ${overlap.ctm_session_id})`, { live_ctm_session_id: overlap.ctm_session_id, paths: overlap.paths, next_step: 'Stop that worker with memda_stop_worker or give this brief disjoint files.' });
  let progressBaseline = null;

  // Resolve/validate MCP server names BEFORE
  // _resolveRoute / token mint -- an unknown name mints no token, creates no session.
  const { cfg, allowedTools, mcpServerNames, inheritUserSettings, mcpServers, settingSources, queueOrigin, requestModel, chromeMount, browserGrant, probeDoor, probeMount } =
    await require('../../worker-creation-policy').prepareWorkerCreation({ opts: { ...opts, workerId: id }, cwd, agent, deps, callerAuthority,
      warnIgnoredConcurrencyKey: S.workerAdmissionExit.warnIgnoredConcurrencyKey, DelegateError: S.DelegateError });
  const routeStartedAt = Date.now();
  const { alias, model, baseUrl, upstreamApis, workerCapabilities, executionProfile: routeProfile, maxOutputTokensFact, routeConfiguredMaxOutput, deployment } = await S._resolveRoute({ ...(await require('../../subagent-pick').applyMeasuredRulePick({ opts, requestModel, agent, ctmSessionId: callerAuthority && callerAuthority.parent_ctm_session_id, deps })), agent, harness: proxyHarness });
  // A review worker is
  // budgeted like an implementation worker -- the request policy is proxied for BOTH; only the
  // profile name on the budget sentence and the (later) launch argv differ.
  const budgeted = workerProfile === 'implementation' || workerProfile === 'review';
  const proxied = S.workerBudgetSetup.isProxiedRecipe({ requestPolicy: budgeted, route: alias }); let exec; try { exec = S.resolveExecutionProfile({ request: opts, routeProfile, projectConfig: cfg?.data?.worker, harness: proxyHarness, proxied }); } catch (err) { throw new S.DelegateError('execution_profile_invalid', 400, err.message); }
  const maxTurns = S.cliMaxTurns(exec.values, proxied);
  const reviewShellInfo = await _reviewShellFor({ agent, workerProfile, cwd, reportPath });
  renderedBrief = S.renderedBriefWithBudget(renderedBrief, exec.values, { proxied, profile: workerProfile, reviewShell: reviewShellInfo ? reviewShellInfo.reviewShell : null, probeDoor });
  const briefChars = renderedBrief.renderedText.length; // The FINAL brief's size (a count, never the text)
  const requestPolicy = budgeted ? S.policyFromValues(exec.values) : null;
  const selection = S.workerCapabilitySelection.forLaunch({ workerProfile, callerEffort: opts.effort, capabilities: workerCapabilities, modelId: model, harness: proxyHarness });
  if (selection.error) throw new S.DelegateError(selection.error, 400, `route "${alias}" has an unsafe capability record for model "${model}" and harness "${proxyHarness}"`);
  const effectiveEffort = selection.effort, capabilityRevision = selection.revision, executionProfile = { ...exec, ...(proxied ? { lease: { current: 1, ceiling: require('../../../model-proxy/request-budget').LEASE_CEILING } } : {}), maxOutputTokensFact, outputCapSource: require('../../../model-proxy/output-cap').effectiveOutputCap({ capabilityMaxOutput: selection.capability?.max_output_tokens, factMaxOutput: maxOutputTokensFact, routeConfiguredMaxOutput }).source };
  // Admission gates the LAUNCH, right after the route alias is known and before any
  // proxy/token work happens for it -- never a retry, never a queue, never a concurrency cap:
  // only a provider-sourced hold (quota, Retry-After, repeated 429s) refuses. admit() is a
  // pure read, so nothing needs releasing on a later create failure. One entry point (this
  // function) keeps POST /api/sessions/delegate a thin wrapper; the API handler's
  // DelegateError catch already maps code/status generically.
  const admitResult = S.admission.admit(alias);
  if (!admitResult.ok) {
    const leadId = (callerAuthority && callerAuthority.parent_ctm_session_id) || 'unknown';
    console.warn(`[worker-admission] refused create on ${alias}: reason=${admitResult.reason} until=${admitResult.until || 'none'} recent_429s=${admitResult.recent_throttles} lead=${leadId}`);
    throw new S.DelegateError('route_throttled', 503, `route "${alias}" is held: ${admitResult.reason} until ${admitResult.until || 'unknown'}`, {
      reason: admitResult.reason, retry_after_ms: admitResult.retry_after_ms, until: admitResult.until,
      recent_throttles: admitResult.recent_throttles, route: alias,
    });
  }

  let token, launch, env, title, parentCtmSessionId, parentResolution, workerRow, created, renderedBriefWritten = false; // ratchet: merged from two `let`s (1 own-line) so this function stays at its export-view base (391).
  // The per-worker Codex catalog path, written below only for a codex-cli worker
  // whose `responses` face resolves to chat-translate. Null on every other lane.
  let workerModelCatalogPath = null;
  try {
    // server.js only auto-starts the proxy when MEMDA_AUTH_METHOD==='oauth_proxy'
    // or from the setup page -- otherwise a delegate on a fresh boot would 503 forever with no
    // recovery path. start() is sync and idempotent (returns alreadyRunning:true if already up);
    // waitForHealth (inside _checkReadiness below) still does the real readiness wait/timeout.
    if (!deps.oauthProxySupervisor.isRunning()) {
      const started = deps.oauthProxySupervisor.start();
      if (!started || started.ok === false) {
        throw new S.DelegateError('proxy_unready', 503, `could not start oauth-proxy: ${started && started.error}`);
      }
    }

    // Health wait -> route push -> upstream probe, in
    // THAT order -- probing before pushing hit a fresh proxy's still-empty route table and
    // always 503'd upstream_unready "(route_unknown)" even though the route existed. All three
    // steps are charged against the SAME end-to-end readiness budget.
    const budgetAfterHealth = S.READINESS_BUDGET_MS - (Date.now() - routeStartedAt);
    if (budgetAfterHealth <= 0) throw new S.DelegateError('proxy_unready', 503, 'readiness budget exceeded before probing');
    await S._waitForProxyHealth(budgetAfterHealth);

    await S._pushRoutesIfNeeded(alias);
    const budgetAfterPush = S.READINESS_BUDGET_MS - (Date.now() - routeStartedAt);
    await S._probeUpstream({ alias, baseUrl, budgetMs: budgetAfterPush });
    try {
      await fs.promises.mkdir(path.dirname(reportPath), { recursive: true });
      await fs.promises.writeFile(renderedBriefPath, renderedBrief.renderedText, { flag: 'wx', mode: 0o600 });
      renderedBriefWritten = true;
      // Capture after the immutable brief exists but before createSession can start the
      // worker, so our own preflight file cannot be misattributed as worker progress.
      progressBaseline = await S.workerObservability.captureProgressSafely(cwd, { paths: ownedPaths.length ? ownedPaths : null });
    } catch (err) {
      throw new S.DelegateError('session_setup_failed', 500, `could not write rendered worker brief: ${err.message}`);
    }

    // The per-worker Codex catalog -- null for every
    // non-catalog lane, else written beside the report and passed on argv (see _writeWorkerCatalog
    // for the fail-closed mapping and why `deployment` must ride the resolved route).
    workerModelCatalogPath = await _writeWorkerCatalog({ harness, resolved: { alias, model, upstreamApis, workerCapabilities, deployment }, reportPath });

    token = await S.workerBudgetSetup.mintInitialToken(deps.oauthProxySupervisor, {
      sessionId: id, alias, model, harness: proxyHarness, ttlMs: S.DEFAULT_TOKEN_TTL_MS, policy: requestPolicy, capabilityRevision, capabilityBasis: selection.basis,
      delegationInvocationId,
    }, (err) => new S.DelegateError('proxy_unready', 503, `could not mint worker token: ${err.message}`));

    const cleanupPeriodDays = _cleanupPeriodDaysFor(agent);
    try {
      launch = S.resolveWorkerLaunchParams({
        agent, alias, model, token,
        proxyPort: deps.oauthProxyPort(),
        allowedTools, maxTurns,
        mcpServers, settingSources, effort: effectiveEffort ?? undefined,
        cleanupPeriodDays, leadPosture: callerAuthority.leadPosture,
        briefPath: renderedBriefPath, cwd, reportPath, workerProfile, ownedPaths,
        modelCatalogPath: workerModelCatalogPath, chrome: chromeMount, probe: probeMount, resolvedRoute: { alias, model, upstreamApis, workerCapabilities }, reviewShell: reviewShellInfo ? reviewShellInfo.reviewShell : null, gitCommonDir: reviewShellInfo ? reviewShellInfo.gitCommonDir : null,
        // The review profile also emits --permission-prompts none, so its launch needs
        // the same CLI-version probe an owned-path implementation worker uses.
        claudeVersion: agent === 'claude' && ((workerProfile === 'implementation' && ownedPaths.length) || workerProfile === 'review') ? await S.claudeCliVersion() : null,
      });
    } catch (err) {
      await _revokeQuietly(token);
      throw new S.DelegateError(err.code === 'worker_cli_too_old' ? err.code : 'session_setup_failed', err.code === 'worker_cli_too_old' ? 503 : 500, err.message);
    }

    // A worker never inherits `.ctm.json` secrets -- only the sanitized survivors (if
    // any) plus the launch env (which always wins on conflict, so a stray
    // ANTHROPIC_BASE_URL in `.ctm.json` can never override the proxy URL above it).
    const projectEnv = S.projectConfig.sanitizeWorkerEnv(cfg?.data?.env || {});
    env = { ...projectEnv, ...launch.env };

    // Canonicalised by checkCallerAuthority at the TOP of this function --
    // reuse that exact result, so what is stored is what was authorised.
    const parentInput = opts.parentAgentSessionId || '';
    ({ parent_ctm_session_id: parentCtmSessionId, parent_resolution: parentResolution } = callerAuthority);
    title = S.programWorkerTitleFor(opts.title || path.basename(opts.briefPath).replace(/\.[^.]+$/, ''), parentCtmSessionId, deps);

    // The worker's identity now lives in exactly one row, written in
    // the SAME transaction as the ctm_sessions/agent_sessions rows below (never a second,
    // separately-timed INSERT racing the first one's still-uncommitted parent row -- the
    // exact FK-constraint-failure regression hit against agent_sessions).
    workerRow = {
      ctm_session_id: id,
      parent_ctm_session_id: parentCtmSessionId,
      parent_input: parentInput,
      agent,
      route_alias: alias,
      model,
      report_path: reportPath,
      created_at: new Date().toISOString(),
      launch_json: JSON.stringify({
        briefPath: renderedBriefPath,
        originalBriefPath: opts.briefPath,
        renderedBriefPath,
        originalBriefSha256: renderedBrief.originalSha256,
        renderedBriefSha256: renderedBrief.renderedSha256, briefChars,
        cwd, ownedPaths,
        agent,
        harness,
        workerProfile,
        ...(queueOrigin ? { queueOriginRootId: queueOrigin.root_ctm_session_id } : {}),
        parentResolution, leadPosture: callerAuthority.leadPosture, externalLead: callerAuthority.externalLead,
        model,
        route: alias,
        // The normalised card (the outcome row's class) and the route decision:
        // 'override' when the lead named the route/model, 'champion' when the stored pick won.
        task: taskCard,
        routeDecision: _routeDecisionFor(opts),
        allowedTools: agent === 'claude' ? (launch.allowedTools || (Array.isArray(allowedTools) && allowedTools.length ? allowedTools : S.DEFAULT_CLAUDE_ALLOWED_TOOLS)) : [],
        // `browser` — see the module note above _cleanupPeriodDaysFor. `checkpointReviewId` rides the same frozen line (parts/02-retire-worker.js reads it back to settle).
        ...(chromeMount ? { browser: true } : {}), ...(probeDoor ? { probeDoor } : {}), ...(opts.checkpointReviewId ? { checkpointReviewId: String(opts.checkpointReviewId) } : {}), ...(opts.finalReviewId ? { finalReviewId: String(opts.finalReviewId) } : {}), ...(reviewShellInfo ? { reviewShell: { reviewShell: reviewShellInfo.reviewShell, gitCommonDir: reviewShellInfo.gitCommonDir, result: reviewShellInfo.result } } : {}), // `probeDoor` is the door's grant-state fact for this session (`{mounted:false, reason}` today -- see worker-creation-policy.js#_prepareProbeDoor), recorded beside the chrome door's own `browser` flag; it is `undefined` -- and therefore ABSENT from launch_json -- when CTM_PROBE_DOOR=0, which is what makes a flag-off launch's record byte-identical to main. `browser` -- see the module note above _cleanupPeriodDaysFor. `finalReviewId` rides the same frozen line (parts/02-retire-worker.js reads it back to settle the enforced final review). `reviewShell` PINS the read-only-shell grant on the recipe; the warm resume reuses it verbatim (`_pinnedReviewShell`) so the tool block cannot differ between generations, refusing `review_shell_changed` when a live probe now disagrees. Absent -- never `null` -- on a non-review or non-claude launch, which is what the resume's `Object.hasOwn` gate keys on.
        maxTurns,
        noProgressTerminalTurns: exec.values.noProgressTerminalTurns,
        executionProfile,
        mcpServerNames: mcpServerNames || [],
        inheritUserSettings: inheritUserSettings === true,
        ...(requestPolicy ? { requestPolicy } : {}),
        ...(capabilityRevision ? { capabilityRevision } : selection.basis ? { capabilityBasis: selection.basis } : {}),
        ...(cleanupPeriodDays !== undefined ? { cleanupPeriodDays } : {}),
        ...(effectiveEffort !== null && effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
      }),
      runtime_json: JSON.stringify({
        generation: 1,
        delegationInvocations: [{ delegationInvocationId, workerSessionId: id, workerGeneration: 1,
          // The lead's own tool-call id, written in the SAME row write as the launch.
          callerToolUseId: S.validCallerToolUseId(opts.callerToolUseId),
          clientMessageId: null, workerProviderTurnId: null, acceptedAt: new Date().toISOString() }],
        turns: 0,
        exitCode: null,
        lastActivityAt: null,
        contextTokens: null,
        peakContextTokens: null,
        compactions: [],
        finalText: '',
        providerThreadId: '',
        requestBudget: S.workerBudgetSetup.initialSnapshot(1, requestPolicy, capabilityRevision),
        progress: {
          generations: [{ generation: 1, baseline: progressBaseline, current: progressBaseline, advisories: [] }],
        },
        event_receipts: [],
      }),
    };

    try {
      created = await require('../../worker-creation-policy').createSessionWithOrigin({ deps, parentId: callerAuthority.parent_ctm_session_id, origin: queueOrigin }, {
        id,
        cmd: launch.cmd,
        args: launch.args,
        env,
        cwd,
        title, titleIntent: 'program',
        model_id: model,
        createCwd: false,
        _isRestore: false, agentRole: 'worker',
        workerRow,
        // The SAME create path every other worker uses -- deps.createSession is
        // server.js's handleCreatePrepared -> handleCreate, whose structured-session dispatcher
        // (lib/session-create/structured-session.js -> dsh-session.js) owns a non-PTY create. A dsh
        // worker is routed there by its agentType, and its ACP start params (the brief as the first
        // prompt, the routed pick, the MCP set, the report path) ride the launch spec the dsh branch
        // of resolveWorkerLaunchParams built. No other agent ever carries `agentType`/`acp`.
        ...(agent === 'dsh' && launch.acp ? { agentType: 'dsh', routeAlias: launch.acp.routeAlias || null, model: model || null, acp: launch.acp } : {}),
      });
    } catch (err) {
      await _revokeQuietly(token);
      if (String(err.code || '').startsWith('queue_')) throw err;
      throw new S.DelegateError('session_setup_failed', 500, err.message);
    }
    if (!created) {
      await _revokeQuietly(token);
      throw new S.DelegateError('session_setup_failed', 500, 'session create did not complete');
    }
  } catch (err) {
    if (renderedBriefWritten && !created) {
      try { await fs.promises.unlink(renderedBriefPath); } catch { /* expected: create cleanup is best-effort if the file was already removed */ }
    }
    throw err;
  }

  const agentSessionId = agent === 'claude' ? id : '';
  const createResolvedAtMs = Date.now();

  // In-memory markers the exit handler (token revoke) and submit-prompt (token
  // extend) read. Deliberately NOT persisted (tokens never touch disk) --
  // worker_sessions (above) is the durable copy the boot reload restores these from.
  //
  // The exit branches (server.js, response.js) call admission.onWorkerEnd(alias, failure)
  // exactly once per worker, keyed off session._workerAlias set just below.
  const session = deps.getSession(id);
  if (session) {
    session.agentRole = 'worker';
    session._workerToken = token;
    session._workerAlias = alias;
    session._parentAgentSessionId = parentCtmSessionId;
    session._workerParentResolution = parentResolution;
    session._workerAgent = agent;
    session._workerHarness = harness;
    session._workerProfile = workerProfile;
    session._workerRenderedBriefPath = renderedBriefPath;
    session._workerOriginalBriefSha256 = renderedBrief.originalSha256;
    session._workerRenderedBriefSha256 = renderedBrief.renderedSha256;
    session._workerGeneration = 1;
    require('../../worker-progress-guard').attachProgressGuard(session, { recipe: _readWorkerLaunchRecipe(workerRow), generation: 1, deps: _requireDeps() });
    session._workerProgressCache = { generation: 1, atMs: progressBaseline.atMs, snapshot: progressBaseline };
    // Keep the selected model on the live session for the broadcast payload; never read it
    // from the DB on the broadcast hot path.
    session.model_selected = model;
    session.model_provider = alias;
  }

  S.workerObservability.publishWorkerEvent(id, 'started', {
    at_ms: createResolvedAtMs,
    scope: progressBaseline.scope,
    files_changed: progressBaseline.filesChanged,
    lines_added: progressBaseline.linesAdded,
    lines_removed: progressBaseline.linesRemoved,
    untracked_files: progressBaseline.untrackedFiles,
    fingerprint: progressBaseline.fingerprint,
    error: progressBaseline.error,
    partial: progressBaseline.partial,
    baseline_changed: null,
    turns: 0,
    context_tokens: null,
    peak_context_tokens: null,
    tool_counts: {},
    read_tool_calls: 0,
    bash_calls: 0,
  });
  if (typeof deps.broadcastSessionList === 'function') {
    try { deps.broadcastSessionList(true, { reason: 'worker-launched' }); } catch { /* expected: a stale socket/list update cannot invalidate a launched worker */ }
  }

  // The identity write above is DEFERRED off the create's critical path
  // (server.js's _detachOwnerMutation dispatches it, with its own bounded retry/backoff) and
  // exposed on the live session object as `_startupPersistence` -- await that SAME promise
  // (never a timer/poll of this module's own invention) so a caller can know whether the
  // marker actually landed before createWorkerSession resolves, then confirm against the row
  // itself (the promise only proves "the write settled", not which fields it carried).
  const identity = await _checkWorkerIdentity(deps, session, id);
  // Replay an exit that arrived before the deferred identity insert could stamp its row.
  if (session && S.workerProcessExited(session)) S.retireWorkerOnExit(session);
  // The start receipt is emitted at process creation, before the deferred identity writer
  // necessarily inserts worker_sessions. Reconcile its buffered receipt only after that
  // writer settles; this is persistence of the original event, not a second late publish.
  S.workerObservability.reconcileWorkerEventReceipts(id);

  return {
    ctm_session_id: id,
    generation: 1,
    delegation_invocation_id: delegationInvocationId,
    accepted: true,
    agent_consumed: false,
    worker_provider_turn_id: null,
    agent_session_id: agentSessionId,
    report_path: reportPath,
    route: alias,
    model,
    agent,
    harness,
    // The normalised card, echoed so the MCP result carries the stored class.
    task: taskCard,
    worker_profile: workerProfile,
    original_brief_sha256: renderedBrief.originalSha256,
    rendered_brief_sha256: renderedBrief.renderedSha256, brief_chars: briefChars,
    rendered_brief_path: renderedBriefPath,
    identity,
    parent_ctm_session_id: parentCtmSessionId,
    parent_resolution: parentResolution,
    execution_profile: executionProfile,
    owned_paths: ownedPaths, ...(browserGrant ? { browser: browserGrant } : {}), ...(reviewShellInfo ? { review_shell: reviewShellInfo.result } : {}),
  };
}

async function _checkWorkerIdentity(deps, session, ctmSessionId) {
  try {
    const persisted = session && session._startupPersistence
      ? await session._startupPersistence
      : true; // no promise to observe (e.g. a minimal test double) -- fall through to the read-back
    if (persisted === false) return 'unmarked';
  } catch {
    // expected: the persistence write's own retry chain already reported the permanent
    // failure (server.js's _reportStartupTaskWriteFailed) -- identity is 'unmarked' below.
    return 'unmarked';
  }
  // Identity is marked iff the worker_sessions row exists -- it no
  // longer depends on agent_sessions.agent_role (that column keeps its provider sub-agent
  // semantics and is never written by this path).
  try {
    return deps.dbModule.getWorkerSession(ctmSessionId) ? 'marked' : 'unmarked';
  } catch {
    /* expected: a throwing read-back cannot prove the marker landed, so it is reported as 'unmarked' (the honest answer) -- getWorkerStatus re-reads the row on every poll and self-heals to 'marked' */
    return 'unmarked';
  }
}

async function _revokeQuietly(token) {
  try {
    await _requireDeps().oauthProxySupervisor.revokeWorkerToken(token);
  } catch {
    // expected: revocation is best-effort cleanup on a failed create -- the token expires
    // on its own TTL regardless.
  }
}

// A dsh worker is not a PTY
// worker, so `session._workerTurnCounter` (the WorkerStreamObserver) never exists for it and
// `observer.finalText` is always empty. Its brief turn travels over ACP instead, and its report is
// the LAST assistant text of that turn: lib/acp/dsh-session-runtime.js accumulates it per
// `agent_message_chunk` and lib/session-create/dsh-session.js publishes it on the live session as a
// non-enumerable `_dshFinalText` accessor. The exit path (retireNow below) stamps the same text into
// runtime_json.finalText, so a status read AFTER the session is gone still reports it.
function _dshFinalTextFor(session) {
  if (!session) return '';
  const value = session._dshFinalText;
  return typeof value === 'string' ? value : '';
}

function _probeWorkerFiles(session, reportPath, lastMessagePath, now) {
  return S.probeCachedFileState(session, now, () => {
    const reportPresent = fs.existsSync(reportPath);
    // The report file's own mtime feeds the shared predicate's mtime rule (reportSupersededBy): a
    // present file the worker never rewrote in its final turn is superseded by the final answer.
    let reportMtimeMs = null;
    try { reportMtimeMs = Number(fs.statSync(reportPath).mtimeMs); }
    catch { reportMtimeMs = null; }
    let lastMessagePresent = false;
    try {
      const stat = fs.statSync(lastMessagePath);
      lastMessagePresent = stat.isFile() && stat.size > 0;
    }
    catch { lastMessagePresent = false; }
    return { reportPresent, lastMessagePresent, reportMtimeMs };
  });
}

// Which text IS
// the report for a worker whose report file is present. `reportSupersededBy` (worker-ledger.js, the
// ONE shared predicate the terminal sentinel also uses, so the two lead-facing channels cannot drift)
// names TWO ways a present report file is superseded -- but only ONE of them steers this reader:
//
//   'finalization' -- the request-limit fence: a finalizing request carries tools off
//                     (worker-finalization.js), so the file can never have been updated after that
//                     answer, and the final answer IS the report. The reader swaps the source.
//   'final_answer' -- ADVISORY ONLY (the mtime rule: the worker EXITED and the file predates its last
//                     provider request). It fires for the ORDINARY flow too -- the worker writes its
//                     report in one request, then a later request just replies "done, see the report" --
//                     so the file is still the report. The reader keeps report_source 'report' and
//                     serves the file, publishing report_superseded purely as a warning that the final
//                     answer (final_result, carried by the payload / the Memda lead view) is newer.
//
//   reportSource      'last_message' -- a Codex last-message file exists (read last_message_path)
//                     'final_result' -- this generation FINALIZED, so the final answer supersedes the file
//                     'report'       -- an ordinary report file (also 'final_answer' -- see above)
//   reportText        the superseded final answer for 'final_result', '' otherwise (the file's own
//                     text is read later, by path)
//   reportSuperseded  'finalization' | 'final_answer' | null -- the fact the status payload publishes
//                     as report_superseded, so the lead knows the file it can still open is not the
//                     worker's last word (report_path/report_present stay unchanged and readable).
function _presentReportSource({ runtime, generation, lastMessagePresent, finalText, reportMtimeMs = null, exited = true }) {
  const reportSuperseded = S.workerLedger.reportSupersededBy({
    runtime, generation, reportPresent: true, lastMessagePresent, finalText,
    reportMtimeMs, lastRequestStartedAtMs: S.workerLedger.lastProviderRequestStartMs(runtime), exited,
  });
  if (!reportSuperseded) return { reportSource: 'report', reportText: '', reportSuperseded: null };
  if (reportSuperseded !== 'finalization') return { reportSource: 'report', reportText: '', reportSuperseded };
  if (lastMessagePresent) return { reportSource: 'last_message', reportText: '', reportSuperseded };
  return { reportSource: 'final_result', reportText: finalText, reportSuperseded };
}

// The continuation receipts a
// RESUME writes for the NEW generation BEFORE its session is registered. worker-continuation.js
// writes 'process_starting' at :782 -- in the same update that clears the row's terminal fields
// (:784-786) and ahead of the session create at :823-829 -- and that is the only state reachable
// as the row's current-generation receipt in that window: 'received' (:512) is written while the
// row still carries the PREVIOUS generation (so it is never the row's current-generation receipt),
// 'process_started' (:860) is written only AFTER the session exists, 'blocked' (:525) restores the
// row, and 'terminal'/'agent_consumed' are post-terminal. While one of these is in flight the
// legacy `!session` fallback reads 'starting', never the old `row ? 'exited' : 'failed'`.
const RESUME_IN_FLIGHT_STATES = new Set(['process_starting']);

// The ONE process-exit truth (S.workerProcessExited) for a mapped session; a null
// session (never created, or torn down) is not a process that exited. A module-level predicate so
// getWorkerStatus itself stays at its 200 own-line budget and both live branches read the same rule.
function _workerProcessGone(session) {
  return !!session && S.workerProcessExited(session);
}

// Is this row's CURRENT generation a resume still launching (no session registered yet)?
function _resumeInFlight(currentReceipt) {
  return !!currentReceipt && RESUME_IN_FLIGHT_STATES.has(String(currentReceipt.state || ''));
}

// The terminal completeness block worker-completeness.js wrote for THIS generation, or
// `{state:'pending'}` while the worker is terminal but the block is not written yet (the check runs
// async, after the scope audit). Absent while the worker runs, and absent entirely when the
// related-sites flag is off, so '0' restores today's payload byte for byte. A module-level
// helper so getWorkerStatus keeps its 200 own-line budget.
function completenessForStatus(runtime, generation, terminal) {
  if (!relatedSitesEnabled()) return null;
  const block = runtime && runtime.completeness;
  if (block && typeof block === 'object' && !Array.isArray(block) && Number(block.generation) === Number(generation || 1)) return block;
  return terminal ? { state: 'pending' } : null;
}

// Read the text report_source names (bounded) and decide whether a count is
// due. The gate is `terminal OR a report file is present`, so a LIVE worker's report_* fields are
// byte-identical to the base behaviour's; a read failure degrades to 0 plus its error code and never
// throws into the status read. A module-level helper so getWorkerStatus keeps its 200 own-line budget.
function _citationCountsFor({ statusWord, reportPresent, reportSource, reportPath, lastMessagePath, successfulFinalText }) {
  const countCitations = S.WORKER_TERMINAL_STATUSES.has(statusWord) || reportPresent;
  let citationText = '';
  let reportReadError = null;
  if (countCitations) {
    if (reportSource === 'report' || reportSource === 'last_message') {
      try {
        citationText = _readBoundedReportText(reportSource === 'report' ? reportPath : lastMessagePath);
      } catch (error) {
        // expected: report/last-message file missing, unreadable or a directory -- the count
        // degrades to 0 with the error code exposed, exactly like the include_report=1 reader.
        reportReadError = (error && error.code) || 'read_failed';
        citationText = '';
      }
    } else if (reportSource === 'final_result') {
      citationText = typeof successfulFinalText === 'string' ? successfulFinalText : '';
    }
  }
  return { countCitations, citationText, reportReadError };
}

// `now` is injectable so throttle expiry uses fake timers in tests.
function getWorkerStatus(ctmSessionId, { now = Date.now } = {}) {
  _assertValidSessionId(ctmSessionId);
  const deps = _requireDeps();
  const mappedSession = deps.getSession(ctmSessionId);
  const session = S.isColdDeferredSession(mappedSession) ? null : mappedSession;
  const row = deps.dbModule.getAgentSessionByCtmId(ctmSessionId);
  const workerRow = deps.dbModule.getWorkerSession(ctmSessionId);
  const runtime = _readWorkerRuntime(workerRow);
  const launchRecipe = _readWorkerLaunchRecipe(workerRow);
  const reportPath = _reportPathForSession(deps, ctmSessionId);
  const lastMessagePath = _lastMessagePathForSession(deps, ctmSessionId);
  const { reportPresent, lastMessagePresent, reportMtimeMs } = _probeWorkerFiles(session, reportPath, lastMessagePath, now);

  const exitCode = session
    ? (session._exitCode == null ? null : Number(session._exitCode)) /* exit-code report, not liveness */
    : (Number.isInteger(runtime?.exitCode) ? runtime.exitCode : null);
  const alive = S.isWorkerProcessRunning(session);
  const observer = (session && session._workerTurnCounter) || null;
  const currentReceipt = Array.isArray(runtime?.continuations)
    ? [...runtime.continuations].reverse().find((item) => Number(item && item.generation) === Number(workerRow?.generation || 1))
    : null;
  const currentProgress = S.progressForGeneration(runtime?.progress, Number(workerRow?.generation || 1));
  const allEventReceipts = Array.isArray(runtime?.event_receipts) ? runtime.event_receipts : session?._workerEventReceipts;
  const eventReceipts = S.currentGenerationReceipts(allEventReceipts, Number(workerRow?.generation || 1));
  const terminal = observer ? observer.terminal : null;
  const terminalOk = !!terminal && terminal.ok === true;
  const terminalFailed = !!terminal && terminal.ok === false;
  const throttledAt = observer ? observer.throttledAt : 0;
  const throttledRecently = !!throttledAt && (now() - throttledAt) < S.THROTTLED_WINDOW_MS;
  const hasActivity = !!observer && observer.lastActivityAt > 0;

  let status;
  let failure = null;
  let reportSource = null;
  let reportText = '';
  let reportSuperseded = null;
  const successfulFinalText = S.boundedWorkerText(observer?.finalText || runtime?.finalText || _dshFinalTextFor(session) || '');
  // The report-source selection runs whenever the report FILE is present -- not only under
  // a terminal status -- so a LIVE worker's report_* fields are byte-identical to the base behaviour.
  const selectReport = () => ({ reportSource, reportText, reportSuperseded } = _presentReportSource({ runtime, generation: workerRow?.generation || 1, lastMessagePresent, finalText: successfulFinalText, reportMtimeMs, exited: !alive }));
  if ((failure = S.workerBudgetSetup.failureForGeneration(runtime, workerRow?.generation || 1))) status = 'failed';
  else if (reportPresent && !alive) {
    // A terminal `report_ready` requires the
    // process to have EXITED, never just a report file (a reviewer writes a skeleton, then keeps working).
    status = 'report_ready';
    selectReport();
  } else if ((terminalFailed && _workerProcessGone(session)) || (_workerProcessGone(session) && exitCode !== 0 && !terminalOk)) {
    // BOTH disjuncts read the ONE process-exit
    // truth, not `exitCode != null` -- so a handed-off PTY's recorded null-code exit with no report
    // reaches THIS branch ('failed'), while a failed TURN with a live process no longer does (the
    // turn counter's `terminal.ok === false` is a turn fact, never a worker verdict). `exitCode`
    // stays the reported value (null included) and `_computeExitFailure` classifies it -- a kill
    // reason or host close names it; a bare eof exit has no code, so the STATUS alone is the truth.
    status = 'failed';
    failure = S._computeExitFailure({ terminal, exitCode, exitSignal: session._exitSignal, killReason: session._killReason, hostClosed: session._exitHostClosed === true, lastThrottle: session._workerLastThrottle || null, stopRecord: runtime?.requestBudget?.stop ?? null, leadStop: runtime?.leadStop ?? null, maxTurns: launchRecipe.executionProfile?.values?.maxTurns ?? launchRecipe.maxTurns, turns: observer ? Number(observer.count || 0) : null });
  } else if (!session) {
    // Once the live session is gone
    // (hidden, or restarted), read back the worker_sessions row's OWN terminal_status/
    // failure_json (markWorkerTerminal already stamped these at the real exit, off the
    // SAME getWorkerStatus classification a live poll would have produced) rather than
    // re-deriving status purely from whether an agent_sessions row still exists -- a Codex
    // worker with no agent_sessions row would otherwise always read 'failed' with a
    // synthetic reason even after a clean exit, and a genuinely failed worker would read
    // 'exited' with failure:null.
    if (workerRow && workerRow.terminal_status === 'failed') {
      status = 'failed';
      try {
        failure = workerRow.failure_json ? JSON.parse(workerRow.failure_json) : null;
      } catch {
        failure = null; // expected: a non-JSON legacy failure_json value -- fail closed to null, never throw a status read
      }
    } else if (workerRow && workerRow.terminal_status === 'exited') {
      status = 'exited';
      if (lastMessagePresent) reportSource = 'last_message';
      else if (successfulFinalText) { reportSource = 'final_result'; reportText = successfulFinalText; }
    } else {
      // Legacy fallback: no terminal_status was ever stamped for this worker (it never reached a
      // real PTY-exit event). A resume still
      // launching (a process_starting receipt for THIS generation) reads 'starting'; otherwise the
      // only signal left is whether an agent_sessions row exists at all (never-created vs torn down).
      status = _resumeInFlight(currentReceipt) ? 'starting' : (row ? 'exited' : 'failed');
      if (status === 'failed') {
        failure = S.classifyFailure({ source: 'exit', message: 'worker session missing before any exit signal was observed' });
      } else if (lastMessagePresent) {
        reportSource = 'last_message';
      } else if (successfulFinalText) {
        reportSource = 'final_result';
        reportText = successfulFinalText;
      }
    }
  } else if ((terminalOk || exitCode === 0) && _workerProcessGone(session)) {
    status = 'exited';
    if (lastMessagePresent) reportSource = 'last_message';
    else if (successfulFinalText) { reportSource = 'final_result'; reportText = successfulFinalText; }
  } else if (throttledRecently && alive) {
    status = 'throttled';
  } else if (hasActivity && alive) {
    status = 'working';
  } else {
    status = 'starting';
  }

  // A LIVE worker (a non-terminal word) with a report file keeps the report-source
  // selection and the citation count the base behaviour took under the terminal word; only the word
  // moved. Every TERMINAL branch above already selected its own source exactly as before --
  // including the budget-failure branch, which selects nothing.
  if (reportPresent && !S.WORKER_TERMINAL_STATUSES.has(status)) selectReport();

  // The terminal completeness block for THIS generation (see completenessForStatus).
  const completenessBlock = completenessForStatus(runtime, workerRow?.generation || 1, S.WORKER_TERMINAL_STATUSES.has(status));

  // `reportPresent` joins the citation gate, so a LIVE worker with a report answers the same
  // counts the base behaviour gave it (only the status word moved) -- see _citationCountsFor.
  const { countCitations, citationText, reportReadError } = _citationCountsFor({ statusWord: status, reportPresent, reportSource, reportPath, lastMessagePath, successfulFinalText });

  const identity = workerRow ? 'marked' : 'unmarked';

  return {
    status,
    report_path: reportPath,
    report_present: reportPresent,
    report_source: reportSource,
    report_superseded: reportSuperseded,
    report_text: reportText,
    // The citation count and the character count of the text report_source names,
    // never gated by include_report. report_read_error rides along ONLY when the file read
    // threw (its error code, or 'read_failed'), in which case both counts are 0.
    report_citation_rows: countCitations ? S.countReportCitations(citationText) : null,
    report_chars: countCitations ? citationText.length : null,
    ...(reportReadError ? { report_read_error: reportReadError } : {}),
    // A FINAL status is never provisional -- only a `report_ready` hand-over is
    // (A report written while the process is alive is interim). `failed`/`exited` with a live
    // process used to read "failed (provisional: its process is still running)", which contradicts
    // itself and was observed reaching leads in the false-failure window; a non-final status keeps
    // its old answer, because a report file on a still-running worker is interim by construction.
    report_provisional: !!reportPresent && alive
      && (status === 'report_ready' || !S.WORKER_TERMINAL_STATUSES.has(status)),
    last_message_path: lastMessagePath,
    turns: observer ? Number(observer.count || 0) : (Number.isInteger(runtime?.turns) ? runtime.turns : (Number.isInteger(session?._workerTurnCount) ? session._workerTurnCount : null)),
    last_activity_at: observer ? Number(observer.lastActivityAt || 0) : (Number.isFinite(runtime?.lastActivityAt) ? runtime.lastActivityAt : null),
    exitCode,
    generation: Number.isInteger(workerRow?.generation) && workerRow.generation > 0 ? workerRow.generation : 1,
    // The newest attention fact (or null), so a lead that wakes on
    // `woke_on:"attention"` -- or asks for status at any time -- reads the tool, the file and the
    // generation without a second call. Attention is never terminal: this is a read only.
    attention: newestAttentionFact(runtime?.attention),
    request_budget: runtime?.requestBudget || null,
    context_tokens: S.workerContextCounters(observer, runtime?.requestBudget, runtime).contextTokens, context_tokens_total: S.workerContextCounters(observer, runtime?.requestBudget, runtime).contextTokensTotal, compactions_observed: S.workerContextCounters(observer, runtime?.requestBudget, runtime).compactionsObserved,
    peak_context_tokens: S.workerContextCounters(observer, runtime?.requestBudget, runtime).peakContextTokens,
    compactions: observer ? observer.compactions : (Array.isArray(runtime?.compactions) ? runtime.compactions : []),
    tool_counts: observer ? S.safeToolCounts(observer.toolCounts) : S.safeToolCounts(runtime?.toolCounts),
    // The worker's touched-file set persisted at terminal (worker-observability.js);
    // null when the worker never recorded one (no cwd / earlier row), array otherwise.
    touched_paths: Array.isArray(runtime?.touched_paths) ? runtime.touched_paths : null,
    touched_paths_n: Array.isArray(runtime?.touched_paths) ? runtime.touched_paths.length : null,
    // The terminal completeness block (absent while running, and when the flag is off).
    ...(completenessBlock ? { completeness: completenessBlock } : {}),
    write_tool_calls: observer && Number.isInteger(observer.writerActions) ? observer.writerActions : (Number.isInteger(runtime?.writerActions) ? runtime.writerActions : 0),
    read_tool_calls: observer ? (Number.isInteger(observer.readToolCalls) ? observer.readToolCalls : 0) : (Number.isInteger(runtime?.readToolCalls) ? runtime.readToolCalls : null),
    bash_calls: observer ? (Number.isInteger(observer.bashCalls) ? observer.bashCalls : 0) : (Number.isInteger(runtime?.bashCalls) ? runtime.bashCalls : null),
    harness: launchRecipe.harness || (workerRow?.agent === 'codex' ? 'codex-cli' : workerRow?.agent === 'dsh' ? 'dsh-acp' : workerRow?.agent === 'claude' ? 'claude-code' : null),
    worker_profile: launchRecipe.workerProfile || 'legacy',
    original_brief_sha256: launchRecipe.originalBriefSha256 || null,
    rendered_brief_sha256: launchRecipe.renderedBriefSha256 || null, brief_chars: Number.isInteger(launchRecipe.briefChars) ? launchRecipe.briefChars : null,
    rendered_brief_path: launchRecipe.renderedBriefPath || launchRecipe.briefPath || null,
    final_result: successfulFinalText,
    progress: S.statusProgress(currentProgress),
    advisories: currentProgress && Array.isArray(currentProgress.advisories) ? currentProgress.advisories.slice() : [],
    receipt_state: S.currentReceiptState(allEventReceipts, Number(workerRow?.generation || 1)) === 'terminal'
      ? 'terminal' : currentReceipt?.state || S.currentReceiptState(allEventReceipts, Number(workerRow?.generation || 1)),
    event_receipts: eventReceipts,
    provider_thread_id: observer ? observer.providerThreadId : String(runtime?.providerThreadId || ''),
    agent_consumed: observer ? Number(observer.count || 0) > 0 : !!(currentReceipt && (currentReceipt.agentConsumedAt || currentReceipt.agentConsumed === true)),
    identity,
    failure, ...S.workerLedger.ledgerStatusFields({ runtime, row: workerRow, recipe: launchRecipe, liveTurns: observer ? Number(observer.count || 0) : (Number.isInteger(runtime?.turns) ? runtime.turns : null), failure, status, dataDir: deps.getDataDir(), ctmSessionId }),
    parent_ctm_session_id: workerRow ? String(workerRow.parent_ctm_session_id || '') : '',
    // Lifecycle retention is a pure READ of whatever
    // markConsumed/markAcknowledged/markWorkerTerminal have already stamped on the row --
    // getWorkerStatus itself never writes (kept side-effect-free for the existing 24-row
    // truth-table tests, which call it repeatedly against hand-built dbModule mocks that
    // don't implement updateWorkerSession). hide_at is whatever retireWorkerLater last
    // persisted (or '' before the worker has ever gone terminal); retain_ms is the
    // currently-configured fallback (informational only -- the persisted hide_at is the one
    // a restart re-arms from, never a value recomputed from retain_ms at read time).
    retention: {
      terminal_at: workerRow ? String(workerRow.terminal_at || '') : '',
      consumed_at: workerRow ? String(workerRow.consumed_at || '') : '',
      acknowledged_at: workerRow ? String(workerRow.acknowledged_at || '') : '',
      hide_at: workerRow ? String(workerRow.hide_at || '') : '',
      retain_ms: S._retainMsForSession(deps, ctmSessionId),
    },
  };
}
exports._readBoundedReportText = _readBoundedReportText;
exports._assertValidSessionId = _assertValidSessionId;
exports.configure = configure;
exports._requireDeps = _requireDeps;
exports._readWorkerRuntime = _readWorkerRuntime;
exports._readWorkerLaunchRecipe = _readWorkerLaunchRecipe;
exports._normalizeWorkerRequest = _normalizeWorkerRequest;
exports._validateBriefInput = _validateBriefInput;
exports._validateBriefRealpath = _validateBriefRealpath;
exports._reportPathForSession = _reportPathForSession;
exports._lastMessagePathForSession = _lastMessagePathForSession;
exports.resolveParentCtmSessionId = resolveParentCtmSessionId;
exports.createWorkerSession = createWorkerSession;
exports._checkWorkerIdentity = _checkWorkerIdentity;
exports._revokeQuietly = _revokeQuietly;
exports._dshFinalTextFor = _dshFinalTextFor;
exports._probeWorkerFiles = _probeWorkerFiles;
exports._reviewShellFor = _reviewShellFor;
exports._gitCommonDir = _gitCommonDir;
exports.getWorkerStatus = getWorkerStatus;
