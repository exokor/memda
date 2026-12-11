'use strict';

// The relay consent fixture.
// The durable per-instance settings row a box carries when its owner has turned the relay
// ON, written BEFORE boot.
//
// Why this exists: a fresh instance is DISABLED, and admission on the relay's ingress listener
// starts CLOSED until the canonical policy loads and says "enabled by this instance's owner"
// (plugins/relay/src/ingress.js — the listener is bound unconditionally, admission is what gates
// it). Core/CTM integration fixtures that dial the relay ingress socket therefore have to seed the
// owner's decision, exactly as a real owner's click on the Access page would, or their requests are
// refused before they reach the wall they are testing.
//
// The shape is the REAL v1 row (plugins/relay/src/policy.js `validatePolicy`): exactly six keys —
// schema, instanceId, revision, enabled, provider, consent — in a 0700 directory as a 0600 file.
// `instanceId` must be the identity the booted process mints: lib/instance-manifest.js takes
// CTM_INSTANCE_ID, then CTM_INSTANCE_TAG, so a fixture that pins a tag pins its instance id too
// (and a fixture that wants a stable id independent of the leased port pins CTM_INSTANCE_ID).
//
// Core tests never require the personal relay plugin by path, so the path/shape are spelled here.

const fs = require('node:fs');
const path = require('node:path');

/** `<dataDir>/relay` — the plugin's own directory (plugins/relay/src/policy.js RELAY_DIR_NAME). */
const RELAY_DIR_NAME = 'relay';
/** `<dataDir>/relay/settings.json` — the ONE durable record of the owner's decision. */
const RELAY_SETTINGS_FILE = 'settings.json';
/**
 * The consent instant. Fixed (never `Date.now()`): a fixture that writes a moving value makes two
 * runs of the same test differ in bytes for no reason, and the policy validator only needs a
 * parseable ISO instant.
 */
const RELAY_CONSENT_AT = '2026-11-07T00:00:00.000Z';

/** The settings path this fixture writes. */
function relaySettingsPath(dataDir) {
  return path.join(String(dataDir || ''), RELAY_DIR_NAME, RELAY_SETTINGS_FILE);
}

/**
 * Write this instance's relay policy with the relay ENABLED, before boot.
 *
 * The row is a valid v1 settings row: `schema:1`, `instanceId`, `revision:1`, `enabled:true`,
 * `provider:null` (this box has no configured relay provider) and a `local-admin` consent row —
 * the source the owner's own local action writes.
 *
 * @param {string} dataDir the CTM data dir the process boots with (its `CTM_DATA_DIR`)
 * @param {string} instanceId the identity that process mints (its `CTM_INSTANCE_ID`/`TAG`)
 * @returns {string} the settings file path
 */
function writeEnabledRelayPolicy(dataDir, instanceId) {
  const dir = path.join(String(dataDir || ''), RELAY_DIR_NAME);
  const file = path.join(dir, RELAY_SETTINGS_FILE);
  // mkdir/write modes are umask-masked, so the chmods are the load-bearing half (the product
  // writer does the same; see plugins/relay/src/policy.js writePolicy).
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  fs.writeFileSync(file, `${JSON.stringify({
    schema: 1,
    instanceId: String(instanceId || ''),
    revision: 1,
    enabled: true,
    provider: null,
    consent: { source: 'local-admin', at: RELAY_CONSENT_AT },
  }, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return file;
}

module.exports = {
  RELAY_CONSENT_AT,
  RELAY_DIR_NAME,
  RELAY_SETTINGS_FILE,
  relaySettingsPath,
  writeEnabledRelayPolicy,
};
