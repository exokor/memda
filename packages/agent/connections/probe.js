'use strict';

// Connection probe — the `connections` scheduler job's
// body ("A single `connections` scheduler job probes them every 5 min").
//
// It probes the five kinds the record knows — slack, gmail, calendar, github, mcp_gateway —
// and writes every outcome through ONE write op, `reportConnection`
// (brain/connection-store.js). Nothing here stores state: the store is the
// authority, and this module is the thing that keeps it true.
//
// Two rules the surface depends on:
//   - **kinds are independent.** A throw inside one probe becomes THAT kind's
//     `degraded` with the error text; every other kind is still probed and
//     reported. A single unreachable provider must not blank the whole page.
//   - **no credentials in `detail`.** Slack's team/user ids and token expiry are
//     facts; the token itself never leaves this module (and the store refuses a
//     credential-looking detail key outright).
//   - **github is metadata-only.** Its probe is the injected `inspectGithub`
//     (github/connection-inspector.js over the provider-owned metadata snapshot):
//     no user-visible network verification, no CLI spawn, no login. Only a human
//     Connect/Reconnect click may verify an account.
//
// `deps` is the whole provider surface, injectable so the probe can be tested
// with zero network: `slackMcp`, `slackAuthTest`, `listGoogleAccounts`,
// `inspectGithub`, `fetchGatewayStatus`, `isGatewayDisabled`, `platform`, `env`.
// Production defaults are resolved lazily inside `resolveDeps`, so importing this
// module never loads a provider client (or opens a token file).
//
// The access seam is the same `{read, write}` pair jobs/job-runner.js builds
// (worker-local reads, writes through loops/brain-write). The probe only WRITES —
// it has no question for the record — but callers hand over the same seam object,
// so `read` is accepted and ignored on purpose rather than being a second shape.

const KIND_LIST = Object.freeze(['slack', 'gmail', 'calendar', 'github', 'mcp_gateway']);

// Slack's permanent-failure vocabulary: these mean the stored token can never work
// again and a human has to re-authorize. Anything else (ratelimited, request
// timeouts, a socket error) is transient → `degraded`.
const SLACK_RECONNECT_ERRORS = Object.freeze([
  'invalid_auth',
  'token_expired',
  'token_revoked',
  'account_inactive',
  'not_authed',
]);

// The `state` values lib/mcp-gateway-downstream.js#summarizeServer() emits per
// configured server: 'warm' | 'spawning' | 'backoff' | 'cold' for class 'local',
// 'external' for class 'remote', 'skipped' for class 'invalid' — and, when the
// worker nests its own block, the same value under `downstream.state`
// (workers/mcp-gateway-process.js#mergeServerStatus). Healthy means "a call would
// be served": 'warm' (a live session), 'external' (a remote proxy), 'spawning'
// (starting now) and 'cold' — local servers are spawned on demand and the idle
// reap (lib/mcp-gateway-downstream.js, default 5 min) returns every quiet server to
// 'cold', so 'cold' is the normal resting state, not a fault. 'backoff' (repeated
// spawn failures) and 'skipped' (invalid config) — and any value a future build
// adds — are unhealthy and named in `detail.unhealthy`.
const GATEWAY_HEALTHY_STATES = Object.freeze(['warm', 'external', 'spawning', 'cold']);

const SLACK_AUTH_TEST_TIMEOUT_MS = 10_000;
const GATEWAY_STATUS_TIMEOUT_MS = 3_000;

function errorText(error) {
  if (!error) return '';
  return String(error.message || error);
}

// `auth.test` is called HERE rather than through `lib/slack-web.js#slackWebApi`,
// even though that helper owns Slack's HTTP shape. Reason: lib/slack-web.js
// requires `../brain` at its top for the DM-alias cache (`brain.setSlackDmAlias`
// in refreshDmAliasMap/resolveDmChannelForUser), and this probe is the body of the
// `connections` SCHEDULER JOB — which runs inside a runtime worker whose brain
// handle is opened READ-ONLY (lib/runtime-worker-env.js). Pulling a direct brain
// writer into that module graph is exactly what
// tests/worker-job-direct-write-gate.test.js forbids (zero baseline), and the
// probe does not need the alias cache: it makes ONE read-shaped call.
//
// So the call is made locally and kept to the contract the state machine reads:
//   - GET, Bearer `Authorization` (the shape lib/slack-web.js itself uses for
//     auth.test — it is in that module's GET_METHODS set — so this is the
//     known-good request, not a second invention);
//   - a bounded timeout (`AbortSignal.timeout`, SLACK_AUTH_TEST_TIMEOUT_MS ≤ 10 s);
//   - every failure rethrows a SANITIZED error: the token is redacted out of the
//     message and `xox…`-shaped strings, and Slack's own `error` field is copied
//     onto `.slackError` — that field, not the message, is what probeSlack maps
//     onto reconnect_required vs degraded.
function redactCredentials(value, token) {
  let text = String(value == null ? '' : value);
  if (token) text = text.split(String(token)).join('[REDACTED]');
  return text.replace(/\bxox[a-z]-[A-Za-z0-9._~+/=-]+/gi, '[REDACTED]');
}

function sanitizedSlackError(error, token) {
  const safe = new Error(redactCredentials(error?.message || error || 'Slack request failed', token));
  safe.slackError = redactCredentials(error?.slackError || '', token);
  return safe;
}

async function defaultSlackAuthTest(token) {
  let response;
  try {
    response = await globalThis.fetch('https://slack.com/api/auth.test', {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(SLACK_AUTH_TEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw sanitizedSlackError(error, token); // transport/timeout → degraded
  }
  let data;
  try {
    data = await response.json();
  } catch (error) {
    throw sanitizedSlackError(error, token);
  }
  if (!data || typeof data !== 'object') {
    throw sanitizedSlackError(Object.assign(new Error('Slack auth.test returned a malformed response'), { slackError: 'malformed_response' }), token);
  }
  if (!data.ok) {
    throw sanitizedSlackError(Object.assign(new Error(`Slack auth.test: ${data.error || 'unknown_error'}`), { slackError: data.error || 'unknown_error' }), token);
  }
  return data;
}

/**
 * The PRODUCTION github inspector, resolved lazily so importing this module still loads no
 * provider client. It takes the probe's own options (`{env}`), so the probe's `deps.env` reaches
 * the runtime exactly like the other providers' env does.
 *
 * Exported because both probe HOSTS must inject the same default explicitly — agent.js's
 * main-thread run and lib/scheduler-worker-jobs.js's worker branch — and packages/agent/lib may not take a
 * new module edge on memda (tools/dependency-lint.js's shared-memda layer), so the scheduler branch
 * names THIS function instead of requiring the runtime module itself.
 */
function defaultInspectGithub(options = {}) {
  return require('../github/runtime').inspectGithubConnection(options);
}

function resolveDeps(deps = {}) {
  const resolved = {
    slackMcp: deps.slackMcp || require('../tools/slack-mcp'),
    slackAuthTest: deps.slackAuthTest || defaultSlackAuthTest,
    listGoogleAccounts: deps.listGoogleAccounts || (() => {
      const gwsSetup = require('../skills/_bundled/gws-workspace/setup');
      return typeof gwsSetup.listAccounts === 'function' ? gwsSetup.listAccounts() : [];
    }),
    // metadata only (see the header): the production inspector is the runtime's, which reads
    // THIS machine's account snapshot and never touches a provider file, a CLI or the network.
    inspectGithub: deps.inspectGithub || defaultInspectGithub,
    fetchGatewayStatus: deps.fetchGatewayStatus || ((options) => {
      const { getMcpGatewayClient } = require('../lib/mcp-gateway-client');
      return getMcpGatewayClient().fetchStatus(options);
    }),
    isGatewayDisabled: deps.isGatewayDisabled || ((env) => {
      const { isGatewayDisabled } = require('../lib/mcp-gateway-client');
      return isGatewayDisabled(env);
    }),
    platform: deps.platform || process.platform,
    env: deps.env || process.env,
  };
  for (const name of ['slackMcp', 'slackAuthTest', 'listGoogleAccounts', 'inspectGithub', 'fetchGatewayStatus', 'isGatewayDisabled']) {
    if (resolved[name] == null) throw new TypeError(`probeConnections deps.${name} must be a function or object`);
  }
  return resolved;
}

/**
 * Slack: the stored user token, refreshed through tools/slack-mcp.js's own window
 * (never re-implemented here), then verified against `auth.test`.
 *
 *   no token                → disabled {reason: 'no_token'}
 *   auth.test ok            → ok {team_id, user_id, expires_at_ms}
 *   permanent auth failure  → reconnect_required
 *   anything else           → degraded
 */
async function probeSlack(deps) {
  const loaded = deps.slackMcp.loadToken ? deps.slackMcp.loadToken() : null;
  if (!loaded || !loaded.access_token) {
    return { state: 'disabled', error: null, detail: { reason: 'no_token' } };
  }
  // "refresh if expiresAt − now < 120000". That window lives in
  // tools/slack-mcp.js#ensureValidToken (TWO_HOURS), which is deliberately NOT
  // re-implemented or edited here — the probe asks and then uses whatever token is
  // on disk afterwards. `false` means the token exists but could not be refreshed;
  // the stored one is still tried, and Slack's own error decides the state.
  let refreshed = false;
  try {
    refreshed = Boolean(await deps.slackMcp.ensureValidToken?.());
  } catch (_error) {
    // expected: refresh failures are ALREADY swallowed inside tools/slack-mcp.js;
    // a throw here means the module itself is unusable, which is a token we cannot
    // verify — keep the loaded one and let auth.test decide.
    refreshed = false;
  }
  const token = (refreshed && deps.slackMcp.loadToken ? deps.slackMcp.loadToken() : null) || loaded;
  try {
    const result = await deps.slackAuthTest(token.access_token) || {};
    return {
      state: 'ok',
      error: null,
      detail: {
        team_id: result.team_id || token.team_id || null,
        user_id: result.user_id || token.user_id || null,
        expires_at_ms: Number.isFinite(Number(token.expiresAt)) ? Number(token.expiresAt) : null,
      },
    };
  } catch (error) {
    const slackError = String(error?.slackError || '');
    if (SLACK_RECONNECT_ERRORS.includes(slackError)) {
      return { state: 'reconnect_required', error: slackError, detail: {} };
    }
    return { state: 'degraded', error: errorText(error) || 'auth.test failed', detail: {} };
  }
}

/** live-capabilities.js:150 — usable = (hasAccessToken || hasRefreshToken) && !reauthRequired. */
function usableAccountCount(accounts) {
  return accounts.filter((account) => (
    Boolean(account && (account.hasAccessToken || account.hasRefreshToken)) && !account.reauthRequired
  )).length;
}

function firstRefreshError(accounts) {
  const withError = accounts.find((account) => account && account.lastRefreshError);
  return withError ? String(withError.lastRefreshError) : '';
}

// No network call: the Google probe reads the account files the same way
// runtime/live-capabilities.js always has. `testApis` is the setup page's tool and
// is deliberately not used here — the probe runs every five minutes and must stay
// offline-cheap.
function probeGmail(accounts) {
  if (!accounts.length) return { state: 'disabled', error: null, detail: { reason: 'no_accounts' } };
  const usable = usableAccountCount(accounts);
  if (usable > 0) return { state: 'ok', error: null, detail: { accounts: usable } };
  return {
    state: 'reconnect_required',
    error: firstRefreshError(accounts) || 'reauth required',
    detail: { accounts: 0 },
  };
}

// Calendar mirrors runtime/live-capabilities.js:37 — on macOS the native Calendar
// is a real source, so "no usable Google account" is `ok` with `{source: 'macos'}`
// rather than a broken connection.
function probeCalendar(accounts, platform) {
  const usable = usableAccountCount(accounts);
  if (usable > 0) return { state: 'ok', error: null, detail: { accounts: usable } };
  if (platform === 'darwin') return { state: 'ok', error: null, detail: { source: 'macos' } };
  if (accounts.length > 0) {
    return {
      state: 'reconnect_required',
      error: firstRefreshError(accounts) || 'reauth required',
      detail: { accounts: 0 },
    };
  }
  return { state: 'disabled', error: null, detail: { reason: 'no_accounts' } };
}

function gatewayServerState(entry) {
  if (!entry || typeof entry !== 'object') return null;
  // The worker nests the DownstreamManager's per-server block under `downstream`;
  // a bare hub-only payload has no `state` at all (see the constant's comment).
  return entry.state || (entry.downstream && entry.downstream.state) || null;
}

async function probeGateway(deps) {
  if (deps.isGatewayDisabled(deps.env)) {
    return { state: 'disabled', error: null, detail: { reason: 'gateway_disabled' } };
  }
  const status = await deps.fetchGatewayStatus({ timeoutMs: GATEWAY_STATUS_TIMEOUT_MS });
  if (!status) {
    return { state: 'degraded', error: 'gateway /_status unreachable', detail: {} };
  }
  const servers = status.servers && typeof status.servers === 'object' ? status.servers : {};
  const names = Object.keys(servers);
  const unhealthy = names.filter((name) => !GATEWAY_HEALTHY_STATES.includes(gatewayServerState(servers[name])));
  return {
    state: unhealthy.length ? 'degraded' : 'ok',
    error: unhealthy.length ? `unhealthy gateway servers: ${unhealthy.join(', ')}` : null,
    detail: {
      port: Number.isFinite(Number(status.port)) ? Number(status.port) : null,
      servers: names.length,
      unhealthy,
    },
  };
}

async function probeKind(kind, deps) {
  if (kind === 'slack') return probeSlack(deps);
  if (kind === 'github') return probeGithub(deps);
  if (kind === 'mcp_gateway') return probeGateway(deps);
  const accounts = deps.listGoogleAccounts() || [];
  return kind === 'gmail' ? probeGmail(accounts) : probeCalendar(accounts, deps.platform);
}

/**
 * GitHub: the provider-owned metadata snapshot, summarized by github/connection-inspector.js.
 *
 * The inspector already returns the `{state, error, detail}` triple and never throws for a
 * missing/malformed metadata world (it degrades), so this is a passthrough by construction: the
 * probe does not add a decision the inspector did not make. It is NOT a place to "double check"
 * with an API call — that is what the human Connect/Reconnect click is for.
 */
async function probeGithub(deps) {
  const outcome = await deps.inspectGithub({ env: deps.env });
  if (!outcome || typeof outcome !== 'object' || typeof outcome.state !== 'string') {
    return { state: 'degraded', error: 'github inspector returned no state', detail: {} };
  }
  return {
    state: outcome.state,
    error: outcome.error == null ? null : String(outcome.error),
    detail: outcome.detail || {},
  };
}

/**
 * Probe the requested kinds (all five by default) and report each outcome.
 * Returns the written rows, in surface order (same order as `listConnections`).
 *
 * @param {object} options
 * @param {Function} options.write     the access seam's write (`(method, args) => ...`)
 * @param {Function} [options.now]     clock; a NUMBER crosses the owner boundary. Sampled once for
 *                                     the tick and once more, at completion, for github (see
 *                                     the report-clock comment in the loop).
 * @param {object}   [options.deps]    providers (see above)
 * @param {string[]} [options.kinds]   subset to probe — the view's per-card "Check
 *                                     now" posts one kind (GET /connections/:kind/probe)
 */
async function probeConnections({ write, now = Date.now, deps = {}, kinds = KIND_LIST } = {}) {
  if (typeof write !== 'function') {
    throw new TypeError('probeConnections requires a write(method, args) accessor');
  }
  const selected = kinds === KIND_LIST ? KIND_LIST : Array.from(kinds || []);
  const unknown = selected.find((kind) => !KIND_LIST.includes(kind));
  if (unknown) {
    const error = new Error(`unknown connection kind: ${unknown}`);
    error.code = 'invalid_connection_kind';
    throw error;
  }
  const sample = () => (typeof now === 'function' ? now() : Number(now));
  // The tick's own clock: sampled once, and what every kind that proves reachability ITSELF reports
  // with (Slack's auth.test, the Google account files, the gateway /_status all run inside this
  // probe, so "when the probe ran" is the honest report time for them).
  const at = sample();
  const resolved = resolveDeps(deps);
  const rows = [];
  for (const kind of selected) {
    let outcome;
    try {
      outcome = await probeKind(kind, resolved);
    } catch (error) {
      // one kind's failure is that kind's `degraded` — never an abort
      outcome = { state: 'degraded', error: errorText(error) || 'probe failed', detail: {} };
    }
    // Github does not prove reachability here — it reads local metadata that an explicit
    // check may have refreshed WHILE this probe was running. Reporting it with the tick's
    // start-of-loop clock would date that fresh observation after its own report and make the
    // store reject it as "from the future" (connection-store.js#observedGithubOkMs), so github's
    // report clock is sampled at COMPLETION of its inspection. Every other kind keeps the tick
    // clock above.
    const reportAt = kind === 'github' ? sample() : at;
    const written = await write('reportConnection', [kind, {
      state: outcome.state,
      error: outcome.error == null ? null : outcome.error,
      detail: outcome.detail || {},
      now: reportAt,
    }]);
    rows.push(written && written.row ? written.row : { kind, state: outcome.state, detail: outcome.detail || {} });
  }
  return rows;
}

module.exports = {
  probeConnections,
  KIND_LIST,
  SLACK_RECONNECT_ERRORS,
  GATEWAY_HEALTHY_STATES,
  defaultInspectGithub,
};
