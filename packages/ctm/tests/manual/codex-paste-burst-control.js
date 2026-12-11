#!/usr/bin/env node
// Provider-side control: drives a REAL, bare Codex CLI (no CTM in the loop) through
// paste-image -> type ", " -> type a short sample phrase and prints the composer at each step.
// Proves the 2-byte ", " chunk Codex renders once, in order, is NOT the source of any
// duplicate/late byte -- so a stray/duplicated ", " seen through CTM is CTM's deferred-input
// buffer, not Codex. Needs an authenticated `codex` CLI on PATH; not run by any gate.
//
// `pending-char [gapMs=5]` folds in an earlier scratch probe
// -- types ONE fast ASCII char (Codex holds it for flicker-suppression, RetainFirstChar),
// waits gapMs, then sends the bracketed image paste (handle_paste ->
// clear_after_explicit_paste, which discards the held char with no rescue). This measures
// candidate (ii) -- the Codex-side loss mechanism -- directly against the installed binary;
// it does not touch CTM at all. Blocked at run time until the Codex CLI is signed in
// (~/.codex/auth.json); not run by any gate.
'use strict';
const path = require('node:path');
const CTM = path.resolve(__dirname, '../..');
const MODES = ['chunk', 'split', 'pending-char'];
const USAGE = [
  'Usage: node tests/manual/codex-paste-burst-control.js <mode> [args]',
  '',
  'Modes:',
  '  chunk                    write ", " as one chunk after the image paste (default)',
  '  split                    write "," then " " 120ms apart after the image paste',
  '  pending-char [gapMs=5]    write "," then, after gapMs, the bracketed image paste;',
  '                            prints "RESULT: comma SURVIVED|LOST at gap=<ms>"',
  '',
  'Env: CODEX_BIN (default "codex" on PATH)',
].join('\n');
const mode = process.argv[2] || 'chunk';
if (mode === '--help' || mode === '-h') { console.log(USAGE); process.exit(0); }
if (!MODES.includes(mode)) { console.error(USAGE); process.exit(2); }
const pty = require(CTM + '/node_modules/node-pty');
const { Terminal } = require(CTM + '/node_modules/@xterm/headless');
// Sandbox env + login tripwire for the bare codex PTY below.
const { buildSandboxCliEnv } = require('@memda/shared/sandbox-cli-env');
const { attachToPty } = require('../../lib/login-tripwire');
const cwd = __dirname;
const img = cwd + '/shot.png';
const cols = 160, rows = 40;
const term = new Terminal({ cols, rows, allowProposedApi: true, scrollback: 200 });
// PATH-resolved, not Homebrew-only -- this control's whole point is
// that "is it Codex or CTM?" takes 6 s on whatever machine is asking. Override with CODEX_BIN.
const p = pty.spawn(process.env.CODEX_BIN || 'codex', [], { name: 'xterm-256color', cwd, cols, rows, env: buildSandboxCliEnv({ baseEnv: { ...process.env, TERM: 'xterm-256color' } }) });
// An unsandboxed run that lands on a
// login screen must stop here, loudly, not be driven further.
attachToPty(p, { onTrip: (record) => { console.error(`LOGIN BLOCKED: ${record.id}`); process.exit(3); } });
let raw = '';
p.onData(d => { raw += d; term.write(d); });
const sleep = ms => new Promise(r => setTimeout(r, ms));
function screen() {
  const b = term.buffer.active; const out = [];
  for (let y = 0; y < rows; y++) { const l = b.getLine(y); const t = l ? l.translateToString(true) : ''; if (t.trim()) out.push(String(y).padStart(2) + '|' + t); }
  return out.join('\n') + `\n   cursor=(${b.cursorX},${b.cursorY})`;
}
function has(re) { return re.test(screen()); }
async function waitFor(re, ms) { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (has(re) && !has(/trust the contents/i)) return true; if (has(/trust the contents/i)) { p.write('\r'); await sleep(400); } await sleep(150); } return false; }
function dump(label) { console.log(`\n===== ${label} @${Date.now() - T0}ms =====\n` + screen()); }
const T0 = Date.now();
(async () => {
  const ready = await waitFor(/›|Ask Codex|shortcuts/i, 25000);
  dump('READY=' + ready);
  if (!ready) { p.kill(); process.exit(2); }
  await sleep(1500);
  if (has(/trust the contents/i)) { p.write('\r'); await sleep(300); }
  const ready2 = await waitFor(/Ask Codex|shortcuts/i, 20000);
  await sleep(600);
  dump('READY2=' + ready2);
  if (mode === 'pending-char') {
    const gapMs = Number(process.argv[3]) || 5;
    p.write(',');                          // one fast ASCII char -> RetainFirstChar (held, not rendered)
    await sleep(gapMs);
    p.write(`\x1b[200~${img}\x1b[201~`);   // bracketed paste -> handle_paste -> clear_after_explicit_paste
    await sleep(1200);
    dump(`after pending-char gap=${gapMs}ms + paste`);
    const survived = has(/,/);
    console.log(`RESULT: comma ${survived ? 'SURVIVED' : 'LOST'} at gap=${gapMs}`);
    p.write('\x03'); await sleep(250); p.write('\x03'); await sleep(500);
    try { p.kill(); } catch {}
    process.exit(0);
  }
  p.write(`\x1b[200~${img}\x1b[201~`);
  await sleep(1000);
  dump('A: after image path paste (+1000ms)');
  if (mode === 'chunk') { p.write(', '); }
  else { p.write(','); await sleep(120); p.write(' '); }
  await sleep(500);
  dump('B: after ", " (' + mode + ') +500ms');
  for (const ch of 'when I scroll up') { p.write(ch); await sleep(70); }
  await sleep(400);
  dump('C: after typing "when I scroll up"');
  p.write('\x1b[D');
  await sleep(400);
  dump('D: after Left arrow');
  if (process.argv[3] === 'enter') { p.write('\r'); await sleep(2500); dump('E: after Enter (+2500ms)'); }
  p.write('\x03'); await sleep(300); p.write('\x03'); await sleep(600);
  try { p.kill(); } catch {}
  process.exit(0);
})();
