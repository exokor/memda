'use strict';
const S = require('../state');



{ const __split_t = require('node:test'); S.describe = __split_t.describe; S.it = __split_t.it; }


{ const __split_t = require('../../../lib/session-standup'); S.classifySessionStandup = __split_t.classifySessionStandup; S.buildSessionStandupSnapshot = __split_t.buildSessionStandupSnapshot; }
{ const __split_t = require('../../../lib/session-wait-projection'); S.waitKindFromReason = __split_t.waitKindFromReason; S.waitProjection = __split_t.waitProjection; S.standupActionForWait = __split_t.standupActionForWait; }
{ const __split_t = require('../../../lib/approval-attention-state'); S.KINDS = __split_t.KINDS; S.approvalRespondCapabilities = __split_t.approvalRespondCapabilities; }

S.NOW = Date.parse('2026-04-30T12:00:00.000Z');