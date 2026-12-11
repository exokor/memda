'use strict';

// Review ("0 process.env writes outside lib/server-config.js"):
// the seam is a boot-time seed with live getters, so a direct assignment into process.env after
// boot is invisible to every serverConfig.X read until restart. The implementer's count matched
// `process.env.NAME =` and missed the two DYNAMIC forms (`process.env[key] = value` in the
// transport-config writer, `process.env[envVar] = apiKey` in the provider API-key save) — a key
// saved in the UI would not reach the 35 provider reads. Source guard: no dynamic assignment or
// delete into process.env may exist in server.js; the two bootstrap self-defaults that must run
// BEFORE the seam is required (CTM_PROCESS_ROLE, CTM_DB_SHADOW_REPLAY) and the single
// out-of-scope MEMDA_CTM_TOKEN write are the only tolerated static forms.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
// apiSetupSaveProvider (the provider API-key save) lives in
// lib/api/setup-wizard-handlers.js behind the `_deps` seam, so the two guards below read
// server.js plus that module with the seam prefix stripped.
const setupWizardHandlers = fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'setup-wizard-handlers.js'), 'utf8').replace(/\b_deps\./g, '');
const serverAndSetupWizardHandlers = `${server}\n${setupWizardHandlers}`;

test('server.js has no dynamic process.env assignments or deletes (they must go through serverConfig.override)', () => {
  const dynamic = serverAndSetupWizardHandlers.match(/process\.env\[[^\]]+\]\s*=[^=]|delete process\.env\[/g) || [];
  assert.deepEqual(dynamic, [], `dynamic env writes bypass the seam: ${dynamic.join(' | ')}`);
});

test('the transport-config writer and the provider API-key save go through serverConfig.override', () => {
  assert.match(server, /serverConfig\.override\(key, value \|\| undefined, 'transport-config-write'\)/, 'the transport-config writer must use serverConfig.override');
  assert.match(serverAndSetupWizardHandlers, /serverConfig\.override\(envVar, apiKey, 'provider-api-key-save'\)/, 'the provider API-key save must use serverConfig.override');
});

test('serverConfig.override(name, undefined) deletes the name from process.env and the store', () => {
  const serverConfig = require('../lib/server-config');
  const name = 'CTM_TLS_CERT';
  const before = process.env[name];
  try {
    serverConfig.override(name, '/tmp/x.pem', 'test');
    assert.equal(serverConfig[name], '/tmp/x.pem');
    assert.equal(process.env[name], '/tmp/x.pem');
    serverConfig.override(name, undefined, 'test-clear');
    assert.equal(serverConfig[name], undefined);
    assert.equal(name in process.env, false);
  } finally {
    if (before === undefined) delete process.env[name]; else process.env[name] = before;
    serverConfig.override(name, before, 'test-restore');
  }
});
