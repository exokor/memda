'use strict';
const S = require('../state');
const pmovedFn = require('../parts/01-moved-fn');
const INIT_MARKER = 'init-01';



S.cfg = { marker: INIT_MARKER, scaled: pmovedFn.movedFn(2) };
S.retryCount = 0;
// A state name assigned mid-statement.
if (INIT_MARKER) S.retryCount = 1;
// SPLIT_SENTINEL_ONLY_IN_COMMENT

S.exported = { movedFn: pmovedFn.movedFn, cfg: S.cfg.marker, scaleBase: S.scaleBase };
S.retryCount = 2;
{ const __split_t = require('../../lib/api/approval-delivery-action'); S.parseApproval = __split_t.parseApproval; S.scaleApproval = __split_t.scale; }
S.__module.exports = { INIT_MARKER, cfg: S.cfg, __dirname: S.__dirname };
S.scaleBase =
  Number(process.env.SCALE || 2);