'use strict';

// The Task
// Scheduler task document and its schtasks command lines.
//
// Pure text: nothing here touches the system. Node core only.

const path = require('node:path');

const TASK_VERSION = '1.2';
const TASK_NS = 'http://schemas.microsoft.com/windows/2004/02/mit/task';
const LAUNCHER_FORMS = ['A', 'B', 'C'];

// Every value that lands in the document is escaped, so a label containing & or < cannot break it.
function xmlEscape(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// The task document: a logon trigger for one user, interactive token, least privilege, no
// time limit, and a one-minute/three-attempt restart that only covers a crash of the supervisor
// itself (the exit-42 respawn is the supervisor's own).
function renderTaskXml({ label, userSid, command, arguments: argLine = '', root }) {
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    `<Task version="${TASK_VERSION}" xmlns="${TASK_NS}">`,
    `  <RegistrationInfo><Description>${xmlEscape(label)}</Description></RegistrationInfo>`,
    `  <Triggers><LogonTrigger><Enabled>true</Enabled><UserId>${xmlEscape(userSid)}</UserId></LogonTrigger></Triggers>`,
    `  <Principals><Principal id="Author"><UserId>${xmlEscape(userSid)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>`,
    '  <Settings>',
    '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
    '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
    '    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>',
    '    <RestartOnFailure><Interval>PT1M</Interval><Count>3</Count></RestartOnFailure>',
    '    <Enabled>true</Enabled>',
    '  </Settings>',
    `  <Actions Context="Author"><Exec><Command>${xmlEscape(command)}</Command><Arguments>${xmlEscape(argLine)}</Arguments>`
      + `<WorkingDirectory>${xmlEscape(root)}</WorkingDirectory></Exec></Actions>`,
    '</Task>',
    '',
  ].join('\n');
}

// The launcher forms. Form A is the plain action; B hides the console through conhost;

// C is A plus a detached re-spawn performed by the supervisor itself. The task action carries no
// .sh, .cmd or .ps1: it names the versioned node.exe and a JavaScript entry, by absolute path.
function taskActionFor(form, { nodeExe, root, systemRoot } = {}) {
  const node = path.win32.resolve(String(nodeExe));
  const supervisor = path.win32.join(path.win32.resolve(String(root)), 'bin', 'memda-supervise.js');
  if (form === 'B') {
    const conhost = path.win32.join(String(systemRoot), 'System32', 'conhost.exe');
    return { command: conhost, arguments: `--headless "${node}" "${supervisor}"` };
  }
  if (!LAUNCHER_FORMS.includes(form)) throw new Error(`unknown launcher form: ${form}`);
  return { command: node, arguments: `"${supervisor}"` };
}

// The four schtasks verbs. `/End` is deliberately absent: stopping goes through the supervisor so
// the server can flush.
function schtasksCommands(label, xmlPath) {
  return {
    install: ['schtasks', ['/Create', '/TN', label, '/XML', xmlPath, '/F']],
    start: ['schtasks', ['/Run', '/TN', label]],
    query: ['schtasks', ['/Query', '/TN', label, '/FO', 'CSV', '/NH']],
    remove: ['schtasks', ['/Delete', '/TN', label, '/F']],
  };
}

module.exports = {
  TASK_VERSION,
  TASK_NS,
  LAUNCHER_FORMS,
  xmlEscape,
  renderTaskXml,
  taskActionFor,
  schtasksCommands,
};
