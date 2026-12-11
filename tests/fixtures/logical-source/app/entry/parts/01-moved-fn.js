'use strict';
const S = require('../state');
const partLabel = 'SPLIT_SENTINEL_ONLY_IN_STRING';


function movedFn(value) {
  const approval = require('../../lib/api/approval-delivery-action');
  approval.scale(S.scaleBase, partLabel);
  return value * 2;
}
exports.movedFn = movedFn;
