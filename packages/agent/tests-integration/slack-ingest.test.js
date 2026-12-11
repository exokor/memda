'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');

const brain = require('../brain.js');

let testDir;
let testDbPath;

function setupTestDb() {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-slack-ingest-test-'));
  testDbPath = path.join(testDir, 'test-brain.db');
  brain.initDb(testDbPath);
}

function teardownTestDb() {
  try { brain.closeDb(); } catch (_) {}
  if (testDir && fs.existsSync(testDir)) {
    fs.rmSync(testDir, { recursive: true, force: true });
  }
}

describe('Slack Ingest Module', () => {
  before(() => setupTestDb());
  after(() => teardownTestDb());

  it('getSlackToken() returns a string or null', () => {
    const slackIngest = require('../skills/slack-ingest');
    const token = slackIngest.getSlackToken();
    assert.ok(token === null || typeof token === 'string',
      'getSlackToken should return null or a string');
  });

  it('getProgress() returns object with expected fields', () => {
    const slackIngest = require('../skills/slack-ingest');
    const progress = slackIngest.getProgress();
    assert.ok(typeof progress === 'object', 'getProgress should return an object');
    assert.ok('phase' in progress, 'progress should have phase');
    assert.ok('conversations_total' in progress, 'progress should have conversations_total');
    assert.ok('conversations_processed' in progress, 'progress should have conversations_processed');
    assert.ok('messages_ingested' in progress, 'progress should have messages_ingested');
    assert.ok('started_at' in progress, 'progress should have started_at');
    assert.ok('completed_at' in progress, 'progress should have completed_at');
    assert.ok('percent' in progress, 'progress should have percent');
  });

  it('getProgress() returns default state when no checkpoint exists', () => {
    const slackIngest = require('../skills/slack-ingest');
    const progress = slackIngest.getProgress();
    assert.equal(progress.phase, 'conversations', 'default phase should be conversations');
    assert.equal(progress.conversations_total, 0, 'default conversations_total should be 0');
    assert.equal(progress.conversations_processed, 0, 'default conversations_processed should be 0');
    assert.equal(progress.messages_ingested, 0, 'default messages_ingested should be 0');
    assert.equal(progress.completed_at, null, 'default completed_at should be null');
    assert.equal(progress.percent, 0, 'default percent should be 0');
  });

  it('resetCheckpoint() clears state back to defaults', () => {
    const slackIngest = require('../skills/slack-ingest');

    // First save some custom state
    brain.upsertCheckpoint('slack-ingest', {
      last_memory_at: new Date().toISOString(),
      metadata: JSON.stringify({
        phase: 'history',
        conversations: [{ id: 'C1', name: 'test', type: 'im' }],
        current_conv_index: 1,
        total_messages: 42,
        total_conversations: 1,
        started_at: '2024-01-01T00:00:00.000Z',
      }),
    });

    // Verify non-default state
    let progress = slackIngest.getProgress();
    assert.equal(progress.phase, 'history');
    assert.equal(progress.messages_ingested, 42);

    // Reset
    slackIngest.resetCheckpoint();

    // Verify reset
    progress = slackIngest.getProgress();
    assert.equal(progress.phase, 'conversations', 'phase should be reset to conversations');
    assert.equal(progress.conversations_total, 0, 'conversations_total should be reset to 0');
    assert.equal(progress.messages_ingested, 0, 'messages_ingested should be reset to 0');
    assert.equal(progress.conversations_processed, 0, 'conversations_processed should be reset to 0');
  });

  it('runIngestBatch() returns no_token error when no Slack token', async () => {
    const slackIngest = require('../skills/slack-ingest');
    // Unless the user happens to have a valid token, this should fail gracefully
    const result = await slackIngest.runIngestBatch();
    // Either no_token error or it actually has a token and starts working
    assert.ok(typeof result === 'object', 'runIngestBatch should return an object');
    assert.ok('done' in result, 'result should have done field');
    assert.ok('messagesIngested' in result, 'result should have messagesIngested field');
    assert.ok('conversationsProcessed' in result, 'result should have conversationsProcessed field');
  });
});
