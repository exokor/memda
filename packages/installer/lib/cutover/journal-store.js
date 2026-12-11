'use strict';

// The switch's own journal IO, lifted WHOLE out of `cutover/switch.js` (which is at the 1500-line
// file cap) so the switch's step list can grow by one step. Cohesive: every function here reads or writes
// the ONE journal file `<home>/<current home dir>-cutover/switch-journal.json` (the migrator's idiom: tmp
// + fsync + rename, started-before-effect). `switch.js` re-exports all of it, so existing callers are
// unchanged.

const nodePath = require('node:path');

const { CURRENT } = require('../brand');
const { InstallError } = require('../layout');
const serviceUnit = require('../service-unit');

const JOURNAL_SCHEMA = 1;
const JOURNAL_NAME = 'switch-journal.json';

// ALL the driver's own state (this journal, the service manifest, the backups, and archived rolled-back
// journals) lives OUTSIDE the migrator's target root, in the brand-derived SIBLING
// `<home>/<current home dir>-cutover`. The migrator refuses a non-empty target root and tolerates
// only its own `migrate/` (lib/migrate/index.js:781-784), so a journal inside `<home>/<home dir>` made
// every real apply refuse. See service-unit.js CUTOVER_DIR_SUFFIX.
function cutoverDir(home, brand = { current: CURRENT }) {
  return serviceUnit.cutoverDir(home, brand.current);
}

function journalFile(home, brand = { current: CURRENT }) {
  return nodePath.join(cutoverDir(home, brand), JOURNAL_NAME);
}

// The migrator's own journal for this home. Its `rollback` verb is idempotent on that journal, so a
// rollback calls it only when the file exists (a run that died before the migrator ran leaves none).
function migrateJournalPath(home, brand = { current: CURRENT }) {
  return nodePath.join(home, brand.current.homeDirName, 'migrate', 'journal.json');
}

// `data` may be a string OR a Buffer (fs.writeSync takes both). Every call writes a FRESH tmp file
// at `mode` (0600 by default) and renames it over `file`, so the mode is applied at the tmp file's create
// and survives the rename: an existing `file` is REPLACED by the new inode, never truncated in place, so
// its old mode can never stick.
function writeDurable(fs, file, data, mode = 0o600) {
  // The state dir is user-private (0700); the tmp file + rename keeps every write atomic.
  fs.mkdirSync(nodePath.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, 'w', mode);
  try {
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

function readJournal(home, fs, brand) {
  const file = journalFile(home, brand);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return null; // HANDLE: no journal yet -- nothing applied here
    throw error; // RETHROW: EACCES and friends must not read as "no journal"
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    // REPORT: a corrupt journal must not be silently resumed over.
    throw new InstallError(`${file} is not valid JSON; move it aside only if you know this machine has no cutover`);
  }
  if (!data || data.schema !== JOURNAL_SCHEMA || !Array.isArray(data.steps)) {
    throw new InstallError(`${file} was not written by this kit (schema ${data && data.schema})`);
  }
  return data;
}

function writeJournal(home, journal, fs, brand) {
  writeDurable(fs, journalFile(home, brand), `${JSON.stringify(journal, null, 2)}\n`);
  return journal;
}

module.exports = {
  JOURNAL_SCHEMA,
  JOURNAL_NAME,
  cutoverDir,
  journalFile,
  migrateJournalPath,
  writeDurable,
  readJournal,
  writeJournal,
};
