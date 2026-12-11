const { describe, it } = require('node:test');
const assert = require('node:assert');
const { resolveLspBinary, initializationOptions } = require('../tools/lsp-startup-policy');
const { LANGUAGE_EXTENSIONS, getLanguageId } = require('../tools/lsp-language');

describe('lsp-language', () => {
  it('should map .ts to typescript', () => {
    assert.strictEqual(LANGUAGE_EXTENSIONS['.ts'], 'typescript');
  });

  it('should map .tsx to typescriptreact', () => {
    assert.strictEqual(LANGUAGE_EXTENSIONS['.tsx'], 'typescriptreact');
  });

  it('should map .py to python', () => {
    assert.strictEqual(LANGUAGE_EXTENSIONS['.py'], 'python');
  });

  it('should map .go to go', () => {
    assert.strictEqual(LANGUAGE_EXTENSIONS['.go'], 'go');
  });

  it('should map .rs to rust', () => {
    assert.strictEqual(LANGUAGE_EXTENSIONS['.rs'], 'rust');
  });

  it('should map .js to javascript', () => {
    assert.strictEqual(LANGUAGE_EXTENSIONS['.js'], 'javascript');
  });

  it('should map .jsx to javascriptreact', () => {
    assert.strictEqual(LANGUAGE_EXTENSIONS['.jsx'], 'javascriptreact');
  });

  it('should return plaintext for unknown via getLanguageId', () => {
    assert.strictEqual(getLanguageId('.xyz'), 'plaintext');
  });

  it('should return correct languageId for known extension via getLanguageId', () => {
    assert.strictEqual(getLanguageId('.rs'), 'rust');
  });

  it('should handle all 90+ extensions without undefined values', () => {
    for (const [ext, lang] of Object.entries(LANGUAGE_EXTENSIONS)) {
      assert.ok(typeof ext === 'string' && ext.length > 0, `extension key must be non-empty string`);
      assert.ok(typeof lang === 'string' && lang.length > 0, `languageId for ${ext} must be non-empty string`);
    }
  });
});

describe('LSP startup policy', () => {
  const server = { id: 'typescript', initialization: { preferences: { quotePreference: 'single' } }, checkBinary: () => null };
  it('keeps an existing binary in local-only mode without installer IO', async () => {
    let installs = 0;
    const result = await resolveLspBinary({ ...server, checkBinary: () => '/already/here' }, { env: { CTM_NETWORK_MODE: 'local-only' }, install: async () => { installs++; }, download: async () => { installs++; } });
    assert.equal(result, '/already/here'); assert.equal(installs, 0);
  });
  it('blocks install and download in local-only mode', async () => {
    let calls = 0;
    assert.equal(await resolveLspBinary(server, { env: { CTM_NETWORK_MODE: 'local-only' }, install: async () => { calls++; }, download: async () => { calls++; } }), null);
    assert.equal(calls, 0);
  });
  it('uses install then download only when unrestricted', async () => {
    const calls = [];
    assert.equal(await resolveLspBinary(server, { env: {}, install: async () => { calls.push('install'); return null; }, download: async () => { calls.push('download'); return '/downloaded'; } }), '/downloaded');
    assert.deepEqual(calls, ['install', 'download']);
  });
  it('does not download after a successful install or closure', async () => {
    let downloads = 0;
    assert.equal(await resolveLspBinary(server, { env: {}, install: async () => '/installed', download: async () => { downloads++; } }), '/installed');
    assert.equal(await resolveLspBinary(server, { env: {}, install: async () => null, download: async () => { downloads++; }, isClosed: () => true }), null);
    assert.equal(downloads, 0);
  });
  it('does not advertise an installed binary after closure during install', async () => {
    let closed = false;
    assert.equal(await resolveLspBinary(server, {
      env: {}, isClosed: () => closed,
      install: async () => { closed = true; return '/installed-after-close'; },
      download: async () => { throw new Error('must not download'); },
    }), null);
  });
  it('does not start download after closure during a failed install', async () => {
    let closed = false;
    assert.equal(await resolveLspBinary(server, {
      env: {}, isClosed: () => closed,
      install: async () => { closed = true; return null; },
      download: async () => { throw new Error('must not download'); },
    }), null);
  });
  it('does not advertise a downloaded binary after closure during download', async () => {
    let closed = false;
    assert.equal(await resolveLspBinary(server, {
      env: {}, isClosed: () => closed,
      install: async () => null,
      download: async () => { closed = true; return '/downloaded-after-close'; },
    }), null);
  });
  it('does not inspect or resolve an upfront-closed server', async () => {
    let checks = 0;
    assert.equal(await resolveLspBinary({ ...server, checkBinary: () => { checks++; return null; } }, {
      env: {}, isClosed: () => true,
      install: async () => { throw new Error('must not install'); },
      download: async () => { throw new Error('must not download'); },
    }), null);
    assert.equal(checks, 0);
  });
  it('adds automatic typing opt-out only for local-only TypeScript without mutating server options', () => {
    assert.deepEqual(initializationOptions(server, { CTM_NETWORK_MODE: 'local-only' }), { preferences: { quotePreference: 'single' }, disableAutomaticTypingAcquisition: true });
    assert.deepEqual(initializationOptions(server, {}), server.initialization);
    assert.deepEqual(initializationOptions({ id: 'pyright', initialization: {} }, { CTM_NETWORK_MODE: 'local-only' }), {});
    assert.deepEqual(server.initialization, { preferences: { quotePreference: 'single' } });
  });
});
