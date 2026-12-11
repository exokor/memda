'use strict';
const S = require('../state');
const parchiveDst = require('../parts/01-archive-dst');
const pisInside = require('../parts/02-is-inside');
const DATA_DIR_NAME = 'data';
const ARCHIVE_DIR_NAME = 'legacy-archive';
const PROJECT_ENTRY_PREFIX = '__';
const PROJECT_ENTRY_SUFFIX = '__';



// The migrator's file step: classify
// every entry an install keeps under its home dir and data dir, then plan and apply the non-DB files.
// `file-classes.json` (this directory) holds the classification, keyed by CURRENT names, so a source
// entry `s` is looked up as `maps.mapName(s)` — in tools that is `s` itself.
//
// The DB files themselves are the engine's job: the class `db` here only routes them, and the engine
// reads the source through SQLite, so the run never needs a DB file's `-wal`/`-shm` sidecar (both are
// classified `skip`).
//
// Hard rules this module obeys: it requires only node: builtins, `../brand.js`, its `./nested-sqlite`
// sibling (the SQLite snapshot and the one opener/refusal pair) and (by injection) the
// caller's `maps`; it never writes under the source root and never outside the target root; it copies
// regular files preserving mode and mtime, recreates symlinks as symlinks with the link text
// path-mapped (EXCEPT the `translate-overlay` class -- home.overlays -- where a layer symlink is READ
// THROUGH and written as a real private file/dir, so the target and the link's destination never share
// a file), and copies
// directories recursively. Every path rewrite goes through the injected
// `maps.mapPath`, which carries the run's `--path-alias` pairs as well as the brand
// home map; the target ROOT is derived through `maps.mapBrandPath`, so an alias cannot move it.
//
// A file that IS a SQLite database is never byte-copied: it is snapshotted with `VACUUM INTO`
// (see snapshotEntry), so a hot nested database arrives as one consistent file with no `-wal`/`-shm`
// beside it, and an unreadable one is the exit-1 named refusal.





{ const __split_t = require('../../../brand'); S.CURRENT = __split_t.CURRENT; S.LEGACY = __split_t.LEGACY; }
// The nested-SQLite snapshot, and the one opener that turns "this is not a
// database" into a named refusal. A sibling in lib/migrate/, requiring only node: builtins.
{ const __split_t = require('../../nested-sqlite'); S.hasSqliteMagic = __split_t.hasSqliteMagic; S.snapshotDatabase = __split_t.snapshotDatabase; S.openReadOnly = __split_t.openReadOnly; S.countBrandCells = __split_t.countBrandCells; S.UnreadableDatabaseError = __split_t.UnreadableDatabaseError; }
{ const __split_t = require('../../env-adoption'); S.FRESH_INSTALL_ONLY_KEYS = __split_t.FRESH_INSTALL_ONLY_KEYS; S.dataDirKeySet = __split_t.dataDirKeySet; S.ownsProcessKeySet = __split_t.ownsProcessKeySet; S.DATA_DIR_REASON = __split_t.DATA_DIR_REASON; S.OWNED_PROCESS_REASON = __split_t.OWNED_PROCESS_REASON; }
// The codex home's HARD rule (codex-home.js): its credential files are never planned, never walked and
// never carried, whatever class their directory has; and CTM's own managed skill copies are excluded
// from the `skills` copy so exactly the owner-authored directories land.
{ const __split_t = require('../../codex-home'); S.codexPlan = __split_t.codexPlan; S.codexHomeDirs = __split_t.codexHomeDirs; S.isCodexSecretPath = __split_t.isCodexSecretPath; }
// ONE SESSIONS DIRECTORY (sessions-consolidate.js): the transcript consolidation -- see its own header.
// It requires only node: builtins and ../brand.js, so this stays a leaf-to-leaf edge.
{ const __split_t = require('../../sessions-consolidate'); S.planSessionsConsolidation = __split_t.planSessionsConsolidation; S.sessionsClashIndex = __split_t.sessionsClashIndex; }
// A PINNED DATA DIR (pinned-dir-adopt.js). A legacy unit that pinned its data dir outside
// `<home>/data` (`MEMDA_DATA_DIR=<home>/live-data`) left its files under `<target>/live-data/`, where
// nothing in the new build looks. `pinnedDataDirPlan` (moved out of this file to make room) plans the
// pinned dir's top-level DATABASES as `db` entries; `planPinnedDirAdoption` carries everything else to
// `<target>/data/<rel>`. The module reads this file's helpers LAZILY, so the edge is load-safe.
{ const __split_t = require('../../pinned-dir-adopt'); S.pinnedDataDirPlan = __split_t.pinnedDataDirPlan; S.planPinnedDirAdoption = __split_t.planPinnedDirAdoption; S.databaseSidecars = __split_t.databaseSidecars; S.excludeMigratedDatabase = __split_t.excludeMigratedDatabase; S.mergePinnedPaths = __split_t.mergePinnedPaths; }
// A target directory (and any directory a file is written into) may carry a READ-ONLY source mode (0555:
// the content-addressed bundle trees, read-only module caches), so the write and remove primitives live in
// this sibling, which adds owner write for the duration and restores the recorded mode (see its header).
{ const __split_t = require('../../fs-writable'); S.copyFileHashed = __split_t.copyFileHashed; S.openDirForWrite = __split_t.openDirForWrite; S.withWritableDir = __split_t.withWritableDir; S.unlinkIfPresent = __split_t.unlinkIfPresent; }



// The class of the bytes nothing in the new install reads. An `archive` entry is
// copied UNCHANGED (never transformed, never converted) into `<target>/legacy-archive/<its path
// relative to the legacy home>` and listed in files-manifest.json with action `archive`.
// It is unconditional, with no skip path, for `data/backups`, `live-data/backups` and
// `live-data/sync-join` -- point-in-time copies whose meaning a transform would change, and whose
// silent loss would be data loss.


// The cap on a transform-class file (config JSON, a session-meta JSONL, `.env`): read whole, so bounded.
// Real homes hold KBs here; 64 MiB is far under V8's string limit.
S.MAX_TRANSFORM_BYTES = 64 * 1024 * 1024;

S.ACTION_KINDS = new Set(['copy', 'skip', 'rebuild', 'db', 'rename', 'transform', 'archive']);

S.globCache = new Map();

// File-classes.json classifies TOP-LEVEL names only, but two of the three archive sets
// are nested inside a directory the manifest copies whole (`live-data/backups`,
// `live-data/sync-join`), so a top-level table cannot name them. The manifest's `nested` map fills
// that gap: it is keyed by a path relative to the SOURCE home (the same spelling the source tree uses),
// its action is validated like any other, and it is applied during the walk exactly the way the brain
// set is -- the nested path is EXCLUDED from its parent's recursive copy and planned as its own entry,
// so its bytes are archived once, in the archive class, and never also hauled unconverted.
//
// A nested key may also carry a glob in its LAST segment (`sessions/*.jsonl`): the directory is
// walked and every matching regular file becomes its own entry (same exclusion rule, one entry per
// file), which is how a PER-FILE transform is wired to a family of files inside a directory the
// manifest still classifies `copy`. The glob dialect is the manifest's own: `*` only, except that a whole
// `**` segment (`data/program-lanes/**/.venv`) is zero or more path segments; a glob with no `**`
// segment compiles exactly as it always has (`*` crosses `/`), see files/parts/01-archive-dst.js.
//
// A glob may also appear in a DIRECTORY segment (`data/sessions/*/*.jsonl`, the Memda session-file
// store: the walker descends from the deepest literal prefix, `data/sessions`, and matches each
// regular file's path RELATIVE to that prefix against the wildcard tail). The recursion is bounded and
// never follows a symlink, exactly like the single-directory form; a file it claims is excluded from
// its parent's copy, so it is transformed once and verify-files can re-derive it.


// A directory this step cannot read contributes no transform entries, and the run is REFUSED later
// anyway: plan-stage.js's `unreadableSourceRefusals` walks the whole source home and turns every
// unreadable path into an exit-1 refusal naming it ("N unreadable path(s) under the source would not
// be carried"), so reading nothing here is never read as "nothing to transform".
S.UNREADABLE_DIR_CODES = new Set(['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR']);

// The brand's own slug (`memda` in tools, `memda` in the export) and its project-entry form
// (`__memda__`, packages/ctm/lib/memda-transcript.js:12), both DERIVED from brand.js so the
// export cannot collapse them.


S.brandDirName = (slug) => `${PROJECT_ENTRY_PREFIX}${slug}${PROJECT_ENTRY_SUFFIX}`;
// The two directory NAMES that move with the brand inside a copied tree, derived (never literals):
//   * the brand slug itself -- the transcript archive's per-provider directory
//     (`<data>/transcript-archive/<provider>`, packages/ctm/lib/transcript-archiver.js:172),
//     which the archiver re-derives from a `provider` column the engine rewrites to the current tag;
//   * the project-entry directory (`<home>/sessions/__memda__/`, memda-transcript.js:12) under the
//     sessions tree.
// A FILE name inside a copied directory is owner data and is never renamed; neither is an ARCHIVE
// member (an archive is carried exactly as it is).
S.BRAND_DIR_NAMES = new Set([S.LEGACY.stateDirId, S.brandDirName(S.LEGACY.stateDirId)]);

// `.env` (the transport env file the setup page writes at `<dataDir>/.env`,
// packages/ctm/lib/setup-network-config.js:46). Line-oriented, so the rename is per line and
// nothing else moves: comments, blank lines, `export ` prefixes and every line's own EOL (CRLF
// included) are preserved, and the file is returned verbatim unless a KEY or a path VALUE changed.
// A KEY goes through mapName (`MEMDA_PORT` -> `MEMDA_PORT`). A VALUE keeps its quoting style and
// only its unquoted content goes through mapPath — NEVER mapValue: a value may be a secret, so it is
// never rewritten as brand text, never parsed and never logged. When two keys rename to the same
// name the canonical spelling wins over its retired spelling; otherwise the FIRST occurrence wins.
// Each dropped line is commented out with an empty value (the secret
// is dropped rather than printed); those collisions are counted for the caller.
//
// The PROCESS-OWNED class (env-adoption.js's two sets -- `dataDirKeySet` and `ownsProcessKeySet`,
// which `dotenvProcessOwnedClass` below reads and widens: the two data-dir overrides, the port, the
// sessions dir, the gateway admin token file and the instance id/tag) is the one exception to "a KEY
// is renamed, never dropped": a process-owned name is by definition one the new install sets for
// itself, so it never rides into the new home under ANY name -- a pinned port, session dir or
// token-file name would collide with (or impersonate) the still-running legacy install during the
// overlap. The name is matched as written, as the retired table canonicalizes it, and as
// the run's own rename spells it, so the rule holds in both brands and for every retired spelling.
// Its line is commented out like a dropped duplicate, the drop is recorded with the reason the
// adoption step prints (`dotenvProcessOwnedClass(...).reason`, the same two texts), and the count is
// the run summary's `dotenv_process_owned dropped=` line. NEVER a value on any of them.


// The legacy home's session transcripts and session files: append-only JSONL, one record per line,
// written by two families under a home --
//
//   * packages/ctm/lib/memda-transcript.js:262 (`session_meta`, :359 `memda_part`; read back by
//     :467 readSessionMeta) and packages/agent/coding/transcript-writer.js:8,40,99,428 -- each record carries
//     the version tag `<brand>-jsonl-v1` in `version` and the provider tag `<brand>` in `provider`;
//     read by packages/agent/runtime/evaluation/session-transcripts.js:39 and
//     packages/ctm/lib/transcript-archiver.js:820 (`provider === '<legacy>'`).
//   * packages/agent/session-files.js:19,233 -- each record carries the brand OBJECT key `<slug>`
//     (`memda: { schema: 'memda-session-v1', channel, projectSlug }`, :233) whose `schema` is the
//     session-file schema tag; read by packages/agent/runtime/evaluation/session-transcripts.js:38
//     (`evt?.memda?.schema === 'memda-session-v1'`) and packages/agent/session-files.js readSessionFile.
//
// IDENTIFIER FIELDS ONLY, at their known positions, and nothing else in a line: the record's brand
// object KEY, that object's `schema` tag, and a top-level `version` / `provider` TAG. A transcript is
// owner history, so nothing here is ever fuzzed: a field is rewritten only when it holds the brand
// pair's own identifier -- the object key equals brand.js's slug, a `version` value is a `-jsonl-v<n>`
// tag, a `provider`/`schema` value is ONE token (whitespace means prose), and `mapValue` must actually
// change it. Everything else -- every other key, every prose string, a number, a nested object -- is
// carried verbatim, and the untouched lines are re-joined from the SAME substrings, so they are
// byte-equal by construction. The line order and every line's own EOL (CRLF included) are kept, a line
// that does not parse as JSON is counted (`unparsed`) and carried byte-identical, and a line whose
// fields the maps leave alone is never re-serialised.
//
// The `agentKind` enum rides the same walk (it was the transform's only field before): a
// `session_meta` record whose `agentKind` is one of the legacy spellings (brand.js
// LEGACY.sessionAgentKinds -- the older builds' `memda-coding` / `memda-chat` and the current
// `memda-coding` / `memda-chat`) gets this build's spelling of the same value.

// The legacy enum values the transform claims, read from brand.js's keep-blocked LEGACY (so the export
// renames neither the values the legacy install wrote nor this list).
S.LEGACY_SESSION_AGENT_KINDS = new Set(Array.isArray(S.LEGACY.sessionAgentKinds) ? S.LEGACY.sessionAgentKinds : []);
// The brand object key, derived from brand.js's own slug (never a literal): a LEGACY home writes
// `memda`, and the run's maps carry the name THIS build writes (`maps.mapName`, the identity in
// tools).
S.LEGACY_RECORD_KEY = S.LEGACY.stateDirId;
// The JSONL version-tag SHAPE (`<brand>-jsonl-v1`, packages/agent/coding/transcript-writer.js:8). The shape --
// not a literal -- is what tells a version TAG from an application version: packages/agent/session-files.js
// writes `version: <app version>` into the very same field of its own records.

// A tag is one token: whitespace means prose, and prose is never rewritten.


S.TRANSFORMERS = {
  'config-json': pisInside.transformConfigJson,
  'plugin-host-config-json': pisInside.transformPluginHostConfigJson,
  'mcp-gateway-json': pisInside.transformMcpGatewayJson,
  'gws-account-map-json': pisInside.transformGwsAccountMapJson,
  'brain-identity-json': pisInside.transformBrainIdentityJson,
  'recent-sessions-cache-json': pisInside.transformRecentSessionsCacheJson,
  'session-meta-jsonl': pisInside.transformSessionMetaJsonl,
  dotenv: pisInside.transformDotenv,
};

S.__module.exports = { planFiles: parchiveDst.planFiles, appendAll: parchiveDst.appendAll, resolveAction: parchiveDst.resolveAction, applyFiles: pisInside.applyFiles, accountFiles: pisInside.accountFiles, actionKind: parchiveDst.actionKind, runTransformer: pisInside.runTransformer, formatJsonlIdentifiers: pisInside.formatJsonlIdentifiers, formatBrandDirs: pisInside.formatBrandDirs, formatDotenvProcessOwned: pisInside.formatDotenvProcessOwned, dotenvProcessOwnedClass: pisInside.dotenvProcessOwnedClass, transformers: S.TRANSFORMERS, ARCHIVE_DIR_NAME, MAX_TRANSFORM_BYTES: S.MAX_TRANSFORM_BYTES, archiveDst: parchiveDst.archiveDst, readdirIfExists: parchiveDst.readdirIfExists, isRegularFileSync: pisInside.isRegularFileSync, isVanishedError: pisInside.isVanishedError, globMatch: parchiveDst.globMatch, DATA_DIR_NAME, copyEntry: pisInside.copyEntry, copyDir: pisInside.copyDir, writeTransformed: pisInside.writeTransformed, childName: pisInside.childName, manifestRel: pisInside.manifestRel, assertWritable: pisInside.assertWritable, BRAND_DIR_NAMES: S.BRAND_DIR_NAMES };