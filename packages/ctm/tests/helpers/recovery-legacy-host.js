'use strict';
// Model a live pre-capability worker while exercising its real fd handoff.
const protocol = require('../../lib/host-control-protocol');
const encode = protocol.encodeFrame;
protocol.encodeFrame = (frame) => {
  if (frame.type === 'state') { frame = { ...frame }; delete frame.recoveryShutdownVersion; }
  return encode(frame);
};
require('../../workers/session-host-pool-process');
