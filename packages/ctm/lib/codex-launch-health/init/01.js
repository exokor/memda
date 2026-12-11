'use strict';
const S = require('../state');
const parseToml = require('../parts/01-parse-toml');
const MCP_FAILURE_SETTING = 'codex_mcp_launch_failures_v1';
const MCP_READINESS_PROBE_TIMEOUT_MS = 300;




{ const __split_t = require('../../codex-tui-thread-tools'); S.applyCodexTuiThreadToolExclusion = __split_t.applyCodexTuiThreadToolExclusion; } // codex_tui thread tools are removed from every Codex launch


S.MCP_FAILURE_TTL_MS = 10 * 60 * 1000;
// startup_failed (connection-refused / "failed to start", classified below at:266ish) gets its
// OWN, shorter quarantine TTL than the auth-class failures above. A down gateway is often back
// within a few minutes (restart, redeploy), so re-attempting it every 10min like an auth failure
// wastes a launch on a server that likely recovered; 5min balances "give the infra time to come
// back" against "don't hang every session behind a server that's actually fine again."
S.QUARANTINE_TTL_STARTUP_MS = 5 * 60 * 1000;
// The launch-readiness gate's default HTTP probes are bounded to
// 300ms so a dead/absent gateway or memda process never turns a single probe round into a slow
// launch — same budget as server.js's fetchMcpGatewayStatus().





S.PROTECTED_MCP_SERVERS = new Set(['memda']);




// A Codex LEAD calls Memda's MCP tools
// as direct function calls instead of invoking them from inside a code-mode `exec` script, so a
// long `memda_worker_wait` is a real client-side MCP call the client can hold. The key lives
// under `[features.code_mode]` (`features.code_mode.direct_only_tool_namespaces`, verified on
// codex-cli 0.162.1). Codex WORKERS never carry it -- they are denied memda_worker_wait anyway.
S.CODEX_LEAD_DIRECT_TOOL_ARGS = Object.freeze(['-c', 'features.code_mode.direct_only_tool_namespaces=["mcp__memda"]']);

// Revised: the
// whole-namespace pair above puts ALL 96 Memda tool schemas up front on every lead call (~244k
// prompt chars). Only the three long-blocking waits NEED to be direct client-side MCP calls, so a
// lead launch instead SPLITS the server: the `memda` entry hides the waits (`disabled_tools`) and
// a second `memda-wait` entry exposes exactly them (`enabled_tools`), while its own namespace
// `mcp__memda_wait` is what stays direct and every other Memda tool defers (measured ~128k).
// Identity is per-process env, so the second stdio proxy clones the `memda` entry's env_vars.
S.CODEX_LEAD_WAIT_TOOLS = Object.freeze(['memda_worker_wait', 'memda_landing_wait', 'memda_session_ask_wait']);
S.CODEX_LEAD_WAIT_SERVER = 'memda-wait';
S.CODEX_LEAD_WAIT_NAMESPACE = 'mcp__memda_wait';
// Default ON in source (boolFlag(name, true) in parts/01-parse-toml.js) -- '0' restores today's
// whole-namespace pair exactly. A flag NAME constant, never an env-file registration.
S.CODEX_LEAD_WAIT_SPLIT_FLAG = 'CTM_CODEX_LEAD_WAIT_SPLIT';
S.CODEX_LEAD_WAIT_DIRECT_ARGS = Object.freeze(['-c', 'features.code_mode.direct_only_tool_namespaces=["mcp__memda_wait"]']);

// Process-lifetime dedup for the re-auth warn line below — one CTM process can feed
// this function output from many sessions/launches, and re-warning on every batch for a
// server that's been down for an hour would just be noise; one line per server per process
// run is enough to point the user at the fix once.
S._reauthWarnedThisProcess = new Set();

S.nextSkillRepairAt = 0;
S.lastSkillRepairSignature = '';

S.__module.exports = {
  MCP_FAILURE_SETTING,
  MCP_FAILURE_TTL_MS: S.MCP_FAILURE_TTL_MS,
  QUARANTINE_TTL_STARTUP_MS: S.QUARANTINE_TTL_STARTUP_MS,
  MCP_READINESS_PROBE_TIMEOUT_MS,
  CODEX_LEAD_DIRECT_TOOL_ARGS: S.CODEX_LEAD_DIRECT_TOOL_ARGS,
  CODEX_LEAD_WAIT_TOOLS: S.CODEX_LEAD_WAIT_TOOLS,
  CODEX_LEAD_WAIT_SERVER: S.CODEX_LEAD_WAIT_SERVER,
  CODEX_LEAD_WAIT_NAMESPACE: S.CODEX_LEAD_WAIT_NAMESPACE,
  CODEX_LEAD_WAIT_SPLIT_FLAG: S.CODEX_LEAD_WAIT_SPLIT_FLAG,
  CODEX_LEAD_WAIT_DIRECT_ARGS: S.CODEX_LEAD_WAIT_DIRECT_ARGS,
  buildCodexLeadWaitSplitArgs: parseToml.buildCodexLeadWaitSplitArgs,
  applyCodexLeadDirectToolArgs: parseToml.applyCodexLeadDirectToolArgs,
  applyLearnedMcpFailureOverrides: parseToml.applyLearnedMcpFailureOverrides,
  applyMissingMcpEnvOverrides: parseToml.applyMissingMcpEnvOverrides,
  applyCodexHttpTransportOverride: parseToml.applyCodexHttpTransportOverride,
  codexWorkerProviderArgs: parseToml.codexWorkerProviderArgs,
  codexProxyProviderArgs: parseToml.codexProxyProviderArgs,
  extractCodexMcpFailures: parseToml.extractCodexMcpFailures,
  mcpReadinessGate: parseToml.mcpReadinessGate,
  parseCodexMcpServers: parseToml.parseCodexMcpServers,
  prepareCodexLaunch: parseToml.prepareCodexLaunch,
  recordCodexMcpFailuresFromOutput: parseToml.recordCodexMcpFailuresFromOutput,
  remediationForFailure: parseToml.remediationForFailure,
  describeDisabledMcpServers: parseToml.describeDisabledMcpServers,
  validateAndRepairCodexSkillCache: parseToml.validateAndRepairCodexSkillCache,
  _internals: {
    _resetCodexLaunchHealthState: parseToml._resetCodexLaunchHealthState,
    argsContainCodexModelProviderOverride: parseToml.argsContainCodexModelProviderOverride,
    applyCodexHttpTransportOverride: parseToml.applyCodexHttpTransportOverride,
    applyMissingMcpEnvOverrides: parseToml.applyMissingMcpEnvOverrides,
    CODEX_LEAD_DIRECT_TOOL_ARGS: S.CODEX_LEAD_DIRECT_TOOL_ARGS,
    CODEX_LEAD_WAIT_TOOLS: S.CODEX_LEAD_WAIT_TOOLS,
    CODEX_LEAD_WAIT_SERVER: S.CODEX_LEAD_WAIT_SERVER,
    CODEX_LEAD_WAIT_NAMESPACE: S.CODEX_LEAD_WAIT_NAMESPACE,
    CODEX_LEAD_WAIT_SPLIT_FLAG: S.CODEX_LEAD_WAIT_SPLIT_FLAG,
    CODEX_LEAD_WAIT_DIRECT_ARGS: S.CODEX_LEAD_WAIT_DIRECT_ARGS,
    buildCodexLeadWaitSplitArgs: parseToml.buildCodexLeadWaitSplitArgs,
    applyProjectTrustOverride: parseToml.applyProjectTrustOverride,
    argsContainProjectTrustOverride: parseToml.argsContainProjectTrustOverride,
    codexHttpTransportConfigArgs: parseToml.codexHttpTransportConfigArgs,
    codexSkillRepairRoots: parseToml.codexSkillRepairRoots,
    defaultMcpGatewayProbe: parseToml.defaultMcpGatewayProbe,
    defaultMemdaReadinessProbe: parseToml.defaultMemdaReadinessProbe,
    mcpGatewayPortForProbe: parseToml.mcpGatewayPortForProbe,
    quarantineTtlForReason: parseToml.quarantineTtlForReason,
    shouldAutoDisableFailure: parseToml.shouldAutoDisableFailure,
    codexHome: parseToml.codexHome,
    codexProjectTrustConfigArg: parseToml.codexProjectTrustConfigArg,
    parseSkillDescription: parseToml.parseSkillDescription,
    parseSkillMd: parseToml.parseSkillMd,
    replaceSkillDescription: parseToml.replaceSkillDescription,
    sanitizeFailureSample: parseToml.sanitizeFailureSample,
    shortenDescription: parseToml.shortenDescription,
    skillRepairRetryDelayMs: parseToml.skillRepairRetryDelayMs,
    skillRepairScanSignature: parseToml.skillRepairScanSignature,
  },
};