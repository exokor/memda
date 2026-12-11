'use strict';

// Read-only scan: which coding-client MCP configs still register THIS install's stdio bridge as the `memda`
// server. Used by `uninstall` to tell the user what will dangle once source/ is gone. Never writes anything.
// The installer must not require the agent package (it runs before/without a checkout), so the five
// MCP_TARGETS files are listed here; keep them in sync with packages/agent/lib/mcp-integration.js.

const nodeFs = require('node:fs');
const path = require('node:path');

const BRIDGE_REL = ['packages', 'agent', 'bin', 'memda-mcp-stdio.js'];
const TARGETS = Object.freeze([
  { file: '.claude.json', toml: false },
  { file: '.codex/config.toml', toml: true },
  { file: '.cursor/mcp.json', toml: false },
  { file: '.codeium/windsurf/mcp_config.json', toml: false },
  { file: 'Library/Application Support/Claude/claude_desktop_config.json', toml: false },
]);

function bridgeCandidates(fs, layout) {
  const literal = path.join(layout.source, ...BRIDGE_REL);
  const out = new Set([literal]);
  try { out.add(fs.realpathSync(literal)); } catch { /* expected: bridge absent or unreadable; the literal path still matches */ }
  return out;
}

function sameScript(fs, arg, candidates) {
  if (typeof arg !== 'string') return false;
  if (candidates.has(arg)) return true;
  if (!/memda-mcp-stdio\.js$/.test(arg)) return false;
  try { return candidates.has(fs.realpathSync(arg)); } catch { return false; /* expected: dangling or missing arg cannot equal an existing candidate */ }
}

function jsonRegisters(fs, text, candidates) {
  let doc;
  try { doc = JSON.parse(text); } catch { return false; /* expected: an unparseable config cannot be shown to register us */ }
  const entry = doc && doc.mcpServers && doc.mcpServers['memda'];
  const args = entry && Array.isArray(entry.args) ? entry.args : [];
  return args.some((a) => sameScript(fs, a, candidates));
}

function tomlRegisters(fs, text, candidates) {
  let inEntry = false;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('[')) {
      inEntry = /^\[\s*mcp_servers\s*\.\s*(?:"memda"|'memda'|memda)\s*\]/.test(line);
      continue;
    }
    if (inEntry && /^args\s*=/.test(line)) {
      const strings = [...line.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map((m) => (m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : m[2]));
      if (strings.some((s) => sameScript(fs, s, candidates))) return true;
    }
  }
  return false;
}

// Returns the config file paths (absolute) that still register this install's bridge.
function findMcpRegistrations({ fs = nodeFs, layout, home }) {
  if (!home) return [];
  const candidates = bridgeCandidates(fs, layout);
  const found = [];
  for (const t of TARGETS) {
    const file = path.join(home, t.file);
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; /* expected: client not installed or config unreadable */ }
    if (t.toml ? tomlRegisters(fs, text, candidates) : jsonRegisters(fs, text, candidates)) found.push(file);
  }
  return found;
}

function formatMcpNotice(files) {
  return `Memda is still registered as the \`memda\` MCP server in: ${files.join(', ')} — remove those entries (and the memory-routing block between <!-- memda-memory-routing:start --> and its end marker in ~/.claude/CLAUDE.md / ~/.codex/AGENTS.md if it points at this install), or re-run your other Memda so it registers itself. The MCP endpoint file went away with source/.`;
}

// TARGETS is exported (behaviour unchanged) so the migrator's integrations step reuses this ONE list of
// the five coding-client MCP configs instead of copying their paths.
module.exports = { findMcpRegistrations, formatMcpNotice, TARGETS };
