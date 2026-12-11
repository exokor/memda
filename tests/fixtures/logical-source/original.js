'use strict';
const INIT_MARKER = 'init-01';
const cfg = { marker: INIT_MARKER, scaled: movedFn(2) };
let retryCount = 0;
// A state name assigned mid-statement.
if (INIT_MARKER) retryCount = 1;
// SPLIT_SENTINEL_ONLY_IN_COMMENT
const partLabel = 'SPLIT_SENTINEL_ONLY_IN_STRING';
function movedFn(value) {
  const approval = require('./lib/api/approval-delivery-action');
  approval.scale(scaleBase, partLabel);
  return value * 2;
}
const exported = { movedFn, cfg: cfg.marker, scaleBase };
retryCount = 2;
const { parseApproval, scale: scaleApproval } = require('./lib/api/approval-delivery-action');
module.exports = { INIT_MARKER, cfg, __dirname };
const scaleBase =
  Number(process.env.SCALE || 2);
