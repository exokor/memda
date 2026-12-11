'use strict';

// Lint: CTM ships
// exactly two skills, in one plugin named `ctm`, and their canonical invocations are /ctm:sa and
// /ctm:delegate in Claude Code, $ctm:sa and $ctm:delegate in Codex. Every CTM-authored text
// names them that way. A bare /sa, /delegate, $sa or $delegate creeping back in is exactly the
// regression that produced the three-names-on-three-boxes incident, so this file scans the
// CTM-authored surface for it.
//
// The file list is EXPLICIT, not a glob: a new file that names the skills must be added here (a miss
// is then visible in review), and `fleet-sync` — a tools-repo skill, whose bare
// /fleet-sync / $fleet-sync is correct — is deliberately not part of this check.
//
// The check is not "never write a bare name": the descriptions must keep the bare word inside a
// parenthesised "or" clause or intent matching stops firing ("Use when the user invokes
// /ctm:delegate (or /delegate)"), and `memda_program_start` must keep the bare forms ACCEPTED
// ("typed /ctm:sa or $ctm:sa themselves (or bare /sa, $sa)"). The allowance is that clause and
// nothing else.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { projectDirs, NAME_TO_PROJECT } = require('../../../tools/lib-repo-layout');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
// Layout names come from the one repository layout table, never from literals (layout-literal-lint).
const DIRS = projectDirs();
const AGENT_DIR = DIRS[NAME_TO_PROJECT.get('@memda/agent')];
const INSTALLER_DIR = DIRS[NAME_TO_PROJECT.get('@memda/installer')];

// The bare-invocation shape: a `/` or `$` immediately before `sa`/`delegate`, not preceded by a word
// character or `:` (so the canonical /ctm:sa, $ctm:delegate never match, and neither does a path
// segment such as `skills/delegate` or a URL) and not followed by another name character.
const BARE_INVOCATION = /(?<![\w:])[/$](sa|delegate)\b/g;

// The one deliberate exception: a parenthesised clause that offers the bare form as an alternative.
// The clause is the allowance, never the file: the same name outside the parentheses is a finding.
const PARENTHESISED_OR = /\([^()]*\bor\b[^()]*\)/g;

/**
 * Every bare skill invocation in `text` that is not inside a parenthesised "or" clause.
 * @returns {Array<{token: string, line: number}>} sorted by position; empty means clean.
 */
function findBareSkillInvocations(text) {
  const source = String(text || '');
  const allowed = [];
  for (const match of source.matchAll(PARENTHESISED_OR)) {
    allowed.push([match.index, match.index + match[0].length]);
  }
  const findings = [];
  for (const match of source.matchAll(BARE_INVOCATION)) {
    const start = match.index;
    const end = start + match[0].length;
    if (allowed.some(([from, to]) => start >= from && end <= to)) continue;
    findings.push({ token: match[0], line: source.slice(0, start).split('\n').length });
  }
  return findings;
}

/** The templates of the two skills the `ctm` plugin ships, plus every CTM-authored file that names
 *  them. `/**` under a template dir is walked whole: VERSION and released-sha256.json are text too. */
const TEMPLATE_DIRS = ['delegate-worker', 'super-agent'].map((dir) => path.join(AGENT_DIR, 'skills', '_templates', dir));
const NAMED_FILES = [
  path.join(AGENT_DIR, 'lib', 'program-tools.js'),
  'AGENTS.md',
  path.join(DIRS.ctm, 'lib', 'ctm-plugin.js'),
  path.join(INSTALLER_DIR, 'lib', 'ctm-plugin-install.js'),
  path.join(DIRS.ctm, 'public', 'js', 'app', 'models-tab.js'),
];

function walkFiles(absDir) {
  if (!fs.existsSync(absDir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
    const abs = path.join(absDir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(abs));
    else if (entry.isFile()) out.push(abs);
  }
  return out;
}

function scannedFiles() {
  const files = [];
  for (const dir of TEMPLATE_DIRS) files.push(...walkFiles(path.join(REPO_ROOT, dir)));
  // A named file this tree does not carry is skipped, like a missing template dir above: the OSS export
  // ships no create-memda ctm-plugin-install.js, and a file that is not there names no skill.
  for (const rel of NAMED_FILES) {
    const abs = path.join(REPO_ROOT, rel);
    if (fs.existsSync(abs)) files.push(abs);
  }
  return [...new Set(files)].sort();
}

const FINDING_HINT = 'names a CTM skill by a bare invocation; use /ctm:sa | $ctm:sa | /ctm:delegate | $ctm:delegate (a bare form is allowed only inside a parenthesised "or" clause)';

for (const file of scannedFiles()) {
  const rel = path.relative(REPO_ROOT, file).split(path.sep).join('/');
  test(`no bare skill invocation in ${rel}`, () => {
    const owner = require('../../../tools/logical-source').manifestFor(rel, { root: REPO_ROOT });
    const source = owner?.version === 3 && owner.kind === 'browser-classic'
      ? require('../bin/frontend-source').readFrontendSource(file) : fs.readFileSync(file, 'utf8');
    const findings = findBareSkillInvocations(source);
    assert.deepEqual(
      findings,
      [],
      `${rel} ${FINDING_HINT} — found ${findings.map((f) => `line ${f.line}: ${f.token}`).join(', ')}`,
    );
  });
}

// meta: the checker is not vacuous. An in-memory copy of the super-agent Claude template with
// one bare /sa added must be reported -- the real file is never written by this test.
test('meta: a bare /sa injected into the super-agent Claude template text is reported', () => {
  const template = fs.readFileSync(
    path.join(REPO_ROOT, AGENT_DIR, 'skills', '_templates', 'super-agent', 'templates', 'claude', 'SKILL.md'),
    'utf8',
  );
  assert.deepEqual(findBareSkillInvocations(template), [], 'sanity: the real template is clean');
  const injected = template.replace('## Names', 'Type /sa to start a program.\n\n## Names');
  assert.notEqual(injected, template, 'the injection point exists in the template');
  const findings = findBareSkillInvocations(injected);
  assert.equal(findings.length, 1, JSON.stringify(findings));
  assert.equal(findings[0].token, '/sa');
  assert.ok(findings[0].line > 0);
});

test('the allowance is the parenthesised "or" clause only, and the canonical names never match', () => {
  // The deliberate convenience mentions stay clean.
  assert.deepEqual(findBareSkillInvocations('Use when the user invokes /ctm:delegate (or /delegate) or asks for the worker-reviewer workflow.'), []);
  assert.deepEqual(findBareSkillInvocations('Call it only when the owner typed /ctm:sa or $ctm:sa themselves (or bare /sa, $sa), and then call it at once.'), []);
  // The canonical names, in prose and in code.
  assert.deepEqual(findBareSkillInvocations('Invoke with `/ctm:delegate [model phrase] <task>` (`$ctm:delegate` is the Codex form).'), []);
  assert.deepEqual(findBareSkillInvocations("var claudeInvocation = '/ctm:' + safeName;"), []);
  // A path segment or a URL is not an invocation.
  assert.deepEqual(findBareSkillInvocations('shape: `~/.claude/skills/delegate/SKILL.md`, see https://example.test/sa'), []);
  // Outside the clause, both harnesses' forms are findings.
  assert.deepEqual(findBareSkillInvocations('The owner types $sa to start.').map((f) => f.token), ['$sa']);
  assert.deepEqual(findBareSkillInvocations('a\nb /delegate').map((f) => f.line), [2]);
  assert.deepEqual(findBareSkillInvocations('say `/sa` or `/delegate`').map((f) => f.token), ['/sa', '/delegate']);
});
