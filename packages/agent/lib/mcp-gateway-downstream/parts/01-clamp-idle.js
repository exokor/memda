'use strict';
const S = require('../state');
const fs = require('node:fs');
const path = require('node:path');
const DEFAULT_IDLE_MS = 600000;
const MIN_IDLE_MS = 60000;



function clampIdleMs(value, minIdleMs, defaultMs) {
  const n = Number(value);
  const floor = Number.isFinite(minIdleMs) ? minIdleMs : MIN_IDLE_MS;
  const fallback = Number.isFinite(defaultMs) ? defaultMs : DEFAULT_IDLE_MS;
  if (!Number.isFinite(n) || n <= 0) return Math.max(floor, fallback);
  return Math.max(floor, n);
}

function keyFor(serverName, sessionId, klass) {
  return klass === 'per-session' ? `${serverName} ${sessionId}` : serverName;
}

function loadInventoryCache(cachePath) {
  try {
    const raw = fs.readFileSync(cachePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      console.error(`[mcp-gateway] Failed to read inventory cache at ${cachePath}: ${error.message}`);
    }
    return {};
  }
}

function saveInventoryCache(cachePath, cache) {
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, JSON.stringify(cache, null, 2));
  } catch (error) {
    console.error(`[mcp-gateway] Failed to persist inventory cache at ${cachePath}: ${error.message}`);
  }
}

function withTimeout(promise, ms, message) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(Object.assign(new Error(message), { code: 'MCP_GATEWAY_CONNECT_TIMEOUT' }));
    }, ms);
    timer.unref?.();
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

// Approximate size of a tool call's result, WITHOUT retaining or
// logging the result content itself — only its serialized byte length. Never
// throws (a circular/unserializable result just reports 0 bytes rather than
// crashing the call it's instrumenting).
function approxResultBytes(result) {
  try {
    const json = JSON.stringify(result);
    return json ? Buffer.byteLength(json, 'utf8') : 0;
  } catch {
    return 0;
  }
}

// Single per-call log line, metadata only. HARD RULE: never log
// `arguments` or result content — this function is only ever handed
// {serverName, sessionId, toolName, ms, ok, bytes, error}, never the call's
// arguments or the raw result. On failure, only the error's class/message
// (truncated to 120 chars) is logged — never an echo of the arguments.
function logCallLine({ serverName, sessionId, toolName, ms, ok, bytes, error }) {
  const sessionPrefix = sessionId ? String(sessionId).slice(0, 8) : 'none';
  let line = `[mcp-gateway:call] server=${serverName} session=${sessionPrefix} tool=${toolName} `
    + `ms=${Math.max(0, Math.round(ms))} ok=${ok} bytes=${bytes}`;
  if (!ok) {
    const errClass = (error && error.constructor && error.constructor.name) || 'Error';
    const errMsg = String((error && error.message) || error || 'unknown error').slice(0, 120);
    line += ` err=${errClass}:${errMsg}`;
  }
  console.log(line);
}
exports.clampIdleMs = clampIdleMs;
exports.keyFor = keyFor;
exports.loadInventoryCache = loadInventoryCache;
exports.saveInventoryCache = saveInventoryCache;
exports.withTimeout = withTimeout;
exports.approxResultBytes = approxResultBytes;
exports.logCallLine = logCallLine;
