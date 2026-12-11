'use strict';
const S = require('../state');



{ const __split_t = require('node:test'); S.describe = __split_t.describe; S.it = __split_t.it; S.beforeEach = __split_t.beforeEach; S.afterEach = __split_t.afterEach; }





S.proxy = require('../../../oauth-proxy');
S.supervisor = require('../../../lib/oauth-proxy-supervisor');
{ const __split_t = require('../../../lib/model-proxy/request-budget'); S.createRequestBudget = __split_t.createRequestBudget; S.BASELINE_POLICY = __split_t.BASELINE_POLICY; S.terminalBudgetFailure = __split_t.terminalBudgetFailure; S.LEASE_CEILING = __split_t.LEASE_CEILING; S.LEGACY_LEASE_CEILING = __split_t.LEGACY_LEASE_CEILING; S.TASK_LEASE_CEILING_MAX = __split_t.TASK_LEASE_CEILING_MAX; S.normalizeCarry = __split_t.normalizeCarry; S.carryFromLimits = __split_t.carryFromLimits; S.STOP_KINDS = __split_t.STOP_KINDS; }
{ const __split_t = require('../../../lib/model-proxy/budget-response'); S.budgetRefusalResponse = __split_t.budgetRefusalResponse; }
{ const __split_t = require('../../../lib/model-proxy/request-budget-store'); S.createRequestBudgetStore = __split_t.createRequestBudgetStore; S.buildTerminalRecord = __split_t.buildTerminalRecord; S.readStopRecord = __split_t.readStopRecord; S.readTaskLedger = __split_t.readTaskLedger; }
S.workerTokens = require('../../../lib/model-proxy/tokens');
S.modelRoutes = require('../../../lib/model-proxy/routes');
S.proxySupervisor = require('../../../lib/oauth-proxy-supervisor');
{ const __split_t = require('../../../../../tools/test-http'); S.testFetch = __split_t.testFetch; }
{ const __split_t = require('../../helpers/oauth-proxy-worker-budget-cases'); S.registerWorkerBudgetAwakeClockCases = __split_t.registerWorkerBudgetAwakeClockCases; S.registerWorkerBudgetTaskLedgerCases = __split_t.registerWorkerBudgetTaskLedgerCases; }