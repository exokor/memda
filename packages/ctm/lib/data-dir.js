'use strict';

// Single canonical data-dir resolver:
// before this there were >=13 reimplementations of this path across
// CTM, several of them reading process.env.HOME directly
// instead of os.homedir() — HOME is unset under launchd, so those sites
// silently resolved to `.memda/data` relative to `undefined`/cwd on a
// freshly booted launchd job. os.homedir() is always safe.
//
// Precedence: CTM_DATA_DIR, then MEMDA_DATA_DIR (memda's own override,
// honored here too so a single override value works for both processes),
// then the default under the user's home directory.
//
// Both names are read through lib/env-flags.js (the ONE sanctioned reader for
// this flag family — see tools/flag-lint.js): the OSS export renames the
// MEMDA_-prefixed name, and a raw `process.env` read here would leave the
// exported tree with a second, unflagged reader of the renamed name.

const os = require('node:os');
const path = require('node:path');
const { strFlag } = require('./env-flags');

function getDataDir() {
  const override = strFlag('CTM_DATA_DIR', '') || strFlag('MEMDA_DATA_DIR', '');
  if (override) return path.resolve(override);
  return path.resolve(os.homedir(), '.memda', 'data');
}

// The un-overridable default location — ignores CTM_DATA_DIR/MEMDA_DATA_DIR.
// Used only where a caller needs to know "what would the default (primary)
// location be" regardless of any override currently in effect (e.g. db.js's
// dev-vs-primary safety check, which must not compare a dev override against
// itself). `homeDir` defaults to os.homedir(); a caller that already knows the
// home it is asking about (server-config.js's cache-scope rule) passes it so
// the answer is about that home, not the process's.
function getDefaultDataDir(homeDir) {
  return path.resolve(homeDir || os.homedir(), '.memda', 'data');
}

module.exports = { getDataDir, getDefaultDataDir };
