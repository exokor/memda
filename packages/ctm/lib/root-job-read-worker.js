'use strict';

const queries = require('./root-job-queries');

function dispatchRootJobRead(op, db, payload, transferJson, transferBuffer) {
  switch (op) {
    case 'getAcceptedRootJobMetadata':
      return transferJson(queries.getAcceptedRootJobMetadata(db, payload.selector), true, { losslessStrings: true });
    case 'getLatestRootJobDeliveryReceipt':
      return transferJson(queries.getLatestRootJobDeliveryReceipt(db, payload.selector), true, { losslessStrings: true });
    case 'getAcceptedRootJobText': {
      const rawSelector = payload.selector;
      const selector = rawSelector && !Array.isArray(rawSelector)
        && (Object.getPrototypeOf(rawSelector) === Object.prototype || Object.getPrototypeOf(rawSelector) === null)
        ? { ...rawSelector, expectedTextBytes: payload.expectedTextBytes } : rawSelector;
      const accepted = queries.getAcceptedRootJobText(db, selector);
      return accepted
        ? transferBuffer(accepted.buffer, accepted.metadata)
        : transferJson({ ok: false, code: 'root_job_unavailable' }, true, { losslessStrings: true });
    }
    default: {
      const error = new Error('unsupported Root job read operation');
      error.code = 'CTM_ROOT_JOB_READ_OP_UNSUPPORTED';
      throw error;
    }
  }
}

module.exports = { dispatchRootJobRead };
