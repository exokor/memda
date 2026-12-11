'use strict';

// The stdio bridge (bin/memda-mcp-stdio.js) is registered in coding-client configs with no
// env, so on a non-default port it cannot know which Memda instance registered it. The
// instance that performs MCP auto-config records its ports here, keyed to the code root
// (packages/agent/.mcp-endpoint.json, resolved from __dirname so cwd never matters). The
// bridge reads it after the MEMDA_PORT / CTM_PORT env vars and before the legacy PORT and 3457 defaults.
// Gitignored: it describes one running install, never the source tree.

const fs = require('node:fs');
const path = require('node:path');

const ENDPOINT_FILE = path.resolve(__dirname, '..', '.mcp-endpoint.json');

function _validPort(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : 0;
}

// Returns { memdaPort, ctmPort } with 0 for an absent/invalid field; never throws.
function readMcpEndpoint(file = ENDPOINT_FILE) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return { memdaPort: 0, ctmPort: 0 };
    return { memdaPort: _validPort(parsed.memdaPort), ctmPort: _validPort(parsed.ctmPort) };
  } catch (_err) {
    /* expected: missing or malformed endpoint file is ignored; the bridge falls back to its default */
    return { memdaPort: 0, ctmPort: 0 };
  }
}

// Atomic (tmp + rename), mode 0644. Throws on failure; the caller reports it.
function writeMcpEndpoint({ memdaPort, ctmPort }, { file = ENDPOINT_FILE, pid = process.pid, now = new Date() } = {}) {
  const body = `${JSON.stringify({
    memdaPort: Number(memdaPort), ctmPort: Number(ctmPort), pid, writtenAt: now.toISOString(),
  }, null, 2)}\n`;
  const tmp = `${file}.${pid}.tmp`;
  try {
    fs.writeFileSync(tmp, body, { mode: 0o644 });
    fs.chmodSync(tmp, 0o644);
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch (_e) { /* expected: tmp may not exist */ }
    throw err;
  }
  return file;
}

// Remove the endpoint file only when THIS process wrote it (pid match); never throws. Used to undo our
// write when the post-registration ownership re-check shows another instance holds the client configs.
function removeMcpEndpoint({ file = ENDPOINT_FILE, pid = process.pid } = {}) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || parsed.pid !== pid) return false;
    fs.unlinkSync(file);
    return true;
  } catch (_err) {
    /* expected: already gone, unreadable or someone else's — nothing of ours to remove */
    return false;
  }
}

function _envPort(value) {
  const n = Number(value || 0);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : 0;
}

// One consistent { memdaPort, ctmPort } pair. Order:
//   1. MEMDA_PORT env (the name Memda itself and the installer set) -> memdaPort; ctmPort = CTM_PORT env, else memdaPort - 1.
//   2. CTM_PORT env   -> ctmPort;   memdaPort = CTM_PORT + 1 (Memda = CTM + 1 holds for the default
//      3456/3457 layout and the installer layout; sessions CTM launches get both CTM_PORT and MEMDA_PORT,
//      so this is the case of a client started outside CTM with only CTM_PORT in its env).
//   3. endpoint file pair (both from the file when both are valid).
//   4. generic PORT env (legacy) -> memdaPort; ctmPort = PORT - 1.
//   5. 3457; ctmPort 0 (the caller applies its own CTM fallback).
function resolveMcpPorts(env = process.env, file = ENDPOINT_FILE) {
  const envMemda = _envPort(env.MEMDA_PORT);
  const envCtm = _envPort(env.CTM_PORT);
  if (envMemda) return { memdaPort: envMemda, ctmPort: envCtm || (envMemda > 1 ? envMemda - 1 : 0) };
  if (envCtm && envCtm + 1 < 65536) return { memdaPort: envCtm + 1, ctmPort: envCtm };
  const fromFile = readMcpEndpoint(file);
  if (fromFile.memdaPort) return { memdaPort: fromFile.memdaPort, ctmPort: fromFile.ctmPort };
  const legacy = _envPort(env.PORT);
  if (legacy) return { memdaPort: legacy, ctmPort: legacy > 1 ? legacy - 1 : 0 };
  return { memdaPort: 3457, ctmPort: fromFile.ctmPort };
}

function resolveMemdaPort(env = process.env, file = ENDPOINT_FILE) {
  return resolveMcpPorts(env, file).memdaPort;
}

// 0 when unknown (caller falls back to its existing inference).
function resolveEndpointCtmPort(env = process.env, file = ENDPOINT_FILE) {
  return resolveMcpPorts(env, file).ctmPort;
}

module.exports = {
  ENDPOINT_FILE, readMcpEndpoint, writeMcpEndpoint, removeMcpEndpoint, resolveMcpPorts, resolveMemdaPort, resolveEndpointCtmPort,
};
