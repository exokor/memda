'use strict';

// The OpenCode 1.x model carrier, its inline
// config projection, and the PURE spawn decision that arms it.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const { fileURLToPath } = require('node:url');

const {
  OPENCODE_V1_CARRIER_URL, opencodeV1CarrierProjection, opencodeResumeSessionId,
} = require('../lib/session-create/subagent-pick');
const { opencodeV1CarrierEnv } = require('../lib/session-create/subagent-pick');

// The carrier is imported from the same file OPENCODE_V1_CARRIER_URL names (asserted below),
// with the env set in before() and restored in after() (never at module top level).
const ENV_KEYS = ['CTM_OPENCODE_SWITCH_MODEL', 'CTM_OPENCODE_SWITCH_SESSION'];
let savedEnv;
let CtmModelCarrier;

test.before(async () => {
  savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env.CTM_OPENCODE_SWITCH_MODEL = 'probe/m2';
  process.env.CTM_OPENCODE_SWITCH_SESSION = 'ses_target';
  ({ CtmModelCarrier } = await import('../lib/opencode-v1-plugin/model-carrier.mjs'));
});

test.after(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

// A message the way a TUI sends one: an output whose `message.model` is `{ providerID, modelID }`.
function promptFor(sessionID, providerID, modelID) {
  return [{ sessionID }, { message: { role: 'user', model: { providerID, modelID }, extra: 'keep-me' } }];
}

test('the carrier rewrites m1, m1, m3, m1 to target, target, m3, m1 (the from/disarm rule)', async () => {
  const hook = (await CtmModelCarrier())['chat.message'];
  const run = async (modelID) => {
    const [input, output] = promptFor('ses_target', 'probe', modelID);
    await hook(input, output);
    return output.message.model;
  };
  assert.deepEqual(await run('m1'), { providerID: 'probe', modelID: 'm2' }, 'the first prompt (from = probe/m1) is rewritten');
  assert.deepEqual(await run('m1'), { providerID: 'probe', modelID: 'm2' }, 'a later prompt still on from is rewritten');
  assert.deepEqual(await run('m3'), { providerID: 'probe', modelID: 'm3' }, 'a TUI pick disarms the carrier for good');
  assert.deepEqual(await run('m1'), { providerID: 'probe', modelID: 'm1' }, 'and it never re-arms');
});

test('the carrier keeps the other keys of output.message.model', async () => {
  const hook = (await CtmModelCarrier())['chat.message'];
  const [input, output] = promptFor('ses_target', 'probe', 'm1');
  output.message.model.variant = 'high';
  await hook(input, output);
  assert.deepEqual(output.message.model, { providerID: 'probe', modelID: 'm2', variant: 'high' });
  assert.equal(output.message.extra, 'keep-me', 'the rest of the message is untouched');
});

test('a prompt of ANOTHER session is never rewritten', async () => {
  const hook = (await CtmModelCarrier())['chat.message'];
  const [input, output] = promptFor('ses_other', 'probe', 'm1');
  await hook(input, output);
  assert.deepEqual(output.message.model, { providerID: 'probe', modelID: 'm1' });
});

test('missing or malformed env registers no hook at all', async () => {
  // The carrier reads its env when CtmModelCarrier() runs, so one imported module serves every case.
  const load = async (model, session) => {
    const before = { model: process.env.CTM_OPENCODE_SWITCH_MODEL, session: process.env.CTM_OPENCODE_SWITCH_SESSION };
    if (model === undefined) delete process.env.CTM_OPENCODE_SWITCH_MODEL; else process.env.CTM_OPENCODE_SWITCH_MODEL = model;
    if (session === undefined) delete process.env.CTM_OPENCODE_SWITCH_SESSION; else process.env.CTM_OPENCODE_SWITCH_SESSION = session;
    try {
      return await CtmModelCarrier();
    } finally {
      if (before.model === undefined) delete process.env.CTM_OPENCODE_SWITCH_MODEL; else process.env.CTM_OPENCODE_SWITCH_MODEL = before.model;
      if (before.session === undefined) delete process.env.CTM_OPENCODE_SWITCH_SESSION; else process.env.CTM_OPENCODE_SWITCH_SESSION = before.session;
    }
  };
  assert.deepEqual(await load('probe', 'ses_x'), {}, 'no "/" in the target');
  assert.deepEqual(await load('probe/', 'ses_x'), {}, 'a trailing "/" leaves an empty model id');
  assert.deepEqual(await load('/m2', 'ses_x'), {}, 'a leading "/" leaves an empty provider id');
  assert.deepEqual(await load('probe/m2', undefined), {}, 'no session id');
});

test('an output/message getter that throws never rejects the hook', async () => {
  const hook = (await CtmModelCarrier())['chat.message'];
  const hostile = { message: { get model() { throw new Error('boom'); } } };
  await assert.doesNotReject(() => hook({ sessionID: 'ses_target' }, hostile));
  // A missing output is the same story.
  await assert.doesNotReject(() => hook({ sessionID: 'ses_target' }, undefined));
  await assert.doesNotReject(() => hook(undefined, { message: { model: { providerID: 'probe', modelID: 'm1' } } }));
});

// ---------------------------------------------------------------- Projection

test('the carrier URL is a file:// URL of a file that exists', () => {
  assert.ok(OPENCODE_V1_CARRIER_URL.startsWith('file://'), 'the URL is a file:// URL');
  assert.ok(fs.existsSync(fileURLToPath(OPENCODE_V1_CARRIER_URL)), 'and the file it names exists in the repo');
  assert.ok(OPENCODE_V1_CARRIER_URL.endsWith('lib/opencode-v1-plugin/model-carrier.mjs'));
});

test('the projection keeps provider/mcp/agent/model and appends exactly one carrier entry', () => {
  const existing = JSON.stringify({
    provider: { openai: { npm: '@ai-sdk/openai' } },
    mcp: { 'memda': { type: 'local', command: ['node'] } },
    agent: { general: { model: 'x/y' } },
    model: 'ctm-lead/lead',
    theme: 'dark',
  });
  const merged = JSON.parse(opencodeV1CarrierProjection({ existingConfigContent: existing }));
  assert.deepEqual(merged.provider, { openai: { npm: '@ai-sdk/openai' } });
  assert.deepEqual(merged.mcp, { 'memda': { type: 'local', command: ['node'] } });
  assert.deepEqual(merged.agent, { general: { model: 'x/y' } });
  assert.equal(merged.model, 'ctm-lead/lead');
  assert.equal(merged.theme, 'dark');
  assert.deepEqual(merged.plugin, [OPENCODE_V1_CARRIER_URL], 'the carrier is the only entry');
});

test('two calls (and an idempotent re-run) leave exactly one carrier URL in plugin', () => {
  const first = opencodeV1CarrierProjection({ existingConfigContent: '' });
  const second = opencodeV1CarrierProjection({ existingConfigContent: first });
  const entries = JSON.parse(second).plugin.filter((e) => e === OPENCODE_V1_CARRIER_URL);
  assert.equal(entries.length, 1, 'exactly one carrier entry after two calls');
  assert.deepEqual(JSON.parse(second).plugin, [OPENCODE_V1_CARRIER_URL]);
});

test('an existing plugin entry survives beside the carrier', () => {
  const existing = JSON.stringify({ plugin: ['file:///some/other/plugin.js'] });
  const merged = JSON.parse(opencodeV1CarrierProjection({ existingConfigContent: existing }));
  assert.deepEqual(merged.plugin, ['file:///some/other/plugin.js', OPENCODE_V1_CARRIER_URL]);
});

test('an unparseable blob is replaced and reported', () => {
  const chunks = [];
  const originalWrite = process.stderr.write;
  process.stderr.write = (chunk) => { chunks.push(String(chunk)); return true; };
  try {
    const merged = JSON.parse(opencodeV1CarrierProjection({ existingConfigContent: 'not json' }));
    assert.deepEqual(Object.keys(merged), ['plugin']);
    assert.deepEqual(merged.plugin, [OPENCODE_V1_CARRIER_URL]);
    assert.equal(chunks.length, 1);
    assert.match(chunks[0], /existing_config_unparseable/);
  } finally { process.stderr.write = originalWrite; }
});

test('a non-array plugin list is discarded, reported, and replaced by the carrier', () => {
  const chunks = [];
  const originalWrite = process.stderr.write;
  process.stderr.write = (chunk) => { chunks.push(String(chunk)); return true; };
  try {
    const merged = JSON.parse(opencodeV1CarrierProjection({ existingConfigContent: JSON.stringify({ plugin: 'nope', theme: 'dark' }) }));
    assert.deepEqual(merged.plugin, [OPENCODE_V1_CARRIER_URL]);
    assert.equal(merged.theme, 'dark');
    assert.equal(chunks.length, 1);
    assert.match(chunks[0], /plugin_not_array/);
  } finally { process.stderr.write = originalWrite; }
});

test('opencodeResumeSessionId reads --session / -s / --session= and answers \'\' otherwise', () => {
  assert.equal(opencodeResumeSessionId(['--session', 'ses_a']), 'ses_a');
  assert.equal(opencodeResumeSessionId(['-s', 'ses_a']), 'ses_a');
  assert.equal(opencodeResumeSessionId(['--session=ses_a']), 'ses_a');
  assert.equal(opencodeResumeSessionId(['--continue']), '');
  assert.equal(opencodeResumeSessionId([]), '');
  assert.equal(opencodeResumeSessionId(undefined), '');
  assert.equal(opencodeResumeSessionId(['--print-logs', '--session', 'ses_z', '--model', 'x/y']), 'ses_z');
});

// ---------------------------------------------------------------- Spawn decision

test('a v1 restore with a native override and a session id arms the carrier env', () => {
  const spawnEnv = { PATH: '/usr/bin', OPENCODE_CONFIG_CONTENT: '{"theme":"dark"}' };
  const out = opencodeV1CarrierEnv({
    agentType: 'opencode', isRestore: true, agentRole: 'lead', line: 'v1',
    nativeModel: 'zai/glm-5.2', launchLeadRoute: null, launchArgs: ['-s', 'ses_a'], spawnEnv,
  });
  assert.notEqual(out, spawnEnv, 'a new env object is returned');
  assert.equal(out.PATH, '/usr/bin', 'the other env keys survive');
  assert.equal(out.CTM_OPENCODE_SWITCH_MODEL, 'zai/glm-5.2');
  assert.equal(out.CTM_OPENCODE_SWITCH_SESSION, 'ses_a');
  const config = JSON.parse(out.OPENCODE_CONFIG_CONTENT);
  assert.equal(config.theme, 'dark', 'the inline config keeps its other keys');
  assert.deepEqual(config.plugin, [OPENCODE_V1_CARRIER_URL], 'and gains the carrier entry');
});

test('a routed pick with no override targets the fixed ref ctm-lead/lead', () => {
  const spawnEnv = {};
  const out = opencodeV1CarrierEnv({
    agentType: 'opencode', isRestore: true, agentRole: 'lead', line: 'v1',
    nativeModel: undefined, launchLeadRoute: { routeId: 'r' }, launchArgs: ['--session', 'ses_a'], spawnEnv,
  });
  assert.notEqual(out, spawnEnv);
  assert.equal(out.CTM_OPENCODE_SWITCH_MODEL, 'ctm-lead/lead');
  assert.equal(out.CTM_OPENCODE_SWITCH_SESSION, 'ses_a');
});

test('every non-carrier case returns the SAME env object (no-op)', () => {
  const base = { PATH: '/usr/bin' };
  const call = (over) => opencodeV1CarrierEnv({
    agentType: 'opencode', isRestore: true, agentRole: 'lead', line: 'v1',
    nativeModel: 'zai/glm-5.2', launchLeadRoute: null, launchArgs: ['-s', 'ses_a'], spawnEnv: base, ...over,
  });
  assert.equal(call({ nativeModel: undefined, launchLeadRoute: null }), base, 'no override and no route');
  assert.equal(call({ isRestore: false }), base, 'not a restore');
  assert.equal(call({ agentRole: 'worker' }), base, 'a worker');
  assert.equal(call({ line: 'v2' }), base, 'a v2 binary');
  assert.equal(call({ line: null }), base, 'an unreadable binary');
  assert.equal(call({ launchArgs: ['--continue'] }), base, 'a resume with no session id');
  assert.equal(call({ launchArgs: [] }), base, 'no args at all');
  assert.equal(call({ agentType: 'claude' }), base, 'not an OpenCode tab');
  assert.equal(call({ spawnEnv: undefined }), undefined, 'no env to modify');
});
