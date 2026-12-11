'use strict';

// hash-pin retarget companion rule.
//
// OBSERVED DEADLOCK. A checked-in lint baseline may PIN the sha256 of another file's bytes at a
// top-level key (the floors ratchet spells it `"corpus_sha256": "<64 hex>"`), and a companion test
// asserts the pinned value equals the digest of the checked-in fixture. (tools/check-isolated-commit.js)
// requires every `lint/*baseline*.json` to be committed ALONE, so any edit to the hashed file has NO
// green commit order: the ledger alone mismatches the old fixture bytes, and the fixture plus its code
// alone mismatches the old pin -- both observed from the pre-commit hook itself. The fix is a narrow,
// generic rule: a pinned ledger whose ONLY staged change is retargeting its pins is a COMPANION that
// may ride with the files it re-hashes (and with the code that changed them), exactly the way 's
// key-move-only ledgers ride (tools/check-isolated-commit/parts/02-merge-commit.js#keyMoveOnlyLedgers).
//
// A baseline DECLARES its pins with a top-level object
//
//   "hash_pins": { "<pin key>": "<repo-relative path of the file whose bytes it hashes>" }
//
// and a staged `*baseline*.json` lint ledger (the checker's own `isLintBaseline`) is admitted as a
// companion riding with ANY co-staged files iff ALL of these hold:
//
//   1. the ledger exists at HEAD, parses as a JSON object at HEAD and staged, and HEAD declares
//      `hash_pins` (a plain object of non-empty string -> non-empty string); the staged `hash_pins`
//      is deep-equal to HEAD's;
//   2. every top-level key other than the declared pin keys and NEW `reason-*` keys has a value
//      identical between HEAD and staged (`JSON.stringify` compare); no key is removed; existing
//      `reason-*` keys are unchanged; and at least one NEW `reason-*` key with a non-empty string
//      value is added;
//   3. at least one declared pin key changed value; each changed pin's new value is a 64-hex string,
//      its declared path is staged in this commit (added or modified, not deleted), and the sha256 of
//      that STAGED path's bytes equals the new pin value. A pin that did not change needs nothing;
//   4. the rule never applies to quarantine.json, .private-data-baseline.json, golden files,
//      source-pins, or any ledger that is not `isLintBaseline` -- even if such a file carried
//      `hash_pins`;
//   5. no path list: nothing here names a project or a specific file.
//
// Any ledger diff failing any condition is classified exactly as today (refused as non-isolated when
// co-staged with code). Every reader is INJECTED (the checker's `stagedBytes` / `parentBytes` /
// `isStagedDeletion`), so the proof shells out only through the caller's own helpers and a copy of the
// checker without this module keeps working (the caller wires it in behind a `typeof` guard).

const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');

// The declaration key and the reason-row prefix (both fixed by this rule, condition 1/2).
const HASH_PINS_KEY = 'hash_pins';
const REASON_PREFIX = 'reason-';
const SHA256_HEX = /^[0-9a-f]{64}$/;

const HASH_PIN_RULE = 'G-6 hash-pin companion: a lint baseline that '
  + 'declares hash_pins may ride with the pinned file it re-hashes and the code that changed it, when '
  + 'its only staged change is retargeting a pin to the staged bytes of that file plus a new reason-* row';

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

// The declared pin map (`"hash_pins": { "<pin key>": "<path>" }`), or null when this document declares
// none / declares something that is not a plain object of non-empty strings.
function declaredPins(document) {
  if (!isPlainObject(document)) return null;
  const pins = document[HASH_PINS_KEY];
  if (!isPlainObject(pins)) return null;
  for (const value of Object.values(pins)) if (typeof value !== 'string' || !value) return null;
  return pins;
}

// The checker's own layer hands in its readers so this module never imports the checker (no cycle) and
// the proof runs against a copy of the checker with or without it (the caller guards on `typeof`).
module.exports = function createHashPinRule(deps = {}) {
  const {
    isLintBaseline, isGoldenFile, isSourcePins, isQuarantineLedger, isStagedDeletion,
    stagedBytes, parentBytes, privateDataBaseline,
  } = deps;

  // Condition 4: only a `*baseline*.json` lint ledger is ever eligible, and never the quarantine
  // ledger, the private-data baseline, a golden, or a source-pins file -- even if it carried hash_pins.
  function isEligibleLedger(file) {
    if (typeof file !== 'string' || !file) return false;
    if (!isLintBaseline(file)) return false;
    if (file === privateDataBaseline) return false;
    if (isGoldenFile(file)) return false;
    if (isSourcePins(file)) return false;
    if (isQuarantineLedger(file)) return false;
    return true;
  }

  // Condition 2: no key removed, no non-`reason-*` key added, every common non-pin key unchanged, and
  // at least one NEW `reason-*` key with a non-empty string value.
  function isReasonOnlyKeyEdit(head, staged, pinKeys) {
    for (const key of Object.keys(head)) {
      if (!Object.hasOwn(staged, key)) return false; // no key removed
    }
    let newReasons = 0;
    for (const key of Object.keys(staged)) {
      if (pinKeys.has(key)) continue; // declared pins are compared by condition 3
      if (Object.hasOwn(head, key)) {
        if (JSON.stringify(staged[key]) !== JSON.stringify(head[key])) return false;
        continue;
      }
      if (!key.startsWith(REASON_PREFIX)) return false; // a non-reason key was added
      if (typeof staged[key] !== 'string' || !staged[key]) return false;
      newReasons += 1;
    }
    return newReasons >= 1;
  }

  // Condition 3: at least one declared pin changed, and every changed pin is a 64-hex digest of the
  // STAGED bytes of the path it declares -- which must itself be staged this commit (not deleted).
  function changedPinsMatchStagedBytes(head, staged, pins, options) {
    const stagedFiles = options.stagedFiles instanceof Set ? options.stagedFiles : null;
    const changed = Object.keys(pins).filter((key) => JSON.stringify(head[key]) !== JSON.stringify(staged[key]));
    if (!changed.length) return false;
    for (const key of changed) {
      const value = staged[key];
      if (typeof value !== 'string' || !SHA256_HEX.test(value)) return false;
      const pinned = pins[key];
      if (stagedFiles && !stagedFiles.has(pinned)) return false; // the path must be staged as a change
      if (isStagedDeletion(pinned, options)) return false;       // ... and not as a deletion
      const bytes = stagedBytes(pinned, options);
      if (typeof bytes !== 'string') return false;
      if (sha256Hex(bytes) !== value) return false;
    }
    return true;
  }

  // isHashPinRetargetOnlyLedger(file, options) -> boolean. `options` carries the readers
  // (readStaged / readParent / isStagedDeletion) and, from the list helper, `stagedFiles`.
  function isHashPinRetargetOnlyLedger(file, options = {}) {
    if (!isEligibleLedger(file)) return false;
    const headText = parentBytes('HEAD', file, options);
    if (typeof headText !== 'string' || !headText) return false;
    const stagedText = stagedBytes(file, options);
    if (typeof stagedText !== 'string' || !stagedText) return false;
    let head;
    let staged;
    try {
      head = JSON.parse(headText);
      staged = JSON.parse(stagedText);
    } catch {
      return false; // HANDLE: an unparsable ledger is never evidence; its own lint fails closed on it.
    }
    if (!isPlainObject(head) || !isPlainObject(staged)) return false;
    const pins = declaredPins(head);
    if (!pins) return false; // condition 1: HEAD must declare hash_pins
    if (!isPlainObject(staged[HASH_PINS_KEY]) || !isDeepStrictEqual(staged[HASH_PINS_KEY], pins)) return false;
    const pinKeys = new Set(Object.keys(pins));
    return isReasonOnlyKeyEdit(head, staged, pinKeys)
      && changedPinsMatchStagedBytes(head, staged, pins, options);
  }

  // hashPinRetargetLedgers(cwd, files) -> Set of eligible ledgers whose only staged change is a pin
  // retarget (condition 5: no path list). Read from the real index of `cwd` through the injected readers.
  function hashPinRetargetLedgers(cwd = process.cwd(), files = []) {
    const options = { cwd, stagedFiles: new Set(files) };
    const exempt = new Set();
    for (const file of files) {
      if (!isEligibleLedger(file)) continue;
      if (!isHashPinRetargetOnlyLedger(file, options)) continue;
      console.log(`[G-6] hash-pin retarget-only ledger exempt: ${file}`);
      exempt.add(file);
    }
    return exempt;
  }

  return { isHashPinRetargetOnlyLedger, hashPinRetargetLedgers, HASH_PIN_RULE };
};
