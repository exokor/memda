'use strict';

// Shared fixtures for the mcp-server integration suites: a per-file temp brain and an
// in-process HTTP-shaped call into handleMcp (no socket, never a real CTM/Memda port).
const path = require('path');
const fs = require('fs');
const os = require('os');
const brain = require('../../brain');

function createTempBrain(prefix = 'memda-mcp-test-') {
  let dir = null;
  return {
    setup() {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
      brain.initDb(path.join(dir, 'test.db'));
      brain.setOwner('name', 'Test User');
    },
    teardown() {
      try { brain.closeDb(); } catch { /* expected: the suite may already have closed it */ }
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
      dir = null;
    },
    dir: () => dir,
  };
}

function callMcp(body, extraHeaders = {}) {
  const { handleMcp } = require('../../mcp-server');
  return new Promise((resolve) => {
    const req = {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...extraHeaders },
    };
    let status, headers = {}, chunks = [];
    const res = {
      writeHead(s, h) { status = s; headers = h || {}; },
      setHeader(k, v) { headers[k] = v; },
      end(data) {
        if (data) chunks.push(data);
        const raw = chunks.join('');
        resolve({ status, headers, body: raw ? JSON.parse(raw) : null });
      },
    };
    req.on = (event, cb) => {
      if (event === 'data') cb(Buffer.from(JSON.stringify(body)));
      if (event === 'end') cb();
    };
    req.destroy = () => {};
    handleMcp(req, res);
  });
}

module.exports = { createTempBrain, callMcp };
