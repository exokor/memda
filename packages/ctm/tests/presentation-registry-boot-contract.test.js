'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const publicRoot = path.join(root, 'public');
const index = fs.readFileSync(path.join(publicRoot, 'index.html'), 'utf8');
const registry = require('../public/js/presentation-projection-registry');
const { captureFrontendProgram } = require('../bin/frontend-source');

function localScriptPath(src) {
  const clean = String(src || '').split('?', 1)[0];
  if (!clean || /^(?:https?:)?\/\//i.test(clean)) return null;
  const target = path.resolve(publicRoot, clean.replace(/^\//, ''));
  if (!target.startsWith(publicRoot + path.sep)) return null;
  return target;
}

async function browserScriptCorpus(html) {
  const corpus = [];
  const localAssets = [];
  const scripts = html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi);
  for (const script of scripts) {
    const attrs = script[1] || '';
    const src = /\bsrc=["']([^"']+)["']/i.exec(attrs)?.[1];
    if (!src) {
      corpus.push(script[2] || '');
      continue;
    }
    const target = localScriptPath(src);
    if (!target) continue;
    localAssets.push({ src, target });
    // Capture the actual served program: classic descriptors own ordered, validated members.
    const program = fs.existsSync(target) ? await captureFrontendProgram(target) : null;
    corpus.push(program ? program.data.toString('utf8') : '');
  }
  return { source: corpus.join('\n\n'), localAssets };
}

function declaration(name) {
  return new RegExp(`(?:function|const|let|var)\\s+${name.replace(/[$]/g, '\\$&')}\\b`);
}

function assertReadinessTargetsDeclared(source) {
  const registrations = source.matchAll(/_readinessSweepRegistry\.register\([\s\S]{0,1000}?run:\s*[^=]*=>\s*([A-Za-z_$][\w$]*)/g);
  for (const match of registrations) {
    const name = match[1];
    assert.ok(declaration(name).test(source), `missing readiness target: ${name}`);
  }
}

test('every local index script asset exists and the loaded corpus preserves document order', async () => {
  const { source, localAssets } = await browserScriptCorpus(index);
  assert.ok(localAssets.length > 0, 'expected index to load local scripts');
  assert.deepEqual(localAssets.filter(({ target }) => !fs.existsSync(target)), [], 'all local script assets must exist');
  assert.ok(source.indexOf('CtmPresentationProjectionRegistry') >= 0,
    'the document-order corpus must include external local script contents');
});

test('every presentation writer registered at boot has a declaration in the loaded browser corpus', async () => {
  const { source } = await browserScriptCorpus(index);
  for (const name of registry.REGISTERED_PROJECTION_WRITERS) {
    assert.ok(declaration(name).test(source), `missing registered presentation implementation: ${name}`);
  }
});

test('readiness sweep registrations reference defined run targets in the loaded browser corpus', async () => {
  assertReadinessTargetsDeclared((await browserScriptCorpus(index)).source);
});

test('a missing _sweepReconnectOverlayProjection readiness target fails the corpus assertion', () => {
  assert.throws(
    () => assertReadinessTargetsDeclared('_readinessSweepRegistry.register({ run: () => _sweepReconnectOverlayProjection });'),
    /missing readiness target: _sweepReconnectOverlayProjection/,
  );
});
