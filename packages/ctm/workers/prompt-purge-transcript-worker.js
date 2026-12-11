'use strict';

const { parentPort } = require('node:worker_threads');
const {
  rewriteJsonlOmitting,
  verifyJsonlIdsAbsent,
} = require('../lib/jsonl-structured-omission');

function serializeError(error) {
  return { message: error?.message || String(error), code: error?.code || '', details: error?.details };
}

parentPort.on('message', async (message) => {
  const requestId = message?.requestId;
  try {
    const items = Array.isArray(message?.items) ? message.items : [];
    const results = [];
    for (const item of items) {
      const filePath = String(item?.filePath || '');
      const sourceMessageIds = Array.isArray(item?.sourceMessageIds) ? item.sourceMessageIds.map(String) : [];
      if (!filePath || !sourceMessageIds.length) throw Object.assign(new Error('Transcript file and exact source IDs are required'), { code: 'transcript_purge_input_invalid' });
      if (message.op === 'purge') {
        results.push(await rewriteJsonlOmitting(filePath, sourceMessageIds, { allowAlreadyAbsent: true }));
      } else if (message.op === 'verify') {
        results.push(await verifyJsonlIdsAbsent(filePath, sourceMessageIds));
      } else {
        throw Object.assign(new Error('Unsupported transcript purge operation'), { code: 'transcript_purge_op_invalid' });
      }
    }
    parentPort.postMessage({ requestId, ok: true, results });
  } catch (error) {
    parentPort.postMessage({ requestId, ok: false, error: serializeError(error) });
  }
});
