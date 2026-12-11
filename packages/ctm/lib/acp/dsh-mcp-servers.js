'use strict';

// Step A (the MCP half).
//
// CTM's ONE normalized MCP server shape (lib/mcp-annotations.js `parseJsonMcpServers`:
// `{name, command, args, env, url, type}`) -> the ACP `mcpServers` entries a dsh (`--profile acp`)
// child accepts on `session/new` / `session/resume` (lib/acp/acp-client.js takes them already).
//
// dsh validates the list itself before it publishes the tools (the rules below were read out of the
// packed 0.2.1-rc.2 build's `resolveMcpConfigs`).
//
//   * a stdio entry is one WITHOUT a `type` key, and its `command` MUST be absolute --
//     `if (!("type" in server)) { if (!isAbsolute(server.command)) throw new AcpMcpConfigError(
//     \`mcpServers[${index}].command must be an absolute path\`) }`;
//   * `http` is the only other accepted `type`; any other transport (including `sse`) throws
//     `mcpServers[i] transport <type> is not supported`;
//   * `env`/`headers` are ordered `[{name, value}]` and a repeated name throws;
//   * the list is unique after dsh's own name normalization.
//
// A declaration dsh would refuse is DROPPED here with ONE log line instead of failing the whole
// session start: one unusable server must not cost the session its other tools. Every log line names
// the SERVER and the REASON only -- never an env or header VALUE, so a credential can never reach
// CTM's logs from this module.
//
// PURE: no fs, no child_process, no env reads (main-thread lint scans lib/** and this module runs on
// the interactive create/restore path). The caller passes the token in; the entries carry it.

const path = require('node:path');

// dsh's own name contract: VALID_SERVER_NAME (a longer/invalid name is normalized by dsh, NOT
// fatal) plus the fatal control-character rule from normalizeServerName.
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

const STDIO_TYPE = 'stdio';
const HTTP_TYPE = 'http';
const SSE_TYPE = 'sse';

const MEMDA_SERVER_NAME = 'memda';
const CTM_SESSION_ID_ENV = 'CTM_SESSION_ID';
const MEMDA_API_TOKEN_ENV = 'MEMDA_API_TOKEN';

function logLine(log, message) {
  if (typeof log !== 'function') return;
  try {
    log(message);
  } catch (error) {
    // expected: a broken log sink must never cost a session its MCP servers.
    void error;
  }
}

// An array of specs, or CTM's name-keyed object (parseJsonMcpServers's shape) -> [{key, spec}].
function entriesOf(servers) {
  if (Array.isArray(servers)) return servers.map((spec) => ({ key: '', spec }));
  if (servers && typeof servers === 'object') {
    return Object.entries(servers).map(([key, spec]) => ({ key, spec }));
  }
  return [];
}

// The entry's name: its own `name` when set, else the object key it was filed under.
function serverNameOf(entry) {
  const spec = entry && entry.spec && typeof entry.spec === 'object' ? entry.spec : {};
  const named = typeof spec.name === 'string' && spec.name.trim() ? spec.name : '';
  return (named || String((entry && entry.key) || '')).trim();
}

// An object map (`{KEY: 'value'}` -- CTM's normalized shape) or an ordered ACP `[{name, value}]`
// list -> ACP's ordered entries. The first occurrence of a name wins (dsh throws on a repeat);
// a non-string value is stringified rather than dropped.
function toNameValueEntries(source) {
  const out = [];
  const seen = new Set();
  const push = (name, value) => {
    if (typeof name !== 'string' || !name || seen.has(name)) return;
    seen.add(name);
    out.push({ name, value: typeof value === 'string' ? value : String(value == null ? '' : value) });
  };
  if (Array.isArray(source)) {
    for (const item of source) {
      if (item && typeof item === 'object') push(item.name, item.value);
    }
  } else if (source && typeof source === 'object') {
    for (const [name, value] of Object.entries(source)) push(name, value);
  }
  return out;
}

// ONE normalized spec -> ONE ACP entry, or a refusal reason (never a value).
function convertOne(name, spec) {
  const type = typeof spec.type === 'string' ? spec.type.trim().toLowerCase() : '';
  const url = typeof spec.url === 'string' ? spec.url.trim() : '';
  const command = typeof spec.command === 'string' ? spec.command.trim() : '';
  // dsh's own branch: no `type` key means stdio. A config that spells `type: 'stdio'` (the Claude
  // shape in ~/.claude.json) means the same thing here and is normalized to the type-less form.
  if (type === '' || type === STDIO_TYPE) {
    if (url && !command) return { ok: false, reason: 'no command (a url without type "http" cannot be forwarded)' };
    if (!command) return { ok: false, reason: 'no command' };
    if (!path.isAbsolute(command)) return { ok: false, reason: 'command is not an absolute path' };
    return {
      ok: true,
      // NO `type` key: dsh's stdio branch is the ABSENCE of `type`, and an explicit 'stdio' would
      // trip its "transport stdio is not supported" refusal.
      entry: { name, command, args: Array.isArray(spec.args) ? spec.args.map(String) : [], env: toNameValueEntries(spec.env) },
    };
  }
  if (type === HTTP_TYPE) {
    if (!url) return { ok: false, reason: 'no url' };
    return { ok: true, entry: { type: HTTP_TYPE, name, url, headers: toNameValueEntries(spec.headers) } };
  }
  if (type === SSE_TYPE) return { ok: false, reason: 'sse transport is not supported by dsh' };
  return { ok: false, reason: `transport ${type} is not supported by dsh` };
}

/**
 * CTM's normalized MCP servers -> the ACP `mcpServers` list for `session/new`/`session/resume`.
 *
 * ORDER IS PRESERVED (array order, or the object's own key order) and the FIRST of any duplicate
 * name wins. Every dropped declaration is reported once, by name and reason.
 *
 * @param {object|Array<object>} servers  name-keyed map or array of `{name, command, args, env, url, type}`
 * @param {{log?: (message: string) => void}} [options]
 * @returns {Array<object>} ACP entries: stdio `{name, command, args, env}` / http `{type:'http', name, url, headers}`
 */
function toAcpMcpServers(servers, { log } = {}) {
  const out = [];
  const seen = new Set();
  for (const item of entriesOf(servers)) {
    const spec = item && item.spec && typeof item.spec === 'object' ? item.spec : {};
    const name = serverNameOf(item);
    if (!name) {
      logLine(log, 'dsh-mcp: dropping an MCP server with no name');
      continue;
    }
    if (CONTROL_CHARS_RE.test(name)) {
      logLine(log, 'dsh-mcp: dropping an MCP server whose name contains control characters');
      continue;
    }
    if (seen.has(name)) {
      logLine(log, `dsh-mcp: dropping duplicate MCP server "${name}" (first one wins)`);
      continue;
    }
    const converted = convertOne(name, spec);
    if (!converted.ok) {
      logLine(log, `dsh-mcp: dropping MCP server "${name}": ${converted.reason}`);
      continue;
    }
    seen.add(name);
    out.push(converted.entry);
  }
  return out;
}

/**
 * Stamp the Memda MCP stdio entry with the caller identity its stdio proxy authenticates with
 * (`packages/agent/lib/stdio-proxy-env.js`'s STDIO_PROXY_CALLER_ENV: `CTM_SESSION_ID`, `MEMDA_API_TOKEN`).
 *
 * The values are placed in the entry's `env`, i.e. they travel ONLY inside the ACP
 * `session/new`/`session/resume` JSON-RPC request on the child's stdin -- never on argv, never in a
 * file, never in CTM's own child env, never in a log line.
 *
 * Values for the SAME two keys are replaced; an empty value is not written at all (a stale value
 * already in the user's own config is left alone rather than blanked to '').
 *
 * @param {Array<object>} entries  the list `toAcpMcpServers` returned
 * @param {{ctmSessionId?: string, memdaToken?: string}} caller
 * @returns {Array<object>} a NEW list; every entry that is not the stdio `memda` server is untouched
 */
function withMemdaCaller(entries, { ctmSessionId = '', memdaToken = '' } = {}) {
  const list = Array.isArray(entries) ? entries : [];
  return list.map((entry) => {
    if (!entry || typeof entry !== 'object' || entry.type || entry.name !== MEMDA_SERVER_NAME) return entry;
    const env = Array.isArray(entry.env) ? [...entry.env] : [];
    const set = (name, value) => {
      if (!value) return;
      const at = env.findIndex((item) => item && item.name === name);
      if (at >= 0) env[at] = { name, value };
      else env.push({ name, value });
    };
    set(CTM_SESSION_ID_ENV, String(ctmSessionId || ''));
    set(MEMDA_API_TOKEN_ENV, String(memdaToken || ''));
    return { ...entry, env };
  });
}

module.exports = {
  toAcpMcpServers,
  withMemdaCaller,
  MEMDA_SERVER_NAME,
  CTM_SESSION_ID_ENV,
  MEMDA_API_TOKEN_ENV,
};
