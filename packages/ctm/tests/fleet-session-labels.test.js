'use strict';

// Two state-backed session lists (the Prompt Editor send-to-session dropdown and the ⌘K session
// palette) already hold box sessions from the WS `sessions` merge; they only gain the ◈ machine
// chip, and the dropdown's search text gains the machine name. Behavioural: the real functions are
// sliced out of the shipped sources and run against a minimal DOM stand-in.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { extractFunctionSource } = require('./helpers/source-slice');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/** A DOM element stand-in with exactly what the two builders touch. */
function fakeElement(tag) {
  const el = {
    tagName: String(tag).toUpperCase(),
    children: [],
    dataset: {},
    style: {},
    className: '',
    textContent: '',
    title: '',
    attributes: {},
    listeners: {},
    set innerHTML(value) { el._html = String(value); },
    get innerHTML() { return el._html || ''; },
    setAttribute(name, value) { el.attributes[name] = String(value); },
    addEventListener(type, fn) { el.listeners[type] = fn; },
    appendChild(child) { el.children.push(child); return child; },
    append(...children) { el.children.push(...children); },
    insertBefore(child, ref) {
      const at = el.children.indexOf(ref);
      if (at < 0) el.children.push(child); else el.children.splice(at, 0, child);
      return child;
    },
  };
  return el;
}

const fakeDocument = { createElement: (tag) => fakeElement(tag) };

/** The real chip builder (session-commands.js), bound to the fake document. */
function loadChipBuilder() {
  const src = read('public/js/core/session-commands.js');
  const parts = ['sessionMachineFacts', 'machineChipPresentation', '_machineRowId', 'machineSessionChipNode']
    .map((name) => extractFunctionSource(src, name).text);
  // eslint-disable-next-line no-new-func
  return new Function('document', `const MACHINE_HEALTH_UNREACHABLE = 'unreachable';\n${parts.join('\n')}\nreturn machineSessionChipNode;`)(fakeDocument);
}

function loadPromptBuilders(machineSessionChipNode) {
  const src = read('public/js/prompts.js');
  const parts = ['_sendSessionIcon', '_buildSendSessionItem', '_sendSessionSearchText']
    .map((name) => extractFunctionSource(src, name).text);
  // eslint-disable-next-line no-new-func
  const fakeWindow = { CtmAgentCommand: { detectAgentType: (cmd) => (String(cmd).includes('claude') ? 'claude' : 'shell') } };
  return new Function('document', 'window', 'machineSessionChipNode', `${parts.join('\n')}\nreturn { _buildSendSessionItem, _sendSessionSearchText };`)(
    fakeDocument, fakeWindow, machineSessionChipNode,
  );
}

const BOX_SESSION = { id: 'box-sess-1', label: 'distributed', pid: 42, cmd: 'claude', cwd: '/w', machine: 'example-box-1', machineName: 'Example Book', machineHealth: 'reachable' };
const LOCAL_SESSION = { id: 'local-1', label: 'tools', pid: 7, cmd: 'claude', cwd: '/w' };

test('a box session in the send dropdown carries its ◈ chip; a local one carries none', () => {
  const chip = loadChipBuilder();
  const { _buildSendSessionItem } = loadPromptBuilders(chip);
  const boxItem = _buildSendSessionItem(BOX_SESSION, () => {});
  const boxChip = boxItem.children.find((child) => child.className && child.className.startsWith('machine-chip'));
  assert.ok(boxChip, 'the chip is appended');
  assert.equal(boxChip.textContent, '◈ Example Book');
  assert.equal(boxChip.dataset.machineId, 'example-box-1');
  assert.equal(boxItem.children.length, 4, 'icon, label, chip, meta');

  const localItem = _buildSendSessionItem(LOCAL_SESSION, () => {});
  assert.equal(localItem.children.some((child) => String(child.className).startsWith('machine-chip')), false);
  assert.equal(localItem.children.length, 3, 'icon, label, meta — exactly as before');
});

test('typing a machine name finds that machine\'s sessions in the send dropdown', () => {
  const { _sendSessionSearchText } = loadPromptBuilders(loadChipBuilder());
  assert.match(_sendSessionSearchText(BOX_SESSION), /example book/);
  assert.doesNotMatch(_sendSessionSearchText(LOCAL_SESSION), /example/);
});

test('the 2 s active-session copy keeps machine, machineName and machineHealth from the session meta', () => {
  const src = read('public/js/prompts.js');
  assert.match(src, /peState\.activeSessions\.push\(\{[^\n]*machine: meta\.machine \|\| ''[^\n]*machineName: meta\.machineName \|\| ''[^\n]*machineHealth: meta\.machineHealth \|\| ''/);
});

test('a ⌘K palette row for a box session shows its chip before the Tab/View badge', () => {
  const chip = loadChipBuilder();
  const src = read('public/index.html');
  const body = extractFunctionSource(src, '_buildSessionPaletteRow').text;
  const sessions = new Map([['box-sess-1', { meta: { machine: 'example-box-1', machineName: 'Example Book' } }]]);
  // eslint-disable-next-line no-new-func
  const build = new Function('document', 'machineSessionChipNode', 'state', '_sessionPaletteIdx', 'selectSessionPaletteItem', '_highlightSessionPalette',
    `${body}\nreturn _buildSessionPaletteRow;`)(fakeDocument, chip, { sessions }, 0, () => {}, () => {});

  const activeRow = build({ kind: 'active', sessionId: 'box-sess-1', title: 'distributed' }, 1);
  const activeChip = activeRow.children.findIndex((child) => String(child.className).startsWith('machine-chip'));
  assert.ok(activeChip >= 0, 'an active box session row has the chip (from state.sessions meta)');
  assert.equal(activeRow.children[activeChip + 1].textContent, 'Tab', 'the chip sits right before the badge');

  const recentRow = build({ kind: 'recent', sessionId: 'r-1', title: 'old', machine: 'example-box-1', machineName: 'Example Book' }, 2);
  assert.ok(recentRow.children.some((child) => child.textContent === '◈ Example Book'), 'a stamped recent row has the chip');

  const localRow = build({ kind: 'recent', sessionId: 'r-2', title: 'local' }, 3);
  assert.equal(localRow.children.some((child) => String(child.className).startsWith('machine-chip')), false);
});
