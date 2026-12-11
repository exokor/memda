'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const channelRegistry = require('../channels/registry');
const diagnostics = require('../plugins/diagnostics');

function tmpDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-channel-test-'));
  return d;
}

test.beforeEach(() => {
  channelRegistry._resetForTest();
  diagnostics.clearDiagnostics();
});

test('bootstrap: discovers all bundled channel manifests', () => {
  channelRegistry.bootstrap();
  const ids = channelRegistry.ids().sort();
  // Should pick up imessage and telegram via the .plugin.json siblings shipped
  // in packages/agent/channels. (The Slack DM channel has since been deleted,
  // so this is 2, not 3.)
  assert.deepStrictEqual(ids, ['imessage', 'telegram']);
});

test('bootstrap: each registered entry has manifest + ChannelClass', () => {
  channelRegistry.bootstrap();
  for (const id of ['imessage', 'telegram']) {
    const entry = channelRegistry.get(id);
    assert.ok(entry, `entry ${id} present`);
    assert.strictEqual(entry.manifest.kind, 'channel');
    assert.strictEqual(typeof entry.ChannelClass, 'function');
  }
});

test('bootstrap: capabilities are surfaced in manifest', () => {
  channelRegistry.bootstrap();
  const telegram = channelRegistry.get('telegram');
  assert.strictEqual(telegram.manifest.capabilities.markdownCapable, true);
  const imessage = channelRegistry.get('imessage');
  assert.strictEqual(imessage.manifest.capabilities.markdownCapable, false);
});

test('isEnabledByConfig: respects config.channels[configKey].enabled', () => {
  channelRegistry.bootstrap();
  const telegramEntry = channelRegistry.get('telegram');
  const imessageEntry = channelRegistry.get('imessage');

  assert.strictEqual(
    channelRegistry.isEnabledByConfig(telegramEntry.manifest, {
      channels: { telegram: { enabled: true, bot_token: 'x' } },
    }),
    true
  );
  assert.strictEqual(
    channelRegistry.isEnabledByConfig(telegramEntry.manifest, {
      channels: { telegram: { enabled: false } },
    }),
    false
  );
  assert.strictEqual(
    channelRegistry.isEnabledByConfig(telegramEntry.manifest, { channels: {} }),
    false
  );
  assert.strictEqual(
    channelRegistry.isEnabledByConfig(imessageEntry.manifest, {
      channels: { imessage: { enabled: true, buddy_id: '+15551234567' } },
    }),
    true
  );
});

test('configRequirementsSatisfied: walks manifest.requires.config dot paths', () => {
  channelRegistry.bootstrap();
  const telegramEntry = channelRegistry.get('telegram');

  // Requires channels.telegram.bot_token — present
  assert.strictEqual(
    channelRegistry.configRequirementsSatisfied(telegramEntry.manifest, {
      channels: { telegram: { bot_token: 'xoxb-...' } },
    }),
    true
  );
  // Missing
  assert.strictEqual(
    channelRegistry.configRequirementsSatisfied(telegramEntry.manifest, {
      channels: { telegram: {} },
    }),
    false
  );
  // Empty string is missing
  assert.strictEqual(
    channelRegistry.configRequirementsSatisfied(telegramEntry.manifest, {
      channels: { telegram: { bot_token: '' } },
    }),
    false
  );
});

test('configRequirementsSatisfied: returns true when manifest has no requires', () => {
  const noReq = { id: 'free', kind: 'channel' };
  assert.strictEqual(channelRegistry.configRequirementsSatisfied(noReq, {}), true);
});

test('register: 3rd-party channel can register at runtime', () => {
  // No bootstrap — pretend we discovered an external channel at runtime.
  class ExternalChannel {
    constructor(opts) {
      this.opts = opts;
      this.name = 'external';
    }
    async start() {}
    async stop() {}
    async send() {}
  }
  const dereg = channelRegistry.register({
    id: 'discord',
    manifest: {
      id: 'discord',
      kind: 'channel',
      pluginApi: '0.1.0',
      capabilities: { markdownCapable: true },
      requires: {},
    },
    ChannelClass: ExternalChannel,
    source: 'npm',
  });
  assert.strictEqual(channelRegistry.size(), 1);
  assert.strictEqual(channelRegistry.has('discord'), true);

  const inst = channelRegistry.instantiate('discord', { token: 't' });
  assert.ok(inst instanceof ExternalChannel);
  assert.deepStrictEqual(inst.opts, { token: 't' });

  dereg();
  assert.strictEqual(channelRegistry.has('discord'), false);
});

test('register: throws on duplicate id without replace=true', () => {
  class A {}
  channelRegistry.register({ id: 'x', manifest: { id: 'x', kind: 'channel', pluginApi: '0.1.0' }, ChannelClass: A });
  assert.throws(() => {
    channelRegistry.register({ id: 'x', manifest: { id: 'x', kind: 'channel', pluginApi: '0.1.0' }, ChannelClass: A });
  }, /already registered/);
});

test('instantiate: returns null for unknown id', () => {
  assert.strictEqual(channelRegistry.instantiate('nonexistent', {}), null);
});

test('instantiate: catches constructor exception, emits diagnostic, returns null', () => {
  class BrokenChannel {
    constructor() {
      throw new Error('boom');
    }
  }
  channelRegistry.register({
    id: 'broken',
    manifest: { id: 'broken', kind: 'channel', pluginApi: '0.1.0' },
    ChannelClass: BrokenChannel,
  });
  const result = channelRegistry.instantiate('broken', {});
  assert.strictEqual(result, null);
  const diags = diagnostics.listDiagnostics({ component: 'channel-registry' });
  const errs = diags.filter((d) => d.level === 'error' && /Channel constructor failed/.test(d.message));
  assert.ok(errs.length >= 1, `expected diagnostic, got ${JSON.stringify(diags)}`);
});

test('bootstrap: malformed manifest emits diagnostic, does not crash', () => {
  const dir = tmpDir();
  // Write a broken manifest in an isolated dir
  fs.writeFileSync(path.join(dir, 'broken-channel.plugin.json'), '{"id":"broken","kind":"channel","pluginApi":"99.0.0"}', 'utf8');
  fs.writeFileSync(path.join(dir, 'broken-channel.js'), 'module.exports = class { async start(){} };', 'utf8');
  channelRegistry.bootstrap({ dir });
  // pluginApi 99 is incompatible with current 0.x → registry should reject and diag
  const diags = diagnostics.listDiagnostics();
  const versionErr = diags.find((d) => /pluginApi/.test(d.message) || /incompatible/i.test(d.message));
  assert.ok(versionErr || channelRegistry.size() === 0, `expected version diagnostic OR rejection, got: ${JSON.stringify(diags)}`);
});

test('list: returns all registered entries in insertion order', () => {
  class A {}
  class B {}
  channelRegistry.register({ id: 'first', manifest: { id: 'first', kind: 'channel', pluginApi: '0.1.0' }, ChannelClass: A });
  channelRegistry.register({ id: 'second', manifest: { id: 'second', kind: 'channel', pluginApi: '0.1.0' }, ChannelClass: B });
  const ids = channelRegistry.list().map((e) => e.id);
  assert.deepStrictEqual(ids, ['first', 'second']);
});
