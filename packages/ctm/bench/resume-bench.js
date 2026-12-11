#!/usr/bin/env node
'use strict';

// Manual bare-CLI resume benchmark. It never submits a prompt: after the composer
// appears it types the inert probe "zq", measures the echo, and exits with Ctrl-C.

const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const pty = require('node-pty');

const [cwdArg, commandArg, ...args] = process.argv.slice(2);
const cwd = path.resolve(String(cwdArg || ''));
const command = String(commandArg || '');
if (!cwdArg || !command || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
  console.error('usage: node bench/resume-bench.js <cwd> <claude|codex> <resume args...>');
  process.exit(2);
}
if (!process.env.CLAUDE_CODE_CHILD_SESSION) {
  console.error('refusing: run from a Claude child-session environment so transcript persistence is disabled');
  process.exit(2);
}

const provider = path.basename(command).toLowerCase().includes('codex') ? 'codex' : 'claude';
const startedAt = performance.now();
const result = {
  provider,
  firstByteMs: -1,
  tuiPaintMs: -1,
  composerMs: -1,
  echoProbeMs: -1,
  bytes: 0,
  outcome: 'timeout',
};
let tail = '';
let probeStartedAt = 0;
let probeSent = false;
let finished = false;

const child = pty.spawn(command, args, {
  cwd,
  cols: 160,
  rows: 50,
  env: { ...process.env, TERM: process.env.TERM || 'xterm-256color' },
});

function elapsed() {
  return Math.max(0, Math.round(performance.now() - startedAt));
}

function finish(outcome) {
  if (finished) return;
  finished = true;
  result.outcome = outcome;
  try { child.write('\x03'); } catch {}
  setTimeout(() => {
    try { child.kill(); } catch {}
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exit(outcome === 'echoed' ? 0 : 1);
  }, 120).unref();
}

function composerVisible(text) {
  if (provider === 'codex') {
    const prompt = /(?:^|\n)\s*(?:›|❯|>)\s*(?:Implement\s+\{feature\}|Use \/skills|@filename|\S)/i.test(text);
    const footer = /\b(?:gpt|codex|claude|gemini)[\w.+-]*\b[^\n]*(?:[·-]\s*(?:~|\/)|x?high|medium|low)/i.test(text);
    return prompt && footer;
  }
  const prompt = /(?:^|\n)[^\n]*(?:›|❯|>)[^\n]*(?:\n|$)/u.test(text)
    || /[─━═]+\s*(?:›|❯|>)\s*[─━═]+/u.test(text);
  const footer = /\?\s+for\s+shortcuts|(?:accept edits|auto mode)\s+on/i.test(text);
  return prompt && footer;
}

child.onData((data) => {
  const now = elapsed();
  const chunk = String(data || '');
  result.bytes += Buffer.byteLength(chunk);
  if (result.firstByteMs < 0 && chunk.length) result.firstByteMs = now;
  if (result.tuiPaintMs < 0 && (
    /\x1b\[\?1049h|\x1b\[2J|\x1b\[\?2026h|\x1b\[\d+;\d+H/.test(chunk)
  )) result.tuiPaintMs = now;
  tail = (tail + chunk).slice(-16_384);
  if (result.composerMs < 0 && composerVisible(tail)) {
    result.composerMs = now;
    probeStartedAt = performance.now();
    probeSent = true;
    child.write('zq');
    return;
  }
  if (probeSent && /zq/.test(tail.slice(-512))) {
    result.echoProbeMs = Math.max(0, Math.round(performance.now() - probeStartedAt));
    finish('echoed');
  }
});

child.onExit(() => finish(probeSent ? 'exited-before-echo' : 'exited-before-composer'));
setTimeout(() => finish('timeout'), Math.max(10_000, Number(process.env.CTM_RESUME_BENCH_TIMEOUT_MS) || 120_000));
