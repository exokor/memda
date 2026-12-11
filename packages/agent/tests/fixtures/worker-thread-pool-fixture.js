'use strict';

const { parentPort, workerData } = require('node:worker_threads');

let completed = 0;

function status() {
  return {
    ready: true,
    completed,
    pending: 0,
    active: null,
    slot: workerData?.slot || 0,
  };
}

parentPort.postMessage({ type: 'ready', status: status() });

parentPort.on('message', async (msg) => {
  if (msg?.type === 'close') {
    parentPort.postMessage({ type: 'closed' });
    parentPort.close();
    return;
  }
  if (msg?.type !== 'request') return;

  completed += 1;
  parentPort.postMessage({ type: 'status', status: status() });

  if (msg.op === 'fail') {
    parentPort.postMessage({
      type: 'response',
      requestId: msg.requestId,
      error: { message: 'fixture failure', code: 'FIXTURE_FAILURE' },
    });
    return;
  }
  if (msg.op === 'exit-clean') {
    process.exit(0);
    return;
  }
  if (msg.op === 'parent-request') {
    const parentRequestId = `fixture-${msg.requestId}`;
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        parentPort.off('message', onParentMessage);
        reject(new Error('parent request timed out'));
      }, 1000);
      timer.unref?.();
      function onParentMessage(parentMsg) {
        if (parentMsg?.type !== 'brainOwnerResponse' || parentMsg.requestId !== parentRequestId) return;
        parentPort.off('message', onParentMessage);
        clearTimeout(timer);
        if (parentMsg.error) {
          const err = new Error(parentMsg.error.message || 'parent request failed');
          if (parentMsg.error.code) err.code = parentMsg.error.code;
          reject(err);
        } else {
          resolve(parentMsg.result);
        }
      }
      parentPort.on('message', onParentMessage);
      parentPort.postMessage({
        type: 'brainOwnerRequest',
        requestId: parentRequestId,
        op: msg.payload?.op || 'fixture.parent',
        payload: msg.payload?.payload || {},
        options: msg.payload?.options || {},
      });
    });
    parentPort.postMessage({
      type: 'response',
      requestId: msg.requestId,
      result: { op: msg.op, slot: workerData?.slot || 0, parentResult: result },
    });
    return;
  }

  const delayMs = Number(msg.payload?.delayMs) || 0;
  if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
  parentPort.postMessage({
    type: 'response',
    requestId: msg.requestId,
    result: {
      op: msg.op,
      payload: msg.payload || {},
      slot: workerData?.slot || 0,
      env: {
        ctmProcessRole: process.env.CTM_PROCESS_ROLE || '',
        memdaProcessRole: process.env.MEMDA_PROCESS_ROLE || '',
      },
    },
  });
});
