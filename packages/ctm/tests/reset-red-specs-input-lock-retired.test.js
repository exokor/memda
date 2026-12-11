'use strict';

// Input hold/replay is deleted and the state_sync_gap input lock stays RETIRED, not
// restored. This is the contract pin: projectInputOwnership must not exist (definition or
// export), the string literal `state_sync_gap` must appear nowhere under public/, and the
// STATE_SYNC_GAP_TTL_MS backstop comment must not claim it still gates raw input.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const publicRoot = path.join(root, 'public');

function walk(dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(?:js|html)$/.test(entry.name)) out.push(full);
  }
  return out;
}

test('(a) projectInputOwnership has zero function definitions and is not exported from resume-state.js', () => {
  const resumeStatePath = path.join(publicRoot, 'js', 'resume-state.js');
  const source = fs.readFileSync(resumeStatePath, 'utf8');

  const defMatches = source.match(/function\s+projectInputOwnership\s*\(/g) || [];
  assert.equal(
    defMatches.length,
    0,
    `projectInputOwnership must have zero function definitions in resume-state.js; found ${defMatches.length}`,
  );

  const assignMatches = source.match(/projectInputOwnership\s*[:=]/g) || [];
  assert.equal(
    assignMatches.length,
    0,
    `projectInputOwnership must not be assigned in resume-state.js; found ${assignMatches.length}`,
  );

  const lastReturnIdx = source.lastIndexOf('return {');
  assert.ok(lastReturnIdx >= 0, 'resume-state.js must have a module export return block');
  const exportBlock = source.slice(lastReturnIdx);
  assert.ok(
    !/\bprojectInputOwnership\b/.test(exportBlock),
    `resume-state.js export list must not contain projectInputOwnership:\n${exportBlock}`,
  );
});

test('(b) the string literal state_sync_gap appears in no file under public/', () => {
  const files = walk(publicRoot, []);
  const offenders = [];
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    const lines = source.split(/\r?\n/);
    lines.forEach((line, idx) => {
      if (line.includes('state_sync_gap')) {
        offenders.push(`${path.relative(root, file)}:${idx + 1}`);
      }
    });
  }
  assert.deepEqual(
    offenders,
    [],
    `state_sync_gap must appear nowhere under public/; found:\n${offenders.join('\n')}`,
  );
});

test('(c) the STATE_SYNC_GAP_TTL_MS backstop comment no longer claims it gates raw input', () => {
  const indexPath = path.join(publicRoot, 'index.html');
  const source = fs.readFileSync(indexPath, 'utf8');
  const lines = source.split(/\r?\n/);
  const anchorIdx = lines.findIndex((line) => line.includes('STATE_SYNC_GAP_TTL'));
  assert.ok(anchorIdx >= 0, 'STATE_SYNC_GAP_TTL must exist in public/index.html to locate the comment block');
  const start = Math.max(0, anchorIdx - 12);
  const end = Math.min(lines.length, anchorIdx + 13);
  const block = lines.slice(start, end).join('\n');
  assert.ok(
    !block.includes('gates raw input'),
    `STATE_SYNC_GAP_TTL comment block must not say "gates raw input":\n${block}`,
  );
  assert.ok(
    !block.includes('state_sync_gap blocker'),
    `STATE_SYNC_GAP_TTL comment block must not say "state_sync_gap blocker":\n${block}`,
  );
});
