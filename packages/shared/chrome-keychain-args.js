'use strict';
// Chromium switches that keep an automated, throwaway-profile browser off the OS keychain.
// macOS: without them a fresh --user-data-dir makes Chrome create "Chrome Safe Storage" in the
// default keychain; under a redirected HOME there is none and macOS shows "Keychain Not Found".
// Playwright (chromiumSwitches.js) and Puppeteer (ChromeLauncher.js) add both by default; raw spawns must add them.
const CHROME_KEYCHAIN_SAFE_ARGS = Object.freeze(['--use-mock-keychain', '--password-store=basic']);
module.exports = { CHROME_KEYCHAIN_SAFE_ARGS };
