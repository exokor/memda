'use strict';

// Clean fixture: the launch switch is named only in a comment, and the actual spawn carries no
// Chromium launch switch. The lint must NOT flag it.
const { spawn } = require('node:child_process');

// A real browser launch would pass --headless=new and --user-data-dir=<dir> here.
function run() {
  return spawn(process.execPath, ['-e', 'process.exit(0)']);
}

module.exports = { run };
