'use strict';

// Back-compat wrapper: coding and chat now share the same provider-boundary
// turn context builder, including tool-trail pairing, current-turn pinning,
// branch projection, and interrupted-tool repair.

const {
  buildInitialCodingMessages,
  pairToolTrail,
} = require('../conversation/turn-context');

module.exports = { buildInitialCodingMessages, pairToolTrail };
