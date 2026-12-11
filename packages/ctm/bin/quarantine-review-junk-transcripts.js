#!/usr/bin/env node
'use strict';

// Finds Memda transcripts leaked by the (now-fixed) old coding tests --
// temp-dir cwd + fake model + not referenced by any CTM session -- and, ONLY on explicit
// user approval, moves them into the existing transcript trash via the ONE sanctioned
// mover, lib/session-transcript-trash.js's trashSessionArtifacts(). This script itself
// NEVER calls fs.unlink/fs.rm/fs.rmSync/fs.unlinkSync on a transcript; --dry-run (the
// default) only reads and reports, --apply only delegates the actual move.
//
// Selection predicate (all three required):
//   1. first line of the .jsonl is a `session_meta` record whose `cwd` is REJECTED by
//      admitReviewRepo() with reason 'temp' or 'scratch' (lib/review-repo-admission.js).
//   2. String(modelId||model).startsWith('fake').
//   3. the session id (basename minus .jsonl) is not referenced by the CTM DB's
//      sessions/ctm_sessions/agent_sessions tables (a hit in ANY of them counts as
//      referenced -- the domain-split may have moved rows out of the legacy `sessions`
//      table into `ctm_sessions`/`agent_sessions`, and this tool must not assume which
//      shape a given host is on).
//
// Only the FIRST LINE of each file is read (readFirstLineSync, bounded), never the
// whole transcript -- some of these files can be large.

const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const db = require('../db');
const { getDataDir } = require('../lib/data-dir');
const { resolveDomainDbPath } = require('../lib/domain-db-paths');
const { admitReviewRepo, defaultAdmissionEnv } = require('../lib/review-repo-admission');
const { trashSessionArtifacts } = require('../lib/session-transcript-trash');

const JSONL_EXT = '.jsonl';

function defaultSessionsDirs() {
  const home = os.homedir();
  return [
    path.join(home, '.memda', 'live-data', 'sessions'),
    path.join(home, '.memda', 'sessions'),
  ];
}

function defaultCtmDbPath() {
  return path.join(getDataDir(), db.CTM_DB_FILENAME);
}

// mkdtempPrefix(cwd) -> the cwd's mkdtemp-created directory name with its trailing
// 6-char random suffix stripped, plus any subpath under it (e.g. a leaked coding test's
// `.../T/memda-coding-provider-error-XXXXXX/repo` -> `memda-coding-provider-error/repo`).
// Display/grouping only -- never used by the selection predicate itself.
function mkdtempPrefix(cwd) {
  const raw = String(cwd || '');
  if (!raw) return '(no-cwd)';
  const segments = raw.split('/').filter(Boolean);
  for (let i = segments.length - 1; i >= 0; i--) {
    const m = /^(.+)-[A-Za-z0-9]{6}$/.exec(segments[i]);
    if (m) {
      const rest = segments.slice(i + 1).join('/');
      return rest ? `${m[1]}/${rest}` : m[1];
    }
  }
  return segments[segments.length - 1] || raw;
}

function summarizeByPrefix(candidates) {
  const byPrefix = {};
  for (const candidate of candidates) {
    const prefix = mkdtempPrefix(candidate.cwd);
    byPrefix[prefix] = (byPrefix[prefix] || 0) + 1;
  }
  return { byPrefix, total: candidates.length };
}

// Reads at most maxBytes of filePath and returns everything before the first '\n' (or
// the whole capped read, if no newline was found within the cap). Sync fs is fine here
// -- bin/ scripts run off the request/response main thread main-thread-lint governs, and
// this is a bounded, one-shot-per-file read, not a hot loop.
function readFirstLineSync(filePath, maxBytes = 65536) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const chunkSize = 8192;
    const chunk = Buffer.alloc(chunkSize);
    let data = Buffer.alloc(0);
    for (;;) {
      const bytesRead = fs.readSync(fd, chunk, 0, chunkSize, null);
      if (bytesRead === 0) break;
      data = Buffer.concat([data, chunk.subarray(0, bytesRead)]);
      if (data.includes(10) || data.length >= maxBytes) break;
    }
    const newlineIndex = data.indexOf(10);
    const lineBuf = newlineIndex >= 0 ? data.subarray(0, newlineIndex) : data;
    return lineBuf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function tableExists(dbHandle, name) {
  try {
    return !!dbHandle.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?").get(name);
  } catch {
    return false; /* expected: a fixture/older db may lack sqlite_master access under readonly */
  }
}

function collectIds(dbHandle, table, columns, outSet) {
  if (!dbHandle || !tableExists(dbHandle, table)) return;
  let rows;
  try {
    rows = dbHandle.prepare(`SELECT ${columns.join(', ')} FROM ${table}`).all();
  } catch {
    return; /* expected: a column in this list may not exist on an older schema */
  }
  for (const row of rows) {
    for (const col of columns) {
      if (row[col]) outSet.add(String(row[col]));
    }
  }
}

// Opens the CTM DB (and, if the domain split has it elsewhere, the 'core' sibling)
// READ-ONLY -- never db.initDb(), never a write -- and builds the set of every session id
// referenced by the legacy `sessions` table or the split `ctm_sessions`/`agent_sessions`
// tables (a hit in any counts as referenced). Missing db files/tables are tolerated: an
// unreadable CTM DB means "nothing is referenced", never a hard failure of the sweep.
function buildReferencedIdChecker(ctmDbPathArg) {
  const ctmDbPath = ctmDbPathArg || defaultCtmDbPath();
  const referenced = new Set();
  let mainDatabase = null;
  let coreDatabase = null;
  if (fs.existsSync(ctmDbPath)) {
    mainDatabase = new Database(ctmDbPath, { readonly: true, fileMustExist: true });
    let coreFlipped = false;
    try {
      const row = mainDatabase.prepare('SELECT value FROM settings WHERE key = ?').get('domain_routing_flip:core');
      coreFlipped = !!row && JSON.parse(row.value) === 'flipped';
    } catch {
      coreFlipped = false; /* expected: no settings table/row on this db shape */
    }
    const corePath = resolveDomainDbPath('core', ctmDbPath, { flipped: coreFlipped });
    if (path.resolve(corePath) === path.resolve(ctmDbPath)) {
      coreDatabase = mainDatabase;
    } else if (fs.existsSync(corePath)) {
      coreDatabase = new Database(corePath, { readonly: true, fileMustExist: true });
    }
    collectIds(mainDatabase, 'sessions', ['id', 'agent_session_id'], referenced);
    collectIds(coreDatabase, 'ctm_sessions', ['id'], referenced);
    collectIds(coreDatabase, 'agent_sessions', ['agent_session_id', 'ctm_session_id'], referenced);
  }
  return {
    isReferenced: (id) => referenced.has(id),
    referencedCount: referenced.size,
    close() {
      if (coreDatabase && coreDatabase !== mainDatabase) {
        try { coreDatabase.close(); } catch { /* expected: best-effort close on shutdown */ }
      }
      if (mainDatabase) {
        try { mainDatabase.close(); } catch { /* expected: best-effort close on shutdown */ }
      }
    },
  };
}

// selectCandidates -- the pure predicate driver. `files` is a list of candidate .jsonl
// paths; `readFirstLine`, `admitReviewRepo`/`admissionEnv`, and `isReferenced` are all
// injected so this is unit-testable without touching real disk/DB state.
async function selectCandidates({ files, readFirstLine, admitReviewRepo: admit, admissionEnv, isReferenced }) {
  const excluded = { malformed: 0, notSessionMeta: 0, cwdNotJunk: 0, modelNotFake: 0, referenced: 0 };
  const candidates = [];
  let scanned = 0;
  for (const filePath of files) {
    const base = path.basename(filePath);
    if (!base.endsWith(JSONL_EXT)) continue; // not a transcript candidate at all
    scanned++;
    const sessionId = base.slice(0, base.length - JSONL_EXT.length);
    let line;
    try {
      line = await readFirstLine(filePath);
    } catch {
      excluded.malformed++;
      continue; /* expected: an unreadable/vanished file is treated as malformed for this sweep */
    }
    let meta;
    try {
      meta = JSON.parse(line);
    } catch {
      excluded.malformed++;
      continue; /* expected: a truncated/corrupt first line is not a session_meta we can trust */
    }
    if (!meta || typeof meta !== 'object' || meta.type !== 'session_meta') {
      excluded.notSessionMeta++;
      continue;
    }
    const admission = admit(String(meta.cwd || ''), admissionEnv);
    const cwdJunk = !admission.ok && (admission.reason === 'temp' || admission.reason === 'scratch');
    if (!cwdJunk) {
      excluded.cwdNotJunk++;
      continue;
    }
    const modelId = String(meta.modelId || meta.model || '');
    if (!modelId.startsWith('fake')) {
      excluded.modelNotFake++;
      continue;
    }
    if (isReferenced(sessionId)) {
      excluded.referenced++;
      continue;
    }
    candidates.push({ filePath, sessionId, cwd: meta.cwd || '', modelId, admissionReason: admission.reason });
  }
  return { candidates, excluded, total: scanned };
}

function parseArgs(argv) {
  const args = argv.slice();
  const sessionsDirs = [];
  let out;
  let fromList = null;
  let iApproved = false;
  let apply = false;
  let ctmDb = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--sessions-dir') { sessionsDirs.push(args[++i]); }
    else if (a === '--out') { out = args[++i]; }
    else if (a === '--from-list') { fromList = args[++i]; }
    else if (a === '--i-approved') { iApproved = true; }
    else if (a === '--apply') { apply = true; }
    else if (a === '--dry-run') { /* default mode; explicit flag is a no-op */ }
    else if (a === '--ctm-db') { ctmDb = args[++i]; }
    else { throw new Error(`quarantine-review-junk-transcripts: unrecognized argument: ${a}`); }
  }
  const mode = apply ? 'apply' : 'dry-run';
  if (mode === 'apply' && (!fromList || !iApproved)) {
    const err = new Error('--apply requires BOTH --from-list <file> AND --i-approved');
    err.code = 'APPLY_REQUIRES_APPROVAL';
    throw err;
  }
  const resolvedSessionsDirs = sessionsDirs.length > 0 ? sessionsDirs : defaultSessionsDirs();
  const resolvedOut = mode === 'dry-run' ? (out || path.join(os.tmpdir(), 'review-junk-candidates.txt')) : out;
  return { mode, sessionsDirs: resolvedSessionsDirs, out: resolvedOut, fromList, iApproved, ctmDb };
}

async function listJsonlFiles(dirs) {
  const files = [];
  for (const dir of dirs) {
    let entries;
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue; /* expected: a configured sessions dir may not exist on this host */
    }
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith(JSONL_EXT)) files.push(path.join(dir, entry.name));
    }
  }
  return files;
}

async function readListFile(filePath) {
  const raw = await fs.promises.readFile(filePath, 'utf8');
  return raw.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
}

// Only the `.jsonl` itself was ever passed to trashSessionArtifacts, leaving sidecars
// (`<id>.jsonl.append-lock.sqlite`, `<id>.jsonl.cursor.json`, `<id>.jsonl.bak`) and the
// `<id>/` session dir behind -- mirrors server.js's _deleteSessionArtifacts (~25252-25270),
// which adds `.bak` and the session dir, and goes further to cover every sidecar actually
// written next to a transcript. fs.promises only (main-thread-lint forbids sync fs in lib/;
// this file isn't lib/, but stays consistent with the rest of this module).
async function _siblingArtifactPaths(filePath) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath); // `<id>.jsonl`
  const sessionDirName = base.slice(0, -JSONL_EXT.length); // `<id>`
  let entries;
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return []; /* expected: the dir vanished between selection and apply */
  }
  const siblings = [];
  for (const entry of entries) {
    if (entry.name === base) continue; // the transcript itself, already in the paths list
    if (entry.name === sessionDirName || entry.name.startsWith(`${base}.`)) {
      siblings.push(path.join(dir, entry.name));
    }
  }
  return siblings;
}

async function runDryRun(args, admissionEnv, referencedChecker) {
  const files = await listJsonlFiles(args.sessionsDirs);
  const { candidates, excluded, total } = await selectCandidates({
    files,
    readFirstLine: (p) => readFirstLineSync(p),
    admitReviewRepo,
    admissionEnv,
    isReferenced: referencedChecker.isReferenced,
  });
  const summary = summarizeByPrefix(candidates);
  // Report-only -- count what --apply would additionally move, without touching disk.
  const sidecarLists = await Promise.all(candidates.map((c) => _siblingArtifactPaths(c.filePath)));
  const sidecarCount = sidecarLists.reduce((sum, list) => sum + list.length, 0);
  const header = [
    '# review-junk-candidates dry-run',
    `# generated: ${new Date().toISOString()}`,
    "# predicate: cwd rejected by admitReviewRepo (reason temp|scratch) AND modelId/model startsWith 'fake' AND session id not referenced in CTM sessions/ctm_sessions/agent_sessions",
    `# sessions-dirs: ${args.sessionsDirs.join(', ')}`,
    `# ctm-db: ${args.ctmDb || defaultCtmDbPath()}`,
    `# total-scanned: ${total}`,
    `# candidates: ${candidates.length}`,
    `# sidecars: ${sidecarCount}`,
  ].join('\n');
  const body = candidates.map((c) => c.filePath).join('\n');
  await fs.promises.mkdir(path.dirname(path.resolve(args.out)), { recursive: true });
  await fs.promises.writeFile(args.out, `${header}\n${body}${body ? '\n' : ''}`);
  const report = {
    ok: true,
    mode: 'dry-run',
    total,
    candidateCount: candidates.length,
    sidecars: sidecarCount,
    excluded,
    byPrefix: summary.byPrefix,
    out: path.resolve(args.out),
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  return report;
}

async function runApply(args, admissionEnv, referencedChecker) {
  const listedPaths = await readListFile(args.fromList);
  const { candidates, excluded } = await selectCandidates({
    files: listedPaths,
    readFirstLine: (p) => readFirstLineSync(p),
    admitReviewRepo,
    admissionEnv,
    isReferenced: referencedChecker.isReferenced,
  });
  const selectedPaths = new Set(candidates.map((c) => c.filePath));
  const skippedStale = listedPaths.filter((p) => !selectedPaths.has(p));
  // Parity with server.js's SESSION_TRANSCRIPT_TRASH_ROOT (path.join(CONFIG_DIR,
  // 'transcript-trash'), CONFIG_DIR = lib/data-dir.js's getDataDir()): derive the trash
  // root from the CTM DB path this tool already resolves, not from sessionsDirs, so a
  // tool-quarantined transcript lands where findTrashedTranscript() (lib/launch-plan-
  // worker.js) actually looks. In production ctmDbPath = defaultCtmDbPath() =
  // getDataDir()/CTM_DB_FILENAME, landing on the exact same directory as server.js; under
  // test, --ctm-db <fixture> keeps this inside the mkdtemp fixture.
  const ctmDbPath = args.ctmDb || defaultCtmDbPath();
  const trashRoot = path.join(path.dirname(ctmDbPath), 'transcript-trash');
  // Sweep sidecars (`.bak`, `.cursor.json`, `.append-lock.sqlite`, the `<id>/` dir) next
  // to each selected transcript into the SAME trashSessionArtifacts call, so they land in the
  // same manifest.json/trash dir as their transcript instead of being left behind.
  const sidecarLists = await Promise.all(candidates.map((c) => _siblingArtifactPaths(c.filePath)));
  const sidecarPaths = sidecarLists.flat();
  const result = await trashSessionArtifacts({
    paths: [...candidates.map((c) => c.filePath), ...sidecarPaths],
    roots: args.sessionsDirs,
    reason: 'review-hub-junk-quarantine',
    isPrimary: true,
    trashRoot,
  });
  const report = {
    ok: true,
    mode: 'apply',
    requested: listedPaths.length,
    revalidated: candidates.length,
    skippedStale,
    reValidationExcluded: excluded,
    sidecars: sidecarPaths.length,
    trashed: result.trashed,
    kept: result.kept,
    manifestEntries: result.entries.length,
    trashRoot,
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  return report;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  // gitFacts is only consulted once a cwd has already cleared every temp/scratch/
  // dependency-dir/hidden check -- at that point its admission (ok or not-git) can no
  // longer be 'temp'/'scratch', so this tool's predicate does not care about the answer.
  // A no-op stub avoids spawning `git` for every candidate.
  const admissionEnv = {
    ...defaultAdmissionEnv(),
    realpath: (p) => p,
    gitFacts: () => ({ toplevel: null, gitDir: null, commonDir: null }),
  };
  const referencedChecker = buildReferencedIdChecker(args.ctmDb);
  try {
    if (args.mode === 'dry-run') return await runDryRun(args, admissionEnv, referencedChecker);
    return await runApply(args, admissionEnv, referencedChecker);
  } finally {
    referencedChecker.close();
  }
}

module.exports = {
  parseArgs,
  selectCandidates,
  summarizeByPrefix,
  mkdtempPrefix,
  buildReferencedIdChecker,
  readFirstLineSync,
  runDryRun,
  runApply,
};

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write((error && error.stack) || String(error));
    process.stderr.write('\n');
    process.exitCode = error && error.code === 'APPLY_REQUIRES_APPROVAL' ? 2 : 1;
  });
}
