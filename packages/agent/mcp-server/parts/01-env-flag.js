'use strict';
const S = require('../state');



function _envFlag(name) {
  const raw = process.env[name];
  if (raw == null || raw === '') return null;
  if (/^(1|true|yes|on)$/i.test(String(raw).trim())) return true;
  if (/^(0|false|no|off)$/i.test(String(raw).trim())) return false;
  return null;
}

function canOffloadMcpLookupToWorker() {
  const explicit = _envFlag('MEMDA_MCP_LOOKUP_WORKER');
  if (explicit != null) return explicit;
  const role = process.env.MEMDA_PROCESS_ROLE || '';
  if (role === 'memda-runtime-worker') return false;
  // Runtime workers open the configured persistent brain DB. Embedded MCP imports
  // such as tests, CTM, or stdio repair mode may have already initialized brain.js
  // against a custom DB path, so keep those lookups in-process.
  return role === 'memda-daemon';
}
exports._envFlag = _envFlag;
exports.canOffloadMcpLookupToWorker = canOffloadMcpLookupToWorker;
