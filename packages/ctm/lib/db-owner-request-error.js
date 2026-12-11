'use strict';

// The Error a DB-owner request
// rejects with, built WITHOUT ever writing onto an Error the client did not construct.
//
// A coordinator-switch sweep showed, once per sweep, a db-owner op whose
// recorded error code was the host's own code-property-getter failure.
// The old `_finishRequest` kept any `instanceof Error` value as-is and then assigned `err.code = error.code`.
// For a host error whose `code` is a getter-only accessor (e.g. a DOMException), that assignment throws, so
// the request never rejected with its real refusal and the original code, message and stack were lost.
//
// A non-Error (the worker's serialized `{message, code, …}` reply) is wrapped on a fresh Error as before.
// An Error whose `code` is assignable is returned unchanged. Anything else becomes a NEW Error carrying
// the original's message, its code (its name when the code is not a string), its name, `cause` = the
// original, and `originalStack`.

/** Would `error.code = …` be accepted? The first `code` descriptor up the prototype chain decides. */
function codeIsAssignable(error) {
  let target = error;
  while (target && !Object.getOwnPropertyDescriptor(target, 'code')) target = Object.getPrototypeOf(target);
  const descriptor = target ? Object.getOwnPropertyDescriptor(target, 'code') : null;
  if (!descriptor) return Object.isExtensible(error);
  return typeof descriptor.set === 'function' || descriptor.writable === true;
}

function requestError(error) {
  if (!(error instanceof Error)) {
    const wrapped = new Error(String((error && error.message) || error || 'DB owner worker request failed'));
    if (error && error.code) wrapped.code = error.code;
    return wrapped;
  }
  if (codeIsAssignable(error)) return error;
  const err = new Error(error.message);
  err.code = typeof error.code === 'string' ? error.code : error.name;
  err.name = error.name;
  err.cause = error;
  if (typeof error.stack === 'string') err.originalStack = error.stack;
  return err;
}

module.exports = { requestError, codeIsAssignable };
