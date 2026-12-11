'use strict';

// Off-thread client for the resume context builder. The build
// runs in the read-pool worker (`buildResumeContext`); nothing here reads the store on the caller's
// thread. Wired into the resume route.

const { requestOnActiveReadPool } = require('./read-pool-client');

const DEFAULT_TIMEOUT_MS = 10000;

// input: { dbPath, ctmSessionId, budgetTokens?, maxOutputBytes?, timeoutMs? }
// Resolves { messages, coverage, summaryText, owner }; rejects when the pool is unavailable
// (code CTM_READ_POOL_INACTIVE) or the op fails — the caller decides the fallback.
function buildResumeContextOffThread(input = {}) {
  const { dbPath, ctmSessionId, budgetTokens, maxOutputBytes, timeoutMs = DEFAULT_TIMEOUT_MS } = input;
  if (!dbPath) return Promise.reject(new TypeError('dbPath is required'));
  if (!ctmSessionId) return Promise.reject(new TypeError('ctmSessionId is required'));
  return requestOnActiveReadPool('buildResumeContext', {
    dbPath, ctmSessionId, budgetTokens, maxOutputBytes, telemetryReason: 'resume-from-store',
  }, { timeoutMs });
}

// input: { dbPath, ctmSessionId, agentSessionId?, provider, jsonlPath?, trashRoot?, timeoutMs? }
// Resolves { rung, offerStoreFirst, coverage, detail } (lib/resume-from-store.js resolveResumeRung).
function resolveResumeRungOffThread(input = {}) {
  const { dbPath, ctmSessionId, agentSessionId, provider, jsonlPath, trashRoot, timeoutMs = 2000 } = input;
  if (!dbPath) return Promise.reject(new TypeError('dbPath is required'));
  if (!ctmSessionId) return Promise.reject(new TypeError('ctmSessionId is required'));
  return requestOnActiveReadPool('resolveResumeRung', {
    dbPath, ctmSessionId, agentSessionId, provider, jsonlPath, trashRoot, telemetryReason: 'resume-rung',
  }, { timeoutMs });
}

module.exports = { buildResumeContextOffThread, resolveResumeRungOffThread };
