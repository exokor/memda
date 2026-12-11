'use strict';

// The in-memory mutant loader.
//
// A `--require` preload (reached via NODE_OPTIONS, see bin/memory-retrieval-mutants.js). When
// `MEMORY_MUTANT` names a mutant id, this wraps `Module._extensions['.js']` so that, for the ONE
// target file only, the source is compiled with the mutant's `find` -> `replace` applied. NO FILE ON
// DISK IS MODIFIED: the replacement happens on the text handed to `module._compile`.
//
// Fidelity: the loader THROWS if `find` does not occur EXACTLY once in the target, so a stale mutant
// (the source moved under it) fails loudly instead of mutating the wrong line or nothing. It also
// compiles the mutated source ONCE (`vm.Script` over the CommonJS module wrapper) before handing it to
// Node, so a mutation that does not compile is a named "mutant does not compile" error here rather
// than a SyntaxError deep inside the test run — a mutation that only breaks loading proves nothing
// about the property it claims to falsify (see bin/memory-retrieval-mutants.js, `crashed`).
//
// The mutant table is `mutants.json` beside this file; each entry is
// `{ id, property, file, find, replace, expect_failing_test }` and `file` is repo-root-relative.

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('node:module');

const MUTANT_ID = process.env.MEMORY_MUTANT;

if (MUTANT_ID) {
  // The repo root is three levels above this file (packages/agent/eval/memory-replay/ -> repo root), so the
  // loader resolves the same way whatever the current working directory is.
  const repoRoot = path.resolve(__dirname, '..', '..', '..', '..');
  const table = JSON.parse(fs.readFileSync(path.join(__dirname, 'mutants.json'), 'utf8'));
  const mutant = (Array.isArray(table) ? table : []).find((entry) => entry && entry.id === MUTANT_ID);
  if (!mutant) {
    throw new Error(`MEMORY_MUTANT=${MUTANT_ID}: no such mutant in ${path.join(__dirname, 'mutants.json')}`);
  }
  const target = path.resolve(repoRoot, mutant.file);
  const originalExtension = Module._extensions['.js'];

  Module._extensions['.js'] = function loadWithMutant(module, filename) {
    if (path.resolve(filename) !== target) return originalExtension(module, filename);
    const source = fs.readFileSync(filename, 'utf8');
    const parts = source.split(mutant.find);
    if (parts.length !== 2) {
      throw new Error(`mutant ${MUTANT_ID}: the \`find\` string occurs ${parts.length - 1} times in `
        + `${mutant.file} (must be exactly 1) — the source moved under the mutant`);
    }
    const mutated = parts.join(mutant.replace);
    try {
      // The same wrapper `Module.prototype._compile` uses: compiling it proves the mutation is valid
      // JavaScript in its real position, without running it or touching the file on disk.
      new vm.Script(Module.wrap(mutated), { filename, displayErrors: true });
    } catch (error) {
      throw new Error(`mutant ${MUTANT_ID}: the mutated source of ${mutant.file} does not compile — `
        + `${error && error.message}`);
    }
    module._compile(mutated, filename);
  };
}
