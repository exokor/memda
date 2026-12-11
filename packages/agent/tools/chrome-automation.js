'use strict';

const CHROME_CANDIDATES = Object.freeze([
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  // Linux: the distro and snap layouts.
  '/usr/bin/google-chrome-stable',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/snap/bin/chromium',
]);

// Memda uses throwaway browser profiles. These switches keep an automated launch out of the
// user's OS keychain and SecurityAgent. They come from one shared constant so
// CTM and Memda cannot drift apart; the
// export name is kept for the existing agent call sites.
const { CHROME_KEYCHAIN_SAFE_ARGS } = require('@memda/shared/chrome-keychain-args');
const CHROME_AUTOMATION_ARGS = CHROME_KEYCHAIN_SAFE_ARGS;

module.exports = { CHROME_AUTOMATION_ARGS, CHROME_CANDIDATES };
