'use strict';

// This machine's OWN
// `{ encKey, encKeySig }` peer-block fields — the X25519 encryption key a credential wrap is
// addressed to, and its Ed25519 binding signature.
//
// ONE owner, so every channel that advertises the member identity (the instance manifest the hub
// reads, `lib/api/machine-pool.js`'s roster self block) shares ONE memoized signer and can never
// drift. Kept in its own small module (not inside either caller) so `machine-pool.js` shrinks rather
// than grows and the two callers do not reach into each other.

const { loadEncIdentity, signEncKey } = require('./pool-credential-crypto');
// The member Ed25519 signer — the same primitive every other peer advertisement signs with.
const { signDetached } = require('./peer-identity');

/** This machine's own minted id — '' rather than a throw before boot has primed identity. */
function _instanceId() {
  try {
    const identity = require('./instance-identity-access').getInstanceIdentity({ required: false });
    return (identity && identity.instanceId) || '';
  } catch {
    return ''; // expected: identity is not ready yet (early boot / pre-initDb)
  }
}

// Memoized on `(encKey, instanceId)` so a roster/manifest read does not re-sign, and a dataDir or
// instance change can never serve a stale signature. A failed load returns null (both fields omitted)
// and NEVER throws — a machine with no encryption identity advertises no encKey.
let _cacheKey = null;
let _cache = null;

/**
 * The `{ encKey, encKeySig }` this machine advertises, or `null` when it has no encryption identity
 * (or the binding cannot be signed). Never throws.
 *
 * @returns {{encKey:string, encKeySig:string}|null}
 */
function selfEncFields() {
  try {
    const identity = loadEncIdentity({});
    if (!identity || !identity.encKey) return null;
    const instanceId = _instanceId();
    const cacheKey = `${identity.encKey}\n${instanceId}`;
    if (_cacheKey !== cacheKey) {
      const encKeySig = signEncKey({ instanceId, encKey: identity.encKey }, { signDetached });
      _cacheKey = cacheKey;
      _cache = encKeySig ? { encKey: identity.encKey, encKeySig } : null;
    }
    return _cache;
  } catch {
    return null; // expected: no encryption identity ⇒ both fields are omitted (never fatal)
  }
}

module.exports = { selfEncFields };
