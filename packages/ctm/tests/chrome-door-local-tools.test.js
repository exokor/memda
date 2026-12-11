'use strict';

// The two LOCAL door
// tools — `capture_page` and `browser_status`.
//
// Unit (not integration): lib/chrome-door/local-tools.js is a pure table, so this pins the exact
// contract the door serves and the shim advertises — names, the argument names and their
// required/optional split, the `viewport:'phone' = 390x844@3x` wording, and the "disposable headless
// browser, not the owner's Chrome" promise — with no server, no Chrome and no port.

const test = require('node:test');
const assert = require('node:assert/strict');

const localTools = require('../lib/chrome-door/local-tools');
// The API module owns the snake_case -> camelCase seam; imported here so the `out_path` safety rule is
// asserted against BOTH halves of the contract (the schema a caller reads and the mapper that runs).
const { mapCaptureArgs } = require('../lib/api/chrome-door');

test('capture_page is the first local tool, with the argument names and url required', () => {
  const tools = localTools.localTools();
  assert.deepEqual(tools.map((tool) => tool.name), ['capture_page', 'browser_status']);
  const [capture, status] = tools;

  assert.equal(capture.inputSchema.type, 'object');
  assert.deepEqual(capture.inputSchema.required, ['url']);
  assert.equal(capture.inputSchema.additionalProperties, false);
  assert.deepEqual(
    Object.keys(capture.inputSchema.properties).sort(),
    ['color_scheme', 'full_page', 'steps', 'url', 'viewport', 'wait_for'],
  );
  // Safety: the MCP caller is an agent, so there is NO `out_path` — a caller-chosen absolute write
  // path would let any session holding the door token overwrite any file the CTM user can write.
  assert.equal(capture.inputSchema.properties.out_path, undefined, 'capture_page has no out_path');
  // No snake_case drift: the MCP args keep these names.
  assert.equal(capture.inputSchema.properties.url.type, 'string');

  // Viewport is one of three named presets OR an explicit { width, height, … } object.
  const viewport = capture.inputSchema.properties.viewport;
  assert.ok(Array.isArray(viewport.anyOf), 'viewport accepts a preset or an explicit object');
  const preset = viewport.anyOf.find((option) => option.type === 'string');
  assert.deepEqual(preset.enum, ['phone', 'tablet', 'desktop']);
  const object = viewport.anyOf.find((option) => option.type === 'object');
  assert.deepEqual(object.required, ['width', 'height']);
  assert.equal(object.additionalProperties, false);

  // browser_status takes no arguments at all.
  assert.deepEqual(status.inputSchema, { type: 'object', properties: {}, additionalProperties: false });
});

test('safety: capture_page has no out_path, and mapCaptureArgs drops it', () => {
  // Both halves of the safety rule: the schema an agent reads exposes no out_path, and the door's
  // mapper drops the arg even if a caller smuggles one in — so the capture always lands under the CTM
  // data dir and never at a caller-chosen path.
  assert.equal(localTools.CAPTURE_PAGE.inputSchema.properties.out_path, undefined);
  const mapped = mapCaptureArgs({ url: 'http://localhost/', out_path: '/etc/x' });
  assert.equal(mapped.outPath, undefined, 'mapCaptureArgs drops out_path');
  assert.deepEqual(Object.keys(mapped).sort(), ['url'], 'only the known args survive');
});

test('capture_page says it is a DISPOSABLE HEADLESS browser, and never the owner\'s Chrome', () => {
  const capture = localTools.CAPTURE_PAGE;
  assert.match(capture.description, /disposable headless browser/i);
  assert.match(capture.description, /NOT the owner's Chrome/);
  // The phone preset's exact numbers are named.
  assert.match(capture.description, /'phone' = 390x844 @3x/);
  assert.match(capture.description, /'tablet' = 820x1180 @2x/);
  assert.match(capture.description, /'desktop' = 1440x900 @1x/);
  // The origin rule's fix is named.
  assert.match(capture.description, /CTM_LOCAL_BROWSER_ORIGINS=any/);
});

test('browser_status names the CLI a Bash-only worker can run', () => {
  assert.match(localTools.BROWSER_STATUS.description, /ctm-screenshot\.js/);
  assert.match(localTools.BROWSER_STATUS.description, /--viewport phone/);
});

test('the local-tool predicates classify exactly the two names', () => {
  assert.equal(localTools.isLocalTool('capture_page'), true);
  assert.equal(localTools.isLocalTool('browser_status'), true);
  assert.equal(localTools.isLocalTool('new_page'), false);
  assert.equal(localTools.isCapturePage('capture_page'), true);
  assert.equal(localTools.isCapturePage('browser_status'), false);
  assert.equal(localTools.isBrowserStatus('browser_status'), true);
  assert.equal(localTools.isBrowserStatus('capture_page'), false);
  assert.deepEqual([...localTools.LOCAL_TOOL_NAMES].sort(), ['browser_status', 'capture_page']);
});
