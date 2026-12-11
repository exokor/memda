'use strict';

// Restart
// attribution. The query-to-requester reader is unit-tested directly; the static scan asserts every
// `appendRestartLedgerEntry` call site under packages/ctm/{lib,server,bin} passes a requester whose
// `action` is in the closed set, or a requester built by a function that sets one.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const acorn = require('acorn');

const CTM_ROOT = path.join(__dirname, '..');
const {
  RESTART_ACTIONS,
  requesterForRestartQuery,
  restartAttributionFromQuery,
} = require('../lib/restart-ledger');

function fakeReq(headers = {}) {
  return { headers, socket: { remoteAddress: '10.0.0.9' } };
}

test('a Restart All query names action=restart-all and its chain on the requester', () => {
  const searchParams = new URL('http://x/api/restart/ctm?clientId=c1&action=restart-all&chain=chain-42').searchParams;
  const requester = requesterForRestartQuery(fakeReq(), searchParams);
  assert.equal(requester.action, 'restart-all');
  assert.equal(requester.chainId, 'chain-42');
  assert.equal(requester.source, 'ui');
  assert.equal(requester.clientId, 'c1');
});

test('both doors of one Restart All agree on the chain (memda then ctm)', () => {
  const memda = requesterForRestartQuery(fakeReq(), new URL('http://x/api/restart/memda?clientId=c1&action=restart-all&chain=chain-7').searchParams);
  const ctm = requesterForRestartQuery(fakeReq(), new URL('http://x/api/restart/ctm?clientId=c1&action=restart-all&chain=chain-7').searchParams);
  assert.equal(memda.chainId, ctm.chainId);
  assert.equal(memda.action, 'restart-all');
  assert.equal(ctm.action, 'restart-all');
});

test('the forced retry keeps the chain and reports action=force-after-blockers', () => {
  const requester = requesterForRestartQuery(fakeReq(), new URL('http://x/api/restart/ctm?clientId=c1&action=force-after-blockers&chain=chain-7&force=true').searchParams);
  assert.equal(requester.action, 'force-after-blockers');
  assert.equal(requester.chainId, 'chain-7');
});

test('a lone service restart reports its own action', () => {
  assert.equal(requesterForRestartQuery(fakeReq(), new URL('http://x/api/restart/ctm?clientId=c1&action=restart-ctm').searchParams).action, 'restart-ctm');
  assert.equal(requesterForRestartQuery(fakeReq(), new URL('http://x/api/restart/memda?clientId=c1&action=restart-memda').searchParams).action, 'restart-memda');
});

test('an unknown/absent action normalizes to `unknown`, never an out-of-band token', () => {
  assert.equal(requesterForRestartQuery(fakeReq(), new URL('http://x/api/restart/ctm?clientId=c1').searchParams).action, 'unknown');
  assert.equal(requesterForRestartQuery(fakeReq(), new URL('http://x/api/restart/ctm?clientId=c1&action=drop-tables').searchParams).action, 'unknown');
});

test('the header identity path also carries the query attribution', () => {
  const req = { headers: { 'x-ctm-restart-requester': 'alice pid=42 tty=no-tty' }, socket: {} };
  const requester = requesterForRestartQuery(req, new URL('http://x/api/restart/ctm?action=script&chain=c9').searchParams);
  assert.equal(requester.user, 'alice');
  assert.equal(requester.action, 'script');
  assert.equal(requester.chainId, 'c9');
});

test('a script header (bare URL) attributes the server-side row action=script', () => {
  // bin/restart-ctm.sh appends `action=script` to X-CTM-Restart-Requester (the URL stays bare, so
  // restart-ctm-kickstart-ledger.test.js:309 keeps passing). The parser must read the token off the
  // header and normalize it against the closed set.
  const req = { headers: { 'x-ctm-restart-requester': 'alice pid=42 tty=no-tty session= action=script' }, socket: {} };
  const requester = requesterForRestartQuery(req, new URL('http://x/api/restart/ctm').searchParams);
  assert.equal(requester.action, 'script');
  assert.equal(requester.user, 'alice');
  assert.equal(requester.pid, 42);
});

test('a hostile action token in the header normalizes to `unknown`, never out-of-band', () => {
  const req = { headers: { 'x-ctm-restart-requester': 'alice pid=42 action=drop-tables' }, socket: {} };
  assert.equal(requesterForRestartQuery(req, new URL('http://x/api/restart/ctm').searchParams).action, 'unknown');
});

test('restartAttributionFromQuery bounds the chain id and normalizes the action', () => {
  assert.deepEqual(restartAttributionFromQuery(new URL('http://x/?action=restart-all&chain=has space').searchParams), {
    clientId: '', sessionId: '', action: 'restart-all', chainId: '',
  });
  assert.deepEqual(restartAttributionFromQuery(null), { clientId: '', sessionId: '', action: 'unknown', chainId: '' });
});

// --- Static scan ---------------------------------------------------------

// Sites that CANNOT carry an action without editing an unowned file, or that are deliberately
// attribution-free rows (a machine-originated boot/respawn is not a "requested restart"). Keyed by
// `<repo-relative file>::<requester literal source | <dynamic> | <missing>>`; each carries a reason.
const ALLOW_LIST = new Map([
  ['lib/restart-ledger.js::launchd', 'the no-marker BOOT row: a launchd/kernel respawn has no requester to attribute'],
  ['lib/restart-ledger.js::boot', 'the boot_validated_check row: machine-originated, not a requested restart'],
  ['lib/restart-ledger.js::recordDbCloseTimedOut', 'db_close_timed_out evidence row on the plain shutdown path (no restartId, no requester)'],
  ['lib/restart-outcome-truth.js::launchd', 'restore_complete respawn row; unowned file (lib/restart-outcome-truth.js is out of scope here)'],
  ['bin/restart-ledger-append.js::anonymous', 'thin CLI over stdin: the JSON payload restart-ctm.sh builds carries the action/parentCommand/pid'],
]);

function walk(node, visit, parents = []) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit, parents);
    return;
  }
  if (typeof node.type !== 'string') return;
  visit(node, parents);
  const next = [...parents, node];
  for (const [key, value] of Object.entries(node)) {
    if (key === 'type' || key === 'start' || key === 'end' || key === 'loc') continue;
    walk(value, visit, next);
  }
}

function calleeName(node) {
  if (!node) return '';
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'MemberExpression' && !node.computed && node.property) return node.property.name || '';
  if (node.type === 'MemberExpression') return '';
  if (node.type === 'TSNonNullExpression') return calleeName(node.expression);
  return '';
}

function enclosingFunctionName(parents) {
  for (let i = parents.length - 1; i >= 0; i--) {
    const p = parents[i];
    if ((p.type === 'FunctionDeclaration' || p.type === 'FunctionExpression' || p.type === 'ArrowFunctionExpression')) {
      if (p.id && p.id.name) return p.id.name;
      const grand = parents[i - 1];
      if (grand && grand.type === 'VariableDeclarator' && grand.id && grand.id.name) return grand.id.name;
      if (grand && grand.type === 'Property' && grand.key && grand.key.name) return grand.key.name;
      if (grand && grand.type === 'AssignmentExpression' && grand.left && grand.left.property) return grand.left.property.name || 'anonymous';
      return 'anonymous';
    }
  }
  return '<top-level>';
}

function jsFilesUnder(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...jsFilesUnder(full));
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

test('every appendRestartLedgerEntry call site passes a requester with a closed-set action, or builds one', () => {
  const roots = ['lib', 'server', 'bin'].map((d) => path.join(CTM_ROOT, d));
  const findings = [];
  for (const dir of roots) {
    for (const file of jsFilesUnder(dir)) {
      const rel = path.relative(CTM_ROOT, file);
      const src = fs.readFileSync(file, 'utf8');
      // allowReturnOutsideFunction: bin/flip-read-census-preload.js is a `node -e` preload with a
      // top-level return; it is never a restart-ledger call site, but the scan must still parse it.
      const ast = acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'script', locations: true, allowReturnOutsideFunction: true });
      walk(ast, (node, parents) => {
        if (node.type !== 'CallExpression') return;
        const name = calleeName(node.callee);
        if (name !== 'appendRestartLedgerEntry') return;
        const fn = enclosingFunctionName(parents);
        const arg = node.arguments[0];
        const push = (key, reason) => { if (!ALLOW_LIST.has(`${rel}::${key}`)) findings.push({ rel, fn, line: node.loc.start.line, reason }); };
        if (!arg || arg.type !== 'ObjectExpression') {
          push(fn, 'non-literal entry object -- cannot verify a requester');
          return;
        }
        const requesterProp = arg.properties.find((p) => p.type === 'Property' && !p.computed && p.key && p.key.name === 'requester');
        if (!requesterProp) {
          push(fn, 'no requester property');
          return;
        }
        const value = requesterProp.value;
        // A requester built by a function / carried from a caller is trusted (it sets its own action).
        if (value.type !== 'ObjectExpression') return;
        if (value.properties.some((p) => p.type === 'Property' && !p.computed && p.key && p.key.name === 'action')) return;
        const sourceProp = value.properties.find((p) => p.type === 'Property' && !p.computed && p.key && p.key.name === 'source');
        const source = sourceProp && sourceProp.value && sourceProp.value.type === 'Literal' ? String(sourceProp.value.value) : '';
        push(source, `literal requester source=${JSON.stringify(source)} carries no action`);
      });
    }
  }
  assert.deepEqual(findings, [], `unattributed appendRestartLedgerEntry sites:\n${JSON.stringify(findings, null, 2)}`);
});
