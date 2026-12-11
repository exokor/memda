'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.join(__dirname, '..');

test('the aggregate is the only SessionRuntime state machine', () => {
  const obsolete = [
    'attachment-shadow.js',
    'authority-modes.js',
    'effects.js',
    'observer.js',
    'production-events.js',
    'production-observer.js',
    'reducer.js',
    'runtime.js',
    'shadow-comparator.js',
    'state.js',
  ];
  for (const name of obsolete) {
    assert.equal(
      fs.existsSync(path.join(ROOT, 'lib', 'session-runtime', name)),
      false,
      `obsolete single-viewer SessionRuntime module still exists: ${name}`,
    );
  }

  const registry = fs.readFileSync(path.join(ROOT, 'lib', 'session-runtime', 'registry.js'), 'utf8');
  assert.equal(registry.includes("require('./aggregate-runtime')"), true);
  assert.equal(registry.includes("require('./runtime')"), false);
  assert.equal(registry.includes("mode: 'aggregate'"), false);

  const status = fs.readFileSync(path.join(ROOT, 'lib', 'session-status.js'), 'utf8');
  assert.equal(status.includes("require('./session-runtime/state')"), false);
});

test('the permanent aggregate runtime has no transition mode or speculative gateway executor', () => {
  const runtime = fs.readFileSync(path.join(ROOT, 'lib', 'session-runtime', 'aggregate-runtime.js'), 'utf8');
  const registry = fs.readFileSync(path.join(ROOT, 'lib', 'session-runtime', 'registry.js'), 'utf8');
  const composition = fs.readFileSync(path.join(ROOT, 'lib', 'session-runtime', 'composition.js'), 'utf8');
  const attachment = fs.readFileSync(path.join(ROOT, 'lib', 'session-runtime', 'attachment-authority.js'), 'utf8');
  const attachmentRegistry = fs.readFileSync(
    path.join(ROOT, 'lib', 'session-runtime', 'attachment-registry.js'),
    'utf8',
  );
  const source = [runtime, registry, composition, attachment, attachmentRegistry].join('\n');

  for (const banned of [
    'effectsMode',
    'gatewayFactory',
    'gatewayTimeoutMs',
    'obligationGateway',
    'pendingBySession',
    'queuedOperations',
    'attachmentCandidate',
    'createSessionAttachmentShadow',
  ]) {
    assert.equal(source.includes(banned), false, `transitional SessionRuntime symbol remains: ${banned}`);
  }
  assert.equal(/\benqueue\s*\(/.test(runtime + registry), false,
    'test-only async aggregate queue remains in the permanent runtime');
  assert.equal(/\bdrain\s*\(/.test(attachmentRegistry), false,
    'test-only attachment observation drain remains in the permanent authority');

  assert.equal(
    fs.existsSync(path.join(ROOT, 'lib', 'session-runtime', 'attachment-registry.js')),
    true,
    'permanent attachment projection owner must have a non-transitional name',
  );
});
