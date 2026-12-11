#!/usr/bin/env node
'use strict';

// CLI for the writing-eval harness. The harness itself is
// packages/agent/memory/writing-eval.js — it ships with the runtime because the profile gate runs it
// and this file only parses argv, runs it and sets the exit code.
//
//   node packages/agent/bin/writing-eval.js --register message|document [--surface chat|email|text|document]
//        [--n 50] [--k 16] [--seed 1] [--pairs-file <json>] [--db <brain.db path>]
//        [--with-profile <profile.txt>] [--model <name>] [--json]
//
// `--surface` is the finer filter beside `--register` (the register is derived from it and the
// verdict carries a `surface` key); the flag parsing itself lives in memory/writing-eval.js, which this
// file only re-exports.

const harness = require('../memory/writing-eval');

if (require.main === module) {
  harness.main(process.argv.slice(2)).catch((error) => {
    // REPORT: a hard failure (unreadable pairs file, missing brain, LLM transport error) is not a
    // verdict — say so on stderr and exit non-zero rather than printing a made-up gate.
    process.stderr.write(`writing-eval: ${error && error.stack ? error.stack : error}\n`);
    process.exitCode = 1;
  });
}

module.exports = harness;
