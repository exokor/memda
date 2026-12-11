'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const assert = require('node:assert/strict');

const root = path.join(__dirname, '..');
const cli = path.join(root, 'bin', 'compare-published-composer.js');
const { CONTROL } = require('../lib/published-composer-control');

function trials(presentationP95 = 80, presentationMax = 180) {
  return Array.from({ length: 5 }, () => ({
    dispatch: { p95: 0.4, p99: 0.8 },
    presentation: { p50: 40, p95: presentationP95, p99: 150, max: presentationMax, timeouts: 0 },
    hostLoad: 0.2,
  }));
}

test('comparison CLI passes a quiet non-inferior five-pair result', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'composer-control-cli-'));
  const published = path.join(dir, 'published.json');
  const current = path.join(dir, 'current.json');
  fs.writeFileSync(published, JSON.stringify({ control: CONTROL, trials: trials(80) }));
  fs.writeFileSync(current, JSON.stringify({ trials: trials(82) }));
  const result = spawnSync(process.execPath, [cli, '--published', published, '--current', current], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /COMPOSER NON-INFERIORITY: PASS/);
});

test('comparison CLI fails a visible p95 regression', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'composer-control-cli-'));
  const published = path.join(dir, 'published.json');
  const current = path.join(dir, 'current.json');
  fs.writeFileSync(published, JSON.stringify({ control: CONTROL, trials: trials(80) }));
  const regressed = trials(82).map(row => ({
    ...row,
    presentation: { ...row.presentation, p95: 101 },
  }));
  fs.writeFileSync(current, JSON.stringify({ trials: regressed }));
  const result = spawnSync(process.execPath, [cli, '--published', published, '--current', current], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /presentation p95 101\.000ms exceeds 100\.000ms/);
});

test('control CLI plans exactly ten alternating isolated browser trials from an explicit artifact root', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'composer-control-artifact-'));
  const artifact = path.join(dir, 'template');
  fs.mkdirSync(path.join(artifact, 'packages', 'ctm', 'public'), { recursive: true });
  fs.writeFileSync(path.join(artifact, 'package.json'), JSON.stringify({ name: 'memda', version: CONTROL.version }));
  fs.writeFileSync(path.join(artifact, 'packages', 'ctm', 'server.js'), "'use strict';\n");
  fs.writeFileSync(path.join(artifact, 'packages', 'ctm', 'public', 'index.html'), '<!doctype html>');
  const result = spawnSync(process.execPath, [cli, '--artifact-root', artifact, '--dry-run'], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const plan = JSON.parse(result.stdout);
  assert.equal(plan.trials.length, 10);
  assert.deepEqual(plan.trials.map(row => row.label), [
    'published', 'candidate', 'published', 'candidate', 'published',
    'candidate', 'published', 'candidate', 'published', 'candidate',
  ]);
  assert.equal(plan.trials.every(row => row.serverRoot === artifact || row.serverRoot === root), true);
});

test('control CLI refuses an artifact lab or retained output inside the repository', () => {
  const result = spawnSync(process.execPath, [cli, '--artifact-root', root, '--output-dir', root, '--dry-run'], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /outside the repository/);
});

test('control CLI cannot certify an explicit directory without npm integrity provenance', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'composer-control-unverified-'));
  const result = spawnSync(process.execPath, [cli, '--artifact-root', dir], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /planning-only/);
});

test('actual comparison CLI returns NOT-MEASURED for either unqualified side with fast numeric rows', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'composer-control-unqualified-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const published = path.join(dir, 'published.json');
  const current = path.join(dir, 'current.json');
  for (const side of ['published', 'current']) {
    const publishedTrials = trials();
    const currentTrials = trials();
    (side === 'published' ? publishedTrials : currentTrials)[0].performanceQualification = 'UNQUALIFIED';
    fs.writeFileSync(published, JSON.stringify({ control: CONTROL, trials: publishedTrials }));
    fs.writeFileSync(current, JSON.stringify({ trials: currentTrials }));
    const result = spawnSync(process.execPath, [cli, '--published', published, '--current', current], { encoding: 'utf8' });
    assert.equal(result.status, 3, result.stderr + result.stdout);
    assert.match(result.stdout, /COMPOSER NON-INFERIORITY: NOT-MEASURED/);
    assert.match(result.stdout, /UNQUALIFIED/);
    assert.doesNotMatch(result.stdout, /NON-INFERIORITY: PASS/);
  }
});

test('actual comparison CLI retains inventory, artifact and JSON-error failures with unqualified evidence', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'composer-control-invalid-evidence-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const published = path.join(dir, 'published.json');
  const current = path.join(dir, 'current.json');
  const marked = trials().map(row => ({ ...row, performanceQualification: 'UNQUALIFIED' }));
  const compare = () => spawnSync(process.execPath, [cli, '--published', published, '--current', current], { encoding: 'utf8' });
  fs.writeFileSync(published, JSON.stringify({ control: CONTROL, trials: marked }));
  fs.writeFileSync(current, JSON.stringify({ trials: marked.slice(1) }));
  const missing = compare();
  assert.equal(missing.status, 1, missing.stderr + missing.stdout);
  assert.match(missing.stdout, /FAIL/);
  fs.writeFileSync(published, JSON.stringify({ control: { ...CONTROL, integrity: 'wrong' }, trials: marked }));
  fs.writeFileSync(current, JSON.stringify({ trials: marked }));
  const identity = compare();
  assert.equal(identity.status, 1, identity.stderr + identity.stdout);
  assert.match(identity.stdout, /immutable|integrity/);
  fs.writeFileSync(published, JSON.stringify({ control: CONTROL, trials: marked }));
  fs.writeFileSync(current, '{');
  const malformed = compare();
  assert.equal(malformed.status, 2);
  assert.match(malformed.stderr, /comparison failed/);
});
