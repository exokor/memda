#!/usr/bin/env node
'use strict';

// landing-rule-lint.js: the landing queue replaces the prose "merge main into your branch"
// procedure, so the two checks below keep the replacement honest and the retired wording dead.
//
//   Check A -- the marked block in AGENTS.md must be byte-identical to the ctm project's
//     `lib/landing/agent-rule.txt` rendered for the `.ctm.json` target:
//     `<target>` -> target, trailing newlines trimmed, wrapped as
//     `<!-- land:begin -->\n<rule>\n<!-- land:end -->`. This is the exact render
//     `land init` writes (packages/ctm/bin/land.js renderAgentRule/writeMarkedBlock);
//     the two files are read directly, so the lint shares no runtime dependency with the CLI it
//     polices. A one-character edit inside the block fails.
//
//   Check B -- the phrases the replacement deletes must never reappear in the agent-facing rule text, and
//     (the fleet-origin main-sync skill design, rule "publish-by-hand") `land sync` must be
//     the only published way to move main: the hand recipe (`git push|pull origin main`,
//     `git merge origin/main`) must not reappear as an INSTRUCTION line. The lists are deliberately
//     tiny and live at the top of this file; a mention inside a "Never" list stays allowed.
//
// CLI: node tools/landing-rule-lint.js [--root <dir>] [--report]
//   default: exit 1 printing `file:line: message` for every violation.
//   --report: same scan, always exit 0 (inventory mode).
//   --root defaults to this script's repository root (the parent of tools/), so the lint is
//   cwd-independent; the test points it at a fixture tree.
//   A root with no `.ctm.json` is not a landing-managed repo: print one line and exit 0 (see
//   NO_CONFIG_LINE). A `.ctm.json` that IS there but unreadable/invalid still fails loudly.
//
// ── layout ──────────────────────────────────────────────────────────────────
// The same lint runs in this checkout and in the public export, where the ctm and agent project
// directories carry their export spellings. No path below is
// spelled with a directory name: the ctm and agent project directories come from the layout table
// (tools/lib-repo-layout.js `projectDirs`), which probes the tree it is handed, and `--root` is that
// tree's repository root in either layout. A literal project-directory join would name a
// directory the export does not carry, and every read below would fail there.

const fs = require('node:fs');
const path = require('node:path');
const { projectDirs } = require('./lib-repo-layout.js');

const MARK_BEGIN = '<!-- land:begin -->';
const MARK_END = '<!-- land:end -->';
const MARK_RE = /<!-- land:begin -->[\s\S]*?<!-- land:end -->/;

const AGENT_FILE = 'AGENTS.md';
const CLAUDE_FILE = 'CLAUDE.md';
const CONFIG_FILE = '.ctm.json';

// The rules text, inside the ctm project (the project id is probed from the layout table, never
// written here -- see projectDirs).
const RULE_SEGMENTS = ['lib', 'landing', 'agent-rule.txt'];
const CLAUDE_PROJECTS = ['ctm', 'memda'];
const SKILL_TEMPLATES = ['delegate-worker', 'fleet-sync'];
const SKILL_HOSTS = ['claude', 'codex'];

// The deletions this lint freezes. Keep it a small, literal list.
const FORBIDDEN_PHRASES = [
  { re: /## Merged-tree checks/, what: 'the retired "## Merged-tree checks" heading', cite: 'the retired merged-tree wording' },
  { re: /the `--merged-tree` bar/, what: 'the retired "--merged-tree bar" backstop wording', cite: 'the retired merged-tree wording' },
];

// "rule publish-by-hand" (the fleet-origin main-sync skill design): `land sync` is the only
// supported way to move main, so no agent-facing file may spell out the hand recipe as an
// INSTRUCTION -- a line that IS the command, optionally indented or behind a `$ ` prompt. A mention
// inside a "Never ..." list, a table cell or inline `code` never starts the line with `git`, so it
// stays allowed (the fleet-sync SKILL.md's own Never list is exactly that).
const RECIPE_PHRASES = [
  { re: /^\s*(\$\s+)?git (push|pull) origin main\b/m, what: 'the hand-rolled "git push/pull origin main" recipe', cite: 'the publish-by-hand rule' },
  { re: /^\s*(\$\s+)?git merge origin\/main\b/m, what: 'the hand-rolled "git merge origin/main" recipe', cite: 'the publish-by-hand rule' },
];

// The ctm project's rule text, and every file whose prose is subject to Check B
// repo-audience rows plus the shipped delegate and fleet-sync skill templates), each as a
// repository-relative path built from the tree's own directory names.
function ruleRel(dirs) {
  return path.join(dirs.ctm, ...RULE_SEGMENTS);
}

function phraseFiles(dirs) {
  const files = [
    AGENT_FILE,
    CLAUDE_FILE,
    ...CLAUDE_PROJECTS.map((project) => path.join(dirs[project], CLAUDE_FILE)),
  ];
  for (const template of SKILL_TEMPLATES) {
    for (const host of SKILL_HOSTS) {
      files.push(path.join(dirs['memda'], 'skills', '_templates', template, 'templates', host, 'SKILL.md'));
    }
  }
  return files;
}

function renderAgentRule(raw, target) {
  return raw.replace(/\n+$/, '').replace(/<target>/g, target);
}

function expectedBlock(raw, target) {
  return `${MARK_BEGIN}\n${renderAgentRule(raw, target)}\n${MARK_END}`;
}

function readTarget(root) {
  const file = path.join(root, CONFIG_FILE);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    throw new Error(`cannot read ${CONFIG_FILE}: ${error.message}`);
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${CONFIG_FILE} is not valid JSON: ${error.message}`);
  }
  const target = data && data.landing && data.landing.target;
  if (typeof target !== 'string' || target === '') {
    throw new Error(`${CONFIG_FILE}: landing.target is missing`);
  }
  return target;
}

// `.ctm.json` is a landing config: it names the branch the landing queue integrates into, so its
// absence is the normal state of a tree the landing queue does not manage. Absent is a SKIP,
// reported on one line, never a failure; present-but-invalid keeps failing loudly through readTarget
// below.
const NO_CONFIG_LINE = '[landing-rule-lint] no .ctm.json: not a landing-managed repo, skipped';

function hasLandingConfig(root) {
  return fs.existsSync(path.join(root, CONFIG_FILE));
}

function lineOf(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text[i] === '\n') line += 1;
  }
  return line;
}

function readText(file, violations, relPath) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    violations.push({ file: relPath, line: 1, message: `cannot read file: ${error.message}` });
    return null;
  }
}

function checkMarkedBlock(root, dirs, violations) {
  const agentRel = AGENT_FILE;
  const ruleFile = ruleRel(dirs);
  const agentText = readText(path.join(root, agentRel), violations, agentRel);
  const ruleText = readText(path.join(root, ruleFile), violations, ruleFile);
  if (agentText === null || ruleText === null) return;
  let target;
  try {
    target = readTarget(root);
  } catch (error) {
    violations.push({ file: CONFIG_FILE, line: 1, message: error.message });
    return;
  }
  const match = MARK_RE.exec(agentText);
  if (!match) {
    violations.push({
      file: agentRel,
      line: 1,
      message: `missing the ${MARK_BEGIN} … ${MARK_END} rule block`,
    });
    return;
  }
  const expected = expectedBlock(ruleText, target);
  if (match[0] !== expected) {
    violations.push({
      file: agentRel,
      line: lineOf(agentText, match.index),
      message: `the marked landing block is not byte-identical to ${ruleFile} rendered for target "${target}"`,
    });
  }
}

function checkForbiddenPhrases(root, dirs, violations) {
  for (const relPath of phraseFiles(dirs)) {
    const text = readText(path.join(root, relPath), violations, relPath);
    if (text === null) continue;
    for (const { re, what, cite } of [...FORBIDDEN_PHRASES, ...RECIPE_PHRASES]) {
      const m = re.exec(text);
      if (m) {
        violations.push({
          file: relPath,
          line: lineOf(text, m.index),
          message: `${what} must not reappear (${cite})`,
        });
      }
    }
  }
}

// The ctm and agent project directories, from the layout table. A tree carrying `.ctm.json` but
// neither directory cannot be checked at all, so it fails loudly rather than reading nothing: the
// probe is what decides the names, and finding none of them means this is not a tree the lint knows.
function resolveProjects(root, violations) {
  const dirs = projectDirs(root);
  const missing = CLAUDE_PROJECTS.filter((project) => typeof dirs[project] !== 'string');
  if (missing.length === 0) return dirs;
  violations.push({
    file: CONFIG_FILE,
    line: 1,
    message: `the project director${missing.length === 1 ? 'y' : 'ies'} ${missing.map((p) => `"${p}"`).join(', ')} `
      + '(tools/lib-repo-layout.js projectDirs) name no directory of this tree, so the landing rule text cannot be read',
  });
  return null;
}

function parseArgs(argv) {
  const opts = { root: path.resolve(__dirname, '..'), report: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') {
      const value = argv[++i];
      if (value === undefined) throw new Error('--root requires a directory');
      opts.root = path.resolve(value);
    } else if (arg === '--report') {
      opts.report = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else {
      throw new Error(`unknown argument ${JSON.stringify(arg)}`);
    }
  }
  return opts;
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`[landing-rule] ${error.message}\n`);
    return 2;
  }
  if (opts.help) {
    process.stdout.write('usage: node tools/landing-rule-lint.js [--root <dir>] [--report]\n');
    return 0;
  }

  if (!hasLandingConfig(opts.root)) {
    process.stdout.write(`${NO_CONFIG_LINE}\n`);
    return 0;
  }

  const violations = [];
  const dirs = resolveProjects(opts.root, violations);
  if (dirs !== null) {
    checkMarkedBlock(opts.root, dirs, violations);
    checkForbiddenPhrases(opts.root, dirs, violations);
  }

  if (violations.length === 0) {
    if (opts.report) process.stdout.write('[landing-rule] no violations\n');
    return 0;
  }
  for (const v of violations) {
    process.stdout.write(`${v.file}:${v.line}: [landing-rule] ${v.message}\n`);
  }
  process.stdout.write(`[landing-rule] ${violations.length} violation(s)\n`);
  return opts.report ? 0 : 1;
}

process.exitCode = main();
