'use strict';

// The MCP-facing authorship helpers. Lives outside
// mcp-server.js (frozen size) and wires the AI-paste index to CTM's DB here, because lib/ may not
// require memory/ (lint/dependency-rules.json).

const { classifyAuthorship } = require('../brain/agent-memory-evidence');
const aiShingleIndex = require('../lib/ai-shingle-index');
const ctmSessionContext = require('./ctm-session-context');

aiShingleIndex.configureAiShingleIndex({
  openCtmDb: ctmSessionContext.openCtmDb,
  resolveCtmDbPath: ctmSessionContext.resolveCtmDbPath,
});

const AUTHORED_BY = new Set(['owner', 'other', 'ai']);

// `authored_by` is a closed set; anything else (absent, misspelled, legacy) means "any".
function normalizeAuthoredBy(value) {
  const v = String(value ?? '').trim().toLowerCase();
  return AUTHORED_BY.has(v) ? v : 'any';
}

// The AI-paste index is PEEK-only on the request path: search never pays the assistant-final
// build; unwired or never built => ai_assisted:false.
function memoryAuthorshipOf(memory) {
  return classifyAuthorship(memory, { aiShingleIndex: aiShingleIndex.peekAiShingleIndex() });
}

// Post-retrieval filter: callers over-fetch (fetchLimitFor) and this trims back to `limit`.
function fetchLimitFor(authoredBy, limit) {
  return authoredBy === 'any' ? limit : Math.min(limit * 4, 200);
}

function filterByAuthor(rows, authoredBy, limit) {
  return authoredBy === 'any' ? rows : rows.filter((row) => row.author === authoredBy).slice(0, limit);
}

module.exports = { normalizeAuthoredBy, memoryAuthorshipOf, fetchLimitFor, filterByAuthor };
