'use strict';

// tools/ctm-update
// (the HOSTED/git-checkout updater — dev machines, never the notarized-runtime npx path)
// must install + rebuild + verify memda in lockstep with the CTM project, and must
// refuse to restart on a failed post-update deps verification. Textual assertions on the
// script source: this command performs real `npm ci`/git pull/restart side effects, so it
// is not exercised end-to-end in the test suite (a hosted-only command, so textual
// assertions on the script are acceptable).
//
// The project directories come from the layout table, never a literal, so this consumer and the
// mapped script can never disagree about where a project lives.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { projectDirs } = require('../../../tools/lib-repo-layout');

const SCRIPT = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'tools', 'ctm-update'), 'utf8');
const DIRS = projectDirs();
const CTM = `$ROOT/${DIRS.ctm}`;
const AGENT = `$ROOT/${DIRS['memda']}`;
const VERIFY_LOOP = `for PKG_DIR in "${CTM}" "${AGENT}"`;

test('apply installs + rebuilds memda alongside the CTM project', () => {
  assert.ok(SCRIPT.includes(`npm ci --prefix "${CTM}"`), `npm ci --prefix "${CTM}"`);
  assert.ok(SCRIPT.includes(`npm ci --prefix "${AGENT}"`), `npm ci --prefix "${AGENT}"`);
  assert.ok(SCRIPT.includes(`npm rebuild --prefix "${AGENT}" better-sqlite3 sqlite-vec tree-sitter-bash`), 'agent native rebuild');
});

test('apply verifies BOTH packages with deps-doctor before considering the update healthy', () => {
  const idx = SCRIPT.indexOf(`npm rebuild --prefix "${AGENT}"`);
  const loopIdx = SCRIPT.indexOf(VERIFY_LOOP, idx);
  assert.ok(idx > 0, 'memda rebuild present');
  assert.ok(loopIdx > idx, 'a CTM+memda verify loop follows the memda rebuild');
  const verifySlice = SCRIPT.slice(loopIdx, loopIdx + 400);
  assert.match(verifySlice, /deps-doctor\.js/);
  assert.match(verifySlice, /deps_ok=0/);
});

test('a failed deps verification exits nonzero with the report path, before restart_ctm is attempted', () => {
  const loopIdx = SCRIPT.indexOf(VERIFY_LOOP);
  const gateIdx = SCRIPT.indexOf('if [[ "$deps_ok" != "1" ]]; then', loopIdx);
  const restartIdx = SCRIPT.indexOf('if ! restart_ctm', gateIdx);
  assert.ok(loopIdx > 0, 'verify loop present');
  assert.ok(gateIdx > loopIdx, 'deps_ok gate present after the verify loop');
  assert.ok(restartIdx > gateIdx, 'restart_ctm is only reached after the deps_ok gate');
  const gateSlice = SCRIPT.slice(gateIdx, restartIdx);
  assert.match(gateSlice, /exit 1/);
  assert.match(gateSlice, /RECOVERY:/, 'rollback/recovery hint mirrors the existing wait_readyz failure handling');
});

test('no npm ci prohibition comment present (ctm-update is hosted/git-checkout only, not the npx path)', () => {
  assert.match(SCRIPT, /hosted-only|hosted\/git-checkout|HOSTED\/git-checkout/i);
});

test('restart_ctm names an attributed X-CTM-Restart-Requester (the guard 409s an unattributed request)', () => {
  const fnIdx = SCRIPT.indexOf('restart_ctm() {');
  const curlIdx = SCRIPT.indexOf('curl -fsS -X POST "$restart_url"', fnIdx);
  assert.ok(fnIdx > 0, 'restart_ctm() present');
  assert.ok(curlIdx > fnIdx, 'restart_url curl call present inside restart_ctm()');
  const curlLineEnd = SCRIPT.indexOf('\n', curlIdx);
  const curlLine = SCRIPT.slice(curlIdx, curlLineEnd);
  assert.match(curlLine, /-H "X-CTM-Restart-Requester: ctm-update pid=\$\$ tty=no-tty"/);
});
