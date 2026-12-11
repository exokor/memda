'use strict';

// fixture: a raw browser spawn whose argv is built from literal Chromium launch switches and
// never references the shared constant. The lint must reject it.
const { spawn } = require('node:child_process');

function launch(browserPath, profileDir) {
  const args = [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
  ];
  return spawn(browserPath, args);
}

module.exports = { launch };
