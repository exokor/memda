#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

const script = path.resolve(__dirname, '..', 'bin', 'memda-mcp-stdio.js');
const countArg = process.argv.find((value) => value.startsWith('--count='));
const count = Math.max(1, Math.min(1000, Number(countArg?.split('=')[1]) || 100));
const daemonArg = process.argv.find((value) => value.startsWith('--daemon='));
const daemonMode = daemonArg?.split('=')[1] === 'healthy' ? 'healthy' : 'blackhole';

function launch(port, home, data, id) {
  return new Promise((resolve, reject) => {
    const startedAt = performance.now();
    const child = spawn(process.execPath, [script], {
      cwd: path.resolve(__dirname, '..'),
      env: {
        ...process.env,
        HOME: home,
        MEMDA_DATA_DIR: data,
        MEMDA_PORT: String(port),
        MEMDA_MCP_PROXY_TIMEOUT_MS: '100',
        MEMDA_MCP_EMBEDDED_DB: '0',
        MEMDA_NOTIFICATIONS: '0',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let responseSeen = false;
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill('SIGKILL');
      reject(error);
    };
    const timer = setTimeout(() => {
      fail(new Error(`launch ${id} exceeded 2000ms`));
    }, 2000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (responseSeen) return;
      const newline = stdout.indexOf('\n');
      if (newline < 0) return;
      responseSeen = true;
      clearTimeout(timer);
      let message;
      try { message = JSON.parse(stdout.slice(0, newline)); }
      catch (error) { fail(new Error(`launch ${id} emitted non-JSON stdout: ${error.message}`)); return; }
      if (message.id !== id || message.result?.serverInfo?.name !== 'memda') {
        fail(new Error(`launch ${id} returned an invalid initialize response`));
        return;
      }
      const elapsedMs = performance.now() - startedAt;
      child.stdin.end();
      once(child, 'exit').then(() => {
        if (settled) return;
        settled = true;
        if (stdout.split('\n').filter(Boolean).length !== 1) reject(new Error(`launch ${id} emitted extra stdout frames`));
        else if (stderr.trim()) reject(new Error(`launch ${id} emitted stderr: ${stderr.slice(0, 200)}`));
        else resolve(elapsedMs);
      }, fail);
    });
    child.once('error', fail);
    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'startup-benchmark', version: '1' },
      },
    })}\n`);
  });
}

async function main() {
  const sockets = new Set();
  let daemonConnections = 0;
  const daemon = daemonMode === 'healthy'
    ? http.createServer((req, res) => {
      req.resume();
      req.once('end', () => {
        const body = JSON.stringify({ jsonrpc: '2.0', id: null, result: {} });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
        res.end(body);
      });
    })
    : net.createServer();
  daemon.on('connection', (socket) => {
    daemonConnections += 1;
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    daemon.once('error', reject);
    daemon.listen(0, '127.0.0.1', resolve);
  });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-startup-benchmark-'));
  const home = path.join(root, 'home');
  const data = path.join(root, 'data');
  fs.mkdirSync(home);
  fs.mkdirSync(data);
  try {
    const durations = [];
    for (let index = 0; index < count; index += 1) {
      durations.push(await launch(daemon.address().port, home, data, index + 1));
    }
    durations.sort((left, right) => left - right);
    const percentile = (ratio) => durations[Math.ceil(durations.length * ratio) - 1];
    const result = {
      launches: durations.length,
      p50_ms: Math.round(percentile(0.50) * 1000) / 1000,
      p95_ms: Math.round(percentile(0.95) * 1000) / 1000,
      p99_ms: Math.round(percentile(0.99) * 1000) / 1000,
      max_ms: Math.round(durations.at(-1) * 1000) / 1000,
      daemon_mode: daemonMode,
      daemon_connections: daemonConnections,
    };
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (
      result.p50_ms >= 75
      || result.p95_ms >= 150
      || result.p99_ms >= 250
      || daemonConnections !== 0
    ) process.exitCode = 1;
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => daemon.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  process.stderr.write(`${error.stack || error.message}\n`);
  process.exitCode = 1;
});
