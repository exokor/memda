'use strict';

const test = require('node:test');
const { before, after } = test;
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

// api-memda and the snapshot modules read MEMDA_DATA_DIR when they load, so the variable is set
// in before() and they are required right after it; after() restores it.
let dataDir;
let previousDataDir;
let handleMemdaApi;
let _setBrain;
let SnapshotService;
let BoundaryStore;
let SideGitSnapshotStore;
let WorkspaceReplay;

before(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-rewind-api-'));
  previousDataDir = process.env.MEMDA_DATA_DIR;
  process.env.MEMDA_DATA_DIR = dataDir;
  ({ handleMemdaApi, _setBrain } = require('../api-memda'));
  ({ SnapshotService, BoundaryStore } = require('../coding/snapshot-service'));
  ({ SideGitSnapshotStore } = require('../coding/side-git-snapshot'));
  ({ WorkspaceReplay } = require('../coding/workspace-replay'));
});

after(() => {
  if (previousDataDir === undefined) delete process.env.MEMDA_DATA_DIR;
  else process.env.MEMDA_DATA_DIR = previousDataDir;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function fakeBrain() {
  const kv = new Map();
  return {
    getKv: (key) => kv.get(key) || '',
    setKv: (key, value) => { kv.set(key, value); },
  };
}

function callRewind(body) {
  return new Promise((resolve, reject) => {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]);
    req.method = 'POST';
    req.headers = { 'content-type': 'application/json' };
    req.on('error', reject);
    const res = {
      statusCode: 200,
      setHeader() {},
      writeHead(code) { this.statusCode = code; },
      end(chunk) {
        resolve({ status: this.statusCode, body: chunk ? JSON.parse(String(chunk)) : null });
      },
    };
    handleMemdaApi(req, res, new URL('http://localhost/api/memda/coding/rewind'));
  });
}

test('rewind API restores the prior turn across three files, records the event, and is idempotent', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-rewind-project-'));
  t.after(() => {
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  const brain = fakeBrain();
  _setBrain(brain);
  const snapshots = new SideGitSnapshotStore();
  const service = new SnapshotService({
    cwd,
    sideGitSnapshot: snapshots,
    boundaryStore: new BoundaryStore({ brain }),
    worktreeSnapshots: true,
  });
  const sessionId = 'rewind-api-session';
  const a = path.join(cwd, 'a.txt');
  const b = path.join(cwd, 'b.txt');
  const c = path.join(cwd, 'c.txt');
  fs.writeFileSync(a, 'a0\n');

  // The rewind API consumes persisted mutation ownership. Exercise the real
  // write-tool capture before each mutation; the separately tested bounded
  // diff may return partial evidence when its Git work exhausts its budget.
  async function writeCaptured(file, content, messageId) {
    await service.captureToolInput({
      toolName: 'write_file', input: { file_path: file }, sessionId, messageId,
    });
    fs.writeFileSync(file, content);
  }

  await service.captureStepStart({ sessionId, messageId: 'turn-1' });
  await writeCaptured(a, 'a1\n', 'turn-1');
  await writeCaptured(b, 'b1\n', 'turn-1');
  const turn1 = await service.captureStepFinish({ sessionId, messageId: 'turn-1' });
  assert.deepEqual(turn1.turnDiff.filePaths, ['a.txt', 'b.txt'], JSON.stringify(turn1.turnDiff));

  const boundary2 = await service.captureStepStart({ sessionId, messageId: 'turn-2' });
  await writeCaptured(a, 'a2\n', 'turn-2');
  await writeCaptured(b, 'b2\n', 'turn-2');
  await writeCaptured(c, 'c2\n', 'turn-2');
  const originalDiff = snapshots.captureTurnDiff;
  const originalList = snapshots.listChangedPaths;
  let turn2;
  try {
    snapshots.captureTurnDiff = () => { throw Object.assign(new Error('diff budget exhausted'), { code: 'TURN_DIFF_TIMEOUT' }); };
    snapshots.listChangedPaths = () => { throw Object.assign(new Error('path budget exhausted'), { code: 'ETIMEDOUT' }); };
    turn2 = await service.captureStepFinish({ sessionId, messageId: 'turn-2' });
  } finally {
    snapshots.captureTurnDiff = originalDiff;
    snapshots.listChangedPaths = originalList;
  }
  assert.equal(turn2.turnDiff.coarse, true);
  assert.equal(turn2.turnDiff.pathsError, 'ETIMEDOUT');
  assert.deepEqual(turn2.turnDiff.filePaths, ['a.txt', 'b.txt', 'c.txt'], JSON.stringify({
    diff: turn2.turnDiff,
    captureMs: boundary2.worktree?.captureMs,
  }));

  const first = await callRewind({
    session_id: sessionId,
    boundary_id: boundary2.boundaryId,
    mode: 'files',
    actor: 'test-user',
  });
  assert.equal(first.status, 200);
  assert.equal(first.body.ok, true);
  assert.equal(first.body.event.type, 'turn.reverted');
  assert.equal(first.body.event.boundaryId, boundary2.boundaryId);
  assert.equal(fs.readFileSync(a, 'utf8'), 'a1\n');
  assert.equal(fs.readFileSync(b, 'utf8'), 'b1\n');
  assert.equal(fs.existsSync(c), false, 'file created by turn 2 is removed');

  const afterFirst = [fs.readFileSync(a), fs.readFileSync(b)];
  const second = await callRewind({
    session_id: sessionId,
    boundary_id: boundary2.boundaryId,
    mode: 'files',
    actor: 'test-user',
  });
  assert.equal(second.status, 200);
  assert.deepEqual(second.body.restoredFiles, [], 'second rewind is an explicit no-op');
  assert.deepEqual([fs.readFileSync(a), fs.readFileSync(b)], afterFirst);
  assert.equal(fs.existsSync(c), false);

  const replay = await new WorkspaceReplay().replayRange(sessionId, { limitBytes: Number.MAX_SAFE_INTEGER });
  const reverted = replay.records.filter((entry) => entry.record?.data?.type === 'turn.reverted');
  assert.equal(reverted.length, 2);
  assert.equal(reverted[0].record.data.boundaryId, boundary2.boundaryId);
});
