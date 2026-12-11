'use strict';

// `let holder;` has no initializer, so the init file must bind it explicitly
// (`S.holder = undefined;`) before any moved function can write to it.
let holder;

function setHolder(value) {
  holder = value;
  return holder;
}

function getHolder() {
  return holder;
}

function run() {
  const before = getHolder();
  const written = setHolder({ of: 'let-no-init' });
  return { before, written, after: getHolder(), same: written === getHolder() };
}

module.exports = { run };
