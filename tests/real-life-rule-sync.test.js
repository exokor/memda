'use strict';

// tools/real-life-rule-sync.js — the drift check for the "no real-life examples" standing rule.
// Every static surface CTM ships must carry a block byte-equal to
// packages/shared/real-life-rule.js#renderRealLifeRuleBlock(); this tool is what turns a hand edit
// that drifts from the module into a red lint. Hermetic: a temp copy is the only thing ever written.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { TARGETS, checkFile, writeFile, run } = require('../tools/real-life-rule-sync');
const { BLOCK_BEGIN, BLOCK_END, renderRealLifeRuleBlock } = require('@memda/shared/real-life-rule');
const { resolveRepoRoot, binScript } = require('../packages/shared/repo-root.js');

const ROOT = resolveRepoRoot(__dirname);
// The script path comes from the tree's own resolver, never a 'tools' literal (the export renames it).
const SCRIPT = binScript('real-life-rule-sync.js', __dirname);

test('TARGETS is the frozen list of the eight static surfaces', () => {
  assert.equal(TARGETS.length, 8);
  assert.ok(Object.isFrozen(TARGETS));
  for (const rel of ['CLAUDE.md', 'AGENTS.md']) assert.ok(TARGETS.includes(rel), `${rel} is checked`);
  for (const skill of ['delegate-worker', 'super-agent', 'fleet-sync']) {
    for (const agent of ['claude', 'codex']) {
      assert.ok(TARGETS.includes(`packages/agent/skills/_templates/${skill}/templates/${agent}/SKILL.md`), `${skill}/${agent}`);
    }
  }
});

test('every target carries a block byte-equal to renderRealLifeRuleBlock()', () => {
  const expected = renderRealLifeRuleBlock();
  for (const rel of TARGETS) {
    const result = checkFile(rel);
    assert.equal(result.ok, true, `${rel}: ${result.reason || ''}`);
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const beginAt = text.indexOf(BLOCK_BEGIN);
    const endAt = text.indexOf(BLOCK_END, beginAt);
    assert.equal(text.slice(beginAt, endAt + BLOCK_END.length), expected, `${rel}: the block is the module's render`);
  }
});

test('run(["--check"]) exits 0 on the current tree; the CLI does too', () => {
  assert.equal(run(['--check']), 0);
  const r = spawnSync(process.execPath, [SCRIPT, '--check'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^ok: 8 files/, 'it reports the count it checked');
});

test('checkFile reports drift when one character inside the block is flipped', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'real-life-sync-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rel = TARGETS[0];
  const original = fs.readFileSync(path.join(ROOT, rel), 'utf8');

  // A block-equal copy passes a custom path through checkFile.
  const clean = path.join(dir, 'clean.md');
  fs.writeFileSync(clean, original);
  assert.equal(checkFile(clean).ok, true, 'an untouched copy is clean');

  // One flipped character inside the block is drift.
  const at = original.indexOf(renderRealLifeRuleBlock()) + BLOCK_BEGIN.length + 3;
  const flipped = original.slice(0, at) + (original[at] === 'x' ? 'y' : 'x') + original.slice(at + 1);
  assert.notEqual(flipped, original, 'the copy really changed');
  const drifted = path.join(dir, 'drifted.md');
  fs.writeFileSync(drifted, flipped);
  const driftedResult = checkFile(drifted);
  assert.equal(driftedResult.ok, false, 'a flipped block character is reported');
  assert.match(driftedResult.reason, /drift/, 'the reason names the drift');

  // A file with no block at all is a drift too, not a silent pass.
  const missing = path.join(dir, 'missing.md');
  fs.writeFileSync(missing, '# no markers here\n');
  assert.equal(checkFile(missing).ok, false, 'a missing block is refused');
  assert.match(checkFile(missing).reason, /missing/);
});

test('writeFile repairs a drifted block and refuses to invent a missing one', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'real-life-sync-w-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rel = TARGETS[0];
  const original = fs.readFileSync(path.join(ROOT, rel), 'utf8');

  const driftedFile = path.join(dir, path.basename(rel));
  const at = original.indexOf(renderRealLifeRuleBlock()) + BLOCK_BEGIN.length + 3;
  fs.writeFileSync(driftedFile, original.slice(0, at) + 'X' + original.slice(at + 1));
  assert.equal(writeFile(driftedFile).ok, true, 'the repair succeeds');
  assert.equal(checkFile(driftedFile).ok, true, 'and the file is clean afterwards');
  assert.equal(fs.readFileSync(driftedFile, 'utf8'), original, 'the rest of the file is untouched');

  const bare = path.join(dir, 'bare.md');
  fs.writeFileSync(bare, '# nothing to fix\n');
  assert.equal(writeFile(bare).ok, false, 'a missing block is an error in write mode too');
  assert.equal(fs.readFileSync(bare, 'utf8'), '# nothing to fix\n', 'and the file is not rewritten');
});

test('run() refuses an argument set that is neither --check nor --write', () => {
  assert.equal(run([]), 2);
  assert.equal(run(['--check', '--write']), 2);
  assert.equal(run(['--nope']), 2);
});
