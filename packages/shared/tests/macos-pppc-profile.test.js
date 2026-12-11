'use strict';

// packages/shared/tests/macos-pppc-profile.test.js — the macOS PPPC (TCC) configuration-profile
// builder. Pure: no filesystem/process access except the opt-in `plutil -lint` on darwin.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const child_process = require('child_process');

const {
  PPPC_ROW_SERVICES,
  PPPC_PAYLOAD_PREFIX,
  PPPC_UUID_NAMESPACE,
  buildPppcProfile,
  machineSlug,
  uuidv5,
} = require('../macos-pppc-profile');

// The observed laptop node designated requirement; the `/* exists */` comments
// must survive verbatim.
const NODE_DR = 'identifier node and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */ and certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */ and certificate leaf[subject.OU] = EXAMPLE1234';

const BUNDLE = Object.freeze({
  kind: 'bundle',
  clientId: 'com.memda.app',
  path: '/Applications/Memda.app',
  teamId: null,
  tier: 2,
  designatedRequirement: 'identifier "com.memda.app" and certificate leaf = H"ab12"',
});

function bundle(overrides) {
  return Object.assign({}, BUNDLE, overrides);
}

function pathIdentity(overrides) {
  return Object.assign({
    kind: 'path',
    clientId: '/Users/u/.memda/notarized-node/bin/node',
    path: '/Users/u/.memda/notarized-node/bin/node',
    teamId: 'EXAMPLE1234',
    tier: 1,
    designatedRequirement: NODE_DR,
  }, overrides);
}

// A tiny balanced-tag parser: returns null when tags nest correctly, else a description. Text is
// ignored; only <...> tokens matter for well-formedness at our depth of nesting.
function unbalancedTag(xml) {
  const stack = [];
  const tokenRe = /<[^>]+>/g;
  let match;
  while ((match = tokenRe.exec(xml)) !== null) {
    const token = match[0];
    if (token.startsWith('<?') || token.startsWith('<!')) continue; // declaration / DOCTYPE
    if (token.startsWith('</')) {
      const name = token.slice(2, -1).trim().split(/\s+/)[0];
      const top = stack.pop();
      if (top !== name) return `closing </${name}> does not match <${top}>`;
    } else if (token.endsWith('/>')) {
      // self-closing: nothing to push
    } else {
      const name = token.slice(1, -1).trim().split(/\s+/)[0];
      stack.push(name);
    }
  }
  if (stack.length) return `unclosed tags: ${stack.join(', ')}`;
  return null;
}

test('uuidv5: RFC 4122 v5 test vector (uppercase)', () => {
  assert.equal(uuidv5('6ba7b810-9dad-11d1-80b4-00c04fd430c8', 'www.example.com'), '2ED6657D-E927-568B-95E1-2665A8AEA6A2');
});

test('constants: row services frozen, prefix and namespace fixed', () => {
  assert.ok(Object.isFrozen(PPPC_ROW_SERVICES));
  assert.equal(PPPC_PAYLOAD_PREFIX, 'com.memda.pppc.');
  assert.equal(PPPC_UUID_NAMESPACE, '6f1c1e9a-8d0b-5d2e-9a57-4c1a2f3b7e10');
  assert.deepEqual(Object.keys(PPPC_ROW_SERVICES), ['fda', 'automation_messages', 'automation_calendar', 'automation_reminders', 'calendars']);
});

test('machineSlug: lowercases, strips to [a-z0-9-], collapses, trims, caps at 63', () => {
  assert.equal(machineSlug('Mac Mini M4!'), 'mac-mini-m4');
  assert.equal(machineSlug('--a--b--'), 'a-b');
  assert.equal(machineSlug('Laptop.internal'), 'laptop-internal');
  assert.equal(machineSlug('a'.repeat(80)).length, 63);
  assert.equal(machineSlug('M4'), 'm4');
});

test('machineSlug: empty / unusable id throws TypeError', () => {
  assert.throws(() => machineSlug(''), TypeError);
  assert.throws(() => machineSlug('---'), TypeError);
  assert.throws(() => machineSlug(null), TypeError);
  assert.throws(() => machineSlug('!!!'), TypeError);
});

test('buildPppcProfile: a non-slug machineSlug throws TypeError (not an error object)', () => {
  assert.throws(() => buildPppcProfile({ identity: bundle(), rowIds: ['fda'], machineSlug: 'Not A Slug' }), TypeError);
  assert.throws(() => buildPppcProfile({ identity: bundle(), rowIds: ['fda'], machineSlug: 'a'.repeat(64) }), TypeError);
});

test('bundle identity, fda+screen → one SystemPolicyAllFiles entry, no ScreenCapture key', () => {
  const result = buildPppcProfile({ identity: bundle(), rowIds: ['fda', 'screen'], machineSlug: 'laptop' });
  assert.equal(result.ok, true);
  assert.deepEqual(result.rows, ['fda']);
  assert.equal(result.payloadIdentifier, 'com.memda.pppc.laptop');
  assert.match(result.xml, /<key>SystemPolicyAllFiles<\/key>/);
  assert.match(result.xml, /<string>bundleID<\/string>/);
  assert.match(result.xml, /<string>Allow<\/string>/);
  assert.doesNotMatch(result.xml, /ScreenCapture/);
  assert.doesNotMatch(result.xml, /<key>screen<\/key>/);
  assert.equal(result.sha256, require('crypto').createHash('sha256').update(result.xml, 'utf8').digest('hex'));
});

test('golden: the full XML for the bundle fda row is pinned byte-for-byte', () => {
  const result = buildPppcProfile({ identity: bundle(), rowIds: ['fda', 'screen'], machineSlug: 'laptop' });
  const golden = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '\t<key>PayloadContent</key>',
    '\t<array>',
    '\t\t<dict>',
    '\t\t\t<key>PayloadDisplayName</key>',
    '\t\t\t<string>Privacy Preferences Policy Control</string>',
    '\t\t\t<key>PayloadIdentifier</key>',
    '\t\t\t<string>com.memda.pppc.laptop.tcc</string>',
    '\t\t\t<key>PayloadType</key>',
    '\t\t\t<string>com.apple.TCC.configuration-profile-policy</string>',
    '\t\t\t<key>PayloadUUID</key>',
    '\t\t\t<string>72DE75BF-801C-5C7F-9F7B-4D34FA3DEF92</string>',
    '\t\t\t<key>PayloadVersion</key>',
    '\t\t\t<integer>1</integer>',
    '\t\t\t<key>Services</key>',
    '\t\t\t<dict>',
    '\t\t\t\t<key>SystemPolicyAllFiles</key>',
    '\t\t\t\t<array>',
    '\t\t\t\t\t<dict>',
    '\t\t\t\t\t\t<key>Authorization</key>',
    '\t\t\t\t\t\t<string>Allow</string>',
    '\t\t\t\t\t\t<key>CodeRequirement</key>',
    '\t\t\t\t\t\t<string>identifier &quot;com.memda.app&quot; and certificate leaf = H&quot;ab12&quot;</string>',
    '\t\t\t\t\t\t<key>Comment</key>',
    '\t\t\t\t\t\t<string>Memda fda</string>',
    '\t\t\t\t\t\t<key>Identifier</key>',
    '\t\t\t\t\t\t<string>com.memda.app</string>',
    '\t\t\t\t\t\t<key>IdentifierType</key>',
    '\t\t\t\t\t\t<string>bundleID</string>',
    '\t\t\t\t\t\t<key>StaticCode</key>',
    '\t\t\t\t\t\t<false/>',
    '\t\t\t\t\t</dict>',
    '\t\t\t\t</array>',
    '\t\t\t</dict>',
    '\t\t</dict>',
    '\t</array>',
    '\t<key>PayloadDisplayName</key>',
    '\t<string>Memda privacy access</string>',
    '\t<key>PayloadIdentifier</key>',
    '\t<string>com.memda.pppc.laptop</string>',
    '\t<key>PayloadRemovalDisallowed</key>',
    '\t<false/>',
    '\t<key>PayloadScope</key>',
    '\t<string>System</string>',
    '\t<key>PayloadType</key>',
    '\t<string>Configuration</string>',
    '\t<key>PayloadUUID</key>',
    '\t<string>6A8E8D31-6CD0-5B1B-8F72-3600D919B3A1</string>',
    '\t<key>PayloadVersion</key>',
    '\t<integer>1</integer>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
  assert.equal(result.xml, golden);
});

test('path identity → IdentifierType path, Identifier = path, CodeRequirement verbatim', () => {
  const result = buildPppcProfile({ identity: pathIdentity(), rowIds: ['fda'], machineSlug: 'laptop' });
  assert.equal(result.ok, true);
  assert.match(result.xml, /<key>IdentifierType<\/key>\n\t+<string>path<\/string>/);
  assert.match(result.xml, /<key>Identifier<\/key>\n\t+<string>\/Users\/u\/\.memda\/notarized-node\/bin\/node<\/string>/);
  assert.ok(result.xml.includes('/* exists */'), 'the /* exists */ comment is kept');
  assert.ok(result.xml.includes('certificate leaf[subject.OU] = EXAMPLE1234'), 'the requirement tail is kept');
  assert.ok(result.xml.includes('[field.1.2.840.113635.100.6.2.6]'), 'the OID field is kept');
});

test('CodeRequirement is trimmed but otherwise verbatim', () => {
  const identity = pathIdentity({ designatedRequirement: `  ${NODE_DR}  ` });
  const result = buildPppcProfile({ identity, rowIds: ['fda'], machineSlug: 'm1' });
  assert.ok(result.xml.includes(`<string>${NODE_DR.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')}</string>`));
});

test('automation_messages → AppleEvents entry with the observed receiver', () => {
  const result = buildPppcProfile({ identity: bundle(), rowIds: ['automation_messages'], machineSlug: 'laptop' });
  assert.equal(result.ok, true);
  assert.match(result.xml, /<key>AppleEvents<\/key>/);
  assert.match(result.xml, /<key>AEReceiverIdentifier<\/key>\n\t+<string>com\.apple\.MobileSMS<\/string>/);
  assert.match(result.xml, /<key>AEReceiverIdentifierType<\/key>\n\t+<string>bundleID<\/string>/);
  assert.match(result.xml, /<key>AEReceiverCodeRequirement<\/key>\n\t+<string>identifier &quot;com\.apple\.MobileSMS&quot; and anchor apple<\/string>/);
});

test('calendar / reminders receivers use the observed requirements', () => {
  const calendar = buildPppcProfile({ identity: bundle(), rowIds: ['automation_calendar'], machineSlug: 'm' });
  assert.match(calendar.xml, /<string>com\.apple\.iCal<\/string>/);
  assert.match(calendar.xml, /identifier &quot;com\.apple\.iCal&quot; and anchor apple/);
  const reminders = buildPppcProfile({ identity: bundle(), rowIds: ['automation_reminders'], machineSlug: 'm' });
  assert.match(reminders.xml, /<string>com\.apple\.reminders<\/string>/);
  assert.match(reminders.xml, /identifier &quot;com\.apple\.reminders&quot; and anchor apple/);
});

test('multiple AppleEvents rows → one entry each, ordered by row id', () => {
  const result = buildPppcProfile({
    identity: bundle(),
    rowIds: ['automation_reminders', 'automation_messages', 'automation_calendar'],
    machineSlug: 'm',
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.rows, ['automation_calendar', 'automation_messages', 'automation_reminders']);
  const receivers = [...result.xml.matchAll(/<key>AEReceiverIdentifier<\/key>\n\t+<string>([^<]*)<\/string>/g)].map((m) => m[1]);
  assert.deepEqual(receivers, ['com.apple.iCal', 'com.apple.MobileSMS', 'com.apple.reminders']);
});

test('calendars row → Calendar service', () => {
  const result = buildPppcProfile({ identity: bundle(), rowIds: ['calendars'], machineSlug: 'm' });
  assert.match(result.xml, /<key>Calendar<\/key>/);
  assert.doesNotMatch(result.xml, /AEReceiverIdentifier/);
});

test('service keys are emitted sorted (ASCII): AppleEvents, Calendar, SystemPolicyAllFiles', () => {
  const result = buildPppcProfile({
    identity: bundle(),
    rowIds: ['fda', 'calendars', 'automation_messages'],
    machineSlug: 'm',
  });
  const marker = '<key>Services</key>';
  const servicesBlock = result.xml.slice(result.xml.indexOf(marker) + marker.length);
  const keys = [...servicesBlock.matchAll(/<key>([A-Za-z]+)<\/key>\n\t+<array>/g)].map((m) => m[1]);
  assert.deepEqual(keys, ['AppleEvents', 'Calendar', 'SystemPolicyAllFiles']);
});

test('tier 3 or a cdhash requirement → identity_unstable', () => {
  assert.deepEqual(buildPppcProfile({ identity: bundle({ tier: 3 }), rowIds: ['fda'], machineSlug: 'm' }), { ok: false, error: 'identity_unstable' });
  assert.deepEqual(buildPppcProfile({ identity: bundle({ designatedRequirement: 'cdhash H"ec18"' }), rowIds: ['fda'], machineSlug: 'm' }), { ok: false, error: 'identity_unstable' });
  assert.deepEqual(buildPppcProfile({ identity: bundle({ designatedRequirement: '' }), rowIds: ['fda'], machineSlug: 'm' }), { ok: false, error: 'identity_unstable' });
  assert.deepEqual(buildPppcProfile({ identity: bundle({ designatedRequirement: null }), rowIds: ['fda'], machineSlug: 'm' }), { ok: false, error: 'identity_unstable' });
  assert.deepEqual(buildPppcProfile({ identity: bundle({ designatedRequirement: '   ' }), rowIds: ['fda'], machineSlug: 'm' }), { ok: false, error: 'identity_unstable' });
});

test('invalid identities → identity_invalid', () => {
  assert.deepEqual(buildPppcProfile({ identity: undefined, rowIds: ['fda'], machineSlug: 'm' }), { ok: false, error: 'identity_invalid' });
  assert.deepEqual(buildPppcProfile({ identity: bundle({ kind: 'weird' }), rowIds: ['fda'], machineSlug: 'm' }), { ok: false, error: 'identity_invalid' });
  assert.deepEqual(buildPppcProfile({ identity: bundle({ clientId: 'memdaapp' }), rowIds: ['fda'], machineSlug: 'm' }), { ok: false, error: 'identity_invalid' });
  assert.deepEqual(buildPppcProfile({ identity: pathIdentity({ path: 'relative/node' }), rowIds: ['fda'], machineSlug: 'm' }), { ok: false, error: 'identity_invalid' });
});

test('only screen/notifications (or unknown ids) → no_grantable_rows', () => {
  assert.deepEqual(buildPppcProfile({ identity: bundle(), rowIds: ['screen'], machineSlug: 'm' }), { ok: false, error: 'no_grantable_rows' });
  assert.deepEqual(buildPppcProfile({ identity: bundle(), rowIds: ['notifications', 'screen'], machineSlug: 'm' }), { ok: false, error: 'no_grantable_rows' });
  assert.deepEqual(buildPppcProfile({ identity: bundle(), rowIds: ['bogus'], machineSlug: 'm' }), { ok: false, error: 'no_grantable_rows' });
  assert.deepEqual(buildPppcProfile({ identity: bundle(), rowIds: [], machineSlug: 'm' }), { ok: false, error: 'no_grantable_rows' });
  assert.deepEqual(buildPppcProfile({ identity: bundle(), rowIds: undefined, machineSlug: 'm' }), { ok: false, error: 'no_grantable_rows' });
});

test('error precedence: identity_invalid wins over identity_unstable and no_grantable_rows', () => {
  assert.deepEqual(buildPppcProfile({ identity: bundle({ kind: 'weird', tier: 3 }), rowIds: ['screen'], machineSlug: 'm' }), { ok: false, error: 'identity_invalid' });
  assert.deepEqual(buildPppcProfile({ identity: bundle({ clientId: 'nope', tier: 3 }), rowIds: ['fda'], machineSlug: 'm' }), { ok: false, error: 'identity_invalid' });
  // valid identity, unstable, and no grantable row → identity_unstable, not no_grantable_rows
  assert.deepEqual(buildPppcProfile({ identity: bundle({ tier: 3 }), rowIds: ['screen'], machineSlug: 'm' }), { ok: false, error: 'identity_unstable' });
});

test('same input twice → identical xml and sha256', () => {
  const a = buildPppcProfile({ identity: bundle(), rowIds: ['fda', 'automation_messages'], machineSlug: 'laptop' });
  const b = buildPppcProfile({ identity: bundle(), rowIds: ['fda', 'automation_messages'], machineSlug: 'laptop' });
  assert.equal(a.xml, b.xml);
  assert.equal(a.sha256, b.sha256);
});

test('reordered rowIds → identical output and rows', () => {
  const a = buildPppcProfile({ identity: bundle(), rowIds: ['fda', 'automation_messages', 'calendars'], machineSlug: 'm' });
  const b = buildPppcProfile({ identity: bundle(), rowIds: ['calendars', 'automation_messages', 'fda'], machineSlug: 'm' });
  assert.equal(a.xml, b.xml);
  assert.equal(a.sha256, b.sha256);
  assert.deepEqual(a.rows, b.rows);
});

test('duplicate rowIds collapse to a single entry', () => {
  const result = buildPppcProfile({ identity: bundle(), rowIds: ['fda', 'fda', 'fda'], machineSlug: 'm' });
  assert.deepEqual(result.rows, ['fda']);
  assert.equal([...result.xml.matchAll(/<key>SystemPolicyAllFiles<\/key>/g)].length, 1);
});

test('no <key>Allowed</key> anywhere', () => {
  for (const rowIds of [['fda'], ['automation_messages'], ['calendars'], ['fda', 'calendars', 'automation_calendar']]) {
    const result = buildPppcProfile({ identity: bundle(), rowIds, machineSlug: 'm' });
    assert.equal(result.ok, true);
    assert.doesNotMatch(result.xml, /<key>Allowed<\/key>/);
  }
});

test('displayName customizes the outer PayloadDisplayName', () => {
  const result = buildPppcProfile({ identity: bundle(), rowIds: ['fda'], machineSlug: 'm', displayName: 'Memda Test' });
  assert.match(result.xml, /<key>PayloadDisplayName<\/key>\n\t<string>Memda Test privacy access<\/string>/);
});

test('XML escaping helpers: ampersand, angle brackets, quotes and apostrophes', () => {
  const dr = 'identifier "x&y<z>" and info[1] = "a\'b"';
  const result = buildPppcProfile({ identity: bundle({ designatedRequirement: dr }), rowIds: ['fda'], machineSlug: 'm' });
  assert.ok(result.xml.includes('&amp;'), '& escaped');
  assert.ok(result.xml.includes('&lt;'), '< escaped');
  assert.ok(result.xml.includes('&gt;'), '> escaped');
  assert.ok(result.xml.includes('&quot;'), '" escaped');
  assert.ok(result.xml.includes('&apos;'), "' escaped");
  assert.equal(unbalancedTag(result.xml), null);
});

test('XML well-formedness: balanced tags (simple stack parser)', () => {
  assert.equal(unbalancedTag(buildPppcProfile({ identity: bundle(), rowIds: ['fda', 'calendars', 'automation_messages'], machineSlug: 'm' }).xml), null);
  assert.equal(unbalancedTag(buildPppcProfile({ identity: pathIdentity(), rowIds: ['fda'], machineSlug: 'm' }).xml), null);
  // the parser itself catches a mismatch
  assert.notEqual(unbalancedTag('<dict><array></dict>'), null);
});

test('XML well-formedness: plutil -lint on darwin (skipped otherwise)', { skip: process.platform !== 'darwin' }, () => {
  const result = buildPppcProfile({ identity: bundle(), rowIds: ['fda', 'automation_messages', 'calendars'], machineSlug: 'm' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pppc-'));
  const file = path.join(dir, 'profile.mobileconfig');
  try {
    fs.writeFileSync(file, result.xml);
    child_process.execFileSync('plutil', ['-lint', file]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
