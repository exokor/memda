'use strict';
const S = require('../state');
const SEC_MS = 1000;



function turnThenStopWithShell() {
  const l = S.mk();
  S.rec(l, S.EVIDENCE.AGENT_TURN_START, SEC_MS);
  S.stop(l, 5 * SEC_MS, [S.shell('b1')]);
  return l;
}
exports.turnThenStopWithShell = turnThenStopWithShell;
