'use strict';
// @test-inputs: ../../lib/native/legacy-cell-reader.c legacy-cell-native-harness.c
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { after } = require('node:test');
let built;
let buildRoot;
after(() => { if (buildRoot) fs.rmSync(buildRoot, { recursive: true, force: true }); });
function buildNative() {
  if (built) return built;
  const root = buildRoot || fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-legacy-cell-'));
  buildRoot = root; // Cleanup also owns source-check and compiler failure paths.
  const source = path.resolve(__dirname, '../../lib/native/legacy-cell-reader.c');
  if (!fs.existsSync(source)) throw new Error('Missing approved native legacy-cell source');
  const headerDir = path.join(path.dirname(require.resolve('better-sqlite3/package.json')), 'deps/sqlite3');
  const library = path.join(root, process.platform === 'darwin' ? 'ctmlegacycell.dylib' : 'ctmlegacycell.so');
  const harness = path.join(root, 'mechanism');
  const flags = ['-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', '-fvisibility=hidden', '-I', headerDir];
  const libraryArgs = [...flags, '-fPIC', process.platform === 'darwin' ? '-dynamiclib' : '-shared', source, '-o', library];
  const harnessArgs = [...flags, path.join(__dirname, 'legacy-cell-native-harness.c'), '-o', harness];
  execFileSync('cc', libraryArgs, { encoding: 'utf8' });
  execFileSync('cc', harnessArgs, { encoding: 'utf8' });
  const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  console.log(JSON.stringify({ nativeBuild: { platform: process.platform, arch: process.arch, compiler: execFileSync('cc', ['--version'], { encoding: 'utf8' }), libraryArgs, harnessArgs, source, headerDir, hashes: { source: hash(source), header: hash(path.join(headerDir, 'sqlite3ext.h')), library: hash(library), harness: hash(harness) } } }));
  built = { root, library, harness };
  return built;
}
const columns = {
  media_upload_requests: ['request_id', 'content_hash', 'result_json', 'created_at'],
  terminal_draft_images: ['attachment_id', 'session_id', 'owner_host_instance_id', 'provider', 'mode', 'working_path', 'current_filename', 'current_hash', 'mime_type', 'state', 'client_request_id', 'delivery_attempt_id', 'state_reason', 'delivery_confirmed_at', 'submitted_input_id', 'created_at', 'updated_at', 'frozen_at'],
  terminal_draft_image_revisions: ['attachment_id', 'filename', 'content_hash', 'mime_type', 'created_at'],
  images: ['filename', 'mime_type', 'file_path', 'annotations', 'created_at'],
};
function schema(db) {
  // Four exact CORE tables and draft indexes from db.js; only the unrelated
  // prompts parent is a minimal FK scaffold. Never initialize an application DB.
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE prompts (id INTEGER PRIMARY KEY, content TEXT);
    CREATE TABLE images (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      prompt_id INTEGER REFERENCES prompts(id) ON DELETE CASCADE,
      filename TEXT NOT NULL,
      mime_type TEXT DEFAULT 'image/png',
      file_path TEXT NOT NULL,
      annotations TEXT DEFAULT '[]',
      width INTEGER,
      height INTEGER,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE terminal_draft_images (
      attachment_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      owner_host_instance_id TEXT NOT NULL,
      provider TEXT NOT NULL DEFAULT '',
      mode TEXT NOT NULL DEFAULT 'token',
      provider_ordinal INTEGER NOT NULL DEFAULT 0,
      working_path TEXT NOT NULL,
      current_image_id INTEGER REFERENCES images(id) ON DELETE SET NULL,
      current_filename TEXT NOT NULL,
      current_hash TEXT NOT NULL,
      mime_type TEXT NOT NULL DEFAULT 'image/png',
      revision INTEGER NOT NULL DEFAULT 1,
      state TEXT NOT NULL DEFAULT 'ready',
      client_request_id TEXT NOT NULL DEFAULT '',
      delivery_attempt_id TEXT NOT NULL DEFAULT '',
      state_reason TEXT NOT NULL DEFAULT '',
      delivery_confirmed_at TEXT,
      submitted_input_id TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      frozen_at TEXT
    );
    CREATE INDEX idx_terminal_draft_images_session
      ON terminal_draft_images(session_id, created_at, attachment_id);
    CREATE INDEX idx_terminal_draft_images_retention
      ON terminal_draft_images(state, updated_at);
    CREATE TABLE terminal_draft_image_revisions (
      attachment_id TEXT NOT NULL REFERENCES terminal_draft_images(attachment_id) ON DELETE CASCADE,
      revision INTEGER NOT NULL,
      image_id INTEGER REFERENCES images(id) ON DELETE SET NULL,
      filename TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (attachment_id, revision)
    );
    CREATE TABLE media_upload_requests (
      request_id TEXT PRIMARY KEY,
      content_hash TEXT NOT NULL,
      result_json TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
}
function seedWhitelisted(db) {
  for (const [table, names] of Object.entries(columns)) {
    const revision = table === 'terminal_draft_image_revisions';
    const fields = ['rowid', ...names, ...(revision ? ['revision'] : [])];
    db.prepare(`INSERT INTO ${table}(${fields.join(',')}) VALUES (${fields.map(() => '?').join(',')})`).run(7, ...names.map(() => 'Ω'), ...(revision ? [1] : []));
  }
}
module.exports = { buildNative, schema, seedWhitelisted, columns };
