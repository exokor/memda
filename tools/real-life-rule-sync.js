#!/usr/bin/env node
'use strict';

// Checks (or rewrites) the "no real-life examples" standing-rule block in every STATIC surface CTM
// ships: the managed coding-CLI skill templates and the root instruction files.
//
// The block's text has ONE source -- packages/shared/real-life-rule.js#renderRealLifeRuleBlock().
// This tool refuses a file whose marker block is missing or not byte-equal to that render, so the
// static text can never drift from the module the code producers use.
//
// Usage: node tools/real-life-rule-sync.js --check | --write
//
// --check  exit 1 naming each file whose block is missing or drifted; exit 0 otherwise.
// --write  rewrite each block in place from renderRealLifeRuleBlock(). A MISSING block is an error
//          in both modes: --write repairs a drifted block, it never invents one (insertion is a
//          deliberate edit, made once, by hand).

const fs = require('node:fs');
const path = require('node:path');
const { BLOCK_BEGIN, BLOCK_END, renderRealLifeRuleBlock } = require('@memda/shared/real-life-rule');

const REPO_ROOT = path.resolve(__dirname, '..');

// The 8 static surfaces that must carry the block verbatim. All repo-relative, POSIX.
const TARGETS = Object.freeze([
  'packages/agent/skills/_templates/delegate-worker/templates/claude/SKILL.md',
  'packages/agent/skills/_templates/delegate-worker/templates/codex/SKILL.md',
  'packages/agent/skills/_templates/super-agent/templates/claude/SKILL.md',
  'packages/agent/skills/_templates/super-agent/templates/codex/SKILL.md',
  'packages/agent/skills/_templates/fleet-sync/templates/claude/SKILL.md',
  'packages/agent/skills/_templates/fleet-sync/templates/codex/SKILL.md',
  'CLAUDE.md',
  'AGENTS.md',
]);

/** Locate the begin..end span of the block in `text`, or null when either marker is missing. */
function blockSpanOf(text) {
  const beginAt = text.indexOf(BLOCK_BEGIN);
  if (beginAt === -1) return null;
  const endAt = text.indexOf(BLOCK_END, beginAt + BLOCK_BEGIN.length);
  if (endAt === -1) return null;
  return { beginAt, endAt: endAt + BLOCK_END.length };
}

/**
 * Check one file's block against the canonical render.
 * @param {string} filePath absolute or repo-relative path
 * @returns {{ok: boolean, file: string, reason?: string}}
 */
function checkFile(filePath) {
  const abs = path.isAbsolute(filePath) ? filePath : path.join(REPO_ROOT, filePath);
  let text;
  try {
    text = fs.readFileSync(abs, 'utf8');
  } catch (err) {
    return { ok: false, file: abs, reason: `cannot read (${err.message})` };
  }
  const span = blockSpanOf(text);
  if (!span) return { ok: false, file: abs, reason: `missing the ${BLOCK_BEGIN} .. ${BLOCK_END} block` };
  const actual = text.slice(span.beginAt, span.endAt);
  const expected = renderRealLifeRuleBlock();
  if (actual !== expected) return { ok: false, file: abs, reason: 'block text drifted from renderRealLifeRuleBlock()' };
  return { ok: true, file: abs };
}

/** Rewrite one file's block from renderRealLifeRuleBlock(). A missing block is an error. */
function writeFile(filePath) {
  const abs = path.isAbsolute(filePath) ? filePath : path.join(REPO_ROOT, filePath);
  let text;
  try {
    text = fs.readFileSync(abs, 'utf8');
  } catch (err) {
    return { ok: false, file: abs, reason: `cannot read (${err.message})` };
  }
  const span = blockSpanOf(text);
  if (!span) return { ok: false, file: abs, reason: `missing the ${BLOCK_BEGIN} .. ${BLOCK_END} block` };
  const next = text.slice(0, span.beginAt) + renderRealLifeRuleBlock() + text.slice(span.endAt);
  if (next === text) return { ok: true, file: abs };
  fs.writeFileSync(abs, next);
  return { ok: true, file: abs };
}

/**
 * Run the tool.
 * @param {string[]} argv process.argv.slice(2)-shaped args
 * @returns {number} exit code (0 ok, 1 problems, 2 usage)
 */
function run(argv = process.argv.slice(2)) {
  const check = argv.includes('--check');
  const write = argv.includes('--write');
  if (check === write) {
    console.error('Usage: node tools/real-life-rule-sync.js --check | --write');
    return 2;
  }
  let problems = 0;
  for (const rel of TARGETS) {
    const result = write ? writeFile(rel) : checkFile(rel);
    if (!result.ok) {
      problems++;
      console.error(`${write ? 'cannot rewrite' : 'drift'}: ${rel} — ${result.reason}`);
    }
  }
  if (problems) {
    console.error(`${problems} of ${TARGETS.length} files ${write ? 'could not be rewritten' : 'are out of sync with renderRealLifeRuleBlock()'}`);
    return 1;
  }
  console.log(`ok: ${TARGETS.length} files carry the real-life-rule block`);
  return 0;
}

if (require.main === module) process.exitCode = run();

module.exports = { TARGETS, checkFile, writeFile, blockSpanOf, run };
