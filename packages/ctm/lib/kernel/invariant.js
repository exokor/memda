'use strict';

// Kernel primitive. `invariant(cond, msg, ctx)` throws loudly in
// dev/test so a broken invariant fails a build or a characterization test immediately, but on
// the live primary it reports-and-continues (never change crash policy as a side effect of
// adding an invariant) — a wrong assumption should page/alarm, not take down a user's live
// session.
//
// "Is this the primary" predicate: this codebase has no CTM_PROCESS_ROLE==='primary' token —
// server.js always sets CTM_PROCESS_ROLE='ctm-server' regardless of dev/primary (see
// server.js:27, :11980). The existing convention for "non-primary, ok to throw" is instead
// `CTM_DEV_INSTANCE==='1' || NODE_ENV==='test'` (used verbatim at server.js:2558, :46686). We
// reuse that exact predicate here rather than inventing a new one.

const { createErrorSink } = require('../error-sink');

const defaultErrorSink = createErrorSink({ name: 'kernel:invariant' });

function isDevOrTestProcess(env = process.env) {
  return env.CTM_DEV_INSTANCE === '1' || env.NODE_ENV === 'test';
}

class InvariantViolation extends Error {
  constructor(message, ctx) {
    super(message);
    this.name = 'InvariantViolation';
    if (ctx !== undefined) this.ctx = ctx;
  }
}

function invariant(cond, msg, ctx, options = {}) {
  if (cond) return true;
  const message = String(msg || 'invariant violated');
  const env = options.env || process.env;
  const errorSink = options.errorSink || defaultErrorSink;
  if (isDevOrTestProcess(env)) {
    throw new InvariantViolation(message, ctx);
  }
  try {
    errorSink.report(String(options.scope || 'kernel:invariant'), new InvariantViolation(message, ctx), {
      severity: 'error',
    });
  } catch { /* expected: an invariant report must never itself crash the primary */ }
  return false;
}

module.exports = { invariant, InvariantViolation, isDevOrTestProcess };
