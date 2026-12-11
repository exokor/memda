'use strict';

// The two MCP
// tool DEFINITIONS the chrome door serves on EVERY machine, whatever the owner-Chrome lane answers.
//
//   capture_page    screenshot a local/dev page in a DISPOSABLE headless browser — never the owner's
//                   Chrome. Args: url, viewport, full_page,
//                   wait_for, steps, color_scheme. The door maps them to the capture
//                   module's camelCase seam (lib/local-browser/capture.js) at the call site.
//
//                   There is deliberately NO `out_path` arg: the MCP caller is an agent, and a
//                   caller-chosen absolute write path would let any session holding the door token
//                   overwrite any file the CTM user can write with PNG bytes. The CLI keeps `--out`
//                   for a shell user; the door never forwards one, so every capture lands under the
//                   CTM data dir (`<dataDir>/screenshots/<session>/…`).
//   browser_status  no arguments; one text answer naming the local browser, the owner lane's state
//                   and the CLI a Bash-only worker can run instead.
//
// The DEFINITIONS live here so both the route (lib/api/chrome-door.js) and any census read one table;
// the capture/notification modules (lib/local-browser/*) are another worker's files and are required
// LAZILY at the call site, so this module has no dependency on them existing at load time.

// `viewport` is one of three named presets or an explicit object. The named preset's numbers are
// spelled here once, in the description and in the schema's own enum, so a reader cannot drift.
const VIEWPORT_PRESET_NOTE = "named presets: 'phone' = 390x844 @3x mobile+touch, 'tablet' = 820x1180 @2x, 'desktop' = 1440x900 @1x; or pass { width, height, deviceScaleFactor?, mobile? }";

const CAPTURE_PAGE = Object.freeze({
  name: 'capture_page',
  description:
    'Screenshot a local or dev page (localhost, 127.0.0.1, *.localhost, or this machine\'s own LAN '
    + 'address) in a DISPOSABLE headless browser — a throwaway profile that is launched, read and '
    + 'discarded for this one call. This is NOT the owner\'s Chrome: no owner cookies, no owner tab, '
    + 'no owner profile. Public sites are refused; use the owner-Chrome tools (new_page) for those, or '
    + `set CTM_LOCAL_BROWSER_ORIGINS=any. viewport: ${VIEWPORT_PRESET_NOTE}. The PNG is written to a `
    + 'file and its path is returned, so it can go into a report.',
  inputSchema: {
    type: 'object',
    properties: {
      url: {
        type: 'string',
        description: 'The page to capture: a loopback / *.localhost / this-machine LAN address, or a file:// path under your cwd. Required.',
      },
      viewport: {
        description: `The viewport. ${VIEWPORT_PRESET_NOTE}. Defaults to 'desktop'.`,
        anyOf: [
          { type: 'string', enum: ['phone', 'tablet', 'desktop'] },
          {
            type: 'object',
            properties: {
              width: { type: 'integer' },
              height: { type: 'integer' },
              deviceScaleFactor: { type: 'number' },
              mobile: { type: 'boolean' },
            },
            required: ['width', 'height'],
            additionalProperties: false,
          },
        ],
      },
      full_page: { type: 'boolean', description: 'Capture the full scrollable page instead of just the viewport. Default false.' },
      wait_for: { type: 'string', description: 'A CSS selector, or "text=<substring>", to wait for before capturing.' },
      steps: {
        type: 'array',
        description: 'Optional actions to run before the capture (your own steps, never page-supplied).',
        items: { type: 'object' },
      },
      color_scheme: { type: 'string', enum: ['light', 'dark'], description: "The page's prefers-color-scheme. Default 'light'." },
    },
    required: ['url'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false },
});

const BROWSER_STATUS = Object.freeze({
  name: 'browser_status',
  description:
    'Report the state of this machine\'s screenshot lanes with no arguments: the local headless '
    + 'browser (the resolved path and how it was found, or the missing code and its one fix step), the '
    + 'owner-Chrome lane (ok, or the refusal code + message + fix), and the one-line CLI a Bash-only '
    + 'worker can run instead of an MCP tool: node packages/ctm/bin/ctm-screenshot.js <url> '
    + '--viewport phone. Listing tools is not a need — call this only when a tool looks missing or a '
    + 'capture failed.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true },
});

/** The two local tool definitions, capture_page first ("always listed", cheap status second). */
function localTools() {
  return [CAPTURE_PAGE, BROWSER_STATUS];
}

/** The local tool names, as a Set, so the call route can branch without re-spelling them. */
const LOCAL_TOOL_NAMES = new Set([CAPTURE_PAGE.name, BROWSER_STATUS.name]);

function isLocalTool(name) {
  return LOCAL_TOOL_NAMES.has(String(name || ''));
}

module.exports = {
  CAPTURE_PAGE,
  BROWSER_STATUS,
  localTools,
  isLocalTool,
  isCapturePage: (name) => String(name || '') === CAPTURE_PAGE.name,
  isBrowserStatus: (name) => String(name || '') === BROWSER_STATUS.name,
  LOCAL_TOOL_NAMES,
  VIEWPORT_PRESET_NOTE,
};
