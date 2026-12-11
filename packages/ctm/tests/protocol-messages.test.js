'use strict';

// Protocol/messages.js unit tests.
// Stamp/validate round-trip; unknown and registered messages both warn (never
// throw or drop) when their envelope is malformed
// env.serial is monotonic per (session,connection) ctx; corrId echoes.

const assert = require('node:assert/strict');
const test = require('node:test');

const protocol = require('../protocol/messages');

test('stampEnv adds env.{v,epoch,serial} to a non-exempt payload', () => {
  const ctx = protocol.createEnvCtx(0);
  const payload = { type: 'created', id: 'session-1' };
  protocol.stampEnv(payload, ctx);
  assert.equal(payload.env.v, protocol.ENVELOPE_VERSION);
  assert.equal(payload.env.serial, 1);
  assert.equal(payload.env.epoch, 0);
});

test('stampEnv is a no-op for an exempt (frame family) type', () => {
  const ctx = protocol.createEnvCtx(0);
  const payload = { type: 'frame', id: 'session-1', seq: 5 };
  protocol.stampEnv(payload, ctx);
  assert.equal(payload.env, undefined, 'frame must never carry env this WP');
  const dirty = { type: 'terminal-dirty', id: 'session-1' };
  protocol.stampEnv(dirty, ctx);
  assert.equal(dirty.env, undefined);
});

test('stampEnv does not double-stamp an already-enveloped payload', () => {
  const ctx = protocol.createEnvCtx(0);
  const payload = { type: 'created', id: 's', env: { v: 1, epoch: 0, serial: 99 } };
  protocol.stampEnv(payload, ctx);
  assert.equal(payload.env.serial, 99, 'idempotent -- pre-existing env is never overwritten');
  assert.equal(ctx.serial, 0, 'nextSerial must not have been consumed for an already-stamped payload');
});

test('stampEnv uses only its connection/session context epoch', () => {
  const ctx = protocol.createEnvCtx(3);
  const payload = { type: 'created', id: 's', activationEpoch: 7 };
  protocol.stampEnv(payload, ctx);
  assert.equal(payload.env.epoch, 3, 'payload-specific legacy fields cannot overwrite envelope identity');
});

test('stampEnv uses ctx.epoch for an ordinary payload', () => {
  const ctx = protocol.createEnvCtx(3);
  const payload = { type: 'created', id: 's' };
  protocol.stampEnv(payload, ctx);
  assert.equal(payload.env.epoch, 3);
});

test('nextSerial is monotonic per ctx and independent across ctx instances', () => {
  const ctxA = protocol.createEnvCtx(0);
  const ctxB = protocol.createEnvCtx(0);
  assert.equal(protocol.nextSerial(ctxA), 1);
  assert.equal(protocol.nextSerial(ctxA), 2);
  assert.equal(protocol.nextSerial(ctxA), 3);
  assert.equal(protocol.nextSerial(ctxB), 1, 'a separate session/connection ctx starts its own count at 1');
});

test('stampEnv echoes an explicit corrId', () => {
  const ctx = protocol.createEnvCtx(0);
  const payload = { type: 'created', id: 's' };
  protocol.stampEnv(payload, ctx, { corrId: 'req-abc' });
  assert.equal(payload.env.corrId, 'req-abc');
});

test('validateEnvelope: warn mode for a general/unregistered type missing env (never a throw, ok:false)', () => {
  const missing = protocol.validateEnvelope({ type: 'created' });
  assert.equal(missing.ok, false);
  assert.equal(missing.mode, 'warn');
  assert.equal(missing.reason, 'missing-env');

  const unknown = protocol.validateEnvelope({ type: 'a-brand-new-unregistered-type', env: { v: 1, serial: 1 } });
  assert.equal(unknown.ok, true, 'an unregistered type still defaults to required+warn, and a well-formed env validates ok');
  assert.equal(unknown.mode, 'warn', 'an unregistered type uses warn mode');
});

test('validateEnvelope: every non-exempt type uses warn mode for missing/bad env', () => {
  const missing = protocol.validateEnvelope({ type: 'terminal-geometry-claim-v2', id: 'session-1' });
  assert.equal(missing.ok, false);
  assert.equal(missing.mode, 'warn');

  const ok = protocol.validateEnvelope({ type: 'terminal-geometry-claim-v2', env: { v: 1, epoch: 4, serial: 2 } });
  assert.equal(ok.ok, true);
  assert.equal(ok.mode, 'warn');
});

test('validateEnvelope: frame/terminal-dirty are always ok (exempt), regardless of env presence', () => {
  const noEnv = protocol.validateEnvelope({ type: 'frame', seq: 1 });
  assert.equal(noEnv.ok, true);
  assert.equal(noEnv.reason, 'exempt');
});

test('familyOf has no strict-family compatibility export', () => {
  assert.equal(protocol.familyOf('terminal-geometry-claim-v2'), 'geometry');
  assert.equal('isStrictFamily' in protocol, false);
  assert.equal(protocol.familyOf('created'), 'general');
});
