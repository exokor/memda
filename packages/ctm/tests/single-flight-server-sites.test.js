'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const serverPath = path.join(__dirname, '..', 'server.js');

test('server routes heavy per-session work through shared single-flight helpers', () => {
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  assert.match(server, /createSingleFlight/);
  assert.match(server, /_promptComputeFlight\.run\(`prompt-index:\$\{sessionId\}`/);
  assert.doesNotMatch(server, /_sessionMessagesParseFlight/);
  assert.match(server, /function readClaudeProjectEntries/);
  assert.doesNotMatch(server, /_promptComputeInFlight/);
  assert.doesNotMatch(server, /fs\.readdirSync\(claudeProjectsDir/);
});
