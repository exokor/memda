#!/usr/bin/env node
'use strict';

// `ctm-probe` — the stdio MCP
// shim a worker harness mounts to reach the probe door.
//
// The shim holds NO state of its own ("one door"): it exposes `probe_run` (its input schema is
// exactly the door's request body) and POSTs it to the loopback door route CTM serves.
//
//   tools/list -> `probe_run` (the same schema bytes for every model)
//   tools/call -> POST <ctm-url>/api/lane-probe/run   body = the tool arguments verbatim
//
// A SECOND static tool,
// `related_sites`, is listed and served ONLY when argv carried `--related-sites` (CTM decides at launch,
// buildProbeMount; the shim never reads CTM's env). It POSTs `{}` to /api/lane-probe/related, whose
// reply renders exactly like probe_run's. Without the flag the list and the instructions are the
// pre-change bytes.
//
// Identity is a CAPABILITY FILE, never an argument: the argv carries only the token PATH,
// the token rides the `X-CTM-Probe-Token` header, and the file is re-read on every request so a
// re-minted token works without a restart. The token IS the caller's session; a `session` field in
// the arguments would be ignored by the door.
//
// A door refusal is NOT an MCP protocol error: it comes back as a tool result with `isError:true` and
// a text block `reason: detail`, so the model sees the reason as ordinary content. That holds for a 2xx
// `{ok:false}` body AND for a non-2xx reply that carries the door's own JSON refusal (HTTP 401
// `probe_token_invalid`, 400/413 `bad_request`, 403 — lib/api/lane-probe.js#_admit/_readBody). Only a
// transport failure or a reply that is not a JSON door refusal is `probe_door_unreachable`.
// `tools/list` never throws.
//
// Everything on stdout is an MCP frame; every diagnostic goes to stderr.

const fs = require('node:fs');

const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { CallToolRequestSchema, ListToolsRequestSchema } = require('@modelcontextprotocol/sdk/types.js');

const SERVER_INFO = Object.freeze({ name: 'ctm-probe', version: '1.0.0' });

const RUN_PATH = '/api/lane-probe/run';
const RELATED_PATH = '/api/lane-probe/related';
const TOKEN_HEADER = 'X-CTM-Probe-Token';

const INSTRUCTIONS_SENTENCE = 'probe_run runs a test file or a model-written script for you on CTM (never in your own sandbox): pass kind:"test" with files, or kind:"probe" with interpreter/script. Choose revs:["merge_base","head"] to compare base and head. Cite the returned receipt_id as evidence.';

// The second tool's
// instructions sentence, appended ONLY when argv carried `--related-sites`. Static bytes:
// no model names, no benchmark names.
const RELATED_INSTRUCTIONS_SENTENCE = 'related_sites lists code related to your uncommitted change; dispose of each site in your work ledger.';

// Client deadline 660 000 ms = the door's own 600 s wall + 60 s of transport and
// deps-materialise slack. A single probe is bounded far below this by its own deadline.
const CALL_DEADLINE_MS = 660000;

const USAGE_EXIT_CODE = 2;
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);

// The one tool's input schema — the door body verbatim.
const PROBE_RUN_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    kind: { type: 'string', enum: ['test', 'probe'], description: 'test = run existing repo test files; probe = run a model-written script in the sandbox' },
    revs: {
      type: 'array',
      items: { type: 'string', enum: ['head', 'merge_base'] },
      minItems: 1,
      maxItems: 2,
      description: 'which revisions to run at (default ["head"]); ["merge_base","head"] is the differential probe',
    },
    files: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 5, description: 'kind:"test": 1-5 repo-relative existing test files' },
    interpreter: { type: 'string', enum: ['node', 'python3', 'sh'], description: 'kind:"probe": the script interpreter' },
    script: { type: 'string', description: 'kind:"probe": the script source (<= 16 KiB)' },
    extra_file: {
      type: 'object',
      properties: { path: { type: 'string' }, content: { type: 'string' } },
      description: 'kind:"probe": one optional file (<= 64 KiB) written into the temp worktree before the probe runs',
    },
  },
  required: ['kind'],
  additionalProperties: false,
});

// The second tool's input schema — no arguments (identity and cwd come from the door).
const RELATED_SITES_SCHEMA = Object.freeze({
  type: 'object',
  properties: {},
  additionalProperties: false,
});

// ---------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------

function parseArgs(argv) {
  const options = { tokenFile: '', port: null, ctmUrl: '', relatedSites: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--token-file') {
      options.tokenFile = argv[index + 1] === undefined ? '' : String(argv[index + 1]);
      index += 1;
    } else if (arg === '--port') {
      options.port = Number(argv[index + 1]);
      index += 1;
    } else if (arg === '--ctm-url') {
      options.ctmUrl = argv[index + 1] === undefined ? '' : String(argv[index + 1]);
      index += 1;
    } else if (arg === '--related-sites') {
      options.relatedSites = true;
    } else {
      throw new Error(`unknown argument ${JSON.stringify(arg)}`);
    }
  }
  return options;
}

/** Loopback http origin, or null for anything else (`http://example.com`, `https://…`, junk). */
function loopbackOrigin(raw) {
  let url;
  try {
    url = new URL(String(raw));
  } catch {
    return null;
  }
  if (url.protocol !== 'http:') return null;
  if (!LOOPBACK_HOSTNAMES.has(url.hostname.toLowerCase())) return null;
  return url.origin;
}

function resolveConfig(argv) {
  const options = parseArgs(argv);
  if (!options.tokenFile) throw new Error('--token-file <path> is required');
  let origin;
  if (options.ctmUrl) {
    origin = loopbackOrigin(options.ctmUrl);
    if (!origin) throw new Error(`--ctm-url must be a loopback http URL (got ${JSON.stringify(options.ctmUrl)})`);
  } else {
    if (!Number.isInteger(options.port) || options.port <= 0 || options.port > 65535) {
      throw new Error(`--port must be a valid TCP port (got ${JSON.stringify(options.port)})`);
    }
    origin = `http://127.0.0.1:${options.port}`;
  }
  return { tokenFile: options.tokenFile, origin, relatedSites: options.relatedSites === true };
}

// ---------------------------------------------------------------------------------------------
// Door I/O
// ---------------------------------------------------------------------------------------------

/** Re-read on every request. Returns `{ token }` or `{ error }` (never throws). */
function readToken(tokenFile) {
  try {
    const token = fs.readFileSync(tokenFile, 'utf8').trim();
    if (!token) return { error: `token file ${tokenFile} is empty` };
    return { token };
  } catch (error) {
    const reason = (error && error.code) || (error && error.message) || 'unreadable';
    return { error: `token file ${tokenFile} is unreadable (${reason})` };
  }
}

/**
 * One bounded door request. `body` is the parsed tool arguments.
 *
 * A door REFUSAL is not a transport failure: lib/api/lane-probe.js answers 401 `probe_token_invalid`,
 * 400/413 `bad_request` and 403 `forbidden`/`origin_not_allowed` with a JSON `{ ok:false, reason,
 * detail }` body. That body is returned to `callTool`, which renders it as `reason: detail` — the
 * reason the door chose must reach the model instead of a bare HTTP status. Only a TRANSPORT failure
 * (fetch rejects) or a reply that is not that JSON shape throws, and `callTool` reports those as
 * `probe_door_unreachable`.
 */
async function requestDoor(config, { token, body, path: requestPath = RUN_PATH }) {
  const response = await fetch(`${config.origin}${requestPath}`, {
    method: 'POST',
    headers: { [TOKEN_HEADER]: token, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(CALL_DEADLINE_MS),
  });
  const text = await response.text();
  let payload = null;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = null;
  }
  if (!response.ok) {
    if (payload && payload.ok === false && payload.reason) return payload;
    throw new Error(`door answered HTTP ${response.status}`);
  }
  return payload;
}

function messageOf(error) {
  if (!error) return 'unknown error';
  if (error.name === 'TimeoutError' || error.name === 'AbortError') {
    return `request timed out after ${CALL_DEADLINE_MS} ms`;
  }
  return error.message || String(error);
}

function textResult(text, isError = true) {
  return { isError, content: [{ type: 'text', text }] };
}

/** The first tool's static list entry (the same bytes for every model). */
function probeRunTool() {
  return {
    name: 'probe_run',
    description: 'Run a repo test file (kind:"test") or a model-written script in CTM\'s sandbox (kind:"probe"); returns a receipt with the exit code and output tail.',
    inputSchema: PROBE_RUN_SCHEMA,
  };
}

/** The second tool's static list entry (same bytes for every model; listed only with --related-sites). */
function relatedSitesTool() {
  return {
    name: 'related_sites',
    description: 'List code sites related to your current uncommitted change (other definitions of the functions you changed, files sharing rare names or strings with your changed lines, callers of rare changed names). Give each one a disposition in your work ledger.',
    inputSchema: RELATED_SITES_SCHEMA,
  };
}

/** The tools/list reply: `related_sites` is listed only when the argv flag was present. */
function listTools(config) {
  return config && config.relatedSites === true ? [probeRunTool(), relatedSitesTool()] : [probeRunTool()];
}

/** The MCP `instructions` string: the base sentence, plus the related-sites sentence when the tool is listed. */
function instructionsFor(config) {
  return config && config.relatedSites === true
    ? `${INSTRUCTIONS_SENTENCE} ${RELATED_INSTRUCTIONS_SENTENCE}`
    : INSTRUCTIONS_SENTENCE;
}

/**
 * Render a door reply as a tool result, the same convention as `probe_run`: a 2xx `{ok:true}` body is the
 * JSON (isError:false); a refusal body (`{ok:false, reason, detail}`, 2xx or the door's own non-2xx JSON) is
 * `reason: detail` as an error; anything else is `probe_door_unreachable`.
 */
async function doorCallTool(config, { body, path }) {
  const { token, error } = readToken(config.tokenFile);
  if (!token) {
    return textResult(`probe_token_invalid: ${error}`);
  }
  let payload;
  try {
    payload = await requestDoor(config, { token, body, path });
  } catch (requestError) {
    return textResult(`probe_door_unreachable: ${messageOf(requestError)}`);
  }
  if (payload && payload.ok === true) {
    return textResult(JSON.stringify(payload, null, 2), false);
  }
  if (payload && payload.ok === false) {
    const detail = payload.detail ? `: ${payload.detail}` : '';
    return textResult(`${payload.reason || 'probe_refused'}${detail}`);
  }
  return textResult('probe_door_unreachable: door answered an unrecognized body');
}

async function callTool(config, request) {
  const params = (request && request.params) || {};
  const tool = params.name;
  const args = params.arguments === undefined || params.arguments === null ? {} : params.arguments;
  if (tool === 'probe_run') {
    return doorCallTool(config, { body: args, path: RUN_PATH });
  }
  if (tool === 'related_sites' && config && config.relatedSites === true) {
    // The body is ignored by the door; identity and cwd come from the token.
    return doorCallTool(config, { body: {}, path: RELATED_PATH });
  }
  return textResult(`probe_tool_refused: unknown tool ${JSON.stringify(tool)}`);
}

// ---------------------------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------------------------

function buildServer(config) {
  const server = new Server(SERVER_INFO, {
    capabilities: { tools: {} },
    instructions: instructionsFor(config),
  });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: listTools(config) }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => callTool(config, request));
  return { server };
}

async function run(config) {
  const { server } = buildServer(config);
  const transport = new StdioServerTransport();
  server.onclose = () => {
    // stdin closed (the client went away): leave cleanly.
    process.exit(0);
  };
  await server.connect(transport);
}

function main() {
  let config;
  try {
    config = resolveConfig(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`[ctm-probe-mcp] ${error.message}\n`);
    process.exit(USAGE_EXIT_CODE);
    return;
  }
  run(config).catch((error) => {
    process.stderr.write(`[ctm-probe-mcp] fatal: ${messageOf(error)}\n`);
    process.exit(1);
  });
}

if (require.main === module) main();

module.exports = {
  parseArgs,
  resolveConfig,
  loopbackOrigin,
  readToken,
  probeRunTool,
  relatedSitesTool,
  listTools,
  instructionsFor,
  callTool,
  buildServer,
  INSTRUCTIONS_SENTENCE,
  RELATED_INSTRUCTIONS_SENTENCE,
  PROBE_RUN_SCHEMA,
  RELATED_SITES_SCHEMA,
  RUN_PATH,
  RELATED_PATH,
  TOKEN_HEADER,
};
