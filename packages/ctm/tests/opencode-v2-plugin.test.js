'use strict';

// The OpenCode 2.x CTM plugin. It runs inside
// OpenCode's private server, so the test drives it through a FAKE ctx (fake switchModel, an
// async-iterable event stream, location.directory) and a stubbed globalThis.fetch. The require is a
// literal path (the dynamic-require lint refuses computed requires); the module is CommonJS.

const assert = require('node:assert/strict');
const test = require('node:test');

const plugin = require('../lib/opencode-v2-plugin/server.js');

// A controllable async-iterable event source: push() hands the loop one event, end() closes it.
function eventStream() {
  const queue = [];
  let resolveNext = null;
  let done = false;
  const iterable = {
    [Symbol.asyncIterator]() {
      return {
        next() {
          if (queue.length) return Promise.resolve({ value: queue.shift(), done: false });
          if (done) return Promise.resolve({ value: undefined, done: true });
          return new Promise((resolve) => { resolveNext = resolve; });
        },
      };
    },
  };
  return {
    iterable,
    push(ev) {
      if (resolveNext) { const resolve = resolveNext; resolveNext = null; resolve({ value: ev, done: false }); }
      else queue.push(ev);
    },
    end() {
      done = true;
      if (resolveNext) { const resolve = resolveNext; resolveNext = null; resolve({ value: undefined, done: true }); }
    },
  };
}

// Let the (unawaited) status loop drain: it resumes in a microtask after each pushed event.
async function flush() {
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

let savedFetch;
test.before(() => { savedFetch = globalThis.fetch; });
test.after(() => { globalThis.fetch = savedFetch; });

function stubFetch(calls, impl) {
  globalThis.fetch = (url, opts) => {
    calls.push({ url, opts });
    return impl ? impl(url, opts) : Promise.resolve({ ok: true });
  };
}

function makeCtx({ options, switchModel, events = eventStream(), hook }) {
  const session = { switchModel: switchModel || (async () => undefined) };
  // The 2.2.5 context-hook seam. Absent by default, which is also the "this build has no
  // context hook" case the status plugin must survive.
  if (hook) session.hook = hook;
  return { ctx: { options, session, event: { subscribe: () => events.iterable }, location: { directory: '/tmp/tab-dir' } }, events, session };
}

const STARTED = (sessionID) => ({ type: 'session.execution.started', data: { sessionID } });
const SUCCEEDED = (sessionID) => ({ type: 'session.execution.succeeded', data: { sessionID } });
const STEP_ENDED = (sessionID) => ({ type: 'session.execution.step.ended', data: { sessionID, finish: 'stop' } });
// The OpenCode 2.x permission events (cited @opencode/schema@2.2.5 dist/permission.d.ts).
const ASKED = (sessionID) => ({ type: 'permission.asked', data: { sessionID, action: 'bash', resources: ['cmd'], id: 'per_1' } });
const REPLIED = (sessionID) => ({ type: 'permission.replied', data: { sessionID, requestID: 'per_1', reply: 'once' } });
// Per-request-id variants (the pending-ask count keys on the id) and the 2.x session.created
// shape observed on 2.2.4: { sessionID, parentID } at the top level of data.
const ASKED_ID = (sessionID, id) => ({ type: 'permission.asked', data: { sessionID, action: 'shell', resources: ['true'], id } });
const REPLIED_ID = (sessionID, requestID) => ({ type: 'permission.replied', data: { sessionID, requestID, reply: 'once' } });
const CREATED = (sessionID, parentID) => ({ type: 'session.created', data: { sessionID, parentID } });

test('started posts one start; succeeded posts one stop; repeats post nothing extra', async () => {
  const calls = [];
  stubFetch(calls);
  const events = eventStream();
  const { ctx } = makeCtx({ options: { ctm_port: '4321', ctm_session_id: 'tab-test', process_generation: '1', session_id: 'ses_x' }, events });

  await plugin.setup(ctx);
  events.push(STARTED('ses_x'));
  await flush();
  assert.equal(calls.length, 1, 'started -> one post');
  assert.equal(calls[0].url, 'http://127.0.0.1:4321/hook/opencode/start');
  assert.equal(calls[0].opts.method, 'POST');
  assert.equal(calls[0].opts.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[0].opts.body), {
    ctm_id: 'tab-test', process_generation: '1', cwd: '/tmp/tab-dir', session_id: 'ses_x',
  });
  assert.ok(calls[0].opts.signal, 'the request carries an abort signal');

  events.push(STARTED('ses_x'));
  await flush();
  assert.equal(calls.length, 1, 'a repeated started posts nothing extra');

  events.push(SUCCEEDED('ses_x'));
  await flush();
  assert.equal(calls.length, 2, 'succeeded -> one stop');
  assert.equal(calls[1].url, 'http://127.0.0.1:4321/hook/opencode/stop');

  events.push(SUCCEEDED('ses_x'));
  await flush();
  assert.equal(calls.length, 2, 'a repeated succeeded posts nothing extra');

  events.push(STARTED('ses_x'));
  events.push(STEP_ENDED('ses_x'));
  await flush();
  assert.equal(calls.length, 4, 'a new turn re-arms: started -> start, another execution.* -> stop');
  assert.equal(calls[2].url, 'http://127.0.0.1:4321/hook/opencode/start');
  assert.equal(calls[3].url, 'http://127.0.0.1:4321/hook/opencode/stop');
  events.end();
});

test('an event for ANOTHER session id posts nothing', async () => {
  const calls = [];
  stubFetch(calls);
  const events = eventStream();
  const { ctx } = makeCtx({ options: { ctm_port: '4321', ctm_session_id: 'tab-test', session_id: 'ses_mine' }, events });

  await plugin.setup(ctx);
  events.push(STARTED('ses_other'));
  events.push(SUCCEEDED('ses_other'));
  events.push({ type: 'session.execution.started' });
  events.push({ type: 'session.step.started', data: { sessionID: 'ses_mine' } });
  await flush();
  assert.equal(calls.length, 0, 'only session.execution.* of THIS session is a transition');
  events.push(STARTED('ses_mine'));
  await flush();
  assert.equal(calls.length, 1, 'the tab\'s own started still posts');
  events.end();
});

test('a rejecting fetch never makes setup reject', async () => {
  const calls = [];
  stubFetch(calls, () => Promise.reject(new Error('connection refused')));
  // A synchronous throw from fetch is the same story.
  const syncThrow = [];
  const events = eventStream();
  const { ctx } = makeCtx({ options: { ctm_port: '4321', ctm_session_id: 'tab-test', session_id: 'ses_x' }, events });
  await assert.doesNotReject(() => plugin.setup(ctx));
  events.push(STARTED('ses_x'));
  await flush();
  assert.equal(calls.length, 1);
  globalThis.fetch = (url, opts) => { syncThrow.push({ url, opts }); throw new Error('sync boom'); };
  events.push(SUCCEEDED('ses_x'));
  await flush();
  assert.equal(syncThrow.length, 1, 'a synchronous fetch throw is swallowed too');
  events.end();
});

test('switch_model absent -> switchModel is never called', async () => {
  const calls = [];
  stubFetch(calls);
  let called = 0;
  const { ctx } = makeCtx({ options: { ctm_port: '4321', ctm_session_id: 'tab-test', session_id: 'ses_x' }, switchModel: async () => { called += 1; } });
  await plugin.setup(ctx);
  assert.equal(called, 0);
});

test('switch_model present -> switchModel called once with the options object', async () => {
  const calls = [];
  stubFetch(calls);
  const seen = [];
  const sw = { sessionID: 'ses_x', model: { providerID: 'probe', id: 'm3' } };
  const { ctx } = makeCtx({ options: { ctm_port: '4321', ctm_session_id: 'tab-test', session_id: 'ses_x', switch_model: sw }, switchModel: async (arg) => { seen.push(arg); } });
  await plugin.setup(ctx);
  assert.deepEqual(seen, [sw]);
});

test('a NotFoundError switch stays silent; any other error writes one stderr line', async () => {
  const calls = [];
  stubFetch(calls);
  const chunks = [];
  const originalWrite = process.stderr.write;
  process.stderr.write = (chunk) => { chunks.push(String(chunk)); return true; };
  try {
    const notFound = Object.assign(new Error('session not found'), { _tag: 'Session.NotFoundError' });
    await plugin.setup(makeCtx({ options: { ctm_port: '4321', ctm_session_id: 'tab-test', session_id: 'ses_x', switch_model: { sessionID: 'ses_x', model: { providerID: 'p', id: 'm' } } }, switchModel: async () => { throw notFound; } }).ctx);
    assert.equal(chunks.length, 0, 'Session.NotFoundError is the expected fresh-tab case: silent');

    await plugin.setup(makeCtx({ options: { ctm_port: '4321', ctm_session_id: 'tab-test', session_id: 'ses_x', switch_model: { sessionID: 'ses_x', model: { providerID: 'p', id: 'm' } } }, switchModel: async () => { throw new Error('boom-other'); } }).ctx);
    assert.equal(chunks.length, 1, 'any other rejection is one stderr line');
    assert.match(chunks[0], /^\[ctm\.status\] switchModel failed: boom-other\n$/);
  } finally { process.stderr.write = originalWrite; }
});

test('a throwing switchModel never makes setup reject', async () => {
  const calls = [];
  stubFetch(calls);
  const ctx = makeCtx({ options: { ctm_port: '4321', ctm_session_id: 'tab-test', session_id: 'ses_x', switch_model: { sessionID: 'ses_x', model: { providerID: 'p', id: 'm' } } }, switchModel: () => { throw new Error('sync throw'); } }).ctx;
  const originalWrite = process.stderr.write;
  process.stderr.write = () => true; // the non-NotFound report is asserted in the test above; keep output clean
  try {
    await assert.doesNotReject(() => plugin.setup(ctx));
  } finally { process.stderr.write = originalWrite; }
});

test('a missing ctm_port or ctm_session_id leaves the plugin inert (no subscribe)', async () => {
  const calls = [];
  stubFetch(calls);
  for (const options of [
    { ctm_session_id: 'tab-test', session_id: 'ses_x' },
    { ctm_port: '4321', session_id: 'ses_x' },
    { ctm_port: '', ctm_session_id: '', session_id: 'ses_x' },
  ]) {
    let subscribed = 0;
    const ctx = {
      options,
      session: { switchModel: async () => undefined },
      event: { subscribe: () => { subscribed += 1; return eventStream().iterable; } },
      location: { directory: '/tmp/tab-dir' },
    };
    await plugin.setup(ctx);
    assert.equal(subscribed, 0, 'no port/id -> event.subscribe is never called');
  }
  assert.equal(calls.length, 0);
});

test('the module is the CommonJS { id, setup } shape OpenCode 2.x loads', () => {
  assert.equal(typeof plugin.setup, 'function');
  assert.equal(plugin.id, 'ctm.status');
  assert.equal(plugin.default, plugin, 'module.exports.default is the same object');
});

// The 2.x waiting follow-up:
// 2.x waiting. permission.asked -> 'waiting', permission.replied -> 'resumed', own session only,
// the same makePost body as start/stop. A permission event never changes the busy flag.

test('permission.asked for this session posts one waiting with the start/stop body', async () => {
  const calls = [];
  stubFetch(calls);
  const events = eventStream();
  const { ctx } = makeCtx({ options: { ctm_port: '4321', ctm_session_id: 'tab-test', process_generation: '1', session_id: 'ses_x' }, events });

  await plugin.setup(ctx);
  events.push(ASKED('ses_x'));
  await flush();
  assert.equal(calls.length, 1, 'permission.asked -> one post');
  assert.equal(calls[0].url, 'http://127.0.0.1:4321/hook/opencode/waiting');
  assert.equal(calls[0].opts.method, 'POST');
  assert.equal(calls[0].opts.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[0].opts.body), {
    ctm_id: 'tab-test', process_generation: '1', cwd: '/tmp/tab-dir', session_id: 'ses_x',
  });
  assert.ok(calls[0].opts.signal, 'the request carries an abort signal');
  events.end();
});

test('permission.replied for this session posts one resumed', async () => {
  const calls = [];
  stubFetch(calls);
  const events = eventStream();
  const { ctx } = makeCtx({ options: { ctm_port: '4321', ctm_session_id: 'tab-test', session_id: 'ses_x' }, events });

  await plugin.setup(ctx);
  events.push(REPLIED('ses_x'));
  await flush();
  assert.equal(calls.length, 1, 'permission.replied -> one post');
  assert.equal(calls[0].url, 'http://127.0.0.1:4321/hook/opencode/resumed');
  assert.equal(calls[0].opts.method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].opts.body), {
    ctm_id: 'tab-test', cwd: '/tmp/tab-dir', session_id: 'ses_x',
  });
  events.end();
});

test('a permission event for ANOTHER session id posts nothing', async () => {
  const calls = [];
  stubFetch(calls);
  const events = eventStream();
  const { ctx } = makeCtx({ options: { ctm_port: '4321', ctm_session_id: 'tab-test', session_id: 'ses_mine' }, events });

  await plugin.setup(ctx);
  events.push(ASKED('ses_other'));
  events.push(REPLIED('ses_other'));
  events.push({ type: 'permission.asked' });
  await flush();
  assert.equal(calls.length, 0, 'a permission event of another session is ignored');
  events.push(ASKED('ses_mine'));
  events.push(REPLIED('ses_mine'));
  await flush();
  assert.equal(calls.length, 2, 'the tab\'s own permission events still post');
  assert.equal(calls[0].url, 'http://127.0.0.1:4321/hook/opencode/waiting');
  assert.equal(calls[1].url, 'http://127.0.0.1:4321/hook/opencode/resumed');
  events.end();
});

test('permission events never change the busy flag (posts start, waiting, resumed, stop in order)', async () => {
  const calls = [];
  stubFetch(calls);
  const events = eventStream();
  const { ctx } = makeCtx({ options: { ctm_port: '4321', ctm_session_id: 'tab-test', session_id: 'ses_x' }, events });

  await plugin.setup(ctx);
  events.push(STARTED('ses_x'));
  events.push(ASKED('ses_x'));
  events.push(REPLIED('ses_x'));
  events.push(SUCCEEDED('ses_x'));
  await flush();
  assert.deepEqual(calls.map((c) => c.url.split('/').pop()), ['start', 'waiting', 'resumed', 'stop'],
    'busy survived the permission events: started -> start ... succeeded -> stop');

  // An ask while NOT busy leaves busy false, so the next started still re-arms.
  events.push(ASKED('ses_x'));
  await flush();
  assert.equal(calls.length, 5);
  assert.equal(calls[4].url, 'http://127.0.0.1:4321/hook/opencode/waiting');
  events.push(STARTED('ses_x'));
  await flush();
  assert.equal(calls.length, 6, 'an ask did not set busy, so started posts start');
  assert.equal(calls[5].url, 'http://127.0.0.1:4321/hook/opencode/start');
  events.end();
});

// Subagent sessions for the follow-up:
// a subagent (task tool) runs in its own session. Observed on 2.2.4: the child's ask carries
// the CHILD session id and that its session.created carries data.parentID = the parent's id, so the
// plugin tracks descendants by parentID and accepts their permission events; turn state stays own-only.

test('a child session ask posts one waiting and its reply one resumed', async () => {
  const calls = [];
  stubFetch(calls);
  const events = eventStream();
  const { ctx } = makeCtx({ options: { ctm_port: '4321', ctm_session_id: 'tab-test', session_id: 'ses_x' }, events });

  await plugin.setup(ctx);
  events.push(CREATED('ses_child', 'ses_x'));
  events.push(ASKED('ses_child'));
  await flush();
  assert.equal(calls.length, 1, 'the child ask -> one post');
  assert.equal(calls[0].url, 'http://127.0.0.1:4321/hook/opencode/waiting');

  events.push(REPLIED('ses_child'));
  await flush();
  assert.equal(calls.length, 2, 'the child reply -> one post');
  assert.equal(calls[1].url, 'http://127.0.0.1:4321/hook/opencode/resumed');
  events.end();
});

test('an ask before the child session.created is seen posts nothing', async () => {
  const calls = [];
  stubFetch(calls);
  const events = eventStream();
  const { ctx } = makeCtx({ options: { ctm_port: '4321', ctm_session_id: 'tab-test', session_id: 'ses_x' }, events });

  await plugin.setup(ctx);
  events.push(ASKED('ses_child')); // the child is not known yet: still another session
  await flush();
  assert.equal(calls.length, 0, 'an unknown session id is not the tab and posts nothing');
  events.push(CREATED('ses_child', 'ses_x'));
  events.push(ASKED('ses_child'));
  await flush();
  assert.equal(calls.length, 1, 'once created, the child ask posts');
  events.end();
});

test('a grandchild (parentID = the child id) ask posts waiting', async () => {
  const calls = [];
  stubFetch(calls);
  const events = eventStream();
  const { ctx } = makeCtx({ options: { ctm_port: '4321', ctm_session_id: 'tab-test', session_id: 'ses_x' }, events });

  await plugin.setup(ctx);
  events.push(CREATED('ses_child', 'ses_x'));
  events.push(CREATED('ses_grand', 'ses_child')); // parentID is the child, not the tab
  await flush();
  assert.equal(calls.length, 0, 'session.created alone is not a status post');
  events.push(ASKED('ses_grand'));
  await flush();
  assert.equal(calls.length, 1, 'the grandchild ask posts');
  assert.equal(calls[0].url, 'http://127.0.0.1:4321/hook/opencode/waiting');
  events.push(REPLIED('ses_grand'));
  await flush();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, 'http://127.0.0.1:4321/hook/opencode/resumed');
  events.end();
});

test('a session created under ANOTHER parent posts nothing, nor does its descendant', async () => {
  const calls = [];
  stubFetch(calls);
  const events = eventStream();
  const { ctx } = makeCtx({ options: { ctm_port: '4321', ctm_session_id: 'tab-test', session_id: 'ses_mine' }, events });

  await plugin.setup(ctx);
  events.push(CREATED('ses_other', 'ses_elsewhere'));
  events.push(CREATED('ses_other_child', 'ses_other')); // a known id, but not this tab's descendant
  events.push(ASKED('ses_other'));
  events.push(ASKED('ses_other_child'));
  events.push(REPLIED('ses_other'));
  events.push(CREATED('ses_orphan', null)); // no parentID at all
  events.push(ASKED('ses_orphan'));
  await flush();
  assert.equal(calls.length, 0, 'only this tab and its descendants are reported');
  events.push(ASKED('ses_mine'));
  await flush();
  assert.equal(calls.length, 1, 'the tab\'s own ask still posts');
  assert.equal(calls[0].url, 'http://127.0.0.1:4321/hook/opencode/waiting');
  events.end();
});

test('overlapping asks post one waiting then one resumed, after the LAST reply', async () => {
  const calls = [];
  stubFetch(calls);
  const events = eventStream();
  const { ctx } = makeCtx({ options: { ctm_port: '4321', ctm_session_id: 'tab-test', session_id: 'ses_x' }, events });

  await plugin.setup(ctx);
  events.push(CREATED('ses_child', 'ses_x'));
  events.push(ASKED_ID('ses_x', 'per_a'));
  await flush();
  assert.deepEqual(calls.map((c) => c.url.split('/').pop()), ['waiting'], 'the tab ask -> one waiting');

  events.push(ASKED_ID('ses_child', 'per_b'));
  await flush();
  assert.equal(calls.length, 1, 'the child ask while one is open posts nothing (one waiting per overlap)');

  events.push(REPLIED_ID('ses_x', 'per_a'));
  await flush();
  assert.equal(calls.length, 1, 'the first reply leaves the child ask open: no resumed yet');

  events.push(REPLIED_ID('ses_child', 'per_b'));
  await flush();
  assert.deepEqual(calls.map((c) => c.url.split('/').pop()), ['waiting', 'resumed'],
    'exactly one waiting then exactly one resumed, the resumed only after the last reply');
  events.end();
});

test('a repeated ask id does not re-open the pair; an unknown reply id is a no-op', async () => {
  const calls = [];
  stubFetch(calls);
  const events = eventStream();
  const { ctx } = makeCtx({ options: { ctm_port: '4321', ctm_session_id: 'tab-test', session_id: 'ses_x' }, events });

  await plugin.setup(ctx);
  events.push(ASKED_ID('ses_x', 'per_a'));
  events.push(ASKED_ID('ses_x', 'per_a'));
  await flush();
  assert.equal(calls.length, 1, 'the same open ask id is one pending ask');
  events.push(REPLIED_ID('ses_x', 'per_never_seen'));
  await flush();
  assert.equal(calls.length, 1, 'an unknown requestID removes nothing, so per_a stays open');
  events.push(REPLIED_ID('ses_x', 'per_a'));
  await flush();
  assert.deepEqual(calls.map((c) => c.url.split('/').pop()), ['waiting', 'resumed']);
  events.end();
});

test('an ask left open when the turn ends does not swallow the next turn\'s waiting', async () => {
  const calls = [];
  stubFetch(calls);
  const events = eventStream();
  const { ctx } = makeCtx({ options: { ctm_port: '4321', ctm_session_id: 'tab-test', session_id: 'ses_x' }, events });

  await plugin.setup(ctx);
  events.push(STARTED('ses_x'));
  events.push(ASKED_ID('ses_x', 'per_unanswered'));
  events.push(SUCCEEDED('ses_x'));
  events.push(STARTED('ses_x'));
  events.push(ASKED_ID('ses_x', 'per_next'));
  await flush();
  assert.deepEqual(calls.map((c) => c.url.split('/').pop()), ['start', 'waiting', 'stop', 'start', 'waiting']);
  events.end();
});

test('a child execution event never posts start/stop; the tab\'s own still does', async () => {
  const calls = [];
  stubFetch(calls);
  const events = eventStream();
  const { ctx } = makeCtx({ options: { ctm_port: '4321', ctm_session_id: 'tab-test', session_id: 'ses_x' }, events });

  await plugin.setup(ctx);
  events.push(CREATED('ses_child', 'ses_x'));
  events.push(STARTED('ses_child'));
  events.push(SUCCEEDED('ses_child'));
  events.push(STEP_ENDED('ses_child'));
  await flush();
  assert.equal(calls.length, 0, 'a child turn is not the tab\'s turn');

  events.push(STARTED('ses_x'));
  events.push(SUCCEEDED('ses_x'));
  await flush();
  assert.deepEqual(calls.map((c) => c.url.split('/').pop()), ['start', 'stop'], 'the tab\'s own turn still posts');
  events.end();
});

// ── Automatic memory delivery. Two layers are proved here: the PORTABLE CLIENT (memory-client.js, the
// same factory the
// OpenCode 1 generator splices into its plugin source) and the REAL 2.x module registering the qualified
// `context` hook. These are synthetic-loopback tests of CTM's own transport; they claim nothing about
// what a model eventually does with the briefing.
const { createMemoryContextClient, OPENCODE_DEFAULT_DEADLINE_MS } = require('../lib/opencode-v2-plugin/memory-client');
const { renderMemoryNotice } = require('../lib/agent-memory-broker');

function jsonResponse(payload, status = 200) {
  return new Response(typeof payload === 'string' ? payload : JSON.stringify(payload), { status });
}

// Records every call and answers from a queue of responders (the last one repeats). Every fetch is
// answered (the status posts must keep working) but only the memory route draws from the queue.
function memoryFetch(responders) {
  const calls = [];
  globalThis.fetch = (url, init) => {
    calls.push({ url, init });
    if (!String(url).endsWith('/api/agent-memory/context')) return Promise.resolve(jsonResponse({ ok: true }));
    const responder = responders.length > 1 ? responders.shift() : responders[0];
    return Promise.resolve(responder ? responder() : jsonResponse({ ok: true, status: 'empty' }));
  };
  return calls;
}

function fakeClock() {
  let seq = 0;
  const pending = new Map();
  return {
    setTimeout: (fn, ms) => { seq += 1; pending.set(seq, { fn, ms }); return seq; },
    clearTimeout: (handle) => { pending.delete(handle); },
    pending: () => pending.size,
    fire: () => { for (const entry of [...pending.values()]) { pending.clear(); entry.fn(); } },
  };
}

function clientFor(overrides = {}) {
  return createMemoryContextClient({
    ctm_session_id: 'ctm-1', process_generation: '7', port: '4311', token: 'tok-1', env: {},
    ...overrides,
  });
}

// A response whose body is a SCRIPTED read stream: every read and every cancel is recorded, so a test
// can prove the client actually released a body it refused instead of abandoning it (and that a refused
// body was never read at all). `readFails` rejects the Nth read, the response-level reset case.
function observedResponse({ status = 200, chunks = [], readFails = null } = {}) {
  const events = { reads: 0, cancels: 0 };
  let index = 0;
  const reader = {
    read() {
      events.reads += 1;
      if (readFails !== null && events.reads === readFails) return Promise.reject(new Error('stream reset'));
      if (index >= chunks.length) return Promise.resolve({ done: true, value: undefined });
      const value = chunks[index];
      index += 1;
      return Promise.resolve({ done: false, value });
    },
    cancel() { events.cancels += 1; return Promise.resolve(); },
  };
  return { response: { status, body: { getReader: () => reader } }, events };
}

const utf8 = (text) => new TextEncoder().encode(text);
const bytes = (length, byte) => new Uint8Array(length).fill(byte);

test('the client posts the exact identity/body with the runtime bearer and renders the broker notice byte-for-byte', async () => {
  const calls = memoryFetch([() => jsonResponse({ ok: true, status: 'ok', context: 'a </memda-memory> b' })]);
  const prompt = 'line one\nline two\ttabbed ☃';
  const notice = await clientFor().recall('ses_root', prompt);

  assert.equal(notice, renderMemoryNotice('a </memda-memory> b'), 'the envelope is the broker renderer, escaping included');
  assert.match(notice, /<\\\/memda-memory>/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://127.0.0.1:4311/api/agent-memory/context');
  assert.equal(calls[0].init.method, 'POST');
  assert.deepEqual(calls[0].init.headers, { 'content-type': 'application/json', authorization: 'Bearer tok-1' });
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    client: 'opencode',
    ctm_session_id: 'ctm-1',
    provider_session_id: 'ses_root',
    process_generation: 7,
    prompt,
    origin: 'native-hook',
  });
  const raw = calls[0].init.body;
  assert.ok(raw.includes('"prompt":"line one\\nline two\\ttabbed ☃"'), 'the multiline/Unicode prompt crosses byte-for-byte');
  assert.equal(calls[0].init.signal.aborted, false, 'the request carries a live abort signal');
});

test('the bearer is read in the runtime order (CTM_TOKEN, MEMDA_CTM_TOKEN, CTM_API_TOKEN, MEMDA_API_TOKEN)', async () => {
  const seen = [];
  globalThis.fetch = (url, init) => { seen.push(init.headers.authorization); return Promise.resolve(jsonResponse({ status: 'ok', context: 'x' })); };
  const base = { ctm_session_id: 'c', process_generation: '0', port: '4311' };
  await createMemoryContextClient({ ...base, env: { CTM_TOKEN: 'first', MEMDA_CTM_TOKEN: 'second', CTM_API_TOKEN: 'third', MEMDA_API_TOKEN: 'fourth' } }).recall('s', 'p');
  await createMemoryContextClient({ ...base, env: { MEMDA_CTM_TOKEN: 'second', CTM_API_TOKEN: 'third', MEMDA_API_TOKEN: 'fourth' } }).recall('s', 'p');
  await createMemoryContextClient({ ...base, env: { CTM_API_TOKEN: 'third', MEMDA_API_TOKEN: 'fourth' } }).recall('s', 'p');
  await createMemoryContextClient({ ...base, env: { MEMDA_API_TOKEN: 'fourth' } }).recall('s', 'p');
  assert.deepEqual(seen, ['Bearer first', 'Bearer second', 'Bearer third', 'Bearer fourth']);
});

test('a missing token, a bad port, a bad identity, a bad generation, no prompt or no provider makes NO request', async () => {
  const calls = memoryFetch([() => jsonResponse({ status: 'ok', context: 'x' })]);
  const bad = [
    { token: '' }, { token: undefined, env: {} },
    { port: '0' }, { port: '65536' }, { port: '3456abc' }, { port: ' 4311' }, { port: '' }, { port: undefined, ctm_port: undefined },
    { ctm_session_id: '' }, { ctm_session_id: 42 }, { ctm_session_id: 'a'.repeat(257) }, { ctm_session_id: 'bad\u0007id' },
    { process_generation: '' }, { process_generation: '1e0' }, { process_generation: '-1' }, { process_generation: '1.5' }, { process_generation: 1.5 },
  ];
  for (const overrides of bad) {
    const notice = await clientFor(overrides).recall('ses_root', 'prompt');
    assert.equal(notice, '', `refused: ${JSON.stringify(overrides)}`);
  }
  const ok = clientFor();
  assert.equal(await ok.recall('', 'prompt'), '', 'no provider session id');
  assert.equal(await ok.recall('s'.repeat(257), 'prompt'), '', 'over-long provider session id');
  assert.equal(await ok.recall('bad\u0007id', 'prompt'), '', 'control-character provider session id');
  assert.equal(await ok.recall('ses_root', ''), '', 'empty prompt');
  assert.equal(await ok.recall('ses_root', undefined), '', 'non-string prompt');
  assert.equal(calls.length, 0, 'not one byte ever left the process');
});

test('the prompt is bounded to 8000 characters without splitting a surrogate pair', async () => {
  const calls = memoryFetch([() => jsonResponse({ status: 'ok', context: 'x' })]);
  await clientFor().recall('ses_root', 'a'.repeat(9000));
  assert.equal(JSON.parse(calls[0].init.body).prompt.length, 8000);
  // 7999 ASCII chars + an astral emoji (2 UTF-16 units) straddling the 8000th: the cut backs off one.
  const straddling = 'b'.repeat(7999) + '\u{1f600}';
  await clientFor().recall('ses_root', straddling);
  const sent = JSON.parse(calls[1].init.body).prompt;
  assert.equal(sent.length, 7999);
  assert.equal(sent, 'b'.repeat(7999));
});

test('an over-budget notice is SKIPPED whole, and every unsuccessful shape is the empty string', async () => {
  // The boundary is measured from the renderer itself, never a hand-maintained number: one character
  // over the 1800 budget is skipped whole, one under is delivered whole.
  const wrapper = renderMemoryNotice('').length;
  const fitsContext = 'y'.repeat(1800 - wrapper);
  const calls = memoryFetch([
    () => jsonResponse({ status: 'ok', context: fitsContext + 'y' }),
    () => jsonResponse({ status: 'ok', context: fitsContext }),
    () => jsonResponse({ ok: false, status: 'refused', reason: 'identity_mismatch' }, 403),
    () => new Response('not json at all', { status: 200 }),
    () => jsonResponse({ status: 'degraded', context: 'never sent' }),
    () => jsonResponse({ status: 'ok', context: '' }),
    () => jsonResponse({ status: 'ok', context: 'x'.repeat(70000) }),
    () => new Response(new Uint8Array([0x7b, 0x22, 0xff, 0x22, 0x7d]), { status: 200 }),
    () => jsonResponse({ status: 'ok', context: 'z' }, 500),
  ]);
  const client = clientFor();
  assert.equal(await client.recall('ses_root', 'p'), '', 'over the 1800-character budget: skipped, never cut');
  const fits = await client.recall('ses_root', 'p');
  assert.equal(fits.length, 1800, 'the exact 1800-character notice is within budget');
  assert.equal(fits, renderMemoryNotice(fitsContext), 'a notice that fits is delivered whole');
  assert.equal(await client.recall('ses_root', 'p'), '', 'a 403 refusal');
  assert.equal(await client.recall('ses_root', 'p'), '', 'malformed JSON');
  assert.equal(await client.recall('ses_root', 'p'), '', 'a degraded/empty-status verdict');
  assert.equal(await client.recall('ses_root', 'p'), '', 'empty context');
  assert.equal(await client.recall('ses_root', 'p'), '', 'a response over the 65536-byte stream cap');
  assert.equal(await client.recall('ses_root', 'p'), '', 'invalid UTF-8');
  assert.equal(await client.recall('ses_root', 'p'), '', 'a non-2xx status');
  assert.equal(calls.length, 9, 'each attempt did reach the transport');
});

test('a rejected or throwing transport is an empty notice, never a rejection', async () => {
  globalThis.fetch = () => Promise.reject(new Error('connection refused'));
  assert.equal(await clientFor().recall('ses_root', 'p'), '');
  globalThis.fetch = () => { throw new Error('sync boom'); };
  assert.equal(await clientFor().recall('ses_root', 'p'), '');
});

test('one total deadline aborts the call; a fetch that ignores its signal cannot stall the caller or make later turns free', async () => {
  const clock = fakeClock();
  let settle = null;
  const calls = [];
  globalThis.fetch = (url, init) => {
    calls.push({ url, init });
    return new Promise((resolve) => { settle = resolve; });
  };
  const client = clientFor({ setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  const first = client.recall('ses_root', 'p');
  await flush();
  assert.equal(calls.length, 1);
  assert.equal(clock.pending(), 1, 'the deadline is armed');
  clock.fire();
  assert.equal(await first, '', 'the caller is released at the deadline');
  assert.equal(calls[0].init.signal.aborted, true, 'the deadline aborts the request');
  // The actual fetch never settled, so the ONE in-flight slot is still held: no untracked work starts.
  assert.equal(await client.recall('ses_root', 'p'), '');
  assert.equal(calls.length, 1, 'no second request while the first attempt is still in flight');
  // A body-less 200 settles perform immediately (nothing to read), so the ONLY thing that can free the
  // slot is the real work settling -- never the caller's deadline.
  settle({ status: 200, body: null });
  await flush();
  const third = client.recall('ses_root', 'p');
  assert.equal(calls.length, 2, 'the slot frees only when the real work settles');
  clock.fire();
  assert.equal(await third, '', 'and the next call still has its own deadline');
});

test('every context call re-retrieves, so a changed or forgotten record is visible on the next call', async () => {
  const calls = memoryFetch([
    () => jsonResponse({ status: 'ok', context: 'v1' }),
    () => jsonResponse({ status: 'ok', context: 'v2 corrected' }),
    () => jsonResponse({ status: 'empty', context: '' }),
  ]);
  const client = clientFor();
  assert.equal(await client.recall('ses_root', 'p'), renderMemoryNotice('v1'));
  assert.equal(await client.recall('ses_root', 'p'), renderMemoryNotice('v2 corrected'));
  assert.equal(await client.recall('ses_root', 'p'), '', 'a forgotten record yields no notice');
  assert.equal(calls.length, 3, 'nothing is cached: each call re-retrieves');
});

test('a body the client will not use is CANCELLED, never abandoned (invalid UTF-8, truncated tail, over-cap)', async () => {
  // Invalid UTF-8 in the first chunk pair: the fatal decoder throws mid-stream.
  const bad = observedResponse({ chunks: [bytes(1, 0x61), new Uint8Array([0xff, 0xfe])] });
  globalThis.fetch = () => Promise.resolve(bad.response);
  assert.equal(await clientFor().recall('ses_root', 'p'), '', 'invalid UTF-8 is no briefing');
  assert.equal(bad.events.cancels, 1, 'the malformed body was cancelled');
  assert.equal(bad.events.reads, 2, 'and the stream was dropped where it failed');

  // A truncated multibyte tail: only the FLUSHING decode() can see it (the streaming decode cannot).
  const tail = observedResponse({ chunks: [new Uint8Array([0x61, 0xe2, 0x98])] });
  globalThis.fetch = () => Promise.resolve(tail.response);
  assert.equal(await clientFor().recall('ses_root', 'p'), '');
  assert.equal(tail.events.cancels, 1, 'a truncated tail cancels the reader too');

  // A stream over the 65536-byte cap: the remaining chunks are never read, and the reader is cancelled.
  const over = observedResponse({ chunks: [bytes(40000, 0x61), bytes(40000, 0x61)] });
  globalThis.fetch = () => Promise.resolve(over.response);
  assert.equal(await clientFor().recall('ses_root', 'p'), '');
  assert.equal(over.events.cancels, 1, 'the over-cap stream was cancelled');
  assert.equal(over.events.reads, 2, 'no chunk past the cap is read');

  // A response-level read rejection is the same story.
  const reset = observedResponse({ chunks: [bytes(3, 0x61)], readFails: 2 });
  globalThis.fetch = () => Promise.resolve(reset.response);
  assert.equal(await clientFor().recall('ses_root', 'p'), '');
  assert.equal(reset.events.cancels, 1, 'a rejected read cancels');
});

test('a non-2xx reply, and a reply that arrives after the deadline, are dropped without being read', async () => {
  // 2xx is required even when the payload would look fine: the status line decides, and the body is
  // RELEASED rather than left to buffer for a consumer that will never read it.
  const refused = observedResponse({ status: 403, chunks: [utf8(JSON.stringify({ status: 'ok', context: 'denied' }))] });
  globalThis.fetch = () => Promise.resolve(refused.response);
  assert.equal(await clientFor().recall('ses_root', 'p'), '');
  assert.equal(refused.events.reads, 0, 'a non-2xx body is never read');
  assert.equal(refused.events.cancels, 1, 'and its channel is released');

  // The caller's deadline fires while the fetch is still in flight; the (perfectly valid) reply that
  // arrives afterwards belongs to nobody, so it is cancelled unread -- and the ONE in-flight slot is
  // freed by the actual settlement, never by the deadline. The transport is an indirection so the SAME
  // client instance is reused for the follow-up call.
  const clock = fakeClock();
  const late = observedResponse({ chunks: [utf8(JSON.stringify({ status: 'ok', context: 'too late' }))] });
  const fetched = [];
  let settleFetch = null;
  let transport = () => new Promise((resolve) => { settleFetch = resolve; });
  const client = clientFor({
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    fetch: (url, init) => { fetched.push({ url, init }); return transport(url, init); },
  });
  const call = client.recall('ses_root', 'p');
  await flush();
  assert.equal(fetched.length, 1, 'the attempt reached the transport');
  assert.equal(clock.pending(), 1, `the ${OPENCODE_DEFAULT_DEADLINE_MS} ms client deadline is armed`);
  clock.fire();
  assert.equal(await call, '', 'the caller is released at the deadline');
  settleFetch(late.response);
  await flush();
  assert.equal(late.events.reads, 0, 'the late reply is never read');
  assert.equal(late.events.cancels, 1, 'its body is cancelled instead of abandoned');
  transport = () => Promise.resolve(jsonResponse({ status: 'ok', context: 'fresh' }));
  assert.equal(await client.recall('ses_root', 'p'), renderMemoryNotice('fresh'),
    'the late settlement released the reservation, so the next turn always retrieves');
  assert.equal(fetched.length, 2, 'the released slot let the next turn reach the transport');
});

// ── The real 2.x module: ctx.session.hook('context', event) ─────────────────────────────────────────

function capturingHook() {
  const registrations = [];
  const hook = (name, fn) => { registrations.push({ name, fn }); return { dispose: () => { registrations.pop(); } }; };
  return { hook, registrations };
}

const CONTEXT_MESSAGES = () => ([
  { id: 'msg_1', role: 'user', content: [{ type: 'text', text: 'first user turn\nwith a newline' }], metadata: {} },
  { id: 'msg_2', role: 'assistant', content: [{ type: 'text', text: 'assistant reply' }], metadata: {} },
  { id: 'msg_3', role: 'user', content: [{ type: 'text', text: 'latest user turn' }], metadata: {} },
]);

async function withToken(value, fn) {
  const saved = process.env.CTM_TOKEN;
  if (value === undefined) delete process.env.CTM_TOKEN; else process.env.CTM_TOKEN = value;
  try { return await fn(); } finally {
    if (saved === undefined) delete process.env.CTM_TOKEN; else process.env.CTM_TOKEN = saved;
  }
}

test('the context hook appends the briefing for the tab\'s own session, reading the LAST user text and never mutating messages', async () => {
  const calls = memoryFetch([() => jsonResponse({ status: 'ok', context: 'ctx for the tab' })]);
  const { hook, registrations } = capturingHook();
  const events = eventStream();
  const { ctx } = makeCtx({
    options: { ctm_port: '4321', ctm_session_id: 'tab-test', process_generation: '5', session_id: 'ses_x' },
    events, hook,
  });
  await withToken('tok-v2', async () => {
    await plugin.setup(ctx);
    assert.equal(registrations.length, 1);
    assert.equal(registrations[0].name, 'context');
    const system = [{ type: 'text', text: 'other plugin content' }];
    const messages = CONTEXT_MESSAGES();
    const frozen = JSON.stringify(messages);
    await registrations[0].fn({ sessionID: 'ses_x', model: { providerID: 'p', id: 'm' }, system, messages, options: {}, agent: 'build', tools: [] });
    assert.deepEqual(system, [
      { type: 'text', text: 'other plugin content' },
      { type: 'text', text: renderMemoryNotice('ctx for the tab') },
    ], 'the notice is APPENDED as a text part; the other plugin\'s part survives');
    assert.equal(JSON.stringify(messages), frozen, 'the canonical messages are never mutated');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'http://127.0.0.1:4321/api/agent-memory/context');
    assert.equal(calls[0].init.headers.authorization, 'Bearer tok-v2');
    assert.deepEqual(JSON.parse(calls[0].init.body), {
      client: 'opencode', ctm_session_id: 'tab-test', provider_session_id: 'ses_x',
      process_generation: 5, prompt: 'latest user turn', origin: 'native-hook',
    });
  });
  events.end();
});

test('reusing the same system array replaces OUR part only; a child or other session never fetches', async () => {
  const calls = memoryFetch([
    () => jsonResponse({ status: 'ok', context: 'first' }),
    () => jsonResponse({ status: 'ok', context: 'second' }),
  ]);
  const { hook, registrations } = capturingHook();
  const events = eventStream();
  const { ctx } = makeCtx({ options: { ctm_port: '4321', ctm_session_id: 'tab-test', process_generation: '5', session_id: 'ses_x' }, events, hook });
  await withToken('tok-v2', async () => {
    await plugin.setup(ctx);
    const fn = registrations[0].fn;
    const system = [{ type: 'text', text: 'mine stays' }];
    await fn({ sessionID: 'ses_x', system, messages: CONTEXT_MESSAGES() });
    assert.equal(system.length, 2);
    await fn({ sessionID: 'ses_x', system, messages: CONTEXT_MESSAGES() });
    assert.deepEqual(system, [
      { type: 'text', text: 'mine stays' },
      { type: 'text', text: renderMemoryNotice('second') },
    ], 'the previous notice is replaced, never duplicated');
    // A child/subagent context and an unknown session never retrieve. Ours is taken back off the array
    // (it is the ONLY part this plugin may remove) and no part is added in its place.
    await fn({ sessionID: 'ses_child', system, messages: CONTEXT_MESSAGES() });
    await fn({ sessionID: undefined, system, messages: CONTEXT_MESSAGES() });
    assert.equal(calls.length, 2, 'only the tab\'s own session retrieved');
    assert.deepEqual(system, [{ type: 'text', text: 'mine stays' }], 'our part was removed; nothing else was touched');
    // A context event with no user message at all changes nothing.
    await fn({ sessionID: 'ses_x', system, messages: [{ role: 'assistant', content: [{ type: 'text', text: 'a' }] }] });
    assert.equal(calls.length, 2, 'no user text -> no retrieval');
    assert.deepEqual(system, [{ type: 'text', text: 'mine stays' }]);
  });
  events.end();
});

test('a rejected registration is one code-only diagnostic and the status subscription still works', async () => {
  const calls = [];
  stubFetch(calls);
  const chunks = [];
  const originalWrite = process.stderr.write;
  process.stderr.write = (chunk) => { chunks.push(String(chunk)); return true; };
  const events = eventStream();
  let subscribed = 0;
  const ctx = {
    options: { ctm_port: '4321', ctm_session_id: 'tab-test', session_id: 'ses_x' },
    session: { switchModel: async () => undefined, hook: () => Promise.reject(new Error('no such hook')) },
    event: { subscribe: () => { subscribed += 1; return events.iterable; } },
    location: { directory: '/tmp/tab-dir' },
  };
  try {
    const cleanup = await withToken('tok-v2', () => plugin.setup(ctx));
    await flush();
    assert.equal(subscribed, 1, 'the status subscription is untouched by the rejection');
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0], '[ctm.memory] context hook registration failed\n');
    events.push(STARTED('ses_x'));
    await flush();
    assert.equal(calls.length, 1, 'status posts still happen');
    assert.equal(calls[0].url, 'http://127.0.0.1:4321/hook/opencode/start');
    assert.equal(typeof cleanup.dispose, 'function');
    cleanup.dispose();
  } finally {
    process.stderr.write = originalWrite;
    events.end();
  }
});

test('a throwing registration and a transport failure never break the turn; cleanup disposes the hook', async () => {
  globalThis.fetch = () => Promise.reject(new Error('connection refused'));
  let disposed = 0;
  const registrations = [];
  const events = eventStream();
  const { ctx } = makeCtx({
    options: { ctm_port: '4321', ctm_session_id: 'tab-test', process_generation: '5', session_id: 'ses_x' },
    events,
    hook: (name, fn) => { registrations.push(fn); return { dispose: () => { disposed += 1; } }; },
  });
  const cleanup = await withToken('tok-v2', () => plugin.setup(ctx));
  const system = [{ type: 'text', text: 'other' }];
  await registrations[0]({ sessionID: 'ses_x', system, messages: CONTEXT_MESSAGES() });
  assert.deepEqual(system, [{ type: 'text', text: 'other' }], 'a failed retrieval appends nothing');
  cleanup.dispose();
  assert.equal(disposed, 1, 'the returned cleanup disposes the memory registration');
  cleanup.dispose();
  assert.equal(disposed, 1, 'a second dispose is a no-op');
  events.end();

  // A registration that THROWS (rather than rejecting) is the same story: one line, status unaffected.
  const chunks = [];
  const originalWrite = process.stderr.write;
  process.stderr.write = (chunk) => { chunks.push(String(chunk)); return true; };
  const thrownEvents = eventStream();
  try {
    const thrown = makeCtx({
      options: { ctm_port: '4321', ctm_session_id: 'tab-test', session_id: 'ses_x' },
      events: thrownEvents,
      hook: () => { throw new Error('sync registration failure'); },
    });
    const result = await withToken('tok-v2', () => plugin.setup(thrown.ctx));
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0], '[ctm.memory] context hook registration failed\n');
    assert.equal(typeof result.dispose, 'function', 'a cleanup is still returned for a hook-bearing build');
  } finally {
    process.stderr.write = originalWrite;
    thrownEvents.end();
  }
});

test('a build without ctx.session.hook keeps the status plugin exactly as before (no registration, no cleanup)', async () => {
  const calls = [];
  stubFetch(calls);
  const events = eventStream();
  const { ctx } = makeCtx({ options: { ctm_port: '4321', ctm_session_id: 'tab-test', session_id: 'ses_x' }, events });
  const result = await plugin.setup(ctx);
  assert.equal(result, undefined, 'no hook support -> no cleanup object');
  events.push(STARTED('ses_x'));
  await flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://127.0.0.1:4321/hook/opencode/start');
  events.end();
});

test('a consecutive assistant entry is not the prompt, and an over-long user turn is bounded without mutation', async () => {
  const calls = memoryFetch([() => jsonResponse({ status: 'ok', context: 'bounded' })]);
  const { hook, registrations } = capturingHook();
  const events = eventStream();
  const { ctx } = makeCtx({ options: { ctm_port: '4321', ctm_session_id: 'tab-test', process_generation: '5', session_id: 'ses_x' }, events, hook });
  await withToken('tok-v2', async () => {
    await plugin.setup(ctx);
    const fn = registrations[0].fn;
    const system = [];
    // Only an assistant entry: nothing to retrieve from.
    await fn({ sessionID: 'ses_x', system, messages: [{ role: 'assistant', content: [{ type: 'text', text: 'reply' }] }] });
    assert.equal(calls.length, 0, 'an assistant-only context is not a prompt');
    // The LAST user entry wins, its text parts are joined, and a non-text part is not copied out.
    const messages = [
      { role: 'user', content: [{ type: 'text', text: 'old turn' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'reply' }] },
      { role: 'user', content: [{ type: 'file', text: 'not text' }, { type: 'text', text: 'a\n' }, { type: 'text', text: 'b' }] },
    ];
    const frozen = JSON.stringify(messages);
    await fn({ sessionID: 'ses_x', system, messages });
    assert.deepEqual(JSON.parse(calls[0].init.body).prompt, 'a\n\nb');
    assert.equal(JSON.stringify(messages), frozen, 'the event\'s own messages are never mutated');
    // A user turn longer than the bound is cut to 8000 characters on the wire, not sent whole.
    const huge = 'u'.repeat(9000);
    await fn({ sessionID: 'ses_x', system, messages: [{ role: 'user', content: [{ type: 'text', text: huge }] }] });
    assert.equal(JSON.parse(calls[1].init.body).prompt.length, 8000);
  });
  events.end();
});

test('a v2 content array is bounded WHILE it is assembled, and the cut never splits a surrogate pair', async () => {
  const calls = memoryFetch([() => jsonResponse({ status: 'ok', context: 'bounded' })]);
  const { hook, registrations } = capturingHook();
  const events = eventStream();
  const { ctx } = makeCtx({ options: { ctm_port: '4321', ctm_session_id: 'tab-test', process_generation: '5', session_id: 'ses_x' }, events, hook });
  await withToken('tok-v2', async () => {
    await plugin.setup(ctx);
    const fn = registrations[0].fn;
    // 7999 ASCII characters then an astral emoji (2 UTF-16 units) straddling the 8000th: the bound backs
    // off one unit rather than sending half a character.
    const straddling = 'b'.repeat(7999) + '\u{1f600}' + 'c'.repeat(5000);
    await fn({ sessionID: 'ses_x', system: [], messages: [{ role: 'user', content: [{ type: 'text', text: straddling }] }] });
    assert.equal(JSON.parse(calls[0].init.body).prompt, 'b'.repeat(7999));
    // A multi-part turn stops AT the bound: the parts after it are never copied out of the event.
    await fn({
      sessionID: 'ses_x',
      system: [],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'a'.repeat(8000) }, { type: 'text', text: 'NEVER SENT' }] }],
    });
    assert.equal(JSON.parse(calls[1].init.body).prompt, 'a'.repeat(8000), 'the later part is never appended');
  });
  events.end();
});

test('an image-only NEWEST user turn is no prompt -- an older turn\'s text is never substituted', async () => {
  const calls = memoryFetch([() => jsonResponse({ status: 'ok', context: 'never sent' })]);
  const { hook, registrations } = capturingHook();
  const events = eventStream();
  const { ctx } = makeCtx({ options: { ctm_port: '4321', ctm_session_id: 'tab-test', process_generation: '5', session_id: 'ses_x' }, events, hook });
  await withToken('tok-v2', async () => {
    await plugin.setup(ctx);
    const fn = registrations[0].fn;
    const system = [];
    await fn({
      sessionID: 'ses_x',
      system,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'an older turn that is now stale' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'reply' }] },
        { role: 'user', content: [{ type: 'image', url: 'file:///tmp/shot.png' }] },
      ],
    });
    assert.equal(calls.length, 0, 'the newest user turn carries no text, so the turn has no prompt');
    assert.deepEqual(system, [], 'and no briefing is delivered');
    // The same rule when the newest user entry is a bare string: it IS text, and it is the prompt.
    await fn({ sessionID: 'ses_x', system, messages: [{ role: 'user', content: 'plain newest turn' }] });
    assert.equal(JSON.parse(calls[0].init.body).prompt, 'plain newest turn');
  });
  events.end();
});

test('disposing before an async registration resolves disposes the late registration exactly once', async () => {
  const calls = [];
  stubFetch(calls);
  let resolveRegistration = null;
  let disposed = 0;
  const events = eventStream();
  const { ctx } = makeCtx({
    options: { ctm_port: '4321', ctm_session_id: 'tab-test', session_id: 'ses_x' },
    events,
    hook: () => new Promise((resolve) => { resolveRegistration = resolve; }),
  });
  await withToken('tok-v2', async () => {
    const cleanup = await plugin.setup(ctx);
    assert.equal(typeof cleanup.dispose, 'function');
    cleanup.dispose(); // the caller disposes while the registration is still unresolved
    cleanup.dispose();
    assert.equal(disposed, 0, 'nothing was resolved yet, so nothing could be disposed');
    resolveRegistration({ dispose: () => { disposed += 1; } });
    await flush();
    assert.equal(disposed, 1, 'the late-resolved registration is disposed the moment it arrives');
    cleanup.dispose();
    assert.equal(disposed, 1, 'and disposing again is still a no-op: exactly once');
  });
  events.end();
});
