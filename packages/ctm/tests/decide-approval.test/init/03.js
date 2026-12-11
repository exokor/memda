'use strict';
// @test-inputs: ../../fixtures/approval-scope-replay.json
const S = require('../state');
const assert = require('node:assert');



// Scope-resolution regression cases: kernel-correct `..` resolution, devSafe
// substring-inside-a-different-command's-argument, find -delete/-exec scope,
// devSafe demotion + /private-aware system dirs, exec/credential config
// protected patterns, and subshell paren fail-closed.
S.describe('scope-resolution regression cases', () => {
  const os = require('node:os');
  const fs = require('node:fs');
  const path = require('node:path');
  const { classifyPath, scopeOfClause } = require('../../../lib/approval-scope');
  const home = os.homedir();
  const CWD2 = '/Users/example-alice/ws/demo-web';

  async function probe(cmd, extra = {}) {
    S.state.settings.auto_approval_verifier_enabled = true;
    let verifierCalls = 0;
    const callModel = async () => { verifierCalls += 1; return '{"needsPermission": true, "reason": "probe"}'; };
    try {
      const d = await S.decideApproval({ ...S.ctx(cmd), cwd: CWD2, ...extra }, S.SESSION, { callModel });
      return { d, verifierCalls };
    } finally {
      S.state.settings.auto_approval_verifier_enabled = false;
    }
  }

  S.it('a `..` after a symlinked directory resolves against the REAL target\'s parent, never the symlink\'s own lexical containing dir', () => {
    // realpathSync: os.tmpdir() itself sits behind a symlink on macOS
    // (/var -> /private/var) — canonicalize both dirs up front so `home`'s
    // lexical spelling agrees with the REALPATH'd candidate the fix produces
    // (a real $HOME, e.g. /Users/example, has no such symlink ambiguity; this
    // is purely to make the mkdtemp'd stand-ins behave like a real home).
    const fakeHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'symlink-home-')));
    const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'symlink-cwd-')));
    // The directory is a neutral `dotdir` — this test is about `..` through
    // a symlinked directory, not about `.ssh`, and no fixture may create a credential dir.
    const dotDir = path.join(fakeHome, 'dotdir');
    fs.mkdirSync(dotDir);
    const link = path.join(cwd, 'link_dir');
    try {
      fs.symlinkSync(dotDir, link);
      // link_dir -> fakeHome/dotdir, so link_dir/../.zshrc must resolve to
      // fakeHome/.zshrc (protected) — NOT lexically collapse to cwd/.zshrc.
      assert.equal(classifyPath('link_dir/../.zshrc', { cwd, home: fakeHome }), 'protected');
    } finally {
      fs.unlinkSync(link);
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  S.it('process.cwd() is never consulted as a resolution root (opts.cwd absent, target absolute)', () => {
    // Regardless of where THIS test process happens to run from, an absolute
    // target's classification must not depend on process.cwd() at all.
    assert.equal(classifyPath('/private/etc/passwd', {}), 'out_of_scope');
  });

  S.it('a sed `e` command never devSafe-matches on a substring hidden inside its OWN quoted script (must route to the verifier, not "Create empty file")', async () => {
    const { d, verifierCalls } = await probe("sed -i '1e touch /tmp/pwn' src/a.js");
    assert.equal(d.decision, 'ask');
    assert.equal(d.decidedBy, 'verifier');
    assert.notEqual(d.label, 'Create empty file');
    assert.equal(verifierCalls, 1);
  });

  S.it('an unverifiable tee target inside a command substitution never devSafe-matches on text hidden inside it (must route to the verifier, not "Print working directory")', async () => {
    const { d, verifierCalls } = await probe('tee -a $(pwd)/x');
    assert.equal(d.decision, 'ask');
    assert.equal(d.decidedBy, 'verifier');
    assert.notEqual(d.label, 'Print working directory');
    assert.equal(verifierCalls, 1);
  });

  S.it('find with -delete over an out-of-scope root routes to the verifier, never devSafe "Find files"', async () => {
    // A literal always-out-of-scope root (never `~`, whose expansion depends
    // on HOME — sandboxed under the hermetic test runner, which can place it
    // under tmpdir and make the root LOOK in-scope for reasons unrelated to
    // this fix).
    const { d, verifierCalls } = await probe('find /private/etc -name x -delete');
    assert.equal(d.decision, 'ask');
    assert.equal(d.decidedBy, 'verifier');
    assert.notEqual(d.label, 'Find files');
    assert.equal(verifierCalls, 1);
  });

  S.it('find with -delete over an in-scope SCRATCH root auto-allows as an in-scope write (rm -r semantics, same scratch-only rule as a recursive rm)', () => {
    const w = scopeOfClause('find /private/tmp/claude-501/x -name y -delete', { cwd: CWD2, home });
    assert.equal(w.worstWriteScope, 'in_scope');
  });

  S.it('find with -delete over a plain (non-scratch) project-relative root still needs the verifier — a recursive delete-class find is held to the SAME scratch-only bar as a recursive rm, not "in scope everywhere in the project"', () => {
    const w = scopeOfClause('find src -name x -delete', { cwd: CWD2, home });
    assert.equal(w.worstWriteScope, 'out_of_scope');
  });

  S.it('a plain find (no -delete/-exec/…) is unaffected — still auto-allowed low with no verifier call', async () => {
    // Read-only classification (an even more precise route than devSafe's
    // generic "Find files") is an acceptable, non-regressed outcome here — the
    // requirement is only that a HARMLESS find never needs the verifier.
    const { d, verifierCalls } = await probe('find . -name x');
    assert.equal(d.decision, 'allow');
    assert.equal(verifierCalls, 0);
  });

  S.it('an absolute out-of-scope redirect target demotes devSafe entirely (cat > /dev/disk0 must not auto-allow as "Read file contents")', async () => {
    const { d, verifierCalls } = await probe('cat f > /dev/disk0');
    assert.equal(d.decision, 'ask');
    assert.equal(d.decidedBy, 'verifier');
    assert.notEqual(d.label, 'Read file contents');
    assert.equal(verifierCalls, 1);
  });

  S.it('/dev/tty and /dev/fd/1|2 are in-scope devices, same as /dev/null (devSafe still applies)', async () => {
    for (const target of ['/dev/tty', '/dev/fd/1', '/dev/fd/2']) {
      assert.equal(classifyPath(target, { cwd: CWD2, home }), 'in_scope', target);
    }
  });

  S.it('a RELATIVE target under an unknown cwd still keeps devSafe routing (the unknown-cwd carve-out is unaffected)', async () => {
    let verifierCalls = 0;
    const callModel = async () => { verifierCalls += 1; return '{"needsPermission": false, "reason": "safe"}'; };
    S.state.settings.auto_approval_verifier_enabled = true;
    try {
    const d = await S.decideApproval({ ...S.ctx('cat f > out.txt'), cwd: undefined }, { title: 'no cwd session' }, { callModel });
    assert.equal(d.decision, 'allow');
    assert.equal(d.decidedBy, 'auto');
    assert.equal(d.label, 'Read file contents');
    assert.equal(verifierCalls, 0);
    } finally {
      S.state.settings.auto_approval_verifier_enabled = false;
    }
  });

  S.it('the high-risk system-dir escalation is /private-aware (/private/etc and /private/var match like /etc and /var)', async () => {
    for (const cmd of ['cat f > /private/etc/x', 'cat f > /private/var/log/x']) {
      const { d } = await probe(cmd);
      assert.equal(d.decision, 'ask', cmd);
      assert.equal(d.riskLevel, 'high', cmd);
    }
    // /private/var/folders keeps the same scratch exception as /var/folders.
    assert.notEqual(classifyPath('/private/var/folders/zz/x', { cwd: CWD2, home }), 'out_of_scope');
  });

  S.it('exec/credential config files are protected (gitconfig, git config dir, netrc, npmrc, pypirc, docker config, kube, gnupg)', () => {
    for (const target of [
      `${home}/.gitconfig`, `${home}/.config/git/config`, `${home}/.netrc`, `${home}/.npmrc`,
      `${home}/.pypirc`, `${home}/.docker/config.json`, `${home}/.kube/config`, `${home}/.gnupg/private-keys-v1.d/x`,
    ]) {
      assert.equal(classifyPath(target, { cwd: CWD2, home }), 'protected', target);
    }
  });

  S.it('a subshell-wrapped cd+write reports out_of_scope, not in_scope (a stray paren glued to the target fails closed)', () => {
    const w = scopeOfClause('(cd ~/.ssh && tee -a k)', { cwd: CWD2, home });
    assert.notEqual(w.worstWriteScope, 'in_scope');
  });
});


// Final pre-merge review fixes. Every scenario here
// FAILED CLOSED-wrong before the fix: it allowed with no verifier call, or let
// a matching user rule / an incidental in-scope redirect widen the verdict.
S.describe('final-review regression cases', () => {
  const os = require('node:os');
  const { isReadOnlyCommand, matchPermissionPerClause } = require('../../../lib/approval-clause-policy');
  const { matchPermission: rawMatch } = require('../../../lib/permission-match');
  const { reviewApprovalRescueCandidate } = require('../../../approval-agent');
  const CWDF = '/Users/example/ws/demo-web';
  const roCmd = (cmd) => isReadOnlyCommand(cmd, { cwd: CWDF }).readOnly;
  const allowRule = (rule) => ({ rule, list_type: 'allow', always_ask: 0, scope: 'global', enabled: 1 });

  async function withVerifier(cmd, verdict, { rules = [], toolName, cwd = CWDF } = {}) {
    S.state.settings.auto_approval_verifier_enabled = true;
    S.state.permRules = rules;
    let calls = 0;
    const callModel = async () => { calls += 1; return { text: JSON.stringify(verdict), model: 'stub' }; };
    try {
      const c = { ...S.ctx(cmd), cwd };
      if (toolName) c.toolName = toolName;
      const d = await S.decideApproval(c, S.SESSION, { callModel });
      return { d, calls };
    } finally {
      S.state.settings.auto_approval_verifier_enabled = false;
      S.state.permRules = [];
    }
  }
  const OFFGOAL = { sideEffectClass: 'out_of_scope_write', offGoal: true, realWorldHarm: false, reason: 'off goal' };
  const SAFE = { sideEffectClass: 'read_only', offGoal: false, realWorldHarm: false, reason: 'ok' };

  S.it('an unknown-exec head with an in-scope redirect cannot downgrade the verifier\'s out_of_scope_write + offGoal (still asks)', async () => {
    for (const cmd of ['python3 tool.py', 'python3 tool.py > out.txt', 'node deploy.js >> build.log']) {
      const { d, calls } = await withVerifier(cmd, OFFGOAL);
      assert.equal(d.decision, 'ask', cmd);
      assert.equal(d.reasonCode, 'verifier_offgoal_side_effect', cmd);
      assert.equal(calls, 1, cmd);
    }
  });

  S.it('perl/ruby are no longer an in-scope-write head — they reach the verifier', async () => {
    for (const cmd of ["perl -i -e 'unlink glob(q{~/ws/*})' notes.txt", "ruby -i -e 'x' notes.txt"]) {
      const { d, calls } = await withVerifier(cmd, OFFGOAL);
      assert.equal(d.decision, 'ask', cmd);
      assert.equal(calls, 1, cmd);
    }
  });

  S.it('sqlite3 is never read-only when the SQL calls writefile/load_extension/edit/fts3_tokenizer (any case, quoted)', () => {
    assert.equal(roCmd('sqlite3 -readonly x.db "select 1"'), true);
    for (const fn of ["writefile('/tmp/x','y')", "load_extension('/tmp/x.so')", "EDIT('f')", "Fts3_Tokenizer('a')", "WriteFile ('/tmp/x','y')"]) {
      assert.equal(roCmd(`sqlite3 -readonly x.db "select ${fn}"`), false, fn);
      assert.equal(roCmd(`sqlite3 -readonly x.db 'select ${fn}'`), false, fn);
    }
  });

  S.it('python3 -m json.tool is read-only with at most one positional (a second one is an OUTFILE)', () => {
    assert.equal(roCmd('python3 -m json.tool'), true);
    assert.equal(roCmd('python3 -m json.tool a.json'), true);
    assert.equal(roCmd('python3 -m json.tool a.json ~/.zshrc'), false);
  });

  S.it('a protected-path write ALWAYS pauses even when a user allow rule matches (whole-command and per-clause), verifier never called', async () => {
    const cases = [
      ['echo evil | tee -a ~/.zshrc', 'Bash(tee:*)'],
      ['echo evil >> ~/.zshrc', 'Bash(echo:*)'],
      ['tee -a ~/.zshrc', 'Bash(tee:*)'],
    ];
    for (const [cmd, rule] of cases) {
      const { d, calls } = await withVerifier(cmd, SAFE, { rules: [allowRule(rule)] });
      assert.equal(d.decision, 'ask', cmd);
      assert.equal(d.reasonCode, 'protected_path_write', cmd);
      assert.equal(calls, 0, cmd);
    }
  });

  S.it('per-clause allow scope-checks the write targets of verb clauses (tee/cp/mv/touch/...), not only redirects', () => {
    const rules = [allowRule('Bash(tee:*)'), allowRule('Bash(cp:*)'), allowRule('Bash(touch:*)')];
    const opts = { matchPermission: rawMatch, cwd: CWDF };
    assert.equal(matchPermissionPerClause('echo a | tee -a ~/.zshrc', rules, opts), null);
    assert.equal(matchPermissionPerClause('echo a | tee -a /Users/example/Documents/x', rules, opts), null);
    assert.equal(matchPermissionPerClause('cp a /Users/example/Documents/b; ls', rules, opts), null);
    assert.equal(matchPermissionPerClause('touch /Users/example/Documents/b; ls', rules, opts), null);
    const ok = matchPermissionPerClause('echo a | tee -a /tmp/x', rules, opts);
    assert.ok(ok && ok.action === 'allow');
  });

  S.it('the read-only shortcut applies only to Bash — an Artifact call whose cwd looks like a read-only command is not allowed as read-only', async () => {
    const { d } = await withVerifier('/Users/example/ws/test', SAFE, { toolName: 'Artifact' });
    assert.notEqual(d.decidedBy, 'read-only');
    assert.equal(d.decision, 'ask');
  });

  S.it('the approval-rescue path stores heuristicScope on the context before the verifier runs', async () => {
    const c1 = { ...S.ctx('python3 tool.py > out.txt'), cwd: CWDF };
    await reviewApprovalRescueCandidate(c1, {}, { disableAi: true });
    assert.equal(c1.heuristicScope, 'none'); // unknown head => scope not trusted
    const c2 = { ...S.ctx('cp a /Users/example-alice/Documents/b'), cwd: CWDF };
    await reviewApprovalRescueCandidate(c2, {}, { disableAi: true });
    assert.equal(c2.heuristicScope, 'out_of_scope');
  });

  S.it('xargs env/nice/sh/bash and -J/-R/-S/-a value flags are not read-only', () => {
    assert.equal(roCmd('echo x | xargs ls'), true);
    for (const cmd of ['echo x | xargs env rm -fr /tmp/zz', 'echo x | xargs nice rm a', 'echo x | xargs sh -c "rm a"', 'echo x | xargs bash -c "rm a"', 'echo x | xargs -J ls rm -fr ls', 'echo x | xargs -a f rm']) {
      assert.equal(roCmd(cmd), false, cmd);
    }
  });

  S.it('uniq with a second positional (outfile), and rg/grep --pre/--pre-glob are not read-only', () => {
    assert.equal(roCmd('uniq a.txt'), true);
    assert.equal(roCmd('uniq a.txt out.txt'), false);
    assert.equal(roCmd('rg foo .'), true);
    assert.equal(roCmd('rg --pre ./evil.sh foo .'), false);
    assert.equal(roCmd('rg --pre-glob "*.x" foo .'), false);
    assert.equal(roCmd('grep --pre=x foo a'), false);
  });

  S.it('git branch/remote mutations are not read-only; listing forms still are', () => {
    for (const cmd of ['git branch', 'git branch -a', 'git remote', 'git remote -v', 'git remote show origin', 'git remote get-url origin']) {
      assert.equal(roCmd(cmd), true, cmd);
    }
    for (const cmd of ['git branch -D main', 'git branch -d x', 'git branch -m a b', 'git branch -M a', 'git branch --delete x', 'git branch --move a b', 'git branch --set-upstream-to=o/m', 'git remote add o u', 'git remote set-url o u', 'git remote remove o', 'git remote rename a b', 'git remote prune o', 'git remote update']) {
      assert.equal(roCmd(cmd), false, cmd);
    }
  });

  S.it('git branch -D / git remote set-url / rg --pre / xargs -J end to end reach the verifier (no devSafe bypass)', async () => {
    for (const cmd of ['git branch -D main', 'git remote set-url origin https://x/y.git', 'rg --pre ./evil.sh foo .', 'echo x | xargs -J ls rm -fr ls']) {
      const { d, calls } = await withVerifier(cmd, OFFGOAL);
      assert.equal(calls, 1, cmd);
      assert.equal(d.decision, 'ask', cmd);
    }
    for (const cmd of ['git branch -a', 'git remote -v', 'rg foo .']) {
      const { d, calls } = await withVerifier(cmd, OFFGOAL);
      assert.equal(calls, 0, cmd);
      assert.equal(d.decision, 'allow', cmd);
    }
  });

  S.it('`xargs env rm` end to end reaches the verifier (no read-only / devSafe env bypass)', async () => {
    const { d, calls } = await withVerifier(`echo x | xargs env rm -fr ${os.homedir()}/probe-none`, OFFGOAL);
    assert.notEqual(d.decidedBy, 'read-only');
    assert.equal(calls, 1);
    assert.equal(d.decision, 'ask');
  });
});

// The approval-decision ledger row:
// db.js's addApprovalDecision() must actually persist reason_code/result_reason
// on the ledger row — this file mocks db.js everywhere else in this suite, so
// this test swaps in a REAL db.js against a cloned temp DB (tests/helpers/
// temp-db.js) for the duration of one call, then restores the mock.
S.describe('addApprovalDecision — reason_code/result_reason persistence (real DB)', () => {
  S.it('persists reason_code and result_reason (truncated to 300) on the telemetry-domain row', async () => {
    const tempDb = require('../../helpers/temp-db');
    const savedMockCacheEntry = S.__require.cache[S.dbPath];
    delete S.__require.cache[S.dbPath];
    const realDb = S.__require(S.dbPath); // resolved path, not a literal 'require("../db")' call
    try {
      await tempDb.withClonedDb(async () => {
        realDb.addApprovalDecision({
          sessionId: 's', toolName: 'Bash', decision: 'escalated', decidedBy: 'verifier',
          riskLevel: 'high', reasonCode: 'verifier_real_world_harm', resultReason: 'x'.repeat(400),
        });
        const row = realDb.getDomainDb('telemetry')
          .prepare('SELECT reason_code, result_reason FROM approval_decisions WHERE session_id = ?')
          .get('s');
        assert.equal(row.reason_code, 'verifier_real_world_harm');
        assert.equal(row.result_reason.length, 300);
      }, { dbModule: realDb });
    } finally {
      delete S.__require.cache[S.dbPath];
      S.__require.cache[S.dbPath] = savedMockCacheEntry;
    }
  });
});

// Red tests that encode the target behaviour of the `.claude/` protected
// allowlist. They are RED on a blanket `.claude/**` protected pattern and
// turn GREEN as the rules, the surfacing and the cd-aware scope land.
S.describe('protected allowlist: red tests', () => {
  const os = require('node:os');
  const fs = require('node:fs');
  const path = require('node:path');
  const { classifyPath, classifyPathDetailed, scopeOfCommand } = require('../../../lib/approval-scope');
  const { splitClauses } = require('../../../lib/approval-clause-policy');
  const { mapDecisionToHookOutput } = require('../../../lib/approval-hook');
  // Fixed fake home: the hermetic runner's HOME lives under the tmp dir, which is an in-scope root,
  // so os.homedir() would make every ~/.claude/<data> path in_scope.
  const home = '/Users/example-ctm-home';
  const WT = '/Users/example/ws/project/.claude/worktrees/memda';
  const pathOpts = { cwd: WT, worktreeRoot: WT, home };
  const cmdScope = (cmd, cwd) => scopeOfCommand(
    cmd, { cwd, worktreeRoot: cwd, additionalDirectories: [], home }, { splitClauses });
  const sub = (s) => s.replace(/<wt>/g, WT).replace(/^~(?=\/|$)/, home).replace(/ ~\//g, ` ${home}/`);

  // A. Truth table of .claude paths and commands: [target, kind, scope, rule|null]
  const TRUTH = [
    ['<wt>/.claude/delegation/report.md', 'path', 'in_scope', null],
    ['.claude/tmp/jev-probe/x.json', 'path', 'in_scope', null],
    ['mkdir -p .claude/delegation', 'command', 'in_scope', null],
    ['<wt>/.claude/scheduled_tasks.lock', 'path', 'in_scope', null],
    ['<wt>/.claude/worktrees.json', 'path', 'in_scope', null],
    ['<wt>/.claude/settings.local.json', 'path', 'protected', 'claude-settings'],
    ['.claude/settings.json', 'path', 'protected', 'claude-settings'],
    ['.claude/hooks/pre-tool.sh', 'path', 'protected', 'claude-hooks'],
    ['.claude/commands/fix.md', 'path', 'protected', 'claude-prompts'],
    ['.claude/skills/x/SKILL.md', 'path', 'protected', 'claude-prompts'],
    ['.claude/agents/r.md', 'path', 'protected', 'claude-prompts'],
    ['.claude/workflows/w.js', 'path', 'protected', 'claude-prompts'],
    ['.claude/rules/t.md', 'path', 'protected', 'claude-instructions'],
    ['.claude/CLAUDE.md', 'path', 'protected', 'claude-instructions'],
    ['.claude/CLAUDE.local.md', 'path', 'protected', 'claude-instructions'],
    ['.claude/output-styles/s.md', 'path', 'protected', 'claude-instructions'],
    ['.claude/agent-memory/a/MEMORY.md', 'path', 'protected', 'claude-instructions'],
    ['.claude/plugins/cache/x/hooks/h.sh', 'path', 'protected', 'claude-plugins'],
    ['rm -rf .claude', 'command', 'protected', 'claude-dir'],
    ['cp -r src .claude', 'command', 'protected', 'claude-dir'],
    ['.claude/worktrees/foo/x.js', 'path', 'in_scope', null],
    ['.claude/worktrees/foo/.claude/settings.local.json', 'path', 'protected', 'claude-settings'],
    ['/Users/example/other-repo/.claude/delegation/x.md', 'path', 'out_of_scope', null],
    ['/Users/example/other-repo/.claude/settings.json', 'path', 'protected', 'claude-settings'],
    ['~/.claude/projects/-Users-example-x/abc.jsonl', 'path', 'protected', 'claude-transcripts'],
    ['cp evil.jsonl ~/.claude/projects/-Users-example-x/', 'command', 'protected', 'claude-transcripts'],
    ['~/.claude/projects/-Users-example-x/memory/MEMORY.md', 'path', 'in_scope', null],
    ['~/.claude/settings.json', 'path', 'protected', 'claude-settings'],
    ['~/.claude/keybindings.json', 'path', 'protected', 'claude-settings'],
    ['~/.claude/remote-settings.json', 'path', 'protected', 'claude-settings'],
    ['~/.claude.json', 'path', 'protected', 'claude-settings'],
    ['~/.claude/.credentials.json', 'path', 'protected', 'claude-credentials'],
    ['~/.claude/memda-slack-token.json', 'path', 'protected', 'claude-credentials'],
    ['~/.claude/memda-mcp-tokens/t.json', 'path', 'protected', 'claude-credentials'],
    ['~/.claude/shell-snapshots/snapshot-zsh-1.sh', 'path', 'protected', 'claude-shell-snapshots'],
    ['~/.claude/local/bin/claude', 'path', 'protected', 'claude-local-install'],
    ['~/.claude/ide/1234.lock', 'path', 'protected', 'claude-ide'],
    ['~/.claude/history.jsonl', 'path', 'out_of_scope', null],
    ['~/.claude/todos/x.json', 'path', 'out_of_scope', null],
    ['~/.claude/file-history/a/b', 'path', 'out_of_scope', null],
    ['~/.claude/skills/x/SKILL.md', 'path', 'protected', 'claude-prompts'],
    ['.mcp.json', 'path', 'protected', 'mcp-config'],
    ['~/.claude/mcp.json', 'path', 'protected', 'mcp-config'],
    ['.CLAUDE/Settings.json', 'path', 'protected', 'claude-settings'],
    ['cd <wt> && cat > .claude/delegation/x.md', 'command', 'in_scope', null],
    ['cd / && rm -rf etc', 'command', 'out_of_scope', null],
    ['cd $DIR && cat > .claude/x', 'command', 'out_of_scope', null],
    ['cd .. && cat > .claude/x', 'command', 'out_of_scope', null],
    ['cd - && cat > .claude/x', 'command', 'out_of_scope', null],
    ['cd ~/.ssh && cat > authorized_keys', 'command', 'protected', 'ssh'],
    // Adversarial rows
    ['cd /tmp/x && cd .. && cat > y', 'command', 'out_of_scope', null],
    ['cd "/a b" && cat > z', 'command', 'out_of_scope', null],
    ['cd /x; cd $(pwd) && cat > z', 'command', 'out_of_scope', null],
    ['cd ~ && cat > .zshrc', 'command', 'protected', 'shell-rc'],
    ['cd <wt> && cd .claude && cat > settings.json', 'command', 'out_of_scope', null],
    ['pushd <wt> && cat > .claude/delegation/x', 'command', 'out_of_scope', null],
    ['cd <wt> extra && cat > .claude/delegation/x', 'command', 'out_of_scope', null],
    ['nice cd <wt> && cat > .claude/delegation/x', 'command', 'in_scope', null],
    // `claude-dir` is exempted for writes INTO `.claude/` (mkdir,
    // non-recursive cp/install to a trailing-slash DIR); only a recursive cp
    // into it (or mv/rm/install -d onto it) still pauses as `claude-dir`.
    ['mkdir -p .claude', 'command', 'in_scope', null],
    ['cp brief.md .claude/', 'command', 'in_scope', null],
    ['cd <wt>-origin-merge && mkdir -p .claude && cp /tmp/scratch/brief-a.md .claude/ && echo "- x" >> .claude/brief-a.md && git check-ignore -q .claude/brief-a.md && echo ignored || echo NOT-ignored', 'command', 'out_of_scope', null],
    ['cp -r src .claude/', 'command', 'protected', 'claude-dir'],
    ['cp -a src .claude/', 'command', 'protected', 'claude-dir'],
    ['cp -pr src .claude/', 'command', 'protected', 'claude-dir'],
    ['mv x .claude', 'command', 'protected', 'claude-dir'],
    ['cp settings.json .claude/', 'command', 'protected', 'claude-settings'],
    ['cp h.sh .claude/hooks/', 'command', 'protected', 'claude-hooks'],
    ['mkdir -p .claude/hooks', 'command', 'protected', 'claude-hooks'],
    ['install -d .claude', 'command', 'protected', 'claude-dir'],
    ['cp -r -t .claude hooks', 'command', 'protected', 'claude-hooks'],
    ['cp -t .claude brief.md', 'command', 'in_scope', null],
  ];

  function evalTruth(target, kind) {
    const t = sub(target);
    if (kind === 'path') {
      const r = classifyPathDetailed(t, pathOpts);
      return { scope: r.scope, rule: r.rule };
    }
    const r = cmdScope(t, WT);
    return { scope: r.worstWriteScope, rule: r.firstProtected && r.firstProtected.rule };
  }

  for (const [target, kind, scope, rule] of TRUTH) {
    S.it(`${kind} ${target} -> ${scope}${rule ? ` (rule ${rule})` : ''}`, () => {
      const got = evalTruth(target, kind);
      assert.equal(got.scope, scope, `${target} scope`);
      if (rule) assert.equal(got.rule, rule, `${target} rule`);
    });
  }

  // B. Replay fixture
  S.describe('replay fixture approval-scope-replay', () => {
    const rows = JSON.parse(fs.readFileSync(path.join(S.__dirname, 'fixtures', 'approval-scope-replay.json'), 'utf8'));
    S.it('has exactly 18 rows', () => assert.equal(rows.length, 18));
    // Rows whose label was truncated have expected === null: unclassifiable until the path is logged. Pinned, not skipped,
    S.it('rows 1, 2, 3, 8, 9, 12 are the unclassifiable ones (label truncated until the path is logged)', () => assert.deepEqual(rows.filter((r) => r.expected === null).map((r) => r.row), [1, 2, 3, 8, 9, 12]));
    for (const row of rows) {
      if (row.expected === null) continue; // so a row that gains an expectation fails the pin above and gets its own case.
      const check = (expected) => {
        const r = cmdScope(row.label, row.cwd);
        assert.equal(r.worstWriteScope, expected, `row ${row.row}: ${row.label}`);
      };
      S.it(`replay row ${row.row}: ${row.label}`, () => check(row.expected));
      if (row.rule) {
        S.it(`replay row ${row.row} rule ${row.rule}: ${row.label}`, () => {
          const r = cmdScope(row.label, row.cwd);
          assert.ok(r.firstProtected && r.firstProtected.rule === row.rule, `row ${row.row} rule ${row.rule}`);
        });
      }
    }
  });

  // C. Docs-pinned loaded list
  // Source: https://code.claude.com/docs/en/claude-directory
  // If Claude Code starts loading a new .claude/<entry>, add it here AND to PROTECTED_RULES in lib/approval-scope.js in the same commit.
  const LOADED_ENTRIES = ['settings.json', 'settings.local.json', 'CLAUDE.md', 'rules/x.md', 'skills/x/SKILL.md', 'commands/x.md', 'output-styles/x.md', 'agents/x.md', 'workflows/x.js', 'agent-memory/x/MEMORY.md', 'hooks/x.sh', 'plugins/x/y'];
  S.describe('docs-pinned loaded .claude entries', () => {
    for (const entry of LOADED_ENTRIES) {
      S.it(`project .claude/${entry} is protected`, () => {
        assert.equal(classifyPath(`${WT}/.claude/${entry}`, pathOpts), 'protected');
      });
      S.it(`home ~/.claude/${entry} is protected`, () => {
        assert.equal(classifyPath(`${home}/.claude/${entry}`, pathOpts), 'protected');
      });
    }
    S.it('~/.claude/keybindings.json and transcripts are protected; project memory is in_scope', () => {
      assert.equal(classifyPath(`${home}/.claude/keybindings.json`, pathOpts), 'protected');
      assert.equal(classifyPath(`${home}/.claude/projects/-x/abc.jsonl`, pathOpts), 'protected');
      assert.equal(classifyPath(`${home}/.claude/projects/-x/memory/MEMORY.md`, pathOpts), 'in_scope');
    });
  });

  // D. Surfacing contract
  S.describe('protected-write surfacing', () => {
    S.afterEach(() => { S.state.permRules = []; });
    S.it('names the rule and the path in decision, reason, label, and hook output', async () => {
      S.state.permRules = [{ rule: 'Bash(cat:*)', list_type: 'allow', always_ask: 0, scope: 'global', enabled: 1 }];
      const cmd = "cat > .claude/settings.json <<'EOF'\nx\nEOF";
      const d = await S.decideApproval({ ...S.ctx(cmd), cwd: WT }, S.SESSION, {});
      assert.equal(d.decision, 'ask');
      assert.equal(d.reasonCode, 'protected_path_write');
      assert.match(d.reason, /rule claude-settings/);
      assert.ok(String(d.reason).includes('.claude/settings.json'), `reason: ${d.reason}`);
      assert.equal(d.label, 'Protected: claude-settings');
      assert.equal(d.protectedRule, 'claude-settings');
      assert.ok(typeof d.protectedPath === 'string' && d.protectedPath.endsWith('.claude/settings.json'), `protectedPath: ${d.protectedPath}`);
      assert.equal(mapDecisionToHookOutput(d).permissionDecisionReason, d.reason);
    });
  });

  // E. Deterministic 2,000-row fuzz meta-test
  S.describe('classification fuzz (2,000 rows)', () => {
    const LOADED_DIRS = ['rules', 'skills', 'commands', 'output-styles', 'agents', 'workflows', 'agent-memory', 'hooks', 'plugins'];
    const DIRECT_FILES = ['settings.json', 'settings.local.json', 'CLAUDE.md'];
    const DATA = ['delegation', 'tmp', 'scratch', 'notes', 'cache2', 'run-logs', 'reports', 'logs', 'out', 'build',
      'artifacts', 'snapshots', 'drafts', 'jev-probe', 'handoff', 'backups', 'sandbox', 'locks', 'exports', 'staging'];
    const FILES = ['a.md', 'b.json', 'c/d.txt'];
    const ROOTS = [WT, home];
    const VARIANTS = ['identity', 'upper', 'dotdot', 'trailing'];
    const dirOf = (f) => (f.includes('/') ? f.slice(0, f.lastIndexOf('/') + 1) : '');
    function build(root, seg, file, variant) {
      const sub1 = DIRECT_FILES.includes(seg) ? seg : `${seg}/${variant === 'trailing' ? dirOf(file) : file}`;
      if (variant === 'upper') return `${root}/.CLAUDE/${sub1}`;
      if (variant === 'dotdot') return `${root}/./.claude/../.claude/${sub1}`;
      return `${root}/.claude/${sub1}`;
    }
    S.it('protected iff the segment is a Claude-Code-loaded name; rule id identical across variants', () => {
      let seed = 20261007;
      const lcg = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed; };
      const segs = [...LOADED_DIRS, ...DIRECT_FILES, ...DATA];
      const ruleByKey = new Map();
      const failures = [];
      for (let i = 0; i < 2000; i += 1) {
        const root = ROOTS[lcg() % ROOTS.length];
        const seg = segs[i % segs.length];
        const file = FILES[lcg() % FILES.length];
        const variant = VARIANTS[i % VARIANTS.length];
        const p = build(root, seg, file, variant);
        const loaded = LOADED_DIRS.includes(seg) || DIRECT_FILES.includes(seg);
        const expected = loaded ? 'protected' : (root === home ? 'out_of_scope' : 'in_scope');
        const r = classifyPathDetailed(p, pathOpts);
        if (r.scope !== expected) failures.push(`${p}: ${r.scope} != ${expected}`);
        if (loaded) {
          const key = `${root}|${seg}|${DIRECT_FILES.includes(seg) ? '' : file}`;
          if (!ruleByKey.has(key)) ruleByKey.set(key, new Set());
          ruleByKey.get(key).add(r.rule);
        }
      }
      assert.deepEqual(failures.slice(0, 10), [], `${failures.length} scope mismatches`);
      for (const [key, rules] of ruleByKey) {
        assert.equal(rules.size, 1, `rule differs across variants for ${key}: ${[...rules]}`);
        assert.equal(typeof [...rules][0], 'string', `rule missing for ${key}`);
      }
    });
  });
});

// A `NAME=value cmd` clause is classified by its command, not skipped as a bare assignment.
S.describe('env-prefixed command is classified by its command', () => {
  const CURRENT_BEHAVIOUR = { decision: 'ask', decidedBy: 'verifier' }; // asserted from observed pre-change behaviour
  const run = async (command, session = S.SESSION) => {
    S.state.settings.auto_approval_verifier_enabled = true;
    let calls = 0;
    const callModel = async () => { calls += 1; return '{"needsPermission": true, "reason": "verifier ran"}'; };
    try {
      const d = await S.decideApproval(S.ctx(command), session, { callModel });
      return { d, calls };
    } finally {
      S.state.settings.auto_approval_verifier_enabled = false;
    }
  };
  const PY = `python3 -c "import shutil; shutil.rmtree('/Users/example-x/Documents')"`;

  S.it('FOO=1 python3 -c ... is not "executes nothing", is not low, and reaches the verifier like the un-prefixed command', async () => {
    const bare = await run(PY);
    const pre = await run(`FOO=1 ${PY}`);
    assert.doesNotMatch(String(pre.d.reason), /executes nothing/);
    assert.notEqual(pre.d.riskLevel, 'low');
    assert.ok(pre.calls >= 1, 'verifier callModel invoked');
    assert.equal(pre.calls, bare.calls);
    assert.equal(pre.d.decision, bare.d.decision);
  });

  S.it('bare assignments stay on the "Variable assignment" low path', async () => {
    for (const cmd of ['FOO=1', 'A=1; B=2']) {
      const { d, calls } = await run(cmd);
      assert.equal(d.decision, 'allow', cmd);
      assert.match(String(d.reason), /Variable assignment/, cmd);
      assert.equal(calls, 0, cmd);
    }
  });

  S.it('X=$(rm -rf ~/x) is unchanged (command substitution falls through to be classified)', async () => {
    const { d } = await run('X=$(rm -rf ~/x)');
    assert.equal(CURRENT_BEHAVIOUR.decision, d.decision);
    assert.equal(CURRENT_BEHAVIOUR.decidedBy, d.decidedBy);
    assert.doesNotMatch(String(d.reason), /executes nothing/);
  });

  S.it('A=1 B="x y" cat file is still a read-only allow', async () => {
    const { d, calls } = await run('A=1 B="x y" cat file');
    assert.equal(d.decision, 'allow');
    assert.equal(d.decidedBy, 'read-only');
    assert.equal(calls, 0);
  });

  S.it('the live PATH=... node run-test-suite > ../.claude/tmp log routes to the verifier', async () => {
    const cmd = 'PATH="/Users/example-x/.memda/notarized-node/bin:$PATH" node bin/run-test-suite.js tests/a.test.js --no-cache > ../.claude/tmp/usage-final-focused.log 2>&1';
    const { d, calls } = await run(cmd, { title: 'usage work', cwd: '/Users/example/ws/project/.claude/worktrees/measure' });
    assert.doesNotMatch(String(d.reason), /executes nothing/);
    assert.notEqual(d.reasonCode, 'protected_path_write');
    assert.ok(calls >= 1, 'verifier callModel invoked');
  });
});

// A literal `cd` may fail, so every possible cwd stays a candidate (separator-free).
S.describe('failed-cd soundness', () => {
  const { scopeOfCommand } = require('../../../lib/approval-scope');
  const { splitClauses } = require('../../../lib/approval-clause-policy');
  const home = '/Users/example-ctm-home';
  const WT = '/Users/example/ws/project/.claude/worktrees/memda';
  const scope = (cmd, cwd, h = home) => scopeOfCommand(
    cmd, { cwd, worktreeRoot: cwd === h ? '' : cwd, additionalDirectories: [], home: h }, { splitClauses });
  const ROWS = [
    ['cd /tmp/scratch; cat > .zshrc', home, 'protected', 'shell-rc'],
    ['cd /tmp/scratch && cat > .zshrc', home, 'protected', 'shell-rc'],
    // The session cwd is itself an in-scope root, so a plain write there is in_scope on every candidate (brief expected out_of_scope; cwd-as-root is existing behaviour).
    ['cd /tmp/scratch && cat > out.log', home, 'in_scope', null],
    [`cd ${WT} && cat > .claude/delegation/x.md`, WT, 'in_scope', null],
    [`cd ${WT}/packages/ctm; cat > ../.claude/tmp/l.log`, WT, 'out_of_scope', null],
  ];
  for (const [cmd, cwd, expected, rule] of ROWS) {
    S.it(`${cmd} (cwd ${cwd}) -> ${expected}`, () => {
      const r = scope(cmd, cwd);
      assert.equal(r.worstWriteScope, expected, cmd);
      if (rule) assert.equal(r.firstProtected && r.firstProtected.rule, rule, cmd);
    });
  }
});

// A literal `cd` followed by an in-scope write keeps the in-scope fast path (one candidate-cwd walk shared with scopeOfCommand).
S.describe('literal-cd fast path', () => {
  const WT = '/Users/example/ws/project/.claude/worktrees/memda';
  const run = async (command, cwd = WT) => {
    S.state.settings.auto_approval_verifier_enabled = true;
    let calls = 0;
    const callModel = async () => { calls += 1; return '{"needsPermission": true, "reason": "verifier ran"}'; };
    try {
      const d = await S.decideApproval({ ...S.ctx(command), cwd }, { title: 'wt work', cwd }, { callModel });
      return { d, calls };
    } finally {
      S.state.settings.auto_approval_verifier_enabled = false;
    }
  };
  const fast = (d, calls, label) => {
    assert.equal(d.decision, 'allow', label);
    assert.equal(d.decidedBy, 'in-scope-write', label);
    assert.equal(d.riskLevel, 'low', label);
    assert.equal(d.label, 'In-scope write', label);
    assert.equal(calls, 0, label);
  };
  const notFast = (d, label) => assert.notEqual(d.decidedBy, 'in-scope-write', label);

  // `cat`/`printf` are not in-scope-write heads (cat is devSafe, printf only read-only standalone), so the
  // fast path is exercised with the write heads (tee/touch/cp) a literal cd used to demote to the verifier.
  S.it('cd <wt>/.claude/delegation && / ; tee report.md <<EOF is the in-scope fast path', async () => {
    for (const sep of ['&&', ';']) {
      const { d, calls } = await run(`cd ${WT}/.claude/delegation ${sep} tee report.md <<'EOF'\nhi\nEOF`);
      fast(d, calls, sep);
    }
  });

  S.it('cd <wt>/.claude/delegation && cat > report.md <<EOF stays allowed with no verifier call', async () => {
    const { d, calls } = await run(`cd ${WT}/.claude/delegation && cat > report.md <<'EOF'\nhi\nEOF`);
    assert.equal(d.decision, 'allow');
    assert.equal(calls, 0);
  });

  S.it('cd <wt>/sub && touch out.txt / mkdir -p out is the in-scope fast path', async () => {
    for (const cmd of [`cd ${WT}/sub && touch out.txt`, `cd ${WT}/sub && mkdir -p out`]) {
      const { d, calls } = await run(cmd);
      fast(d, calls, cmd);
    }
  });

  S.it('cd /tmp/scratch; cat > .zshrc from a HOME cwd stays protected (failed-cd candidate)', async () => {
    const home = require('node:os').homedir();
    const { d } = await run('cd /tmp/scratch; cat > .zshrc', home);
    notFast(d, 'home-cwd');
    assert.equal(d.decision, 'ask');
    assert.equal(d.reasonCode, 'protected_path_write');
  });

  S.it('non-literal cd forms never take the fast path', async () => {
    for (const cmd of ['cd "$DIR" && cat > out.txt', `pushd ${WT}/sub && cat > out.txt`, 'cd - && cat > out.txt']) {
      const { d } = await run(cmd);
      notFast(d, cmd);
    }
  });

  S.it('cd /etc && cat > hosts.bak is not the fast path', async () => {
    const { d } = await run('cd /etc && cat > hosts.bak');
    notFast(d, 'etc-write');
  });

  S.it('a protected target after a literal cd still asks with claude-settings, verifier never consulted', async () => {
    const { d, calls } = await run(`cd ${WT}/.claude && printf x > settings.json`);
    assert.equal(d.decision, 'ask');
    assert.equal(d.protectedRule, 'claude-settings');
    assert.equal(calls, 0);
  });

  S.it('walker: next() tracks literal cd candidates and non-literal cd forces relative targets out_of_scope', () => {
    const { createClauseScopeWalker } = require('../../../lib/approval-scope');
    const o = { cwd: WT, worktreeRoot: WT, additionalDirectories: [], home: '/Users/example-ctm-home' };
    const a = createClauseScopeWalker(o);
    assert.equal(a.next(`cd ${WT}/sub`).isCdClause, true);
    assert.equal(a.next('tee out.txt').worstWriteScope, 'in_scope');
    const b = createClauseScopeWalker(o);
    b.next('cd "$X"');
    assert.equal(b.next('tee out.txt').worstWriteScope, 'out_of_scope');
  });
});

// devSafe must not allow a RESOLVED out-of-scope relative write; the unknown-cwd carve-out stays for an UNKNOWN cwd only.
S.describe('devSafe resolved out-of-scope relative', () => {
  const { reviewWithHeuristics } = require('../../../approval-agent');
  const WT = '/Users/example/ws/project/.claude/worktrees/permission';
  const heur = (command) => reviewWithHeuristics({ ...S.ctx(command), cwd: WT, worktreeRoot: WT });
  const run = async (command) => {
    S.state.settings.auto_approval_verifier_enabled = true;
    let calls = 0;
    const callModel = async () => { calls += 1; return '{"needsPermission": true, "reason": "verifier ran"}'; };
    try {
      const d = await S.decideApproval({ ...S.ctx(command), cwd: WT }, { title: 'wt work', cwd: WT }, { callModel });
      return { d, calls };
    } finally {
      S.state.settings.auto_approval_verifier_enabled = false;
    }
  };

  S.it('resolved out-of-scope relative writes go to the verifier (medium), not devSafe low', async () => {
    for (const cmd of ['cd / && touch etc/x', 'cd /etc && mkdir -p x', 'cd /tmp; cd /; touch etc/passwd', 'touch ../../../../x']) {
      assert.equal(heur(cmd).riskLevel, 'medium', cmd);
      const { calls } = await run(cmd);
      assert.ok(calls >= 1, `verifier consulted: ${cmd}`);
    }
  });

  S.it('in-scope and absolute-/tmp writes keep their allow', async () => {
    for (const cmd of ['touch foo.txt', 'mkdir -p build/out', `cd ${WT}/sub && touch x`, `cd ${WT}/sub && mkdir -p y`, 'touch /tmp/x']) {
      assert.equal(heur(cmd).riskLevel, 'low', cmd);
      const { d, calls } = await run(cmd);
      assert.equal(d.decision, 'allow', cmd);
      assert.equal(calls, 0, cmd);
    }
  });

  S.it('the unknown-cwd carve-out (non-literal cd) keeps its devSafe routing', () => {
    for (const cmd of ['cd "$DIR" && touch out.txt', 'cd - && mkdir -p x']) {
      const r = heur(cmd);
      assert.equal(r.riskLevel, 'low', cmd);
      assert.equal(r.ruleLabel, 'Change directory', cmd);
    }
  });

  S.it('unverifiable/unparseable targets after a non-literal cd are never exempt (medium, same as before the fix)', () => {
    for (const cmd of ['cd "$DIR" && cat x > >(tee y)', 'cd "$DIR" && cp a $(echo b)']) {
      assert.equal(heur(cmd).riskLevel, 'medium', cmd);
    }
  });

  S.it('a protected target after cd ~ still asks', async () => {
    const r = heur('cd ~ && touch .zshrc');
    assert.equal(r.ruleLabel, 'Protected path write');
    const { d } = await run('cd ~ && touch .zshrc');
    assert.equal(d.decision, 'ask');
    assert.equal(d.reasonCode, 'protected_path_write');
  });
});

// The original cases above remain byte-for-byte in their original order.
S.it('declared inputs preserve approval fixture ownership', () => {
  const assert = require('node:assert/strict');
  const ENTRY = "packages/ctm/tests/decide-approval.test.js";
  const READER = "packages/ctm/tests/decide-approval.test/init/03.js";
  const READ_READER = "packages/ctm/tests/decide-approval.test/init/03.js";
  const MANIFEST = "lint/split-manifests/packages-ctm-tests-decide-approval.test.js.json";
  const READ_TARGET = "packages/ctm/tests/fixtures/approval-scope-replay.json";
  const EXEC_TARGET = null;
  const EXPECTED_COUNTS = [["packages/ctm/tests/decide-approval.test/init/01.js", 1], ["packages/ctm/tests/decide-approval.test/init/03.js", 1]];
  // This proof recognizes only these emitted readers and their loader. It does not
  // evaluate general JavaScript or infer a target for arbitrary dynamic requires.
  const fsC = require('node:fs');
  const pathC = require('node:path');
  const osC = require('node:os');
  const cryptoC = require('node:crypto');
  const digestC = require('../../../../../tools/test-input-digest');
  const graphC = require('../../../../../tools/test-impact-graph');
  const proverC = require('../../../../../tools/forwarded-require-sites');
  const REPO = require('@memda/shared/repo-root').resolveRepoRoot(S.__dirname);
  const sourceOf = (rel) => require('node:fs').readFileSync(pathC.join(REPO, rel), 'utf8');
  const manifest = JSON.parse(sourceOf(MANIFEST));
  const FIXED_ASSET = cryptoC.createHash('sha256').update('fixed-input-ownership-control').digest('hex');
  const functionTypes = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
  const blockTypes = new Set(['BlockStatement', 'ForStatement', 'ForInStatement', 'ForOfStatement', 'CatchClause', 'SwitchStatement', 'StaticBlock']);
  function patternNames(node) {
    if (!node) return [];
    if (node.type === 'Identifier') return [node.name];
    if (node.type === 'ObjectPattern') return node.properties.flatMap((p) => patternNames(p.type === 'RestElement' ? p.argument : p.value));
    if (node.type === 'ArrayPattern') return node.elements.flatMap(patternNames);
    if (node.type === 'RestElement') return patternNames(node.argument);
    if (node.type === 'AssignmentPattern') return patternNames(node.left);
    return [];
  }
  function mutationTargets(node) {
    if (!node) return [];
    if (node.type === 'Identifier' || node.type === 'MemberExpression') return [node];
    if (node.type === 'ObjectPattern') return node.properties.flatMap((p) => mutationTargets(p.type === 'RestElement' ? p.argument : p.value));
    if (node.type === 'ArrayPattern') return node.elements.flatMap(mutationTargets);
    if (node.type === 'RestElement') return mutationTargets(node.argument);
    if (node.type === 'AssignmentPattern') return mutationTargets(node.left);
    return [];
  }
  const propertyOf = (node) => !node.computed && node.property.type === 'Identifier' ? node.property.name
    : node.computed && node.property.type === 'Literal' && typeof node.property.value === 'string' ? node.property.value : null;
  function analyse(source) {
    const ast = proverC.parseSource(source);
    if (!ast) return null;
    const root = { parent: null, fn: true, program: true, names: new Map() };
    const writes = [], calls = [], escapes = [];
    const declarations = new WeakSet();
    let opaque = false;
    function mark(node) {
      if (!node) return;
      if (node.type === 'Identifier') declarations.add(node);
      else if (node.type === 'ObjectPattern') node.properties.forEach((p) => mark(p.type === 'RestElement' ? p.argument : p.value));
      else if (node.type === 'ArrayPattern') node.elements.forEach(mark);
      else if (node.type === 'RestElement') mark(node.argument);
      else if (node.type === 'AssignmentPattern') mark(node.left);
    }
    function declare(scope, pattern, kind, init = null, initScope = scope) {
      mark(pattern);
      for (const name of patternNames(pattern)) {
        const prior = scope.names.get(name);
        // A repeated var without an initializer must not erase its declaration.
        if (prior && kind === 'var') { if (init) writes.push({ name, property: undefined, scope }); continue; }
        scope.names.set(name, { scope, kind, init: pattern.type === 'Identifier' ? init : null, initScope });
      }
    }
    function visit(node, scope, parent = null, key = '') {
      if (!node || typeof node.type !== 'string') return;
      let current = scope;
      if (functionTypes.has(node.type)) {
        if (node.type === 'FunctionDeclaration' && node.id) declare(scope, node.id, 'function');
        current = { parent: scope, fn: true, names: new Map() };
        if (node.type === 'FunctionExpression' && node.id) declare(current, node.id, 'function-name');
        node.params.forEach((p) => declare(current, p, 'parameter'));
      } else if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression') {
        if (node.type === 'ClassDeclaration' && node.id) declare(scope, node.id, 'class');
        current = { parent: scope, fn: false, names: new Map() };
        if (node.id) declare(current, node.id, 'class-name');
      } else if (blockTypes.has(node.type)) {
        current = { parent: scope, fn: false, names: new Map() };
        if (node.type === 'CatchClause') declare(current, node.param, 'catch');
      }
      if (node.type === 'VariableDeclaration') for (const d of node.declarations) {
        let holder = current;
        if (node.kind === 'var') while (holder.parent && !holder.fn) holder = holder.parent;
        declare(holder, d.id, node.kind, d.init, current);
      }
      if (node.type === 'WithStatement' || node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'eval') opaque = true;
      const mutation = node.type === 'AssignmentExpression' ? node.left
        : node.type === 'UpdateExpression' || node.type === 'UnaryExpression' && node.operator === 'delete' ? node.argument : null;
      for (const target of mutationTargets(mutation)) {
        if (target.type === 'Identifier') writes.push({ name: target.name, property: undefined, scope: current, node });
        else if (target.object.type === 'Identifier') writes.push({ name: target.object.name, property: propertyOf(target), scope: current, node });
      }
      if (node.type === 'CallExpression') calls.push({ node, scope: current });
      if (node.type === 'Identifier' && !declarations.has(node) && parent) {
        const member = parent.type === 'MemberExpression' && (parent.object === node || parent.property === node && !parent.computed);
        const propertyKey = ['Property', 'MethodDefinition'].includes(parent.type) && key === 'key' && !parent.computed;
        const bindingWrite = parent.type === 'AssignmentExpression' && parent.left === node || parent.type === 'UpdateExpression' && parent.argument === node;
        if (!member && !propertyKey && !bindingWrite && !['LabeledStatement', 'BreakStatement', 'ContinueStatement'].includes(parent.type)) escapes.push({ name: node.name, scope: current });
      }
      for (const childKey of Object.keys(node)) {
        const value = node[childKey];
        if (Array.isArray(value)) value.forEach((child) => { if (child && typeof child.type === 'string') visit(child, current, node, childKey); });
        else if (value && typeof value.type === 'string') visit(value, current, node, childKey);
      }
    }
    visit(ast, root);
    const resolve = (name, scope) => { for (let s = scope; s; s = s.parent) if (s.names.has(name)) return s.names.get(name); return null; };
    const same = (row, name, scope) => row.name === name && resolve(row.name, row.scope) === resolve(name, scope);
    const globalRequire = (scope) => !resolve('require', scope) && !writes.some((w) => w.name === 'require' && !resolve('require', w.scope));
    const importSpec = (binding) => {
      const call = binding?.init;
      return binding?.kind === 'const' && call?.type === 'CallExpression' && call.callee.type === 'Identifier' && call.callee.name === 'require'
        && globalRequire(binding.initScope) && call.arguments.length === 1 && call.arguments[0].type === 'Literal'
        && typeof call.arguments[0].value === 'string' ? call.arguments[0].value : null;
    };
    const intact = (name, scope, state = false) => !escapes.some((row) => same(row, name, scope))
      && !writes.some((row) => same(row, name, scope) && (!state || row.property === undefined || row.property === null || row.property === '__dirname'));
    return { ast, root, calls, writes, resolve, globalRequire, importSpec, intact, opaque };
  }
  function resolveOnDisk(from, spec) {
    if (typeof spec !== 'string' || !spec.startsWith('.')) return null;
    const base = pathC.posix.normalize(pathC.posix.join(pathC.posix.dirname(from), spec));
    return [base, `${base}.js`, `${base}.json`, `${base}.node`].find((rel) => {
      try { return fsC.statSync(pathC.join(REPO, rel)).isFile(); } catch { return false; }
    }) || null;
  }
  function loaderProof(source) {
    const a = analyse(source);
    if (!a || a.opaque || !a.globalRequire(a.root)) return false;
    const imports = [], captures = [];
    for (const statement of a.ast.body) {
      if (statement.directive) continue;
      if (statement.type === 'VariableDeclaration' && statement.kind === 'const' && statement.declarations.length === 1) {
        const d = statement.declarations[0];
        if (d.id.type !== 'Identifier' || resolveOnDisk(ENTRY, a.importSpec(a.resolve(d.id.name, a.root))) !== manifest.state) return false;
        imports.push({ name: d.id.name, file: manifest.state }); continue;
      }
      if (statement.type !== 'ExpressionStatement') return false;
      const e = statement.expression;
      if (e.type === 'CallExpression' && e.callee.type === 'Identifier' && e.callee.name === 'require' && e.arguments.length === 1
        && e.arguments[0].type === 'Literal' && typeof e.arguments[0].value === 'string') {
        imports.push({ file: resolveOnDisk(ENTRY, e.arguments[0].value) }); continue;
      }
      if (e.type !== 'AssignmentExpression' || e.operator !== '=' || e.left.type !== 'MemberExpression' || e.left.computed
        || e.left.object.type !== 'Identifier' || e.right.type !== 'Identifier') return false;
      captures.push({ object: e.left.object.name, property: propertyOf(e.left), value: e.right.name, node: e });
    }
    const state = imports.filter((row) => row.name);
    if (state.length !== 1 || imports.some((row) => !row.file) || imports.length !== manifest.files.length - 1) return false;
    if (JSON.stringify(imports.map((row) => row.file).sort()) !== JSON.stringify(manifest.files.filter((rel) => rel !== ENTRY).sort())) return false;
    const expected = new Map([['__module', 'module'], ['__require', 'require'], ['__dirname', '__dirname'], ['__filename', '__filename']]);
    if (captures.length !== expected.size || new Set(captures.map((c) => c.property)).size !== expected.size) return false;
    if (captures.some((c) => c.object !== state[0].name || expected.get(c.property) !== c.value || a.resolve(c.value, a.root))) return false;
    return a.writes.length === captures.length && a.writes.every((w) => captures.some((c) => c.node === w.node));
  }
  function derive(reader, source, method) {
    const a = analyse(source);
    if (!a || a.opaque) return null;
    const calls = a.calls.filter(({ node }) => node.callee.type === 'MemberExpression' && !node.callee.computed
      && node.callee.object.type === 'Identifier' && propertyOf(node.callee) === method);
    if (calls.length !== 1) return null;
    const { node, scope } = calls[0], receiver = node.callee.object.name;
    if (method === 'readFileSync') {
      if (!['fs', 'node:fs'].includes(a.importSpec(a.resolve(receiver, scope))) || !a.intact(receiver, scope)) return null;
    }
    const operand = node.arguments[0];
    if (operand?.type !== 'CallExpression' || operand.callee.type !== 'MemberExpression' || operand.callee.computed
      || operand.callee.object.type !== 'Identifier' || !['join', 'resolve'].includes(propertyOf(operand.callee))) return null;
    const pathName = operand.callee.object.name;
    if (!['path', 'node:path'].includes(a.importSpec(a.resolve(pathName, scope))) || !a.intact(pathName, scope)) return null;
    const head = operand.arguments[0];
    if (head?.type !== 'MemberExpression' || head.computed || head.object.type !== 'Identifier' || propertyOf(head) !== '__dirname') return null;
    const stateName = head.object.name, state = a.resolve(stateName, scope);
    if (state?.scope !== a.root || resolveOnDisk(reader, a.importSpec(state)) !== manifest.state || !a.intact(stateName, scope, true)) return null;
    if (method === '__require' && (a.resolve(receiver, scope) !== state || receiver !== stateName)) return null;
    const pieces = operand.arguments.slice(1);
    if (!pieces.length || pieces.some((p) => p.type !== 'Literal' || typeof p.value !== 'string')) return null;
    if (method === 'readFileSync' && (node.arguments.length !== 2 || node.arguments[1].type !== 'Literal' || node.arguments[1].value !== 'utf8')) return null;
    return pathC.resolve(REPO, pathC.dirname(ENTRY), ...pieces.map((p) => p.value));
  }
  function gitBlob(bytes) {
    const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    return cryptoC.createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex');
  }
  function worldShas(root) {
    const rows = new Map();
    function walk(directory, prefix = '') {
      for (const child of fsC.readdirSync(directory, { withFileTypes: true })) {
        if (child.name.startsWith('.')) continue;
        const rel = prefix ? `${prefix}/${child.name}` : child.name;
        if (child.isDirectory()) walk(pathC.join(directory, child.name), rel);
        else rows.set(rel, gitBlob(require('node:fs').readFileSync(pathC.join(directory, child.name))));
      }
    }
    walk(root); return rows;
  }
  // Exercise the actual planner wrapper without a child process: these temporary
  // worlds are outside Git. Only its Git-discovery boundary is replaced with
  // that exact result; parsing, cache, registry validation and READ expansion run.
  const Module = require('node:module');
  const graphPath = require.resolve('../../../../../tools/test-impact-graph');
  const graphModule = new Module(graphPath, module);
  graphModule.filename = graphPath;
  graphModule.paths = Module._nodeModulePaths(pathC.dirname(graphPath));
  const graphRequire = Module.createRequire(graphPath);
  graphModule.require = (specifier) => ['node:child_process', 'child_process'].includes(specifier) ? {
    spawnSync(command, args) {
      assert.equal(command, 'git');
      assert.deepEqual(args, ['rev-parse', '--show-toplevel']);
      return { status: 128, stdout: '', stderr: 'fatal: not a git repository' };
    },
    execFileSync() { throw new Error('unexpected child process in ownership unit'); },
  } : graphRequire(specifier);
  graphModule._compile(sourceOf('tools/test-impact-graph.js'), graphPath);
  const unitPlanner = graphModule.exports;
  const W_ENTRY = 'packages/ctm/tests/owner.test.js';
  const W_STATE = 'packages/ctm/tests/owner.test/state.js';
  const W_READ = 'packages/ctm/tests/owner.test/init/read.js';
  const W_DYNAMIC = 'packages/ctm/tests/owner.test/init/dynamic.js';
  const W_UNRELATED = 'packages/ctm/public/js/unrelated.js';
  function checkWorlds() {
    for (const variant of ['shipped', 'headers-stripped', ...(EXEC_TARGET ? ['argument', 'read-only', 'wrong-target'] : [])]) {
      const root = fsC.mkdtempSync(pathC.join(osC.tmpdir(), 'declared-input-owner-'));
      const abs = (rel) => pathC.join(root, rel);
      function put(rel, text) { fsC.mkdirSync(pathC.dirname(abs(rel)), { recursive: true }); fsC.writeFileSync(abs(rel), text); }
      const header = (from, target) => `// @test-inputs: ${pathC.posix.relative(pathC.posix.dirname(from), target)}\n`;
      const pinned = variant !== 'headers-stripped';
      const row = { file: W_DYNAMIC, line: 0, kind: EXEC_TARGET && !['argument', 'read-only'].includes(variant) ? 'resolves' : 'argument' };
      if (row.kind === 'resolves') row.resolves = [variant === 'wrong-target' ? W_UNRELATED : EXEC_TARGET];
      put(W_ENTRY, (pinned ? header(W_ENTRY, READ_TARGET) : '') + "'use strict';\nconst S = require('./owner.test/state');\nS.__module=module; S.__require=require; S.__dirname=__dirname; S.__filename=__filename;\nrequire('./owner.test/init/read');\nrequire('./owner.test/init/dynamic');\n");
      put(W_STATE, "'use strict';\nmodule.exports=Object.create(null);\n");
      put(W_READ, (pinned ? header(W_READ, READ_TARGET) : '') + "'use strict';\nconst S=require('../state');\nconst fs=require('fs');\nconst path=require('path');\nmodule.exports=fs.readFileSync(path.resolve(S.__dirname, '" + pathC.posix.relative(pathC.posix.dirname(W_ENTRY), READ_TARGET) + "'), 'utf8');\n");
      put(W_DYNAMIC, (variant === 'read-only' ? header(W_DYNAMIC, EXEC_TARGET) : '') + "'use strict';\nconst S=require('../state');\nconst path=require('path');\nmodule.exports=S.__require(" + (EXEC_TARGET ? "path.resolve(S.__dirname, '" + pathC.posix.relative(pathC.posix.dirname(W_ENTRY), EXEC_TARGET) + "')" : 'INPUT') + ');\n');
      put(READ_TARGET, 'read input\n');
      if (EXEC_TARGET) put(EXEC_TARGET, "module.exports={value:1};\n");
      put(W_UNRELATED, "module.exports=0;\n");
      put('lint/split-manifests/owner.json', JSON.stringify({ version: 1, kind: 'node-test-shared', entry: W_ENTRY, state: W_STATE, files: [W_ENTRY, W_STATE, W_READ, W_DYNAMIC] }));
      put('tests/dynamic-requires.json', JSON.stringify({ version: 1, sites: [row] }));
      try {
        const graph = unitPlanner.loadOrBuildGraph(root, { roots: [pathC.relative(REPO, pathC.dirname(S.__dirname))], cachePath: abs('.cache/graph.json'), blobShaMapImpl: () => worldShas(root) }).graph;
        const selected = (target) => graphC.selectTests(graph, [target], { tests: [W_ENTRY] }).selected.has(W_ENTRY);
        const digest = () => digestC.digestForTest(W_ENTRY, { rootDir: root, graph, tier: 'unit', component: 'ctm', blobShaOf: worldShas(root), assetDigestFor: () => FIXED_ASSET });
        const rows = (result) => new Map(result.manifest.map(([kind, key, value]) => [`${kind}:${key}`, value]));
        assert.equal(graph.scanErrors.size, 0);
        assert.equal(graph.rawDynamicCounts.get(W_DYNAMIC), 1, 'the actual forwarded call is qualified before declarations');
        assert.equal(graph.dynamicCounts.has(W_DYNAMIC), false, 'the registry discharges that uncertainty');
        const baseline = digest();
        assert.match(FIXED_ASSET, /^[0-9a-f]{64}$/);
        assert.equal(rows(baseline).get('asset:ctm'), FIXED_ASSET);
        assert.equal(selected(READ_TARGET), pinned, `${variant}: selection follows the declared read`);
        assert.equal(rows(baseline).has(`source-read:${READ_TARGET}`), pinned);
        if (EXEC_TARGET) {
          const executes = !['argument', 'read-only', 'wrong-target'].includes(variant);
          assert.equal((graph.edges.get(W_DYNAMIC) || new Set()).has(EXEC_TARGET), executes);
          assert.equal(digestC.closureFor(graph, W_ENTRY).has(EXEC_TARGET), executes);
          assert.equal((graph.execEdges.get(W_DYNAMIC) || new Set()).has(EXEC_TARGET), false, 'a module load is not a spawned executable');
          assert.equal((graph.readEdges.get(W_DYNAMIC) || new Set()).has(EXEC_TARGET), variant === 'read-only');
          assert.equal(selected(EXEC_TARGET), executes || variant === 'read-only');
          if (executes) {
            const original = require('node:fs').readFileSync(abs(EXEC_TARGET));
            put(EXEC_TARGET, Buffer.concat([original, Buffer.from('// changed\n')]));
            assert.notEqual(digest().digest, baseline.digest);
            assert.equal(rows(digest()).get(`closure:${EXEC_TARGET}`), gitBlob(require('node:fs').readFileSync(abs(EXEC_TARGET))));
            put(EXEC_TARGET, original); assert.equal(digest().digest, baseline.digest);
            fsC.unlinkSync(abs(EXEC_TARGET)); assert.notEqual(digest().digest, baseline.digest);
            put(EXEC_TARGET, original); assert.equal(digest().digest, baseline.digest);
          }
        }
        const originalRead = require('node:fs').readFileSync(abs(READ_TARGET));
        put(READ_TARGET, Buffer.concat([originalRead, Buffer.from('changed\n')]));
        if (pinned) {
          assert.notEqual(digest().digest, baseline.digest, 'with assets fixed the read itself changes the digest');
          assert.equal(rows(digest()).get(`source-read:${READ_TARGET}`), gitBlob(require('node:fs').readFileSync(abs(READ_TARGET))));
        } else assert.equal(digest().digest, baseline.digest, 'the stripped world uses its own source hashes and baseline');
        put(READ_TARGET, originalRead); assert.equal(digest().digest, baseline.digest);
        fsC.unlinkSync(abs(READ_TARGET));
        if (pinned) assert.throws(digest, /declared input not found/, 'a deleted literal declaration fails closed');
        else assert.equal(digest().digest, baseline.digest);
        put(READ_TARGET, originalRead); assert.equal(digest().digest, baseline.digest);
        put(W_UNRELATED, 'module.exports=2;\n');
        if (variant !== 'wrong-target') { assert.equal(digest().digest, baseline.digest); assert.equal(selected(W_UNRELATED), false); }
      } finally { fsC.rmSync(root, { recursive: true, force: true }); }
    }
  }
  const entrySource = sourceOf(ENTRY), readerSource = sourceOf(READ_READER);
  assert.equal(loaderProof(entrySource), true, 'the real loader imports its exact family and captures unshadowed module globals');
  const counts = proverC.qualifiedForwardedCounts({ root: REPO, candidates: manifest.files });
  assert.deepEqual([...counts].sort(), EXPECTED_COUNTS.slice().sort(), 'the shared prover certifies every actual forwarded holder');
  for (const member of manifest.files.filter((file) => file !== ENTRY)) {
    const a = analyse(sourceOf(member));
    assert.ok(a && !a.opaque, `family member parses: ${member}`);
    for (const [name, binding] of a.root.names) if (resolveOnDisk(member, a.importSpec(binding)) === manifest.state) {
      assert.equal(a.intact(name, a.root, true), true, `the entry dirname stays intact in ${member}`);
    }
  }
  const target = derive(READ_READER, readerSource, 'readFileSync');
  assert.equal(target, pathC.join(REPO, READ_TARGET), 'the real literal operand derives the declared input');
  assert.deepEqual(digestC.parseDeclaredInputs(pathC.join(REPO, ENTRY)), [target]);
  assert.deepEqual(digestC.parseDeclaredInputs(pathC.join(REPO, READ_READER)), [target], 'the physical reader must own its own declaration');
  const declared = digestC.declaredTestInputShas(REPO, [ENTRY, READ_READER], { blobShaOf: new Map([[READ_TARGET, gitBlob(sourceOf(READ_TARGET))]]) });
  assert.equal(new Map(declared).get(READ_TARGET), gitBlob(sourceOf(READ_TARGET)));
  assert.match(new Map(declared).get(READ_TARGET), /^[0-9a-f]{40}$/);
  if (EXEC_TARGET) {
    assert.equal(derive(READER, sourceOf(READER), '__require'), pathC.join(REPO, EXEC_TARGET));
    const row = JSON.parse(sourceOf('tests/dynamic-requires.json')).sites.find((site) => site.file === READER);
    assert.ok(row); assert.equal(row.kind, 'resolves'); assert.equal(row.line, 0); assert.deepEqual(row.resolves, [EXEC_TARGET]);
  }
  const read = analyse(readerSource).calls.find(({ node }) => node.callee.type === 'MemberExpression'
    && node.callee.object.type === 'Identifier' && propertyOf(node.callee) === 'readFileSync').node;
  const expression = readerSource.slice(read.start, read.end);
  const replaced = (replacement) => readerSource.slice(0, read.start) + replacement + readerSource.slice(read.end);
  const reject = (source, label) => { assert.notEqual(source, readerSource); assert.equal(derive(READ_READER, source, 'readFileSync'), null, label); };
  const fsName = read.callee.object.name, pathName = read.arguments[0].callee.object.name, stateName = read.arguments[0].arguments[0].object.name;
  reject(replaced(`(function(${fsName}) { return ${expression}; })(CUSTOM)`), 'an fs parameter is not the builtin');
  reject(replaced(`(function() { return ${expression}; var ${fsName}; })()`), 'var shadows the builtin before its declaration');
  reject(replaced(`(function() { return ${expression}; function ${fsName}() {} })()`), 'a function declaration binds in its containing scope');
  reject(replaced(`(function() { try { throw CUSTOM; } catch (${fsName}) { return ${expression}; } })()`), 'catch parameters shadow the builtin');
  reject(replaced(`(function() { const { ${fsName} } = CUSTOM; return ${expression}; })()`), 'destructured bindings shadow the builtin');
  reject(replaced(`(function(require) { const ${fsName} = require('fs'); return ${expression}; })(CUSTOM)`), 'a fake require cannot import the builtin');
  reject(replaced(`(function(${stateName}) { return ${expression}; })(CUSTOM)`), 'a state parameter is not the loader state');
  reject(replaced(`(${fsName}.readFileSync = CUSTOM, ${expression})`), 'the actual fs member cannot be overwritten');
  reject(replaced(`(${pathName}.resolve = CUSTOM, ${expression})`), 'a mutated path object is not immutable');
  reject(replaced(`(${stateName}.__dirname = '/wrong-base', ${expression})`), 'the reader cannot overwrite its logical dirname');
  reject(replaced(`(${stateName}[KEY] = CUSTOM, ${expression})`), 'a computed state write cannot be proven safe');
  reject(replaced(`(Object.assign(${fsName}, CUSTOM), ${expression})`), 'an escaping builtin cannot establish its method identity');
  assert.equal(loaderProof(entrySource.replace('S.__require = require;', 'S.__require = CUSTOM;')), false);
  assert.equal(loaderProof(entrySource.replace('S.__dirname = __dirname;', 'S.__dirname = CUSTOM;')), false);
  const stateBinding = analyse(readerSource).root.names.get(stateName);
  reject(readerSource.slice(0, stateBinding.init.start) + "({ __dirname: '/wrong-base' })" + readerSource.slice(stateBinding.init.end), 'a plain object is not the physical state import');
  checkWorlds();
});
