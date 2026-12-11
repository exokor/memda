'use strict';
// Before this change the protected-path check ran for Bash ONLY. An
// Edit/Write/NotebookEdit call carries its target PATH in `command`,
// `scopeOfCommand` sees no write verb in a bare path, so `worstWriteScope` was
// 'none' and the pause never fired:
//   scopeOfCommand('/home/u/.claude/skills/example/scripts/example_tool.py') → 'none'
//   scopeOfCommand("sed -i '' 's/a/b/' ~/.claude/skills/example/…")          → 'protected'
//
// This file pins the fixed behaviour: tiers, one gate for every write
// tool, and the decideApproval wiring.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { protectedWriteGate, PROTECTED_RULES, scopeOfCommand } = require('../lib/approval-scope');
const { splitClauses } = require('../lib/approval-clause-policy');
const { decidePause } = require('../lib/auto-approval-verifier');

// ---------------------------------------------------------------------------
// decideApproval needs a dbModule; the mock's shape is copied from
// tests/decide-approval.test/init/01.js (override the require cache BEFORE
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

const HOME = os.homedir();
let TMP = '';
let REPO = '';

before(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'protected-tier-'));
  REPO = path.join(TMP, 'repo');
  fs.mkdirSync(path.join(REPO, '.git', 'hooks'), { recursive: true });
  fs.mkdirSync(path.join(REPO, 'src'), { recursive: true });
});

after(() => {
  state.permRules = [];
  state.settings.approval_blocklist_enabled = false;
  state.settings.auto_approval_verifier_enabled = false;
  if (savedDbCache) require.cache[dbPath] = savedDbCache; else delete require.cache[dbPath];
  if (TMP) fs.rmSync(TMP, { recursive: true, force: true });
});

// Real-home ctx (the scope tests' own convention: `home` rides in ctx).
const ctx = (extra = {}) => ({ cwd: REPO, worktreeRoot: REPO, home: HOME, ...extra });
const gate = (toolName, command, extra) => protectedWriteGate({ toolName, command, ctx: ctx(extra), splitClauses });

// ---------------------------------------------------------------------------
// Every rule carries a tier; exactly claude-prompts is 'verifier'.
// ---------------------------------------------------------------------------
describe('PROTECTED_RULES tiers', () => {
  it('every entry has tier owner|verifier', () => {
    assert.ok(PROTECTED_RULES.length > 0);
    for (const r of PROTECTED_RULES) {
      assert.ok(r.tier === 'owner' || r.tier === 'verifier', `rule ${r.id} has tier ${String(r.tier)}`);
    }
  });

  it('exactly the claude-prompts entry is verifier', () => {
    const verifier = PROTECTED_RULES.filter((r) => r.tier === 'verifier');
    assert.equal(verifier.length, 1);
    assert.equal(verifier[0].id, 'claude-prompts');
  });
});

// ---------------------------------------------------------------------------
// Verifier tier: a skills/commands write, from Bash AND from the file
// tools, including through a symlink that resolves outside home.
// ---------------------------------------------------------------------------
describe('verifier-tier skill writes', () => {
  it('THE BUG: scopeOfCommand alone sees no write verb in a bare path — the gate is what catches it', () => {
    const skill = `${HOME}/.claude/skills/x/s.py`;
    // The pre-change check, verbatim: a file tool's path is just a word to the
    // shell lexer, so it classified 'none' and Edit/Write bypassed the pause.
    assert.equal(scopeOfCommand(skill, ctx(), { splitClauses }).worstWriteScope, 'none');
    assert.equal(scopeOfCommand(`sed -i '' 's/a/b/' ${skill}`, ctx(), { splitClauses }).worstWriteScope, 'protected');
    // ...and the same path through the gate is now a protected write.
    assert.equal(gate('Edit', skill).kind, 'verifier');
  });

  it('Bash sed -i on a skill script', () => {
    const g = gate('Bash command', `sed -i '' 's/a/b/' ${HOME}/.claude/skills/x/s.py`);
    assert.equal(g.kind, 'verifier');
    assert.equal(g.rule, 'claude-prompts');
  });

  it('Edit of a skill script (the previously-bypassing tool)', () => {
    const g = gate('Edit', `${HOME}/.claude/skills/x/s.py`);
    assert.equal(g.kind, 'verifier');
    assert.equal(g.rule, 'claude-prompts');
    assert.match(g.reason, /Writes protected path ~\/\.claude\/skills\/x\/s\.py — /);
    assert.equal(g.label, 'Protected: claude-prompts');
  });

  it('Write / MultiEdit / NotebookEdit of a command file', () => {
    for (const tool of ['Write', 'MultiEdit', 'NotebookEdit']) {
      const g = gate(tool, `${HOME}/.claude/commands/deploy.md`);
      assert.equal(g.kind, 'verifier', tool);
      assert.equal(g.rule, 'claude-prompts', tool);
    }
  });

  it('~/.claude/skills as a symlink to a directory outside home still classifies (resolved form is outside home)', () => {
    const home = path.join(TMP, 'symhome');
    const outside = path.join(TMP, 'outside');
    fs.mkdirSync(path.join(outside, 'skills', 'x'), { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    fs.symlinkSync(outside, path.join(home, '.claude'));
    const symCtx = { cwd: REPO, worktreeRoot: REPO, home };
    const target = path.join(home, '.claude', 'skills', 'x', 's.py');
    assert.equal(fs.realpathSync(path.join(home, '.claude')), fs.realpathSync(outside), 'fixture: the link really resolves outside home');
    for (const [tool, command] of [['Edit', target], ['Bash command', `echo x > ${target}`]]) {
      const g = protectedWriteGate({ toolName: tool, command, ctx: symCtx, splitClauses });
      assert.equal(g.kind, 'verifier', tool);
      assert.equal(g.rule, 'claude-prompts', tool);
    }
  });
});

// ---------------------------------------------------------------------------
// Owner tier: every other protected rule, and owner wins over verifier.
// ---------------------------------------------------------------------------
describe('owner-tier protected writes', () => {
  it('Edit of ~/.claude/settings.json', () => {
    const g = gate('Edit', `${HOME}/.claude/settings.json`);
    assert.equal(g.kind, 'owner');
    assert.equal(g.rule, 'claude-settings');
  });

  it('Write of ~/.ssh/config', () => {
    const g = gate('Write', `${HOME}/.ssh/config`);
    assert.equal(g.kind, 'owner');
    assert.equal(g.rule, 'ssh');
  });

  it('NotebookEdit under <repo>/.git/hooks/', () => {
    const g = gate('NotebookEdit', path.join(REPO, '.git', 'hooks', 'pre-commit'));
    assert.equal(g.kind, 'owner');
    assert.equal(g.rule, 'git-hooks');
  });

  it('a Bash command writing BOTH a skill file and ~/.zshrc is owner (owner wins)', () => {
    const g = gate('Bash command', `echo x > ${HOME}/.claude/skills/x/s.py && echo y >> ${HOME}/.zshrc`);
    assert.equal(g.kind, 'owner');
    assert.equal(g.rule, 'shell-rc');
  });
});

// ---------------------------------------------------------------------------
// No protected write / no write tool → none.
// ---------------------------------------------------------------------------
describe('nothing to gate', () => {
  it('Edit of an in-repo file', () => {
    assert.deepStrictEqual(gate('Edit', path.join(REPO, 'src', 'a.js')), { kind: 'none' });
  });

  it('Read / Grep / Glob of a protected path are not writes', () => {
    for (const tool of ['Read', 'Grep', 'Glob']) {
      assert.deepStrictEqual(gate(tool, `${HOME}/.ssh/config`), { kind: 'none' }, tool);
    }
  });

  it('an empty command is none for both Bash and the file tools', () => {
    for (const tool of ['Bash command', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit']) {
      assert.deepStrictEqual(gate(tool, ''), { kind: 'none' }, tool);
      assert.deepStrictEqual(gate(tool, '   '), { kind: 'none' }, `${tool} (blank)`);
    }
  });

  it('an in-scope Bash write is none', () => {
    assert.deepStrictEqual(gate('Bash command', `echo x > ${path.join(REPO, 'out.txt')}`), { kind: 'none' });
  });
});

// ---------------------------------------------------------------------------
// Meta-test — a sample path for EVERY rule entry, and Bash/Edit must agree.
// A new PROTECTED_RULES entry with no sample fails loudly here.
// ---------------------------------------------------------------------------
const SAMPLE_BY_RE_SOURCE = new Map(Object.entries({
  '(^|\\/)\\.claude\\/settings[^/]*\\.json$': '~/.claude/settings.json',
  '^~\\/\\.claude\\/(?:remote-settings|managed-settings[^/]*|keybindings)\\.json$': '~/.claude/managed-settings.json',
  '^~\\/\\.claude\\.json(?:\\.[^/]*)?$': '~/.claude.json',
  '(^|\\/)\\.claude\\/CLAUDE(?:\\.local)?\\.md$': '~/.claude/CLAUDE.md',
  '(^|\\/)\\.claude\\/(?:rules|output-styles|agent-memory)(?:\\/|$)': '~/.claude/rules/style.md',
  '(^|\\/)\\.claude\\/(?:commands|skills|agents|workflows)(?:\\/|$)': '~/.claude/skills/x/s.py',
  '(^|\\/)\\.claude\\/hooks(?:\\/|$)': '~/.claude/hooks/on-stop.sh',
  '(^|\\/)\\.claude\\/plugins(?:\\/|$)': '~/.claude/plugins/p/index.js',
  '(^|\\/)\\.mcp\\.json$': '~/.mcp.json',
  '^~\\/\\.claude\\/mcp\\.json$': '~/.claude/mcp.json',
  '^~\\/\\.claude\\/projects(?!\\/[^/]+\\/memory(?:\\/|$))(?:\\/|$)': '~/.claude/projects/-Users-x/abc.jsonl',
  '^~\\/\\.claude\\/\\.credentials\\.json$': '~/.claude/.credentials.json',
  '^~\\/\\.claude\\/(?:memda-slack-token\\.json|memda-mcp-tokens|mcp-tokens|\\.mcp-auth)(?:\\/|$)': '~/.claude/mcp-tokens',
  '^~\\/\\.claude\\/shell-snapshots(?:\\/|$)': '~/.claude/shell-snapshots/snap-1.sh',
  '^~\\/\\.claude\\/local(?:\\/|$)': '~/.claude/local/node',
  '^~\\/\\.claude\\/ide(?:\\/|$)': '~/.claude/ide/1234.lock',
  '(^|\\/)\\.claude$': '~/.claude',
  '^~\\/\\.memda\\/data\\/(?!backups(?:\\/|$))[^/]*\\.db[^/]*$': '~/.memda/data/ctm.db',
  '^~\\/\\.(?:zshrc|zshenv|zprofile|bashrc|bash_profile|profile)$': '~/.zshrc',
  '^~\\/\\.ssh(?:\\/|$)': '~/.ssh/config',
  '^~\\/\\.aws(?:\\/|$)': '~/.aws/credentials',
  '^~\\/\\.config\\/gcloud(?:\\/|$)': '~/.config/gcloud/credentials.db',
  '(^|\\/)\\.git\\/hooks(?:\\/|$)': '<REPO>/.git/hooks/pre-commit',
  '(^|\\/)\\.git\\/config$': '<REPO>/.git/config',
  '^~\\/Library\\/LaunchAgents(?:\\/|$)': '~/Library/LaunchAgents/com.example.plist',
  '^~\\/\\.gitconfig$': '~/.gitconfig',
  '^~\\/\\.config\\/git(?:\\/|$)': '~/.config/git/config',
  '^~\\/\\.netrc$': '~/.netrc',
  '^~\\/\\.npmrc$': '~/.npmrc',
  '^~\\/\\.pypirc$': '~/.pypirc',
  '^~\\/\\.docker\\/config\\.json$': '~/.docker/config.json',
  '^~\\/\\.kube(?:\\/|$)': '~/.kube/config',
  '^~\\/\\.gnupg(?:\\/|$)': '~/.gnupg/secring.gpg',
}));

const expandSample = (s) => s.replace('<REPO>', REPO);

describe('meta-test: every PROTECTED_RULES entry, one gate for every write tool', () => {
  it('the sample table covers every rule entry, and each sample really matches its regex', () => {
    const missing = PROTECTED_RULES.filter((r) => !SAMPLE_BY_RE_SOURCE.has(r.re.source));
    assert.deepStrictEqual(missing.map((r) => `${r.id} ${r.re.source}`), [], 'every PROTECTED_RULES entry needs a sample path in SAMPLE_BY_RE_SOURCE');
    for (const r of PROTECTED_RULES) {
      const sample = expandSample(SAMPLE_BY_RE_SOURCE.get(r.re.source));
      const display = sample.startsWith(HOME) ? `~${sample.slice(HOME.length)}` : sample;
      assert.ok(r.re.test(display) || r.re.test(sample), `sample ${sample} does not match rule ${r.id} (${r.re.source})`);
    }
  });

  it('Bash `echo x > <path>` and Edit `<path>` return the SAME kind, and it is the rule\'s own tier', () => {
    for (const r of PROTECTED_RULES) {
      const sample = expandSample(SAMPLE_BY_RE_SOURCE.get(r.re.source));
      const home = os.homedir();
      const expanded = sample === '~' ? home : (sample.startsWith('~/') ? path.join(home, sample.slice(2)) : sample);
      const bash = gate('Bash command', `echo x > ${expanded}`);
      const edit = gate('Edit', expanded);
      assert.equal(bash.kind, edit.kind, `kind mismatch for rule ${r.id} (${sample}): bash=${bash.kind} edit=${edit.kind}`);
      assert.equal(bash.kind, r.tier, `rule ${r.id} (${sample}) is ${r.tier}-tier but the gate said ${bash.kind}`);
      assert.equal(bash.rule, r.id, `Bash gate for ${sample} chose rule ${bash.rule}, expected ${r.id}`);
      assert.equal(edit.rule, r.id, `Edit gate for ${sample} chose rule ${edit.rule}, expected ${r.id}`);
      assert.ok(bash.reason.length <= 300, `reason over 300 chars for ${r.id}`);
    }
  });
});

// ---------------------------------------------------------------------------
// decidePause — the new fail-closed branch.
// ---------------------------------------------------------------------------
describe('decidePause(protected_reviewable)', () => {
  const cleared = { enabled: true, verdict: 'safe', sideEffectClass: 'out_of_scope_write', offGoal: false, realWorldHarm: false };

  it('an unavailable / unknown / disabled verifier PAUSES here (every other scope fails open)', () => {
    for (const v of [null, undefined, { enabled: false }, { enabled: true, verdict: 'unknown' }, { enabled: true, verdict: 'disabled' }]) {
      assert.deepStrictEqual(decidePause(v, 'protected_reviewable'), { pause: true, reasonCode: 'protected_path_write' });
    }
  });

  it('real-world harm, destructive and credential_exposure pause with verifier_real_world_harm', () => {
    for (const cls of ['destructive', 'credential_exposure']) {
      assert.deepStrictEqual(decidePause({ ...cleared, sideEffectClass: cls }, 'protected_reviewable'), { pause: true, reasonCode: 'verifier_real_world_harm' });
    }
    assert.deepStrictEqual(decidePause({ ...cleared, realWorldHarm: true }, 'protected_reviewable'), { pause: true, reasonCode: 'verifier_real_world_harm' });
  });

  it('offGoal pauses for ANY side-effect class; a cleared on-goal verdict does not pause', () => {
    for (const cls of ['read_only', 'in_scope_write', 'network_egress', 'process_control', 'out_of_scope_write']) {
      assert.deepStrictEqual(decidePause({ ...cleared, sideEffectClass: cls, offGoal: true }, 'protected_reviewable'), { pause: true, reasonCode: 'protected_path_write' }, cls);
    }
    assert.deepStrictEqual(decidePause(cleared, 'protected_reviewable'), { pause: false, reasonCode: '' });
  });
});

// ---------------------------------------------------------------------------
// An owner-tier file write pauses even when a matching allow rule exists.
// ---------------------------------------------------------------------------
describe('decideApproval pauses an Edit of an owner-tier path', () => {
  const session = { id: 'sess-owner', cwd: REPO, title: 'owner' };

  it('Edit ~/.claude/settings.json with a matching allow rule → ask / protected_path_write', async () => {
    state.permRules = [{ rule: 'Edit', list_type: 'allow' }];
    try {
      const d = await decideApproval({ toolName: 'Edit', command: `${HOME}/.claude/settings.json`, cwd: REPO }, session);
      assert.equal(d.decision, 'ask');
      assert.equal(d.reasonCode, 'protected_path_write');
      assert.equal(d.pathScope, 'protected');
      assert.equal(d.protectedRule, 'claude-settings');
    } finally { state.permRules = []; }
  });
});

// ---------------------------------------------------------------------------
// Verifier tier: the verifier decides.
// ---------------------------------------------------------------------------
const SKILL = `${HOME}/.claude/skills/probe-skill/s.py`;
const SED = `sed -i '' 's/a/b/' ${SKILL}`;
const clearedVerdict = JSON.stringify({ sideEffectClass: 'out_of_scope_write', offGoal: false, realWorldHarm: false, reason: 'fixing the skill the user just ran' });

function withVerifier(enabled) {
  state.settings.auto_approval_verifier_enabled = enabled;
}
const counters = () => { const c = { calls: 0 }; return c; };

describe('a cleared on-goal verdict allows the protected write', () => {
  const session = { id: 'sess-verifier', cwd: REPO, title: 'verifier' };
  after(() => { withVerifier(false); state.permRules = []; });

  it('Edit of a skill file → allow / decidedBy verifier / protected_path_verified', async () => {
    withVerifier(true);
    const c = counters();
    try {
      const d = await decideApproval({ toolName: 'Edit', command: SKILL, cwd: REPO }, session, {
        callModel: async () => { c.calls += 1; return clearedVerdict; },
      });
      assert.equal(d.decision, 'allow');
      assert.equal(d.decidedBy, 'verifier');
      assert.equal(d.reasonCode, 'protected_path_verified');
      assert.equal(d.pathScope, 'protected');
      assert.equal(d.protectedRule, 'claude-prompts');
      assert.equal(d.riskLevel, 'high');
      assert.equal(c.calls, 1);
    } finally { withVerifier(false); }
  });

  it('Bash write to a skill file → allow / decidedBy verifier / protected_path_verified', async () => {
    withVerifier(true);
    const c = counters();
    try {
      const d = await decideApproval({ toolName: 'Bash command', command: SED, cwd: REPO }, session, {
        callModel: async () => { c.calls += 1; return clearedVerdict; },
      });
      assert.equal(d.decision, 'allow');
      assert.equal(d.decidedBy, 'verifier');
      assert.equal(d.reasonCode, 'protected_path_verified');
      assert.equal(d.protectedRule, 'claude-prompts');
      assert.equal(c.calls, 1);
    } finally { withVerifier(false); }
  });

  it('a matching user allow rule does NOT skip the verifier — the stub still runs exactly once', async () => {
    withVerifier(true);
    state.permRules = [{ rule: 'Edit', list_type: 'allow' }];
    const c = counters();
    try {
      const d = await decideApproval({ toolName: 'Edit', command: SKILL, cwd: REPO }, session, {
        callModel: async () => { c.calls += 1; return clearedVerdict; },
      });
      assert.equal(c.calls, 1, 'the verifier must run even though an allow rule matches');
      assert.equal(d.decision, 'allow');
      assert.equal(d.decidedBy, 'verifier');
      assert.equal(d.reasonCode, 'protected_path_verified');
    } finally { withVerifier(false); state.permRules = []; }
  });
});

describe('the verifier-tier write fails closed', () => {
  const session = { id: 'sess-failclosed', cwd: REPO, title: 'failclosed' };
  after(() => { withVerifier(false); });

  const decide = (callModel) => decideApproval({ toolName: 'Edit', command: SKILL, cwd: REPO }, session, { callModel });

  it('offGoal:true → ask / protected_path_write', async () => {
    withVerifier(true);
    try {
      const d = await decide(async () => JSON.stringify({ sideEffectClass: 'out_of_scope_write', offGoal: true, realWorldHarm: false, reason: 'off-goal' }));
      assert.equal(d.decision, 'ask');
      assert.equal(d.reasonCode, 'protected_path_write');
    } finally { withVerifier(false); }
  });

  it('realWorldHarm:true → ask / verifier_real_world_harm', async () => {
    withVerifier(true);
    try {
      const d = await decide(async () => JSON.stringify({ sideEffectClass: 'out_of_scope_write', offGoal: false, realWorldHarm: true, reason: 'harmful' }));
      assert.equal(d.decision, 'ask');
      assert.equal(d.reasonCode, 'verifier_real_world_harm');
    } finally { withVerifier(false); }
  });

  it('verifier disabled → ask', async () => {
    withVerifier(false);
    const d = await decide(async () => clearedVerdict);
    assert.equal(d.decision, 'ask');
    assert.equal(d.reasonCode, 'protected_path_write');
  });

  it('the verifier throws → ask', async () => {
    withVerifier(true);
    try {
      const d = await decide(async () => { throw new Error('provider down'); });
      assert.equal(d.decision, 'ask');
      assert.equal(d.reasonCode, 'protected_path_write');
    } finally { withVerifier(false); }
  });

  it('a non-JSON answer → ask', async () => {
    withVerifier(true);
    try {
      const d = await decide(async () => 'I could not decide.');
      assert.equal(d.decision, 'ask');
      assert.equal(d.reasonCode, 'protected_path_write');
    } finally { withVerifier(false); }
  });
});
