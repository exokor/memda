'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  buildSessionImageRefs,
  attachSessionImageRefs,
  imageRefsByPromptKey,
} = require('../lib/session-image-refs');
const tempDb = require('../tests/helpers/temp-db');

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
  'base64'
);

function loadFreshDb() {
  delete require.cache[require.resolve('../db')];
  return require('../db');
}

test('session image references use relative symlinks and portable manifests', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-session-image-refs-'));
  const previousHome = process.env.HOME;
  const previousDataDir = process.env.CTM_DATA_DIR;
  process.env.HOME = dir;
  process.env.CTM_DATA_DIR = dir;
  let db = null;

  try {
    db = loadFreshDb();
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });

    const image = await db.saveImage(0, Buffer.from('fake image bytes'), 'screen shot.png', 'image/png');
    const submittedAt = Date.UTC(2026, 4, 19, 12, 34, 56, 789);
    const result = await db.recordSessionImageRefs({
      sessionId: 'session-abc-123',
      submittedAt,
      promptText: '$example-mode inspect this image',
      images: [{ id: image.id, label: '[Image #1]', confirmation: 'unconfirmed' }],
    });

    assert.equal(result.links.length, 1);
    assert.equal(result.skipped.length, 0);
    const linkPath = path.join(db.SESSION_IMAGES_DIR, 'session-abc-123', result.links[0].link);
    assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true);
    const linkTarget = fs.readlinkSync(linkPath);
    assert.equal(path.isAbsolute(linkTarget), false);
    assert.equal(path.resolve(path.dirname(linkPath), linkTarget), image.path);
    assert.match(result.links[0].link, /^20260519T123456789Z-[a-f0-9]{16}-image-01\.png$/);

    const manifestPath = path.join(db.SESSION_IMAGES_DIR, 'session-abc-123', result.manifest);
    const manifestRaw = fs.readFileSync(manifestPath, 'utf8');
    const manifest = JSON.parse(manifestRaw);
    assert.equal(manifest.links[0].target, linkTarget);
    assert.equal(manifest.links[0].confirmation, 'unconfirmed');
    assert.equal(path.isAbsolute(manifest.links[0].target), false);
    assert.equal(manifestRaw.includes(dir), false);

    const repeat = await db.recordSessionImageRefs({
      sessionId: 'session-abc-123',
      submittedAt,
      promptText: '$example-mode inspect this image',
      images: [{ id: image.id, label: '[Image #1]' }],
    });
    assert.equal(repeat.links[0].link, result.links[0].link);
    assert.equal(fs.readlinkSync(linkPath), linkTarget);

    // Reader roundtrip: the manifest we just wrote normalizes into a
    // timestamp-keyed list, and a user prompt submitted at that same instant
    // gets the served URL re-attached as image_refs (what the renderer reads).
    // The served URL points at the actual on-disk (content-hashed) file — the
    // manifest's target basename — not the original upload name in `filename`.
    const servedName = path.basename(result.links[0].target);
    const expectedUrl = '/api/images/file/' + encodeURIComponent(servedName);
    assert.equal(servedName, path.basename(image.path));
    const manifests = db.readSessionImageRefs('session-abc-123');
    assert.equal(manifests.length, 1);
    assert.equal(manifests[0].links[0].url, expectedUrl);
    const enriched = attachSessionImageRefs(
      [{ role: 'user', text: '[Image #1] inspect this image', timestamp: new Date(submittedAt).toISOString() }],
      manifests
    );
    assert.equal(enriched[0].image_refs.length, 1);
    assert.equal(enriched[0].image_refs[0].url, expectedUrl);
    assert.equal(enriched[0].image_refs[0].label, '[Image #1]');
    assert.deepEqual(db.readSessionImageRefs('no-such-session'), []);

    const outside = path.join(os.tmpdir(), `ctm-outside-${process.pid}.png`);
    fs.writeFileSync(outside, 'outside');
    const guarded = await db.recordSessionImageRefs({
      sessionId: 'session-guard',
      submittedAt,
      promptText: 'external image',
      images: [{ path: outside, label: '[Image #1]' }],
    });
    assert.equal(guarded.links.length, 0);
    assert.equal(guarded.skipped[0].reason, 'image_not_found');
    try { fs.unlinkSync(outside); } catch {}
  } finally {
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('secure draft references resolve exact submission revisions without legacy fallback', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-secure-session-image-refs-'));
  const previousHome = process.env.HOME;
  const previousDataDir = process.env.CTM_DATA_DIR;
  const previousInstanceId = process.env.CTM_INSTANCE_ID;
  process.env.HOME = dir;
  process.env.CTM_DATA_DIR = dir;
  process.env.CTM_INSTANCE_ID = 'image-ref-owner';
  let db = null;

  try {
    db = loadFreshDb();
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });
    db.addStartupTask('secure-session', 'Secure session', 'bash', [], dir);

    const stale = await db.saveImage(0, Buffer.from('stale image'), 'stale.png', 'image/png');
    const first = await db.createTerminalDraftImage({
      sessionId: 'secure-session', provider: 'codex', buffer: PNG_1X1, mimeType: 'image/png', filename: 'first.png',
    });
    const second = await db.createTerminalDraftImage({
      sessionId: 'secure-session', provider: 'codex', buffer: PNG_1X1, mimeType: 'image/png', filename: 'second.png',
    });
    await db.setTerminalDraftImageState('secure-session', first.attachmentId, 'frozen', {
      expectedRevision: first.revision, submittedInputId: 'submit-secure-1',
    });
    await db.setTerminalDraftImageState('secure-session', second.attachmentId, 'frozen', {
      expectedRevision: second.revision, submittedInputId: 'submit-secure-1',
    });

    const result = await db.recordSessionImageRefs({
      sessionId: 'secure-session',
      submissionId: 'submit-secure-1',
      submittedAt: Date.UTC(2026, 6, 15, 15, 50, 39, 694),
      promptText: 'compare these [Image #1][Image #2]',
      images: [
        { attachmentId: first.attachmentId, revision: first.revision, id: stale.id, label: '[Image #1]' },
        { attachmentId: second.attachmentId, revision: second.revision, id: stale.id, label: '[Image #2]' },
      ],
    });

    assert.equal(result.links.length, 2, 'distinct attachments survive even when their bytes share one target');
    assert.equal(result.skipped.length, 0);
    assert.deepEqual(result.links.map(link => link.attachment_id), [first.attachmentId, second.attachmentId]);
    assert.ok(result.links.every(link => link.image_id !== stale.id), 'stale legacy ids are ignored for secure refs');
    assert.equal(result.links[0].target, result.links[1].target, 'content-addressed files may legitimately match');
    assert.notEqual(result.links[0].link, result.links[1].link);

    const manifest = JSON.parse(fs.readFileSync(path.join(db.SESSION_IMAGES_DIR, 'secure-session', result.manifest), 'utf8'));
    assert.equal(manifest.schema_version, 2);
    assert.equal(manifest.submission_id, 'submit-secure-1');
    assert.deepEqual(manifest.links.map(link => link.attachment_revision), [1, 1]);

    await assert.rejects(db.recordSessionImageRefs({
      sessionId: 'secure-session', submissionId: 'wrong-submission', promptText: 'wrong',
      images: [{ attachmentId: first.attachmentId, revision: first.revision, id: stale.id }],
    }), error => error && error.code === 'CTM_SESSION_IMAGE_REF_UNRESOLVED');
    await assert.rejects(db.recordSessionImageRefs({
      sessionId: 'secure-session', submissionId: 'submit-secure-1', promptText: 'wrong revision',
      images: [{ attachmentId: first.attachmentId, revision: 999, id: stale.id }],
    }), error => error && error.code === 'CTM_SESSION_IMAGE_REF_UNRESOLVED');
    await assert.rejects(db.recordSessionImageRefs({
      sessionId: 'other-session', submissionId: 'submit-secure-1', promptText: 'wrong session',
      images: [{ attachmentId: first.attachmentId, revision: first.revision, id: stale.id }],
    }), error => error && error.code === 'CTM_SESSION_IMAGE_REF_UNRESOLVED');

    const manifestDir = path.join(db.SESSION_IMAGES_DIR, 'secure-session');
    const manifestCount = fs.readdirSync(manifestDir).filter(name => name.endsWith('.json')).length;
    fs.unlinkSync(path.resolve(manifestDir, result.links[0].target));
    await assert.rejects(db.recordSessionImageRefs({
      sessionId: 'secure-session',
      submissionId: 'submit-secure-1',
      submittedAt: Date.UTC(2026, 6, 15, 15, 51, 39, 694),
      promptText: 'missing immutable file',
      images: [{ attachmentId: first.attachmentId, revision: first.revision, id: stale.id }],
    }), error => error && error.code === 'CTM_SESSION_IMAGE_REF_UNRESOLVED');
    assert.equal(
      fs.readdirSync(manifestDir).filter(name => name.endsWith('.json')).length,
      manifestCount + 1,
      'an all-failed secure resolution still leaves a degraded manifest for repair'
    );
    const degraded = fs.readdirSync(manifestDir)
      .filter(name => name.startsWith('20260715T155139694Z-') && name.endsWith('.json'));
    assert.equal(degraded.length, 1);
    assert.equal(JSON.parse(fs.readFileSync(path.join(manifestDir, degraded[0]), 'utf8')).skipped[0].reason, 'file_missing');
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

// Carry-over fix from an earlier design review: handleSessionImageRefs
// (api-prompts.js) builds a `mediaDrafts` Map from the LIVE write-behind media store
// (lib/media-store.js's getDraftInternal) for terminal image drafts, since those never live
// in the terminal_draft_image* tables the legacy SQL branch above queries. Before this fix,
// that Map's entries were missing `filename`/`contentHash` (media-store.js's getDraftInternal
// didn't surface them), so db.js's _secureDraftImageForReference always fell back to '' for
// both -- every media-store-backed manifest link recorded the wrong (disk/content-hash)
// filename instead of the original upload name, and a null content_hash. This exercises the
// mediaDrafts bridge directly (bypassing api-prompts.js's HTTP layer, which just orchestrates
// the same call) to prove both fields now flow through.
test('recordSessionImageRefs mediaDrafts bridge (write-behind media store) carries filename + contentHash through', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-store-image-refs-'));
  const previousHome = process.env.HOME;
  const previousDataDir = process.env.CTM_DATA_DIR;
  process.env.HOME = dir;
  process.env.CTM_DATA_DIR = dir;
  let db = null;

  try {
    db = loadFreshDb();
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });

    const draftFile = path.join(dir, 'attach-1-r1.png');
    const durableFile = path.join(db.DEFAULT_IMAGES_DIR, 'deadbeefcafef00d.png');
    fs.writeFileSync(draftFile, PNG_1X1);
    fs.writeFileSync(durableFile, PNG_1X1);

    const mediaDrafts = new Map([
      ['attach-1', {
        revision: 1,
        state: 'frozen',
        submittedInputId: 'submit-media-1',
        filePath: durableFile,
        workingPath: draftFile,
        mimeType: 'image/png',
        filename: 'original-screenshot.png',
        contentHash: 'deadbeefcafef00d',
      }],
    ]);

    const result = await db.recordSessionImageRefs({
      sessionId: 'media-store-session',
      submissionId: 'submit-media-1',
      submittedAt: Date.UTC(2026, 6, 20, 10, 0, 0, 0),
      promptText: 'inspect [Image #1]',
      images: [{ attachmentId: 'attach-1', revision: 1, label: '[Image #1]' }],
    }, { mediaDrafts });

    assert.equal(result.links.length, 1);
    assert.equal(result.skipped.length, 0);
    // Before the fix: 'attach-1-r1.png' (the on-disk basename) and null.
    assert.equal(result.links[0].filename, 'original-screenshot.png');
    assert.equal(result.links[0].content_hash, 'deadbeefcafef00d');
    assert.equal(path.resolve(path.join(db.SESSION_IMAGES_DIR, 'media-store-session'), result.links[0].target), durableFile);

    const manifest = JSON.parse(fs.readFileSync(path.join(db.SESSION_IMAGES_DIR, 'media-store-session', result.manifest), 'utf8'));
    assert.equal(manifest.links[0].filename, 'original-screenshot.png');
    assert.equal(manifest.links[0].content_hash, 'deadbeefcafef00d');

    await assert.rejects(db.recordSessionImageRefs({
      sessionId: 'media-store-session',
      submissionId: 'submit-media-2',
      promptText: 'do not archive the draft file [Image #1]',
      images: [{ attachmentId: 'attach-1', revision: 1, label: '[Image #1]' }],
    }, {
      mediaDrafts: new Map([['attach-1', {
        ...mediaDrafts.get('attach-1'),
        submittedInputId: 'submit-media-2',
        filePath: draftFile,
      }]]),
    }), error => error && error.code === 'CTM_SESSION_IMAGE_REF_UNRESOLVED');
  } finally {
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('secure image refs preserve resolved links when another secure ref is skipped', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-partial-session-image-refs-'));
  const previousHome = process.env.HOME;
  const previousDataDir = process.env.CTM_DATA_DIR;
  const previousInstanceId = process.env.CTM_INSTANCE_ID;
  process.env.HOME = dir;
  process.env.CTM_DATA_DIR = dir;
  process.env.CTM_INSTANCE_ID = 'image-ref-owner';
  let db = null;

  try {
    db = loadFreshDb();
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });
    db.addStartupTask('partial-session', 'Partial session', 'bash', [], dir);
    const good = await db.createTerminalDraftImage({
      sessionId: 'partial-session', provider: 'codex', buffer: PNG_1X1,
      mimeType: 'image/png', filename: 'good.png',
    });
    const missing = await db.createTerminalDraftImage({
      sessionId: 'partial-session', provider: 'codex', buffer: PNG_1X1,
      mimeType: 'image/png', filename: 'missing.png',
    });
    for (const item of [good, missing]) {
      await db.setTerminalDraftImageState('partial-session', item.attachmentId, 'frozen', {
        expectedRevision: item.revision,
        submittedInputId: 'submit-partial-1',
      });
    }

    const result = await db.recordSessionImageRefs({
      sessionId: 'partial-session',
      submissionId: 'submit-partial-1',
      submittedAt: Date.UTC(2026, 6, 27, 12, 0, 0),
      promptText: 'one works and one is stale [Image #1] [Image #2]',
      images: [
        { attachmentId: good.attachmentId, revision: good.revision, label: '[Image #1]' },
        { attachmentId: missing.attachmentId, revision: 999, label: '[Image #2]' },
      ],
    });

    assert.equal(result.partial, true);
    assert.equal(result.links.length, 1);
    assert.equal(result.links[0].attachment_id, good.attachmentId);
    assert.equal(result.skipped.length, 1);
    assert.equal(result.skipped[0].attachment_id, missing.attachmentId);
    const manifest = JSON.parse(fs.readFileSync(
      path.join(db.SESSION_IMAGES_DIR, 'partial-session', result.manifest),
      'utf8',
    ));
    assert.equal(manifest.links.length, 1);
    assert.equal(manifest.skipped.length, 1);

    const legacy = await db.saveImage(0, PNG_1X1, 'legacy.png', 'image/png');
    const mixed = await db.recordSessionImageRefs({
      sessionId: 'partial-session',
      submissionId: 'submit-partial-1',
      submittedAt: Date.UTC(2026, 6, 27, 12, 1, 0),
      promptText: 'legacy survives a failed secure ref [Image #1] [Image #2]',
      images: [
        { id: legacy.id, label: '[Image #1]' },
        { attachmentId: missing.attachmentId, revision: 999, label: '[Image #2]' },
      ],
    });
    assert.equal(mixed.partial, true);
    assert.equal(mixed.links[0].image_id, legacy.id);
    assert.equal(mixed.skipped[0].attachment_id, missing.attachmentId);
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

const ISO = (ms) => new Date(ms).toISOString();

test('buildSessionImageRefs normalizes manifests into a timestamp-keyed list', () => {
  const refs = buildSessionImageRefs([
    { created_at: '2026-06-02T22:17:35.974Z', links: [
      { label: '[Image #1]', filename: 'b.png', mime_type: 'image/png' },
      { label: '[Image #2]', filename: '' }, // no filename -> dropped
    ] },
    { submitted_at: '20260529T213037914Z', links: [
      { label: '[Image #1]', filename: 'a.png' },
    ] },
    { created_at: '2026-06-02T00:00:00.000Z', links: [{ label: 'x', filename: '' }] }, // no servable link -> dropped
    { links: [{ label: 'y', filename: 'no-time.png' }] }, // no timestamp -> dropped
    null,
  ]);

  // Sorted oldest-first; only the two manifests with a time AND a servable link.
  assert.equal(refs.length, 2);
  assert.equal(refs[0].links[0].url, '/api/images/file/a.png'); // 2026-05-29
  assert.equal(refs[1].links[0].url, '/api/images/file/b.png'); // 2026-06-02
  assert.equal(refs[1].links.length, 1); // empty-filename link dropped
  assert.ok(refs[0].submittedAtMs < refs[1].submittedAtMs);
});

test('attachSessionImageRefs matches a manifest to the prompt submitted at the same time', () => {
  const t = Date.UTC(2026, 5, 2, 22, 17, 35, 0);
  const refs = buildSessionImageRefs([
    { created_at: ISO(t), links: [{ label: '[Image #1]', filename: 'nine.png', mime_type: 'image/png' }] },
  ]);
  const messages = [
    { role: 'user', text: 'earlier prompt', timestamp: ISO(t - 3600_000) },
    { role: 'assistant', text: 'ok' },
    // The label in the text (session-accumulated [Image #9]) differs from the
    // manifest label ([Image #1]) — the join is purely by submit time.
    { role: 'user', text: 'why I am still getting this? [Image #9] let us study it', timestamp: ISO(t + 800) },
  ];
  const out = attachSessionImageRefs(messages, refs);

  assert.equal(out[0].image_refs, undefined);
  assert.equal(out[2].image_refs.length, 1);
  assert.equal(out[2].image_refs[0].url, '/api/images/file/nine.png');
  // Caption prefers the prompt's own token over the per-submission label.
  assert.equal(out[2].image_refs[0].label, '[Image #9]');
  assert.equal(out[2].image_refs[0].kind, 'image');
  // Original objects are not mutated (cache safety).
  assert.equal(messages[2].image_refs, undefined);
});

test('attachSessionImageRefs supports cached messages whose prompt text is stored as content', () => {
  const t = Date.UTC(2026, 5, 3, 21, 0, 3, 854);
  const refs = buildSessionImageRefs([
    { submitted_at: '20260603T210003854Z', links: [{ label: '[Image #1]', filename: 'cached.png' }] },
  ]);
  const messages = [
    {
      role: 'user',
      content: 'this should be collapsed by default: [Image #3]',
      timestamp: ISO(t + 1180),
    },
  ];

  const out = attachSessionImageRefs(messages, refs);
  assert.equal(out[0].image_refs.length, 1);
  assert.equal(out[0].image_refs[0].url, '/api/images/file/cached.png');
  assert.equal(out[0].image_refs[0].label, '[Image #3]');
  assert.equal(messages[0].image_refs, undefined);
});

test('attachSessionImageRefs supports structured content text blocks', () => {
  const t = Date.UTC(2026, 5, 3, 21, 0, 3, 854);
  const refs = buildSessionImageRefs([
    { submitted_at: '20260603T210003854Z', links: [{ label: '[Image #1]', filename: 'block.png' }] },
  ]);
  const messages = [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'review this screenshot [Image #9]' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'ignored' } },
      ],
      timestamp: ISO(t + 900),
    },
  ];

  const out = attachSessionImageRefs(messages, refs);
  assert.equal(out[0].image_refs.length, 1);
  assert.equal(out[0].image_refs[0].url, '/api/images/file/block.png');
  assert.equal(out[0].image_refs[0].label, '[Image #9]');
});

test('attachSessionImageRefs assigns each manifest to its own nearest prompt', () => {
  const t1 = Date.UTC(2026, 5, 1, 10, 0, 0, 0);
  const t2 = Date.UTC(2026, 5, 2, 15, 30, 0, 0);
  const refs = buildSessionImageRefs([
    { created_at: ISO(t1), links: [{ label: '[Image #1]', filename: 'first.png' }] },
    { created_at: ISO(t2), links: [{ label: '[Image #1]', filename: 'eighth.png' }] },
  ]);
  const messages = [
    { role: 'user', text: '[Image #1] here is the first one', timestamp: ISO(t1 + 200) },
    { role: 'assistant', text: 'ok' },
    // Later prompt: real [Image #8] plus a trailing synthetic [Image #1] from
    // the parsed base64 block. Time-join keeps it pointed at eighth.png; the
    // synthetic token cannot drag in first.png.
    { role: 'user', text: '[Image #8] why am I still seeing this?\n[Image #1]', timestamp: ISO(t2 + 500) },
  ];
  const out = attachSessionImageRefs(messages, refs);

  assert.equal(out[0].image_refs[0].url, '/api/images/file/first.png');
  assert.equal(out[2].image_refs.length, 1);
  assert.equal(out[2].image_refs[0].url, '/api/images/file/eighth.png');
  assert.equal(out[2].image_refs.some((r) => r.url === '/api/images/file/first.png'), false);
});

test('attachSessionImageRefs drops manifests with no prompt inside the time window', () => {
  const t = Date.UTC(2026, 5, 2, 12, 0, 0, 0);
  const refs = buildSessionImageRefs([
    { created_at: ISO(t), links: [{ label: '[Image #1]', filename: 'orphan.png' }] },
  ]);
  // Only candidate prompt is hours away -> no match (avoids mis-attachment).
  const messages = [{ role: 'user', text: '[Image #4] far away', timestamp: ISO(t + 6 * 3600_000) }];
  assert.equal(attachSessionImageRefs(messages, refs), messages);
});

test('attachSessionImageRefs is a no-op without tokens or manifests', () => {
  const t = Date.UTC(2026, 5, 2, 12, 0, 0, 0);
  const populated = buildSessionImageRefs([
    { created_at: ISO(t), links: [{ label: '[Image #1]', filename: 'one.png' }] },
  ]);
  const noToken = [{ role: 'user', text: 'plain prompt, no images', timestamp: ISO(t) }];
  assert.equal(attachSessionImageRefs(noToken, populated), noToken);

  const withToken = [{ role: 'user', text: '[Image #1] hi', timestamp: ISO(t) }];
  assert.equal(attachSessionImageRefs(withToken, []), withToken);
});

// The v4 conversation
// contract's prompts carry `{stableKey, text, createdAtMs}` and no `timestamp`. Before this
// wrapper, the shared matcher (which reads only timestamp/created_at/ts) matched NOTHING for such
// rows — the matcher matched none of them — so v4 pages lost their thumbnails.
test('imageRefsByPromptKey keys the matcher result by stableKey using the createdAtMs instant', () => {
  const t = Date.UTC(2026, 5, 2, 22, 17, 35, 0);
  const refs = buildSessionImageRefs([
    { created_at: ISO(t), links: [{ label: '[Image #1]', filename: 'pic.png', mime_type: 'image/png' }] },
  ]);
  // Prompt 2.2 s BEFORE the manifest's submit time — inside the 5 min tolerance.
  const byKey = imageRefsByPromptKey([{ stableKey: 'k-pic', text: 'why? [Image #9] look', createdAtMs: t - 2200 }], refs);

  assert.ok(byKey instanceof Map);
  assert.equal(byKey.size, 1);
  const got = byKey.get('k-pic');
  assert.equal(got.length, 1);
  assert.deepEqual(got[0], {
    kind: 'image',
    label: '[Image #9]', // the prompt's own token wins over the per-submission manifest label
    filename: 'pic.png',
    url: '/api/images/file/pic.png',
    mediaType: 'image/png',
  });
});

test('imageRefsByPromptKey is an empty Map beyond tolerance, for non-finite times and for empty input', () => {
  const t = Date.UTC(2026, 5, 2, 22, 17, 35, 0);
  const refs = buildSessionImageRefs([
    { created_at: ISO(t), links: [{ label: '[Image #1]', filename: 'far.png' }] },
  ]);

  // 6 min away > 5 min tolerance: the matcher consumes nothing.
  assert.equal(imageRefsByPromptKey([{ stableKey: 'k-far', text: '[Image #1] hi', createdAtMs: t - 6 * 60 * 1000 }], refs).size, 0);
  // Non-finite createdAtMs rows are skipped, never turned into an Invalid Date.
  assert.equal(imageRefsByPromptKey([{ stableKey: 'k-nan', text: '[Image #1] hi', createdAtMs: NaN }], refs).size, 0);
  assert.equal(imageRefsByPromptKey([{ stableKey: 'k-inf', text: '[Image #1] hi', createdAtMs: Infinity }], refs).size, 0);
  assert.equal(imageRefsByPromptKey([{ stableKey: 'k-undef', text: '[Image #1] hi' }], refs).size, 0);
  // Empty inputs never throw and never invent a match.
  assert.equal(imageRefsByPromptKey([], refs).size, 0);
  assert.equal(imageRefsByPromptKey(null, refs).size, 0);
  assert.equal(imageRefsByPromptKey([{ stableKey: 'k', text: '[Image #1] hi', createdAtMs: t }], []).size, 0);
});

// The manifest reader stamps a SESSION-SCOPED url — the form the hub forwards to the owning box — and
// exposes the exact served-name set its GET authorises against. Before this change every ref carried
// the host-relative `/api/images/file/<name>`, which a hub rendering a box session cannot serve: a
// hub-rendered box session showed every image file as unavailable while the owning box served them
// all. That was the root cause of every "Image unavailable / Restoring image…" thumbnail on the hub.
test('readSessionImageRefsFromDir stamps the session-scoped url; buildSessionImageRefs keeps the legacy one', async () => {
  const {
    readSessionImageRefsFromDir,
    sessionImageServedNames,
  } = require('../lib/session-image-ref-reader');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-session-image-serve-'));
  const sha = 'a'.repeat(64);
  const refDir = path.join(dir, 'sess-1');
  fs.mkdirSync(refDir, { recursive: true });
  fs.writeFileSync(path.join(refDir, '20260519T123456789Z-2b12a36bbd801145.json'), JSON.stringify({
    schema_version: 2,
    session_id: 'sess-1',
    submitted_at: '20260519T123456789Z',
    links: [{
      label: '[Image #1]',
      filename: 'screen shot.png',
      target: `../../images/${sha}.webp`,
      mime_type: 'image/webp',
    }],
  }));

  const refs = await readSessionImageRefsFromDir(dir, 'sess-1');
  assert.equal(refs.length, 1);
  // Served by the manifest target's basename (not the original upload name)…
  assert.equal(refs[0].links[0].filename, `${sha}.webp`);
  // …and addressed by the SESSION the reader read the manifests for.
  assert.equal(refs[0].links[0].url, `/api/sessions/sess-1/images/${sha}.webp`);

  // Second half: with no opts the legacy host-relative url is byte-identical to before.
  const legacy = buildSessionImageRefs([
    { submitted_at: '20260519T123456789Z', links: [{ label: '[Image #1]', filename: 'pic.png' }] },
  ]);
  assert.equal(legacy[0].links[0].url, '/api/images/file/pic.png');
  assert.equal(
    buildSessionImageRefs([{ submitted_at: '20260519T123456789Z', links: [{ filename: 'pic.png' }] }], {})[0].links[0].url,
    '/api/images/file/pic.png',
  );

  // The authorization set is exactly the served names, and a missing dir fails CLOSED
  // (an empty Set), so the GET can never fall through to serving the whole images/ store.
  const names = await sessionImageServedNames(dir, 'sess-1');
  assert.deepEqual([...names], [`${sha}.webp`]);
  assert.equal((await sessionImageServedNames(dir, 'no-such-session')).size, 0);
  assert.equal((await sessionImageServedNames(path.join(dir, 'missing'), 'sess-1')).size, 0);

  fs.rmSync(dir, { recursive: true, force: true });
});

// The "URL shape" contract:
// the host that answers a conversation read IS the session's owner — it just read
// the manifests under its own session-images/ — so it names itself on every session-scoped image URL
// as `?machine=<its own instance id>`. That is what repairs a session that has left the hub's live
// catalog: the hub resolves the owner from the URL instead of from the session list (see
// lib/remote-session-forward.js's OWNER_HINT_ROUTES / resolveSessionOwner, pinned pure in
// tests/session-owner-hint.test.js and end to end in
// tests-integration/remote-session-forward.test/init/01.js).
test('_servedImageUrl / buildSessionImageRefs stamp the emitting host as ?machine=<owner>, and the legacy forms are byte-identical', () => {
  const { _servedImageUrl } = require('../lib/session-image-refs');
  const sha = 'd'.repeat(64);
  const OWNER = 'box-a';

  // The exact string with an owner; without one it is today's string, character for character.
  assert.equal(_servedImageUrl(`${sha}.webp`, 'sess-1', OWNER), `/api/sessions/sess-1/images/${sha}.webp?machine=box-a`);
  assert.equal(_servedImageUrl(`${sha}.webp`, 'sess-1'), `/api/sessions/sess-1/images/${sha}.webp`);
  assert.equal(_servedImageUrl(`${sha}.webp`, 'sess-1', ''), `/api/sessions/sess-1/images/${sha}.webp`);
  // An owner without a session id is NOT a session-scoped url: the legacy host-relative form has no
  // route to hint ("the legacy /api/images/file/<name> form is unchanged").
  assert.equal(_servedImageUrl('pic.png', '', OWNER), '/api/images/file/pic.png');
  assert.equal(_servedImageUrl('', 'sess-1', OWNER), '');

  // The manifest normaliser passes it through and keeps `filename` (the served basename the GET
  // authorises against) untouched — the owner only ever appears in `url`.
  const built = buildSessionImageRefs([{
    submitted_at: '20260519T123456789Z',
    links: [{ label: '[Image #1]', filename: 'screen shot.png', target: `../../images/${sha}.webp`, mime_type: 'image/webp' }],
  }], { sessionId: 'sess-1', ownerInstanceId: OWNER });
  assert.equal(built.length, 1);
  assert.equal(built[0].links[0].url, `/api/sessions/sess-1/images/${sha}.webp?machine=box-a`);
  assert.equal(built[0].links[0].filename, `${sha}.webp`);
  assert.equal(built[0].links[0].mediaType, 'image/webp');
  // A hostile-looking id is percent-encoded like every other URL segment.
  assert.equal(
    buildSessionImageRefs(
      [{ submitted_at: '20260519T123456789Z', links: [{ filename: 'pic.png' }] }],
      { sessionId: 'sess-1', ownerInstanceId: 'box a&machine=box-b' },
    )[0].links[0].url,
    '/api/sessions/sess-1/images/pic.png?machine=box%20a%26machine%3Dbox-b',
  );
});

// The read payload a CONVERSATION READ hands the page carries the owner, so the page's
// `image_refs[].url` — the string the client puts into `<img src>` — names it too. The reader is the
// first link of that chain (worker op → page); the owner travels beside it as a plain option, so the
// AUTHORIZATION read (`sessionImageServedNames`, keyed on `link.filename`) is unaffected.
test('the read payload carries the owner into the conversation page refs (filename unchanged)', async () => {
  const { readSessionImageRefsFromDir, sessionImageServedNames } = require('../lib/session-image-ref-reader');
  const { imageRefsByPromptKey } = require('../lib/session-image-refs');
  const { projectSessionMessagesPage } = require('../lib/session-messages-projection');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-session-image-owner-'));
  const sid = 'sess-1';
  const owner = 'box-a';
  const sha = 'e'.repeat(64);
  const promptMs = Date.UTC(2026, 4, 19, 12, 34, 56, 789);
  const refDir = path.join(dir, sid);
  fs.mkdirSync(refDir, { recursive: true });
  fs.writeFileSync(path.join(refDir, '20260519T123456789Z-0f1e2d3c4b5a6978.json'), JSON.stringify({
    schema_version: 2,
    session_id: sid,
    submitted_at: '20260519T123456789Z',
    links: [{ label: '[Image #1]', filename: 'screen shot.png', target: `../../images/${sha}.webp`, mime_type: 'image/webp' }],
  }));

  const refs = await readSessionImageRefsFromDir(dir, sid, { ownerInstanceId: owner });
  assert.equal(refs.length, 1);
  assert.equal(refs[0].links[0].url, `/api/sessions/${sid}/images/${sha}.webp?machine=${owner}`);
  assert.equal(refs[0].links[0].filename, `${sha}.webp`, 'the served name is unchanged');

  // The v4 page's OWN attachment step (lib/conversation-page-v4.js feeds exactly this function).
  const byKey = imageRefsByPromptKey(
    [{ stableKey: `${sid}-u0`, text: 'look at this [Image #1]', createdAtMs: promptMs + 1_200 }],
    refs,
  );
  const v4 = byKey.get(`${sid}-u0`);
  assert.equal(v4.length, 1);
  assert.equal(v4[0].url, `/api/sessions/${sid}/images/${sha}.webp?machine=${owner}`);
  assert.equal(v4[0].filename, `${sha}.webp`);
  assert.equal(v4[0].kind, 'image');

  // …and the v3/v2 page projection the read-pool worker op feeds (`projectSessionMessagesPage`).
  const projected = projectSessionMessagesPage({
    baseMessages: [{ role: 'user', kind: 'user_prompt', text: 'look at this [Image #1]', timestamp: new Date(promptMs + 1_200).toISOString() }],
    imageManifests: refs,
  });
  const prompt = projected.messages.find((message) => message.role === 'user');
  assert.equal(prompt.image_refs.length, 1);
  assert.equal(prompt.image_refs[0].url, `/api/sessions/${sid}/images/${sha}.webp?machine=${owner}`);

  // Without an owner the whole chain is today's machine-blind string (no silent behaviour change for
  // a host that has not minted an identity).
  const ownerless = await readSessionImageRefsFromDir(dir, sid);
  assert.equal(ownerless[0].links[0].url, `/api/sessions/${sid}/images/${sha}.webp`);

  // Authorization is by FILENAME and never reads the owner: the same, owner-free set either way.
  const servedNames = await sessionImageServedNames(dir, sid);
  assert.deepEqual([...servedNames], [`${sha}.webp`]);

  fs.rmSync(dir, { recursive: true, force: true });
});
