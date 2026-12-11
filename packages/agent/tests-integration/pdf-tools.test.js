'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  LOCAL_TOOL_DEFINITIONS,
  executeLocalTool,
  parsePdfPageRange,
  pdfInfo,
  resolvePdfOutputDir,
} = require('../tools/local-tools');

test('PDF tools are exposed to the local tool registry', () => {
  const names = new Set(LOCAL_TOOL_DEFINITIONS.map((tool) => tool.name));
  assert.equal(names.has('pdf_info'), true);
  assert.equal(names.has('pdf_render_pages'), true);
  assert.equal(names.has('pdf_read_pages'), true);
  assert.equal(names.has('make_pdf'), true);
});

test('pdf_info rejects non-PDF files before invoking optional dependencies', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-pdf-info-'));
  try {
    const file = path.join(dir, 'not.pdf');
    fs.writeFileSync(file, 'not a pdf\n');
    const result = await pdfInfo({ file_path: file, projectRoot: dir });
    assert.equal(result.ok, false);
    assert.match(result.error, /%PDF-/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PDF page range parser rejects invalid and oversized ranges', () => {
  assert.deepEqual(parsePdfPageRange('2-4', { pageCount: 8 }), {
    ok: true,
    start: 2,
    end: 4,
    count: 3,
    raw: '2-4',
  });
  assert.equal(parsePdfPageRange('0', {}).ok, false);
  assert.equal(parsePdfPageRange('4-2', {}).ok, false);
  assert.match(parsePdfPageRange('1-50', { maxPages: 20 }).error, /maximum is 20/);
});

test('pdf_render_pages rejects oversized page ranges before depending on pdftoppm', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-pdf-render-'));
  try {
    const file = path.join(dir, 'fake.pdf');
    fs.writeFileSync(file, '%PDF-1.4\n');
    const result = await executeLocalTool('pdf_render_pages', {
      file_path: file,
      pages: '1-50',
      projectRoot: dir,
    });
    assert.equal(result.ok, false);
    assert.match(result.error, /maximum is 20|pdfinfo failed/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PDF preview output directories resolve relative to the project root', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-pdf-output-'));
  try {
    const resolved = resolvePdfOutputDir('previews', dir);
    assert.equal(resolved, path.join(fs.realpathSync(dir), 'previews'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
