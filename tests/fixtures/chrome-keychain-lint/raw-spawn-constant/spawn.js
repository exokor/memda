'use strict';

// Fixture, fixed: the same raw browser spawn, now taking its switches from the shared constant.
// The lint must accept it.
const { spawn } = require('node:child_process');
const { CHROME_KEYCHAIN_SAFE_ARGS } = require('@memda/shared/chrome-keychain-args');

function launch(browserPath, profileDir) {
  const args = [
    ...CHROME_KEYCHAIN_SAFE_ARGS,
    '--headless=new',
    `--user-data-dir=${profileDir}`,
  ];
  return spawn(browserPath, args);
}

module.exports = { launch };
