'use strict';

// The verifier's label-agnostic comparison of SEALED provider credentials (verify.js's model_providers
// .api_key_encrypted column). Split out so verify.js stays inside the repository's file-size cap, and
// a LEAF sibling: like verify.js itself (AC-M3b) it must load NEITHER maps.js, engine.js,
// provider-keys.js NOR any other migrator module -- it shares no code with the migrator, so a bug in
// the migrator's own re-seal cannot be reproduced here. It requires only node builtins and ../brand.js,
// and re-derives everything it needs.
//
// WHY IT EXISTS. The product seals a provider credential as `v1:<iv_b64>:<tag_b64>:<ct_b64>`
// (AES-256-GCM, 12-byte IV, 16-byte tag, AAD = the brand's own label `<slug>-provider-key-v1`, the
// 32-byte key kept OUTSIDE the brain at `<brain dir>/keys/provider.key`). In the export the brand pair
// is NON-identity, so the migrator's target repair re-seals every legacy-sealed row under the TARGET
// label with a FRESH RANDOM IV (provider-keys.js `resealTargetBrain`). The re-seal runs AFTER the
// apply's own verify-dbs step, so a rehearsal's re-run of the verifier sees two rows that are the SAME
// credential but two DIFFERENT ciphertexts -- and a byte comparison calls that a mismatch. This module
// opens each side with its OWN key under EITHER label and compares the PLAINTEXT by sha256 digest, so
// "same credential, resealed under the other label" reads as equal while a genuinely different
// credential (or one that opens under neither label) still mismatches exactly as a byte comparison did.
//
// WHAT IT NEVER DOES: it never returns, logs or throws a plaintext, a key or a ciphertext. The only
// thing it ever yields is the `sealed:sha256:<hex>` digest of a plaintext it opened in memory, and
// verify.js already reports a mismatch by table, primary key and COLUMN only -- never a value -- so the
// digest never reaches a report.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { LEGACY, CURRENT } = require('../brand');

// The key file's names and the sealed format's constants -- brand-free. Only the AAD LABEL spells the
// brand, and that one is DERIVED (sealLabel below), never a literal: a literal would be renamed by the
// export and the legacy label would stop matching what the legacy build sealed.
const KEY_DIR_NAME = 'keys';
const KEY_FILE_NAME = 'provider.key';
const SEALED_PREFIX = 'v1:';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const GCM_OPTIONS = { authTagLength: 16 };
const DIGEST_PREFIX = 'sealed:sha256:';

/** The AAD label one side of the brand pair seals with: `<its stateDirId>-provider-key-v1`. */
function sealLabel(brand, side) {
  const pair = brand || { legacy: LEGACY, current: CURRENT };
  const chosen = side === 'legacy' ? pair.legacy : pair.current;
  return `${chosen.stateDirId}-provider-key-v1`;
}

/**
 * The 32 key bytes from a key file's contents, accepting what the product's own reader accepts: raw 32
 * bytes, 64 hex digits, or base64 of 32 bytes. `null` otherwise -- this is a comparison side, not the
 * migrator's carry, so an unusable key is simply "no opener", never a refusal.
 */
function parseKeyBytes(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw));
  if (buf.length === KEY_BYTES) return buf;
  const text = buf.toString('utf8').trim();
  if (/^[a-f0-9]{64}$/i.test(text)) return Buffer.from(text, 'hex');
  const decoded = Buffer.from(text, 'base64');
  return decoded.length === KEY_BYTES ? decoded : null;
}

/** The key beside `brainPath` (`<dirname(brainPath)>/keys/provider.key`), or null when there is none. */
function readKey(brainPath, fsImpl) {
  if (!brainPath) return null;
  const file = path.join(path.dirname(String(brainPath)), KEY_DIR_NAME, KEY_FILE_NAME);
  let stat;
  try {
    stat = fsImpl.lstatSync(file);
  } catch {
    return null; // expected: no key file beside this brain
  }
  if (!stat.isFile()) return null;
  let raw;
  try {
    raw = fsImpl.readFileSync(file);
  } catch {
    return null; // expected: an unreadable key file is not an opener
  }
  return parseKeyBytes(raw);
}

function isSealed(value) {
  return typeof value === 'string' && value.startsWith(SEALED_PREFIX);
}

// Open a stored `v1:` value under `label`, or throw -- the caller reads a throw as "not this label".
// The messages carry no value: no plaintext, no key, no ciphertext.
function openValue(label, stored, key) {
  const parts = String(stored).slice(SEALED_PREFIX.length).split(':');
  if (parts.length !== 3) throw new Error('sealed provider credential is malformed');
  const iv = Buffer.from(parts[0], 'base64');
  const tag = Buffer.from(parts[1], 'base64');
  const ciphertext = Buffer.from(parts[2], 'base64');
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES || !ciphertext.length) throw new Error('sealed provider credential is malformed');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, GCM_OPTIONS);
  decipher.setAAD(Buffer.from(label, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

// The only value this module ever yields for a sealed cell: a digest of the plaintext it opened. Both
// sides yield the same digest exactly when the two rows carry the same credential.
function digest(plaintext) {
  return DIGEST_PREFIX + crypto.createHash('sha256').update(plaintext).digest('hex');
}

/**
 * A `{ src(value), dst(value) }` pair that projects a sealed `v1:` cell to its plaintext digest, or
 * `null` unless BOTH brains have a readable, parseable key file beside them -- the migrator's own
 * precondition (it never carries a key it could not read, and the apply's pre-repair verify runs before
 * the key reaches the target, where the target key is then still missing and the opener is null, so the
 * byte comparison is left exactly as it was).
 *
 * Each side opens a `v1:` value with its OWN key under EITHER label (the row may still be legacy-sealed
 * or already current-sealed). A value that is not `v1:`, or opens under neither label, is returned
 * UNCHANGED, so it still mismatches exactly as the byte comparison did.
 *
 * @param {{ srcBrainPath: string, dstBrainPath: string, brand?: object, fs?: object }} o
 * @returns {{ src: (value: unknown) => unknown, dst: (value: unknown) => unknown }|null}
 */
function makeSealedOpener({ srcBrainPath, dstBrainPath, brand, fs: fsImpl = fs } = {}) {
  const pair = brand || { legacy: LEGACY, current: CURRENT };
  const srcKey = readKey(srcBrainPath, fsImpl);
  const dstKey = readKey(dstBrainPath, fsImpl);
  if (!srcKey || !dstKey) return null;
  const labels = [sealLabel(pair, 'legacy'), sealLabel(pair, 'current')];
  const project = (key) => (value) => {
    if (!isSealed(value)) return value;
    for (const label of labels) {
      try {
        return digest(openValue(label, value, key));
      } catch {
        /* expected: not this label for this row -- try the next, else return the value unchanged */
      }
    }
    return value;
  };
  return { src: project(srcKey), dst: project(dstKey) };
}

module.exports = { makeSealedOpener };
