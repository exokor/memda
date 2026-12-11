'use strict';

// Codex MCP transport guard.
//
// The Codex desktop app periodically regenerates ~/.codex/config.toml and sometimes writes
// app-only MCP servers (e.g. `codex_apps`, `example-tool`) as TABLES WITH NO TRANSPORT — only
// `startup_timeout_sec`, no `command` (stdio) and no `url` (http). The desktop app wires their
// transport up internally, but the standalone `codex` CLI that CTM spawns to resume a session
// validates transports at config-load time and ABORTS on the first offender:
//
//     Error: failed to load configuration
//       Caused by: invalid transport in `mcp_servers.codex_apps`
//
// Every Codex session then fails to resume, surfacing that error in the tab. `enabled = false`
// does NOT help — the CLI validates the transport BEFORE it honors `enabled`. The only thing that
// loads is supplying a transport. So this guard hands each transport-less server an INERT, DISABLED
// stdio transport via `-c` overrides: `command="/usr/bin/true"` satisfies the validator and
// `enabled=false` guarantees the CLI never actually spawns it. The override leaves ~/.codex
// untouched (no fighting the desktop app over a shared, Dropbox-synced file) and is a no-op on a
// healthy config (no transport-less servers → no args).

const fs = require('fs');
const path = require('path');

const INERT_COMMAND = '/usr/bin/true';

// Split a TOML table header's inner text on top-level dots (dots inside double quotes are literal).
function _splitDotted(inside) {
  const segs = [];
  let cur = '';
  let inQ = false;
  for (let i = 0; i < inside.length; i++) {
    const ch = inside[i];
    if (ch === '"') { inQ = !inQ; cur += ch; continue; }
    if (ch === '.' && !inQ) { segs.push(cur); cur = ''; continue; }
    cur += ch;
  }
  segs.push(cur);
  return segs.map(s => s.trim());
}

function _unquote(seg) {
  const t = String(seg || '').trim();
  if (t.length >= 2 && t[0] === '"' && t[t.length - 1] === '"') return t.slice(1, -1);
  return t;
}

// Parse a line as a TOML table header `[ ... ]`, returning its dotted segments, else null.
function _tableHeaderSegments(line) {
  const m = String(line).match(/^\s*\[([^\]]+)\]\s*(#.*)?$/);
  if (!m) return null;
  return _splitDotted(m[1]);
}

// Find every `[mcp_servers.<name>]` table (exactly two segments — sub-tables like
// `[mcp_servers.<name>.env]` have three and are ignored) whose own body declares neither
// `command` nor `url`. Returns the unquoted server names, in file order, de-duplicated.
function findTransportlessMcpServers(configText) {
  const lines = String(configText || '').split(/\r?\n/);
  const out = [];
  let cur = null; // { name, hasTransport } for the server table we're currently inside

  const finalize = () => {
    if (cur && !cur.hasTransport) out.push(cur.name);
    cur = null;
  };

  for (const line of lines) {
    const segs = _tableHeaderSegments(line);
    if (segs) {
      finalize(); // a new header ends the previous server table's body
      if (segs.length === 2 && _unquote(segs[0]) === 'mcp_servers') {
        cur = { name: _unquote(segs[1]), hasTransport: false };
      }
      continue;
    }
    if (cur && !cur.hasTransport) {
      const km = line.match(/^\s*("[^"]*"|[A-Za-z0-9_-]+)\s*=/);
      if (km) {
        const key = _unquote(km[1]);
        if (key === 'command' || key === 'url') cur.hasTransport = true;
      }
    }
  }
  finalize();

  return [...new Set(out)];
}

// A TOML `-c` key segment is left bare when it's a valid bare key; otherwise double-quoted so the
// dotted override path (mcp_servers.<seg>.command) keeps parsing as three segments.
function _keySegment(name) {
  return /^[A-Za-z0-9_-]+$/.test(name) ? name : `"${name}"`;
}

// Build `codex -c ...` override args that neutralize each transport-less server.
function buildCodexTransportOverrideArgs(names, opts = {}) {
  const inert = opts.command || INERT_COMMAND;
  const out = [];
  for (const name of names || []) {
    const seg = _keySegment(name);
    out.push('-c', `mcp_servers.${seg}.command="${inert}"`);
    out.push('-c', `mcp_servers.${seg}.enabled=false`);
  }
  return out;
}

// Read CODEX_HOME/config.toml (best-effort: unreadable/missing → null). The one sync read both
// guards share; it is the ledgered main-thread site (docs/main-thread-sync-baseline.json).
function readCodexConfigToml(codexHome) {
  let text;
  try {
    text = fs.readFileSync(path.join(codexHome || '', 'config.toml'), 'utf8');
  } catch {
    return null;
  }
  return text;
}

// Return the override args (unreadable/missing config → []).
function codexMcpTransportGuardArgs(codexHome, opts = {}) {
  const text = readCodexConfigToml(codexHome);
  if (text === null) return [];
  return buildCodexTransportOverrideArgs(findTransportlessMcpServers(text), opts);
}

// The ids a native
// `codex` config load resolves through `model_providers.get(id)` — Codex merges its built-in
// providers with this user table. Only the TABLE HEADERS are needed (the values are irrelevant to
// servability), so this is a line scan, not a TOML parse: `[model_providers.<id>]` and its
// sub-tables (`[model_providers.<id>.http_headers]`) both name the provider `<id>`; text before a
// `[model_providers]` header (or after a different table) is never attributed to it. Best-effort
// exactly like the transport guard: a missing/unreadable config is an empty set, never a throw.
// `codexHome` is the CODEX_HOME directory (the one that holds config.toml).
function readModelProviderKeys(codexHome) {
  const text = readCodexConfigToml(codexHome);
  if (text === null) return [];
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const segs = _tableHeaderSegments(line);
    if (!segs || segs.length < 2 || _unquote(segs[0]) !== 'model_providers') continue;
    const key = _unquote(segs[1]);
    if (key) out.push(key);
  }
  return [...new Set(out)];
}

module.exports = {
  INERT_COMMAND,
  findTransportlessMcpServers,
  buildCodexTransportOverrideArgs,
  codexMcpTransportGuardArgs,
  readModelProviderKeys,
};
