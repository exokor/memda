'use strict';

// Codex wraps every URL character in its own OSC 8 hyperlink. xterm.js gives a link cell an implied
// underline (isUnderline() === 1) that serialize()/the cell codec flatten into a permanent SGR 4.
// CTM ignores OSC 8 on both sides: the server mirror (headless-term-service getOrCreate) and the
// browser terminal (runtime-15.js _installTerminalRestoreParserGuards).

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const svc = require('../lib/headless-term-service');
const { canonicalCellFromXterm } = require('../public/js/state-sync-cell-codec');

const ids = [];
svc.bindHeadlessTerminalService({ postMessage: () => {} });

test.after(async () => {
  for (const id of ids) await svc.handleMessage({ type: 'destroy', sessionId: id });
});

const ENCODINGS = {
  'BEL terminator': ['\x1b]8;;https://x.io/a\x07', '\x1b]8;;\x07'],
  'ST terminator': ['\x1b]8;;https://x.io/a\x1b\\', '\x1b]8;;\x1b\\'],
  'id= param': ['\x1b]8;id=abc;https://x.io/a\x07', '\x1b]8;;\x07'],
};

function feedAndRead(name, open, close) {
  const id = `osc8-${name.replace(/\W+/g, '-')}`;
  ids.push(id);
  const entry = svc.getOrCreate(id, 40, 5);
  const input = `ab ${open}h${close}${open}t${close} \x1b[4mU\x1b[0m`;
  return new Promise((resolve) => entry.term.write(input, () => resolve(entry)));
}

for (const [name, [open, close]] of Object.entries(ENCODINGS)) {
  test(`mirror ignores OSC 8 link underline (${name})`, async () => {
    const entry = await feedAndRead(name, open, close);
    const line = entry.term.buffer.active.getLine(0);
    assert.equal(line.translateToString(true), 'ab ht U');
    for (const x of [3, 4]) {
      const cell = line.getCell(x);
      assert.equal(cell.isUnderline(), 0, `cell ${x} must not be underlined`);
      assert.equal(canonicalCellFromXterm(cell)[9], 0, `cell ${x} codec underline field`);
    }
    const control = line.getCell(6);
    assert.equal(control.getChars(), 'U');
    assert.equal(control.isUnderline(), 1, 'a real SGR 4 cell stays underlined');
    assert.equal(canonicalCellFromXterm(control)[9], 1);
    const serialized = entry.serialize.serialize({ scrollback: 0 });
    assert.ok(serialized.includes('ab ht '), `link text must be unstyled: ${JSON.stringify(serialized)}`);
    assert.equal(serialized.split('\x1b[4m').length - 1, 1, 'only the control cell is underlined');
  });
}

test('browser terminal registers a guarded OSC 8 handler that consumes the sequence', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-15.js'), 'utf8')
  + fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-15-b.js'), 'utf8');
  const extract = (name) => {
    const start = source.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `${name} is missing`);
    let depth = 0;
    for (let i = source.indexOf('{', start); i < source.length; i += 1) {
      if (source[i] === '{') depth += 1;
      else if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1);
    }
    throw new Error(`unterminated ${name}`);
  };
  const osc = new Map();
  const disposed = [];
  const reg = (kind) => (id, fn) => {
    if (kind === 'osc') osc.set(id, fn);
    return { dispose: () => disposed.push(`${kind}:${JSON.stringify(id)}`) };
  };
  const parser = {
    registerOscHandler: reg('osc'), registerCsiHandler: reg('csi'),
    registerEscHandler: reg('esc'), registerDcsHandler: reg('dcs'),
  };
  const sandbox = { window: {}, send: () => {}, _invalidatePromptAnchorsForReset: () => {} };
  vm.createContext(sandbox);
  vm.runInContext(
    // The install also registers the ?h focus-report mark and the document
    // focus/blur listener (no `document` in this realm, so the listener install is a no-op).
    'let _focusReportDomMark = null; let _focusReportDomListenerInstalled = false;\n' +
    ['_expireFocusReportMark', '_installFocusReportDomListener', '_paramsEnableFocusReporting'].map(extract).join('\n') + '\n' +
    `${extract('guardParserHandler')}\n${extract('_installTerminalRestoreParserGuards')}\n` +
    'this.install = _installTerminalRestoreParserGuards;', sandbox);
  const s = { _id: 'x', term: { parser } };
  sandbox.install(s);
  assert.equal(s._terminalRestoreParserGuardsInstalled, true);
  assert.equal(typeof osc.get(8), 'function', 'OSC 8 handler must be registered');
  assert.equal(osc.get(8)('id=abc;https://x.io/a'), true);
  assert.equal(osc.get(8)(';'), true);
  s._terminalRestoreParserGuardDisposables.forEach((d) => d.dispose());
  assert.ok(disposed.includes('osc:8'), 'OSC 8 disposable is in the guard disposables list');
});
