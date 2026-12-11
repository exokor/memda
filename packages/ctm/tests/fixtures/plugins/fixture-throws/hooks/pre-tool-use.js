'use strict';
// Fixture contribution: always throws. The dispatcher must treat a throw as
// "no opinion" — silence on stdout, exit 0 — never as a block.

module.exports.decide = function decide() {
  throw new Error('fixture-throws: decide() always throws');
};
