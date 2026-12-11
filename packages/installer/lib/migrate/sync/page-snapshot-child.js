'use strict';

// The child half of `backupInto` (../backup.js): SQLite's ONLINE BACKUP API copies page i of the source
// to page i of the destination, which is the property a page-delta sync needs of its base snapshot and
// which `VACUUM INTO` cannot give (it renumbers pages). node:sqlite's `backup()` is ASYNCHRONOUS -- it
// returns a promise -- while every snapshot caller in this migrator is synchronous, so the copy runs
// HERE, in a child process the parent waits on with `execFileSync` (backup.js:backupInto).
//
// argv: <this file> <location> <dest>. `location` is the source database: a path, or a `file:` URL with
// `immutable=1` for a cleanly closed WAL database with no sidecar beside it (node:sqlite accepts either,
// and a URL string is passed through exactly as it stands). The connection is READ-ONLY and `rate: -1`
// copies the whole database in one step, so nothing is ever written beside the source.
//
// A failure is reported as the child's own message on stderr and the exit status is non-zero; the parent
// re-throws it, so `NOT_A_DATABASE_RE` (the corruption regex) still classifies a malformed source.

const { DatabaseSync, backup } = require('node:sqlite');

async function main() {
  const [, , location, dest] = process.argv;
  const db = new DatabaseSync(location, { readOnly: true });
  try {
    await backup(db, dest, { rate: -1 });
  } finally {
    db.close();
  }
}

main().catch((error) => {
  // REPORT: the child's whole output is this one line on stderr plus a non-zero exit; the parent
  // backup.js:backupInto) re-throws it as its own failure and classifies it.
  process.stderr.write(`${(error && error.message) || String(error)}\n`);
  process.exitCode = 1;
});
