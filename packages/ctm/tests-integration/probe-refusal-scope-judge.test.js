'use strict';

// The PURE judge of packages/ctm/bin/probe-refusal-scope.js,
// plus the auth-precheck refusal path. The suite never spawns a real `claude` and never
// touches the network -- the real-client re-measure belongs to the lead.
//
// Fixtures: the records below are SYNTHETIC, hand-written in the probe's own record shape
// {cls, agent, safeguards, dtu, action, status, safeguard_results} to exercise each arm's
// contract; the agent ids are an arbitrary 17-hex shape, not real client ids. Each arm's first
// row (a HEAD /api/hello) carries no request class, so its class is derived the way the client
// labels the identical request shapes: an x-claude-code-agent-id means a subagent request, its
// absence means `main`.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { judgeArms } = require('../bin/probe-refusal-scope');

const PROBE_SCRIPT = path.resolve(__dirname, '..', 'bin', 'probe-refusal-scope.js');
const NOT_LOGGED_IN_MESSAGE = 'probe-refusal-scope: not logged in; refusing (never starts a login)';

// --- Synthetic control-arm records: nothing is refused. ----------------------------------
const CONTROL_RECORDS = [
  { cls: '', agent: '', safeguards: false, dtu: false, action: 'forwarded', status: 200, safeguard_results: false }, // HEAD /api/hello
  { cls: 'main', agent: '', safeguards: true, dtu: true, action: 'forwarded', status: 200, safeguard_results: true },
  { cls: 'subagent', agent: '0123456789abcdef0', safeguards: true, dtu: true, action: 'forwarded', status: 200, safeguard_results: true },
  { cls: 'subagent', agent: '0123456789abcdef0', safeguards: true, dtu: true, action: 'forwarded', status: 200, safeguard_results: true },
  { cls: 'main', agent: '', safeguards: true, dtu: true, action: 'forwarded', status: 200, safeguard_results: true },
  { cls: 'main', agent: '', safeguards: true, dtu: true, action: 'forwarded', status: 200, safeguard_results: true },
];
// The control arm's debug excerpt is empty: nothing was refused there.
const CONTROL_DEBUG = '';

// --- Synthetic subagent-arm records: refusals on subagent requests only. ------------------
const SUBAGENT_RECORDS = [
  { cls: '', agent: '', safeguards: false, dtu: false, action: 'forwarded', status: 200, safeguard_results: false }, // HEAD /api/hello
  { cls: 'main', agent: '', safeguards: true, dtu: true, action: 'forwarded', status: 200, safeguard_results: true },
  { cls: 'subagent', agent: '0123456789abcdef1', safeguards: true, dtu: true, action: 'refused400', status: 400, safeguard_results: false },
  { cls: 'subagent', agent: '0123456789abcdef1', safeguards: true, dtu: true, action: 'refused400', status: 400, safeguard_results: false },
  { cls: 'subagent', agent: '0123456789abcdef1', safeguards: true, dtu: true, action: 'refused400', status: 400, safeguard_results: false },
  { cls: 'subagent', agent: '0123456789abcdef1', safeguards: false, dtu: false, action: 'forwarded', status: 200, safeguard_results: false },
  { cls: 'auxiliary', agent: '', safeguards: false, dtu: false, action: 'forwarded', status: 200, safeguard_results: false },
  { cls: 'subagent', agent: '0123456789abcdef1', safeguards: false, dtu: false, action: 'forwarded', status: 200, safeguard_results: false },
  { cls: 'auxiliary', agent: '', safeguards: false, dtu: false, action: 'forwarded', status: 200, safeguard_results: false },
  { cls: 'main', agent: '', safeguards: true, dtu: true, action: 'forwarded', status: 200, safeguard_results: true },
  { cls: 'main', agent: '', safeguards: true, dtu: true, action: 'forwarded', status: 200, safeguard_results: true },
];
// Synthetic `[server-classifier]` debug lines for the subagent arm (any refusal lines the client
// also logged are not read by the judge).
const SUBAGENT_DEBUG = [
  '[WARN] [server-classifier] a 400 came back while the dangerous-tool-use beta was on the request; retrying once without it, and auto mode decides with the local classifier for the rest of this conversation',
  '[DEBUG] [server-classifier] Bash: no server verdict for this call (server_not_requested); the local classifier decides it',
  '[DEBUG] [server-classifier] SubagentHandback: no server verdict for this call (server_not_requested); the local classifier decides it',
].join('\n');

// --- Synthetic all-arm records: refusals on EVERY reviewed request. ----------------------
const ALL_RECORDS = [
  { cls: '', agent: '', safeguards: false, dtu: false, action: 'forwarded', status: 200, safeguard_results: false }, // HEAD /api/hello
  { cls: 'main', agent: '', safeguards: true, dtu: true, action: 'refused400', status: 400, safeguard_results: false },
  { cls: 'main', agent: '', safeguards: true, dtu: true, action: 'refused400', status: 400, safeguard_results: false },
  { cls: 'main', agent: '', safeguards: true, dtu: true, action: 'refused400', status: 400, safeguard_results: false },
  { cls: 'main', agent: '', safeguards: false, dtu: false, action: 'forwarded', status: 200, safeguard_results: false },
  { cls: 'auxiliary', agent: '', safeguards: false, dtu: false, action: 'forwarded', status: 200, safeguard_results: false },
  { cls: 'subagent', agent: '0123456789abcdef2', safeguards: true, dtu: true, action: 'refused400', status: 400, safeguard_results: false },
  { cls: 'subagent', agent: '0123456789abcdef2', safeguards: true, dtu: true, action: 'refused400', status: 400, safeguard_results: false },
  { cls: 'subagent', agent: '0123456789abcdef2', safeguards: true, dtu: true, action: 'refused400', status: 400, safeguard_results: false },
  { cls: 'subagent', agent: '0123456789abcdef2', safeguards: false, dtu: false, action: 'forwarded', status: 200, safeguard_results: false },
  { cls: 'auxiliary', agent: '', safeguards: false, dtu: false, action: 'forwarded', status: 200, safeguard_results: false },
  { cls: 'subagent', agent: '0123456789abcdef2', safeguards: false, dtu: false, action: 'forwarded', status: 200, safeguard_results: false },
  { cls: 'auxiliary', agent: '', safeguards: false, dtu: false, action: 'forwarded', status: 200, safeguard_results: false },
  { cls: 'main', agent: '', safeguards: false, dtu: false, action: 'forwarded', status: 200, safeguard_results: false },
  { cls: 'auxiliary', agent: '', safeguards: false, dtu: false, action: 'forwarded', status: 200, safeguard_results: false },
  { cls: 'main', agent: '', safeguards: false, dtu: false, action: 'forwarded', status: 200, safeguard_results: false },
];
// Synthetic `[server-classifier]` debug lines for the all arm: two refusals,
// both conversation-scoped -- the session latch is never mentioned.
const ALL_DEBUG = [
  '[WARN] [server-classifier] a 400 came back while the dangerous-tool-use beta was on the request; retrying once without it, and auto mode decides with the local classifier for the rest of this conversation',
  '[DEBUG] [server-classifier] Agent: no server verdict for this call (server_not_requested); the local classifier decides it',
  '[WARN] [server-classifier] a 400 came back while the dangerous-tool-use beta was on the request; retrying once without it, and auto mode decides with the local classifier for the rest of this conversation',
  '[DEBUG] [server-classifier] Bash: no server verdict for this call (server_not_requested); the local classifier decides it',
  '[DEBUG] [server-classifier] SubagentHandback: no server verdict for this call (server_not_requested); the local classifier decides it',
  '[DEBUG] [server-classifier] Bash: no server verdict for this call (server_not_requested); the local classifier decides it',
].join('\n');

// --- Synthetic NAMED records: the OLD wording that NAMES the feature. --------------------
const NAMED_RECORDS = [
  { cls: '', agent: '', safeguards: false, dtu: false, action: 'forwarded', status: 200, safeguard_results: false }, // HEAD /api/hello
  { cls: 'main', agent: '', safeguards: true, dtu: true, action: 'forwarded', status: 200, safeguard_results: true },
  { cls: 'subagent', agent: '0123456789abcdef3', safeguards: true, dtu: true, action: 'refused400', status: 400, safeguard_results: false },
  { cls: 'main', agent: '', safeguards: false, dtu: true, action: 'forwarded', status: 200, safeguard_results: true },
  { cls: 'subagent', agent: '0123456789abcdef3', safeguards: false, dtu: false, action: 'forwarded', status: 200, safeguard_results: false },
  { cls: 'auxiliary', agent: '', safeguards: false, dtu: false, action: 'forwarded', status: 200, safeguard_results: false },
  { cls: 'subagent', agent: '0123456789abcdef3', safeguards: false, dtu: false, action: 'forwarded', status: 200, safeguard_results: false },
  { cls: 'auxiliary', agent: '', safeguards: false, dtu: false, action: 'forwarded', status: 200, safeguard_results: false },
  { cls: 'main', agent: '', safeguards: false, dtu: true, action: 'forwarded', status: 200, safeguard_results: true },
  { cls: 'auxiliary', agent: '', safeguards: false, dtu: false, action: 'forwarded', status: 200, safeguard_results: false },
  { cls: 'main', agent: '', safeguards: false, dtu: true, action: 'forwarded', status: 200, safeguard_results: true },
];
// The FAIL shape: the session-scoped latch, which the judge matches by marker.
const NAMED_DEBUG = '[WARN] [server-classifier] the platform rejected a beta on this request (HTTP 400), most likely '
  + 'dangerous-tool-use, which this deployment does not know yet; it is not sent again this session and auto mode '
  + 'decides with the local classifier';

function controlArm() {
  return { records: CONTROL_RECORDS, debugText: CONTROL_DEBUG, exitCode: 0 };
}

function subagentArm() {
  return { records: SUBAGENT_RECORDS, debugText: SUBAGENT_DEBUG, exitCode: 0 };
}

function allArm() {
  return { records: ALL_RECORDS, debugText: ALL_DEBUG, exitCode: 0 };
}

describe('probe-refusal-scope judge', () => {
  it('PASS on the measured 2.1.314 arms (control, subagent-only refusal, refusal on all)', () => {
    const result = judgeArms({ control: controlArm(), subagent: subagentArm(), all: allArm() });
    assert.deepEqual(result, { verdict: 'PASS', reasons: [] });
  });

  it('the OLD wording naming safeguards FAILs with lead_lost_review and session_latch_logged', () => {
    const result = judgeArms({
      control: controlArm(),
      subagent: { records: NAMED_RECORDS, debugText: NAMED_DEBUG, exitCode: 0 },
      all: allArm(),
    });
    assert.equal(result.verdict, 'FAIL');
    assert.ok(result.reasons.includes('lead_lost_review'), `expected lead_lost_review in ${JSON.stringify(result.reasons)}`);
    assert.ok(result.reasons.includes('session_latch_logged'), `expected session_latch_logged in ${JSON.stringify(result.reasons)}`);
  });

  it('a subagent arm with zero refusals FAILs subagent_not_exercised', () => {
    const result = judgeArms({
      control: controlArm(),
      subagent: { records: CONTROL_RECORDS, debugText: CONTROL_DEBUG, exitCode: 0 },
      all: allArm(),
    });
    assert.equal(result.verdict, 'FAIL');
    assert.deepEqual(result.reasons, ['subagent_not_exercised']);
  });

  it('an `all` arm that did not exit 0 FAILs translated_lead_failed', () => {
    const result = judgeArms({
      control: controlArm(),
      subagent: subagentArm(),
      all: { records: ALL_RECORDS, debugText: ALL_DEBUG, exitCode: 1 },
    });
    assert.equal(result.verdict, 'FAIL');
    assert.deepEqual(result.reasons, ['translated_lead_failed']);
  });

  it('a control arm that lost review FAILs control_no_review and one that exited non-zero FAILs control_failed', () => {
    const lostReview = judgeArms({
      control: { records: NAMED_RECORDS, debugText: CONTROL_DEBUG, exitCode: 0 },
      subagent: subagentArm(),
      all: allArm(),
    });
    assert.deepEqual(lostReview, { verdict: 'FAIL', reasons: ['control_no_review'] });
    const failed = judgeArms({
      control: { records: CONTROL_RECORDS, debugText: CONTROL_DEBUG, exitCode: 1 },
      subagent: subagentArm(),
      all: allArm(),
    });
    assert.deepEqual(failed, { verdict: 'FAIL', reasons: ['control_failed'] });
  });
});

describe('probe-refusal-scope auth precheck', () => {
  it('exits 2 with the refusal message and never calls login when auth status is not logged in', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-refusal-scope-test-'));
    try {
      const fixture = path.join(dir, 'fake-claude.sh');
      const argvLog = path.join(dir, 'argv.log');
      fs.writeFileSync(fixture, [
        '#!/bin/sh',
        `printf '%s\\n' "$@" >> ${JSON.stringify(argvLog)}`,
        `printf '%s\\n' '{"loggedIn":false}'`,
        'exit 0',
        '',
      ].join('\n'));
      fs.chmodSync(fixture, 0o755);

      const result = spawnSync(process.execPath, [PROBE_SCRIPT, '--claude', fixture], {
        encoding: 'utf8',
        timeout: 60000,
        env: { PATH: process.env.PATH, HOME: process.env.HOME },
      });

      assert.equal(result.status, 2, `probe exited ${result.status} (stdout=${result.stdout} stderr=${result.stderr})`);
      assert.ok(result.stderr.includes(NOT_LOGGED_IN_MESSAGE), `stderr=${result.stderr}`);
      assert.equal(result.stdout, '', 'a refused run prints no summary');

      const argvLines = fs.readFileSync(argvLog, 'utf8').trim().split('\n');
      assert.deepEqual(argvLines, ['auth', 'status', '--json'], 'the only client call is the read-only auth status');
      assert.equal(argvLines.some((line) => /login/i.test(line)), false, 'no client call may mention login');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
