'use strict';

// The ONE reader of a lead harness's
// `explore` rule cell, plus the transport-facing plumbing both MCP transports need to gate the
// exploration hand-off block appended to the `initialize` instructions.
//
// The cell is the row `cell_key = 'explore|default|<agent>'` in helper_rule_cells. Its migration owns
// the table; this module NEVER creates it. A missing table, a missing row or any read
// error means "never switched off" -- the state is 'on' (fail-open, the same shape as an absent
// flag), so a brain built before the migration keeps serving today's guidance.
//
// States: 'on' (block appended), 'probe' (block appended; probe's meaning is the migration's) and 'off'
// (plain SERVER_INSTRUCTIONS). Only those three values are recognized; anything else reads 'on'.

const EXPLORE_STATES = Object.freeze(['on', 'off', 'probe']);
const DEFAULT_EXPLORE_STATE = 'on';
const GUIDANCE_PATH = '/api/memda/helper-rules/guidance';
// The stdio proxy blocks its `initialize` reply on this fetch, so the deadline is short and the
// failure mode is the fail-open default: a slow or dead daemon may not stall a client handshake.
const GUIDANCE_TIMEOUT_MS = 1500;

function readExploreCellState(db, agent = 'claude') {
  if (!db || typeof db.prepare !== 'function') return DEFAULT_EXPLORE_STATE;
  try {
    const row = db.prepare('SELECT state FROM helper_rule_cells WHERE cell_key = ?')
      .get(`explore|default|${agent}`);
    const state = row && typeof row.state === 'string' ? row.state.trim() : '';
    return EXPLORE_STATES.includes(state) ? state : DEFAULT_EXPLORE_STATE;
  } catch {
    // expected: helper_rule_cells is absent until the migration runs; a missing row means 'on'
    return DEFAULT_EXPLORE_STATE;
  }
}

function leadAgentFromClientInfo(clientInfo) {
  return /codex/i.test(clientInfo?.name) ? 'codex' : 'claude';
}

// The daemon transport's one call: mcp-server.js already holds the brain module, and its getDb()
// throws before initDb() -- which must not break the initialize reply, so the read is guarded here
// rather than at the call site (the call site stays a single line, see mcp-server.js).
function leadGuidanceForMessage(message, brainModule) {
  // Only `initialize` carries instructions; every other MCP message skips the read entirely
  // (an undefined leadGuidance leaves handleProtocolMessage on its no-option path).
  if (!message || message.method !== 'initialize') return undefined;
  let db = null;
  try {
    db = brainModule && typeof brainModule.getDb === 'function' ? brainModule.getDb() : brainModule;
  } catch {
    // expected: brain not initialized yet (initialize can arrive before/without a DB) -- 'on'
    db = null;
  }
  return { explore: readExploreCellState(db, leadAgentFromClientInfo(message?.params?.clientInfo)) };
}

function guidancePathFor(agent) {
  return `${GUIDANCE_PATH}?agent=${encodeURIComponent(agent)}`;
}

// The read-only GET the stdio transport performs against the daemon (the stdio process does not
// own the brain). Kept here so bin/memda-mcp-stdio.js -- a frozen-ceiling file -- gains no logic.
// `host`/`port` arrive from the caller: the transport owns endpoint resolution (no env read here).
function httpJsonGet({ host = '127.0.0.1', port, path: requestPath, timeoutMs = GUIDANCE_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const req = require('node:http').request({ host, port, path: requestPath, method: 'GET', timeout: timeoutMs }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => {
        if (res.statusCode !== 200) {
          reject(new Error(`helper-rules guidance returned HTTP ${res.statusCode}`));
          return;
        }
        try {
          resolve(JSON.parse(raw));
        } catch (err) {
          reject(err);
        }
      });
      res.on('error', reject);
    });
    req.on('timeout', () => { req.destroy(new Error(`helper-rules guidance timed out after ${timeoutMs}ms`)); });
    req.on('error', reject);
    req.end();
  });
}

// requestFn is the transport's own request machinery: it is handed the guidance path and returns
// the parsed JSON body (the stdio proxy passes its _executeDaemonRequest breaker wrapper around
// httpJsonGet). Every failure -- no requestFn, refused, non-2xx, malformed body, or the timeout --
// resolves to the fail-open default, so the transport always has an answer.
async function fetchExploreCellState({ requestFn, agent = 'claude', timeoutMs = GUIDANCE_TIMEOUT_MS } = {}) {
  let timer = null;
  try {
    if (typeof requestFn !== 'function') return DEFAULT_EXPLORE_STATE;
    const payload = await Promise.race([
      Promise.resolve(requestFn(guidancePathFor(agent))),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`helper-rules guidance fetch exceeded ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
    const state = payload && typeof payload.explore === 'string' ? payload.explore.trim() : '';
    return EXPLORE_STATES.includes(state) ? state : DEFAULT_EXPLORE_STATE;
  } catch {
    // expected: daemon unavailable/refusing/malformed -- 'on' keeps today's guidance served
    return DEFAULT_EXPLORE_STATE;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

module.exports = {
  DEFAULT_EXPLORE_STATE,
  EXPLORE_STATES,
  GUIDANCE_PATH,
  GUIDANCE_TIMEOUT_MS,
  fetchExploreCellState,
  guidancePathFor,
  httpJsonGet,
  leadAgentFromClientInfo,
  leadGuidanceForMessage,
  readExploreCellState,
};
