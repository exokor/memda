'use strict';

const { EventEmitter } = require('node:events');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const dbModule = require('../db');
const { handleFeedbackApi } = require('../lib/feedback-api');
const tempDb = require('../tests/helpers/temp-db');

function initTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-feedback-api-'));
  const db = tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: dbModule });
  return { db, dir };
}

function closeTempDb(dir) {
  try { dbModule.closeDb(); } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

function callFeedbackApi(db, method, route, body, options = {}) {
  return new Promise((resolve) => {
    const req = new EventEmitter();
    req.method = method;
    req.headers = { 'content-type': 'application/json' };
    req.destroy = () => {};
    let handled = false;
    const res = {
      status: 0,
      headers: {},
      writeHead(status, headers) {
        this.status = status;
        this.headers = headers || {};
      },
      end(data) {
        const response = {
          status: this.status,
          headers: this.headers,
          body: data ? JSON.parse(data) : null,
        };
        process.nextTick(async () => resolve({ handled: await handled, ...response }));
      },
    };
    handled = handleFeedbackApi(req, res, new URL(route, 'http://localhost'), { db, ...options });
    process.nextTick(() => {
      if (body !== undefined) req.emit('data', Buffer.from(JSON.stringify(body)));
      req.emit('end');
    });
  });
}

async function createDraft(db, input = {}) {
  const res = await callFeedbackApi(db, 'POST', '/api/feedback/drafts', {
    type: 'bug',
    title: 'Feedback submit destination',
    description_text: 'When I save feedback, I expect the selected destination to be respected.',
    consent_level: 'maintainer_report',
    ...input,
  });
  assert.equal(res.handled, true);
  assert.equal(res.status, 201);
  assert.ok(res.body.feedback.id);
  return res.body.feedback;
}

test('local-only feedback submit does not hand off to remote telemetry or Memda', async () => {
  const { db, dir } = initTempDb();
  try {
    const draft = await createDraft(db, { consent_level: 'local_only' });
    let calls = 0;
    let remoteCalls = 0;
    const memdaClient = {
      requestJson: async () => {
        calls += 1;
        return { status: 200, json: { ok: true, memory_id: 'mem_should_not_exist' } };
      },
    };
    const remoteFeedbackClient = {
      submitFeedback: async () => {
        remoteCalls += 1;
        return { ok: true, feedback_id: 'remote_should_not_exist' };
      },
    };

    const res = await callFeedbackApi(db, 'POST', `/api/feedback/${draft.id}/submit`, {
      title: 'Local only destination',
      description_text: 'When I choose CTM-only save, it should not be remembered in Memda.',
      consent_level: 'local_only',
    }, { memdaClient, remoteFeedbackClient });

    assert.equal(res.status, 200);
    assert.equal(calls, 0);
    assert.equal(remoteCalls, 0);
    assert.deepEqual(res.body.remote, { ok: false, skipped: true, reason: 'local_only' });
    assert.deepEqual(res.body.memda, { ok: false, skipped: true, reason: 'local_only' });
    assert.equal(res.body.feedback.consent_level, 'local_only');
    assert.equal(res.body.feedback.remote_status, '');
    assert.equal(res.body.feedback.memda_status, '');
  } finally {
    closeTempDb(dir);
  }
});

test('maintainer feedback submit sends a remote report without local Memda ingest', async () => {
  const { db, dir } = initTempDb();
  try {
    const draft = await createDraft(db, { consent_level: 'maintainer_report' });
    const remotePayloads = [];
    const memdaPayloads = [];
    const remoteFeedbackClient = {
      submitFeedback: async (payload) => {
        remotePayloads.push(payload);
        return { ok: true, feedback_id: 'fb_remote_1' };
      },
    };
    const memdaClient = {
      requestJson: async (route, options) => {
        memdaPayloads.push({ route, body: options.body });
        return { status: 200, json: { ok: true, memory_id: 'mem_feedback_1' } };
      },
    };

    const res = await callFeedbackApi(db, 'POST', `/api/feedback/${draft.id}/submit`, {
      consent_level: 'maintainer_report',
    }, { remoteFeedbackClient, memdaClient });

    assert.equal(res.status, 200);
    assert.equal(remotePayloads.length, 1);
    assert.equal(remotePayloads[0].consent_level, 'maintainer_report');
    assert.deepEqual(remotePayloads[0].context_previews, []);
    assert.equal(memdaPayloads.length, 0);
    assert.equal(res.body.remote.ok, true);
    assert.equal(res.body.feedback.remote_status, 'sent');
    assert.equal(res.body.feedback.remote_feedback_id, 'fb_remote_1');
    assert.equal(res.body.feedback.memda_status, '');
  } finally {
    closeTempDb(dir);
  }
});

test('maintainer feedback submit records remote upload failure after local save', async () => {
  const { db, dir } = initTempDb();
  try {
    const draft = await createDraft(db, { consent_level: 'maintainer_report' });
    const remotePayloads = [];
    const remoteFeedbackClient = {
      submitFeedback: async (payload) => {
        remotePayloads.push(payload);
        return { ok: false, status: 401, error: 'Unauthorized' };
      },
    };

    const res = await callFeedbackApi(db, 'POST', `/api/feedback/${draft.id}/submit`, {
      consent_level: 'maintainer_report',
    }, { remoteFeedbackClient });

    assert.equal(res.status, 200);
    assert.equal(remotePayloads.length, 1);
    assert.equal(res.body.remote.ok, false);
    assert.equal(res.body.remote.status, 401);
    assert.equal(res.body.remote.error, 'Unauthorized');
    assert.equal(res.body.feedback.status, 'submitted');
    assert.equal(res.body.feedback.remote_status, 'failed');
    assert.equal(res.body.feedback.remote_error, 'Unauthorized');
    assert.equal(res.body.feedback.memda_status, '');
  } finally {
    closeTempDb(dir);
  }
});

test('local Memda destination writes local memory and skips remote feedback', async () => {
  const { db, dir } = initTempDb();
  try {
    const draft = await createDraft(db, { consent_level: 'local_memda' });
    let remoteCalls = 0;
    const payloads = [];
    const remoteFeedbackClient = {
      submitFeedback: async () => {
        remoteCalls += 1;
        return { ok: true, feedback_id: 'remote_should_not_exist' };
      },
    };
    const memdaClient = {
      requestJson: async (route, options) => {
        payloads.push({ route, body: options.body });
        return { status: 200, json: { ok: true, memory_id: 'mem_feedback_1' } };
      },
    };

    const res = await callFeedbackApi(db, 'POST', `/api/feedback/${draft.id}/submit`, {
      consent_level: 'local_memda',
    }, { remoteFeedbackClient, memdaClient });

    assert.equal(res.status, 200);
    assert.equal(remoteCalls, 0);
    assert.equal(payloads.length, 1);
    assert.equal(payloads[0].route, '/api/memda/feedback/ingest');
    assert.equal(payloads[0].body.consent_level, 'local_memda');
    assert.deepEqual(res.body.remote, { ok: false, skipped: true, reason: 'local_memda' });
    assert.equal(res.body.feedback.memda_status, 'ingested');
    assert.equal(res.body.feedback.memda_memory_id, 'mem_feedback_1');
  } finally {
    closeTempDb(dir);
  }
});

// Remote feedback has no default endpoint, so the capabilities probe
// must report whether the client can actually send, and a not-configured client
// must be told so in the submit response instead of being handed a payload.
test('feedback capabilities report remote_feedback false when the client says it is not configured', async () => {
  const { db, dir } = initTempDb();
  try {
    const res = await callFeedbackApi(db, 'GET', '/api/feedback/capabilities', undefined, {
      remoteFeedbackClient: {
        isFeedbackConfigured: () => false,
        submitFeedback: async () => ({ ok: true }),
      },
    });

    assert.equal(res.status, 200);
    assert.equal(res.body.remote_feedback, false);
  } finally {
    closeTempDb(dir);
  }
});

test('feedback capabilities report remote_feedback true for a client without the probe', async () => {
  const { db, dir } = initTempDb();
  try {
    const res = await callFeedbackApi(db, 'GET', '/api/feedback/capabilities', undefined, {
      remoteFeedbackClient: { submitFeedback: async () => ({ ok: true }) },
    });

    assert.equal(res.status, 200);
    assert.equal(res.body.remote_feedback, true);
  } finally {
    closeTempDb(dir);
  }
});

test('maintainer submit with an unconfigured client reports not_configured and sends nothing', async () => {
  const { db, dir } = initTempDb();
  try {
    const draft = await createDraft(db, { consent_level: 'maintainer_report' });
    let remoteCalls = 0;
    const remoteFeedbackClient = {
      isFeedbackConfigured: () => false,
      submitFeedback: async () => {
        remoteCalls += 1;
        return { ok: true, feedback_id: 'remote_should_not_exist' };
      },
    };

    const res = await callFeedbackApi(db, 'POST', `/api/feedback/${draft.id}/submit`, {
      consent_level: 'maintainer_report',
    }, { remoteFeedbackClient });

    assert.equal(res.status, 200);
    assert.equal(remoteCalls, 0);
    assert.deepEqual(res.body.remote, { ok: false, skipped: true, reason: 'not_configured' });
  } finally {
    closeTempDb(dir);
  }
});
