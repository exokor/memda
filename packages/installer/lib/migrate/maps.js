'use strict';

// The migrator's value maps: how
// one legacy name, tag, path or identity becomes the name this build's code uses. All the data comes
// from ../brand.js (LEGACY is held out of the export's rename, CURRENT is renamed by it), so in tools
// every map is the identity and in the memda export it is memda -> memda.
//
// The engine (engine.js) and the file step (files.js) use these maps. The verifier (verify.js) must
// NOT require this module: it re-implements the same rules from the same brand.js data, so a bug
// here is not reproduced there. ONE rule travels the other way -- the brand-token DDL
// literal rule (`makeDdlLiteralRule`, required below from verify.js): it is the one place the engine
// and the verifier share code, because the literal a schema may have rewritten and the literal the
// verifier demands must be the same decision, not two re-implementations of it.
//
// createMaps({ legacy, current, fromHome, toHome, pathAliases }) is the one factory: the module-level
// maps are createMaps() with the brand.js pair (the identity in tools) and the tests inject the
// export's CURRENT to prove the memda -> memda map without an export run. `pathAliases` is the
// rehearsal's `--path-alias <old>=<new>` list: exact directory prefixes rewritten before
// the brand home map, so a copied home's cells reach the brand map through the copy's own paths.

const path = require('node:path');

const { CURRENT, LEGACY, renameSpelling } = require('../brand');
// The legacy default relay origins and the legacy KEEP sources live in ONE module, ../legacy-names.js
// (dependency-free; it loads no other migrator module).
const { RELAY_ORIGINS, KEEP_SPAN_SOURCES } = require('../legacy-names');
// The ONE brand-token DDL literal rule, shared with the verifier (verify.js `checkDdlLiterals`): a
// quoted SQL literal is rewritten exactly when the value map rewrites it, so the engine's plan, the
// engine's write and the verifier can never disagree about which literals a migration may touch. It
// lives in verify.js -- which loads no migrator module -- and this side passes its own
// mapValue, so only the mapping DATA is independent.
const { makeDdlLiteralRule } = require('./verify');
// The ONE-SESSIONS-DIRECTORY path pairs (`<source home>/live-data/sessions` -> `<target
// home>/sessions`, and the `data/sessions` sibling), built by the module that owns that move
// (sessions-consolidate.js). It requires only node: builtins and ../brand.js.
const { sessionsPathPairs } = require('./sessions-consolidate');
const { pinnedDirPathSpec } = require('./pinned-dir-adopt');

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// The counter shape the `mcp-tokens` class reports: every column examined gets one of these, with
// explicit zeros, so a reader can tell "nothing left" from "nothing looked at".
function emptyMcpTokenCounts() {
  return { rewritten: { qualified: 0, bare: 0 }, unrewritten: { partial: 0, 'url-or-path': 0, 'bare-server-name': 0 } };
}

// Strings the export's rename leaves alone (the export transform's KEEP, mirrored here
// because the installer publishes alone and cannot require bin/): a value holding one keeps it.
// They spell the LEGACY brand, so the export must not rename them.
// export: keep-begin
// The CARRIED SESSION-ID shape, held for the same reason as the spans below (packages/shared/session-id.js:
// "The migrator therefore NEVER rewrites a session id, its transcript file name or a kv key built
// from it"): the id is an identity referenced OUTSIDE the databases (pool/hub sync keys, session
// resource links, worker-report paths) and the transcript file name is the id, so a data move must
// carry the spelling the id was minted with. The shape is brand.js's own `LEGACY.identityPrefix`
// (never a literal) plus a UUID, or plus an agent kind and a UUID -- the `<prefix><agent-kind>-<uuid>`
// form a coding harness mints. The two agent kinds are the coding-agent enum this tree already
// carries for exactly these ids (packages/ctm/lib/restore-interruption-detector.js:467
// `['claude', 'codex'].includes(provider)`, lib/coding-cli-skill-installer.js:85 MANAGED_AGENTS);
// no in-tree code MINTS such an id today (the census found one already stored), so the list is the
// closed set of harness names rather than a literal borrowed from a minter.
//
// "IS, OR CONTAINS": the id is held wherever it occurs as a TOKEN. The left boundary is "not preceded
// by `[A-Za-z0-9]`", so a name that merely CONTAINS an id after a separator
// (`session-image-<prefix><uuid>.png`) is held as well -- a name holding an id belongs to the session
// the id names, and THIS machine cannot know that the machine the value came from has not already
// migrated it. What is still NOT an id, and still moves with the rename:
//
//   * a name that is only SIMILAR: the shape is anchored on the ID (`<prefix><uuid>`, or
//     `<prefix><agent-kind>-<uuid>`), never on "starts with the brand", so `.<brand>`,
//     `<brand>-history`, `<brand>-brain.db`, `<brand>-jsonl-v1` and `<brand>-<agent-kind>-<name>.json`
//     (no UUID tail) keep the rename -- a brand NAME that carries no UUID is not an id;
//   * the instance-id form `<brand>-<host>-<suffix>` and the repo/held forms `<brand>-oss*`,
//     `<brand>-private`, `<brand>-daemon` keep the rename they had (the same token boundary
//     makeIdentityMap uses);
//   * the RIGHT boundary is unchanged (`(?![A-Za-z0-9_-])`), so only a token whose id shape ends
//     exactly at the UUID is held: `<prefix><uuid>suffix` and a non-uuid tail still move;
//   * a name segment, a basename and a whole value are the same rule: mapValue is mapName, so every
//     path segment files.js writes honour it, and so does the `tag` value map.
//
// The UUID is matched case-insensitively, as the product's own transcript-name readers do
// (packages/ctm/session-integrity.js:88-93).
const SESSION_ID_AGENT_KINDS = Object.freeze(['claude', 'codex']);
const SESSION_ID_UUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
function sessionIdRe(identityPrefix) {
  // With no legacy prefix (a public tree: no brand data file) there is no carried session-id shape to
  // hold, so the span matches nothing rather than interpolating a null into the source.
  if (!identityPrefix) return new RegExp('(?!)', 'g');
  // The agent-kind alternative is its OWN group, so the separator stays outside it: `(?:claude|codex)-`
  // and never `(?:claude|codex-)`.
  const kinds = SESSION_ID_AGENT_KINDS.map(escapeRegExp).join('|');
  const tail = `(?:(?:${kinds})-)?${SESSION_ID_UUID}`;
  return new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(identityPrefix)}${tail}(?![A-Za-z0-9_-])`, 'g');
}

// The literal spans come from the one legacy module as DATA (../legacy-names.js `KEEP_SPAN_SOURCES`),
// each already brand-free and in the held order; the session-id shape is built here from the prefix
// brand.js publishes. So this module spells no legacy value, and the release residue scan reads the
// same list from the module instead of parsing this block as text.
const KEEP = [
  ...KEEP_SPAN_SOURCES.map(({ source, flags }) => new RegExp(source, flags)),
  sessionIdRe(LEGACY.identityPrefix),
];

// The legacy DEFAULT relay origins the tools build has persisted in
// `ctm_remote_instances.relay_url` / `.mobile_url` (packages/ctm/lib/remote-relay-store.js): the
// rev-1 hosted pair (a relay host and its separate mobile host) and the current self-hosted tenant
// origin (which is also what a migrated install's `mobile_url` holds today -- the mobile surface is
// `/m/` on the tenant origin). Their TEXT is the legacy brand's, so they live in the one legacy
// module (../legacy-names.js) and are only re-exported here.
//
// DECIDED: the relay is plugin configuration, not core. The oss core ships NO default relay and
// the relay plugin, where installed, seeds its own default on boot, so the migrator maps exactly
// these values to '' (no relay configured) via the `legacy-default` column class below. Any other
// (custom) URL is copied verbatim.
//
// These values must stay spelled the legacy way in the export: a renamed origin would match nothing,
// and the legacy default would survive into a migrated home. Held out of the export's rename by this
// block (this file is on the export's keep-block list); the values themselves are built in the one
// legacy module (../legacy-names.js) and only re-exported here.
const LEGACY_DEFAULT_RELAY_ORIGINS = RELAY_ORIGINS;
// export: keep-end

// The value maps for one brand pair. mapValue renames a value exactly as the export renames source
// text: every LEGACY spelling becomes the CURRENT spelling at the same position, except inside a
// KEEP match.
function makeBrandMaps(legacy, current) {
  const toCurrent = new Map(legacy.spellings.map((s, i) => [s, current.spellings[i]]));
  // With no legacy spellings (a public tree: no brand data file) there is nothing to rename, so the
  // spelling alternation is omitted — an empty alternation would compile to `/(?:)/g` and rewrite every
  // position of the text with `undefined`. The KEEP spans still run (they are `(?!)` when empty).
  const spellingRe = legacy.spellings.length
    ? new RegExp(legacy.spellings.map(escapeRegExp).join('|'), 'g')
    : null;

  function mapValue(text) {
    if (typeof text !== 'string' || !text) return text;
    const held = [];
    let t = text;
    for (const re of KEEP) {
      t = t.replace(re, (m) => {
        held.push(m);
        return `\x01${held.length - 1}\x02`;
      });
    }
    if (spellingRe) t = t.replace(spellingRe, (m) => toCurrent.get(m));
    return t.replace(/\x01(\d+)\x02/g, (_, i) => held[Number(i)]);
  }

  // True when the text still spells a LEGACY brand outside a KEEP match (the census and the
  // closed-world refusal use it). In tools, where LEGACY equals CURRENT, it still reports the brand:
  // the census counts brand cells even when the map is the identity.
  function hasLegacyBrand(text) {
    if (!spellingRe || typeof text !== 'string' || !text) return false;
    let t = text;
    for (const re of KEEP) t = t.replace(re, '');
    spellingRe.lastIndex = 0;
    const hit = spellingRe.test(t);
    spellingRe.lastIndex = 0;
    return hit;
  }

  return { mapValue, hasLegacyBrand };
}

// <fromHome>/<legacy home dir> -> <toHome>/<current home dir>, and the same for the `~/` form. The
// home dir must end the path segment, so `~/.memda-oss` or `~/.memda2` never match `~/.memda`.
function pathRe(prefix) {
  return new RegExp(`${escapeRegExp(prefix)}(?=/|$|[^A-Za-z0-9._-])`, 'g');
}

const trimTrailingSlashes = (p) => String(p).replace(/\/+$/, '');

// A `--path-alias <old>=<new>` pair. `from` is an exact directory prefix: it matches at a path
// boundary (followed by `/`, the end of the text, or a non-path character), exactly as pathRe below
// does. A rehearsal runs on a copy of a real home whose cells still hold absolute paths under the
// ORIGINAL home, so an alias `<original home>/.memda=<copy>/.memda` feeds the brand home map its own
// input and the chain ends at `<new home>/<current home dir>`.
//
// Validation is shared by the CLI (packages/installer/lib/args.js, exit 2) and the run (index.js, exit 2), so
// it reports a reason instead of throwing: the caller turns it into its own refusal. A pair is
// malformed when it has no `=`, an empty side, or a side that is not an absolute directory.
function parsePathAlias(text) {
  const value = String(text);
  const eq = value.indexOf('=');
  if (eq < 0) return { ok: false, reason: `--path-alias needs <old>=<new>, got: ${value}` };
  const from = trimTrailingSlashes(value.slice(0, eq));
  const to = trimTrailingSlashes(value.slice(eq + 1));
  if (!from || !to) return { ok: false, reason: `--path-alias needs a non-empty absolute side on both sides of "=", got: ${value}` };
  if (!path.isAbsolute(from) || !path.isAbsolute(to)) return { ok: false, reason: `--path-alias sides must be absolute paths, got: ${value}` };
  return { ok: true, alias: { from, to } };
}

// The parsed alias list for a run: an array of `{ from, to }`, or of the `old=new` strings the CLI
// collects (a caller may hand either). Reports the first malformed entry rather than a partial list.
function normalizePathAliases(list) {
  if (list === undefined || list === null) return { ok: true, aliases: [] };
  if (!Array.isArray(list)) return { ok: false, reason: `--path-alias must be a list of <old>=<new> pairs, got: ${typeof list}` };
  const aliases = [];
  for (const item of list) {
    const parsed = typeof item === 'string'
      ? parsePathAlias(item)
      : (!item || typeof item !== 'object'
        ? { ok: false, reason: `--path-alias must be <old>=<new>, got: ${typeof item}` }
        : parsePathAlias(`${item.from}=${item.to}`));
    if (!parsed.ok) return parsed;
    aliases.push(parsed.alias);
  }
  return { ok: true, aliases };
}

// The alias regex/replacement pairs, longest `from` first so a longer directory is never lost to one
// of its own parents. The replacement is a function, so a `$` in a path is copied literally.
function aliasPairs(pathAliases) {
  return [...(pathAliases || [])]
    .sort((a, b) => b.from.length - a.from.length)
    .map((alias) => [pathRe(alias.from), alias.to]);
}

function applyPairs(text, pairs) {
  let t = text;
  for (const [re, to] of pairs) t = t.replace(re, () => to);
  return t;
}

// ONE matcher for a whole GROUP of path prefixes that share a root (the pinned-dir and archive moves).
// The shape this replaces was one `pathRe(<root>/<rel>)` PER ENTRY, applied sequentially
// longest-source-first: on a real split-layout home `paths.files` and the archive descriptors hold
// thousands of entries, so every path-class cell compiled AND ran thousands of DISTINCT RegExps. V8
// tiers each distinct pattern to native code, and compiling one per entry can exhaust V8's code space
// (`RegExpCompiler::Assemble` / `AllocateUninitializedInstructionStream`) -- the failing allocation is
// regex native code, never a big string. This matcher compiles NO RegExp and
// is O(1) in the entry count: `bases` are the group's root prefixes (`<fromHome>/<legacy home dir>/...`
// and the `~` spelling), each with the DESTINATION root it maps to, and `entries` are `{ rel, dest }`
// pairs whose replacement is `<base.dest>/<entry.dest>` -- the exact string the old pair produced.
//
// The output is byte-identical to the sequential `applyPairs` the per-entry list produced: scan the
// text left to right; at the earliest occurrence of a root take the LONGEST `rel` that matches there
// under the SAME boundary `pathRe` required (the next character is `/`, the end of the text, or a
// character outside `[A-Za-z0-9._-]`); substitute `<base.dest>/<entry.dest>` literally (a `$` in a
// path is copied, never read as a replacement pattern). A position no entry matches is left as it was.
function makePrefixGroupMap({ bases = [], entries = [] } = {}) {
  const roots = bases.filter((base) => base && typeof base.root === 'string' && base.root);
  const byLength = new Map();
  for (const entry of entries) {
    if (!entry || typeof entry.rel !== 'string' || !entry.rel || typeof entry.dest !== 'string') continue;
    const length = entry.rel.length;
    let table = byLength.get(length);
    if (!table) { table = new Map(); byLength.set(length, table); }
    // The FIRST entry of a given source wins, exactly as the first pair of the old stable sort did.
    if (!table.has(entry.rel)) table.set(entry.rel, entry.dest);
  }
  const lengths = [...byLength.keys()].sort((a, b) => b - a);
  if (!roots.length || !lengths.length) return null;
  const isBoundary = (ch) => ch === undefined || ch === '/' || !/[A-Za-z0-9._-]/.test(ch);
  return function mapPrefixGroup(text) {
    if (typeof text !== 'string' || !text) return text;
    const nextAt = roots.map(({ root }) => text.indexOf(root, 0));
    let out = '';
    let i = 0;
    for (;;) {
      let at = -1;
      let rootIndex = -1;
      for (let k = 0; k < roots.length; k += 1) {
        const p = nextAt[k];
        if (p !== -1 && (at === -1 || p < at)) { at = p; rootIndex = k; }
      }
      if (at === -1) return out + text.slice(i);
      const { root, dest } = roots[rootIndex];
      const relStart = at + root.length + 1;
      let chosen = null;
      if (text[at + root.length] === '/') {
        for (const length of lengths) {
          const rel = text.slice(relStart, relStart + length);
          if (rel.length === length && byLength.get(length).has(rel) && isBoundary(text[relStart + length])) {
            chosen = { length, dest: byLength.get(length).get(rel) };
            break;
          }
        }
      }
      if (chosen) {
        out += text.slice(i, at) + dest + '/' + chosen.dest;
        i = relStart + chosen.length;
      } else {
        out += text.slice(i, at + 1);
        i = at + 1;
      }
      // Re-seek only the roots whose cached occurrence fell behind the cursor; a skipped position simply
      // advances one character, so an overlapping occurrence of another spelling is never missed.
      for (let k = 0; k < roots.length; k += 1) {
        if (nextAt[k] < i) nextAt[k] = text.indexOf(roots[k].root, i);
      }
    }
  };
}

// The path maps of one run, built once so the alias stage can be counted: `mapPath` (aliases, then
// the ONE SESSIONS DIRECTORY pairs, then the brand home pairs) is the map every path-class cell and
// path leaf goes through, `mapBrandPath` is the same chain without the aliases (a caller that needs a
// ROOT -- files.js derives the target root -- must not let a user alias rewrite it), and
// `aliasRewrites` counts the strings the alias stage changed, which index.js turns into the
// per-database alias rewrite counts of the --json result.
function buildPathMaps({ fromHome, toHome, legacy = LEGACY, current = CURRENT, pathAliases, mapName = null } = {}) {
  if (!fromHome || !toHome) throw new Error('makePathMap: fromHome and toHome are required');
  const aliases = aliasPairs(pathAliases);
  // The sessions consolidation runs BEFORE the brand home pairs: a cell under
  // `<source home>/<legacy home dir>/live-data/sessions/` (or `data/sessions/`) names a file the file
  // step MOVED to `<target home>/<current home dir>/sessions/`, so the whole prefix -- home dir
  // included -- is rewritten by that pair and the brand pair then has nothing left to match. A value
  // under `<source home>/<legacy home dir>/sessions/` is not one of its prefixes and keeps today's
  // mapping.
  const sessionsPairs = sessionsPathPairs({ fromHome, toHome, legacy, current });
  // The PINNED-DIRECTORY move (pinned-dir-adopt.js). A cell naming a file the file step
  // CARRIED to `<target home>/<current home dir>/data/<rel>` is rewritten by its own pair -- and ONLY
  // such a file: the pairs are INSTALLED from the plan (`setPinnedPaths`), because an unconditional
  // `<...>/live-data` -> `<...>/data` rewrite is wrong for everything the adoption does not move (a
  // flat home's stray `live-data/`, the manifest-archived `live-data/backups`, a liveness name, the
  // shorter copy of a prefix pair: those keep the brand home rewrite).
  //
  // The pinned group comes AFTER the sessions pairs (so `live-data/sessions` -- the more specific move --
  // wins) and BEFORE the brand home pairs, exactly like them, and it is longest-first among its entries.
  // It is ONE matcher (makePrefixGroupMap), never one RegExp per adopted family/file.
  let pinnedGroup = null;
  // The ARCHIVE move (files.js `archiveDst` / ARCHIVE_DIR_NAME). A cell naming a file the file
  // step carried to `<target home>/<current home dir>/legacy-archive/<its source-relative path>` is
  // rewritten by its own pair -- and ONLY such a file: the pairs are INSTALLED from the plan
  // (`setArchivePaths`), exactly like the pinned ones, because the archive class is decided entry by
  // entry (files.js `actionKind`) and a cell under a directory that is NOT archived keeps the brand home
  // rewrite.
  //
  // The archive group comes AFTER the sessions and pinned groups (those name the files the target's own
  // readers open, and an archive member is never one of them) and BEFORE the brand home pairs -- without
  // it the brand pair would rewrite such a cell to the source-shaped target path, which is a place the
  // archive class deliberately does not write. Longest-first within the group, so a nested archive entry
  // never loses to the top-level entry that holds it. One matcher, never one RegExp per descriptor.
  let archiveGroup = null;
  const brandPairs = [
    [pathRe(`${trimTrailingSlashes(fromHome)}/${legacy.homeDirName}`), `${trimTrailingSlashes(toHome)}/${current.homeDirName}`],
    [pathRe(`~/${legacy.homeDirName}`), `~/${current.homeDirName}`],
  ];
  const state = { rewrites: 0 };
  const brandDirs = brandDirStage({ toHome, legacy, current, mapName });
  let archiveDests = [];
  return {
    state,
    // The run's own plan result (`files.pinnedDirAdopt.paths`), installed once the file step has run.
    // A caller that never installs one (the integrations map, a unit test) keeps the default
    // behaviour: no pinned pair at all.
    setPinnedPaths(paths) {
      pinnedGroup = makePrefixGroupMap(pinnedDirPathSpec({ fromHome, toHome, legacy, current, paths, mapName }));
    },
    // The run's own archive plan (`files.archivePaths`, built by index.js from the plan's `archive`
    // entries), installed once the file step has run -- `{ rel, dstRel }` pairs, source- and
    // destination-relative and already brand-mapped by the plan, so nothing is re-derived here. A caller
    // that never installs one keeps the default behaviour: the brand home pair alone.
    setArchivePaths(paths) {
      archiveDests = (Array.isArray(paths) ? paths : []).filter((item) => item && item.archive && typeof item.dstRel === 'string' && item.dstRel).map((item) => item.dstRel);
      archiveGroup = makePrefixGroupMap(archivePathSpec({ fromHome, toHome, legacy, current, paths }));
    },
    mapBrandPath(text) {
      if (typeof text !== 'string' || !text) return text;
      const mapped = applyPathStages(text, sessionsPairs, pinnedGroup, archiveGroup, brandPairs);
      return brandDirs ? brandDirs(mapped, archiveDests) : mapped;
    },
    mapPath(text) {
      if (typeof text !== 'string' || !text) return text;
      const aliased = applyPairs(text, aliases);
      if (aliased !== text) state.rewrites += 1;
      const mapped = applyPathStages(aliased, sessionsPairs, pinnedGroup, archiveGroup, brandPairs);
      return brandDirs ? brandDirs(mapped, archiveDests) : mapped;
    },
  };
}

// The BRAND-DIRECTORY stage (after the brand home pairs). The file step renames a brand-named DIRECTORY
// inside a copied tree (files/parts/02-is-inside.js `childName`, BRAND_DIR_NAMES: the legacy slug and
// `__<slug>__`) -- e.g. the transcript archive's per-provider dir `transcript-archive/<slug>/` -- while
// the home pairs move only the home prefix, so a cell naming a file under such a directory kept the
// legacy segment and named a file the target does not hold. This stage renames every NON-FINAL segment
// equal to a brand directory name, in a value under the target home (absolute or `~`), exactly as the
// file step does; a value under an ARCHIVE entry's own destination keeps its names (the archive class
// never renames: `childName` returns the name for an archive action), read off the plan's descriptors.
// verify-pairs.js keeps its own copy of this rule (it shares no code with this module).
function brandDirStage({ toHome, legacy = LEGACY, current = CURRENT, mapName = null } = {}) {
  if (!toHome || typeof mapName !== 'function') return null;
  const renames = new Map();
  for (const name of [legacy.stateDirId, `__${legacy.stateDirId}__`]) {
    const mapped = mapName(name);
    if (typeof mapped === 'string' && mapped && mapped !== name) renames.set(name, mapped);
  }
  if (!renames.size) return null;
  const roots = [`${trimTrailingSlashes(toHome)}/${current.homeDirName}/`, `~/${current.homeDirName}/`];
  return function mapBrandDirs(text, archiveDests = []) {
    const root = roots.find((candidate) => text.startsWith(candidate));
    if (!root) return text;
    const rest = text.slice(root.length);
    if (archiveDests.some((dest) => rest === dest || rest.startsWith(`${dest}/`))) return text;
    const segments = rest.split('/');
    let changed = false;
    for (let i = 0; i < segments.length - 1; i += 1) {
      const mapped = renames.get(segments[i]);
      if (mapped) { segments[i] = mapped; changed = true; }
    }
    return changed ? root + segments.join('/') : text;
  };
}

// The path stages of the run's map, in the order the engine applies them: the (tiny, fixed) sessions
// pairs, then the pinned group, then the archive group, then the brand home pairs. Each group matcher is
// `null` until its plan descriptor is installed; a null stage is skipped, exactly as an empty pair list
// was. This is the chain a path-class cell and every path leaf goes through (mapPath / mapBrandPath).
function applyPathStages(text, sessionsPairs, pinnedGroup, archiveGroup, brandPairs) {
  let t = applyPairs(text, sessionsPairs);
  if (pinnedGroup) t = pinnedGroup(t);
  if (archiveGroup) t = archiveGroup(t);
  return applyPairs(t, brandPairs);
}

// The ARCHIVE group descriptor, for the run's path map (maps.js) and the verifier's own copy of it
// (verify-pairs.js, which shares no code with this module): one `{ rel, dest }` per `{ rel, dstRel }`
// descriptor the plan produced (`files.archivePaths`), rewritten under BOTH the absolute and the `~`
// source root. `rel` is the entry's path relative to the source home; `dstRel` is its path relative to
// the target home, taken VERBATIM (the plan wrote it brand-mapped, via files.js `archiveDst`).
//
// The source is matched at a path boundary (so `<...>/agent-bundles-archive` never matches) and the
// group takes the longest entry first, so a shorter entry prefix never swallows a longer sibling.
// `makePrefixGroupMap` turns the descriptor into ONE matcher (never one RegExp per descriptor).
function archivePathSpec({ fromHome, toHome, legacy = LEGACY, current = CURRENT, paths = null } = {}) {
  if (!fromHome || !toHome || !Array.isArray(paths)) return { bases: [], entries: [] };
  const sourceRoot = trimTrailingSlashes(fromHome);
  const targetRoot = trimTrailingSlashes(toHome);
  const entries = [];
  for (const item of paths) {
    const rel = item && typeof item.rel === 'string' ? item.rel : '';
    const dstRel = item && typeof item.dstRel === 'string' ? item.dstRel : '';
    if (!rel || !dstRel) continue;
    entries.push({ rel, dest: dstRel });
  }
  return {
    bases: [
      { root: `${sourceRoot}/${legacy.homeDirName}`, dest: `${targetRoot}/${current.homeDirName}` },
      { root: `~/${legacy.homeDirName}`, dest: `~/${current.homeDirName}` },
    ],
    entries,
  };
}

function makePathMap(options = {}) {
  return buildPathMaps(options).mapPath;
}

// An instance id `<prefix><host>-<suffix>` (packages/agent/lib/brain-host-identity.js): the LEGACY prefix
// at the start of a token becomes the CURRENT prefix, wherever the id sits in the cell (a bare id,
// a vector-clock key, a JSON leaf). Every machine applies the same map.
function makeIdentityMap(legacy = LEGACY, current = CURRENT) {
  // With no legacy prefix (a public tree: no brand data file) nothing can be mapped — the identity.
  // An absent prefix would otherwise interpolate the literal `null` into the alternation.
  if (!legacy.identityPrefix || !current.identityPrefix) return (text) => text;
  const re = new RegExp(`(?<![A-Za-z0-9_.-])${escapeRegExp(legacy.identityPrefix)}(?=[A-Za-z0-9])`, 'g');
  return function mapIdentity(text) {
    if (typeof text !== 'string' || !text) return text;
    return text.replace(re, current.identityPrefix);
  };
}

// The `legacy-default` column class: a cell holding one of a brand's legacy DEFAULT values
// maps to the class replacement ('' here: "nothing configured"); every other (custom, owner-written)
// value is copied verbatim. A trailing slash does not distinguish the two -- one of the origins above
// with and without it is the same default -- while the same host with a path, and any other host, is
// a custom URL and keeps its value. Brand-pair independent: the legacy defaults are a fixed fact of
// the tools build, identical in tools and in the export (the literals above are held out of the
// rename, so the map matches the same values in both trees).
function makeLegacyDefaultMap(legacyValues = LEGACY_DEFAULT_RELAY_ORIGINS, replacement = '') {
  const strip = (value) => String(value).replace(/\/+$/, '');
  const defaults = new Set(legacyValues.map(strip));
  return function mapLegacyDefault(text) {
    if (typeof text !== 'string' || !text) return text;
    return defaults.has(strip(text)) ? replacement : text;
  };
}

// The `legacy-title` column class: a cell holding EXACTLY the generated default title
// (brand.js LEGACY.generatedSessionTitle, written by packages/ctm/lib/session-create/transcript.js:21
// and packages/agent/coding/session-index.js:127) maps to the CURRENT brand's spelling of the same title; every
// other value -- a real, owner-written title -- is copied verbatim. Exact equality is the whole rule: a
// title that merely CONTAINS the default (`Memda session about X`) is owner content and never rewritten.
// Unlike `legacy-default` this map follows the brand pair (the value is a brand-spelled literal in both
// brands), so an export run maps the tools spelling to memda's while tools maps it to itself.
function makeLegacyTitleMap(legacy = LEGACY, current = CURRENT) {
  const from = typeof legacy.generatedSessionTitle === 'string' ? legacy.generatedSessionTitle : null;
  // The replacement is DERIVED from this pair's own spellings, the way brand.js derives
  // CURRENT.generatedSessionTitle and the way the `mcp-tokens` map derives its current names -- so a
  // caller that injects the export pair gets the export's title, never a literal it had to restate.
  const to = from === null ? null : renameSpelling(from, legacy.spellings, current.spellings);
  return function mapLegacyTitle(text) {
    if (typeof text !== 'string' || !text || from === null || to === null) return text;
    return text === from ? to : text;
  };
}

// The `slug-label` column class: a cell holding EXACTLY the brand's synthetic project-entry label
// (`__memda__` in the reader's own spelling, brand.js LEGACY.projectEntryLabel, written by
// packages/ctm/lib/memda-transcript.js:12 and persisted as `sessions.project_entry` /
// `settings.conversation_discovery_cursor`'s `projectEntry`) maps to the CURRENT brand's spelling of
// the same label; every other value -- a real Claude project directory name, `codex`,
// `claude-desktop`, or a path -- is copied verbatim. Exact equality is the whole rule, exactly as
// `legacy-title` above: a value that merely CONTAINS the label is never rewritten.
function makeSlugLabelMap(legacy = LEGACY, current = CURRENT) {
  const from = typeof legacy.projectEntryLabel === 'string' ? legacy.projectEntryLabel : null;
  const to = from === null ? null : renameSpelling(from, legacy.spellings, current.spellings);
  return function mapSlugLabel(text) {
    if (typeof text !== 'string' || !text || from === null || to === null) return text;
    return text === from ? to : text;
  };
}

// The `slug-prefix` column class: a cell whose value STARTS WITH the brand slug and a colon
// (`<slug>:<id>`) keeps everything after that prefix and gets the CURRENT brand's slug. This is the
// conversation-source id the product builds as `${provider}:${sessionId}`
// (packages/ctm/lib/conversation-commit-kernel/parts/01-functions.js:16,
// lib/memda-history-migrator-v2.js:140, lib/memda-history-cutover-v2.js:795), stored in
// conversation_sources.source_id and every table whose FK points at it, and matched by the exported
// identity re-key with its own (current-spelled) literal (lib/migrations/dc-memda-identity-rekey.js:298-299).
// ONLY the leading prefix is touched: a `:` inside the id (`memda:example-session:turn`) is the id's
// own text. Any other value is copied verbatim, so a cell that does not start with `<legacy>:` is
// never fuzzed -- and in tools (LEGACY == CURRENT) the map is the identity.
function makeSlugPrefixMap(legacy = LEGACY, current = CURRENT) {
  const from = typeof legacy.stateDirId === 'string' ? legacy.stateDirId : null;
  const to = from === null ? null : renameSpelling(from, legacy.spellings, current.spellings);
  const prefix = from === null ? null : `${from}:`;
  const replacement = to === null ? null : `${to}:`;
  return function mapSlugPrefix(text) {
    if (typeof text !== 'string' || !text || prefix === null || replacement === null) return text;
    return text.startsWith(prefix) ? replacement + text.slice(prefix.length) : text;
  };
}

// The `kv-key` column class: a kv_store KEY whose brand token is a KEY-NAME token.
//
// `kv_store.key` (packages/agent/brain/schema.js:134) holds names the CODE builds and reads back by literal --
// `memda_provider` / `memda_model` / `memda_model_<provider>` (packages/agent/agent.js:90-92,552,
// packages/agent/brain/models.js:466-467,483, packages/agent/llm/routing-policy/parts/01-functions.js:145,532-533,
// packages/agent/http/chat-api.js:800-808, packages/ctm/lib/memda-default-model.js:36-40),
// `memda_owner_name` (packages/agent/http/setup-api.js:143), `memda_session_head:<sid>` /
// `memda_session_head_frozen:<sid>` (packages/agent/http/chat-api.js:1062,1064,1077,1082),
// `memda_model_registry_id` / `memda_model_registry_<provider>` (packages/agent/lib/api-read-operations.js:400-401,
// packages/agent/brain/migrations.js:2075) and the `_`-joined feature key `memda_conversation_collapse`
// (packages/agent/dispatch/collapse-policy.js:22, read packages/agent/chat.js:2413) -- so a cell copied verbatim keeps
// the LEGACY spelling, and this build's literal (which the export renames WITH the code) matches
// nothing: the migrated install reads back no configured provider/model/owner and re-seeds a default.
//
// ONLY the LEADING key-name token is rewritten: the brand spelling at position 0 when it is followed
// by a key-name separator (`_`, `-` or `:`), exactly where the export renames the literal in code.
// Everything after it is the key's own DATA and is copied byte for byte:
//   * `memda_session_head:<sid>` keeps its `<sid>` -- it is a value the code passes through
//     (chat-api.js builds `'memda_session_head:' + sid`), never a literal the export renames, so
//     rewriting a brand-spelled sid would BREAK the lookup the renamed code still performs;
//   * `coding:boundaries:<sessionId>` (packages/agent/coding/snapshot-service.js:13) and the other
//     `coding_session_*:<key>` families put a carried session key after the colon and carry no brand
//     literal of their own -- a `:`-separated brand spelling there is data, never a key name, so this
//     class deliberately does not fuzz it;
//   * a key that merely CONTAINS the brand (`my_memda_setting`, `coding_session_plan:memda-<uuid>`) is
//     owner data and is never rewritten.
// A KEEP span at the start (the legacy dev session id, `<legacy>-oss-run:...`, the migrator's own
// held app id) is held exactly as mapValue holds it. In tools (LEGACY == CURRENT) the map is the
// identity.
//
// The identity row (`kv_store.key = 'brain_instance_identity'`, identity-carry.js
// BRAIN_IDENTITY_KV_KEY) spells no brand in its KEY, so this class leaves it alone; its VALUE is
// class `semantic` and is re-stamped by identity-carry.js, never here.
function makeKvKeyMap(legacy = LEGACY, current = CURRENT) {
  const spellings = Array.isArray(legacy.spellings) ? legacy.spellings.filter((s) => typeof s === 'string' && s) : [];
  if (!spellings.length) return (text) => text;
  // Longest spelling first, so a longer one is never lost to a shorter one at the same position.
  const ordered = [...spellings].sort((a, b) => b.length - a.length);
  const leadingRe = new RegExp(`^(?:${ordered.map(escapeRegExp).join('|')})(?=[_:-])`);
  // A KEEP match that STARTS at position 0 holds the whole leading token (the same spans mapValue
  // holds): a key the migrator must keep its own spelling of is never fuzzed.
  const startsHeld = (text) => KEEP.some((keep) => {
    keep.lastIndex = 0;
    const match = keep.exec(text);
    keep.lastIndex = 0;
    return match !== null && match.index === 0;
  });
  return function mapKvKey(text) {
    if (typeof text !== 'string' || !text) return text;
    const match = leadingRe.exec(text);
    if (!match || startsHeld(text)) return text;
    return renameSpelling(match[0], legacy.spellings, current.spellings) + text.slice(match[0].length);
  };
}

// The `mcp-tokens` column class: the text is copied VERBATIM except for the EXACT legacy
// MCP tool tokens, which become this build's names (the current-brand MCP server does not serve the
// legacy names, and there is no alias window). Only the tokens the brand pair lists are touched --
// the token list comes from brand.js LEGACY (kept out of the export's rename) and each name's current
// spelling is derived with renameSpelling, so one list serves tools (identity) and the export.
//
//   qualified   mcp__<legacy server>__<legacy tool> -> mcp__<current server>__<current tool>; the
//               server part is matched under the legacy server name AND that name with every character
//               outside [A-Za-z0-9_] replaced by `_` (the form a name-normalizing client writes), is
//               rewritten for any tool keeping the written normalization, and the tool part only when
//               it is listed
//   bare        a listed tool name not adjacent to [A-Za-z0-9_-] on either side
//   never       a bare server name (`memda` alone is the product name in prose); a bare server name
//               in its normalized spelling, outside the qualified form, is neither counted nor rewritten
//
// Reported but NOT rewritten (the token lists which columns still hold legacy text; the counts name
// how, never the surrounding text, which is private user content):
//   partial           a listed tool name adjacent to [A-Za-z0-9_-] (e.g. memda_get_session_v2)
//   url-or-path       a match whose whitespace-delimited run holds `://` or starts with `/` or `~/`
//   bare-server-name  a bare legacy server name that is not in the qualified form
//
// Returns { map, counts }: `map` is the string -> string leaf map the engine writes, `counts` is the
// per-cell report the plan aggregates (both scan the same text). `counts.rewritten` counts rewritten
// OCCURRENCES by form: `qualified` (an mcp__<server>__<tool> token whose server or tool part changed)
// and `bare` (a bare listed tool name); the three `unrewritten` classes count left-alone matches.
function makeMcpTokenMap(legacy = LEGACY, current = CURRENT) {
  const server = legacy.mcpServerName;
  const toolNames = Array.isArray(legacy.mcpToolNames) ? [...legacy.mcpToolNames] : [];
  const NAME_CHAR = /[A-Za-z0-9_-]/;
  const isNameChar = (c) => c !== undefined && NAME_CHAR.test(c);
  const identity = (text) => text;
  if (typeof server !== 'string' || !server || !toolNames.length) {
    return { map: identity, counts: () => emptyMcpTokenCounts() };
  }
  const spell = (name) => renameSpelling(name, legacy.spellings, current.spellings);
  const currentNames = new Map(toolNames.map((name) => [name, spell(name)]));
  const currentServer = spell(server);
  // The qualified form is also written by clients that normalize an MCP server name to [A-Za-z0-9_]
  // (the same name with every character outside that class replaced by `_`, beside the exact
  // spelling), so the server part matches the legacy name under EITHER form. The variant is DERIVED
  // here (never a literal list) and de-duplicated: a name with no character outside [A-Za-z0-9_]
  // yields the same set once.
  const normalizeServer = (name) => name.replace(/[^A-Za-z0-9_]/g, '_');
  const normalizedServer = normalizeServer(server);
  const serverAlts = [...new Set([server, normalizedServer])];
  // Longest first, so a listed name is never lost to a shorter one at the same position.
  const byLength = [...toolNames].sort((a, b) => b.length - a.length);
  const re = new RegExp(
    // the qualified form (group 1: the server part, group 2: the tool part); the tool part may be the
    // `*` of a permission glob (`mcp__<server>__*`), which names the server and every tool on it
    `mcp__(${serverAlts.map(escapeRegExp).join('|')})__([A-Za-z0-9_-]+|\\*)`
    + `|(${byLength.map(escapeRegExp).join('|')})` // a bare tool name (group 3)
    // a permission rule's server (group 4): `MCP(<server>)`, `MCP(<server>/<tool or *>)`,
    // `MCP(<server>:readonly)` -- a structured rule token, never prose, so it follows the rename
    + `|(?<=MCP\\()(${serverAlts.map(escapeRegExp).join('|')})(?=[)/:])`
    + `|(?<![A-Za-z0-9_-])${escapeRegExp(server)}(?![A-Za-z0-9_-])`, // a bare server name (no group)
    'g',
  );
  // A listed tool name with a suffix (`memda_get_session_v2`) is reported, never rewritten: it names
  // a tool this build does not serve and a wrong rewrite would be worse than the untouched token.
  const extendsToolName = (name) => byLength.some((t) => name.length > t.length && name.startsWith(t) && isNameChar(name[t.length]));

  function isUrlOrPathRun(text, start, end) {
    let a = start;
    while (a > 0 && !/\s/.test(text[a - 1])) a -= 1;
    let b = end;
    while (b < text.length && !/\s/.test(text[b])) b += 1;
    const run = text.slice(a, b);
    return run.includes('://') || run.startsWith('/') || run.startsWith('~/');
  }

  function scan(text) {
    const counts = emptyMcpTokenCounts();
    if (typeof text !== 'string' || !text) return { text, counts };
    const out = text.replace(re, (match, serverPart, qualifiedTool, bareTool, ruleServer, offset) => {
      if (ruleServer !== undefined) {
        // Counted with the qualified form: both are exact, structured server references.
        counts.rewritten.qualified += 1;
        return ruleServer === normalizedServer ? normalizeServer(currentServer) : currentServer;
      }
      if (isUrlOrPathRun(text, offset, offset + match.length)) {
        counts.unrewritten['url-or-path'] += 1;
        return match;
      }
      if (serverPart !== undefined) {
        const nextTool = currentNames.get(qualifiedTool);
        // The server part keeps the WRITTEN normalization: the hyphen form becomes the current
        // server name, the normalized form the current name normalized the same way.
        const nextServer = serverPart === normalizedServer ? normalizeServer(currentServer) : currentServer;
        const next = `mcp__${nextServer}__${nextTool === undefined ? qualifiedTool : nextTool}`;
        if (nextTool === undefined && extendsToolName(qualifiedTool)) counts.unrewritten.partial += 1;
        if (next !== match) counts.rewritten.qualified += 1;
        return next;
      }
      if (bareTool !== undefined) {
        if (isNameChar(text[offset - 1]) || isNameChar(text[offset + match.length])) {
          counts.unrewritten.partial += 1;
          return match;
        }
        const next = currentNames.get(bareTool);
        if (next !== bareTool) {
          if (next !== match) counts.rewritten.bare += 1;
          return next;
        }
        return match;
      }
      counts.unrewritten['bare-server-name'] += 1;
      return match;
    });
    return { text: out, counts };
  }

  return { map: (text) => scan(text).text, counts: (text) => scan(text).counts };
}

// The DDL literal map (brand-token DDL): schema SQL names the brand as a quoted LITERAL, not as a
// value in a column -- an enum column's `CHECK (x IN (...))`, a `DEFAULT`, a trigger body, a partial
// index predicate. A column class cannot reach those: the class map rewrites CELLS, and the DDL is
// copied verbatim by VACUUM INTO, so a migrated home would keep the legacy token in its schema and
// the first write of the current token would hit `SQLITE_CONSTRAINT_CHECK`.
//
// The rule is the value rule one level up, and it is the SAME function the verifier runs
// (`makeDdlLiteralRule` in verify.js): a quoted SQL literal is rewritten exactly when mapValue
// rewrites it, and NOTHING else in the SQL is touched -- not an object name, not a comment, not the
// text between two literals. Anything mapValue HOLDS (its KEEP spans, e.g. the legacy dev session
// id `<legacy>-oss-run`) is left as it is, exactly as a held app id, path or URL in a CELL is.
//
// A CONTAINS rule, not an exact-token rule: the product spells the brand inside its own composite
// literals (`'<legacy>-coding'` in the memories partial indexes, the dotted `'<legacy>.chat'` DEFAULT
// on model_usage_ledger, `'<legacy>-jsonl'` in a source list). The exactness this map used to require
// left every one of them in the migrated schema while its `tag` CELLS were converted, so the
// recreated predicate matched nothing the product writes -- and the verifier, which maps the whole
// literal, refused the result.
//
// Brand-pair driven, so it is the identity in tools (LEGACY == CURRENT: mapValue returns the token
// unchanged and `hasLegacyDdlLiteral` reports nothing, making the engine's DDL step a no-op) and the
// export pair's rename in the export, with no brand literal spelled here.
function makeDdlLiteralMap(legacy = LEGACY, current = CURRENT, mapValue = makeBrandMaps(legacy, current).mapValue) {
  return makeDdlLiteralRule(mapValue);
}

// JSON leaves selected by path rules. A rule path is `$` followed by `.key`, `.*` (any key),
// `[*]` (any array element) or `..key` (that key at any depth). Returns the text unchanged
// (byte-identical) when no selected leaf changes; otherwise JSON.stringify of the edited value,
// compact when the source had no newline, else two-space indented.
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

function visit(node, steps, i, fn) {
  if (i === steps.length) return fn(node);
  const step = steps[i];
  if (node === null || typeof node !== 'object') return node;
  if (step.deep) {
    for (const k of Object.keys(node)) {
      if (k === step.deep) node[k] = visit(node[k], steps, i + 1, fn);
      else if (node[k] && typeof node[k] === 'object') node[k] = visit(node[k], steps, i, fn);
    }
    return node;
  }
  if (step.any) {
    for (const k of Object.keys(node)) node[k] = visit(node[k], steps, i + 1, fn);
    return node;
  }
  if (Object.prototype.hasOwnProperty.call(node, step.key)) node[step.key] = visit(node[step.key], steps, i + 1, fn);
  return node;
}

function makeJsonMap(paths, leafMaps) {
  const rules = Object.entries(paths || {}).map(([p, cls]) => {
    const fn = leafMaps[cls];
    if (!fn) throw new Error(`json path ${p}: unknown leaf class ${cls}`);
    return { steps: parsePath(p), fn };
  });
  return function mapJson(text) {
    if (typeof text !== 'string' || !text) return text;
    let value;
    try {
      value = JSON.parse(text);
    } catch (error) {
      if (error instanceof SyntaxError) return text; // HANDLE: not JSON -> nothing to map, copied as is
      throw error;
    }
    let changed = false;
    for (const { steps, fn } of rules) {
      value = visit(value, steps, 0, (leaf) => {
        if (typeof leaf !== 'string') return leaf;
        const next = fn(leaf);
        if (next !== leaf) changed = true;
        return next;
      });
    }
    if (!changed) return text;
    return text.includes('\n') ? JSON.stringify(value, null, 2) : JSON.stringify(value);
  };
}

// JSON-pointer style path of every leaf a rule list selects (the engine's refusal walk reuses it to
// tell a selected leaf from one a `rest: 'refuse'` column must refuse).
function selectedLeafPaths(value, paths) {
  const selected = new Set();
  const ptr = (p, k) => `${p}/${String(k).replace(/~/g, '~0').replace(/\//g, '~1')}`;
  const walk = (node, steps, i, p) => {
    if (i === steps.length) {
      selected.add(p);
      return;
    }
    const step = steps[i];
    if (node === null || typeof node !== 'object') return;
    if (step.deep) {
      for (const k of Object.keys(node)) {
        if (k === step.deep) walk(node[k], steps, i + 1, ptr(p, k));
        else if (node[k] && typeof node[k] === 'object') walk(node[k], steps, i, ptr(p, k));
      }
      return;
    }
    if (step.any) {
      for (const k of Object.keys(node)) walk(node[k], steps, i + 1, ptr(p, k));
      return;
    }
    if (Object.prototype.hasOwnProperty.call(node, step.key)) walk(node[step.key], steps, i + 1, ptr(p, step.key));
  };
  for (const p of Object.keys(paths || {})) walk(value, parsePath(p), 0, '');
  return selected;
}

// Every leaf of a parsed JSON value, as [pointer, value].
function eachLeaf(value, fn) {
  const ptr = (p, k) => `${p}/${String(k).replace(/~/g, '~0').replace(/\//g, '~1')}`;
  const walk = (node, p) => {
    if (node !== null && typeof node === 'object') {
      for (const k of Object.keys(node)) walk(node[k], ptr(p, k));
    } else fn(p, node);
  };
  walk(value, '');
}

// The one factory: every map for a brand pair, a pair of homes (fromHome/toHome are optional;
// mapPath and the json `path` leaf class only exist when both are given) and an optional
// `pathAliases` list (`[{ from, to }]`, the rehearsal's `--path-alias` pairs). mapLegacyDefault is
// the one map that is NOT built from the brand pair: the legacy defaults are a fixed fact of the
// tools build (see makeLegacyDefaultMap), the same in tools and in the export.
function createMaps({ legacy = LEGACY, current = CURRENT, fromHome, toHome, pathAliases } = {}) {
  const { mapValue, hasLegacyBrand } = makeBrandMaps(legacy, current);
  const mapIdentity = makeIdentityMap(legacy, current);
  const pathMaps = fromHome && toHome ? buildPathMaps({ fromHome, toHome, legacy, current, pathAliases, mapName: mapValue }) : null;
  const mapPath = pathMaps ? pathMaps.mapPath : undefined;
  const aliasRewrites = pathMaps ? () => pathMaps.state.rewrites : () => 0;
  const resetAliasRewrites = pathMaps ? () => { pathMaps.state.rewrites = 0; } : () => {};
  const mapLegacyDefault = makeLegacyDefaultMap();
  const mapLegacyTitle = makeLegacyTitleMap(legacy, current);
  const mapSlugPrefix = makeSlugPrefixMap(legacy, current);
  const mapSlugLabel = makeSlugLabelMap(legacy, current);
  const mapKvKey = makeKvKeyMap(legacy, current);
  const mcpTokens = makeMcpTokenMap(legacy, current);
  const ddlLiterals = makeDdlLiteralMap(legacy, current, mapValue);
  const leafMaps = { tag: mapValue, identity: mapIdentity, 'legacy-default': mapLegacyDefault, 'legacy-title': mapLegacyTitle, 'slug-prefix': mapSlugPrefix, 'slug-label': mapSlugLabel, 'kv-key': mapKvKey, 'mcp-tokens': mcpTokens.map };
  if (mapPath) leafMaps.path = mapPath;
  return {
    retiredEnvNames: legacy.retiredEnvNames || {},
    mapName: mapValue,
    mapValue,
    mapPath,
    // The brand home pairs alone: files.js derives the target ROOT through this, so a user alias
    // never rewrites the root the run writes under (and index.js's own target root still agrees).
    mapBrandPath: pathMaps ? pathMaps.mapBrandPath : undefined,
    // The run's ADOPTION FOLLOWS: install the pinned-dir path pairs from the file plan's own result
    // (`files.pinnedDirAdopt.paths`) once the file step has run, so a `/data/<rel>` cell is rewritten
    // only for a file the plan actually carried there.
    setPinnedPaths: pathMaps ? (paths) => pathMaps.setPinnedPaths(paths) : () => {},
    // Same mechanism for the ARCHIVE class -- install the plan's own archive descriptors
    // (`files.archivePaths`) so a cell under an archived directory names the `legacy-archive/`
    // destination the plan really wrote, and only for an entry the plan really archived.
    setArchivePaths: pathMaps ? (paths) => pathMaps.setArchivePaths(paths) : () => {},
    aliasRewrites,
    resetAliasRewrites,
    mapIdentity,
    mapLegacyDefault,
    mapLegacyTitle,
    mapSlugPrefix,
    mapSlugLabel,
    mapKvKey,
    mapMcpTokens: mcpTokens.map,
    mcpTokenCounts: mcpTokens.counts,
    // The brand-token DDL step (module comment above makeDdlLiteralMap): what the engine may rewrite in
    // schema SQL, and nothing else.
    mapDdlLiterals: ddlLiterals.mapDdlLiterals,
    hasLegacyDdlLiteral: ddlLiterals.hasLegacyDdlLiteral,
    hasLegacyBrand,
    leafMaps,
    makeJsonMap: (jsonPaths) => makeJsonMap(jsonPaths, leafMaps),
  };
}

// The maps for one run, by class name (the pre-createMaps entry point, kept as the callers use it).
function makeMaps({ fromHome, toHome, pathAliases } = {}) {
  const m = createMaps({ fromHome, toHome, pathAliases });
  return {
    retiredEnvNames: m.retiredEnvNames,
    mapName: m.mapName,
    mapValue: m.mapValue,
    mapPath: m.mapPath,
    mapBrandPath: m.mapBrandPath,
    setPinnedPaths: m.setPinnedPaths,
    setArchivePaths: m.setArchivePaths,
    aliasRewrites: m.aliasRewrites,
    resetAliasRewrites: m.resetAliasRewrites,
    mapIdentity: m.mapIdentity,
    mapLegacyDefault: m.mapLegacyDefault,
    mapLegacyTitle: m.mapLegacyTitle,
    mapSlugPrefix: m.mapSlugPrefix,
    mapSlugLabel: m.mapSlugLabel,
    mapKvKey: m.mapKvKey,
    mapMcpTokens: m.mapMcpTokens,
    mcpTokenCounts: m.mcpTokenCounts,
    mapDdlLiterals: m.mapDdlLiterals,
    hasLegacyDdlLiteral: m.hasLegacyDdlLiteral,
    leafMaps: m.leafMaps,
    makeJsonMap: m.makeJsonMap,
  };
}

const base = createMaps();

module.exports = {
  mapName: base.mapName,
  mapValue: base.mapValue,
  mapIdentity: base.mapIdentity,
  mapLegacyDefault: base.mapLegacyDefault,
  mapSlugPrefix: base.mapSlugPrefix,
  mapSlugLabel: base.mapSlugLabel,
  mapKvKey: base.mapKvKey,
  mapMcpTokens: base.mapMcpTokens,
  mcpTokenCounts: base.mcpTokenCounts,
  hasLegacyBrand: base.hasLegacyBrand,
  parsePathAlias,
  normalizePathAliases,
  makePathMap,
  makeJsonMap,
  makeLegacyDefaultMap,
  makeLegacyTitleMap,
  makeSlugPrefixMap,
  makeSlugLabelMap,
  makeKvKeyMap,
  makeMcpTokenMap,
  makeDdlLiteralMap,
  emptyMcpTokenCounts,
  makeMaps,
  createMaps,
  selectedLeafPaths,
  eachLeaf,
  parsePath,
  KEEP,
  // The carried-session-id span, exported for the CARRIED-PATH guard (carried-paths.js): that module
  // asks "does this source file NAME carry an id?" of the same rule the maps hold names with, rather
  // than spelling a third copy of it.
  sessionIdRe,
  LEGACY_DEFAULT_RELAY_ORIGINS,
};
