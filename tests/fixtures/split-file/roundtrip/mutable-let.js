'use strict';

// A top-level `let` reassigned inside a moved function, read through a shorthand property.
// `counter` becomes S.counter everywhere; `{ counter }` becomes `{ counter: S.counter }`.
const LABEL = 'mutable-let';

let counter = 0;

function bump(step) {
  counter = counter + step;
  return counter;
}

function observe() {
  return { counter, label: LABEL };
}

module.exports = { bump, observe };
