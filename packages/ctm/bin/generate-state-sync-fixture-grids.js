#!/usr/bin/env node
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Terminal } = require('@xterm/headless');
const { serializeRowState } = require('../lib/state-sync/row-serializer');

const syncClose = Buffer.from('\x1b[?2026l', 'latin1');

function write(term, bytes) {
  return new Promise((resolve) => term.write(new Uint8Array(bytes), resolve));
}

function cursorVisible(term) {
  const coreService = term?._core?.coreService || term?._core?._coreService;
  return coreService ? coreService.isCursorHidden !== true : true;
}

function authoritativeGridDigest(term) {
  const buffer = term.buffer.active;
  const rowDigests = [];
  for (let row = 0; row < term.rows; row += 1) {
    rowDigests.push(serializeRowState(buffer.getLine(buffer.baseY + row), term.cols).digest);
  }
  return crypto.createHash('sha256').update(JSON.stringify({
    algorithm: 'sha256-cell-v1',
    rowDigests,
    cursor: {
      row: buffer.cursorY + 1,
      col: buffer.cursorX + 1,
      visible: cursorVisible(term),
    },
    bufferType: buffer.type || 'normal',
  })).digest('hex');
}

async function buildGridExpectations({ fixturePath, cols, rows, sourceSha256 }) {
  const fixture = fs.readFileSync(fixturePath);
  const actualSha256 = crypto.createHash('sha256').update(fixture).digest('hex');
  if (sourceSha256 && actualSha256 !== sourceSha256) {
    throw new Error(`fixture checksum mismatch: expected ${sourceSha256}, got ${actualSha256}`);
  }
  const term = new Terminal({ cols, rows, scrollback: 0, allowProposedApi: true });
  const synchronizedCloses = [];
  let offset = 0;
  try {
    while (offset < fixture.length) {
      const closeAt = fixture.indexOf(syncClose, offset);
      if (closeAt < 0) break;
      const end = closeAt + syncClose.length;
      await write(term, fixture.subarray(offset, end));
      synchronizedCloses.push({
        closeIndex: synchronizedCloses.length + 1,
        digest: authoritativeGridDigest(term),
      });
      offset = end;
    }
    if (offset < fixture.length) await write(term, fixture.subarray(offset));
  } finally {
    term.dispose();
  }
  return {
    version: 1,
    algorithm: 'sha256-cell-v1-grid-v1',
    sourceSha256: actualSha256,
    cols,
    rows,
    synchronizedCloses,
  };
}

async function main(argv) {
  const manifestPath = path.resolve(argv[0] || 'tests/rendering/fixtures/real-codex/manifest.json');
  const fixtureName = argv[1] || 'skill-picker-v0.147.0.sanitized.bin';
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const entry = manifest.fixtures.find((item) => item.path === fixtureName);
  if (!entry) throw new Error(`fixture not found in manifest: ${fixtureName}`);
  const root = path.dirname(manifestPath);
  const result = await buildGridExpectations({
    fixturePath: path.join(root, entry.path),
    cols: Number(entry.cols),
    rows: Number(entry.rows),
    sourceSha256: entry.sanitizedSha256,
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error.stack || error.message}\n`);
    process.exitCode = 1;
  });
}

module.exports = { authoritativeGridDigest, buildGridExpectations };
