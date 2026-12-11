'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { waitFor } = require('../../../tools/wait-for');
const { createMediaStore } = require('../lib/media-store');
const { createMediaJournal } = require('../lib/media-journal');

test('review finding 6: the boot reconciler plan comes from the recovered registry, not the pre-recovery SQL snapshot', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-recovered-registry-'));
  let store = null;
  try {
    // A completed journal record whose SQL projection never committed (the crash window). The
    // pre-recovery registry the boot reconciler used to receive is EMPTY.
    const journal = await createMediaJournal({ dir: path.join(dataDir, 'media-journal'), bootId: 'crash-seed' });
    await journal.append({
      v: 1, kind: 'terminal-draft-create', attachmentId: 'att-recovered', revision: 1,
      draft: {
        attachmentId: 'att-recovered', sessionId: 'session-recovered', ownerHostId: 'owner', provider: 'codex',
        mode: 'token', ordinal: 0, providerOrdinal: null, providerLabel: '', stateVersion: 1, revision: 1,
        state: 'ready', clientRequestId: '', deliveryAttemptId: '', stateReason: '', deliveryConfirmedAt: '',
        submittedInputId: '', mimeType: 'image/png',
        workingPath: path.join(dataDir, 'terminal-drafts', 'att-recovered-r1.png'),
        currentFilename: 'hash-recovered.png', currentHash: 'hash-recovered',
        createdAt: '2026-10-14T10:00:00.000Z', updatedAt: '2026-10-14T10:00:00.000Z',
      },
    });
    await journal.close();

    const sqlSnapshot = [];
    store = await createMediaStore({
      dataDir, bootId: 'crash-recover-boot',
      loadUploadRequests: async () => [],
      loadDrafts: async () => sqlSnapshot,
      projectEntry: async () => ({ applied: true }),
      assertDraftOwner: () => 'owner',
      scheduleReconcile: fn => setImmediate(fn),
    });
    assert.deepEqual(sqlSnapshot, [], 'the SQL snapshot the old boot plan used is empty');
    assert.deepEqual(store.draftRegistrySnapshot().map(item => [item.attachmentId, item.state]),
      [['att-recovered', 'ready']],
    'the recovered registry is what gets handed to imageDeliveryReconciler.bootRecover()');
    await store.flush();
  } finally {
    if (store) await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a kill after upload completion but before projection loses no media row', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-crash-'));
  let child = null;
  let recovered = null;
  try {
    const fixture = path.join(__dirname, '..', 'tests', 'fixtures', 'media-store-crash-child.js');
    const readyPath = path.join(dataDir, 'upload-complete.json');
    const childEnv = { ...process.env };
    delete childEnv.NODE_TEST_CONTEXT;
    child = spawn(process.execPath, [fixture, dataDir, readyPath], {
      stdio: ['ignore', 'ignore', 'inherit'],
      env: childEnv,
    });
    const childError = new Promise((_, reject) => child.once('error', reject));
    const message = await Promise.race([
      waitFor(() => {
        if (fs.existsSync(readyPath)) {
          try {
            return JSON.parse(fs.readFileSync(readyPath, 'utf8'));
          } catch (error) {
            // The child can create the marker before its JSON write completes.
            if (!(error instanceof SyntaxError)) throw error;
          }
        }
        if (child.exitCode !== null) {
          throw new Error(`crash fixture exited before upload completion: ${child.exitCode}`);
        }
        return false;
      }, { timeoutMs: 10_000, intervalMs: 20, label: 'complete upload marker' }),
      childError,
    ]);
    assert.equal(message.ready, true, message.error);
    assert.equal(fs.existsSync(message.result.path), true);

    const exited = new Promise(resolve => child.once('exit', resolve));
    child.kill('SIGKILL');
    await exited;
    child = null;

    const projected = [];
    recovered = await createMediaStore({
      dataDir,
      projectEntry: async entry => { projected.push(entry); return { imageId: 91 }; },
    });
    assert.equal(recovered.getStatus().journal.backlog, 1);
    await recovered.flush();
    assert.equal(projected.length, 1);
    assert.equal(projected[0].requestId, 'crash-request-1');
    assert.equal(recovered.getStatus().journal.backlog, 0);

    const retried = await recovered.saveImage({
      buffer: fs.readFileSync(message.result.path),
      filename: 'crash.png',
      mimeType: 'image/png',
      requestId: 'crash-request-1',
      awaitRow: true,
    });
    assert.equal(retried.id, 91);
  } finally {
    if (child) child.kill('SIGKILL');
    if (recovered) await recovered.close().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
