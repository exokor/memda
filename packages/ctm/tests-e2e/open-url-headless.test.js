'use strict';

// The headless BROWSER shim still RECORDS the URL the CLI would have opened (that
// record is what publishes the callback port), but it must stop echoing the URL into the
// login tab — the automatic URL is loopback-redirected and useless to a remote browser, and
// printing it made the tab look like the sign-in link.
//
// The shim needs `node` on PATH (it appends one JSON row with `node -e`), so the test
// prepends the running interpreter's own directory.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SHIM = path.join(__dirname, '..', '..', '..', 'tools', 'open-url-headless.sh');

let root = null;
test.before(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-open-url-headless-')); });
test.after(() => { if (root) fs.rmSync(root, { recursive: true, force: true }); });

function runShim(args, { sink, provider = 'claude', dataDir = root } = {}) {
  return spawnSync('bash', [SHIM, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${path.dirname(process.execPath)}:${process.env.PATH || ''}`,
      CTM_DATA_DIR: dataDir,
      CTM_PROVIDER_LOGIN_URL_SINK: sink,
      CTM_PROVIDER_LOGIN_PROVIDER: provider,
    },
  });
}

function readRows(sink) {
  return fs.readFileSync(sink, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

test('the shim records the URL in the sink and prints no URL at all', () => {
  const sink = path.join(root, 'urls.jsonl');
  const result = runShim(['https://example.test/x?y=1'], { sink });

  assert.equal(result.status, 0, result.stderr);
  const rows = readRows(sink);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].url, 'https://example.test/x?y=1');
  assert.equal(rows[0].provider, 'claude');
  assert.ok(rows[0].at, 'the sink row keeps its timestamp');

  const combined = `${result.stdout}${result.stderr}`;
  assert.equal(combined.includes('http'), false, `the shim must not echo the URL: ${JSON.stringify(combined)}`);
  assert.match(result.stdout, /Sign-in URL recorded for the Coding Agents card \(claude\)\./);
});

test('the shim still records a loopback redirect URL (the port evidence) without printing it', () => {
  const sink = path.join(root, 'loopback.jsonl');
  const url = 'https://claude.example.test/oauth/authorize?code=true&redirect_uri=http%3A%2F%2Flocalhost%3A49531%2Fcallback';
  const result = runShim([url], { sink, provider: 'codex' });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(readRows(sink)[0].url, url);
  assert.equal(readRows(sink)[0].provider, 'codex');
  assert.equal(`${result.stdout}${result.stderr}`.includes('http'), false);
});

test('the shim without a URL argument exits 2 and writes nothing', () => {
  const sink = path.join(root, 'empty.jsonl');
  const result = runShim(['--nothing'], { sink });
  assert.equal(result.status, 2);
  assert.equal(fs.existsSync(sink), false);
  assert.match(result.stderr, /no URL argument/);
});
