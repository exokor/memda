#!/usr/bin/env node
'use strict';
// Capture raw PTY bytes from a child process for use as a rendering test
// fixture. Used when the desired sequence isn't already in scrollback_log.
//
// Usage:
//   node bin/capture-pty.js --out fixture.bin [--cols 120] [--rows 40] \
//     [--timing] [--sanitize-printable] [--max-bytes N] -- <cmd> [args...]
//
// --sanitize-printable preserves C0 controls and ANSI sequence bytes while
// replacing display text byte-for-byte. It also writes <out>.capture.json with
// originalSha256 and sanitizedSha256 provenance.
//
// --replace FROM=TO (repeatable) is a literal, same-BYTE-length replacement applied to the
// captured bytes before they are written (a different length is an error: byte offsets and
// chunk boundaries never move). --in <file> processes an existing raw capture (plus its chunk
// list, --chunks or <in>.chunks.jsonl) instead of spawning a child, so a recording can be
// re-sanitized without re-running a CLI. `--help` prints the usage and the capture commands
// used for tests/rendering/fixtures/real-alt/.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

function parseArgs(argv) {
  const out = {
    _: [],
    cols: 120,
    rows: 40,
    maxBytes: 100000,
    timing: false,
    sanitizePrintable: false,
    replace: [],
    help: false,
    inPath: null,
    chunksPath: null,
  };
  let dashSeen = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (dashSeen) { out._.push(a); continue; }
    if (a === '--') { dashSeen = true; continue; }
    if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--timing') out.timing = true;
    else if (a === '--sanitize-printable') out.sanitizePrintable = true;
    else if (a.startsWith('--cols')) out.cols = parseInt(a.includes('=') ? a.split('=')[1] : argv[++i], 10);
    else if (a.startsWith('--rows')) out.rows = parseInt(a.includes('=') ? a.split('=')[1] : argv[++i], 10);
    else if (a.startsWith('--max-bytes')) out.maxBytes = parseInt(a.includes('=') ? a.split('=')[1] : argv[++i], 10);
    else if (a.startsWith('--out')) out.outPath = a.includes('=') ? a.split('=')[1] : argv[++i];
    else if (a === '--replace' || a.startsWith('--replace=')) {
      out.replace.push(parseReplace(a === '--replace' ? argv[++i] : a.slice('--replace='.length)));
    }
    else if (a === '--in' || a.startsWith('--in=')) out.inPath = a === '--in' ? argv[++i] : a.slice('--in='.length);
    else if (a === '--chunks' || a.startsWith('--chunks=')) out.chunksPath = a === '--chunks' ? argv[++i] : a.slice('--chunks='.length);
    else throw new Error(`unknown option: ${a}`);
  }
  return out;
}

// `FROM=TO`: split on the FIRST '=', so FROM never contains one. Both sides are compared in UTF-8
// bytes: a byte offset in the recording must never move.
function parseReplace(spec) {
  const text = String(spec === undefined ? '' : spec);
  const eq = text.indexOf('=');
  if (eq <= 0) throw new Error(`--replace expects FROM=TO with a non-empty FROM: ${text.length ? '[redacted]' : '(missing)'}`);
  const from = text.slice(0, eq);
  const to = text.slice(eq + 1);
  if (Buffer.byteLength(from, 'utf8') !== Buffer.byteLength(to, 'utf8')) {
    throw new Error(`--replace needs the same byte length on both sides (${Buffer.byteLength(from, 'utf8')} vs ${Buffer.byteLength(to, 'utf8')})`);
  }
  return { from, to };
}

// Literal, same-byte-length replacement of every occurrence, in the order given. Returns the new
// bytes and how many occurrences each pair replaced (never the strings themselves).
function applyReplacements(input, pairs) {
  const output = Buffer.from(input);
  const counts = [];
  for (const { from, to } of pairs) {
    const f = Buffer.from(from, 'utf8');
    const t = Buffer.from(to, 'utf8');
    if (f.length === 0) throw new Error('--replace FROM must not be empty');
    if (f.length !== t.length) throw new Error(`--replace needs the same byte length on both sides (${f.length} vs ${t.length})`);
    let count = 0;
    for (let at = output.indexOf(f); at >= 0; at = output.indexOf(f, at + f.length)) {
      t.copy(output, at);
      count += 1;
    }
    counts.push(count);
  }
  return { output, counts };
}

// One line per PTY read, {"t": <ms since start>, "n": <bytes>}, as written by the experiment capture
// script; also accepts the timing array this tool writes ({offset, length, delayMs[, t]}).
function parseChunkList(text) {
  const trimmed = String(text).trim();
  if (!trimmed) return [];
  const entries = trimmed.startsWith('[')
    ? JSON.parse(trimmed)
    : trimmed.split('\n').map((line) => JSON.parse(line));
  let clock = 0;
  return entries.map((entry) => {
    const n = entry.n !== undefined ? entry.n : entry.length;
    if (!Number.isInteger(n) || n < 0) throw new Error('chunk list entry without a byte count');
    let t = entry.t;
    if (t === undefined) { clock += Number(entry.delayMs) || 0; t = clock; } else clock = t;
    return { t, n };
  });
}

// The timing-file format bin/capture-pty.js --timing writes ({offset, length, delayMs}), plus `t`
// (ms since the start of the capture) so a re-sanitized recording keeps every read's t and n.
function timingFromChunks(chunks) {
  let offset = 0;
  let prev = 0;
  return chunks.map(({ t, n }) => {
    const entry = { offset, length: n, delayMs: t - prev, t };
    offset += n;
    prev = t;
    return entry;
  });
}

const HELP_TEXT = [
  'capture-pty.js: capture raw PTY bytes from a child process for use as a rendering fixture.',
  '',
  'usage:',
  '  node bin/capture-pty.js --out fixture.bin [--cols 120] [--rows 40] [--timing]',
  '       [--sanitize-printable] [--replace FROM=TO ...] [--max-bytes N] -- <cmd> [args...]',
  '  node bin/capture-pty.js --in raw.bin [--chunks raw.chunks.jsonl] --out fixture.bin',
  '       [--timing] [--replace FROM=TO ...]        (re-process a raw capture; no child is spawned)',
  '',
  'options:',
  '  --replace FROM=TO   literal replacement applied to the captured bytes before writing; repeatable.',
  '                      FROM and TO must have the SAME BYTE LENGTH (a different length is an error), so',
  '                      byte offsets and chunk boundaries never move. Replacements run in the order given.',
  '  --in <file>         process an existing raw capture instead of spawning a child. Its chunk list is',
  '                      --chunks <file> or <file without .bin>.chunks.jsonl (one {"t": ms, "n": bytes} per read).',
  '  --timing            also write <out>.timing.json: [{offset, length, delayMs, t}] per PTY read.',
  '  --sanitize-printable  replace every printable payload byte (controls and escape sequences stay).',
  '  --max-bytes N       stop a live capture after N bytes (default 100000).',
  '  --help              this text.',
  '',
  'A recording MUST be sanitized with --replace (or --sanitize-printable) before it is committed: raw',
  'captures hold home and temp paths, session ids, account or plan names and usage notices. Find every',
  'private string by replaying the recording through @xterm/headless at its real chunking, not only by',
  'grepping bytes: a path can be split by escape sequences and painted in pieces.',
  '',
  'capture commands for tests/rendering/fixtures/real-alt/ (120x40, run in an empty non-private',
  'directory; prompt: the integers 1 to 160, one per line):',
  '',
  '  Claude Code fullscreen (settings "tui": "fullscreen"):',
  '    node bin/capture-pty.js --out claude-fullscreen.raw.bin --cols 120 --rows 40 --max-bytes 200000 --timing \\',
  "      -- claude --model haiku 'Reply with the integers 1 through 160, one per line, as plain text and nothing else. Do not use any tools.'",
  '',
  '  Codex default (alternate screen):',
  '    node bin/capture-pty.js --out codex-default.raw.bin --cols 120 --rows 40 --max-bytes 200000 --timing \\',
  "      -- codex 'Reply with the integers 1 through 160, one per line, as plain text and nothing else. Do not run any commands.'",
  '',
  'then sanitize each without re-running the CLI:',
  '    node bin/capture-pty.js --in claude-fullscreen.raw.bin --out claude-fullscreen.bin --timing --replace FROM=TO ...',
  '',
].join('\n');

function sanitizedByte(byte, index) {
  if (byte === 0x20) return byte;
  return 0x61 + (index % 26);
}

function sanitizePrintablePty(input) {
  const source = Buffer.from(input);
  const output = Buffer.from(source);
  let textIndex = 0;
  for (let i = 0; i < source.length;) {
    const byte = source[i];
    if (byte === 0x1b && i + 1 < source.length) {
      const introducer = source[i + 1];
      if (introducer === 0x5b) {
        i += 2;
        while (i < source.length) {
          const current = source[i++];
          if (current >= 0x40 && current <= 0x7e) break;
        }
        continue;
      }
      if (introducer === 0x5d) {
        i += 2;
        let payloadStarted = source[i] === 0x6c || source[i] === 0x4c;
        if (payloadStarted) i += 1;
        while (i < source.length) {
          if (source[i] === 0x07) { i += 1; break; }
          if (source[i] === 0x1b && source[i + 1] === 0x5c) { i += 2; break; }
          if (payloadStarted && source[i] >= 0x20 && source[i] !== 0x7f) {
            output[i] = sanitizedByte(source[i], textIndex++);
          }
          if (source[i] === 0x3b) payloadStarted = true;
          i += 1;
        }
        continue;
      }
      i += Math.min(2, source.length - i);
      continue;
    }
    if (byte >= 0x20 && byte !== 0x7f) output[i] = sanitizedByte(byte, textIndex++);
    i += 1;
  }
  return output;
}

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function signalExitCode(signal) {
  return 128 + ({ SIGHUP: 1, SIGINT: 2, SIGTERM: 15 }[signal] || 1);
}

// --in: re-process an existing raw capture (no child, no PTY). Returns the exit code.
function processExisting(opts) {
  try {
    const original = fs.readFileSync(opts.inPath);
    let chunks = null;
    const chunksPath = opts.chunksPath || opts.inPath.replace(/\.[^./\\]*$/, '') + '.chunks.jsonl';
    if (opts.chunksPath || opts.timing) {
      chunks = parseChunkList(fs.readFileSync(chunksPath, 'utf8'));
      const listed = chunks.reduce((sum, chunk) => sum + chunk.n, 0);
      if (listed !== original.length) throw new Error(`chunk list covers ${listed} bytes but the capture has ${original.length}`);
    }
    const replaced = applyReplacements(original, opts.replace);
    const result = opts.sanitizePrintable ? sanitizePrintablePty(replaced.output) : replaced.output;
    if (result.length !== original.length) throw new Error('output length differs from the input: refusing to write');
    fs.writeFileSync(opts.outPath, result);
    if (opts.timing) fs.writeFileSync(`${opts.outPath}.timing.json`, JSON.stringify(timingFromChunks(chunks)));
    const total = replaced.counts.reduce((sum, count) => sum + count, 0);
    console.error(`[capture-pty] wrote ${result.length} bytes -> ${opts.outPath}`
      + (opts.timing ? ` (+ ${chunks.length} timing entries)` : '')
      + ` (${replaced.counts.length} replacement rules, ${total} occurrences replaced)`);
    return 0;
  } catch (error) {
    console.error(error.stack || error.message || String(error));
    return 1;
  }
}

function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    console.error(error.message);
    process.exit(2);
  }
  if (opts.help) {
    process.stdout.write(HELP_TEXT);
    process.exit(0);
  }
  if (!opts.outPath || (!opts.inPath && opts._.length === 0)) {
    console.error('usage: capture-pty.js --out file.bin [--cols N] [--rows N] [--timing] [--sanitize-printable] [--replace FROM=TO ...] [--max-bytes N] -- <cmd> [args...]');
    console.error('       capture-pty.js --in raw.bin [--chunks raw.chunks.jsonl] --out file.bin [--timing] [--replace FROM=TO ...]');
    console.error('       capture-pty.js --help');
    process.exit(2);
  }
  if (opts.inPath) {
    process.exit(processExisting(opts));
  }

  let pty;
  try { pty = require('node-pty'); }
  catch { pty = require(path.join(__dirname, '..', '..', '..', 'node_modules', 'node-pty')); }
  pty = require('../lib/pty-exit-drain').withPtyExitDrain(pty); // Drain unread output before node-pty's exit destroy

  const [cmd, ...args] = opts._;
  let child = null;
  let out = null;
  let rawTempDir = null;
  let rawPath = opts.outPath;
  let finishing = false;
  let exiting = false;
  let cleaned = false;

  const closeRaw = () => {
    if (out === null) return;
    try { fs.closeSync(out); }
    catch (error) { console.warn(`[capture-pty] failed to close raw capture: ${error.message}`); }
    out = null;
  };
  const cleanupRaw = () => {
    if (cleaned) return;
    cleaned = true;
    closeRaw();
    if (rawTempDir) {
      try { fs.rmSync(rawTempDir, { recursive: true, force: true }); }
      catch (error) { console.warn(`[capture-pty] failed to remove private temp directory: ${error.message}`); }
    }
  };
  const stopChild = () => {
    try { child?.kill(); }
    catch (error) { console.warn(`[capture-pty] failed to stop child: ${error.message}`); }
  };
  const lifecycleHandlers = new Map();
  const removeLifecycleHandlers = () => {
    for (const [event, handler] of lifecycleHandlers) process.removeListener(event, handler);
    lifecycleHandlers.clear();
  };
  const exitAfterCleanup = (code, error) => {
    if (exiting) return;
    exiting = true;
    finishing = true;
    stopChild();
    cleanupRaw();
    removeLifecycleHandlers();
    if (error) console.error(error.stack || error.message || String(error));
    process.exit(code);
  };

  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    const handler = () => exitAfterCleanup(signalExitCode(signal));
    lifecycleHandlers.set(signal, handler);
    process.once(signal, handler);
  }
  const uncaughtHandler = (error) => exitAfterCleanup(1, error);
  const rejectionHandler = (error) => exitAfterCleanup(1, error);
  lifecycleHandlers.set('uncaughtException', uncaughtHandler);
  lifecycleHandlers.set('unhandledRejection', rejectionHandler);
  process.once('uncaughtException', uncaughtHandler);
  process.once('unhandledRejection', rejectionHandler);

  const privateRaw = opts.sanitizePrintable || opts.replace.length > 0;
  try {
    if (privateRaw) {
      rawTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-capture-'));
      fs.chmodSync(rawTempDir, 0o700);
      rawPath = path.join(rawTempDir, 'capture.raw');
      out = fs.openSync(rawPath, 'wx', 0o600);
      fs.chmodSync(rawPath, 0o600);
    } else {
      out = fs.openSync(rawPath, 'w');
    }
    child = pty.spawn(cmd, args, {
      cols: opts.cols,
      rows: opts.rows,
      cwd: process.cwd(),
      env: { ...process.env, TERM: 'xterm-256color' },
    });
  } catch (error) {
    exitAfterCleanup(1, error);
    return;
  }

  const timing = opts.timing ? [] : null;
  let total = 0;
  let lastTs = Date.now();

  child.onData((data) => {
    if (total >= opts.maxBytes) return;
    const buf = Buffer.from(data, 'utf8');
    const fit = Math.min(buf.length, opts.maxBytes - total);
    fs.writeSync(out, buf, 0, fit);
    if (timing) {
      const now = Date.now();
      timing.push({ offset: total, length: fit, delayMs: now - lastTs });
      lastTs = now;
    }
    total += fit;
    if (total >= opts.maxBytes) {
      console.error(`[capture-pty] reached max-bytes=${opts.maxBytes}, stopping child`);
      try { child.kill(); }
      catch (error) { console.warn(`[capture-pty] failed to stop capped capture: ${error.message}`); }
    }
  });

  child.onExit(({ exitCode }) => {
    if (finishing) return;
    finishing = true;
    closeRaw();
    let provenance = null;
    let replacedCount = null;
    let finalExitCode = exitCode || 0;
    try {
      if (privateRaw) {
        const original = fs.readFileSync(rawPath);
        const replaced = applyReplacements(original, opts.replace);
        const sanitized = opts.sanitizePrintable ? sanitizePrintablePty(replaced.output) : replaced.output;
        fs.writeFileSync(opts.outPath, sanitized);
        replacedCount = replaced.counts.reduce((sum, count) => sum + count, 0);
        if (opts.sanitizePrintable) {
          provenance = {
            originalSha256: sha256(original),
            sanitizedSha256: sha256(sanitized),
            bytes: sanitized.length,
            cols: opts.cols,
            rows: opts.rows,
            command: path.basename(cmd),
            toolKind: path.basename(cmd),
            argCount: args.length,
            arguments: '[redacted]',
          };
          fs.writeFileSync(`${opts.outPath}.capture.json`, JSON.stringify(provenance, null, 2) + '\n');
        }
      }
      if (timing) fs.writeFileSync(`${opts.outPath}.timing.json`, JSON.stringify(timing));
    } catch (error) {
      finalExitCode = 1;
      console.error(error.stack || error.message || String(error));
    } finally {
      cleanupRaw();
      removeLifecycleHandlers();
    }
    console.error(`[capture-pty] wrote ${total} bytes -> ${opts.outPath}`
      + (timing ? ` (+ ${timing.length} timing entries)` : '')
      + (provenance ? ' (sanitized)' : '')
      + (replacedCount !== null ? ` (${opts.replace.length} replacement rules, ${replacedCount} occurrences replaced)` : ''));
    process.exit(finalExitCode);
  });

  process.stdin.setRawMode?.(true);
  process.stdin.resume();
  process.stdin.on('data', (data) => {
    try { child.write(data.toString()); }
    catch (error) { console.warn(`[capture-pty] failed to forward stdin: ${error.message}`); }
  });
  child.onData((data) => process.stdout.write(data));
}

module.exports = {
  parseArgs,
  sanitizePrintablePty,
  applyReplacements,
  parseChunkList,
  timingFromChunks,
  HELP_TEXT,
};

if (require.main === module) main();
