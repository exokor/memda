'use strict';

// Credential file modes.
//
// Both OAuth token writers must end at mode 0600 whether the file is new or was
// already there. `{ mode: 0o600 }` on writeFileSync is CREATE-ONLY: a token file
// left at 0644 by an older install, a restore, or a `cp` kept its group/other
// bits, so the write has to chmod (slack-mcp previously passed the mode and
// never repaired; mcp-client passed no mode at all).
//
// Unit tier: no listeners, no child process; the token location is injected, so
// nothing here touches the real HOME.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { saveToken } = require('../tools/slack-mcp.js');
const { writeMcpToken } = require('../skills/mcp-client.js');
const { readTokenFile, writeTokenFile0600 } = require('../lib/oauth-token-file.js');

let tempDir;

before(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-token-mode-'));
});

after(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function modeOf(file) {
  return fs.statSync(file).mode & 0o777;
}

// Each writer is addressed through its own public seam: the Slack token file's
// path, and the MCP token directory + server name.
const WRITERS = [
  {
    label: 'slack-mcp saveToken',
    write(file) {
      return saveToken({ access_token: 'slack-token' }, { file });
    },
    fileFor(dir) {
      return path.join(tempDir, dir, 'memda-slack-token.json');
    },
  },
  {
    label: 'mcp-client writeMcpToken',
    write(file) {
      return writeMcpToken(path.dirname(file), path.basename(file, '.json'), { access_token: 'mcp-token' });
    },
    fileFor(dir) {
      return path.join(tempDir, dir, 'tokens', 'oauth-server.json');
    },
  },
];

describe('OAuth token files end at 0600', () => {
  for (const writer of WRITERS) {
    it(`${writer.label}: a new token file is 0600`, () => {
      const file = writer.fileFor('fresh-' + writer.label.replace(/[^\w]+/g, '-'));
      assert.equal(fs.existsSync(file), false, 'the fixture starts without a token file');

      const written = writer.write(file);

      assert.equal(written, file, 'the writer reports the path it wrote');
      assert.equal(modeOf(file), 0o600);
      assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).access_token !== undefined, true);
    });

    it(`${writer.label}: a pre-existing 0644 token file is repaired to 0600`, () => {
      const file = writer.fileFor('legacy-' + writer.label.replace(/[^\w]+/g, '-'));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ access_token: 'stale' }));
      fs.chmodSync(file, 0o644);
      assert.equal(modeOf(file), 0o644, 'the fixture really is world-readable');

      writer.write(file);

      assert.equal(modeOf(file), 0o600, 'the mode is repaired, not merely set on create');
      assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).access_token !== 'stale', true, 'the new token replaced the old one');
    });
  }
});

// The write is atomic (temp file in the same directory + rename), so a whole
// run must never observe a partial token file and never a leftover *.tmp.
describe('writeTokenFile0600 writes atomically', () => {
  it('creates the parent dir 0700 and the file 0600 under a 0o022 umask', () => {
    const previousUmask = process.umask(0o022);
    try {
      for (const writer of WRITERS) {
        const file = writer.fileFor('umask-' + writer.label.replace(/[^\w]+/g, '-'));
        assert.equal(fs.existsSync(path.dirname(file)), false, 'the fixture starts without the parent dir');

        writer.write(file);

        assert.equal(modeOf(file), 0o600, `${writer.label}: file is 0600 despite umask 022`);
        assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700, `${writer.label}: parent dir was created 0700`);
      }
    } finally {
      process.umask(previousUmask);
    }
  });

  it('leaves no *.tmp file behind after a successful write', () => {
    const dir = path.join(tempDir, 'atomic-ok');
    const file = path.join(dir, 'token.json');

    writeTokenFile0600(file, { access_token: 'synthetic-atomic-ok' });

    assert.deepEqual(fs.readdirSync(dir), ['token.json'], 'the temp file was renamed away, not copied');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).access_token, 'synthetic-atomic-ok');
  });

  it('a failing serialize leaves the previous content byte-identical and no temp file', () => {
    const dir = path.join(tempDir, 'atomic-fail-json');
    const file = path.join(dir, 'token.json');
    writeTokenFile0600(file, { access_token: 'synthetic-before' });
    const before = fs.readFileSync(file);

    const circular = { access_token: 'synthetic-after' };
    circular.self = circular;

    assert.throws(() => writeTokenFile0600(file, circular), TypeError, 'JSON.stringify rejects the circular value');

    assert.deepEqual(fs.readFileSync(file), before, 'the previous token file is untouched');
    assert.deepEqual(fs.readdirSync(dir), ['token.json'], 'no temp file survives the failure');
  });

  it('a failing rename leaves the previous content byte-identical and no temp file', () => {
    const dir = path.join(tempDir, 'atomic-fail-rename');
    const file = path.join(dir, 'token.json');
    writeTokenFile0600(file, { access_token: 'synthetic-before' });
    const before = fs.readFileSync(file);

    const realRenameSync = fs.renameSync;
    fs.renameSync = () => { throw new Error('injected rename failure'); };
    try {
      assert.throws(() => writeTokenFile0600(file, { access_token: 'synthetic-after' }), /injected rename failure/);
    } finally {
      fs.renameSync = realRenameSync;
    }

    assert.deepEqual(fs.readFileSync(file), before, 'the previous token file is untouched');
    assert.deepEqual(fs.readdirSync(dir), ['token.json'], 'the temp file was cleaned up');
  });
});

// Read-side counterpart: a token file left world-readable by an older install is
// tightened on the next read, and only Memda's own token files go through it.
describe('readTokenFile tightens the file on read', () => {
  it('returns the data and repairs a pre-existing 0644 file to 0600', () => {
    const dir = path.join(tempDir, 'read-repair');
    const file = path.join(dir, 'token.json');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ access_token: 'synthetic-read' }));
    fs.chmodSync(file, 0o644);
    assert.equal(modeOf(file), 0o644, 'the fixture really is world-readable');

    const data = readTokenFile(file);

    assert.equal(data.access_token, 'synthetic-read');
    assert.equal(modeOf(file), 0o600, 'the mode is repaired by the read');
  });

  it('reads a 0600 file without changing it', () => {
    const dir = path.join(tempDir, 'read-clean');
    const file = path.join(dir, 'token.json');
    writeTokenFile0600(file, { access_token: 'synthetic-clean' });

    const data = readTokenFile(file);

    assert.equal(data.access_token, 'synthetic-clean');
    assert.equal(modeOf(file), 0o600);
  });

  it('throws ENOENT for a missing file, which callers already wrap', () => {
    assert.throws(() => readTokenFile(path.join(tempDir, 'never-written.json')), { code: 'ENOENT' });
  });
});
