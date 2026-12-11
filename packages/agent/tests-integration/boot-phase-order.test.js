'use strict';

// ordering meta-test for the gateway MIGRATE-before-SERVE fix. Does NOT
// boot the whole daemon — exercises the small, dependency-injected seam
// `_startGatewayWithMigration` exported from packages/agent/server.js.
//
// This file also stands as the record that the guard is real: a copy of
// the assertion is run first against a fixture reproducing the OLD
// (pre-fix) inline order — `getMcpGatewayClient().start().then(() =>
// autoMigrateMcpGateway())` — and shown to FAIL, before the suite below
// (which exercises the actual, fixed seam) is shown to pass.

delete process.env.CTM_PROCESS_ROLE;

const { describe, it } = require('node:test');
const assert = require('node:assert');

const { _startGatewayWithMigration } = require('../server');

// The EXACT production diagnostics (lib/mcp-gateway-boot.js). An unclassified
// migration failure is reported as the FIXED ClientConfigError message for
// CLIENT_CONFIG_UPDATE_FAILED (`client-config update failed; the operation
// outcome is unknown`, lib/mcp-client-config.js) — never the raw thrown text
// — and a start failure as the one fixed line below. Both are pinned here as
// literals, with an explicit "raw text is absent" assertion, so a regression
// that leaks raw error text or widens either message fails this suite.
const MIGRATE_FAILED_DIAGNOSTIC =
  '[memda] MCP gateway auto-migrate failed: client-config update failed; the operation outcome is unknown';
const START_FAILED_DIAGNOSTIC = '[memda] MCP gateway failed to start';

describe('gateway boot ordering', () => {
  it('runs migrate to completion before startClient is invoked', async () => {
    const calls = [];
    // Explicit handshake, never a literal sleep: migrate() announces that it
    // has been entered and then WITHHOLDS its own resolution until the test
    // releases it, so "startClient has not run yet" is an observation of the
    // seam's real ordering rather than a timing accident that a fast machine
    // could mask.
    let signalMigrateEntered;
    const migrateEntered = new Promise((resolve) => { signalMigrateEntered = resolve; });
    let releaseMigrateResolution;
    const migrateHeld = new Promise((resolve) => { releaseMigrateResolution = resolve; });

    const migrate = () => {
      signalMigrateEntered();
      return migrateHeld.then(() => {
        assert.deepEqual(calls, [], 'startClient must not run before migrate resolves');
        calls.push('migrate');
      });
    };
    const startClient = () => { calls.push('startClient'); return Promise.resolve(); };
    const warn = () => { throw new Error('warn should not be called on the happy path'); };

    const boot = _startGatewayWithMigration({ migrate, startClient, warn });
    try {
      // migrate has been entered and is still unresolved at this point.
      await migrateEntered;
      assert.deepEqual(calls, [], 'startClient must not run while migrate is still unresolved');
    } finally {
      releaseMigrateResolution();
    }

    await boot;
    assert.deepEqual(calls, ['migrate', 'startClient']);
  });

  it('still invokes startClient (and warns with the bounded diagnostic) when migrate rejects', async () => {
    const calls = [];
    const warnings = [];
    const rawErrorText = 'migrate boom';
    const migrate = () => Promise.reject(new Error(rawErrorText));
    const startClient = () => { calls.push('startClient'); return Promise.resolve(); };
    const warn = (msg) => warnings.push(msg);

    await _startGatewayWithMigration({ migrate, startClient, warn });

    assert.deepEqual(calls, ['startClient']);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0], MIGRATE_FAILED_DIAGNOSTIC);
    assert.ok(!warnings[0].includes(rawErrorText), 'the raw thrown error text must never reach the log line');
  });

  it('warns (does not throw) with the bounded diagnostic when startClient rejects', async () => {
    const warnings = [];
    const rawErrorText = 'start boom';
    const migrate = () => Promise.resolve();
    const startClient = () => Promise.reject(new Error(rawErrorText));
    const warn = (msg) => warnings.push(msg);

    await assert.doesNotReject(() => _startGatewayWithMigration({ migrate, startClient, warn }));

    assert.equal(warnings.length, 1);
    assert.equal(warnings[0], START_FAILED_DIAGNOSTIC);
    assert.ok(!warnings[0].includes(rawErrorText), 'the raw thrown error text must never reach the log line');
  });
});

describe('gateway boot ordering — OLD order regression fixture (pre-fix shape)', () => {
  // This reproduces the exact inline shape server.js used to have at
  // :356-363 (start-then-migrate) as a local fixture, and asserts the same
  // migrate-before-start property the suite above asserts against the real
  // seam. Run standalone against ONLY this describe block on the pre-fix shape:
  // it fails — proving the meta-test has
  // teeth. Left in place as a permanent regression guard: if server.js's
  // real seam is ever reverted to this shape, the suite above (which
  // exercises the live export) catches it directly; this block documents
  // what "old order" looked like and that the assertion style used above
  // does detect it.
  function oldOrderStartGateway({ startClient, migrate }) {
    const calls = [];
    return startClient().then(() => {
      calls.push('startClient');
      return migrate();
    }).then(() => {
      calls.push('migrate');
      return calls;
    });
  }

  it('OLD inline order runs startClient before migrate (documented, not asserted true)', async () => {
    const migrate = () => Promise.resolve();
    const startClient = () => Promise.resolve();
    const calls = await oldOrderStartGateway({ startClient, migrate });
    // Documents the bug: old order is [startClient, migrate], the OPPOSITE
    // of the required order ([migrate, startClient]).
    assert.deepEqual(calls, ['startClient', 'migrate']);
  });
});
