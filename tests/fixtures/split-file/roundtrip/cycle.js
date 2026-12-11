'use strict';

// Two functions in DIFFERENT parts calling each other. The parts form a require
// cycle; it is safe because a part only ever adds properties to its exports and never reassigns
// module.exports, and nothing is read from a peer at load time.
let steps = [];

function even(n) {
  steps.push(`even:${n}`);
  return n === 0 ? true : odd(n - 1);
}

function odd(n) {
  steps.push(`odd:${n}`);
  return n === 0 ? false : even(n - 1);
}

function run() {
  return { ten: even(10), seven: odd(7), steps };
}

module.exports = { run };
