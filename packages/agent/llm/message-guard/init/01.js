'use strict';
const S = require('../state');
const isNon = require('../parts/01-is-non');
const isTool = require('../parts/02-is-tool');



{ const __split_t = require('../../../conversation/turn-context'); S.repairToolPairing = __split_t.repairToolPairing; }
require('../../anthropic-history');
{ const __split_t = require('../../replay-codec'); S.prepareReplayArtifact = __split_t.prepareReplayArtifact; S.replayRequestInvariantError = __split_t.replayRequestInvariantError; }

S.WIRE_MESSAGE_FIELDS = Object.freeze(['role', 'content']);
S.WIRE_BLOCK_FIELDS = Object.freeze([
  'type',
  'text',
  'tool_use_id',
  'id',
  'name',
  'input',
  'content',
  'is_error',
  'source',
  'cache_control',
  'thinking',
  'signature',
  'data',
]);
S.KNOWN_MESSAGE_ROLES = new Set(['user', 'assistant']);
S.KNOWN_BLOCK_TYPES = new Set([
  'text',
  'tool_use',
  'tool_result',
  'image',
  'document',
  'audio',
  'thinking',
  'redacted_thinking',
  'reasoning',
]);

S.__module.exports = {
  assertProviderMessages: isNon.assertProviderMessages,
  assertToolPairing: isTool.assertToolPairing,
  assertWireMessages: isNon.assertWireMessages,
  guardProviderFactory: isTool.guardProviderFactory,
  toWireMessages: isNon.toWireMessages,
  withProviderMessageGuard: isTool.withProviderMessageGuard,
  _private: { messageHasPayload: isNon._messageHasPayload },
};