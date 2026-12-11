'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { scanSource, run, countsFor } = require('../bin/toast-key-lint');

test('toast key scanner counts only unkeyed error and warning notifications', () => {
  const source = [
    "toast('bad', { type: 'error' });",
    "toast('warn', { type: 'warning', key: 'stable' });",
    "toast('ok', { type: 'info' });",
    "showToast('broken', 'var(--red)', 1000);",
  ].join('\n');
  const matches = scanSource(source);
  assert.equal(matches.length, 2);
  assert.deepEqual(matches.map((match) => match.line), [1, 4]);
});
test('toast key ratchet rejects a new unkeyed recurring notification', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-toast-lint-'));
  fs.mkdirSync(path.join(root, 'public'), { recursive: true });
  fs.writeFileSync(path.join(root, 'public', 'index.html'), "toast('bad', { type: 'error' });\n");
  const configPath = path.join(root, 'toast-key.config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    roots: ['public'],
    baselinePath: 'toast-key-baseline.json',
  }));
  fs.writeFileSync(path.join(root, 'toast-key-baseline.json'), JSON.stringify({ files: {} }));

  const result = run({ projectRoot: root, configPath });
  assert.equal(result.ok, false);
  assert.match(result.output, /public\/index\.html.*0.*1/);
});

test('toast key lint prepares and finalizes a closed extraction relocation', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-toast-relocation-')));
  fs.mkdirSync(path.join(root, 'public', 'js', 'terminal'), { recursive: true });
  fs.writeFileSync(path.join(root, 'public', 'index.html'),
    "toast('left', { type: 'error' });\n");
  fs.writeFileSync(path.join(root, 'public', 'js', 'terminal', 'runtime-01.js'),
    "toast('moved', { type: 'warning' });\n");
  const configPath = path.join(root, 'toast-key.config.json');
  const baselinePath = path.join(root, 'toast-key-baseline.json');
  fs.writeFileSync(configPath, JSON.stringify({
    roots: ['public'], baselinePath: 'toast-key-baseline.json',
  }));
  fs.writeFileSync(baselinePath, JSON.stringify({ files: { 'public/index.html': 2 } }));

  const prepared = run({
    projectRoot: root, configPath,
    prepareRelocation: 'public/index.html=public/js/terminal',
  });
  assert.equal(prepared.ok, true);
  let baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  assert.equal(baseline.files['public/index.html'], 2);
  assert.equal(baseline.relocations[0].ceiling, 2);
  assert.equal(run({ projectRoot: root, configPath }).ok, true,
    'the prepared relocation projects the exact post-move source and destination counts');

  const finalized = run({
    projectRoot: root, configPath,
    finalizeRelocation: 'public/index.html=public/js/terminal',
  });
  assert.equal(finalized.ok, true);
  baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  assert.deepEqual(baseline.files, {
    'public/index.html': 1,
    'public/js/terminal/runtime-01.js': 1,
  });
  assert.equal(baseline.relocations, undefined);
});

// A ratchet must not block a deletion -- a per-file count strictly BELOW its baseline is
// no longer a failure (only a rise above the recorded ceiling is), with a non-fatal
// resync notice so the baseline can be caught up in its own isolated commit.
test('toast key ratchet lets a per-file count drop below its baseline and emits a resync notice', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-toast-decrease-')));
  fs.mkdirSync(path.join(root, 'public'), { recursive: true });
  fs.writeFileSync(path.join(root, 'public', 'index.html'), "toast('bad', { type: 'error' });\n");
  const configPath = path.join(root, 'toast-key.config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    roots: ['public'],
    baselinePath: 'toast-key-baseline.json',
  }));
  fs.writeFileSync(path.join(root, 'toast-key-baseline.json'), JSON.stringify({
    files: { 'public/index.html': 3 },
  }));

  const result = run({ projectRoot: root, configPath });
  assert.equal(result.ok, true, result.output);
  assert.match(result.output, /public\/index\.html/);
  assert.match(result.output, /resync/i);
  assert.match(result.output, /--write-baseline/);
});

test('toast key ratchet still rejects a per-file count rising above its baseline', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-toast-increase-')));
  fs.mkdirSync(path.join(root, 'public'), { recursive: true });
  fs.writeFileSync(path.join(root, 'public', 'index.html'), [
    "toast('one', { type: 'error' });",
    "toast('two', { type: 'error' });",
  ].join('\n'));
  const configPath = path.join(root, 'toast-key.config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    roots: ['public'],
    baselinePath: 'toast-key-baseline.json',
  }));
  fs.writeFileSync(path.join(root, 'toast-key-baseline.json'), JSON.stringify({
    files: { 'public/index.html': 1 },
  }));

  const result = run({ projectRoot: root, configPath });
  assert.equal(result.ok, false);
  assert.match(result.output, /public\/index\.html.*expected 1.*found 2/);
});

test('toast key ratchet still rejects a raw move (source down, destination up) without a prepared relocation', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-toast-raw-move-')));
  fs.mkdirSync(path.join(root, 'public', 'js', 'terminal'), { recursive: true });
  // Source drops from 2 to 1; destination rises from 0 to 1 -- total is conserved (the
  // hallmark of a real move), but with NO relocation prepared, the destination's rise
  // above its own (absent, i.e. 0) baseline must still fail the gate outright.
  fs.writeFileSync(path.join(root, 'public', 'index.html'), "toast('left', { type: 'error' });\n");
  fs.writeFileSync(path.join(root, 'public', 'js', 'terminal', 'runtime-01.js'),
    "toast('moved', { type: 'warning' });\n");
  const configPath = path.join(root, 'toast-key.config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    roots: ['public'],
    baselinePath: 'toast-key-baseline.json',
  }));
  fs.writeFileSync(path.join(root, 'toast-key-baseline.json'), JSON.stringify({
    files: { 'public/index.html': 2 },
  }));

  const result = run({ projectRoot: root, configPath });
  assert.equal(result.ok, false);
  assert.match(result.output, /public\/js\/terminal\/runtime-01\.js.*expected 0.*found 1/);
});

// The public/js/memda-session.js and public/js/prompts.js files must carry no un-keyed error/warning
// toast -- the pin for the toast-key census item. Reuses countsFor so this never reads
// production source directly.
test('memda-session.js and prompts.js carry no unkeyed error/warning toast', () => {
  const projectRoot = path.resolve(__dirname, '..');
  const counts = countsFor(projectRoot, ['public']);
  assert.equal(counts['public/js/memda-session.js'] || 0, 0);
  assert.equal(counts['public/js/prompts.js'] || 0, 0);
});
