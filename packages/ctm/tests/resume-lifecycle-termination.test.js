'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {
  resumeExitContext,
  sessionExitPersistenceDecision,
} = require('../lib/resume-admission');
// The runtime binds these at module scope in server/parts/32-resume-lifecycle.js; the vm
// context below stands in for that module scope, so it injects the same real functions.
const { detectClaudeStartupDialog, claudeStartupDialogPhrase } = require('../lib/input-readiness');

const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

function sliceFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `could not find ${name}`);
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  throw new Error(`unterminated function ${name}`);
}

function loadTerminate(overrides = {}) {
  const context = {
    module: { exports: null },
    Date,
    _resumeAttemptTracker: {
      get: () => ({ active: false, failures: 1, attempt: 1 }),
      fail: () => ({ active: false, failures: 1, attempt: 1 }),
    },
    getAgentCapabilities: () => ({ label: 'Claude' }),
    detectAgentType: () => 'claude',
    RESUME_VIEWPORT_READ_GUARD_ENABLED: false,
    markSessionResumeBlocked() {},
    recordSessionDiagnostic() {},
    broadcastToSession() {},
    errorSink: { report() {} },
    detectClaudeStartupDialog,
    claudeStartupDialogPhrase,
    _killSessionProcess: (s, reason) => { if (s) s._killReason = reason; s && s.ptyProcess && s.ptyProcess.kill(); },
    ...overrides,
  };
  vm.createContext(context);
  vm.runInContext(
    `${sliceFunction(server, '_resumeLifecycleFailureCopy')}\n`
      + `${sliceFunction(server, '_resumeLifecycleFailureWireCode')}\n`
      + `${sliceFunction(server, '_terminateResumeLifecycle')}\n`
      + 'module.exports = _terminateResumeLifecycle;',
    context,
  );
  return context.module.exports;
}

test('no-byte lifecycle enforcement preserves the resumable identity instead of impersonating user close', () => {
  let killed = 0;
  const blocked = [];
  const session = {
    id: 'resume-zero-byte',
    _launchPlanGeneration: 7,
    _resumeAgentType: 'claude',
    _resumeAttemptFailed: false,
    _intentionalKill: false,
    ptyProcess: { kill() { killed += 1; } },
  };
  const terminate = loadTerminate({
    markSessionResumeBlocked: (id, info) => blocked.push({ id, info }),
  });

  terminate(session, {
    reason: 'no_provider_output',
    at: 500,
    evidence: { viewport: '' },
  });

  assert.equal(killed, 1, 'the failed provider is still terminated');
  assert.equal(session._resumeAttemptFailed, true, 'the exit remains a failed-resume exit');
  assert.equal(
    session._intentionalKill,
    false,
    'a watchdog/system termination must not acquire explicit user-close authority',
  );
  assert.equal(blocked[0].info.code, 'resume_no_output');
  assert.deepEqual(sessionExitPersistenceDecision({
    intentionalKill: session._intentionalKill,
    exitCode: 0,
    isResumable: true,
    resumeContext: resumeExitContext(session),
  }), { action: 'defer', reason: 'resume-failure' });
});
