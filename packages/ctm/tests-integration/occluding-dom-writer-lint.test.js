'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { run, countsForConfig } = require('../bin/occluding-dom-writer-lint');
const registry = require('../public/js/presentation-projection-registry');

test('explicit vocabulary expansion may raise a future baseline without weakening normal ratchets', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'occluding-vocab-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'public'), { recursive: true });
  fs.mkdirSync(path.join(root, 'lint'), { recursive: true });
  fs.writeFileSync(path.join(root, 'public', 'index.html'), '<script>function _renderResumeChip() {}</script>');
  const configPath = path.join(root, 'lint', 'config.json');
  const baselinePath = path.join(root, 'lint', 'baseline.json');
  const config = {
    baselinePath: 'baseline.json', roots: ['public/index.html'], exclude: [],
    writeVerbs: ['render'], coverNouns: ['Banner'],
  };
  fs.writeFileSync(configPath, JSON.stringify(config));
  fs.writeFileSync(baselinePath, JSON.stringify({ files: {} }));

  assert.equal(run({ projectRoot: root, configPath }).total, 0);
  const expanded = run({
    projectRoot: root, configPath, expandBaseline: true, additionalNouns: ['Chip'],
  });
  assert.equal(expanded.total, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(baselinePath, 'utf8')).files, { 'public/index.html': 1 });

  config.coverNouns.push('Chip');
  fs.writeFileSync(configPath, JSON.stringify(config));
  assert.equal(run({ projectRoot: root, configPath }).ok, true);
});

test('explicit non-occluding classifications are excluded by the configured scanner path', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'occluding-classified-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'public', 'js'), { recursive: true });
  fs.mkdirSync(path.join(root, 'lint'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'public', 'index.html'),
    '<script>function renderCoversViewport() { return true; }</script>',
  );
  fs.writeFileSync(
    path.join(root, 'public', 'js', 'registry.js'),
    "module.exports = { REGISTERED_PROJECTION_WRITERS: [], NON_OCCLUDING_PRESENTATION_FUNCTIONS: { renderCoversViewport: 'pure viewport coverage predicate' } };\n",
  );
  const configPath = path.join(root, 'lint', 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    baselinePath: 'baseline.json',
    roots: ['public/index.html'],
    exclude: [],
    projectionRegistry: 'public/js/registry.js',
    writeVerbs: ['render'],
    coverNouns: ['Cover'],
  }));
  fs.writeFileSync(path.join(root, 'lint', 'baseline.json'), JSON.stringify({ files: {} }));

  assert.equal(run({ projectRoot: root, configPath }).total, 0);
});

test('the three live Memda chat chips are classified non-occluding and leave the count', () => {
  const projectRoot = path.resolve(__dirname, '..');
  const config = JSON.parse(fs.readFileSync(path.join(projectRoot, 'lint', 'occluding-dom-writer.config.json'), 'utf8'));
  for (const name of ['_renderChatStopChip', '_showConversationNewerChip', '_hideConversationNewerChip']) {
    assert.ok(name in registry.NON_OCCLUDING_PRESENTATION_FUNCTIONS, name + ' must be classified non-occluding');
  }
  const files = countsForConfig(projectRoot, config);
  assert.equal(files['public/js/stream-view.js'], undefined);
  assert.equal(files['public/js/memda/chat-conversation.js'], undefined);
  const total = Object.values(files).reduce((a, b) => a + b, 0);
  assert.ok(total <= 4, 'Total occluding writers ' + total + ' must be <= 4');
});
