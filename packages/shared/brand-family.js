'use strict';

// packages/shared/brand-family.js — the ONE place that answers "every spelling of this name across both build
// families".
//
// A pool may run machines of two build families at once: this build's brand, and the open-source
// export's own brand. The export's mechanical rename rewrites this build's brand spellings in every
// file it writes (the export escape-registry transform:84-94 — `memda|memda|memda|
// memda` and the Title/UPPER twins become the destination's brand), so a RECEIVE site that must accept
// a value sent by the OTHER family cannot spell it as a plain literal: the export would rewrite that
// literal into its own brand and accept its own spelling twice.
//
// Two spellings survive in BOTH builds, and they are the two the reader maps between:
//
//   * the CURRENT brand's — DERIVED from the brand table by the export's own substitution
//     (`packages/installer/lib/brand.js` `CURRENT.spellings`, the position-aligned list `renameSpelling`
//     renames). A value spelt with the current brand is this build's own spelling, because the export
//     rewrote every literal that way.
//   * the DESTINATION brand's — `LEGACY.ossBrandSpellings` in the same table's `export: keep-begin`
//     block (`packages/installer/lib/brand.js:51-333`), which the export holds VERBATIM. It is not a rename
//     source, so a value spelt with it arrives unchanged in both builds.
//
// The brand table is probed exactly as `packages/shared/session-id.js` does — `../installer/lib/brand.js`
// (tools: `packages/shared/` and `packages/installer/` side by side; export: `packages/shared/` and `packages/installer/`
// side by side), then `./brand.js` (an install that copies the table beside this module) — with the
// same `MODULE_NOT_FOUND`-only disposition. With no table reachable (a hand-copied module, a minimal
// fixture world, a payload fragment) there is exactly ONE family and every reader returns
// `[name]` / `name` unchanged: the safe base, i.e. today's behaviour.
//
// WHERE THE CODE LIVES. The reader itself is `packages/shared/session-id.js`'s SECOND READER: the brand
// table probe above is that module's own, so the reader sits beside it instead of probing a second
// time here, and this module re-exports the four names below so every caller that spells
// `packages/shared/brand-family` is unchanged. 4d4c676741c3 made the machine probe read a dial-URL field in
// either family's spelling, which put THIS file into packages/ctm/db.js's forward closure;
// tools/test-reach-lint.js `dbForwardClosure` (the ratchet) forbids a file the closure did not
// already carry, and packages/shared/session-id.js is in it. Nothing else about the reader changed.
//
// GATED COMPARISON HELPERS (the oss-mixed-build-option-a).
// `familyEquals` and `tolerantSpellings` below are the predicate's COMPARISON half: a site that
// must compare a brand-spelled value asks them instead of spelling a second literal. They are INERT
// by default: the mixed-build window is read from one flag, `CTM_BRAND_WINDOW`, through the shared
// parser both projects re-export (`tools/lib-env-flags-core.js`, the module
// packages/ctm/lib/env-flags.js and packages/agent/lib/env-flags.js delegate to — so the value is the
// same everywhere in the process), and the default is OFF. With the window closed they are plain
// equality and `[name]`: byte-identical to today's behaviour for every caller. `familySpellings`
// itself is deliberately NOT gated — every landed reader (the dial-URL fields, the relay envelope
// type, the MCP names, the session-link schemes, the brand diagnostic) depends on it returning both
// spellings today.

const { boolFlag } = require('../../tools/lib-env-flags-core');
const { familySpellings, readFamilyField, brandFamilies, createBrandFamily } = require('./session-id.js');

/** ON only when the machine sets CTM_BRAND_WINDOW to a truthy token ('1','true','yes','on').
 *  DEFAULT OFF -- the mixed-build tolerance is dormant until a machine opts in. */
function brandWindowEnabled() { return boolFlag('CTM_BRAND_WINDOW', false); }

/** True when `a` and `b` are the same name spelt in either family. GATED: with the window
 *  closed this is plain equality, i.e. today's behaviour exactly.
 *
 *  Open, the answer is the reader's own derivation — "is `b` one of the spellings of `a`", either
 *  way round — never a second literal (`memda-diary` and `memda-diary` are one name, two families).
 *  Symmetric by construction, so a caller may name either side first. */
function familyEquals(a, b) {
  if (!brandWindowEnabled()) return a === b;
  return familySpellings(a).includes(b) || familySpellings(b).includes(a);
}

/** Every spelling of `name` this build tolerates right now. GATED: with the window
 *  closed it is `[name]` -- the single current spelling, i.e. today's behaviour.
 *
 *  Open, it is `familySpellings(name)` verbatim: this build's own spelling first, then the other
 *  family's. A name carrying no brand spelling comes back as `[name]` in both states. */
function tolerantSpellings(name) {
  return brandWindowEnabled() ? familySpellings(name) : [name];
}

module.exports = {
  familySpellings,
  readFamilyField,
  /** The families this build knows, CURRENT first (one entry with no brand table). */
  brandFamilies,
  createBrandFamily,
  familyEquals,
  tolerantSpellings,
};
