'use strict';
// The registry-completeness meta-test. It is the guard that keeps public/js/core/remote-outcome-codes.js honest in
// BOTH directions:
//
//   producer → registry : every string literal in an `error:`/`code:` property of an object literal that
//                         also has `ok: false`, and every literal passed to the relay protocol's refusal
//                         helper (`safeError`), must resolve through `specFor`. A new handler
//                         file that mints a code CTM has not classified fails here.
//   registry → producer : every `CODES` row must be accounted for — produced by the walked corpus, or
//                         matched by a documented family (`owner_*` / `*_lookup_failed`), or named in
//                         DOCUMENTED_PRODUCERS_OUTSIDE_CORPUS below (a code minted outside the corpus, or
//                         by a later change). A row no producer can reach is dead and fails here.
//
// Every row's `fallback` being a non-empty sentence rides along.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');

const outcomeCodes = require('../public/js/core/remote-outcome-codes');

const ROOT = path.resolve(__dirname, '..');

// The refusal helper on lib/remote-relay-protocol.js — a code handed to it is a produced refusal even
// though it is not spelled as an object property.
const REFUSAL_HELPERS = new Set(['safeError']);

// Codes that no walked file produces, each with where it IS produced (or why it is not yet). A code
// here that the walker DOES produce is a stale exemption and fails the rot guard at the bottom.
const DOCUMENTED_PRODUCERS_OUTSIDE_CORPUS = Object.freeze({
  session_busy: 'lib/memda/turn/parts/02-handle-memda.js:101 (Memda send_message busy refusal)',
  memda_busy: 'server/parts/28-terminal-tail.js:673 (Memda terminal busy refusal)',
  answers_invalid: 'lib/approval-hook.js validateQuestionAnswers (returned as a variable, not a literal)',
  answers_unknown_question: 'lib/approval-hook.js validateQuestionAnswers (returned as a variable)',
  answers_incomplete: 'lib/approval-hook.js validateQuestionAnswers (returned as a variable)',
  machine_unreachable: 'lib/phone-owner-route.js:55 UNREACHABLE const (a variable, not a literal property)',
  machine_restarting: 'lib/phone-owner-route.js:55 UNREACHABLE const (a variable, not a literal property)',
  not_dispatched: 'receipt completer (minted client-side of this corpus)',
  typed_not_sent: 'receipt completer',
  restart_mid_command: 'receipt completer',
  confirm_unreachable: 'phone settle',
  principal_changed: 'step-up principal change',
  // The two approval-resolve codes. Their producer (lib/owner-asks-decide.js
  // #_sendApprovalResolve) and the map they come from (lib/runtime-approval-resolve-contract.js
  // PUBLIC_ERROR_BY_STATE) do not require the remote-command runtime, so the walker never reaches
  // them: the code is a MAP VALUE / a `||` fallback, never a literal `error:` in an `ok:false` object.
  approval_unverified: 'lib/runtime-approval-resolve-contract.js PUBLIC_ERROR_BY_STATE.unverified, emitted at lib/owner-asks-decide.js:1000 (a map value / `||` fallback, not an ok:false literal)',
  invalid_approval_request: 'lib/runtime-approval-resolve-contract.js PUBLIC_ERROR_BY_STATE.invalid (a map value, not an ok:false literal)',
});

/** corpus: lib/api/remote-sessions/** (every part), the named server/lib producers, and EVERY lib file
 *  that requires the remote-command runtime (the staleness guard: "the file list is asserted equal to
 *  the set of files that require the remote-command runtime registry"). The last part is DERIVED from the
 *  sources, so a new requirer that mints a code cannot silently escape the walk. */
function corpusFiles() {
  const files = [];
  const walkDir = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walkDir(full);
      else if (full.endsWith('.js')) files.push(full);
    }
  };
  walkDir(path.join(ROOT, 'lib/api/remote-sessions'));
  for (const rel of [
    'server/parts/13-remote-terminal.js',
    'server/parts/14-record-runtime.js',
    'lib/runtime-approval-executor.js',
    'lib/remote-relay-protocol.js',
    'lib/remote-command-coordinator.js',
    'lib/remote-command-runtime.js',
    // The phone screen-input envelopes (session.screen_keys / screen_text / screen_click) mint their
    // own refusal codes; they are not remote-command-runtime requirers, so they are named here.
    'lib/api/remote-screen-input.js',
  ]) files.push(path.join(ROOT, rel));
  // Derive: every lib/**/*.js that requires the remote-command runtime.
  for (const rel of libRequiringRuntime()) files.push(path.join(ROOT, rel));
  return [...new Set(files)].sort();
}

/** Relative paths of every lib/**\/*.js whose source requires the remote-command runtime module. */
function libRequiringRuntime() {
  const out = [];
  const walkDir = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (entry.name !== 'node_modules') walkDir(full); }
      else if (full.endsWith('.js')) {
        const rel = path.relative(ROOT, full);
        if (rel === 'lib/remote-command-runtime.js') continue;
        if (/require\([^)]*remote-command-runtime/.test(fs.readFileSync(full, 'utf8'))) out.push(rel);
      }
    }
  };
  walkDir(path.join(ROOT, 'lib'));
  return out;
}

function eachNode(node, visit) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const child of node) eachNode(child, visit); return; }
  if (typeof node.type === 'string') visit(node);
  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
    eachNode(node[key], visit);
  }
}

function staticKey(prop) {
  if (!prop || prop.type !== 'Property' || prop.computed) return null;
  if (prop.key.type === 'Identifier') return prop.key.name;
  if (prop.key.type === 'Literal') return String(prop.key.value);
  return null;
}

/** Every string literal anywhere inside a value expression (so `x ? 'a' : 'b'` yields both). */
function literalStrings(node, sink) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const child of node) literalStrings(child, sink); return; }
  if (node.type === 'Literal' && typeof node.value === 'string') sink.push(node.value);
  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
    literalStrings(node[key], sink);
  }
}

/** The walker: refusal codes in one source string. */
function refusalCodesIn(source) {
  const found = new Set();
  const ast = acorn.parse(source, {
    ecmaVersion: 'latest', sourceType: 'script', allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true, locations: true,
  });
  eachNode(ast, (node) => {
    if (node.type === 'ObjectExpression') {
      const okFalse = node.properties.some((prop) => staticKey(prop) === 'ok'
        && prop.value && prop.value.type === 'Literal' && prop.value.value === false);
      if (okFalse) {
        for (const prop of node.properties) {
          const key = staticKey(prop);
          if (key !== 'error' && key !== 'code') continue;
          const sink = [];
          literalStrings(prop.value, sink);
          for (const value of sink) found.add(value);
        }
      }
    }
    if (node.type === 'CallExpression' && node.callee && node.callee.type === 'Identifier'
        && REFUSAL_HELPERS.has(node.callee.name)) {
      const sink = [];
      literalStrings(node.arguments[0], sink);
      for (const value of sink) found.add(value);
    }
  });
  return found;
}

/** The codes in `source` that the registry cannot resolve (the failing set). */
function unregisteredCodesIn(source) {
  return [...refusalCodesIn(source)].filter((code) => outcomeCodes.specFor(code) === null).sort();
}

test('every refusal code the remote pipeline produces resolves through the registry', () => {
  const files = corpusFiles();
  assert.ok(files.length >= 8, `the corpus must be populated, got ${files.length} files`);
  const unresolved = [];
  const produced = new Set();
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    for (const code of refusalCodesIn(source)) produced.add(code);
    for (const code of unregisteredCodesIn(source)) unresolved.push(`${path.relative(ROOT, file)} -> ${code}`);
  }
  assert.deepEqual(unresolved, [], `unregistered refusal codes (add a CODES row):\n${unresolved.join('\n')}`);
  assert.ok(produced.size >= 50, `the walker should see the pipeline's codes, saw ${produced.size}`);
});

test('self-test: the walker catches an unregistered code in an inline fixture source', () => {
  const fixture = `
    function handler() {
      if (!live) return { ok: false, error: 'definitely_not_a_real_code', message: 'nope' };
      if (!scope) return { ok: false, code: 'another_unregistered_code' };
      return safeError('also_unregistered_code', 'x');
    }
  `;
  const caught = unregisteredCodesIn(fixture);
  assert.deepEqual(caught, ['also_unregistered_code', 'another_unregistered_code', 'definitely_not_a_real_code'].sort());
  // …and a REGISTERED code in the same shape is not flagged.
  assert.deepEqual(unregisteredCodesIn(`return { ok: false, error: 'session_not_found' };`), []);
  // A conditional literal in the value is collected too (the choice_not_submit_form shape).
  assert.deepEqual(
    unregisteredCodesIn(`return { ok: false, error: x ? 'choice_not_submit_form' : 'unregistered_branch' };`),
    ['unregistered_branch'],
  );
});

test('every CODES row is a frozen spec with a non-empty fallback sentence', () => {
  const effects = new Set(['none', 'partial', 'full', 'unknown']);
  const retries = new Set(['auto', 'user', 'never']);
  const actions = new Set(['resend', 'wait', 'open_session', 'pair', 'step_up', 'activate', 'none']);
  const codes = new Set(['server', 'client']);
  const rows = Object.entries(outcomeCodes.CODES);
  assert.ok(rows.length >= 60, `expected the rows, got ${rows.length}`);
  for (const [code, spec] of rows) {
    assert.equal(code.includes('*'), false, `${code}: no wildcard rows (families live in specFor)`);
    assert.ok(effects.has(spec.effect), `${code}: bad effect ${spec.effect}`);
    assert.ok(retries.has(spec.retry), `${code}: bad retry ${spec.retry}`);
    assert.ok(actions.has(spec.action), `${code}: bad action ${spec.action}`);
    assert.ok(codes.has(spec.copy), `${code}: bad copy ${spec.copy}`);
    assert.equal(typeof spec.fallback, 'string', `${code}: fallback must be a string`);
    assert.ok(spec.fallback.trim().length > 0, `${code}: fallback must not be empty`);
    assert.notEqual(spec.fallback.trim(), code, `${code}: fallback must be a sentence, never the bare code`);
  }
});

test('no dead CODES rows: every row is produced, a family match, or documented', () => {
  const produced = new Set();
  for (const file of corpusFiles()) {
    for (const code of refusalCodesIn(fs.readFileSync(file, 'utf8'))) produced.add(code);
  }
  const dead = [];
  for (const code of Object.keys(outcomeCodes.CODES)) {
    if (produced.has(code)) continue;
    if (Object.hasOwn(DOCUMENTED_PRODUCERS_OUTSIDE_CORPUS, code)) continue;
    if (code.startsWith('owner_') || code.endsWith('_lookup_failed')) continue;
    dead.push(code);
  }
  assert.deepEqual(dead, [], `CODES rows with no producer (remove the row or document it): ${dead.join(', ')}`);
  // Rot guard: a documented exemption that the walker now produces is stale.
  const stale = Object.keys(DOCUMENTED_PRODUCERS_OUTSIDE_CORPUS).filter((code) => produced.has(code));
  assert.deepEqual(stale, [], `stale exemptions (the corpus now produces these): ${stale.join(', ')}`);
});

test('specFor resolves the two families and outcomeFor follows the map', () => {
  // A generic owner_* refusal is the "pair again" family; the two temporary-auth lookups are explicit
  // rows that retry the same command, and an explicit row wins over the family.
  assert.equal(outcomeCodes.specFor('owner_scope_insufficient').action, 'pair');
  assert.equal(outcomeCodes.specFor('owner_auth_unavailable').retry, 'auto');
  assert.equal(outcomeCodes.specFor('owner_session_unavailable').action, 'wait');
  assert.equal(outcomeCodes.specFor('device_token_lookup_failed').retry, 'auto');
  assert.equal(outcomeCodes.specFor('session_not_found').effect, 'none');
  // The two approval-resolve codes are real rows now (the phone's own sentence + the phone's
  // own action). `invalid_approval_request` never reached the terminal; `approval_unverified`'s same-id
  // "Check now" replay is the one action.
  assert.equal(outcomeCodes.specFor('invalid_approval_request').effect, 'none');
  assert.equal(outcomeCodes.specFor('invalid_approval_request').copy, 'client');
  assert.equal(outcomeCodes.specFor('approval_unverified').effect, 'unknown');
  assert.equal(outcomeCodes.specFor('approval_unverified').action, 'wait');
  assert.equal(outcomeCodes.specFor('totally_unknown_code'), null);
  assert.equal(outcomeCodes.outcomeFor({ ok: true }), 'delivered');
  assert.equal(outcomeCodes.outcomeFor({ ok: false, code: 'remote_command_unresolved' }), 'pending');
  assert.equal(outcomeCodes.outcomeFor({ ok: false, code: 'x', receiptState: 'reserved' }), 'pending');
  assert.equal(outcomeCodes.outcomeFor({ ok: false, code: 'session_busy' }), 'not_delivered');
});
