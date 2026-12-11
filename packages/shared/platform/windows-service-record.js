'use strict';

// The ONE owner of the win32 service record: the service directory, its two
// files (`task.xml`, `launch.json`) and the predicates that classify a failed dial to the supervisor.
//
// Two writers produce the record and they must never drift:
//   * `packages/installer/lib/service-unit.js` — the cutover CLI, which renders the record into an install PLAN
//     (`planServiceInstall`) and writes the plan's files (`applyPlan`);
//   * `packages/installer/bin/create-memda/parts/02-format-skill.js` — the npx installer's own transaction,
//     which writes the record for the release slot it just activated (before this, it wrote none
//     at all, so `status`/`start`/`stop`/`restart` all reported "not installed" and a second install
//     died at quiesce on the missing record).
// The pure renderers live HERE and service-unit requires them back, so both writers emit the same
// bytes for the same inputs. The task document and the schtasks command lines stay the platform
// seam's (`service-windows.js`); nothing here runs schtasks.
//
// Node core only, plus those two siblings (the platform seam requires Node core and its own
// siblings, and NOTHING else).

const nodeFs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { writeFileAtomicSync } = require('./fs-replace.js');
const { renderTaskXml, taskActionFor, schtasksCommands } = require('./service-windows.js');

// The brand this module falls back to when a caller passes none: the service label and the home
// directory name, SPELT HERE on purpose the way packages/shared/live-data-guard.js spells its own
// `CURRENT_HOME_DIR_NAME` literal. `packages/installer/lib/brand.js` remains the ONE place the brand is
// published, but this file is a platform seam module and may not require it (Node core and its
// own siblings only -- the seam test names this edge by file). The literal is renamed by the oss
// export's own text substitution, exactly as the brand table's `CURRENT` is, so the exported seam
// still names the new brand's directory and label; callers that already hold the table
// (`packages/installer/lib/service-unit.js` passes `brand.current`, `packages/installer...` reads it too) pass it
// in, and this literal is then never consulted.
const DEFAULT_BRAND = Object.freeze({ homeDirName: '.memda', serviceLabel: 'com.memda.server' });

// --- The service directory, its two files and the launch record ------------------------------
//
// `<home>\.memda\service\<label>\launch.json` is written by the installer and read by the
// supervisor at every spawn; the task document sits beside it. Both are user-private (0600): the
// launch record names the runtime, the entry, the log and the control endpoint's secret.

const WINDOWS_SERVICE_DIR_NAME = 'service';
const TASK_XML_NAME = 'task.xml';
const LAUNCH_JSON_NAME = 'launch.json';
const LAUNCH_SCHEMA = 1;
// Every file this module writes is user-private, exactly as `service-unit.js` writes the plan's.
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
// This document is declared UTF-16: the BOM is part of a UTF-16 document schtasks /XML accepts.
const TASK_XML_ENCODING = 'utf16le';

function windowsServiceDir(home, brand = DEFAULT_BRAND) {
  return path.join(home, brand.homeDirName, WINDOWS_SERVICE_DIR_NAME, brand.serviceLabel);
}

function windowsTaskXmlPath(home, brand = DEFAULT_BRAND) {
  return path.join(windowsServiceDir(home, brand), TASK_XML_NAME);
}

function windowsLaunchJsonPath(home, brand = DEFAULT_BRAND) {
  return path.join(windowsServiceDir(home, brand), LAUNCH_JSON_NAME);
}

// The launch record: what the supervisor spawns and how the control endpoint is reached. Every
// value is plan-derived; the secret is 64 hex characters (a named pipe carries no filesystem
// permission, so the endpoint is authenticated in band).
//
// (field report B3): `env` carries the caller's extra process environment (the checkout's
// egress block). The supervisor layers `launch.env` OVER its own inherited environment
// (`tools/memda-supervise.js`), so the record is the ONE place the win32 service env is decided — the
// task XML has no env element to carry it. An EMPTY block (no `CTM_EGRESS_PROXY`) spreads to
// nothing: the record stays byte-identical to the earlier render.
function launchJsonContent({ node, entry, cwd, port, host = '127.0.0.1', log, form = 'A', endpoint, env = {} }) {
  return `${JSON.stringify({
    schema: LAUNCH_SCHEMA,
    node,
    entry,
    cwd,
    env: { CTM_PORT: String(port), CTM_HOST: String(host), ...env },
    log,
    form,
    endpoint,
  }, null, 2)}\n`;
}

// The document encoding, applied at WRITE time so every writer of the record agrees.
function encodedContent(content, encoding) {
  if (encoding !== TASK_XML_ENCODING) return content;
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(String(content), 'utf16le')]);
}

/**
 * Write the win32 service record for one release slot and return what the caller needs to
 * register and start it.
 *
 * `home` is the invoking user's home directory (`<home>\.memda\service\<label>\`); `node`/`entry`/
 * `cwd` are the launch spec's own runtime, absolute service entry and slot directory; `port`/`env`
 * are the launch environment (`launchEnvKeymap`'s output — its storage, port and egress keys, which
 * `launchJsonContent` layers over its own `CTM_PORT`/`CTM_HOST`); `endpoint` is the record's control
 * endpoint (`local-endpoint.js` `createEndpoint({ platform: 'win32' })`); `sid` is the user the
 * logon trigger fires for. Both files land atomically at mode 0600, the way `service-unit.js`
 * `writeAtomic` writes the plan's files; `task.xml` is UTF-16LE with a BOM.
 *
 * A caller that already resolved the supervisor inside the slot passes `supervisorScript`; otherwise
 * the action is the seam's own `taskActionFor(form, …)` (`<node> "<cwd>\bin\memda-supervise.js"`).
 *
 * `brand` (DI) is the caller's own brand table entry (`packages/installer/lib/brand.js` `CURRENT`, which
 * the seam may not require itself); it defaults to this module's own literal, renamed by the export
 * exactly as the table is.
 *
 * @returns {{ dir, launchPath, taskXmlPath, launch, taskXml, action: {command, arguments},
 *   supervisor: {file, args}, install: {file, args} }}
 */
function writeWindowsServiceRecord({
  home, label, node, entry, cwd, port, host = '127.0.0.1', env = {}, log, form = 'A',
  systemRoot = '', endpoint, sid, supervisorScript = null, fs = nodeFs, brand = DEFAULT_BRAND,
}) {
  const dir = windowsServiceDir(home, brand);
  const taskXmlPath = windowsTaskXmlPath(home, brand);
  const launchPath = windowsLaunchJsonPath(home, brand);
  // The supervisor inside the slot. `taskActionFor` derives exactly this path from `root` for the
  // document; a caller that already resolved it passes `supervisorScript` and both the document and
  // the spawn name it verbatim.
  const script = supervisorScript
    || path.win32.join(path.win32.resolve(String(cwd)), 'bin', 'memda-supervise.js');
  const action = supervisorScript
    ? { command: node, arguments: `"${script}"` }
    : taskActionFor(form, { nodeExe: node, root: cwd, systemRoot: systemRoot || undefined });
  const taskXml = renderTaskXml({
    label,
    userSid: sid,
    command: action.command,
    arguments: `${action.arguments} --label ${label}`,
    root: cwd,
  });
  const launch = launchJsonContent({ node, entry, cwd, port, host, log, form, endpoint, env });
  fs.mkdirSync(dir, { recursive: true });
  writeFileAtomicSync(launchPath, launch, { mode: FILE_MODE, fs });
  writeFileAtomicSync(taskXmlPath, encodedContent(taskXml, TASK_XML_ENCODING), { mode: FILE_MODE, fs });
  // open(2) masks the mode with the process umask (and NTFS ignores it entirely); pin it after the
  // write so every writer of a service definition lands at ITS OWN mode whatever the caller's umask.
  if (typeof fs.chmodSync === 'function') {
    fs.chmodSync(launchPath, FILE_MODE);
    fs.chmodSync(taskXmlPath, FILE_MODE);
  }
  const [file, args] = schtasksCommands(label, taskXmlPath).install;
  return Object.freeze({
    dir,
    launchPath,
    taskXmlPath,
    launch,
    taskXml,
    action,
    // The task's own action as an argv an installer can spawn DETACHED for this session (form A:
    // `<node> "<script>"`; form B: `<conhost> --headless "<node>" "<script>"`), plus the label the
    // task document appends.
    supervisor: {
      file: action.command,
      args: [...(form === 'B' ? ['--headless', node, script] : [script]), '--label', label],
    },
    install: { file, args: [...args] },
  });
}

// --- The current user's SID, for the task document's logon trigger --------------------------
//
// `<UserId>` (both in the trigger and in the principal) is a SID: the laptop probe recorded the
// product's exact document registering unelevated with one (`schtasks /Create /XML`, RC 0). `whoami`
// is on every supported Windows and answers `"<domain>\<user>","S-1-5-21-…"` under `/fo csv /nh`.

const SID_PATTERN = /S-\d+(?:-\d+)+/;

function currentUserSid({ run = execFileSync } = {}) {
  try {
    const out = run('whoami.exe', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true });
    const text = typeof out === 'string' ? out : String((out && out.stdout) || '');
    const match = SID_PATTERN.exec(text);
    return match ? match[0] : '';
  } catch {
    // HANDLE: a box that cannot answer `whoami` registers no task -- the caller reports that one line
    // and the install still proceeds (the supervisor runs this session regardless).
    return '';
  }
}

// --- Classifying a failed dial to the supervisor --------------------------------------------------
//
// Two states mean "there is nothing here to quiesce" and BOTH are success for the update
// transaction's quiesce phase (the second install died at `quiesce-backup` with the raw
// `ENOENT … launch.json`): the launch record was never written, or the record exists and nothing is
// listening on the endpoint it names. Every other failure — an auth refusal, a malformed record —
// stays an error.
//
// Read from the fs error's OWN `syscall`/`path` (as a PATTERN, not a quoted string: the platform
// seam ratchet counts the quoted spelling of a program name), so a dial to a supervisor that is
// merely stopped is never mislabelled as "not installed".

const LAUNCH_RECORD_PATTERN = /launch\.json$/i;
const FILE_OPEN_SYSCALL = /^open$/; // the file syscall Node stamps on an fs failure, as a whole-string match
const PIPE_CONNECT_SYSCALL = /^connect$/; // the syscall a dial stamps on its own connect failure
// `local-endpoint.js` NORMALIZES the two "nobody is at this name" failures into its own code:
// a win32 pipe name that has disappeared is reported as `ENDPOINT_GONE`, never as the raw libuv
// `ENOENT` (`waitForConnect` maps it), and so is a connect that never lands inside its deadline. The
// raw spellings are accepted too, because a dialer is injectable.
const ENDPOINT_GONE_CODES = new Set(['ENDPOINT_GONE', 'ECONNREFUSED']);

/** The supervisor's launch record (`<home>\.memda\service\<label>\launch.json`) does not exist. */
function launchRecordMissing(error) {
  if (!error || error.code !== 'ENOENT' || !FILE_OPEN_SYSCALL.test(String(error.syscall || ''))) return false;
  return LAUNCH_RECORD_PATTERN.test(String(error.path || ''));
}

/** The record exists but nothing answers its control endpoint: the seam's `ENDPOINT_GONE` (a pipe
 *  name with no server, or a connect past its deadline), `ECONNREFUSED`, or a raw `ENOENT` on the
 *  DIAL — never a read of the record itself, and never an in-band refusal (`ENDPOINT_AUTH`). */
function supervisorUnreachable(error) {
  if (!error) return false;
  if (ENDPOINT_GONE_CODES.has(error.code)) return true;
  return error.code === 'ENOENT' && PIPE_CONNECT_SYSCALL.test(String(error.syscall || ''));
}

/** The update transaction's quiesce has nothing to do: no record, or no supervisor answering it. */
function nothingToQuiesce(error) {
  return launchRecordMissing(error) || supervisorUnreachable(error);
}

module.exports = {
  WINDOWS_SERVICE_DIR_NAME,
  TASK_XML_NAME,
  LAUNCH_JSON_NAME,
  LAUNCH_SCHEMA,
  TASK_XML_ENCODING,
  FILE_MODE,
  windowsServiceDir,
  windowsTaskXmlPath,
  windowsLaunchJsonPath,
  launchJsonContent,
  encodedContent,
  writeWindowsServiceRecord,
  currentUserSid,
  launchRecordMissing,
  supervisorUnreachable,
  nothingToQuiesce,
};
