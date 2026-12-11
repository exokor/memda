'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  findClaudeResumeTranscript,
  validateResumeTarget,
  transcriptHasConversation,
  claudeLiveTranscriptShouldRestore,
  restoreClaudeLiveTranscriptFromBak,
  withTrashLocation,
} = require('../lib/resume-preflight');
const { claudeProjectDirForCwd } = require('../lib/resume-cwd');

function withTempHome(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-resume-preflight-'));
  try {
    return fn(home);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function availableClaudeCli(home) {
  const bin = path.join(home, 'test-bin');
  fs.mkdirSync(bin, { recursive: true });
  const cli = path.join(bin, 'claude');
  fs.writeFileSync(cli, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(cli, 0o755);
  return {
    cacheFile: path.join(home, 'agent-cli-cache.json'),
    env: { PATH: bin },
    extraBinDirs: [],
    now: 1000,
  };
}

test('backup preparation bypasses a warmed stub cache after equal-size/equal-mtime inode replacement', async () => {
  const { prepareClaudeRestoreBakCandidates, readRestoreFileFingerprint, sameRestoreFileFingerprint } = require('../lib/resume-preflight');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-bak-replacement-'));
  const livePath = path.join(home, 'live.jsonl');
  const bakPath = `${livePath}.bak`;
  const stub = '{"type":"ai-title"}\n';
  const conversation = '{"type":"user"}'.padEnd(stub.length - 1, ' ') + '\n';
  try {
    fs.writeFileSync(livePath, stub);
    fs.utimesSync(livePath, 1000, 1000);
    fs.writeFileSync(bakPath, conversation);
    assert.strictEqual(transcriptHasConversation(livePath), false, 'warm the old path/size/mtime stub cache');
    const before = await readRestoreFileFingerprint(livePath);
    const replacement = path.join(home, 'replacement');
    fs.writeFileSync(replacement, conversation);
    fs.utimesSync(replacement, 1000, 1000);
    fs.renameSync(replacement, livePath);
    const after = await readRestoreFileFingerprint(livePath);
    assert.strictEqual(before.size, after.size);
    assert.strictEqual(before.mtimeMs, after.mtimeMs);
    assert.notStrictEqual(before.ino, after.ino);
    assert.strictEqual(sameRestoreFileFingerprint(before, after), false);
    assert.strictEqual(transcriptHasConversation(livePath), false, 'legacy memo alone still contains the old stub answer');
    const [decision] = await prepareClaudeRestoreBakCandidates([{ livePath, bakPath }], { assertLive: () => {} });
    assert.strictEqual(decision.eligible, false);
    assert.strictEqual(decision.reason, 'live_conversation');
    assert.deepStrictEqual(decision.live, after);
    assert.strictEqual(fs.readFileSync(livePath, 'utf8'), conversation);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('restore file fingerprints distinguish physical directories, missing and unavailable stat errors', async (t) => {
  const { readRestoreFileFingerprint, sameRestoreFileFingerprint, prepareClaudeRestoreBakCandidates } = require('../lib/resume-preflight');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-bak-fingerprints-'));
  const denied = path.join(home, 'denied.jsonl');
  const bakPath = path.join(home, 'backup.jsonl');
  fs.writeFileSync(bakPath, '{"type":"user"}\n');
  const originalStat = fs.promises.stat.bind(fs.promises);
  t.mock.method(fs.promises, 'stat', async (p, ...args) => {
    if (p === denied) throw Object.assign(new Error('private denied path'), { code: 'EACCES' });
    return originalStat(p, ...args);
  });
  try {
    assert.deepStrictEqual(await readRestoreFileFingerprint(home), { state: 'nonfile' });
    assert.deepStrictEqual(await readRestoreFileFingerprint(path.join(home, 'missing')), { state: 'missing' });
    const unavailable = await readRestoreFileFingerprint(denied);
    assert.deepStrictEqual(unavailable, { state: 'unavailable', errorCode: 'EACCES' });
    assert.strictEqual(sameRestoreFileFingerprint(unavailable, unavailable), false);
    assert.strictEqual(sameRestoreFileFingerprint({ state: 'missing' }, { state: 'missing' }), true);
    const [decision] = await prepareClaudeRestoreBakCandidates([{ livePath: denied, bakPath }], { assertLive: () => {} });
    assert.strictEqual(decision.eligible, false);
    assert.strictEqual(decision.reason, 'unavailable');
    assert.ok(!JSON.stringify(decision).includes('private denied path'));
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('backup preparation refuses changed fingerprints and does not decode headerless sibling for state', async (t) => {
  const { prepareClaudeRestoreBakCandidates } = require('../lib/resume-preflight');
  const source = require('../lib/transcript-source');
  const zlib = require('node:zlib');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-bak-changed-'));
  const livePath = path.join(home, 'live.jsonl');
  const bakPath = `${livePath}.bak`;
  const cacheDir = path.join(home, 'cache');
  fs.writeFileSync(bakPath, '{"type":"user"}\n');
  fs.writeFileSync(`${livePath}.zst`, zlib.zstdCompressSync(Buffer.from('body\n'.repeat(1000)), {
    params: { [zlib.constants.ZSTD_c_contentSizeFlag]: 0 },
  }));
  const originalResolve = source.resolveTranscriptSource;
  t.mock.method(source, 'resolveTranscriptSource', (p, opts) => {
    assert.strictEqual(opts.learnSiblingLength, false);
    return originalResolve(p, { ...opts, cacheDir });
  });
  try {
    const [eligible] = await prepareClaudeRestoreBakCandidates([{ livePath, bakPath }], { assertLive: () => {} });
    assert.strictEqual(eligible.eligible, true, 'unmanifested sibling does not acquire a manifest guard');
    assert.strictEqual(eligible.logicalLiveState, 'archived');
    assert.strictEqual(fs.existsSync(cacheDir), false);
    const originalStat = fs.promises.stat.bind(fs.promises);
    let bakProbes = 0;
    t.mock.method(fs.promises, 'stat', async (p, ...args) => {
      const stat = await originalStat(p, ...args);
      if (p === bakPath && ++bakProbes === 2) return Object.assign(Object.create(stat), { ino: stat.ino + 1 });
      return stat;
    });
    const [changed] = await prepareClaudeRestoreBakCandidates([{ livePath, bakPath }], { assertLive: () => {} });
    assert.strictEqual(changed.eligible, false);
    assert.strictEqual(changed.reason, 'changed');
    assert.strictEqual(fs.existsSync(livePath), false);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('backup preparation refuses synchronous predicate stat errors despite stable async fingerprints', async (t) => {
  const { prepareClaudeRestoreBakCandidates } = require('../lib/resume-preflight');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-bak-strict-stat-'));
  const livePath = path.join(home, 'live.jsonl');
  const bakPath = `${livePath}.bak`;
  const missingLive = path.join(home, 'missing.jsonl');
  const conversation = '{"type":"user"}\n';
  fs.writeFileSync(livePath, conversation);
  fs.writeFileSync(bakPath, conversation);
  const originalStat = fs.statSync.bind(fs);
  try {
    for (const [failureAt, code] of [[1, 'EACCES'], [2, 'EIO'], [1, 'ENOENT']]) {
      await t.test(`existing live file: stat ${failureAt} ${code} refuses preparation`, async (subtest) => {
        let liveStats = 0;
        subtest.mock.method(fs, 'statSync', (p, ...args) => {
          if (p === livePath && ++liveStats === failureAt) {
            throw Object.assign(new Error('private predicate stat failure'), { code });
          }
          return originalStat(p, ...args);
        });
        const [decision] = await prepareClaudeRestoreBakCandidates([{ livePath, bakPath }], { assertLive: () => {} });
        assert.strictEqual(decision.eligible, false);
        assert.strictEqual(decision.reason, 'unavailable');
        assert.strictEqual(decision.live.state, 'file', 'both async snapshots still observed the conversation file');
        assert.ok(!JSON.stringify(decision).includes('private predicate stat failure'));
        assert.strictEqual(fs.readFileSync(livePath, 'utf8'), conversation);
      });
    }
    await t.test('truly missing live with predicate ENOENT still admits conversation backup', async (subtest) => {
      subtest.mock.method(fs, 'statSync', (p, ...args) => {
        if (p === missingLive) throw Object.assign(new Error('live absent'), { code: 'ENOENT' });
        return originalStat(p, ...args);
      });
      const [decision] = await prepareClaudeRestoreBakCandidates([{ livePath: missingLive, bakPath }], { assertLive: () => {} });
      assert.strictEqual(decision.eligible, true);
      assert.strictEqual(decision.live.state, 'missing');
    });
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('backup preparation propagates cancellation after a held async fingerprint probe', async (t) => {
  const { prepareClaudeRestoreBakCandidates } = require('../lib/resume-preflight');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-bak-cancel-'));
  const livePath = path.join(home, 'live.jsonl');
  const bakPath = `${livePath}.bak`;
  fs.writeFileSync(bakPath, '{"type":"user"}\n');
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const originalStat = fs.promises.stat.bind(fs.promises);
  let cancelled = false;
  t.mock.method(fs.promises, 'stat', async (p, ...args) => {
    if (p === livePath) { entered.resolve(); await release.promise; }
    return originalStat(p, ...args);
  });
  const error = Object.assign(new Error('cancelled'), { code: 'CTM_READ_POOL_REQUEST_CANCELLED' });
  try {
    const pending = prepareClaudeRestoreBakCandidates([{ livePath, bakPath }], {
      assertLive: () => { if (cancelled) throw error; },
    });
    await entered.promise;
    cancelled = true;
    release.resolve();
    await assert.rejects(pending, { code: 'CTM_READ_POOL_REQUEST_CANCELLED' });
    assert.strictEqual(fs.existsSync(livePath), false);
  } finally { release.resolve(); fs.rmSync(home, { recursive: true, force: true }); }
});

test('async backup apply preserves decisions and provider data at each guarded boundary', async (t) => {
  const { prepareClaudeRestoreBakCandidates } = require('../lib/resume-preflight');
  const writer = require('../lib/resume-transcript-writers');
  const { applyClaudeRestoreBakDecision } = writer;
  assert.strictEqual(require('../lib/resume-preflight').applyClaudeRestoreBakDecision, applyClaudeRestoreBakDecision);
  assert.strictEqual(require('../lib/resume-preflight').readRestoreFileFingerprint, writer.readRestoreFileFingerprint);
  assert.strictEqual(require('../lib/resume-preflight').sameRestoreFileFingerprint, writer.sameRestoreFileFingerprint);
  const source = require('../lib/transcript-source');
  const originalRead = fs.promises.readFile.bind(fs.promises);
  const withFixture = async (hasLive, run) => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ctm-bak-apply-'));
    const livePath = path.join(dir, 'live.jsonl');
    const bakPath = `${livePath}.bak`;
    const stub = '{"type":"ai-title"}\n';
    const backup = '{"type":"user","message":{"role":"user","content":"backup body"}}\n';
    await fs.promises.writeFile(bakPath, backup);
    if (hasLive) await fs.promises.writeFile(livePath, stub);
    try {
      const [decision] = await prepareClaudeRestoreBakCandidates([{ livePath, bakPath }], { assertLive: () => {} });
      assert.strictEqual(decision.eligible, true);
      await run({ dir, livePath, bakPath, stub, backup, decision });
    } finally { await fs.promises.rm(dir, { recursive: true, force: true }); }
  };
  for (const hasLive of [false, true]) {
    await t.test(`successful ${hasLive ? 'stub replacement' : 'missing restoration'} uses async physical operations only`, async (subtest) => {
      await withFixture(hasLive, async ({ livePath, bakPath, stub, backup, decision }) => {
        const untouched = structuredClone(decision);
        for (const method of ['statSync', 'openSync', 'readSync', 'readFileSync', 'writeFileSync', 'copyFileSync', 'renameSync']) {
          subtest.mock.method(fs, method, () => { throw new Error(`sync ${method} forbidden during apply`); });
        }
        for (const method of ['statTranscript', 'statTranscriptSync', 'resolveTranscriptSource', 'readTranscriptBuffer', 'readTranscriptPrefix']) {
          subtest.mock.method(source, method, () => { throw new Error(`source ${method} forbidden during apply`); });
        }
        const result = await applyClaudeRestoreBakDecision(decision, { now: 42 });
        assert.strictEqual(result.restored, true);
        assert.strictEqual(result.reason, hasLive ? 'replaced_stub' : 'restored_missing');
        assert.strictEqual(await originalRead(livePath, 'utf8'), backup);
        assert.strictEqual(await originalRead(bakPath, 'utf8'), backup);
        assert.deepStrictEqual(decision, untouched);
        if (hasLive) {
          assert.ok(result.stubPath.startsWith(`${livePath}.stub-42-`));
          assert.strictEqual(await originalRead(result.stubPath, 'utf8'), stub);
        } else assert.strictEqual(result.stubPath, undefined);
      });
    });
  }
  await t.test('ineligible and invalid fingerprints refuse without physical mutation', async (subtest) => {
    await withFixture(true, async ({ livePath, bakPath, stub, backup, decision }) => {
      subtest.mock.method(fs.promises, 'rename', () => { throw new Error('rename forbidden'); });
      subtest.mock.method(fs.promises, 'copyFile', () => { throw new Error('copy forbidden'); });
      for (const candidate of [
        { ...decision, eligible: false, reason: 'live_conversation' },
        { ...decision, live: { state: 'unavailable', errorCode: 'EACCES' } },
        { ...decision, bak: { state: 'nonfile' } },
        { ...decision, livePath: bakPath },
      ]) {
        const result = await applyClaudeRestoreBakDecision(candidate);
        assert.strictEqual(result.restored, false);
      }
      assert.strictEqual(await originalRead(livePath, 'utf8'), stub);
      assert.strictEqual(await originalRead(bakPath, 'utf8'), backup);
    });
  });
  await t.test('current manifest ownership or lookup error refuses before writes', async () => {
    await withFixture(true, async ({ livePath, stub, decision }) => {
      const Database = require('better-sqlite3');
      const { SESSION_DURABILITY_DDL } = require('../lib/migrations/v33-session-durability');
      const db = new Database(':memory:');
      try {
        db.exec(SESSION_DURABILITY_DDL);
        db.prepare(`INSERT INTO source_archive_manifest
          (source_path, provider, member_kind, unit_id, state, size_bytes, state_changed_at_ms)
          VALUES (?, 'claude', 'main', 'fixture', 'corrupt', 1, 1)`).run(livePath);
        assert.deepStrictEqual(await applyClaudeRestoreBakDecision(decision, { db }), { restored: false, reason: 'manifest_owned' });
        const failedDb = { prepare: () => { throw Object.assign(new Error('private manifest failure'), { code: 'SQLITE_BUSY' }); } };
        const unavailable = await applyClaudeRestoreBakDecision(decision, { db: failedDb });
        assert.strictEqual(unavailable.restored, false);
        assert.strictEqual(unavailable.reason, 'unavailable');
        assert.ok(!JSON.stringify(unavailable).includes('private manifest failure'));
        assert.strictEqual(await originalRead(livePath, 'utf8'), stub);
      } finally { db.close(); }
    });
  });
  for (const changedPath of ['livePath', 'bakPath']) {
    await t.test(`${changedPath} inode replacement refuses before mutation`, async () => {
      await withFixture(true, async (fixture) => {
        const replacement = path.join(fixture.dir, 'replacement');
        const target = fixture[changedPath];
        const content = await originalRead(target);
        await fs.promises.writeFile(replacement, content);
        await fs.promises.utimes(replacement, fixture.decision[changedPath === 'livePath' ? 'live' : 'bak'].mtimeMs / 1000,
          fixture.decision[changedPath === 'livePath' ? 'live' : 'bak'].mtimeMs / 1000);
        await fs.promises.rename(replacement, target);
        const result = await applyClaudeRestoreBakDecision(fixture.decision);
        assert.strictEqual(result.restored, false);
        assert.strictEqual(result.reason, 'changed');
        assert.strictEqual(result.stubPath, undefined);
        assert.strictEqual(await originalRead(fixture.livePath, 'utf8'), fixture.stub);
        assert.strictEqual(await originalRead(fixture.bakPath, 'utf8'), fixture.backup);
      });
    });
  }
  for (const guardAt of ['first mutation', 'copy']) {
    await t.test(`manifest ownership appearing before ${guardAt} refuses without losing the stub`, async (subtest) => {
      await withFixture(true, async ({ livePath, bakPath, stub, decision }) => {
        const Database = require('better-sqlite3');
        const { SESSION_DURABILITY_DDL } = require('../lib/migrations/v33-session-durability');
        const db = new Database(':memory:');
        try {
          db.exec(SESSION_DURABILITY_DDL);
          const block = () => db.prepare(`INSERT INTO source_archive_manifest
            (source_path, provider, member_kind, unit_id, state, size_bytes, state_changed_at_ms)
            VALUES (?, 'claude', 'main', 'fixture', 'corrupt', 1, 1)`).run(livePath);
          if (guardAt === 'first mutation') {
            const originalStat = fs.promises.stat.bind(fs.promises);
            subtest.mock.method(fs.promises, 'stat', async (p, ...args) => {
              const result = await originalStat(p, ...args);
              if (p === bakPath) block();
              return result;
            });
          } else {
            const originalRename = fs.promises.rename.bind(fs.promises);
            subtest.mock.method(fs.promises, 'rename', async (from, to) => {
              await originalRename(from, to);
              block();
            });
          }
          const result = await applyClaudeRestoreBakDecision(decision, { db });
          assert.strictEqual(result.restored, false);
          assert.strictEqual(result.reason, 'manifest_owned');
          if (guardAt === 'first mutation') {
            assert.strictEqual(result.stubPath, undefined);
            assert.strictEqual(await originalRead(livePath, 'utf8'), stub);
          } else {
            assert.strictEqual(await originalRead(result.stubPath, 'utf8'), stub);
            await assert.rejects(fs.promises.stat(livePath), { code: 'ENOENT' });
          }
        } finally { db.close(); }
      });
    });
  }
  await t.test('unavailable current physical fingerprint refuses before mutation', async (subtest) => {
    await withFixture(true, async ({ livePath, stub, decision }) => {
      const originalStat = fs.promises.stat.bind(fs.promises);
      subtest.mock.method(fs.promises, 'stat', async (p, ...args) => {
        if (p === livePath) throw Object.assign(new Error('private stat failure'), { code: 'EACCES' });
        return originalStat(p, ...args);
      });
      const result = await applyClaudeRestoreBakDecision(decision);
      assert.strictEqual(result.restored, false);
      assert.strictEqual(result.reason, 'unavailable');
      assert.strictEqual(await originalRead(livePath, 'utf8'), stub);
    });
  });
  await t.test('failed rename preserves live stub and never copies', async (subtest) => {
    await withFixture(true, async ({ livePath, stub, decision }) => {
      subtest.mock.method(fs.promises, 'rename', async () => { throw Object.assign(new Error('private rename failure'), { code: 'EACCES' }); });
      subtest.mock.method(fs.promises, 'copyFile', () => { assert.fail('copy must not run after failed rename'); });
      const result = await applyClaudeRestoreBakDecision(decision);
      assert.strictEqual(result.restored, false);
      assert.strictEqual(result.reason, 'rename_failed');
      assert.strictEqual(result.stubPath, undefined);
      assert.strictEqual(await originalRead(livePath, 'utf8'), stub);
    });
  });
  await t.test('backup changed after rename retains reported stub and does not copy', async (subtest) => {
    await withFixture(true, async ({ livePath, bakPath, stub, decision }) => {
      const originalRename = fs.promises.rename.bind(fs.promises);
      subtest.mock.method(fs.promises, 'rename', async (from, to) => {
        await originalRename(from, to);
        await fs.promises.writeFile(bakPath, 'external replacement backup\n');
      });
      subtest.mock.method(fs.promises, 'copyFile', () => { assert.fail('changed backup must not be copied'); });
      const result = await applyClaudeRestoreBakDecision(decision);
      assert.strictEqual(result.restored, false);
      assert.strictEqual(result.reason, 'changed');
      assert.strictEqual(await originalRead(result.stubPath, 'utf8'), stub);
      await assert.rejects(fs.promises.stat(livePath), { code: 'ENOENT' });
    });
  });
  for (const appearingDestination of [true, false]) {
    await t.test(appearingDestination ? 'appearing destination survives exclusive copy and stub is retained' : 'copy error retains reported stub without rollback', async (subtest) => {
      await withFixture(true, async ({ livePath, bakPath, stub, backup, decision }) => {
        const originalCopy = fs.promises.copyFile.bind(fs.promises);
        subtest.mock.method(fs.promises, 'copyFile', async (from, to, flags) => {
          assert.strictEqual(flags, fs.constants.COPYFILE_EXCL);
          if (!appearingDestination) throw Object.assign(new Error('private copy failure'), { code: 'EIO' });
          await fs.promises.writeFile(to, 'new provider destination\n');
          return originalCopy(from, to, flags);
        });
        const result = await applyClaudeRestoreBakDecision(decision);
        assert.strictEqual(result.restored, false);
        assert.strictEqual(result.reason, 'copy_failed');
        assert.strictEqual(await originalRead(result.stubPath, 'utf8'), stub);
        assert.strictEqual(await originalRead(bakPath, 'utf8'), backup);
        assert.ok(!JSON.stringify(result).includes('private copy failure'));
        if (appearingDestination) assert.strictEqual(await originalRead(livePath, 'utf8'), 'new provider destination\n');
        else await assert.rejects(fs.promises.stat(livePath), { code: 'ENOENT' });
      });
    });
  }
});

describe('resume preflight', () => {
  test('allows Claude resume when the stored transcript exists', () => withTempHome((home) => {
    const id = '5E552541-5E55-43A3-8110-EE4A8BCB37D0';
    const file = path.join(home, '.claude', 'projects', '-repo', `${id}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"type":"summary"}\n');

    const result = validateResumeTarget({
      agentType: 'claude',
      resumeId: id,
      jsonlPath: file,
      homeDir: home,
      agentCliOpts: availableClaudeCli(home),
    });

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.transcriptPath, file);
  }));

  test('allows Claude resume when only a .bak transcript exists', () => withTempHome((home) => {
    const id = '22222222-2222-4222-8222-222222222222';
    const file = path.join(home, '.claude', 'projects', '-repo', `${id}.jsonl.bak`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"type":"summary"}\n');

    const found = findClaudeResumeTranscript({
      resumeId: id,
      jsonlPath: file.replace(/\.bak$/, ''),
      homeDir: home,
    });

    assert.ok(found);
    assert.strictEqual(found.path, file);
    assert.strictEqual(found.restoreFromBak, true);
  }));

  test('a metadata-only live stub with a conversation .bak resumes from the .bak (synthetic shape)', () => withTempHome((home) => {
    const id = '55555555-5555-4555-8555-555555555555';
    const live = path.join(home, '.claude', 'projects', '-repo', `${id}.jsonl`);
    fs.mkdirSync(path.dirname(live), { recursive: true });
    fs.writeFileSync(live, '{"type":"cost-state"}\n{"type":"custom-title"}\n{"type":"permission-mode"}\n');
    fs.writeFileSync(`${live}.bak`, '{"type":"user"}\n{"type":"assistant"}\n');

    const found = findClaudeResumeTranscript({ resumeId: id, jsonlPath: live, homeDir: home });
    assert.strictEqual(found.path, `${live}.bak`);
    assert.strictEqual(found.restoreFromBak, true);

    // A stub whose .bak is also metadata-only stays as is: nothing to restore from.
    fs.writeFileSync(`${live}.bak`, '{"type":"cost-state"}\n');
    const kept = findClaudeResumeTranscript({ resumeId: id, jsonlPath: live, homeDir: home });
    assert.strictEqual(kept.path, live);
    assert.ok(!kept.restoreFromBak);
  }));

  test('honors a custom Claude config directory', () => withTempHome((home) => {
    const id = '44444444-4444-4444-8444-444444444444';
    const configDir = path.join(home, 'claude-config');
    const file = path.join(configDir, 'projects', '-repo', `${id}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"type":"summary"}\n');

    const result = validateResumeTarget({
      agentType: 'claude',
      resumeId: id,
      homeDir: path.join(home, 'empty-home'),
      claudeConfigDir: configDir,
      agentCliOpts: availableClaudeCli(home),
    });

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.transcriptPath, file);
  }));

  test('blocks Claude resume when CTM only has stale cached metadata', () => withTempHome((home) => {
    const id = '33333333-3333-4333-8333-333333333333';
    const missingFile = path.join(home, '.claude', 'projects', '-repo', `${id}.jsonl`);

    const result = validateResumeTarget({
      agentType: 'claude',
      resumeId: id,
      jsonlPath: missingFile,
      homeDir: home,
    });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'missing_claude_transcript');
    assert.match(result.message, /local Claude transcript file is missing/);
    assert.match(result.message, new RegExp(id));
  }));

  test('heals Claude resume cwd when the transcript belongs to the stored project path', () => withTempHome((home) => {
    const id = '55555555-5555-4555-8555-555555555555';
    const projectCwd = path.join(home, 'repo');
    const staleNestedCwd = path.join(projectCwd, 'packages/ctm');
    fs.mkdirSync(staleNestedCwd, { recursive: true });
    const projectDir = claudeProjectDirForCwd(projectCwd, { homeDir: home });
    const file = path.join(projectDir, `${id}.jsonl`);
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(file, '{"type":"user"}\n');

    const result = validateResumeTarget({
      agentType: 'claude',
      resumeId: id,
      jsonlPath: file,
      cwd: staleNestedCwd,
      projectPath: projectCwd,
      homeDir: home,
      agentCliOpts: availableClaudeCli(home),
    });

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.transcriptPath, file);
    assert.strictEqual(result.cwdChanged, true);
    assert.strictEqual(result.effectiveCwd, projectCwd);
  }));

  test('falls back to the first existing directory when no candidate matches the transcript project', () => withTempHome((home) => {
    const id = '66666666-6666-4666-8666-666666666666';
    const repoCwd = path.join(home, 'repo');
    fs.mkdirSync(repoCwd, { recursive: true });
    // A deleted worktree: the directory is never created, but Claude's transcript for it survives.
    const goneWorktree = path.join(repoCwd, '.claude', 'worktrees', 'gone');
    const projectDir = claudeProjectDirForCwd(goneWorktree, { homeDir: home });
    const file = path.join(projectDir, `${id}.jsonl`);
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(file, '{"type":"user"}\n');

    const result = validateResumeTarget({
      agentType: 'claude',
      resumeId: id,
      jsonlPath: file,
      cwd: repoCwd,
      projectPath: goneWorktree,
      agentRow: { project_path: goneWorktree, cwd: goneWorktree },
      homeDir: home,
      agentCliOpts: availableClaudeCli(home),
    });

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.transcriptPath, file);
    // The launch cwd itself is the first existing candidate, so nothing moved.
    assert.strictEqual(result.cwdChanged, false);
    assert.strictEqual(result.cwdChangeReason, 'claude_resume_cwd_fallback');
    assert.ok(result.transcriptProjectDir, 'transcriptProjectDir is reported');
    assert.ok(result.cwdProjectDir, 'cwdProjectDir is reported');
    assert.notStrictEqual(result.transcriptProjectDir, result.cwdProjectDir);
  }));

  test('falls back to the worktree project root, then $HOME, when the cwd is gone', () => withTempHome((home) => {
    const id = '77777777-7777-4777-8777-777777777777';
    const repoCwd = path.join(home, 'repo');
    fs.mkdirSync(repoCwd, { recursive: true });
    // The deleted worktree that owns the surviving transcript.
    const goneWorktree = path.join(repoCwd, '.claude', 'worktrees', 'gone');
    const projectDir = claudeProjectDirForCwd(goneWorktree, { homeDir: home });
    const file = path.join(projectDir, `${id}.jsonl`);
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(file, '{"type":"user"}\n');

    // The launch cwd is another deleted worktree under the same root, so its project dir cannot
    // be the transcript's; the worktree root repoCwd exists and wins.
    const staleWorktree = path.join(repoCwd, '.claude', 'worktrees', 'stale');
    const result = validateResumeTarget({
      agentType: 'claude',
      resumeId: id,
      jsonlPath: file,
      cwd: staleWorktree,
      homeDir: home,
      agentCliOpts: availableClaudeCli(home),
    });

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.cwdChanged, true);
    assert.strictEqual(result.effectiveCwd, repoCwd);
    assert.strictEqual(result.cwdChangeReason, 'claude_resume_cwd_fallback');

    // Variant: a cwd with no worktree shape and no stored project path falls back to $HOME.
    const scratchId = '88888888-8888-4888-8888-888888888888';
    const scratchCwd = path.join(home, 'scratch', 'gone');
    const scratchFile = path.join(projectDir, `${scratchId}.jsonl`);
    fs.writeFileSync(scratchFile, '{"type":"user"}\n');

    const fallback = validateResumeTarget({
      agentType: 'claude',
      resumeId: scratchId,
      jsonlPath: scratchFile,
      cwd: scratchCwd,
      homeDir: home,
      agentCliOpts: availableClaudeCli(home),
    });

    assert.strictEqual(fallback.ok, true);
    assert.strictEqual(fallback.cwdChanged, true);
    assert.strictEqual(fallback.cwdChangeReason, 'claude_resume_cwd_fallback');
    // $HOME is reached via the same normalization/realpath path the lib uses (macOS /tmp).
    assert.strictEqual(fs.realpathSync(fallback.effectiveCwd), fs.realpathSync(home));
  }));

  test('reports cwd unavailable, never a block, when nothing exists', () => withTempHome((home) => {
    const id = '99999999-9999-4999-8999-999999999999';
    const repoCwd = path.join(home, 'repo');
    fs.mkdirSync(repoCwd, { recursive: true });
    const goneWorktree = path.join(repoCwd, '.claude', 'worktrees', 'gone');
    const projectDir = claudeProjectDirForCwd(goneWorktree, { homeDir: home });
    const file = path.join(projectDir, `${id}.jsonl`);
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(file, '{"type":"user"}\n');

    // Every candidate directory is reported missing; the transcript lookup still uses the real fs
    // (findClaudeResumeTranscript is not handed the injected existence probes).
    const result = validateResumeTarget({
      agentType: 'claude',
      resumeId: id,
      jsonlPath: file,
      cwd: repoCwd,
      projectPath: goneWorktree,
      homeDir: home,
      agentCliOpts: availableClaudeCli(home),
      fsExists: () => false,
      fsStat: () => { throw new Error('ENOENT'); },
    });

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.cwdChanged, false);
    assert.strictEqual(result.cwdChangeReason, 'claude_resume_cwd_unavailable');
    assert.strictEqual(result.code, undefined);
  }));

  test('does not apply Claude transcript rules to providers with no dedicated preflight', () => {
    const result = validateResumeTarget({
      agentType: 'gemini',
      resumeId: 'thread-123',
      jsonlPath: '/missing/rollout.jsonl',
      homeDir: '/missing-home',
    });

    assert.strictEqual(result.ok, true);
  });
});

// provider-agnostic preflight — codex rollout existence + shared
// agent-CLI-resolvable check, mirroring the Claude transcript gate.
// Module-scoped (not local to the describe block below) so the localHistory codex-parity
// tests further down can reuse it too.
function withHermeticCli(binName, { present } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-resume-preflight-cli-'));
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  if (present) {
    const file = path.join(bin, binName);
    fs.writeFileSync(file, '#!/bin/sh\nexit 0\n');
    fs.chmodSync(file, 0o755);
  }
  return {
    cacheFile: path.join(root, 'agent-cli-cache.json'),
    env: { PATH: bin },
    extraBinDirs: [], // hermetic: only the temp bin dir, never the real host PATH
    now: 1000,
  };
}

describe('resume preflight: codex', () => {
  test('ok when no codexRolloutPath is provided and the codex CLI resolves (server may not always compute the path)', () => {
    const result = validateResumeTarget({
      agentType: 'codex',
      resumeId: 'thread-abc123',
      agentCliOpts: withHermeticCli('codex', { present: true }),
    });

    assert.strictEqual(result.ok, true);
  });

  test('ok when a provided codexRolloutPath exists on disk and the CLI resolves', () => withTempHome((home) => {
    const rolloutPath = path.join(home, 'rollout.jsonl');
    fs.writeFileSync(rolloutPath, '{"type":"turn_context"}\n');

    const result = validateResumeTarget({
      agentType: 'codex',
      resumeId: 'thread-def456',
      codexRolloutPath: rolloutPath,
      agentCliOpts: withHermeticCli('codex', { present: true }),
    });

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.rolloutPath, rolloutPath);
  }));

  test('missing_codex_rollout when a provided codexRolloutPath does not exist on disk', () => {
    const result = validateResumeTarget({
      agentType: 'codex',
      resumeId: 'thread-ghi789',
      codexRolloutPath: '/definitely/missing/rollout.jsonl',
      agentCliOpts: withHermeticCli('codex', { present: true }),
    });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'missing_codex_rollout');
    assert.strictEqual(result.deterministic, true);
    assert.match(result.message, /rollout file is missing/);
    assert.match(result.message, /thread-g/);
  });

  test('agent_cli_not_found when codex CLI cannot be resolved (rollout path absent from input)', () => {
    const result = validateResumeTarget({
      agentType: 'codex',
      resumeId: 'thread-jkl012',
      agentCliOpts: withHermeticCli('codex', { present: false }),
    });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'agent_cli_not_found');
    assert.strictEqual(result.deterministic, true);
    assert.match(result.message, /codex/i);
  });

  test('agent_cli_not_found takes priority only after a present rollout path checks out', () => withTempHome((home) => {
    const rolloutPath = path.join(home, 'rollout.jsonl');
    fs.writeFileSync(rolloutPath, '{"type":"turn_context"}\n');

    const result = validateResumeTarget({
      agentType: 'codex',
      resumeId: 'thread-mno345',
      codexRolloutPath: rolloutPath,
      agentCliOpts: withHermeticCli('codex', { present: false }),
    });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'agent_cli_not_found');
    assert.strictEqual(result.deterministic, true);
  }));

  test('missing_codex_rollout fires even when the CLI is unresolvable (deterministic file check wins)', () => {
    const result = validateResumeTarget({
      agentType: 'codex',
      resumeId: 'thread-pqr678',
      codexRolloutPath: '/definitely/missing/rollout.jsonl',
      agentCliOpts: withHermeticCli('codex', { present: false }),
    });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'missing_codex_rollout');
    assert.strictEqual(result.deterministic, true);
  });

  test('Claude resume with a present transcript also gates on agent_cli_not_found', () => withTempHome((home) => {
    const id = '77777777-7777-4777-8777-777777777777';
    const file = path.join(home, '.claude', 'projects', '-repo', `${id}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"type":"user"}\n');

    const result = validateResumeTarget({
      agentType: 'claude',
      resumeId: id,
      jsonlPath: file,
      homeDir: home,
      agentCliOpts: withHermeticCli('claude', { present: false }),
    });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'agent_cli_not_found');
    assert.strictEqual(result.deterministic, true);
  }));

  test('Claude resume with a present transcript AND a resolvable CLI is ok', () => withTempHome((home) => {
    const id = '88888888-8888-4888-8888-888888888888';
    const file = path.join(home, '.claude', 'projects', '-repo', `${id}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"type":"user"}\n');

    const result = validateResumeTarget({
      agentType: 'claude',
      resumeId: id,
      jsonlPath: file,
      homeDir: home,
      agentCliOpts: withHermeticCli('claude', { present: true }),
    });

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.transcriptPath, file);
  }));

  test('missing_claude_transcript fires without ever consulting the CLI check', () => withTempHome((home) => {
    const id = '99999999-9999-4999-9999-999999999999';
    const missingFile = path.join(home, '.claude', 'projects', '-repo', `${id}.jsonl`);

    const result = validateResumeTarget({
      agentType: 'claude',
      resumeId: id,
      jsonlPath: missingFile,
      homeDir: home,
      // Deliberately no agentCliOpts / real PATH — if the implementation
      // checked CLI availability before the transcript, this would either
      // throw or return agent_cli_not_found instead.
    });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'missing_claude_transcript');
    assert.strictEqual(result.deterministic, true);
  }));
});

// Regression: an interrupted Claude compaction can leave the live <id>.jsonl as
// a metadata-only stub (ai-title/agent-name/mode/permission-mode, zero turns)
// while the full conversation survives in <id>.jsonl.bak. `claude --resume`
// then prints "No conversation found". The missing-only restore guards skipped
// the non-empty stub, so the dead tab never self-healed.
const STUB_LINES = [
  '{"type":"ai-title","aiTitle":"x","sessionId":"s"}',
  '{"type":"agent-name","agentName":"x","sessionId":"s"}',
  '{"type":"mode","mode":"normal","sessionId":"s"}',
  '{"type":"permission-mode","permissionMode":"auto","sessionId":"s"}',
].join('\n') + '\n';
const REAL_LINES =
  '{"type":"ai-title","aiTitle":"x","sessionId":"s"}\n' +
  '{"type":"user","message":{"role":"user","content":"hi"},"timestamp":"2026-06-04T00:00:00Z"}\n' +
  '{"type":"assistant","message":{"role":"assistant","content":"yo"},"timestamp":"2026-06-04T00:00:01Z"}\n';

describe('claude transcript stub recovery', () => {
  test('transcriptHasConversation distinguishes a stub from a real transcript', () => withTempHome((home) => {
    const stub = path.join(home, 'stub.jsonl');
    const real = path.join(home, 'real.jsonl');
    fs.writeFileSync(stub, STUB_LINES);
    fs.writeFileSync(real, REAL_LINES);

    assert.strictEqual(transcriptHasConversation(stub), false, 'metadata-only stub has no conversation');
    assert.strictEqual(transcriptHasConversation(real), true, 'transcript with a user turn has conversation');
    assert.strictEqual(transcriptHasConversation(path.join(home, 'missing.jsonl')), false);
    fs.writeFileSync(path.join(home, 'empty.jsonl'), '');
    assert.strictEqual(transcriptHasConversation(path.join(home, 'empty.jsonl')), false);
  }));

  test('transcriptHasConversation assumes conversation when the scan cap is hit before any turn', () => withTempHome((home) => {
    const big = path.join(home, 'big-stub.jsonl');
    // 4 KB of metadata-only lines, but cap the scan at 1 KB → incomplete read.
    fs.writeFileSync(big, '{"type":"mode","mode":"normal"}\n'.repeat(200));
    assert.strictEqual(transcriptHasConversation(big, { byteCap: 1024 }), true, 'incomplete scan must not declare a stub');
    assert.strictEqual(transcriptHasConversation(big), false, 'full scan correctly sees no turn');
  }));

  test('shouldRestore: stub live + real bak → restore; real live or stub bak → no', () => withTempHome((home) => {
    const live = path.join(home, 's.jsonl');
    const bak = live + '.bak';

    fs.writeFileSync(bak, REAL_LINES);
    fs.writeFileSync(live, STUB_LINES);
    assert.strictEqual(claudeLiveTranscriptShouldRestore(live, bak), true, 'stub live + real bak');

    fs.writeFileSync(live, REAL_LINES);
    assert.strictEqual(claudeLiveTranscriptShouldRestore(live, bak), false, 'real live is never clobbered');

    fs.unlinkSync(live);
    assert.strictEqual(claudeLiveTranscriptShouldRestore(live, bak), true, 'missing live + real bak');

    fs.writeFileSync(bak, STUB_LINES);
    fs.writeFileSync(live, STUB_LINES);
    assert.strictEqual(claudeLiveTranscriptShouldRestore(live, bak), false, 'never restore from a stub bak');

    fs.unlinkSync(bak);
    assert.strictEqual(claudeLiveTranscriptShouldRestore(live, bak), false, 'no bak → nothing to restore');
  }));

  test('restoreClaudeLiveTranscriptFromBak rehydrates a stub and preserves it, idempotently', () => withTempHome((home) => {
    const live = path.join(home, 'r.jsonl');
    const bak = live + '.bak';
    fs.writeFileSync(bak, REAL_LINES);
    fs.writeFileSync(live, STUB_LINES);

    const r1 = restoreClaudeLiveTranscriptFromBak(live, bak, { now: 1700000000000 });
    assert.strictEqual(r1.restored, true);
    assert.strictEqual(r1.reason, 'replaced_stub');
    assert.strictEqual(fs.readFileSync(live, 'utf8'), REAL_LINES, 'live now holds the full conversation');
    assert.strictEqual(transcriptHasConversation(live), true);
    assert.ok(fs.existsSync(`${live}.stub-1700000000000`), 'the clobbered stub is preserved for inspection');

    // Re-running is a no-op now that the live transcript is healthy.
    const r2 = restoreClaudeLiveTranscriptFromBak(live, bak);
    assert.strictEqual(r2.restored, false);
    assert.strictEqual(r2.reason, 'live_ok');
  }));

  test('restoreClaudeLiveTranscriptFromBak restores a missing live transcript', () => withTempHome((home) => {
    const live = path.join(home, 'm.jsonl');
    const bak = live + '.bak';
    fs.writeFileSync(bak, REAL_LINES);

    const r = restoreClaudeLiveTranscriptFromBak(live, bak);
    assert.strictEqual(r.restored, true);
    assert.strictEqual(r.reason, 'restored_missing');
    assert.strictEqual(fs.readFileSync(live, 'utf8'), REAL_LINES);
  }));
});

describe('resume is NOT blocked when a path segment contains a dot (first.last username)', () => {
  // Reproduces the reported "Terminal restore failed": a cwd whose username
  // contains a dot (e.g. /Users/example-jane.doe/ws). Claude Code encodes EVERY
  // non-alphanumeric to '-', so its real on-disk project dir uses dashes; CTM
  // used to leave the embedded dot intact, predict the wrong dir, and block the
  // resume.
  const claudeRealEncode = (p) => p.replace(/[^a-zA-Z0-9]/g, '-');

  test('validateResumeTarget returns ok for a dotted cwd that matches the real transcript dir', () => withTempHome((home) => {
    // A cwd with a dot in a segment, made real on disk so realpath resolves.
    const cwd = path.join(home, 'jane.doe', 'ws');
    fs.mkdirSync(cwd, { recursive: true });

    // Claude's REAL project dir name is derived from the realpath'd cwd with the
    // all-non-alphanumeric→dash rule — built here independently of CTM's encoder.
    const claudeConfigDir = path.join(home, '.claude');
    const realEntry = claudeRealEncode(fs.realpathSync(cwd));
    const projectDir = path.join(claudeConfigDir, 'projects', realEntry);
    fs.mkdirSync(projectDir, { recursive: true });

    const resumeId = '5e552cd9-5e55-49ee-8cb4-fe43417394ee';
    fs.writeFileSync(
      path.join(projectDir, `${resumeId}.jsonl`),
      '{"type":"user","message":{"role":"user","content":"hi"}}\n',
    );

    const result = validateResumeTarget({
      agentType: 'claude',
      resumeId,
      cwd,
      homeDir: home,
      claudeConfigDir,
      agentCliOpts: availableClaudeCli(home),
    });

    assert.strictEqual(result.ok, true, 'resume preflight passes');
    // CTM's prediction now equals Claude's real on-disk dir.
    assert.strictEqual(path.basename(claudeProjectDirForCwd(cwd, { homeDir: home, claudeConfigDir })), realEntry);
  }));
});

test('resume project matching resolves stored transcript path aliases', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-resume-preflight-alias-'));
  const home = path.join(root, 'home');
  const aliasHome = path.join(root, 'home-alias');
  const cwd = path.join(root, 'workspace');
  fs.mkdirSync(home);
  fs.mkdirSync(cwd);
  fs.symlinkSync(home, aliasHome, 'dir');
  try {
    const resumeId = '5e55ff51-5e55-48a1-894c-7c8c8796dcd4';
    const transcriptPath = path.join(
      claudeProjectDirForCwd(cwd, { homeDir: aliasHome }),
      `${resumeId}.jsonl`,
    );
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    fs.writeFileSync(transcriptPath, '{"type":"user","message":{"role":"user","content":"hi"}}\n');

    const result = validateResumeTarget({
      agentType: 'claude',
      resumeId,
      cwd,
      homeDir: home,
      jsonlPath: transcriptPath,
      agentCliOpts: availableClaudeCli(home),
    });

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.code, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Tell "deleted from this machine" (this host's
// transcript_files ledger has evidence CTM ingested it here, size > 0) apart from "never seen"
// (no ledger row, or size 0 -- today's behavior, unchanged). The preflight lib stays pure: the
// caller passes `options.localTranscriptLedger` (a DB read result); it never touches the DB.
//
// The trash lookup (findTrashedTranscript, an async fs read) is no
// longer called from inside this sync module at all -- validateResumeTarget no longer accepts a
// `transcriptTrashRoot` option, and only ever produces localHistory/lastSeenBytes/lastSeenAt.
// The async caller (lib/launch-plan-worker.js) does the trash lookup itself and folds the result
// in via the exported, pure `withTrashLocation(result, trashed)` -- tested directly below.
describe('resume preflight: localHistory', () => {
  test('Claude: a ledger row with size > 0 marks localHistory removed, with lastSeenBytes/lastSeenAt', () => withTempHome((home) => {
    const id = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
    const missingFile = path.join(home, '.claude', 'projects', '-repo', `${id}.jsonl`);
    const mtimeMs = Date.parse('2026-09-13T00:00:00.000Z');

    const result = validateResumeTarget({
      agentType: 'claude',
      resumeId: id,
      jsonlPath: missingFile,
      homeDir: home,
      localTranscriptLedger: { size: 27611265, mtimeMs, jsonlPath: missingFile },
    });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'missing_claude_transcript');
    assert.strictEqual(result.localHistory, 'removed');
    assert.strictEqual(result.lastSeenBytes, 27611265);
    assert.strictEqual(result.lastSeenAt, new Date(mtimeMs).toISOString());
    assert.strictEqual(result.trashPath, undefined, 'validateResumeTarget itself never does the trash lookup any more');
    assert.match(result.message, /removed from this machine/);
    assert.match(result.message, /cached conversation history/);
  }));

  test('Claude: no ledger row means localHistory never_seen (today\'s behavior, unchanged)', () => withTempHome((home) => {
    const id = 'cccccccc-1111-4111-8111-cccccccccccc';
    const missingFile = path.join(home, '.claude', 'projects', '-repo', `${id}.jsonl`);

    const result = validateResumeTarget({
      agentType: 'claude',
      resumeId: id,
      jsonlPath: missingFile,
      homeDir: home,
    });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'missing_claude_transcript');
    assert.strictEqual(result.localHistory, 'never_seen');
    assert.strictEqual(result.lastSeenBytes, undefined);
    assert.strictEqual(result.trashPath, undefined);
    // Exact pre-change wording, unchanged.
    assert.match(result.message, /local Claude transcript file is missing/);
    assert.doesNotMatch(result.message, /removed from this machine/);
  }));

  // Codex parity: the same two shapes, through the codex branch.
  test('Codex: a ledger row with size > 0 marks localHistory removed, with lastSeenBytes/lastSeenAt', () => {
    const mtimeMs = Date.parse('2026-09-13T00:00:00.000Z');
    const result = validateResumeTarget({
      agentType: 'codex',
      resumeId: 'thread-removed-1',
      codexRolloutPath: '/definitely/missing/rollout.jsonl',
      agentCliOpts: withHermeticCli('codex', { present: true }),
      localTranscriptLedger: { size: 4096, mtimeMs, jsonlPath: '/definitely/missing/rollout.jsonl' },
    });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'missing_codex_rollout');
    assert.strictEqual(result.localHistory, 'removed');
    assert.strictEqual(result.lastSeenBytes, 4096);
    assert.strictEqual(result.lastSeenAt, new Date(mtimeMs).toISOString());
    assert.strictEqual(result.trashPath, undefined, 'validateResumeTarget itself never does the trash lookup any more');
    assert.match(result.message, /removed from this machine/);
    assert.match(result.message, /cached conversation history/);
  });

  test('Codex: no ledger row means localHistory never_seen (today\'s behavior, unchanged)', () => {
    const result = validateResumeTarget({
      agentType: 'codex',
      resumeId: 'thread-neverseen-1',
      codexRolloutPath: '/definitely/missing/rollout.jsonl',
      agentCliOpts: withHermeticCli('codex', { present: true }),
    });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'missing_codex_rollout');
    assert.strictEqual(result.localHistory, 'never_seen');
    assert.strictEqual(result.lastSeenBytes, undefined);
    assert.strictEqual(result.trashPath, undefined);
    // Exact pre-change wording, unchanged.
    assert.match(result.message, /rollout file is missing/);
    assert.doesNotMatch(result.message, /removed from this machine/);
  });
});

// withTrashLocation is a PURE function -- no fs, no DB -- that folds a
// findTrashedTranscript() lookup result into a 'removed' preflight result. The caller
// (lib/launch-plan-worker.js) does the actual async fs read and passes its result straight in;
// these tests exercise the pure fold-in logic directly with hand-built `trashed` objects.
describe('resume preflight: withTrashLocation', () => {
  test('Claude: adds trashPath/originalPath/trashReason and the message states that CTM kept a copy', () => {
    const base = validateResumeTarget({
      agentType: 'claude',
      resumeId: 'dddddddd-1111-4111-8111-dddddddddddd',
      jsonlPath: '/home/x/.claude/projects/-repo/dddddddd-1111-4111-8111-dddddddddddd.jsonl',
      homeDir: '/home/x',
      localTranscriptLedger: { size: 19, mtimeMs: Date.parse('2026-09-13T00:00:00.000Z') },
    });
    assert.strictEqual(base.localHistory, 'removed');
    assert.strictEqual(base.trashPath, undefined, 'sanity: the base result must not already carry a trashPath');

    const trashed = {
      trashPath: '/home/x/.memda/data/transcript-trash/20260916T041100Z-abc/claude-projects/dddddddd-1111-4111-8111-dddddddddddd.jsonl',
      originalPath: '/home/x/.claude/projects/-repo/dddddddd-1111-4111-8111-dddddddddddd.jsonl',
      trashedAt: '2026-09-16T04:11:00.000Z',
      reason: 'archived',
    };
    const result = withTrashLocation(base, trashed);

    assert.strictEqual(result.trashPath, trashed.trashPath);
    assert.strictEqual(result.originalPath, trashed.originalPath);
    assert.strictEqual(result.trashReason, 'archived');
    assert.strictEqual(result.trashedAt, trashed.trashedAt);
    // The sentence states the fact and that CTM kept a copy; paths travel as FIELDS only.
    assert.match(result.message, /CTM kept a copy and can put it back\./);
    assert.doesNotMatch(result.message, /transcript trash|move it back|Retry will work|\/home\/x/);
    // Every field the base result carried survives untouched (code, resumeId, localHistory, …).
    assert.strictEqual(result.code, base.code);
    assert.strictEqual(result.localHistory, base.localHistory);
    assert.strictEqual(result.lastSeenBytes, base.lastSeenBytes);
    // Pure: the input object itself is never mutated.
    assert.strictEqual(base.trashPath, undefined);
  });

  test('Codex: adds trashPath/originalPath and the message states that CTM kept a copy', () => {
    const base = validateResumeTarget({
      agentType: 'codex',
      resumeId: 'thread-withtrash-1',
      codexRolloutPath: '/home/x/.codex/sessions/thread-withtrash-1.jsonl',
      agentCliOpts: withHermeticCli('codex', { present: true }),
      localTranscriptLedger: { size: 4096, mtimeMs: Date.parse('2026-09-13T00:00:00.000Z') },
    });
    assert.strictEqual(base.localHistory, 'removed');

    const trashed = {
      trashPath: '/home/x/.memda/data/transcript-trash/20260916T041100Z-abc/codex-sessions/thread-withtrash-1.jsonl',
      originalPath: '/home/x/.codex/sessions/thread-withtrash-1.jsonl',
      trashedAt: '2026-09-16T04:11:00.000Z',
    };
    const result = withTrashLocation(base, trashed);

    assert.strictEqual(result.trashPath, trashed.trashPath);
    assert.strictEqual(result.originalPath, trashed.originalPath);
    assert.match(result.message, /Codex/);
    assert.strictEqual(result.trashReason, '');
    assert.match(result.message, /CTM kept a copy and can put it back\./);
    assert.doesNotMatch(result.message, /transcript trash|move it back|Retry will work|\/home\/x/);
  });

  test('a null trashed lookup (nothing found) returns the result unchanged', () => {
    const base = validateResumeTarget({
      agentType: 'claude',
      resumeId: 'eeeeeeee-1111-4111-8111-eeeeeeeeeeee',
      jsonlPath: '/home/x/.claude/projects/-repo/eeeeeeee-1111-4111-8111-eeeeeeeeeeee.jsonl',
      homeDir: '/home/x',
      localTranscriptLedger: { size: 19, mtimeMs: 1000 },
    });
    const result = withTrashLocation(base, null);
    assert.deepStrictEqual(result, base);
  });

  test('localHistory "never_seen" is never given trash fields even if a trashed lookup is passed', () => {
    const base = validateResumeTarget({
      agentType: 'claude',
      resumeId: 'ffffffff-1111-4111-8111-ffffffffffff',
      jsonlPath: '/home/x/.claude/projects/-repo/ffffffff-1111-4111-8111-ffffffffffff.jsonl',
      homeDir: '/home/x',
    });
    assert.strictEqual(base.localHistory, 'never_seen');
    const result = withTrashLocation(base, {
      trashPath: '/somewhere/in/the/trash.jsonl', originalPath: '/original.jsonl', trashedAt: '2026-01-01T00:00:00.000Z',
    });
    assert.deepStrictEqual(result, base, 'a never_seen result must never gain trash fields, even given a lookup hit');
  });

  test('an ok:true result is returned unchanged (withTrashLocation is only ever meaningful on a failure)', () => {
    const ok = { ok: true, resumeId: 'irrelevant' };
    const result = withTrashLocation(ok, { trashPath: '/x', originalPath: '/y', trashedAt: '2026-01-01T00:00:00.000Z' });
    assert.strictEqual(result, ok);
  });
});

// The classification must reach
// validateResumeTarget for BOTH providers, and must be non-deterministic so the launch path can
// wait-and-re-plan instead of quarantining the session.
describe('agent_cli_updating classification through validateResumeTarget', () => {
  function withRetiredSiblingCli(binName) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-resume-preflight-inflight-'));
    // The fixture dir name is arbitrary; avoiding the real layout segment keeps the oss export
    // free of a new literal spelling (tools/layout-literal-lint.js).
    const bin = path.join(root, 'fixture-cli');
    fs.mkdirSync(bin);
    const sibling = path.join(bin, `.${binName}-ab12CD34`);
    fs.writeFileSync(sibling, '#!/bin/sh\nexit 0\n');
    fs.chmodSync(sibling, 0o755);
    return {
      sibling,
      opts: {
        cacheFile: path.join(root, 'agent-cli-cache.json'),
        env: { PATH: bin },
        extraBinDirs: [],
        now: 1000,
      },
    };
  }

  test('claude: an existing transcript plus npm\'s retired sibling is non-deterministic', () => withTempHome((home) => {
    const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const file = path.join(home, '.claude', 'projects', '-repo', `${id}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"type":"user"}\n');
    const { sibling, opts } = withRetiredSiblingCli('claude');

    const result = validateResumeTarget({ agentType: 'claude', resumeId: id, jsonlPath: file, homeDir: home, agentCliOpts: opts });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'agent_cli_updating');
    assert.strictEqual(result.deterministic, false);
    assert.strictEqual(result.retiredSibling, sibling);
    assert.match(result.message, /is being reinstalled on this host/);
  }));

  test('codex: the same classification, with the same non-determinism', () => {
    const { sibling, opts } = withRetiredSiblingCli('codex');

    const result = validateResumeTarget({ agentType: 'codex', resumeId: 'thread-inflight', agentCliOpts: opts });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'agent_cli_updating');
    assert.strictEqual(result.deterministic, false);
    assert.strictEqual(result.retiredSibling, sibling);
  });

  test('agent_cli_updating is deliberately NOT in server/init/10.js\'s deterministic code set', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'init', '10.js'), 'utf8');
    const set = src.match(/_DETERMINISTIC_PREFLIGHT_CODES = new Set\(\[[\s\S]*?\]\);/);
    assert.ok(set, 'the deterministic preflight code set must still exist');
    assert.match(set[0], /'agent_cli_not_found'/);
    assert.doesNotMatch(set[0], /'agent_cli_updating'/);
  });
});
