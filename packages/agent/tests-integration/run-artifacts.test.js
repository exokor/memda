'use strict';
/**
 * lib/run-artifacts.js — the FILE side of the
 * storage-minimization split.
 *
 * skill_executions stores fixed aggregates plus an `error_class` vocabulary and a
 * pointer to the artifact file; the failure BODY (error text + captured output tail)
 * lives here, 0600, capped at 64 KiB with the output's front dropped.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const artifacts = require('../lib/run-artifacts');

let tmpDir;
let previousDataDir;

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-run-artifacts-'));
  previousDataDir = process.env.MEMDA_DATA_DIR;
  process.env.MEMDA_DATA_DIR = tmpDir;
});

after(() => {
  if (previousDataDir === undefined) delete process.env.MEMDA_DATA_DIR;
  else process.env.MEMDA_DATA_DIR = previousDataDir;
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* expected: temp-dir cleanup is best-effort */ }
});

const mode = (p) => fs.statSync(p).mode & 0o777;

describe('run-artifacts writeRunArtifact', () => {
  it('writes <data dir>/run-artifacts/<kind>/<id>.log with dir 0700 and file 0600', () => {
    const file = artifacts.writeRunArtifact({ kind: 'skill', id: 'abc-123', error: 'boom', output: '' });
    assert.strictEqual(file, path.join(tmpDir, 'run-artifacts', 'skill', 'abc-123.log'));
    assert.ok(fs.existsSync(file));
    assert.strictEqual(mode(file), 0o600, 'artifact files are owner-only');
    assert.strictEqual(mode(path.dirname(file)), 0o700, 'the artifact directory is owner-only');
  });

  it('puts the error first, then the output tail behind a marker', () => {
    const file = artifacts.writeRunArtifact({ kind: 'job', id: 'job-1', error: 'E: kaboom', output: 'line one\nline two' });
    const text = fs.readFileSync(file, 'utf8');
    assert.strictEqual(text, `E: kaboom${artifacts.OUTPUT_MARKER}line one\nline two`);
    assert.ok(text.startsWith('E: kaboom'), 'the error is what a reader sees first');
  });

  it('replaces an existing artifact atomically (no partial file survives)', () => {
    const first = artifacts.writeRunArtifact({ kind: 'skill', id: 'rewrite', error: 'old' });
    const second = artifacts.writeRunArtifact({ kind: 'skill', id: 'rewrite', error: 'new' });
    assert.strictEqual(first, second);
    assert.strictEqual(fs.readFileSync(second, 'utf8'), 'new');
    const leftovers = fs.readdirSync(path.dirname(second)).filter((name) => name.includes('.tmp'));
    assert.deepStrictEqual(leftovers, [], 'no tmp file is left behind');
  });

  it('caps the whole file at 64 KiB, dropping the FRONT of the output and keeping the tail', () => {
    const head = 'HEAD-SENTINEL-UNIQUE' + 'x'.repeat(200_000); // A 200 KB output
    const tail = 'END-OF-OUTPUT';
    const file = artifacts.writeRunArtifact({ kind: 'skill', id: 'big', error: 'big output', output: head + tail });
    const buf = fs.readFileSync(file);
    assert.ok(buf.length <= artifacts.MAX_ARTIFACT_BYTES, `file is ${buf.length} bytes`);
    const text = buf.toString('utf8');
    assert.ok(text.startsWith('big output'), 'the error survives the cap');
    assert.ok(text.endsWith(tail), 'the tail of the output is what is kept');
    assert.ok(!text.includes('HEAD-SENTINEL-UNIQUE'), 'the front of the output is dropped');
  });

  it('never emits a broken UTF-8 character at the cap boundary', () => {
    const file = artifacts.writeRunArtifact({ kind: 'skill', id: 'utf8', error: '', output: '\u{1F600}'.repeat(30000) });
    const buf = fs.readFileSync(file);
    assert.ok(buf.length <= artifacts.MAX_ARTIFACT_BYTES);
    assert.ok(!buf.toString('utf8').includes('�'), 'no replacement character from a split code point');
  });

  it('rejects a kind it does not know and an id that could escape the directory', () => {
    assert.throws(() => artifacts.writeRunArtifact({ kind: 'nope', id: 'x' }), /kind must be one of/);
    assert.throws(() => artifacts.writeRunArtifact({ kind: 'skill', id: '../escape' }), /id must match/);
    assert.throws(() => artifacts.writeRunArtifact({ kind: 'skill', id: '' }), /id must match/);
    assert.throws(() => artifacts.writeRunArtifact({ kind: 'skill', id: 'a'.repeat(129) }), /id must match/);
  });
});

describe('run-artifacts readRunArtifact', () => {
  it('round-trips what writeRunArtifact wrote', () => {
    const file = artifacts.writeRunArtifact({ kind: 'skill', id: 'round-trip', error: 'why', output: 'what' });
    assert.strictEqual(artifacts.readRunArtifact(file), `why${artifacts.OUTPUT_MARKER}what`);
  });

  it('returns null for a missing file under the root', () => {
    assert.strictEqual(artifacts.readRunArtifact(path.join(tmpDir, 'run-artifacts', 'skill', 'gone.log')), null);
  });

  it('refuses to read outside the run-artifacts root', () => {
    assert.throws(() => artifacts.readRunArtifact('/etc/passwd'), /refusing to read outside/);
    assert.throws(() => artifacts.readRunArtifact(path.join(tmpDir, 'run-artifacts', '..', 'x.log')), /refusing to read outside/);
    assert.throws(() => artifacts.readRunArtifact(path.join(tmpDir, 'elsewhere.log')), /refusing to read outside/);
  });
});

describe('run-artifacts pruneRunArtifacts', () => {
  it('deletes artifacts whose id is not kept and reports the count', () => {
    artifacts.writeRunArtifact({ kind: 'job', id: 'keep-me', error: 'a' });
    artifacts.writeRunArtifact({ kind: 'job', id: 'drop-me', error: 'b' });
    artifacts.writeRunArtifact({ kind: 'job', id: 'drop-me-too', error: 'c' });
    const deleted = artifacts.pruneRunArtifacts({ kind: 'job', keepIds: ['keep-me'], minAgeMs: 0 });
    assert.strictEqual(deleted, 3); // job-1 (earlier test) + drop-me + drop-me-too
    assert.deepStrictEqual(fs.readdirSync(path.join(tmpDir, 'run-artifacts', 'job')), ['keep-me.log']);
  });

  it('accepts a Set, prunes everything when nothing is kept, and rejects an unknown kind', () => {
    artifacts.writeRunArtifact({ kind: 'job', id: 'set-a', error: 'a' });
    artifacts.writeRunArtifact({ kind: 'job', id: 'set-b', error: 'b' });
    assert.strictEqual(artifacts.pruneRunArtifacts({ kind: 'job', keepIds: new Set([]), minAgeMs: 0 }), 3); // keep-me + set-a + set-b
    assert.deepStrictEqual(fs.readdirSync(path.join(tmpDir, 'run-artifacts', 'job')), []);
    assert.throws(() => artifacts.pruneRunArtifacts({ kind: 'bogus' }), /kind must be one of/);
  });

  it('keeps an unreferenced artifact younger than the default min age (write-then-insert race guard)', () => {
    const fresh = artifacts.writeRunArtifact({ kind: 'job', id: 'just-written', error: 'row not inserted yet' });
    // No keepIds: the row-backed caller would have dropped this file. The age
    // guard is the only thing standing between it and the unlink.
    assert.strictEqual(artifacts.pruneRunArtifacts({ kind: 'job', keepIds: [] }), 0);
    assert.ok(fs.existsSync(fresh), 'a just-written artifact survives the default guard');
    // ...and the same file is reclaimed once the guard is lifted.
    assert.strictEqual(artifacts.pruneRunArtifacts({ kind: 'job', keepIds: [], minAgeMs: 0 }), 1);
    assert.strictEqual(fs.existsSync(fresh), false);
  });
});

describe('run-artifacts classifySkillError', () => {
  const cases = [
    ['SQLITE_READONLY: attempt to write a readonly database', 'readonly_db'],
    ['Skill "x" timed out after 120000ms', 'timeout'],
    ['connect ETIMEDOUT 1.2.3.4:443', 'timeout'],
    ['invalid_auth', 'auth'],
    ['401 Unauthorized', 'auth'],
    ['team_access_not_granted', 'auth'],
    ['429 Too Many Requests', 'rate_limited'],
    ['rate limit exceeded', 'rate_limited'],
    ['something else entirely', 'internal'],
  ];

  for (const [message, expected] of cases) {
    it(`classifies ${JSON.stringify(message)} as ${expected}`, () => {
      assert.strictEqual(artifacts.classifySkillError(message), expected);
      assert.strictEqual(artifacts.classifySkillError(new Error(message)), expected);
    });
  }

  it('falls back to internal for empty/garbage input', () => {
    assert.strictEqual(artifacts.classifySkillError(''), 'internal');
    assert.strictEqual(artifacts.classifySkillError(null), 'internal');
    assert.strictEqual(artifacts.classifySkillError(undefined), 'internal');
  });
});
