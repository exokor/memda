'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  extractManagedDraftAttachmentIds,
  repairSessionImageRefManifests,
} = require('../lib/session-image-ref-repair');

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
  'base64'
);

function loadFreshDb() {
  delete require.cache[require.resolve('../db')];
  return require('../db');
}

function routedRepairHandle(dbModule) {
  // transcript_files (firehose) is where the repair discovers a session's source
  // files since v23; terminal_draft_images lives in core.
  const firehose = dbModule.dbFor('transcript_files');
  const core = dbModule.dbFor('terminal_draft_images');
  return {
    prepare(sql) {
      return /\btranscript_files\b/i.test(String(sql))
        ? firehose.prepare(sql)
        : core.prepare(sql);
    },
  };
}

test('managed draft extraction is provider-neutral and requires an exact managed path', () => {
  const codexId = '11111111-1111-4111-8111-111111111111';
  const claudeId = '22222222-2222-4222-8222-222222222222';
  const source = [
    JSON.stringify({ type: 'response_item', payload: { content: [{ type: 'input_text', text: `<image path="/tmp/terminal-drafts/${codexId}.png">` }] } }),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'image', source: { path: `/data/terminal-drafts/${claudeId}.png` } }] } }),
    JSON.stringify({ local_images: [`/tmp/terminal-drafts/${codexId}.png`], unrelated: '/tmp/images/not-a-draft.png' }),
  ].join('\n');

  assert.deepEqual(extractManagedDraftAttachmentIds(source), [codexId, claudeId]);
  assert.deepEqual(extractManagedDraftAttachmentIds(`image id ${codexId} without a managed path`), []);
});

test('historical repair leaves multiple exact source candidates untouched', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-session-image-ref-ambiguous-'));
  try {
    const sessionId = 'ambiguous-session';
    const sessionDir = path.join(dir, sessionId);
    fs.mkdirSync(sessionDir, { recursive: true });
    const submittedAt = Date.UTC(2026, 6, 15, 15, 50, 39, 694);
    const promptText = 'same prompt [Image #1]';
    const promptHash = crypto.createHash('sha256').update(promptText).digest('hex').slice(0, 16);
    fs.writeFileSync(path.join(sessionDir, `20260715T155039694Z-${promptHash}.json`), JSON.stringify({
      session_id: sessionId,
      submitted_at: '20260715T155039694Z',
      prompt_hash: promptHash,
      prompt_text_hash: promptHash,
      links: [{ target: '../../images/stale.png' }],
    }));

    const rows = [];
    for (const [index, attachmentId] of [
      '33333333-3333-4333-8333-333333333333',
      '44444444-4444-4444-8444-444444444444',
    ].entries()) {
      const sourcePath = path.join(dir, `source-${index}.jsonl`);
      const source = `<image path="/tmp/terminal-drafts/${attachmentId}.png">`;
      fs.writeFileSync(sourcePath, source);
      rows.push({
        message_index: index,
        text: promptText,
        timestamp: new Date(submittedAt + index).toISOString(),
        source_path: sourcePath,
        byte_start: 0,
        byte_end: Buffer.byteLength(source),
      });
    }

    const fakeDb = { prepare: () => ({ all: () => [], get: () => undefined }) };
    let recorded = false;
    const result = await repairSessionImageRefManifests({
      db: fakeDb,
      loadUserPromptRows: () => rows,
      sessionImagesDir: dir,
      recordSessionImageRefs: async () => { recorded = true; },
    });

    assert.equal(result.ambiguous, 1);
    assert.equal(result.repaired, 0);
    assert.equal(recorded, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('historical repair replaces a corrupt legacy manifest only from an exact indexed source event', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-session-image-ref-repair-'));
  const previousHome = process.env.HOME;
  const previousDataDir = process.env.CTM_DATA_DIR;
  const previousInstanceId = process.env.CTM_INSTANCE_ID;
  process.env.HOME = dir;
  process.env.CTM_DATA_DIR = dir;
  process.env.CTM_INSTANCE_ID = 'repair-owner';
  let db = null;
  let readDb = null;

  try {
    db = loadFreshDb();
    db.initDb(path.join(dir, 'task-manager.db'));
    db.addStartupTask('repair-session', 'Repair session', 'bash', [], dir);
    const stale = await db.saveImage(0, Buffer.from('old screenshot'), 'old.png', 'image/png');
    const draft = await db.createTerminalDraftImage({
      sessionId: 'repair-session', provider: 'codex', buffer: PNG_1X1, mimeType: 'image/png', filename: 'correct.png',
    });
    await db.setTerminalDraftImageState('repair-session', draft.attachmentId, 'frozen', {
      expectedRevision: draft.revision, submittedInputId: 'submit-repair-1',
    });

    const submittedAt = Date.UTC(2026, 6, 15, 15, 50, 39, 694);
    const manifestPromptText = 'debug this session live: [Image #1], the history image is wrong';
    const rowPromptText = 'debug this session live: [Image #1] , the history image is wrong';
    const sourcePath = path.join(dir, 'rollout.jsonl');
    const event = JSON.stringify({
      timestamp: new Date(submittedAt + 79).toISOString(),
      type: 'response_item',
      payload: {
        type: 'message', role: 'user',
        content: [{ type: 'input_text', text: `<image path="${path.join(db.TERMINAL_DRAFTS_DIR, `${draft.attachmentId}.png`)}">${manifestPromptText}` }],
      },
    }) + '\n';
    fs.writeFileSync(sourcePath, event);
    // v23: the repair reads candidates from the session's transcript files.
    db.dbFor('transcript_files').prepare(`INSERT INTO transcript_files
      (jsonl_path, agent_session_id, ctm_session_id, provider, size, mtime_ms, offset, status)
      VALUES (?, 'repair-agent', 'repair-session', 'codex', ?, ?, ?, 'ok')`)
      .run(sourcePath, Buffer.byteLength(event), Date.now(), Buffer.byteLength(event));

    const corrupt = await db.recordSessionImageRefs({
      sessionId: 'repair-session', submittedAt, promptText: manifestPromptText,
      images: [{ id: stale.id, label: '[Image #1]' }],
    });
    const corruptPath = path.join(db.SESSION_IMAGES_DIR, 'repair-session', corrupt.manifest);
    assert.equal(JSON.parse(fs.readFileSync(corruptPath, 'utf8')).links[0].image_id, stale.id);

    await db.recordSessionImageRefs({
      sessionId: 'repair-session',
      submittedAt: submittedAt + 60_000,
      promptText: 'later unresolved [Image #1]',
      images: [{ id: stale.id, label: '[Image #1]' }],
    });

    readDb = routedRepairHandle(db);
    const firstPage = await repairSessionImageRefManifests({
      db: readDb,
      sessionImagesDir: db.SESSION_IMAGES_DIR,
      recordSessionImageRefs: data => db.recordSessionImageRefsOnHandle(db.dbFor('images'), data),
      maxManifests: 1,
    });

    assert.equal(firstPage.repaired, 1);
    assert.equal(firstPage.failed, 0);
    assert.equal(firstPage.hasMore, true);
    assert.deepEqual(firstPage.repairedSessions, ['repair-session']);
    const secondPage = await repairSessionImageRefManifests({
      db: readDb,
      sessionImagesDir: db.SESSION_IMAGES_DIR,
      recordSessionImageRefs: data => db.recordSessionImageRefsOnHandle(db.dbFor('images'), data),
      maxManifests: 1,
      afterManifest: firstPage.nextCursor,
    });
    assert.equal(secondPage.scanned, 1);
    assert.equal(secondPage.hasMore, false);
    const repaired = JSON.parse(fs.readFileSync(corruptPath, 'utf8'));
    assert.equal(repaired.schema_version, 2);
    assert.equal(repaired.submission_id, 'submit-repair-1');
    assert.equal(repaired.links[0].attachment_id, draft.attachmentId);
    assert.notEqual(repaired.links[0].image_id, stale.id);
  } finally {
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    if (previousInstanceId === undefined) delete process.env.CTM_INSTANCE_ID;
    else process.env.CTM_INSTANCE_ID = previousInstanceId;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('repair rewrites secure draft-target manifests directly and is idempotent', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-session-image-ref-direct-repair-'));
  const previousHome = process.env.HOME;
  const previousDataDir = process.env.CTM_DATA_DIR;
  const previousInstanceId = process.env.CTM_INSTANCE_ID;
  process.env.HOME = dir;
  process.env.CTM_DATA_DIR = dir;
  process.env.CTM_INSTANCE_ID = 'repair-owner';
  let db = null;
  let readDb = null;

  try {
    db = loadFreshDb();
    db.initDb(path.join(dir, 'task-manager.db'));
    db.addStartupTask('direct-repair', 'Direct repair', 'bash', [], dir);
    const draft = await db.createTerminalDraftImage({
      sessionId: 'direct-repair', provider: 'codex', buffer: PNG_1X1,
      mimeType: 'image/png', filename: 'correct.png',
    });
    const updated = await db.applyTerminalDraftImage({
      sessionId: 'direct-repair',
      attachmentId: draft.attachmentId,
      expectedRevision: draft.revision,
      buffer: Buffer.concat([PNG_1X1, Buffer.from('revision-two')]),
      mimeType: 'image/png',
      filename: 'updated.png',
    });
    await db.setTerminalDraftImageState('direct-repair', draft.attachmentId, 'frozen', {
      expectedRevision: updated.revision,
      submittedInputId: 'submit-direct-1',
    });
    const row = db.dbFor('terminal_draft_images').prepare(`
      SELECT d.working_path, i.file_path, i.filename
        FROM terminal_draft_images d
        JOIN terminal_draft_image_revisions r
          ON r.attachment_id = d.attachment_id AND r.revision = 1
        JOIN images i ON i.id = r.image_id
       WHERE d.attachment_id = ?
    `).get(draft.attachmentId);
    const sessionDir = path.join(db.SESSION_IMAGES_DIR, 'direct-repair');
    fs.mkdirSync(sessionDir, { recursive: true });
    const manifestName = '20260727T130000000Z-direct-repair.json';
    const linkName = '20260727T130000000Z-direct-repair-image-01.png';
    const draftTarget = path.relative(sessionDir, row.working_path);
    fs.symlinkSync(draftTarget, path.join(sessionDir, linkName));
    fs.writeFileSync(path.join(sessionDir, manifestName), JSON.stringify({
      schema_version: 2,
      session_id: 'direct-repair',
      submission_id: 'submit-direct-1',
      submitted_at: '20260727T130000000Z',
      prompt_hash: 'direct-repair',
      prompt_text_hash: 'direct-repair',
      links: [{
        label: '[Image #1]',
        attachment_id: draft.attachmentId,
        attachment_revision: 1,
        filename: path.basename(row.working_path),
        target: draftTarget,
        link: linkName,
      }],
      skipped: [],
    }));

    readDb = routedRepairHandle(db);
    const first = await repairSessionImageRefManifests({
      db: readDb,
      sessionImagesDir: db.SESSION_IMAGES_DIR,
      recordSessionImageRefs: data => db.recordSessionImageRefsOnHandle(db.dbFor('images'), data),
    });
    assert.equal(first.repaired, 1);
    assert.deepEqual(first.repairedSessions, ['direct-repair']);
    const repaired = JSON.parse(fs.readFileSync(path.join(sessionDir, manifestName), 'utf8'));
    assert.equal(path.resolve(sessionDir, repaired.links[0].target), row.file_path);
    assert.equal(repaired.links[0].filename, row.filename);
    assert.equal(path.resolve(sessionDir, fs.readlinkSync(path.join(sessionDir, linkName))), row.file_path);

    const second = await repairSessionImageRefManifests({
      db: readDb,
      sessionImagesDir: db.SESSION_IMAGES_DIR,
      recordSessionImageRefs: data => db.recordSessionImageRefsOnHandle(db.dbFor('images'), data),
    });
    assert.equal(second.repaired, 0);
    assert.equal(second.alreadySecure, 1);
  } finally {
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    if (previousInstanceId === undefined) delete process.env.CTM_INSTANCE_ID;
    else process.env.CTM_INSTANCE_ID = previousInstanceId;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
