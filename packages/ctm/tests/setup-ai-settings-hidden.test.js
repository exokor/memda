'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const publicIndex = path.join(__dirname, '..', 'public', 'index.html');
const setupJs = path.join(__dirname, '..', 'public', 'js', 'setup.js');

describe('settings AI tab retirement', () => {
  it('opens Settings on Integrations instead of the legacy AI provider editor', () => {
    const html = fs.readFileSync(publicIndex, 'utf8');

    assert.match(
      html,
      /<button class="setup-tab active" data-tab="integrations"[^>]*>Integrations<\/button>/,
    );
    assert.doesNotMatch(html, /class="setup-tab active" data-tab="provider"/);
    assert.match(
      html,
      /<div class="setup-section" id="setup-section-provider" style="display:none;">/,
    );
    assert.match(
      html,
      /<div class="setup-section" id="setup-section-integrations">/,
    );
  });

  it('redirects stale provider-tab state back to Integrations', () => {
    const js = fs.readFileSync(setupJs, 'utf8');

    assert.match(js, /var _activeSetupTab = 'integrations';/);
    assert.match(js, /var _retiredSetupTabs = new Set\(\['provider'\]\);/);
    assert.match(js, /_retiredSetupTabs\.has\(target\)\) target = 'integrations';/);
  });
});
