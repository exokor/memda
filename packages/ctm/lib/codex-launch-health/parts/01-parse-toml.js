'use strict';
const S = require('../state');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { homeDir } = require('@memda/shared/platform/fs-path.js');
const { commandStem } = require('../../sanitize-openai-auth');
const { boolFlag, createEnvFlags } = require('../../env-flags');
const MCP_FAILURE_SETTING = 'codex_mcp_launch_failures_v1';
const MCP_READINESS_PROBE_TIMEOUT_MS = 300;
const MCP_GATEWAY_HEALTHZ_PATH = '/_healthz';
const MEMDA_HEALTHZ_PATH = '/healthz';
const SKILL_DESCRIPTION_MAX = 1024;
const SKILL_DESCRIPTION_REPAIR_TARGET = 640;
const PROJECT_TRUST_ENV = 'CTM_CODEX_PROJECT_TRUST';
const HTTP_TRANSPORT_ENV = 'CTM_CODEX_HTTP_TRANSPORT';
const HTTP_TRANSPORT_PROVIDER_ID = 'ctm-openai-https';



// One executable-stem rule, so a resolved win32 `codex.CMD` is still codex.
function isCodexCommand(cmd) {
  return commandStem(cmd) === 'codex';
}

function codexHome(options = {}) {
  return options.codexHome
    || options.env?.CODEX_HOME
    || process.env.CODEX_HOME
    || path.join(options.homeDir || homeDir() || '', '.codex');
}

function readText(filePath) {
  try { return fs.readFileSync(filePath, 'utf8'); } catch { return ''; }
}

function parseTomlDottedKeySegments(value) {
  const src = String(value || '');
  const segments = [];
  let i = 0;
  const skipWs = () => {
    while (i < src.length && /\s/.test(src[i])) i += 1;
  };
  while (i < src.length) {
    skipWs();
    if (i >= src.length) break;
    const quote = src[i] === '"' || src[i] === "'" ? src[i++] : '';
    if (quote) {
      let segment = '';
      let closed = false;
      while (i < src.length) {
        const ch = src[i++];
        if (quote === '"' && ch === '\\' && i < src.length) {
          segment += src[i++];
          continue;
        }
        if (ch === quote) {
          closed = true;
          break;
        }
        segment += ch;
      }
      if (!closed) return null;
      segments.push(segment);
    } else {
      const start = i;
      while (i < src.length && src[i] !== '.') i += 1;
      const segment = src.slice(start, i).trim();
      if (!segment) return null;
      segments.push(segment);
    }
    skipWs();
    if (i >= src.length) break;
    if (src[i] !== '.') return null;
    i += 1;
  }
  return segments.length ? segments : null;
}

function parseTomlTableHeader(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed.startsWith('[')) return null;
  const isArray = trimmed.startsWith('[[');
  const openLen = isArray ? 2 : 1;
  const closeLen = isArray ? 2 : 1;
  let quote = '';
  let escaped = false;
  let end = -1;
  for (let i = openLen; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (quote) {
      if (quote === '"' && escaped) {
        escaped = false;
        continue;
      }
      if (quote === '"' && ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (isArray ? (ch === ']' && trimmed[i + 1] === ']') : ch === ']') {
      end = i;
      break;
    }
  }
  if (end < 0) return null;
  const rest = trimmed.slice(end + closeLen).trim();
  if (rest && !rest.startsWith('#')) return null;
  const segments = parseTomlDottedKeySegments(trimmed.slice(openLen, end));
  return segments ? { segments, isArray } : null;
}

function stripTomlComment(value) {
  const src = String(value || '');
  let quote = '';
  let escaped = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (quote === '"' && escaped) {
        escaped = false;
        continue;
      }
      if (quote === '"' && ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#') return src.slice(0, i).trim();
  }
  return src.trim();
}

function parseTomlScalar(value) {
  const raw = stripTomlComment(value);
  if (/^(true|false)$/i.test(raw)) return raw.toLowerCase() === 'true';
  const quoted = raw.match(/^"((?:\\.|[^"])*)"$/) || raw.match(/^'([^']*)'$/);
  if (quoted) {
    try { return JSON.parse(raw); } catch { return quoted[1]; }
  }
  if (raw.startsWith('[') && raw.endsWith(']')) {
    const body = raw.slice(1, -1);
    const items = [];
    let current = '';
    let quote = '';
    let escaped = false;
    for (let i = 0; i < body.length; i += 1) {
      const ch = body[i];
      if (quote) {
        current += ch;
        if (quote === '"' && escaped) {
          escaped = false;
          continue;
        }
        if (quote === '"' && ch === '\\') {
          escaped = true;
          continue;
        }
        if (ch === quote) quote = '';
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        current += ch;
        continue;
      }
      if (ch === ',') {
        if (current.trim()) items.push(parseTomlScalar(current.trim()));
        current = '';
      } else {
        current += ch;
      }
    }
    if (current.trim()) items.push(parseTomlScalar(current.trim()));
    return items;
  }
  return raw;
}

function parseCodexMcpServers(configText) {
  const servers = new Map();
  let current = null;
  let nested = '';
  for (const rawLine of String(configText || '').split(/\r?\n/)) {
    const header = parseTomlTableHeader(rawLine);
    if (header) {
      if (header.segments[0] === 'mcp_servers' && header.segments[1]) {
        current = header.segments[1];
        nested = header.segments.slice(2).join('.');
        if (!servers.has(current)) servers.set(current, { name: current });
      } else {
        current = null;
        nested = '';
      }
      continue;
    }
    if (!current) continue;
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = trimmed.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.*)$/);
    if (!match) continue;
    const server = servers.get(current);
    const key = nested ? `${nested}.${match[1]}` : match[1];
    const value = parseTomlScalar(match[2]);
    if (key === 'enabled') server.enabled = value !== false;
    if (key === 'url') server.url = String(value || '');
    if (key === 'command') server.command = String(value || '');
    if (key === 'type') server.type = String(value || '');
    if (key === 'args') server.args = Array.isArray(value) ? value : [];
    if (key === 'bearer_token_env_var') server.bearerTokenEnvVar = String(value || '');
    // The split builder clones `env_vars` (caller identity is per-process env, so
    // the second `memda-wait` stdio proxy must forward the SAME names) and must NOT fight an
    // owner's own tool filter, so both filter keys are captured too. Every existing field unchanged.
    if (key === 'env_vars') server.envVars = Array.isArray(value) ? value.map((item) => String(item)) : [];
    if (key === 'enabled_tools') server.enabledTools = Array.isArray(value) ? value : [];
    if (key === 'disabled_tools') server.disabledTools = Array.isArray(value) ? value : [];
    if (nested === 'http_headers') server.hasHttpHeaders = true;
    if (nested === 'env') server.hasEnv = true;
  }
  return Array.from(servers.values()).map((server) => ({
    ...server,
    enabled: server.enabled !== false,
    transport: server.url ? 'http' : 'stdio',
  }));
}

function codexMcpConfigPath(options = {}) {
  if (typeof options === 'string') {
    return path.join(codexHome({ homeDir: options }), 'config.toml');
  }
  return path.join(codexHome(options), 'config.toml');
}

function readCodexMcpServers(options = {}) {
  return parseCodexMcpServers(readText(codexMcpConfigPath(options)));
}

function stripAnsi(value) {
  return String(value || '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

function extractCodexMcpFailures(text) {
  // Cheap prefilter: both failure patterns below REQUIRE the literal "MCP" token ("...MCP server is
  // not logged in", "MCP client for..."), so when a codex output batch contains no "mcp" at all \u2014 the
  // overwhelming common case, and this runs on every codex output-detection batch \u2014 skip the whole
  // stripAnsi allocation + two matchAll passes over the chunk. A necessary-condition gate: codex emits
  // these failure lines as plain text (the word MCP is not per-character colored), so a raw scan is safe.
  if (!text || !/mcp/i.test(text)) return [];
  const clean = stripAnsi(text).replace(/\u00a0/g, ' ');
  const out = [];
  const seen = new Set();
  const push = (server, reason, sample) => {
    const name = String(server || '').trim();
    if (!name || seen.has(`${name}:${reason}`)) return;
    seen.add(`${name}:${reason}`);
    out.push({ server: name, reason, sample: sanitizeFailureSample(sample) });
  };
  for (const match of clean.matchAll(/The\s+([\w.-]+)\s+MCP server is not logged in\.[^\n\r]*/gi)) {
    push(match[1], 'not_logged_in', match[0]);
  }
  for (const match of clean.matchAll(/MCP client for\s+[`'"]?([^`'":]+)[`'"]?\s+failed to start:([^\n\r]*(?:\n[^\n\r]*){0,2})/gi)) {
    const body = match[2] || '';
    let reason = 'startup_failed';
    if (/Environment variable\s+[A-Za-z_][A-Za-z0-9_]*\s+.*not set|missing\s+(?:required\s+)?(?:environment variable|env var)/i.test(body)) reason = 'missing_env';
    else if (/OAuth token refresh failed|Token request failed/i.test(body)) reason = 'oauth_token_refresh_failed';
    else if (/not logged in/i.test(body)) reason = 'not_logged_in';
    else if (/\b(?:401|403|unauthori[sz]ed|forbidden)\b/i.test(body)) reason = 'auth_failed';
    push(match[1], reason, match[0]);
  }
  return out;
}

function sanitizeFailureSample(value) {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[redacted-key]')
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{8,}\b/g, '[redacted-token]')
    .replace(/\bghp_[A-Za-z0-9_]{8,}\b/g, '[redacted-token]')
    .replace(/\bglpat-[A-Za-z0-9_-]{8,}\b/g, '[redacted-token]')
    .replace(/\b(?:Bearer|token|access_token|refresh_token)\s*[:=]\s*[^,\s;]+/gi, '$1=[redacted]')
    .trim()
    .slice(0, 300);
}

function getFailureState(dbModule) {
  try {
    const value = dbModule?.getSetting?.(MCP_FAILURE_SETTING, {});
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function setFailureState(dbModule, state) {
  try { dbModule?.setSetting?.(MCP_FAILURE_SETTING, state || {}); } catch {}
}

function recordCodexMcpFailuresFromOutput(data, options = {}) {
  const failures = extractCodexMcpFailures(data);
  if (!failures.length || !options.dbModule) return failures;
  const now = options.now || Date.now();
  const state = getFailureState(options.dbModule);
  for (const failure of failures) {
    state[failure.server] = {
      server: failure.server,
      reason: failure.reason,
      sample: failure.sample,
      lastSeenAt: now,
    };
    if (failure.reason === 'oauth_token_refresh_failed' && !S._reauthWarnedThisProcess.has(failure.server)) {
      S._reauthWarnedThisProcess.add(failure.server);
      console.warn(`[codex-mcp] ${failure.server} needs re-auth: codex mcp login ${failure.server}`);
    }
  }
  setFailureState(options.dbModule, pruneFailureState(state, now, options.ttlMs || S.MCP_FAILURE_TTL_MS));
  return failures;
}

function pruneFailureState(state, now = Date.now(), ttlMs = S.MCP_FAILURE_TTL_MS) {
  const out = {};
  for (const [server, failure] of Object.entries(state || {})) {
    const lastSeenAt = Number(failure?.lastSeenAt || 0);
    if (!lastSeenAt || now - lastSeenAt > ttlMs) continue;
    out[server] = failure;
  }
  return out;
}

function isOptionalRemoteMcpServer(server) {
  if (!server || S.PROTECTED_MCP_SERVERS.has(String(server.name || '').toLowerCase())) return false;
  return server.enabled !== false && server.transport === 'http';
}

// The auth classes and startup_failed share one auto-disable predicate but NOT one TTL —
// quarantineTtlForReason() below is the single place that maps a reason to its window, so a
// caller only needs to pass `now` here (not re-derive the TTL itself) to get the right answer.
function quarantineTtlForReason(reason) {
  return String(reason || '') === 'startup_failed' ? S.QUARANTINE_TTL_STARTUP_MS : S.MCP_FAILURE_TTL_MS;
}

// The
// auto-disable machinery above silences a stale MCP server for the user, but a re-auth
// class failure (oauth_token_refresh_failed / not_logged_in / auth_failed) needs a USER
// ACTION to actually clear, not just time passing — `codex mcp login` refreshes the
// credential codex itself will reload on the next turn. Pure/no I/O so callers can attach
// it to any surface (toast, session diagnostic, status payload) without re-deriving the copy.
function remediationForFailure(classification, serverName) {
  const reason = String(classification || '');
  const server = String(serverName || '<server>');
  if (reason === 'oauth_token_refresh_failed' || reason === 'not_logged_in' || reason === 'auth_failed') {
    return `Run \`codex mcp login ${server}\` in a terminal, then start a new turn — codex reloads credentials automatically.`;
  }
  return null;
}

// Single presentation seam for a launch's mcpReport.disabled list — attaches
// remediation (via remediationForFailure above) to each entry and builds the toast/log copy
// once, so callers (server.js's codex launch branch) don't re-derive the shape themselves.
// `disabledRaw` is `[{ server, reason }, ...]` as produced by applyLearnedMcpFailureOverrides.
function describeDisabledMcpServers(disabledRaw) {
  const disabled = (disabledRaw || []).map((item) => ({
    ...item,
    remediation: remediationForFailure(item.reason, item.server),
  }));
  const actionable = disabled.filter((item) => item.remediation)
    .map((item) => ({ server: item.server, reason: item.reason, remediation: item.remediation }));
  const message = disabled.length
    ? `Skipped stale Codex MCP server${disabled.length === 1 ? '' : 's'} for this launch: ${disabled.map((item) => item.server).join(', ')}`
    : '';
  return { disabled, actionable, message };
}

function shouldAutoDisableFailure(failure, now = Date.now()) {
  const reason = String(failure?.reason || '');
  if (!['not_logged_in', 'oauth_token_refresh_failed', 'auth_failed', 'missing_env', 'startup_failed'].includes(reason)) {
    return false;
  }
  const lastSeenAt = Number(failure?.lastSeenAt || 0);
  if (!lastSeenAt) return false;
  return (Number(now) || Date.now()) - lastSeenAt <= quarantineTtlForReason(reason);
}

function tomlBareKey(value) {
  const text = String(value || '');
  return /^[A-Za-z0-9_-]+$/.test(text)
    ? text
    : JSON.stringify(text);
}

function codexProjectTrustConfigArg(projectPath) { // -c KEY splits on '.', VALUE is TOML
  const resolved = path.resolve(String(projectPath || '').trim());
  return `projects={${JSON.stringify(resolved)}={trust_level="trusted"}}`;
}

function isProjectTrustDisabled(env = process.env) {
  const value = String(env?.[PROJECT_TRUST_ENV] || process.env[PROJECT_TRUST_ENV] || '').trim().toLowerCase();
  return value === '0' || value === 'false' || value === 'no' || value === 'off';
}

function isCodexHttpTransportEnabled(env = process.env) {
  const value = String(env?.[HTTP_TRANSPORT_ENV] || process.env[HTTP_TRANSPORT_ENV] || '').trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'yes' || value === 'on';
}

function codexHttpTransportConfigArgs(providerId = HTTP_TRANSPORT_PROVIDER_ID) {
  const key = tomlBareKey(providerId || HTTP_TRANSPORT_PROVIDER_ID);
  return [
    '-c', `model_provider=${JSON.stringify(providerId || HTTP_TRANSPORT_PROVIDER_ID)}`,
    '-c', `model_providers.${key}.name="OpenAI HTTPS (CTM)"`,
    '-c', `model_providers.${key}.base_url="https://api.openai.com/v1"`,
    '-c', `model_providers.${key}.requires_openai_auth=true`,
    '-c', `model_providers.${key}.supports_websockets=false`,
    '-c', `model_providers.${key}.stream_max_retries=8`,
  ];
}

function argsContainCodexModelProviderOverride(args) {
  const values = Array.isArray(args) ? args : [];
  for (let i = 0; i < values.length; i += 1) {
    const current = String(values[i] || '');
    const next = String(values[i + 1] || '');
    if ((current === '-c' || current === '--config') &&
        (/^model_provider\s*=/.test(next) || /^model_providers\./.test(next))) {
      return true;
    }
    if (/^--config=/.test(current)) {
      const value = current.slice('--config='.length);
      if (/^model_provider\s*=/.test(value) || /^model_providers\./.test(value)) return true;
    }
    if (/^model_provider\s*=/.test(current) || /^model_providers\./.test(current)) return true;
  }
  return false;
}

// The Codex
// worker launch shape — a dedicated `ctm-worker` model_provider pointed at the proxy's
// Responses face for one alias, authenticated by the env-var CTM_WORKER_TOKEN carries.
// Factored so the SAME provider
// block serves a routed LEAD (providerId 'ctm-lead', env CTM_LEAD_TOKEN) too — the lead
// variant omits approval_policy="never" (never forced on a lead) and carries no -m.
// argsContainCodexModelProviderOverride() above already makes
// applyCodexHttpTransportOverride() skip when a model_provider override is present in
// args, so callers that put this BEFORE the HTTPS-transport injector never get a second,
// conflicting model_provider (see argsContainCodexModelProviderOverride test coverage).
function codexProxyProviderArgs({ providerId, name, proxyPort, alias, envKey } = {}) {
  const port = Number(proxyPort);
  if (!Number.isFinite(port) || port <= 0) throw new TypeError('codexProxyProviderArgs: proxyPort required');
  if (!alias || typeof alias !== 'string') throw new TypeError('codexProxyProviderArgs: alias required');
  if (!providerId || typeof providerId !== 'string') throw new TypeError('codexProxyProviderArgs: providerId required');
  if (!envKey || typeof envKey !== 'string') throw new TypeError('codexProxyProviderArgs: envKey required');
  const key = tomlBareKey(providerId);
  const baseUrl = `http://127.0.0.1:${port}/r/${alias}/v1`;
  return [
    '-c', `model_provider=${JSON.stringify(providerId)}`,
    '-c', `model_providers.${key}.name=${JSON.stringify(name || providerId)}`,
    '-c', `model_providers.${key}.base_url="${baseUrl}"`,
    '-c', `model_providers.${key}.wire_api="responses"`,
    '-c', `model_providers.${key}.env_key=${JSON.stringify(envKey)}`,
    '-c', `model_providers.${key}.requires_openai_auth=false`,
  ];
}

// Byte-identical to the earlier shape: the proxy provider block above, then
// approval_policy="never", then -m when a model is given.
// A routed
// chat-translate Codex worker additionally carries `-c model_catalog_json="<abs path>"`,
// placed after approval_policy and before -m. No path (null/absent) leaves the argv
// byte-identical to today; a relative path is a programming error, never a silent no-op.
function codexWorkerProviderArgs({ proxyPort, alias, model, modelCatalogPath = null }) {
  const args = [
    ...codexProxyProviderArgs({ providerId: 'ctm-worker', name: 'ctm-worker', proxyPort, alias, envKey: 'CTM_WORKER_TOKEN' }),
    '-c', 'approval_policy="never"',
  ];
  if (typeof modelCatalogPath === 'string' && modelCatalogPath) {
    if (!path.isAbsolute(modelCatalogPath)) throw new TypeError('modelCatalogPath must be absolute');
    args.push('-c', `model_catalog_json=${JSON.stringify(modelCatalogPath)}`);
  }
  if (model) args.push('-m', String(model));
  return args;
}

function argsUseOssProvider(args) {
  return (Array.isArray(args) ? args : []).some((arg) => {
    const text = String(arg || '');
    return text === '--oss' || text === '--local-provider' || text.startsWith('--local-provider=');
  });
}

function applyCodexHttpTransportOverride(args, options = {}) {
  const originalArgs = Array.isArray(args) ? args.slice() : [];
  if (!isCodexHttpTransportEnabled(options.env)) {
    return { args: originalArgs, added: false, skipped: 'disabled_by_default' };
  }
  if (argsUseOssProvider(originalArgs)) {
    return { args: originalArgs, added: false, skipped: 'oss_provider' };
  }
  if (argsContainCodexModelProviderOverride(originalArgs)) {
    return { args: originalArgs, added: false, skipped: 'already_configured' };
  }
  const providerId = String(options.httpTransportProviderId || HTTP_TRANSPORT_PROVIDER_ID).trim() || HTTP_TRANSPORT_PROVIDER_ID;
  return {
    args: [...codexHttpTransportConfigArgs(providerId), ...originalArgs],
    added: true,
    providerId,
  };
}

// The MCP server entry the whole-namespace split operates on. Not a new env-file
// flag -- just the one Memda server name a lead's paired `memda-wait` proxy is cloned from.
const CODEX_LEAD_MEMDA_SERVER = 'memda';

// The split flag is default ON in source, read through the ONE truthiness parser (lib/env-flags.js).
// Precedence mirrors lib/codex-tui-thread-tools.js: an explicit value on the caller's own env object
// wins (tests, pooled launches); otherwise the CTM process env is the escape hatch -- both parsed by
// the same core, never a second hand-rolled parser (flag-lint forbids raw `process.env.CTM_*` reads
// outside lib/env-flags.js).
function codexLeadWaitSplitEnabled(env) {
  const flag = S.CODEX_LEAD_WAIT_SPLIT_FLAG;
  const raw = env && Object.prototype.hasOwnProperty.call(env, flag) ? env[flag] : undefined;
  if (raw !== undefined && String(raw).trim() !== '') return createEnvFlags({ env, warn: () => {} }).boolFlag(flag, true);
  return boolFlag(flag, true);
}

/** The parsed `[mcp_servers."memda"]` entry (or null) out of an already-read server list. */
function findMemdaMcpServer(servers) {
  const list = Array.isArray(servers) ? servers : [];
  return list.find((server) => String(server?.name || '') === CODEX_LEAD_MEMDA_SERVER) || null;
}

// Build
// the `-c` argv fragment that keeps ONLY the three long-blocking waits DIRECT. It hides them on the
// `memda` entry (`disabled_tools`), then clones the entry's transport into a second `memda-wait`
// server that exposes exactly them (`enabled_tools`) and is switched on (`enabled=true`). The
// `mcp__memda_wait` namespace then stays direct while every other Memda tool defers. PURE: no I/O,
// no env reads -- the caller passes the parsed entry.
// Skips (asks the caller to fall back to the whole-namespace pair) when there is nothing safe to
// clone: no entry, a disabled entry, an entry with neither transport, or one that already declares
// its OWN tool filter (never fight an owner's `enabled_tools`/`disabled_tools`).
// @param {object|undefined} memdaServer  the parsed `[mcp_servers."memda"]` entry
// @returns {{ args: string[] } | { skipped: string }}
function buildCodexLeadWaitSplitArgs(memdaServer) {
  const server = memdaServer && typeof memdaServer === 'object' ? memdaServer : null;
  if (!server) return { skipped: 'no_memda_server' };
  if (server.enabled === false) return { skipped: 'server_disabled' };
  const isHttp = Boolean(server.url);
  const isStdio = Boolean(server.command);
  if (!isHttp && !isStdio) return { skipped: 'no_transport' };
  if (Array.isArray(server.enabledTools) || Array.isArray(server.disabledTools)) return { skipped: 'already_filtered' };
  const waitTools = JSON.stringify(S.CODEX_LEAD_WAIT_TOOLS);
  const memdaKey = `mcp_servers.${tomlBareKey(CODEX_LEAD_MEMDA_SERVER)}`;
  const waitKey = `mcp_servers.${tomlBareKey(S.CODEX_LEAD_WAIT_SERVER)}`;
  // Quoting (`JSON.stringify`) is byte-for-byte the chrome-door mount shape (lib/chrome-door/mount.js).
  const args = ['-c', `${memdaKey}.disabled_tools=${waitTools}`];
  if (isHttp) {
    args.push('-c', `${waitKey}.url=${JSON.stringify(server.url)}`);
    if (server.bearerTokenEnvVar) args.push('-c', `${waitKey}.bearer_token_env_var=${JSON.stringify(server.bearerTokenEnvVar)}`);
  } else {
    args.push('-c', `${waitKey}.command=${JSON.stringify(server.command)}`);
    args.push('-c', `${waitKey}.args=${JSON.stringify(Array.isArray(server.args) ? server.args : [])}`);
    args.push('-c', `${waitKey}.env_vars=${JSON.stringify(Array.isArray(server.envVars) ? server.envVars : [])}`);
  }
  args.push('-c', `${waitKey}.enabled_tools=${waitTools}`);
  args.push('-c', `${waitKey}.enabled=true`);
  return { args };
}

// The lead-only direct-tool namespace, its own prepareCodexLaunch step so it does not
// depend on the HTTP-transport flag (off by default). A LEAD is the launch that reaches
// prepareCodexLaunch with no model_provider override: every Codex worker already carries one
// (codexWorkerProviderArgs, resolve-launch-params.js), while a routed lead gets its override later
// in provider-process.js's argsTransform. Idempotent: a pair already present is never doubled.
// On a LEAD with the split flag ON and a usable `memda` entry, the waits get their
// own `mcp__memda_wait` namespace (mode 'wait-split'); otherwise today's whole-namespace pair is
// prepended (mode 'whole-namespace'). Either way the direct-only pair stays argv[0..1].
function applyCodexLeadDirectToolArgs(args, options = {}) {
  const originalArgs = Array.isArray(args) ? args.slice() : [];
  if (argsContainCodexModelProviderOverride(originalArgs)) return { args: originalArgs, added: false, skipped: 'worker_provider_override', mode: 'skipped' };
  if (originalArgs.some((value) => String(value).startsWith('features.code_mode.direct_only_tool_namespaces='))) {
    return { args: originalArgs, added: false, skipped: 'already_configured', mode: 'already_configured' };
  }
  const split = codexLeadWaitSplitEnabled(options.env)
    ? buildCodexLeadWaitSplitArgs(findMemdaMcpServer(options.mcpServers))
    : null;
  if (split && split.args) {
    return { args: [...S.CODEX_LEAD_WAIT_DIRECT_ARGS, ...split.args, ...originalArgs], added: true, mode: 'wait-split' };
  }
  return {
    args: [...S.CODEX_LEAD_DIRECT_TOOL_ARGS, ...originalArgs],
    added: true,
    mode: 'whole-namespace',
    skipped: split ? split.skipped : 'flag_off',
  };
}

function argsContainProjectTrustOverride(args, projectPath) {
  const resolved = path.resolve(String(projectPath || '').trim());
  const quoted = JSON.stringify(resolved);
  return (args || []).some((arg) => {
    const text = String(arg || '');
    if (!/projects[.=]/.test(text) || !text.includes('trust_level')) return false; // Dotted or inline form
    return text.includes(quoted) || text.includes(resolved);
  });
}

function applyProjectTrustOverride(args, options = {}) {
  const originalArgs = Array.isArray(args) ? args.slice() : [];
  if (isProjectTrustDisabled(options.env)) {
    return { args: originalArgs, added: false, skipped: 'disabled_by_env' };
  }
  const cwd = String(options.cwd || options.projectPath || '').trim();
  if (!cwd) return { args: originalArgs, added: false, skipped: 'missing_cwd' };
  if (!fs.existsSync(cwd)) return { args: originalArgs, added: false, skipped: 'cwd_missing' };
  if (argsContainProjectTrustOverride(originalArgs, cwd)) {
    return { args: originalArgs, added: false, skipped: 'already_configured' };
  }
  return {
    args: ['-c', codexProjectTrustConfigArg(cwd), ...originalArgs],
    added: true,
    projectPath: path.resolve(cwd),
  };
}

function argsContainMcpOverride(args, serverName) {
  const needle1 = `mcp_servers.${serverName}.enabled`;
  const needle2 = `mcp_servers.${JSON.stringify(serverName)}.enabled`;
  return (args || []).some((arg) => {
    const text = String(arg || '');
    return text.includes(needle1) || text.includes(needle2);
  });
}

function applyLearnedMcpFailureOverrides(args, options = {}) {
  const originalArgs = Array.isArray(args) ? args.slice() : [];
  if (String(options.env?.CTM_CODEX_MCP_AUTO_DISABLE || process.env.CTM_CODEX_MCP_AUTO_DISABLE || '').trim() === '0') {
    return { args: originalArgs, disabled: [], skipped: 'disabled_by_env' };
  }
  const now = options.now || Date.now();
  const failures = pruneFailureState(getFailureState(options.dbModule), now, options.ttlMs || S.MCP_FAILURE_TTL_MS);
  const servers = new Map(readCodexMcpServers(options).map((server) => [server.name, server]));
  const disabled = [];
  const overrides = [];
  for (const [name, failure] of Object.entries(failures)) {
    const server = servers.get(name);
    if (!isOptionalRemoteMcpServer(server) || !shouldAutoDisableFailure(failure, now)) continue;
    if (argsContainMcpOverride(originalArgs, name)) continue;
    overrides.push('-c', `mcp_servers.${tomlBareKey(name)}.enabled=false`);
    disabled.push({ server: name, reason: failure.reason });
  }
  return { args: [...overrides, ...originalArgs], disabled };
}

function missingRequiredMcpEnv(server, env = process.env) {
  const key = String(server?.bearerTokenEnvVar || '').trim();
  if (!key) return '';
  return String(env?.[key] || process.env[key] || '').trim() ? '' : key;
}

function applyMissingMcpEnvOverrides(args, options = {}) {
  const originalArgs = Array.isArray(args) ? args.slice() : [];
  if (String(options.env?.CTM_CODEX_MCP_AUTO_DISABLE || process.env.CTM_CODEX_MCP_AUTO_DISABLE || '').trim() === '0') {
    return { args: originalArgs, disabled: [], skipped: 'disabled_by_env' };
  }
  const disabled = [];
  const overrides = [];
  for (const server of readCodexMcpServers(options)) {
    if (!isOptionalRemoteMcpServer(server)) continue;
    const missingEnv = missingRequiredMcpEnv(server, options.env);
    if (!missingEnv) continue;
    if (argsContainMcpOverride(originalArgs, server.name)) continue;
    overrides.push('-c', `mcp_servers.${tomlBareKey(server.name)}.enabled=false`);
    disabled.push({ server: server.name, reason: 'missing_env', env: missingEnv });
  }
  return { args: [...overrides, ...originalArgs], disabled };
}

function parseSkillMd(content) {
  const match = String(content || '').match(/^(---[^\S\r\n]*(?:\r?\n))([\s\S]*?)(\r?\n---[^\S\r\n]*(?:\r?\n|$))/);
  if (!match) return { ok: false, reason: 'missing_frontmatter' };
  return {
    ok: true,
    frontmatter: match[2],
    bodyOffset: match[0].length,
    opening: match[1],
    closing: match[3],
  };
}

function parseSkillDescription(frontmatter) {
  const lines = String(frontmatter || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const match = lines[i].match(/^description:\s*(.*)$/);
    if (!match) continue;
    const rest = match[1].trim();
    if (/^[>|]/.test(rest)) {
      const block = [];
      for (let j = i + 1; j < lines.length; j += 1) {
        if (lines[j].trim() && !/^\s+/.test(lines[j])) break;
        const value = lines[j].replace(/^\s+/, '');
        if (value) block.push(value);
      }
      return block.join(rest.startsWith('>') ? ' ' : '\n').replace(/\s+/g, ' ').trim();
    }
    return rest.replace(/^['"]|['"]$/g, '').replace(/\s+/g, ' ').trim();
  }
  return '';
}

function shortenDescription(value, limit = SKILL_DESCRIPTION_REPAIR_TARGET) {
  const oneLine = String(value || '').replace(/\s+/g, ' ').trim();
  if (oneLine.length <= limit) return oneLine;
  const slice = oneLine.slice(0, Math.max(0, limit - 1));
  const boundary = slice.lastIndexOf(' ');
  return `${(boundary > 200 ? slice.slice(0, boundary) : slice).trim()}...`;
}

function yamlDoubleQuoted(value) {
  return `"${String(value || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function replaceSkillDescription(content, nextDescription) {
  const parsed = parseSkillMd(content);
  if (!parsed.ok) return null;
  const frontmatter = parsed.frontmatter;
  const body = content.slice(parsed.bodyOffset);
  const lines = frontmatter.split(/\r?\n/);
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const match = line.match(/^description:\s*(.*)$/);
    if (!match) {
      out.push(line);
      continue;
    }
    out.push(`description: ${yamlDoubleQuoted(nextDescription)}`);
    const rest = match[1].trim();
    if (/^[>|]/.test(rest)) {
      while (i + 1 < lines.length && (!lines[i + 1].trim() || /^\s+/.test(lines[i + 1]))) i += 1;
    }
  }
  return parsed.opening + out.join('\n') + parsed.closing + body;
}

function findSkillFiles(root, options = {}) {
  const maxFiles = options.maxFiles || 5000;
  const out = [];
  const stack = [root];
  const seen = new Set();
  while (stack.length && out.length < maxFiles) {
    const dir = stack.pop();
    let real = '';
    try { real = fs.realpathSync(dir); } catch { continue; }
    if (seen.has(real)) continue;
    seen.add(real);
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && entry.name === 'SKILL.md') out.push(full);
      if (out.length >= maxFiles) break;
    }
  }
  return out;
}

function realpathOrSelf(filePath) {
  try { return fs.realpathSync(filePath); } catch { return String(filePath || ''); }
}

function uniqueExistingSkillRoots(roots) {
  const out = [];
  const seen = new Set();
  for (const root of roots || []) {
    if (!root) continue;
    const real = realpathOrSelf(root);
    if (!real || seen.has(real)) continue;
    try { fs.statSync(root); } catch { continue; }
    seen.add(real);
    out.push(root);
  }
  return out;
}

function codexSkillRepairRoots(options = {}) {
  if (options.cacheRoot) return uniqueExistingSkillRoots([options.cacheRoot]);
  const home = codexHome(options);
  return uniqueExistingSkillRoots([
    path.join(home, 'plugins', 'cache'),
    path.join(home, '.tmp', 'plugins'),
  ]);
}

function skillRootSignature(root, options = {}) {
  const files = findSkillFiles(root, options);
  let newest = 0;
  const sample = [];
  for (const filePath of files) {
    let stat;
    try { stat = fs.statSync(filePath); } catch { continue; }
    newest = Math.max(newest, Math.floor(stat.mtimeMs || 0));
    if (sample.length < 120) {
      sample.push(`${path.relative(root, filePath)}:${Math.floor(stat.mtimeMs || 0)}:${stat.size || 0}`);
    }
  }
  return `${realpathOrSelf(root)}:${files.length}:${newest}:${sample.sort().join('|')}`;
}

// The signature walk (findSkillFiles + statSync over the whole skill tree) runs per codex
// launch to DECIDE whether a repair is due. During the restore storm the CALLER passes
// skipSkillRepair so prepareCodexLaunch never reaches here — that whole-tree walk was a
// profiled ~12s boot freeze (realpathSync/readdirSync, off-CPU so it shows as idle).
function skillRepairScanSignature(options = {}) {
  const roots = codexSkillRepairRoots(options);
  const sig = roots.map(root => skillRootSignature(root, options)).sort().join('\n');
  return sig;
}

function validateAndRepairCodexSkillCache(options = {}) {
  if (String(options.env?.CTM_CODEX_SKILL_REPAIR || process.env.CTM_CODEX_SKILL_REPAIR || '').trim() === '0') {
    return { scanned: 0, repaired: [], invalid: [], skipped: 'disabled_by_env' };
  }
  const report = { scanned: 0, repaired: [], invalid: [] };
  for (const cacheRoot of codexSkillRepairRoots(options)) {
    for (const filePath of findSkillFiles(cacheRoot, options)) {
      report.scanned += 1;
      let content = '';
      try { content = fs.readFileSync(filePath, 'utf8'); } catch { continue; }
      const parsed = parseSkillMd(content);
      if (!parsed.ok) {
        report.invalid.push({ filePath, reason: parsed.reason, repairable: false });
        continue;
      }
      const description = parseSkillDescription(parsed.frontmatter);
      if (!description) {
        report.invalid.push({ filePath, reason: 'missing_description', repairable: false });
        continue;
      }
      if (description.length <= (options.maxDescriptionLength || SKILL_DESCRIPTION_MAX)) continue;
      const shortened = shortenDescription(description, options.repairTargetLength || SKILL_DESCRIPTION_REPAIR_TARGET);
      const next = replaceSkillDescription(content, shortened);
      if (!next || next === content) {
        report.invalid.push({ filePath, reason: 'description_too_long', repairable: false, length: description.length });
        continue;
      }
      try {
        const backup = `${filePath}.ctm-bak`;
        if (!fs.existsSync(backup)) fs.writeFileSync(backup, content, 'utf8');
        fs.writeFileSync(filePath, next, 'utf8');
        report.repaired.push({ filePath, reason: 'description_too_long', from: description.length, to: shortened.length });
      } catch (err) {
        report.invalid.push({ filePath, reason: 'repair_failed', repairable: true, error: err.message, length: description.length });
      }
    }
  }
  return report;
}

function skillRepairRetryDelayMs(report, options = {}) {
  if (!report || report.skipped === 'disabled_by_env') return 0;
  const invalid = Array.isArray(report.invalid) ? report.invalid : [];
  if (!invalid.length) return Number.isFinite(options.minRepairIntervalMs) ? options.minRepairIntervalMs : 5 * 60 * 1000;
  const hasRepairableFailure = invalid.some(item => item && item.repairable !== false);
  if (!hasRepairableFailure) return Number.isFinite(options.minRepairIntervalMs) ? options.minRepairIntervalMs : 5 * 60 * 1000;
  return Number.isFinite(options.repairFailureRetryIntervalMs) ? options.repairFailureRetryIntervalMs : 15 * 1000;
}

function prepareCodexLaunch(options = {}) {
  const args = Array.isArray(options.args) ? options.args.slice() : [];
  if (!isCodexCommand(options.cmd)) {
    return {
      args,
      skillReport: null,
      mcpReport: { args, disabled: [] },
      projectTrustReport: { args, added: false, skipped: 'not_codex' },
      transportReport: { args, added: false, skipped: 'not_codex' },
      // -1 distinguishes "this step
      // did not run" (not a codex command) from "ran in 0ms" on the [resume] line.
      timings: { skillWalkMs: -1, cfgMs: -1 },
    };
  }
  const now = options.now || Date.now();
  let skillReport = null;
  // skillWalkMs times the whole-tree SKILL.md walk (skillRepairScanSignature, plus the
  // repair pass when it fires) that runs here whenever skipSkillRepair is false — this is the
  // suspect profiled at ~12s (see the comment above skillRepairScanSignature). -1 means it did
  // not run this launch (the caller passed skipSkillRepair, the normal case during a restore
  // storm), not "ran in 0ms".
  let skillWalkMs = -1;
  if (!options.skipSkillRepair) {
    const _skillWalkStartedAt = Date.now();
    const minRepairIntervalMs = Number.isFinite(options.minRepairIntervalMs) ? options.minRepairIntervalMs : 5 * 60 * 1000;
    const repairSignature = skillRepairScanSignature(options);
    if (!S.nextSkillRepairAt || now >= S.nextSkillRepairAt || repairSignature !== S.lastSkillRepairSignature) {
      skillReport = validateAndRepairCodexSkillCache(options);
      const delay = skillRepairRetryDelayMs(skillReport, { ...options, minRepairIntervalMs });
      S.nextSkillRepairAt = delay > 0 ? now + delay : 0;
      S.lastSkillRepairSignature = repairSignature;
    }
    skillWalkMs = Date.now() - _skillWalkStartedAt;
  }
  // cfgMs times the config.toml read + custom TOML parse chain (project-trust/transport/
  // MCP-env/learned-failure overrides) — this always runs for a codex command, so it is never -1
  // in this branch.
  const _cfgStartedAt = Date.now();
  const projectTrustReport = applyProjectTrustOverride(args, options);
  const noDaemonReport = require('../../codex-no-daemon-arg').applyCodexNoDaemonArg(projectTrustReport.args, options);
  const updatePromptReport = require('../../codex-update-prompt-arg').applyCodexUpdatePromptSuppression(noDaemonReport.args, options);
  // Lead step BEFORE transport -- only a WORKER's model_provider override (pre-plan) means skip.
  // The applier reads the parsed `memda` entry to build the wait-split pairs. The
  // read is the same synchronous config.toml read this function already performs (via
  // applyMissingMcpEnvOverrides/applyLearnedMcpFailureOverrides) -- no new I/O mechanism.
  const leadDirectReport = applyCodexLeadDirectToolArgs(updatePromptReport.args, {
    env: options.env,
    mcpServers: readCodexMcpServers(options),
  });
  const tuiThreadReport = S.applyCodexTuiThreadToolExclusion(leadDirectReport.args, options);
  const transportReport = applyCodexHttpTransportOverride(tuiThreadReport.args, options);
  const missingEnvReport = applyMissingMcpEnvOverrides(transportReport.args, options);
  const learnedMcpReport = applyLearnedMcpFailureOverrides(missingEnvReport.args, options);
  const cfgMs = Date.now() - _cfgStartedAt;
  const mcpReport = {
    args: learnedMcpReport.args,
    disabled: [
      ...(missingEnvReport.disabled || []),
      ...(learnedMcpReport.disabled || []),
    ],
    missingEnv: missingEnvReport,
    learned: learnedMcpReport,
  };
  return {
    args: mcpReport.args, skillReport, mcpReport, projectTrustReport, noDaemonReport, updatePromptReport, transportReport, leadDirectReport, tuiThreadReport,
    timings: { skillWalkMs, cfgMs },
  };
}

function mcpGatewayPortForProbe(env = process.env) {
  const port = Number(env?.MEMDA_MCP_GATEWAY_PORT ?? process.env['MEMDA_MCP_GATEWAY_PORT']);
  return Number.isFinite(port) && port > 0 ? port : 3458;
}

// A bare http GET
// against a well-known health path, bounded to timeoutMs. Deliberately NOT
// server.js:fetchMcpGatewayStatus() itself (that file must not be require()'d from here)
// but the exact same "loud-but-safe" shape: connection-refused, timeout, a
// non-2xx status, or any other error all resolve to `false` rather than rejecting, because a
// dead/absent server answering the readiness gate must never throw out of a probe.
function httpProbeOk({ port, path: probePath, timeoutMs = MCP_READINESS_PROBE_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    if (!Number.isFinite(port) || port <= 0) { resolve(false); return; }
    let settled = false;
    const finish = (ok) => { if (settled) return; settled = true; resolve(ok); };
    let req;
    try {
      req = http.get({ host: '127.0.0.1', port, path: probePath, timeout: timeoutMs }, (res) => {
        res.resume();
        finish(res.statusCode >= 200 && res.statusCode < 300);
      });
    } catch {
      finish(false);
      return;
    }
    req.on('timeout', () => { req.destroy(); finish(false); });
    req.on('error', () => finish(false));
  });
}

function defaultMcpGatewayProbe(options = {}) {
  return httpProbeOk({
    port: mcpGatewayPortForProbe(options.env),
    path: MCP_GATEWAY_HEALTHZ_PATH,
    timeoutMs: options.timeoutMs,
  });
}

function defaultMemdaReadinessProbe(options = {}) {
  return httpProbeOk({
    port: Number(options.memdaPort) || 3457,
    path: MEMDA_HEALTHZ_PATH,
    timeoutMs: options.timeoutMs,
  });
}

// Launch-readiness gate.
// Pure and DI-only: production callers pass no probes and get the two cheap HTTP
// checks above; tests inject fakes and a fake `sleep` so no real timer ever runs. Contract:
//   - never throws (every probe failure resolves to `false`, never rejects the gate itself);
//   - never waits past maxWaitMs (elapsed is checked BEFORE every sleep, so the last round that
//     lands at/after the deadline returns immediately instead of scheduling one more wait);
//   - the healthy path is exactly one probe round with zero added wait: both probes run
//     concurrently via Promise.all, so the round itself costs max(probeGateway, probeMemda), not
//     their sum.
async function mcpReadinessGate({
  probeGateway,
  probeMemda,
  maxWaitMs = 15000,
  pollMs = 1000,
  now = Date.now,
  sleep,
} = {}) {
  const checkGateway = typeof probeGateway === 'function' ? probeGateway : () => defaultMcpGatewayProbe();
  const checkMemda = typeof probeMemda === 'function' ? probeMemda : () => defaultMemdaReadinessProbe();
  const wait = typeof sleep === 'function' ? sleep : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const safeProbe = async (fn) => {
    try { return !!(await fn()); } catch { return false; }
  };
  const round = async () => {
    const [gatewayOk, memdaOk] = await Promise.all([safeProbe(checkGateway), safeProbe(checkMemda)]);
    const failing = [];
    if (!gatewayOk) failing.push('gateway');
    if (!memdaOk) failing.push('memda');
    return failing;
  };
  const startedAt = now();
  let failing = await round();
  if (!failing.length) return { ready: true, waitedMs: 0, failing: [] };
  const boundedMaxWaitMs = Math.max(0, Number(maxWaitMs) || 0);
  for (;;) {
    const elapsed = Math.max(0, now() - startedAt);
    if (elapsed >= boundedMaxWaitMs) return { ready: false, waitedMs: elapsed, failing };
    await wait(Math.max(0, Math.min(Number(pollMs) || 0, boundedMaxWaitMs - elapsed)));
    failing = await round();
    if (!failing.length) return { ready: true, waitedMs: Math.max(0, now() - startedAt), failing: [] };
  }
}

function _resetCodexLaunchHealthState() {
  S.nextSkillRepairAt = 0;
  S.lastSkillRepairSignature = '';
  S._reauthWarnedThisProcess.clear();
}
exports.isCodexCommand = isCodexCommand;
exports.codexHome = codexHome;
exports.readText = readText;
exports.parseTomlDottedKeySegments = parseTomlDottedKeySegments;
exports.parseTomlTableHeader = parseTomlTableHeader;
exports.stripTomlComment = stripTomlComment;
exports.parseTomlScalar = parseTomlScalar;
exports.parseCodexMcpServers = parseCodexMcpServers;
exports.codexMcpConfigPath = codexMcpConfigPath;
exports.readCodexMcpServers = readCodexMcpServers;
exports.stripAnsi = stripAnsi;
exports.extractCodexMcpFailures = extractCodexMcpFailures;
exports.sanitizeFailureSample = sanitizeFailureSample;
exports.getFailureState = getFailureState;
exports.setFailureState = setFailureState;
exports.recordCodexMcpFailuresFromOutput = recordCodexMcpFailuresFromOutput;
exports.pruneFailureState = pruneFailureState;
exports.isOptionalRemoteMcpServer = isOptionalRemoteMcpServer;
exports.quarantineTtlForReason = quarantineTtlForReason;
exports.remediationForFailure = remediationForFailure;
exports.describeDisabledMcpServers = describeDisabledMcpServers;
exports.shouldAutoDisableFailure = shouldAutoDisableFailure;
exports.tomlBareKey = tomlBareKey;
exports.codexProjectTrustConfigArg = codexProjectTrustConfigArg;
exports.isProjectTrustDisabled = isProjectTrustDisabled;
exports.isCodexHttpTransportEnabled = isCodexHttpTransportEnabled;
exports.codexHttpTransportConfigArgs = codexHttpTransportConfigArgs;
exports.argsContainCodexModelProviderOverride = argsContainCodexModelProviderOverride;
exports.codexProxyProviderArgs = codexProxyProviderArgs;
exports.codexWorkerProviderArgs = codexWorkerProviderArgs;
exports.argsUseOssProvider = argsUseOssProvider;
exports.applyCodexHttpTransportOverride = applyCodexHttpTransportOverride;
exports.buildCodexLeadWaitSplitArgs = buildCodexLeadWaitSplitArgs;
exports.applyCodexLeadDirectToolArgs = applyCodexLeadDirectToolArgs;
exports.argsContainProjectTrustOverride = argsContainProjectTrustOverride;
exports.applyProjectTrustOverride = applyProjectTrustOverride;
exports.argsContainMcpOverride = argsContainMcpOverride;
exports.applyLearnedMcpFailureOverrides = applyLearnedMcpFailureOverrides;
exports.missingRequiredMcpEnv = missingRequiredMcpEnv;
exports.applyMissingMcpEnvOverrides = applyMissingMcpEnvOverrides;
exports.parseSkillMd = parseSkillMd;
exports.parseSkillDescription = parseSkillDescription;
exports.shortenDescription = shortenDescription;
exports.yamlDoubleQuoted = yamlDoubleQuoted;
exports.replaceSkillDescription = replaceSkillDescription;
exports.findSkillFiles = findSkillFiles;
exports.realpathOrSelf = realpathOrSelf;
exports.uniqueExistingSkillRoots = uniqueExistingSkillRoots;
exports.codexSkillRepairRoots = codexSkillRepairRoots;
exports.skillRootSignature = skillRootSignature;
exports.skillRepairScanSignature = skillRepairScanSignature;
exports.validateAndRepairCodexSkillCache = validateAndRepairCodexSkillCache;
exports.skillRepairRetryDelayMs = skillRepairRetryDelayMs;
exports.prepareCodexLaunch = prepareCodexLaunch;
exports.mcpGatewayPortForProbe = mcpGatewayPortForProbe;
exports.httpProbeOk = httpProbeOk;
exports.defaultMcpGatewayProbe = defaultMcpGatewayProbe;
exports.defaultMemdaReadinessProbe = defaultMemdaReadinessProbe;
exports.mcpReadinessGate = mcpReadinessGate;
exports._resetCodexLaunchHealthState = _resetCodexLaunchHealthState;
