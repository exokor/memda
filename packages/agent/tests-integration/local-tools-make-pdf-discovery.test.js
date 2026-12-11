'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const localToolsPath = require.resolve('../tools/local-tools');
const skillLoaderPath = require.resolve('../skills/skill-loader');

async function withIsolatedHome(fn) {
  const originalHome = process.env.HOME;
  const originalCodexHome = process.env.CODEX_HOME;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-pdf-discovery-'));
  process.env.HOME = path.join(root, 'home');
  process.env.CODEX_HOME = path.join(root, 'home', '.codex');
  fs.mkdirSync(process.env.HOME, { recursive: true });
  delete require.cache[localToolsPath];
  delete require.cache[skillLoaderPath];

  try {
    return await fn(root);
  } finally {
    delete require.cache[localToolsPath];
    delete require.cache[skillLoaderPath];
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = originalCodexHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('make-pdf renderer is discovered from canonical project skill locations', async () => {
  await withIsolatedHome((root) => {
    const projectRoot = path.join(root, 'project');
    const skillDir = path.join(projectRoot, '.agents', 'skills', 'make-pdf');
    const binary = path.join(skillDir, 'dist', 'pdf');
    fs.mkdirSync(path.dirname(binary), { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: make-pdf\ndescription: Render PDFs\nexecution: script\n---\n# Make PDF\n'
    );
    fs.writeFileSync(binary, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const { makePdfBinaryCandidates, findMakePdfBinary } = require('../tools/local-tools');
    assert.ok(makePdfBinaryCandidates(projectRoot).includes(binary));
    assert.equal(findMakePdfBinary(projectRoot), binary);
  });
});

test('make-pdf candidates and errors contain no legacy personal toolchain path', async () => {
  await withIsolatedHome(async (root) => {
    const projectRoot = path.join(root, 'empty-project');
    fs.mkdirSync(projectRoot, { recursive: true });
    const { makePdf, makePdfBinaryCandidates } = require('../tools/local-tools');

    assert.doesNotMatch(makePdfBinaryCandidates(projectRoot).join('\n'), /legacy-toolchain/i);
    const result = await makePdf({ input_path: 'missing.md', projectRoot });
    assert.equal(result.ok, false);
    assert.doesNotMatch(result.error, /legacy-toolchain/i);
  });
});
