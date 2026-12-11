'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  browserScreenshot,
  inspectChromeCapability,
} = require('../tools/local-tools');

function writeExecutable(filePath, source) {
  fs.writeFileSync(filePath, source, { mode: 0o755 });
  return filePath;
}

function readArgs(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

// Every agent raw browser spawn
// must carry BOTH keychain-safe switches, each exactly once — the shared constant
// (`@memda/shared/chrome-keychain-args`, via CHROME_AUTOMATION_ARGS) widened from one flag to two.
function assertKeychainIsolatedArgs(args) {
  for (const flag of ['--use-mock-keychain', '--password-store=basic']) {
    assert.equal(
      args.filter((arg) => arg === flag).length,
      1,
      `expected exactly one ${flag} argument, got: ${JSON.stringify(args)}`,
    );
  }
}

let tmpDir;
let originalChromePath;

test.beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-browser-keychain-test-'));
  originalChromePath = process.env.MEMDA_CHROME_PATH;
});

test.afterEach(() => {
  if (originalChromePath === undefined) delete process.env.MEMDA_CHROME_PATH;
  else process.env.MEMDA_CHROME_PATH = originalChromePath;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Chrome capability probe isolates its temporary profile from the real macOS keychain', async () => {
  const argsPath = path.join(tmpDir, 'probe-args.json');
  const stub = writeExecutable(path.join(tmpDir, 'probe-browser'), `#!${process.execPath}
'use strict';
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(argsPath)}, JSON.stringify(process.argv.slice(2)));
const screenshotArg = process.argv.slice(2).find((arg) => arg.startsWith('--screenshot='));
if (screenshotArg) fs.writeFileSync(screenshotArg.slice('--screenshot='.length), 'fake-png');
setInterval(() => {}, 60_000);
`);

  const capability = await inspectChromeCapability({ candidates: [stub], overridePath: '' });

  assert.equal(capability.executable, stub);
  assertKeychainIsolatedArgs(readArgs(argsPath));
});

test('standard browser screenshot isolates its temporary profile from the real macOS keychain', async () => {
  const argsPath = path.join(tmpDir, 'screenshot-args.json');
  const outputPath = path.join(tmpDir, 'screenshot.png');
  const stub = writeExecutable(path.join(tmpDir, 'screenshot-browser'), `#!${process.execPath}
'use strict';
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(argsPath)}, JSON.stringify(process.argv.slice(2)));
const screenshotArg = process.argv.slice(2).find((arg) => arg.startsWith('--screenshot='));
if (screenshotArg) fs.writeFileSync(screenshotArg.slice('--screenshot='.length), 'fake-png');
`);
  process.env.MEMDA_CHROME_PATH = stub;

  const result = await browserScreenshot({
    url: 'data:text/html,<p>standard</p>',
    output_path: outputPath,
  });

  assert.equal(result.ok, true, result.error || 'standard screenshot failed');
  assertKeychainIsolatedArgs(readArgs(argsPath));
});

test('CDP browser screenshot isolates its temporary profile from the real macOS keychain', async () => {
  const argsPath = path.join(tmpDir, 'cdp-args.json');
  const outputPath = path.join(tmpDir, 'full-page.png');
  const stub = writeExecutable(path.join(tmpDir, 'cdp-browser'), `#!${process.execPath}
'use strict';
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(argsPath)}, JSON.stringify(process.argv.slice(2)));
// The capability probe now runs against the MEMDA_CHROME_PATH override
// too, and asserts on the --screenshot artifact. A real Chrome writes it before the
// CDP session starts, so this fake must as well or browserScreenshot degrades to
// the capability failure before it ever reaches the pipe.
const screenshotArg = process.argv.slice(2).find((arg) => arg.startsWith('--screenshot='));
if (screenshotArg) fs.writeFileSync(screenshotArg.slice('--screenshot='.length), 'fake-png');
const input = fs.createReadStream(null, { fd: 3 });
const output = fs.createWriteStream(null, { fd: 4 });
let buffer = Buffer.alloc(0);
function send(message) { output.write(JSON.stringify(message) + '\\0'); }
input.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  let delimiter;
  while ((delimiter = buffer.indexOf(0)) !== -1) {
    const frame = buffer.subarray(0, delimiter).toString('utf8');
    buffer = buffer.subarray(delimiter + 1);
    if (!frame) continue;
    const message = JSON.parse(frame);
    let result = {};
    if (message.method === 'Target.getTargets') {
      result = { targetInfos: [{ type: 'page', targetId: 'page-1' }] };
    } else if (message.method === 'Target.attachToTarget') {
      result = { sessionId: 'session-1' };
    } else if (message.method === 'Page.navigate') {
      result = { frameId: 'frame-1' };
      setImmediate(() => send({ method: 'Page.loadEventFired', params: {}, sessionId: message.sessionId }));
    } else if (message.method === 'Page.captureScreenshot') {
      result = { data: Buffer.from('fake-png').toString('base64') };
    }
    send({ id: message.id, result, ...(message.sessionId ? { sessionId: message.sessionId } : {}) });
  }
});
`);
  process.env.MEMDA_CHROME_PATH = stub;

  const result = await browserScreenshot({
    url: 'data:text/html,<p>full-page</p>',
    output_path: outputPath,
    full_page: true,
  });

  assert.equal(result.ok, true, result.error || 'full-page screenshot failed');
  assertKeychainIsolatedArgs(readArgs(argsPath));
});
