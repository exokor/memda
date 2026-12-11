'use strict';

// Extracted from lib/mcp-integration.js, which
// lib/mcp-gateway-migrate.js required at module top level purely to reach
// getMcpAutoConfigSkipReason (mcp-integration.js in turn lazily requires
// mcp-gateway-migrate.js inside a function for discoverPluginProvidedServers, so the pair
// formed a 2-file cycle). Both sides now depend downward on this shared leaf.

const os = require('os');

function _mcpAutoConfigFlag(env = process.env) {
  return String(env.MEMDA_MCP_AUTO_CONFIG || '').trim().toLowerCase();
}

function _isExplicitMcpAutoConfigEnabled(env = process.env) {
  const value = _mcpAutoConfigFlag(env);
  return value === '1' || value === 'true' || value === 'yes' || value === 'on' || value === 'force';
}

function _isExplicitMcpAutoConfigDisabled(env = process.env) {
  const value = _mcpAutoConfigFlag(env);
  return value === '0' || value === 'false' || value === 'no' || value === 'off';
}

function _looksLikeTransientInstance(env = process.env) {
  // node --test stamps NODE_TEST_CONTEXT into every test process; a server the
  // suite spawns inherits it unless the test scrubs env. A test instance must
  // never rewrite the user's real ~/.claude/CLAUDE.md / MCP configs (this
  // happened live: suite-booted servers on random ports repointed the global
  // memda routing block at an ephemeral worktree).
  if (env.NODE_TEST_CONTEXT) return true;

  const tag = String(env.CTM_INSTANCE_TAG || '').trim().toLowerCase();
  if (/^(dev|render-test|test|e2e|ctm-dev)(?:[-_]|$)/.test(tag)) return true;

  const paths = [
    env.CTM_DATA_DIR,
    env.MEMDA_DATA_DIR,
    env.MEMDA_SESSIONS_DIR,
  ].map(v => String(v || '').replace(/\\/g, '/'));

  // A primary's data dirs never live under a temp root. Any instance whose data
  // dirs do (mkdtemp fixtures, dev instances) is transient regardless of how
  // the directory happens to be named — the old named-prefix allowlist missed
  // e.g. macOS /var/folders/.../T/ctm-test-* fixtures.
  const tempRoots = ['/tmp/', '/private/tmp/', '/private/var/folders/', '/var/folders/'];
  const osTmp = String(os.tmpdir() || '').replace(/\\/g, '/').replace(/\/$/, '');
  return paths.some((p) => {
    if (!p) return false;
    if (osTmp && (p === osTmp || p.startsWith(osTmp + '/'))) return true;
    return tempRoots.some(root => p.startsWith(root) || p.includes('/' + root.replace(/^\//, '')));
  });
}

function getMcpAutoConfigSkipReason(env = process.env) {
  if (_isExplicitMcpAutoConfigDisabled(env)) return 'disabled';
  if (_isExplicitMcpAutoConfigEnabled(env)) return '';
  if (_looksLikeTransientInstance(env)) return 'transient_instance';
  return '';
}

module.exports = { getMcpAutoConfigSkipReason };
