'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { Worker } = require('node:worker_threads');
const path = require('node:path');
const { hangGuardMsFor } = require('../../../tools/wait-for');

const WORKER_PATH = path.join(__dirname, '..', 'workers', 'headless-term-worker.js');
// A worker-message wait carries only the tier hang guard, never a verdict deadline.
const WORKER_MESSAGE_HANG_GUARD_MS = hangGuardMsFor(__filename);
let requestSerial = 0;

function createWorker(t) {
  const worker = new Worker(WORKER_PATH);
  t.after(async () => { await worker.terminate(); });
  return worker;
}

function waitForMessage(worker, predicate) {
  const timeoutMs = WORKER_MESSAGE_HANG_GUARD_MS;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      worker.removeListener('message', onMessage);
      reject(new Error(`timed out after ${timeoutMs}ms waiting for worker message`));
    }, timeoutMs);
    const onMessage = (message) => {
      if (!predicate(message)) return;
      clearTimeout(timer);
      worker.removeListener('message', onMessage);
      resolve(message);
    };
    worker.on('message', onMessage);
  });
}

function feedAndWait(worker, sessionId, data) {
  const requestId = `approval-trailing-${++requestSerial}`;
  const result = waitForMessage(
    worker,
    (message) => message.type === 'feed-result'
      && message.sessionId === sessionId
      && message.requestId === requestId,
  );
  worker.postMessage({ type: 'feed', sessionId, requestId, data });
  return result;
}

function recheckAndWait(worker, sessionId) {
  const requestId = `approval-trailing-recheck-${++requestSerial}`;
  const result = waitForMessage(
    worker,
    (message) => message.type === 'feed-result'
      && message.sessionId === sessionId
      && message.requestId === requestId,
  );
  worker.postMessage({ type: 'recheck', sessionId, requestId });
  return result;
}

function codexApproval(command) {
  return [
    '\x1b[?1049h\x1b[2J\x1b[H',
    'Would you like to run the following command?\r\n',
    '\r\n',
    `Reason: verify ${command}\r\n`,
    '\r\n',
    `  $ ${command}\r\n`,
    '\r\n',
    '\x1b[36m❯\x1b[0m \x1b[32m1. Yes, proceed (y)\x1b[0m\r\n',
    '  2. No (n)\r\n',
    '\r\n',
    'Press enter to confirm or esc to cancel\r\n',
  ].join('');
}

async function placeSecondPromptInsideVerifyWindow(worker, sessionId, windowMs) {
  await feedAndWait(worker, sessionId, codexApproval('sed -n 1,20p first.md'));
  worker.postMessage({ type: 'verify-start', sessionId, windowMs });
  const gateMiss = waitForMessage(
    worker,
    (message) => message.type === 'gate-miss'
      && message.sessionId === sessionId
      && message.reason === 'verify-window',
  );
  worker.postMessage({
    type: 'feed',
    sessionId,
    data: codexApproval('sed -n 1,20p second.md'),
  });
  await gateMiss;
}

test('successful verify-end performs a trailing approval scan without more PTY bytes', async (t) => {
  const worker = createWorker(t);
  const sessionId = 'approval-trailing-verify-end';
  // One-sided race: the window outlasts the hang guard, so its expiry can never be the
  // competing source of the alert -- only verify-end can produce it.
  await placeSecondPromptInsideVerifyWindow(worker, sessionId, 2 * WORKER_MESSAGE_HANG_GUARD_MS);

  const alert = waitForMessage(
    worker,
    (message) => message.type === 'approval-alert'
      && message.sessionId === sessionId
      && message.text?.includes('second.md'),
  );
  worker.postMessage({ type: 'verify-end', sessionId, failed: false });

  const result = await alert;
  assert.strictEqual(result.source, 'verify-trailing-edge');
});

test('verification-window expiry is a bounded fallback when verify-end is lost', async (t) => {
  const worker = createWorker(t);
  const sessionId = 'approval-trailing-expiry';
  await placeSecondPromptInsideVerifyWindow(worker, sessionId, 250);

  const result = await waitForMessage(
    worker,
    (message) => message.type === 'approval-alert'
      && message.sessionId === sessionId
      && message.text?.includes('second.md'),
  );
  assert.strictEqual(result.source, 'verify-trailing-edge');
});

test('failed verification cancels the trailing scan and preserves cooldown', async (t) => {
  const worker = createWorker(t);
  const sessionId = 'approval-trailing-failed';
  await placeSecondPromptInsideVerifyWindow(worker, sessionId, 1_000);

  const alerts = [];
  const onMessage = (message) => {
    if (message.type === 'approval-alert' && message.sessionId === sessionId) alerts.push(message);
  };
  worker.on('message', onMessage);
  t.after(() => worker.removeListener('message', onMessage));
  worker.postMessage({ type: 'verify-end', sessionId, failed: true });
  await recheckAndWait(worker, sessionId);

  assert.deepStrictEqual(alerts, []);
});
