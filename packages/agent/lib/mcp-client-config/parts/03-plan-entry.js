'use strict';
const S = require('../state');
const isSupported = require('./02-is-supported');



// "The CURRENT entry still is what we EMITTED" must survive a client that merely
// RE-SERIALISED it. Claude Code rewrites its own `~/.claude.json` (two-space indent, reflowed
// members), so the SAME semantic entry comes back with different bytes; on win32 the own script names
// a release directory (`mcp-own-authority.js`'s `slotAuthority`), so every update needs the
// own-script transition — which is gated on THIS proof. The proof is therefore the DECODED value, not
// the bytes: for a JSON document the live region and the recorded `emittedRaw` are parsed and compared
// structurally (whitespace and key order dropped). Byte equality stays the fast path. A semantically
// DIFFERENT entry — a changed command, args or env, or an added/removed key — compares unequal and
// still refuses. TOML keeps its exact-byte proof: no client is known to reformat `config.toml`, and a
// TOML region is one contiguous declaration whose bytes ARE the entry.
function _jsonRegionValue(raw, presence, key) {
  // A JSON PROPERTY region is the self-contained member text (`"memda": { … }`), so it is read back
  // through the ONE parser by wrapping it in an object literal; nothing is ever reserialized.
  const parsed = isSupported.parseClientConfig(presence === 'property' ? `{ ${raw} }` : raw, { format: 'json' });
  return parsed.valueAt(presence === 'property' ? [key] : []);
}

// Does the CURRENT JSON region still carry EXACTLY the value the record says we emitted? Key order,
// indentation and every other byte-level difference the client introduced are dropped; a changed
// value is not.
function _regionIsEmittedSemantics(doc, entry, region) {
  if (!doc || doc.format !== 'json') return false;
  if (!region || !Array.isArray(entry.selector) || !entry.selector.length) return false;
  const key = entry.selector[entry.selector.length - 1];
  try {
    return isSupported.deepEqualJson(
      _jsonRegionValue(region.raw, region.presence, key),
      _jsonRegionValue(entry.emittedRaw, region.presence, key),
    );
  } catch {
    // HANDLE: a region (or a record) this parser cannot read proves no ownership; never a guess.
    return false;
  }
}

// Plan the restore of ONE recorded entry against the CURRENT locked document.
// Restore is admitted only when the selector resolves uniquely and the whole
// owned region still equals the exact bytes we emitted; a user edit inside the
// owned region REFUSES rather than being overwritten.
function planEntryRestore(doc, entry) {
  if (!entry || !Array.isArray(entry.selector) || !entry.selector.length) return { action: 'refuse' };
  const region = doc.entryRegion(entry.selector);
  if (!region) {
    // Present-but-unrepresentable (an ambiguous/non-contiguous layout) is a
    // REFUSAL, never "absent": absence is only absence when the selector
    // genuinely does not resolve.
    return doc.exists(entry.selector) ? { action: 'refuse' } : { action: 'skip' };
  }
  // present->absent has no admitted absence/restoration-anchor proof yet.
  if (!entry.emittedPresent) return { action: 'refuse' };

  if (entry.originalPresent) {
    // present->present: replace the region with the recorded original bytes
    // while the current bytes are one of the TWO states THIS operation recorded
    // — emitted (restore) or original (a second disable over an
    // already-restored document is byte-identical, never a refusal). Anything
    // else is a user edit inside the region and refuses; never widened.
    // A client that merely RE-SERIALISED the emitted entry (same value,
    // different whitespace or key order) is still the emitted state, so the JSON
    // value is compared structurally when the bytes differ. The recorded
    // ORIGINAL keeps its exact-byte test: we only restore to bytes we wrote.
    if (region.raw !== entry.emittedRaw && region.raw !== entry.originalRaw
        && !_regionIsEmittedSemantics(doc, entry, region)) return { action: 'refuse' };
    return planValidatedEdit(doc, { start: region.start, end: region.end, replacement: entry.originalRaw });
  }

  // absent->present (a CREATION): remove exactly the region this call
  // inserted, INCLUDING the one separator it owns. A property-only region
  // cannot authorize deleting a user's delimiter.
  if (!S._BOUNDARY_SET.has(entry.boundary) || typeof entry.emittedRegionRaw !== 'string') {
    return { action: 'refuse' }; // legacy/no-proof row: manual, never guessed
  }
  if (doc.format === 'json') {
    const parent = entry.selector.slice(0, -1);
    const key = entry.selector[entry.selector.length - 1];
    const boundary = doc.memberRemovalRegion(parent, key);
    if (!boundary) return { action: 'refuse' };
    if (boundary.boundary !== entry.boundary) return { action: 'refuse' }; // separator ownership changed
    const member = doc.memberPropertyRegion(parent, key);
    if (!member) return { action: 'refuse' };
    const leading = Number.isSafeInteger(entry.insertedLeading) ? entry.insertedLeading : 0;
    const trailing = Number.isSafeInteger(entry.insertedTrailing) ? entry.insertedTrailing : 0;
    const start = member.start - leading;
    const end = member.end + trailing;
    if (start < 0 || end > doc.text.length) return { action: 'refuse' };
    // The bytes we are about to delete must still be EXACTLY what this call
    // inserted (a user edit inside the owned span refuses unchanged).
    if (doc.text.slice(start, end) !== entry.emittedRegionRaw) return { action: 'refuse' };
    return planValidatedEdit(doc, { start, end, replacement: '' });
  }
  if (region.raw !== entry.emittedRegionRaw) return { action: 'refuse' };
  return planValidatedEdit(doc, { start: region.start, end: region.end, replacement: '' });
}

// A proposed restore edit is admitted only if the COMPLETE emitted document
// reparses. This is what keeps a separator/span mistake from ever producing
// malformed output.
function planValidatedEdit(doc, edit) {
  let proposed;
  try {
    proposed = isSupported.applySourceEdits(doc.text, [edit]);
    isSupported.parseClientConfig(proposed, { format: doc.format });
  } catch {
    return { action: 'refuse' };
  }
  return { action: edit.replacement === '' ? 'remove' : 'replace', start: edit.start, end: edit.end, replacement: edit.replacement };
}

// The ONE pure predicate that answers "is the CURRENT document still
// exactly the state this operation EMITTED?" for ONE recorded ownership entry.
//
// It is TWO checks, in this order, and it OWNS no source-region arithmetic of its own — the
// separator/trivia/boundary law stays in the ONE place that already implements it:
//
//   1. the CURRENT semantic entry region must be byte-identical to the recorded `emittedRaw` — or, for
//      a JSON document, the SAME decoded value (a client that merely re-serialised the entry,
//      e.g. Claude Code's own `.claude.json` reflow, still proves the entry is what we emitted). This
//      is what makes the predicate narrower than `planEntryRestore`, which must also accept the recorded
//      ORIGINAL region so a second disable over an already-restored document stays byte-identical
//      (idempotent disable). That idempotency is NOT emitted-state proof: an entry sitting at its
//      ORIGINAL bytes has been restored, not emitted, and must never authorize an upgrade. The check
//      applies to EVERY transition — including a CREATION, whose separator/trivia proof says nothing
//      about the entry bytes themselves (a tampered `emittedRaw` would otherwise be admitted);
//   2. the EXISTING restoration plan for that entry must not refuse / skip. A legacy row without the
//      creation boundary proof, a changed separator ownership, an edited owned span, an
//      unrepresentable/ambiguous region and a genuinely absent entry all refuse there; because check
//      1 already pinned the bytes to the emitted state, `planEntryRestore`'s wider acceptance of the
//      restored ORIGINAL cannot be reached here except when those bytes happen to be identical.
//
// No edit is applied and nothing is written: this is a read-only observation over an already-parsed
// document. Missing/invalid selectors, a missing or non-string `emittedRaw` and a document that no
// longer holds the entry all report `false`.
function entryMatchesEmitted(doc, entry) {
  if (!doc || !entry || typeof entry !== 'object') return false;
  if (!Array.isArray(entry.selector) || !entry.selector.length) return false;
  if (entry.emittedPresent !== true || typeof entry.emittedRaw !== 'string') return false;
  const region = doc.entryRegion(entry.selector);
  if (!region) return false;
  // Byte equality is the fast path; a JSON document additionally accepts the same VALUE with
  // different bytes (a client re-serialisation), never a different value.
  if (region.raw !== entry.emittedRaw && !_regionIsEmittedSemantics(doc, entry, region)) return false;
  const plan = planEntryRestore(doc, entry);
  return plan.action !== 'refuse' && plan.action !== 'skip';
}
exports.planEntryRestore = planEntryRestore;
exports.planValidatedEdit = planValidatedEdit;
exports.entryMatchesEmitted = entryMatchesEmitted;
