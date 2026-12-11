'use strict';

// The per-run IMPACT RECORD, kept out of db/parts/16-create-backup.js so that file
// stays under its line cap. One line per backup run, on EVERY exit — a completed set, a set the
// finalizer discarded, the client's worker-timeout/exit discard, and a run that fails quick_check —
// carrying the bytes each member ended up as, their total, the wall-clock duration, and the
// `/proc/pressure/io` `some`/`full` avg10 readings taken before the copy began and after it ended.
// `CTM_BACKUP_IMPACT_RECORD=0` runs today's silent path (one boolFlag read, no PSI read, no stat).
//
// The PSI read is NOT re-implemented here: it reuses packages/shared/platform/main-thread-evidence.js's
// `readProc`/`parsePsi`. `readProc` takes the read function as an argument, so this file spells
// `fs.readFileSync` with NO call parentheses and adds no main-thread-lint sync-api site. The set's
// members are supplied by the backup module through `configure({ membersOf })`; the one place that
// DECIDES which names are a set's members is `setMemberNames` below (pure), which the backup module
// feeds a directory reading — so this module still adds no main-thread sync-api site of its own.

const fs = require('fs');
const { PROC_ROOT } = require('@memda/shared/platform/procfs.js');
const { readProc, parsePsi } = require('@memda/shared/platform/main-thread-evidence');
const envFlags = require('./env-flags');

const PSI_IO_PATH = `${PROC_ROOT}/pressure/io`;

/** True unless `CTM_BACKUP_IMPACT_RECORD` is a falsy token (0/false/no/off). Default ON. */
function enabled() {
  return envFlags.boolFlag('CTM_BACKUP_IMPACT_RECORD', true);
}

// `some`/`full` avg10 (percent) from the kernel's PSI io file, or null when the file is absent
// (macOS has no /proc) or unreadable. A missing pressure file must never fail a backup, so
// readProc/parsePsi report rather than throw — `psiField` renders null as `psi: unavailable`.
function readPsiIo() {
  const raw = readProc(fs.readFileSync, PSI_IO_PATH);
  if (raw == null) return null;
  const some = parsePsi(raw, 'some');
  const full = parsePsi(raw, 'full');
  return some == null || full == null ? null : { some, full };
}

function psiField(name, psi) {
  return psi ? `${name}=some=${psi.some} full=${psi.full}` : `${name}=psi: unavailable`;
}

// Every artifact kind a backup set can carry (mirrors ARTIFACT_RE, lib/backup-set-completeness.js).
const BACKUP_SET_KINDS = Object.freeze(['task-manager', 'core', 'telemetry', 'images']);

// The names in `names` that belong to the set named by `<ts><tag>`, of ANY kind and form (.db,
// .db.gz, .tar.gz, plus a stray -journal/-wal/-shm sidecar). Matched by the exact `<kind>-<ts><tag>.`
// prefix plus a known artifact tail — never a bare substring, so a different set whose tag merely
// starts the same (`-daily` vs `-daily2`) is never touched. Pure: the CALLER owns the directory read
// (db/parts/16-create-backup.js keeps its `readdirSync` site), so this module adds no sync-api site.
function setMemberNames(names, ts, tag) {
  if (!ts) return [];
  const list = Array.isArray(names) ? names : [];
  const prefix = `${ts}${tag || ''}.`;
  const tailRe = /^(?:db|db\.gz|tar\.gz)(?:-(?:journal|wal|shm))?$/;
  const out = [];
  for (const name of list) {
    const kind = BACKUP_SET_KINDS.find((k) => name.startsWith(`${k}-`));
    if (!kind) continue;
    const rest = name.slice(kind.length + 1);
    if (!rest.startsWith(prefix)) continue;
    if (!tailRe.test(rest.slice(prefix.length))) continue;
    out.push(name);
  }
  return out;
}

// Members of the set, supplied by the backup module — it owns the backup dir and the set-naming
// rule. The default returns nothing, so this module is inert until configured.
let _membersOf = () => [];

// The reader behind the seam: production reads the kernel file, a test substitutes a reading (or a
// null for the absent-file case) without needing a machine that has /proc.
let _psiReader = readPsiIo;
const _log = (...args) => console.error(...args);

// One run at a time (the client serializes runs via its in-flight guard), so a single slot is the
// whole state. Set on the thread the copy starts on; null between runs.
let _run = null;

function configure({ membersOf } = {}) {
  if (typeof membersOf === 'function') _membersOf = membersOf;
  return module.exports;
}

// Test seam: install a PSI reader (or reset to the real one) and drop any half-recorded run.
function setTestSeams(seams = {}) {
  _psiReader = typeof seams.psiReader === 'function' ? seams.psiReader : readPsiIo;
  _run = null; // a seam change never leaves a half-recorded run behind
  return _psiReader;
}

function begin() {
  _run = enabled() ? { startedAt: Date.now(), psiBefore: _psiReader() } : null;
}

// The run's start time. The worker owns the run state, but the client's timeout/exit discard runs on
// MAIN — so fall back to the set's own `<ts>` stamp, which every path derives from the same clock
// and which names exactly that set. `unknown` beats a fabricated 0.
function startedAtMs(ts, run) {
  if (run) return run.startedAt;
  const parsed = Date.parse(`${String(ts || '').replace(/T(\d{2})-(\d{2})-(\d{2})$/, 'T$1:$2:$3')}Z`);
  return Number.isFinite(parsed) ? parsed : null;
}

// Emit the run's impact line and clear the slot. Members come from `_membersOf`, read the same way
// the discard/sweep paths read them, so what is reported is what actually landed — including on the
// discard path, which therefore calls this BEFORE it unlinks the set.
function emit(ts, tag, outcome) {
  if (!enabled()) return;
  const run = _run;
  _run = null;
  const startedAt = startedAtMs(ts, run);
  const durationMs = startedAt == null ? 'unknown' : Math.max(0, Date.now() - startedAt);
  const members = [];
  let totalBytes = 0;
  for (const { name, bytes } of _membersOf(ts, tag)) {
    members.push(`${name}:${bytes}`);
    totalBytes += bytes;
  }
  _log('[db] backup impact'
    + ` set=${ts}${tag || ''} outcome=${outcome} durationMs=${durationMs}`
    + ` totalBytes=${totalBytes} memberCount=${members.length} members=${members.join(',') || 'none'}`
    + ` ${psiField('psi_before', run ? run.psiBefore : null)} ${psiField('psi_after', _psiReader())}`);
}

module.exports = {
  PSI_IO_PATH,
  BACKUP_SET_KINDS,
  setMemberNames,
  enabled,
  readPsiIo,
  psiField,
  configure,
  setTestSeams,
  begin,
  startedAtMs,
  emit,
};
