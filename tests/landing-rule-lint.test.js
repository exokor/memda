'use strict';

// tools/landing-rule-lint.js must FAIL (a) when the marked block in AGENTS.md is
// edited by one character away from `agent-rule.txt` rendered for the `.ctm.json` target, and
// (b) when a phrase the rule deletes reappears.
//
// LAYOUT: the lint runs in the tools checkout AND in the memda-oss export, which moves the ctm
// project to `packages/ctm/` and the agent project to `packages/agent/`. Every fixture below is
// laid out with directory names taken from the layout table (tools/lib-repo-layout.js) rather than
// spelled here, so the same assertions run in either tree. One test lays a fixture out in the OTHER
// spelling the table knows, which is what proves the lint resolves its files through the probe
// instead of through a name that happens to exist in one tree.
//
// Fixtures are temp trees under os.tmpdir() driven through `--root`, so the test never writes
// in-tree.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { resolveRepoRoot, binScript } = require('../packages/shared/repo-root.js');
const { projectDirs, NAME_TO_PROJECT } = require('../tools/lib-repo-layout.js');

const REPO = resolveRepoRoot(__dirname);
const LINT = binScript('landing-rule-lint.js', __dirname);

// The two projects the lint reads, named as THIS tree names them -- read off the layout table, never
// a literal here, so a legacy checkout's own directory names resolve as well.
const OWN = { ctm: projectDirs(REPO).ctm, agent: projectDirs(REPO)['memda'] };

// The shipped skill templates Check B scans, relative to the agent project.
const SKILL_TEMPLATES = ['delegate-worker', 'fleet-sync'];
const SKILL_HOSTS = ['claude', 'codex'];
const skillRel = (template, host) => path.join('skills', '_templates', template, 'templates', host, 'SKILL.md');
const SKILL_RELS = SKILL_TEMPLATES.flatMap((template) => SKILL_HOSTS.map((host) => skillRel(template, host)));

// The two shipped fleet-sync skills the tests edit, one per host.
const FLEET_SYNC = { claude: skillRel('fleet-sync', 'claude'), codex: skillRel('fleet-sync', 'codex') };

// The shipped fleet-sync SKILL.md's own Never bullet for the hand recipe: the line the lint must
// KEEP allowing, matched by shape so an edit to its prose tail does not break this fixture.
const NEVER_HAND_RECIPE_BULLET = /^- `git pull`, `git merge origin\/main`, `git push`.*$/m;

// The files the lint reads for a faithful copy: the marked block, its source rule text, its config,
// and every file subject to the forbidden-phrase scan -- all under the given layout's own names.
function fixtureFiles(layout) {
  return [
    '.ctm.json',
    'AGENTS.md',
    'CLAUDE.md',
    path.join(layout.ctm, 'CLAUDE.md'),
    path.join(layout.ctm, 'lib', 'landing', 'agent-rule.txt'),
    path.join(layout.agent, 'CLAUDE.md'),
    ...SKILL_RELS.map((rel) => path.join(layout.agent, rel)),
  ];
}

function tempRoot(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function copyFixtures() {
  const root = tempRoot('landing-rule-lint-');
  for (const rel of fixtureFiles(OWN)) {
    const dest = path.join(root, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(REPO, rel), dest);
  }
  return root;
}

// A tree the landing queue does not manage: the same fixture copy minus `.ctm.json`. Used by the
// open-source export, where this lint's chain entry is dropped for want of the tree's own landing
// config.
function copyFixturesWithoutConfig() {
  const root = copyFixtures();
  fs.rmSync(path.join(root, '.ctm.json'));
  return root;
}

// A small hand-written tree laid out with `layout`'s directory names, so a case can be exercised in
// a spelling this tree does not use. Nothing here comes from the repository: it proves the lint
// resolved the layout, not that a copied file happened to be readable.
const SYNTHETIC_RULE = 'To integrate finished work: run land submit and report its job id; never merge or fast-forward <target> yourself.\n';

function writeSyntheticTree(root, layout) {
  const rendered = SYNTHETIC_RULE.replace(/\n+$/, '').replace(/<target>/g, 'main');
  const files = {
    '.ctm.json': `${JSON.stringify({ landing: { target: 'main' } })}\n`,
    'AGENTS.md': `# fixture\n\n<!-- land:begin -->\n${rendered}\n<!-- land:end -->\n`,
    'CLAUDE.md': '# root fixture\n',
    [path.join(layout.ctm, 'CLAUDE.md')]: '# ctm fixture\n',
    [path.join(layout.ctm, 'lib', 'landing', 'agent-rule.txt')]: SYNTHETIC_RULE,
    [path.join(layout.agent, 'CLAUDE.md')]: '# agent fixture\n',
  };
  for (const rel of SKILL_RELS) files[path.join(layout.agent, rel)] = '# skill fixture\n';
  for (const [rel, body] of Object.entries(files)) {
    const dest = path.join(root, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, body);
  }
  return root;
}

// The other spelling the layout table knows for `project`, read from the table itself so no
// directory name is written here. A table spelling that is a path (`packages/agent`) is preferred
// over a bare word, so the alternate fixture looks like a real alternate layout.
function otherSpelling(project, current) {
  const names = [];
  for (const [name, id] of NAME_TO_PROJECT) {
    if (id !== project || name.startsWith('@') || name === current || names.includes(name)) continue;
    names.push(name);
  }
  if (!names.length) return null;
  return names.find((name) => name.includes('/')) || names[0];
}

const ALT = (() => {
  const ctm = otherSpelling('ctm', OWN.ctm);
  const agent = otherSpelling('memda', OWN.agent);
  return ctm && agent ? { ctm, agent } : null;
})();

function run(args) {
  return spawnSync(process.execPath, [LINT, ...args], { encoding: 'utf8', cwd: REPO });
}

function withFixtures(fn) {
  const root = copyFixtures();
  try {
    fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function withTempRoot(prefix, fn) {
  const root = tempRoot(prefix);
  try {
    fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('the lint passes on a faithful copy of the tree', () => {
  withFixtures((root) => {
    const r = run(['--root', root]);
    assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
    assert.equal(r.stdout, '', 'a clean run prints nothing');
  });
});

test('a root with no .ctm.json is skipped, with one line and exit 0', () => {
  const root = copyFixturesWithoutConfig();
  try {
    const r = run(['--root', root]);
    assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
    assert.equal(r.stdout, '[landing-rule-lint] no .ctm.json: not a landing-managed repo, skipped\n');
    assert.equal(r.stderr, '');
    // Even a tree whose AGENTS.md block WOULD violate Check A is skipped: nothing is read.
    fs.appendFileSync(path.join(root, 'AGENTS.md'), '\n## Merged-tree checks\n');
    const skipped = run(['--root', root]);
    assert.equal(skipped.status, 0, `${skipped.stdout}${skipped.stderr}`);
    assert.equal(skipped.stdout, '[landing-rule-lint] no .ctm.json: not a landing-managed repo, skipped\n');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a .ctm.json that is there but invalid still fails loudly', () => {
  withFixtures((root) => {
    fs.writeFileSync(path.join(root, '.ctm.json'), '{ "landing": { "target": '); // truncated JSON
    const r = run(['--root', root]);
    assert.equal(r.status, 1, `${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /^\.ctm\.json:1: \[landing-rule\] \.ctm\.json is not valid JSON/m);
    assert.doesNotMatch(r.stdout, /skipped/);
  });
});

test('editing the marked block by one character fails with a file:line', () => {
  withFixtures((root) => {
    const agentFile = path.join(root, 'AGENTS.md');
    const before = fs.readFileSync(agentFile, 'utf8');
    // One-character edit INSIDE the block: "job id" -> "job idd". The surrounding prose in the
    // Landing section uses different wording, so this string is the block's alone.
    const after = before.replace('report its job id;', 'report its job idd;');
    assert.notEqual(after, before, 'the fixture edit must actually change the block');
    fs.writeFileSync(agentFile, after);

    const r = run(['--root', root]);
    assert.equal(r.status, 1, `${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /^AGENTS\.md:\d+: \[landing-rule\] the marked landing block is not byte-identical/m);
    assert.equal(r.stderr, '');
  });
});

test('re-adding the "## Merged-tree checks" heading fails', () => {
  withFixtures((root) => {
    const claudeFile = path.join(root, 'CLAUDE.md');
    fs.appendFileSync(claudeFile, '\n## Merged-tree checks\n\nthe old procedure again\n');
    const r = run(['--root', root]);
    assert.equal(r.status, 1, `${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /^CLAUDE\.md:\d+: \[landing-rule\] the retired "## Merged-tree checks" heading/m);
  });
});

test('re-adding the "--merged-tree bar" backstop wording fails', () => {
  withFixtures((root) => {
    const agentFile = path.join(root, 'AGENTS.md');
    fs.appendFileSync(agentFile, '\nThe backstop is the `--merged-tree` bar the next person runs.\n');
    const r = run(['--root', root]);
    assert.equal(r.status, 1, `${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /^AGENTS\.md:\d+: \[landing-rule\] the retired "--merged-tree bar" backstop wording/m);
  });
});

test('--report prints the violations but exits 0', () => {
  withFixtures((root) => {
    fs.appendFileSync(path.join(root, 'CLAUDE.md'), '\n## Merged-tree checks\n');
    const r = run(['--root', root, '--report']);
    assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /## Merged-tree checks/);
  });
});

test('the default root is the repository of this script, so a bare run passes', () => {
  const r = run([]);
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
});

// ---- the layout probe --------------------------------------------------------------------------
// The lint must find the ctm rule text and every phrase file through the layout table, so a tree
// laid out in the OTHER spelling the table knows resolves too. The synthetic tree has no copied
// file: a pass here can only come from the probe.

test('layout: a synthetic tree in this tree\'s own layout passes and names no missing file', () => {
  withTempRoot('landing-rule-lint-own-', (root) => {
    writeSyntheticTree(root, OWN);
    const r = run(['--root', root]);
    assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
    assert.equal(r.stdout, '', 'a clean run prints nothing');
  });
});

test('layout: the same tree in the table\'s other spelling passes, and its block is still checked', () => {
  if (ALT === null) {
    // A table with no alternate spelling cannot exercise this; state it rather than pass silently.
    assert.fail(`tools/lib-repo-layout.js names no alternate directory for ${OWN.ctm}/${OWN.agent}`);
  }
  withTempRoot('landing-rule-lint-alt-', (root) => {
    writeSyntheticTree(root, ALT);
    const clean = run(['--root', root]);
    assert.equal(clean.status, 0, `${clean.stdout}${clean.stderr}`);
    // One-character edit INSIDE the block, still in the alternate layout: the lint reads the rule
    // text through the probe and reports the file:line it found.
    const agentFile = path.join(root, 'AGENTS.md');
    fs.writeFileSync(agentFile, fs.readFileSync(agentFile, 'utf8').replace('report its job id;', 'report its job idd;'));
    const bad = run(['--root', root]);
    assert.equal(bad.status, 1, `${bad.stdout}${bad.stderr}`);
    assert.match(bad.stdout, /^AGENTS\.md:\d+: \[landing-rule\] the marked landing block is not byte-identical to /m);
    assert.match(bad.stdout, /rendered for target "main"$/m);
    // The named rule file is the one THIS layout carries, not a tools spelling.
    assert.ok(bad.stdout.includes(path.join(ALT.ctm, 'lib', 'landing', 'agent-rule.txt')), bad.stdout);
    assert.doesNotMatch(bad.stdout, /cannot read file/);
  });
});

test('layout: a tree whose .ctm.json names no project directory fails loudly, naming the probe', () => {
  withTempRoot('landing-rule-lint-bare-', (root) => {
    fs.writeFileSync(path.join(root, '.ctm.json'), `${JSON.stringify({ landing: { target: 'main' } })}\n`);
    fs.writeFileSync(path.join(root, 'AGENTS.md'), '# empty fixture\n');
    const r = run(['--root', root]);
    assert.equal(r.status, 1, `${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /^\.ctm\.json:1: \[landing-rule\] the project director/m);
    assert.match(r.stdout, /projectDirs\) name no directory of this tree/);
  });
});

// ---- Rule publish-by-hand -------------
// The skill files are agent-facing prose: an INSTRUCTION line (`git push origin main`, optionally
// indented or behind a `$ ` prompt) must fail the lint, while a mention inside a "Never" list --
// exactly how the shipped fleet-sync SKILL.md forbids it -- must stay legal.

test('the shipped fleet-sync SKILL.md files pass (they only mention the recipe in a Never list)', () => {
  withFixtures((root) => {
    const r = run(['--root', root]);
    assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  });
});

test('a line `git push origin main` in a fixture SKILL.md fails', () => {
  withFixtures((root) => {
    const file = path.join(root, OWN.agent, FLEET_SYNC.claude);
    fs.appendFileSync(file, '\nTo publish, run:\n\ngit push origin main\n');
    const r = run(['--root', root]);
    assert.equal(r.status, 1, `${r.stdout}${r.stderr}`);
    assert.ok(r.stdout.includes(`${FLEET_SYNC.claude.split(path.sep).join('/')}:`), r.stdout);
    assert.match(r.stdout, /\[landing-rule\] the hand-rolled "git push\/pull origin main" recipe must not reappear/m);
    assert.equal(r.stderr, '');
  });
});

test('an indented or `$ `-prompted pull/merge recipe also fails, in either shipped SKILL.md', () => {
  withFixtures((root) => {
    fs.appendFileSync(path.join(root, OWN.agent, FLEET_SYNC.claude), '\n  $ git pull origin main\n');
    fs.appendFileSync(path.join(root, OWN.agent, FLEET_SYNC.codex), '\n```\n  git merge origin/main\n```\n');
    const r = run(['--root', root]);
    assert.equal(r.status, 1, `${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /claude\/SKILL\.md:\d+: \[landing-rule\] the hand-rolled "git push\/pull origin main" recipe/);
    assert.match(r.stdout, /codex\/SKILL\.md:\d+: \[landing-rule\] the hand-rolled "git merge origin\/main" recipe/);
    assert.match(r.stdout, /2 violation\(s\)/);
  });
});

test('a "Never `git push` …" mention (the shipped wording) does not trip the rule', () => {
  withFixtures((root) => {
    const file = path.join(root, OWN.agent, FLEET_SYNC.claude);
    const before = fs.readFileSync(file, 'utf8');
    // Match the bullet by its SHAPE, not by its tail: the tail is the skill author's prose and moves
    // with it (`… or moving \`main\` by hand` today), and a test that pinned the whole line would fail
    // on an edit that has nothing to do with this lint.
    assert.match(before, NEVER_HAND_RECIPE_BULLET, 'precondition: the shipped Never list');
    const after = before.replace(
      NEVER_HAND_RECIPE_BULLET,
      '- Never `git push` or `git pull` (any form, especially `--force`), and never `git merge origin/main`; do not move `main` by hand.',
    );
    assert.notEqual(after, before, 'the fixture edit must actually change the Never list');
    fs.writeFileSync(file, after);
    const r = run(['--root', root]);
    assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
    assert.equal(r.stdout, '', 'a clean run prints nothing');
  });
});
