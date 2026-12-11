'use strict';

// packages/shared/session-id.js — the ONE place a session id's brand prefix is decided.
//
// A coding session's id is `<brand prefix><bare id>` (today `memda-<uuid>`; the migrator's
// `identityPrefix`, packages/installer/lib/brand.js:113). The value is an IDENTITY referenced OUTSIDE the
// databases: hub/pool sync map keys (`packages/ctm/lib/conversation-sync.js:457`,
// `lib/remote-relay-store.js:307`), session resource links already handed to a model
// (`packages/agent/mcp-server/parts/05-format-source.js:629-652`), worker-report file paths recomputed from
// `ctm_session_id` (`lib/session-create/delegate-worker/parts/01-read-worker.js:86-107`), and the
// transcript file names under the sessions dir (`<id>.jsonl[.bak]`). The migrator therefore NEVER
// rewrites a session id, its transcript file name or a kv key built from it: a data move keeps the
// carried `<legacy>-<id>` spelling. This module is the reader side of that decision, and nothing
// else:
//
//   * READERS accept BOTH prefixes: `hasSessionIdPrefix`, `stripSessionIdPrefix`,
//     `sessionIdCandidates`, `resolveSessionAgentId`;
//   * MINTING writes the CURRENT prefix ONLY: `mintSessionId`.
//
// The CURRENT prefix is SPELT HERE on purpose. It is a literal the oss export renames
// (`memda|memda|memda|memda` -> `memda`),
// so it arrives in the export as the NEW brand's own prefix and is the base this build can never
// lose: with no brand table reachable (a hand-copied module, a minimal fixture world, a payload
// fragment) a fresh session still mints this build's prefix exactly as before.
//
// The LEGACY prefix comes from the brand table's `export: keep-begin` block
// (packages/installer/lib/brand.js:51-333 — `LEGACY.identityPrefix`, :113), the one place a legacy brand
// spelling survives the export's rename — WHEN that table is reachable. Two layouts are probed, in
// this order, exactly as packages/shared/live-data-guard.js:43-59 does: `../installer/lib/brand.js` (tools:
// packages/shared/ and packages/installer/ side by side; export: packages/shared/ and packages/installer/ side by side)
// and `./brand.js` (an install that copies the brand table beside this module). An install where
// neither resolves — the exported `@memda/shared` declares no dependency on the installer package, so
// the package-named probe above fails there — falls back to LEGACY_PREFIX_FALLBACK below: the legacy
// spelling held VERBATIM by this file's own keep block, so the reader still recognises a carried id
// even with no table anywhere. In tools the fallback equals the current prefix, so legacy === current
// (the pair IS equal, so every function below is a no-op beyond today's spelling).
//
// THE GATED FAMILY PREFIX.
// In tools `LEGACY.identityPrefix` and `CURRENT.identityPrefix` are the SAME literal (`memda-`), so
// the reader's prefix list collapses to ONE entry and this module cannot recognise a session id a
// peer of the other build family minted. While the mixed-build window is open the list therefore also
// carries the OTHER family's prefix, DERIVED from the brand table's two position-aligned spelling
// lists (`CURRENT.spellings` / `LEGACY.ossBrandSpellings`; see `otherFamilyIdentityPrefixes` below)
// — never a hand-written second literal, which the export would rename into its own brand anyway.
// The window is one flag, `CTM_BRAND_WINDOW`, read through the shared parser both projects re-export
// (`tools/lib-env-flags-core.js`); it is OFF by default, so with no opt-in the prefix list is exactly
// today's list and nothing here changes.
//
// SECOND READER. The module also carries the brand-FAMILY reader — "every spelling of this
// name across both build families", for a RECEIVE site that must accept a value a peer of the other
// family sent under its own brand's spelling (a machine row's dial-URL field, a phone envelope's type
// key). It was packages/shared/brand-family.js's whole body; it lives here beside the probe it duplicates (the
// brand table, read the same two ways above) and packages/shared/brand-family.js re-exports it for every
// caller that spells that module. Reason it moved (brand-family.js was pulled into
// packages/ctm/db.js's forward closure through the machine probe): tools/test-reach-lint.js
// `dbForwardClosure` — the ratchet — forbids a NEW file in that closure, while this one was
// already in it. See `createBrandFamily` below.

// This build's own session-id prefix: see the header — a literal the export renames.
const SESSION_ID_PREFIX = 'memda-';

// The legacy prefix to RECOGNISE when the brand table is unreachable (see the header). It comes from
// the ONE legacy module, packages/installer/lib/legacy-names.js (`IDENTITY_PREFIX`), which reads it at
// run time from a private data file OUTSIDE this tree. A guarded probe keeps this module working where
// the installer package is not linked (an exported or payload copy): with no legacy brand the value is
// null, so the legacy prefix check below is simply false and only the current prefix is accepted. Held
// in a keep block — `// export: keep-begin` ... `keep-end` — which routing.json `keepBlockFiles`
// registers: the rename rewrites every other `memda-` literal in this file (SESSION_ID_PREFIX above
// included) into the destination's brand, so without this block the exported reader could lose the OLD
// spelling and a carried `<legacy>-<uuid>` transcript would read as zero messages.
// export: keep-begin
const LEGACY_PREFIX_FALLBACK = loadLegacyNames().IDENTITY_PREFIX;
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

/** The brand table, or null when this layout carries none (see the header for the probe order). */
function loadBrandTable() {
  try {
    return require('create-memda/lib/brand.js');
  } catch (error) {
    // HANDLE: the table lives elsewhere in this layout -- probe the copy beside this module next.
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
  }
  try {
    return require('./brand.js'); // export: optional (an install may copy the brand table beside this module)
  } catch (error) {
    // HANDLE: no table anywhere (a hand-copied module): legacy reads as current, the safe base.
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    return null;
  }
}

const BRAND = loadBrandTable();

// The mixed-build window's flag, through the shared parser both projects re-export. This module
// cannot take the gate from packages/shared/brand-family.js: that module requires THIS one (to re-export the
// reader), so the edge would be a cycle — and the modules that spell `packages/shared/session-id` directly
// (packages/ctm/lib/machine-registry/parts/01-probe-agent.js:19, lib/memda-transcript.js, …)
// must get the same gate without loading that module. Same flag NAME, same parser, same core module
// instance: one value process-wide.
const { boolFlag } = require('../../tools/lib-env-flags-core');

/** ON only when the machine sets CTM_BRAND_WINDOW to a truthy token ('1','true','yes','on').
 *  DEFAULT OFF -- the mixed-build tolerance is dormant until a machine opts in. */
function brandWindowEnabled() { return boolFlag('CTM_BRAND_WINDOW', false); }

/** De-duplicate, dropping empties, keeping the first occurrence's order. */
function uniq(values) {
  return [...new Set(values.filter(Boolean))];
}

/** The brand-family reader over THIS build's brand table. A hoisted accessor, memoised: the prefix
 *  list is built by `createSessionIdHelpers`, which the module-level `defaults` calls before the
 *  `brandFamily` constant below exists, so the table is reached through here rather than through it. */
let tableFamily = null;
function brandFamilyReader() {
  if (!tableFamily) {
    tableFamily = createBrandFamily(BRAND ? {
      current: BRAND.CURRENT && BRAND.CURRENT.spellings,
      oss: BRAND.LEGACY && BRAND.LEGACY.ossBrandSpellings,
      legacy: BRAND.LEGACY && BRAND.LEGACY.spellings,
    } : {});
  }
  return tableFamily;
}

/**
 * The OTHER build family's identity prefix for `prefix` (`memda-` -> `memda-`), or `[]`.
 *
 * The brand table carries the two position-aligned spelling lists — `CURRENT.spellings` (this
 * build's own, renamed by the export) and `LEGACY.ossBrandSpellings` (the destination family's, held
 * verbatim in the keep block) — and `packages/installer/lib/brand.js`'s own `renameSpelling` already relies
 * on that alignment. So the prefix is derived POSITIONALLY, never from a second literal: the entry
 * of this build's own list that `prefix` starts with (`memda` in `memda-`) names the same entry in
 * every other family's list (`memda`), and the rest of the prefix (`-`) is carried over.
 *
 * `[]` — i.e. no extra prefix, today's list exactly — when the window is closed, when the table
 * names one family only (no table reachable, or both lists equal: the export's own build), and when
 * `prefix` carries no spelling of this build's own family (a caller-supplied pair this table cannot
 * map: better nothing than a guess). Reading the family lists positionally is deliberate — resolving
 * the DESTINATION spelling back through `familySpellings` would expand its many-to-one collapse into
 * one prefix per position.
 */
function otherFamilyIdentityPrefixes(prefix) {
  if (!brandWindowEnabled()) return [];
  const lists = brandFamilyReader().families();
  const own = lists[0];
  if (!own || lists.length < 2) return [];
  const index = own.findIndex((spelling) => String(prefix).startsWith(spelling));
  if (index === -1) return [];
  const tail = String(prefix).slice(own[index].length);
  return uniq(lists.slice(1).map((list) => list[index] + tail));
}

/**
 * Build a session-id helper bound to one brand PAIR. The module-level exports below are the
 * tools-default instance; this factory is the seam a test uses to simulate the export pair
 * (current `memda-`, legacy `memda-`) without depending on the export's own rename.
 *
 * @param {{ current?: string, legacy?: string }} [pair]
 *   `current` defaults to this build's literal prefix; `legacy` defaults to the brand table's
 *   `LEGACY.identityPrefix` and, with no table (or no value), to `current`.
 */
function createSessionIdHelpers(pair = {}) {
  const currentPrefix = String(pair.current ?? SESSION_ID_PREFIX).trim();
  const legacyFromTable = BRAND && BRAND.LEGACY && BRAND.LEGACY.identityPrefix;
  const legacyPrefix = String(
    pair.legacy === undefined || pair.legacy === null || pair.legacy === ''
      ? (legacyFromTable || LEGACY_PREFIX_FALLBACK || currentPrefix)
      : pair.legacy,
  ).trim();

  // Current first, then the carried legacy spelling; one entry when the pair is the identity (tools).
  // This is the UNGATED base list: `prefixList()` below adds the other family's prefix while the
  // brand window is open, and returns this same array untouched while it is closed.
  const basePrefixes = uniq([currentPrefix, legacyPrefix]);
  // resolveSessionAgentId's probe order: the carried legacy id WINS over a fresh current mint, and
  // the bare alias (`bareId` itself, the last entry `sessionIdCandidates` lists) is probed LAST.
  const resolveOrder = uniq([legacyPrefix, currentPrefix]);

  /**
   * This pair's prefixes, GATED on the brand window (see the header): one entry per family while the
   * window is open, and the base list itself — the very same array — while it is closed. Read per
   * call, so opening or closing the window needs no restart; the closed path is a single flag read.
   */
  function prefixList() {
    const extra = otherFamilyIdentityPrefixes(currentPrefix);
    return extra.length ? uniq([...basePrefixes, ...extra]) : basePrefixes;
  }

  /** True when `value` starts with either prefix of this pair. */
  function hasSessionIdPrefix(value) {
    const s = String(value ?? '');
    return s !== '' && prefixList().some((prefix) => s.startsWith(prefix));
  }

  /** Remove whichever prefix leads `value`; return `value` unchanged when none does. */
  function stripSessionIdPrefix(value) {
    const s = String(value ?? '');
    const prefix = prefixList().find((candidate) => s.startsWith(candidate));
    return prefix ? s.slice(prefix.length) : s;
  }

  /**
   * The spellings of one session: the id ITSELF first, then each prefix + the bare form (CURRENT
   * first). The bare form appears only when the id itself is bare -- an already-prefixed id yields
   * just itself plus its other prefix, never a bare alias it did not have before. De-duplicated.
   *
   * This is the pre-helper behaviour of every "add the other form" site (19-mark-server's candidate
   * set, packages/agent/brain/models.js, packages/agent/http/chat-api.js), so switching them here is a tools no-op.
   */
  function sessionIdSpellings(value) {
    const raw = String(value ?? '');
    if (!raw) return [];
    const bare = stripSessionIdPrefix(raw);
    return uniq([raw, ...prefixList().map((prefix) => prefix + bare)]);
  }

  /**
   * The spellings plus the BARE alias LAST: the id itself, each prefix + bare form (current first),
   * then the bare form. Ordered so a caller that probes in order stays on the id it was given, then
   * the current spelling, then the carried legacy one, then the bare alias.
   */
  function sessionIdCandidates(value) {
    const raw = String(value ?? '');
    if (!raw) return [];
    return uniq([...sessionIdSpellings(raw), stripSessionIdPrefix(raw)]);
  }

  /** Mint a NEW session id: the current prefix + the bare id. */
  function mintSessionId(bareId) {
    const bare = stripSessionIdPrefix(bareId);
    return bare ? currentPrefix + bare : '';
  }

  /**
   * Resolve the agent session id to USE for an EXISTING session whose bare id is `bareId`.
   *
   * `exists(candidateId)` (a caller-supplied predicate: a transcript file probe, a row lookup)
   * decides: the FIRST candidate in `[legacy + bareId, current + bareId, bareId]` it accepts is
   * returned, so a CARRIED legacy id keeps its identity and no second transcript file or kv key set
   * is created for it. With no candidate found (a brand-new session) the CURRENT prefix is minted.
   *
   * The BARE spelling is probed LAST (the second reader): `sessionIdCandidates` has always listed it,
   * but this resolver never asked, so a transcript the agent named `bareId.jsonl` (no brand prefix)
   * -- or one reached only through the project-slug subdirectory its own writer uses
   * (`packages/agent/session-files.js:108-119`) -- read as "no transcript" and the caller minted a SECOND
   * file under the current prefix instead of resolving the one on disk. Last, never first: a
   * prefixed copy still wins, because a carried legacy id must keep its identity.
   */
  function resolveSessionAgentId(bareId, { exists } = {}) {
    const bare = stripSessionIdPrefix(bareId);
    if (!bare) return '';
    // The prefix spellings, then the bare alias. With ONE prefix (tools: legacy === current) the
    // prefixed candidates collapse to the same string, but the bare alias is still distinct, so the
    // probe always runs when the caller supplied a predicate.
    const candidates = uniq([...resolveOrder.map((prefix) => prefix + bare), bare]);
    if (typeof exists === 'function') {
      for (const candidate of candidates) {
        let found = false;
        try {
          found = exists(candidate) === true;
        } catch {
          // HANDLE: a probe that throws (a stat on a path the layout rejects) reads as "not found"
          // -- resolution falls through to the next candidate, then to the current mint.
          found = false;
        }
        if (found) return candidate;
      }
    }
    return mintSessionId(bare);
  }

  return Object.freeze({
    SESSION_ID_PREFIX: currentPrefix,
    SESSION_ID_LEGACY_PREFIX: legacyPrefix,
    sessionIdPrefixes: () => [...prefixList()],
    hasSessionIdPrefix,
    stripSessionIdPrefix,
    sessionIdSpellings,
    sessionIdCandidates,
    mintSessionId,
    resolveSessionAgentId,
  });
}

const defaults = createSessionIdHelpers();

// ---------------------------------------------------------------------------------------------
// The brand-FAMILY reader (see the header's SECOND READER note; re-exported by packages/shared/brand-family.js).
//
// A pool may run machines of two build families at once: this build's brand, and the open-source
// export's own brand. The export's mechanical rename rewrites this build's brand spellings in every
// file it writes (`memda|memda|memda|
// memda` and the Title/UPPER twins become the destination's brand), so a RECEIVE site that must accept
// a value sent by the OTHER family cannot spell it as a plain literal: the export would rewrite that
// literal into its own brand and accept its own spelling twice.
//
// Two spellings survive in BOTH builds, and they are the two this reader maps between:
//
//   * the CURRENT brand's — DERIVED from the brand table above by the export's own substitution
//     (`CURRENT.spellings`, the position-aligned list `renameSpelling` renames). A value spelt with
//     the current brand is this build's own spelling, because the export rewrote every literal that
//     way.
//   * the DESTINATION brand's — `LEGACY.ossBrandSpellings` in the same table's `export: keep-begin`
//     block, which the export holds VERBATIM. It is not a rename source, so a value spelt with it
//     arrives unchanged in both builds.
//
// With no table reachable (a hand-copied module, a minimal fixture world, a payload fragment) there is
// exactly ONE family and every function below returns `[name]` / `name` unchanged: the safe base,
// i.e. today's behaviour.

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The three position-aligned spelling lists of a family triple, CURRENT first, then the destination
 *  brand, then LEGACY (the keep-block copy of a former brand). Malformed lists are dropped. */
function familyLists({ current, oss, legacy } = {}) {
  const lists = [current, oss, legacy]
    .filter((list) => Array.isArray(list) && list.length > 0 && list.every((s) => typeof s === 'string' && s));
  const width = lists.length ? lists[0].length : 0;
  const families = [];
  const seen = new Set();
  for (const list of lists) {
    if (list.length !== width) continue; // not position-aligned with the first list: not a family
    const key = list.join('\u0000');
    if (seen.has(key)) continue; // the same family twice (in tools, CURRENT === LEGACY): one entry
    seen.add(key);
    families.push([...list]);
  }
  return families;
}

/**
 * Build the family helper bound to one brand-family triple.
 *
 * Each list is POSITION-ALIGNED with the others: `current[i]`, `oss[i]` and `legacy[i]` are the same
 * name in the three brands, which is what `packages/installer/lib/brand.js`'s `renameSpelling` already relies
 * on. The module-level exports below are the tools/export-default instance; this factory is the seam a
 * test uses to simulate either pair with BRAND-FREE synthetic spellings (as this module's own test does
 * for prefixes), so the test passes in both layouts.
 *
 * @param {{ current?: string[], oss?: string[], legacy?: string[] }} [pair]
 */
function createBrandFamily(pair = {}) {
  const families = familyLists(pair);
  // Every spelling of every family, mapped to the positions it can spell. Usually one: the source
  // brand's spellings are all distinct. The DESTINATION brand's rename is many-to-one (its own list
  // repeats `Memda`/`MEMDA`/`memda`), so one destination spelling can stand for several positions and
  // the reverse mapping is a candidate SET, not a single index.
  const positions = new Map();
  for (const list of families) list.forEach((spelling, index) => {
    if (!positions.has(spelling)) positions.set(spelling, new Set());
    positions.get(spelling).add(index);
  });
  // One alternation, longest spelling first, so a shorter spelling never shadows a longer one.
  const spellings = [...positions.keys()].sort((a, b) => b.length - a.length);
  const anySpelling = spellings.length ? new RegExp(spellings.map(escapeRegExp).join('|'), 'g') : null;

  /**
   * Every spelling `name` can have, THIS BUILD'S OWN BRAND FIRST, de-duplicated — readable as
   * "try these in turn".
   *
   * A name carrying this build's own spelling resolves positionally, one entry per family (see
   * `packages/installer/lib/brand.js` `renameSpelling`, which relies on the same position alignment). A name
   * carrying only the destination brand's collapsed spelling expands to one entry per position it
   * could have come from, so a caller that must map an INCOMING value back to this build's own
   * spelling can try each candidate (a registry key, a field name) until one is known.
   *
   * A name that carries no brand spelling at all (`session.send_message`) is the same in every family
   * and comes back as `[name]`; with no family at all (no brand table) the answer is `[name]` too.
   * Never an empty list for a non-empty name.
   */
  function familySpellings(name) {
    const raw = String(name ?? '');
    if (!raw) return [];
    if (!families.length || !anySpelling) return [raw];
    const matches = [...raw.matchAll(anySpelling)];
    if (!matches.length) return [raw];
    const variants = new Set();
    for (const list of families) {
      let candidates = [''];
      let cursor = 0;
      for (const match of matches) {
        const prefix = raw.slice(cursor, match.index);
        const indexes = [...positions.get(match[0])].sort((a, b) => a - b);
        candidates = candidates.flatMap((candidate) => indexes.map((index) => `${candidate}${prefix}${list[index]}`));
        cursor = match.index + match[0].length;
      }
      const tail = raw.slice(cursor);
      for (const candidate of candidates) variants.add(candidate + tail);
    }
    return [...variants];
  }

  /**
   * The first non-empty value in `source` under any family's spelling of any of `names` — the READ of
   * a field whose NAME is brand-spelled (a machine row's dial-URL field, an envelope's type key), so
   * a sender of the other family is understood without a second literal at the site. `names` are
   * given in this build's spelling (e.g. `'memdaUrl'`, `'memda_url'`); each is expanded through
   * `familySpellings`, in the order given. Whitespace-only strings count as empty.
   */
  function readFamilyField(source, ...names) {
    const record = source && typeof source === 'object' ? source : {};
    for (const name of names) {
      for (const key of familySpellings(name)) {
        const value = record[key];
        if (value === undefined || value === null || value === '') continue;
        if (typeof value === 'string' && !value.trim()) continue;
        return value;
      }
    }
    return undefined;
  }

  return Object.freeze({
    familySpellings,
    readFamilyField,
    families: () => families.map((list) => [...list]),
  });
}

// The tools/export-default reader — the SAME instance `otherFamilyIdentityPrefixes` above reads
// (see `brandFamilyReader`), so the reader and the prefix list can never be built from two tables.
const brandFamily = brandFamilyReader();

module.exports = {
  ...defaults,
  SESSION_ID_PREFIX: defaults.SESSION_ID_PREFIX,
  createSessionIdHelpers,
  // The brand-family reader: the tools/export-default instance, and its factory for a test seam
  // (packages/shared/brand-family.js re-exports all four names unchanged).
  familySpellings: brandFamily.familySpellings,
  readFamilyField: brandFamily.readFamilyField,
  /** The families this build knows, CURRENT first (one entry with no brand table). */
  brandFamilies: brandFamily.families,
  createBrandFamily,
};
