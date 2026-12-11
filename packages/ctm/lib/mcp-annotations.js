'use strict';

// Authoritative MCP tool-annotation registry — the durable fix for read-only MCP
// calls stranding on a manual approval prompt.
//
// Background: the approver classifies an MCP call read-vs-mutate to decide whether
// to auto-approve. Classification is authoritative-first (lib/mcp-risk.js): a
// registered {readOnlyHint|destructiveHint} annotation wins, else a verb heuristic
// guesses from the tool name. The heuristic only knows a fixed verb set, so a
// read-only tool with an unrecognized verb (e.g. codebase-memory-mcp.detect_changes,
// trace_path) classifies 'unknown' → routed to the human → a false strand.
//
// This module POPULATES the annotation registry (persisted as the `mcp_tool_annotations`
// setting, consumed by approval-agent `_refreshMcpAnnotations`) from two sources:
//
//   1. CURATED_ANNOTATIONS — a hand-verified authoritative seed for local MCP servers
//      that ship NO tools/list annotations of their own. (Verified empirically:
//      codebase-memory-mcp returns `annotations: null` for every tool.) Only the
//      SAFE direction is asserted here — readOnlyHint:true on tools proven read-only.
//      Mutating/ambiguous tools are intentionally omitted so they keep failing safe
//      to the reviewer via the heuristic.
//
//   2. Live tools/list hints — harvested from any configured stdio MCP server that
//      DOES declare annotations (readOnlyHint / destructiveHint / …). This is the
//      drift-proof half: a server that starts declaring hints self-corrects, and its
//      own declaration OVERRIDES our curated guess. Hints are server-declared and
//      spoofable, so — per lib/mcp-risk — they only influence the read/write split;
//      the dangerous-command blocklist stays the hard floor regardless.

const { spawn } = require('child_process');
const fsp = require('fs').promises;
const path = require('path');
const { homeDir: homeDirectory } = require('@memda/shared/platform/fs-path.js');

// --- Curated authoritative seed -------------------------------------------------
// Keyed "<server>/<tool>" (lowercased). Assert ONLY readOnlyHint:true, and ONLY for
// tools verified read-only, so seeding can never widen auto-approval to a mutation.
const CURATED_ANNOTATIONS = {
  // codebase-memory-mcp — a stdio server that emits no annotations of its own.
  // Read-only graph/repo introspection (the class that was stranding):
  'codebase-memory-mcp/search_graph': { readOnlyHint: true },
  'codebase-memory-mcp/search_code': { readOnlyHint: true },
  'codebase-memory-mcp/query_graph': { readOnlyHint: true },
  'codebase-memory-mcp/trace_path': { readOnlyHint: true },
  'codebase-memory-mcp/get_code_snippet': { readOnlyHint: true },
  'codebase-memory-mcp/get_graph_schema': { readOnlyHint: true },
  'codebase-memory-mcp/get_architecture': { readOnlyHint: true },
  'codebase-memory-mcp/list_projects': { readOnlyHint: true },
  'codebase-memory-mcp/index_status': { readOnlyHint: true },
  'codebase-memory-mcp/detect_changes': { readOnlyHint: true },
  // Intentionally NOT seeded (mutating / ambiguous — must keep failing safe to review):
  //   index_repository (rebuilds the index), ingest_traces (writes traces),
  //   manage_adr (create/update ADRs), delete_project (destructive).
};

// Recognized MCP annotation hint keys (per the MCP tool-annotations spec).
const HINT_KEYS = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'];

// Is the live tools/list harvest enabled? DEFAULT ON — the boot refresh spawns only
// stdio MCP servers (remote/OAuth servers are filtered out by isStdioSpec), with
// per-server timeouts, in the background, tolerant of failures — so introspecting
// them for read/write hints is safe by default. Opt OUT with CTM_MCP_ANNOTATION_LIVE
// in {0,false,off,no} (mirrors the approval-hook opt-out convention). The curated
// seed fixes the common strands regardless of this flag.
function liveHarvestEnabled(env = process.env) {
  const v = String((env && env.CTM_MCP_ANNOTATION_LIVE) || '').trim().toLowerCase();
  return !/^(0|false|off|no)$/.test(v);
}

// --- Pure helpers ---------------------------------------------------------------

// Extract a "<server>/<tool>" → {hints} map from a tools/list result. Keeps only
// tools that carry at least one recognized hint (hint-less tools add nothing —
// they'd fall to the verb heuristic anyway, and storing them would bloat the map).
function annotationsFromToolsList(server, toolsListResult) {
  const out = {};
  const srv = String(server || '').trim().toLowerCase();
  if (!srv) return out;
  const tools = toolsListResult && Array.isArray(toolsListResult.tools) ? toolsListResult.tools : [];
  for (const t of tools) {
    if (!t || typeof t !== 'object') continue;
    const name = String(t.name || '').trim().toLowerCase();
    if (!name) continue;
    const ann = t.annotations;
    if (!ann || typeof ann !== 'object') continue;
    const picked = {};
    for (const k of HINT_KEYS) {
      if (typeof ann[k] === 'boolean') picked[k] = ann[k];
    }
    if (Object.keys(picked).length) out[`${srv}/${name}`] = picked;
  }
  return out;
}

// Merge annotation maps; later sources win. Used to layer live hints over the seed.
function mergeAnnotations(...maps) {
  const out = {};
  for (const m of maps) {
    if (!m || typeof m !== 'object') continue;
    for (const [k, v] of Object.entries(m)) {
      if (v && typeof v === 'object') out[k] = v;
    }
  }
  return out;
}

// Build the final registry object: curated seed as the base, live hints override.
function buildAnnotationMap({ curated = CURATED_ANNOTATIONS, live = {} } = {}) {
  return mergeAnnotations(curated, live);
}

// --- Config discovery (which stdio MCP servers exist) ---------------------------

// Split a dotted TOML table path on '.' outside double quotes; strip quotes.
function _splitDotted(s) {
  const parts = [];
  let cur = '';
  let inQ = false;
  for (const ch of String(s)) {
    if (ch === '"') { inQ = !inQ; continue; }
    if (ch === '.' && !inQ) { parts.push(cur); cur = ''; continue; }
    cur += ch;
  }
  parts.push(cur);
  return parts.map((p) => p.trim());
}

function _unquote(v) {
  const s = String(v).trim();
  const m = s.match(/^"((?:[^"\\]|\\.)*)"$/);
  return m ? m[1].replace(/\\"/g, '"') : s;
}

// Parse a very small subset of TOML: the `[mcp_servers.<name>]` tables (command,
// args, url, enabled) plus their `[mcp_servers.<name>.env]` sub-tables. Hand-rolled
// because the repo vendors no TOML parser (matches lib/codex-config-guard.js style).
function parseCodexMcpServers(tomlText) {
  const servers = {};
  let curName = null; // current server name, when inside its 2-segment table
  let inEnv = false; // inside <name>.env sub-table
  for (const rawLine of String(tomlText || '').split('\n')) {
    const line = rawLine.replace(/\s+#.*$/, '').trim();
    if (!line) continue;
    const header = line.match(/^\[(.+)\]$/);
    if (header) {
      const segs = _splitDotted(header[1]);
      if (segs[0] !== 'mcp_servers' || segs.length < 2) { curName = null; inEnv = false; continue; }
      const name = segs[1];
      if (segs.length === 2) { // [mcp_servers.<name>]
        curName = name; inEnv = false;
        if (!servers[name]) servers[name] = { name, args: [], env: {} };
      } else if (segs.length === 3 && segs[2] === 'env') { // [mcp_servers.<name>.env]
        curName = name; inEnv = true;
        if (!servers[name]) servers[name] = { name, args: [], env: {} };
      } else { // .tools.* and other sub-tables — not needed
        curName = name; inEnv = false;
        if (!servers[name]) servers[name] = { name, args: [], env: {} };
        curName = null; // don't capture keys from unrelated sub-tables
      }
      continue;
    }
    if (!curName) continue;
    const kv = line.match(/^([A-Za-z0-9_"'.-]+)\s*=\s*(.+)$/);
    if (!kv) continue;
    const key = _unquote(kv[1]);
    const val = kv[2].trim();
    const srv = servers[curName];
    if (inEnv) { srv.env[key] = _unquote(val); continue; }
    if (key === 'command') srv.command = _unquote(val);
    else if (key === 'url') srv.url = _unquote(val);
    else if (key === 'enabled') srv.enabled = val === 'true';
    else if (key === 'args') {
      // inline array of strings: args = ["a", "b"]
      const inner = val.replace(/^\[/, '').replace(/\]$/, '');
      srv.args = inner.split(',').map((s) => _unquote(s)).filter((s) => s !== '');
    }
  }
  return servers;
}

// Parse `mcpServers` from a JSON config (.claude.json / .mcp.json / cursor / etc).
function parseJsonMcpServers(jsonText) {
  let doc;
  try { doc = typeof jsonText === 'string' ? JSON.parse(jsonText) : jsonText; } catch { return {}; }
  const servers = {};
  const found = [];
  (function walk(o) {
    if (!o || typeof o !== 'object') return;
    if (o.mcpServers && typeof o.mcpServers === 'object') found.push(o.mcpServers);
    for (const v of Object.values(o)) if (v && typeof v === 'object') walk(v);
  })(doc);
  for (const block of found) {
    for (const [name, spec] of Object.entries(block)) {
      if (!spec || typeof spec !== 'object') continue;
      servers[name] = {
        name,
        command: spec.command,
        args: Array.isArray(spec.args) ? spec.args : [],
        env: spec.env && typeof spec.env === 'object' ? spec.env : {},
        url: spec.url,
        type: spec.type,
      };
    }
  }
  return servers;
}

// A server is stdio-spawnable iff it has a `command` and no remote `url`.
function isStdioSpec(spec) {
  return !!(spec && spec.command && !spec.url && spec.enabled !== false);
}

// Discover stdio MCP servers from the user's codex + claude configs. Best-effort:
// unreadable/missing files are skipped. Later sources override earlier by name.
// Async (fs.promises) so it never blocks the main loop when run from the boot hook.
async function discoverStdioServers({ home = homeDirectory(), codexHome } = {}) {
  const cHome = codexHome || process.env.CODEX_HOME || (home && path.join(home, '.codex'));
  const merged = {};
  const readText = async (p) => { try { return await fsp.readFile(p, 'utf8'); } catch { return null; } };
  if (cHome) {
    const toml = await readText(path.join(cHome, 'config.toml'));
    if (toml) Object.assign(merged, parseCodexMcpServers(toml));
  }
  if (home) {
    for (const rel of ['.claude.json']) {
      const json = await readText(path.join(home, rel));
      if (json) Object.assign(merged, parseJsonMcpServers(json));
    }
  }
  return Object.values(merged).filter(isStdioSpec);
}

// --- Live tools/list fetch over stdio (newline-delimited JSON-RPC) ---------------

function fetchToolsList(spec, { timeoutMs = 8000, spawnFn = spawn } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnFn(spec.command, spec.args || [], {
        stdio: ['pipe', 'pipe', 'ignore'],
        env: { ...process.env, ...(spec.env || {}) },
      });
    } catch (e) { reject(e); return; }

    let done = false;
    let buf = '';
    const pending = new Map();
    const finish = (err, result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { child.kill(); } catch { /* already gone */ }
      if (err) reject(err); else resolve(result);
    };
    const timer = setTimeout(() => finish(new Error(`tools/list timed out for ${spec.name}`)), timeoutMs);
    timer.unref && timer.unref();

    child.on('error', (e) => finish(e));
    child.on('exit', () => { if (!done) finish(new Error(`${spec.name} exited before tools/list`)); });
    child.stdout.on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        let msg; try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id != null && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
      }
    });
    const send = (obj) => { try { child.stdin.write(JSON.stringify(obj) + '\n'); } catch { /* pipe closed */ } };
    const rpc = (id, method, params) => new Promise((res) => {
      pending.set(id, res);
      send({ jsonrpc: '2.0', id, method, params });
    });

    (async () => {
      try {
        await rpc(1, 'initialize', {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'ctm-annotations', version: '1.0.0' },
        });
        send({ jsonrpc: '2.0', method: 'notifications/initialized' });
        const resp = await rpc(2, 'tools/list', {});
        finish(null, (resp && resp.result) || { tools: [] });
      } catch (e) { finish(e); }
    })();
  });
}

// Harvest live annotations from a set of stdio server specs. Per-server failures are
// tolerated (collected in `errors`) — one dead server never blocks the rest.
async function harvestLiveAnnotations({ servers = [], timeoutMs = 8000, fetch = fetchToolsList } = {}) {
  const map = {};
  const errors = [];
  for (const spec of servers) {
    try {
      const result = await fetch(spec, { timeoutMs });
      Object.assign(map, annotationsFromToolsList(spec.name, result));
    } catch (e) {
      errors.push({ server: spec && spec.name, error: String(e && e.message || e) });
    }
  }
  return { map, errors };
}

// --- Top-level refresh (discover → harvest → persist) ---------------------------

// Build the annotation registry and persist it to the `mcp_tool_annotations` setting.
// `includeLive` (default false) gates the spawn-servers step — off means "seed only",
// which needs no I/O and is safe to run anywhere (including the primary). Returns a
// summary; never throws (persist failures are reported, not raised).
async function refreshAnnotations({
  db,
  includeLive = false,
  home = homeDirectory(),
  codexHome,
  timeoutMs = 8000,
  servers,
} = {}) {
  let live = {};
  const errors = [];
  if (includeLive) {
    const specs = servers || await discoverStdioServers({ home, codexHome });
    const harvested = await harvestLiveAnnotations({ servers: specs, timeoutMs });
    live = harvested.map;
    errors.push(...harvested.errors);
  }
  const map = buildAnnotationMap({ live });
  let persisted = false;
  if (db && typeof db.setSetting === 'function') {
    try { await db.setSetting('mcp_tool_annotations', map); persisted = true; }
    catch (e) { errors.push({ server: '(persist)', error: String(e && e.message || e) }); }
  }
  return { persisted, includeLive, count: Object.keys(map).length, liveCount: Object.keys(live).length, errors, map };
}

module.exports = {
  CURATED_ANNOTATIONS,
  HINT_KEYS,
  liveHarvestEnabled,
  annotationsFromToolsList,
  mergeAnnotations,
  buildAnnotationMap,
  parseCodexMcpServers,
  parseJsonMcpServers,
  isStdioSpec,
  discoverStdioServers,
  fetchToolsList,
  harvestLiveAnnotations,
  refreshAnnotations,
};
