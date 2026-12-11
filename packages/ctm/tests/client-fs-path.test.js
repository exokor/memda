'use strict';

// The BROWSER copy of the path rules, evaluated both ways the product loads
// it:
//
//   * `require` — the node test harness and `packages/shared/platform/fs-path.js` (which re-exports it), and
//   * a vm context that mimics a browser global: no `module`, no `require`, nothing but `globalThis`
//     (the page loads it as a plain `<script src="js/core/fs-path.js">`).
//
// A dual-mode module whose two modes disagree is exactly the drift this seam exists to prevent, so both
// modes are asserted against the SAME vector table, and the vm mode is asserted to be a real browser
// sandbox (no module system).
//
// The vectors are copied verbatim from tests/platform/fs-path.test.js, which keeps the seam's
// behaviour pinned; this file pins the copy the browser runs. The Copy command and
// editor deep link vectors come from the acceptance wording, and are checked against the SHIPPED
// client code where the client exports it (js/file-context-menu.js's buildEditorUrl).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { describe, test } = require('node:test');

const MODULE_FILE = require.resolve('../public/js/core/fs-path.js');
const SOURCE = fs.readFileSync(MODULE_FILE, 'utf8');

const requiredRules = require('../public/js/core/fs-path.js');

// The same file, run the way the page runs it: a browser global with no module system.
function loadInBrowserContext() {
  const sandbox = {};
  vm.createContext(sandbox);
  new vm.Script(SOURCE, { filename: 'js/core/fs-path.js' }).runInContext(sandbox);
  assert.equal(typeof sandbox.module, 'undefined', 'the browser sandbox must have no module object');
  assert.equal(typeof sandbox.require, 'undefined', 'the browser sandbox must have no require');
  assert.ok(sandbox.CtmFsPath, 'the module must publish CtmFsPath on the global object');
  return sandbox.CtmFsPath;
}

const browserRules = loadInBrowserContext();

// Cross-realm safe comparison: a value built in the vm context has that realm's Array.prototype, so
// deepStrictEqual against a host literal would fail on the prototype alone. Everything here is JSON.
const json = (value) => JSON.stringify(value);

// [label, (rules) => value, expected]
const VECTORS = [
  ['pathFlavor folds every platform onto one of two flavors',
    (m) => [m.WIN32, m.POSIX, m.pathFlavor('win32'), m.pathFlavor('linux'), m.pathFlavor('darwin'), m.pathFlavor(undefined)],
    ['win32', 'posix', 'win32', 'posix', 'posix', 'posix']],
  ['normalizeForCompare folds case and both separators on win32, keeps case on posix',
    (m) => [m.normalizeForCompare('C:\\Users\\Example-Me\\', 'win32'), m.normalizeForCompare('c:/users/example-me', 'win32'), m.normalizeForCompare('/Users/example-Me/', 'posix')],
    ['c:\\users\\example-me', 'c:\\users\\example-me', '/Users/example-Me']],
  ['samePath compares within one flavor only',
    (m) => [m.samePath('C:\\Users\\Example-Me', 'c:/users/example-me/', 'win32'), m.samePath('/Users/example-Me', '/users/example-me', 'posix'), m.samePath('/Users/example-Me', '/Users/example-Me/', 'linux')],
    [true, false, true]],
  ['isUnder on win32 folds case and accepts both separators',
    (m) => [m.isUnder('C:\\Users\\Example-Me\\x', 'c:/users/example-me', 'win32'), m.isUnder('C:\\Users\\Example-Mex', 'C:\\Users\\Example-Me', 'win32'), m.isUnder('/Users/example-me/x', '/Users/example-me', 'linux'), m.isUnder('/Users/example-mex', '/Users/example-me', 'linux')],
    [true, false, true, false]],
  ['splitSegments keeps the win32 drive letter as the first segment',
    (m) => [m.splitSegments('C:\\Users\\Example-Me', 'win32'), m.splitSegments('C:/Users/example-me/', 'win32'), m.splitSegments('/Users/example-Me', 'linux'), m.splitSegments('C:\\Users\\Example-Me', 'linux')],
    [['C:', 'Users', 'Example-Me'], ['C:', 'Users', 'example-me'], ['Users', 'example-Me'], ['C:\\Users\\Example-Me']]],
  ['baseName returns the last segment on both flavors',
    (m) => [m.baseName('C:\\Users\\Example-Me\\app.js', 'win32'), m.baseName('C:\\Users\\Example-Me\\', 'win32'), m.baseName('/Users/example-me/app.js', 'linux')],
    ['app.js', 'Example-Me', 'app.js']],
  ['shortenHome: server-supplied home, then the known prefixes, then the display form',
    (m) => [m.shortenHome('C:\\Users\\example-me\\ws\\app', 'win32', 'C:\\Users\\example-me'), m.shortenHome('C:\\Users\\example-me', 'win32', 'C:\\Users\\example-me'), m.shortenHome('D:\\other\\x', 'win32', 'C:\\Users\\example-me'), m.shortenHome('C:\\Users\\example-me\\ws\\app', 'win32'), m.shortenHome('/home/example-me/ws/app', 'linux'), m.shortenHome('/srv/data', 'linux'), m.shortenHome('/Users/example-me/ws', 'posix', '/Users/example-me')],
    ['~\\ws\\app', '~', 'D:\\other\\x', '~\\ws\\app', '~/ws/app', '/srv/data', '~/ws']],
  ['quoteArg is the sh rule on posix and the PowerShell rule on win32',
    (m) => [m.quoteArg("it's", 'posix'), m.quoteArg("it's", 'win32'), m.quoteArg('plain', 'linux')],
    ["'it'\\''s'", "'it''s'", "'plain'"]],
  ['toFileUrlPath maps a win32 path to a /C:/ URL path and leaves posix alone',
    (m) => [m.toFileUrlPath('C:\\a b\\c', 'win32'), m.toFileUrlPath('/Users/example-me/a b', 'linux')],
    ['/C:/a%20b/c', '/Users/example-me/a b']],
  ['uncertainPathReasons names the six win32 forms and stays empty for a plain path',
    (m) => [m.uncertainPathReasons('C:\\a\\b.txt:s', 'win32'), m.uncertainPathReasons('C:\\a\\b.', 'win32'), m.uncertainPathReasons('C:\\a\\b ', 'win32'), m.uncertainPathReasons('C:\\PROGRA~1\\x', 'win32'), m.uncertainPathReasons('C:\\a\\NUL.txt', 'win32'), m.uncertainPathReasons('C:\\a\\COM10', 'win32'), m.uncertainPathReasons('\\\\?\\C:\\a', 'win32'), m.uncertainPathReasons('\\\\.\\C:\\a', 'win32'), m.uncertainPathReasons('\\\\srv\\share\\a', 'win32'), m.uncertainPathReasons('C:\\Users\\Example-Me\\.ssh\\id', 'win32'), m.uncertainPathReasons('/Users/example-me/.ssh/id', 'linux')],
    [['ads'], ['trailing-dot-space'], ['trailing-dot-space'], ['short-name'], ['device-name'], [], ['namespace-prefix'], ['namespace-prefix'], ['unc'], [], []]],
  ['msysToWindows maps a Git Bash drive path and refuses anything else',
    (m) => [m.msysToWindows('/c/Users/example-me'), m.msysToWindows('/c'), m.msysToWindows('/tmp/x'), m.msysToWindows('/usr/bin'), m.msysToWindows('relative/x')],
    ['C:\\Users\\example-me', 'C:\\', null, null, null]],
  ['isAbsolutePath: absolute in ONE flavor, and a drive-relative path is not absolute',
    (m) => [m.isAbsolutePath('C:\\Users\\example-me\\x.js', 'win32'), m.isAbsolutePath('C:/Users/example-me/x.js', 'win32'), m.isAbsolutePath('C:x.js', 'win32'), m.isAbsolutePath('\\\\srv\\share\\x', 'win32'), m.isAbsolutePath('/Users/example-me/x.js', 'posix'), m.isAbsolutePath('src/app.js', 'posix'), m.isAbsolutePath('C:\\Users\\example-me\\x.js', 'posix')],
    [true, true, false, true, true, false, false]],
];

test('the required module matches every vector', () => {
  for (const [label, value, expected] of VECTORS) {
    assert.equal(json(value(requiredRules)), json(expected), label);
  }
});

test('the module loaded in a browser context returns identical results', () => {
  for (const [label, value, expected] of VECTORS) {
    assert.equal(json(value(browserRules)), json(expected), label);
    assert.equal(json(value(browserRules)), json(value(requiredRules)), `${label} (browser vs require)`);
  }
});

test('flavorForPath reads the flavor off the path, flavorForMachine off the manifest', () => {
  for (const rules of [requiredRules, browserRules]) {
    assert.equal(rules.flavorForPath('C:\\Users\\example-me\\ws\\app'), 'win32');
    assert.equal(rules.flavorForPath('C:/Users/example-me/ws/app'), 'win32');
    assert.equal(rules.flavorForPath('/Users/example-me/ws/app'), 'posix');
    assert.equal(rules.flavorForPath(''), 'posix');
    // An unknown machine (and a machine this page never fetched) is POSIX, never a guess.
    assert.equal(rules.flavorForMachine('machine-that-does-not-exist'), 'posix');
    assert.equal(rules.flavorForMachine(undefined), 'posix');
  }
});

// ---------------------------------------------------------------------------- Vectors
//
// The exact composition, for cwd `C:\Users\example-me\ws\app` and session id `s1`.
const CWD_WIN = 'C:\\Users\\example-me\\ws\\app';
const CWD_POSIX = '/Users/example-me/ws/app';

function copyCommand(rules, cwd, id) {
  const flavor = rules.flavorForPath(cwd);
  if (!cwd) return 'memda --session ' + id;
  return flavor === rules.WIN32
    ? 'Set-Location -LiteralPath ' + rules.quoteArg(cwd, flavor) + '; memda --session ' + id
    : 'cd ' + rules.quoteArg(cwd, flavor) + ' && memda --session ' + id;
}

test('the Copy command is PowerShell on win32 and a quoted cd on posix', () => {
  const expectedWin = "Set-Location -LiteralPath 'C:\\Users\\example-me\\ws\\app'; memda --session s1";
  const expectedPosix = "cd '/Users/example-me/ws/app' && memda --session s1";
  assert.equal(copyCommand(requiredRules, CWD_WIN, 's1'), expectedWin);
  assert.equal(copyCommand(requiredRules, CWD_POSIX, 's1'), expectedPosix);
  assert.equal(copyCommand(requiredRules, '', 's1'), 'memda --session s1');
  assert.equal(copyCommand(browserRules, CWD_WIN, 's1'), expectedWin);
  assert.equal(copyCommand(browserRules, CWD_POSIX, 's1'), expectedPosix);
});

test('the shipped Copy command in js/memda-session.js is that pair, quoted through quoteArg', () => {
  const source = require('../bin/frontend-source.js').readMemdaSessionSource();
  assert.match(source, /'Set-Location -LiteralPath ' \+ fsp\.quoteArg\(cwd, 'win32'\) \+ '; memda --session ' \+ id/,
    'the win32 branch must build the PowerShell Set-Location line');
  assert.match(source, /'cd ' \+ fsp\.quoteArg\(cwd, 'posix'\) \+ ' && memda --session ' \+ id/,
    'the posix branch must quote the cd path');
  assert.doesNotMatch(source, /'cd ' \+ cwd \+ ' && memda --session '/,
    'the unquoted `cd <cwd> &&` form must be gone');
});

test('the editor deep link accepts a path absolute in the session machine flavor', () => {
  const FCM = require('../public/js/file-context-menu.js');
  // vscode://file/C:/Users/example-me/ws/app/x.js:3:1
  assert.equal(FCM.buildEditorUrl('vscode', 'C:\\Users\\example-me\\ws\\app\\x.js', 3, 1),
    'vscode://file/C:/Users/example-me/ws/app/x.js:3:1');
  assert.equal(FCM.buildEditorUrl('vscode', 'C:/Users/example-me/ws/app/x.js', 3, 1),
    'vscode://file/C:/Users/example-me/ws/app/x.js:3:1');
  // posix is unchanged from before (percent-encoded per segment, leading slash kept).
  assert.equal(FCM.buildEditorUrl('vscode', CWD_POSIX + '/x.js', 3, 1),
    'vscode://file/Users/example-me/ws/app/x.js:3:1');
  assert.equal(FCM.buildEditorUrl('vscode', '/repo/docs/a#b %25.js', 2, 3),
    'vscode://file/repo/docs/a%23b%20%2525.js:2:3');
  // Still refuses what it always refused.
  assert.equal(FCM.buildEditorUrl('vscode', 'C:x.js', 3, 1), '', 'a drive-relative path is not absolute');
  assert.equal(FCM.buildEditorUrl('vscode', 'src/app.js', 1, 1), '', 'a relative path is never guessed');
  assert.equal(FCM.buildEditorUrl('rsync', '/a/b.js', 1, 1), '', 'schemes stay allowlisted');
});

// ============================================================================================
// CtmClientPlatform — the client's ONE platform module — and the source
// gate that keeps new navigator.platform / navigator.clipboard.writeText( / literal ⌘ or ⌥ sites
// out of public/. The cases drive the module through require() with injected `env` fixtures;
// the census gate is at the bottom.
// ============================================================================================

const platform = require('../public/js/core/client-platform.js');

// The six clientOs fixtures, plus the fallback rungs the chain is built from. Every
// value is made up; no real machine is consulted.
const EDGE_WINDOWS = { navigator: { userAgentData: { platform: 'Windows' } } };
const CHROME_MAC = { navigator: { userAgentData: { platform: 'macOS' } } };
const FIREFOX_WINDOWS = {
  navigator: {
    platform: 'Win32',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0',
  },
};
const IPAD_SAFARI = { navigator: { platform: 'iPad' } };
const LINUX_CHROME = { navigator: { userAgentData: { platform: 'Linux' } } };
const EMPTY_NAVIGATOR = { navigator: {} };

describe('CtmClientPlatform.clientOs', () => {
  test('the six fixtures resolve to their platform', () => {
    assert.equal(platform.clientOs(EDGE_WINDOWS), 'windows');
    assert.equal(platform.clientOs(CHROME_MAC), 'mac');
    assert.equal(platform.clientOs(FIREFOX_WINDOWS), 'windows');
    assert.equal(platform.clientOs(IPAD_SAFARI), 'ios');
    assert.equal(platform.clientOs(LINUX_CHROME), 'linux');
    assert.equal(platform.clientOs(EMPTY_NAVIGATOR), 'other');
  });

  test('userAgentData wins over platform wins over userAgent', () => {
    // Every rung present and disagreeing: the first rung decides.
    assert.equal(platform.clientOs({
      navigator: { userAgentData: { platform: 'macOS' }, platform: 'Win32', userAgent: 'Mozilla/5.0 (Windows NT 10.0)' },
    }), 'mac');
    // No userAgentData: the platform rung decides over a disagreeing UA.
    assert.equal(platform.clientOs({
      navigator: { platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Windows NT 10.0)' },
    }), 'mac');
    // Only a UA: the last rung decides.
    assert.equal(platform.clientOs({ navigator: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' } }), 'mac');
    assert.equal(platform.clientOs({ navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 14)' } }), 'android');
    assert.equal(platform.clientOs({ navigator: { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' } }), 'linux');
  });

  test('the remaining rungs name each platform', () => {
    assert.equal(platform.clientOs({ navigator: { userAgentData: { platform: 'Chrome OS' } } }), 'linux');
    assert.equal(platform.clientOs({ navigator: { userAgentData: { platform: 'Android' } } }), 'android');
    assert.equal(platform.clientOs({ navigator: { userAgentData: { platform: 'iOS' } } }), 'ios');
    assert.equal(platform.clientOs({ navigator: { platform: 'Linux x86_64' } }), 'linux');
    assert.equal(platform.clientOs({ navigator: { platform: 'iPhone' } }), 'ios');
    assert.equal(platform.clientOs({ navigator: { platform: 'FreeBSD amd64' } }), 'other');
    assert.equal(platform.clientOs({ navigator: { platform: '' } }), 'other');
    // No navigator at all, and no env at all: same answer, never a throw.
    assert.equal(platform.clientOs({}), 'other');
    assert.equal(platform.clientOs(undefined), platform.clientOs());
  });

  test('detection is memoised per env object', () => {
    const env = { navigator: { userAgentData: { platform: 'Windows' } } };
    assert.equal(platform.clientOs(env), 'windows');
    // A second read of the SAME object keeps the first answer even after the fixture mutates.
    env.navigator = {};
    assert.equal(platform.clientOs(env), 'windows');
    // A different object is a fresh detection.
    assert.equal(platform.clientOs({ navigator: {} }), 'other');
  });

  test('isMacClient is clientOs in {mac, ios} — an iPad keyboard has a Command key', () => {
    assert.equal(platform.isMacClient(CHROME_MAC), true);
    assert.equal(platform.isMacClient(IPAD_SAFARI), true);
    assert.equal(platform.isMacClient(EDGE_WINDOWS), false);
    assert.equal(platform.isMacClient(LINUX_CHROME), false);
    assert.equal(platform.isMacClient(EMPTY_NAVIGATOR), false);
  });
});

describe('CtmClientPlatform.chordLabel / isPrimaryMod', () => {
  const MAC = CHROME_MAC;
  const WIN = EDGE_WINDOWS;

  test('chordLabel truth table', () => {
    const table = [
      ['Mod+K', '⌘K', 'Ctrl+K'],
      ['Mod+Shift+V', '⌘⇧V', 'Ctrl+Shift+V'],
      ['Mod+Enter', '⌘↵', 'Ctrl+Enter'],
      ['Alt+Enter', '⌥↵', 'Alt+Enter'],
      ['Mod+[', '⌘[', 'Ctrl+['],
      ['Mod+]', '⌘]', 'Ctrl+]'],
      ['Alt+Left', '⌥←', 'Alt+Left'],
      ['Mod+Right', '⌘→', 'Ctrl+Right'],
      ['Shift+Insert', '⇧Insert', 'Shift+Insert'],
    ];
    for (const [spec, mac, win] of table) {
      assert.equal(platform.chordLabel(spec, MAC), mac, `mac ${spec}`);
      assert.equal(platform.chordLabel(spec, WIN), win, `windows ${spec}`);
    }
    // No separator on mac, '+' everywhere else — and a bare token is not a Mod.
    assert.equal(platform.chordLabel('K', MAC), 'K');
    assert.equal(platform.chordLabel('K', WIN), 'K');
  });

  test('isPrimaryMod holds its truth table on both platforms', () => {
    const combos = [
      [true, false], [true, true], [false, true], [false, false],
    ];
    // mac: Meta alone; Windows: Control alone. Either way, both-pressed is never a match.
    const expected = { mac: [true, false, false, false], windows: [false, false, true, false] };
    for (const env of [MAC, WIN]) {
      const key = platform.clientOs(env);
      combos.forEach(([metaKey, ctrlKey], index) => {
        assert.equal(platform.isPrimaryMod({ metaKey, ctrlKey }, env), expected[key][index],
          `${key} metaKey=${metaKey} ctrlKey=${ctrlKey}`);
      });
    }
    // A missing event is never a match.
    assert.equal(platform.isPrimaryMod(undefined, MAC), false);
    assert.equal(platform.isPrimaryMod(null, WIN), false);
  });
});

describe('CtmClientPlatform.isImeComposing / canReadClipboard', () => {
  test('isImeComposing is true for isComposing and for keyCode 229', () => {
    assert.equal(platform.isImeComposing({ isComposing: true }), true);
    assert.equal(platform.isImeComposing({ keyCode: 229 }), true);
    assert.equal(platform.isImeComposing({ isComposing: true, keyCode: 229 }), true);
    assert.equal(platform.isImeComposing({ isComposing: false, keyCode: 13, key: 'Enter' }), false);
    assert.equal(platform.isImeComposing({ key: 'Enter' }), false);
    // Only the literal true counts — a truthy stand-in is not a composition.
    assert.equal(platform.isImeComposing({ isComposing: 1 }), false);
    assert.equal(platform.isImeComposing(null), false);
    assert.equal(platform.isImeComposing(undefined), false);
  });

  test('canReadClipboard needs a SECURE context and a readText function', () => {
    const readText = () => Promise.resolve('');
    assert.equal(platform.canReadClipboard({ isSecureContext: true, navigator: { clipboard: { readText } } }), true);
    assert.equal(platform.canReadClipboard({ isSecureContext: false, navigator: { clipboard: { readText } } }), false);
    assert.equal(platform.canReadClipboard({ navigator: { clipboard: { readText } } }), false);
    assert.equal(platform.canReadClipboard({ isSecureContext: true, navigator: {} }), false);
    assert.equal(platform.canReadClipboard({ isSecureContext: true, navigator: { clipboard: { readText: 'nope' } } }), false);
    assert.equal(platform.canReadClipboard({}), false);
  });
});

describe('CtmClientPlatform.copyText', () => {
  // A minimal stand-in for the hidden textarea the execCommand path builds: it records whether the
  // node was selected and whether it was removed again (the `finally`).
  function fakeDocument({ execResult = true, execThrows = false } = {}) {
    const state = { execCalls: 0, appended: 0, removed: 0, selected: null };
    const doc = {
      state,
      createElement() {
        const node = {
          value: '',
          style: {},
          parentNode: null,
          setAttribute() {},
          setSelectionRange() {},
          select() { state.selected = node; },
        };
        return node;
      },
      execCommand(command) {
        assert.equal(command, 'copy');
        state.execCalls += 1;
        if (execThrows) throw new Error('execCommand exploded');
        return execResult;
      },
    };
    doc.body = {
      appendChild(node) { node.parentNode = doc.body; state.appended += 1; },
      removeChild(node) { node.parentNode = null; state.removed += 1; },
    };
    return doc;
  }

  test('a secure context writes through the async Clipboard API', async () => {
    const written = [];
    const env = {
      isSecureContext: true,
      navigator: { clipboard: { writeText: (text) => { written.push(text); return Promise.resolve(); } } },
    };
    const result = await platform.copyText('copied text', env);
    assert.deepEqual(result, { ok: true, method: 'async' });
    assert.deepEqual(written, ['copied text']);
  });

  test('an insecure context copies through the injected document', async () => {
    const doc = fakeDocument({ execResult: true });
    const env = {
      isSecureContext: false,
      // Present but unreachable off a secure context: the module must not call it.
      navigator: { clipboard: { writeText: () => Promise.reject(new Error('must not be called')) } },
      document: doc,
    };
    const result = await platform.copyText('plain http text', env);
    assert.deepEqual(result, { ok: true, method: 'execCommand' });
    assert.equal(doc.state.execCalls, 1);
    assert.equal(doc.state.appended, 1);
    assert.equal(doc.state.selected.value, 'plain http text');
    assert.equal(doc.state.removed, 1, 'the textarea is removed in the finally');
  });

  test('execCommand returning false is { ok:false, method:"execCommand" }', async () => {
    const doc = fakeDocument({ execResult: false });
    const env = { isSecureContext: false, navigator: {}, document: doc };
    const result = await platform.copyText('nope', env);
    assert.equal(result.ok, false);
    assert.equal(result.method, 'execCommand');
    assert.equal(doc.state.removed, 1);
  });

  test('a rejecting writeText falls through to execCommand', async () => {
    const doc = fakeDocument({ execResult: true });
    const env = {
      isSecureContext: true,
      navigator: { clipboard: { writeText: () => Promise.reject(new Error('NotAllowedError')) } },
      document: doc,
    };
    const result = await platform.copyText('fallback text', env);
    assert.deepEqual(result, { ok: true, method: 'execCommand' });
    assert.equal(doc.state.selected.value, 'fallback text');
  });

  test('a throwing execCommand resolves, never rejects', async () => {
    const doc = fakeDocument({ execThrows: true });
    const env = { isSecureContext: false, navigator: {}, document: doc };
    const result = await platform.copyText('boom', env);
    assert.equal(result.ok, false);
    assert.equal(result.method, 'execCommand');
    assert.match(result.error, /exploded/);
  });

  test('no clipboard and no document is { ok:false, method:"none" }', async () => {
    const result = await platform.copyText('nowhere', { isSecureContext: false, navigator: {} });
    assert.equal(result.ok, false);
    assert.equal(result.method, 'none');
    // A hostile env object still resolves — copyText's contract is "never throws, never rejects".
    const hostile = { get navigator() { throw new Error('no navigator here'); } };
    const hostileResult = await platform.copyText('nowhere', hostile);
    assert.equal(hostileResult.ok, false);
    assert.equal(hostileResult.method, 'none');
  });

  test('copyText returns a promise and never rejects for odd input', async () => {
    const pending = platform.copyText('x', { isSecureContext: false, navigator: {} });
    assert.equal(typeof pending.then, 'function');
    const result = await platform.copyText(null, { isSecureContext: false, navigator: {} });
    assert.equal(result.ok, false);
  });
});

// ============================================================================================
// Chord labels are
// built at render time. A Mac client sees the SAME bytes as before; a Windows client
// sees Ctrl. This runs the page's own `_applyClientChordLabels` against a fake document, once per
// platform fixture, so a regression in any single label is caught without a browser.
// ============================================================================================

const INDEX_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

function extractIndexFunction(name) {
  const start = INDEX_SOURCE.indexOf(`function ${name}(`);
  assert.ok(start > 0, `${name} is defined in public/index.html`);
  let depth = 0;
  for (let i = INDEX_SOURCE.indexOf('{', start); i < INDEX_SOURCE.length; i += 1) {
    if (INDEX_SOURCE[i] === '{') depth += 1;
    else if (INDEX_SOURCE[i] === '}' && --depth === 0) return INDEX_SOURCE.slice(start, i + 1);
  }
  throw new Error(`unbalanced braces in ${name}`);
}

const LABEL_TARGETS = ['recent-search', 'pe-prompt-search', 'pe-nav-back', 'pe-nav-fwd', 'qp-inline-input', '#review-search-btn', '#global-feedback-btn'];

// Run the page's label applier in a vm with a fake document and a CtmClientPlatform bound to `env`.
function runLabelApplier(env) {
  const store = new Map(LABEL_TARGETS.map((id) => [id, { placeholder: '', title: '' }]));
  const sandbox = {
    console,
    document: { getElementById: (id) => store.get(id) || null, querySelector: (sel) => store.get(sel) || null },
    CtmClientPlatform: {
      clientOs: () => platform.clientOs(env),
      isMacClient: () => platform.isMacClient(env),
      chordLabel: (spec) => platform.chordLabel(spec, env),
    },
  };
  vm.createContext(sandbox);
  new vm.Script(extractIndexFunction('_applyClientChordLabels') + '\n_applyClientChordLabels();',
    { filename: 'index.html#_applyClientChordLabels' }).runInContext(sandbox);
  return store;
}

describe('label sites', () => {
  test('on a Mac client every rebuilt label is byte-identical to the pre-change text', () => {
    const store = runLabelApplier(CHROME_MAC);
    assert.equal(store.get('recent-search').placeholder, 'Search sessions... (⌘K)');
    assert.equal(store.get('pe-prompt-search').placeholder, 'Search prompts... (⌘K)');
    assert.equal(store.get('pe-nav-back').title, 'Go Back (⌘[ or Alt+←)');
    assert.equal(store.get('pe-nav-fwd').title, 'Go Forward (⌘] or Alt+→)');
    assert.equal(store.get('qp-inline-input').placeholder, 'Inline prompt… (⌘↵ to add)');
    // The Cmd-word titles carry their static Mac text in the HTML, so the applier leaves them alone.
    assert.equal(store.get('#review-search-btn').title, '');
    assert.equal(store.get('#global-feedback-btn').title, '');
  });

  test('on a Windows client the same sites read Ctrl (and the Cmd-word titles are overridden)', () => {
    const store = runLabelApplier(EDGE_WINDOWS);
    assert.equal(store.get('recent-search').placeholder, 'Search sessions... (Ctrl+K)');
    assert.equal(store.get('pe-prompt-search').placeholder, 'Search prompts... (Ctrl+K)');
    assert.equal(store.get('pe-nav-back').title, 'Go Back (Ctrl+[ or Alt+←)');
    assert.equal(store.get('pe-nav-fwd').title, 'Go Forward (Ctrl+] or Alt+→)');
    assert.equal(store.get('qp-inline-input').placeholder, 'Inline prompt… (Ctrl+Enter to add)');
    assert.equal(store.get('#review-search-btn').title, 'Search (Ctrl+F)');
    assert.equal(store.get('#global-feedback-btn').title, 'Feedback (Ctrl+Shift+F)');
  });

  test('the static HTML carries no baked-in chord for these sites, and the modal is spec-driven', () => {
    assert.match(INDEX_SOURCE, /placeholder="Search sessions\.\.\."/, 'the search placeholder is platform-neutral in source');
    assert.doesNotMatch(INDEX_SOURCE, /placeholder="Search sessions\.\.\. \(/, 'the chord is appended at render time, not baked into the attribute');
    // The shortcuts modal renders its key column from specs, so its rows carry Mod+ (and no
    // "On macOS, Ctrl works the same as Cmd" note — the labels are already per-platform).
    assert.match(INDEX_SOURCE, /\['Mod\+Shift\+N', 'New session'\]/, 'the modal row carries a spec');
    assert.doesNotMatch(INDEX_SOURCE, /On macOS, Ctrl works the same as Cmd/, 'the macOS note is removed');
  });
});

// ============================================================================================
// The halves that a Node test can hold: the platform predicate, the copy routing and
// the canReadClipboard gate. The behavioural halves need a real keydown in a browser on an
// INSECURE origin or a real selection — render-harness origins are secure
// contexts, so `canReadClipboard()` is always true there.
// ============================================================================================

// Run one page predicate against a CtmClientPlatform bound to `env`.
function runIndexPlatformPredicate(name, env) {
  const sandbox = { CtmClientPlatform: { clientOs: () => platform.clientOs(env), isMacClient: () => platform.isMacClient(env) } };
  vm.createContext(sandbox);
  new vm.Script(extractIndexFunction(name), { filename: `index.html#${name}` }).runInContext(sandbox);
  assert.equal(typeof sandbox[name], 'function', `${name} is reachable in the vm context`);
  return sandbox[name];
}

describe('terminal paste/copy', () => {
  const ctrlV = (extra) => Object.assign({ type: 'keydown', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, key: 'v' }, extra);

  test('Ctrl+V releases the keydown on Windows, and every other platform is unchanged', () => {
    const onWindows = runIndexPlatformPredicate('_terminalShouldHandleCtrlVPasteShortcut', EDGE_WINDOWS);
    assert.equal(onWindows(ctrlV()), false, 'Windows: the native `paste` event owns Ctrl+V');
    const onLinux = runIndexPlatformPredicate('_terminalShouldHandleCtrlVPasteShortcut', { navigator: { userAgentData: { platform: 'Linux' } } });
    assert.equal(onLinux(ctrlV()), true, 'Linux keeps the keydown claimed and \\x16 is forwarded');
    const onMac = runIndexPlatformPredicate('_terminalShouldHandleCtrlVPasteShortcut', CHROME_MAC);
    assert.equal(onMac(ctrlV()), true, 'macOS is byte-for-byte the pre-change predicate');
    assert.equal(onMac(ctrlV({ shiftKey: true })), false);
    assert.equal(onMac(ctrlV({ key: 'c' })), false);
  });

  test('_terminalIsMacPlatform is the primitive, not a second navigator.platform copy', () => {
    assert.doesNotMatch(INDEX_SOURCE, /navigator\.platform/, 'the page reads the client OS through CtmClientPlatform only');
    const isMac = runIndexPlatformPredicate('_terminalIsMacPlatform', CHROME_MAC);
    assert.equal(isMac(), true);
    const isMacWin = runIndexPlatformPredicate('_terminalIsMacPlatform', EDGE_WINDOWS);
    assert.equal(isMacWin(), false);
  });

  test('both terminal copy branches route through clean copy (copyText fallback), and only with a selection', () => {
    assert.doesNotMatch(INDEX_SOURCE, /navigator\.clipboard\.writeText\(/, 'no direct writeText left in the page');
    // The shortcut goes through terminalCopySelectionShortcut (clean copy); copyText is only the not-loaded fallback.
    const guarded = /if \(globalThis\.terminalHasCopySelection \? globalThis\.terminalHasCopySelection\(term, id\) : term\.hasSelection\(\)\) \{\s*e\.preventDefault\(\);\s*if \(globalThis\.terminalCopySelectionShortcut\) globalThis\.terminalCopySelectionShortcut\(term, id\); else globalThis\.CtmClientPlatform\?\.copyText\(term\.getSelection\(\)\);\s*return false;\s*\}/g;
    assert.equal((extractIndexFunction('createTerminal').match(guarded) || []).length, 2,
      'Cmd+C and Cmd+Shift+C both copy through the primitive, inside the hasSelection guard — with no selection the keydown is not claimed, so Ctrl+C still reaches the guarded SIGINT path');
  });

  test('the right-click Paste action is gated on canReadClipboard and toasts the chord otherwise', () => {
    assert.match(INDEX_SOURCE, /if \(!globalThis\.CtmClientPlatform\.canReadClipboard\(\)\) \{/,
      'the readText path runs only when the page may read the clipboard');
    assert.match(INDEX_SOURCE, /toast\('Press ' \+ globalThis\.CtmClientPlatform\.chordLabel\('Mod\+V'\) \+ ' to paste'/,
      'the fallback tells the user the platform-correct paste chord');
  });

  test('the Windows paste release sits before the paste-as-path branch and never preventDefaults', () => {
    const fn = extractIndexFunction('createTerminal');
    const release = fn.indexOf("String(e.key || '').toLowerCase() === 'v'");
    const pasteAsPath = fn.indexOf('_terminalShouldHandlePasteAsPathShortcut(e)');
    assert.ok(release > 0 && pasteAsPath > release, 'the keydown branches precede the paste-as-path branch');
    assert.match(fn, /e\.key === 'Insert' && \(globalThis\.terminalHasCopySelection \? globalThis\.terminalHasCopySelection\(term, id\) : term\.hasSelection\(\)\)\) \{ e\.preventDefault\(\); if \(globalThis\.terminalCopySelectionShortcut\) globalThis\.terminalCopySelectionShortcut\(term, id\); else globalThis\.CtmClientPlatform\?\.copyText\(term\.getSelection\(\)\); return false; \}/,
      'Windows Ctrl+Insert copies when there is a selection');
  });
});

// ------------------------------------------------------------------------------------------------
// The source gate.
//
// public/**/*.{js,html} may not read navigator.platform, call navigator.clipboard.writeText( or
// carry a literal ⌘ / ⌥ outside js/core/client-platform.js. Each remaining site today is recorded
// below: ALLOWLIST entries are permanent (a decorative glyph, not a chord a user must press) and
// PENDING entries are today's exact counts, which later work shrinks to empty. A new site fails
// this test with its file:line; a PENDING count that has gone above the real count fails too, so
// the list cannot rot.
// ------------------------------------------------------------------------------------------------

const CTM_ROOT = path.join(__dirname, '..');
const PUBLIC_DIR = path.join(CTM_ROOT, 'public');
const PLATFORM_MODULE_REL = 'public/js/core/client-platform.js';
const VENDOR_PREFIX = 'public/js/vendor/';

const GATE_PATTERNS = [
  { label: 'navigator.platform', re: /navigator\.platform/g },
  { label: 'navigator.clipboard.writeText(', re: /navigator\.clipboard\.writeText\(/g },
  { label: '⌘', re: /⌘/g },
  { label: '⌥', re: /⌥/g },
];

// Permanently allowed files: `<file> -> <why the hit is not a client-platform decision>`.
const GATE_ALLOWLIST = [
  {
    file: 'public/js/core/session-commands.js',
    reason: 'the decorative ⌘ in a keycap; not a chord the user must press',
  },
];

// Today's exact per-file hit counts. Shrink to zero as each site moves onto
// CtmClientPlatform; a count above the real one fails the test (or the list rots silently).
const GATE_PENDING = [
  { file: 'public/js/app/backups-panel.js', count: 1 },
  { file: 'public/js/app/coding-agent-upgrade.js', count: 1 },
  { file: 'public/js/app/models-gateways/parts/01.js', count: 1 },
  { file: 'public/js/app/models-tab/parts/03.js', count: 1 },
  { file: 'public/js/setup.js', count: 3 },
  { file: 'public/js/setup-mac-permissions.js', count: 5 },
  { file: 'public/m/machines.js', count: 1 },
];

const GATE_HINT = `use CtmClientPlatform.chordLabel / copyText / clientOs (${PLATFORM_MODULE_REL})`;

function walkPublicSources(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { walkPublicSources(full, out); continue; }
    if (/\.(?:js|html)$/.test(entry.name)) out.push(full);
  }
  return out;
}

// Blank out HTML comment CONTENTS (delimiters included) but keep every newline, so a `<!-- ⌘ -->`
// does not count while every line number after it survives.
function blankHtmlComments(source) {
  return source.replace(/<!--[\s\S]*?-->/g, (match) => match.replace(/[^\n]/g, ' '));
}

// A line the census does not count: a JS comment line, by the trimmed-start rule.
function isCommentLine(line) {
  const trimmed = line.trim();
  return trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*');
}

// A Buffer read (`fs.readFileSync(p)` with no encoding) is deliberate: the a4 test fs only
// virtualises utf8 reads, and this census is about the physical bytes of each public file.
function scanPlatformHits() {
  const hits = [];
  for (const full of walkPublicSources(PUBLIC_DIR).sort()) {
    const rel = path.relative(CTM_ROOT, full).split(path.sep).join('/');
    if (rel === PLATFORM_MODULE_REL || rel.startsWith(VENDOR_PREFIX)) continue;
    const lines = blankHtmlComments(fs.readFileSync(full).toString('utf8')).split('\n');
    lines.forEach((line, index) => {
      if (isCommentLine(line)) return;
      for (const pattern of GATE_PATTERNS) {
        pattern.re.lastIndex = 0;
        let match = pattern.re.exec(line);
        while (match) {
          hits.push({ file: rel, line: index + 1, pattern: pattern.label });
          match = pattern.re.exec(line);
        }
      }
    });
  }
  return hits;
}

describe('source gate', () => {
  test('every platform site in public/ is allowlisted or pending', () => {
    const hitsByFile = new Map();
    for (const hit of scanPlatformHits()) {
      if (!hitsByFile.has(hit.file)) hitsByFile.set(hit.file, []);
      hitsByFile.get(hit.file).push(hit);
    }
    const allow = new Set(GATE_ALLOWLIST.map((entry) => entry.file));
    const pending = new Map(GATE_PENDING.map((entry) => [entry.file, entry.count]));

    // The PENDING ledger counts hits, not lines, so an overage cannot say WHICH hit is new; it can
    // only say the file grew. Every site in the grown file is therefore listed, file:line first, so
    // the new one is visible without guessing.
    const overages = [];
    for (const [file, hits] of hitsByFile) {
      if (allow.has(file)) continue;
      const allowance = pending.get(file) || 0;
      if (hits.length <= allowance) continue;
      overages.push(`${file}: ${hits.length} platform site(s), PENDING allows ${allowance}`);
      for (const hit of hits) overages.push(`  ${hit.file}:${hit.line} (${hit.pattern}) — ${GATE_HINT}`);
    }
    assert.deepEqual(overages, [],
      `platform sites outside ${PLATFORM_MODULE_REL}:\n${overages.join('\n')}`);

    const stale = [];
    for (const entry of GATE_PENDING) {
      const real = (hitsByFile.get(entry.file) || []).length;
      if (entry.count > real) stale.push(`${entry.file}: pending ${entry.count}, real ${real}`);
    }
    assert.deepEqual(stale, [], `stale PENDING counts (shrink each to the real count):\n  ${stale.join('\n  ')}`);

    for (const entry of [...GATE_ALLOWLIST, ...GATE_PENDING]) {
      assert.ok(fs.existsSync(path.join(CTM_ROOT, entry.file)), `${entry.file} exists`);
    }
  });

  test('the census really walks public/ (and the module exclusion is load-bearing)', () => {
    // The walk sees the desktop page and the phone page (both load client-platform.js by tag).
    assert.ok(fs.existsSync(path.join(PUBLIC_DIR, 'index.html')));
    assert.ok(fs.existsSync(path.join(PUBLIC_DIR, 'm', 'index.html')));
    // The module itself WOULD be reported if it were not excluded: it is the one file allowed to
    // name navigator.platform and the ⌘/⌥ glyphs.
    const moduleSource = fs.readFileSync(path.join(CTM_ROOT, PLATFORM_MODULE_REL)).toString('utf8');
    assert.match(moduleSource, /navigator\.platform/, 'the exclusion above is what keeps this module off the list');
    assert.match(moduleSource, /⌘/, 'the module owns the chord glyphs');
    // And the census excludes exactly that path, plus the vendor tree.
    const scanned = walkPublicSources(PUBLIC_DIR)
      .map((full) => path.relative(CTM_ROOT, full).split(path.sep).join('/'));
    assert.equal(scanned.includes(PLATFORM_MODULE_REL), true, 'the raw walk does include the module');
    const gated = scanPlatformHits().map((hit) => hit.file);
    assert.equal(gated.includes(PLATFORM_MODULE_REL), false, 'the census excludes the module');
    assert.equal(gated.some((file) => file.startsWith(VENDOR_PREFIX)), false, 'the census excludes vendor');
    assert.ok(gated.length > 0, 'the census finds today\'s sites');
  });

  test('comment lines and HTML comments are not hits', () => {
    // The rule itself, exercised on synthetic text: a comment line never counts, a code line does.
    assert.equal(isCommentLine('  // navigator.platform'), true);
    assert.equal(isCommentLine(' * navigator.clipboard.writeText('), true);
    assert.equal(isCommentLine('/* ⌘ */'), true);
    assert.equal(isCommentLine('  */'), true);
    assert.equal(isCommentLine('  const x = navigator.platform;'), false);
    // An HTML comment's glyph is blanked out before the line scan.
    assert.equal(blankHtmlComments('a <!-- ⌘ --> b').includes('⌘'), false);
    assert.equal(blankHtmlComments('a <!-- x\ny --> b').split('\n').length, 2, 'newlines survive the blanking');
  });
});
