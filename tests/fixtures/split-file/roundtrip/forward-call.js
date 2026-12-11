'use strict';

// An evaluated statement that calls a function declared LATER in the file. Hoisting
// does not cross a require boundary, so this only works because every part loads before every init file.
let log = [];

function record(entry) {
  log.push(entry);
  return log.length;
}

const lateResult = late();

function late() {
  return { value: 41 };
}

function run() {
  record('run');
  return { lateResult, log };
}

module.exports = { run, late };
