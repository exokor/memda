'use strict';

// Typed WS protocol envelope.
//
// ONE reserved top-level key on every message: `env: { v: 1, epoch, serial, corrId? }`.
// This avoids collisions with existing per-family fields (surface.epoch,
// ownerGeneration, requestToken, ...) — validators that spread
// `...frame` or `...outbound` keep working unmodified.
//
// Frame envelopes stay exempt: payload accounting is byte-exact and frame sequences already
// correlate delivery. Per-type classifications are generated in protocol/message-table.json.
//
// Strictness is staged: every type is WARN-mode validated
// at the client decode point; only the activation family is STRICT (drop +
// resync request), and only once the 8 bare terminal-activation-refused call
// sites route through one env-stamping helper (see sendActivationRefused in
// server.js).
//
// This module is mirrored byte-for-byte (the GENERATED block only) in
// public/js/protocol.js — see tests/protocol-mirror-drift.test.js.

const { MESSAGE_TABLE, MESSAGE_TABLE_VERSION } = require('./messages-table');

const ENVELOPE_VERSION = 1;

function lookupType(type) {
  return MESSAGE_TABLE[String(type || '')] || null;
}

// Registered types default to 'required'; an UNREGISTERED type also defaults to
// 'required' (never silently exempted) so a new message type added without a
// protocol-table entry still gets stamped+validated rather than falling through.
function isExempt(type) {
  const entry = lookupType(type);
  return !!entry && entry.envelope === 'exempt';
}

function familyOf(type) {
  const entry = lookupType(type);
  return entry ? entry.family : 'general';
}

// ctx: a per-(session,connection) mutable counter holder, e.g. the value stored
// at ws._envCtx.get(sessionId) (sessionless traffic uses the '' key, epoch 0).
// { serial: number, epoch: number }
function createEnvCtx(epoch = 0) {
  return { serial: 0, epoch: Number(epoch) || 0 };
}

function nextSerial(ctx) {
  if (!ctx || typeof ctx !== 'object') return 1;
  ctx.serial = (Number(ctx.serial) || 0) + 1;
  return ctx.serial;
}

// Stamps `env` onto payload in place and returns it. No-ops for exempt types
// (frames) and for a payload that already carries `env` (idempotent — a
// message that has already passed through the one choke point once is never
// re-stamped, e.g. a retried helper call on the same object).
function stampEnv(payload, ctx, extra = {}) {
  if (!payload || typeof payload !== 'object') return payload;
  const type = payload.type;
  if (isExempt(type)) return payload;
  if (payload.env && typeof payload.env === 'object') return payload;
  const serial = nextSerial(ctx);
  const epoch = Number(ctx?.epoch ?? 0);
  const env = { v: ENVELOPE_VERSION, epoch, serial };
  const corrId = extra.corrId ?? payload.corrId;
  if (corrId) env.corrId = String(corrId).slice(0, 128);
  payload.env = env;
  return payload;
}

// validateEnvelope(msg) -> { ok, mode: 'warn', reason }
// Pure — does not mutate. The client decoder reports malformed envelopes but
// keeps the message flowing so protocol compatibility cannot block a session.
function validateEnvelope(msg) {
  const type = msg && msg.type;
  const mode = 'warn';
  if (isExempt(type)) return { ok: true, mode, reason: 'exempt' };
  if (!msg || typeof msg !== 'object') return { ok: false, mode, reason: 'not-an-object' };
  const env = msg.env;
  if (!env || typeof env !== 'object') return { ok: false, mode, reason: 'missing-env' };
  if (env.v !== ENVELOPE_VERSION) return { ok: false, mode, reason: 'bad-version' };
  if (!Number.isFinite(Number(env.serial))) return { ok: false, mode, reason: 'bad-serial' };
  return { ok: true, mode, reason: 'ok' };
}

module.exports = {
  MESSAGE_TABLE,
  MESSAGE_TABLE_VERSION,
  ENVELOPE_VERSION,
  lookupType,
  isExempt,
  familyOf,
  createEnvCtx,
  nextSerial,
  stampEnv,
  validateEnvelope,
};
