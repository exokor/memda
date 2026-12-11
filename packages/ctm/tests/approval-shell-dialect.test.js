'use strict';
// lib/approval-scope.js + lib/approval-clause-policy.js learned to read
// `ctx.dialect` ('bash' default | 'powershell') and `ctx.platform`. Nothing set
// the dialect yet, so on a real Windows host a PowerShell command was read as
// bash. This file pins the caller side: lib/approval-shell-dialect.js names the
// dialect from (toolName, agent, platform), and approval-agent.js stamps it onto
// every scope call, so a PowerShell (or win32-unknown-shell) command is never
// auto-approved — it becomes an owner ask with reason `powershell`.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { shellDialectFor, applyShellDialect } = require('../lib/approval-shell-dialect');

// ---------------------------------------------------------------------------
// shellDialectFor — the pure mapping.
// ---------------------------------------------------------------------------
describe('shellDialectFor maps tool + agent + platform to a dialect', () => {
  it("Claude's Bash tool is bash on linux, darwin and win32", () => {
    for (const platform of ['linux', 'darwin', 'win32']) {
      assert.equal(shellDialectFor({ toolName: 'Bash command', agent: 'claude-code', platform }), 'bash', platform);
      assert.equal(shellDialectFor({ toolName: 'Bash', agent: 'claude-code', platform }), 'bash', platform);
    }
  });

  it('a PowerShell tool is powershell on every platform', () => {
    for (const platform of ['linux', 'darwin', 'win32']) {
      assert.equal(shellDialectFor({ toolName: 'PowerShell', platform }), 'powershell', platform);
      assert.equal(shellDialectFor({ toolName: 'pwsh', platform }), 'powershell', platform);
    }
  });

  it('a Codex shell command on win32 is powershell, and bash on the POSIX platforms', () => {
    assert.equal(shellDialectFor({ toolName: 'Bash command', agent: 'codex', platform: 'win32' }), 'powershell');
    assert.equal(shellDialectFor({ toolName: 'Bash command', agent: 'codex', platform: 'linux' }), 'bash');
    assert.equal(shellDialectFor({ toolName: 'Bash command', agent: 'codex', platform: 'darwin' }), 'bash');
  });

  it('an unknown shell tool is bash on POSIX and powershell on win32 (fail closed)', () => {
    for (const toolName of ['Shell', 'Unknown', '']) {
      assert.equal(shellDialectFor({ toolName, platform: 'win32' }), 'powershell', `win32/${toolName}`);
      assert.equal(shellDialectFor({ toolName, platform: 'linux' }), 'bash', `linux/${toolName}`);
      assert.equal(shellDialectFor({ toolName, platform: 'darwin' }), 'bash', `darwin/${toolName}`);
    }
  });

  it('is total: no arguments, and a missing platform, never throw and read as bash', () => {
    assert.equal(shellDialectFor(), 'bash');
    assert.equal(shellDialectFor({}), 'bash');
    assert.equal(shellDialectFor({ toolName: 'Bash command' }), 'bash');
  });
});

// ---------------------------------------------------------------------------
// applyShellDialect — the copy-and-stamp the agent calls.
// ---------------------------------------------------------------------------
describe('applyShellDialect copies the context and stamps platform + dialect', () => {
  it('reads the platform from options.platform, then context.platform, then process.platform', () => {
    // An UNKNOWN tool name so the platform alone decides (rule 4 of shellDialectFor).
    assert.equal(applyShellDialect({ toolName: 'Shell' }, { platform: 'win32' }).dialect, 'powershell');
    assert.equal(applyShellDialect({ toolName: 'Shell', platform: 'win32' }).dialect, 'powershell');
    assert.equal(applyShellDialect({ toolName: 'Shell' }).platform, process.platform);
    assert.equal(applyShellDialect({ toolName: 'Shell' }).dialect, process.platform === 'win32' ? 'powershell' : 'bash');
  });

  it('reads the agent from options.provider, then context.providerId', () => {
    assert.equal(applyShellDialect({ toolName: 'Bash command' }, { platform: 'win32', provider: 'codex' }).dialect, 'powershell');
    assert.equal(applyShellDialect({ toolName: 'Bash command', providerId: 'codex', platform: 'win32' }).dialect, 'powershell');
    assert.equal(applyShellDialect({ toolName: 'Bash command', providerId: 'claude-code', platform: 'win32' }).dialect, 'bash');
  });

  it('never mutates the caller\'s object (provider evidence stays frozen)', () => {
    const original = { toolName: 'PowerShell', command: 'x' };
    const stamped = applyShellDialect(original, { platform: 'win32' });
    assert.deepStrictEqual(original, { toolName: 'PowerShell', command: 'x' });
    assert.notStrictEqual(stamped, original);
  });
});

// ---------------------------------------------------------------------------
// The decideApproval wiring. The db mock's shape is copied from
// tests/approval-protected-tier.test.js (override the require cache BEFORE
// approval-agent is loaded, restore it in after()).
// ---------------------------------------------------------------------------
const state = {
  settings: { approval_blocklist_enabled: false, auto_approval_verifier_enabled: false },
  permRules: [],
  approvalRules: [],
  decisionRows: [],
};
const mockDb = {
  getSetting: (key, def) => (key in state.settings ? state.settings[key] : def),
  listPermRules: () => state.permRules,
  findApprovalRuleBySignature: () => null,
  listApprovalRules: () => state.approvalRules,
  addApprovalDecision: (row) => { state.decisionRows.push(row); return state.decisionRows.length; },
  incrementApprovalRuleMatch: () => {},
};
const dbPath = require.resolve('../db');
const savedDbCache = require.cache[dbPath];
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: mockDb };

const { decideApproval } = require('../approval-agent');

let TMP = '';
let REPO = '';
before(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-dialect-'));
  REPO = path.join(TMP, 'repo');
  fs.mkdirSync(path.join(REPO, 'src'), { recursive: true });
});
after(() => {
  if (savedDbCache) require.cache[dbPath] = savedDbCache; else delete require.cache[dbPath];
  if (TMP) fs.rmSync(TMP, { recursive: true, force: true });
});

const session = () => ({ id: 'shell-dialect-session', cwd: REPO, title: 'shell dialect' });

describe('decideApproval reads the command in the tool\'s dialect', () => {
  const WRITE = 'echo hi > out.txt';

  it('control: the same write under the Bash tool on POSIX is auto-approved (unchanged)', async () => {
    const d = await decideApproval({ toolName: 'Bash command', command: WRITE, cwd: REPO }, session(), { platform: 'linux' });
    assert.equal(d.decision, 'allow');
    assert.notEqual(d.reasonCode, 'protected_path_write');
  });

  it('a PowerShell tool on win32 is NOT auto-approved, and the reason is powershell', async () => {
    const d = await decideApproval({ toolName: 'PowerShell', command: 'Set-Content out.txt hi', cwd: REPO }, session(), { platform: 'win32' });
    assert.equal(d.decision, 'ask');
    assert.equal(d.reasonCode, 'protected_path_write');
    assert.match(d.reason, /powershell/);
  });

  it('the same Bash-shaped write under a PowerShell tool is not auto-approved either (dialog is the tool\'s)', async () => {
    const d = await decideApproval({ toolName: 'PowerShell', command: WRITE, cwd: REPO }, session(), { platform: 'win32' });
    assert.equal(d.decision, 'ask');
    assert.equal(d.reasonCode, 'protected_path_write');
    assert.match(d.reason, /powershell/);
  });

  it('a Codex shell command on win32 is not auto-approved (provider rides in options.provider)', async () => {
    const d = await decideApproval({ toolName: 'Bash command', command: WRITE, cwd: REPO }, session(), { platform: 'win32', provider: 'codex' });
    assert.equal(d.decision, 'ask');
    assert.equal(d.reasonCode, 'protected_path_write');
    assert.match(d.reason, /powershell/);
  });

  it('does not leak dialect/platform into the caller\'s context (frozen evidence)', async () => {
    const ctx = { toolName: 'PowerShell', command: WRITE, cwd: REPO };
    await decideApproval(ctx, session(), { platform: 'win32' });
    assert.deepStrictEqual(Object.keys(ctx).sort(), ['command', 'cwd', 'toolName']);
  });
});
