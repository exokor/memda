'use strict';
// Followups: the OpenCode plugin file, its installer branch and its status check. Every installer
// call runs under a temporary HOME set in before() and restored in after(); the plugin module is loaded
// from a temp .mjs copy of PLUGIN_SOURCE with fetch replaced by a recorder.

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PLUGIN_SOURCE, PLUGIN_HASH, MANAGED_LINE } = require('../lib/agent-hooks-opencode-plugin');

const PORT = 3456;
let tmpHome;
let origHome;
let ai;
let pluginPath;
let realFetch;
let savedEnv;

before(() => {
  origHome = process.env.HOME;
  savedEnv = { id: process.env.CTM_SESSION_ID, port: process.env.CTM_PORT };
  realFetch = globalThis.fetch;
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-opencode-plugin-'));
  process.env.HOME = tmpHome;
  ai = require('../lib/agent-hooks-installer');
  pluginPath = path.join(tmpHome, '.config', 'opencode', 'plugins', 'ctm-status.js');
});
after(() => {
  process.env.HOME = origHome;
  for (const [k, v] of [['CTM_SESSION_ID', savedEnv.id], ['CTM_PORT', savedEnv.port]]) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  globalThis.fetch = realFetch;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});
beforeEach(() => {
  fs.rmSync(path.join(tmpHome, '.config'), { recursive: true, force: true });
});

test('the plugin text starts with the managed line and hashes to PLUGIN_HASH', () => {
  assert.equal(PLUGIN_SOURCE.split('\n')[0], '// ctm:managed');
  assert.equal(MANAGED_LINE, '// ctm:managed');
  assert.match(PLUGIN_HASH, /^[0-9a-f]{64}$/);
});

test('install writes the file with the managed line, a second install is a no-op, uninstall deletes it', () => {
  assert.equal(os.homedir(), tmpHome);
  const first = ai.install('opencode', PORT);
  assert.equal(first.written, true);
  assert.equal(fs.readFileSync(pluginPath, 'utf8'), PLUGIN_SOURCE);
  const plan = ai.planInstall('opencode', PORT);
  assert.equal(plan.willWrite, false);
  assert.equal(plan.changes.filter((c) => c.description.startsWith('event:')).length, 6);
  assert.equal(ai.install('opencode', PORT).written, false);
  const gone = ai.uninstall('opencode', PORT);
  assert.equal(gone.removed, true);
  assert.equal(fs.existsSync(pluginPath), false);
  assert.ok(fs.existsSync(path.dirname(pluginPath)), 'the plugins directory stays');
  assert.equal(ai.uninstall('opencode', PORT).written, false, 'a second uninstall is a no-op');
});

test('a managed file with different content is rewritten by install', () => {
  fs.mkdirSync(path.dirname(pluginPath), { recursive: true });
  fs.writeFileSync(pluginPath, `${MANAGED_LINE}\nexport const Old = async () => ({});\n`);
  assert.equal(ai.install('opencode', PORT).written, true);
  assert.equal(fs.readFileSync(pluginPath, 'utf8'), PLUGIN_SOURCE);
});

test('a file without the managed line is never overwritten or deleted, and install names it', () => {
  fs.mkdirSync(path.dirname(pluginPath), { recursive: true });
  const mine = 'export const Mine = async () => ({});\n';
  fs.writeFileSync(pluginPath, mine);
  assert.throws(() => ai.install('opencode', PORT), (e) => e.message.includes(pluginPath) && /not managed by CTM/.test(e.message));
  assert.equal(fs.readFileSync(pluginPath, 'utf8'), mine);
  assert.equal(ai.uninstall('opencode', PORT).written, false);
  assert.equal(fs.readFileSync(pluginPath, 'utf8'), mine);
});

test('hookStatus is installed, outdated, missing, and missing with an error for an unmanaged file', () => {
  assert.equal(ai.hookStatus('opencode', PORT).state, 'missing');
  ai.install('opencode', PORT);
  const ok = ai.hookStatus('opencode', PORT);
  assert.equal(ok.state, 'installed');
  assert.equal(ok.filePath, pluginPath);
  assert.equal(ai.isInstalled('opencode', PORT), true);
  fs.writeFileSync(pluginPath, `${MANAGED_LINE}\n// an older plugin\n`);
  assert.equal(ai.hookStatus('opencode', PORT).state, 'outdated');
  fs.writeFileSync(pluginPath, 'export const Mine = async () => ({});\n');
  const foreign = ai.hookStatus('opencode', PORT);
  assert.equal(foreign.state, 'missing');
  assert.match(foreign.error, /not managed by CTM/);
});

// The text is evaluated as a function body with its one `export` keyword dropped (a dynamic import()
// of a temp .mjs would be an undeclared dynamic-require site); the real ES-module load is proved in
// tests-integration/status-hook-routes.test.js.
async function loadPlugin() {
  return new Function(`${PLUGIN_SOURCE.replace('export const CtmStatusPlugin', 'const CtmStatusPlugin')}\nreturn CtmStatusPlugin;`)();
}
function recordFetch() {
  const calls = [];
  globalThis.fetch = (url, init) => { calls.push({ url, init, body: JSON.parse(init.body) }); return Promise.resolve({}); };
  return calls;
}

test('without CTM env the plugin returns an empty hooks object and posts nothing', async () => {
  delete process.env.CTM_SESSION_ID; delete process.env.CTM_PORT;
  const calls = recordFetch();
  const Plugin = await loadPlugin();
  assert.deepEqual(await Plugin({ directory: '/w' }), {});
  process.env.CTM_SESSION_ID = 's1'; // one of the two is not enough
  assert.deepEqual(await Plugin({ directory: '/w' }), {});
  assert.equal(calls.length, 0);
});

test('with env the six mapped events post the six routes; unmapped events post nothing', async () => {
  process.env.CTM_SESSION_ID = 's1'; process.env.CTM_PORT = '4567';
  const calls = recordFetch();
  const hooks = await (await loadPlugin())({ directory: '/w' });
  const ev = (type, properties) => hooks.event({ event: { type, properties } });
  await ev('session.created', { info: { id: 'a' } });
  await ev('session.status', { sessionID: 'a', status: { type: 'busy' } });
  await ev('permission.asked', { sessionID: 'a' });
  await ev('permission.replied', { sessionID: 'a' });
  await hooks['tool.execute.before']({ tool: 'bash', sessionID: 'a', callID: 'c' }, { args: {} });
  await ev('session.idle', { sessionID: 'a' });
  await ev('permission.updated', { sessionID: 'a' }); // the 1.17 name of the same ask
  await ev('session.status', { sessionID: 'a', status: { type: 'idle' } });
  await ev('session.status', { sessionID: 'a', status: { type: 'retry' } });
  await ev('message.updated', { info: {} });
  await hooks.event({ event: null });
  await hooks.event({});
  assert.deepEqual(calls.map((c) => c.url.split('/hook/opencode/')[1]), ['session', 'start', 'waiting', 'resumed', 'menu', 'stop', 'waiting']);
  assert.ok(calls.every((c) => c.url.startsWith('http://127.0.0.1:4567/hook/opencode/')));
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].body.ctm_id, 's1');
  assert.equal(calls[0].body.cwd, '/w');
  assert.equal(calls[0].body.session_id, 'a');
  assert.ok(calls[0].init.signal, 'every request carries an abort signal');
});

test('a subagent session does not start or stop the parent turn, but its permission ask still posts', async () => {
  process.env.CTM_SESSION_ID = 's1'; process.env.CTM_PORT = '4567';
  const calls = recordFetch();
  const hooks = await (await loadPlugin())({ directory: '/w' });
  const ev = (type, properties) => hooks.event({ event: { type, properties } });
  await ev('session.created', { info: { id: 'child', parentID: 'root' } });
  await ev('session.status', { sessionID: 'child', status: { type: 'busy' } });
  await ev('session.idle', { sessionID: 'child' });
  await ev('permission.asked', { sessionID: 'child' });
  assert.deepEqual(calls.map((c) => c.url.split('/hook/opencode/')[1]), ['session', 'child', 'child', 'waiting']); // busy/idle go to /child, never start/stop
});

test('a child session posts /child once per transition (busy, retry, busy collapse; idle once), carrying child_session_id and state', async () => {
  process.env.CTM_SESSION_ID = 's1'; process.env.CTM_PORT = '4567';
  const calls = recordFetch();
  const hooks = await (await loadPlugin())({ directory: '/w' });
  const ev = (type, properties) => hooks.event({ event: { type, properties } });
  const st = (type) => ['session.status', { sessionID: 'kid', status: { type } }];
  await ev('session.created', { info: { id: 'kid', parentID: 'root' } });
  for (const [t, p] of [st('busy'), st('busy'), st('retry'), st('busy'), st('idle'), ['session.idle', { sessionID: 'kid' }], st('busy')]) await ev(t, p);
  const kids = calls.filter((c) => c.url.endsWith('/hook/opencode/child'));
  assert.deepEqual(kids.map((c) => c.body.state), ['busy', 'idle', 'busy']);
  assert.ok(kids.every((c) => c.body.child_session_id === 'kid' && c.body.ctm_id === 's1'));
  assert.equal(calls.filter((c) => /\/(start|stop)$/.test(c.url)).length, 0, 'the parent turn is untouched');
});

test('a hook never throws, even when fetch throws synchronously', async () => {
  process.env.CTM_SESSION_ID = 's1'; process.env.CTM_PORT = '4567';
  globalThis.fetch = () => { throw new Error('boom'); };
  const hooks = await (await loadPlugin())({ directory: '/w' });
  await hooks.event({ event: { type: 'session.idle', properties: { sessionID: 'a' } } });
  await hooks['tool.execute.before'](undefined, {});
});

test('a hook returns while its request is still unsettled (the live-server twin is in tests-integration/status-hook-routes.test.js)', async () => {
  process.env.CTM_SESSION_ID = 's1'; process.env.CTM_PORT = '4567';
  let posts = 0;
  globalThis.fetch = () => { posts += 1; return new Promise(() => { /* never settles */ }); };
  const hooks = await (await loadPlugin())({ directory: '/w' });
  // The `ms < 50` bound is deleted -- a wall-clock verdict on a loaded host. The verdict
  // is that the two awaits below resolve at all (a hook that waited for the fetch could not
  // return), plus the work counter: both hooks fired their post and returned without it settling.
  await hooks.event({ event: { type: 'session.idle', properties: { sessionID: 'a' } } });
  await hooks['tool.execute.before']({ tool: 'bash', sessionID: 'a', callID: 'c' }, { args: {} });
  assert.equal(posts, 2, 'both hooks posted and returned while the fetch never settled');
});

// start and stop post on a transition per session id only (a repeated start would clear a pending wait).
async function routesFor(events) {
  process.env.CTM_SESSION_ID = 's1'; process.env.CTM_PORT = '4567';
  const calls = recordFetch();
  const hooks = await (await loadPlugin())({ directory: '/w' });
  for (const [type, properties] of events) await hooks.event({ event: { type, properties } });
  return calls.map((c) => c.url.split('/hook/opencode/')[1]);
}
const busy = ['session.status', { sessionID: 'a', status: { type: 'busy' } }];
const idleStatus = ['session.status', { sessionID: 'a', status: { type: 'idle' } }];
const idle = ['session.idle', { sessionID: 'a' }];

test('transition: busy, busy, busy posts one start', async () => {
  assert.deepEqual(await routesFor([busy, busy, busy]), ['start']);
});

test('transition: busy, ask, busy, replied, idle posts start, waiting, resumed, stop and nothing else', async () => {
  assert.deepEqual(await routesFor([busy, ['permission.asked', { sessionID: 'a' }], busy, ['permission.replied', { sessionID: 'a' }], idle]),
    ['start', 'waiting', 'resumed', 'stop']);
});

test('transition: session.status idle then session.idle posts one stop; the next busy starts again', async () => {
  assert.deepEqual(await routesFor([busy, idleStatus, idle, busy, idle]), ['start', 'stop', 'start', 'stop']);
});

test('transition: a plugin loaded mid-turn reports the first idle it sees once', async () => {
  assert.deepEqual(await routesFor([idle, idleStatus]), ['stop']);
});

test('transition: retry posts nothing, and sessions are tracked separately', async () => {
  assert.deepEqual(await routesFor([['session.status', { sessionID: 'a', status: { type: 'retry' } }]]), []);
  assert.deepEqual(await routesFor([busy, ['session.status', { sessionID: 'b', status: { type: 'busy' } }], busy]), ['start', 'start']);
});

// ── the same managed file also delivers a Memda memory briefing. The tests below drive the REAL
// generated text (loadPlugin) with a stubbed fetch, so the request bytes, the root-session rules and the
// system-array handling are the ones the installed file has. Memda itself is not contacted: these prove
// CTM's own transport and scoping, never what a provider does with the briefing.
const memoryClient = require('../lib/opencode-v2-plugin/memory-client');
const { renderMemoryNotice } = require('../lib/agent-memory-broker');

function jsonResponse(payload, status = 200) {
  return new Response(typeof payload === 'string' ? payload : JSON.stringify(payload), { status });
}

// Answers every fetch (the status posts must keep working) but draws from `responders` ONLY for the
// memory route, so a status post can never consume a memory answer for a later assertion.
function memoryFetch(responders) {
  const calls = [];
  globalThis.fetch = (url, init) => {
    calls.push({ url, init, body: init && init.body ? JSON.parse(init.body) : null });
    if (!String(url).endsWith('/api/agent-memory/context')) return Promise.resolve(jsonResponse({ ok: true }));
    const responder = responders.length > 1 ? responders.shift() : responders[0];
    return Promise.resolve(responder ? responder() : jsonResponse({ status: 'empty' }));
  };
  return calls;
}

const TOUCHED_ENV = ['CTM_TOKEN', 'MEMDA_CTM_TOKEN', 'CTM_API_TOKEN', 'MEMDA_API_TOKEN', 'CTM_SESSION_ID', 'CTM_PORT', 'CTM_MODEL_PROCESS_GENERATION'];
async function withEnv(vars, fn) {
  const saved = {};
  for (const key of TOUCHED_ENV) saved[key] = process.env[key];
  for (const key of TOUCHED_ENV) delete process.env[key];
  for (const [key, value] of Object.entries(vars)) process.env[key] = value;
  try { return await fn(); } finally {
    for (const key of TOUCHED_ENV) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
  }
}

const CTX_URL = (port) => `http://127.0.0.1:${port}/api/agent-memory/context`;
const contextCalls = (calls) => calls.filter((c) => c.url.endsWith('/api/agent-memory/context'));

function rootCreated(id) {
  return { event: { type: 'session.created', properties: { info: { id } } } };
}
function userTurn(parts) {
  return [{ sessionID: 'ses_root' }, { message: { role: 'user' }, parts }];
}

test('the factory source is spliced BY VALUE, escapes and all, and the generated text still parses', () => {
  const factory = memoryClient.createMemoryContextClient.toString();
  assert.ok(factory.startsWith('function createMemoryContextClient('), 'the factory is a plain function declaration');
  assert.equal(/\brequire\s*\(/.test(factory), false, 'the factory imports nothing at runtime');
  assert.equal(/^\s*import\s/m.test(factory), false, 'the factory has no import statement');
  assert.ok(PLUGIN_SOURCE.includes(factory), 'the generated file carries the factory verbatim');
  assert.ok(PLUGIN_SOURCE.includes('const createMemoryContextClient = function createMemoryContextClient('));
  // Interpolation is by VALUE, so escapes and template literals inside the factory reach the file
  // untouched -- and must not be doubled or dropped on the way. Both of these are checked literally:
  // an escape (two characters) and a backtick that the factory's own comments use.
  assert.ok(PLUGIN_SOURCE.includes("var NL = '\\n';"), 'the factory\'s newline escape is not re-escaped by the splice');
  assert.ok(PLUGIN_SOURCE.includes("var BS = '\\\\';"), 'the factory\'s backslash escape is not re-escaped by the splice');
  assert.ok(factory.includes('`'), 'the factory is free to use template literals/backticks in its own text');
  // The generated text compiles. The real ES-module `--check` (a child process, i.e. the integration
  // tier) is owned by tests-integration/status-hook-routes.test.js; this is the same load path as
  // loadPlugin below, so a broken splice fails here as a SyntaxError.
  assert.doesNotThrow(() => new Function(PLUGIN_SOURCE.replace('export const CtmStatusPlugin', 'const CtmStatusPlugin')));
});

test('a created root plus a user turn delivers the briefing into output.system, byte-for-byte and without touching the parts', async () => {
  const calls = await withEnv({ CTM_SESSION_ID: 's1', CTM_PORT: '4567', CTM_MODEL_PROCESS_GENERATION: '3', CTM_TOKEN: 'tok-v1' }, async () => {
    const recorded = memoryFetch([() => jsonResponse({ status: 'ok', context: 'ctx A' })]);
    const hooks = await (await loadPlugin())({ directory: '/w' });
    await hooks.event(rootCreated('ses_root'));
    const parts = [{ type: 'text', text: 'line one\nline two\ttabbed' }, { type: 'file', text: 'not text' }];
    const frozen = JSON.stringify(parts);
    await hooks['chat.message'](...userTurn(parts));
    assert.equal(JSON.stringify(parts), frozen, 'the canonical parts are never mutated');
    const output = { system: ['another plugin\'s instruction'] };
    await hooks['chat.system.transform']({ sessionID: 'ses_root' }, output);
    assert.deepEqual(output.system, ['another plugin\'s instruction', renderMemoryNotice('ctx A')],
      'the notice is APPENDED; unrelated system content survives');
    return recorded;
  });
  const memory = contextCalls(calls);
  assert.equal(memory.length, 1);
  assert.equal(memory[0].url, CTX_URL(4567));
  assert.equal(memory[0].init.method, 'POST');
  assert.equal(memory[0].init.headers.authorization, 'Bearer tok-v1');
  assert.equal(memory[0].body.client, 'opencode');
  assert.equal(memory[0].body.origin, 'native-hook');
  assert.equal(memory[0].body.ctm_session_id, 's1');
  assert.equal(memory[0].body.provider_session_id, 'ses_root');
  assert.equal(memory[0].body.process_generation, 3);
  assert.equal(memory[0].body.prompt, 'line one\nline two\ttabbed');
  assert.equal(calls.filter((c) => c.url.endsWith('/hook/opencode/session')).length, 1, 'the status post still happened');
});

test('the transform appends only for the confirmed ROOT, and for no session at all before one is known', async () => {
  const calls = await withEnv({ CTM_SESSION_ID: 's1', CTM_PORT: '4567', CTM_MODEL_PROCESS_GENERATION: '0', CTM_TOKEN: 'tok-v1' }, async () => {
    const recorded = memoryFetch([() => jsonResponse({ status: 'ok', context: 'ctx A' })]);
    const hooks = await (await loadPlugin())({ directory: '/w' });
    // No session.created yet: nothing is known to be this process's root.
    const early = { system: [] };
    await hooks['chat.system.transform']({ sessionID: 'ses_root' }, early);
    assert.deepEqual(early.system, [], 'an unresolved session is never presumed root');
    await hooks.event(rootCreated('ses_root'));
    // A child session, and a session that is not the root, never retrieve.
    await hooks['chat.message']({ sessionID: 'ses_child' }, { message: { role: 'user' }, parts: [{ type: 'text', text: 'child' }] });
    await hooks['chat.system.transform']({ sessionID: 'ses_child' }, { system: [] });
    const other = { system: [] };
    await hooks['chat.system.transform']({ sessionID: 'ses_other' }, other);
    // An assistant/tool message is not a prompt, so even the root has nothing to retrieve.
    await hooks['chat.message']({ sessionID: 'ses_root' }, { message: { role: 'assistant' }, parts: [{ type: 'text', text: 'reply' }] });
    await hooks['chat.system.transform']({ sessionID: 'ses_root' }, { system: [] });
    assert.equal(contextCalls(recorded).length, 0);
    return recorded;
  });
  assert.equal(contextCalls(calls).length, 0, 'no memory request for a child, an unknown session or a non-user turn');
});

test('a RESUMED root with no session.created is resolved through the SDK, and a mismatch/child/error is never root', async () => {
  const calls = await withEnv({ CTM_SESSION_ID: 's1', CTM_PORT: '4567', CTM_MODEL_PROCESS_GENERATION: '0', CTM_TOKEN: 'tok-v1' }, async () => {
    const recorded = memoryFetch([() => jsonResponse({ status: 'ok', context: 'resumed ctx' })]);
    const ask = [];
    const client = { session: { get: (arg) => { ask.push(arg); return Promise.resolve({ data: { id: 'ses_resumed' } }); } } };
    const hooks = await (await loadPlugin())({ directory: '/w', client });
    const parts = [{ type: 'text', text: 'resumed prompt' }];
    await hooks['chat.message']({ sessionID: 'ses_resumed' }, { message: { role: 'user' }, parts });
    assert.deepEqual(ask, [{ path: { id: 'ses_resumed' } }], 'the SDK is asked about exactly this session id');
    const output = { system: [] };
    await hooks['chat.system.transform']({ sessionID: 'ses_resumed' }, output);
    assert.deepEqual(output.system, [renderMemoryNotice('resumed ctx')]);
    assert.equal(contextCalls(recorded)[0].body.provider_session_id, 'ses_resumed');
    return recorded;
  });
  assert.equal(contextCalls(calls).length, 1);
});

test('a mismatched SDK result, a child result and an SDK failure are all "unknown", never root', async () => {
  const cases = [
    ['mismatched id', { data: { id: 'ses_someone_else' } }],
    ['child', { data: { id: 'ses_x', parentID: 'ses_root' } }],
    ['grandchild', { data: { id: 'ses_x', parentID: 'ses_child' } }],
    ['error object', { error: { message: 'not found' } }],
    ['no data', {}],
    // Strict evidence: a parentID that is not a string proves nothing. Before the fix each of these fell
    // through to 'root' (the old rule was `typeof parentID === 'string' && parentID ? 'child' : 'root'`).
    ['numeric parentID', { data: { id: 'ses_x', parentID: 42 } }],
    ['object parentID', { data: { id: 'ses_x', parentID: { id: 'ses_root' } } }],
    ['boolean parentID', { data: { id: 'ses_x', parentID: false } }],
    ['null-ish string parentID is still a nonempty string', { data: { id: 'ses_x', parentID: 'null' } }],
    // An error ALONGSIDE data is a failed lookup, not a root: it is refused before data is even read.
    ['error beside data', { error: { message: 'boom' }, data: { id: 'ses_x' } }],
    ['error beside child data', { error: { message: 'boom' }, data: { id: 'ses_x', parentID: 'ses_root' } }],
  ];
  for (const [name, result] of cases) {
    const calls = await withEnv({ CTM_SESSION_ID: 's1', CTM_PORT: '4567', CTM_MODEL_PROCESS_GENERATION: '0', CTM_TOKEN: 'tok-v1' }, async () => {
      const recorded = memoryFetch([() => jsonResponse({ status: 'ok', context: 'never' })]);
      const hooks = await (await loadPlugin())({ directory: '/w', client: { session: { get: () => Promise.resolve(result) } } });
      await hooks['chat.message']({ sessionID: 'ses_x' }, { message: { role: 'user' }, parts: [{ type: 'text', text: 'hi' }] });
      const output = { system: [] };
      await hooks['chat.system.transform']({ sessionID: 'ses_x' }, output);
      assert.deepEqual(output.system, [], name);
      return recorded;
    });
    assert.equal(contextCalls(calls).length, 0, name);
  }
  // The POSITIVE half of the same rule: an absent, null or empty-string parentID is real root evidence.
  for (const [name, data] of [['absent', { id: 'ses_x' }], ['null', { id: 'ses_x', parentID: null }], ['empty string', { id: 'ses_x', parentID: '' }]]) {
    const calls = await withEnv({ CTM_SESSION_ID: 's1', CTM_PORT: '4567', CTM_MODEL_PROCESS_GENERATION: '0', CTM_TOKEN: 'tok-v1' }, async () => {
      const recorded = memoryFetch([() => jsonResponse({ status: 'ok', context: 'rooted' })]);
      const hooks = await (await loadPlugin())({ directory: '/w', client: { session: { get: () => Promise.resolve({ data }) } } });
      await hooks['chat.message']({ sessionID: 'ses_x' }, { message: { role: 'user' }, parts: [{ type: 'text', text: 'hi' }] });
      const output = { system: [] };
      await hooks['chat.system.transform']({ sessionID: 'ses_x' }, output);
      assert.deepEqual(output.system, [renderMemoryNotice('rooted')], name);
      return recorded;
    });
    assert.equal(contextCalls(calls).length, 1, name);
  }
  // A throwing/rejecting SDK and a build with no client at all are the same refusal, and never throw.
  for (const client of [{ session: { get: () => Promise.reject(new Error('nope')) } }, { session: { get: () => { throw new Error('nope'); } } }, undefined]) {
    await withEnv({ CTM_SESSION_ID: 's1', CTM_PORT: '4567', CTM_MODEL_PROCESS_GENERATION: '0', CTM_TOKEN: 'tok-v1' }, async () => {
      const calls = memoryFetch([() => jsonResponse({ status: 'ok', context: 'never' })]);
      const hooks = await (await loadPlugin())({ directory: '/w', client });
      await hooks['chat.message']({ sessionID: 'ses_x' }, { message: { role: 'user' }, parts: [{ type: 'text', text: 'hi' }] });
      await hooks['chat.system.transform']({ sessionID: 'ses_x' }, { system: [] });
      assert.equal(contextCalls(calls).length, 0);
    });
  }
});

test('an SDK lookup that outruns the 2 s guard is unknown, never root-presumed', async () => {
  await withEnv({ CTM_SESSION_ID: 's1', CTM_PORT: '4567', CTM_TOKEN: 'tok-v1' }, async () => {
    const calls = memoryFetch([() => jsonResponse({ status: 'ok', context: 'never' })]);
    const hooks = await (await loadPlugin())({ directory: '/w', client: { session: { get: () => new Promise(() => { /* never settles */ }) } } });
    const timers = [];
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    globalThis.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return timers.length; };
    globalThis.clearTimeout = () => {};
    try {
      const pending = hooks['chat.message']({ sessionID: 'ses_slow' }, { message: { role: 'user' }, parts: [{ type: 'text', text: 'hi' }] });
      assert.equal(timers.length, 1, 'the hang guard is armed');
      assert.equal(timers[0].ms, 2000, 'with a bounded 2 s');
      timers[0].fn();
      await pending;
    } finally {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
    }
    const output = { system: [] };
    await hooks['chat.system.transform']({ sessionID: 'ses_slow' }, output);
    assert.deepEqual(output.system, [], 'a timed-out lookup resolves nothing and fetches nothing');
    assert.equal(contextCalls(calls).length, 0);
  });
});

test('a missing bearer means NO memory request while the status posts continue unchanged', async () => {
  const calls = await withEnv({ CTM_SESSION_ID: 's1', CTM_PORT: '4567', CTM_MODEL_PROCESS_GENERATION: '0' }, async () => {
    const recorded = memoryFetch([() => jsonResponse({ status: 'ok', context: 'never' })]);
    const hooks = await (await loadPlugin())({ directory: '/w' });
    await hooks.event(rootCreated('ses_root'));
    await hooks['chat.message'](...userTurn([{ type: 'text', text: 'prompt' }]));
    await hooks['chat.system.transform']({ sessionID: 'ses_root' }, { system: [] });
    await hooks.event({ event: { type: 'session.status', properties: { sessionID: 'ses_root', status: { type: 'busy' } } } });
    await hooks['tool.execute.before']({ tool: 'bash', sessionID: 'ses_root', callID: 'c' }, { args: {} });
    return recorded;
  });
  assert.equal(contextCalls(calls).length, 0, 'no bearer -> not one memory request');
  assert.deepEqual(calls.map((c) => c.url.split('/hook/opencode/')[1]), ['session', 'start', 'menu'],
    'the status routes are exactly what they were before this change');
});

test('no memory call comes from the event, tool, status or title hooks', async () => {
  const calls = await withEnv({ CTM_SESSION_ID: 's1', CTM_PORT: '4567', CTM_MODEL_PROCESS_GENERATION: '0', CTM_TOKEN: 'tok-v1' }, async () => {
    const recorded = memoryFetch([() => jsonResponse({ status: 'ok', context: 'never' })]);
    const hooks = await (await loadPlugin())({ directory: '/w' });
    await hooks.event(rootCreated('ses_root'));
    await hooks.event({ event: { type: 'session.status', properties: { sessionID: 'ses_root', status: { type: 'busy' } } } });
    await hooks.event({ event: { type: 'message.updated', properties: { sessionID: 'ses_root' } } });
    await hooks['tool.execute.before']({ tool: 'bash', sessionID: 'ses_root', callID: 'c' }, { args: {} });
    assert.equal(typeof hooks['chat.title'], 'undefined');
    return recorded;
  });
  assert.equal(contextCalls(calls).length, 0);
});

test('every model call re-retrieves, so a refresh replaces the prior notice and a forget removes it', async () => {
  const calls = await withEnv({ CTM_SESSION_ID: 's1', CTM_PORT: '4567', CTM_MODEL_PROCESS_GENERATION: '0', CTM_TOKEN: 'tok-v1' }, async () => {
    const recorded = memoryFetch([
      () => jsonResponse({ status: 'ok', context: 'first' }),
      () => jsonResponse({ status: 'ok', context: 'second, corrected' }),
      () => jsonResponse({ status: 'empty', context: '' }),
    ]);
    const hooks = await (await loadPlugin())({ directory: '/w' });
    await hooks.event(rootCreated('ses_root'));
    await hooks['chat.message'](...userTurn([{ type: 'text', text: 'p1' }]));
    const output = { system: ['other'] };
    await hooks['chat.system.transform']({ sessionID: 'ses_root' }, output);
    assert.deepEqual(output.system, ['other', renderMemoryNotice('first')]);
    await hooks['chat.system.transform']({ sessionID: 'ses_root' }, output);
    assert.deepEqual(output.system, ['other', renderMemoryNotice('second, corrected')], 'no duplicate, no stale notice');
    await hooks['chat.system.transform']({ sessionID: 'ses_root' }, output);
    assert.deepEqual(output.system, ['other'], 'a forgotten record leaves the array as it was');
    return recorded;
  });
  assert.equal(contextCalls(calls).length, 3, 'each call retrieved again; nothing was cached');
});

test('an error, a malformed body, an over-budget notice and a dead transport all leave the turn working', async () => {
  const calls = await withEnv({ CTM_SESSION_ID: 's1', CTM_PORT: '4567', CTM_MODEL_PROCESS_GENERATION: '0', CTM_TOKEN: 'tok-v1' }, async () => {
    const wrapper = renderMemoryNotice('').length;
    const recorded = memoryFetch([
      () => jsonResponse({ status: 'ok', context: 'x'.repeat(1800 - wrapper + 1) }),
      () => new Response('not json', { status: 200 }),
      () => jsonResponse({ status: 'degraded' }),
      () => jsonResponse({ status: 'ok', context: 'boom' }, 500),
      () => { throw new Error('transport down'); },
    ]);
    const hooks = await (await loadPlugin())({ directory: '/w' });
    await hooks.event(rootCreated('ses_root'));
    await hooks['chat.message'](...userTurn([{ type: 'text', text: 'p' }]));
    const output = { system: ['kept'] };
    for (let i = 0; i < 5; i += 1) {
      output.system.length = 1;
      await hooks['chat.system.transform']({ sessionID: 'ses_root' }, output);
      assert.deepEqual(output.system, ['kept'], `attempt ${i} appended nothing and threw nothing`);
    }
    // The status behaviour is untouched by any of it.
    await hooks.event({ event: { type: 'session.status', properties: { sessionID: 'ses_root', status: { type: 'busy' } } } });
    assert.equal(recorded.filter((c) => c.url.endsWith('/hook/opencode/start')).length, 1);
    return recorded;
  });
  assert.equal(contextCalls(calls).length, 5, 'all five attempts reached the transport');
});

test('at most ONE root is ever captured -- once a session is the root, no other session can take its place', async () => {
  await withEnv({ CTM_SESSION_ID: 's1', CTM_PORT: '4567', CTM_MODEL_PROCESS_GENERATION: '0', CTM_TOKEN: 'tok-v1' }, async () => {
    const calls = memoryFetch([() => jsonResponse({ status: 'ok', context: 'brief' })]);
    let asks = 0;
    const client = { session: { get: async (arg) => { asks += 1; return { data: { id: arg.path.id } }; } } };
    const hooks = await (await loadPlugin())({ directory: '/w', client });
    // ses_a resolves FIRST through the SDK and becomes the process's one root.
    await hooks['chat.message']({ sessionID: 'ses_a' }, { message: { role: 'user' }, parts: [{ type: 'text', text: 'prompt a' }] });
    assert.equal(asks, 1, 'the unknown session was resolved through the SDK');
    // A later turn in ANOTHER session is not even looked up: the confirmed root is final, so a second
    // session can never be adopted (and its prompt is never recorded as the root's).
    await hooks['chat.message']({ sessionID: 'ses_b' }, { message: { role: 'user' }, parts: [{ type: 'text', text: 'prompt b' }] });
    assert.equal(asks, 1, 'the confirmed root is not re-resolved for every later session');
    const b = { system: [] };
    await hooks['chat.system.transform']({ sessionID: 'ses_b' }, b);
    assert.deepEqual(b.system, [], 'the later session neither replaced the root nor added a notice');
    const a = { system: [] };
    await hooks['chat.system.transform']({ sessionID: 'ses_a' }, a);
    assert.deepEqual(a.system, [renderMemoryNotice('brief')], 'the first confirmed root is the one that retrieves');
    assert.equal(contextCalls(calls).length, 1);
    assert.equal(contextCalls(calls)[0].body.provider_session_id, 'ses_a');
    assert.equal(contextCalls(calls)[0].body.prompt, 'prompt a', 'the other session\'s turn never became the root prompt');
  });
});

test('session.created root evidence is the SAME strict rule as the SDK path (a malformed parentID is neither child nor root)', async () => {
  // Before the fix the event path used `if (parentId && sid) children.add(sid); else if (…) rootId = sid`,
  // so a parentID of 42 (or {} or false) fell into the root branch and this process adopted the session.
  for (const parentID of [42, {}, false, []]) {
    const calls = await withEnv({ CTM_SESSION_ID: 's1', CTM_PORT: '4567', CTM_MODEL_PROCESS_GENERATION: '0', CTM_TOKEN: 'tok-v1' }, async () => {
      const recorded = memoryFetch([() => jsonResponse({ status: 'ok', context: 'never' })]);
      const hooks = await (await loadPlugin())({ directory: '/w' });
      await hooks.event({ event: { type: 'session.created', properties: { info: { id: 'ses_x', parentID } } } });
      await hooks['chat.message']({ sessionID: 'ses_x' }, { message: { role: 'user' }, parts: [{ type: 'text', text: 'hi' }] });
      const output = { system: [] };
      await hooks['chat.system.transform']({ sessionID: 'ses_x' }, output);
      assert.deepEqual(output.system, [], `malformed parentID ${JSON.stringify(parentID)} must not become the root`);
      // The status contract is untouched: the created event still posts, with an EMPTY parent_session_id
      // (a non-string parent is not a session id).
      const posted = recorded.filter((c) => c.url.endsWith('/hook/opencode/session'));
      assert.equal(posted.length, 1);
      assert.equal(posted[0].body.parent_session_id, '');
      return recorded;
    });
    assert.equal(contextCalls(calls).length, 0);
  }
  // A genuine child event still lands on the child list, and a parentless one is still the root.
  await withEnv({ CTM_SESSION_ID: 's1', CTM_PORT: '4567', CTM_MODEL_PROCESS_GENERATION: '0', CTM_TOKEN: 'tok-v1' }, async () => {
    const calls = memoryFetch([() => jsonResponse({ status: 'ok', context: 'rooted' })]);
    const hooks = await (await loadPlugin())({ directory: '/w' });
    await hooks.event({ event: { type: 'session.created', properties: { info: { id: 'ses_kid', parentID: 'ses_root' } } } });
    await hooks.event(rootCreated('ses_root'));
    await hooks['chat.message']({ sessionID: 'ses_kid' }, { message: { role: 'user' }, parts: [{ type: 'text', text: 'child turn' }] });
    await hooks['chat.message'](...userTurn([{ type: 'text', text: 'root turn' }]));
    const output = { system: [] };
    await hooks['chat.system.transform']({ sessionID: 'ses_root' }, output);
    assert.deepEqual(output.system, [renderMemoryNotice('rooted')]);
    assert.equal(contextCalls(calls).length, 1, 'the child turn retrieved nothing');
    assert.equal(contextCalls(calls)[0].body.provider_session_id, 'ses_root');
  });
});

test('one unresolved SDK lookup at a time -- a hung get is not restarted by the next turn, and is reusable once it settles', async () => {
  await withEnv({ CTM_SESSION_ID: 's1', CTM_PORT: '4567', CTM_MODEL_PROCESS_GENERATION: '0', CTM_TOKEN: 'tok-v1' }, async () => {
    const calls = memoryFetch([() => jsonResponse({ status: 'ok', context: 'late root' })]);
    const settle = [];
    let asks = 0;
    const client = { session: { get: () => { asks += 1; return new Promise((resolve, reject) => settle.push({ resolve, reject })); } } };
    const hooks = await (await loadPlugin())({ directory: '/w', client });
    const timers = [];
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    globalThis.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return timers.length; };
    globalThis.clearTimeout = () => {};
    try {
      const turn = (sid) => hooks['chat.message']({ sessionID: sid }, { message: { role: 'user' }, parts: [{ type: 'text', text: 'hi' }] });
      const first = turn('ses_a');
      await new Promise((resolve) => setImmediate(resolve)); // the SDK call is issued on a microtask
      assert.equal(asks, 1, 'the first unknown session starts a lookup');
      timers[0].fn(); // the caller's 2 s guard elapses while the call is still unresolved
      await first;
      const second = turn('ses_b');
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(asks, 1, 'the unresolved lookup is not restarted for the next turn');
      await second;
      assert.equal(timers.length, 1, 'and no second guard was even armed');
      // The original call finally settles: the reservation is released and a later turn may look up again.
      settle[0].resolve({ data: { id: 'ses_a' } });
      await new Promise((resolve) => setImmediate(resolve));
      const third = turn('ses_a');
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(asks, 2, 'the reservation is released when the actual call settles');
      timers[1].fn();
      await third;
    } finally {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
    }
    // ses_a was never confirmed (its lookup was abandoned), so it stays unknown: no briefing, no request.
    const output = { system: [] };
    await hooks['chat.system.transform']({ sessionID: 'ses_a' }, output);
    assert.deepEqual(output.system, []);
    assert.equal(contextCalls(calls).length, 0);
  });
});

test('our notice is removed by SLOT+VALUE, so an identical notice another plugin added survives', async () => {
  await withEnv({ CTM_SESSION_ID: 's1', CTM_PORT: '4567', CTM_MODEL_PROCESS_GENERATION: '0', CTM_TOKEN: 'tok-v1' }, async () => {
    const calls = memoryFetch([() => jsonResponse({ status: 'ok', context: 'same record' })]);
    const hooks = await (await loadPlugin())({ directory: '/w' });
    await hooks.event(rootCreated('ses_root'));
    await hooks['chat.message'](...userTurn([{ type: 'text', text: 'p' }]));
    // Another plugin put a BYTE-IDENTICAL notice on the same array before us. A value search would find
    // this one first and delete it, so ownership is remembered as (slot, value) instead.
    const foreign = renderMemoryNotice('same record');
    const output = { system: [foreign] };
    await hooks['chat.system.transform']({ sessionID: 'ses_root' }, output);
    assert.equal(output.system.length, 2);
    assert.equal(output.system[0], foreign, 'the other plugin\'s identical notice is untouched');
    assert.equal(output.system[1], foreign);
    // A refresh replaces OUR slot only.
    await hooks['chat.system.transform']({ sessionID: 'ses_root' }, output);
    assert.equal(output.system.length, 2, 'no duplicate, no stale copy');
    assert.equal(output.system[0], foreign, 'still the other plugin\'s copy at index 0');
    assert.equal(output.system[1], renderMemoryNotice('same record'));
    assert.equal(contextCalls(calls).length, 2);
    // A host that REWRITES the string at our index (rather than removing it) cannot be distinguished
    // from another plugin's edit: we then leave the array alone instead of deleting a stranger's content.
    // (This is the unavoidable limit of ownership over equal PRIMITIVE strings: if the host reorders or
    // rewrites equal strings behind us, "ours" is only the slot we recorded.)
    output.system[1] = 'someone else rewrote this slot';
    await hooks['chat.system.transform']({ sessionID: 'ses_root' }, output);
    assert.deepEqual(output.system.slice(0, 2), [foreign, 'someone else rewrote this slot'], 'nothing foreign was removed');
    assert.equal(output.system.length, 3, 'our new copy is appended after the rewritten slot');
  });
});

test('an image-only NEWEST turn from the confirmed root clears the stale prompt (old notice removed, no re-retrieval)', async () => {
  await withEnv({ CTM_SESSION_ID: 's1', CTM_PORT: '4567', CTM_MODEL_PROCESS_GENERATION: '0', CTM_TOKEN: 'tok-v1' }, async () => {
    const calls = memoryFetch([() => jsonResponse({ status: 'ok', context: 'first briefing' })]);
    const hooks = await (await loadPlugin())({ directory: '/w' });
    await hooks.event(rootCreated('ses_root'));
    // 1. A user turn WITH text: the root is confirmed and its text is the prompt.
    await hooks['chat.message'](...userTurn([{ type: 'text', text: 'what did we decide about X?' }]));
    const output = { system: ['other plugin content'] };
    await hooks['chat.system.transform']({ sessionID: 'ses_root' }, output);
    assert.deepEqual(output.system, ['other plugin content', renderMemoryNotice('first briefing')],
      'the briefing is appended beside the other plugin\'s content');
    assert.equal(contextCalls(calls).length, 1);
    assert.equal(contextCalls(calls)[0].body.prompt, 'what did we decide about X?');
    // 2. The NEWEST user turn is IMAGE ONLY. Before the fix `if (!text) return` kept the PREVIOUS turn's
    // text in latestPrompt, so this turn retrieved against stale text again.
    await hooks['chat.message'](...userTurn([{ type: 'image', url: 'file:///tmp/shot.png' }]));
    await hooks['chat.system.transform']({ sessionID: 'ses_root' }, output);
    assert.deepEqual(output.system, ['other plugin content'],
      'our stale notice was removed and nothing was appended');
    assert.equal(contextCalls(calls).length, 1, 'no new memory fetch: an image-only turn has no prompt');
    // 3. The same for a user turn whose parts are all non-text, and for a turn with no parts at all.
    await hooks['chat.message'](...userTurn([{ type: 'file', text: 'not text' }, { type: 'reasoning', text: 'thinking' }]));
    await hooks['chat.message'](...userTurn([]));
    await hooks['chat.system.transform']({ sessionID: 'ses_root' }, output);
    assert.equal(contextCalls(calls).length, 1, 'still no stale re-retrieval');
    // 4. A later turn WITH text retrieves again, and a child's text-less turn never clears the root prompt.
    await hooks['chat.message'](...userTurn([{ type: 'text', text: 'and now?' }]));
    await hooks.event({ event: { type: 'session.created', properties: { info: { id: 'ses_child', parentID: 'ses_root' } } } });
    await hooks['chat.message']({ sessionID: 'ses_child' }, { message: { role: 'user' }, parts: [{ type: 'image', url: 'file:///tmp/child.png' }] });
    await hooks['chat.system.transform']({ sessionID: 'ses_root' }, output);
    assert.equal(contextCalls(calls).length, 2);
    assert.equal(contextCalls(calls)[1].body.prompt, 'and now?', 'the child\'s text-less turn did not clear the root prompt');
    assert.deepEqual(output.system, ['other plugin content', renderMemoryNotice('first briefing')],
      'the other plugin\'s content still survives every refresh');
  });
});

test('the generated file escapes the closing delimiter of the notice (shared renderer byte-for-byte)', async () => {
  const context = 'see </memda-memory> and also </MEMDA-Memory> for the boundary';
  await withEnv({ CTM_SESSION_ID: 's1', CTM_PORT: '4567', CTM_MODEL_PROCESS_GENERATION: '0', CTM_TOKEN: 'tok-v1' }, async () => {
    memoryFetch([() => jsonResponse({ status: 'ok', context })]);
    const hooks = await (await loadPlugin())({ directory: '/w' });
    await hooks.event(rootCreated('ses_root'));
    await hooks['chat.message'](...userTurn([{ type: 'text', text: 'p' }]));
    const output = { system: [] };
    await hooks['chat.system.transform']({ sessionID: 'ses_root' }, output);
    assert.deepEqual(output.system, [renderMemoryNotice(context)], 'the spliced factory renders the broker envelope exactly');
    assert.ok(output.system[0].includes('<\\/memda-memory>'), 'and escapes the delimiter so the record cannot close its own wrapper');
  });
});

test('a huge user turn is bounded while it is assembled, and the parts after the bound are never copied', async () => {
  const calls = await withEnv({ CTM_SESSION_ID: 's1', CTM_PORT: '4567', CTM_MODEL_PROCESS_GENERATION: '0', CTM_TOKEN: 'tok-v1' }, async () => {
    const recorded = memoryFetch([() => jsonResponse({ status: 'ok', context: 'x' })]);
    const hooks = await (await loadPlugin())({ directory: '/w' });
    await hooks.event(rootCreated('ses_root'));
    await hooks['chat.message'](...userTurn([{ type: 'text', text: 'a'.repeat(200000) }, { type: 'text', text: 'TAIL' }]));
    const output = { system: [] };
    await hooks['chat.system.transform']({ sessionID: 'ses_root' }, output);
    assert.equal(output.system.length, 1);
    return recorded;
  });
  const prompt = contextCalls(calls)[0].body.prompt;
  assert.equal(prompt.length, 8000);
  assert.equal(prompt, 'a'.repeat(8000), 'the bound is applied as the text is assembled, not to a copy of the whole turn');
});
