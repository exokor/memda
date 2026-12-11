'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const OWNER_ENV_KEY = 'SLACK_OWNER_USER_ID';

let tmpDir;
let originalHome;
let originalOwner;
let originalEnvPath;

function resetModules() {
  for (const mod of [
    '../tools/slack-mcp',
    '../tools/slack-owner',
    '../skills/skill-planner',
  ]) {
    try { delete require.cache[require.resolve(mod)]; } catch {}
  }
}

function writeSlackToken(userId = 'UOWNER123') {
  const tokenPath = path.join(tmpDir, '.claude', 'memda-slack-token.json');
  fs.mkdirSync(path.dirname(tokenPath), { recursive: true });
  fs.writeFileSync(tokenPath, JSON.stringify({
    access_token: 'fake-access-token',
    refresh_token: 'fake-refresh-token',
    team_name: 'Example Workspace',
    user_id: userId,
  }), { mode: 0o600 });
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-slack-owner-'));
  originalHome = process.env.HOME;
  originalOwner = process.env[OWNER_ENV_KEY];
  originalEnvPath = process.env.MEMDA_ENV_PATH;
  process.env.HOME = tmpDir;
  process.env.MEMDA_ENV_PATH = path.join(tmpDir, '.env');
  delete process.env[OWNER_ENV_KEY];
  resetModules();
});

afterEach(() => {
  try {
    const brain = require('../brain');
    brain.closeDb();
  } catch {}
  if (originalHome !== undefined) process.env.HOME = originalHome; else delete process.env.HOME;
  if (originalOwner !== undefined) process.env[OWNER_ENV_KEY] = originalOwner; else delete process.env[OWNER_ENV_KEY];
  if (originalEnvPath !== undefined) process.env.MEMDA_ENV_PATH = originalEnvPath; else delete process.env.MEMDA_ENV_PATH;
  resetModules();
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

describe('Slack owner identity repair', () => {
  it('derives SLACK_OWNER_USER_ID from the Slack OAuth token and persists it', () => {
    writeSlackToken('UOWNER999');
    const { repairSlackOwnerIdentity } = require('../tools/slack-owner');

    const result = repairSlackOwnerIdentity({ persist: true });

    assert.equal(result.ok, true);
    assert.equal(result.source, 'slack_oauth_token');
    assert.equal(process.env[OWNER_ENV_KEY], 'UOWNER999');
    assert.match(fs.readFileSync(process.env.MEMDA_ENV_PATH, 'utf8'), /^SLACK_OWNER_USER_ID=UOWNER999$/m);
  });

});
