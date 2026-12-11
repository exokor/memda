'use strict';

const test = require('node:test');
const assert = require('node:assert');

const adapterRegistry = require('../adapters/registry');
const diagnostics = require('../plugins/diagnostics');
const { assertRetiredParsersAbsent } = require('../memory/retired-parser-assertion');

test.beforeEach(() => {
  adapterRegistry._resetForTest();
  diagnostics.clearDiagnostics();
});

test('bootstrap: discovers all 7 bundled adapter manifests', () => {
  adapterRegistry.bootstrap();
  const ids = adapterRegistry.ids().sort();
  assert.deepStrictEqual(ids, ['chatgpt', 'claude-memory', 'claude-web', 'codex-memory', 'imessage-history', 'plaintext', 'slack']);
});

test('bootstrap: each entry has manifest with kind=adapter and a module', () => {
  adapterRegistry.bootstrap();
  for (const id of ['slack', 'imessage-history', 'chatgpt', 'claude-web', 'plaintext']) {
    const entry = adapterRegistry.get(id);
    assert.ok(entry, `entry ${id} present`);
    assert.strictEqual(entry.manifest.kind, 'adapter');
    assert.ok(entry.module, `module loaded for ${id}`);
  }
});

test('bootstrap: class adapters expose constructors, function adapters expose objects', () => {
  adapterRegistry.bootstrap();
  // slack + imessage-history: classExport=true → module is a function (class)
  assert.strictEqual(typeof adapterRegistry.get('slack').module, 'function');
  assert.strictEqual(typeof adapterRegistry.get('imessage-history').module, 'function');
  // chatgpt + claude-web + plaintext: classExport=false → module is an object
  assert.strictEqual(typeof adapterRegistry.get('chatgpt').module, 'object');
  assert.strictEqual(typeof adapterRegistry.get('claude-web').module, 'object');
  assert.strictEqual(typeof adapterRegistry.get('plaintext').module, 'object');
  // Function adapters expose poll
  assert.strictEqual(typeof adapterRegistry.get('chatgpt').module.poll, 'function');
  assert.strictEqual(typeof adapterRegistry.get('plaintext').module.poll, 'function');
  assert.strictEqual(typeof adapterRegistry.get('plaintext').module.chunkText, 'function');
});

test('list: filters by mode', () => {
  adapterRegistry.bootstrap();
  const pollIds = adapterRegistry.ids({ mode: 'poll' }).sort();
  assert.deepStrictEqual(pollIds, ['claude-memory', 'codex-memory', 'imessage-history', 'slack']);
  const importIds = adapterRegistry.ids({ mode: 'import' }).sort();
  assert.deepStrictEqual(importIds, ['chatgpt', 'claude-web', 'plaintext']);
});

test('list: filters by classExport', () => {
  adapterRegistry.bootstrap();
  const cls = adapterRegistry.ids({ classExport: true }).sort();
  assert.deepStrictEqual(cls, ['claude-memory', 'codex-memory', 'imessage-history', 'slack']);
  const fn = adapterRegistry.ids({ classExport: false }).sort();
  assert.deepStrictEqual(fn, ['chatgpt', 'claude-web', 'plaintext']);
});

test('instantiate: works for class adapters', () => {
  adapterRegistry.bootstrap();
  const slack = adapterRegistry.instantiate('slack', { ownerNames: ['Alice'] });
  assert.ok(slack);
  assert.strictEqual(typeof slack.poll, 'function');
});

test('instantiate: returns null and emits warn for function adapters', () => {
  adapterRegistry.bootstrap();
  const result = adapterRegistry.instantiate('chatgpt', {});
  assert.strictEqual(result, null);
  const diags = diagnostics.listDiagnostics({ component: 'adapter-registry' });
  const warned = diags.find((d) => d.level === 'warn' && /function-shaped/.test(d.message));
  assert.ok(warned, 'expected warn diagnostic');
});

test('instantiate: returns null for unknown id', () => {
  adapterRegistry.bootstrap();
  assert.strictEqual(adapterRegistry.instantiate('nonexistent', {}), null);
});

test('instantiate: catches constructor exception, emits diagnostic, returns null', () => {
  class BrokenAdapter {
    constructor() {
      throw new Error('boom');
    }
  }
  adapterRegistry.register({
    id: 'broken',
    manifest: { id: 'broken', kind: 'adapter', pluginApi: '0.1.0', mode: 'poll', classExport: true },
    module: BrokenAdapter,
  });
  const result = adapterRegistry.instantiate('broken', {});
  assert.strictEqual(result, null);
  const diags = diagnostics.listDiagnostics({ component: 'adapter-registry' });
  assert.ok(diags.some((d) => d.level === 'error' && /constructor failed/.test(d.message)));
});

test('isPollEnabledByConfig: respects manifest.enabledByDefault when no config', () => {
  adapterRegistry.bootstrap();
  const imessageEntry = adapterRegistry.get('imessage-history');
  const slackEntry = adapterRegistry.get('slack');

  // No adapters block at all
  assert.strictEqual(adapterRegistry.isPollEnabledByConfig(imessageEntry.manifest, {}), true, 'imessage enabledByDefault=true');
  assert.strictEqual(adapterRegistry.isPollEnabledByConfig(slackEntry.manifest, {}), false, 'slack enabledByDefault=false');
});

test('isPollEnabledByConfig: imessage is default-ON with no config block', () => {
  adapterRegistry.bootstrap();
  const imessageEntry = adapterRegistry.get('imessage-history');
  assert.strictEqual(adapterRegistry.isPollEnabledByConfig(imessageEntry.manifest, {}), true);
});

test('isPollEnabledByConfig: imessage explicit {enabled:false} turns it off', () => {
  adapterRegistry.bootstrap();
  const imessageEntry = adapterRegistry.get('imessage-history');
  assert.strictEqual(
    adapterRegistry.isPollEnabledByConfig(imessageEntry.manifest, {
      adapters: { imessage: { enabled: false } },
    }),
    false
  );
});

test('isPollEnabledByConfig: explicit config.adapters[X].enabled wins', () => {
  adapterRegistry.bootstrap();
  const slackEntry = adapterRegistry.get('slack');

  assert.strictEqual(
    adapterRegistry.isPollEnabledByConfig(slackEntry.manifest, {
      adapters: { slack: { enabled: true } },
    }),
    true
  );
  assert.strictEqual(
    adapterRegistry.isPollEnabledByConfig(slackEntry.manifest, {
      adapters: { slack: { enabled: false } },
    }),
    false
  );
});

test('isPollEnabledByConfig: returns false for non-poll adapters', () => {
  adapterRegistry.bootstrap();
  const chatgptEntry = adapterRegistry.get('chatgpt');
  // mode='import' → never poll-enabled even if forced
  assert.strictEqual(
    adapterRegistry.isPollEnabledByConfig(chatgptEntry.manifest, {
      adapters: { chatgpt: { enabled: true } },
    }),
    false
  );
});

test('register: 3rd-party adapter can register at runtime', () => {
  class ExternalAdapter {
    constructor(opts) {
      this.opts = opts;
    }
    async poll() { return []; }
  }
  const dereg = adapterRegistry.register({
    id: 'notion',
    manifest: {
      id: 'notion',
      kind: 'adapter',
      pluginApi: '0.1.0',
      mode: 'poll',
      classExport: true,
      enabledByDefault: false,
      capabilities: {},
    },
    module: ExternalAdapter,
    source: 'npm',
  });
  assert.strictEqual(adapterRegistry.has('notion'), true);
  const inst = adapterRegistry.instantiate('notion', { token: 't' });
  assert.ok(inst instanceof ExternalAdapter);
  assert.deepStrictEqual(inst.opts, { token: 't' });

  dereg();
  assert.strictEqual(adapterRegistry.has('notion'), false);
});

// The scheduler's 'ingest' job derives its
// networkClass from the manifests of the poll adapters actually enabled for
// a given config, rather than hardcoding 'external' — see agent.js's ingest
// job descriptor and adapters/registry.js:ingestNetworkClass.
test('ingestNetworkClass: default config (ctm + imessage-history on, slack off) is local', () => {
  adapterRegistry.bootstrap();
  assert.strictEqual(adapterRegistry.ingestNetworkClass({}), 'local');
});

test('ingestNetworkClass: enabling slack makes the class external', () => {
  adapterRegistry.bootstrap();
  assert.strictEqual(
    adapterRegistry.ingestNetworkClass({ adapters: { slack: { enabled: true } } }),
    'external'
  );
});

test('ingestNetworkClass: all poll adapters disabled is local', () => {
  adapterRegistry.bootstrap();
  assert.strictEqual(
    adapterRegistry.ingestNetworkClass({
      adapters: {
        ctm: { enabled: false },
        imessage: { enabled: false },
        slack: { enabled: false },
      },
    }),
    'local'
  );
});

test('ingestNetworkClass: an enabled adapter whose manifest omits network is treated as external', () => {
  class NoNetworkFieldAdapter {
    async poll() { return []; }
  }
  adapterRegistry.register({
    id: 'no-network-field',
    manifest: {
      id: 'no-network-field',
      kind: 'adapter',
      pluginApi: '0.1.0',
      mode: 'poll',
      classExport: true,
      enabledByDefault: true,
      // intentionally no `network` key
      capabilities: {},
    },
    module: NoNetworkFieldAdapter,
  });
  assert.strictEqual(adapterRegistry.ingestNetworkClass({}), 'external');
});

const noJobs = { hasJob: () => false };
const noSkills = { getSkillByName: () => null };

test('no ctm adapter is registered, and the retired id does not instantiate', () => {
  adapterRegistry.bootstrap();
  assert.strictEqual(adapterRegistry.has('ctm'), false);
  assert.strictEqual(adapterRegistry.instantiate('ctm', {}), null);
});

// One-transcript-ingestor: boot fails closed, naming the registration, when a retired
// coding-transcript parser comes back. The registry is the real one; scheduler and brain are the two
// methods the assertion reads.
test('a clean registry, scheduler and skills table pass', () => {
  assert.doesNotThrow(() => assertRetiredParsersAbsent({ adapterRegistry, scheduler: noJobs, brain: noSkills }));
});

test('a hand-registered ctm adapter manifest throws, naming the adapter', () => {
  class FakeCtm { async poll() { return []; } }
  adapterRegistry.register({
    id: 'ctm',
    manifest: { id: 'ctm', kind: 'adapter', pluginApi: '0.1.0', mode: 'poll', classExport: true, enabledByDefault: true },
    module: FakeCtm,
  });
  assert.throws(
    () => assertRetiredParsersAbsent({ adapterRegistry, scheduler: noJobs, brain: noSkills }),
    (err) => err.code === 'MEMDA_RETIRED_PARSER_REGISTERED' && /adapter "ctm"/.test(err.message),
  );
});

test('a coding-session-ingest scheduler job throws, naming the job', () => {
  const scheduler = { hasJob: (name) => name === 'coding-session-ingest' };
  assert.throws(
    () => assertRetiredParsersAbsent({ adapterRegistry, scheduler, brain: noSkills }),
    /scheduler job "coding-session-ingest"/,
  );
});

test('a scan-ctm-sessions skill row throws, naming the skill, and every offender is listed', () => {
  const brain = { getSkillByName: (name) => (name === 'scan-ctm-sessions' ? { id: 's1' } : null) };
  assert.throws(
    () => assertRetiredParsersAbsent({ adapterRegistry, scheduler: noJobs, brain }),
    /skill "scan-ctm-sessions"/,
  );
  const scheduler = { hasJob: () => true };
  assert.throws(
    () => assertRetiredParsersAbsent({ adapterRegistry, scheduler, brain }),
    /scheduler job "coding-session-ingest", skill "scan-ctm-sessions"/,
  );
});

test('agent.js wires the assertion after the scheduler registrations and registers no retired parser', () => {
  const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'agent.js'), 'utf8');
  assert.match(source, /assertRetiredParsersAbsent\(\{ adapterRegistry, scheduler, brain \}\)/);
  assert.ok(source.indexOf("name: 'conversation-subscriber'") < source.indexOf('assertRetiredParsersAbsent'));
  assert.ok(source.indexOf('assertRetiredParsersAbsent') < source.indexOf('scheduler.start()'));
  assert.doesNotMatch(source, /name:\s*'coding-session-ingest'/);
  assert.doesNotMatch(source, /insertSkill\(\{\s*name:\s*'scan-ctm-sessions'/);
});
