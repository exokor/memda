'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { getHttpAuthRule } = require('../lib/auth-rules');

test('server owns the preflight and DELETE routes before the Memda proxy', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const bridge = fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'memda-bridge.js'), 'utf8');
  const preflight = bridge.indexOf('handleMemdaPromptPurgePreflightApi');
  const deletion = bridge.indexOf('handleMemdaPromptPurgeDeleteApi');
  const proxy = bridge.indexOf("prefix: '/api/memda/'", deletion);
  assert.ok(preflight > 0 && deletion > preflight && proxy > deletion);
  assert.match(source, /handlePromptPurgePreflight/);
  assert.match(source, /handlePromptPurgeReadiness/);
  assert.match(source, /handlePromptPurgeDelete/);
  assert.match(bridge, /items\\\/\(delete\|erase\|restore\)[\s\S]{0,500}handleObsoleteMemdaPromptDeleteApi/);
  assert.doesNotMatch(bridge.slice(deletion, proxy), /handleMemdaConversation(?:Delete|Erase)Api\(/);
});

test('prompt purge preflight and DELETE require admin scope and remote step-up', () => {
  for (const [method, route] of [
    ['POST', '/api/memda/conversations/s1/prompts/m1/purge-intents'],
    ['DELETE', '/api/memda/conversations/s1/prompts/m1'],
  ]) {
    const rule = getHttpAuthRule(method, route);
    assert.equal(rule.scope, 'admin');
    assert.equal(rule.mutation, true);
    assert.equal(rule.stepUp, 'remote');
  }
  const readiness = getHttpAuthRule('GET', '/api/memda/conversations/s1/prompts/m1/purge-readiness');
  assert.equal(readiness.scope, 'admin');
  assert.equal(readiness.mutation, false);
  assert.equal(readiness.stepUp, 'remote');
});

test('boot schedules persisted prompt purge recovery independently of request traffic', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  assert.match(source, /function _schedulePromptPurgeRecovery\(/);
  assert.match(source, /_getPromptPurgeRuntime\(\)\.resumePending\(\)/);
  assert.match(source, /function _runBootSequence\([\s\S]*?_schedulePromptPurgeRecovery\(\)/);
});

test('legacy migration is intercepted by CTM and requires explicit admin confirmation', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'memda-bridge.js'), 'utf8');
  const migration = source.indexOf("path: '/api/memda/prompt-purge/legacy-migration'");
  const proxy = source.indexOf("prefix: '/api/memda/'", migration);
  assert.ok(migration > 0 && proxy > migration);
  const status = getHttpAuthRule('GET', '/api/memda/prompt-purge/legacy-migration');
  const intent = getHttpAuthRule('POST', '/api/memda/prompt-purge/legacy-migration-intents');
  const execute = getHttpAuthRule('POST', '/api/memda/prompt-purge/legacy-migration');
  assert.equal(status.scope, 'admin');
  assert.equal(status.mutation, false);
  assert.equal(intent.stepUp, 'remote');
  assert.equal(execute.stepUp, 'remote');
});
