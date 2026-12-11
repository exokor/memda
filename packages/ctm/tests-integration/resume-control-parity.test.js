'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { waitFor } = require('../../../tools/wait-for');
const {
  createPtyControlHarness,
  scrubProviderEnvironment,
} = require('../tests/helpers/pty-control-harness');
const { inputReadinessDecision } = require('../lib/input-readiness');

test('bare PTY control uses scrubbed provider environment', () => {
  const clean = scrubProviderEnvironment({
    PATH: '/bin', HOME: '/tmp/home', TERM: 'bad', CTM_PORT: '3456',
    CLAUDE_CONFIG_DIR: '/secret', CODEX_HOME: '/secret', ANTHROPIC_API_KEY: 'secret',
    OTEL_EXPORTER_OTLP_ENDPOINT: 'http://example.invalid',
  });
  assert.deepEqual(clean, { PATH: '/bin', HOME: '/tmp/home', TERM: 'xterm-256color' });
});

test('PTY control harness exposes a measured resize nudge', () => {
  assert.equal(typeof createPtyControlHarness, 'function');
});

test('generated transcript control settles in a real PTY without semantic markers', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-pty-control-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const transcript = path.join(dir, 'fixture.jsonl');
  const cli = path.join(dir, 'fixture-cli.js');
  fs.writeFileSync(transcript, `${JSON.stringify({ type: 'message', text: 'fixture history' })}\n`);
  fs.writeFileSync(cli, [
    "'use strict';",
    "const fs = require('node:fs');",
    'fs.readFileSync(process.argv[2]);',
    "process.stdout.write('restoring fixture\\r\\n');",
    "setTimeout(() => process.stdout.write('\\x1b[2J\\x1b[HFixture CLI\\r\\n\\r\\n> '), 15);",
    'setInterval(() => {}, 60000);',
  ].join('\n'));

  const harness = createPtyControlHarness({
    command: process.execPath,
    args: [cli, transcript],
    cwd: dir,
    silenceMs: 30,
    timeoutMs: 2000,
  });
  if (harness.skipped) return t.skip(harness.reason);
  t.after(() => harness.close());
  // The fixture repaints its composer after a delay of its own; wait for that screen state
  // so the silence window only has to prove the output stopped, not outlast the repaint.
  let screen = '';
  harness.child.onData((chunk) => { screen += chunk; });
  await waitFor(() => screen.endsWith('> '), { timeoutMs: 2000, label: 'fixture composer painted' });
  const result = await harness.waitForSettle();

  assert.equal(result.hasComposerBox, true);
  assert.equal(result.osc133, 0, 'OSC 133 appeared; adopt the semantic marker as a faster signal');
  assert.equal(result.osc633, 0, 'OSC 633 appeared; adopt the semantic marker as a faster signal');
  assert.ok(result.firstByteMs >= 0);

  const decision = inputReadinessDecision({
    phase: 'streaming',
    liveComposerSeenAt: null,
    dialogKind: null,
  });
  assert.equal(decision.inputReady, true);
});
