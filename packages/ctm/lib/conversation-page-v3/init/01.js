'use strict';
const S = require('../state');
const functions1 = require('../parts/01-functions');
const CONTRACT_VERSION = 3;
const PROOF_VERSION = 1;



S.Cursor = require('../../conversation-page-cursor');
{ const __split_t = require('../../conversation-page-v3-projection'); S.PROJECTOR_VERSION = __split_t.PROJECTOR_VERSION; S._projectRows = __split_t._projectRows; S._turnWindow = __split_t._turnWindow; }
{ const __split_t = require('../../read-pool-history-context'); S.captureHistoryReaderContext = __split_t.captureHistoryReaderContext; }
{ const __split_t = require('../../history-view-proof-reader'); S.readHistoryViewProof = __split_t.readHistoryViewProof; }
{ const __split_t = require('../../error-sink'); S.createErrorSink = __split_t.createErrorSink; }




S.DEFAULT_MAX_BYTES = 2 * 1024 * 1024;



// This module had no sink of its own; the optional namespace getter is the
// one thing it absorbs, and it reports through the existing standard factory -- not a new
// diagnostic channel.
S.errorSink = S.createErrorSink({ name: 'conversation-page-v3' });

S.__module.exports = {
  CONTRACT_VERSION,
  PROOF_VERSION,
  PROJECTOR_VERSION: S.PROJECTOR_VERSION,
  buildConversationPageV3: functions1.buildConversationPageV3,
  readConversationV3Diagnostics: functions1.readConversationV3Diagnostics,
};