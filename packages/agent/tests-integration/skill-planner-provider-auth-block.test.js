'use strict';

const { after, before, beforeEach, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let tmpDir;
let brain;
const previousAllowEmbeddedBrain = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-skill-auth-block-'));
  brain = require('../brain');
  brain.initDb(path.join(tmpDir, 'brain.db'));
});

after(() => {
  try { brain.closeDb(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  if (previousAllowEmbeddedBrain === undefined) delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  else process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = previousAllowEmbeddedBrain;
});

beforeEach(() => {
  brain.setKv('service_alerts', JSON.stringify([]));
  brain.setKv('ai_provider_auth_block', '');
  brain.setKv('skill_dispatch_last_decision', JSON.stringify({}));
  brain.getDb().prepare('DELETE FROM skill_executions').run();
  brain.getDb().prepare('DELETE FROM skills').run();
  brain.getDb().prepare('DELETE FROM model_providers').run();
});

test('Portkey route forbidden errors do not set provider auth cooldowns', () => {
  delete require.cache[require.resolve('../skills/skill-planner')];
  const skillPlanner = require('../skills/skill-planner');

  const routeForbidden = new Error('403 Portkey Error: Forbidden!. Error Code: 033');
  routeForbidden.providerError = {
    type: 'route_forbidden',
    rawMessage: routeForbidden.message,
  };
  assert.equal(skillPlanner._test.isAuthError(routeForbidden), false);

  const aggregate = new Error(`All 1 model candidate(s) failed. Last error: ${routeForbidden.message}`);
  aggregate.cause = routeForbidden;
  assert.equal(skillPlanner._test.isAuthError(aggregate), false);

  const legacyAggregate = new Error('All 1 model candidate(s) failed. Last error: 403 Portkey Error: Forbidden!. Error Code: 033');
  assert.equal(skillPlanner._test.isAuthError(legacyAggregate), false);
});
