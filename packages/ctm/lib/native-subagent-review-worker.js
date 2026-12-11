'use strict';

const { readNativeSubagentReviewPage } = require('./native-subagent-review-page');
const { getReadPoolOp } = require('./read-pool-op-registry');

async function readNativeSubagentReviewInWorker(
  payload,
  { task, assertTaskLive, readonlyRoutedDb, measureOutputBytes },
) {
  assertTaskLive(task);
  // The Codex ownership walk AND a routed worker's ownership proof both run on the SAME read-only
  // routed handle, in this worker, before any source is opened.
  const needsRoutedDb = payload.target?.provider === 'codex' || payload.target?.mode === 'worker';
  const result = await readNativeSubagentReviewPage(payload.target, {
    cursor: payload.cursor,
    cursorSecret: payload.cursorSecret,
    db: needsRoutedDb ? readonlyRoutedDb(payload.dbPath) : undefined,
    shouldCancel: () => { assertTaskLive(task); return false; },
    deadline: task?.deadline,
    measureOutputBytes,
    maxOutputBytes: getReadPoolOp('readNativeSubagentReview').maxOutputBytes,
  });
  assertTaskLive(task);
  return result;
}

module.exports = { readNativeSubagentReviewInWorker };
