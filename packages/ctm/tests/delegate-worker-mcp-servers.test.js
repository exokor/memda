'use strict';

// Resolution rules:
// resolveNamedMcpServers() reads user-scope `~/.claude.json` and project `<cwd>/.mcp.json`,
// with project shadowing user on a name collision, and treats absent/unreadable files as
// empty (everything under a per-test temp HOME/cwd, never in-tree).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsPromises = require('node:fs/promises');
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');

const { withTestHome } = require('./helpers/lib-test-home');
const { resolveNamedMcpServers } = require('../lib/session-create/worker-mcp-servers');
// `<cwd>/.mcp.json` is read only when the directory that HOLDS it is trusted
// (lib/trusted-repos.js#isTrustedConfigDir), so a test that wants the project source pins its
// per-test temp cwd onto the list and resets the module afterwards.
const trustedRepos = require('../lib/trusted-repos');

function trustDir(t, dir) {
  trustedRepos.configure({
    getSetting: (key, fallback) => (key === trustedRepos.SETTING_KEY ? [fs.realpathSync(dir)] : fallback),
  });
  t.after(() => { trustedRepos._reset(); });
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data));
}

function writeBrief(t, contents) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-worker-brief-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const briefPath = path.join(dir, 'brief.md');
  fs.writeFileSync(briefPath, contents);
  return briefPath;
}

test('resolveNamedMcpServers: known user-scope name resolves from ~/.claude.json', async (t) => {
  const { home, dataDir } = withTestHome(t);
  writeJson(path.join(home, '.claude.json'), {
    mcpServers: { 'memda': { command: 'node', args: ['memda-mcp-stdio.js'] } },
  });
  const result = await resolveNamedMcpServers(['memda'], { cwd: dataDir, homedir: () => home });
  assert.deepEqual(result, { mcpServers: { 'memda': { command: 'node', args: ['memda-mcp-stdio.js'] } }, missing: [] });
});

test('resolveNamedMcpServers: known project name resolves from <cwd>/.mcp.json', async (t) => {
  const { home, dataDir } = withTestHome(t);
  trustDir(t, dataDir);
  writeJson(path.join(dataDir, '.mcp.json'), {
    mcpServers: { 'project-tool': { command: 'node', args: ['tool.js'] } },
  });
  const result = await resolveNamedMcpServers(['project-tool'], { cwd: dataDir, homedir: () => home });
  assert.deepEqual(result, { mcpServers: { 'project-tool': { command: 'node', args: ['tool.js'] } }, missing: [] });
});

test('resolveNamedMcpServers: project definition shadows user-scope on the same name', async (t) => {
  const { home, dataDir } = withTestHome(t);
  trustDir(t, dataDir);
  writeJson(path.join(home, '.claude.json'), {
    mcpServers: { shared: { command: 'user-version' } },
  });
  writeJson(path.join(dataDir, '.mcp.json'), {
    mcpServers: { shared: { command: 'project-version' } },
  });
  const result = await resolveNamedMcpServers(['shared'], { cwd: dataDir, homedir: () => home });
  assert.deepEqual(result, { mcpServers: { shared: { command: 'project-version' } }, missing: [] });
});

test('resolveNamedMcpServers: unknown name lands in missing, no throw', async (t) => {
  const { home, dataDir } = withTestHome(t);
  writeJson(path.join(home, '.claude.json'), { mcpServers: { known: { command: 'x' } } });
  const result = await resolveNamedMcpServers(['known', 'nope'], { cwd: dataDir, homedir: () => home });
  assert.deepEqual(result.mcpServers, { known: { command: 'x' } });
  assert.deepEqual(result.missing, ['nope']);
});

test('resolveNamedMcpServers: absent files resolve to empty, every requested name missing', async (t) => {
  const { home, dataDir } = withTestHome(t);
  const result = await resolveNamedMcpServers(['nope'], { cwd: dataDir, homedir: () => home });
  assert.deepEqual(result, { mcpServers: {}, missing: ['nope'] });
});

test('resolveNamedMcpServers: no requested names is a no-op, even with unreadable/absent files', async (t) => {
  const { home, dataDir } = withTestHome(t);
  const result = await resolveNamedMcpServers([], { cwd: dataDir, homedir: () => home });
  assert.deepEqual(result, { mcpServers: {}, missing: [] });
});

test('resolveNamedMcpServers: malformed JSON in ~/.claude.json resolves to empty, not a throw', async (t) => {
  const { home, dataDir } = withTestHome(t);
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, '.claude.json'), '{ not valid json');
  const result = await resolveNamedMcpServers(['anything'], { cwd: dataDir, homedir: () => home });
  assert.deepEqual(result, { mcpServers: {}, missing: ['anything'] });
});

test('resolveNamedMcpServers: dedupes repeated names', async (t) => {
  const { home, dataDir } = withTestHome(t);
  writeJson(path.join(home, '.claude.json'), { mcpServers: { known: { command: 'x' } } });
  const result = await resolveNamedMcpServers(['known', 'known'], { cwd: dataDir, homedir: () => home });
  assert.deepEqual(result, { mcpServers: { known: { command: 'x' } }, missing: [] });
});

test('loadWorkerBrief substitutes every placeholder and hashes original and rendered bytes', async (t) => {
  const { loadWorkerBrief } = require('../lib/session-create/worker-brief');
  const original = '## Work\nRead src/main.js and tests/main.test.js.\n\n## Report path\nReport path: `{{report_path}}`\n\nWrite {{report_path}} twice: {{report_path}}';
  const briefPath = writeBrief(t, original);
  const reportPath = path.join(path.dirname(briefPath), 'reports', 'final "report".md');
  const result = await loadWorkerBrief(briefPath, { reportPath });
  const expectedText = original.replaceAll('{{report_path}}', reportPath);
  assert.equal(result.renderedText, expectedText);
  assert.equal(result.originalSha256, crypto.createHash('sha256').update(Buffer.from(original)).digest('hex'));
  assert.equal(result.renderedSha256, crypto.createHash('sha256').update(Buffer.from(expectedText)).digest('hex'));
});

test('loadWorkerBrief rejects a different absolute or backticked relative report declaration', async (t) => {
  const { loadWorkerBrief } = require('../lib/session-create/worker-brief');
  const briefPath = writeBrief(t, '## Report path\nReport path: `other-report.md`\n');
  await assert.rejects(
    loadWorkerBrief(briefPath, { reportPath: path.join(path.dirname(briefPath), 'canonical.md') }),
    (err) => err.code === 'brief_report_path_conflict',
  );
  const absoluteBrief = writeBrief(t, '## Report path\nReport path: /tmp/different-report.md\n');
  await assert.rejects(
    loadWorkerBrief(absoluteBrief, { reportPath: '/tmp/canonical-report.md' }),
    (err) => err.code === 'brief_report_path_conflict',
  );
});

test('loadWorkerBrief rejects observed Write-report and standalone path declarations only inside Report path', async (t) => {
  const { loadWorkerBrief } = require('../lib/session-create/worker-brief');
  for (const declaration of [
    'Write the report to `/scratch/report.md`:',
    'Write your report to `different.md`',
    '/scratch/standalone.md',
    '`standalone-relative.md`',
  ]) {
    const briefPath = writeBrief(t, `## Report path\n${declaration}\n`);
    await assert.rejects(
      loadWorkerBrief(briefPath, { reportPath: path.join(path.dirname(briefPath), 'canonical.md') }),
      (err) => err.code === 'brief_report_path_conflict',
      declaration,
    );
  }
});

test('sentence punctuation after a labeled or Write-report declaration is ignored', async (t) => {
  const { loadWorkerBrief } = require('../lib/session-create/worker-brief');
  const canonical = '/tmp/mcp-canonical/deadbeef-692c-428f-aa91-beeb0087b69f.md';
  for (const declaration of [
    `Write your report to ${canonical}.`,
    `Report path: ${canonical};`,
    `Report path: ${canonical},`,
  ]) {
    const briefPath = writeBrief(t, `## Report path\n${declaration}\n`);
    const result = await loadWorkerBrief(briefPath, { reportPath: canonical });
    assert.ok(result.renderedText.includes(canonical), declaration);
  }
});

test('sentence punctuation does not hide a conflicting declared path', async (t) => {
  const { loadWorkerBrief } = require('../lib/session-create/worker-brief');
  const briefPath = writeBrief(t, '## Report path\nWrite your report to /tmp/other/path.md.\n');
  await assert.rejects(
    loadWorkerBrief(briefPath, { reportPath: '/tmp/canonical-report.md' }),
    (err) => err.code === 'brief_report_path_conflict'
      && err.message.includes('/tmp/other/path.md')
      && !err.message.includes('/tmp/other/path.md.')
      && err.details.declared === '/tmp/other/path.md',
  );
});

test('loadWorkerBrief accepts the canonical placeholder in a Write-report declaration', async (t) => {
  const { loadWorkerBrief } = require('../lib/session-create/worker-brief');
  const original = '## Report path\nWrite your report to `{{report_path}}`\n';
  const briefPath = writeBrief(t, original);
  const reportPath = path.join(path.dirname(briefPath), 'canonical.md');
  const result = await loadWorkerBrief(briefPath, { reportPath });
  assert.equal(result.renderedText, original.replaceAll('{{report_path}}', reportPath));
  assert.equal(result.renderedText.includes('## Final result'), false);
});

test('loadWorkerBrief enforces maxBytes after placeholder expansion', async (t) => {
  const { loadWorkerBrief } = require('../lib/session-create/worker-brief');
  const original = '{{report_path}}\n'.repeat(8);
  const briefPath = writeBrief(t, original);
  await assert.rejects(
    loadWorkerBrief(briefPath, { reportPath: `/tmp/${'long-path-segment/'.repeat(12)}result.md`, maxBytes: Buffer.byteLength(original) }),
    (err) => err.code === 'brief_too_large',
  );
});

test('loadWorkerBrief ignores source paths outside the report section and accepts launcher-supplied path text', async (t) => {
  const { loadWorkerBrief } = require('../lib/session-create/worker-brief');
  const briefPath = writeBrief(t, 'Edit `src/other.md` and `tests/other.test.js`.\n\n## Report path\nThe launcher supplies the report path.\n\n## More work\nRead `src/after.md` and `tests/after.test.js`.\n');
  const reportPath = path.join(path.dirname(briefPath), 'canonical.md');
  const result = await loadWorkerBrief(briefPath, { reportPath });
  assert.ok(result.renderedText.includes('src/other.md'));
  assert.ok(result.renderedText.includes('tests/other.test.js'));
  assert.ok(result.renderedText.includes('src/after.md'));
  assert.ok(result.renderedText.includes('tests/after.test.js'));
  assert.ok(result.renderedText.includes(`Write the final result report to \`${reportPath}\`.`));
  assert.ok(result.renderedText.includes('The launcher supplies the report path.'));
});

test('loadWorkerBrief reads only maxBytes plus one byte and closes the handle on overflow', async (t) => {
  const { loadWorkerBrief } = require('../lib/session-create/worker-brief');
  const briefPath = writeBrief(t, 'a'.repeat(4096));
  const originalOpen = fsPromises.open.bind(fsPromises);
  let requestedBytes = 0;
  let closed = false;
  t.mock.method(fsPromises, 'open', async (...args) => {
    const handle = await originalOpen(...args);
    return {
      read: async (buffer, offset, length, position) => {
        requestedBytes += length;
        return handle.read(buffer, offset, length, position);
      },
      close: async () => {
        closed = true;
        return handle.close();
      },
    };
  });
  await assert.rejects(
    loadWorkerBrief(briefPath, { reportPath: path.join(path.dirname(briefPath), 'out.md'), maxBytes: 8 }),
    (err) => err.code === 'brief_too_large',
  );
  assert.ok(requestedBytes <= 9, `requested ${requestedBytes} bytes`);
  assert.equal(closed, true);
});

test('loadWorkerBrief closes the opened file handle when reading fails', async (t) => {
  const { loadWorkerBrief } = require('../lib/session-create/worker-brief');
  const briefPath = writeBrief(t, 'read failure');
  const originalOpen = fsPromises.open.bind(fsPromises);
  let closed = false;
  t.mock.method(fsPromises, 'open', async (...args) => {
    const handle = await originalOpen(...args);
    return {
      read: async () => { throw new Error('simulated read error'); },
      close: async () => {
        closed = true;
        return handle.close();
      },
    };
  });
  await assert.rejects(
    loadWorkerBrief(briefPath, { reportPath: path.join(path.dirname(briefPath), 'out.md') }),
    (err) => err.code === 'brief_unreadable',
  );
  assert.equal(closed, true);
});

test('loadWorkerBrief rejects unreadable briefs and non-absolute report paths with named codes', async (t) => {
  const { loadWorkerBrief } = require('../lib/session-create/worker-brief');
  const briefPath = writeBrief(t, 'ordinary brief');
  await assert.rejects(
    loadWorkerBrief(path.join(path.dirname(briefPath), 'missing.md'), { reportPath: '/tmp/report.md' }),
    (err) => err.code === 'brief_unreadable',
  );
  await assert.rejects(
    loadWorkerBrief(briefPath, { reportPath: 'relative/report.md' }),
    (err) => err.code === 'brief_report_path_invalid',
  );
});

// Brief preflight (references + placeholders).
test('collectBriefReferences: only fenced command arguments are checked', () => {
  const { collectBriefReferences } = require('../lib/session-create/worker-brief');
  const text = [
    '# Brief',
    'See https://example.com/a/b.js and the input/output contract.',
    'New `lib/model-proxy/output-cap.js`. Glob `lib/**/*.js`, template `<path>.js`, and `{{report_path}}`.',
    '```',
    "const x = require('./lib/new-module.js');",
    'node lib/glob/*.js https://example.com/a/b.js <path>.js',
    '```',
    '## Report path',
    '`/nonexistent/report.md`',
    '## Out of scope',
    '```',
    'node bin/run-test-suite.js tests/not/there.test.js',
    '```',
    '## Next',
    '```',
    'PATH="$HOME/x/bin:$PATH" env -u CTM_PROCESS_ROLE node bin/run-test-suite.js tests/missing.test.js',
    '```',
  ].join('\n');
  const refs = collectBriefReferences(text);
  assert.deepEqual(refs.paths.sort(), ['bin/run-test-suite.js', 'tests/missing.test.js']);
  assert.deepEqual(refs.placeholders, []);
});

test('loadWorkerBrief: missing paths and unknown placeholders are named errors with details; present paths pass', async (t) => {
  const { loadWorkerBrief } = require('../lib/session-create/worker-brief');
  const briefPath = writeBrief(t, '```\nnode bin/run-test-suite.js tests/host-adoption.test.js\n```\n');
  const cwd = path.dirname(briefPath);
  const reportPath = path.join(cwd, 'out.md');
  fs.mkdirSync(path.join(cwd, 'bin'));
  fs.writeFileSync(path.join(cwd, 'bin', 'run-test-suite.js'), '');
  await assert.rejects(
    loadWorkerBrief(briefPath, { reportPath, cwd }),
    (err) => err.code === 'brief_references_missing_paths' && JSON.stringify(err.details) === JSON.stringify({ missing: ['tests/host-adoption.test.js'], lines: [2] }),
  );
  fs.mkdirSync(path.join(cwd, 'tests'));
  fs.writeFileSync(path.join(cwd, 'tests', 'host-adoption.test.js'), '');
  await loadWorkerBrief(briefPath, { reportPath, cwd });
  const bad = writeBrief(t, 'use {{report_dir}} and {{report_dir}} and {{report_path}}');
  await assert.rejects(
    loadWorkerBrief(bad, { reportPath, cwd }),
    (err) => err.code === 'brief_placeholder_unknown' && JSON.stringify(err.details) === JSON.stringify({ placeholders: ['report_dir'] }),
  );
});

// The checker stops refusing
// a path a worker is meant to CREATE, reads a fenced `cd <dir>` as the base for the relative paths
// that follow in the same block, and names the declared path in its conflict error.
test('fenced references to not-yet-existing paths the brief owns load', async (t) => {
  const { loadWorkerBrief } = require('../lib/session-create/worker-brief');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-brief-a-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'tests'));
  fs.mkdirSync(path.join(dir, 'out'));
  const briefPath = path.join(dir, 'brief.md');
  fs.writeFileSync(briefPath, [
    '## Files owned',
    '',
    '- `tests/new-a.test.js`',
    '- `out/new.json`',
    '',
    '## Commands',
    '',
    '```',
    'node --test tests/new-a.test.js',
    'node x.js --json out/new.json',
    '```',
    '',
  ].join('\n'));
  const result = await loadWorkerBrief(briefPath, { reportPath: path.join(dir, 'report.md'), cwd: dir });
  assert.ok(result.renderedText.includes('tests/new-a.test.js'));
  assert.equal(fs.existsSync(path.join(dir, 'tests', 'new-a.test.js')), false, 'the loader never creates the owned file');
});

test('an owned file under a missing directory is still refused', async (t) => {
  const { loadWorkerBrief } = require('../lib/session-create/worker-brief');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-brief-b-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const briefPath = path.join(dir, 'brief.md');
  fs.writeFileSync(briefPath, '## Files owned\n\n- `missing-dir/new.test.js`\n\n```\nnode --test missing-dir/new.test.js\n```\n');
  await assert.rejects(
    loadWorkerBrief(briefPath, { reportPath: path.join(dir, 'report.md'), cwd: dir }),
    (err) => err.code === 'brief_references_missing_paths'
      && JSON.stringify(err.details) === JSON.stringify({ missing: ['missing-dir/new.test.js'], lines: [6] }),
  );
});

test('a referenced path the brief does not own is still refused when missing', async (t) => {
  const { loadWorkerBrief } = require('../lib/session-create/worker-brief');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-brief-c-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'tests'));
  const briefPath = path.join(dir, 'brief.md');
  fs.writeFileSync(briefPath, '## Files owned\n\n- `tests/kept.test.js`\n\n```\nnode --test tests/kept.test.js tests/absent.test.js\n```\n');
  await assert.rejects(
    loadWorkerBrief(briefPath, { reportPath: path.join(dir, 'report.md'), cwd: dir }),
    (err) => err.code === 'brief_references_missing_paths'
      && JSON.stringify(err.details) === JSON.stringify({ missing: ['tests/absent.test.js'], lines: [6] }),
  );
});

test('brief_report_path_conflict names the declared path in message and details', async (t) => {
  const { loadWorkerBrief } = require('../lib/session-create/worker-brief');
  const briefPath = writeBrief(t, '## Report path\nReport path: `/tmp/declared-other.md`\n');
  await assert.rejects(
    loadWorkerBrief(briefPath, { reportPath: path.join(path.dirname(briefPath), 'canonical.md') }),
    (err) => err.code === 'brief_report_path_conflict'
      && err.message.includes('/tmp/declared-other.md')
      && err.details.declared === '/tmp/declared-other.md',
  );
});

test('a fenced `cd <dir>` bases the paths that follow it, per block', async (t) => {
  const { loadWorkerBrief } = require('../lib/session-create/worker-brief');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-brief-e-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'sub', 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'sub', 'tests'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'sub', 'scripts', 'run.js'), '');
  fs.writeFileSync(path.join(dir, 'sub', 'tests', 'a.test.js'), '');
  fs.writeFileSync(path.join(dir, 'tests', 'root.test.js'), '');
  const briefPath = path.join(dir, 'brief.md');
  fs.writeFileSync(briefPath, [
    '## Commands',
    '',
    '```',
    'cd sub',
    'node scripts/run.js tests/a.test.js',
    '```',
    '',
    '```',
    'node tests/root.test.js',
    '```',
    '',
  ].join('\n'));
  await loadWorkerBrief(briefPath, { reportPath: path.join(dir, 'report.md'), cwd: dir });

  // The same written paths missing under `sub/` are refused, and `missing` reports them as written.
  const missingBrief = path.join(dir, 'missing.md');
  fs.writeFileSync(missingBrief, '```\ncd sub\nnode scripts/run.js tests/nope.test.js\n```\n');
  await assert.rejects(
    loadWorkerBrief(missingBrief, { reportPath: path.join(dir, 'report2.md'), cwd: dir }),
    (err) => err.code === 'brief_references_missing_paths'
      && JSON.stringify(err.details) === JSON.stringify({ missing: ['tests/nope.test.js'], lines: [3] }),
  );
});

test('loadWorkerBrief: preflight of a ~260 KB brief with 500 references completes', async (t) => {
  const { loadWorkerBrief } = require('../lib/session-create/worker-brief');
  const lines = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-worker-brief-perf-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'lib'));
  for (let i = 0; i < 500; i++) {
    fs.writeFileSync(path.join(dir, 'lib', `f${i}.js`), '');
    lines.push(`node lib/f${i}.js ${'x'.repeat(480)}`);
  }
  const briefPath = path.join(dir, 'brief.md');
  fs.writeFileSync(briefPath, `\`\`\`\n${lines.join('\n')}\n\`\`\`\n`);
  const started = Date.now();
  const result = await loadWorkerBrief(briefPath, { reportPath: path.join(dir, 'out.md'), cwd: dir });
  console.log(`brief preflight: ${fs.statSync(briefPath).size} bytes, 500 references, ${Date.now() - started} ms`);
  assert.ok(result.renderedText.length > 200000);
});

// The `## Files owned`
// manifest section is inert for report parsing. The manifest door (ownedPaths -> the launch door) is
// a different gate, so a brief's prose declaration inside that section can never move, or
// conflict with, the canonical report path this loader validates.
test('a `## Files owned` manifest section is inert for the report declaration', async (t) => {
  const { loadWorkerBrief } = require('../lib/session-create/worker-brief');
  const briefPath = writeBrief(t, [
    '## Files owned',
    '',
    '- `packages/ctm/lib/session-create/worker-brief.js`',
    '',
    'New file you create: `packages/ctm/public/js/memda/location.js`',
    '',
    '## Acceptance criteria',
    '',
    'Do the work.',
    '',
  ].join('\n'));
  const reportPath = path.join(path.dirname(briefPath), 'canonical.md');
  const result = await loadWorkerBrief(briefPath, { reportPath });
  assert.ok(result.renderedText.includes('New file you create: `packages/ctm/public/js/memda/location.js`'), 'the manifest text renders verbatim');
  assert.ok(result.renderedText.includes(`Write the final result report to \`${reportPath}\`.`), 'the canonical report path is engine-supplied, never taken from the manifest');
});
