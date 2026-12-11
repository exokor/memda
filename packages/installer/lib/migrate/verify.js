'use strict';

// The migrator's independent verifier
// Given the source DB, the migrated DB and the column classes, it re-derives the
// expected migrated rows with its OWN implementation of the value maps and proves the migrated DB
// matches, naming any mismatch by table, primary key and column. It never reports a cell value: a
// mismatch names the column, never the data (secret columns included).
//
// Independence is the point: the verifier is written separately from the engine and shares only the
// mapping data, not code. This file must NOT require maps.js, engine.js or any other migrator module: it reads the
// mapping DATA from ../brand.js (LEGACY is held out of the export's rename, CURRENT is renamed by
// it) and re-implements the rules, so a bug in the engine's maps is not reproduced here.
// An import-graph test pins this.
//
// Method, per table: stream the source rows ordered by primary key (rowid when the table declares
// none and has a rowid) and compute the expected row; stream the migrated rows in the same order.
// Assign every row to one of 256 buckets by the first byte of sha256(canonical primary key) and
// hash the bucket's rows in primary-key order. A bucket whose count or hash differs is narrowed to
// its rows, which are then compared one by one. Every table is narrowed this way, whatever its row
// count: a table whose buckets all match is proven equal without holding a row, so memory follows the
// mismatches, never the table (`fullDiffRowLimit` is accepted and no longer changes the method; a
// large real table is why).
//
// Tables are enumerated with PRAGMA table_list, never a DDL regex: `virtual` (FTS5) and `shadow`
// (its internal tables) are never row-scanned — they are rebuilt, not migrated, and an FTS5 table
// whose `content=` table is missing cannot be read at all — and `wr` marks a WITHOUT ROWID table
// (options may appear in any order, `) WITHOUT ROWID, STRICT`), which has no rowid to fall back on.
// The manifest's top-level `ignoreTables` globs (over CURRENT names) name retired tables that are
// never read or compared; they are reported as `ignored`.
//
// One row is EXPECTED and is not in the source: the brand marker the engine upserts into
// `settings` and `brain_metadata` (`storage_brand` = the current lowercase brand). verify.js
// re-derives it, so a migrated DB must carry it; see `markerRow`.
//
// One kind of row may be EXPECTED and ABSENT: a table the manifest declares `$regenerable` holds
// derived data the current build re-derives per source, and the migrator drops a whole source group
// whose rewritten value its own column refuses (`{ groupBy, regeneratedBy }`, see regenerableSpec).
// verify.js reads that declaration from the manifest and applies the same rule to what it SEES: a
// source group the migrated table does not hold at all is subtracted and reported as `regenerated`,
// while a group the migrated table still holds -- even by one row -- is compared row by row. It never
// takes the engine's word for what was dropped, so a partial drop is still a mismatch.
//
// Path aliases (the rehearsal's `--path-alias <old>=<new>`): the caller's `pathAliases`
// list names exact directory prefixes -- `from` matched at a path boundary, longest first, applied to
// path cells and path leaves BEFORE the brand home pairs, so an alias feeding the brand map its own
// input chains into it. Like every other map, the alias stage is re-implemented here from the passed
// data rather than required from maps.js, and must produce the engine's expected cell.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { CURRENT, LEGACY } = require('../brand');
// The legacy default relay origins live in ONE module, ../legacy-names.js (dependency-free — it loads
// no migrator module, so it keeps this module's independence).
const { RELAY_ORIGINS, KEEP_SPAN_SOURCES } = require('../legacy-names');
// The shared opener that names an unreadable file instead of letting node:sqlite's
// "file is not a database" escape as an internal error. A leaf sibling (node: builtins + ../brand.js
// only), so this module still requires neither maps.js nor engine.js.
const { openReadOnly, useBigInts, natural, naturalRows, jsonSafe, withStagedSource } = require('./nested-sqlite');
// The verifier's own path-map chain (the aliases, the one-sessions-directory move, the
// pinned-directory adoption and the brand home pairs). A LEAF sibling of this file -- node builtins
// only, no migrator module -- so this module still loads neither maps.js nor engine.js; it was
// extracted so verify.js stays inside the repository's file-size cap.
const { makeVerifyPathMap } = require('./verify-pairs');
// The set-aside archive check (its own module: this file sits at its size cap).
const { setAsideArchiveMismatches, pointerClearsFor } = require('./verify-split');
const { keyedRestrictions, sourceStager } = require('./verify-keys'); // The keys run's scan restrictions; the source stager.
// The brand marker (its own module, same reason): the row the engine upserts after the values.
const { MASKED, currentBrandLower, markerRow } = require('./verify-marker');
// The sealed provider-credential comparison (its own module, same reason; a LEAF sibling -- node
// builtins + ../brand.js only): the migrator re-seals `model_providers.api_key_encrypted`
// rows under the TARGET label with a fresh IV, so the two sides carry the SAME credential as DIFFERENT
// ciphertexts; this opens each side and compares the plaintext by digest.
const { makeSealedOpener } = require('./verify-sealed');

const BUCKET_COUNT = 256;
// The one table/column whose values are sealed provider credentials (CURRENT names; neither spells the brand).
const SEALED_TABLE = 'model_providers';
const SEALED_COLUMN = 'api_key_encrypted';

// The strings the export's rename leaves alone (a value holding one keeps it). They spell the LEGACY
// brand, so this block is held out of the export: `packages/installer/lib/migrate/verify.js` is on the
// export's keep list. The export's former host name is NOT kept: the export maps it to the current
// telemetry host, so migrated data must not carry it, and the literal is a `hosted` term hit.
// export: keep-begin
// The verifier's OWN copy of the carried SESSION-ID shape (maps.js holds the same span; this module
// re-implements it from ../brand.js's data rather than requiring the migrator's module, so a
// bug in maps.js surfaces here as a mismatch instead of being reproduced). The rule it encodes: an
// id-spelled name or value -- `<legacy identityPrefix>` + a UUID, or + an agent kind and a UUID, the
// `<prefix><agent-kind>-<uuid>` form a coding harness mints (the agent kinds are the coding-agent
// enum packages/ctm/lib/restore-interruption-detector.js:467 and
// lib/coding-cli-skill-installer.js:85 carry) -- is carried by a data move, so verify must EXPECT it,
// never flag it as leftover brand text. The id is held WHEREVER it occurs as a token ("is, or
// contains"): the left boundary is "not preceded by `[A-Za-z0-9]`", so a name that merely contains an
// id after a separator is expected to keep it too. What is still judged brand-bearing and still must
// have moved is a name that is only SIMILAR -- `.<brand>`, `<brand>-history`, `<brand>-brain.db`,
// `<brand>-jsonl-v1` and the instance-id form `<brand>-<host>-<suffix>` (no UUID tail, so the ID
// shape never matches), and a token whose right boundary is not the UUID's end
// (`(?![A-Za-z0-9_-])`). The UUID is matched case-insensitively, as the product's own transcript-name
// readers do (packages/ctm/session-integrity.js:88-93).
const SESSION_ID_AGENT_KINDS = Object.freeze(['claude', 'codex']);
const SESSION_ID_UUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
function sessionIdRe(identityPrefix) {
  // No legacy prefix (a public tree): match nothing, never interpolate a null into the source.
  if (!identityPrefix) return new RegExp('(?!)', 'g');
  // The agent-kind alternative is its OWN group, so the separator stays outside it: `(?:claude|codex)-`.
  const kinds = SESSION_ID_AGENT_KINDS.map(escapeRegExp).join('|');
  const tail = `(?:(?:${kinds})-)?${SESSION_ID_UUID}`;
  return new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(identityPrefix)}${tail}(?![A-Za-z0-9_-])`, 'g');
}

// NOTE: the spans below are built from the one legacy module (../legacy-names.js
// `KEEP_SPAN_SOURCES`), as DATA, so neither this file nor maps.js spells a legacy value. It is the
// same ordered list maps.js holds, and the release residue scan reads it from the module at run time
// rather than parsing the migrator's keep block as text. The session-id shape is built from the
// prefix brand.js publishes.
const KEEP = [
  ...KEEP_SPAN_SOURCES.map(({ source, flags }) => new RegExp(source, flags)),
  sessionIdRe(LEGACY.identityPrefix),
];

// The `legacy-default` column class's values: the legacy DEFAULT relay origins the tools build has
// persisted in `ctm_remote_instances.relay_url` / `.mobile_url`
// (packages/ctm/lib/remote-relay-store.js). The relay is plugin configuration,
// so the migrator maps exactly these to '' (no relay configured); any other (custom) URL is copied
// verbatim. Held out of the export's rename (this file is on the export's keep list): a renamed
// origin would not be a legacy default any more and the map would match nothing. Built in the one
// legacy module (../legacy-names.js, dependency-free — it loads no migrator module).
const LEGACY_DEFAULT_RELAY_ORIGINS = RELAY_ORIGINS;
// export: keep-end

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

// ---------------------------------------------------------------------------------------------
// The maps, re-implemented from the shared context (brand data in, rules here).
// ---------------------------------------------------------------------------------------------

function spellingRe(legacy) {
  // No legacy spellings (a public tree): nothing to rename; `(?!)` keeps `.test`/`.replace` correct.
  return new RegExp(legacy.spellings.length ? legacy.spellings.map(escapeRegExp).join('|') : '(?!)', 'g');
}

function makeValueMap({ legacy, current }) {
  const spellRe = spellingRe(legacy);
  const toCurrent = new Map(legacy.spellings.map((s, i) => [s, current.spellings[i]]));
  return function mapValue(text) {
    if (typeof text !== 'string' || !text) return text;
    const held = [];
    let t = text;
    for (const re of KEEP) {
      t = t.replace(re, (m) => {
        held.push(m);
        return `\u0001${held.length - 1}\u0002`;
      });
    }
    t = t.replace(spellRe, (m) => toCurrent.get(m));
    return t.replace(/\u0001(\d+)\u0002/g, (_, i) => held[Number(i)]);
  };
}

// The `mcp-tokens` column class, the verifier's OWN implementation of the migrator's
// exact-token rewrite: the expected value of an `mcp-tokens` cell is this function's output, so a bug
// in the engine's map surfaces as a value mismatch instead of being reproduced here.
// The legacy server name and tool names come from brand.js LEGACY (kept out of the export's rename);
// the current spelling of each is read here with this file's own spelling substitution, exactly as
// makeValueMap does for prose, never through maps.js.
//
// Rules (mirroring the class definition):
//   qualified   mcp__<legacy server>__<legacy tool> -> mcp__<current server>__<current tool>; the
//               server part is matched under the legacy server name AND that name with every character
//               outside [A-Za-z0-9_] replaced by `_`, is rewritten for ANY tool keeping the written
//               normalization, and the tool part only when it is a listed name
//   bare        a listed tool name not adjacent to [A-Za-z0-9_-] on either side
//   never       a bare server name (`memda` alone is the product name in prose), a bare server name
//               in its normalized spelling outside the qualified form, a listed name with a suffix
//               (`memda_get_session_v2`), and any match inside a URL-or-path run
function makeMcpTokenMap({ legacy, current }) {
  const from = Array.isArray(legacy && legacy.spellings) ? legacy.spellings : [];
  const to = Array.isArray(current && current.spellings) ? current.spellings : [];
  const repl = new Map(from.map((spelling, index) => [spelling, to[index]]));
  const spellRe = from.length ? new RegExp(from.map(escapeRegExp).join('|'), 'g') : null;
  const spell = (name) => (spellRe ? name.replace(spellRe, (match) => repl.get(match)) : name);
  const server = typeof (legacy && legacy.mcpServerName) === 'string' ? legacy.mcpServerName : null;
  const names = Array.isArray(legacy && legacy.mcpToolNames) ? legacy.mcpToolNames : [];
  if (!server || !names.length) return (text) => text;
  const currentNames = new Map(names.map((name) => [name, spell(name)]));
  const currentServer = spell(server);
  // The qualified form is also written by clients that normalize an MCP server name to [A-Za-z0-9_],
  // so the server part matches the legacy name under EITHER form. Derived here, never a literal.
  const normalizeServer = (name) => name.replace(/[^A-Za-z0-9_]/g, '_');
  const normalizedServer = normalizeServer(server);
  const serverAlts = [...new Set([server, normalizedServer])];
  // Longest first, so a listed name is never lost to a shorter one at the same position.
  const longest = [...names].sort((a, b) => b.length - a.length);
  // The qualified form's tool part may be a permission glob's `*`; a permission rule's server
  // (`MCP(<server>)`, `MCP(<server>/...)`, `MCP(<server>:...)`) follows the rename too.
  const tokenRe = new RegExp(
    `mcp__(${serverAlts.map(escapeRegExp).join('|')})__([A-Za-z0-9_-]+|\\*)`
    + `|(${longest.map(escapeRegExp).join('|')})`
    + `|(?<=MCP\\()(${serverAlts.map(escapeRegExp).join('|')})(?=[)/:])`
    + `|(?<![A-Za-z0-9_-])${escapeRegExp(server)}(?![A-Za-z0-9_-])`,
    'g',
  );
  const isNameChar = (c) => c !== undefined && /[A-Za-z0-9_-]/.test(c);

  function inUrlOrPath(text, start, end) {
    let a = start;
    while (a > 0 && !/\s/.test(text[a - 1])) a -= 1;
    let b = end;
    while (b < text.length && !/\s/.test(text[b])) b += 1;
    const run = text.slice(a, b);
    return run.includes('://') || run.startsWith('/') || run.startsWith('~/');
  }

  return function mapMcpTokens(text) {
    if (typeof text !== 'string' || !text) return text;
    return text.replace(tokenRe, (match, serverPart, qualifiedTool, bareTool, ruleServer, offset) => {
      if (ruleServer !== undefined) return ruleServer === normalizedServer ? normalizeServer(currentServer) : currentServer;
      if (inUrlOrPath(text, offset, offset + match.length)) return match;
      if (serverPart !== undefined) {
        const next = currentNames.get(qualifiedTool);
        const nextServer = serverPart === normalizedServer ? normalizeServer(currentServer) : currentServer;
        return `mcp__${nextServer}__${next === undefined ? qualifiedTool : next}`;
      }
      if (bareTool !== undefined) {
        if (isNameChar(text[offset - 1]) || isNameChar(text[offset + match.length])) return match;
        const next = currentNames.get(bareTool);
        return next === undefined ? match : next;
      }
      return match;
    });
  };
}

function makeBrandTools({ legacy, current, fromHome, toHome, pathAliases, pinnedPaths = null, archivePaths = null }) {
  const mapValue = makeValueMap({ legacy, current });
  const mapMcpTokens = makeMcpTokenMap({ legacy, current });
  const identityRe = new RegExp(`(?<![A-Za-z0-9_.-])${escapeRegExp(legacy.identityPrefix)}(?=[A-Za-z0-9])`, 'g');

  function mapIdentity(text) {
    if (typeof text !== 'string' || !text) return text;
    return text.replace(identityRe, current.identityPrefix);
  }

  // The whole path map -- the rehearsal's aliases, the one-sessions-directory move, the
  // pinned-directory adoption, the archive class and the brand home pairs -- is built by
  // `./verify-pairs.js`, a leaf sibling in this verifier's family (node builtins only, no migrator
  // module: this file stays inside the repository's size cap). It is
  // re-implemented THERE from the passed data, never required from maps.js, and the pinned and archived
  // pairs follow the run's own plan result (`pinnedPaths`, `archivePaths`) rather than applying to those
  // directories unconditionally.
  const mapPath = makeVerifyPathMap({ legacy, current, fromHome, toHome, pathAliases, paths: pinnedPaths, archivePaths, mapName: mapValue });

  function hasLegacyBrand(text) {
    if (typeof text !== 'string' || !text) return false;
    let t = text;
    for (const re of KEEP) t = t.replace(re, '');
    const spellRe = spellingRe(legacy);
    return spellRe.test(t);
  }

  // The `legacy-default` class, the verifier's own implementation: a cell holding one of the
  // legacy DEFAULT values (a trailing slash is not part of the value) is expected to be ''; every
  // other value is expected verbatim.
  const legacyDefaults = new Set(LEGACY_DEFAULT_RELAY_ORIGINS.map((value) => String(value).replace(/\/+$/, '')));
  function mapLegacyDefault(text) {
    if (typeof text !== 'string' || !text) return text;
    return legacyDefaults.has(text.replace(/\/+$/, '')) ? '' : text;
  }

  // The `legacy-title` class, the verifier's own implementation: a cell EXACTLY equal to the generated
  // default title is expected to be this build's spelling of that title; every other (owner-written)
  // title is expected verbatim. The legacy spelling comes from ../brand.js's data (held out of the
  // export's rename), and this build's spelling of it is DERIVED here with this file's OWN substitution
  // (the same one makeValueMap applies to prose), never from maps.js -- this module shares no code with
  // the migrator, so a bug in maps.js's map surfaces here as a mismatch.
  const legacyTitle = typeof legacy.generatedSessionTitle === 'string' ? legacy.generatedSessionTitle : null;
  const titleSpellings = new Map((legacy.spellings || []).map((spelling, index) => [spelling, (current.spellings || [])[index]]));
  const currentTitle = legacyTitle === null
    ? null
    : legacyTitle.replace(spellingRe(legacy), (match) => titleSpellings.get(match) || match);
  function mapLegacyTitle(text) {
    if (typeof text !== 'string' || !text || legacyTitle === null || currentTitle === null) return text;
    return text === legacyTitle ? currentTitle : text;
  }

  // The `slug-prefix` class, the verifier's own implementation: a cell STARTING WITH the legacy
  // brand slug and a colon (`<legacy slug>:<id>`, the conversation-source id) is expected to carry
  // the CURRENT slug and the same tail; every other value is expected verbatim. Only the leading
  // prefix is touched (a `:` inside the id is the id's own text). The legacy slug comes from
  // ../brand.js's data (held out of the export's rename) and this build's spelling is DERIVED here by
  // this file's own substitution, never from maps.js (this module shares no code with the migrator).
  const legacySlug = typeof legacy.stateDirId === 'string' ? legacy.stateDirId : null;
  const currentSlug = legacySlug === null ? null : legacySlug.replace(spellingRe(legacy), (match) => titleSpellings.get(match) || match);
  const legacyPrefix = legacySlug === null ? null : `${legacySlug}:`;
  const currentPrefix = currentSlug === null ? null : `${currentSlug}:`;
  function mapSlugPrefix(text) {
    if (typeof text !== 'string' || !text || legacyPrefix === null || currentPrefix === null) return text;
    return text.startsWith(legacyPrefix) ? currentPrefix + text.slice(legacyPrefix.length) : text;
  }

  // The `kv-key` class, the verifier's own implementation: the LEADING brand token of a kv_store key
  // (the brand spelling at position 0 followed by a key-name separator `_`, `-` or `:`) is expected
  // to be this build's spelling of that token, and every byte after it is expected VERBATIM. The
  // brand token after a `:` is a carried VALUE the code passes through (`<prefix>:<sid>`), never a
  // literal, and a key that merely contains the brand is owner data -- neither is rewritten by the
  // engine, so neither is expected here. A KEEP span at the start is held, exactly as makeValueMap
  // holds it. Re-implemented from ../brand.js's data, never through maps.js.
  const kvKeySpellings = (Array.isArray(legacy.spellings) ? legacy.spellings : [])
    .filter((s) => typeof s === 'string' && s)
    .sort((a, b) => b.length - a.length);
  const kvKeyRe = kvKeySpellings.length
    ? new RegExp(`^(?:${kvKeySpellings.map(escapeRegExp).join('|')})(?=[_:-])`)
    : null;
  const kvKeyCurrent = new Map((legacy.spellings || []).map((s, i) => [s, (current.spellings || [])[i]]));
  const kvKeyStartsHeld = (text) => KEEP.some((keep) => {
    keep.lastIndex = 0;
    const match = keep.exec(text);
    keep.lastIndex = 0;
    return match !== null && match.index === 0;
  });
  function mapKvKey(text) {
    if (typeof text !== 'string' || !text || kvKeyRe === null) return text;
    const match = kvKeyRe.exec(text);
    if (!match || kvKeyStartsHeld(text)) return text;
    const to = kvKeyCurrent.get(match[0]);
    return (to === undefined ? match[0] : to) + text.slice(match[0].length);
  }

  // The `slug-label` class, the verifier's own implementation: a cell EXACTLY equal to the brand's
  // project-entry label is expected to be this build's spelling of it; every other value is expected
  // verbatim.
  const legacyLabel = typeof legacy.projectEntryLabel === 'string' ? legacy.projectEntryLabel : null;
  const currentLabel = legacyLabel === null ? null : legacyLabel.replace(spellingRe(legacy), (match) => titleSpellings.get(match) || match);
  function mapSlugLabel(text) {
    if (typeof text !== 'string' || !text || legacyLabel === null || currentLabel === null) return text;
    return text === legacyLabel ? currentLabel : text;
  }

  return {
    mapValue,
    mapIdentity,
    mapPath,
    mapLegacyDefault,
    mapLegacyTitle,
    mapSlugPrefix,
    mapSlugLabel,
    mapKvKey,
    mapMcpTokens,
    mapName: mapValue,
    hasLegacyBrand,
    leafMaps: { tag: mapValue, path: mapPath, identity: mapIdentity, 'legacy-default': mapLegacyDefault, 'legacy-title': mapLegacyTitle, 'slug-prefix': mapSlugPrefix, 'slug-label': mapSlugLabel, 'kv-key': mapKvKey, 'mcp-tokens': mapMcpTokens },
  };
}

// A JSON-path rule is `$` followed by `.key`, `.*` (any key), `[*]` (any element) or `..key` (that
// key at any depth) — the grammar the manifest's `paths` keys use.
function parsePath(p) {
  if (typeof p !== 'string' || !p.startsWith('$')) throw new Error(`json path must start with $: ${p}`);
  const steps = [];
  const re = /\.\.([A-Za-z0-9_$-]+)|\.([A-Za-z0-9_$-]+|\*)|\[\*\]/gy;
  re.lastIndex = 1;
  while (re.lastIndex < p.length) {
    const m = re.exec(p);
    if (!m) throw new Error(`bad json path: ${p}`);
    if (m[1]) steps.push({ deep: m[1] });
    else if (m[2]) steps.push({ key: m[2] });
    else steps.push({ any: true });
  }
  return steps;
}

function pathMatches(steps, nodePath) {
  function at(si, ni) {
    if (si === steps.length) return ni === nodePath.length;
    const step = steps[si];
    if (step.deep) {
      for (let k = ni; k < nodePath.length; k += 1) if (String(nodePath[k]) === step.deep && at(si + 1, k + 1)) return true;
      return false;
    }
    if (ni >= nodePath.length) return false;
    if (step.any || String(nodePath[ni]) === step.key) return at(si + 1, ni + 1);
    return false;
  }
  return at(0, 0);
}

function collectLeaves(node, nodePath, out, parent, key) {
  if (node === null || node === undefined) return;
  const t = typeof node;
  if (t === 'string' || t === 'number' || t === 'boolean') {
    out.push({ path: nodePath, value: node, parent, key });
    return;
  }
  if (t !== 'object') return;
  for (const k of Object.keys(node)) collectLeaves(node[k], nodePath.concat(k), out, node, k);
}

// The json class: leaves selected by `paths` get their leaf map; the text stays byte-identical when
// no selected leaf changes, else it is re-serialized compact when the source had no newline, else
// two-space indented. `rest` says what a legacy-brand leaf outside `paths` means: `semantic` leaves
// it, `refuse` refuses (the source should never have been migrated).
function mapJsonText(text, spec, table, column, tools) {
  if (typeof text !== 'string' || !text) return text;
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return text; // HANDLE: not JSON -> byte copy, nothing to map
    throw error;
  }
  const rules = Object.entries(spec.paths || {}).map(([p, cls]) => {
    const fn = tools.leafMaps[cls];
    if (!fn) throw new Error(`json path ${p}: unknown leaf class ${cls}`);
    return { steps: parsePath(p), fn };
  });
  const leaves = [];
  collectLeaves(value, [], leaves);
  let changed = false;
  for (const leaf of leaves) {
    for (const rule of rules) {
      if (typeof leaf.value !== 'string' || !pathMatches(rule.steps, leaf.path)) continue;
      const next = rule.fn(leaf.value);
      if (next !== leaf.value) {
        leaf.value = next;
        leaf.parent[leaf.key] = next;
        changed = true;
      }
    }
  }
  if (spec.rest === 'refuse') {
    for (const leaf of leaves) {
      if (typeof leaf.value !== 'string') continue;
      if (rules.some((rule) => pathMatches(rule.steps, leaf.path))) continue;
      if (tools.hasLegacyBrand(leaf.value)) {
        throw new Error(`json ${table}.${column}: a legacy-brand leaf outside the manifest paths and rest=refuse`);
      }
    }
  }
  if (!changed) return text;
  return text.includes('\n') ? JSON.stringify(value, null, 2) : JSON.stringify(value);
}

// ---------------------------------------------------------------------------------------------
// Column classes
// ---------------------------------------------------------------------------------------------

function normalizeColumnSpec(spec, table, column) {
  if (typeof spec === 'string') return { klass: spec, paths: null, rest: 'semantic' };
  if (spec && typeof spec === 'object' && typeof spec.class === 'string') {
    return { klass: spec.class, paths: spec.paths || null, rest: spec.rest === 'refuse' ? 'refuse' : 'semantic' };
  }
  throw new Error(`unclassified column ${table}.${column}`);
}

function makeCellMapper(spec, table, column, tools) {
  switch (spec.klass) {
    case 'tag':
      return (v) => tools.mapValue(v);
    case 'identity':
      return (v) => tools.mapIdentity(v);
    case 'legacy-default':
      return (v) => tools.mapLegacyDefault(v);
    case 'legacy-title':
      return (v) => tools.mapLegacyTitle(v);
    case 'slug-prefix':
      return (v) => tools.mapSlugPrefix(v);
    case 'slug-label':
      return (v) => tools.mapSlugLabel(v);
    case 'kv-key':
      return (v) => tools.mapKvKey(v);
    case 'mcp-tokens':
      return (v) => tools.mapMcpTokens(v);
    case 'path':
      return (v) => tools.mapPath(v);
    case 'json':
      return (v) => mapJsonText(v, spec, table, column, tools);
    case 'semantic':
    case 'secret':
    case 'plain':
      return (v) => v;
    default:
      throw new Error(`unknown column class "${spec.klass}" for ${table}.${column}`);
  }
}

// The manifest is keyed by CURRENT names: the source's db file, tables and columns are looked up as
// `mapName(source)`. In tools the map is the identity (so this is invisible there); in the export
// the source names still spell the legacy brand and a raw lookup misses every entry.
function manifestTables(classes, dbFile, tools) {
  const key = tools.mapName(dbFile);
  const entry = classes && classes.dbs ? classes.dbs[key] : undefined;
  if (!entry) throw new Error(`no column classes for ${key}${key === dbFile ? '' : ` (source name ${dbFile})`}`);
  return entry.tables || {};
}

// The manifest's table-level `$regenerable` declaration (`{ groupBy, regeneratedBy }`), or null. This
// module reads the rule from the manifest DATA itself (never from engine.js -- this verifier shares
// no code with the migrator) and re-derives what it means, the way it does for every other
// class: for a table the manifest declares derived, ONE `groupBy` value is one source whose rows the
// current build re-derives, so a source group the target no longer holds at all is a regeneration --
// while a group it still holds, even by a single row, is compared row by row, so a partial drop is
// still a mismatch. A declaration that is not a usable `{ groupBy }` is not trusted: it is ignored,
// and the table is compared like any other.
function regenerableSpec(tableSpec) {
  if (!tableSpec || typeof tableSpec !== 'object') return null;
  const spec = tableSpec.$regenerable;
  if (!spec || typeof spec !== 'object' || typeof spec.groupBy !== 'string' || !spec.groupBy) return null;
  return { groupBy: spec.groupBy };
}

// Every value the migrated table holds in its `groupBy` column: the groups that survived the run.
function targetGroupValues(db, table, column) {
  const values = new Set();
  for (const row of useBigInts(db.prepare(`SELECT DISTINCT ${quoteIdent(column)} AS v FROM ${quoteIdent(table)}`)).all()) values.add(natural(row.v)); // bigint cells -> natural (nested-sqlite.js)
  return values;
}

// ---------------------------------------------------------------------------------------------
// Canonical encoding (deterministic, type preserving; used for buckets and row comparison)
// ---------------------------------------------------------------------------------------------

function enc(v) {
  if (v === null || v === undefined) return 'z';
  const t = typeof v;
  if (t === 'number') return `n${v}`;
  if (t === 'bigint') return `i${v.toString()}`;
  if (t === 'string') return `s${v}`;
  if (t === 'boolean') return `d${v ? 1 : 0}`;
  if (v instanceof Uint8Array) return `b${Buffer.from(v).toString('base64')}`;
  return `o${JSON.stringify(v)}`;
}

function canonical(values) {
  return JSON.stringify(values.map(enc));
}

function firstByte(s) {
  return crypto.createHash('sha256').update(s).digest()[0];
}

function formatPk(pkValues, secret) {
  if (secret) return `sha256:${crypto.createHash('sha256').update(canonical(pkValues)).digest('hex').slice(0, 12)}`;
  return jsonSafe(pkValues.length === 1 ? pkValues[0] : pkValues); // a 64-bit key above 2^53 -> its decimal string
}

// ---------------------------------------------------------------------------------------------
// Table scanning
// ---------------------------------------------------------------------------------------------

function tableColumns(db, table) {
  return db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all().map((r) => r.name);
}

function primaryKeyColumns(db, table) {
  const rows = db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all().filter((r) => Number(r.pk) > 0);
  rows.sort((a, b) => Number(a.pk) - Number(b.pk));
  return rows.map((r) => r.name);
}

// MAY A ROW BE FOLDED ON THIS COLUMN?
//
// The sessions consolidation classifies a clash group -- two source files that would write ONE
// destination transcript name (sessions-consolidate.js) -- and the engine then rewrites the stored path
// cells onto that carried name. Where a table INDEXES a transcript by its stored path, two copies' rows
// both land on the one name and the second write raises `UNIQUE constraint failed`; the engine folds
// (deletes) the non-carried copy's row when -- and only when -- THIS predicate says so (engine.js
// `foldClashRows`).
//
// It is true only where the rewrite ITSELF would collide: the column is, BY ITSELF, the table's
// PRIMARY KEY or the only column of a UNIQUE index. The rule is read off the table's own schema
// (`PRAGMA table_info` / `index_list` / `index_info`), never a table-name allow-list, so a table whose
// key the product changes tomorrow is judged by the same rule.
//
// Why the distinction is load-bearing (01-ensure-transcript.js, the transcript store):
//   * `transcript_files.jsonl_path` IS the PRIMARY KEY (:254) -> folding is exactly the collision.
//   * `transcript_byte_backfill_ranges.jsonl_path` IS the PRIMARY KEY (:311) -> the same.
//   * `transcript_events` carries `jsonl_path` but keys its rows by `id INTEGER PRIMARY KEY` with
//     `UNIQUE(agent_session_id, event_hash)` (:276-291) -> two copies' event rows rewritten onto one
//     path never collide, and DELETING them would lose events the carried row may never have ingested
//     (its own offset can sit BELOW the shorter copy's). Rewritten, never folded.
//   * `conversation_import_source_stats` keys by `source_id` (:329-332) -> the same: rewritten, kept.
//   * A whole session record (`core.db agent_sessions.jsonl_path`), a project directory
//     (`core.db ctm_sessions.project_path`) or a brain path cell would each be a DELETED RECORD.
// A path column inside a COMPOSITE unique key is not folded either: there the rewrite CAN collide, and
// the engine's own `constraintRefusal` refuses the run by name -- the safe outcome.
//
// Exported for the engine side (maps.js `makeDdlLiteralRule` sets the precedent: this module stays free
// of migrator requires). ONE predicate for both sides, so the engine (which folds or redirects) and this
// file (which must expect the result, `foldPlanFor`) can never disagree about which rows it touches.
function isSoleUniqueKey(db, table, column) {
  if (!db || !table || !column) return false;
  const pk = primaryKeyColumns(db, table);
  if (pk.length === 1 && pk[0] === column) return true;
  let indexes;
  try {
    indexes = db.prepare(`PRAGMA index_list(${quoteIdent(table)})`).all();
  } catch {
    return false; // HANDLE: no index list, so no fold may be justified
  }
  for (const index of indexes) {
    if (!Number(index.unique)) continue;
    let columns;
    try {
      columns = db.prepare(`PRAGMA index_info(${quoteIdent(index.name)})`).all();
    } catch {
      continue; // HANDLE: an index this connection cannot read proves nothing about the column
    }
    const names = columns.sort((a, b) => Number(a.seqno) - Number(b.seqno)).map((row) => row.name);
    if (names.length === 1 && names[0] === column) return true;
  }
  return false;
}

// Every table-like object in `main`, with the two facts that decide how it may be read: its kind
// (`table` | `virtual` | `shadow`) and whether it is WITHOUT ROWID (`wr`). Options are reported by
// SQLite, so `) WITHOUT ROWID, STRICT` and `) STRICT, WITHOUT ROWID` are the same table here.
function tableList(db) {
  return db
    .prepare('PRAGMA table_list')
    .all()
    .filter((r) => r.schema === 'main' && !String(r.name).startsWith('sqlite_'))
    .map((r) => ({ name: r.name, type: r.type, wr: Number(r.wr) === 1, strict: Number(r.strict) === 1 }));
}

// The row-scannable tables: `virtual` and `shadow` objects are never read (rebuilt, not migrated).
function listTables(db) {
  return tableList(db)
    .filter((t) => t.type === 'table')
    .map((t) => t.name);
}

function hashRow(bucket, pkCanonical, values) {
  bucket.count += 1;
  bucket.hash.update(pkCanonical);
  bucket.hash.update('\u0000');
  bucket.hash.update(canonical(values));
}

// Stream one side of a table in primary-key order, projecting every row through `project` (the
// expected-row map for the source, identity for the migrated side) and hashing it into its bucket.
// `collect` selects rows to retain for the row-by-row narrowing (null retains none). A WITHOUT ROWID
// table has no rowid: it is always ordered by its declared primary key.
//
// Rows that are not in the table — the brand marker — arrive as `extraRows` on the expected
// side only. Because a bucket's hash depends on the order of its rows, both sides buffer the buckets
// named by `mergeBuckets` and hash them in canonical-key order, so the extra row's bucket still
// hashes alike when the two sides otherwise agree. `mask` ({ pkCanonical, columns }) blanks the
// columns that are not compared for that one row (the marker's timestamp) identically on both sides.
// `skip(values, raw)` drops a projected row from this side entirely (the regenerable table's subtraction,
// see compareTable); `skipped` reports how many went. `kvSkip(values, raw)` is the second, independent
// subtraction -- the kv-key collision resolution's dropped SOURCE row (see kvCollisionRulesFor) -- kept
// apart from `skip` so neither counter is inflated by the other; `kvSkipped` reports it. Both receive
// the RAW row as a second argument, which is how a rule tells two source rows apart after they have been
// projected onto the same canonical key.
function scanTable({ db, table, columns, pkCols, wr = false, project, collect, extraRows = null, mergeBuckets = null, mask = null, skip = null, kvSkip = null, foldSkip = null, setAsideSkip = null, needRowid = false, restrict = null }) {
  if (wr && pkCols.length === 0) throw new Error(`WITHOUT ROWID table ${table} declares no primary key`);
  const selected = columns.map(quoteIdent);
  // A rowid table keeps its rowid whatever its PRIMARY KEY is (`id TEXT PRIMARY KEY` is an ordinary
  // index, not the rowid alias), so a caller that addresses rows -- the set-aside subtraction -- asks
  // for it; only a real WITHOUT ROWID table has none.
  const wantRowid = !wr && (pkCols.length === 0 || needRowid);
  const rowidSel = wantRowid ? ['rowid AS __rowid__'] : [];
  const order = (pkCols.length ? pkCols : ['rowid']).map(quoteIdent).join(', ');
  const stmt = useBigInts(db.prepare(`SELECT ${rowidSel.concat(selected).join(', ')} FROM ${quoteIdent(table)}${restrict ? ` WHERE ${restrict}` : ''} ORDER BY ${order}`)); // bigint cells (nested-sqlite.js useBigInts)
  const pkIdx = pkCols.length ? pkCols.map((c) => columns.indexOf(c)) : null;
  const buckets = Array.from({ length: BUCKET_COUNT }, () => ({ count: 0, hash: crypto.createHash('sha256') }));
  const rows = collect ? new Map() : null;
  const extras = (extraRows || []).map((r) => ({ pkCanonical: canonical(r.pkValues), pk: r.pkValues, values: r.values }));
  const buffered = new Set(mergeBuckets || []);
  for (const extra of extras) buffered.add(firstByte(extra.pkCanonical));
  const pending = buffered.size ? new Map() : null;
  const seen = buffered.size ? new Set() : null;
  let count = 0;
  let skipped = 0;
  let kvSkipped = 0;
  let foldSkipped = 0;
  let setAsideSkipped = 0;
  for (const raw of naturalRows(stmt.iterate())) { // useBigInts reads INTEGER cells as bigint; natural restores the ordinary JS value (see nested-sqlite.js)
    let values = project(raw);
    if (skip && skip(values, raw)) { skipped += 1; continue; }
    if (kvSkip && kvSkip(values, raw)) { kvSkipped += 1; continue; }
    if (foldSkip && foldSkip(values, raw)) { foldSkipped += 1; continue; }
    if (setAsideSkip && setAsideSkip(values, raw)) { setAsideSkipped += 1; continue; }
    const pkValues = pkIdx ? pkIdx.map((i) => values[i]) : [raw.__rowid__];
    const pkCanonical = canonical(pkValues);
    if (mask && pkCanonical === mask.pkCanonical) values = values.map((v, i) => (mask.columns.has(i) ? MASKED : v));
    count += 1;
    if (pending && buffered.has(firstByte(pkCanonical))) {
      if (!pending.has(firstByte(pkCanonical))) pending.set(firstByte(pkCanonical), []);
      pending.get(firstByte(pkCanonical)).push({ pkCanonical, pk: pkValues, values });
      seen.add(pkCanonical);
    } else {
      hashRow(buckets[firstByte(pkCanonical)], pkCanonical, values);
    }
    if (rows && collect(pkCanonical)) rows.set(pkCanonical, { pk: pkValues, values });
  }
  if (pending) {
    for (const bucketIndex of buffered) {
      const list = (pending.get(bucketIndex) || []).slice();
      for (const extra of extras) {
        // A source that already carries the marker row is not doubled up.
        if (firstByte(extra.pkCanonical) === bucketIndex && !seen.has(extra.pkCanonical)) list.push(extra);
      }
      list.sort((a, b) => (a.pkCanonical < b.pkCanonical ? -1 : a.pkCanonical > b.pkCanonical ? 1 : 0));
      for (const row of list) hashRow(buckets[bucketIndex], row.pkCanonical, row.values);
    }
    for (const extra of extras) {
      if (seen.has(extra.pkCanonical)) continue;
      count += 1;
      if (rows && collect(extra.pkCanonical)) rows.set(extra.pkCanonical, { pk: extra.pk, values: extra.values });
    }
  }
  return {
    count,
    skipped,
    kvSkipped,
    foldSkipped,
    setAsideSkipped,
    buckets: buckets.map((b) => ({ count: b.count, hash: b.count ? b.hash.digest('hex') : null })),
    rows,
  };
}

// The marker a carried JSON field is replaced with on BOTH sides (identityCarry, below): the field is
// proven present and structurally unchanged, its value is deliberately not compared here because the
// real run re-stamped it after the class maps ran (the run's own module proves the value it wrote).
const CARRY_BLANK = '\u0000carried';

// The identity carry (identity-carry.js): the exact cells the REAL cut-over re-stamped AFTER the class
// maps produced them -- the brain's kv_store identity row and CTM's instance_identity row carry a
// fingerprint that hashes the data PATH, so a moved install would otherwise boot as a clone. The rules
// arrive as DATA from the run (never required: this module shares no code with the migrator),
// and this is this file's own implementation of what they mean:
//   * `value`        the ONE column of every matching row holds exactly this (the CTM row's own
//                    fingerprint: the run reports which value the target boot will compute);
//   * `jsonFields`   the column is a JSON text: those fields' string values are blanked on BOTH sides,
//                    so the rest of the object is still compared byte for byte.
// A rule is only supplied by a run that actually performed the carry, so a run that skipped it (the
// rehearsal, a run with no resolvable port) leaves both sides as they were -- and a re-stamp that
// never reached the target stays a real mismatch.
function carryRulesFor({ identityCarry, srcCols, dstCols, dstTable }) {
  if (!Array.isArray(identityCarry) || identityCarry.length === 0) return null;
  const rules = [];
  for (const rule of identityCarry) {
    if (rule.table !== dstTable) continue;
    // srcCols and dstCols are position-aligned (dstCols = srcCols.map(mapName)), so one index serves
    // both sides.
    const idx = dstCols.indexOf(rule.column);
    if (idx === -1) continue;
    let whereIdx = null;
    let whereValue;
    if (rule.where && typeof rule.where === 'object') {
      const key = Object.keys(rule.where)[0];
      whereIdx = dstCols.indexOf(key);
      if (whereIdx === -1) continue;
      whereValue = rule.where[key];
    }
    rules.push({ idx, whereIdx, whereValue, value: rule.value, jsonFields: rule.jsonFields || null });
  }
  return rules.length ? rules : null;
}

// The kv-key collision resolutions (kv-collision.js), read as DATA the way identityCarry is -- this
// module loads neither that module nor the engine, so what a resolution MEANS is re-derived
// here. A `kv-key` column whose source table holds two rows that map onto ONE key (the legacy spelling
// and this build's spelling of the same key) has exactly one of them in the target: the run dropped the
// other. Both outcomes would otherwise report a mismatch --
//   * `kept=current`: the target holds the current-spelled row's value, and the source's LEGACY row
//     (its own value) is the one that is not there;
//   * `kept=legacy`: the target holds the legacy row's value under the current key, and the source's
//     CURRENT-spelled row is the one that is not there.
// -- so the dropped SOURCE row is subtracted from the expected side. `resolution.kept` is the DECISION
// ('current' | 'legacy'), and the row is matched on its RAW, source-spelled key: the two source rows
// project onto the same canonical key, so the raw spelling is the only thing that tells them apart.
// Supplied only by a run that actually made the decision; a caller that passes none compares as before.
function kvCollisionRulesFor({ kvResolutions, srcCols, dstTable, tools }) {
  if (!Array.isArray(kvResolutions) || kvResolutions.length === 0) return null;
  const rules = [];
  for (const resolution of kvResolutions) {
    // The resolution names the SOURCE table (the plan read the source); compare in CURRENT names.
    if (tools.mapName(resolution.table) !== dstTable) continue;
    if (!srcCols.includes(resolution.column)) continue;
    const dropped = resolution.kept === 'legacy' ? resolution.currentKey : resolution.legacyKey;
    if (typeof dropped !== 'string' || !dropped) continue;
    rules.push({ column: resolution.column, dropped, key: resolution.key });
  }
  return rules.length ? rules : null;
}

function blankCarriedFields(text, fields) {
  let out = String(text);
  for (const key of fields) {
    out = out.replace(new RegExp(`("${escapeRegExp(key)}"\\s*:\\s*)"(?:[^"\\\\]|\\\\.)*"`), `$1"${CARRY_BLANK}"`);
  }
  return out;
}

// The CLASH FOLD, as DATA the run supplies (sessions-consolidate.js
// `sessionsClashIndex`). One clash group is one DESTINATION transcript name two or more source files
// would write, with the CARRIED copy (the longest claimant) and the copies that lose to it.
//
// The subtraction is re-derived HERE from the SOURCE side alone, exactly the engine's own rule: a
// source row is expected to be ABSENT iff its path cell holds a non-carried copy AND the same table
// holds a row for that group's carried copy (both read from the source database, so a fold the engine
// did NOT perform is still a `missing_row`). A DIVERGENT group is the opposite case: neither
// row is deleted -- the engine MOVED the non-carried row onto its own archived copy's path -- so that
// row is expected AT that path instead (the `redirects` map). The group list arrives as data; what it
// MEANS is this file's own reading.
//
// WHICH COLUMNS: only a column the engine may fold by -- `isSoleUniqueKey` (above), the SAME predicate
// the engine calls, so the two sides cannot drift. A path column that is NOT alone a unique key
// (`transcript_events.jsonl_path`, `conversation_import_source_stats.jsonl_path`, `core.db
// agent_sessions.jsonl_path`, ...) loses no row: both copies' rows are expected in the target. One
// probe per (foldable path column x group member) over the source table: the groups are a handful even
// on a hub home, so this never scans a table.
function foldPlanFor({ sessionsFolds, srcCols, srcTable, src, tools }) {
  const groups = sessionsFolds && Array.isArray(sessionsFolds.groups) ? sessionsFolds.groups : [];
  if (!groups.length) return null;
  const plans = [];
  for (const col of srcCols) {
    if (!isSoleUniqueKey(src, srcTable, col)) continue;
    let probe;
    const dropped = new Set();
    const redirects = new Map();
    for (const group of groups) {
      if (!group || !group.carried || !Array.isArray(group.others) || !group.others.length) continue;
      if (!probe) probe = src.prepare(`SELECT 1 AS x FROM ${quoteIdent(srcTable)} WHERE ${quoteIdent(col)} = ? LIMIT 1`);
      // A DIVERGENT group is NOT folded: neither row may be deleted, so the engine MOVED each
      // non-carried row onto its own archived copy's path, and that path (mapped once, like any other
      // value) is this row's expectation.
      if (group.divergent) { (group.others || []).forEach((value, i) => { if (probe.get(value)) redirects.set(value, tools.mapPath((group.archives || [])[i] || '')); }); continue; }
      if (!probe.get(group.carried)) continue; // no row for the carried copy: nothing was folded
      for (const value of group.others) if (probe.get(value)) dropped.add(value);
    }
    if (dropped.size || redirects.size) plans.push({ column: col, values: dropped, redirects });
  }
  return plans.length ? plans : null;
}

// Compare one table. Returns { expectedRows, actualRows, bucketsCompared, bucketsMismatched,
// mismatches } where every mismatch is { table, pk, column, kind } in CURRENT names and never a
// cell value.
function compareTable({ src, dst, srcTable, dstTable, tableSpec, tools, fullDiffRowLimit, srcWr, dstWr, brandLower, residueColumns = null, identityCarry = null, kvResolutions = null, kvValueSpec = null, sessionsFolds = null, setAsideDrops = null, sealedOpener = null, keySet = null }) {
  const srcCols = tableColumns(src, srcTable);
  const srcPkCols = primaryKeyColumns(src, srcTable);
  // The manifest's columns are CURRENT names too: a source column is looked up as mapName(source).
  const columnSpec = (col) => tableSpec[tools.mapName(col)];
  // A declared residue column of an otherwise-classified table is CARRIED by
  // VACUUM INTO and never rewritten, so its expected value is the source value ('plain' is the
  // identity map). Without this it would read as unclassified and throw.
  const specOf = (col) => {
    const spec = columnSpec(col);
    if (spec === undefined && residueColumns && residueColumns.has(`${dstTable}.${tools.mapName(col)}`)) return 'plain';
    return spec;
  };
  const expecters = srcCols.map((col) => makeCellMapper(normalizeColumnSpec(specOf(col), srcTable, col), srcTable, col, tools));
  // The kv-row JSON rule for this table, or null (kvValueJson; see kvRuleFor).
  const kvRule = kvRuleFor(kvValueSpec, srcCols, srcTable, tools);
  const dstCols = srcCols.map((c) => tools.mapName(c));
  // The sealed provider-credential column: when this is the provider table AND the opener is usable
  // (both key files present and parseable), both sides compare the credential by PLAINTEXT DIGEST
  // instead of ciphertext bytes, so a row re-sealed under the target label with a fresh IV reads as
  // equal, while a row that opens under neither label stays its bytes and mismatches as before.
  const sealedIdx = sealedOpener && dstTable === SEALED_TABLE ? dstCols.indexOf(SEALED_COLUMN) : -1;
  // The carry rules for THIS table (identityCarry above), applied to both sides: the source side after
  // its class map, the migrated side on the bytes it holds, so the two are compared on the same footing.
  const carryRules = carryRulesFor({ identityCarry, srcCols, dstCols, dstTable });
  const applyCarry = (values, row, cols) => {
    if (!carryRules) return values;
    for (const rule of carryRules) {
      if (rule.whereIdx !== null && row[cols[rule.whereIdx]] !== rule.whereValue) continue;
      if (rule.jsonFields) values[rule.idx] = blankCarriedFields(values[rule.idx], rule.jsonFields);
      else if (rule.value !== undefined) values[rule.idx] = rule.value;
    }
    return values;
  };
  const projectSrc = (row) => {
    const values = srcCols.map((col, i) => expecters[i](row[col]));
    // The kv-row JSON rule (kvValueJson, kvRuleFor): only a row whose OWN kv key the declaration names
    // is expected to hold a mapped value, and only the declared leaves move -- every other row and
    // every other byte is expected verbatim, which the engine's map guarantees.
    if (kvRule) {
      const fn = kvRule.byKey.get(row[srcCols[kvRule.keyIdx]]);
      if (fn) values[kvRule.valueIdx] = fn(values[kvRule.valueIdx]);
    }
    const out = applyCarry(values, row, srcCols);
    // The DIVERGENT clash's redirect (see foldPlanFor): the engine MOVED this row onto its archived copy's path.
    if (redirectFor) redirectFor(row, out);
    if (sealedIdx !== -1) out[sealedIdx] = sealedOpener.src(out[sealedIdx]);
    // The `superseded_by` POINTERS the run cleared (key-collision.js `clearedPointers`): this CARRIED
    // row keeps its place, but the one cell that named a set-aside row is now NULL in the target, so
    // the expectation for exactly that cell is NULL and nothing else (see verify-split.js).
    if (pointerClears) pointerClears.apply(out, row);
    return out;
  };

  const dstPkCols = srcPkCols.map((c) => tools.mapName(c));
  const dstAll = new Set(tableColumns(dst, dstTable));
  const missing = dstCols.filter((c) => !dstAll.has(c));
  if (missing.length) throw new Error(`migrated ${dstTable} lacks column(s) ${missing.join(', ')}`);
  const projectDst = (row) => {
    const values = applyCarry(dstCols.map((col) => row[col]), row, dstCols);
    if (sealedIdx !== -1) values[sealedIdx] = sealedOpener.dst(values[sealedIdx]);
    return values;
  };
  const dstPkMissing = dstPkCols.filter((c) => !dstAll.has(c));
  if (dstPkMissing.length) throw new Error(`migrated ${dstTable} lacks primary key column(s) ${dstPkMissing.join(', ')}`);

  const marker = markerRow({ mappedTable: dstTable, srcCols, dstCols, srcPkCols, brandLower, canonical });
  const mergeBuckets = marker ? new Set([firstByte(marker.mask.pkCanonical)]) : null;
  const mask = marker ? marker.mask : null;
  const extraRows = marker ? [{ pkValues: marker.pkValues, values: marker.values }] : null;

  // The regenerable table's subtraction (see regenerableSpec): a source group the migrated table does
  // not hold AT ALL was dropped by the run for the current build to re-derive, so those source rows
  // are subtracted from the comparison and reported as `regenerated`, never as mismatches. What makes
  // the proof honest is that the set is read from the TARGET's own rows: a group the target still
  // holds -- even by one row -- is not in it, so a partial drop stays a missing_row mismatch.
  const regen = regenerableSpec(tableSpec);
  const groupIdx = regen ? dstCols.indexOf(regen.groupBy) : -1;
  if (regen && groupIdx === -1) throw new Error(`migrated ${dstTable} has no ${regen.groupBy} column to group by`);
  const keptGroups = regen ? targetGroupValues(dst, dstTable, regen.groupBy) : null;
  const seenGroups = new Set();
  const skip = regen ? (values) => {
    const group = values[groupIdx];
    if (keptGroups.has(group)) return false;
    seenGroups.add(group);
    return true;
  } : null;

  // The kv-key collision resolution's own subtraction (see kvCollisionRulesFor): the ONE source row the
  // run dropped -- matched on its RAW, source-spelled key -- is removed from the expected side, so both
  // correct outcomes (`keep-current`, `keep-legacy`) compare equal instead of reporting a value
  // mismatch. It is counted apart from `regenerated`, and the key NAMES it subtracted are reported.
  const kvRules = kvCollisionRulesFor({ kvResolutions, srcCols, dstTable, tools });
  const kvKeys = new Set();
  const kvSkip = kvRules ? (values, raw) => {
    const hit = kvRules.find((rule) => raw[rule.column] === rule.dropped);
    if (!hit) return false;
    kvKeys.add(hit.key);
    return true;
  } : null;

  // The clash fold's own subtraction and the divergent redirect (see foldPlanFor): the rows the engine
  // folded into the carried one, and the rows it moved onto their archived copies' paths.
  const foldPlans = foldPlanFor({ sessionsFolds, srcCols, srcTable, src, tools });
  const foldSkip = foldPlans ? (values, raw) => foldPlans.some((plan) => plan.values.has(raw[plan.column])) : null;
  const redirectFor = foldPlans ? (raw, values) => { for (const plan of foldPlans) { const to = plan.redirects.get(raw[plan.column]); if (to !== undefined) values[srcCols.indexOf(plan.column)] = to; } } : null;

  // The unique-key collisions' own subtraction (key-collision.js `dropsFor`): the SOURCE rows the run
  // set aside -- archived under the target's legacy-archive and not carried -- are removed from the
  // expected side, so "source minus identical minus set_aside" is what the comparison counts. The
  // addresses are DATA the run supplies, and they are ROWIDS (a declared PRIMARY KEY on a rowid table
  // does not change that), so the source scan asks for the rowid whenever this table has drops; only a
  // real WITHOUT ROWID table is left unaddressed, and that count is REPORTED.
  const dropRules = (Array.isArray(setAsideDrops) ? setAsideDrops : []).filter((drop) => drop && drop.table === dstTable);
  const dropRowids = new Set(dropRules.flatMap((drop) => drop.rowids || []).filter((rowid) => rowid !== null && rowid !== undefined));
  const setAsideSkip = dropRowids.size && !srcWr ? (values, raw) => dropRowids.has(raw.__rowid__) : null;
  const unaddressed = srcWr ? dropRules.filter((drop) => (drop.rowids || []).length).length : 0;
  const keySetAsideKeys = (Array.isArray(setAsideDrops) ? setAsideDrops : []).filter((drop) => drop && drop.table === dstTable).flatMap((drop) => drop.keys || []);
  // The `superseded_by` cells the run cleared (see pointerClearsFor): the SOURCE row ids the run
  // NULLed, matched on the rowid the scan is asked for below.
  const pointerClears = pointerClearsFor({ drops: dropRules, srcCols, mapName: tools.mapName });

  // The keys run's scan restrictions (verify-keys.js); both null for any other caller. The expected side's EXTRA rows (the brand marker, TARGET spelling) are unioned into the TARGET restriction so a keys run cannot report the stamped marker as a false `missing_row` (see verify-keys.js `extraKeys`).
  const rk = keySet ? keyedRestrictions({ src, dst, srcTable, dstTable, srcCols, srcPkCols, dstPkCols, expecters, srcWr, entry: keySet.get(srcTable) || keySet.get(dstTable), extraKeys: marker ? [marker.pkValues] : null }) : { srcRestrict: null, dstRestrict: null };
  const first = scanTable({ db: src, table: srcTable, columns: srcCols, pkCols: srcPkCols, wr: srcWr, project: projectSrc, collect: null, extraRows, mergeBuckets, mask, skip, kvSkip, foldSkip, setAsideSkip, needRowid: Boolean(setAsideSkip) || Boolean(pointerClears), restrict: rk.srcRestrict });
  const second = scanTable({ db: dst, table: dstTable, columns: dstCols, pkCols: dstPkCols, wr: dstWr, project: projectDst, collect: null, mergeBuckets, mask, restrict: rk.dstRestrict });

  const compared = [];
  const mismatched = [];
  for (let i = 0; i < BUCKET_COUNT; i += 1) {
    const e = first.buckets[i];
    const a = second.buckets[i];
    if (e.count === 0 && a.count === 0) continue;
    compared.push(i);
    if (e.count !== a.count || e.hash !== a.hash) mismatched.push(i);
  }
  const mismatchSet = new Set(mismatched);
  const result = {
    expectedRows: first.count,
    actualRows: second.count,
    bucketsCompared: compared.length,
    bucketsMismatched: mismatched.length,
    mismatches: [],
    // The source rows the regenerable table's rule subtracted, in the migrated table's CURRENT
    // column name. Never a value and never a mismatch: counts and the grouping column only.
    regenerated: first.skipped ? { groupBy: regen.groupBy, groups: seenGroups.size, rows: first.skipped } : null,
    // The source rows the kv-key collision resolution subtracted, with the KEY NAMES it resolved (in the
    // migrated table's CURRENT spelling). Never a value and never a mismatch: counts and names only. Its
    // own field -- `regenerated` stays the `$regenerable` table's own report.
    kvCollisions: first.kvSkipped ? { rows: first.kvSkipped, keys: [...kvKeys].sort() } : null,
    // The source rows the clash fold subtracted: rows the engine folded into the
    // carried copy's row. A COUNT, and the columns it read them from -- never a path and never a value.
    folded: first.foldSkipped ? { rows: first.foldSkipped, columns: foldPlans.map((plan) => tools.mapName(plan.column)) } : null,
    // The source rows the unique-key collision rule set aside (counts and key column names only).
    keySetAside: first.setAsideSkipped || unaddressed
      ? { rows: first.setAsideSkipped, keys: [...new Set(keySetAsideKeys)].sort(), unaddressed }
      : null,
    // The `superseded_by` cells the same rule CLEARED (a NAMED change of its own): the carried rows
    // whose pointer named a set-aside row. Counts and column names only, never a value.
    pointerCleared: pointerClears ? { rows: pointerClears.cells, columns: pointerClears.columns } : null,
  };
  // Every bucket hash matched: the two sides are proven equal row for row (each bucket hashes its rows
  // in key order), so nothing is collected. A row-count limit alone says nothing about memory: a table
  // under the row limit can still be large enough that collecting it in full on both sides exhausts the
  // heap.
  if (mismatched.length === 0) return result;

  // Only the rows of the mismatched buckets are collected, small table or large: a row in a matching
  // bucket is equal on both sides, so the per-row report is the same and memory is bounded by the
  // mismatch, never by the table (`fullDiffRowLimit` no longer forces a whole-table collection).
  const collect = (pkCanonical) => mismatchSet.has(firstByte(pkCanonical));
  const expectSide = scanTable({ db: src, table: srcTable, columns: srcCols, pkCols: srcPkCols, wr: srcWr, project: projectSrc, collect, extraRows, mergeBuckets, mask, skip, kvSkip, setAsideSkip, needRowid: Boolean(setAsideSkip), restrict: rk.srcRestrict });
  const actualSide = scanTable({ db: dst, table: dstTable, columns: dstCols, pkCols: dstPkCols, wr: dstWr, project: projectDst, collect, mergeBuckets, mask, restrict: rk.dstRestrict });

  const pkSecret = srcPkCols.some((col) => {
    const spec = normalizeColumnSpec(columnSpec(col) ?? 'plain', srcTable, col);
    return spec.klass === 'secret';
  });
  const dstName = dstTable;
  const keys = [...new Set([...expectSide.rows.keys(), ...actualSide.rows.keys()])].sort();
  for (const key of keys) {
    const expected = expectSide.rows.get(key);
    const actual = actualSide.rows.get(key);
    if (expected && !actual) {
      result.mismatches.push({ table: dstName, pk: formatPk(expected.pk, pkSecret), column: null, kind: 'missing_row' });
      continue;
    }
    if (!expected && actual) {
      result.mismatches.push({ table: dstName, pk: formatPk(actual.pk, pkSecret), column: null, kind: 'extra_row' });
      continue;
    }
    for (let i = 0; i < srcCols.length; i += 1) {
      if (enc(expected.values[i]) !== enc(actual.values[i])) {
        result.mismatches.push({ table: dstName, pk: formatPk(expected.pk, pkSecret), column: dstCols[i], kind: 'value' });
      }
    }
  }
  return result;
}

// ---------------------------------------------------------------------------------------------
// Schema check
// ---------------------------------------------------------------------------------------------

function normalizeSql(sql) {
  return sql === null || sql === undefined ? null : String(sql).replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------------------------------------
// Brand-token DDL (the ONE rewrite the engine may make in schema SQL)
// ---------------------------------------------------------------------------------------------
//
// A schema object's SQL can spell the brand as a quoted LITERAL (an enum column's CHECK, a DEFAULT, a
// trigger body, a partial index predicate). No column class reaches those -- a class rewrites cells --
// so the engine rebuilds the object with the literal mapped, and this is the check that says so: for
// every object whose SOURCE SQL holds a literal the value map rewrites, the migrated object must
// exist and its SQL must be the source's own SQL with exactly those literals mapped -- and with
// nothing else changed. Only the objects this rule reaches are compared, so any other DDL difference
// stays invisible here; in tools the pair is equal, so nothing is detected and the check is empty.
//
// THE LITERAL RULE IS ONE FUNCTION (`makeDdlLiteralRule`, below), run by BOTH the migrator's engine
// (maps.js requires it for `mapDdlLiterals`/`hasLegacyDdlLiteral`, which plan and write the objects)
// and this module's own `checkDdlLiterals`. It lives HERE rather than in maps.js because
// this module loads neither maps.js nor engine.js, while the other direction is free; each side
// hands it its OWN value map, so the literal extraction and the rewrite DECISION are literally the
// same code and only the mapping DATA stays independent.
//
// The rule is the value rule one level up: a quoted literal is rewritten exactly when the value map
// rewrites it, so the product's own COMPOSITE literals reach the current brand, and every span the
// value map HOLDS (its KEEP spans, from the brand data file) is left alone, as a cell is.
function makeDdlLiteralRule(mapValue) {
  if (typeof mapValue !== 'function') throw new TypeError('makeDdlLiteralRule: a value map function is required');
  // A SQL string literal, with a doubled quote read as one quote inside it. Built per rule instance,
  // so no two callers ever share (and corrupt) one regex's `lastIndex`.
  const literal = /'(?:[^']|'')*'/g;
  const unquoteSqlLiteral = (quoted) => quoted.slice(1, -1).replace(/''/g, "'");
  const quoteSqlLiteral = (text) => `'${String(text).replace(/'/g, "''")}'`;
  // The literal's current spelling, or null when this value map leaves it as it is (the only thing the
  // DDL step may touch).
  function currentOf(quoted) {
    const text = unquoteSqlLiteral(quoted);
    const mapped = mapValue(text);
    return typeof mapped === 'string' && mapped !== text ? mapped : null;
  }
  function mapDdlLiterals(sql) {
    if (typeof sql !== 'string' || !sql) return sql;
    return sql.replace(literal, (quoted) => {
      const mapped = currentOf(quoted);
      return mapped === null ? quoted : quoteSqlLiteral(mapped);
    });
  }
  // True when the SQL holds at least one literal this map rewrites: the engine's plan records those
  // objects and nothing else can reach its DDL step.
  function hasLegacyDdlLiteral(sql) {
    if (typeof sql !== 'string' || !sql) return false;
    for (const match of sql.matchAll(literal)) {
      if (currentOf(match[0]) !== null) return true;
    }
    return false;
  }
  return { mapDdlLiterals, hasLegacyDdlLiteral };
}

// The object name inside its own DDL, replaced without touching a same-named token elsewhere (the
// engine's own renameObject, re-implemented: this module reads no migrator module).
function renameSchemaObject(sql, from, to) {
  if (from === to) return sql;
  const esc = String(from).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(^|[^A-Za-z0-9_])("?)(?:${esc})("?)(?![A-Za-z0-9_])`);
  return sql.replace(re, (m, pre, open, close) => `${pre}${open}${to}${close}`);
}

function schemaObjects(db) {
  return db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master').all()
    .filter((row) => row.sql && !String(row.name).startsWith('sqlite_'));
}

function checkDdlLiterals({ src, dst, tools, brand }) {
  const mapValue = makeValueMap(brand);
  // The ONE literal rule (above), over this module's own value map: the engine's maps.js runs the
  // same function over the same value data, so a rewrite neither side expects cannot happen.
  const { mapDdlLiterals: mapLiterals } = makeDdlLiteralRule(mapValue);
  const dstByKey = new Map();
  for (const row of schemaObjects(dst)) dstByKey.set(`${row.type}:${row.name}`, row);
  const objects = [];
  const mismatches = [];
  for (const row of schemaObjects(src)) {
    const expected = mapLiterals(row.sql);
    if (expected === row.sql) continue; // an object this rule does not reach is never compared
    const name = tools.mapName(row.name);
    objects.push({ type: row.type, name });
    const actual = dstByKey.get(`${row.type}:${name}`);
    if (!actual) {
      mismatches.push({ type: row.type, name, kind: 'missing_ddl_object' });
      continue;
    }
    const want = normalizeSql(renameSchemaObject(expected, row.name, name));
    if (normalizeSql(actual.sql) !== want) mismatches.push({ type: row.type, name, kind: 'ddl_literal_mismatch' });
  }
  return { checked: true, ok: mismatches.length === 0, objects, mismatches };
}


function readSchema(db) {
  const out = new Map();
  for (const row of db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master').all()) {
    if (String(row.name).startsWith('sqlite_')) continue;
    out.set(`${row.type}:${row.name}`, { type: row.type, name: row.name, sql: normalizeSql(row.sql) });
  }
  return out;
}

// `refSchemaPath` is the STAGED copy verifyDb made; `refFile` is the path a refusal names (the caller's
// own file), never the copy's.
function compareSchema(refSchemaPath, dstPath, refFile = refSchemaPath) {
  const ref = openReadOnly(refSchemaPath, { file: refFile });
  const dst = openReadOnly(dstPath, { file: dstPath });
  try {
    const expected = readSchema(ref);
    const actual = readSchema(dst);
    const diff = [];
    for (const [key, exp] of expected) {
      const act = actual.get(key);
      if (!act) diff.push({ type: exp.type, name: exp.name, expected: exp.sql, actual: null });
      else if (act.sql !== exp.sql) diff.push({ type: exp.type, name: exp.name, expected: exp.sql, actual: act.sql });
    }
    for (const [key, act] of actual) {
      if (!expected.has(key)) diff.push({ type: act.type, name: act.name, expected: null, actual: act.sql });
    }
    return { checked: true, ok: diff.length === 0, diff };
  } finally {
    ref.close();
    dst.close();
  }
}

// ---------------------------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------------------------

function isDerived(tableSpec) {
  return tableSpec === 'derived';
}

// The manifest's top-level `ignoreTables`: `*`-only globs over CURRENT table names. Retired tables
// (e.g. an old split's leftovers) are never read or compared, and are reported as `ignored`.
function makeIgnoreMatchers(classes) {
  const globs = classes && Array.isArray(classes.ignoreTables) ? classes.ignoreTables : [];
  return globs.map((glob) => new RegExp(`^${String(glob).split('*').map(escapeRegExp).join('.*')}$`));
}

const isIgnored = (name, matchers) => matchers.some((re) => re.test(name));

// The runtime table globs (the per-provider sqlite-vec families). A match is
// carried by VACUUM INTO like any ignored/derived object, so it is reported and never compared.
function makeRuntimeMatchers(classes) {
  const globs = classes && Array.isArray(classes.runtimeTables) ? classes.runtimeTables : [];
  return globs.map((glob) => new RegExp(`^${String(glob).split('*').map(escapeRegExp).join('.*')}$`));
}

// The residue TABLE and residue COLUMN declarations for one manifest key. A residue
// table is carried untouched and never compared (like an ignored one); a residue column of an
// otherwise-compared table is expected to be byte-identical to the source, never rewritten.
function residueDeclarations(classes, key) {
  const tables = ((classes && classes.residueTables) || {})[key] || {};
  const columns = new Set(Object.keys(((classes && classes.residueColumns) || {})[key] || {}));
  return { tables: new Set(Object.keys(tables)), columns };
}

// The manifest's kv-row JSON declarations (`kvValueJson`; the engine's kvValueDeclarations, engine.js)
// for one database, keyed by the manifest's own `<db>/<table>.<column>` strings: `<table>` ->
// `{ column, keyColumn, rules }`. The verifier reads the same reviewed data as data -- it loads no
// migrator module -- and re-implements the rule it describes below (`kvRuleFor`).
function kvValueDeclarations(classes, key) {
  const out = {};
  for (const [declKey, spec] of Object.entries((classes && classes.kvValueJson) || {})) {
    const slash = declKey.indexOf('/');
    if (slash < 0 || declKey.slice(0, slash) !== key) continue;
    const rest = declKey.slice(slash + 1);
    const dot = rest.lastIndexOf('.');
    out[rest.slice(0, dot)] = { column: rest.slice(dot + 1), keyColumn: spec.keyColumn, rules: spec.keys || {} };
  }
  return out;
}

// The kv-row JSON rule for ONE table, as the verifier needs it: the source column indexes of the value
// and of the row discriminator, plus the per-kv-key expected-value functions. A `kv_store` row is
// expected to hold its value MAPPED when its key is one the declaration names (the same
// `mapJsonText` the json class uses, on the same declared paths), and byte-identical otherwise.
function kvRuleFor(kvSpec, srcCols, srcTable, tools) {
  if (!kvSpec) return null;
  const valueIdx = srcCols.findIndex((col) => tools.mapName(col) === kvSpec.column);
  const keyIdx = srcCols.findIndex((col) => tools.mapName(col) === kvSpec.keyColumn);
  // RETHROW by construction: the manifest is reviewed data, so a table it declares but that lacks one
  // of the two columns is a manifest bug, not a property of this source.
  if (valueIdx === -1 || keyIdx === -1) {
    throw new Error(`${srcTable}: the kvValueJson declaration names ${kvSpec.column}/${kvSpec.keyColumn}, which this table does not have`);
  }
  const byKey = new Map(Object.entries(kvSpec.rules).map(([kvKey, paths]) => [
    kvKey,
    (text) => mapJsonText(text, { paths, rest: 'semantic' }, srcTable, kvSpec.column, tools),
  ]));
  return { valueIdx, keyIdx, byKey };
}

/**
 * The independent verify of ONE migrated database, read through PRIVATE staged copies.
 *
 * The migrator never writes under `--from`, and that has to hold here too: a read-only open of a
 * WAL-mode database still creates `<db>-wal`/`<db>-shm` beside it (sqlite.org/howtocorrupt.html), and
 * the real CTM keeps every one of its databases in WAL mode (`PRAGMA journal_mode = WAL` is persistent
 * in the file header). So the SOURCE side is read through the same private copy census.js and engine.js
 * stage (`withStagedSource`: the db plus its `-wal`, never its `-shm`), removed however the call ends,
 * and a refusal still names the REAL source path, never the copy's.
 *
 * @param {{ srcPath: string, stagingDir?: string|null, inPlace?: boolean, immutable?: boolean }} options
 *   see verifyDbStaged; `inPlace` reads the run's own snapshot, `immutable` opens the STOPPED real source.
 */
function verifyDb(options) { // `inPlace`: srcPath is this run's OWN snapshot; `immutable`: the STOPPED real source, mode=ro&immutable=1
  const { srcPath, refSchemaPath = null, stagingDir = null, inPlace = false, immutable = false } = options;
  const stage = sourceStager({ inPlace, immutable, staged: withStagedSource });
  return stage(srcPath, stagingDir, (srcCopy) => (
    refSchemaPath
      ? stage(refSchemaPath, stagingDir, (refCopy) => verifyDbStaged(options, { src: srcCopy, ref: refCopy }))
      : verifyDbStaged(options, { src: srcCopy, ref: null })
  ));
}

function verifyDbStaged(options, staged) {
  const {
    srcPath,
    dstPath,
    dbFile,
    classes,
    brand = { legacy: LEGACY, current: CURRENT },
    fromHome,
    toHome,
    pathAliases = null,
    refSchemaPath = null,
    fullDiffRowLimit = 100000,
    // The run's identity carry (identity-carry.js `verifyRulesFor`), or null: the cells the real
    // cut-over re-stamped after the class maps ran. Passed as data; never required from the migrator.
    identityCarry = null,
    // The run's kv-key collision decisions (kv-collision.js), or null: the source rows the run dropped
    // so a re-adopted key would not be overwritten. Passed as data too (see kvCollisionRulesFor).
    kvResolutions = null,
    // The run's classified sessions clash groups, or null (see foldPlanFor): the rows the engine folded
    // into the carried copy's row, or moved onto an archived copy's path (a DIVERGENT group). DATA too.
    sessionsFolds = null,
    // The run's pinned-directory adoption (`files.pinnedDirAdopt.paths`), or null: the paths the file
    // step carried under `<target>/data/`, so a `/data/<rel>` cell is expected at the adopted location
    // only for a file really there. DATA, never the file plan.
    pinnedPaths = null,
    // The run's unique-key set-aside drops (key-collision.js `dropsFor`), or null: the source rows the
    // plan set aside so they would not land on a key the target already holds. DATA, never the plan --
    // what an address means is re-derived below.
    setAsideDrops = null,
    // The run's archive moves (`files.archivePaths`), or null: the `{ rel, dstRel }` descriptors of the
    // entries the file step carried under `<target>/legacy-archive/`, so a cell under an archived
    // directory is expected at that destination, the same decision the engine's map made. DATA too.
    archivePaths = null,
    // Null -> whole-DB verify; else a Map<sourceTable|CURRENT, entry>; un-named: skipped.
    keys = null,
  } = options;
  const tools = makeBrandTools({ legacy: brand.legacy, current: brand.current, fromHome, toHome, pathAliases, pinnedPaths, archivePaths });
  const tables = manifestTables(classes, dbFile, tools);
  const ignoreMatchers = makeIgnoreMatchers(classes);
  const runtimeMatchers = makeRuntimeMatchers(classes);
  const residue = residueDeclarations(classes, tools.mapName(dbFile));
  // The kv-row JSON declarations (`kvValueJson`) for this database, keyed by CURRENT table name (the
  // migrated side's own spelling -- verifyDbStaged works on mapped names).
  const kvValues = kvValueDeclarations(classes, tools.mapName(dbFile));
  const isRuntime = (name) => isIgnored(name, runtimeMatchers);
  const isResidue = (name) => residue.tables.has(name);
  const brandLower = currentBrandLower(brand);

  // The sealed provider-credential opener (verify-sealed.js), keyed off the ORIGINAL paths, never the
  // staged copy's (the key sits beside the real brain; `verifyDb` staged only the database). Null unless
  // both key files are there and parse, so the apply's pre-repair verify -- with no target key yet --
  // keeps the byte comparison, and only the rehearsal compares a resealed row by plaintext digest.
  const sealedOpener = makeSealedOpener({ srcBrainPath: srcPath, dstBrainPath: dstPath, brand });

  // Both sides open through the same opener, so a source (or a target) that is not a
  // readable database is the exit-1 refusal naming the path rather than a stack out of node:sqlite.
  // The SOURCE side is the STAGED copy (`staged.src`, from verifyDb), so nothing under
  // `--from` is opened -- the refusal still names `srcPath`, the real source file.
  const src = openReadOnly(staged.src, { file: srcPath });
  const dst = openReadOnly(dstPath, { file: dstPath });
  try {
    const srcInfo = new Map(tableList(src).map((t) => [t.name, t]));
    const dstInfo = new Map(tableList(dst).map((t) => [t.name, t]));
    const srcTables = listTables(src);
    const ignored = new Set();
    // Runtime and residue objects are carried by VACUUM INTO, never compared.
    const runtime = new Set();
    const residueSeen = new Set();
    const carried = (name) => isRuntime(name) || isResidue(name);
    const noteCarried = (name) => (isRuntime(name) ? runtime.add(name) : residueSeen.add(name));
    const dstByMapped = new Map();
    for (const t of listTables(dst)) {
      if (isIgnored(t, ignoreMatchers)) {
        ignored.add(t);
        continue;
      }
      if (carried(t)) { noteCarried(t); continue; }
      // The migrated side already carries CURRENT names, so its lookup needs no mapping.
      if (isDerived(tables[t])) continue;
      dstByMapped.set(t, tables[t]);
    }
    const srcByMapped = new Map();
    for (const t of srcTables) {
      // The manifest is keyed by CURRENT names: look the source name up as mapName(source).
      const mapped = tools.mapName(t);
      if (isIgnored(mapped, ignoreMatchers)) {
        ignored.add(mapped);
        continue;
      }
      if (carried(mapped)) { noteCarried(mapped); continue; }
      const spec = tables[mapped];
      if (spec === undefined) throw new Error(`unclassified table ${t} in ${dbFile}`);
      if (isDerived(spec)) continue;
      srcByMapped.set(mapped, t);
    }
    for (const t of dstByMapped.keys()) {
      if (!srcByMapped.has(t)) srcByMapped.set(t, null);
    }

    const out = {};
    const mismatches = [];
    // The rows a regenerable table's rule subtracted, per migrated table (counts only, never a value),
    // and the rows the kv-key collision resolution subtracted (counts and key names only).
    const regenerated = [];
    const kvCollisions = [];
    const keySetAside = [];
    const pointerCleared = [];
    for (const [mappedName, srcTable] of srcByMapped) {
      // A keys run compares only the tables the delta named (source or CURRENT name).
      if (keys && !(keys.has(mappedName) || (srcTable !== null && keys.has(srcTable)))) { out[mappedName] = { skipped: 'unchanged' }; continue; }
      if (srcTable === null) {
        // A table the source lacks: every migrated row is extra.
        const cols = tableColumns(dst, mappedName);
        const pkCols = primaryKeyColumns(dst, mappedName);
        const wr = (dstInfo.get(mappedName) || {}).wr === true;
        const side = scanTable({ db: dst, table: mappedName, columns: cols, pkCols, wr, project: (row) => cols.map((c) => row[c]), collect: () => true });
        out[mappedName] = { expectedRows: 0, actualRows: side.count, bucketsCompared: side.count ? side.buckets.filter((b) => b.count > 0).length : 0, bucketsMismatched: 0 };
        for (const key of [...side.rows.keys()].sort()) {
          mismatches.push({ table: mappedName, pk: formatPk(side.rows.get(key).pk, false), column: null, kind: 'extra_row' });
        }
        continue;
      }
      const spec = tables[mappedName] || {};
      const result = compareTable({
        src,
        dst,
        srcTable,
        dstTable: mappedName,
        tableSpec: spec,
        tools,
        fullDiffRowLimit,
        srcWr: (srcInfo.get(srcTable) || {}).wr === true,
        dstWr: (dstInfo.get(mappedName) || {}).wr === true,
        brandLower,
        residueColumns: residue.columns,
        identityCarry,
        kvResolutions,
        kvValueSpec: kvValues[mappedName] || null,
        sessionsFolds,
        setAsideDrops,
        sealedOpener,
        keySet: keys,
      });
      out[mappedName] = {
        expectedRows: result.expectedRows,
        actualRows: result.actualRows,
        bucketsCompared: result.bucketsCompared,
        bucketsMismatched: result.bucketsMismatched,
        regenerated: result.regenerated,
      };
      if (result.regenerated) regenerated.push({ table: mappedName, ...result.regenerated });
      if (result.kvCollisions) kvCollisions.push({ table: mappedName, ...result.kvCollisions });
      if (result.keySetAside) keySetAside.push({ table: mappedName, ...result.keySetAside });
      if (result.pointerCleared) pointerCleared.push({ table: mappedName, ...result.pointerCleared });
      for (const mismatch of result.mismatches) mismatches.push(mismatch);
    }

    // The set-aside archive holds EXACTLY the rows the plan said it would -- the check lives in
    // verify-split.js (this file sits at its own size cap); what a drop MEANS is re-derived there from
    // the run's data, never from key-collision.js.
    for (const mismatch of setAsideArchiveMismatches({ drops: setAsideDrops })) {
      mismatches.push(mismatch);
    }
    const schema = refSchemaPath ? compareSchema(staged.ref, dstPath, refSchemaPath) : { checked: false, ok: true, diff: [] };
    // The brand-token DDL the engine is allowed to rewrite, and nothing else (see checkDdlLiterals).
    const ddl = checkDdlLiterals({ src, dst, tools, brand });
    return {
      ok: mismatches.length === 0 && schema.ok && ddl.ok,
      dbFile,
      tables: out,
      ignored: [...ignored].sort(),
      // Runtime / residue objects, carried untouched and never compared.
      runtime: [...runtime].sort(),
      residue: [...residueSeen].sort(),
      mismatches,
      regenerated,
      kvCollisions,
      keySetAside,
      pointerCleared,
      ddl,
      schema,
    };
  } finally {
    src.close();
    dst.close();
  }
}

// Run verifyDb for every DB file present in fromDataDir that the manifest names (looked up as
// mapName(file), since manifests are keyed by CURRENT names).
function verifyDataDir(options) {
  const { fromDataDir, toDataDir, classes, brand = { legacy: LEGACY, current: CURRENT } } = options;
  const tools = makeBrandTools({ legacy: brand.legacy, current: brand.current, fromHome: options.fromHome, toHome: options.toHome, pathAliases: options.pathAliases, pinnedPaths: options.pinnedPaths || null, archivePaths: options.archivePaths || null });
  const manifest = classes && classes.dbs ? classes.dbs : {};
  const dbs = [];
  for (const name of fs.readdirSync(fromDataDir).sort()) {
    // The manifest (and the migrated directory) are keyed by CURRENT names.
    const mapped = tools.mapName(name);
    if (!Object.prototype.hasOwnProperty.call(manifest, mapped)) continue;
    if (!fs.statSync(path.join(fromDataDir, name)).isFile()) continue;
    dbs.push(
      verifyDb({
        ...options,
        srcPath: path.join(fromDataDir, name),
        dstPath: path.join(toDataDir, mapped),
        // the CURRENT name: verifyDb maps it again, which is a no-op, and the report names the
        // migrated artifact; a caller may equally pass the source name.
        dbFile: mapped,
        classes,
      })
    );
  }
  return { ok: dbs.every((d) => d.ok), dbs };
}

// `makeDdlLiteralRule` is exported for the migrator's engine side ONLY (maps.js `makeDdlLiteralMap`
// requires it): this module still loads no migrator module itself, and the rule it exports spells no
// brand token, so it needs no oss keep block. `isSoleUniqueKey` rides the same edge, and for the same
// reason: it is the ONE predicate the engine folds by and this module expects a folded row by,
// so they can never drift apart.
module.exports = { verifyDb, verifyDataDir, makeDdlLiteralRule, isSoleUniqueKey };
