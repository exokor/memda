'use strict';

function isGatewayDisabled(env) {
  return String(env.MEMDA_MCP_GATEWAY || '') === '0';
}

function resolvePort(env) {
  const port = Number(env.MEMDA_MCP_GATEWAY_PORT);
  return Number.isFinite(port) && port > 0 ? port : 3458;
}

// Default ON, mirroring the worker's own flag read (see
// workers/mcp-gateway-process.js's isSurviveEnabled()) — the client is the
// "source of truth" side that passes this same env
// through the fork so worker and client always agree.
function isSurviveEnabled(env) {
  return String(env.MEMDA_MCP_GATEWAY_SURVIVE ?? '') !== '0';
}

// Picks the one line worth surfacing from a rolling stderr tail — the
// first "Cannot find module" line if present (the deps-incomplete signature
// boot-preflight/agent.js would otherwise die on with a bare stack), else the
// last non-empty line (usually the most specific part of a crash).
function extractStderrExcerpt(tail) {
  const text = String(tail || '');
  if (!text.trim()) return '';
  const lines = text.split(/\r?\n/);
  const moduleLine = lines.find((line) => line.includes('Cannot find module'));
  if (moduleLine) return moduleLine.trim();
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i].trim()) return lines[i].trim();
  }
  return '';
}

module.exports = { isGatewayDisabled, resolvePort, isSurviveEnabled, extractStderrExcerpt };
