'use strict';

// A rejected Slack credential is REPORTED, never deleted. The MCP client used
// to `clearToken()` (unlink the stored token file) on a 401 whose auto-refresh also
// failed — but refresh returns null on transient network errors too, so a momentary
// blip forced a full re-auth. RFC 6749 section 6 only requires discarding a token when it is
// replaced; a successful reconnect overwrites the file anyway (saveToken).
//
// A 401 + failed refresh rejects with `code === 'SLACK_AUTH_REJECTED'` and the
// token file survives. Neither module still mentions `clearToken` /
// `unlinkSync(TOKEN_FILE`.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_DIR = path.resolve(__dirname, '..');
// The bridge's own file, RESOLVED rather than joined: `../tools/slack-mcp.js` is the same walk from
// this directory in both layouts, where a join segment would name the export's bin directory.
const SLACK_MCP_PATH = require.resolve('../tools/slack-mcp.js');
const EXECUTE_CHAT_TOOL_PATH = path.join(REPO_DIR, 'chat', 'phases', 'execute-chat-tool.js');

test('a rejected Slack credential rejects with SLACK_AUTH_REJECTED and the token file survives', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-slack-auth-'));
  const tokenFile = path.join(tmpHome, '.claude', 'memda-slack-token.json');
  fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
  fs.writeFileSync(tokenFile, JSON.stringify({ access_token: 'test-not-real' }), { mode: 0o600 });

  const realHome = process.env.HOME;
  const realFetch = global.fetch;
  // TOKEN_FILE is computed from HOME at require time, so point HOME at the temp dir
  // BEFORE a fresh require (dropping the cache so a prior require cannot pin the real
  // HOME's path).
  process.env.HOME = tmpHome;
  delete require.cache[require.resolve('../tools/slack-mcp.js')];
  try {
    const slackMcp = require('../tools/slack-mcp.js');
    // Stub fetch: the MCP endpoint answers 401; the OAuth refresh endpoint throws (a
    // transient network failure), so refreshToken() resolves null exactly as it does
    // on a real blip.
    global.fetch = async (url) => {
      if (String(url).includes('mcp.slack.com')) {
        return { status: 401, ok: false, headers: new Map(), json: async () => ({}), text: async () => '' };
      }
      throw new Error('simulated network failure during refresh');
    };

    let thrown = null;
    try { await slackMcp.callSlackMcp('slack_search_public_and_private', { query: 'x' }); } catch (err) { thrown = err; }
    assert.ok(thrown, 'a rejected credential rejects');
    assert.equal(thrown.code, 'SLACK_AUTH_REJECTED');
    assert.match(thrown.message, /Reconnect Slack from Settings/);
    assert.equal(fs.existsSync(tokenFile), true, 'the rejected token is never deleted');
  } finally {
    global.fetch = realFetch;
    if (realHome === undefined) delete process.env.HOME; else process.env.HOME = realHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('neither module deletes the token: no clearToken / unlinkSync(TOKEN_FILE', () => {
  const slackMcpSrc = fs.readFileSync(SLACK_MCP_PATH, 'utf8');
  const executeSrc = fs.readFileSync(EXECUTE_CHAT_TOOL_PATH, 'utf8');
  assert.equal(/clearToken/.test(slackMcpSrc), false, 'tools/slack-mcp.js must not mention clearToken');
  assert.equal(/clearToken/.test(executeSrc), false, 'chat/phases/execute-chat-tool.js must not mention clearToken');
  assert.equal(/unlinkSync\(\s*TOKEN_FILE/.test(slackMcpSrc), false, 'tools/slack-mcp.js must not unlink TOKEN_FILE');
  assert.equal(/unlinkSync\(\s*TOKEN_FILE/.test(executeSrc), false, 'chat/phases/execute-chat-tool.js must not unlink TOKEN_FILE');
});
