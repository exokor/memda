'use strict';

// Meta-tests for tools/transcript-open-lint.js: the lint runs as a
// real child process against fixture trees built fresh in a tmp dir per test.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const script = path.join(__dirname, '..', '..', '..', 'tools', 'transcript-open-lint.js');
const roots = [];

after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function fixture(files = {}, configOverrides = {}) {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-transcript-open-lint-'));
  roots.push(project);
  fs.mkdirSync(path.join(project, 'lint'), { recursive: true });
  for (const [name, source] of Object.entries(files)) {
    const file = path.join(project, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
  }
  const configPath = path.join(project, 'lint', 'transcript-open.config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    projectRoot: '..',
    baselinePath: 'transcript-open-baseline.json',
    roots: ['lib'],
    exclude: [],
    allowedModules: ['lib/transcript-source.js'],
    seedNames: ['jsonl_path', 'jsonlPath', 'rolloutPath', 'transcriptPath'],
    resolverCalls: ['locateCodexRollout'],
    pathLiterals: ['\\.jsonl'],
    dirNames: ['sessionsDir'],
    ...configOverrides,
  }, null, 2));
  return { project, configPath, baselinePath: path.join(project, 'lint', 'transcript-open-baseline.json') };
}

function run(ctx, args = []) {
  return spawnSync(process.execPath, [script, '--config', ctx.configPath, ...args], {
    cwd: ctx.project,
    env: { ...process.env, TRANSCRIPT_OPEN_LINT_ROOT: ctx.project },
    encoding: 'utf8',
  });
}

function report(ctx) {
  const result = run(ctx, ['--report']);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test('a seed-named argument to an fs call is a site; the failure lists path:line', () => {
  const ctx = fixture({ 'lib/a.js': "const fs = require('fs');\nfunction f(row) {\n  return fs.statSync(row.jsonl_path).size;\n}\n" });
  writeBaseline(ctx, []);
  const result = run(ctx);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /lib\/a\.js:3/);
});

test('name binding: a name assigned from a seed, a path.join of a carrier, a resolver result and a .jsonl literal all carry', () => {
  const ctx = fixture({
    'lib/a.js': [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      'function one(row) { const p = row.jsonlPath; return fs.existsSync(p); }',
      'function two(dir, id) { const p = path.join(dir, `${id}.jsonl`); return fs.readFileSync(p); }',
      'function three(id) { const r = locateCodexRollout(id); return fs.statSync(r); }',
      'function four(dir) { return fs.openSync(dir + "/x.jsonl", "r"); }',
      'function five(x) { return fs.statSync(x); }',
      '',
    ].join('\n'),
  });
  const out = report(ctx);
  for (const scope of ['one', 'two', 'three', 'four']) assert.match(out, new RegExp(`in ${scope}\\n`), scope);
  assert.doesNotMatch(out, /in five\n/, 'an unrelated argument is not a site (the documented failure mode)');
});

test('fs.promises, fsp and destructured fs names are all recognised', () => {
  const ctx = fixture({
    'lib/a.js': [
      "const fs = require('fs');",
      "const fsp = require('fs/promises');",
      "const { createReadStream, stat: fsStat } = require('node:fs');",
      'async function a(transcriptPath) { await fs.promises.stat(transcriptPath); }',
      'async function b(transcriptPath) { await fsp.readFile(transcriptPath); }',
      'function c(transcriptPath) { return createReadStream(transcriptPath); }',
      '',
    ].join('\n'),
  });
  const out = report(ctx);
  assert.match(out, /stat\(transcriptPath\) in a/);
  assert.match(out, /readFile\(transcriptPath\) in b/);
  assert.match(out, /createReadStream\(transcriptPath\) in c/);
});

test('allowed modules, notTranscript scopes and unioned directory scans are not sites', () => {
  const ctx = fixture({
    'lib/transcript-source.js': "const fs = require('fs');\nfunction f(jsonlPath) { return fs.statSync(jsonlPath); }\n",
    'lib/b.js': [
      "const fs = require('fs');",
      'function image(jsonlPath) { return fs.readFileSync(jsonlPath); }',
      'function scan(sessionsDir) { const names = fs.readdirSync(sessionsDir); return names.concat(listTranscriptMembersInDir(sessionsDir)); }',
      'function bareScan(sessionsDir) { return fs.readdirSync(sessionsDir); }',
      '',
    ].join('\n'),
  }, { notTranscript: [{ file: 'lib/b.js', scope: 'image', reason: 'fixture: not a transcript' }] });
  const out = report(ctx);
  assert.doesNotMatch(out, /transcript-source\.js/);
  assert.doesNotMatch(out, / in image\n/);
  assert.doesNotMatch(out, / in scan\n/, 'a scan that also lists the manifest members is compliant');
  assert.match(out, / in bareScan\n/);
});

test('notTranscript entries without a reason are refused', () => {
  const ctx = fixture({ 'lib/a.js': 'const x = 1;\n' }, { notTranscript: [{ file: 'lib/a.js', scope: 'f' }] });
  const result = run(ctx);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /need file, scope and reason/);
});

test('a generic carrier (filePath) is a seed only in a module that mentions a seed name or matches the path pattern', () => {
  const ctx = fixture({
    'lib/plain.js': "const fs = require('fs');\nfunction f(filePath) { return fs.statSync(filePath); }\n",
    'lib/rollout-reader.js': "const fs = require('fs');\nfunction f(filePath) { return fs.statSync(filePath); }\n",
    'lib/mentions.js': "const fs = require('fs');\nfunction f(filePath, row) { return [row.jsonl_path, fs.statSync(filePath)]; }\n",
  }, { contextSeedNames: ['filePath'], contextMarker: 'jsonl_path', contextFilePattern: 'rollout' });
  const out = report(ctx);
  assert.doesNotMatch(out, /lib\/plain\.js/);
  assert.match(out, /lib\/rollout-reader\.js/);
  assert.match(out, /lib\/mentions\.js/);
});

function writeBaseline(ctx, sites) {
  fs.writeFileSync(ctx.baselinePath, JSON.stringify({ version: 1, sites }, null, 2));
}

test('ratchet: --write-baseline lists today, a stale row is tolerated, a NEW site fails, --update-baseline only shrinks', () => {
  const ctx = fixture({ 'lib/a.js': "const fs = require('fs');\nfunction f(jsonlPath) { return fs.statSync(jsonlPath); }\n" });
  assert.equal(run(ctx).status, 1, 'no baseline yet');
  assert.match(run(ctx).stderr, /run --write-baseline/);
  const written = run(ctx, ['--write-baseline']);
  assert.equal(written.status, 0, written.stderr);
  assert.equal(run(ctx, ['--write-baseline']).status, 1, 'refuses to overwrite');
  assert.equal(run(ctx).status, 0);

  // Lines shift, the site stays the same: still green (rows carry no line numbers).
  fs.writeFileSync(path.join(ctx.project, 'lib', 'a.js'), "\n\n// moved\nconst fs = require('fs');\nfunction f(jsonlPath) { return fs.statSync(jsonlPath); }\n");
  assert.equal(run(ctx).status, 0);

  // A second identical site exceeds the baselined count.
  fs.writeFileSync(path.join(ctx.project, 'lib', 'a.js'), "const fs = require('fs');\nfunction f(jsonlPath) { return fs.statSync(jsonlPath); }\nfunction f2(jsonlPath) { return fs.statSync(jsonlPath); }\n");
  const grown = run(ctx);
  assert.equal(grown.status, 1);
  assert.match(grown.stderr, /lib\/a\.js:3/);
  assert.equal(run(ctx, ['--update-baseline']).status, 1, '--update-baseline never grows the baseline');

  // Fix every site: the baseline row is stale (tolerated) and --update-baseline drops it.
  fs.writeFileSync(path.join(ctx.project, 'lib', 'a.js'), 'const fs = require("fs");\n');
  assert.equal(run(ctx).status, 0);
  assert.equal(run(ctx, ['--update-baseline']).status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(ctx.baselinePath, 'utf8')).sites, []);
});

test('keep and pending reasons survive --update-baseline', () => {
  const ctx = fixture({ 'lib/a.js': "const fs = require('fs');\nfunction f(jsonlPath) { return fs.statSync(jsonlPath); }\nfunction g(jsonlPath) { return fs.readFileSync(jsonlPath); }\n" });
  assert.equal(run(ctx, ['--write-baseline']).status, 0);
  const b = JSON.parse(fs.readFileSync(ctx.baselinePath, 'utf8'));
  b.sites.find((r) => r.scope === 'f').keep = 'live stream';
  b.sites.find((r) => r.scope === 'g').pending = 'pending-marker';
  fs.writeFileSync(ctx.baselinePath, JSON.stringify(b));
  assert.equal(run(ctx, ['--update-baseline']).status, 0);
  const after = JSON.parse(fs.readFileSync(ctx.baselinePath, 'utf8'));
  assert.equal(after.sites.find((r) => r.scope === 'f').keep, 'live stream');
  assert.equal(after.sites.find((r) => r.scope === 'g').pending, 'pending-marker');
  assert.match(run(ctx).stdout, /1 keep, 1 pending/);
});

test('the checked-in CTM config passes against the checked-in baseline', () => {
  const real = path.join(__dirname, '..', 'lint', 'transcript-open.config.json');
  const result = spawnSync(process.execPath, [script, '--config', real], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});
