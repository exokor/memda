// Three refusals — a duplicate top-level name, a top-level `with`, and a top-level function
// that reads `this`. Sloppy mode on purpose: `with` is a syntax error under a 'use strict' directive, and
// duplicate function declarations are legal there (this is exactly db.js's _yieldToEventLoop shape).
function dup() {
  return 1;
}

function dup() {
  return 2;
}

with (globalThis) {
  void 0;
}

function thisUser() {
  return this.value;
}

module.exports = { thisUser };
