#!/usr/bin/env node
'use strict';

// The CLI every
// agent already has through Bash — no MCP mount, no --strict-mcp-config change.
//
// The CTM door SPAWNS this CLI as a child process (lead decision): the server must not
// require lib/local-browser/* in-process, so its sync fs probes and multi-MB CDP frames
// stay off the main thread. That is why `--json`, `--status`, `--steps-json` and
// `--deadline-ms` exist — a machine consumer drives the CLI, not the library.
//
//   node bin/ctm-screenshot.js <url> [options]
//   node bin/ctm-screenshot.js --status [--json]
//
// Options:
//   --viewport <phone|tablet|desktop|WxH[@dpr][,mobile]>   (default: desktop)
//   --out <path>             where to write the PNG (default: <dataDir>/screenshots/cli/…)
//   --full-page              capture the full scrollable page
//   --wait-for <sel|text=…>  wait for a selector, or for text in the body
//   --steps <file.json>      JSON array of steps (max 20)
//   --steps-json '<json>'    inline JSON array of steps (alternative to --steps)
//   --color-scheme <light|dark>  emulate prefers-color-scheme (--dark / --light are aliases)
//   --deadline-ms <n>        overall capture deadline in ms (default: 25000)
//   --session <id>           session id used in the default out path
//   --json                   print exactly ONE JSON line on stdout (nothing else on stdout)
//   --status                 report the resolved browser and exit (no capture, no URL needed)
//
// Exit 0: human mode prints `saved: <abs path> (<w>x<h>@<dpr>, <KB> KB)`; --json mode prints
//   {"ok":true,"path":…,"width":…,"height":…,"deviceScaleFactor":…,"bytes":…,"browser":{…},"sandbox":…}.
// Exit 3: any ok:false — human mode prints `<code>: <message> Fix: <fix>` on stderr; --json mode
//   prints {"ok":false,"code":…,"message":…,"fix":…} on stdout.
// Exit 2: a usage error (plain text on stderr — allowed in every mode).
// On a `local_browser_missing` refusal the CLI best-effort reports the need to the local CTM
// (POST /api/chrome-door/need, loopback) so the owner gets one deduped notification;
// CTM_SCREENSHOT_NO_REPORT=1 skips that report (tests set it). --status never reports.

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { intFlag, boolFlag } = require('../lib/env-flags');
const { capturePage, normalizeViewport } = require('../lib/local-browser/capture');
const { resolveBrowser } = require('../lib/local-browser/resolve');

const COLOR_SCHEMES = new Set(['light', 'dark']);

const USAGE = [
  'usage: node bin/ctm-screenshot.js <url> [options]',
  '       node bin/ctm-screenshot.js --status [--json]',
  '  --viewport <phone|tablet|desktop|WxH[@dpr][,mobile]>  (default: desktop)',
  '  --out <path>            where to write the PNG (default: <dataDir>/screenshots/cli/…)',
  '  --full-page             capture the full scrollable page',
  '  --wait-for <sel|text=…> wait for a selector, or for text in the body',
  '  --steps <file.json>     JSON array of steps (max 20)',
  "  --steps-json '<json>'   inline JSON array of steps (alternative to --steps)",
  '  --color-scheme <light|dark>  emulate prefers-color-scheme (--dark/--light are aliases)',
  '  --deadline-ms <n>       overall capture deadline in ms (default: 25000)',
  '  --session <id>          session id used in the default out path',
  '  --json                  print exactly one JSON line on stdout',
  '  --status                report the resolved browser and exit (no URL needed)',
].join('\n');

function parseArgs(argv) {
  const opts = { url: null };
  const takeValue = (flag, index) => {
    const value = argv[index + 1];
    if (value === undefined) throw new Error(`missing value for ${flag}`);
    return value;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') return { help: true };
    if (arg === '--viewport') { opts.viewport = takeValue(arg, i); i += 1; continue; }
    if (arg === '--out') { opts.out = takeValue(arg, i); i += 1; continue; }
    if (arg === '--wait-for') { opts.waitFor = takeValue(arg, i); i += 1; continue; }
    if (arg === '--steps') { opts.steps = takeValue(arg, i); i += 1; continue; }
    if (arg === '--steps-json') { opts.stepsJson = takeValue(arg, i); i += 1; continue; }
    if (arg === '--session') { opts.session = takeValue(arg, i); i += 1; continue; }
    if (arg === '--color-scheme') { opts.colorScheme = takeValue(arg, i); i += 1; continue; }
    if (arg === '--deadline-ms') { opts.deadlineMs = takeValue(arg, i); i += 1; continue; }
    if (arg === '--full-page') { opts.fullPage = true; continue; }
    if (arg === '--json') { opts.json = true; continue; }
    if (arg === '--status') { opts.status = true; continue; }
    if (arg === '--dark') { opts.colorScheme = 'dark'; continue; }
    if (arg === '--light') { opts.colorScheme = 'light'; continue; }
    if (arg.startsWith('-')) throw new Error(`unknown option: ${arg}`);
    if (opts.url === null) opts.url = arg;
    else throw new Error(`unexpected extra argument: ${arg}`);
  }
  return opts;
}

/** Exactly one JSON line on stdout — the --json contract. */
function writeJson(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function reportNeed(port, payload) {
  if (boolFlag('CTM_SCREENSHOT_NO_REPORT', false)) return;
  try {
    const body = JSON.stringify(payload);
    const req = http.request(
      { host: '127.0.0.1', port, path: '/api/chrome-door/need', method: 'POST', timeout: 1500,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } },
      (res) => { res.resume(); },
    );
    req.on('timeout', () => req.destroy());
    req.on('error', () => {
      // expected: no local CTM on loopback (or the route is not built yet) — the CLI still works
    });
    req.write(body);
    req.end();
  } catch {
    // expected: reporting the need is best-effort and never affects the capture
  }
}

/** --status: report resolveBrowser()'s result. No capture, no need-POST. */
function runStatus(opts) {
  const result = resolveBrowser();
  if (result.ok) {
    if (opts.json) writeJson({ ok: true, path: result.path, source: result.source });
    else process.stdout.write(`local browser: ${result.path} (${result.source})\n`);
    return 0;
  }
  if (opts.json) writeJson({ ok: false, code: result.code, message: result.message, fix: result.fix || null });
  else process.stderr.write(`${result.code}: ${result.message}${result.fix ? ` Fix: ${result.fix}` : ''}\n`);
  return 3;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n${USAGE}\n`);
    return 2;
  }
  if (opts.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (opts.status) return runStatus(opts);

  if (!opts.url) {
    process.stderr.write(`a url is required\n${USAGE}\n`);
    return 2;
  }

  if (opts.colorScheme !== undefined && !COLOR_SCHEMES.has(opts.colorScheme)) {
    process.stderr.write(`invalid --color-scheme value: ${opts.colorScheme} (expected light or dark)\n${USAGE}\n`);
    return 2;
  }

  let deadlineMs;
  if (opts.deadlineMs !== undefined) {
    deadlineMs = Number(opts.deadlineMs);
    if (!Number.isInteger(deadlineMs) || deadlineMs <= 0) {
      process.stderr.write(`invalid --deadline-ms value: ${opts.deadlineMs} (expected a positive integer)\n${USAGE}\n`);
      return 2;
    }
  }

  const viewport = normalizeViewport(opts.viewport === undefined ? 'desktop' : opts.viewport);
  if (!viewport) {
    process.stderr.write(`invalid --viewport value: ${opts.viewport}\n${USAGE}\n`);
    return 2;
  }

  if (opts.steps !== undefined && opts.stepsJson !== undefined) {
    process.stderr.write(`use either --steps <file> or --steps-json <json>, not both\n${USAGE}\n`);
    return 2;
  }

  // Both step forms are only parsed here; the array/length validation is capturePage's
  // (capture_args_invalid → exit 3), the same rule for the file and the inline form.
  let steps;
  if (opts.steps !== undefined) {
    try {
      steps = JSON.parse(fs.readFileSync(path.resolve(opts.steps), 'utf8'));
    } catch (error) {
      process.stderr.write(`could not read --steps ${opts.steps}: ${error.message}\n${USAGE}\n`);
      return 2;
    }
  } else if (opts.stepsJson !== undefined) {
    try {
      steps = JSON.parse(opts.stepsJson);
    } catch (error) {
      process.stderr.write(`could not parse --steps-json: ${error.message}\n${USAGE}\n`);
      return 2;
    }
  }

  const port = intFlag('CTM_PORT', 3456);
  const sessionId = opts.session || null;

  const result = await capturePage({
    url: opts.url,
    viewport,
    fullPage: !!opts.fullPage,
    waitFor: opts.waitFor,
    steps,
    colorScheme: opts.colorScheme,
    outPath: opts.out ? path.resolve(opts.out) : undefined,
    sessionId,
    deadlineMs,
  });

  if (!result.ok) {
    if (opts.json) {
      writeJson({ ok: false, code: result.code, message: result.message, fix: result.fix || null });
    } else {
      process.stderr.write(`${result.code}: ${result.message}${result.fix ? ` Fix: ${result.fix}` : ''}\n`);
    }
    if (result.code === 'local_browser_missing') {
      reportNeed(port, { code: result.code, message: result.message, fix: result.fix, source: 'cli', sessionId });
    }
    return 3;
  }

  reportNeed(port, { ok: true, source: 'cli' });
  if (opts.json) {
    writeJson({
      ok: true,
      path: path.resolve(result.path),
      width: result.width,
      height: result.height,
      deviceScaleFactor: result.deviceScaleFactor,
      bytes: result.bytes,
      browser: { path: result.browser.path, source: result.browser.source },
      sandbox: result.sandbox !== false,
    });
  } else {
    const kb = (result.bytes / 1024).toFixed(1);
    process.stdout.write(`saved: ${path.resolve(result.path)} (${result.width}x${result.height}@${result.deviceScaleFactor}, ${kb} KB)\n`);
  }
  return 0;
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((error) => {
    process.stderr.write(`ctm-screenshot failed: ${error && error.stack ? error.stack : error}\n`);
    process.exitCode = 3;
  });
