'use strict';

// Unit table for the chrome-door policy.
// Pure: no network, no Chrome, no CTM server — the module under test takes its one filesystem
// fact (realpath) injected, and the upload cases below supply the real fs.realpathSync against a
// test-owned temp dir.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const policy = require('../lib/chrome-door/policy');
const toolNames = require('../lib/chrome-door/tool-names-1.13.0.json');

const NOW = 1_000_000;
const SESSION = 'sess-A';

// Extra tab-list strings the policy fixtures exercise.
const ONE_TAB_PAGES = '## Pages\n1: about:blank [selected]';
const THREE_TAB_PAGES = [
  '## Pages',
  '1: about:blank',
  '2: Example Domain (https://example.com/)',
  '3: GitHub · Change is constant. GitHub keeps you a... (https://github.com/) [selected]',
].join('\n');
const BARE_URL_PAGES = '## Pages\n1: about:blank [selected]\n2: https://example.com/';
const EXTRA_NEW_PAGE = '## Pages\n1: about:blank\n2: Example Domain (https://example.com/) [selected]';
const EXTRA_NAVIGATE = [
  'Successfully navigated to http://github.com.',
  '## Pages',
  '1: GitHub · Change is constant. GitHub keeps you a... (https://github.com/)',
  '2: Example Domain (https://example.com/)',
  '3: GitHub · Change is constant. GitHub keeps you a... (https://github.com/) [selected]',
].join('\n');

function makeGrant(overrides = {}) {
  return Object.assign(
    {
      machineId: 'box-1',
      sessionId: SESSION,
      leadSessionId: null,
      origins: ['https://example.com'],
      mode: 'act',
      developer: false,
      sharedPageIds: [],
      expiresAt: NOW + 60_000,
    },
    overrides,
  );
}

/** A fresh ownership set with page 7 owned by SESSION. */
function makeOwnership(pageIds = [7]) {
  const ownership = new policy.PageOwnership();
  for (const pageId of pageIds) ownership.own(SESSION, pageId);
  return ownership;
}

function decide(overrides = {}) {
  return policy.decideCall(
    Object.assign(
      {
        grant: makeGrant(),
        tool: 'click',
        args: { pageId: 7 },
        ownership: makeOwnership(),
        sessionId: SESSION,
        pageUrl: 'https://example.com/dashboard',
        now: NOW,
        dataDir: null,
        realpath: null,
      },
      overrides,
    ),
  );
}

describe('chrome-door policy — tier freeze', () => {
  it('freezes exactly the 33 live 1.13.0 tools, with no name in two tiers', () => {
    const tiers = Object.values(policy.TOOL_TIERS);
    assert.strictEqual(tiers.length, 3);
    const tierNames = tiers.flat();
    assert.strictEqual(tierNames.length, 30);
    assert.strictEqual(new Set(tierNames).size, 30, 'a name appears in two tiers');
    assert.strictEqual(policy.TOOL_TIERS.observe.length, 8);
    assert.strictEqual(policy.TOOL_TIERS.act.length, 14);
    assert.strictEqual(policy.TOOL_TIERS.developer.length, 8);

    const live = new Set(toolNames.defaultLive);
    assert.strictEqual(live.size, 33);
    assert.deepStrictEqual(new Set([...tierNames, ...policy.REFUSED_LIVE]), live);
    assert.strictEqual(policy.CHROME_DEVTOOLS_MCP_VERSION, toolNames.version);
    assert.strictEqual(policy.CHROME_DEVTOOLS_MCP_VERSION, '1.13.0');
  });

  it('refuses every live-but-unclassified name and every off-by-default name', () => {
    for (const name of policy.REFUSED_LIVE) assert.strictEqual(policy.classifyTool(name), 'refused');
    for (const name of toolNames.offByDefault) {
      assert.strictEqual(policy.classifyTool(name), 'refused', `${name} must classify refused`);
    }
    for (const name of policy.OFF_BY_DEFAULT_REFUSED) {
      assert.strictEqual(policy.classifyTool(name), 'refused', `${name} must classify refused`);
    }
    // The two off-by-default lists describe the same set (the pinned table enumerates the tools
    // with category flags; the JSON is what the freeze test reads).
    assert.deepStrictEqual(new Set(policy.OFF_BY_DEFAULT_REFUSED), new Set(toolNames.offByDefault));
    // take_heapsnapshot is the heapsnapshot tool that IS live by default, so it is in the
    // refused-live list and not in the off-by-default one.
    assert.ok(policy.REFUSED_LIVE.includes('take_heapsnapshot'));
    assert.ok(!policy.OFF_BY_DEFAULT_REFUSED.includes('take_heapsnapshot'));
  });

  it('classifies every default-live name into a real tier and refuses unknown names', () => {
    for (const name of toolNames.defaultLive) {
      const tier = policy.classifyTool(name);
      assert.ok(['observe', 'act', 'developer', 'refused'].includes(tier));
      if (!policy.REFUSED_LIVE.includes(name)) assert.notStrictEqual(tier, 'refused', name);
    }
    for (const junk of ['', 'nope', null, undefined, 42, 'get_tab_id', 'click_at']) {
      assert.strictEqual(policy.classifyTool(junk), 'refused');
    }
  });

  it('scopes every tier tool with a pageId (all but list_pages and new_page)', () => {
    for (const name of Object.values(policy.TOOL_TIERS).flat()) {
      const expected = name !== 'list_pages' && name !== 'new_page';
      assert.strictEqual(policy.isPageScoped(name), expected, name);
    }
    assert.strictEqual(policy.isPageScoped('screencast_start'), false);
    assert.strictEqual(policy.isPageScoped('not_a_tool'), false);
  });

  it('freezes the exported constants', () => {
    assert.ok(Object.isFrozen(policy.TOOL_TIERS));
    assert.ok(Object.isFrozen(policy.TOOL_TIERS.observe));
    assert.ok(Object.isFrozen(policy.REFUSED_LIVE));
    assert.ok(Object.isFrozen(policy.OFF_BY_DEFAULT_REFUSED));
    assert.ok(Object.isFrozen(policy.HOST_FS_ARGS));
    assert.ok(Object.isFrozen(policy.DEVELOPER_ARGS));
    assert.ok(Object.isFrozen(policy.SCREENSHOT_DEFAULTS));
    assert.strictEqual(policy.CALL_DEADLINE_MS, 25000);
    assert.strictEqual(policy.ENVELOPE_TEXT_MAX_BYTES, 256 * 1024);
    assert.strictEqual(policy.RESULT_MAX_BYTES, 1024 * 1024);
    assert.strictEqual(policy.UPLOAD_ROOT_REL, 'hub-inbox');
    assert.deepStrictEqual(policy.SCREENSHOT_DEFAULTS, { format: 'jpeg', quality: 60 });
  });
});

describe('chrome-door policy — parseListPages (fixture shapes)', () => {
  it('parses the one-tab about:blank listing', () => {
    assert.deepStrictEqual(policy.parseListPages(ONE_TAB_PAGES), [
      { pageId: 1, title: '', url: 'about:blank', selected: true },
    ]);
  });

  it('parses titled rows, bare rows and the selected marker', () => {
    assert.deepStrictEqual(policy.parseListPages(THREE_TAB_PAGES), [
      { pageId: 1, title: '', url: 'about:blank', selected: false },
      { pageId: 2, title: 'Example Domain', url: 'https://example.com/', selected: false },
      {
        pageId: 3,
        title: 'GitHub · Change is constant. GitHub keeps you a...',
        url: 'https://github.com/',
        selected: true,
      },
    ]);
  });

  it('parses the bare-URL shape a title-less page produces', () => {
    assert.deepStrictEqual(policy.parseListPages(BARE_URL_PAGES), [
      { pageId: 1, title: '', url: 'about:blank', selected: true },
      { pageId: 2, title: '', url: 'https://example.com/', selected: false },
    ]);
  });

  it('parses a titled row whose title itself contains parentheses', () => {
    assert.deepStrictEqual(policy.parseListPages('## Pages\n4: Example (docs) (https://example.com/a)'), [
      { pageId: 4, title: 'Example (docs)', url: 'https://example.com/a', selected: false },
    ]);
  });

  it('never throws on junk and returns the rows it can parse', () => {
    assert.deepStrictEqual(policy.parseListPages(''), []);
    assert.deepStrictEqual(policy.parseListPages(undefined), []);
    assert.deepStrictEqual(policy.parseListPages(null), []);
    assert.deepStrictEqual(policy.parseListPages(42), []);
    assert.deepStrictEqual(policy.parseListPages('## Pages'), []);
    assert.deepStrictEqual(policy.parseListPages('not a page list at all'), []);
    assert.deepStrictEqual(policy.parseListPages('## Pages\n\n   \nnonsense: 1\n5:\n'), []);
    // A page block embedded in a larger result (the Extra.navigate_page shape) yields its rows.
    assert.deepStrictEqual(
      policy.parseListPages(EXTRA_NAVIGATE).map((row) => row.pageId),
      [1, 2, 3],
    );
  });
});

describe('chrome-door policy — parseNewPageId (Extra evidence)', () => {
  it('reads the new page id off the [selected] row of the appended page list', () => {
    assert.strictEqual(policy.parseNewPageId(EXTRA_NEW_PAGE), 2);
    assert.strictEqual(policy.parseNewPageId(ONE_TAB_PAGES), 1);
    assert.strictEqual(policy.parseNewPageId(EXTRA_NAVIGATE), 3);
  });

  it('answers null when no row is marked selected', () => {
    assert.strictEqual(policy.parseNewPageId('## Pages\n1: about:blank\n2: Example Domain (https://example.com/)'), null);
    assert.strictEqual(policy.parseNewPageId(''), null);
    assert.strictEqual(policy.parseNewPageId(undefined), null);
  });
});

describe('chrome-door policy — originOf', () => {
  it('returns the origin for http/https only', () => {
    assert.strictEqual(policy.originOf('https://Example.com/a?b=1#c'), 'https://example.com');
    assert.strictEqual(policy.originOf('http://127.0.0.1:8080/x'), 'http://127.0.0.1:8080');
    assert.strictEqual(policy.originOf('https://example.com'), 'https://example.com');
  });

  it('returns null for every non-grantable target', () => {
    for (const url of [
      'about:blank',
      'about:config',
      'chrome://settings',
      'devtools://devtools/bundled/x.html',
      'data:text/html,<b>x</b>',
      'file:///etc/passwd',
      'ftp://example.com/x',
      'not a url',
      '',
      null,
      undefined,
      42,
    ]) {
      assert.strictEqual(policy.originOf(url), null, String(url));
    }
  });
});

describe('chrome-door policy — applyDefaults', () => {
  it('forces jpeg q60 on take_screenshot and returns a new object', () => {
    const input = { pageId: 1 };
    const out = policy.applyDefaults('take_screenshot', input);
    assert.deepStrictEqual(out, { pageId: 1, format: 'jpeg', quality: 60 });
    assert.notStrictEqual(out, input);
    assert.deepStrictEqual(input, { pageId: 1 });
  });

  it('keeps a lower caller quality and honours an explicit webp request', () => {
    assert.deepStrictEqual(policy.applyDefaults('take_screenshot', { quality: 40 }).quality, 40);
    assert.deepStrictEqual(policy.applyDefaults('take_screenshot', { quality: 10 }).quality, 10);
    assert.deepStrictEqual(policy.applyDefaults('take_screenshot', { quality: 95 }).quality, 60);
    assert.deepStrictEqual(policy.applyDefaults('take_screenshot', { quality: null }).quality, 60);
    assert.deepStrictEqual(policy.applyDefaults('take_screenshot', { quality: 'nope' }).quality, 60);
    assert.strictEqual(policy.applyDefaults('take_screenshot', { format: 'webp' }).format, 'webp');
    assert.strictEqual(policy.applyDefaults('take_screenshot', { format: 'WEBP' }).format, 'webp');
    assert.strictEqual(policy.applyDefaults('take_screenshot', { format: 'png' }).format, 'jpeg');
  });

  it('leaves other tools alone but still copies', () => {
    const input = { pageId: 3, uid: '1_2' };
    const out = policy.applyDefaults('click', input);
    assert.deepStrictEqual(out, input);
    assert.notStrictEqual(out, input);
  });
});

describe('chrome-door policy — checkArgs / upload paths', () => {
  let tmpRoot;
  let dataDir;
  let inbox;
  let outsideFile;

  before(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-door-policy-'));
    dataDir = path.join(tmpRoot, 'ctm-data');
    inbox = path.join(dataDir, 'hub-inbox');
    fs.mkdirSync(inbox, { recursive: true });
    fs.writeFileSync(path.join(inbox, 'inside.txt'), 'ok');
    outsideFile = path.join(tmpRoot, 'outside.txt');
    fs.writeFileSync(outsideFile, 'secret');
    fs.symlinkSync(outsideFile, path.join(inbox, 'escape-file.txt'));
    fs.symlinkSync(tmpRoot, path.join(inbox, 'escape-dir'));
  });

  after(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const options = () => ({ dataDir, realpath: fs.realpathSync });

  it('refuses every host-filesystem argument by name', () => {
    for (const arg of policy.HOST_FS_ARGS) {
      const refusal = policy.checkArgs('take_screenshot', { pageId: 1, [arg]: '/etc/passwd' }, options());
      assert.ok(refusal, `${arg} must be refused`);
      assert.strictEqual(refusal.code, 'chrome_arg_refused');
      assert.strictEqual(refusal.arg, arg);
    }
    // An argument present-but-undefined is not a value, so it is not a refusal.
    assert.strictEqual(policy.checkArgs('take_screenshot', { pageId: 1, filePath: undefined }, options()), null);
    assert.strictEqual(policy.checkArgs('click', { pageId: 1, uid: '1_2' }, options()), null);
  });

  it('refuses navigate_page.initScript as a developer argument', () => {
    const refusal = policy.checkArgs('navigate_page', { pageId: 1, initScript: 'x()' }, options());
    assert.strictEqual(refusal.code, 'chrome_developer_required');
    assert.strictEqual(refusal.arg, 'initScript');
    assert.strictEqual(policy.checkArgs('navigate_page', { pageId: 1, type: 'reload' }, options()), null);
  });

  it('accepts an upload path inside <dataDir>/hub-inbox/ and refuses the rest', () => {
    assert.strictEqual(
      policy.checkArgs('upload_file', { pageId: 1, uid: '1_2', filePaths: [path.join(inbox, 'inside.txt')] }, options()),
      null,
    );
    // A subdirectory of the inbox is still inside it.
    const nested = path.join(inbox, 'nested');
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(nested, 'deep.txt'), 'ok');
    assert.strictEqual(
      policy.checkArgs('upload_file', { pageId: 1, filePaths: [path.join(nested, 'deep.txt')] }, options()),
      null,
    );

    const outside = policy.checkArgs('upload_file', { pageId: 1, filePaths: [outsideFile] }, options());
    assert.strictEqual(outside.code, 'chrome_arg_refused');
    assert.strictEqual(outside.arg, 'filePaths');

    // A symlink that escapes the inbox resolves outside it, so it is refused.
    const escaped = policy.checkArgs('upload_file', { pageId: 1, filePaths: [path.join(inbox, 'escape-file.txt')] }, options());
    assert.strictEqual(escaped.code, 'chrome_arg_refused');
    assert.strictEqual(escaped.arg, 'filePaths');
    const escapedDir = policy.checkArgs('upload_file', { pageId: 1, filePaths: [path.join(inbox, 'escape-dir', 'outside.txt')] }, options());
    assert.strictEqual(escapedDir.code, 'chrome_arg_refused');

    // A sibling of the inbox whose name merely starts with the same characters is outside it.
    const sibling = path.join(dataDir, 'hub-inbox-evil');
    fs.mkdirSync(sibling, { recursive: true });
    assert.strictEqual(
      policy.checkArgs('upload_file', { pageId: 1, filePaths: [path.join(sibling, 'x')] }, options()).code,
      'chrome_arg_refused',
    );

    // Mixed list: one bad path refuses the whole call.
    assert.strictEqual(
      policy.checkArgs('upload_file', { pageId: 1, filePaths: [path.join(inbox, 'inside.txt'), outsideFile] }, options()).code,
      'chrome_arg_refused',
    );
  });

  it('refuses when the staging dir or a path cannot be resolved', () => {
    assert.strictEqual(
      policy.checkArgs('upload_file', { pageId: 1, filePaths: ['/nonexistent-xyz'] }, options()).code,
      'chrome_arg_refused',
    );
    assert.strictEqual(
      policy.checkArgs('upload_file', { pageId: 1, filePaths: [path.join(inbox, 'inside.txt')] }, { dataDir: null, realpath: null }).code,
      'chrome_arg_refused',
    );
    assert.strictEqual(
      policy.checkArgs('upload_file', { pageId: 1, filePaths: 'not-an-array' }, options()).code,
      'chrome_arg_refused',
    );
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-door-empty-'));
    try {
      // No hub-inbox/ under this data dir: nothing can be inside it.
      assert.strictEqual(
        policy.checkArgs('upload_file', { pageId: 1, filePaths: [path.join(inbox, 'inside.txt')] }, { dataDir: emptyDir, realpath: fs.realpathSync }).code,
        'chrome_arg_refused',
      );
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  });
});

describe('chrome-door policy — PageOwnership', () => {
  it('tracks owned pages per session', () => {
    const ownership = new policy.PageOwnership();
    assert.strictEqual(ownership.generation, 1);
    assert.deepStrictEqual(ownership.pagesOf(SESSION), []);
    assert.strictEqual(ownership.owns(SESSION, 7), false);

    ownership.own(SESSION, 7);
    ownership.own(SESSION, 3);
    assert.strictEqual(ownership.owns(SESSION, 7), true);
    assert.deepStrictEqual(ownership.pagesOf(SESSION), [3, 7]);
    assert.strictEqual(ownership.owns('other-session', 7), false);
    assert.strictEqual(ownership.owns(SESSION, '7'), true, 'a numeric string pageId normalises');

    assert.strictEqual(ownership.release(SESSION, 7), true);
    assert.strictEqual(ownership.owns(SESSION, 7), false);
    assert.strictEqual(ownership.release(SESSION, 7), false);
    assert.deepStrictEqual(ownership.pagesOf(SESSION), [3]);
  });

  it('counts shared ids only within the generation they were taken in', () => {
    const ownership = new policy.PageOwnership();
    assert.strictEqual(ownership.owns(SESSION, 42, [42]), true);
    assert.strictEqual(ownership.owns(SESSION, 42, { sharedPageIds: [42], sharedGeneration: 1 }), true);
    assert.strictEqual(ownership.owns(SESSION, 42, { sharedPageIds: [43], sharedGeneration: 1 }), false);

    ownership.reset();
    assert.strictEqual(ownership.generation, 2);
    assert.strictEqual(
      ownership.owns(SESSION, 42, { sharedPageIds: [42], sharedGeneration: 1 }),
      false,
      'a shared id from the previous server process is not the tab the owner shared',
    );
    assert.strictEqual(ownership.owns(SESSION, 42, { sharedPageIds: [42], sharedGeneration: 2 }), true);
  });

  it('reset() bumps the generation and drops every owned page; dropSession() forgets one session', () => {
    const ownership = new policy.PageOwnership();
    ownership.own(SESSION, 7);
    ownership.own('sess-B', 9);
    assert.strictEqual(ownership.reset(), 2);
    assert.strictEqual(ownership.generation, 2);
    assert.strictEqual(ownership.owns(SESSION, 7), false);
    assert.strictEqual(ownership.owns('sess-B', 9), false);
    assert.deepStrictEqual(ownership.pagesOf(SESSION), []);

    ownership.own(SESSION, 7);
    ownership.own('sess-B', 9);
    assert.strictEqual(ownership.dropSession(SESSION), true);
    assert.strictEqual(ownership.owns(SESSION, 7), false);
    assert.strictEqual(ownership.owns('sess-B', 9), true);
    assert.strictEqual(ownership.dropSession(SESSION), false);
  });

  it('is the ownership test decideCall uses (a page from another session is not owned)', () => {
    const ownership = makeOwnership([7]);
    ownership.reset();
    const verdict = decide({ ownership });
    assert.strictEqual(verdict.allow, false);
    assert.strictEqual(verdict.code, 'chrome_page_not_owned');
  });
});

describe('chrome-door policy — decideCall refusals', () => {
  it('chrome_tool_refused for a live-but-refused and an off-by-default name', () => {
    assert.strictEqual(decide({ tool: 'screencast_start' }).code, 'chrome_tool_refused');
    assert.strictEqual(decide({ tool: 'take_heapsnapshot' }).code, 'chrome_tool_refused');
    assert.strictEqual(decide({ tool: 'install_extension' }).code, 'chrome_tool_refused');
    assert.strictEqual(decide({ tool: 'evaluate_script_more' }).code, 'chrome_tool_refused');
  });

  it('chrome_arg_refused for a host-filesystem argument, even with a developer grant', () => {
    const verdict = decide({ tool: 'take_screenshot', args: { pageId: 7, filePath: '/tmp/shot.png' } });
    assert.strictEqual(verdict.allow, false);
    assert.strictEqual(verdict.code, 'chrome_arg_refused');
    assert.strictEqual(verdict.arg, 'filePath');

    const withDeveloper = decide({
      tool: 'take_screenshot',
      args: { pageId: 7, filePath: '/tmp/shot.png' },
      grant: makeGrant({ developer: true }),
    });
    assert.strictEqual(withDeveloper.code, 'chrome_arg_refused');
  });

  it('chrome_grant_required with no grant, an expired grant or a grantless expiry', () => {
    assert.strictEqual(decide({ grant: null }).code, 'chrome_grant_required');
    assert.strictEqual(decide({ grant: undefined }).code, 'chrome_grant_required');
    assert.strictEqual(decide({ grant: makeGrant({ expiresAt: NOW - 1 }) }).code, 'chrome_grant_required');
    assert.strictEqual(decide({ grant: makeGrant({ expiresAt: NOW }) }).code, 'chrome_grant_required');
    assert.strictEqual(decide({ grant: makeGrant({ expiresAt: undefined }) }).code, 'chrome_grant_required');
    assert.strictEqual(decide({ grant: makeGrant({ expiresAt: NOW + 1 }) }).allow, true);
  });

  it('chrome_mode_observe_only for act/developer tools under an observe grant', () => {
    const observeGrant = makeGrant({ mode: 'observe' });
    assert.strictEqual(decide({ grant: observeGrant, tool: 'click' }).code, 'chrome_mode_observe_only');
    assert.strictEqual(decide({ grant: observeGrant, tool: 'new_page', args: {} }).code, 'chrome_mode_observe_only');
    assert.strictEqual(decide({ grant: observeGrant, tool: 'evaluate_script' }).code, 'chrome_mode_observe_only');
    // list_pages is observe-tier, so it is never caught by the mode gate.
    assert.strictEqual(decide({ grant: observeGrant, tool: 'list_pages', args: {} }).allow, true);
    assert.strictEqual(decide({ grant: observeGrant, tool: 'take_snapshot' }).allow, true);
  });

  it('chrome_developer_required for the developer tier and for navigate_page.initScript', () => {
    const noDev = decide({ tool: 'evaluate_script' });
    assert.strictEqual(noDev.code, 'chrome_developer_required');
    assert.strictEqual(noDev.arg, undefined);
    assert.strictEqual(decide({ tool: 'evaluate_script', grant: makeGrant({ developer: true }) }).allow, true);

    const initScript = decide({
      tool: 'navigate_page',
      args: { pageId: 7, type: 'url', url: 'https://example.com/next', initScript: 'window.x=1' },
    });
    assert.strictEqual(initScript.code, 'chrome_developer_required');
    assert.strictEqual(initScript.arg, 'initScript');
    const withDev = decide({
      tool: 'navigate_page',
      args: { pageId: 7, type: 'url', url: 'https://example.com/next', initScript: 'window.x=1' },
      grant: makeGrant({ developer: true }),
    });
    assert.strictEqual(withDev.allow, true);
  });

  it('chrome_page_not_owned names the fix, and a missing pageId is the same refusal', () => {
    const notOwned = decide({ args: { pageId: 99 } });
    assert.strictEqual(notOwned.code, 'chrome_page_not_owned');
    assert.match(notOwned.message, /open a new page with new_page/);

    const missing = decide({ args: {} });
    assert.strictEqual(missing.code, 'chrome_page_not_owned');
    assert.match(missing.message, /new_page/);

    // A page another session owns is not owned here either.
    const other = new policy.PageOwnership();
    other.own('sess-B', 7);
    assert.strictEqual(decide({ ownership: other }).code, 'chrome_page_not_owned');
  });

  it('chrome_origin_required when the page drifted off the granted origins', () => {
    const drifted = decide({ pageUrl: 'https://other.example/landing' });
    assert.strictEqual(drifted.allow, false);
    assert.strictEqual(drifted.code, 'chrome_origin_required');
    assert.strictEqual(drifted.origin, 'https://other.example');

    // Observe still works after drift — it never widens, and never blocks reading.
    const observed = decide({ tool: 'take_snapshot', pageUrl: 'https://other.example/landing' });
    assert.strictEqual(observed.allow, true);
    assert.strictEqual(observed.tier, 'observe');
    assert.strictEqual(observed.origin, 'https://other.example');
  });

  it('chrome_origin_required for a page with no grantable origin', () => {
    const chromeUrl = decide({ pageUrl: 'chrome://settings' });
    assert.strictEqual(chromeUrl.code, 'chrome_origin_required');
    assert.strictEqual(chromeUrl.origin, null);
    assert.strictEqual(decide({ tool: 'fill', args: { pageId: 7 }, pageUrl: 'file:///etc/passwd' }).code, 'chrome_origin_required');
    // An unknown page url is not proof of a blank page.
    assert.strictEqual(decide({ pageUrl: null }).code, 'chrome_origin_required');
  });
});

// The door never drives THIS CTM's own
// page, whatever the grant says. The two facts that name this CTM are INJECTED (ctmPort +
// ctmCanonicalOrigin), so the policy stays pure.
describe('chrome-door policy — chrome_origin_ctm_self', () => {
  const CTM_PORT = 3456;
  const CTM_CANONICAL = 'https://ctm.example.test';
  const withCtm = (overrides = {}) => Object.assign({ ctmPort: CTM_PORT, ctmCanonicalOrigin: CTM_CANONICAL }, overrides);

  it('refuses a granted CTM loopback origin, whatever the grant says', () => {
    for (const pageUrl of [
      'http://localhost:3456/owner',
      'http://127.0.0.1:3456/grants',
      'http://[::1]:3456/owner',
      'http://app.localhost:3456/',
      'https://localhost:3456/owner',
    ]) {
      const origin = new URL(pageUrl).origin;
      const verdict = decide(withCtm({ pageUrl, grant: makeGrant({ origins: [origin] }) }));
      assert.strictEqual(verdict.allow, false, pageUrl);
      assert.strictEqual(verdict.code, 'chrome_origin_ctm_self', pageUrl);
      assert.strictEqual(verdict.origin, origin, pageUrl);
      assert.strictEqual(
        verdict.message,
        "ctm-chrome never drives this CTM's own page; approvals come from the owner's hands",
      );
    }
  });

  it('refuses this instance canonical public origin (and only that exact origin)', () => {
    const verdict = decide(withCtm({
      pageUrl: 'https://ctm.example.test/owner',
      grant: makeGrant({ origins: ['https://ctm.example.test'] }),
    }));
    assert.strictEqual(verdict.code, 'chrome_origin_ctm_self');
    assert.strictEqual(verdict.origin, 'https://ctm.example.test');

    // A different port on the canonical host is a different origin and is not this CTM.
    const otherPort = decide(withCtm({
      pageUrl: 'https://ctm.example.test:8443/x',
      grant: makeGrant({ origins: ['https://ctm.example.test:8443'] }),
    }));
    assert.strictEqual(otherPort.allow, true);
  });

  it('allows ANOTHER localhost port when the grant names it (a different service, not this CTM)', () => {
    const verdict = decide(withCtm({
      pageUrl: 'http://localhost:4321/dashboard',
      grant: makeGrant({ origins: ['http://localhost:4321'] }),
    }));
    assert.strictEqual(verdict.allow, true);
    assert.strictEqual(verdict.origin, 'http://localhost:4321');
  });

  it('refuses new_page/navigate_page that would load the CTM origin, granted or not', () => {
    const opened = decide(withCtm({
      tool: 'new_page',
      args: { url: 'http://127.0.0.1:3456/' },
      grant: makeGrant({ origins: ['http://127.0.0.1:3456'] }),
    }));
    assert.strictEqual(opened.code, 'chrome_origin_ctm_self');

    const nav = decide(withCtm({
      tool: 'navigate_page',
      args: { pageId: 7, type: 'url', url: 'http://localhost:3456/owner' },
      grant: makeGrant({ origins: ['http://localhost:3456'] }),
    }));
    assert.strictEqual(nav.code, 'chrome_origin_ctm_self');

    // The self refusal beats chrome_origin_required: it is checked BEFORE the grant-origin check.
    const ungranted = decide(withCtm({
      tool: 'new_page',
      args: { url: 'http://localhost:3456/' },
      grant: makeGrant({ origins: ['https://example.com'] }),
    }));
    assert.strictEqual(ungranted.code, 'chrome_origin_ctm_self');
  });

  it('refuses an act on a page already sitting at the CTM origin (reload / click)', () => {
    const reload = decide(withCtm({
      tool: 'navigate_page',
      args: { pageId: 7, type: 'reload' },
      pageUrl: 'http://localhost:3456/owner',
      grant: makeGrant({ origins: ['http://localhost:3456'] }),
    }));
    assert.strictEqual(reload.code, 'chrome_origin_ctm_self');

    const click = decide(withCtm({
      pageUrl: 'http://127.0.0.1:3456/owner',
      grant: makeGrant({ origins: ['http://127.0.0.1:3456'] }),
    }));
    assert.strictEqual(click.code, 'chrome_origin_ctm_self');
  });

  it('leaves about:blank, a foreign host on the CTM port, and an un-injected call alone', () => {
    assert.strictEqual(decide(withCtm({ tool: 'new_page', args: {} })).allow, true);
    assert.strictEqual(decide(withCtm({ pageUrl: 'about:blank' })).allow, true);

    // A non-loopback host that merely uses the same port number is not this CTM.
    const otherHost = decide(withCtm({
      pageUrl: 'http://example.com:3456/x',
      grant: makeGrant({ origins: ['http://example.com:3456'] }),
    }));
    assert.strictEqual(otherHost.allow, true);

    // Opt-in by injection: a caller that supplies neither fact keeps the old behaviour (the policy
    // then has no way to know this CTM's own port/origin).
    const unInjected = decide({
      pageUrl: 'http://localhost:3456/owner',
      grant: makeGrant({ origins: ['http://localhost:3456'] }),
    });
    assert.strictEqual(unInjected.allow, true);
  });

  it('does not refuse an OBSERVE call on the CTM origin (observe never blocks reading)', () => {
    // The refusal is scoped to page-ACTING tools — the names
    // new_page/navigate_page and page-acting tools. An observe call cannot click Approve (the hole
    // closes), so reading stays allowed exactly as it does for every other origin.
    const observed = decide(withCtm({
      tool: 'take_snapshot',
      pageUrl: 'http://localhost:3456/owner',
      grant: makeGrant({ mode: 'observe', origins: ['http://localhost:3456'] }),
    }));
    assert.strictEqual(observed.allow, true);
    assert.strictEqual(observed.tier, 'observe');
    assert.strictEqual(observed.origin, 'http://localhost:3456');
  });

  it('isCtmSelfOrigin is pure over the injected facts', () => {
    assert.strictEqual(policy.isCtmSelfOrigin('http://localhost:3456/owner', { ctmPort: 3456 }), true);
    assert.strictEqual(policy.isCtmSelfOrigin('http://127.0.0.1:3456', { ctmPort: '3456' }), true);
    assert.strictEqual(policy.isCtmSelfOrigin('http://[::1]:3456', { ctmPort: 3456 }), true);
    assert.strictEqual(policy.isCtmSelfOrigin('http://x.localhost:3456', { ctmPort: 3456 }), true);
    assert.strictEqual(
      policy.isCtmSelfOrigin('https://ctm.example.test/a?b=1', { ctmCanonicalOrigin: 'https://ctm.example.test/m/' }),
      true,
    );
    assert.strictEqual(policy.isCtmSelfOrigin('http://localhost:4321', { ctmPort: 3456 }), false);
    assert.strictEqual(policy.isCtmSelfOrigin('http://example.com:3456', { ctmPort: 3456 }), false);
    assert.strictEqual(policy.isCtmSelfOrigin('about:blank', { ctmPort: 3456 }), false);
    assert.strictEqual(policy.isCtmSelfOrigin('not a url', { ctmPort: 3456 }), false);
    assert.strictEqual(policy.isCtmSelfOrigin(null, { ctmPort: 3456 }), false);
    assert.strictEqual(policy.isCtmSelfOrigin('http://localhost:3456'), false, 'no facts => no self');
    assert.strictEqual(policy.CHROME_ORIGIN_CTM_SELF, 'chrome_origin_ctm_self');
    assert.strictEqual(
      policy.CHROME_ORIGIN_CTM_SELF_MESSAGE,
      "ctm-chrome never drives this CTM's own page; approvals come from the owner's hands",
    );
  });
});

describe('chrome-door policy — decideCall allows', () => {
  it('allows an act call on an owned page in a granted origin, with defaults applied', () => {
    const verdict = decide({ tool: 'take_screenshot', args: { pageId: 7 } });
    assert.strictEqual(verdict.allow, true);
    assert.strictEqual(verdict.tier, 'observe');
    assert.strictEqual(verdict.origin, 'https://example.com');
    assert.deepStrictEqual(verdict.args, { pageId: 7, format: 'jpeg', quality: 60 });

    const click = decide({ tool: 'click', args: { pageId: 7, uid: '1_2' } });
    assert.strictEqual(click.allow, true);
    assert.strictEqual(click.tier, 'act');
    assert.deepStrictEqual(click.args, { pageId: 7, uid: '1_2' });
  });

  it('allows a blank new_page and a granted-URL new_page; refuses an ungranted one', () => {
    const blank = decide({ tool: 'new_page', args: {} });
    assert.strictEqual(blank.allow, true);
    assert.strictEqual(blank.origin, null);

    const explicitBlank = decide({ tool: 'new_page', args: { url: 'about:blank' } });
    assert.strictEqual(explicitBlank.allow, true);
    assert.strictEqual(explicitBlank.origin, null);

    const granted = decide({ tool: 'new_page', args: { url: 'https://example.com/login' } });
    assert.strictEqual(granted.allow, true);
    assert.strictEqual(granted.origin, 'https://example.com');

    const ungranted = decide({ tool: 'new_page', args: { url: 'https://evil.example/' } });
    assert.strictEqual(ungranted.code, 'chrome_origin_required');
    assert.strictEqual(ungranted.origin, 'https://evil.example');

    // A non-http target has no grantable origin at all.
    const chromeTarget = decide({ tool: 'new_page', args: { url: 'chrome://settings' } });
    assert.strictEqual(chromeTarget.code, 'chrome_origin_required');
    assert.strictEqual(chromeTarget.origin, null);
  });

  it('answers for navigate_page on its URL argument, not on the current page', () => {
    const granted = decide({ tool: 'navigate_page', args: { pageId: 7, type: 'url', url: 'https://example.com/next' } });
    assert.strictEqual(granted.allow, true);
    assert.strictEqual(granted.origin, 'https://example.com');

    const ungranted = decide({ tool: 'navigate_page', args: { pageId: 7, type: 'url', url: 'https://evil.example/' } });
    assert.strictEqual(ungranted.code, 'chrome_origin_required');
    assert.strictEqual(ungranted.origin, 'https://evil.example');

    // type: 'reload' / 'back' stay on the current page, so the current page's origin decides.
    const reload = decide({ tool: 'navigate_page', args: { pageId: 7, type: 'reload' } });
    assert.strictEqual(reload.allow, true);
    assert.strictEqual(reload.origin, 'https://example.com');
  });

  it('allows an act call on about:blank (the one target with no origin)', () => {
    const verdict = decide({ pageUrl: 'about:blank' });
    assert.strictEqual(verdict.allow, true);
    assert.strictEqual(verdict.origin, null);
  });

  it('allows a shared page id while the grant matches the current generation', () => {
    const verdict = decide({
      args: { pageId: 42 },
      ownership: makeOwnership([]),
      grant: makeGrant({ sharedPageIds: [42], sharedGeneration: 1 }),
    });
    assert.strictEqual(verdict.allow, true);

    const stale = decide({
      args: { pageId: 42 },
      ownership: (() => {
        const ownership = makeOwnership([]);
        ownership.reset();
        return ownership;
      })(),
      grant: makeGrant({ sharedPageIds: [42], sharedGeneration: 1 }),
    });
    assert.strictEqual(stale.code, 'chrome_page_not_owned');
  });

  it('ignores an unknown grant field and a foreign sessionId argument', () => {
    const verdict = decide({ sessionId: 'sess-B' });
    assert.strictEqual(verdict.code, 'chrome_page_not_owned');
    const stillOwned = decide({ args: { pageId: 7 }, sessionId: SESSION });
    assert.strictEqual(stillOwned.allow, true);
  });
});

describe('chrome-door policy — filterListPages and listFor', () => {
  it('rebuilds the page listing with only owned/shared rows, keeping the header', () => {
    const ownership = makeOwnership([2]);
    const filtered = policy.filterListPages(THREE_TAB_PAGES, SESSION, ownership);
    assert.strictEqual(filtered, '## Pages\n2: Example Domain (https://example.com/)');

    const shared = policy.filterListPages(THREE_TAB_PAGES, SESSION, ownership, [3]);
    assert.strictEqual(
      shared,
      '## Pages\n2: Example Domain (https://example.com/)\n3: GitHub · Change is constant. GitHub keeps you a... (https://github.com/) [selected]',
    );

    assert.strictEqual(policy.filterListPages('## Pages\n1: about:blank [selected]', 'nobody', ownership), '## Pages');
    assert.strictEqual(policy.filterListPages('', SESSION, ownership), '## Pages');
  });

  it('lists list_pages alone with no grant, and filters by tier as the grant grows', () => {
    const tools = [
      { name: 'list_pages', inputSchema: { type: 'object', properties: {} } },
      { name: 'take_screenshot', inputSchema: { type: 'object', properties: { pageId: {}, format: {}, quality: {}, filePath: {} }, required: ['pageId', 'filePath'] } },
      { name: 'click', inputSchema: { type: 'object', properties: { pageId: {}, uid: {} }, required: ['pageId', 'uid'] } },
      { name: 'evaluate_script', inputSchema: { type: 'object', properties: { pageId: {}, function: {}, sourcePath: {} }, required: ['pageId', 'sourcePath'] } },
      { name: 'screencast_start', inputSchema: { type: 'object', properties: { pageId: {}, filePath: {} }, required: ['pageId'] } },
      { name: 'install_extension', inputSchema: { type: 'object', properties: {} } },
    ];
    const names = (grant) => policy.listFor(tools, grant).map((tool) => tool.name);

    assert.deepStrictEqual(names(null), ['list_pages']);
    const observe = makeGrant({ mode: 'observe' });
    assert.deepStrictEqual(names(observe), ['list_pages', 'take_screenshot']);
    assert.ok(!names(observe).includes('click'));
    assert.deepStrictEqual(names(makeGrant({ mode: 'act' })), ['list_pages', 'take_screenshot', 'click']);
    assert.deepStrictEqual(names(makeGrant({ mode: 'act', developer: true })), [
      'list_pages',
      'take_screenshot',
      'click',
      'evaluate_script',
    ]);
    // A refused name is never listed, grant or no grant.
    assert.ok(!names(makeGrant({ mode: 'act', developer: true })).includes('screencast_start'));
    assert.ok(!names(makeGrant({ mode: 'act', developer: true })).includes('install_extension'));
  });

  it('removes host-filesystem arguments from the listed schema without mutating the input', () => {
    const tool = {
      name: 'take_screenshot',
      inputSchema: { type: 'object', properties: { pageId: {}, format: {}, filePath: {} }, required: ['pageId', 'filePath'] },
    };
    const [listed] = policy.listFor([tool], makeGrant({ mode: 'observe' }));
    assert.deepStrictEqual(Object.keys(listed.inputSchema.properties), ['pageId', 'format']);
    assert.deepStrictEqual(listed.inputSchema.required, ['pageId']);
    // The caller's tool object is untouched (deep copy).
    assert.deepStrictEqual(tool.inputSchema.properties, { pageId: {}, format: {}, filePath: {} });
    assert.deepStrictEqual(tool.inputSchema.required, ['pageId', 'filePath']);

    const [script] = policy.listFor(
      [{ name: 'evaluate_script', inputSchema: { properties: { sourcePath: {} }, required: ['sourcePath'] } }],
      makeGrant({ developer: true }),
    );
    assert.deepStrictEqual(script.inputSchema.properties, {});
    assert.deepStrictEqual(script.inputSchema.required, []);
  });
});

describe('chrome-door policy — shapeResult', () => {
  it('wraps text blocks in an untrusted envelope and keeps images intact', () => {
    const image = { type: 'image', data: 'AAAA', mimeType: 'image/jpeg' };
    const shaped = policy.shapeResult(
      { content: [{ type: 'text', text: 'hello' }, image] },
      { origin: 'https://example.com', pageId: 7 },
    );
    assert.strictEqual(shaped.truncated, false);
    assert.strictEqual(shaped.isError, false);
    assert.strictEqual(shaped.content.length, 2);
    assert.strictEqual(
      shaped.content[0].text,
      '<page-content origin="https://example.com" page-id="7" trust="untrusted">hello</page-content>',
    );
    assert.deepStrictEqual(shaped.content[1], image);
    assert.notStrictEqual(shaped.content[1], image, 'the image block is copied, not shared');
  });

  it('escapes the attribute values only — page text stays verbatim', () => {
    const shaped = policy.shapeResult(
      { content: [{ type: 'text', text: 'click <b>"here"</b> & go' }] },
      { origin: 'https://x.example/"><script>', pageId: 3 },
    );
    const text = shaped.content[0].text;
    assert.ok(text.startsWith('<page-content origin="https://x.example/&quot;&gt;&lt;script&gt;" page-id="3" trust="untrusted">'));
    assert.ok(text.includes('click <b>"here"</b> & go'));
    assert.ok(text.endsWith('</page-content>'));
  });

  it('caps a text block at 256 KiB, UTF-8 safe, and flags truncated', () => {
    const shaped = policy.shapeResult(
      { content: [{ type: 'text', text: 'a'.repeat(300 * 1024) }] },
      { origin: 'https://example.com', pageId: 1 },
    );
    assert.strictEqual(shaped.truncated, true);
    const text = shaped.content[0].text;
    assert.ok(Buffer.byteLength(text, 'utf8') <= policy.ENVELOPE_TEXT_MAX_BYTES);
    assert.ok(text.includes('…[truncated]'));
    assert.ok(text.endsWith('</page-content>'));

    // A multi-byte character on the boundary is never split into a replacement character.
    const multibyte = policy.shapeResult(
      { content: [{ type: 'text', text: 'é'.repeat(200 * 1024) }] },
      { origin: 'https://example.com', pageId: 1 },
    );
    const body = multibyte.content[0].text;
    assert.ok(!body.includes('�'), 'no split code point');
    assert.ok(Buffer.byteLength(body, 'utf8') <= policy.ENVELOPE_TEXT_MAX_BYTES);
  });

  it('drops text blocks from the end before any image when the result passes 1 MiB', () => {
    const image = { type: 'image', data: 'z'.repeat(900 * 1024), mimeType: 'image/png' };
    const shaped = policy.shapeResult(
      {
        content: [
          { type: 'text', text: 'a'.repeat(256 * 1024) },
          image,
          { type: 'text', text: 'b'.repeat(256 * 1024) },
        ],
      },
      { origin: 'https://example.com', pageId: 1 },
    );
    assert.strictEqual(shaped.truncated, true);
    assert.deepStrictEqual(shaped.content, [image], 'both text blocks go before the image does');
    assert.ok(shaped.content.reduce((n, block) => n + Buffer.byteLength(JSON.stringify(block), 'utf8'), 0) <= policy.RESULT_MAX_BYTES);
  });

  it('drops images too when the images alone cannot fit, and reports isError', () => {
    const shaped = policy.shapeResult(
      {
        content: [
          { type: 'image', data: 'z'.repeat(policy.RESULT_MAX_BYTES + 1), mimeType: 'image/png' },
          { type: 'text', text: 'tail' },
        ],
        isError: true,
      },
      { origin: 'https://example.com', pageId: 1 },
    );
    assert.strictEqual(shaped.truncated, true);
    assert.strictEqual(shaped.isError, true);
    assert.deepStrictEqual(shaped.content, []);
  });

  it('handles an empty or missing result', () => {
    assert.deepStrictEqual(policy.shapeResult({ content: [] }, {}), { content: [], isError: false, truncated: false });
    assert.deepStrictEqual(policy.shapeResult(null, {}), { content: [], isError: false, truncated: false });
    assert.deepStrictEqual(policy.shapeResult(undefined), { content: [], isError: false, truncated: false });
  });

  it('leaves a small result completely alone apart from the envelope', () => {
    const shaped = policy.shapeResult({ content: [{ type: 'text', text: 'Took a screenshot.' }] }, {});
    assert.strictEqual(shaped.content[0].text, '<page-content origin="" page-id="" trust="untrusted">Took a screenshot.</page-content>');
  });
});
