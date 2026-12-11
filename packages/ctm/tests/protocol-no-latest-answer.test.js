'use strict';

// The server
// latest-answer pipeline (publish/broadcast/quiet-timer ladder, durable read, replay-truth
// sensor, codex rollout tail scan, two read-pool ops, two feature flags) is retired — nothing
// replaces it. The client panel and every ws frame handler for
// `latest-answer` / `latest-answer-clear` / `codex-terminal-final`; this pins that the server
// no longer declares or emits those frame types, and that the deleted flags/ops are gone.
//
// Written red-first against 's base (the HEAD before this task's edits) and shown failing
// there before the deletions landed.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const PROTOCOL_PATH = path.join(__dirname, '..', 'public', 'js', 'protocol.js');
const FEATURE_MANIFEST_PATH = path.join(__dirname, '..', 'lib', 'feature-manifest.js');
const READ_POOL_REGISTRY_PATH = path.join(__dirname, '..', 'lib', 'read-pool-op-registry.js');
const SERVER_PATH = path.join(__dirname, '..', 'server.js');

test('protocol.js declares no latest-answer / codex-terminal-final frame types', () => {
  const source = fs.readFileSync(PROTOCOL_PATH, 'utf8');
  const keyPattern = /['"`][a-zA-Z0-9_-]*(?:latest-answer|codex-terminal-final)[a-zA-Z0-9_-]*['"`]\s*:/;
  const match = source.match(new RegExp(keyPattern.source, 'g'));
  assert.equal(match, null, `protocol.js must not declare a latest-answer/codex-terminal-final key, found: ${JSON.stringify(match)}`);
});

test('feature-manifest.js no longer declares the retired latest-answer flags', () => {
  const source = fs.readFileSync(FEATURE_MANIFEST_PATH, 'utf8');
  for (const flag of ['CTM_LATEST_ANSWER_V2_SOURCE', 'CTM_REPLAY_TRUTH_SENSOR', 'CTM_CODEX_FINAL_READ_TIMEOUT_MS']) {
    assert.equal(source.includes(flag), false, `lib/feature-manifest.js must not reference ${flag}`);
  }
});

test('read-pool-op-registry.js no longer declares the retired latest-answer ops', () => {
  const source = fs.readFileSync(READ_POOL_REGISTRY_PATH, 'utf8');
  assert.equal(/latestAssistantFinalV2/.test(source), false, 'latestAssistantFinalV2 op must be gone');
  assert.equal(/latestCodexFinal/.test(source), false, 'latestCodexFinal op must be gone');
});

test('server.js no longer emits latest-answer / codex-terminal-final ws frame literals', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  for (const literal of ["'latest-answer'", "'latest-answer-clear'", "'codex-terminal-final'", '"latest-answer"', '"latest-answer-clear"', '"codex-terminal-final"']) {
    assert.equal(source.includes(`type: ${literal}`), false, `server.js must not emit a frame with type: ${literal}`);
  }
});
