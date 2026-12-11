'use strict';

/**
 * The
 * agent replay harness.
 *
 * Asks whether a FRESH agent (Claude Code `claude -p`) handed the original
 * incident question reads the surrounding Slack messages before it answers. The only
 * Slack-connected machine runs older Memda code, so the lead copies this checkout
 * there and points `claude -p --mcp-config` at THIS script: a minimal MCP server over
 * stdio that serves the three real Slack read tools from this checkout — nothing else.
 *
 * Protocol (newline-delimited JSON-RPC 2.0, one JSON object per line):
 *   - stdout carries responses ONLY (one JSON object per line);
 *   - stderr carries method names and errors only — never a token value and never any
 *     Slack message text (a replay log is not a transcript).
 *
 * Every behaviour here is the served code, not a re-implementation:
 *   - the tool entries come from mcp-contract.js's MCP_TOOLS (name / description /
 *     inputSchema / outputSchema / annotations unchanged);
 *   - `instructions` is mcp-protocol-contract.js's SERVER_INSTRUCTIONS, byte-for-byte;
 *   - `tools/call` dispatches exactly as mcp-server.js's executeTool does, and the
 *     response is the same `attachDerivedCoverage` + `toolResultContent(result, [])` +
 *     `structuredContent` triple (a replay measures what Memda serves).
 */

const readline = require('node:readline');

const { MCP_TOOLS, SUPPORTED_PROTOCOL_VERSIONS } = require('../mcp-contract');
const { SERVER_INSTRUCTIONS } = require('../mcp-protocol-contract');
const { toolResultContent } = require('../lib/linked-coverage');
const { attachDerivedCoverage } = require('../lib/linked-coverage-derive');

const LOG_PREFIX = '[memda-linked-context-replay]';
// The harness advertises itself so a replay transcript can never be mistaken for the
// real `memda` server (mcp-protocol-contract.js's SERVER_INFO name/version).
const SERVER_INFO = Object.freeze({ name: 'memda-linked-context-replay', version: '1' });
// The three Slack read tools this harness serves, in the order tools/list reports them.
const REPLAY_TOOL_NAMES = Object.freeze([
  'memda_slack_read_permalink',
  'memda_slack_read_thread',
  'memda_slack_search',
]);

/** stderr only; method names and error codes — never arguments, tokens or message text. */
function log(line) {
  process.stderr.write(`${LOG_PREFIX} ${line}\n`);
}

function mcpResponse(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function mcpError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

/** MCP_TOOLS' entries for the three Slack readers, unchanged (missing = not served). */
function replayTools() {
  return REPLAY_TOOL_NAMES
    .map((name) => MCP_TOOLS.find((tool) => tool.name === name))
    .filter(Boolean);
}

/**
 * The mcp-server.js `executeTool` cases for the three readers, verbatim (mcp-server.js
 * ~:690-698). `slackOpts` is slack-web's options bag: `{}` in production (slack-web
 * resolves the token itself), `{ fetchImpl, token }` in tests.
 *
 * @returns {Promise<object|null>} the reader's result, or null for a name this harness
 *   does not serve (the caller turns that into the `Unknown tool:` content).
 */
async function callReplayTool(name, args, slackOpts) {
  switch (name) {
    case 'memda_slack_read_permalink':
      return require('../lib/slack-context').readSlackPermalinkContext(
        args.url,
        { before: args.before, after: args.after, before_ts: args.before_ts, after_ts: args.after_ts },
        slackOpts,
      );
    case 'memda_slack_read_thread':
      return require('../lib/slack-context').readSlackThread(args, slackOpts);
    case 'memda_slack_search':
      return require('../lib/slack-search').searchSlack(args, slackOpts);
    default:
      return null;
  }
}

function initializeResult(params) {
  const requested = String(params?.protocolVersion || '').trim();
  return {
    protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : SUPPORTED_PROTOCOL_VERSIONS[0],
    capabilities: { tools: {} },
    serverInfo: { ...SERVER_INFO },
    instructions: SERVER_INSTRUCTIONS,
  };
}

/**
 * The harness as a pure message handler, so tests can drive it without stdio.
 *
 * @param {{slackOpts?: object}} [options] slack-web options injected into every read
 *   (`{ fetchImpl, token }` in tests; `{}` — token resolved by slack-web — in production).
 * @returns {{handle: (message: string|object) => Promise<object|null>}} `handle` accepts
 *   a raw line (parsed here, so a malformed line answers -32700) or an already-parsed
 *   message, and resolves to the JSON-RPC response, or null when JSON-RPC forbids one
 *   (a notification, a blank line).
 */
function createReplayServer({ slackOpts = {} } = {}) {
  const opts = slackOpts || {};

  async function handleToolsCall(params, id) {
    const name = params?.name;
    const args = params?.arguments || {};
    let result;
    try {
      result = await callReplayTool(name, args, opts);
    } catch (err) {
      /* expected: a reader threw instead of returning its own error union — report it as
         an MCP tool error rather than dropping the request (mcp-server.js does the same)
         and log only the code, so no Slack text can reach stderr. */
      log(`tools/call ${name || '(no name)'} failed (${(err && (err.code || err.name)) || 'error'})`);
      return mcpResponse(id, { content: [{ type: 'text', text: `Error: ${err?.message || err}` }], isError: true });
    }
    if (result === null) {
      return mcpResponse(id, { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true });
    }
    // Exactly mcp-server.js's tools/call pair — the notice rides in the result, so
    // both halves (content[] and structuredContent) are derived from the same decorated object.
    const served = attachDerivedCoverage(name, args, result);
    return mcpResponse(id, { content: toolResultContent(served, []), structuredContent: served });
  }

  async function handle(message) {
    let request = message;
    if (typeof request === 'string') {
      if (!request.trim()) return null; // a blank line is line noise, not a request
      try {
        request = JSON.parse(request);
      } catch {
        /* expected: a line that is not JSON is a protocol fault with no id to answer to. */
        return mcpError(null, -32700, 'Parse error');
      }
    }
    if (!request || typeof request !== 'object' || Array.isArray(request)) {
      return mcpError(null, -32700, 'Parse error');
    }
    // JSON-RPC: a message without an id is a notification, and a notification is never answered.
    if (request.id === undefined || request.id === null) return null;

    const id = request.id;
    const method = typeof request.method === 'string' ? request.method : '';
    log(method === 'tools/call' ? `tools/call ${request.params?.name || '(no name)'}` : method || '(no method)');
    switch (method) {
      case 'initialize':
        return mcpResponse(id, initializeResult(request.params));
      case 'ping':
        return mcpResponse(id, {});
      case 'tools/list': {
        const tools = replayTools();
        if (tools.length !== REPLAY_TOOL_NAMES.length) {
          log(`warning: ${REPLAY_TOOL_NAMES.length - tools.length} Slack read tool(s) are absent from MCP_TOOLS`);
        }
        return mcpResponse(id, { tools });
      }
      case 'tools/call':
        return handleToolsCall(request.params, id);
      default:
        return mcpError(id, -32601, `Method not found: ${method}`);
    }
  }

  return { handle };
}

/** Wire stdin lines to the handler; responses go out in request order. */
function start() {
  const server = createReplayServer();
  // Serialized so a chunk carrying several requests answers them in the order sent.
  let queue = Promise.resolve();
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on('line', (line) => {
    queue = queue.then(
      () => server.handle(line),
      () => null,
    ).then(
      (response) => { if (response) process.stdout.write(`${JSON.stringify(response)}\n`); },
      (err) => { log(`fatal: ${(err && (err.code || err.name)) || 'error'}`); },
    );
  });
}

module.exports = { REPLAY_TOOL_NAMES, SERVER_INFO, createReplayServer };

if (require.main === module) {
  start();
}
