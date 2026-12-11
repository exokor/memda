'use strict';

// ONE SESSIONS DIRECTORY (the migrator's transcript consolidation).
//
// A legacy home keeps session transcripts in up to THREE directories, and which one a given install
// used depends on a pin the old service unit carried:
//
//   * `<home>/sessions`             -- what CTM's `defaultSessionsDir` computes with NO pin
//                                      (packages/shared/memda-sessions-dir.js:13-27), and the only sessions root
//                                      CTM's candidate walk probes beside `live-data/sessions`
//                                      (packages/ctm/lib/memda-transcript.js:660-673);
//   * `<home>/live-data/sessions`   -- where a legacy unit pinning `MEMDA_DATA_DIR=<home>/live-data`
//                                      (the split layout) put them, at any depth;
//   * `<home>/data/sessions`        -- the agent's own root (`packages/agent/session-files.js:45-52`), nested
//                                      per project.
//
// The new install gets no data-dir/sessions-dir pin (packages/installer/lib/migrate/layout-source.js:51-53,
// packages/installer/lib/cutover/switch.js:232), so after the switch only `<target home>/sessions` is read: a
// transcript left under `live-data/sessions` or `data/sessions` is invisible to the user's session list
// (measured: no carried transcript was found in both layouts, before and after the boot).
//
// THIS MODULE PLANS THE MOVE. For every regular file under the source `<home>/live-data/sessions/**` and
// `<home>/data/sessions/**` (any depth, any kind) the destination is `<target home>/sessions/<its
// relative path under the sessions dir>`, with the class it gets today: a `*.jsonl` name is the
// `session-meta-jsonl` transform (file-classes.json `nested`), every other name is a byte copy. The
// RELATIVE SUBPATH is kept -- flattening would turn today's harmless per-project duplicate into a real
// collision, and the `<slug>/<id>.jsonl` family is what the session-file store reads.
//
//   * `<home>/sessions/**` stays where it is (it is already the computed directory). The manifest's own
//     glob only claims its TOP level (`sessions/*.jsonl` is a single-directory form: one readdir, no
//     descent), so a `*.jsonl` two or more levels down would ride the parent's `copy` and keep its bytes
//     but its records would never be re-tagged -- this module closes that depth gap for the whole
//     sessions family (see planSessionsConsolidation).
//   * NOTHING IS BOTH MOVED AND COPIED. Every file this module claims is EXCLUDED from its parent's
//     recursive copy (plan.excludes), so the `live-data` / `data/sessions` copies carry everything else
//     under them and these files exactly once, at their new destination. The source DIRECTORIES still
//     exist at the target (the copy class recreates the tree it was given; `copyEntry` makes the
//     directory, then skips the excluded children) and come out EMPTY of the files moved.
//   * A CLASH MUST NEVER LOSE DATA, SO IT IS CLASSIFIED, NEVER DROPPED. Two source files that would land
//     on the same destination relative path cannot both be carried, and silently dropping one is exactly
//     the data loss this step exists to prevent.
//   * A CLASH IS CLASSIFIED INTO ONE OF THREE CLASSES. Two source files that would land on the same
//     destination relative path are compared at PLAN time, and the ruling's three classes decide what
//     happens (a home can hold transcripts in all three directories, so a bare refusal
//     would block an honest migration):
//       (a) IDENTICAL bytes: keep one (the longest, ties by source order) and drop the others, counted;
//       (b) LINE-PREFIX (the shorter is an older copy or a stub: its bytes are a prefix of the longer's
//           and it ends on a line boundary): the longer is carried under the name, the shorter is copied
//           to `<target>/legacy-archive/sessions-clash/<source dir tag>/<its relative path>` -- NEVER
//           deleted -- and counted;
//       (c) DIVERGENT (two different histories under one name): the run MERGES. The longest claimant is
//           carried under the name (the same pick the other two classes made) and every other claimant
//           is archived byte-for-byte under `<target>/legacy-archive/sessions-clash/<source dir tag>/`,
//           exactly like a prefix-class shorter copy -- nothing is dropped and nothing refuses. The
//           count and the source directories ride the summary line, and the list of clashing relative
//           paths still goes to a `0600` file in the run's private staging root (its path is printed, so
//           the operator can find it). An index row for a divergent copy is REDIRECTED to the archived
//           file's path, never deleted (engine.js `foldClashRows`).
//     The three class counts ride one read-only line (`sessions clashes: identical= prefix= divergent=`),
//     printed by a dry run and an apply alike, all-zeros included, so the measurement is always visible.
//
// Requires only node: builtins and ../brand.js. No product module (packages/agent/, packages/ctm/) is
// touched by this change: the agent resolver is a separate product decision.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { LEGACY, CURRENT } = require('../brand');

// The three directory names of the family, and the destination. `sessions` and `live-data` are not
// brand tokens (they cannot be renamed by the export), so they are spelled once, here.
const SESSIONS_DIR_NAME = 'sessions';
const LIVE_DATA_DIR_NAME = 'live-data';
const DATA_DIR_NAME = 'data';

// The DIRECTORY names that move with the brand inside a sessions tree, derived from brand.js exactly as
// files.js does for a copied directory (files.js BRAND_DIR_NAMES / childName): the brand slug itself and
// its project-entry form (`__memda__`, packages/ctm/lib/memda-transcript.js:12). A project SLUG is
// owner data (the session's own cwd) and is never renamed.
const BRAND_DIR_NAMES = new Set([LEGACY.stateDirId, `__${LEGACY.stateDirId}__`]);

// The manifest's own transcript test (file-classes.json `nested`: `*.jsonl`), applied to a NAME exactly
// as the glob dialect applies it (a name ending in `.jsonl`; `*.jsonl.bak` is NOT one). Kept as the
// SHAPE, never a file list.
const TRANSCRIPT_RE = /\.jsonl$/;

// WHERE A PREFIX-CLASS SHORTER COPY GOES: the migrator's own archive area (files.js ARCHIVE_DIR_NAME)
// plus this step's subdirectory and the SOURCE DIRECTORY tag (`sessions`, `live-data-sessions`,
// `data-sessions` -- the directory's own segments joined, so the tag can never collide with a project
// slug). It is a `copy` entry (its bytes are never touched) and it does not sit under any sessions
// directory a resolver reads.
const ARCHIVE_DIR_NAME = 'legacy-archive';
const CLASH_ARCHIVE_DIR = 'sessions-clash';
// The DIVERGENT class's list, written into the run's private staging root: the run's own scratch, mode
// 0700, the file 0600 -- the same rule the run's staged database copies follow (run-staging.js).
const CLASH_LIST_NAME = 'sessions-clash-divergent.txt';
const CLASH_LIST_MODE = 0o600;
const STAGE_DIR_MODE = 0o700;
// The comparison window: two multi-hundred-megabyte transcripts are compared in this many bytes at a
// time, so a clash check never holds a file in memory (a home's `live-data/sessions` can hold thousands).
const COMPARE_CHUNK = 1 << 16;
const LF = 0x0a;

// How deep the walk descends. files.js bounds the manifest's own glob walk at 6
// (NESTED_GLOB_MAX_DEPTH); a real home nests to 3. Deeper than this the file keeps the class it has
// today (it rides the parent's copy, i.e. it is NOT moved) -- reported as a limit.
const MAX_SESSIONS_DEPTH = 12;

// A directory this step cannot read contributes no entries, and the run is refused later anyway:
// plan-stage.js's `unreadableSourceRefusals` walks the whole source home and turns every unreadable path
// into an exit-1 refusal naming it, so reading nothing here is never read as "nothing to move".
const UNREADABLE_DIR_CODES = new Set(['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR']);

// The three source directories of the family, in the order their files are planned: the one that keeps
// its place first, then the two that are moved. `segments` are the directory's own path segments under
// the source home; `name` is what the refusal/summary lines call it (a DIRECTORY name, never a file).
function sourceSessionsDirs(srcRoot) {
  return [
    { name: SESSIONS_DIR_NAME, segments: [SESSIONS_DIR_NAME], moved: false },
    { name: `${LIVE_DATA_DIR_NAME}/${SESSIONS_DIR_NAME}`, segments: [LIVE_DATA_DIR_NAME, SESSIONS_DIR_NAME], moved: true },
    { name: `${DATA_DIR_NAME}/${SESSIONS_DIR_NAME}`, segments: [DATA_DIR_NAME, SESSIONS_DIR_NAME], moved: true },
  ];
}

function isTransformAction(action) {
  return Boolean(action && typeof action === 'object' && typeof action.transform === 'string' && action.transform);
}

// Every regular file under `dir`, as `{ rel, name, abs }` (`rel` is `/`-separated and relative to `dir`),
// sorted so two runs plan the same entries. A symlink is never followed and never claimed: its target is
// outside the tree being migrated (or gone) -- the same rule files.js's walk states.
function walkSessionsDir(dir, rel = '', depth = 0, out = [], fsImpl = fs) {
  let names;
  try {
    names = fsImpl.readdirSync(dir);
  } catch (error) {
    if (error && UNREADABLE_DIR_CODES.has(error.code)) return out; // HANDLE: see UNREADABLE_DIR_CODES
    throw error; // RETHROW: any other readdir failure must not be read as "nothing to move"
  }
  for (const name of [...names].sort()) {
    const child = path.join(dir, name);
    const relPath = rel ? `${rel}/${name}` : name;
    let stat;
    try {
      stat = fsImpl.lstatSync(child);
    } catch {
      continue; // HANDLE: an entry that vanished between readdir and lstat is simply not planned
    }
    if (stat.isDirectory()) {
      if (depth + 1 < MAX_SESSIONS_DEPTH) walkSessionsDir(child, relPath, depth + 1, out, fsImpl);
      continue;
    }
    if (!stat.isFile()) continue; // a link, socket or device is not a transcript to carry
    out.push({ rel: relPath, name, abs: child, size: stat.size });
  }
  return out;
}

// One directory segment as the target spells it: a BRAND directory name moves with the brand (the same
// rule files.js applies to a child of a copied directory), everything else -- a project slug, a session
// id -- is carried verbatim.
function destDirSegment(segment, maps) {
  if (!BRAND_DIR_NAMES.has(segment)) return segment;
  const mapped = maps.mapName(segment);
  return typeof mapped === 'string' && mapped ? mapped : segment;
}

// A file named for an agent session (`<legacy prefix>claude-...` / `<legacy prefix>codex-...`, a uuid or
// not) keeps its own name: the DB cells name it verbatim and its `.cursor.json` / `.append-lock.sqlite`
// siblings (copy class) keep theirs, so a brand rewrite orphans it. Any other brand name still moves.
// files/parts/01-archive-dst.js nestedPlan applies the same rule to the top-level sessions dir.
function isAgentSessionName(name, legacy = LEGACY) {
  const prefix = legacy && legacy.identityPrefix;
  if (!prefix || typeof name !== 'string' || !name.startsWith(prefix)) return false;
  return /^(?:claude|codex)-/.test(name.slice(prefix.length));
}

// The destination of one file of the family: `<dstRoot>/sessions/<relative path under the sessions dir>`.
// A transform entry spells its FILE name the way the file step already spells it for this family
// (files.js nestedPlan's single-directory form, `maps.mapName(match)`); a copy-class member is owner data
// and keeps its own name.
function sessionsDestination(dstRoot, relUnderSessions, action, maps) {
  const segments = String(relUnderSessions).split('/');
  const name = segments.pop();
  const dirs = segments.map((segment) => destDirSegment(segment, maps));
  const fileName = isTransformAction(action) && !isAgentSessionName(name) ? maps.mapName(name) : name;
  return path.join(dstRoot, SESSIONS_DIR_NAME, ...dirs, fileName);
}

// The `/`-joined POSIX tail of a cell value relative to the SOURCE home, or null when the value does not
// sit under `<source home>/<dir>/sessions/` for one of the two MOVED directories. Used by the
// carried-path guard: the value a migrated cell holds is the TARGET path, and the file's source path is
// the same tail under one of three directories.
function movedSessionsSourceTails(srcRoot, value) {
  if (typeof value !== 'string' || !value) return null;
  const root = path.resolve(srcRoot);
  for (const dir of sourceSessionsDirs(root)) {
    if (!dir.moved) continue;
    const prefix = path.join(root, ...dir.segments);
    if (value !== prefix && !value.startsWith(`${prefix}/`)) continue;
    return { dir: dir.name, rel: value === prefix ? '' : value.slice(prefix.length + 1) };
  }
  return null;
}

// The source candidates of a TARGET-side path `rest` (relative to the target home, `/`-prefixed), most
// natural first: the same relative path under each of the three source directories. Only a path under
// `<target home>/sessions/` has more than one candidate (the other two directories never host it at the
// target); anything else returns null and the caller keeps the plain home-prefix reading. The guard uses
// this to judge a REMAPPED cell against the file's MOVED destination instead of refusing it.
function sessionsSourceCandidates(srcRoot, rest) {
  const prefix = `/${SESSIONS_DIR_NAME}/`;
  if (typeof rest !== 'string' || !rest.startsWith(prefix)) return null;
  const tail = rest.slice(prefix.length);
  return sourceSessionsDirs(srcRoot).map((dir) => `${path.resolve(srcRoot, ...dir.segments)}/${tail}`);
}

// The path-map pairs of the ONE-SESSIONS-DIRECTORY move, for the run's path map (maps.js) and for the
// verifier's own copy of it (verify.js, which re-implements the maps and shares no code with them):
// `<source home>/<legacy home dir>/<moved dir>/sessions` -> `<target home>/<current home dir>/sessions`,
// in both the absolute and the `~` spelling. The source directory is matched at a path boundary and
// longest-first (exactly like the brand home pairs they precede), so `<...>/sessions-archive` never
// matches. Returned as `[RegExp, string]` pairs so a caller can apply them with its own replacer.
function sessionsPathPairs({ fromHome, toHome, legacy = LEGACY, current = LEGACY } = {}) {
  if (!fromHome || !toHome) return [];
  const trim = (p) => String(p).replace(/\/+$/, '');
  const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = (prefix) => new RegExp(`${escapeRegExp(prefix)}(?=/|$|[^A-Za-z0-9._-])`, 'g');
  const source = `${trim(fromHome)}/${legacy.homeDirName}`;
  const target = `${trim(toHome)}/${current.homeDirName}`;
  const tildeSource = `~/${legacy.homeDirName}`;
  const tildeTarget = `~/${current.homeDirName}`;
  const pairs = [];
  for (const dir of sourceSessionsDirs('')) {
    if (!dir.moved) continue;
    const tail = dir.segments.join('/');
    pairs.push([re(`${source}/${tail}`), `${target}/${SESSIONS_DIR_NAME}`]);
    pairs.push([re(`${tildeSource}/${tail}`), `${tildeTarget}/${SESSIONS_DIR_NAME}`]);
  }
  // Longest source prefix first, so `data/sessions` is never reached through a shorter pair.
  return pairs.sort((a, b) => b[0].source.length - a[0].source.length);
}

// ---- the clash classes ---------------------------------------------------------------------------
//
// Every comparison below is STREAMED: a pair is read in `COMPARE_CHUNK` windows, so two large
// transcripts never occupy memory at once (a home's `live-data/sessions` can hold thousands of files).

// `length` bytes at `position`, short reads handled: the number of bytes actually read.
function readAt(fd, buffer, position, length, fsImpl = fs) {
  let total = 0;
  while (total < length) {
    const read = fsImpl.readSync(fd, buffer, total, length - total, position + total);
    if (read <= 0) break;
    total += read;
  }
  return total;
}

// Are the first `length` bytes of both open files equal?
function prefixEqual(fdA, fdB, length, fsImpl = fs) {
  const bufA = Buffer.allocUnsafe(COMPARE_CHUNK);
  const bufB = Buffer.allocUnsafe(COMPARE_CHUNK);
  let position = 0;
  while (position < length) {
    const want = Math.min(COMPARE_CHUNK, length - position);
    const readA = readAt(fdA, bufA, position, want, fsImpl);
    const readB = readAt(fdB, bufB, position, want, fsImpl);
    if (readA !== readB) return false;
    if (readA === 0) return true;
    if (!bufA.subarray(0, readA).equals(bufB.subarray(0, readB))) return false;
    position += readA;
  }
  return true;
}

// The one byte at `position`, or -1.
function byteAt(fd, position, fsImpl = fs) {
  const buffer = Buffer.allocUnsafe(1);
  return readAt(fd, buffer, position, 1, fsImpl) === 1 ? buffer[0] : -1;
}

// How file `a` ({ src, size }) relates to file `b`, which is the LONGER (or equal) of the pair:
//   * `identical` -- same size, same bytes;
//   * `prefix`    -- `a` is a LINE-PREFIX of `b`: its bytes are `b`'s first `a.size` bytes and it ends
//                    on a line boundary (it is empty, its last byte is `\n`, or `b` continues with
//                    `\n`), i.e. an older copy or a stub of the same history;
//   * `other`     -- anything else, which is the DIVERGENT class (a same-length different file too).
function fileRelation(a, b, fsImpl = fs) {
  const fdA = fsImpl.openSync(a.src, 'r');
  let fdB = null;
  try {
    if (a.size > b.size) return 'other'; // the caller passes the longest as `b`
    fdB = fsImpl.openSync(b.src, 'r');
    if (!prefixEqual(fdA, fdB, a.size, fsImpl)) return 'other';
    if (a.size === b.size) return 'identical';
    if (a.size === 0) return 'prefix';
    if (byteAt(fdA, a.size - 1, fsImpl) === LF) return 'prefix';
    return byteAt(fdB, a.size, fsImpl) === LF ? 'prefix' : 'other';
  } finally {
    fsImpl.closeSync(fdA);
    if (fdB !== null) fsImpl.closeSync(fdB);
  }
}

// The archive destination of one PREFIX-class shorter copy:
// `<dstRoot>/legacy-archive/sessions-clash/<source dir tag>/<its relative path under the sessions dir>`.
// Every segment goes
// through `maps.mapName` exactly as files.js's own `archiveDst` does, so the archive carries the same
// brand spellings as the rest of the run (a session-id file name is held by the map, so it arrives
// verbatim).
function clashArchiveDst(dstRoot, tag, rel, maps) {
  const segments = [ARCHIVE_DIR_NAME, CLASH_ARCHIVE_DIR, tag, ...String(rel).split('/')];
  return path.join(dstRoot, ...segments.map((segment) => maps.mapName(segment)));
}

// The source-directory tag of a claim: the directory's own segments joined with `-`
// (`sessions`, `live-data-sessions`, `data-sessions`).
const dirTag = (dir) => dir.segments.join('-');

// Write the DIVERGENT class's list: one relative path per line, into the run's private staging
// directory, mode 0600 (inside a 0700 directory when the run creates it). Returns the file's path.
// `name` is the list file's own name: the sessions step's default, or another feature's own file in the
// same staging root (pinned-dir-adopt.js), so two lists never overwrite each other.
function writeClashList(stagingDir, relatives, fsImpl = fs, name = CLASH_LIST_NAME) {
  // 0700 only when the run creates it: an operator's own `--staging-dir` keeps its mode (the list is 0600).
  fsImpl.mkdirSync(stagingDir, { recursive: true, mode: STAGE_DIR_MODE });
  const file = path.join(stagingDir, name);
  fsImpl.writeFileSync(file, relatives.length ? `${relatives.join('\n')}\n` : '', { mode: CLASH_LIST_MODE });
  fsImpl.chmodSync(file, CLASH_LIST_MODE);
  return file;
}

// The refusal line of a DIVERGENT clash: the COUNT and the source DIRECTORY names, never a file name.
// When the list was written, its own path is appended (a staging path, not a transcript name).
function clashRefusalLine(count, dirs, listPath = null) {
  const plural = count === 1 ? 'name' : 'names';
  const list = listPath ? `; the list of relative paths is at ${listPath}` : '';
  return `sessions consolidation refused: ${count} divergent ${plural} under ${SESSIONS_DIR_NAME}/ would be written from more than one source directory (${dirs.join(', ')})${list}`;
}

// The move's summary lines, for the run summary (counts and directory names only, never a file name).
// Read off `result.files.sessions`, the counts the plan put on the run.
//
// The CLASH line is printed ALWAYS (all three zeros included): it is the read-only measurement the
// operator acts on before the switch, and "not looked at" must be distinguishable from "nothing to
// classify". The CONSOLIDATED line rides a non-zero move (or a refusal), like the jsonl-identifier,
// brand-dir and dotenv counts in files.js, so a home whose transcripts were already in one directory
// keeps its old output.
//
// The INDEX-ROWS line is printed ALWAYS too, next to the clash line it belongs to: it
// reports what the ENGINE did to the tables that INDEX a transcript by its path
// (`task-manager.db transcript_files.jsonl_path`, a PRIMARY KEY), read off `result.sessionsIndexRows`
// (index.js fills it from the engine's own counts, so a dry run -- which never runs the engine --
// reports zeros). Counts only, never a file name.
//
// The BAK line is printed ALWAYS as well, read off the file step's own `applied` stats
// (`result.files.applied`, the same place `jsonlIdentifiers` lives): how many sessions the apply restored
// from a `.jsonl.bak` twin (`restored=`) and how many it refused to restore because two or more content
// twins name one session (`ambiguous=`). A dry run writes nothing and so reports zeros; a resumed run
// reads the stats back out of the journal. Counts only, never a file name.
function formatSessionsConsolidated(result) {
  const summary = result && result.files && result.files.sessions;
  if (!summary) return [];
  const rows = (result && result.sessionsIndexRows) || {};
  const bak = (result && result.files && result.files.applied) || {};
  const lines = [
    `  sessions clashes: identical=${summary.identical || 0} prefix=${summary.prefix || 0} divergent=${summary.divergent || 0}`,
    `  sessions index rows: folded=${rows.folded || 0} rewritten_shorter=${rows.rewrittenShorter || 0} refused=${rows.refused || 0}`,
    `  sessions bak restored=${bak.bakRestored || 0} ambiguous=${bak.bakAmbiguous || 0}`,
  ];
  const moved = summary.moved || 0;
  if (moved) {
    lines.push(`  sessions consolidated: moved=${moved} from ${LIVE_DATA_DIR_NAME}/${SESSIONS_DIR_NAME}=${summary.fromLiveData || 0} ${DATA_DIR_NAME}/${SESSIONS_DIR_NAME}=${summary.fromData || 0}`);
  }
  return lines;
}

// THE CLASH INDEX, for the engine. One clash group is one DESTINATION name two or
// more source files would write; the group is kept by the CARRIED copy (the longest claimant, ties by
// source order -- exactly the pick this module's own classification made), and every other claimant is
// a copy whose bytes are the carried file's first bytes (a DIVERGENT member carries a
// `redirect` instead: the archived file's own path, which the engine writes into the row).
//
// The engine never re-derives this from file bytes: it is handed `byOld`, which answers "which group
// is this stored path a member of, and is it the carried member?" for a cell value. Both spellings a
// stored path can use are indexed -- the absolute source path and its `~/<legacy home dir>/...` form --
// so a `~`-spelled cell is a group member too. `counts` is the mutable counter the engine fills
// (`folded` rows deleted, `rewritten_shorter` rows carried forward, `refused` rows that differ), read
// back by index.js for the run's `sessions index rows:` line.
function sessionsClashIndex(groups, { srcRoot = null, legacy = LEGACY } = {}) {
  const byOld = new Map();
  for (const group of groups || []) {
    const divergent = Boolean(group.divergent);
    const members = [
      { src: group.carried, carried: true, redirect: null },
      ...(group.others || []).map((src, index) => ({ src, carried: false, redirect: divergent ? (group.archives || [])[index] || null : null })),
    ];
    for (const member of members) {
      const record = { group: group.rel, carried: member.carried, dirs: group.dirs || [], divergent, redirect: member.redirect };
      byOld.set(member.src, record);
      if (!srcRoot) continue;
      const rel = path.relative(path.resolve(srcRoot), member.src).split(path.sep).join('/');
      if (rel && !rel.startsWith('..')) byOld.set(`~/${legacy.homeDirName}/${rel}`, record);
    }
  }
  return { byOld, groups: [...(groups || [])], counts: { folded: 0, rewrittenShorter: 0, refused: 0, redir: 0 } };
}


// ---- the `.jsonl.bak` twin restore, applied at apply time ---------------------------------------
//
// THE PRODUCT RULE, mirrored here (packages/installer/lib may not require product code, so the rule is restated
// and cited instead of imported):
//
//   * packages/ctm/lib/memda-transcript.js:179-186 `sessionTranscriptBakCandidates` -- the twins
//     of `<dir>/<id>.jsonl` are `sessionIdCandidates(<id>)`, each spelled `<spelling>.jsonl.bak`;
//   * :189-198 `contentBakTwinsForSession` -- a twin COUNTS only when it is a plain regular file with
//     `size > 0` (an empty stub is not a twin with content, and a link is not a plain file);
//   * :218-245 `restoreBakTwinForSession` -- EXACTLY one counting twin is required: the twin is COPIED
//     to `<id>.jsonl` (never moved, so the operation stays reversible); two or more make the boot
//     REFUSE (`memda_transcript_bak_ambiguous`), which is why this step counts them and writes nothing;
//   * :278-283 `ensureMemdaTranscriptPlain({ bakTwin: true })` -- the boot probes for a twin only when
//     the plain log is ABSENT, so a present plain log is never touched, however short it is;
//   * packages/shared/session-id.js:100-105 `stripSessionIdPrefix`, :127-131 `sessionIdCandidates` and
//     :147-166 `resolveSessionAgentId` -- the spelling list above, and the id the boot OPENS the
//     session under: the CARRIED legacy prefix wins over a fresh current mint, and with no plain log
//     at all the CURRENT prefix is minted (`:165`).
//
// WHY THE MIGRATOR DOES IT AT ALL. Without this step the first boot of a migrated home is the thing
// that restores (`lib/memda-transcript.js` is reached from the boot opener), so a migrated home does not
// boot clean -- it repairs itself. The bytes and the rule are both available at apply time, on the
// target the run is already writing, so the rule is applied here and the boot finds a plain log already
// in place. Nothing is invented: the twins, the id resolution and the copy are exactly the product's.
//
// WHAT IT WRITES. Only `<id>.jsonl` beside its twin, and only when that file is ABSENT. The twin is
// kept; the new file is recorded on the files manifest (action `copy`, its own size and sha256) so
// verify-files hashes it like any other carried byte instead of meeting an unrecorded file.
const TRANSCRIPT_BAK_SUFFIX = '.jsonl.bak';

// packages/shared/session-id.js:100-105 `stripSessionIdPrefix`: whichever of the pair's prefixes leads `value` is
// removed; a value carrying neither is returned unchanged.
function stripSessionIdPrefix(value, { legacy = LEGACY, current = CURRENT } = {}) {
  const raw = String(value ?? '');
  const prefix = [current.identityPrefix, legacy.identityPrefix].find((candidate) => candidate && raw.startsWith(candidate));
  return prefix ? raw.slice(prefix.length) : raw;
}

// packages/shared/session-id.js:127-131 `sessionIdCandidates`: the id ITSELF first, then each prefix + the bare
// form (CURRENT first), then the bare form -- de-duplicated, and `[]` for an empty id. This is the ONE
// spelling list, so what this step probes and what the boot probes cannot disagree.
function sessionIdCandidates(value, { legacy = LEGACY, current = CURRENT } = {}) {
  const raw = String(value ?? '');
  if (!raw) return [];
  const bare = stripSessionIdPrefix(raw, { legacy, current });
  const prefixes = [...new Set([current.identityPrefix, legacy.identityPrefix].filter(Boolean))];
  return [...new Set([raw, ...prefixes.map((prefix) => prefix + bare), bare].filter(Boolean))];
}

// packages/shared/session-id.js:147-166 `resolveSessionAgentId`: the FIRST candidate in the resolver's own order
// (the CARRIED legacy prefix, then the current one) its probe accepts; with none accepted, the CURRENT
// prefix is minted. `exists(id)` is the caller's probe of `<dir>/<id>.jsonl` -- the same "the plain log
// is there" question the boot asks -- so the file this step writes is the file the boot would open.
function resolvePlainSessionId(bare, { exists = null, legacy = LEGACY, current = CURRENT } = {}) {
  const bareId = stripSessionIdPrefix(bare, { legacy, current });
  if (!bareId) return '';
  const order = [...new Set([legacy.identityPrefix, current.identityPrefix].filter(Boolean))];
  if (typeof exists === 'function') {
    for (const prefix of order) {
      const candidate = prefix + bareId;
      let found = false;
      try {
        found = exists(candidate) === true;
      } catch {
        // HANDLE: a probe that throws (a path the layout rejects) reads as "not found", exactly as the
        // resolver's own catch does -- resolution falls through to the current mint.
        found = false;
      }
      if (found) return candidate;
    }
  }
  return `${current.identityPrefix}${bareId}`;
}

// A plain regular file with content, as `{ exists, size }` (the twin test, and the "a present plain log
// is never touched" test: `exists` is true for a plain file that exists whether or not it has content).
function plainTranscriptState(file, fsImpl) {
  try {
    const stat = fsImpl.lstatSync(file);
    return { exists: stat.isFile(), size: stat.isFile() ? stat.size : 0 };
  } catch {
    // HANDLE: an absent (or unreadable) path is simply not there -- the same reading
    // `statTranscriptSync` gives it, and the only one that lets a restore happen.
    return { exists: false, size: 0 };
  }
}

function sha256FileSync(file, fsImpl) {
  // Spelled here rather than required from files-manifest.js: that module requires files.js, which
  // requires THIS one, so a require back would be a cycle (this module stays a leaf: node builtins and
  // ../brand.js only). The digest is the same one the manifest writer records.
  return crypto.createHash('sha256').update(fsImpl.readFileSync(file)).digest('hex');
}

/**
 * Apply the `.jsonl.bak` twin restore on the TARGET sessions tree, after the consolidation wrote it.
 *
 * One session = one `(directory, bare id)` pair -- exactly `sessionIdCandidates`'s equivalence class,
 * since every spelling of one id strips to the same bare form. For each session whose plain log is
 * absent: one counting twin is copied to the plain log the id resolver opens (see above); two or more
 * are counted ambiguous and nothing is written; an empty twin is not a twin at all.
 *
 * @param {{ sessionsDir: string, targetRoot?: string|null, manifest?: object|null, fs?: object }} options
 *   `sessionsDir` is the target sessions directory (`<target home>/sessions`); `manifest` is the run's
 *   files-manifest writer (files-manifest.js), which every restored file is recorded on.
 * @returns {{ restored: number, ambiguous: number, files: string[] }} counts and the files written.
 */
function restoreSessionBakTwins({ sessionsDir, targetRoot = null, manifest = null, fs: fsImpl = fs } = {}) {
  if (!sessionsDir) throw new Error('restoreSessionBakTwins: sessionsDir is required');
  const files = [];
  let ambiguous = 0;
  const root = path.resolve(sessionsDir);
  const twins = walkSessionsDir(root, '', 0, [], fsImpl)
    .filter((file) => file.name.endsWith(TRANSCRIPT_BAK_SUFFIX) && file.size > 0);
  // One group per (directory, bare id): two twin spellings of the same session (`<id>.jsonl.bak` and
  // `<prefix><id>.jsonl.bak`) are the SAME session -- the boot's own `contentBakTwinsForSession` sees
  // them both -- so they are counted together, never as two sessions. For every name carrying at most
  // ONE prefix (every name a real install writes) this is exactly `sessionIdCandidates`'s partition:
  // all the spellings of one id strip to the same bare form. The one shape where the two readings part
  // is a doubly-prefixed name (`<prefix><prefix><uuid>`), whose bare form is itself prefixed; this step
  // treats it as its own session rather than counting one twin under two ids.
  const groups = new Map();
  for (const twin of twins) {
    const base = twin.name.slice(0, -TRANSCRIPT_BAK_SUFFIX.length);
    const key = `${path.dirname(twin.abs)}\u0000${stripSessionIdPrefix(base)}`;
    const group = groups.get(key);
    if (group) group.push(twin);
    else groups.set(key, [twin]);
  }
  for (const group of groups.values()) {
    const twin = group[0];
    const dir = path.dirname(twin.abs);
    const bare = stripSessionIdPrefix(twin.name.slice(0, -TRANSCRIPT_BAK_SUFFIX.length));
    const exists = (id) => plainTranscriptState(path.join(dir, `${id}.jsonl`), fsImpl).exists;
    const plainId = resolvePlainSessionId(bare, { exists });
    // A present plain log is NEVER touched (however short): the boot opens it and writes nothing.
    if (!plainId || exists(plainId)) continue;
    // Two or more counting twins: the boot refuses (`memda_transcript_bak_ambiguous`), so this step
    // writes nothing and counts the session -- the one shape an operator has to look at.
    if (group.length > 1) {
      ambiguous += 1;
      continue;
    }
    const main = path.join(dir, `${plainId}.jsonl`);
    try {
      // A COPY, never a move -- the twin is kept, so the operation stays reversible. COPYFILE_EXCL is
      // the product's own guard (`transcript-source.js:702`): a plain log that appeared between the
      // probe and the copy is not ours to overwrite.
      fsImpl.copyFileSync(twin.abs, main, fs.constants.COPYFILE_EXCL);
    } catch (error) {
      if (error && error.code === 'EEXIST') continue; // HANDLE: raced with a writer -- nothing to restore
      throw error; // RETHROW: a copy that failed is not a restore, and must not be reported as one
    }
    files.push(main);
  }
  if (manifest && targetRoot) {
    for (const file of files) {
      const stat = fsImpl.lstatSync(file);
      manifest.record({
        rel: path.relative(targetRoot, file).split(path.sep).join('/'),
        action: 'copy',
        bytes: stat.size,
        sha256: sha256FileSync(file, fsImpl),
        mode: stat.mode & 0o7777,
      });
    }
    if (files.length && typeof manifest.flush === 'function') manifest.flush({ force: true });
  }
  return { restored: files.length, ambiguous, files };
}

/**
 * Plan the ONE-SESSIONS-DIRECTORY move over a file plan that has already been built.
 *
 * @param {{ srcRoot: string, dstRoot: string, maps: { mapName: function },
 *   entries?: Array<{ src?: string, dst?: string, action?: unknown }>, stagingDir?: string|null,
 *   fs?: object }} options
 *   `entries` is the plan so far (files.js `planFiles`): an entry whose `src` lies under a MOVED
 *   sessions directory is RE-ROUTED to the consolidated destination (its class is kept), and a file no
 *   entry covers is added here. `stagingDir` is the run's private staging child the DIVERGENT class's
 *   list is written into (a caller with no staging -- a unit test of `planFiles` -- passes none, and the
 *   list stays in memory on the summary).
 * @returns {{ entries: object[], excludes: Set<string>, oversize: object[], summary: object,
 *   refusals: string[] }}
 *   `entries` are the NEW entries only (the caller appends them); `excludes` are absolute SOURCE paths
 *   the parent's copy must skip; `oversize` is the transform entries over `maxTransformBytes`;
 *   `summary` is `{ moved, fromLiveData, fromData, identical, prefix, divergent, archived, divergentPaths,
 *   divergentByDir, listPath, refusals }`; `refusals` is empty, or the one DIVERGENT line (the caller
 *   refuses the run with it). `archived` counts the copies this plan moved into
 *   `legacy-archive/sessions-clash/` (a prefix-class shorter copy, and every non-carried claimant of a
 *   divergent group) -- the run receipt reports it, so it is counted where `archiveLoser` runs.
 */
function planSessionsConsolidation({ srcRoot, dstRoot, maps, entries = [], maxTransformBytes = null, stagingDir = null, fs: fsImpl = fs } = {}) {
  if (!srcRoot || !dstRoot) throw new Error('planSessionsConsolidation: srcRoot and dstRoot are required');
  if (!maps || typeof maps.mapName !== 'function') throw new Error('planSessionsConsolidation: maps.mapName is required');

  const resolvedRoot = path.resolve(srcRoot);
  const byAbs = new Map();
  for (const entry of entries) {
    if (entry && typeof entry.src === 'string' && entry.src) byAbs.set(path.resolve(entry.src), entry);
  }

  const added = [];
  const excludes = new Set();
  // A transform entry is read whole into memory, so its size is bounded the way files.js bounds the
  // entries of its own walk (MAX_TRANSFORM_BYTES, passed in by the caller): the ENTRY this step adds is
  // refused at plan time instead of failing halfway through an apply. Empty when nothing was added.
  const oversize = [];
  const summary = { moved: 0, fromLiveData: 0, fromData: 0, identical: 0, prefix: 0, divergent: 0, archived: 0, divergentPaths: [], divergentByDir: [] };
  // Every destination relative path the move plans, with the CLAIMANTS that would write it: one entry
  // per source file that resolves to that destination (`{ dir, tag, rel, src, size, entry }`). Two or
  // more claimants are the clash the classes below act on.
  const claims = new Map();
  const claim = (rel, item) => {
    const list = claims.get(rel);
    if (list) list.push(item);
    else claims.set(rel, [item]);
  };
  // An entry this step added, dropped again by the identical class: it must not be appended by the
  // caller, so it leaves BOTH arrays.
  const dropAdded = (entry) => {
    const at = added.indexOf(entry);
    if (at >= 0) added.splice(at, 1);
  };

  for (const dir of sourceSessionsDirs(resolvedRoot)) {
    const dirPath = path.join(resolvedRoot, ...dir.segments);
    for (const file of walkSessionsDir(dirPath, '', 0, [], fsImpl)) {
      const transcript = TRANSCRIPT_RE.test(file.name);
      const existing = byAbs.get(path.resolve(file.abs));
      let dst;
      let carrier = existing || null;
      if (existing) {
        // The plan already carries this file: the manifest's own nested globs cover every `*.jsonl` of
        // the two moved directories (at any depth) and the TOP level of `<home>/sessions`. Its class is
        // the manifest's; only a MOVED file's destination changes, so it is written once, at the new
        // destination, and never also at the old one.
        if (dir.moved) existing.dst = sessionsDestination(dstRoot, file.rel, existing.action, maps);
        dst = existing.dst;
      } else if (dir.moved || (transcript && file.rel.includes('/'))) {
        // A file no entry covers yet. Two cases reach here, and each is why this step claims it:
        //   * a MOVED directory: the manifest's globs did not claim this file (its class today is the
        //     parent's plain `copy`), but it rode that copy, so it would be LEFT BEHIND at the old
        //     location. It is carried here, with the class it has today -- a `*.jsonl` the manifest
        //     DOES claim is the branch above (an existing entry, kept as it is).
        //   * `<home>/sessions` BELOW its top level: the manifest's own glob is the single-directory form
        //     (`sessions/*.jsonl`, one readdir, no descent), so a `*.jsonl` two or more levels down rode
        //     the parent's `copy` and its legacy records were never re-tagged -- the depth gap this step
        //     closes. Such a file keeps its place and gains the transform the family is carried with.
        const action = transcript && !dir.moved ? { transform: 'session-meta-jsonl' } : 'copy';
        const entry = {
          area: dir.segments[0],
          name: file.rel,
          src: file.abs,
          dst: sessionsDestination(dstRoot, file.rel, action, maps),
          action,
          nested: `${dir.name}/${file.rel}`,
        };
        added.push(entry);
        byAbs.set(path.resolve(file.abs), entry);
        // Excluded from its parent's recursive copy: this step writes it, exactly once.
        excludes.add(path.resolve(file.abs));
        if (transcript && typeof maxTransformBytes === 'number' && file.size > maxTransformBytes) {
          oversize.push({ area: entry.area, name: entry.name, bytes: file.size });
        }
        carrier = entry;
        dst = entry.dst;
      } else {
        // A `<home>/sessions` file that is not a transcript keeps riding the `sessions` copy, in place;
        // it is claimed only so a MOVED file that would land on the same name is a CLASH rather than a
        // silent overwrite of one tree by the other. It has no entry of its own (the copy carries it).
        dst = sessionsDestination(dstRoot, file.rel, 'copy', maps);
      }
      claim(path.relative(dstRoot, dst).split(path.sep).join('/'), {
        dir, tag: dirTag(dir), rel: file.rel, src: file.abs, size: file.size, entry: carrier,
      });
    }
  }

  // The clash classes, per DESTINATION name: the longest claimant is the one carried under the name
  // (ties keep the first in source order -- `<home>/sessions`, the natural home of the family), and every
  // other claimant is compared with it. A name whose others are all identical is the IDENTICAL class; one
  // whose others are identical-or-prefix is the PREFIX class (each genuine prefix copy is archived); a
  // name with any other relation is DIVERGENT and refuses the run. Counted by NAME, so the three numbers
  // on the report line add up to the names an operator has to look at.
  const divergentDirs = new Set();
  // The groups the ENGINE needs: one entry per classified name,
  // with the carried copy and the copies that lose to it. `sessionsClashIndex` turns them into the
  // `old path -> group` lookup the engine's path-cell rewrite consults. An IDENTICAL/PREFIX group's
  // losing copy is folded into the carried row (its bytes ARE the carried file's first bytes); a
  // DIVERGENT group's losing copy is redirected to its archived path instead, because the two rows name
  // two different histories and neither may be deleted.
  const clashGroups = [];
  const recordClashGroup = (rel, kept, others, divergent = false) => {
    clashGroups.push({
      rel,
      carried: path.resolve(kept.src),
      others: others.map((item) => path.resolve(item.src)),
      dirs: [...new Set([kept.dir.name, ...others.map((item) => item.dir.name)])].sort(),
      // A DIVERGENT group is recorded too, with the ARCHIVE destination of each non-carried
      // copy (index-aligned with `others`). Unlike a prefix/identical group -- whose rows the engine
      // folds into the carried row -- a divergent group's rows name two different histories, so the
      // engine REDIRECTS each non-carried row to the archived file's own path instead of deleting it.
      divergent,
      archives: divergent ? others.map((item) => path.resolve(clashArchiveDst(dstRoot, item.tag, item.rel, maps))) : [],
    });
  };
  for (const [rel, claimants] of claims) {
    let kept = claimants[0];
    for (const item of claimants) if (item.size > kept.size) kept = item;
    const others = claimants.filter((item) => item !== kept);
    if (!others.length) {
      if (kept.dir.moved) countMoved(summary, kept.dir);
      continue;
    }
    const relations = others.map((item) => fileRelation(item, kept, fsImpl));
    if (relations.every((relation) => relation === 'identical')) {
      summary.identical += 1;
      for (const item of others) dropLoser(item);
      recordClashGroup(rel, kept, others);
      if (kept.dir.moved) countMoved(summary, kept.dir);
      continue;
    }
    if (relations.some((relation) => relation === 'other')) {
      // DIVERGENT: the run no longer refuses. The longest claimant is carried under the name
      // (the same pick the other classes made) and every other claimant is ARCHIVED byte for byte,
      // exactly like a prefix-class loser -- nothing is dropped and nothing refuses. The count stays on
      // the summary line and the list is still written for the operator.
      summary.divergent += 1;
      summary.divergentPaths.push(kept.rel);
      divergentDirs.add(kept.dir.name);
      for (const item of claimants) divergentDirs.add(item.dir.name);
      others.forEach((item) => archiveLoser(item));
      // The group reaches the engine too: both copies keep their index row -- neither is
      // deleted -- and the non-carried rows are redirected to the archived file's path, so the two
      // competing histories never collide on one path.
      recordClashGroup(rel, kept, others, true);
      // Only a copy that rode a MOVED directory counts as moved, exactly as the other two classes do
      // (a `<home>/sessions` keeper was already counted where it sits).
      if (kept.dir.moved) countMoved(summary, kept.dir);
      continue;
    }
    summary.prefix += 1;
    others.forEach((item, index) => {
      if (relations[index] === 'prefix') archiveLoser(item);
      else dropLoser(item);
    });
    recordClashGroup(rel, kept, others);
    if (kept.dir.moved) countMoved(summary, kept.dir);
  }

  // The IDENTICAL class drops a copy: the file is excluded from its parent's copy, so nothing is written
  // from it (its twin's bytes are the same) and files.js's accounting still sees it reached.
  function dropLoser(item) {
    if (item.entry) dropAdded(item.entry);
    excludes.add(path.resolve(item.src));
  }

  // The PREFIX class archives the shorter copy (its bytes untouched) under the source-directory tag: the
  // entry that named it is re-routed, or a new `archive` entry is added for a file that rode its parent's
  // copy. Either way it is excluded from that copy, so it is carried exactly once.
  function archiveLoser(item) {
    summary.archived += 1; // one copy lands under legacy-archive/sessions-clash/ (the receipt reports the count)
    const dst = clashArchiveDst(dstRoot, item.tag, item.rel, maps);
    if (item.entry) {
      item.entry.action = 'archive';
      item.entry.dst = dst;
    } else {
      added.push({ area: item.dir.segments[0], name: item.rel, src: item.src, dst, action: 'archive', nested: `${item.dir.name}/${item.rel}` });
    }
    excludes.add(path.resolve(item.src));
  }

  summary.divergentPaths.sort();
  summary.divergentByDir = [...divergentDirs].sort();
  // The list, for the operator: written into the run's private staging root when the caller gave one
  // (0600 inside 0700), and returned on the summary either way.
  if (summary.divergent && typeof stagingDir === 'string' && stagingDir) {
    summary.listPath = writeClashList(stagingDir, summary.divergentPaths, fsImpl);
  }
  // A DIVERGENT name no longer refuses the run -- the longest claimant is carried and every
  // other claimant is archived byte for byte (see the clash loop above). The count still rides the
  // summary line and the list is still written for the operator; `refusals` stays empty so a run with
  // divergent names completes like any other (`clashRefusalLine` is kept exported for the operator
  // report, never as a plan refusal).
  summary.refusals = [];
  return { entries: added, excludes, oversize, summary, refusals: summary.refusals, groups: clashGroups };
}

// `moved` counts the files that really land in `<target home>/sessions`: the KEPT copy of every name
// (a dropped identical twin and an archived prefix copy are not carried there, so they are not counted).
function countMoved(summary, dir) {
  summary.moved += 1;
  if (dir.name === `${LIVE_DATA_DIR_NAME}/${SESSIONS_DIR_NAME}`) summary.fromLiveData += 1;
  else summary.fromData += 1;
}

module.exports = {
  planSessionsConsolidation,
  formatSessionsConsolidated,
  sessionsClashIndex,
  movedSessionsSourceTails,
  sessionsSourceCandidates,
  isAgentSessionName,
  sessionsPathPairs,
  restoreSessionBakTwins,
  sessionIdCandidates,
  stripSessionIdPrefix,
  resolvePlainSessionId,
  sourceSessionsDirs,
  clashRefusalLine,
  clashArchiveDst,
  fileRelation,
  writeClashList,
  SESSIONS_DIR_NAME,
  LIVE_DATA_DIR_NAME,
  DATA_DIR_NAME,
  CLASH_ARCHIVE_DIR,
  CLASH_LIST_NAME,
  TRANSCRIPT_BAK_SUFFIX,
  MAX_SESSIONS_DEPTH,
};
