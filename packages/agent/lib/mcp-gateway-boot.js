'use strict';

// ONE shared, idempotent callable for "migrate config
// onto the gateway, then start the gateway client" so it can be kicked off
// from an EARLY boot phase (agent.js, right after the credential snapshot,
// before brain.initDb) instead of waiting for server.listen's callback —
// the last step of agent.js's fully sequential await chain. The gateway fork
// living at the END of that chain is what stretches the startup window, not the
// fork/migrate work itself.
//
// server.js's listen callback (the ORIGINAL call site) still calls
// startMcpGatewayEarly() too — the once-latch below makes that call a no-op
// when the early phase already started (or is starting) the gateway, so
// there is exactly one migrate + one fork per boot either way. Both call
// sites apply the SAME eligibility gate: primary-only, so
// transient children (tests, /ctm-dev instances) never fork a gateway.
//
// MIGRATE-before-SERVE ordering
// is preserved exactly: _startGatewayWithMigration always
// resolves migrate() to completion (success OR failure) before invoking
// startClient().

const { getMcpGatewayClient, isGatewayDisabled, resolvePort: resolveGatewayPort } = require('./mcp-gateway-client');
const { getMcpAutoConfigSkipReason, memdaMcpUrl } = require('./mcp-integration');
const { getMcpClientOwnership } = require('./mcp-client-ownership');
const { gatewayMigrateRefused } = require('./mcp-ownership');
const { bootAutoMigrate } = require('./mcp-gateway-migrate');
const { ClientConfigError, isClientConfigError } = require('./mcp-client-config');

// Name WHICH client configuration refused and WHY, using only the two
// fixed-vocabulary fields the error class owns (`client`, `refusal`). Both are
// read THROUGH THEIR DESCRIPTORS — an accessor is never executed, so a hostile
// getter cannot run here and cannot inject text — and only a genuinely owned
// ClientConfigError contributes anything. The message text itself stays the
// fixed ERROR_MESSAGES[code]; the suffix is a bounded `(client=<token>,
// refusal=<class>)` decoration, never a path, file name, parser message or any
// other free text.
function _fixedField(error, key) {
  const descriptor = Object.getOwnPropertyDescriptor(error, key);
  return descriptor && 'value' in descriptor ? descriptor.value : undefined;
}

function _clientAttribution(error) {
  const client = _fixedField(error, 'client');
  const refusal = _fixedField(error, 'refusal');
  const parts = [];
  if (typeof client === 'string') parts.push(`client=${client}`);
  if (typeof refusal === 'string') parts.push(`refusal=${refusal}`);
  return parts.length ? ` (${parts.join(', ')})` : '';
}

function migrationFailureMessage(error) {
  // ONE fixed fallback value (never raw interpolation, never an accessor call
  // on the failure value): used for an unclassified failure AND for a failure
  // whose own diagnostic read throws — both paths return the SAME fixed text.
  const fallback = new ClientConfigError('CLIENT_CONFIG_UPDATE_FAILED').message;
  try {
    if (isClientConfigError(error)) return error.message + _clientAttribution(error);
  } catch {
    return fallback;
  }
  return fallback;
}

// Last-known gateway migrate outcome. null until the first
// startMcpGatewayEarly() call decides eligibility; 'skipped' when the
// gateway isn't eligible this boot (dev/test instances, MEMDA_MCP_GATEWAY=0);
// 'ok'/'failed' mirror whether the migrate() step (not the whole start
// sequence) resolved or rejected. Read by server.js's /healthz seam via
// getGatewayMigrateOutcome() below — behavior unchanged from the old
// module-local variable of the same name in server.js.
let _gatewayMigrateOutcome = null;

// Once-latch: the SAME promise is returned to every caller across the life
// of the process, so a second invocation (the server.js listen-callback
// fallback, when the early phase already ran) never re-migrates or
// re-forks. Reset only by tests (_resetForTests).
let _gatewayBootPromise = null;

function isGatewayEligible(env) {
  return !isGatewayDisabled(env)
    && (!getMcpAutoConfigSkipReason(env) || !!env.MEMDA_MCP_GATEWAY_PORT);
}

// Fire-and-forget-safe fs-only migrate step (no brain DB access), used
// as the default `migrate` dependency below. Logging identical to the
// earlier server.js helper of the same name.
async function autoMigrateMcpGateway(env, warn, { ownership = getMcpClientOwnership, mcpUrl = memdaMcpUrl } = {}) {
  try {
    // One owner per HOME (lib/mcp-ownership.js): an instance that does not own this user's `memda`
    // client registration must not rewrite the shared client configs (or gateway config) to point at
    // its own gateway. A skipped auto-config never consults ownership at all.
    if (gatewayMigrateRefused(env, { ownership, memdaMcpUrl: mcpUrl })) return;
    const result = await bootAutoMigrate({ port: resolveGatewayPort(env) });
    if (result.skipped) return;
    if (result.action === 'enable') {
      const r = result.result;
      console.log(r.alreadyMigrated
        ? '[memda] MCP gateway auto-migrate: already migrated'
        : `[memda] MCP gateway auto-migrate: migrated ${r.migrated} server entr${r.migrated === 1 ? 'y' : 'ies'} to the gateway`);
    } else if (result.action === 'disable') {
      const r = result.result;
      console.log(`[memda] MCP gateway auto-migrate: MEMDA_MCP_GATEWAY=0 — restored ${r.restored} server entr${r.restored === 1 ? 'y' : 'ies'} from snapshot`);
    }
  } catch (err) {
    // Rethrow so _startGatewayWithMigration's seam records
    // _gatewayMigrateOutcome = 'failed' (its .catch also owns the warn
    // line). The ineligible/disable path below attaches its own .catch.
    throw err;
  }
}

// Dependency-injected ordering seam (unit-tested directly by
// tests/boot-phase-order.test.js, tests/deploy-activation-e2e.test.js, and
// the new tests/mcp-gateway-early-bind.test.js) — kept name-and-shape
// identical to the earlier server.js function of the same name so those
// existing tests need no changes.
function _startGatewayWithMigration({ migrate, startClient, warn, env = process.env }) {
  return Promise.resolve()
    .then(() => migrate())
    .then(() => { _gatewayMigrateOutcome = 'ok'; })
    .catch((err) => {
      _gatewayMigrateOutcome = 'failed';
      warn(`[memda] MCP gateway auto-migrate failed: ${migrationFailureMessage(err)}`);
    })
    .then(() => {
      // The ONE boot instrumentation line between "migrate
      // decided" and the client's own probe-and-adopt/fork sequence — see
      // mcp-gateway-client.js's _startInternal/_spawn for the rest of the
      // sequence's log lines. Logging only; no timing/ordering change.
      console.log(`[mcp-gateway] start: probe-and-adopt port=${resolveGatewayPort(env)} (+${Math.round(process.uptime() * 1000)}ms since spawn)`);
      return startClient();
    })
    .catch(() => {
      warn('[memda] MCP gateway failed to start');
    });
}

// The shared callable. `env` defaults to process.env; `deps` lets tests
// inject fake migrate/startClient/warn without touching real ports.
// Idempotent: the SECOND call (from anywhere) returns the SAME promise and
// triggers neither migrate nor startClient again.
function startMcpGatewayEarly({ env = process.env, warn = (msg) => console.warn(msg), deps = {} } = {}) {
  if (_gatewayBootPromise) return _gatewayBootPromise;

  const migrate = deps.migrate || (() => autoMigrateMcpGateway(env, warn));
  const startClient = deps.startClient || (() => getMcpGatewayClient().start());

  if (!isGatewayEligible(env)) {
    // Restore path: MEMDA_MCP_GATEWAY=0 means the sidecar itself never
    // starts, but any PREVIOUSLY-migrated configs still point at it —
    // disableGateway() (inside bootAutoMigrate) is a pure filesystem
    // restore (no gateway process required), so it still runs
    // unconditionally here. Ineligible-for-other-reasons (dev/test
    // instances) also runs it — bootAutoMigrate itself no-ops via the same
    // getMcpAutoConfigSkipReason predicate, so this is safe for transient
    // children too.
    _gatewayMigrateOutcome = 'skipped';
    const ineligibleMigrate = deps.migrateOnIneligible || (() => autoMigrateMcpGateway(env, warn));
    _gatewayBootPromise = Promise.resolve()
      .then(() => ineligibleMigrate())
      .catch((err) => warn(`[memda] MCP gateway auto-migrate failed: ${migrationFailureMessage(err)}`));
    return _gatewayBootPromise;
  }

  _gatewayBootPromise = _startGatewayWithMigration({ migrate, startClient, warn, env });
  return _gatewayBootPromise;
}

function getGatewayMigrateOutcome() {
  return _gatewayMigrateOutcome;
}

// Test-only reset of the once-latch + cached outcome.
function _resetForTests() {
  _gatewayBootPromise = null;
  _gatewayMigrateOutcome = null;
}

module.exports = {
  startMcpGatewayEarly,
  getGatewayMigrateOutcome,
  isGatewayEligible,
  autoMigrateMcpGateway,
  migrationFailureMessage,
  _startGatewayWithMigration,
  _resetForTests,
};
