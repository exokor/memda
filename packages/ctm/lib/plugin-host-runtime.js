'use strict';

// CTM's side of the
// generic plugin host — the adapters behind `api.instance`, `api.ingress.setEnabled` and
// `api.network`, installed into packages/shared/plugin-host BEFORE plugins load.
//
// Call install() once, early (server/init/01.js, immediately before loadPlugins()): a plugin reads
// these during activate(), and the host must be able to answer or refuse at that moment.
//
//   api.instance.read() answers from lib/instance-identity-access.js's boot-primed memo when it is
//   populated, else from a READ-ONLY point read of the identity row the boot path already
//   established. Nothing here invents, hashes or defaults an id, and — see _establishedInstanceId
//   below — nothing here can CREATE one either: before the identity exists the read still fails
//   closed with the named code `instance_identity_not_ready`, which a plugin may surface.
//
//   Why the fallback (the latch fix): a plugin decides its boot-time admission EXACTLY ONCE,
//   from one read of this adapter (the relay's ingress onAttach: plugins/relay/src/ingress.js).
//   Because the boot-primed memo can legitimately be empty at that instant — the boot mint may not
//   have landed yet, and initDb/connectDb/closeDb clear the memo — a memo-only read let a transient
//   `instance_identity_not_ready` latch that plugin's listener closed for the process's life, with
//   nothing to re-evaluate it. Reading the established row instead keeps the answer fail-closed
//   before the identity exists and correct as soon as it does.
//
//   Why the fallback is NOT lib/instance-identity-access.js#getInstanceIdentity (a
//   follow-up, the cross-box regression): that accessor's miss path is `_deriveNow()` ->
//   db.js#getCurrentHostedInstanceIdStrict() -> getOrCreateInstanceIdentity(), an OR-CREATE path
//   (db/parts/06-current-hosted.js:111-153 -> packages/shared/host-identity.js:213-248 -> mintInstanceId).
//   A plugin-visible READ must not be able to mint: a read landing after an initDb/connectDb/closeDb
//   memo invalidation re-entered the mint carrying the row's own value as `priorInstanceId`, and a
//   fingerprint/locator/identity-file mismatch at that moment re-minted `ctm-hub` as
//   `ctm-hub-<6hex>` — an instance renaming itself mid-boot, which breaks every pairing map that
//   pinned the old id (the cross-box case). See _establishedInstanceId.

const os = require('node:os');
const pluginHost = require('@memda/shared/plugin-host');
const pluginIngress = require('./plugin-ingress');
const pluginNetwork = require('./plugin-network');

let _deps = null;

/** Test/boot seam: inject the identity, data-dir and hostname sources. */
function configure(deps = {}) {
  _deps = { ...(_deps || {}), ...deps };
}

function resetForTests() {
  _deps = null;
}

function _dataDir() {
  return _deps && typeof _deps.getDataDir === 'function' ? _deps.getDataDir() : require('./data-dir').getDataDir();
}

function _hostname() {
  return _deps && typeof _deps.getHostname === 'function' ? _deps.getHostname() : os.hostname();
}

/**
 * The boot identity: the boot-primed memo when it holds one, else the identity row the boot path has
 * ALREADY established. Never a fabricated fallback — a hostname hash, a literal or a default is not
 * an identity, so an identity that is not established yet stays the named fail-closed gap.
 */
function _cachedInstanceId() {
  const access = require('./instance-identity-access');
  const primed = _deps && typeof _deps.getCachedInstanceId === 'function'
    ? _deps.getCachedInstanceId
    : access.getCachedInstanceId;
  try {
    const id = primed();
    if (typeof id === 'string' && id) return id;
  } catch {
    // expected: an unprimed identity module answers '' (or throws) — the read below decides
  }
  const read = _deps && typeof _deps.getInstanceIdentity === 'function'
    ? _deps.getInstanceIdentity
    : _establishedInstanceId;
  try {
    const identity = read({ required: false });
    const id = typeof identity === 'string'
      ? identity.trim()
      : (identity && typeof identity.instanceId === 'string' ? identity.instanceId : '');
    return id;
  } catch {
    return ''; // expected: an identity that cannot be read yet answers '' and read() names the gap
  }
}

/**
 * READ-ONLY view of the identity the boot path has already established: the `instance_identity` row
 * on the core handle — the same point read lib/session-group-stamp.js#_readLocalId (`:92-105`) and
 * lib/conversation-item-clock.js#localConversationInstanceId (`:71-89`) use. It NEVER creates,
 * derives, hashes or suffixes an id.
 */
function _establishedInstanceId() {
  try {
    const db = _deps && typeof _deps.getCoreDb === 'function' ? _deps.getCoreDb() : _coreDb();
    const row = db ? db.prepare('SELECT instance_id FROM instance_identity LIMIT 1').get() : null;
    const id = String((row && row.instance_id) || '').trim();
    return id ? { instanceId: id } : null;
  } catch {
    return null; // expected: no core handle / no identity table yet (pre-initDb) -> read() names the gap
  }
}

/** The production core handle, resolved lazily so requiring this file never boots the database. */
function _coreDb() {
  const dbModule = require('../db');
  if (typeof dbModule.getDomainDb === 'function') return dbModule.getDomainDb('core');
  if (typeof dbModule.getDb === 'function') return dbModule.getDb();
  return null;
}

function _outboundOnly() {
  try {
    const self = _deps && _deps.machineSelf ? _deps.machineSelf : require('./machine-self');
    return self.current().outboundOnly === true;
  } catch {
    return false; // expected: an unloaded machine-self row keeps the historical default
  }
}

function instanceIdentityNotReady() {
  const error = new Error('instance_identity_not_ready: this instance has no boot-primed identity yet');
  error.code = 'instance_identity_not_ready';
  return error;
}

/** The `api.instance` adapter. */
const instanceAdapter = Object.freeze({
  read() {
    const instanceId = _cachedInstanceId();
    if (!instanceId) throw instanceIdentityNotReady();
    return Object.freeze({
      instanceId,
      dataDir: String(_dataDir()),
      hostname: String(_hostname()),
      outboundOnly: _outboundOnly(),
    });
  },
});

/** The `api.ingress.setEnabled` adapter (admission + marked-socket control, lib/plugin-ingress.js). */
function ingressAdapter() {
  return pluginIngress.ingressControlAdapter;
}

/** The `api.network` adapter: a durable origin ledger + public-URL providers for this data dir. */
function networkAdapter({ serverConfig } = {}) {
  return pluginNetwork.createAdapter({
    dataDir: _dataDir(),
    serverConfig: serverConfig || require('./server-config'),
    logger: (_deps && _deps.logger) || console,
  });
}

/**
 * Install every adapter and hand them back. Idempotent per process (a second call replaces the
 * adapters with equivalents), and safe to call before the DB is open: nothing here reads it.
 */
function install({ serverConfig } = {}) {
  const network = networkAdapter({ serverConfig });
  // Warm the durable rows WITHOUT blocking boot: boot must not wait on the filesystem, and a plugin
  // still has to register its origin before anything is admitted. Every mutation awaits the same
  // promise (`allowOrigin`/`releaseOrigin` load before they write), so a warm read only saves latency.
  // A failure is reported here and never thrown into boot; the ledger itself refuses to be trusted.
  const ledgerReady = network.loadLedger()
    .catch((error) => console.warn(`[plugin-host-runtime] origin ledger warm read failed: ${(error && error.message) || error}`));
  const ingress = ingressAdapter();
  pluginHost.setHostAdapters({ instance: instanceAdapter, ingress, network });
  return { instance: instanceAdapter, ingress, network, ledgerReady };
}

module.exports = {
  configure,
  resetForTests,
  install,
  instanceAdapter,
  networkAdapter,
  ingressAdapter,
  instanceIdentityNotReady,
  INSTANCE_IDENTITY_NOT_READY: 'instance_identity_not_ready',
};
