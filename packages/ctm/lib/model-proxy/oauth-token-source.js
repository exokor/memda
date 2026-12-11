'use strict';

// The OAuth credential source for the local Anthropic proxy (oauth-proxy.js), hand-split VERBATIM
// out of that file when it reached the 1500-line cap (tools/file-size-lint.js).
//
// One resolver, tried in order: ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN when it is a sk-ant-oat...
// token, then the macOS Keychain entry the Claude CLI writes ("Claude Code-credentials", pinned to
// the OS username -- see the keychain note below). The OS keychain dialog IS the user consenting to
// this proxy reading the credential; injected fakes bypass the host-identity gate.
//
// Every identifier keeps its name, so oauth-proxy.js's own call sites are byte-identical.

const os = require('node:os');
const { execFile } = require('node:child_process');
const { hostIdentityAccessAllowed } = require('../host-identity-access');
function _readOauthFromEnv() {
  const candidates = [process.env.ANTHROPIC_API_KEY, process.env.ANTHROPIC_AUTH_TOKEN];
  for (const tok of candidates) {
    if (typeof tok === 'string' && /^sk-ant-oat\w*-/.test(tok)) return tok;
  }
  return null;
}

function _readOauthFromKeychain({ execFile: injectedExecFile } = {}) {
  // macOS only — `security find-generic-password -s "Claude Code-credentials" -a <user> -w`
  // returns the JSON-stringified credentials blob. First call may prompt the
  // user with a keychain dialog ("Allow" / "Always Allow") — that's the
  // user consenting to the proxy. We don't bypass it.
  //
  // `-s` alone returns the FIRST matching item. A host can hold two
  // items under the "Claude Code-credentials" service — a stale acct `unknown`
  // (mcpOAuth only, no claudeAiOauth) and the live acct (the OS username) that the
  // Claude CLI refreshes (mcpOAuth + claudeAiOauth). Without `-a` the read
  // could pick the stale item, claudeAiOauth would be missing, and requests would
  // fail oauth_token_unavailable. Pin the account the CLI writes: os.userInfo().username.
  //
  // The injected `execFile` seam makes this testable without the real keychain;
  // per lib/host-identity-access.js, injected fakes are never gated, so the
  // hostIdentityAccessAllowed gate applies only to the real default.
  if (process.platform !== 'darwin') return Promise.resolve(null);
  const execFileFn = injectedExecFile || execFile;
  if (!injectedExecFile && !hostIdentityAccessAllowed({ env: process.env })) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFileFn(
      'security',
      ['find-generic-password', '-s', 'Claude Code-credentials', '-a', os.userInfo().username, '-w'],
      { encoding: 'utf-8', timeout: 10000 },
      (err, stdout) => {
        if (err) return resolve(null);
        const raw = (stdout || '').trim();
        if (!raw) return resolve(null);
        try {
          const blob = JSON.parse(raw);
          const tok = blob && blob.claudeAiOauth && blob.claudeAiOauth.accessToken;
          resolve(typeof tok === 'string' && tok ? tok : null);
        } catch {
          resolve(null);
        }
      },
    );
  });
}

async function _readOauthToken() {
  const fromEnv = _readOauthFromEnv();
  if (fromEnv) return { token: fromEnv, source: 'env' };
  const fromKc = await _readOauthFromKeychain();
  if (fromKc) return { token: fromKc, source: 'keychain' };
  return null;
}

async function getOauthToken() {
  const oauth = await _readOauthToken();
  if (!oauth) {
    throw new Error('OAuth token not found. Run `claude auth login` to sign in to claude.ai, OR set ANTHROPIC_API_KEY to a sk-ant-oat… token.');
  }
  return oauth;
}
module.exports = {
  _readOauthFromEnv,
  _readOauthFromKeychain,
  _readOauthToken,
  getOauthToken,
};