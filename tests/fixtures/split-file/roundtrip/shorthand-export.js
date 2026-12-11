'use strict';

// `module.exports = { increment, reset, snapshot }` is a shorthand whose values are
// functions owned by a part, so each becomes `<alias>.<name>`; `{ count }` inside snapshot is a shorthand
// whose value is a mutable binding, so it becomes `{ count: S.count }`.
let count = 0;

function increment() {
  count += 1;
  return count;
}

function reset() {
  count = 0;
  return count;
}

function snapshot() {
  return { count };
}

function run() {
  const first = increment();
  const second = increment();
  const seen = snapshot();
  const reset2 = reset();
  return { first, second, seen, reset2 };
}

module.exports = { increment, reset, snapshot, run };
