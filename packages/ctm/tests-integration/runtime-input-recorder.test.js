'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const db = require('../db');
const runtimeInputs = require('../lib/runtime-input-recorder');
const tempDb = require('../tests/helpers/temp-db');

function initTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-runtime-input-'));
  tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: db });
  return dir;
}

function closeTempDb(dir) {
  try { db.closeDb(); } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

test('runtime input recorder keeps prompt content out of durable events and records delivered status', () => {
  const dir = initTempDb();
  try {
    const accepted = runtimeInputs.recordRuntimeInputAccepted(db, {
      inputId: 'input-mobile-1',
      ctmSessionId: 'ctm-input',
      agentSessionId: 'agent-input',
      adapter: 'memda',
      mode: 'inline',
      source: 'mobile',
      text: 'hello from phone',
      attachments: [{ label: '[Image #1]', path: '/tmp/fake.png' }],
      messageId: 'msg-1',
      acceptedAtMs: 100,
    });
    const duplicate = runtimeInputs.recordRuntimeInputAccepted(db, {
      inputId: 'input-mobile-1',
      ctmSessionId: 'ctm-input',
      adapter: 'memda',
      mode: 'inline',
      source: 'mobile',
      text: 'hello from phone',
      messageId: 'msg-1',
      acceptedAtMs: 101,
    });

    assert.equal(accepted.inputId, 'input-mobile-1');
    assert.equal(accepted.event, null);
    assert.equal(duplicate.event, null);
    assert.equal(db.listRuntimeEvents('ctm-input').length, 0);
    const durableEnvelope = db.getRuntimeInputEnvelope('input-mobile-1');
    assert.equal(durableEnvelope.result, 'accepted');
    assert.equal(durableEnvelope.text, '');
    assert.deepEqual(durableEnvelope.attachments, []);

    const delivered = runtimeInputs.recordRuntimeInputResult(db, 'input-mobile-1', {
      result: 'delivered',
      resultReason: 'memda_turn_completed',
      deliveredAtMs: 200,
    });
    assert.equal(delivered.envelope.result, 'delivered');
    assert.equal(delivered.envelope.resultReason, '');
    assert.equal(db.listRuntimeEvents('ctm-input').map((event) => event.type).join(','), 'input_status');
  } finally {
    closeTempDb(dir);
  }
});

test('runtime input recorder uses stable ids for provider messages without explicit input id', () => {
  const a = runtimeInputs.stableInputId({
    ctmSessionId: 'ctm-stable-input',
    source: 'composer',
    clientMessageId: 'client-1',
    text: 'same prompt',
  });
  const b = runtimeInputs.stableInputId({
    ctmSessionId: 'ctm-stable-input',
    source: 'composer',
    clientMessageId: 'client-1',
    text: 'same prompt',
  });
  assert.equal(a, b);
  assert.match(a, /^input:composer:ctm-stable-input:/);
});
