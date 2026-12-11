'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const STDIO_SPAWN_DEADLINE_MS = 20000;



function runStdioProxy({ port, message, env = {} }) {
  const { spawn } = require('node:child_process');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [S.STDIO_BIN], {
      env: {
        ...process.env,
        MEMDA_PORT: String(port),
        MEMDA_HOST: '127.0.0.1',
        MEMDA_MCP_DAEMON_BREAKER: '0',
        // The proxy's initialize probes CTM's
        // hub-bridge status for this session. Turn the CTM API off so this file never touches a
        // developer's real CTM on 3456 and every spawn here takes the deterministic "CTM
        // unreachable lists the tools / no hub context" path -- these tests are about the guidance
        // bytes, not the hub gate.
        MEMDA_CTM_API: '0',
        ...env,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`the stdio proxy did not exit within ${STDIO_SPAWN_DEADLINE_MS}ms; stdout=${stdout}; stderr=${stderr}`));
    }, STDIO_SPAWN_DEADLINE_MS);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('exit', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
    child.stdin.end(`${JSON.stringify(message)}\n`);
  });
}

function instructionsFromStdio({ stdout }) {
  const line = String(stdout || '').split('\n').find((entry) => entry.includes('"instructions"'));
  assert.ok(line, `the stdio proxy must answer initialize locally; stdout=${stdout}`);
  return JSON.parse(line).result.instructions;
}

function listenLoopback(handler) {
  const http = require('node:http');
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

// One captured CTM call: the base URL is injected so the test never depends on a live CTM, and the
// fetch stub answers the JSON the client's requestJson expects.
function captureCtmFetch() {
  const calls = [];
  const realFetch = global.fetch;
  const realBase = process.env.CTM_API_BASE_URL;
  process.env.CTM_API_BASE_URL = 'http://ctm.test';
  global.fetch = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
  };
  return {
    calls,
    restore() {
      global.fetch = realFetch;
      if (realBase === undefined) delete process.env.CTM_API_BASE_URL;
      else process.env.CTM_API_BASE_URL = realBase;
    },
  };
}
exports.runStdioProxy = runStdioProxy;
exports.instructionsFromStdio = instructionsFromStdio;
exports.listenLoopback = listenLoopback;
exports.captureCtmFetch = captureCtmFetch;
