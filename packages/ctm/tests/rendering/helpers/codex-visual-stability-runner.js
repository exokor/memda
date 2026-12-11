'use strict';

// Moved verbatim from scenarios/codex-skill-typing-visual-stability.spec.js (size-frozen spec).
const fs = require('fs');
const os = require('os');
const path = require('path');

function jsString(value) {
  return JSON.stringify(String(value || ''));
}

function writeCodexVisualStabilityRunner(prefix, opts = {}) {
  const runner = path.join(os.tmpdir(), `${prefix}-${process.pid}-${Date.now()}.js`);
  const redrawDelayMs = Number.isFinite(opts.redrawDelayMs) ? Math.max(0, Number(opts.redrawDelayMs)) : 8;
  const acceptSkillOnTab = !!opts.acceptSkillOnTab;
  const initialInput = String(opts.initialInput || '');
  // When a gate path is given, the debounced redraw waits on that file instead of on the
  // clock, so "before the redraw" is a state the test controls rather than a 450/1600 ms window.
  const redrawGateFile = typeof opts.redrawGateFile === 'string' && opts.redrawGateFile ? opts.redrawGateFile : '';
  fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
${redrawGateFile ? "const fs = require('fs');\nconst path = require('path');\n" : ''}let input = ${jsString(initialInput)};
let redrawTimer = null;
${redrawGateFile ? 'let redrawGateWatcher = null;\n' : ''}const acceptSkillOnTab = ${acceptSkillOnTab ? 'true' : 'false'};
function write(data) { process.stdout.write(data); }
function row(line, text) { write('\\x1b[' + line + ';1H\\x1b[2K' + text); }
function heavyPad(count) {
  const pad = ' '.repeat(280);
  for (let i = 0; i < count; i += 1) row(24 + (i % 10), pad);
}
function redraw() {
  write('\\x1b[?2026h');
  write('\\x1b[2J\\x1b[3J\\x1b[H');
  write('Use /skills to list available skills\\r\\n\\r\\n');
  write('gpt-5.5 xhigh fast · ~/ws/project/.claude/worktrees/evaluation\\r\\n\\r\\n');
  row(18, '› ' + input);
  const hasDollar = input.includes('$');
  const exactFirst = input.startsWith('$demo-skill ');
  const afterFirst = exactFirst ? input.slice('$demo-skill '.length) : '';
  const showPicker = hasDollar && (!exactFirst || afterFirst.includes('$'));
  if (showPicker) {
    row(20, 'SKILLS');
    row(21, '  $demo-skill       114x  codex');
    row(22, '  $ctm-session        25x  codex');
    row(23, '  $ctm-render-test    10x  codex');
    row(34, 'Press enter to insert or esc to close');
    heavyPad(160);
    row(18, '› ' + input);
  } else if (input) {
    row(20, 'gpt-5.5 xhigh fast · ~/ws/project/.claude/worktrees/evaluation');
    heavyPad(hasDollar ? 220 : 180);
    row(18, '› ' + input);
  }
  write('\\x1b[18;' + (3 + input.length) + 'H');
  write('\\x1b[?2026l');
}
${redrawGateFile ? `function redrawWhenGateOpen() {
  const gate = ${jsString(redrawGateFile)};
  if (fs.existsSync(gate)) { redraw(); return; }
  if (redrawGateWatcher) return;
  redrawGateWatcher = fs.watch(path.dirname(gate), (eventType, filename) => {
    if (String(filename) !== path.basename(gate)) return;
    if (!fs.existsSync(gate)) return;
    redrawGateWatcher.close();
    redrawGateWatcher = null;
    redraw();
  });
  // The gate may have appeared between the existsSync check above and the watcher starting.
  if (fs.existsSync(gate)) { redrawGateWatcher.close(); redrawGateWatcher = null; redraw(); }
}
` : ''}write('CODEX_VISUAL_STABILITY_READY\\r\\n');
if (input) write('› ' + input);
else write('› ');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', (chunk) => {
  for (const ch of chunk.toString('utf8')) {
    if (ch === '\\u0003') process.exit(0);
    if (ch === '\\r' || ch === '\\n') {
      input = '';
      write('\\r\\nSUBMITTED\\r\\n› ');
    } else if (ch === '\\u007f' || ch === '\\b') {
      input = input.slice(0, -1);
    } else if (ch === '\\t') {
      if (acceptSkillOnTab && /^\\$h(?:i(?:g(?:h(?:-a(?:g(?:e(?:n(?:c(?:y)?)?)?)?)?)?)?)?)?$/.test(input)) {
        input = '$demo-skill ';
      }
    } else if (ch >= ' ') {
      input += ch;
    }
  }
  clearTimeout(redrawTimer);
  redrawTimer = setTimeout(${redrawGateFile ? 'redrawWhenGateOpen' : 'redraw'}, ${redrawDelayMs});
});
setInterval(() => {}, 60000);
`, 'utf8');
  fs.chmodSync(runner, 0o755);
  return runner;
}

module.exports = { jsString, writeCodexVisualStabilityRunner };
