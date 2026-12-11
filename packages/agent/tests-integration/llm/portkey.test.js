'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

const {
  buildPortkeyHeaders,
  connectionKind,
  defaultPortkeyBaseUrl,
  isPortkeyProviderConfig,
  parseCustomHeaders,
  routeLabel,
  portkeyKeyFingerprint,
  portkeyHostKey,
  portkeyKeyMasked,
} = require('../../llm/portkey');

describe('Portkey helpers', () => {
  it('uses one default base URL for every provider type', () => {
    assert.equal(defaultPortkeyBaseUrl('openai'), 'https://api.portkey.ai/v1');
    assert.equal(defaultPortkeyBaseUrl('anthropic'), 'https://api.portkey.ai/v1');
    assert.equal(defaultPortkeyBaseUrl('anything-else'), 'https://api.portkey.ai/v1');
  });

  it('builds normalized Portkey headers from focused fields', () => {
    assert.deepEqual(buildPortkeyHeaders({
      apiKey: 'unit-portkey-key',
      providerSlug: '@openai-prod',
      configId: 'cfg-prod',
      headers: { 'X-Portkey-Trace-Id': 'trace-1' },
    }), {
      'x-portkey-trace-id': 'trace-1',
      'x-portkey-api-key': 'unit-portkey-key',
      'x-portkey-provider': '@openai-prod',
      'x-portkey-config': 'cfg-prod',
    });
  });

  it('detects Portkey connection metadata without changing provider runtime', () => {
    const headers = parseCustomHeaders('x-portkey-api-key: unit-portkey-key\nx-portkey-provider: @anthropic-prod');
    assert.equal(connectionKind({ baseUrl: 'https://api.portkey.ai', customHeaders: headers }), 'portkey');
    assert.equal(isPortkeyProviderConfig({ baseUrl: 'https://api.portkey.ai/v1' }), true);
    assert.equal(routeLabel({
      provider_name: 'OpenAI via Portkey',
      provider_type: 'openai',
      base_url: 'https://api.portkey.ai/v1',
    }), 'OpenAI via Portkey · Portkey');
  });

  // Identity primitives.
  it('fingerprints a Portkey API key as 12 lowercase hex chars, trim-insensitive, empty for empty', () => {
    const fp = portkeyKeyFingerprint('a');
    assert.equal(fp.length, 12);
    assert.match(fp, /^[0-9a-f]{12}$/);
    assert.equal(portkeyKeyFingerprint(' k '), portkeyKeyFingerprint('k'));
    assert.equal(portkeyKeyFingerprint(''), '');
  });

  it('normalizes a Portkey base URL into a host key regardless of case/trailing slash', () => {
    assert.equal(portkeyHostKey('https://h/v1'), portkeyHostKey('https://H/v1/'));
    assert.equal(portkeyHostKey('https://h/v1'), 'https://h/v1');
  });

  it('masks a Portkey API key to the last 4 chars, empty for empty', () => {
    assert.equal(portkeyKeyMasked('abcd1234wxyz'), '••••wxyz');
    assert.equal(portkeyKeyMasked(''), '');
  });
});

describe('portkeyMetadataWithUsage', () => {
  const { portkeyMetadataWithUsage } = require('../../llm/portkey');
  it('merges feature and role into an existing JSON header, keeping stored keys', () => {
    const out = JSON.parse(portkeyMetadataWithUsage('{"env":"prod"}', { feature: 'think', role: 'background' }));
    assert.deepEqual(out, { env: 'prod', feature: 'think', role: 'background' });
  });
  it('treats an empty or invalid header as an empty object and never throws', () => {
    assert.deepEqual(JSON.parse(portkeyMetadataWithUsage(undefined, { feature: 'f' })), { feature: 'f' });
    assert.deepEqual(JSON.parse(portkeyMetadataWithUsage('not json', { role: 'r' })), { role: 'r' });
    assert.deepEqual(JSON.parse(portkeyMetadataWithUsage('[1,2]', { role: 'r' })), { role: 'r' });
  });
  it('cuts each value to 128 characters', () => {
    const out = JSON.parse(portkeyMetadataWithUsage('', { feature: 'x'.repeat(300) }));
    assert.equal(out.feature.length, 128);
  });
  it('does not overwrite an existing key of the same name', () => {
    const out = JSON.parse(portkeyMetadataWithUsage('{"feature":"stored"}', { feature: 'think', role: 'background' }));
    assert.equal(out.feature, 'stored');
    assert.equal(out.role, 'background');
  });
  it('returns the input unchanged when the context has neither key', () => {
    assert.equal(portkeyMetadataWithUsage('{"a":"b"}', {}), '{"a":"b"}');
    assert.equal(portkeyMetadataWithUsage('{"a":"b"}', null), '{"a":"b"}');
    assert.equal(portkeyMetadataWithUsage(undefined, {}), undefined);
  });
});

// The five
// pure per-row markers moved into the shared leaf, and llm/portkey.js must re-export the leaf
// rather than keep a drifting copy -- packages/shared/storage/pg-backend.js reads the SAME module for its
// route ranking. The former byte-identical standalone Memda mirror (packages/agent/shared/portkey-config.js)
// was removed; memda now requires packages/shared/portkey-config.js directly, so
// there is only one layout left to classify through.
describe('shared Portkey classification leaf', () => {
  const ROOT = path.resolve(__dirname, '..', '..', '..', '..');
  const canonical = require('@memda/shared/portkey-config');
  const vendored = require('@memda/shared/portkey-config');
  const llm = require('../../llm/portkey');
  const MARKERS = [
    'normalizeHeaderMap',
    'parseCustomHeaders',
    'isPortkeyBaseUrl',
    'isPortkeyHeaders',
    'isPortkeyProviderConfig',
  ];

  it('has no vendored portkey-config twin', () => {
    const vendoredPath = path.join(ROOT, 'memda', 'shared', 'portkey-config.js');
    assert.equal(
      fs.existsSync(vendoredPath),
      false,
      'packages/agent/shared/portkey-config.js was removed and must not return as a '
      + 'vendored duplicate -- memda requires packages/shared/portkey-config.js directly now',
    );
  });

  it('re-exports the vendored leaf from llm/portkey.js instead of copying it', () => {
    for (const name of MARKERS) {
      assert.equal(typeof llm[name], 'function', `llm/portkey.js must export ${name}`);
      assert.equal(llm[name], vendored[name], `${name} must be the shared leaf's own function`);
    }
  });

  it('classifies base-URL, custom-header and direct rows identically in both layouts', () => {
    const rows = [
      ['portkey base url', { baseUrl: 'https://api.portkey.ai/v1' }, true],
      ['portkey base url (bare host)', { base_url: 'https://api.portkey.ai' }, true],
      ['portkey api-key header (parsed)', { customHeaders: { 'X-Portkey-Api-Key': 'k' } }, true],
      ['portkey provider header (string)', { customHeaders: 'x-portkey-provider: @anthropic-prod' }, true],
      ['portkey virtual key header', { custom_headers: { 'x-portkey-virtual-key': 'vk' } }, true],
      ['direct vendor url', { baseUrl: 'https://api.openai.com/v1' }, false],
      ['direct with api key header', { customHeaders: { authorization: 'Bearer k' } }, false],
      ['empty row', {}, false],
      ['portkey-looking path on another host', { baseUrl: 'https://portkey.ai.example.com/v1' }, false],
    ];
    for (const [label, row, expected] of rows) {
      assert.equal(canonical.isPortkeyProviderConfig(row), expected, `canonical: ${label}`);
      assert.equal(vendored.isPortkeyProviderConfig(row), expected, `vendored: ${label}`);
      assert.equal(llm.isPortkeyProviderConfig(row), expected, `llm/portkey: ${label}`);
      assert.deepEqual(
        canonical.parseCustomHeaders(row.customHeaders ?? row.custom_headers),
        vendored.parseCustomHeaders(row.customHeaders ?? row.custom_headers),
        `parseCustomHeaders agreement: ${label}`,
      );
      assert.deepEqual(
        canonical.normalizeHeaderMap(row.customHeaders ?? row.custom_headers),
        vendored.normalizeHeaderMap(row.customHeaders ?? row.custom_headers),
        `normalizeHeaderMap agreement: ${label}`,
      );
    }
  });

  // The pre-fix classification reach was a lazy cross-project require whose failure mode was
  // silent ('direct' for every gateway row). The storage copy now resolves the leaf beside
  // itself, so it can't fall back to a missing sibling. The former byte-identical standalone
  // Memda mirror (packages/agent/shared/storage/pg-backend.js) was removed; memda
  // now requires packages/shared/storage/pg-backend.js directly, so there is only one copy to check.
  it('routes each storage copy to the classifier beside it', () => {
    // Each copy is located through module resolution, not a repo-relative path string, so the
    // check holds in any layout that ships the copies (the OSS export keeps one shared package).
    const copies = new Set([
      require.resolve('@memda/shared/storage/pg-backend'),
    ].map(file => fs.realpathSync(file)));
    for (const backend of copies) {
      assert.equal(
        createRequire(backend).resolve('../portkey-config'),
        fs.realpathSync(path.join(path.dirname(backend), '..', 'portkey-config.js')),
      );
    }
  });
});
