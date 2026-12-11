'use strict';

// T4 slice 1: moved verbatim out of server.js's handleCreate (frozen-fn
// baseline; terminal targets).
// This is the purely-synchronous "resolve launch parameters" phase of handleCreate:
// cwd/cmd/args assembly, agent-type detection, resume-target extraction, deterministic
// Claude --session-id injection, the protocol-level auto-approver hook, restore spawn
// grid resolution, env construction + sanitation, per-agent launch-health preflights
// (codex/cursor), and title/label resolution. Kept byte-identical to the code it
// replaced, modulo mechanical `ctx.<name>` free-variable rewrites — this is the T2/T3
// "snapshot ctx" playbook: SINGLE invocation from
// handleCreate, no awaits, no sibling-closure interleaving inside this span (the one
// early `return` handleCreate had here, `if (msg.createCwd) return;`, stays in
// server.js — this module's span begins strictly AFTER that check). All outer `let`s
// this phase mutates (cwd, cmd, args) are threaded in via ctx and returned explicitly;
// the caller copies them back onto its own locals. `msg`/`preparedLaunchPlan`
// are passed through by reference — in-place mutations on them (msg._projectEnv,
// msg.model_id, an existing session's _resumeRung field) are visible to the
// caller for free because they are the same objects, not copies.
//
// ctx (all required unless noted):
//   msg, ws, id, preparedLaunchPlan, serverConfig, cwd, PORT
//   codexResumeCwdGuardEnabled       - bool, server.js's CODEX_RESUME_CWD_GUARD_ENABLED
//   nativeAgentModelArgsEnabled      - bool, process.env.CTM_NATIVE_AGENT_MODEL_ARGS !== '0'
//   nativeModelArgsTraceEnabled      - bool, process.env.CTM_NATIVE_MODEL_ARGS_TRACE === '1'
//   codexSandboxFlagEnabled          - bool, process.env.CTM_CODEX_SANDBOX === '1'
//   approvalHookSandboxFlagEnabled   - bool, process.env.CTM_APPROVAL_HOOK_SANDBOX === '1'
//   wsSend                           - server.js's _wsSend
//   detachOwnerMutation              - server.js's _detachOwnerMutation
//   recordCodexResumeCwdMismatch     - server.js's _recordCodexResumeCwdMismatch
//   withCodexResumeCd                - server.js's _withCodexResumeCd
//   isResumeLaunchFn                 - server.js's _isResumeLaunch
//   prependMemdaBinToSessionPath     - server.js's _prependMemdaBinToSessionPath
//   executionLocalityEnv             - server.js's _executionLocalityEnv
//   recordSessionDiagnostic          - server.js's recordSessionDiagnostic
//   isPrimaryInstance                - bool, server.js's _isPrimaryInstance; kept for the callers
//                                      that still thread it, but NOT the sandbox decision any more
//
//   instanceRole                     - string, server.js's _instanceRole (lib/instance-role.js);
//                                      'primary'/'installed' are the only un-sandboxed roles, so
//                                      anything else — including undefined — sandboxes (fail closed)
//
// Returns the resolved launch-parameter bag (see the `return` at the bottom for the
// exact, exhaustive field list — every field is read by handleCreate after this call).
const crypto = require('crypto');
const path = require('path');
const { ANTHROPIC_OAUTH_ALIAS } = require('../model-proxy/routes');
const { detectAgentType, normalizeAgentType, getTitleSpec } = require('../agent-capabilities');
const { selectNativeAgentLaunchModel, injectNativeAgentModelArgs } = require('../native-agent-model-args');
const { extractResumeTarget } = require('../session-history');
const { resolveRestoreSpawnGrid } = require('../restore-terminal-dims');
const approvalHook = require('../approval-hook');
const { locateClaudeSettingsArg } = require('../native-lead-settings-argv');
const codexSandboxArgs = require('../codex-sandbox-args');
const { titleRank } = require('../session-title/policy');
const codexLaunchHealth = require('../codex-launch-health');
const dbModule = require('../../db-owner-client');
const { buildTelemetryEnv, sanitizeInheritedAgentEnv, buildClaudeRendererLaunchEnv } = require('../agent-presets');
const { sanitizeAnthropicAuth } = require('../sanitize-anthropic-auth');
const { sanitizeOpenAiAuth } = require('../sanitize-openai-auth');
const { getPrivateSourceRecoveryEnvironment } = require('../lead-model-restore-reconciliation');
// 5 + the ONE final role-env guard (trusted GitHub binding + the
// non-owner sandbox rebuild). This module stays I/O-free: it reads no database, no credential and no
// metadata -- only the trusted plan.
const { applyLaunchRoleEnv } = require('../github-launch-context');
// the ONE Claude `--session-id` reader, shared with the source runtime.
const { claudeSessionIdArg } = require('../lead-switch-history-mode');
const { getSession } = require('../../server-state');
const { claudeMcpConfigArgs } = require('../lifecycle-wake-experiment');
// the Claude LEAD updater handoff (DISABLE_AUTOUPDATER=1 when CTM's own updater owns an npm-global install).
const { applyClaudeUpdaterHandoff } = require('../claude-updater-handoff');
// + the one place
// that mounts a door on a delegated worker — ctm-chrome (`opts.chrome`) and ctm-probe (`opts.probe`,
// the descriptor lib/session-create/worker-creation-policy.js#_prepareProbeDoor minted; `null` when the
// flag is off, the harness mounts no MCP servers, or the mint failed). Each harness below calls its ONE
// helper, and an absent/null door leaves the argv, the MCP map and the allow-list byte-identical
// The builders themselves live in lib/lane-probe/mount.js.
const {
  workerClaudeMcpServers, workerClaudeAllowedTools, workerCodexDoorArgs, workerDshMcpServers,
} = require('../lane-probe/mount');
const { buildWorkerRoleArgs, WORKER_PROFILES } = require('./worker-role-profile');
const {
  workerDeniedToolsArgs, codexWorkerDenyArgs, workerClaudeSettingsArgs, workerSandboxArgs, dshWorkerSandbox,
  reviewWorkerSandbox,
} = require('../session-create/worker-launch-sandbox');
// the probe-proven worker prompt diet (one pure module).
const { workerPromptDietArgs, workerCompactionArgs } = require('../worker-context-policy');
// ONE private
// TMPDIR per delegated worker. The pure builder below only NAMES the root (`workerTmpEnv`, no
// fs); the directory is created at the single create site (`applyWorkerTmpRoot`) — see the two
// call sites' own comments.
const { workerTmpEnv, ensureWorkerTmpRoot } = require('../worker-tmp-root');
// the shell/command seam. POSIX output is untouched by construction -- the
// resolver below is reached only when the host platform is win32.
const { defaultSessionShell, resolveCommand } = require('@memda/shared/platform/shell.js');
// the canonical
// contract lines + example the worker prompt appends when CTM_WORK_LEDGER is on, and the one flag
// reader (tools/flag-lint.js refuses a raw process.env.CTM_* read here).
const { WORK_LEDGER_CONTRACT_LINES, WORK_LEDGER_D7_LINE_E, WORK_LEDGER_D7_LINE_F, WORK_LEDGER_EXAMPLE } = require('@memda/shared/work-ledger');
const { workLedgerEnabled, testedNeedsReceiptEnabled, relatedSitesEnabled } = require('../lane-review/final-review-flag');
// line (f) asks the worker to call the related_sites tool, so it is rendered ONLY when
// that tool will actually be mounted for the worker. The probe MCP server (ctm-probe) is mounted by
// lib/session-create/worker-creation-policy.js#_prepareProbeDoor under `probeDoorEnabled()` for every
// harness whose launch consumes `opts.probe` (claude/codex/dsh — the three this builder serves), so
// `probeDoorEnabled()` is that mount's flag, read here through its one registered reader rather than a
// second raw env read (tools/flag-lint.js). The related-sites flag is the sibling half.
const { probeDoorEnabled } = require('../lane-probe/flags');
// The owner's standing "no real-life examples" rule — ONE source, rendered as the second line of both
// worker prompts; guarded, so the flag off renders each prompt byte-for-byte as before.
const { renderRealLifeRule, realLifeRuleEnabled } = require('@memda/shared/real-life-rule');

// A worker's CTM session id is a UUID (delegate-worker.js builds the report path as
// `<reportsDir>/<ctmSessionId>.md`), and `workerTmpEnv` requires exactly that shape. The guard is
// the "UUID shape" half of the never-throw rule: a caller that hands a non-UUID report
// path (a scratch test, an older caller) simply gets today's env — no keys, no throw.
const WORKER_TMP_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The private-temp overlay for one worker launch, derived from the report path alone (`<dir>/<uuid>.md`
// delegate-worker.js/_reportPathForSession's contract). Returns `{}` for a non-UUID basename
// and for the `CTM_WORKER_PRIVATE_TMPDIR=0` kill switch (workerTmpEnv's own default-on rule).
function workerTmpOverlayFor(reportPath, agent) {
  const workerId = path.basename(String(reportPath ?? ''), '.md');
  if (!WORKER_TMP_ID_RE.test(workerId)) return {};
  return workerTmpEnv(workerId, { agent });
}

// the worker's private TMPDIR is its sanctioned scratch root. Pure string arithmetic -- no fs, no
// realpath, no second derivation: it is exactly the overlay `workerTmpOverlayFor` names, so a
// non-UUID report path or the CTM_WORKER_PRIVATE_TMPDIR=0 kill switch yields null (no rule, no
// prompt line). The macOS private-temp symlink needs no second rule: probe proved the one
// overlay spelling admits both.
function workerScratchRoot(reportPath) {
  return workerTmpOverlayFor(reportPath).CTM_WORKER_TMPDIR || null;
}

// the review worker's shell GRANT, resolved once per launch.
// `opts.reviewShell` is the caller's decision object, `{ granted, reason, pathPrefix? }` (the caller
// is 01-read-worker.js, which asks probeReviewShellCapability()); this function turns it into the
// settings block or null. It lives OUTSIDE the baselined builder so the builder grows by one line
// only (lint/function-size-baseline.json: 219 own-lines).
//   * `granted` on a non-review profile is a caller bug, never a silent widening -> TypeError.
// * a dsh/codex review worker is unchanged: no harness but Claude Code has the
//     native sandbox, so it gets no block and no shell.
//   * every ungranted launch (the default, and every non-ok probe reason) returns null, which is what
// keeps argv AND env byte-identical to the golden, PATH included.
// The tmp root is `workerScratchRoot(reportPath)` -- the same private root applyWorkerTmpRoot creates
// immediately before spawn, so the one writable directory in the block is the worker's own TMPDIR.
function reviewShellSandbox(reviewShell, { review, agent, cwd, gitCommonDir, reportPath }) {
  if (!reviewShell || typeof reviewShell !== 'object' || !reviewShell.granted) return null;
  if (!review) throw new TypeError('reviewShell requires worker_profile review');
  if (agent !== 'claude') return null;
  return reviewWorkerSandbox({ cwd, gitCommonDir, reportsDir: path.dirname(reportPath), tmpRoot: workerScratchRoot(reportPath) });
}

// turn the marker the builder returned into a real, validated directory, immediately
// before spawn. A throw here propagates — the launch FAILS (session_setup_failed) rather than
// falling back to the host TMPDIR, which is the incident this exists for ("fail closed").
// `ensure` is injectable so the step can be unit-tested without touching the filesystem.
function applyWorkerTmpRoot(env, { ensure = ensureWorkerTmpRoot } = {}) {
  if (typeof env?.CTM_WORKER_TMPDIR === 'string' && env.CTM_WORKER_TMPDIR !== '') {
    const root = ensure(env.CTM_WORKER_TMPDIR);
    env.TMPDIR = root;
    env.TMP = root;
    env.TEMP = root;
    env.CTM_WORKER_TMPDIR = root;
  }
  return env;
}

function resolveCreateLaunchParams(ctx) {
  const {
    msg, ws, id, preparedLaunchPlan, serverConfig, PORT, dataDir,
    codexResumeCwdGuardEnabled,
    nativeAgentModelArgsEnabled,
    nativeModelArgsTraceEnabled,
    codexSandboxFlagEnabled,
    approvalHookSandboxFlagEnabled,
    wsSend,
    detachOwnerMutation,
    recordCodexResumeCwdMismatch,
    withCodexResumeCd,
    isResumeLaunchFn,
    prependMemdaBinToSessionPath,
    executionLocalityEnv,
    recordSessionDiagnostic,
    isPrimaryInstance,
    instanceRole,
    seedTitle,
    claudeUpdaterHandoffDeps, // test seam (production passes nothing)
  } = ctx;
  let cwd = ctx.cwd;
  const originalCwd = ctx.cwd;

  // Safety fallback for unattended restore or stale clients. Manual resume does
  // a richer preflight and asks the user first; this prevents a deleted
  // worktree cwd from making pty.spawn fail before the provider can resume.
  const resumeCwdFallback = preparedLaunchPlan.cwdFallback || { cwd, changed: false };
  if (resumeCwdFallback.changed) {
    if (ws) wsSend(ws, JSON.stringify({ type: 'toast', message: 'Worktree was removed — resumed in repo root', level: 'warning' }));
    cwd = resumeCwdFallback.cwd;
    void detachOwnerMutation('resume-fallback-cwd', () => dbModule.updateStartupTaskCwd(id, cwd));
  }

  // the launch-plan worker had no
  // worktree-root swap to make, but the resume preflight found the stored folder gone and chose
  // the first existing candidate. Same notice-only toast family; the persist is the existing
  // `resume-preflight-cwd` mutation at the `cwdChanged` site below. Skipped when the worker
  // fallback above already told the user (one notice per launch).
  const preflightCwd = preparedLaunchPlan.resume?.preflight;
  if (!resumeCwdFallback.changed
      && preflightCwd?.cwdChanged === true
      && preflightCwd.cwdChangeReason === 'claude_resume_cwd_fallback') {
    if (ws) wsSend(ws, JSON.stringify({ type: 'toast', message: `Folder ${originalCwd} is gone — resumed in ${preflightCwd.effectiveCwd}`, level: 'warning' }));
  }

  const shell = msg.shell || serverConfig.SHELL || ((ctx.platform ?? process.platform) === 'win32' ? defaultSessionShell({ platform: 'win32' }).file : '/bin/zsh');
  let cmd = preparedLaunchPlan?.cmd || msg.cmd || shell;
  let args = preparedLaunchPlan?.args ? preparedLaunchPlan.args.slice() : (msg.args || []);
  if (preparedLaunchPlan?.projectEnv) msg._projectEnv = { ...preparedLaunchPlan.projectEnv };
  if (preparedLaunchPlan?.projectModel && !msg.model_id) msg.model_id = preparedLaunchPlan.projectModel;
  let _codexResumeCwdToHeal = null;

  if (codexResumeCwdGuardEnabled && preparedLaunchPlan.resume?.cwdInfo?.mismatch) {
    recordCodexResumeCwdMismatch(id, preparedLaunchPlan.resume.sessionId, preparedLaunchPlan.resume.cwdInfo);
  }
  if (codexResumeCwdGuardEnabled
      && preparedLaunchPlan.resume?.cwdInfo?.cwd
      && preparedLaunchPlan.resume.cwdInfo.cwd !== msg.cwd) {
    _codexResumeCwdToHeal = preparedLaunchPlan.resume.cwdInfo.cwd;
  }

  // If resuming an agent session, resolve CTM tab IDs to actual agent session IDs.
  // Claude additionally needs .jsonl restoration because compaction renames
  // the live transcript to `.bak`.
  const createAgentType = detectAgentType(cmd);
  // The coding agent's model and CTM's "default model" are two different things.
  // CTM's default (resolveMemdaDefaultModelSelection / MEMDA_MODEL) is for Memda's
  // OWN LLM work — chat, titles, summaries — NOT for the coding agent. Claude, Codex
  // and Gemini own their model through their own CLI config (codex config.toml,
  // ~/.claude settings, gemini config), so CTM must NOT inject -m/--model for them —
  // let each agent figure out its own model. (Injecting the global default conflated
  // the two and forced e.g. Codex onto gpt-5.3-codex, which a ChatGPT-account login
  // rejects, and re-applied it on every resume.) OpenCode is the one exception: it
  // needs an explicit `provider/model` and we deliberately don't mutate
  // ~/.config/opencode, so CTM keeps managing OpenCode's launch model only.
  // There are TWO exceptions for Claude/Codex, and both are applied to a single spawn's argv in
  // lib/session-create/provider-process.js, never to `args` here, so this stays true for every
  // other launch and resume:
  //   1. the lead-model switch's one-shot relaunch flag (lib/launch-model-override.js);
  //   2. the session's stored lead-model pin (`session_lead_model`), replayed as `--model` on a
  //      Claude lead restore (`applyLaunchModelPin`). A managed model policy (`model=opusplan`)
  //      makes a plain `claude --resume` restart an Opus session on Sonnet, so the user's explicit
  // choice has to be re-applied. See
  if (nativeAgentModelArgsEnabled && normalizeAgentType(createAgentType) === 'opencode') {
    try {
      const launchModel = selectNativeAgentLaunchModel({
        agentType: createAgentType,
        explicitModelId: msg.model_id,
        explicitModelProvider: msg.model_provider,
      });
      if (launchModel?.model_id) {
        const injected = injectNativeAgentModelArgs({
          agentType: createAgentType,
          args,
          modelId: launchModel.model_id,
        });
        args = injected.args;
        if (injected.injected) {
          if (!msg.model_id) msg.model_id = launchModel.model_id;
          if (!msg.model_provider) msg.model_provider = launchModel.model_provider;
          if (nativeModelArgsTraceEnabled) {
            console.log(`[native-model-args] ${createAgentType} launch uses ${launchModel.model_provider}/${launchModel.model_id}`);
          }
        } else if (msg.model_id && !msg.model_provider) {
          msg.model_provider = launchModel.model_provider;
        }
      }
    } catch (e) {
      console.warn('[native-model-args] skipped:', e.message);
    }
  }

  // --- OpenCode 2.x launch shape ---
  // a plain 2.x TUI attaches to a
  // shared background service that ignores the tab's env/OPENCODE_CONFIG_CONTENT, so EVERY 2.x
  // launch (fresh AND restore — a restore's argv comes from preparedLaunchPlan.args, built by
  // lib/agent-capabilities.js's resumeSpec) runs its own private server via `--standalone`.
  // CTM also chooses the 2.x session id, `ses_<CTM session UUID without dashes>`, the twin of
  // Claude's deterministic `--session-id` injection below, so a restore has a precise `--session`.
  // The line is the same peek rule as the model-args gate above: server.js's handleCreate
  // has already awaited primeOpencodeLine() for an OpenCode launch before this argv is built, so
  // this read is sync and fs-free. A v1 or null line leaves `args` byte-identical to before.
  let _injectedOpencodeSessionId = null;
  if (normalizeAgentType(createAgentType) === 'opencode') {
    try {
      const cli = require('../opencode-cli');
      if (cli.peekOpencodeLine() === 'v2') {
        if (!args.includes('--standalone')) args = ['--standalone', ...args];
        const hasSessionArg = args.some(a => a === '--session' || a === '-s' || a === '--continue' || a === '-c'
          || (typeof a === 'string' && a.startsWith('--session=')));
        if (!hasSessionArg && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
          const minted = `ses_${id.replace(/-/g, '')}`;
          args = [...args, '--session', minted];
          _injectedOpencodeSessionId = minted;
        }
      }
    } catch (e) {
      console.warn('[opencode-v2-launch] skipped:', e.message);
    }
  }
  if (createAgentType === 'codex' && codexResumeCwdGuardEnabled) {
    args = withCodexResumeCd(args, cwd);
  }
  if (createAgentType === 'codex') {
    // Opt-in (CTM_CODEX_SANDBOX=1): give CTM-spawned Codex its native sandbox +
    // on-request approval so it auto-runs safe commands contained and prompts less —
    // keeps the Codex TUI; does NOT route the remaining prompts through CTM's classifier
    // (that needs driven mode). Never overrides an operator-set sandbox/approval policy.
    if (codexSandboxFlagEnabled) {
      try {
        const inj = codexSandboxArgs.injectCodexSandboxArgs(args, { enabled: true });
        if (inj.injected) { args = inj.args; console.log(`[codex-sandbox] enabled native sandbox+on-request for session ${id.slice(0, 8)}`); }
      } catch (e) { console.warn('[codex-sandbox] inject failed:', e.message); }
    }
  }
  const resumeInfo = preparedLaunchPlan.resume || extractResumeTarget(createAgentType, args);
  const claudeResumeId = resumeInfo?.sessionId || null;
  const isResumeLaunch = isResumeLaunchFn(createAgentType, args, resumeInfo);
  // An observed agent row is EVIDENCE about what ran, never authority over what runs next:
  // this resolver no longer promotes a previously stored `model_selected`/`model` into
  // native `--model` argv on resume. Native resume inputs (caller argv, env) are preserved
  // exactly as given. The explicit-action/committed-intent policy that decides a resume's
  // model is owned by the launch integration package and is not implemented here; the
  // user's explicit choice is persisted as `session_lead_model` and applied downstream in
  // lib/session-create/provider-process.js (`applyLaunchModelPin`), never here.
  if ((createAgentType === 'claude' || createAgentType === 'codex') && claudeResumeId) {
    const existingSession = getSession(id);
    if (existingSession?._resumeRung) existingSession._resumeRung = null;
    if (createAgentType === 'claude' && preparedLaunchPlan.resume?.preflight?.cwdChanged) {
      void detachOwnerMutation('resume-preflight-cwd', () => dbModule.updateStartupTaskCwd(id, cwd));
    }
  }

  // --- DETERMINISTIC SESSION-ID INJECTION (fresh Claude spawns only) ---
  // Claude CLI supports `--session-id <uuid>` to pre-assign the JSONL filename.
  // By passing the CTM tab UUID here, we get a deterministic 1:1 mapping:
  //   JSONL path = ~/.claude/projects/<encoded-cwd>/<tabId>.jsonl
  // This eliminates the filesystem-detection race entirely — no watcher window,
  // no retry timers, no guessing which of N new JSONLs belongs to this tab.
  // Resume intentionally does not add --fork-session: same-provider-id append is the restore
  // contract. Forking belongs to the explicit edit/resend flow, which owns a new identity.
  //
  // Conditions: only inject when
  //   (1) cmd is claude (or claude wrapper)
  //   (2) user didn't already pass --resume / --continue / --session-id / --fork-session
  //   (3) id is a valid UUID (sanity — handleCreate's crypto.randomUUID always is)
  let _injectedSessionId = null;
  if (/(^|\/)claude(\s|$)/.test(cmd) && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    // F4 (final review, spec bug): `--session-id` injection must gate ONLY on flags that
    // actually conflict with `--session-id` — the `-n`/`--name` conflict is a SEPARATE
    // concern (it only conflicts with the seed's OWN `-n <title>` append below) and must
    // never suppress the deterministic session-id injection itself.
    const hasConflict = args.some(a => a === '--resume' || a === '-r' || a === '--continue' || a === '-c' ||
                                       a === '--session-id' || a === '--fork-session' || a === '--from-pr');
    const hasNameConflict = args.some(a => a === '-n' || a === '--name');
    if (!hasConflict) {
      args = [...args, '--session-id', id];
      _injectedSessionId = id;

      // seed the agent's own session name at launch
      // time from a CTM user rename, so a rename made before this process existed still
      // shows up in the agent's native session list. Dispatches on titleSpec.launchArgs —
      // never a raw provider branch — and only for a REAL user rename (userRenamed),
      // never an agent-authored or CTM-default title.
      // F3 (final review): a live sync read here (getSessionTitleNew) blocks the main
      // thread on every launch. `ctx.seedTitle` (set by server.js from the off-thread
      // _restoreIdentityCache — see server.js:_restoreIdentityCacheGet) is consulted
      // FIRST; a cache miss (`undefined`, e.g. a fresh/non-restore launch the cache never
      // covers) falls back to the live read exactly as before.
      let existingUserTitle = null;
      if (seedTitle !== undefined) {
        existingUserTitle = seedTitle;
      } else {
        try {
          existingUserTitle = dbModule.getSessionTitleNew(id);
        } catch (e) {
          // expected: a DB failure (busy/closed) here must degrade to "skip the -n seed", not
          // abort session creation for a cosmetic launch-time feature.
          console.warn('[title-launch-seed] getSessionTitleNew failed, skipping -n seed:', e.message);
          recordSessionDiagnostic(id, 'title-launch-seed-error', { error: e.message });
        }
      }
      const titleSpec = getTitleSpec(createAgentType);
      // the launch `-n` seed fires for rank >= 40 (user 50 and program 40), never below.
      if (!hasNameConflict && titleRank(existingUserTitle) >= 40 && existingUserTitle.title && typeof titleSpec?.launchArgs === 'function') {
        args = [...args, ...titleSpec.launchArgs(existingUserTitle.title)];
      }
    }
  }

  // --- Protocol-level auto-approver (structured-first; default ON, opt-out CTM_APPROVAL_HOOK=0) ---
  // For CTM-spawned Claude sessions, inject a PreToolUse HTTP hook so tool approvals
  // are answered by structured request (allow/deny/ask via /api/approval/hook) instead
  // of widget-scrape + keystroke injection. `--settings` MERGES with the user's config.
  // Skipped if the user already passed their own --settings (avoid clobbering intent).
  // The gate (approvalHook.hookEnabled) is default-on and degrades fail-closed to the
  // native prompt if CTM is unreachable — see lib/approval-hook.
  let _approvalHookEnabled = false;
  let _approvalHookToken = null;
  if (approvalHook.hookEnabled(process.env) && /(^|\/)claude(\s|$)/.test(cmd)) {
    // (native mTLS repair): the old `args.some(a => a === '--settings')` recognised ONLY
    // the two-token form, so a caller's `--settings=<file>` (or `--settings {json}` /
    // `--settings={json}`) was invisible here and the hook's payload was appended anyway. The vendor
    // CLI is LAST-WINS for a repeated flag, so the appended payload silently SHADOWED the caller's —
    // their hooks, env, model and every unknown field were dropped at spawn.
    //
    // ABSENCE is now proven by the same pure scanner the native lead settings lease uses: both
    // installed parsers must agree on one span (and on the terminator) before a caller counts as
    // having settings. Any disagreement — an unknown arity, a subcommand, an invalid source list —
    // is exactly the case where appending could shadow a caller option, so it DECLINES the extra
    // hook and leaves argv byte-identical rather than guessing. `--setting-sources` is deliberately
    // not consulted: it is not the settings payload and must never suppress the hook on its own.
    let callerOwnsSettings = false;
    try {
      const located = locateClaudeSettingsArg(args);
      // `source` is the caller's EFFECTIVE settings option in either supported spelling. An inert
      // lookalike (`--append-system-prompt --settings`) is deliberately NOT one, so the hook is
      // still injected and the CLI's last-wins parity is preserved.
      //
      // The terminator is the second half: this append writes at the END of argv, so an argv whose
      // real `--` terminator is not last would make the injected pair positional — the caller's
      // launch would silently gain a bogus prompt operand. That is not provable either way, so it
      // declines rather than guessing (and never leaves argv worse than the caller wrote it).
      callerOwnsSettings = located.source !== null || located.terminatorIndex < args.length;
    } catch (e) {
      callerOwnsSettings = true;
      recordSessionDiagnostic(id, 'approval-hook-settings-ambiguous', { code: String((e && e.code) || 'native_settings_argv_ambiguous').slice(0, 64) });
    }
    if (!callerOwnsSettings) {
      try {
        // Per-session bearer token: only this session can drive a decision
        // through the localhost endpoint; validated server-side, mismatch fails closed.
        _approvalHookToken = crypto.randomBytes(18).toString('hex');
        // Optionally enable Claude's native OS Bash sandbox so an
        // auto-approved command is contained. SEPARATE opt-in (default off) because
        // network isolation can add friction; validate before enabling on real work.
        const _sandbox = approvalHookSandboxFlagEnabled;
        args = [...args, '--settings', approvalHook.buildClaudeHookSettings(PORT, {
          token: _approvalHookToken,
          sandbox: _sandbox,
          matcher: approvalHook.pretoolUseMatcher(process.env),
          permissionRequest: approvalHook.permissionRequestEnabled(process.env),
          // the structured AskUserQuestion channel, ON by default (CTM_QUESTION_HOOK=0 to
          // opt out). In permission-request mode the full-matcher PermissionRequest entry already
          // covers it, so buildClaudeHookSettings does not duplicate it.
          questionHook: approvalHook.questionHookEnabled(process.env),
        })];
        _approvalHookEnabled = true;
      } catch (e) { _approvalHookToken = null; console.warn('[approval-hook] could not inject settings:', e.message); }
    }
  }

  const restoreSeedSnapshot = msg._isRestore
    ? (Object.prototype.hasOwnProperty.call(msg, '_restoreSeedSnapshot')
      ? msg._restoreSeedSnapshot
      : null)
    : null;
  const restoreSpawnGrid = resolveRestoreSpawnGrid({
    requestedCols: msg.cols,
    requestedRows: msg.rows,
    terminalDimsMeasured: msg.terminalDimsMeasured === true,
    seedCols: restoreSeedSnapshot?.cols,
    seedRows: restoreSeedSnapshot?.rows,
  });
  const cols = restoreSpawnGrid.cols;
  const rows = restoreSpawnGrid.rows;
  if (restoreSpawnGrid.overridden) {
    recordSessionDiagnostic(id, 'restore-spawn-grid-authority', {
      requestedCols: restoreSpawnGrid.requested?.cols || 0,
      requestedRows: restoreSpawnGrid.requested?.rows || 0,
      cols,
      rows,
      measured: msg.terminalDimsMeasured === true,
      reason: restoreSpawnGrid.source || '',
    });
  }
  // Keep PWD aligned with the PTY cwd; some agent CLIs trust env.PWD over getcwd().
  const env = { ...process.env, ...(msg._projectEnv || {}), ...msg.env, PWD: cwd };
  const sourceRecoveryEnvironment = getPrivateSourceRecoveryEnvironment(msg);
  if (sourceRecoveryEnvironment) {
    const resume = preparedLaunchPlan?.resume || {};
    const providerThreadId = resume.providerResumeId || resume.providerResumeID || resume.sessionId || resume.agentSessionId || '';
    const routeId = msg._launchLeadRoute?.routeId || null;
    // a FRESH rollback of a never-prompted source is the one shape that carries
    // neither a resume selector nor a model override. `freshRelaunch` is the record's own fact, so an
    // older record (absent -> false) keeps today's exact resume-shaped rule -- including the empty
    // provider thread it could never have matched.
    const freshRelaunch = sourceRecoveryEnvironment.freshRelaunch === true;
    // The launch's resolved thread: for a fresh rollback the plan has no resume selector at all, so ''
    // is acceptable -- but the argv must then name the SOURCE's own thread through `--session-id`.
    const threadMatches = freshRelaunch
      ? providerThreadId === '' || providerThreadId === sourceRecoveryEnvironment.providerThreadId
      : providerThreadId === sourceRecoveryEnvironment.providerThreadId;
    const argvThreadMatches = !freshRelaunch || createAgentType !== 'claude'
      || claudeSessionIdArg(args) === sourceRecoveryEnvironment.providerThreadId;
    if (!msg._isRestore || msg._leadModelTransition || sourceRecoveryEnvironment.ctmSessionId !== id
        || sourceRecoveryEnvironment.agent !== createAgentType
        || !threadMatches
        || sourceRecoveryEnvironment.modelId !== String(msg._launchModelOverride || '')
        || !argvThreadMatches
        || sourceRecoveryEnvironment.routeId !== routeId) {
      throw Object.assign(new Error('Captured source environment does not match the prepared recovery owner.'), {
        code: 'source_recovery_environment_owner_mismatch',
      });
    }
    Object.assign(env, sourceRecoveryEnvironment.environment);
  }
  prependMemdaBinToSessionPath(env);
  // Remove parent agent session identity so CTM-managed agents do not inherit
  // the thread/session id of the agent that launched CTM itself.
  sanitizeInheritedAgentEnv(env, msg.env?.CTM_WORKER_AGENT);
  // follow-up (dev-CTM-inside-a-worker-shell): `msg.env` is the LAUNCH-supplied env, the only
  // trusted source of a worker credential. Passing it means a ctmw_ pair / CTM_WORKER_TOKEN that
  // arrived only through `process.env` (the ambient layer of the merge above) is stripped like any
  // other env-injected Anthropic auth, instead of riding into the child as this launch's own pair.
  sanitizeAnthropicAuth(env, cmd, { launchEnv: msg.env });
  sanitizeOpenAiAuth(env, cmd);
  // 5 + the ENTIRE final role-env guard -- the trusted
  // plan's GitHub binding, then the existing non-owner sandbox rebuild -- in the production order.
  // Policy lives in lib/github-launch-context.js#applyLaunchRoleEnv (the SAME two role authorities).
  applyLaunchRoleEnv({ env, plan: preparedLaunchPlan, agentRole: msg.agentRole, instanceRole, ctmDataDir: dataDir === undefined ? serverConfig.CONFIG_DIR : dataDir });
  Object.assign(env, executionLocalityEnv());
  // Wire CTM telemetry + session-id env AFTER the inheritance sanitation above.
  // This adds OTEL_EXPORTER_OTLP_ENDPOINT → http://localhost:<PORT> for agents
  // that emit OTLP logs, plus CTM_SESSION_ID for our hook scripts to read.
  Object.assign(env, buildTelemetryEnv(id, cmd, PORT, env));
  // restate the
  // user's own Claude renderer choice through Claude's own override, so a CTM crash-restore
  // storm cannot silently flip it via the fullscreen boot canary. Runs AFTER the non-primary
  // sandbox env rebuild above, so a dev/test instance reads the sandbox HOME's settings, never
  // the real user's.
  Object.assign(env, buildClaudeRendererLaunchEnv(cmd, env));
  // DISABLE_AUTOUPDATER=1 on a Claude lead when CTM's updater owns an npm-global install.
  applyClaudeUpdaterHandoff(env, { agentType: normalizeAgentType(createAgentType), dataDir: dataDir === undefined ? serverConfig.CONFIG_DIR : dataDir, deps: claudeUpdaterHandoffDeps });
  if (createAgentType === 'codex') {
    try {
      const launchHealth = preparedLaunchPlan.maintenance?.codexHealth || { args, mcpReport: { disabled: [] } };
      // D2: the full `preparedLaunchPlan.args`
      // already carries the worker's launch-health argv plus its MCP transport guard. Never re-assign the
      // older `maintenance.codexHealth.args` diagnostic snapshot here -- it predates the transport guard and this resolver’s cwd injection.
      const repaired = launchHealth.skillReport?.repaired || [];
      const invalid = launchHealth.skillReport?.invalid || [];
      const { disabled, actionable, message: disabledMessage } = codexLaunchHealth.describeDisabledMcpServers(launchHealth.mcpReport?.disabled);
      if (repaired.length || invalid.length || disabled.length) {
        recordSessionDiagnostic(id, 'codex-launch-health', {
          repaired_skills: repaired.length,
          invalid_skills: invalid.length,
          disabled_mcp_servers: disabled.map(item => `${item.server}:${item.reason}`),
          disabled_mcp_remediation: actionable,
        });
      }
      if (repaired.length) {
        console.log(`[codex-launch-health] repaired ${repaired.length} invalid Codex skill metadata file(s) before launch`);
      }
      if (invalid.length) {
        console.warn(`[codex-launch-health] ${invalid.length} Codex skill metadata issue(s) still need manual repair`);
      }
      if (disabled.length) {
        console.warn(`[codex-launch-health] ${disabledMessage}`);
        for (const item of actionable) console.warn(`[codex-launch-health] ${item.server}: ${item.remediation}`);
        if (ws) wsSend(ws, JSON.stringify({ type: 'toast', message: disabledMessage, level: 'warning', remediation: actionable }));
      }
    } catch (e) {
      console.warn('[codex-launch-health] preflight failed:', e.message);
      recordSessionDiagnostic(id, 'codex-launch-health-error', { error: e.message });
    }
  }

  if (createAgentType === 'cursor') {
    // Cursor has no CTM hook/auth-status command, but `cursor-agent login`
    // persists an identity block to ~/.cursor/cli-config.json. Presence-only
    // check (never read/log token fields) so we can warn — non-fatally — when
    // the user would otherwise land on Cursor's login TUI with no guidance.
    try {
      const preparedCursor = preparedLaunchPlan.maintenance?.cursorAuth;
      const loggedIn = preparedCursor?.loggedIn === true;
      if (!loggedIn) {
        const message = 'Cursor isn’t logged in — run `cursor-agent login` in the session to authenticate.';
        console.warn('[cursor-launch-health] not logged in (no authInfo in ~/.cursor/cli-config.json)');
        recordSessionDiagnostic(id, 'cursor-launch-health', { logged_in: false });
        if (ws) wsSend(ws, JSON.stringify({ type: 'toast', message, level: 'warning' }));
      }
    } catch (e) {
      console.warn('[cursor-launch-health] preflight failed:', e.message);
      recordSessionDiagnostic(id, 'cursor-launch-health-error', { error: e.message });
    }
  }

  // Model: explicit selection, or auto-detected from coding agent config
  let model_id = msg.model_id || null;
  let model_provider = msg.model_provider || null;

  // Session title is the product-facing name. `label` is kept as a runtime
  // alias because startup_tasks still stores that legacy column.
  const requestedTitle = String(msg.title || msg.label || '').replace(/^Resume:\s*/i, '').trim().slice(0, 120);
  const memdaResumeRequest = msg.resumeMemda === true && !msg._isRestore;
  // every resume sender echoes the row's own DISPLAYED title back (`label`/`title`), and
  // an echoed label is not user intent — so a resume never yields a tier-1 (user) name.
  // a CTM-composed label (`Shell:`, `Folder:`, `Code Review:`, a review session, a
  // best-of attempt, the Claude Desktop fork) declares itself with `titleIntent:'default'`, so it is
  // written at tier 3 like any other echo. An absent titleIntent keeps today's semantics (an old
  // client causes no regression), and the New Session modal's typed label still lands tier 1.
  // `titleIntent:'program'` (lane launch, delegate worker) is a CTM-composed PROGRAM name —
  // never tier 1 — so the create writers store source 'program' / status 'program_named' / user_renamed 0.
  const titleIntent = msg.titleIntent || null;
  const hasExplicitClientTitle = !msg._isRestore && !memdaResumeRequest && !isResumeLaunch
    && msg.titleIntent !== 'default' && msg.titleIntent !== 'program' && !!requestedTitle;
  let title = requestedTitle;
  if (!title) {
    // the product-facing title comes from the ONE detector; 'aider' stays a local fallback
    // ('memda' and 'shell' still title as `Shell: <cwd>`, unchanged).
    const AGENT_TITLE = { dsh: 'DeepSeek Harness', claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini', opencode: 'OpenCode', cursor: 'Cursor' };
    const agentName = AGENT_TITLE[detectAgentType(cmd)] || (cmd.includes('aider') ? 'Aider' : null);
    if (agentName) {
      const shortCwd = cwd.replace(serverConfig.HOME || '', '~');
      title = `${agentName}: ${shortCwd}`;
    } else {
      title = `Shell: ${cwd}`;
    }
  }

  // If a user-renamed title exists in the DB (e.g. from a previous session that was
  // renamed before CTM restart), prefer it over the stale startup_tasks label.
  // On restore, a non-user DB title may be an inferred agent title; keep the
  // startup task label as the running tab's durable name.
  // Read-through cache for the restore-pass title read.
  const existingTitle = preparedLaunchPlan.existingTitle || null;
  const shouldUseExistingTitle = existingTitle && existingTitle.title && (
    existingTitle.userRenamed
    || !msg._isRestore
    || (msg._isRestore && !requestedTitle)
  );
  if (shouldUseExistingTitle) {
    title = existingTitle.title;
  }
  let label = title;

  return {
    cwd,
    cmd,
    args,
    _codexResumeCwdToHeal,
    createAgentType,
    claudeResumeId,
    isResumeLaunch,
    _injectedSessionId,
    // deliberately NOT `_injectedSessionId` — that one drives Claude-only JSONL/project-dir
    // side effects downstream in lib/session-create/provider-process.js. Only one can ever be set.
    _injectedOpencodeSessionId,
    _approvalHookEnabled,
    _approvalHookToken,
    restoreSeedSnapshot,
    cols,
    rows,
    env,
    model_id,
    model_provider,
    requestedTitle,
    memdaResumeRequest,
    hasExplicitClientTitle,
    titleIntent,
    title,
    label,
    existingTitle,
  };
}

// ── worker launch ───────────────────────────────────────────
//
// Deliberately SEPARATE from resolveCreateLaunchParams() above: that function is called
// from every handleCreate spawn (interactive sessions included) and threads a long list of
// mutable ctx fields through server.js's restore/resume machinery. A worker launch has none
// of that — it is a one-shot, fully-determined cmd/args/env build from a small, closed input
// (exact shapes) — so building it as its own pure function keeps the interactive path
// untouched and keeps this new surface trivially testable. delegate-worker.js calls this
// directly and passes the result's cmd/args/env into the SAME handleCreate(null, {...}) path
// every other session uses (via msg.cmd/msg.args/msg.env), so sanitizeAnthropicAuth's
// carve-out and the rest of the interactive env-build pipeline still apply to a worker spawn.

// Bash permission
// is bare, not a five-prefix allowlist. The prefixes were the failure mode and cannot approve a
// command with a runtime expansion (`export PATH=..$PATH`);
// the CTM test runner cannot start inside the worker sandbox, so bare Bash
// is the only working shape. A workspace-write lead's worker stays confined by its --settings
// sandbox; a posture-none lead runs unsandboxed Bash itself, so still holds.
const DEFAULT_CLAUDE_ALLOWED_TOOLS = [
  'Read', 'Edit', 'Write',
  'Bash',
];
// a review worker is
// read-only, so it gets NO Bash at all -- only the Read/Grep/Glob tools. The "read-only" git
// subcommands are not safe under an allow rule: `git log`, `git show`, `git diff` and `git
// blame` all accept `--output=<file>` and write it, so `Bash(git diff:*)` would let a reviewer
// write anywhere. The lead instead puts any diff or log the reviewer needs into the brief, and
// the caller cannot widen the list (opts.allowedTools is ignored for this profile).
const REVIEW_CLAUDE_ALLOWED_TOOLS = Object.freeze(['Read', 'Grep', 'Glob']);
// the GRANTED review worker's list -- Read and Bash.
// Bash is never bare here: it exists only together with the settings block below (enabled,
// failIfUnavailable, allowUnsandboxedCommands:false, no network domains, every write outside the
// worker's private tmp root denied), which is what confines the commands the doc note would
// otherwise let out (`git log --output=<file>` writes a file). The ungranted reviewer keeps
// REVIEW_CLAUDE_ALLOWED_TOOLS, so its argv stays byte-identical to the golden.
const REVIEW_CLAUDE_SHELL_ALLOWED_TOOLS = Object.freeze(['Read', 'Bash']);
const DEFAULT_MAX_TURNS = 60;
// an implementation
// worker with owned paths gets Edit(//<abs>) allow rules instead of bare Edit/Write plus
// acceptEdits, and --permission-prompts none (introduced in Claude Code 2.1.259) so an unowned
// edit is denied rather than prompted.
const MIN_OWNED_RULES_CLAUDE_VERSION = [2, 1, 259];
const _EDIT_TOOL_NAMES = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const _claudeVersionCache = new Map();

// Claude Code's documented absolute-path rule form: `//` + the absolute path without its leading slash.
//
// Vendor semantics (Claude Code permission rules; measured on the installed CLI): an `Edit(<path>)` rule also authorizes the Write tool for that path, so
// a listed file that does not exist yet is created with the Edit grant alone, and a `Write(<path>)`
// rule is IGNORED by the CLI. The canonical set below is therefore Edit-only -- never emit a
// `Write(...)` rule and never depend on Write to grant a creation. This is a CLI-permission boundary,
// not OS per-file confinement: it does not confine Bash, and nothing here claims otherwise.
function absEditRule(absPath) {
  return `Edit(//${String(absPath).replace(/^\/+/, '')})`;
}

// Every caller Edit(...) rule (old `///` or new `//` form, stray or stored) is dropped and the
// owned/report rules regenerated, so a stored enforced list fed back on resume is idempotent.
// The report path is granted by the SAME canonical Edit rule shape, so the report write needs no
// separate Write grant (vendor semantics above).
function buildOwnedEditRules(ownedPaths, cwd, callerAllowed, reportPath) {
  const rules = (Array.isArray(callerAllowed) && callerAllowed.length ? callerAllowed : DEFAULT_CLAUDE_ALLOWED_TOOLS)
    .filter((tool) => !_EDIT_TOOL_NAMES.has(tool) && !/^(Edit|Write|MultiEdit|NotebookEdit)\(/.test(tool));
  const ownedRules = ownedPaths.map((p) => absEditRule(path.resolve(cwd, p)));
  if (typeof reportPath === 'string' && reportPath) ownedRules.push(absEditRule(path.resolve(cwd, reportPath)));
  // (docs + probe): the worker's private TMPDIR is its writable scratch
  // root. The CLI's directory-glob rule is `Edit(//<root>/**)` -- the `/**` sits INSIDE the parens
  // (probe), so the glob is part of the path handed to
  // `absEditRule`. Exactly one rule, in `workerTmpOverlayFor`'s own spelling -- no second
  // spelling (proved the one overlay spelling covers the macOS private-temp symlink too).
  const scratch = workerScratchRoot(reportPath);
  if (scratch) ownedRules.push(absEditRule(`${scratch}/**`));
  return [...new Set([...rules, ...ownedRules])];
}

async function claudeCliVersion() {
  const { discoverAgent } = require('../agent-cli-cache');
  const entry = discoverAgent('claude');
  if (!entry || !entry.available || !entry.path) return null;
  let key = entry.path;
  try { key += `:${(await require('fs').promises.stat(entry.path)).mtimeMs}`; } catch (e) { /* expected: unreadable mtime only weakens the cache key */ }
  if (_claudeVersionCache.has(key)) return _claudeVersionCache.get(key);
  let version = null;
  try {
    const { stdout } = await require('util').promisify(require('child_process').execFile)(entry.path, ['--version'], { timeout: 5000, encoding: 'utf8' });
    const m = /(\d+)\.(\d+)\.(\d+)/.exec(stdout);
    if (m) version = `${m[1]}.${m[2]}.${m[3]}`;
  } catch (e) { /* expected: an unrunnable CLI yields version null, which the gate treats as unknown */ }
  _claudeVersionCache.set(key, version);
  return version;
}

function assertClaudeCliSupportsOwnedRules(found) {
  const m = typeof found === 'string' ? /(\d+)\.(\d+)\.(\d+)/.exec(found) : null;
  const parts = m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  const min = MIN_OWNED_RULES_CLAUDE_VERSION;
  // An unreadable version (no claude on this PATH, probe timeout) is not "too old": the spawn itself fails loudly then.
  if (!parts) return;
  const ok = (parts[0] > min[0]
    || (parts[0] === min[0] && (parts[1] > min[1] || (parts[1] === min[1] && parts[2] >= min[2]))));
  if (!ok) {
    throw Object.assign(new Error(`claude CLI ${m[0]} cannot enforce owned-path edit rules; --permission-prompts none needs ${min.join('.')} or newer`), { code: 'worker_cli_too_old', status: 503 });
  }
}
// The
// worker prompt-diet default -- project + local settings only, never the user scope
// (that would re-inherit the same MCP-adjacent settings this whole change exists to
// diet away) unless the caller explicitly opted in via inheritUserSettings.
const DEFAULT_WORKER_SETTING_SOURCES = ['project', 'local'];
const EFFORT_VALUES = new Set(['low', 'medium', 'high', 'xhigh']);

// verbatim (brief and rules only, no session history — the worker reads the brief
// file itself; it is never inlined here).
/** the worker prompt's ledger block — the
 * four lines, then line (e) ONLY when CTM_TESTED_NEEDS_RECEIPT is on (the caller has already gated
 * on CTM_WORK_LEDGER), then the ledger request and the example. Kept OUT of buildWorkerPrompt so that
 * function gains no lines (its size budget); the call site is a same-line replacement.
 * Line (f) rides right after line (e)
 * — or right after line (d) when (e) is off — ONLY when the related_sites tool will actually be mounted
 * for this worker (the related-sites flag AND the probe door). A worker without the tool is never told
 * to call it; with either flag off the bytes are exactly the prompt.
 */
function workerLedgerContractLines() {
  const d7 = WORK_LEDGER_CONTRACT_LINES.slice(0, 4);
  const request = WORK_LEDGER_CONTRACT_LINES.slice(4);
  const lineE = testedNeedsReceiptEnabled() ? [WORK_LEDGER_D7_LINE_E] : [];
  const lineF = relatedSitesEnabled() && probeDoorEnabled() ? [WORK_LEDGER_D7_LINE_F] : [];
  return [...d7, ...lineE, ...lineF, ...request, WORK_LEDGER_EXAMPLE];
}

function buildWorkerPrompt({ briefPath, cwd, reportPath, profile = 'implementation' }) {
  // the review worker's
  // prompt states the read-only contract explicitly. The implementation text below is unchanged.
  if (profile === 'review') {
    return [
      `You are a read-only review worker. Read the brief at ${briefPath} first; it is the whole task.`,
      ...(realLifeRuleEnabled() ? [renderRealLifeRule({ heading: '' })] : []),
      `Work only inside ${cwd}. You cannot and must not change any file in the workspace.`,
      `Write your report to ${reportPath} if your tools allow it; otherwise return the complete report as your final message.`,
      'Report findings with file:line evidence, distinguishing verified facts from inferences.',
      'Do not spawn sub-agents or reviewers. This is a subtask, not sign-off.',
    ].join('\n');
  }
  const scratch = workerScratchRoot(reportPath);
  return [
    `You are an implementation worker. Read the brief at ${briefPath} first; it is the whole task.`,
    ...(realLifeRuleEnabled() ? [renderRealLifeRule({ heading: '' })] : []),
    `Work only inside ${cwd}. Implement the scoped change and run the focused tests named in the brief.`,
    'You are not alone in this workspace: your lead and other workers may edit files here at the same time. Edit only the files your brief assigns you, and re-read a file before changing it if it may have moved.',
    'For a regression, demonstrate the failure before the fix where practical.',
    'Report after the acceptance checks the brief names, before any optional exploration, and update a concise progress report after each implementation or verification milestone.',
    'If you need a file your brief does not list, or an operation is denied, report the path and the required change and stop that action; never change tools, permissions or settings to bypass the denial.',
    ...(scratch ? [`Scratch files (probes, notes, logs, temporary scripts) go only in ${scratch} ($TMPDIR); it is private to you and deleted when you finish. Never put scratch in the repo, the worker-reports directory or the shared system temp directory.`] : []),
    `Write your report to ${reportPath} with: files changed, explanation, exact test commands and their`,
    'verbatim outcomes, distinguishing passed / failed / skipped / unmeasured, and unresolved concerns.',
    'If the report path cannot be written, return the complete report as your final message.',
    // the four
    // contract lines and the ledger request, the SAME bytes as the fresh-takeover brief and the
    // delegate SKILL.md templates; appends line (e) when CTM_TESTED_NEEDS_RECEIPT is on.
    // Flag off renders byte-identical to the pre-change prompt.
    ...(workLedgerEnabled() ? workerLedgerContractLines() : []),
    'Do not commit, merge, push, deploy, restart services, or run repository-wide gates.',
    'If a ratchet lint fails on a file you own, report the overage; never compact or refactor to fit.',
    'Do not spawn sub-agents or reviewers; review is the lead\'s job. This is a subtask, not sign-off.',
  ].join('\n');
}

// The Claude worker's launch env, built in ONE place (extracted verbatim
// from resolveWorkerLaunchParams, which had reached its function-size budget).
//
// Only a non-builtin alias (a real, keyed model_providers route) is routed through the proxy --
// the built-in alias uses the CLI's own auth (see resolveWorkerLaunchParams' JSDoc) and must
// never carry ANTHROPIC_BASE_URL/ANTHROPIC_AUTH_TOKEN, or Claude Code would try (and 502)
// against the proxy's broken keychain passthrough. `dietEnv` is the prompt-diet env from
// lib/worker-context-policy.js (`{}` when CTM_WORKER_PROMPT_DIET2=0), passed in rather than read
// here so the caller performs exactly one flag read for both the env and the --settings side.
//
// `resolvedRoute` is the RESOLVED route object the caller already holds — the same
// `{ alias, model, upstreamApis, workerCapabilities }` shape writeRoutedCodexCatalogIfNeeded
// takes (lib/codex-worker-model-catalog.js) — and decides the auto-mode pair inside the
// non-builtin branch below. It is an OPTION, so an absent one leaves this env byte-for-byte as
// it was (see lib/session-create/auto-mode-launch-env.js for why the transport, never base_url,
// is the test).
function buildWorkerClaudeEnv({ agent, model, alias, port, token, effort, dietEnv, resolvedRoute, reviewShell } = {}) {
  const env = {
    CTM_WORKER_AGENT: agent,
    ANTHROPIC_MODEL: model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
    ANTHROPIC_SMALL_FAST_MODEL: model,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    ...(dietEnv && typeof dietEnv === 'object' ? dietEnv : {}),
  };
  // a GRANTED review shell's two env facts, and nothing else.
  // * GIT_OPTIONAL_LOCKS=0: the cwd is read-only, so `git status` must not try
  //     to write index.lock. The shell's git log/show/diff stay available.
  //   * PATH = <host fix bin dir> + <the PATH this process will inherit>: the launcher's own
  //     bwrap/socat win the lookup, and the child's PATH is exactly what it would have been plus
  //     that one directory (the spawn merges `{ ...process.env, ...launch.env }`).
  // Absent/null (every ungranted launch, every non-ok probe reason) adds no key: env byte-identical.
  if (reviewShell && reviewShell.granted) {
    env.GIT_OPTIONAL_LOCKS = '0';
    if (typeof reviewShell.pathPrefix === 'string' && reviewShell.pathPrefix) env.PATH = `${reviewShell.pathPrefix}${path.delimiter}${env.PATH || process.env.PATH || ''}`;
  }
  if (alias !== ANTHROPIC_OAUTH_ALIAS) {
    env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${port}/r/${alias}`;
    env.ANTHROPIC_AUTH_TOKEN = token;
    if (effort) env.CLAUDE_CODE_ALWAYS_ENABLE_EFFORT = '1';
    Object.assign(env, require('../session-create/auto-mode-launch-env').autoModeLaunchEnv({ route: resolvedRoute, model }));
  }
  return env;
}

/** @param {object} opts
 *   agent: 'claude'|'codex'
 *   alias: string          - the proxy route alias (model_providers.id)
 *   model: string
 *   token: string           - the minted ctmw_ token (Claude) / CTM_WORKER_TOKEN value (Codex)
 *   proxyPort: number
 *   allowedTools: string[]  - Claude only; default DEFAULT_CLAUDE_ALLOWED_TOOLS
 *   maxTurns: number        - Claude only; default DEFAULT_MAX_TURNS
 * mcpServers: object - Claude only; named-server defs, copied verbatim into
 *                             --mcp-config; default {} (no MCP servers -- the prompt diet).
 * SettingSources: string[] - Claude only; default ['project','local']; never
 *                             includes 'user' unless the caller (delegate-worker.js)
 *                             resolved inheritUserSettings === true.
 * Effort: string - Claude only (plumbing); one of
 *                             low|medium|high|xhigh, else TypeError; absent by default (the
 * --effort flag is -- this round only adds the option).
 *   BriefPath, cwd, reportPath: string - fed into buildWorkerPrompt()
 * resolvedRoute: object - Claude only: the resolved route object the caller already holds
 *                             ({alias, model, upstreamApis, workerCapabilities}, as
 *                             writeRoutedCodexCatalogIfNeeded takes). A chat-translate transport
 *                             adds CLAUDE_CODE_AUTO_MODE_SERVER=0 + CLAUDE_CODE_AUTO_MODE_MODEL;
 *                             absent/null -> today's env exactly.
 * ReviewShell: object - Claude review workers ONLY: the caller's
 *                             decision object `{ granted, reason, pathPrefix? }`, normally the
 *                             probeReviewShellCapability() result mapped by 01-read-worker.js.
 *                             `granted` on any other profile throws
 *                             TypeError('reviewShell requires worker_profile review'); granted on a
 * codex/dsh review worker is ignored (no native sandbox there).
 * Absent/null -> today's argv AND env byte for byte, PATH too.
 *   GitCommonDir: string    - the repository's git Common dir (resolved asynchronously by the
 *                             caller), used only as the third denyWrite root of that block.
 * ModelCatalogPath: string - Codex only: an ABSOLUTE path to a per-worker Codex model catalog.
 *                             When set, the Codex argv gains `-c model_catalog_json="<abs>"`
 *                             after approval_policy and before -m; a relative path is a
 *                             TypeError. Absent/null -> today's argv exactly.
 * @returns {{cmd:string, args:string[], env:object}}
 * When `alias` is the built-in ANTHROPIC_OAUTH_ALIAS
 * ('anthropic-oauth'), the returned Claude env deliberately omits
 * ANTHROPIC_BASE_URL/ANTHROPIC_AUTH_TOKEN -- `claude -p` then authenticates exactly like
 * the user's own interactive sessions (native keychain/CLI auth), never through the
 * proxy's oauth-proxy.js legacy passthrough. That passthrough resolves its OAuth bearer
 * from the macOS keychain item "Claude Code-credentials" via
 * oauth-proxy.js:_readOauthFromKeychain(), which on a current Claude Code install carries
 * an EMPTY claudeAiOauth.accessToken (the CLI no longer stores the access token there) --
 * every worker on the built-in alias 502'd `oauth_token_unavailable` before this fix. A
 * non-builtin alias (a real model_providers row) is unaffected and still gets the loopback
 * proxy URL + minted token exactly as before.
 */
function resolveWorkerLaunchParams(opts = {}) {
  const {
    agent, alias, model, token, proxyPort,
    briefPath, cwd, reportPath,
  } = opts;
  if (agent !== 'claude' && agent !== 'codex' && agent !== 'dsh') {
    throw new TypeError(`resolveWorkerLaunchParams: unsupported agent "${agent}"`);
  }
  if (!alias) throw new TypeError('resolveWorkerLaunchParams: alias required');
  if (!token) throw new TypeError('resolveWorkerLaunchParams: token required');
  if (!Number.isFinite(Number(proxyPort)) || Number(proxyPort) <= 0) {
    throw new TypeError('resolveWorkerLaunchParams: proxyPort required');
  }
  // Validate
  // effort BEFORE anything else builds argv -- an invalid value must never produce a
  // half-built launch spec.
  if (opts.effort !== undefined && !EFFORT_VALUES.has(opts.effort)) {
    throw new TypeError(`resolveWorkerLaunchParams: unsupported effort "${opts.effort}"`);
  }
  const workerProfile = opts.workerProfile || 'implementation';
  if (!WORKER_PROFILES.includes(workerProfile)) {
    throw new TypeError(`resolveWorkerLaunchParams: unsupported worker profile "${workerProfile}"`);
  }
  const reviewSandbox = reviewShellSandbox(opts.reviewShell, { review: workerProfile === 'review', agent, cwd, gitCommonDir: opts.gitCommonDir, reportPath }); // see reviewShellSandbox
  const prompt = typeof opts.prompt === 'string' ? opts.prompt : buildWorkerPrompt({ briefPath, cwd, reportPath, profile: workerProfile });
  // a dsh worker has NO argv. It is
  // ONE ACP child (lib/acp/dsh-session-runtime.js) started from the create request's own resolved
  // launch env (server.js `buildLaunchEnv` -> lib/session-create/dsh-session.js) and spoken to over
  // ACP, so this branch returns the ACP START PARAMS instead of an argv:
  //   * `env` — the worker's own proxy credential (ANTHROPIC_AUTH_TOKEN, the one key pi-ai's built-in
  // anthropic provider turns into `Authorization: Bearer …`) plus the worker mark the
  // env strip reads (agent-presets.js) and the child's permission mode. The routed baseURL
  // is deliberately NOT here: the dsh route patch declares it and the runtime strips
  //     the inherited provider keys, so the credential and the mark are all that travel.
  //   * `acp` — the brief as the FIRST PROMPT, the report path, the routed pick and the MCP set
  // (already materializes `mcpServers`; the dsh create path converts them to ACP entries).
  // Sits BEFORE `workerSandboxArgs` precisely because that table's harness ternary is claude/codex only.
  if (agent === 'dsh') {
    // + a dsh worker carries the ctm-chrome ACP entry when its lead asked
    // for `browser: true`, and the ctm-probe entry always, alongside the named servers — 0/1/2 doors.
    const mcpServers = workerDshMcpServers(opts);
    const { permissionMode } = dshWorkerSandbox({ profile: workerProfile });
    return {
      cmd: 'dsh',
      args: [],
      env: {
        CTM_WORKER_AGENT: agent,
        CTM_WORKER_TOKEN: token,
        ANTHROPIC_AUTH_TOKEN: token,
        DSH_PERMISSION_MODE: permissionMode,
      },
      acp: {
        prompt, briefPath, cwd, reportPath,
        routeAlias: alias, model,
        mcpServers,
        permissionMode,
      },
    };
  }
  const port = Number(proxyPort);
  // the lead posture's launch half. Absent posture =
  // today's argv exactly (no sandbox key, no extra args); a resolved posture adds the
  // sandbox block (Claude --settings JSON) or the network_access -c override (Codex) that
  // keeps the worker inside its lead's sandbox. workerSandboxArgs owns the table.
  const { claudeSettingsSandbox, codexArgs } = workerSandboxArgs({
    harness: agent === 'claude' ? 'claude-code' : 'codex-cli',
    leadPosture: opts.leadPosture,
  });

  if (agent === 'claude') {
    const review = workerProfile === 'review';
    const enforceOwned = workerProfile === 'implementation' && Array.isArray(opts.ownedPaths) && opts.ownedPaths.length > 0;
    // the review profile also needs --permission-prompts none (a denial, not a prompt),
    // so it is gated by the same CLI-version assertion as an owned-path implementation worker.
    if (enforceOwned || review) assertClaudeCliSupportsOwnedRules(opts.claudeVersion);
    const baseAllowedTools = review
      // A review worker's rule list is fixed: the read-only set plus the one exact report path.
      // opts.allowedTools is deliberately IGNORED, so a caller cannot widen a reviewer (a GRANTED reviewer swaps in the shell set -- still fixed).
      ? [...(reviewSandbox ? REVIEW_CLAUDE_SHELL_ALLOWED_TOOLS : REVIEW_CLAUDE_ALLOWED_TOOLS), absEditRule(path.resolve(cwd, reportPath))]
      : enforceOwned
        ? buildOwnedEditRules(opts.ownedPaths, cwd, opts.allowedTools, reportPath)
        : Array.isArray(opts.allowedTools) && opts.allowedTools.length
          ? opts.allowedTools
          : DEFAULT_CLAUDE_ALLOWED_TOOLS;
    // + every mounted door joins the allow-list, for the implementation AND the
    // review profile — the only place a reviewer can be granted one. Absent ⇒ unchanged.
    const allowedTools = workerClaudeAllowedTools(baseAllowedTools, opts);
    const maxTurns = Number.isFinite(opts.maxTurns) && opts.maxTurns > 0
      ? Math.floor(opts.maxTurns)
      : DEFAULT_MAX_TURNS;
    // + merge each mounted door's stdio entry into the worker's --mcp-config map;
    // absent ⇒ the same map as before.
    const mcpServers = workerClaudeMcpServers(opts);
    const settingSources = Array.isArray(opts.settingSources) && opts.settingSources.length
      ? opts.settingSources
      : DEFAULT_WORKER_SETTING_SOURCES;
    // Servability for this alias/agent pair is already decided before this function is ever
    // reached -- see delegate-worker.js's _resolveRoute (route_not_servable) -- this
    // function only ever builds argv for a route already proven servable.
    // diet (env + the --settings side below): see lib/worker-context-policy.js.
    const diet = workerPromptDietArgs('claude');
    const env = buildWorkerClaudeEnv({ agent, model, alias, port, token, effort: opts.effort, dietEnv: diet.env, resolvedRoute: opts.resolvedRoute, reviewShell: reviewSandbox ? opts.reviewShell : null });
    const reportsDir = path.dirname(reportPath);
    const roleArgs = workerProfile === 'implementation'
      ? buildWorkerRoleArgs({ allowedTools, reportPath })
      : review
        ? buildWorkerRoleArgs({ allowedTools, reportPath, profile: 'review', reviewShell: !!reviewSandbox })
        : [];
    return {
      cmd: 'claude',
      args: [
        '-p',
        ...(opts.resumeSessionId ? ['--resume', String(opts.resumeSessionId)] : []),
        ...(enforceOwned || review ? ['--permission-mode', 'default', '--permission-prompts', 'none'] : ['--permission-mode', 'acceptEdits']),
        '--allowedTools', allowedTools.join(' '),
        '--max-turns', String(maxTurns),
        ...claudeMcpConfigArgs(mcpServers),
        '--setting-sources', settingSources.join(','),
        // the fixed deny list, whatever allowedTools above says (Claude Code's deny wins over
        // allow) -- a worker is a leaf; Agent/Task and the Memda delegate/resume MCP tools
        // are removed from every profile. The list is
        // profile-aware -- a review worker also denies Bash/Monitor/WebSearch/WebFetch/
        // NotebookEdit, so the reviewer is never offered a tool its rules always refuse.
        ...workerDeniedToolsArgs(workerProfile, { reviewShell: !!reviewSandbox }),
        // + the ONE --settings a worker carries, so resolveCreateLaunchParams
        // never injects the CTM PreToolUse approval hook (it only fires when --settings is
        // absent). The JSON carries cleanupPeriodDays exactly when the worker's sources omit
        // `user` (which cannot see the user's own value, so Claude would sweep the worker's
        // transcripts at its 30 day default). The lead-posture sandbox block, when one
        // was resolved, joins the same single --settings JSON (a granted review shell's block WINS over a lead-posture one).
        ...workerClaudeSettingsArgs({ settingSources, cleanupPeriodDays: opts.cleanupPeriodDays, sandbox: reviewSandbox || claudeSettingsSandbox, extraSettings: diet.settings }),
        ...(opts.effort ? ['--effort', opts.effort] : []),
        '--output-format', 'stream-json',
        '--verbose',
        '--add-dir', reportsDir,
        ...roleArgs,
        '--model', String(model),
        prompt,
      ],
      env,
      allowedTools,
    };
  }

  // codex
  const codexLaunchHealth = require('../codex-launch-health');
  // the per-worker Codex catalog path, resolved by the caller (delegate-worker.js
  // / worker-continuation.js) via codex-worker-model-catalog.js's shared write helper. Null for
  // every other lane -> the argv stays byte-identical to today.
  const providerArgs = codexLaunchHealth.codexWorkerProviderArgs({ proxyPort: port, alias, model, modelCatalogPath: opts.modelCatalogPath || null });
  // (a amendment): `codex exec -s workspace-write`
  // sandboxes writes to the worktree only, so a report path under <dataDir>/worker-reports/
  // (outside the worktree) is denied.
  // `--add-dir <reportsDir>` makes the reports directory writable; `--output-last-message
  // <reportsDir>/<id>.last.md` is the belt-and-suspenders fallback getWorkerStatus
  // report_source) reads when the report file itself never lands (also covers the #24214
  // apply_patch --add-dir gap). reportsDir/id are derived from reportPath, the same value
  // delegate-worker.js's _reportPathForSession() already computed -- no new opt fields.
  const reportsDir = path.dirname(reportPath);
  const reportId = path.basename(reportPath, '.md');
  // diet (argv side): see lib/worker-context-policy.js.
  const codexDiet = workerPromptDietArgs('codex');
  return {
    cmd: 'codex',
    args: [
      // a review worker runs `-s read-only` and gets NO `--add-dir <reportsDir>` -- it
      // physically cannot write into the workspace. `--output-last-message` stays: the Codex
      // CLI process writes that file outside the sandbox, and CTM already reports it as
      // report_source: 'last_message'. Everything after this point is identical to today.
      ...(workerProfile === 'review'
        ? ['exec', '--skip-git-repo-check', '--json', '-s', 'read-only', '--output-last-message', path.join(reportsDir, `${reportId}.last.md`)]
        : ['exec', '--skip-git-repo-check', '--json', '-s', 'workspace-write', '--add-dir', reportsDir, '--output-last-message', path.join(reportsDir, `${reportId}.last.md`)]),
      // Prompt diet: the headless worker otherwise inherits the user's full
      // ~/.codex/config.toml MCP server set — a large tool-definition load whose context cost can
      // exhaust a provider quota. `-c mcp_servers={}` empties the table for this run
      // only (dotted-path config override, TOML-parsed value, verified against `codex
      // --version` 0.155.1: `codex debug models -c 'mcp_servers={}'` succeeds with no
      // network needed, while a deliberately malformed value for the same key fails fast
      // with "invalid type: string ..., expected a map" -- confirming the flag is parsed
      // as a map assignment to the whole mcp_servers key, not a per-server override).
      '-c', 'mcp_servers={}',
      // + exactly the doors this worker was mounted with
      // (ctm-chrome under `browser: true`, ctm-probe always) come back as dotted `mcp_servers.<door>.*`
      // keys AFTER the pin above — it clears the table, these keys re-add ONLY those doors.
      ...workerCodexDoorArgs(opts),
      // `mcp_servers={}` does not reach Codex's built-in `codex_apps` connector server (the
      // ChatGPT apps directory: Sites, GitHub, Google Drive, Gmail, ...). Live capture (D3)
      // through a local stub: 256 tool defs / 342 KB per request with it, 13 / 46 KB with
      // `--disable apps` (`-c features.apps=false`, documented in `codex exec --help`; the
      // `POST /ps/mcp` connector fetch stops too). A worker never needs those connectors.
      '--disable', 'apps',
      // the fixed multi-agent deny -- a worker is a leaf, so the spawn_agent tool family stays
      // off whatever the profile says. Sits next to the codex_apps connector diet above.
      ...codexWorkerDenyArgs(),
      // the lead posture's network pin. The worker already runs
      // `-s workspace-write`; this override only says whether that sandbox lets the
      // network through, matching the lead (absent posture -> no override, today's argv).
      ...codexArgs,
      // (review): harmless when ~/.codex is not a symlink; matches the verified launcher
      // behavior for the case it is (delegate-worker.js's createWorkerSession() refuses the
      // create with `codex_home_symlinked` BEFORE reaching here unless the real
      // ~/.codex/config.toml already sets this at the top level -- this flag is belt-and-
      // suspenders for that already-verified host state, not a substitute for the check).
      '-c', 'allow_symlinked_codex_home=true',
      ...codexDiet.codexConfig,
      ...providerArgs,
      ...(opts.resumeSessionId ? ['resume', String(opts.resumeSessionId), prompt] : [prompt]),
    ],
    env: {
      CTM_WORKER_AGENT: agent,
      CTM_WORKER_TOKEN: token,
    },
  };
}

// taken at the EXPORT boundary rather than inside either builder.
//
// Why wrappers: both `resolveCreateLaunchParams` and `resolveWorkerLaunchParams` are baselined
// functions in lint/function-size-baseline.json (510 / 219 own-lines), and the export view fails any
// baselined function that grows at all.
// Their bodies therefore stay byte-identical to HEAD and the wiring lines (tmp overlay and
// worker compaction env) live here:
//
//   * every branch of `resolveWorkerLaunchParams` returns `env` on the result object (claude/codex/dsh),
//     and nothing in a result is derived from `env` after it is built — the branches build `env` and
//     then return it, so overlaying the returned object is equivalent to overlaying before the return;
//   * `resolveCreateLaunchParams` RETURNS the same `env` object it spreads (the const at the top of
//     its env phase; the sandbox branch deletes its keys and re-assigns into that same object), and
//     nothing inside it reads `env.TMPDIR`/`TMP`/`TEMP`/`CTM_WORKER_TMPDIR` — `buildTelemetryEnv` and
//     `buildClaudeRendererLaunchEnv` (agent-presets.js) never touch them.
//
// The unwrapped builders stay reachable in-file only (nothing in this module calls them), so no
// caller can skip the overlay by accident; the module's public names are the wrapped pair.

// name the worker's private root and point its env at it (pure — no fs; the directory
// itself is created on the create path below).
//
// (worker auto-compact window pin): the SECOND overlay, applied LAST so it wins over
// anything the worker would otherwise inherit. Background: the CLI derives a much larger context
// window for a model id it does not recognise than CTM intends, so delegated workers stopped
// auto-compacting whenever CTM left the window unset (see
// lib/worker-context-policy.js#WORKER_CONTEXT_POLICY for the census). CTM never set the window,
// so the CLI's own default decided it. `workerCompactionArgs('claude').env` now always carries
// `CLAUDE_CODE_AUTO_COMPACT_WINDOW=<policy window>`, and overlaying it here — after the tmp
// overlay, on the object the create AND the resume paths both return — means a CLI default, a
// parent/lead env or a `.ctm.json` value can never change a worker's window again:
//   * `prepared.js` spawns with `{ ...process.env, ...launch.env }`, so this key overrides an
//     inherited `CLAUDE_CODE_AUTO_COMPACT_WINDOW` (e.g. a lead's 600000) exactly like the
//     project env does;
//   * it is gated on the resolved `cmd`, so only a Claude worker launch gets it — a Codex
//     worker keeps its catalog, a dsh worker its ACP params, and NO lead path runs through
//     this function (`resolveCreateLaunchParams` is a separate builder, untouched).
// The two builder bodies above stay byte-identical to HEAD for the function-size ratchet; the
// wiring lives here for the same reason the tmp overlay does.
function resolveWorkerLaunchParamsWithTmp(opts = {}) {
  const out = resolveWorkerLaunchParams(opts);
  if (out && out.env) {
    Object.assign(out.env, workerTmpOverlayFor(opts.reportPath, opts.agent));
    if (out.cmd === 'claude') Object.assign(out.env, workerCompactionArgs('claude').env);
  }
  return out;
}

// the win32 launch plan goes through the seam. A bare agent name (`claude`,
// `codex`) becomes an absolute `.exe` path, or -- for a `.cmd`/`.bat` shim -- the
// `%ComSpec% /d /s /c …` line with `verbatim: true`; the shell default already came from
// `defaultSessionShell` inside the builder, and a path that is ALREADY absolute (the PowerShell
// default, a caller's own path) is not looked up again.
//
// It lives in the wrapper, not the builder, for the same reason the tmp overlay does: the builder is
// a baselined function (lint/function-size-baseline.json) whose body may not grow. POSIX never enters
// this branch, so its launch plan is byte-identical to before.

// Follow-up: Win32 agent CLIs are commonly installed as
// `.cmd` shims — `packages/ctm/lib/agent-cli-cache.js` resolves `codex` to `<prefix>\codex.CMD`
// through PATHEXT — and `resolveCreateLaunchParams` hands that ABSOLUTE path straight through.
// CreateProcess cannot run a batch file, so an absolute `.cmd`/`.bat` must reach the same
// `%ComSpec% /d /s /c …` wrapper a bare name gets. That wrapper (with `cmd.exe`, `/d /s /c` and the
// verbatim flag) now lives in the seam's own `resolveCommand` (packages/shared/platform/shell.js), which takes
// an absolute path directly: the wrapper rule is no longer duplicated here, so an absolute `.cmd`
// path is wrapped and an absolute `.exe` path returns unchanged, from one place.
function resolveWindowsLaunchPlan(out, ctx) {
  if (!out || (ctx?.platform ?? process.platform) !== 'win32') return out;
  if (typeof out.cmd !== 'string' || out.cmd === '') return out;
  const args = Array.isArray(out.args) ? out.args : [];
  // `resolveCommand` handles both shapes: an already-absolute path (a resolved shim or `.exe`) is used
  // as-is, and a bare name is resolved through the seam's PATH lookup.
  const resolved = resolveCommand(out.cmd, args, {
    platform: 'win32', env: ctx.seamEnv, fs: ctx.seamFs,
  });
  out.cmd = resolved.file;
  out.args = resolved.args;
  // The plan carries `verbatim: true` only when the seam wrapped the command in cmd.exe (the caller
  // must then pass windowsVerbatimArguments); an unwrapped path leaves the key absent, exactly as the
  // old "already absolute" early return did.
  if (resolved.verbatim === true) out.verbatim = true;
  return out;
}

// create/validate the root the builder named, immediately before spawn. A throw propagates —
// the create rolls back (prepared.js:428/450 -> delegate-worker.js:581/585 map it to
// `session_setup_failed`) rather than falling back to the host TMPDIR ("fail closed").
function resolveCreateLaunchParamsWithTmp(ctx) {
  const out = resolveCreateLaunchParams(ctx);
  if (out && out.env) applyWorkerTmpRoot(out.env);
  resolveWindowsLaunchPlan(out, ctx);
  return out;
}

module.exports = {
  // The wrapped pair: the public names every caller (server/init/03.js:420's split re-export, the
  // session-create helpers) reaches through, so the overlay cannot be skipped.
  resolveCreateLaunchParams: resolveCreateLaunchParamsWithTmp,
  resolveWorkerLaunchParams: resolveWorkerLaunchParamsWithTmp,
  applyWorkerTmpRoot,
  buildWorkerPrompt,
  DEFAULT_CLAUDE_ALLOWED_TOOLS,
  REVIEW_CLAUDE_ALLOWED_TOOLS,
  REVIEW_CLAUDE_SHELL_ALLOWED_TOOLS,
  DEFAULT_MAX_TURNS,
  buildOwnedEditRules,
  absEditRule,
  workerScratchRoot,
  claudeCliVersion,
};
