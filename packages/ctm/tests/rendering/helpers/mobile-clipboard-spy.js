'use strict';

// Moved verbatim from scenarios/mobile-pwa.spec.js (size-frozen spec).
async function installClipboardSpy(page) {
  await page.addInitScript(() => {
    window.__CTM_TEST_COPIED_TEXT = '';
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text) => {
          window.__CTM_TEST_COPIED_TEXT = String(text || '');
        },
      },
    });
  });
}

module.exports = { installClipboardSpy };
