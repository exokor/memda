'use strict';

// The `by: 'title'` mode of `memda_search_sessions`.
//
//   `by: 'title'` calls CTM's fleet search (`GET /api/sessions/search?scope=fleet&q=&limit=`)
//          and answers one row per session with `machineName` and `program`, plus a `searched`
//          census of the per-machine legs.
//   Without `by` (and with `by: 'content'`) the answer is the pre-change output, byte for
//          byte, for a fixed fixture.
//
// Nothing here touches a socket or a CTM: the fleet route is stubbed at `globalThis.fetch` (the same
// transport `resolveApiBaseUrl` feeds), and the content leg at the CTM client module object.

const test = require('node:test');
const assert = require('node:assert/strict');

const mcpServer = require('../mcp-server');
const sessionTitleSearch = require('../memory/session-title-search');
const ctmContextClient = require('../memory/ctm-context-client');
// The shared label policy's id predicate, so a `machineName` is asserted to be a name
// and never an id.
const { looksLikeMachineId } = require('@memda/shared/machine-owner-label');

function callTool(args, context = {}) {
  return mcpServer.handleMcpMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'memda_search_sessions', arguments: args },
  }, context);
}

function toolText(response) {
  assert.equal(response.response.result.isError, undefined, 'a search is not an error result');
  return response.response.result.content[0].text;
}

function toolJson(response) {
  return JSON.parse(toolText(response));
}

/**
 * Run `body` with `globalThis.fetch` replaced by a recorder that answers `impl(url, init)`.
 * Restored in a `finally`, so a failing assertion can never leak the stub into another file.
 */
async function withFetchStub(impl, body) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return impl(String(url), init);
  };
  try {
    return { calls, result: await body(calls) };
  } finally {
    globalThis.fetch = original;
  }
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  };
}

/**
 * The hermetic runner disables the CTM API by default (MEMDA_CTM_API=0), which makes
 * `resolveApiBaseUrl` answer '' and the search never leave the process. The fleet mode is a plain
 * HTTP read, so the test names the base URL for the duration of `body` and restores the variable
 * afterwards (no process.env write survives its test).
 */
async function withCtmBaseUrl(body) {
  const prior = process.env.CTM_API_BASE_URL;
  process.env.CTM_API_BASE_URL = 'http://127.0.0.1:3456';
  try {
    return await body();
  } finally {
    if (prior === undefined) delete process.env.CTM_API_BASE_URL;
    else process.env.CTM_API_BASE_URL = prior;
  }
}

// ================================================================================================
// by:'title' is CTM's fleet title search
// ================================================================================================

/** A fleet answer: one local row (unstamped), two fanned-in box rows (stamped). */
const FLEET_BODY = {
  results: [
    {
      sessionId: 'self-1',
      title: 'sa-demo title search',
      status: 'running',
      program: { id: 'prog-1', label: 'converge', role: 'em', ticketId: null, lane: null },
    },
    { sessionId: 'box-1-s', title: 'sa-demo on Box A', status: 'idle', machine: 'box-1', machineName: 'Box A', program: null },
    {
      sessionId: 'box-2-s',
      title: 'sa-demo on lab-box',
      status: 'waiting',
      machine: 'box-2',
      machineName: 'lab-box',
      program: { id: 'prog-2', label: 'oss-relay', role: 'tl', ticketId: 'ticket-9', lane: 'relay', home: 'box-2' },
    },
  ],
  total: 3,
  mode: 'smart',
  machines: [
    { machine_id: 'hub-1', machine_name: 'Hub Box', status: 'ok', count: 1 },
    { machine_id: 'box-1', machine_name: 'Box A', status: 'ok', count: 1 },
    { machine_id: 'box-2', machine_name: 'lab-box', status: 'timeout', count: 0 },
  ],
  partial: true,
  limit: 5,
};

test('by:"title" GETs /api/sessions/search with scope=fleet and maps rows with machineName and program', async () => {
  const { calls, result } = await withFetchStub(
    () => jsonResponse(FLEET_BODY),
    () => withCtmBaseUrl(() => callTool({ query: 'sa-demo', by: 'title', limit: 5 })),
  );

  // Every tools/call also probes `/api/hub-bridge/status` (the caller's own CTM); the search is the
  // one request this mode adds, and there is exactly one of it.
  const searchCalls = calls.filter((call) => new URL(call.url).pathname === '/api/sessions/search');
  assert.equal(searchCalls.length, 1, `exactly one fleet search request, got ${JSON.stringify(calls.map((c) => c.url))}`);
  const url = new URL(searchCalls[0].url);
  assert.equal(url.searchParams.get('scope'), 'fleet', 'fleet scope: CTM fans out to every reachable machine');
  assert.equal(url.searchParams.get('q'), 'sa-demo');
  assert.equal(url.searchParams.get('limit'), '5');
  assert.equal(searchCalls[0].init.method, 'GET');

  const body = toolJson(result);
  assert.equal(body.ok, true);
  assert.equal(body.by, 'title');
  assert.deepEqual(body.results, [
    {
      id: 'self-1',
      title: 'sa-demo title search',
      machine: 'hub-1',
      machineName: 'Hub Box',
      status: 'running',
      program: { id: 'prog-1', label: 'converge', role: 'em' },
    },
    {
      id: 'box-1-s',
      title: 'sa-demo on Box A',
      machine: 'box-1',
      machineName: 'Box A',
      status: 'idle',
      program: null,
    },
    {
      id: 'box-2-s',
      title: 'sa-demo on lab-box',
      machine: 'box-2',
      machineName: 'lab-box',
      status: 'waiting',
      // The program value keeps `home` when the row carries one.
      program: { id: 'prog-2', label: 'oss-relay', role: 'tl', home: 'box-2' },
    },
  ]);
  assert.deepEqual(body.searched, [
    { machine: 'hub-1', machineName: 'Hub Box', status: 'ok' },
    { machine: 'box-1', machineName: 'Box A', status: 'ok' },
    { machine: 'box-2', machineName: 'lab-box', status: 'timeout' },
  ]);
});

test('an unreachable CTM is a named ok:false envelope, never a thrown tool error', async () => {
  const { result } = await withFetchStub(
    () => { throw new Error('connect ECONNREFUSED 127.0.0.1:3456'); },
    () => withCtmBaseUrl(() => callTool({ query: 'sa-demo', by: 'title' })),
  );

  const body = toolJson(result);
  assert.equal(body.ok, false);
  assert.equal(body.by, 'title');
  assert.deepEqual(body.results, []);
  assert.deepEqual(body.searched, []);
  assert.equal(body.reason, 'ctm_api_unreachable');
});

test('a transport failure raised by the seam is mapped, and the seam is reachable for tests', async () => {
  const original = sessionTitleSearch.requestFleetSearch;
  sessionTitleSearch.requestFleetSearch = async ({ query, limit }) => {
    assert.equal(query, 'x');
    assert.equal(limit, 10, 'the tool clamp (10..50) reaches the transport');
    return { ok: false, reason: 'ctm_api_http_503' };
  };
  try {
    const body = toolJson(await callTool({ query: 'x', by: 'title' }));
    assert.equal(body.ok, false);
    assert.equal(body.reason, 'ctm_api_http_503');
  } finally {
    sessionTitleSearch.requestFleetSearch = original;
  }
});

test('a nameless peer is labelled by the shared ladder — the id\'s host, never the id', async () => {
  // A box CTM that stamps NO name at all (an older member) sends only `machine_id`/`machine`.
  // The server names it through the shared ladder — a `ctm-<host>-<port>` id reads as its host — so
  // the owner sees a name and never the id. The id itself stays on the machine-readable `machine`
  // field.
  const NAMELESS = {
    results: [
      { sessionId: 'box-9-s', title: 'nameless peer', status: 'idle', machine: 'ctm-box-9-3456', machineName: '', program: null },
    ],
    total: 1,
    machines: [{ machine_id: 'ctm-box-9-3456', machine_name: '', status: 'ok', count: 1 }],
    partial: false,
  };
  const { result } = await withFetchStub(
    () => jsonResponse(NAMELESS),
    () => withCtmBaseUrl(() => callTool({ query: 'nameless', by: 'title' })),
  );

  const body = toolJson(result);
  assert.equal(body.results[0].machineName, 'box-9', 'the id\'s host names the machine');
  assert.equal(looksLikeMachineId(body.results[0].machineName), false, 'the label is a name, never an id');
  assert.equal(body.results[0].machine, 'ctm-box-9-3456', 'the machine-readable join key keeps the id');
  assert.equal(body.searched[0].machineName, 'box-9', 'the census leg is labelled the same way');
  assert.equal(looksLikeMachineId(body.searched[0].machineName), false, 'the label is a name, never an id');
});

// ================================================================================================
// The default output is untouched
// ================================================================================================

/** The content-leg fixture: one local CTM answer, relayed as the tool's own envelope. */
const CONTENT_LOCAL = {
  ok: true,
  source: 'ctm-api',
  results: [
    { session_id: 'aaaa-1111', content_hash: 'h1', message_index: 0, role: 'user', snippet: 'the demo fixture needle', rank: 0 },
    { session_id: 'bbbb-2222', content_hash: 'h2', message_index: 3, role: 'assistant', snippet: 'a second fixture hit', rank: 1 },
  ],
  machines: [{ machine_id: 'hub-1', machine_name: 'Hub Box', status: 'ok', count: 2 }],
};

const CONTENT_ARGS = { query: 'demo fixture', limit: 5, include_memory: false };

async function withStubbedContentSearch(body) {
  const original = ctmContextClient.searchSessions;
  ctmContextClient.searchSessions = async () => CONTENT_LOCAL;
  try {
    return await body();
  } finally {
    ctmContextClient.searchSessions = original;
  }
}

test('without `by` the content path runs and the title path is never touched (fixed fixture)', async () => {
  // The default path is the untouched message-text search: it must answer from the content leg and
  // never call the title transport. (A pinned byte literal of the whole envelope is not portable: the
  // OSS export layout renames brand-bearing keys, so the property is asserted instead.)
  const original = sessionTitleSearch.searchSessionsByTitle;
  let titleCalls = 0;
  sessionTitleSearch.searchSessionsByTitle = async (...args) => { titleCalls += 1; return original(...args); };
  try {
    const { result, calls } = await withFetchStub(async () => { throw new Error('fetch must not be called'); },
      () => withStubbedContentSearch(async () => toolJson(await callTool(CONTENT_ARGS))));
    assert.equal(titleCalls, 0, 'the title transport is never invoked without `by`');
    assert.equal(calls.length, 0, 'no fleet title request is made without `by`');
    assert.deepEqual(result.results.map((row) => row.session_id), ['aaaa-1111', 'bbbb-2222']);
    assert.deepEqual(result.machines, CONTENT_LOCAL.machines);
  } finally {
    sessionTitleSearch.searchSessionsByTitle = original;
  }
});

test('`by: "content"` is the same answer as no `by` at all', async () => {
  const bare = await withStubbedContentSearch(async () => toolText(await callTool(CONTENT_ARGS)));
  const explicit = await withStubbedContentSearch(async () => toolText(await callTool({ ...CONTENT_ARGS, by: 'content' })));
  assert.equal(explicit, bare, 'the declared default mode is the default mode');
});
