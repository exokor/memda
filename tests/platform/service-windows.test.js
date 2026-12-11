'use strict';

// packages/shared/platform/service-windows.js and its sibling,
// packages/shared/platform/windows-service-record.js (the record: the service directory, the two
// files and the dial-failure classifiers).
//
// The module is pure text, so the document it renders is checked structurally here: every tag is
// balanced, every setting appears with its value, and a label carrying & or < cannot break it.
// The record seam is exercised beside it — it requires THIS module's renderers, and a win32 writer's
// record written to a throwaway temp home is what the supervisor reads at every spawn.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');

const service = require('../../packages/shared/platform/service-windows.js');
const record = require('../../packages/shared/platform/windows-service-record.js');

const tempHomes = [];

after(() => {
  for (const dir of tempHomes) fs.rmSync(dir, { recursive: true, force: true });
});

function tempHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-platform-record-'));
  tempHomes.push(dir);
  return dir;
}

// A minimal well-formedness check (Node core has no XML parser): every tag opens, closes or
// self-closes in order, the stack empties, and no markup leaks into text.
function assertWellFormed(document) {
  const xml = document.replace(/^<\?xml[^>]*\?>\s*/, '');
  const stack = [];
  const tagRe = /<(\/?)([A-Za-z_][\w.:-]*)([^>]*?)(\/?)>/g;
  let cursor = 0;
  let match;
  while ((match = tagRe.exec(xml)) !== null) {
    assert.equal(xml.slice(cursor, match.index).includes('<'), false, `stray "<" before ${match[0]}`);
    cursor = tagRe.lastIndex;
    if (match[1] === '/') assert.equal(stack.pop(), match[2], `unbalanced close tag ${match[0]}`);
    else if (match[4] !== '/') stack.push(match[2]);
  }
  assert.equal(xml.slice(cursor).includes('<'), false, 'stray "<" after the last tag');
  assert.deepEqual(stack, [], 'every element is closed');
}

const FIELDS = {
  label: 'Memda server',
  userSid: 'S-1-5-21-1111111111-2222222222-3333333333-1001',
  command: 'C:\\Program Files\\nodejs\\node.exe',
  arguments: '"C:\\apps\\memda\\bin\\memda-supervise.js"',
  root: 'C:\\apps\\memda',
};

test('renderTaskXml is well-formed and carries every setting with its value', () => {
  const xml = service.renderTaskXml(FIELDS);
  assert.equal(xml.split('\n')[0], '<?xml version="1.0" encoding="UTF-16"?>');
  assert.match(xml, new RegExp(`<Task version="${service.TASK_VERSION}" xmlns="${service.TASK_NS.replace(/[/.]/g, '\\$&')}">`));
  assertWellFormed(xml);
  for (const fragment of [
    '<LogonTrigger><Enabled>true</Enabled>',
    `<UserId>${FIELDS.userSid}</UserId></LogonTrigger>`,
    '<Principal id="Author">',
    '<LogonType>InteractiveToken</LogonType>',
    '<RunLevel>LeastPrivilege</RunLevel>',
    '<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    '<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
    '<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
    '<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>',
    '<RestartOnFailure><Interval>PT1M</Interval><Count>3</Count></RestartOnFailure>',
    '<Actions Context="Author"><Exec>',
    `<Command>${FIELDS.command}</Command>`,
    `<WorkingDirectory>${FIELDS.root}</WorkingDirectory>`,
    '</Task>',
  ]) {
    assert.ok(xml.includes(fragment), `missing ${fragment}`);
  }
  // The argument line is present, escaped as one element (its quotes are escaped too).
  assert.ok(xml.includes(`<Arguments>${service.xmlEscape(FIELDS.arguments)}</Arguments>`));
  // No element is enabled twice by accident: the one <Enabled>true</Enabled> pair per container.
  assert.equal((xml.match(/<Enabled>true<\/Enabled>/g) || []).length, 2);
});

test('a label containing & and < is escaped and cannot break the document', () => {
  const xml = service.renderTaskXml({ ...FIELDS, label: 'A & B <x> "q" \'a\'' });
  assert.ok(xml.includes('<Description>A &amp; B &lt;x&gt; &quot;q&quot; &apos;a&apos;</Description>'));
  assert.equal(xml.includes('<x>'), false);
  assertWellFormed(xml);
  assert.equal(service.xmlEscape('&<>"\'', 'unused'), '&amp;&lt;&gt;&quot;&apos;');
  assert.equal(service.xmlEscape(12), '12');
});

test('taskActionFor renders launcher forms A, B and C with no shell script in the action', () => {
  const options = { nodeExe: 'C:\\Program Files\\nodejs\\node.exe', root: 'C:\\apps\\memda', systemRoot: 'C:\\Windows' };
  const supervisor = path.win32.join(path.win32.resolve('C:\\apps\\memda'), 'bin', 'memda-supervise.js');
  assert.deepEqual(service.taskActionFor('A', options), {
    command: 'C:\\Program Files\\nodejs\\node.exe',
    arguments: `"${supervisor}"`,
  });
  assert.deepEqual(service.taskActionFor('C', options), service.taskActionFor('A', options));
  assert.deepEqual(service.taskActionFor('B', options), {
    command: 'C:\\Windows\\System32\\conhost.exe',
    arguments: `--headless "C:\\Program Files\\nodejs\\node.exe" "${supervisor}"`,
  });
  assert.deepEqual(service.LAUNCHER_FORMS, ['A', 'B', 'C']);
  assert.throws(() => service.taskActionFor('D', options), /unknown launcher form/);
});

test('schtasksCommands renders the four verbs and never stops a task directly', () => {
  const commands = service.schtasksCommands('Memda Server', 'C:\\apps\\memda\\memda-task.xml');
  assert.deepEqual(Object.keys(commands).sort(), ['install', 'query', 'remove', 'start']);
  assert.deepEqual(commands.install, ['schtasks', ['/Create', '/TN', 'Memda Server', '/XML', 'C:\\apps\\memda\\memda-task.xml', '/F']]);
  assert.deepEqual(commands.start, ['schtasks', ['/Run', '/TN', 'Memda Server']]);
  assert.deepEqual(commands.query, ['schtasks', ['/Query', '/TN', 'Memda Server', '/FO', 'CSV', '/NH']]);
  assert.deepEqual(commands.remove, ['schtasks', ['/Delete', '/TN', 'Memda Server', '/F']]);
  for (const [, args] of Object.values(commands)) {
    assert.equal(args.includes('/End'), false, 'stopping goes through the supervisor, never /End');
  }
});

// --- windows-service-record.js: the record the installer writes and the supervisor reads ---

const RECORD_BRAND = Object.freeze({ homeDirName: '.memda', serviceLabel: 'com.memda.server' });
const RECORD_SPEC = Object.freeze({
  label: RECORD_BRAND.serviceLabel,
  node: String.raw`C:\Users\example-user\.memda\runtimes\node.exe`,
  entry: String.raw`C:\Users\example-user\.memda\slots\2026.11.21-01\app\ctm-service-entry.js`,
  cwd: String.raw`C:\Users\example-user\.memda\slots\2026.11.21-01`,
  port: '45678',
});
const RECORD_SID = 'S-1-5-21-1000000000-2000000000-3000000000-1001';

test('the record paths, launch.json and the UTF-16LE task.xml are rendered for a win32 home', () => {
  const home = tempHome();
  const endpoint = { kind: 'pipe', address: '\\\\.\\pipe\\memda-0123456789abcdef', secretHex: 'ab'.repeat(32) };
  assert.equal(
    record.windowsServiceDir(home, RECORD_BRAND),
    path.join(home, RECORD_BRAND.homeDirName, record.WINDOWS_SERVICE_DIR_NAME, RECORD_BRAND.serviceLabel),
  );
  assert.equal(record.windowsTaskXmlPath(home, RECORD_BRAND), path.join(record.windowsServiceDir(home, RECORD_BRAND), record.TASK_XML_NAME));
  assert.equal(record.windowsLaunchJsonPath(home, RECORD_BRAND), path.join(record.windowsServiceDir(home, RECORD_BRAND), record.LAUNCH_JSON_NAME));

  const launch = JSON.parse(record.launchJsonContent({
    node: RECORD_SPEC.node,
    entry: RECORD_SPEC.entry,
    cwd: RECORD_SPEC.cwd,
    port: RECORD_SPEC.port,
    log: path.join(home, '.memda', 'logs', 'ctm.log'),
    endpoint,
    env: { CTM_EGRESS_PROXY: 'http://127.0.0.1:8899' },
  }));
  assert.equal(launch.schema, record.LAUNCH_SCHEMA);
  assert.equal(launch.env.CTM_PORT, RECORD_SPEC.port);
  assert.equal(launch.env.CTM_HOST, '127.0.0.1');
  assert.equal(launch.env.CTM_EGRESS_PROXY, 'http://127.0.0.1:8899');

  const written = record.writeWindowsServiceRecord({
    home,
    label: RECORD_SPEC.label,
    node: RECORD_SPEC.node,
    entry: RECORD_SPEC.entry,
    cwd: RECORD_SPEC.cwd,
    port: RECORD_SPEC.port,
    env: {},
    log: path.join(home, '.memda', 'logs', 'ctm.log'),
    endpoint,
    sid: RECORD_SID,
    brand: RECORD_BRAND,
    fs,
  });
  assert.equal(written.dir, record.windowsServiceDir(home, RECORD_BRAND));
  assert.equal(written.launchPath, record.windowsLaunchJsonPath(home, RECORD_BRAND));
  assert.equal(written.taskXmlPath, record.windowsTaskXmlPath(home, RECORD_BRAND));
  assert.equal(fs.readFileSync(written.launchPath, 'utf8'), written.launch);
  assert.equal(fs.statSync(written.launchPath).mode & 0o777, record.FILE_MODE, 'the record is user-private');
  // task.xml is UTF-16LE with a BOM, and `encodedContent` is the ONE encoder both writers agree on.
  const bytes = fs.readFileSync(written.taskXmlPath);
  assert.deepEqual([...bytes.subarray(0, 2)], [0xff, 0xfe]);
  assert.deepEqual(bytes, record.encodedContent(written.taskXml, record.TASK_XML_ENCODING));
  assert.equal(record.encodedContent('plain', 'utf8'), 'plain');
  assert.ok(bytes.subarray(2).toString('utf16le').includes(`<UserId>${RECORD_SID}</UserId>`), 'the logon trigger names the caller\'s SID');
  // The schtasks install line comes from the seam's own renderer.
  assert.deepEqual(written.install, { file: 'schtasks', args: ['/Create', '/TN', RECORD_SPEC.label, '/XML', written.taskXmlPath, '/F'] });
  assert.deepEqual(written.supervisor.args, [String.raw`C:\Users\example-user\.memda\slots\2026.11.21-01\bin\memda-supervise.js`, '--label', RECORD_SPEC.label]);
});

test('the SID probe and the quiesce classifiers answer from the fs error\'s own fields', () => {
  assert.equal(
    record.currentUserSid({ run: () => '"EXAMPLE\\example-user","S-1-5-21-1000000000-2000000000-3000000000-1001"\r\n' }),
    RECORD_SID,
  );
  assert.equal(record.currentUserSid({ run: () => { throw new Error('whoami is not on this box'); } }), '');

  const missingRecord = Object.assign(new Error('ENOENT: no such file or directory, open'), {
    code: 'ENOENT',
    syscall: 'open',
    path: String.raw`C:\Users\example-user\.memda\service\com.memda.server\launch.json`,
  });
  assert.equal(record.launchRecordMissing(missingRecord), true);
  assert.equal(record.launchRecordMissing(Object.assign(new Error('other'), { code: 'ENOENT', syscall: 'open', path: '/etc/shadow' })), false);
  // `local-endpoint.js` normalizes "no server at this pipe" to ENDPOINT_GONE; the raw ECONNREFUSED is
  // accepted too, and an in-band refusal is never a successful quiesce.
  assert.equal(record.supervisorUnreachable(Object.assign(new Error('gone'), { code: 'ENDPOINT_GONE' })), true);
  assert.equal(record.supervisorUnreachable(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })), true);
  assert.equal(record.supervisorUnreachable(Object.assign(new Error('refused'), { code: 'ENDPOINT_AUTH' })), false);
  assert.equal(record.nothingToQuiesce(missingRecord), true, 'a record that was never written is nothing to quiesce');
  assert.equal(record.nothingToQuiesce(null), false, 'a non-error is never a successful quiesce');
});
