'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const codexRunner = require('../agent-runners/codex');

test('codex coding runner uses an ephemeral non-symlink HOME', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-codex-runner-home-test-'));
  const binDir = path.join(root, 'bin');
  const workspace = path.join(root, 'workspace');
  // (Credential pre-flight): runTask now requires CODEX_HOME/auth.json
  // to exist before it will spawn codex at all. This test's fake $HOME (the
  // hermetic runner's isolation, see tests/run-hermetic.js) has no real
  // ~/.codex/auth.json, so give it its own fixture credential dir.
  const codexHome = path.join(root, 'codex-home');
  const mockCodex = path.join(binDir, 'codex');
  const previousPath = process.env.PATH;
  const previousCodexHome = process.env.CODEX_HOME;
  fs.mkdirSync(binDir);
  fs.mkdirSync(workspace);
  fs.mkdirSync(codexHome);
  fs.writeFileSync(path.join(codexHome, 'auth.json'), '{}');
  fs.writeFileSync(mockCodex, `#!/bin/sh
out=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--output-last-message" ]; then
    shift
    out="$1"
  fi
  shift
done
printf '%s' "$HOME" > "$out"
`, 'utf8');
  fs.chmodSync(mockCodex, 0o755);
  process.env.PATH = `${binDir}${path.delimiter}${previousPath}`;
  process.env.CODEX_HOME = codexHome;

  try {
    const result = await codexRunner.runTask({ prompt: 'report home', cwd: workspace });
    assert.match(result.output, /\/memda-codex-runner-[^/]+\/home$/);
    assert.notEqual(result.output, os.homedir());
  } finally {
    process.env.PATH = previousPath;
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('codex coding runner reports files created in a non-git workspace', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-codex-runner-files-test-'));
  const binDir = path.join(root, 'bin');
  const workspace = path.join(root, 'workspace');
  const codexHome = path.join(root, 'codex-home');
  const mockCodex = path.join(binDir, 'codex');
  const previousPath = process.env.PATH;
  const previousCodexHome = process.env.CODEX_HOME;
  fs.mkdirSync(binDir);
  fs.mkdirSync(workspace);
  fs.mkdirSync(codexHome);
  fs.writeFileSync(path.join(codexHome, 'auth.json'), '{}');
  fs.writeFileSync(mockCodex, `#!/bin/sh
out=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--output-last-message" ]; then
    shift
    out="$1"
  fi
  shift
done
printf '%s' 'QUALIFICATION_OK' > created.txt
printf '%s' 'created and verified' > "$out"
`, 'utf8');
  fs.chmodSync(mockCodex, 0o755);
  process.env.PATH = `${binDir}${path.delimiter}${previousPath}`;
  process.env.CODEX_HOME = codexHome;

  try {
    const result = await codexRunner.runTask({ prompt: 'create file', cwd: workspace });
    assert.deepEqual(result.changedFiles, ['created.txt']);
  } finally {
    process.env.PATH = previousPath;
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
