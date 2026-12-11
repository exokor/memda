#!/usr/bin/env node
'use strict';

// Enforcement of one rule: "a session spawned by landing/sync code is created ONLY by spawnOneOff()".
// The ledger half of that rule (this lint cannot see a missing intent row) lives elsewhere; this lint is
// the "no second door" half:
//
//   (a) a call to `runAutomaticRoot(...)` — the private scope that makes a session an AUTOMATIC root —
//       outside an allow-listed file, and
//   (b) a call to `effects.createSession(...)` outside an allow-listed file.
//
// AST, not grep: a string in a comment, a doc line or an unrelated `createSession` (a transcript
// writer, a provider login broker) must not trip it. Both rules are callee-name based:
//
//   ALLOW-LIST (every entry justified):
//     lib/oneoff/spawn.js            the door itself — it is the one place allowed to call
//                                    `effects.createSession` (rule b).
//     lib/fleet-resolver-effects.js  the ONE production caller of `runAutomaticRoot` (rule a): the
//                                    prepared-create path both spawners reach THROUGH the door.
//     lib/queue-session-policy.js    owns the `runAutomaticRoot` definition (the private scope's home).
//
// Scope: the production runtime trees (lib, server, db, workers). Tests and fixtures are deliberately
// out: a test may call either name directly to prove a wiring, and tests/helpers exist to spawn fakes.
// The stale failure mode this lint cannot see — a call renamed, or routed through a variable — is
// backed by tests/oneoff-origin-invariant.test.js, which asserts the OUTCOME (every automatic root has
// a ledger row) rather than the call shape.

const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');
const walk = require('acorn-walk');

const ROOT = path.resolve(__dirname, '..');
const SCAN_DIRS = ['lib', 'server', 'db', 'workers'];
const ALLOW_LIST = Object.freeze([
  'lib/oneoff/spawn.js',
  'lib/fleet-resolver-effects.js',
  'lib/queue-session-policy.js',
  // The self-restart
  // debugger's effects. It is a THIRD legitimate automatic root — it opens a top-level session through
  // the door (`runAutomaticRoot`) exactly like the red fixer and the fleet resolver, and its session is
  // not a queue session, so it may carry `_launchLeadRoute` (lib/queue-session-policy.js:204).
  'lib/self-restart-agent-effects.js',
]);
const AUTOMATIC_ROOT = 'runAutomaticRoot';
const CREATE_SESSION = 'createSession';
const PARSE_OPTIONS = {
  ecmaVersion: 'latest',
  sourceType: 'script',
  locations: true,
  allowHashBang: true,
};

function listJsFiles(dir) {
  const out = [];
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue; // RETHROW-free: a vanished scan dir is an empty scan, reported as `scanned`
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
        stack.push(path.join(current, entry.name));
      } else if (entry.isFile() && entry.name.endsWith('.js')) {
        out.push(path.join(current, entry.name));
      }
    }
  }
  return out;
}

function parse(source) {
  try {
    return acorn.parse(source, PARSE_OPTIONS);
  } catch {
    // RETRY as a module: an ESM source must not escape the rule by failing to parse as a script.
    return acorn.parse(source, { ...PARSE_OPTIONS, sourceType: 'module' });
  }
}

/** Rule (a): `runAutomaticRoot(...)` — any callee spelling that ends in that name. */
function isAutomaticRootCall(node) {
  const callee = node.callee;
  if (!callee) return false;
  if (callee.type === 'Identifier') return callee.name === AUTOMATIC_ROOT;
  return callee.type === 'MemberExpression' && callee.property && callee.property.name === AUTOMATIC_ROOT;
}

/** Rule (b): `effects.createSession(...)` — the effects object's own create, never a namesake. */
function isEffectsCreateSessionCall(node) {
  const callee = node.callee;
  return Boolean(callee)
    && callee.type === 'MemberExpression'
    && callee.object
    && callee.object.type === 'Identifier'
    && callee.object.name === 'effects'
    && callee.property
    && callee.property.name === CREATE_SESSION;
}

function relative(sourcePath, root) {
  return path.relative(root, path.resolve(root, sourcePath)).split(path.sep).join('/');
}

/**
 * The violations in one source. `sourcePath` is relative to `root` (default the package directory),
 * so the allow-list can be compared and the report can name `file:line`.
 */
function lintSource(source, { sourcePath = '<source>', root = ROOT } = {}) {
  const text = String(source || '');
  if (!text.includes(AUTOMATIC_ROOT) && !text.includes(CREATE_SESSION)) return [];
  const ast = parse(text);
  const file = relative(sourcePath, root);
  if (ALLOW_LIST.includes(file)) return [];
  const violations = [];
  walk.simple(ast, {
    CallExpression(node) {
      const line = node.loc.start.line;
      if (isAutomaticRootCall(node)) {
        violations.push({
          file,
          line,
          rule: 'oneoff-door',
          message: `${file}:${line}: ${AUTOMATIC_ROOT}() outside the one-off door — create the session through spawnOneOff() (lib/oneoff/spawn.js), whose effects call it for you`,
        });
        return;
      }
      if (isEffectsCreateSessionCall(node)) {
        violations.push({
          file,
          line,
          rule: 'oneoff-door',
          message: `${file}:${line}: effects.createSession() outside the one-off door — call spawnOneOff({...}, { ledger, effects }) (lib/oneoff/spawn.js)`,
        });
      }
    },
  });
  return violations.sort((a, b) => a.line - b.line);
}

function lintTree(root = ROOT) {
  let scanned = 0;
  const failures = [];
  for (const dir of SCAN_DIRS) {
    for (const file of listJsFiles(path.join(root, dir))) {
      const source = fs.readFileSync(file, 'utf8');
      scanned += 1;
      failures.push(...lintSource(source, { sourcePath: file, root }));
    }
  }
  return { scanned, failures };
}

function main() {
  const { scanned, failures } = lintTree(ROOT);
  if (failures.length) {
    process.stderr.write('[oneoff-door-lint] violations found:\n');
    for (const failure of failures) process.stderr.write(`  ${failure.message}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`[oneoff-door-lint] ok (${scanned} files scanned)\n`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`[oneoff-door-lint] ${(error && error.message) || error}\n`);
    process.exitCode = 1;
  }
}

module.exports = { lintSource, lintTree, listJsFiles, ALLOW_LIST, SCAN_DIRS, ROOT, isAutomaticRootCall, isEffectsCreateSessionCall };
