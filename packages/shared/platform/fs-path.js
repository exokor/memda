'use strict';

// The platform seam's path algebra.
//
// Every comparison folds ONE flavor's rules and never the ambient platform: the flavor is an argument
// ('win32' or 'posix').
//
// The rules themselves live ONE time, in the dual-mode client module
// `packages/ctm/public/js/core/fs-path.js`, which the browser loads as a classic script. This
// file re-exports that copy and adds the three helpers that need Node (homeDir, homeEnv, tmpRoot), so
// the server seam and the browser client can never drift apart.
//
// Node core only, plus that one path. The export surface is exactly the sixteen names.

const os = require('node:os');
const path = require('node:path');

// The one require of the browser copy of the path rules. A relative specifier (which the
// export rewrites), never a spelled-out repository path.
// Loaded LAZILY, on the first use of a path rule: Memda reaches this file for homeDir / homeEnv /
// tmpRoot only and must load with no CTM package on disk
// (packages/agent/tests-integration/no-ctm-require.test.js), so requiring the CTM copy at module load
// would make every Memda module that reads the home directory depend on CTM.
let fsPathClientModule = null;
function fsPathClient() {
  if (!fsPathClientModule) fsPathClientModule = require('@memda/ctm/public/js/core/fs-path.js');
  return fsPathClientModule;
}

const WIN32 = 'win32';
const POSIX = 'posix';

function homeDir() {
  return os.homedir();
}

// { HOME, USERPROFILE } for spawning a child with a chosen home on either platform.
function homeEnv(dir) {
  return { HOME: dir, USERPROFILE: dir };
}

// POSIX: os.tmpdir(). win32: a 'tmp' directory under the private root (no /tmp literal).
function tmpRoot({ platform = process.platform, dataDir } = {}) {
  if (platform === WIN32) return path.win32.join(path.win32.resolve(String(dataDir)), 'tmp');
  return os.tmpdir();
}

// The rule functions are wrappers so the CTM copy loads on first call, never at require time.
const rule = (name) => (...args) => fsPathClient()[name](...args);

module.exports = {
  WIN32,
  POSIX,
  pathFlavor: rule('pathFlavor'),
  normalizeForCompare: rule('normalizeForCompare'),
  samePath: rule('samePath'),
  isUnder: rule('isUnder'),
  splitSegments: rule('splitSegments'),
  baseName: rule('baseName'),
  shortenHome: rule('shortenHome'),
  quoteArg: rule('quoteArg'),
  toFileUrlPath: rule('toFileUrlPath'),
  uncertainPathReasons: rule('uncertainPathReasons'),
  msysToWindows: rule('msysToWindows'),
  homeDir,
  homeEnv,
  tmpRoot,
};
