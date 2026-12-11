'use strict';

// fixture: `ignoreDefaultArgs: true` throws away the library's own keychain-switch defaults.
// The lint must reject it.
async function launch(puppeteer) {
  return puppeteer.launch({
    ignoreDefaultArgs: true,
    args: ['--hide-scrollbars'],
  });
}

module.exports = { launch };
