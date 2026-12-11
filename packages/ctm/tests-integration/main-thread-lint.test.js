'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const script = path.join(__dirname, '..', 'bin', 'main-thread-lint.js');

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-main-lint-'));
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(root, 'lib'), { recursive: true });
  writeLedger(root, []);
  fs.writeFileSync(path.join(root, 'docs', 'main-thread-sync-baseline.json'), JSON.stringify({ version: 1, entries: [] }));
  // The lint fails without its native-launch ceiling file. Ceiling 1 covers the one exempted
  // native spawn() case below; the ratchet itself is tested in tests/main-thread-lint-native-launch.test.js.
  fs.mkdirSync(path.join(root, 'lint'), { recursive: true });
  fs.writeFileSync(path.join(root, 'lint', 'main-thread-native-launch-ceiling.json'), JSON.stringify({ ceiling: 1 }));
  return root;
}

function writeLedger(root, entries) {
  fs.writeFileSync(path.join(root, 'lib', 'main-thread-lint-exemptions.json'), JSON.stringify({ version: 1, entries }, null, 2));
}

function run(root) {
  return spawnSync(process.execPath, [script], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, CTM_MAIN_THREAD_LINT_ROOT: root },
    encoding: 'utf8',
  });
}

function runWithArgs(root, args) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, CTM_MAIN_THREAD_LINT_ROOT: root },
    encoding: 'utf8',
  });
}

test('main-thread lint fails new unledgered sync calls in server.js', () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, 'server.js'), [
    "'use strict';",
    "const fs = require('node:fs');",
    "function bad() { return fs.readFileSync('/tmp/x', 'utf8'); }",
  ].join('\n'));
  const result = run(root);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /new unledgered sync-api/);
});

test('main-thread lint accepts ledger-referenced suppressions', () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, 'server.js'), [
    "'use strict';",
    "const fs = require('node:fs');",
    "function ok() { return fs.readFileSync('/tmp/x', 'utf8'); }",
  ].join('\n'));
  writeLedger(root, [{
    key: "server.js\tsync-api\tfs.readFileSync(\tfunction ok() { return fs.readFileSync('/tmp/x', 'utf8'); }",
    justification: 'Fixture-only bounded compatibility site.',
  }]);
  const result = run(root);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\[main-thread-lint\] ok/);
});

test('main-thread lint fails a naked statSync in server.js', () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, 'server.js'), [
    "'use strict';",
    "const fs = require('node:fs');",
    "function bad() { return fs.statSync('/tmp/x'); }",
  ].join('\n'));
  const result = run(root);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /new unledgered sync-api/);
  assert.match(result.stderr, /statSync/);
});

test('main-thread lint rejects an exemption without a justification', () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, 'server.js'), [
    "'use strict';",
    "const fs = require('node:fs');",
    "function bad() { return fs.statSync('/tmp/x'); }",
  ].join('\n'));
  writeLedger(root, [{
    key: "server.js\tsync-api\tfs.statSync(\tfunction bad() { return fs.statSync('/tmp/x'); }",
    justification: '',
  }]);
  const result = run(root);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /missing justification/);
});

test('main-thread lint rejects stale exemptions so removed blockers cannot be reintroduced silently', () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, 'server.js'), "'use strict';\n");
  writeLedger(root, [{
    key: "server.js\tsync-api\tfs.statSync(\tfunction removed() { return fs.statSync('/tmp/x'); }",
    justification: 'No longer present.',
  }]);
  const result = run(root);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /stale exemption/);
});

test('main-thread lint cannot auto-approve newly discovered exemptions', () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, 'server.js'), [
    "'use strict';",
    "const fs = require('node:fs');",
    "function bad() { return fs.statSync('/tmp/x'); }",
  ].join('\n'));
  const result = runWithArgs(root, ['--write-exemptions']);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /explicit owner review/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'lib', 'main-thread-lint-exemptions.json'), 'utf8')).entries, []);
});

test('main-thread lint fails new asynchronous process launches', () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, 'server.js'), [
    "'use strict';",
    "const { execFile } = require('node:child_process');",
    "function apiBad() { execFile('git', ['status'], () => {}); }",
  ].join('\n'));
  const result = run(root);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /new unledgered process-launch/);
});

test('main-thread lint accepts a process launch only with a ledgered process exemption', () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, 'server.js'), [
    "'use strict';",
    "const { spawn } = require('node:child_process');",
    "function boundedWorker() { return spawn('node', ['worker.js']); }",
  ].join('\n'));
  writeLedger(root, [{
    key: "server.js\tprocess-launch\tspawn(\tfunction boundedWorker() { return spawn('node', ['worker.js']); }",
    justification: 'Fixture-only bounded compatibility site.',
  }]);
  const result = run(root);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\[main-thread-lint\] ok/);
});

test('main-thread lint fails qualified child_process launches', () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, 'server.js'), [
    "'use strict';",
    "function apiBad() { require('node:child_process').spawn('git', ['status']); }",
  ].join('\n'));
  const result = run(root);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /new unledgered process-launch/);
});

test('main-thread lint follows destructured child_process aliases', () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, 'server.js'), [
    "'use strict';",
    "const { execFile: launchGit } = require('node:child_process');",
    "function apiBad() { launchGit('git', ['status'], () => {}); }",
  ].join('\n'));
  const result = run(root);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /new unledgered process-launch/);
});

test('main-thread lint follows child_process object aliases', () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, 'server.js'), [
    "'use strict';",
    "const processes = require('child_process');",
    "function apiBad() { processes.spawn('git', ['status']); }",
  ].join('\n'));
  const result = run(root);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /new unledgered process-launch/);
});

test('main-thread lint ignores RegExp and database exec methods', () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, 'server.js'), [
    "'use strict';",
    "function ok(re, db, text) { re.exec(text); db.exec('SELECT 1'); }",
    "// spawn('not-a-real-process')",
  ].join('\n'));
  const result = run(root);
  assert.equal(result.status, 0, result.stderr);
});

// --- Promisify(child_process launcher) aliases ------------------------------------
//
// The ratchet shipped blind to `const execFileAsync = promisify(execFile)`: the bound name never
// appears as a child_process launcher, so `BARE_PROCESS_LAUNCH_RE` could not see `execFileAsync(`
// and shipped un-ledgered. The alias is an alias of the launcher, so a
// call through it is a native launch — whichever spelling the module used.

test('main-thread lint sees a promisify(child_process.execFile) alias as a native launch', () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, 'server.js'), [
    "'use strict';",
    "const { promisify } = require('node:util');",
    "const { execFile } = require('node:child_process');",
    "const execFileAsync = promisify(execFile);",
    "async function apiBad() { return execFileAsync('git', ['status']); }",
  ].join('\n'));
  const result = run(root);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /new unledgered process-launch/);
  assert.match(result.stderr, /execFileAsync\(/);
});

test('main-thread lint sees util.promisify(<cp>.execFile) aliases too', () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, 'server.js'), [
    "'use strict';",
    "const util = require('util');",
    "const cp = require('child_process');",
    "const runGit = util.promisify(cp.execFile);",
    "function apiBad() { return runGit('git', ['status'], () => {}); }",
    "function apiBad2() { return runGit('git', ['log'], () => {}); }",
  ].join('\n'));
  const result = run(root);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /new unledgered process-launch/);
  assert.match(result.stderr, /runGit\(/);
  // Every call through the alias is a site — the rule names the binding, not one call.
  assert.equal((result.stderr.match(/new unledgered process-launch/g) || []).length, 2);
});

test('main-thread lint keeps a promisify alias of lib/process-launch, and a non-launcher, brokered', () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, 'server.js'), [
    "'use strict';",
    "const { promisify } = require('node:util');",
    "const fs = require('node:fs');",
    "const { execFile } = require('./process-launch');",
    "const brokeredGit = promisify(execFile);",
    "const readText = promisify(fs.readFile);",
    "async function ok() { await brokeredGit('git', ['status']); return readText('/tmp/x', 'utf8'); }",
    "// const commented = promisify(execFile);",
  ].join('\n'));
  const result = run(root);
  assert.equal(result.status, 0, result.stderr);
});

test('the native-launch ratchet counts a promisified launcher through its alias', () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, 'server.js'), [
    "'use strict';",
    "const { promisify } = require('node:util');",
    "const { execFile } = require('node:child_process');",
    "const execFileAsync = promisify(execFile);",
    "async function apiBad() { return execFileAsync('git', ['status']); }",
  ].join('\n'));
  const lint = require('../bin/main-thread-lint');
  const sites = lint.scan(root).filter((site) => site.kind === 'process-launch');
  assert.equal(sites.length, 1, 'the aliased call is the one scanned launch site');
  assert.equal(sites[0].token, 'execFileAsync(');
  assert.equal(
    lint.classifyLaunchSite(fs.readFileSync(path.join(root, 'server.js'), 'utf8'), sites[0].token),
    'native',
    'the alias is classified native, exactly like the launcher it aliases'
  );
  // The ratchet only counts EXEMPTED sites, so the fixture exempts this one and proves the count.
  writeLedger(root, [{ key: sites[0].key, justification: 'Fixture-only promisified launcher, counted by the ratchet.' }]);
  const ratchet = lint.nativeLaunchCeiling(root);
  assert.equal(ratchet.count, 1, 'the launch through the alias counts as native');
  assert.deepEqual(ratchet.failures, []);
});

test('main-thread lint excludes a non-exported parentPort worker entrypoint', () => {
  const root = fixture();
  fs.mkdirSync(path.join(root, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(root, 'server.js'), "'use strict';\n");
  fs.writeFileSync(path.join(root, 'lib', 'launch-worker.js'), [
    "'use strict';",
    "const fs = require('node:fs');",
    "const { parentPort } = require('node:worker_threads');",
    "parentPort.on('message', () => parentPort.postMessage(fs.readFileSync('/tmp/x', 'utf8')));",
  ].join('\n'));
  const result = run(root);
  assert.equal(result.status, 0, result.stderr);
});

test('main-thread lint still scans exported worker-thread helpers', () => {
  const root = fixture();
  fs.mkdirSync(path.join(root, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(root, 'server.js'), "'use strict';\n");
  fs.writeFileSync(path.join(root, 'lib', 'shared-worker-helper.js'), [
    "'use strict';",
    "const fs = require('node:fs');",
    "const { parentPort } = require('node:worker_threads');",
    "function read() { return fs.readFileSync('/tmp/x', 'utf8'); }",
    "parentPort.on('message', read);",
    "module.exports = { read };",
  ].join('\n'));
  const result = run(root);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /new unledgered sync-api/);
});

test('main transcript AST boundary cannot be waived by the matching legacy leaf ledger', () => {
  const root = fixture();
  const leaf = "function bad() { fs.statSync('/fixture'); return transcriptSource.statTranscriptSync('/fixture'); }";
  fs.writeFileSync(path.join(root, 'server.js'), ["const fs = require('node:fs');",
    "const transcriptSource = require('./lib/transcript-source');", leaf].join('\n'));
  writeLedger(root, [{ key: `server.js\tsync-api\tfs.statSync(\t${leaf}`, justification: 'Legacy physical leaf remains ledgered.' }]);
  const result = run(root);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /main-transcript-boundary/);
  assert.match(result.stderr, /statTranscriptSync/);
  assert.doesNotMatch(result.stderr, /new unledgered sync-api|stale exemption/);
});

test('main transcript AST boundary recognizes aliases, imports, optional calls and templates', async (t) => {
  const { scanMainTranscriptBoundary } = require('../bin/main-transcript-boundary');
  const cases = [
    "const io = require('./lib/transcript-source'); io.statTranscript('p');",
    "const { readTranscriptBuffer: load } = require('../transcript-source.js'); load('p');",
    "import * as io from '../transcript-source'; io.readTranscriptText('p');",
    "import { statTranscriptSync as inspect } from './lib/transcript-source'; inspect('p');",
    "const io = require('./lib/transcript-source'); const load = io.readTranscriptRangeSync; const a = load; const b = a; b('p');",
    "const io = require('./lib/transcript-source'); const { readTranscriptPrefix: load } = io; load('p');",
    "const io = require('./lib/transcript-source'); let load; let alias; alias = load; load = io.statTranscript; alias('p');",
    "const io = require('./lib/transcript-source'); let load; load ??= io.statTranscriptSync; load('p');",
    "const io = require('./lib/transcript-source'); const load = cond ? io.readTranscriptText : pure; load('p');",
    "const io = require('./lib/transcript-source'); io?.['statTranscriptSync']?.('p');",
    "const io = require('./lib/transcript-source'); const rendered = `value ${io.statTranscriptSync('p')}`;",
    "const compactStitch = runtime.compactStitch; compactStitch.readFirstUserMessageFromFile('p');",
    "const { getCodexThreadModelTruth: model } = require('./lib/coding-agent-models'); model('id');",
    "const lineage = require('./lib/session-lineage'); lineage.verifyLineage('id');",
    "const { verifyLineage: check } = require('./lib/session-lineage'); check('id');",
    "const { _parseJsonlIntoMessages: parse } = require('./lib/jsonl-conversation-parser'); parse(bytes, out);",
    "const parser = require('./lib/jsonl-conversation-parser'); parser.parseSessionFiles(files);",
    "function injected(parseSessionFile) { return parseSessionFile('p'); }",
  ];
  for (const [index, source] of cases.entries()) {
    await t.test(`structural form ${index}`, () => {
      const findings = scanMainTranscriptBoundary(source, 'server.js');
      assert.ok(findings.length > 0, source);
      assert.ok(findings.every((finding) => Number.isInteger(finding.line) && typeof finding.reason === 'string'));
    });
  }
});

test('main transcript AST boundary reaches arbitrary alias chain length by monotone propagation', () => {
  const { scanMainTranscriptBoundary } = require('../bin/main-transcript-boundary');
  const aliases = Array.from({ length: 120 }, (_, index) => `a${index}`);
  const source = ["const io = require('./lib/transcript-source');", `let ${aliases.join(',')};`,
    ...aliases.slice(0, -1).map((name, index) => `${name} = ${aliases[index + 1]};`),
    `${aliases.at(-1)} = io.statTranscriptSync;`, `${aliases[0]}('p');`].join('\n');
  assert.ok(scanMainTranscriptBoundary(source, 'server.js').length > 0);
});

test('main transcript AST boundary assigns aliases to hoisted bindings and preserves nested parameter shadows', () => {
  const { scanMainTranscriptBoundary } = require('../bin/main-transcript-boundary');
  const source = [
    "const io = require('./lib/transcript-source');",
    "function f() {",
    '  load = io.statTranscriptSync;',
    '  var load;',
    "  function unrelated(load) { load('pure'); }",
    "  load('provider');",
    '}',
  ].join('\n');
  const findings = scanMainTranscriptBoundary(source, 'server.js');
  assert.deepEqual(findings.map((finding) => finding.line), [6], 'hoisted local receives the alias; nested parameter stays unrelated');
  assert.match(findings[0].reason, /statTranscriptSync/);
});

test('main transcript AST boundary preserves dynamic refusals through call and apply', () => {
  const { scanMainTranscriptBoundary } = require('../bin/main-transcript-boundary');
  const source = [
    "const io = require('./lib/transcript-source');",
    "io[method].call(null, 'p');",
    'const load = io[method];',
    "load.apply(null, ['p']);",
  ].join('\n');
  const findings = scanMainTranscriptBoundary(source, 'server.js');
  assert.deepEqual(findings.map((finding) => finding.line), [2, 4]);
  assert.ok(findings.every((finding) => /dynamic/.test(finding.reason)));
  assert.deepEqual(scanMainTranscriptBoundary("unrelated[method].call(null, 'p');", 'server.js'), []);
});

test('main transcript AST boundary rejects dynamic namespace calls and parse failures', () => {
  const { scanMainTranscriptBoundary } = require('../bin/main-transcript-boundary');
  const findings = scanMainTranscriptBoundary("const io = require('./lib/transcript-source'); io[method]('p');", 'server.js');
  assert.ok(findings.some((finding) => /dynamic/.test(finding.reason)));
  const alias = scanMainTranscriptBoundary("const io = require('./lib/session-history'); const invoke = io[method]; invoke('p');", 'server.js');
  assert.ok(alias.some((finding) => /dynamic/.test(finding.reason)));
  assert.ok(scanMainTranscriptBoundary('function broken(', 'server.js').some((finding) => /parse/.test(finding.reason)));
  const bounded = scanMainTranscriptBoundary(Array(205).fill("transcriptSource.statTranscriptSync('p');").join('\n'), 'server.js');
  assert.ok(bounded.length <= 201);
  assert.ok(bounded.some((finding) => /additional boundary calls/.test(finding.reason)), 'report truncation must remain an explicit failure');
});

test('main transcript AST boundary ignores prose, unrelated objects and lexical shadows', () => {
  const { scanMainTranscriptBoundary } = require('../bin/main-transcript-boundary');
  const source = [
    "const io = require('./lib/transcript-source');",
    "const { readTranscriptBuffer: load } = require('./lib/transcript-source');",
    "// io.statTranscriptSync('comment');",
    "const text = \"io.statTranscriptSync('string')\";",
    "const regex = /io.statTranscriptSync\\(/;",
    "const prose = `io.statTranscriptSync('template prose')`;",
    "function shadow(io, load) { io.statTranscriptSync('p'); load('p'); io[method](); }",
    "{ const io = { statTranscriptSync() {} }; io.statTranscriptSync('p'); }",
    "try {} catch (io) { io.statTranscriptSync('p'); }",
    "unrelated.parseSessionFile('p'); unrelated[method]('p');",
    "io.requirePlainForWrite('p'); io.copyBakToMissingLive('p'); io.listTranscriptProjectDirs('p'); io.setDefaultManifestSource({});",
  ].join('\n');
  assert.deepEqual(scanMainTranscriptBoundary(source, 'server.js'), []);
});

test('main transcript AST boundary covers only four main files and allows uncalled compatibility imports', () => {
  const { scanMainTranscriptBoundary } = require('../bin/main-transcript-boundary');
  const source = "const io = require('./lib/transcript-source'); io.statTranscriptSync('p');";
  for (const file of ['server.js', 'lib/main-transcript-reads.js', 'lib/session-create/response.js', 'lib/session-jobs.js']) {
    assert.ok(scanMainTranscriptBoundary(source, file).length > 0, file);
  }
  for (const file of ['workers/read-pool-worker.js', 'lib/session-history.js', 'lib/shared-worker-helper.js']) {
    assert.deepEqual(scanMainTranscriptBoundary(source, file), [], file);
  }
  assert.deepEqual(scanMainTranscriptBoundary("const { readTranscriptBufferSync } = require('./lib/transcript-source');", 'server.js'), []);
  const root = fixture();
  fs.writeFileSync(path.join(root, 'server.js'), "const { readTranscriptBufferSync } = require('./lib/transcript-source');");
  fs.writeFileSync(path.join(root, 'lib', 'shared-worker-helper.js'), source);
  fs.mkdirSync(path.join(root, 'workers'));
  fs.writeFileSync(path.join(root, 'workers', 'read-pool-worker.js'), source);
  assert.equal(run(root).status, 0);
});

test('main transcript AST boundary CLI fails closed on parse errors in every named main file', () => {
  for (const relative of ['server.js', 'lib/main-transcript-reads.js', 'lib/session-create/response.js', 'lib/session-jobs.js']) {
    const root = fixture();
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'function broken(');
    const result = run(root);
    assert.notEqual(result.status, 0, relative);
    assert.match(result.stderr, /main-transcript-boundary: parse failed/);
  }
});

test('main transcript AST boundary forbids worker display reader invocations while allowing unused imports', async (t) => {
  const { scanMainTranscriptBoundary } = require('../bin/main-transcript-boundary');
  const sources = [
    "const display = require('./lib/session-display-metadata'); display.parseSessionDisplayMetadata(items);",
    "const { parseSessionDisplayMetadata: load } = require('../session-display-metadata.js'); load(items);",
    'function view(parseSessionDisplayMetadata) { return parseSessionDisplayMetadata(items); }',
  ];
  for (const relative of ['server.js', 'lib/main-transcript-reads.js', 'lib/session-create/response.js', 'lib/session-jobs.js']) {
    for (const [index, source] of sources.entries()) {
      await t.test(`${relative} reader form ${index}`, () => {
        const findings = scanMainTranscriptBoundary(source, relative);
        assert.ok(findings.some((finding) => /parseSessionDisplayMetadata/.test(finding.reason)));
      });
    }
    assert.deepEqual(scanMainTranscriptBoundary("const { parseSessionDisplayMetadata } = require('./lib/session-display-metadata');", relative), []);
  }
  const root = fixture();
  fs.writeFileSync(path.join(root, 'server.js'), "const { parseSessionDisplayMetadata } = require('./lib/session-display-metadata');");
  assert.equal(run(root).status, 0, 'a worker-compatible export import is not an invocation');
});


test('physical DB members retain checked accesses, exact justifications and worker exclusion', () => {
  const root = fixture();
  const directory = path.join(root, 'db', 'parts');
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(root, 'db.js'), "'use strict';\n");
  fs.writeFileSync(path.join(directory, '01-op.js'), [
    "function moved() { return S.getDb().prepare('SELECT 1').get(); }",
    "function stat() { return S.fs.statSync('/tmp/data'); }",
  ].join('\n'));
  fs.writeFileSync(path.join(directory, 'worker.js'), [
    "const fs = require('node:fs');",
    "const { parentPort } = require('node:worker_threads');",
    "parentPort.on('message', () => fs.readFileSync('/tmp/worker-data'));",
  ].join('\n'));
  const absent = run(root);
  assert.notEqual(absent.status, 0);
  assert.match(absent.stderr, /new unledgered main-db-statement/);
  assert.match(absent.stderr, /new unledgered sync-api/);
  const entries = [
    {
      key: "db/parts/01-op.js\tmain-db-statement\tgetDb().prepare(\tfunction moved() { return S.getDb().prepare('SELECT 1').get(); }",
      justification: 'Fixture-only moved DB statement, same bounded owner.',
    },
    {
      key: "db/parts/01-op.js\tsync-api\tfs.statSync(\tfunction stat() { return S.fs.statSync('/tmp/data'); }",
      justification: 'Fixture-only moved filesystem check, same bounded owner.',
    },
  ];
  writeLedger(root, entries);
  const justified = run(root);
  assert.equal(justified.status, 0, justified.stderr);
  assert.match(justified.stdout, /2 exemptions/);
  // An extra kind in a different member needs its own justification; neither relocation nor a
  // neighbouring exemption grants a directory-wide permission. The worker above stays excluded.
  fs.writeFileSync(path.join(directory, '02-launch.js'), "function extra() { return spawn('node', ['worker.js']); }\n");
  const extra = run(root);
  assert.notEqual(extra.status, 0);
  assert.match(extra.stderr, /new unledgered process-launch/);
  assert.match(extra.stderr, /db[/\\]parts[/\\]02-launch\.js/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'lib', 'main-thread-lint-exemptions.json'), 'utf8')).entries, entries);
});

test('canonical split API members retain exact child-process and heavy-import exemptions with closed binding proof', () => {
  const { analyze } = require('../../../tools/split-file/analyze');
  const { plan: makePlan } = require('../../../tools/split-file/plan');
  const { emitCjs, sha256, slugFor } = require('../../../tools/split-file/emit-cjs');
  const { createExemptionHandlers } = require('../../../tools/split-file/ledgers-exemptions');
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-main-split-'));
  const ctm = require('../../../tools/lib-repo-layout').projectDirs(path.resolve(__dirname, '..', '..', '..')).ctm;
  const project = path.join(repo, ctm);
  const entry = `${ctm}/api-split-fixture.js`;
  const source = ["'use strict';", "const { execFile: launch } = require('node:child_process');",
    "let cursorStore;",
    'function run(file) { return launch(file, [], () => {}); }',
    'function read() {', '  if (!cursorStore) {', "    cursorStore = require('./lib/cursor-conversation-store');", '  }', '  return cursorStore.read();', '}', 'module.exports = { run, read };', ''].join('\n');
  const model = analyze(source, { entry });
  const plan = makePlan(model, { entry, layoutDir: entry.slice(0, -3), target: 30, cap: 1000, sourceSha256: sha256(source) });
  const planRel = `lint/split-plans/${slugFor(entry).replace(/\.js$/, '')}.json`;
  const planRaw = JSON.stringify(plan, null, 2) + '\n';
  const emitted = emitCjs({ source, model, plan, planPath: planRel, planSha256: sha256(planRaw) });
  const manifestRel = `lint/split-manifests/${slugFor(entry)}.json`;
  const write = (rel, text) => { const file = path.join(repo, rel); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
  const scan = () => {
    const result = spawnSync(process.execPath, ['-e', `process.stdout.write(JSON.stringify(require(${JSON.stringify(script)}).scan()))`],
      { env: { ...process.env, CTM_MAIN_THREAD_LINT_ROOT: project }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  try {
    write(entry, source);
    const oldSites = scan().filter(site => site.rel === 'api-split-fixture.js');
    assert.equal(oldSites.filter(site => site.kind === 'process-launch').length, 1);
    assert.equal(oldSites.filter(site => site.kind === 'heavy-import').length, 1);
    const ledger = `${ctm}/lib/main-thread-lint-exemptions.json`;
    const oldDocument = { version: 1, entries: oldSites.map(site => ({ key: site.key, justification: 'original reviewed owner', evidence: 'keep metadata' })) };
    for (const [rel, bytes] of emitted.files) write(rel, bytes);
    write(planRel, planRaw);
    write(manifestRel, JSON.stringify(emitted.manifest));
    const moved = scan();
    assert.equal(moved.filter(site => site.kind === 'process-launch').length, 1, 'authenticated state-held alias is scanned');
    assert.equal(moved.filter(site => site.kind === 'heavy-import').length, 1, 'physical rebased import is scanned');
    assert.equal(moved.find(site => site.kind === 'process-launch').token, 'launch(');
    let output;
    const context = { root: repo, writeRoot: repo, entry, files: [...emitted.files.keys()], plan,
      manifest: emitted.manifest, originalSource: source, manual: [], failures: [],
      readJson: rel => rel === ledger ? { value: structuredClone(oldDocument), raw: JSON.stringify(oldDocument) } : null,
      emitted: rel => fs.readFileSync(path.join(repo, rel), 'utf8'),
      write: (rel, text) => { assert.equal(rel, ledger); output = JSON.parse(text); } };
    const handlers = createExemptionHandlers({ serializeExemptionLike: value => JSON.stringify(value), spawnSync });
    handlers.applyMainThreadExemptions(context);
    assert.deepEqual(context.manual, []);
    assert.equal(output.entries.length, 2);
    assert.ok(output.entries.every(row => row.justification === 'original reviewed owner' && row.evidence === 'keep metadata'));
    assert.deepEqual(new Set(output.entries.map(row => row.key)), new Set(moved.map(site => site.key)));
    const init = [...emitted.files].find(([, text]) => text.includes("require('node:child_process')"));
    const part = [...emitted.files].find(([, text]) => text.includes('S.launch('));
    const mutations = [
      [init[0], init[1].replace("'node:child_process'", "'not-child-process'")],
      [init[0], init[1] + '\nS.launch = () => {};\n'],
      [init[0], init[1] + '\n({ x: S.launch } = {});\n'],
      [init[0], init[1] + '\nfor (S.launch of []) {}\n'],
      [init[0], init[1] + '\n({ x: require } = {});\n'],
      [part[0], part[1].replace('function run(file)', 'function run(file, S)')],
      [part[0], part[1] + "\nrequire('../state').launch = () => {};\n"],
      [init[0], init[1].replace("{ const __split_t = require('node:child_process');", "require('node:child_process').execFile = () => {};\n{ const __split_t = require('node:child_process');")],
      [part[0], part[1] + '\nconsume(S);\n'],
      [part[0], part[1] + '\nS = {};\n'],
      [part[0], part[1] + '\neval("S.launch = null");\n'],
      [part[0], part[1].replace("require('../state')", "require('../other-state')")],
      [part[0], part[1] + '\nS["launch"] = () => {};\n'],
    ];
    for (const [rel, text] of mutations) {
      write(rel, text);
      assert.equal(scan().filter(site => site.kind === 'process-launch').length, 0, `unproved alias refused: ${text.slice(-80)}`);
      write(rel, emitted.files.get(rel));
    }
    const heavy = [...emitted.files].find(([, text]) => text.includes("cursor-conversation-store"));
    write(heavy[0], heavy[1].replace('lib/cursor-conversation-store', 'wrong/cursor-conversation-store'));
    assert.equal(scan().filter(site => site.kind === 'heavy-import').length, 0, 'same basename at a different target is refused');
    const heavyLine = heavy[1].split('\n').find(line => line.includes('cursor-conversation-store'));
    write(heavy[0], heavy[1] + '\n' + heavyLine + '\n');
    output = null; context.manual = [];
    assert.throws(() => handlers.applyMainThreadExemptions(context), /more sites than/, 'duplicate moved import cannot gain another exemption');
    assert.equal(output, null, 'duplicate moved import must fail before a ledger write');
    write(heavy[0], heavy[1]);
    output = null; context.originalSource = source + '// changed original';
    assert.throws(() => handlers.applyMainThreadExemptions(context), /original does not match/);
    assert.equal(output, null, 'stale original fails before any write');
    context.originalSource = source;
    write(part[0], part[1] + '\nS.launch("extra", [], () => {});\n');
    assert.equal(scan().filter(site => site.kind === 'process-launch').length, 2, 'extra genuine call remains unexempted');
    write(part[0], part[1]);
    write('lint/split-manifests/duplicate.json', JSON.stringify(emitted.manifest));
    assert.throws(scan, /ambiguous member ownership/, 'duplicate family ownership fails closed');
    fs.unlinkSync(path.join(repo, 'lint/split-manifests/duplicate.json'));
    const beforeLink = fs.readFileSync(path.join(repo, part[0]));
    fs.unlinkSync(path.join(repo, part[0]));
    fs.symlinkSync(path.join(repo, entry), path.join(repo, part[0]));
    assert.throws(scan, /non-regular\/outside member/, 'symlink member fails closed');
    fs.unlinkSync(path.join(repo, part[0])); write(part[0], beforeLink);
    write(planRel, planRaw + ' ');
    assert.throws(scan, /stale or mismatched plan/, 'stale plan digest fails closed');
    write(planRel, planRaw);
    write(`${ctm}/api-split-fixture/parts/unclaimed.js`, "const S = require('../state'); S.launch('extra');");
    assert.throws(scan, /unclaimed physical member imports state/, 'unclaimed physical member fails closed');
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});
