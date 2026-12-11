'use strict';

const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-raw-delete-integration-'));

// MEMDA_DATA_DIR is read at module load (packages/agent/brain.js captures DATA_DIR then), and
// MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM gates the foreign-owner guard at load too, so both must be
// set BEFORE the brain require. Keeping the mutation in the before() hook (never at module top
// level) stops it leaking into other files in a shared `node --test` process; after() restores it.
let brain;
let handleMemdaChatApi;
let __env;

before(() => {
  __env = {
    MEMDA_DATA_DIR: process.env.MEMDA_DATA_DIR,
    MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM: process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM,
  };
  process.env.MEMDA_DATA_DIR = dataDir;
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  brain = require('@memda/agent/brain');
  ({ handleMemdaChatApi } = require('@memda/agent/http/chat-api'));
  brain.initDb(path.join(dataDir, 'brain.db'));
});

after(() => {
  try { brain.closeDb(); } catch {}
  for (const [key, value] of Object.entries(__env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function callMemda(requestPath, options = {}) {
  return new Promise((resolve) => {
    const body = options.body;
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
    req.method = options.method || 'GET';
    req.headers = { 'content-type': 'application/json' };
    const res = {
      statusCode: 200,
      writeHead(code) { this.statusCode = code; },
      end(chunk) {
        resolve({
          status: this.statusCode,
          json: chunk ? JSON.parse(String(chunk)) : null,
        });
      },
    };
    handleMemdaChatApi(req, res, new URL(`http://localhost${requestPath}`), {
      brain,
      ensureBrainInit: () => true,
    });
  });
}

test('the legacy soft-delete endpoint is gone and cannot materialize or tombstone history', async () => {
  const sessionId = 'memda-legacy-live';
  const result = await callMemda(`/api/memda/conversations/${sessionId}/items/delete`, {
    method: 'POST',
    body: { item_type: 'turn', source_message_id: 'u-clicked' },
  });

  assert.equal(result.status, 410);
  assert.equal(result.json.error, 'prompt_delete_contract_replaced');
  assert.equal(brain.getConversationProjection(sessionId, { include_deleted: true }), null);
  assert.deepEqual(brain.listConversationTombstonedSourceMessageIds(sessionId), []);
});
