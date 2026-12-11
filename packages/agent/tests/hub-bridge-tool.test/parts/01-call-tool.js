'use strict';
const S = require('../state');
const assert = require('node:assert/strict');



function listToolNames(options) {
  const control = S.handleControlMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, options);
  assert.equal(control.handled, true, 'tools/list is a control method');
  return control.result.response.result.tools.map((tool) => tool.name);
}

function callTool(args, context) {
  return callToolNamed('hub_session_read', args, context);
}

function callToolNamed(name, args, context) {
  return S.mcpServer.handleMcpMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name, arguments: args },
  }, context);
}

/** Run `body` with `callHubBridge` replaced, capturing every call it receives. */
async function withStubbedBridge(impl, body) {
  const calls = [];
  const original = S.hubBridgeClient.callHubBridge;
  S.hubBridgeClient.callHubBridge = async (options) => {
    calls.push(options);
    return impl(options);
  };
  try {
    return { calls, result: await body(calls) };
  } finally {
    S.hubBridgeClient.callHubBridge = original;
  }
}

// =============================================================================================
// `hub_put_file` — hand ONE file from this box to another pool member's CTM
// inbox. The client posts ONE `/api/hub-bridge/put`; the box driver owns the chunk loop, the
// source-root confinement and every refusal code, and the tool exists so an agent never improvises
// Taildrop / scp / a `hub_exec` heredoc to move a file.
// =============================================================================================

/** Stub the put transport (`callHubPut`) and capture every body it receives. */
async function withStubbedPut(impl, body) {
  const calls = [];
  const original = S.hubBridgeClient.callHubPut;
  S.hubBridgeClient.callHubPut = async (options) => {
    calls.push(options);
    return impl(options);
  };
  try {
    return { calls, result: await body(calls) };
  } finally {
    S.hubBridgeClient.callHubPut = original;
  }
}

/** Stub `fetch` with one status body (or a throwing one for "CTM down"); records every URL. */
function withStatusStub(body) {
  const calls = [];
  const original = globalThis.fetch;
  const state = { body };
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    const current = state.body;
    if (current === null) throw new Error('ECONNREFUSED');
    return { ok: true, text: async () => JSON.stringify(current) };
  };
  return { calls, state, restore: () => { globalThis.fetch = original; } };
}

function instructionsFor(options) {
  return S.PROTOCOL.handleProtocolMessage(S.INITIALIZE, options).result.response.result.instructions;
}

// =============================================================================================
// Stdio-only push. While a session's set is hidden the proxy re-probes on
// ONE unref'd timer; on hidden -> visible it writes exactly one notifications/tools/list_changed and
// stops. Visible from the start arms nothing, and visible -> hidden is never emitted.
// =============================================================================================

function fakeTimers() {
  const timers = [];
  return {
    timers,
    setIntervalFn(fn, ms) { const timer = { fn, ms, unrefCalled: false, cleared: false, unref() { this.unrefCalled = true; } }; timers.push(timer); return timer; },
    clearIntervalFn(timer) { timer.cleared = true; },
  };
}

/** Run `body` with the local CTM read, the caller-status probe and the bridge transport replaced. */
async function withBoxCaller({ local, status = S.BOX_STATUS, bridge }, body) {
  const reads = [];
  const probes = [];
  const bridgeCalls = [];
  const originalRead = S.ctmContextClient.getSessionContext;
  const originalStatus = S.hubBridgeClient.fetchStatus;
  const originalBridge = S.hubBridgeClient.callHubBridge;
  S.ctmContextClient.getSessionContext = async (args) => { reads.push(args); return local; };
  S.hubBridgeClient.fetchStatus = async (options) => { probes.push(options); return status; };
  S.hubBridgeClient.callHubBridge = async (options) => {
    bridgeCalls.push(options);
    if (!bridge) throw new Error('callHubBridge must not be called in this case');
    return bridge;
  };
  try {
    return { reads, probes, bridgeCalls, result: await body() };
  } finally {
    S.ctmContextClient.getSessionContext = originalRead;
    S.hubBridgeClient.fetchStatus = originalStatus;
    S.hubBridgeClient.callHubBridge = originalBridge;
  }
}

function toolJson(response) {
  assert.equal(response.response.result.isError, undefined, 'a session read is not an error');
  // The structured result is the contract; the text may lead with a `Context incomplete` notice
  // when coverage has gaps (e.g. a machine that was not searched), so it is display text, not JSON.
  const result = response.response.result;
  return result.structuredContent || JSON.parse(result.content[0].text);
}

/** Run `body` with the local CTM search, the caller-status probe and the bridge transport replaced. */
async function withSearchCaller({ local, status = S.BOX_STATUS_WITH_SELF, bridge }, body) {
  const searches = [];
  const probes = [];
  const bridgeCalls = [];
  const originalSearch = S.ctmContextClient.searchSessions;
  const originalStatus = S.hubBridgeClient.fetchStatus;
  const originalBridge = S.hubBridgeClient.callHubBridge;
  S.ctmContextClient.searchSessions = async (args) => { searches.push(args); return local; };
  S.hubBridgeClient.fetchStatus = async (options) => { probes.push(options); return status; };
  S.hubBridgeClient.callHubBridge = async (options) => {
    bridgeCalls.push(options);
    if (!bridge) throw new Error('callHubBridge must not be called in this case');
    return bridge;
  };
  try {
    return { searches, probes, bridgeCalls, result: await body() };
  } finally {
    S.ctmContextClient.searchSessions = originalSearch;
    S.hubBridgeClient.fetchStatus = originalStatus;
    S.hubBridgeClient.callHubBridge = originalBridge;
  }
}

function searchSessions(args, context) {
  return callToolNamed('memda_search_sessions', { include_memory: false, ...args }, context);
}
exports.listToolNames = listToolNames;
exports.callTool = callTool;
exports.callToolNamed = callToolNamed;
exports.withStubbedBridge = withStubbedBridge;
exports.withStubbedPut = withStubbedPut;
exports.withStatusStub = withStatusStub;
exports.instructionsFor = instructionsFor;
exports.fakeTimers = fakeTimers;
exports.withBoxCaller = withBoxCaller;
exports.toolJson = toolJson;
exports.withSearchCaller = withSearchCaller;
exports.searchSessions = searchSessions;
