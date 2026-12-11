'use strict';

// Claude adapter over the Claude Agent SDK (@anthropic-ai/claude-agent-sdk), which is
// ESM-only — so the import is lazy (first call, cached) and NEVER at module load. That
// keeps `require('./claude-session-title')` safe even when the package is not installed
// (this worktree), and is asserted by a test (no `claude-agent-sdk` path ever appears in
// require.cache after a require() or a call through the `sdk` DI seam).
//
// setClaudeSessionTitle resolves; it never throws — callers get a uniform
// { state: 'mirrored'|'unsupported'|'failed', reason, error } outcome instead.
//
// The inbound half (readClaudeSessionTitle, an SDK getSessionInfo round-trip whose
// merged fields conflate CTM tiers) is deleted. The agent's own name now comes from the
// transcript records CTM already parses — lib/agent-title-apply.js.

const { normalizeSessionTitle } = require('./session-title-signals');

const DEFAULT_SDK_IMPORTER = () => import('@anthropic-ai/claude-agent-sdk');

let cachedSdkPromise = null;
let sdkImporter = DEFAULT_SDK_IMPORTER;

function _loadSdk() {
  if (!cachedSdkPromise) {
    cachedSdkPromise = sdkImporter();
  }
  return cachedSdkPromise;
}

// Test-only seam: clears the cached lazy-import promise so a test can re-observe the
// import path independently of import caching across test files. An optional `importer`
// replaces the dynamic import so the sdk_absent outcome can be proven regardless of
// whether the SDK package happens to be installed in the running tree.
function _resetSdkCacheForTests({ importer } = {}) {
  cachedSdkPromise = null;
  sdkImporter = typeof importer === 'function' ? importer : DEFAULT_SDK_IMPORTER;
}

function _isSdkAbsentError(error) {
  const code = error && error.code;
  return code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND';
}

async function setClaudeSessionTitle({ sessionId, title, dir, sdk } = {}) {
  let resolvedSdk = sdk;
  if (!resolvedSdk) {
    try {
      resolvedSdk = await _loadSdk();
    } catch (error) {
      // expected: SDK not installed in this worktree — mapped to an unsupported outcome, never thrown
      if (_isSdkAbsentError(error)) {
        return { state: 'unsupported', reason: 'sdk_absent', error: error.message || String(error) };
      }
      return { state: 'failed', reason: '', error: error.message || String(error) };
    }
  }
  try {
    await resolvedSdk.renameSession(sessionId, normalizeSessionTitle(title), dir ? { dir } : undefined);
    return { state: 'mirrored', reason: '', error: '' };
  } catch (error) {
    // expected: mapped to a state/reason pair per the SDK error message shape — adapters never throw
    const message = (error && error.message) || String(error);
    if (/invalid sessionId/i.test(message)) {
      return { state: 'unsupported', reason: 'invalid_id', error: message };
    }
    if (/not found/i.test(message)) {
      return { state: 'unsupported', reason: 'session_not_found', error: message };
    }
    return { state: 'failed', reason: '', error: message };
  }
}

module.exports = { setClaudeSessionTitle, _resetSdkCacheForTests };
