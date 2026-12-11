'use strict';

// packages/shared/transcript-record-type.js — the ONE place a Memda chat transcript record's `type` (and the
// `provider` value that travels beside it) is decided, for every READER of a carried `.jsonl`.
//
// A Memda chat transcript is jsonl; each line is a record. The writer stamps the assistant-part
// records with the literal `type: 'memda_part'` (packages/ctm/lib/runtime-work-recorder.js:31,
// lib/memda-transcript.js:610, packages/agent/coding/transcript-writer.js, packages/agent/coding/turn-ledger/
// legacy-adapter.js). The record ALSO carries `provider: 'memda'` — a DATA value, not an identifier.
//
// The oss export's brand rename rewrites every `memda|memda|memda|memda` token in the code it
// writes (the export escape-registry transform:91-95), so in the destination every
// comparison literal `'memda_part'` becomes `'memda_part'` and every `'memda'` becomes `'memda'`.
// But the MIGRATOR NEVER REWRITES TRANSCRIPT BYTES (packages/shared/session-id.js's header: a data move keeps
// the carried spelling). So a transcript carried from a real Mac home keeps `type: 'memda_part'` and
// `provider: 'memda'`, while the exported reader compares against `'memda_part'` / `'memda'` — and a
// carried chat session then reads as user messages only, dropping every assistant part live on screen.
//
// This module is the reader side of that split, and nothing else:
//
//   * READERS accept BOTH spellings — `isPartRecordType`, `isPartRecord`, `isMemdaProvider`,
//     `isMemdaEntry`, and the list sites that iterate `PART_RECORD_TYPES` / `PROVIDER_VALUES`;
//   * WRITERS keep stamping the CURRENT spelling (`PART_RECORD_TYPE` / `MEMDA_PROVIDER`, or the bare
//     literal — identical here), so a newly written record is always the brand the build runs.
//
// The CURRENT spellings are SPELT HERE on purpose: they are literals the export renames, so they
// arrive in the export as the NEW brand's own spelling and are the base this build can never lose.
// The LEGACY spellings are held VERBATIM by the keep blocks below — routing.json `keepBlockFiles`
// registers this file and the export brand allowlist declares each block — so the exported
// reader still recognises a carried record even though every other `memda`-bearing literal in this
// file is renamed into the destination's brand. In tools each legacy literal equals its current one,
// so every predicate below is a no-op beyond today's spelling and the arrays de-duplicate to one.

// This build's own record type: a literal the export renames (`memda` -> the destination brand).
const PART_RECORD_TYPE = 'memda_part';

// The record type to RECOGNISE on a carried transcript: the migrator never rewrites transcript bytes,
// so a legacy build's part type stays exactly that. Built in the ONE legacy module
// (packages/installer/lib/legacy-names.js, `TRANSCRIPT_PART_TYPE`), which reads it at run time from a
// private data file OUTSIDE this tree, through a guarded probe that keeps this module working where the
// installer package is not linked (an exported or payload copy); with no legacy brand the value is null
// and only the current spelling is recognised. Held in a keep block: the rename rewrites every other
// spelling in
// this file, so without it the exported reader could lose the OLD spelling and a carried assistant
// part would be dropped.
// export: keep-begin
const LEGACY_PART_RECORD_TYPE = loadLegacyNames().TRANSCRIPT_PART_TYPE;
// export: keep-end

/** The one legacy module (packages/installer/lib/legacy-names.js), guarded so this module works without
 *  it; the fallback is the brand-free EMPTY shape published by packages/shared/repo-root.js. */
function loadLegacyNames() {
  try {
    return require('create-memda/lib/legacy-names.js');
  } catch (error) {
    // HANDLE: no installer package in this layout -- the shared empty shape stands in.
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    return require('./repo-root.js').EMPTY_LEGACY;
  }
}

// This build's own `provider` value: the DATA a writer stamps on every record (a literal the export
// renames into the destination's brand).
const MEMDA_PROVIDER = 'memda';

// The `provider` value to RECOGNISE on a carried transcript — the same split as the record type above,
// built the same way from the one legacy module.
// export: keep-begin
const LEGACY_PROVIDER = loadLegacyNames().TRANSCRIPT_PROVIDER;
// export: keep-end

/** De-duplicate, dropping empties, keeping first-occurrence order (the current spelling leads). */
function uniq(values) {
  return [...new Set(values.filter((value) => typeof value === 'string' && value !== ''))];
}

/**
 * Build a record-type helper bound to one brand PAIR. The module-level exports below are the
 * tools-default instance; this factory is the seam a test uses to simulate the export pair (current
 * `memda_part`, legacy `memda_part`) without depending on the export's own rename — exactly as
 * packages/shared/session-id.js's `createSessionIdHelpers` does for session-id prefixes.
 *
 * @param {{ current?: string, legacy?: string, provider?: string, legacyProvider?: string }} [pair]
 *   `current`/`provider` default to this build's literals; `legacy`/`legacyProvider` default to the
 *   keep-block legacy values (and, in tools, that is the same string as the current one).
 */
function createPartRecordTypeHelpers(pair = {}) {
  const currentType = String(pair.current ?? PART_RECORD_TYPE);
  const legacyType = String(pair.legacy ?? LEGACY_PART_RECORD_TYPE);
  const currentProvider = String(pair.provider ?? MEMDA_PROVIDER);
  const legacyProvider = String(pair.legacyProvider ?? LEGACY_PROVIDER);

  // The spellings a reader accepts, CURRENT first, de-duplicated (one entry in tools, two in the
  // export where the pair differ).
  const PART_RECORD_TYPES = Object.freeze(uniq([currentType, legacyType]));
  const PROVIDER_VALUES = Object.freeze(uniq([currentProvider, legacyProvider]));

  /** True when `type` is a Memda transcript part record's `type` in EITHER spelling. */
  function isPartRecordType(type) {
    return PART_RECORD_TYPES.includes(type);
  }

  /** True when `entry` is an object whose `type` is a Memda part record (either spelling). */
  function isPartRecord(entry) {
    return Boolean(entry) && typeof entry === 'object' && isPartRecordType(entry.type);
  }

  /** True when `provider` is the Memda provider in EITHER spelling (the value carried in a record). */
  function isMemdaProvider(provider) {
    return PROVIDER_VALUES.includes(provider);
  }

  /** True when `entry` is a Memda record: its `provider` is Memda in either spelling, or its `type`
   *  is a Memda part record in either spelling. */
  function isMemdaEntry(entry) {
    return Boolean(entry) && typeof entry === 'object'
      && (isMemdaProvider(entry.provider) || isPartRecord(entry));
  }

  return {
    PART_RECORD_TYPE: currentType,
    LEGACY_PART_RECORD_TYPE: legacyType,
    PART_RECORD_TYPES,
    MEMDA_PROVIDER: currentProvider,
    LEGACY_PROVIDER: legacyProvider,
    PROVIDER_VALUES,
    isPartRecordType,
    isPartRecord,
    isMemdaProvider,
    isMemdaEntry,
  };
}

// The tools-default instance: every module-level predicate below is bound to THIS build's pair.
const defaults = createPartRecordTypeHelpers();

module.exports = {
  PART_RECORD_TYPE,
  LEGACY_PART_RECORD_TYPE,
  PART_RECORD_TYPES: defaults.PART_RECORD_TYPES,
  MEMDA_PROVIDER,
  LEGACY_PROVIDER,
  PROVIDER_VALUES: defaults.PROVIDER_VALUES,
  isPartRecordType: defaults.isPartRecordType,
  isPartRecord: defaults.isPartRecord,
  isMemdaProvider: defaults.isMemdaProvider,
  isMemdaEntry: defaults.isMemdaEntry,
  createPartRecordTypeHelpers,
};
