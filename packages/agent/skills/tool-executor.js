'use strict';
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { homeDir } = require('@memda/shared/platform/fs-path.js');
const { createSafeFetch } = require('../security/ssrf');
const execFileAsync = promisify(execFile);

// Network seams for http_fetch. Tests replace them through _internal.setDeps(); the
// defaults are the global fetch and a real DNS lookup of every address of the host.
const DEFAULT_DEPS = Object.freeze({
  fetch: null,
  resolveHostname: (hostname) => require('dns').promises.lookup(hostname, { all: true }),
});
let _deps = { ...DEFAULT_DEPS };

// shell_exec runs only these programs, each from a fixed absolute path that is resolved
// once (the first directory in SHELL_BIN_DIRS that holds it), never through PATH and never
// from a path the caller supplies. curl (network access that bypasses http_fetch's guard)
// and find (-exec/-delete/-fprint) are deliberately absent.
const SHELL_ALLOWED = Object.freeze(['ls', 'cat', 'head', 'tail', 'grep', 'wc', 'date', 'echo', 'jq']);
const SHELL_BIN_DIRS = Object.freeze(['/bin', '/usr/bin', '/opt/homebrew/bin', '/usr/local/bin']);
let _shellBinaries = null;

function resolveShellBinaries() {
  if (_shellBinaries) return _shellBinaries;
  const resolved = new Map();
  for (const name of SHELL_ALLOWED) {
    for (const dir of SHELL_BIN_DIRS) {
      const candidate = path.join(dir, name);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        resolved.set(name, candidate);
        break;
      } catch { /* expected: not installed in this directory; try the next fixed one */ }
    }
  }
  _shellBinaries = resolved;
  return resolved;
}

/**
 * Execute a tool call from Claude's tool_use response.
 * Uses execFile (not exec) to prevent shell injection.
 * @param {string} toolName - e.g., 'http_fetch', 'read_file', 'shell_exec'
 * @param {object} input - tool parameters from Claude
 * @returns {Promise<{success: boolean, result: any, error?: string}>}
 */
async function executeTool(toolName, input) {
  const executor = TOOL_EXECUTORS[toolName];
  if (!executor) {
    return { success: false, result: null, error: `Unknown tool: ${toolName}` };
  }
  try {
    const result = await executor(input);
    return { success: true, result };
  } catch (err) {
    return { success: false, result: null, error: err.message };
  }
}

const TOOL_EXECUTORS = {
  // HTTP fetch — make API requests. Every hop (the first request and each redirect)
  // is refused when its host is, or resolves to, a loopback, private, link-local,
  // CGNAT or other local address (security/ssrf.js), so a skill cannot reach the
  // local CTM/Memda APIs or a cloud metadata endpoint.
  async http_fetch({ url, method, headers, body, timeout_ms }) {
    if (!url) throw new Error('url is required');
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      throw new Error('Only http/https URLs allowed');
    }

    const opts = {
      method: method || 'GET',
      headers: headers || {},
      signal: AbortSignal.timeout(timeout_ms || 15000),
    };
    if (body) opts.body = typeof body === 'string' ? body : JSON.stringify(body);

    const safeFetch = createSafeFetch({
      fetchImpl: _deps.fetch || globalThis.fetch,
      resolveHostname: _deps.resolveHostname,
    });
    const res = await safeFetch(url, opts);
    const text = await res.text();
    // Truncate large responses
    const truncated = text.length > 50000 ? text.slice(0, 50000) + '...[truncated]' : text;
    return { status: res.status, body: truncated, ok: res.ok };
  },

  // Read local file
  async read_file({ file_path, max_bytes }) {
    if (!file_path) throw new Error('file_path is required');
    // Security: resolve path, prevent reading outside home or data dirs
    const resolved = path.resolve(file_path);
    const home = homeDir();
    if (resolved !== home && !resolved.startsWith(home + path.sep)) {
      throw new Error('Can only read files under home directory');
    }

    const stat = fs.statSync(resolved);
    const limit = max_bytes || 500000; // 500KB default
    if (stat.size > limit) {
      // Read only the first chunk
      const fd = fs.openSync(resolved, 'r');
      const buf = Buffer.alloc(limit);
      fs.readSync(fd, buf, 0, limit, 0);
      fs.closeSync(fd);
      return buf.toString('utf8') + '...[truncated]';
    }
    return fs.readFileSync(resolved, 'utf8');
  },

  // Shell command — restricted via allowlist, uses execFile (no shell injection)
  async shell_exec({ command, args, timeout_ms }) {
    if (!command) throw new Error('command is required');
    const name = String(command);
    if (name.includes('/') || name.includes('\\')) {
      throw new Error(`Command not allowed: give a program name, not a path. Allowed: ${SHELL_ALLOWED.join(', ')}`);
    }
    if (!SHELL_ALLOWED.includes(name)) {
      throw new Error(`Command not allowed: ${name}. Allowed: ${SHELL_ALLOWED.join(', ')}`);
    }
    const binary = resolveShellBinaries().get(name);
    if (!binary) throw new Error(`Command not available on this machine: ${name}`);
    // execFile is used intentionally here (not exec) to prevent shell injection
    const { stdout, stderr } = await execFileAsync(binary, args || [], {
      timeout: timeout_ms || 10000,
      maxBuffer: 500000,
    });
    return { stdout: stdout.slice(0, 50000), stderr: stderr.slice(0, 5000) };
  },

  // MCP tool call — call a tool on a connected MCP server
  async mcp_call({ server, tool, arguments: args }) {
    if (!server) throw new Error('server is required');
    if (!tool) throw new Error('tool is required');
    const { callMcpTool } = require('./mcp-client');
    const result = await callMcpTool(server, tool, args || {});
    // Extract text content from MCP response
    if (result && result.content) {
      const texts = result.content
        .filter(c => c.type === 'text')
        .map(c => c.text);
      const combined = texts.join('\n');
      return combined.length > 50000 ? combined.slice(0, 50000) + '...[truncated]' : combined;
    }
    return result;
  },

  // List all available MCP tools across configured servers
  async list_mcp_tools() {
    const { listAllTools } = require('./mcp-client');
    const tools = await listAllTools();
    return tools.map(t => ({
      server: t.server,
      name: t.name,
      description: (t.description || '').slice(0, 200),
    }));
  },
};

/**
 * Get tool definitions to pass to Claude API.
 * These tell Claude what tools are available.
 */
function getToolDefinitions() {
  return [
    {
      name: 'http_fetch',
      description: 'Make an HTTP request to fetch data from an API or web service.',
      input_schema: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'The URL to fetch' },
          method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'DELETE'], default: 'GET' },
          headers: { type: 'object', description: 'Request headers' },
          body: { type: 'string', description: 'Request body (for POST/PUT)' },
          timeout_ms: { type: 'number', description: 'Timeout in milliseconds', default: 15000 },
        },
        required: ['url'],
      },
    },
    {
      name: 'read_file',
      description: 'Read a local file. Use for importing data exports (ChatGPT, etc.).',
      input_schema: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'Absolute path to the file' },
          max_bytes: { type: 'number', description: 'Max bytes to read', default: 500000 },
        },
        required: ['file_path'],
      },
    },
    {
      name: 'shell_exec',
      description: 'Run a read-only command from a fixed allowlist (ls, cat, head, tail, grep, wc, date, echo, jq).',
      input_schema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Program name from the allowlist (e.g., grep, jq); not a path' },
          args: { type: 'array', items: { type: 'string' }, description: 'Command arguments' },
          timeout_ms: { type: 'number', default: 10000 },
        },
        required: ['command'],
      },
    },
    {
      name: 'mcp_call',
      description: 'Call a tool on an MCP server. Available servers and tools can be discovered via list_mcp_tools.',
      input_schema: {
        type: 'object',
        properties: {
          server: { type: 'string', description: 'MCP server name (e.g., "slack", "sendgrid")' },
          tool: { type: 'string', description: 'Tool name on the server' },
          arguments: { type: 'object', description: 'Tool arguments' },
        },
        required: ['server', 'tool'],
      },
    },
    {
      name: 'list_mcp_tools',
      description: 'List all available MCP tools across all configured servers.',
      input_schema: { type: 'object', properties: {} },
    },
  ];
}

module.exports = {
  executeTool,
  getToolDefinitions,
  TOOL_EXECUTORS,
  _internal: {
    setDeps(overrides = {}) { _deps = { ..._deps, ...overrides }; },
    resetDeps() { _deps = { ...DEFAULT_DEPS }; },
    SHELL_ALLOWED,
  },
};
