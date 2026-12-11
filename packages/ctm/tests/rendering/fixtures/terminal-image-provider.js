'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

function createTerminalImageProviderFixture(options = {}) {
  const config = {
    provider: options.provider === 'claude' ? 'claude' : 'codex',
    startOrdinal: Math.max(0, Number(options.startOrdinal || 0)),
    ackDelayMs: Math.max(0, Number(options.ackDelayMs || 0)),
    neverToken: options.neverToken === true,
    dropImageCount: Math.max(0, Number(options.dropImageCount || 0)),
    emptyAfterImageMs: Math.max(0, Number(options.emptyAfterImageMs || 0)),
    startsInMenu: options.startsInMenu === true,
  };
  const file = path.join(os.tmpdir(), `ctm-terminal-image-${config.provider}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.js`);
  const source = `#!/usr/bin/env node
'use strict';
const config = ${JSON.stringify(config)};
const marker = config.provider === 'claude' ? '\u276f' : '\u203a';
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
let ordinal = config.startOrdinal;
let input = '';
let menu = config.startsInMenu;
function redraw() { process.stdout.write('\\r\\u001b[2K' + marker + ' ' + input); }
function submit() {
  process.stdout.write('\\r\\nSUBMITTED:' + input + '\\r\\n');
  input = '';
  redraw();
}
function consumePlain(value) {
  for (const ch of value) {
    if (ch === '\\u0003') process.exit(0);
    if (menu) {
      if (ch === 'y' || ch === 'Y' || ch === '\\r') {
        menu = false;
        process.stdout.write('\\x1b[2J\\x1b[HMENU_DISMISSED\\r\\n');
        redraw();
      }
      continue;
    }
    if (ch === '\\u0015') {
      input = '';
      redraw();
      continue;
    }
    if (ch === '\\r' || ch === '\\n') { submit(); continue; }
    if (ch === '\\u007f' || ch === '\\b') {
      input = input.replace(/(?:\\[Image #\\d+\\]|.)$/, '');
      redraw();
      continue;
    }
    if (ch >= ' ') { input += ch; redraw(); }
  }
}
function consumeBracketedPaste(value) {
  input += value;
  redraw();
}
function isImagePath(value) {
  const candidate = String(value || '').trim();
  return candidate.startsWith('/') &&
    /\\.(?:png|jpe?g|gif|webp|heic|heif|avif)$/i.test(candidate) &&
    !/[\\r\\n]/.test(candidate);
}
function acceptImage(rawPath) {
  if (config.dropImageCount > 0) {
    config.dropImageCount -= 1;
    input += rawPath;
    redraw();
    setTimeout(() => { input = ''; redraw(); }, config.emptyAfterImageMs);
    return;
  }
  if (config.neverToken) {
    input += rawPath;
    redraw();
    return;
  }
  const label = '[Image #' + (++ordinal) + ']';
  setTimeout(() => { input += label; redraw(); }, config.ackDelayMs);
}
process.stdout.write('IMAGE_PROVIDER_READY:' + config.provider + '\\r\\n');
if (menu) process.stdout.write('APPROVAL_MENU\\r\\nDo you want to proceed?\\r\\n  1. Yes\\r\\n  2. No\\r\\n');
else redraw();
let pendingInput = '';
const pasteOpen = '\\u001b[200~';
const pasteClose = '\\u001b[201~';
process.stdin.on('data', chunk => {
  pendingInput += chunk.toString('utf8');
  while (pendingInput) {
    const openIndex = pendingInput.indexOf(pasteOpen);
    if (openIndex < 0) {
      let retained = 0;
      for (let size = 1; size < pasteOpen.length && size <= pendingInput.length; size += 1) {
        if (pasteOpen.startsWith(pendingInput.slice(-size))) retained = size;
      }
      consumePlain(pendingInput.slice(0, pendingInput.length - retained));
      pendingInput = pendingInput.slice(pendingInput.length - retained);
      return;
    }
    if (openIndex > 0) consumePlain(pendingInput.slice(0, openIndex));
    const closeIndex = pendingInput.indexOf(pasteClose, openIndex + pasteOpen.length);
    if (closeIndex < 0) {
      pendingInput = pendingInput.slice(openIndex);
      return;
    }
    const payload = pendingInput.slice(openIndex + pasteOpen.length, closeIndex);
    if (!menu) {
      if (isImagePath(payload)) acceptImage(payload);
      else consumeBracketedPaste(payload);
    }
    pendingInput = pendingInput.slice(closeIndex + pasteClose.length);
  }
});
process.on('SIGWINCH', () => { if (!menu) redraw(); });
setInterval(() => {}, 60000);
`;
  fs.writeFileSync(file, source, 'utf8');
  fs.chmodSync(file, 0o755);
  return {
    file,
    cleanup() { try { fs.unlinkSync(file); } catch {} },
  };
}

module.exports = { createTerminalImageProviderFixture };
