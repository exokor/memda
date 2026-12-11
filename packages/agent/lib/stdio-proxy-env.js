'use strict';

// Every env name the Memda stdio proxy reads to identify or authenticate its CALLER.
// The managed Codex [mcp_servers."memda"] block forwards exactly these by name
// (env_vars); a block missing any of them is drift. Values never leave the env.
const STDIO_PROXY_CALLER_ENV = Object.freeze(['CTM_SESSION_ID', 'CODEX_THREAD_ID', 'MEMDA_API_TOKEN']);
// Mirror of codex-rs/rmcp-client/src/utils.rs DEFAULT_ENV_VARS (head 322bbf4d848). Tests only:
// build the env a Codex-launched proxy actually receives (this list + env_vars names present in
// the launcher's env). Absent names are skipped upstream (utils.rs filter_map(env::var_os)).
const CODEX_STDIO_DEFAULT_ENV = Object.freeze(['HOME', 'LOGNAME', 'PATH', 'SHELL', 'USER',
  '__CF_USER_TEXT_ENCODING', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR', 'TZ']);

// The child env Codex builds for a stdio MCP server: the upstream 11-name
// allowlist plus the server block's `env_vars` names, each copied from the
// LAUNCHING process's env only when that key is present. Never anything else.
function codexStdioChildEnv(launcherEnv, envVarsNames) {
  const env = {};
  const names = [];
  const extra = Array.isArray(envVarsNames) ? envVarsNames : [];
  for (let i = 0; i < CODEX_STDIO_DEFAULT_ENV.length; i += 1) names.push(CODEX_STDIO_DEFAULT_ENV[i]);
  for (let i = 0; i < extra.length; i += 1) if (!names.includes(extra[i])) names.push(extra[i]);
  for (let i = 0; i < names.length; i += 1) {
    const name = names[i];
    if (launcherEnv && launcherEnv[name] !== undefined) env[name] = launcherEnv[name];
  }
  return env;
}

module.exports = { STDIO_PROXY_CALLER_ENV, CODEX_STDIO_DEFAULT_ENV, codexStdioChildEnv };
