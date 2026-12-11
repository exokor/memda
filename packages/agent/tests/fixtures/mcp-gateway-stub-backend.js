'use strict';

// Test fixture: an injectable backend for packages/agent/lib/mcp-gateway-hub.js
// that stands in for the real DownstreamManager. Every configured
// "server" exposes one `echo` tool that reports back the serverName,
// sessionId, and arguments it was called with — enough to assert per-session
// attribution and cross-talk isolation without a real downstream child.
//
// Used two ways:
//   - required directly by in-process tests (mcp-gateway-hub.test.js)
//   - referenced via `backendModule` in a gateway config JSON and required by
//     the real forked worker (mcp-gateway-process.js loadBackend()), for the
//     handful of tests that exercise the actual worker process end-to-end.

function createStubBackend(options = {}) {
  const calls = [];
  let tools = options.tools || [
    { name: 'echo', description: 'Echoes back serverName/sessionId/arguments', inputSchema: { type: 'object', properties: { value: { type: 'string' } } } },
  ];
  let listChangedCb = null;

  // Crash-log test: when this fixture is loaded via a gateway
  // config's `backendModule` field, the real worker's loadBackend() calls
  // the exported factory with NO arguments (require(resolved)() — see
  // workers/mcp-gateway-process.js), so there is no way to pass `options`
  // in that path. MEMDA_TEST_MCP_GATEWAY_STUB_THROW_MS is a test-only
  // fallback ONLY this fixture reads, letting a forked-worker test still
  // arrange "the backend throws asynchronously" without adding any
  // production config/env surface. In-process callers keep passing
  // options.throwOnTimerMs directly.
  const throwOnTimerMs = options.throwOnTimerMs
    || (Number(process.env.MEMDA_TEST_MCP_GATEWAY_STUB_THROW_MS) || null);
  if (throwOnTimerMs) {
    const timer = setTimeout(() => {
      throw new Error('mcp-gateway-stub-backend: forced throwOnTimerMs crash');
    }, throwOnTimerMs);
    timer.unref?.();
  }

  return {
    calls, // test-visible call log: {serverName, sessionId, name, arguments}
    async inventory(serverName) {
      return tools.map((tool) => ({ ...tool }));
    },
    async callTool(serverName, sessionId, { name, arguments: args }) {
      calls.push({ serverName, sessionId, name, arguments: args });
      if (name !== 'echo') {
        throw new Error(`Unknown tool '${name}' for server '${serverName}'`);
      }
      return {
        content: [
          { type: 'text', text: JSON.stringify({ serverName, sessionId, arguments: args || {} }) },
        ],
      };
    },
    onToolListChanged(cb) {
      listChangedCb = cb;
    },
    // Test helper: swap the inventory and fire list_changed for a server.
    setTools(newTools, serverName) {
      tools = newTools;
      if (listChangedCb) listChangedCb(serverName);
    },
  };
}

module.exports = createStubBackend;
module.exports.createStubBackend = createStubBackend;
