'use strict';

// Session transcript archiving. Idle
// transcripts of every provider are discovered from disk at archive time, compressed, verified and kept as
// an ADDITIVE backup copy; a unit can be restored from the archive (or from a legacy trash entry). Runs only
// inside workers/transcript-archive-worker.js (or a test): it does filesystem work and hashing, and reaches
// the manifest table only through an injected async `store` (readRows / listByState / rowsForUnit /
// applyArchive / ctmSessionIds / ...), which the worker forwards to the db-owner op `transcriptManifestOp`.
// Nothing here opens a database or reads process.env.
//
// Rules this file keeps:
//  - an original under a provider transcript root is NEVER moved, renamed, truncated, modified or deleted
//    by this file; the archiver only reads originals;
//  - every byte CTM writes lands under <dataDir>/transcript-archive/<provider>/<sha[0:2]>/<sha256>.zst,
//    with temp files under <dataDir>/transcript-archive/.incoming/ -- never beside an original;
//  - `archived` is terminal: the recorded version is in place, or the provider removed it and a verified
//    copy of exactly that version exists. The states `original_trashed` and `cold` are read-only
//    legacy values that no code path here writes any more;
//  - nothing is copied or linked before a unit is archived: a transcript deleted from disk before then
//    leaves no copy behind, and no manifest row either;
//  - sha256 is computed by streaming, once, in the compress pass.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { getDataDir } = require('./data-dir');
const { compressToFrames, verifyArchive, decodeFrame } = require('./transcript-archive-codec');
const { RESTORED_GRACE_MS } = require('./transcript-source-identity');
const { digestPassForMember } = require('./session-action-digest');
const { docWritePassForMember } = require('./agent-doc-writes');
const digestRunner = require('./transcript-digest-runner');

const SESSION_DIR_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function _context(opts = {}) {
  if (!opts.store) throw new TypeError('transcript archiver: opts.store is required');
  return {
    store: opts.store,
    dataDir: opts.dataDir || getDataDir(),
    projectsRoot: opts.projectsRoot || path.join(os.homedir(), '.claude', 'projects'),
    fsp: opts.fs || fs.promises,
    now: typeof opts.now === 'function' ? opts.now : (Number.isFinite(opts.now) ? () => opts.now : Date.now),
    stats: { hashed: 0, skipped: 0, errors: [] },
  };
}

async function _statOrNull(ctx, p) {
  try {
    return await ctx.fsp.stat(p, { bigint: true });
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return null;
    throw err;
  }
}

// Streaming sha256 over a file. Real fs read stream: never readFile of a whole transcript.
async function _hashFile(ctx, p) {
  ctx.stats.hashed += 1;
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  const stream = fs.createReadStream(p, { highWaterMark: 1 << 20 });
  for await (const chunk of stream) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { sha256: hash.digest('hex'), bytes };
}

function memberKindFor(relParts) {
  if (relParts.length === 1) {
    if (relParts[0].endsWith('.jsonl.bak')) return 'bak';
    if (relParts[0].endsWith('.jsonl')) return 'main';
    return '';
  }
  const inner = relParts[1];
  if (inner === 'subagents') return 'subagent';
  if (inner === 'tool-results') return 'tool_result';
  return 'sidecar';
}

async function _readdir(ctx, dir) {
  try {
    return await ctx.fsp.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return [];
    throw err;
  }
}

async function _walkFiles(ctx, dir, out) {
  for (const entry of (await _readdir(ctx, dir)).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await _walkFiles(ctx, full, out);
    else if (entry.isFile()) out.push(full);
  }
}

// Claude discovery for the archive cycle. Walks <projectsRoot>/<project>/ in name order after the project
// directory `afterPath` and groups files into units: <id>.jsonl, <id>.jsonl.bak and every file under <id>/.
// A project directory is read whole (a unit never spans two), and the walk stops after the project that
// brings the file count to `limit`, so a call is bounded by `limit` files plus the rest of one project.
// Returns { units: [{ unitId, provider: 'claude', ctmSessionId, members, mtimeMs }], nextAfter } where
// mtimeMs is the newest member mtime and nextAfter is the cursor for the next call ('' when the walk ended).
async function discoverClaudeUnits(opts = {}) {
  const ctx = opts._ctx || _context(opts);
  const limit = Math.max(1, Number(opts.limit) || 400);
  const after = String(opts.afterPath || '');
  const projects = (await _readdir(ctx, ctx.projectsRoot))
    .filter((entry) => entry.isDirectory() && entry.name > after)
    .sort((a, b) => (a.name < b.name ? -1 : 1));
  const units = [];
  let files = 0;
  let nextAfter = '';
  for (const project of projects) {
    const projectDir = path.join(ctx.projectsRoot, project.name);
    const byUnit = new Map();
    const add = (unitId, sourcePath, memberKind) => {
      if (!byUnit.has(unitId)) byUnit.set(unitId, []);
      byUnit.get(unitId).push({ sourcePath, memberKind });
    };
    for (const entry of await _readdir(ctx, projectDir)) {
      const full = path.join(projectDir, entry.name);
      if (entry.isFile()) {
        const kind = memberKindFor([entry.name]);
        if (kind) add(entry.name.replace(/\.jsonl(\.bak)?$/, ''), full, kind);
      } else if (entry.isDirectory() && SESSION_DIR_RE.test(entry.name)) {
        const inner = [];
        await _walkFiles(ctx, full, inner);
        for (const file of inner) add(entry.name, file, memberKindFor(path.relative(projectDir, file).split(path.sep)));
      }
    }
    for (const [unitId, found] of byUnit) {
      const members = [];
      let mtimeMs = 0;
      for (const member of found) {
        const st = await _statOrNull(ctx, member.sourcePath);
        if (!st) continue; // expected: removed while the walk ran
        members.push({ ...member, size: Number(st.size), mtimeMs: _mtimeOf(st) });
        mtimeMs = Math.max(mtimeMs, _mtimeOf(st));
      }
      members.sort((a, b) => (a.sourcePath < b.sourcePath ? -1 : 1));
      if (members.length) units.push({ unitId, provider: 'claude', ctmSessionId: '', members, mtimeMs });
      files += members.length;
    }
    if (files >= limit) {
      nextAfter = project.name;
      break;
    }
  }
  const ids = units.length ? await ctx.store.ctmSessionIds(units.map((u) => u.unitId)) : {};
  for (const unit of units) unit.ctmSessionId = (ids && ids[unit.unitId]) || '';
  return { units, nextAfter };
}

// ---------------------------------------------------------------------------------------------------
// Archive, scrub and boot recovery. No grace purge any more.
//
// A unit is archived only when EVERY member is eligible; an original is never moved or deleted, at any
// step: `archived` is the terminal state. The order per member is
//   1 planned row -> 2 compress (one pass, also yields sha256) -> 3 fsync tmp -> 4 full decode verify ->
//   5 re-stat the source -> 6 link tmp to its content-addressed name under the data dir, unlink tmp,
//   fsync dir -> 7 row `archived`, and the original stays exactly where the provider put it.
// Every manifest write goes through store.applyArchive.
// ---------------------------------------------------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;
const IDLE_MS = 7 * DAY_MS; // Every member's last write at least this long ago
const MIN_ARCHIVE_BYTES = 64 * 1024; // A unit whose members are all smaller is left alone
const RESERVE_BYTES = 1 << 30; // Free space >= 2 x expected archive + this
const EXPECTED_RATIO = 8; // expected archive size = size / 8
const SCRUB_MAX_BYTES = 2 * 1024 * 1024 * 1024;
// _pruneTrash reads a whole trash manifest with readFile + JSON.parse. A
// manifest lists one entry per trashed file for a single session, so it is normally well under
// a megabyte; refuse (log + skip) above this cap rather than buffer an unbounded read.
const TRASH_MANIFEST_MAX_BYTES = 8 * 1024 * 1024;
const ARCHIVE_ROOT_SUBDIR = 'transcript-archive';
function archiveSubdirFor(provider) { return path.join(ARCHIVE_ROOT_SUBDIR, provider); }
// Backward-compatible alias for readers that only ever knew the Claude layout.
const ARCHIVE_SUBDIR = archiveSubdirFor('claude');
const INCOMING_DIR = '.incoming';
const TMP_RE = /\.zst\.tmp-\d+-\d+-\d+$/;
// Read-only legacy states. Nothing in this file writes them any more; recovery reads them.
const LEGACY_REMOVED_STATES = new Set(['original_trashed', 'cold']);
const WORK_STATES = new Set(['archived']);
// Rows no code writes any more (dev databases only): deleted at the start of a run, no file is touched.
const LEGACY_STATES = ['pinned', 'survivor', 'lost'];
let tmpSeq = 0;

function _archiveContext(opts) {
  const ctx = opts._ctx || _context(opts);
  if (ctx.archiveReady) return ctx;
  ctx.archiveReady = true;
  ctx.isPrimary = opts.isPrimary === true;
  ctx.codexSessionsDir = opts.codexSessionsDir || '';
  ctx.memdaSessionsDir = opts.memdaSessionsDir || '';
  ctx.trashRoot = opts.trashRoot || '';
  ctx.live = new Set((opts.liveCtmSessionIds || []).map(String).filter(Boolean));
  ctx.hostShedding = opts.hostShedding === true;
  ctx.idleMs = Number.isFinite(Number(opts.idleMs)) && opts.idleMs !== undefined ? Number(opts.idleMs) : IDLE_MS;
  ctx.minBytes = Number.isFinite(Number(opts.minBytes)) && opts.minBytes !== undefined ? Number(opts.minBytes) : MIN_ARCHIVE_BYTES;
  ctx.reserveBytes = Number.isFinite(Number(opts.reserveBytes)) && opts.reserveBytes !== undefined ? Number(opts.reserveBytes) : RESERVE_BYTES;
  ctx.failpoint = typeof opts.failpoint === 'function' ? opts.failpoint : null;
  ctx.archiveRoot = path.join(ctx.dataDir, ARCHIVE_ROOT_SUBDIR);
  // The archiver never moves an original, so nothing here can trash or purge one.
  ctx.counters = { archived: 0, bytesIn: 0, bytesOut: 0, trashed: 0, purged: 0, verified: 0, corrupt: 0, skipped: {} };
  return ctx;
}

function _skip(ctx, reason) {
  ctx.counters.skipped[reason] = (ctx.counters.skipped[reason] || 0) + 1;
  return { skipped: reason };
}

// Test seam: `failpoint(step, info)` may throw to simulate a process kill right after a step. Such an
// error propagates untouched (no cleanup), exactly like a crash would leave the disk.
async function _step(ctx, n, info) {
  if (!ctx.failpoint) return;
  try {
    await ctx.failpoint(n, info);
  } catch (err) {
    if (err && typeof err === 'object') err.failpoint = true;
    throw err;
  }
}

function _under(root, p) {
  const rel = path.relative(root, p);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

async function _unlinkIfPresent(ctx, p) {
  try {
    await ctx.fsp.unlink(p);
    return true;
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return false;
    throw err;
  }
}

async function _fsyncFile(ctx, p) {
  const fh = await ctx.fsp.open(p, 'r+');
  try {
    await fh.sync();
  } finally {
    await fh.close();
  }
}

async function _fsyncDir(ctx, dir) {
  const fh = await ctx.fsp.open(dir, 'r');
  try {
    await fh.sync();
  } finally {
    await fh.close();
  }
}

function _mtimeOf(st) {
  return Number(st.mtimeMs);
}

function _newRow(ctx, unit, member, st) {
  return {
    source_path: member.sourcePath,
    provider: unit.provider,
    member_kind: member.memberKind || 'main',
    unit_id: unit.unitId,
    ctm_session_id: unit.ctmSessionId || '',
    state: 'planned',
    size_bytes: Number(st.size),
    sha256: '',
    source_mtime_ms: _mtimeOf(st),
    source_dev: String(st.dev),
    source_ino: String(st.ino),
    pin_path: '',
    archive_path: '',
    archive_bytes: 0,
    archive_sha256: '',
    frames_json: '[]',
    trash_path: '',
    last_verified_at_ms: 0,
    state_changed_at_ms: ctx.now(),
    last_error: '',
  };
}

function _plannedRow(ctx, unit, member, st) {
  const base = member.row;
  if (!base) return _newRow(ctx, unit, member, st);
  return {
    ...base,
    state: 'planned',
    size_bytes: Number(st.size),
    source_mtime_ms: _mtimeOf(st),
    source_dev: String(st.dev),
    source_ino: String(st.ino),
    state_changed_at_ms: ctx.now(),
    last_error: '',
  };
}

// What a member's row returns to when its archive attempt is abandoned: the intent row is deleted, and the
// file is rediscovered from disk on a later idle run.
function _revertChange(ctx, unit, member) {
  return { upserts: [], deletes: [member.sourcePath] };
}

function _sameSource(st, row) {
  return Boolean(st) && Number(st.size) === Number(row.size_bytes)
    && _mtimeOf(st) === Number(row.source_mtime_ms) && String(st.ino) === String(row.source_ino);
}

async function _archiveFileSha(p) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(p, { highWaterMark: 1 << 20 })) hash.update(chunk);
  return hash.digest('hex');
}

// Link `tmp` to `final`. EEXIST with byte-identical content means the object is already there (content
// addressed sharing, or a crash after step 6 left it): reuse it. Returns the final path actually used.
async function _publish(ctx, tmp, finalWanted, res, contentAddressed) {
  const candidates = [finalWanted];
  if (contentAddressed) candidates.push(finalWanted.replace(/\.zst$/, `.${res.archiveSha256.slice(0, 12)}.zst`));
  for (const final of candidates) {
    await ctx.fsp.mkdir(path.dirname(final), { recursive: true });
    try {
      await ctx.fsp.link(tmp, final);
      return final;
    } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;
    }
    const existing = await _statOrNull(ctx, final);
    if (existing && Number(existing.size) === res.archiveBytes && (await _archiveFileSha(final)) === res.archiveSha256) return final;
  }
  throw Object.assign(new Error('archive path is occupied by different bytes'), { code: 'archive_path_occupied' });
}

// Every provider's archive object is content-addressed under CTM's data dir, never beside the source.
function _finalPathFor(ctx, unit, member, res) {
  return path.join(ctx.dataDir, archiveSubdirFor(unit.provider), res.sha256.slice(0, 2), `${res.sha256}.zst`);
}

function _tmpPathFor(ctx, unit, member) {
  tmpSeq += 1;
  const tag = `.zst.tmp-${process.pid}-${ctx.now()}-${tmpSeq}`;
  return path.join(ctx.dataDir, ARCHIVE_ROOT_SUBDIR, INCOMING_DIR, `${path.basename(member.sourcePath)}${tag}`);
}

// Steps 1..7 for one member. Returns { row } (state archived) or { aborted: reason }.
async function _archiveMember(ctx, unit, member, track) {
  const st0 = await _statOrNull(ctx, member.sourcePath);
  if (!st0) return { aborted: 'member_missing' };
  const size = Number(st0.size);
  const planned = _plannedRow(ctx, unit, member, st0);
  await ctx.store.applyArchive({ upserts: [planned], deletes: [] });
  track.member = member;
  await _step(ctx, 1, { member });

  const tmp = _tmpPathFor(ctx, unit, member);
  await ctx.fsp.mkdir(path.dirname(tmp), { recursive: true });
  track.tmp = tmp;
  const digest = digestPassForMember(unit, member, size); // The compress pass is also the digest pass
  // And the agent-doc-write pass — the same lines, one read, no second traversal.
  const docWrites = docWritePassForMember(unit, member, size);
  let res;
  try {
    res = await compressToFrames(member.sourcePath, tmp, size, digest || docWrites
      ? (line, byteStart) => {
        if (digest) digest.onLine(line, byteStart);
        if (docWrites) docWrites.onLine(line, byteStart);
      }
      : undefined);
  } catch (err) {
    track.tmp = '';
    if (err && err.code === 'SOURCE_CHANGED') return { aborted: 'source_changed' };
    throw err;
  }
  await _step(ctx, 2, { member, tmp });

  if (unit.provider !== 'claude') await ctx.fsp.utimes(tmp, st0.atime, st0.mtime); // Codex orders rollouts by mtime (the archive copy only)
  await _fsyncFile(ctx, tmp);
  await _step(ctx, 3, { member, tmp });

  await verifyArchive(tmp, res.frames, size, res.sha256);
  await _step(ctx, 4, { member, tmp });

  const st1 = await _statOrNull(ctx, member.sourcePath);
  if (!st1 || Number(st1.size) !== size || _mtimeOf(st1) !== _mtimeOf(st0) || String(st1.ino) !== String(st0.ino)) {
    await _unlinkIfPresent(ctx, tmp);
    track.tmp = '';
    return { aborted: 'source_changed' };
  }
  await _step(ctx, 5, { member, tmp });
  if (digest) await ctx.store.replaceDigest(member.sourcePath, digest.finish()); // fail closed: no digest, no archive
  // The payload rows land BEFORE the archive is published, so an archived member can
  // never be the only copy of a transcript whose doc-write register is missing. A store that does not
  // implement the doc-write methods (an older worker) simply records no register, as it did before.
  // The same read's doc SNAPSHOTS ride along as the 4th argument (both halves of the register come
  // from one pass over the file, so they can never describe two different versions of it).
  if (docWrites && typeof ctx.store.replaceDocWrites === 'function') {
    await ctx.store.replaceDocWrites(member.sourcePath, size, docWrites.finish(), docWrites.snapshots ? docWrites.snapshots() : []);
  }

  const wanted = _finalPathFor(ctx, unit, member, res);
  const final = await _publish(ctx, tmp, wanted, res, true);
  await _unlinkIfPresent(ctx, tmp);
  track.tmp = '';
  await _fsyncDir(ctx, path.dirname(final));
  await _step(ctx, 6, { member, final });

  const now = ctx.now();
  const row = {
    ...planned,
    state: 'archived',
    sha256: res.sha256,
    archive_path: final,
    archive_bytes: res.archiveBytes,
    archive_sha256: res.archiveSha256,
    frames_json: JSON.stringify(res.frames),
    last_verified_at_ms: now,
    state_changed_at_ms: now,
    last_error: '',
  };
  await ctx.store.applyArchive({ upserts: [row], deletes: [] });
  await _step(ctx, 7, { member, final });
  return { row, bytesIn: size, bytesOut: res.archiveBytes };
}

// Claude: everything the unit owns on disk (live, .bak, every file under <id>/).
async function _enumerateClaudeUnit(ctx, projectDir, unitId) {
  const out = [];
  for (const name of [`${unitId}.jsonl`, `${unitId}.jsonl.bak`]) {
    const p = path.join(projectDir, name);
    if (await _statOrNull(ctx, p)) out.push(p);
  }
  await _walkFiles(ctx, path.join(projectDir, unitId), out);
  return out;
}

function _claudeProjectDir(ctx, members) {
  const rel = path.relative(ctx.projectsRoot, members[0].sourcePath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return '';
  return path.join(ctx.projectsRoot, rel.split(path.sep)[0]);
}

async function _loadMembers(ctx, unit) {
  if (unit.provider === 'claude') {
    // The members found on disk, joined with their manifest rows, plus the rows of the unit whose file is not
    // on disk (an archived member whose original is already gone, a trashed or cold member).
    const rows = new Map((await ctx.store.rowsForUnit(unit.unitId)).map((r) => [r.source_path, r]));
    const members = unit.members.map((m) => ({ ...m, row: rows.get(m.sourcePath) || null }));
    const seen = new Set(members.map((m) => m.sourcePath));
    for (const row of rows.values()) {
      if (!seen.has(row.source_path)) members.push({ sourcePath: row.source_path, memberKind: row.member_kind, row });
    }
    return members;
  }
  const rows = new Map((await ctx.store.readRows(unit.members.map((m) => m.sourcePath))).map((r) => [r.source_path, r]));
  return unit.members.map((m) => ({ ...m, row: rows.get(m.sourcePath) || null }));
}

// For one unit. Returns { skip } or { work: members still to be archived, total }.
async function _eligibility(ctx, unit, members) {
  if (!ctx.isPrimary) return { skip: 'not_primary' };
  if (ctx.live.has(String(unit.ctmSessionId)) || ctx.live.has(String(unit.unitId))) return { skip: 'live_session' };
  if (ctx.hostShedding) return { skip: 'host_shedding' };
  if (!members.length) return { skip: 'no_members' };
  const work = [];
  for (const member of members) {
    const state = member.row ? member.row.state : '';
    // A unit holding a legacy removed row is left entirely alone -- it is restored elsewhere, never by this file.
    if (LEGACY_REMOVED_STATES.has(state)) return { skip: 'awaiting_recovery' };
    if (state && !WORK_STATES.has(state) && state !== 'planned') return { skip: 'unit_not_archivable' };
    if (state === 'archived') {
      const st = await _statOrNull(ctx, member.sourcePath);
      if (!st) continue; // The provider removed it; the archive is the only copy and rung `restore` serves it
      member.stat = st;
      if (_sameSource(st, member.row)) continue; // The recorded version is in place -- done
      // The original changed (resumed/appended) -- re-archive it and replace the row below.
    }
    work.push(member);
  }
  if (!work.length) return { skip: 'already_archived' };
  let total = 0;
  let large = false;
  const now = ctx.now();
  for (const member of work) {
    const st = member.stat || await _statOrNull(ctx, member.sourcePath);
    if (!st) return { skip: 'member_missing' };
    if (now - _mtimeOf(st) < ctx.idleMs) return { skip: 'not_idle' };
    member.stat = st;
    total += Number(st.size);
    if (Number(st.size) >= ctx.minBytes) large = true;
  }
  if (!large) return { skip: 'too_small' };
  if (unit.provider === 'claude') {
    const projectDir = _claudeProjectDir(ctx, members);
    if (!projectDir) return { skip: 'outside_projects_root' };
    const known = new Set(members.map((m) => m.sourcePath));
    const onDisk = await _enumerateClaudeUnit(ctx, projectDir, unit.unitId);
    if (onDisk.some((p) => !known.has(p))) return { skip: 'unit_changed' };
  }
  const jsonl = work.filter((m) => /\.jsonl$/.test(m.sourcePath) && (m.memberKind === 'main' || m.memberKind === 'subagent'));
  if (jsonl.length) {
    const cursors = await ctx.store.importCursors(jsonl.map((m) => m.sourcePath));
    for (const member of jsonl) {
      const cursor = cursors && cursors[member.sourcePath];
      if (!cursor || Number(cursor.byteOffset) < Number(member.stat.size)) return { skip: 'not_imported' };
    }
  }
  if (typeof ctx.fsp.statfs === 'function') {
    // The archive (and its temp) always lands on the data dir's filesystem, whatever the provider.
    const fsStat = await ctx.fsp.statfs(ctx.dataDir);
    const free = Number(fsStat.bavail) * Number(fsStat.bsize);
    if (free < 2 * Math.ceil(total / EXPECTED_RATIO) + ctx.reserveBytes) return { skip: 'low_disk' };
  }
  return { work, total };
}

async function _failMember(ctx, unit, track, err) {
  if (track.tmp) await _unlinkIfPresent(ctx, track.tmp).catch((cleanup) => ctx.stats.errors.push({ path: track.tmp, code: cleanup && cleanup.code }));
  if (track.member) {
    const code = (err && err.code) || 'error';
    await ctx.store.applyArchive(_revertChange(ctx, unit, track.member));
  }
}

/**
 * Archive one unit as an additive backup. unit = { unitId, provider, ctmSessionId,
 * members: [{ sourcePath, memberKind }] } (Claude members come from the manifest rows of the unit).
 * Originals are only ever read: no member is moved, modified or deleted.
 * @returns {{ archived: number, bytesIn: number, bytesOut: number, skipped: string, errors: object[] }}
 */
async function archiveUnit(unit, opts = {}) {
  const ctx = _archiveContext(opts);
  const out = { archived: 0, bytesIn: 0, bytesOut: 0, skipped: '', errors: [] };
  const finish = () => { out.errors = ctx.stats.errors.splice(0); return out; };
  if (!ctx.isPrimary) { out.skipped = _skip(ctx, 'not_primary').skipped; return finish(); }
  const members = await _loadMembers(ctx, unit);

  const eligible = await _eligibility(ctx, unit, members);
  if (eligible.skip) { out.skipped = _skip(ctx, eligible.skip).skipped; return finish(); }

  const track = { member: null, tmp: '' };
  try {
    for (const member of eligible.work) {
      track.member = null;
      const row = member.row;
      if (row && row.state === 'archived' && _sameSource(member.stat, row) && await _statOrNull(ctx, row.archive_path)) continue; // finished earlier
      const result = await _archiveMember(ctx, unit, member, track);
      if (result.aborted) {
        await ctx.store.applyArchive(_revertChange(ctx, unit, member));
        _skip(ctx, result.aborted);
        out.skipped = result.aborted;
        return finish();
      }
      member.row = result.row;
      out.archived += 1;
      out.bytesIn += result.bytesIn;
      out.bytesOut += result.bytesOut;
    }
  } catch (err) {
    if (err && err.failpoint) throw err;
    await _failMember(ctx, unit, track, err);
    ctx.stats.errors.push({ path: (track.member && track.member.sourcePath) || unit.unitId, code: (err && err.code) || String((err && err.message) || err) });
  }
  ctx.counters.archived += out.archived;
  ctx.counters.bytesIn += out.bytesIn;
  ctx.counters.bytesOut += out.bytesOut;
  return finish();
}

// ---- scrub --------------------------------------------------------------------------------------

function _framesOf(row) {
  try {
    const frames = JSON.parse(row.frames_json || '[]');
    return Array.isArray(frames) ? frames : [];
  } catch (err) {
    if (err instanceof SyntaxError) return []; // expected: an unreadable frame index fails verification below
    throw err;
  }
}

// Decode + hash an archive once per run, however many rows share it.
function _verifier(ctx) {
  const cache = new Map();
  return (row) => {
    const key = `${row.archive_path}|${row.sha256}`;
    if (!cache.has(key)) {
      cache.set(key, (async () => {
        if (!row.archive_path) return { ok: false, code: 'archive_missing' };
        try {
          await verifyArchive(row.archive_path, _framesOf(row), Number(row.size_bytes), row.sha256);
          return { ok: true };
        } catch (err) {
          if (err && err.code === 'ENOENT') return { ok: false, code: 'archive_missing' };
          if (err && err.code === 'ARCHIVE_VERIFY_FAILED') return { ok: false, code: 'archive_verify_failed' };
          throw err;
        }
      })());
    }
    return cache.get(key);
  };
}

async function _removeEmptyParents(ctx, start, stopAt) {
  let dir = path.dirname(start);
  while (dir !== stopAt && _under(stopAt, dir)) {
    try {
      await ctx.fsp.rmdir(dir);
    } catch (err) {
      if (err && (err.code === 'ENOTEMPTY' || err.code === 'ENOENT' || err.code === 'EEXIST')) return; // expected: still holds other entries
      throw err;
    }
    dir = path.dirname(dir);
  }
}

// Re-verify the least recently verified archives, up to `maxBytes` of archive bytes per run.
async function scrub(opts = {}) {
  const ctx = _archiveContext(opts);
  const maxBytes = Number.isFinite(Number(opts.maxBytes)) && opts.maxBytes !== undefined ? Number(opts.maxBytes) : SCRUB_MAX_BYTES;
  const out = { verified: 0, corrupt: 0, bytes: 0, errors: [] };
  if (!ctx.isPrimary) return out;
  const rows = await ctx.store.listByState({
    states: ['archived', 'original_trashed', 'cold'], orderBy: 'verified', limit: Number(opts.limit) || 500,
  });
  const verify = _verifier(ctx);
  const counted = new Set();
  for (const row of rows) {
    const shared = counted.has(row.archive_path);
    if (!shared && out.verified + out.corrupt > 0 && out.bytes + Number(row.archive_bytes) > maxBytes) break;
    try {
      const verdict = await verify(row);
      if (!shared) { counted.add(row.archive_path); out.bytes += Number(row.archive_bytes); }
      if (verdict.ok) {
        await ctx.store.applyArchive({ upserts: [{ ...row, last_verified_at_ms: ctx.now(), last_error: '' }], deletes: [] });
        out.verified += 1;
      } else {
        await ctx.store.applyArchive({ upserts: [{ ...row, state: 'corrupt', state_changed_at_ms: ctx.now(), last_error: `scrub_${verdict.code}` }], deletes: [] });
        out.corrupt += 1;
      }
    } catch (err) {
      out.errors.push({ path: row.source_path, code: (err && err.code) || String((err && err.message) || err) });
    }
  }
  ctx.counters.verified += out.verified;
  ctx.counters.corrupt += out.corrupt;
  return out;
}

// ---- boot recovery -----------------------------------------------------------------------------

async function _removeTmpFiles(ctx, dir, out) {
  const files = [];
  await _walkFiles(ctx, dir, files);
  for (const file of files) {
    if (!TMP_RE.test(file)) continue;
    if (await _unlinkIfPresent(ctx, file)) out.tmpRemoved += 1;
  }
}

/**
 * Removes `*.zst.tmp-*` leftovers in the archive dirs, deletes rows stuck in `planned`, and repairs rows
 * whose archive went missing (a row is only ever dropped or marked `corrupt`). Never touches an original:
 * An `archived` row whose original is gone is done, not repaired.
 */
async function recoverAtBoot(opts = {}) {
  const ctx = _archiveContext(opts);
  const out = { tmpRemoved: 0, deleted: 0, archiveMissing: 0, errors: [] };
  if (!ctx.isPrimary) return out;
  await _removeTmpFiles(ctx, ctx.archiveRoot, out);
  if (ctx.codexSessionsDir) await _removeTmpFiles(ctx, ctx.codexSessionsDir, out);
  if (ctx.memdaSessionsDir) await _removeTmpFiles(ctx, ctx.memdaSessionsDir, out);

  const now = ctx.now();
  for (const row of await ctx.store.listByState({ states: ['planned'], orderBy: 'changed', limit: 2000 })) {
    await ctx.store.applyArchive({ upserts: [], deletes: [row.source_path] });
    out.deleted += 1;
  }

  const rows = await ctx.store.listByState({ states: ['archived', 'original_trashed'], orderBy: 'changed', limit: 2000 });
  for (const row of rows) {
    try {
      const archive = row.archive_path ? await _statOrNull(ctx, row.archive_path) : null;
      const source = await _statOrNull(ctx, row.source_path);
      if (!archive) {
        out.archiveMissing += 1;
        if (row.state === 'original_trashed') {
          await ctx.store.applyArchive({ upserts: [{ ...row, state: 'corrupt', state_changed_at_ms: now, last_error: 'archive_missing' }], deletes: [] });
        } else if (source) {
          await ctx.store.applyArchive({ upserts: [], deletes: [row.source_path] });
        } else {
          await ctx.store.applyArchive({ upserts: [{ ...row, state: 'corrupt', state_changed_at_ms: now, last_error: 'archive_missing' }], deletes: [] });
        }
      }
    } catch (err) {
      out.errors.push({ path: row.source_path, code: (err && err.code) || String((err && err.message) || err) });
    }
  }
  return out;
}
// ---- candidate discovery and the cycle ---------------------------------------------------------

function _cmpPath(a, b) {
  const x = a.split(path.sep);
  const y = b.split(path.sep);
  for (let i = 0; i < Math.min(x.length, y.length); i += 1) {
    if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  }
  return x.length - y.length;
}

// Files of `dir` after `afterPath` in walk order (components sorted by name), stopping at `limit`.
async function _walkAfter(ctx, dir, afterPath, limit, out) {
  const entries = (await _readdir(ctx, dir)).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    if (out.length >= limit) return;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (afterPath && _cmpPath(afterPath, full) > 0 && !afterPath.startsWith(full + path.sep)) continue;
      await _walkAfter(ctx, full, afterPath, limit, out);
    } else if (entry.isFile() && /\.jsonl$/.test(entry.name)) {
      if (afterPath && _cmpPath(full, afterPath) <= 0) continue;
      out.push(full);
    }
  }
}

const THREAD_ID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

/** Codex rollouts and Memda session files under `root`, at most `limit` files per call, resumable by `afterPath`. */
async function discoverFlatUnits(opts = {}) {
  const ctx = opts._ctx || _context(opts);
  const provider = opts.provider;
  const root = opts.root;
  if (!root || (provider !== 'codex' && provider !== 'memda')) return { units: [], nextAfter: '' };
  const limit = Math.max(1, Number(opts.limit) || 400);
  const files = [];
  await _walkAfter(ctx, root, opts.afterPath || '', limit, files);
  const units = [];
  for (const file of files) {
    const base = path.basename(file);
    const match = provider === 'codex' ? THREAD_ID_RE.exec(base) : null;
    const unitId = match ? match[1] : base.replace(/\.jsonl$/, '');
    const st = await _statOrNull(ctx, file);
    if (!st) continue;
    units.push({ unitId, provider, ctmSessionId: '', members: [{ sourcePath: file, memberKind: 'main' }], mtimeMs: _mtimeOf(st), size: Number(st.size) });
  }
  const ids = units.length ? await ctx.store.ctmSessionIds(units.map((u) => u.unitId)) : {};
  for (const unit of units) unit.ctmSessionId = (ids && ids[unit.unitId]) || '';
  return { units, nextAfter: files.length >= limit ? files[files.length - 1] : '' };
}

const runDigestCycle = (opts = {}) => digestRunner.runDigestCycle({ ...opts, discoverFlatUnits, discoverClaudeUnits });

// A `hot` row (a restored file) past its grace is deleted: the file is a plain file again and is rediscovered
// from disk when it is idle. Inside the grace the row stays and its unit is not archived. Rows in a state no
// code writes any more are deleted without touching a file.
async function _retireRows(ctx) {
  const now = ctx.now();
  const deletes = [];
  const legacy = await ctx.store.listByState({ states: LEGACY_STATES, orderBy: 'changed', limit: 2000 });
  for (const row of legacy) deletes.push(row.source_path);
  const hot = await ctx.store.listByState({ states: ['hot'], olderThanMs: now - RESTORED_GRACE_MS, orderBy: 'changed', limit: 2000 });
  for (const row of hot) if (await _statOrNull(ctx, row.source_path)) deletes.push(row.source_path);
  if (deletes.length) await ctx.store.applyArchive({ upserts: [], deletes });
}

/**
 * One archive run (scheduler job transcript-archive): boot recovery (first run only), the recovery pass,
 * up to `maxUnits` units archived oldest first, and a scrub when `scrub` is set. Every provider's units are
 * discovered from disk (Claude by project directory, Codex and Memda by path), resumable by the cursors
 * `claudeAfter` / `codexAfter` / `memdaAfter`; a unit not idle for the threshold is skipped. Nothing runs
 * while the host is shedding load. Non-primary instances do nothing. Originals are never moved or deleted.
 */
async function runArchiveCycle(opts = {}) {
  const ctx = _archiveContext(opts);
  const result = { ...ctx.counters, skipped: ctx.counters.skipped, errors: [], nextClaudeAfter: '', nextCodexAfter: '', nextMemdaAfter: '', recovered: null, scrubbed: false };
  if (!ctx.isPrimary) { _skip(ctx, 'not_primary'); return result; }
  if (opts.recover) result.recovered = await recoverAtBoot({ ...opts, _ctx: ctx });
  if (ctx.hostShedding) { _skip(ctx, 'host_shedding'); return result; }
  await _retireRows(ctx);
  // Put every original the earlier archiver moved away back BEFORE discovery, so a unit restored here is
  // never re-archived in the same run. Its unit budget is its own constant: the archive pass's `maxUnits`
  // (20 per hour, lib/transcript-guard-job.js) must not throttle a recovery that has thousands of files to
  // put back.
  result.restoredOriginals = await restoreRemovedOriginals({ ...opts, _ctx: ctx, maxUnits: RESTORE_MAX_UNITS });

  const now = ctx.now();
  const maxUnits = Math.max(1, Number(opts.maxUnits) || 20);
  const byUnit = new Map();
  const found = await discoverClaudeUnits({ _ctx: ctx, afterPath: opts.claudeAfter || '', limit: opts.scanLimit });
  result.nextClaudeAfter = found.nextAfter;
  for (const unit of found.units) {
    if (now - unit.mtimeMs < ctx.idleMs) _skip(ctx, 'not_idle');
    else byUnit.set(unit.unitId, unit);
  }
  const candidates = Array.from(byUnit.values());
  for (const [provider, root, after, key] of [
    ['codex', ctx.codexSessionsDir, opts.codexAfter, 'nextCodexAfter'],
    ['memda', ctx.memdaSessionsDir, opts.memdaAfter, 'nextMemdaAfter'],
  ]) {
    const flat = await discoverFlatUnits({ _ctx: ctx, provider, root, afterPath: after || '', limit: opts.scanLimit });
    result[key] = flat.nextAfter;
    for (const unit of flat.units) {
      if (now - unit.mtimeMs < ctx.idleMs) _skip(ctx, 'not_idle');
      else candidates.push(unit);
    }
  }
  candidates.sort((x, y) => x.mtimeMs - y.mtimeMs);

  let archivedUnits = 0;
  for (let i = 0; i < candidates.length; i += 1) {
    const unit = candidates[i];
    if (archivedUnits >= maxUnits) {
      // Candidates left over stay visible to the next run: a provider's cursor does not advance past them.
      for (const left of candidates.slice(i)) {
        if (left.provider === 'claude') result.nextClaudeAfter = opts.claudeAfter || '';
        if (left.provider === 'codex') result.nextCodexAfter = opts.codexAfter || '';
        if (left.provider === 'memda') result.nextMemdaAfter = opts.memdaAfter || '';
      }
      break;
    }
    try {
      const r = await archiveUnit(unit, { ...opts, _ctx: ctx });
      result.errors.push(...r.errors);
      if (r.archived > 0) archivedUnits += 1;
    } catch (err) {
      result.errors.push({ path: unit.unitId, code: (err && err.code) || String((err && err.message) || err) });
    }
  }
  if (opts.scrub) {
    const scrubbed = await scrub({ ...opts, _ctx: ctx, maxBytes: opts.scrubMaxBytes });
    result.errors.push(...scrubbed.errors);
    result.scrubbed = true;
  }
  Object.assign(result, ctx.counters);
  return result;
}

// restore: every member comes back as a plain file. Sources, cheapest first, each verified against
// the row's sha256: the trash entry (link back, then drop its trash name), the archive (decode to a temp
// file in the target dir). Nothing else is deleted; a failed member leaves the others restored. Then the import
// cursors are restamped to the new inode and the row becomes `hot`.

let restoreSeq = 0;
function _restoreError(code, message) {
  return Object.assign(new Error(message || code), { code });
}

// size + sha256 of `p` equal the row's (size only when the row has no digest).
async function _matchesRow(ctx, p, row) {
  const st = await _statOrNull(ctx, p);
  if (!st || Number(st.size) !== Number(row.size_bytes)) return false;
  if (!row.sha256) return true;
  return (await _hashFile(ctx, p)).sha256 === row.sha256;
}

// Decode the archive into a verified temp file next to `target` (not yet linked).
async function _decodeToTemp(ctx, row, target) {
  const frames = _framesOf(row);
  if (!row.archive_path || !frames.length) throw _restoreError('archive_missing');
  restoreSeq += 1;
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.restore-tmp-${process.pid}-${ctx.now()}-${restoreSeq}`);
  const fh = await ctx.fsp.open(tmp, 'wx');
  try {
    const hash = crypto.createHash('sha256');
    let total = 0;
    for (const frame of frames) {
      let got = 0;
      for await (const chunk of decodeFrame(row.archive_path, frame)) {
        hash.update(chunk);
        got += chunk.length;
        await fh.write(chunk);
      }
      if (got !== Number(frame[1])) throw _restoreError('archive_verify_failed', `frame decoded ${got} bytes, expected ${frame[1]}`);
      total += got;
    }
    if (total !== Number(row.size_bytes) || hash.digest('hex') !== row.sha256) throw _restoreError('archive_verify_failed', 'decoded bytes differ from the manifest');
    await fh.sync();
  } catch (err) {
    await fh.close();
    await _unlinkIfPresent(ctx, tmp);
    if (err && err.code === 'ENOENT') throw _restoreError('archive_missing');
    throw err;
  }
  await fh.close();
  return tmp;
}

async function _placeMember(ctx, row) {
  const target = row.source_path;
  await ctx.fsp.mkdir(path.dirname(target), { recursive: true });
  const attempts = [];
  if (row.trash_path && await _statOrNull(ctx, row.trash_path)) attempts.push(async () => {
    if (!await _matchesRow(ctx, row.trash_path, row)) throw _restoreError('trash_mismatch');
    await ctx.fsp.link(row.trash_path, target); // same inode as the trash entry; the trash name is dropped afterwards
    return { how: 'trash', trashPath: row.trash_path };
  });
  if (row.archive_path && row.sha256) attempts.push(async () => {
    const tmp = await _decodeToTemp(ctx, row, target);
    try {
      await ctx.fsp.link(tmp, target);
    } finally {
      await _unlinkIfPresent(ctx, tmp);
    }
    return { how: 'archive' };
  });
  let last = _restoreError(row.state === 'corrupt' ? (row.last_error || 'corrupt') : 'no_source');
  for (const attempt of attempts) {
    try {
      return await attempt();
    } catch (err) {
      if (err && err.code === 'EEXIST') throw _restoreError('target_exists');
      last = err; // HANDLE: the next source is tried; the last error is what a total failure reports
    }
  }
  throw last;
}

async function _trashHasFiles(ctx, p) {
  const st = await ctx.fsp.lstat(p).catch((err) => {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return null;
    throw err;
  });
  if (!st) return false;
  if (!st.isDirectory()) return true;
  const files = [];
  await _walkFiles(ctx, p, files);
  return files.length > 0;
}

// Keep only trash manifest entries that still hold a file; remove empty trash dirs.
async function _pruneTrash(ctx, trashPath) {
  if (!ctx.trashRoot || !_under(ctx.trashRoot, trashPath)) return;
  const manifestPath = path.join(ctx.trashRoot, path.relative(ctx.trashRoot, trashPath).split(path.sep)[0], 'manifest.json');
  let parsed;
  try {
    const st = await ctx.fsp.stat(manifestPath);
    if (Number(st.size) > TRASH_MANIFEST_MAX_BYTES) {
      ctx.stats.errors.push({ path: manifestPath, code: 'trash_manifest_too_large' });
      return;
    }
    parsed = JSON.parse(await ctx.fsp.readFile(manifestPath, 'utf8'));
  } catch (err) {
    if (err && err.code === 'ENOENT') return; // expected: a trash directory without a manifest has nothing to prune
    ctx.stats.errors.push({ path: manifestPath, code: (err && err.code) || 'trash_manifest_unreadable' });
    return;
  }
  const entries = Array.isArray(parsed.entries) ? parsed.entries : [];
  const kept = [];
  for (const entry of entries) if (await _trashHasFiles(ctx, entry.trashPath)) kept.push(entry);
  if (kept.length !== entries.length) {
    const tmp = `${manifestPath}.tmp-${process.pid}-${ctx.now()}`;
    await ctx.fsp.writeFile(tmp, JSON.stringify({ ...parsed, entries: kept, restoredAt: new Date(ctx.now()).toISOString() }, null, 2));
    await ctx.fsp.rename(tmp, manifestPath);
  }
  await _removeEmptyParents(ctx, trashPath, ctx.trashRoot);
}

async function _restoreMember(ctx, row) {
  const target = row.source_path;
  const present = await _statOrNull(ctx, target);
  let how = 'plain';
  let trashPath = '';
  if (present) {
    // A live (hot) file or an unfinished archive attempt stays; any other row adopts the file only when it IS the recorded version.
    if (row.state === 'hot' || row.state === 'planned') return { how, changed: false };
    if (!await _matchesRow(ctx, target, row)) throw _restoreError('target_exists');
  } else {
    ({ how, trashPath = '' } = await _placeMember(ctx, row));
    // `now` (default) is today's behaviour; `recorded` puts the manifest's own source_mtime_ms back so a
    // recovery pass can restore a file exactly as the provider last saw it.
    const when = ctx.restoreMtime === 'recorded' ? new Date(Number(row.source_mtime_ms)) : new Date(ctx.now());
    await ctx.fsp.utimes(target, when, when);
    await _fsyncDir(ctx, path.dirname(target));
  }
  const st = await ctx.fsp.stat(target); // number-valued, as the importer's own stat reports
  const bigint = await ctx.fsp.stat(target, { bigint: true });
  await ctx.store.restampIdentity([{
    path: target, dev: String(st.dev), ino: String(st.ino), size: Number(st.size), mtimeMs: Number(st.mtimeMs),
    provider: row.provider, agentSessionId: row.unit_id, memberKind: row.member_kind,
  }]);
  await ctx.store.applyArchive({
    upserts: [{
      ...row,
      state: 'hot',
      source_dev: String(bigint.dev),
      source_ino: String(bigint.ino),
      source_mtime_ms: Number(bigint.mtimeMs),
      trash_path: trashPath ? '' : row.trash_path,
      state_changed_at_ms: ctx.now(),
      last_error: '',
    }],
    deletes: [],
  });
  if (trashPath) {
    await _unlinkIfPresent(ctx, trashPath);
    await _pruneTrash(ctx, trashPath);
  }
  return { how, changed: how !== 'plain' };
}

/** Restore a unit (id, { unitId } or { sourcePath }); the store needs restampIdentity. Returns
 * { restored: [{path, how}], plain: [path], failed: [{path, code}], skipped } (`plain` = already in place).
 * `opts.mtime` is `'now'` (default; the restored file is stamped with today's time) or `'recorded'` (the
 * row's own source_mtime_ms is put back for both atime and mtime). */
async function restoreUnit(unit, opts = {}) {
  const ctx = _archiveContext(opts);
  ctx.restoreMtime = opts.mtime === 'recorded' ? 'recorded' : 'now';
  const out = { restored: [], plain: [], failed: [], skipped: '' };
  if (!ctx.isPrimary) { out.skipped = 'not_primary'; return out; }
  if (typeof ctx.store.restampIdentity !== 'function') throw new TypeError('transcript archiver: store.restampIdentity is required to restore');
  const input = typeof unit === 'string' ? { unitId: unit } : (unit || {});
  let unitId = String(input.unitId || '');
  if (!unitId && input.sourcePath) {
    const [row] = await ctx.store.readRows([String(input.sourcePath)]);
    unitId = row ? String(row.unit_id) : '';
  }
  const rows = unitId ? await ctx.store.rowsForUnit(unitId) : [];
  if (!rows.length) {
    out.failed.push({ path: String(input.sourcePath || unitId), code: 'no_manifest_rows' });
    return out;
  }
  for (const row of rows) {
    try {
      const result = await _restoreMember(ctx, row);
      if (result.changed) out.restored.push({ path: row.source_path, how: result.how });
      else out.plain.push(row.source_path);
    } catch (err) {
      out.failed.push({ path: row.source_path, code: (err && err.code) || String((err && err.message) || err) });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------
// recovery: put every original the earlier archiver moved away back to its `source_path`.
// ---------------------------------------------------------------------------------------------------

const RESTORE_FLOOR_BYTES = 10 * 1024 * 1024 * 1024; // Never decode into the last bytes of a disk
const RESTORE_MAX_DECODE_BYTES = 4 * 1024 * 1024 * 1024; // Decoded bytes per call
const RESTORE_MAX_UNITS = 200; // Units per call (a trash link-back is cheap)

// Free bytes on the filesystem that will hold the restored file. An absent directory is resolved to its
// nearest existing ancestor: restoreUnit creates the directory (same filesystem, barring a mount point inside
// it), so this is the space the decode actually has. null = nothing on the chain could be read.
async function _freeBytesAt(ctx, dir) {
  let probe = dir;
  for (;;) {
    try {
      const st = await ctx.fsp.statfs(probe);
      return Number(st.bavail) * Number(st.bsize);
    } catch (err) {
      if (!err || (err.code !== 'ENOENT' && err.code !== 'ENOTDIR')) throw err;
    }
    const up = path.dirname(probe);
    if (up === probe) return null;
    probe = up;
  }
}

// `row.archive_path` is provably CTM's own legacy sibling copy of this original -- a `.jsonl.zst` beside
// the source, outside the data dir, named exactly `<source_path>.zst`, holding the bytes the row recorded.
async function _isOwnSiblingArchive(ctx, row) {
  const p = String(row.archive_path || '');
  if (!p.endsWith('.jsonl.zst') || p !== `${row.source_path}.zst`) return false;
  if (_under(ctx.dataDir, p)) return false;
  if (!row.archive_sha256 || !await _statOrNull(ctx, p)) return false;
  try {
    return (await _archiveFileSha(p)) === row.archive_sha256;
  } catch (err) {
    if (err && err.code === 'ENOENT') return false; // expected: gone between the stat and the read
    throw err;
  }
}

// One unit through restoreUnit, with the counters it reports and the sibling cleanup after a verified
// restore. A failed member never changes another member's outcome.
async function _recoverUnit(ctx, unitId, opts, out) {
  let result;
  try {
    result = await restoreUnit({ unitId }, opts);
  } catch (err) {
    out.failed.push({ path: String(unitId), code: (err && err.code) || String((err && err.message) || err) });
    return;
  }
  for (const failure of result.failed) {
    if (failure.code === 'target_exists') out.targetExists.push(failure.path);
    else out.failed.push(failure);
  }
  if (!result.restored.length) return;
  out.restoredUnits += 1;
  out.restoredFiles += result.restored.length;
  const rows = new Map((await ctx.store.rowsForUnit(unitId)).map((r) => [r.source_path, r]));
  for (const entry of result.restored) {
    const row = rows.get(entry.path) || {};
    if (entry.how === 'trash') out.linkedFromTrash += 1;
    else if (entry.how === 'archive') out.decodedBytes += Number(row.size_bytes) || 0;
  }
  for (const entry of result.restored) {
    const row = rows.get(entry.path);
    if (!row || row.state !== 'hot') continue;
    if (!await _isOwnSiblingArchive(ctx, row)) continue;
    // The original is verified back in place, so CTM's own sibling copy has no job left. The row keeps
    // running as a plain `hot` row; the next idle cycle re-archives the unit.
    await _unlinkIfPresent(ctx, row.archive_path);
    await ctx.store.applyArchive({
      upserts: [{ ...row, archive_path: '', archive_bytes: 0, archive_sha256: '', frames_json: '[]' }],
      deletes: [],
    });
  }
}

/**
 * Put every original an older archiver moved away back to its `source_path`, cheapest source first:
 * trash entries are hard-linked back (no extra bytes at all), then `cold` units are decoded newest source
 * first, while the free space left after the decode stays at or above `floorBytes` and the bytes decoded this
 * call stay under `maxDecodeBytes`. An occupied `source_path` is reported in `targetExists` and left alone,
 * with its row, its trash copy and its archive untouched. Primary only: a non-primary instance returns
 * `skipped: 'not_primary'` without making a single filesystem call.
 * @param {object} opts same context as runArchiveCycle (store, dataDir, trashRoot, isPrimary, fs, now, ...)
 *   plus floorBytes / maxDecodeBytes / maxUnits.
 * @returns {{ restoredUnits: number, restoredFiles: number, linkedFromTrash: number, decodedBytes: number,
 *   deferredLowDisk: number, targetExists: string[], failed: {path: string, code: string}[], skipped: string }}
 */
async function restoreRemovedOriginals(opts = {}) {
  const ctx = _archiveContext(opts);
  const floorBytes = Number.isFinite(Number(opts.floorBytes)) && opts.floorBytes !== undefined ? Number(opts.floorBytes) : RESTORE_FLOOR_BYTES;
  const maxDecodeBytes = Number.isFinite(Number(opts.maxDecodeBytes)) && opts.maxDecodeBytes !== undefined ? Number(opts.maxDecodeBytes) : RESTORE_MAX_DECODE_BYTES;
  const maxUnits = Math.max(1, Number(opts.maxUnits) || RESTORE_MAX_UNITS);
  const out = {
    restoredUnits: 0, restoredFiles: 0, linkedFromTrash: 0, decodedBytes: 0, deferredLowDisk: 0,
    targetExists: [], failed: [], skipped: '',
  };
  if (!ctx.isPrimary) { out.skipped = 'not_primary'; return out; }
  const perUnit = { ...opts, _ctx: ctx, mtime: 'recorded' };
  // Phase A: a unit with a trashed original, or a corrupt row that still names a trash copy. Cheapest
  // first -- a link-back costs no bytes -- and oldest state change first.
  const placed = new Set();
  const phaseA = [];
  for (const row of await ctx.store.listByState({ states: ['original_trashed', 'corrupt'], orderBy: 'changed', limit: 2000 })) {
    if (row.state !== 'original_trashed' && !(row.state === 'corrupt' && row.trash_path)) continue;
    if (placed.has(row.unit_id)) continue;
    placed.add(row.unit_id);
    phaseA.push(row.unit_id);
  }
  let done = 0;
  for (const unitId of phaseA) {
    if (done >= maxUnits) break;
    done += 1;
    await _recoverUnit(ctx, unitId, perUnit, out);
  }
  if (done >= maxUnits) return out;
  // Phase B: units whose removed rows are all `cold`, newest source first, and only while the disk
  // keeps `floorBytes` free and this call stays under `maxDecodeBytes`. The byte budget stops only a call
  // that has already decoded something, so a single unit larger than the whole budget still runs -- alone --
  // instead of breaking on every call and stalling every unit behind it (the phase B order is deterministic).
  const phaseB = [];
  for (const row of await ctx.store.listByState({ states: ['cold'], orderBy: 'mtime_desc', limit: 2000 })) {
    if (placed.has(row.unit_id)) continue;
    placed.add(row.unit_id);
    phaseB.push(row.unit_id);
  }
  for (const unitId of phaseB) {
    if (done >= maxUnits) break;
    const rows = await ctx.store.rowsForUnit(unitId);
    if (!rows.length) continue;
    if (rows.some((r) => r.state === 'original_trashed' || (r.state === 'corrupt' && r.trash_path))) continue; // phase A's unit
    let need = 0;
    for (const row of rows) if (!await _statOrNull(ctx, row.source_path)) need += Number(row.size_bytes) || 0;
    if (typeof ctx.fsp.statfs === 'function') {
      const free = await _freeBytesAt(ctx, path.dirname(String(rows[0].source_path)));
      if (free !== null && free - need < floorBytes) { out.deferredLowDisk += 1; break; }
    }
    if (out.decodedBytes > 0 && out.decodedBytes + need > maxDecodeBytes) break;
    done += 1;
    await _recoverUnit(ctx, unitId, perUnit, out);
  }
  return out;
}

module.exports = {
  ARCHIVE_SUBDIR,
  ARCHIVE_ROOT_SUBDIR,
  archiveSubdirFor,
  LEGACY_REMOVED_STATES,
  IDLE_MS,
  MIN_ARCHIVE_BYTES,
  RESTORE_FLOOR_BYTES,
  RESTORE_MAX_DECODE_BYTES,
  RESTORE_MAX_UNITS,
  discoverClaudeUnits,
  discoverFlatUnits,
  archiveUnit,
  TRASH_MANIFEST_MAX_BYTES,
  _pruneTrash,
  scrub,
  recoverAtBoot,
  runArchiveCycle, runDigestCycle,
  restoreUnit,
  restoreRemovedOriginals,
  RESTORED_GRACE_MS,
};
