'use strict';

// The hub end of "add a
// cloud box over SSH". The hub runs ONE ssh session to the box the owner named; the box is installed
// HEADLESS with the hub's OWN create-memda (a pack shipped on stdin) and PAIRS back to the hub
// over the relay origin the box's own installer printed ("trust the relay origin", not LAN).
//
// The refusals the owner acts on, in the order they can occur:
//   ssh_target_invalid         the box's address is not `user@host[:port]`
//   ssh_host_key_unknown       the box's host key is not pinned yet — 409 carries the fingerprint,
//                              and NOTHING runs on the box until the owner re-POSTs it back
//   ssh_agent_unavailable      no usable ssh-agent socket — 409 carries the `tried` list and the
//                              fallback one-liner for the owner
//   ssh_add_invitation_required  no `ctmrelay1:` invitation in the body (minting is a follow-up)
//
// The stream — never argv, never a log line — is, exactly as packages/installer/bin/bootstrap-node.sh's
// header documents:
//
//     <bootstrap-node.sh bytes>            # dd-spooled to a file by BYTE COUNT, then exec'd
//     CTM_TARBALL <bytes> <sha256> <version>\n
//     <the create-memda tarball bytes>
//     <the ONE invitation line>\n
//
// and the remote command is the dd-spool from that header (`sh -s` is WRONG: dash and bash buffer a
// stdin script ahead).
//
// (main-thread-lint): this module runs INSIDE the CTM server process, so it holds NO
// `node:child_process` require and no literal launcher call token. Every launch — ssh-keyscan,
// ssh-keygen, the node build, npm pack/view, relay-ops, and the ssh session itself — goes through the
// BROKERED launcher (lib/process-launch.js's execFile) passed in as a PARAMETER default, the idiom
// lib/pool-discovery.js uses, so the fork lands in the ~60 MB spawn broker rather than the multi-GB
// CTM main process. The fs seam is promises-shaped for the same reason. Tests drive fakes through both
// seams and no test — and no unit test of this module — ever opens a socket to a real host.
//
// WHY execFile AND NOT A STREAMED ssh (broker channel): the broker carries stdin as ONE Buffer
// (`input`, advanced IPC) and buffers stdout until the child exits — so the whole framed stream is built
// up front and the PHASES are not streamed live: the attempt sits at `reach` for the whole session and
// the pairing string / failure LINES are parsed in order once ssh exits.
//
// The box's raw OUTPUT does stream live now. The
// ssh call passes `options.onChunk` (lib/process-launch.js → the broker's additive `stream:true`), so
// every stdout/stderr chunk arrives while the child runs. Those chunks are assembled into lines (on
// `\n` and `\r`), REDACTED here, and pushed to the attempt registry (`attempt.progress`), which the Add
// dialog polls. The final callback's parse is unchanged.
//
// Security and correctness review:
//   A. Trust ONE key, the confirmed one. A host that answers with several key types is fingerprinted
//      PER LINE (`ssh-keygen -lf` on that line alone) and only the line(s) whose own fingerprint the
//      owner confirmed are appended — a relayed rsa answer can no longer smuggle a key in beside a
//      genuine ed25519 one. The 409 names the PREFERRED type present (ed25519 > ecdsa > rsa).
//   B. Target parsing is strict about the FIRST character of the user and the host (so `u@-oFoo`,
//      `u@.x` and `.u@h` are refused before ssh ever sees them), and a bracketed IPv6 literal is
//      carried UNBRACKETED into `ssh-keyscan` and `user@host` — ssh does not strip brackets in that
//      form. `[host]:port` survives only as the known_hosts key, and a non-default port matches ONLY
//      that form (a bare-host port-22 line must not satisfy the gate).
//   C. The CAA slug is the box's RELAY name — the first label of the relay origin in the decoded
//      pairing string — never the ssh hostname (`203` for an IP, and a different name per DNS alias).
//      No relay origin → `caa: { error: 'relay_slug_unknown' }` and no relay-ops call.

const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const nodeFs = require('node:fs');
const { Readable } = require('node:stream');
const { StringDecoder } = require('node:string_decoder');
const { binScript } = require('@memda/shared/repo-root');
const { execFile: launchThroughBroker } = require('./process-launch');
const { decodePairingString } = require('./machine-pairing');
const { isPrivateLanHost } = require('./peer-transport');
const sshAgentSocket = require('./ssh-agent-socket');
const installerPack = require('./installer-pack');
// The platform seam owns owner-only storage: the
// known_hosts dir/file are made owner-only through it, so no raw mode literal is spelled here — and on
// win32 the seam's icacls form, not a mode, is what protects them.
const { OWNER_FILE_MODE, chmodPortable, ensurePrivateRoot } = require('@memda/shared/platform/secure-fs.js');

// lib/cloud-add.js lives at <repo>/packages/ctm/lib — the repo root (holding packages/installer/ and
// tools/relay-ops.sh) is TWO levels up.
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

// The fs seam's default: the promises API (nothing here blocks the main thread).
const fsp = nodeFs.promises;

// One ssh session installs Node, npm-installs, joins the relay and pairs; 20 minutes is the honest
// ceiling for a cold cloud box on a slow link.
const SSH_TIMEOUT_MS = 20 * 60 * 1000;
// The box prints a handful of lines; 1 MiB is a bound, not a buffer we expect to fill.
const SSH_MAX_BUFFER = 1024 * 1024;
const PROBE_MAX_BUFFER = 1 << 20;
const PROBE_TIMEOUT_MS = 30000;

// The box's LAST stdout line, and the ONLY line whose token is taken.
const PAIRING_STRING_RE = /^CTM_PAIRING_STRING (ctmpair1:[A-Za-z0-9_-]+)$/;
// The box's typed failures, one line each — `create-memda: <code>: <message>` /
// `bootstrap: <code>: <message>`. The CODE is what fails the attempt; the message is never echoed.
const FAILURE_LINE_RE = /^(?:create-memda|bootstrap):\s*([A-Za-z0-9_]+)/;
// Strict `user@host[:port]`: a user, an @, a host (name or a bracketed IPv6 literal), an optional port.
// The user must START with [A-Za-z0-9_], and a hostname must START with an alphanumeric — so an
// option-shaped target (`u@-oFoo`) or a leading dot (`u@.x`) is refused here, before any argv exists.
const TARGET_RE = /^([A-Za-z0-9_][A-Za-z0-9._-]*)@(\[[0-9a-fA-F:]+\]|[A-Za-z0-9][A-Za-z0-9.-]*)(?::(\d{1,5}))?$/;

// ── live install progress ────────────────────
// The box's ONE ssh session streams its stdout/stderr through the brokered launcher (`options.onChunk`)
// while it runs. The lines are assembled here, REDACTED here (before anything is stored or painted),
// and handed to the attempt registry. Redaction is a producer duty: the registry and the UI only ever
// see an already-safe line.
const PROGRESS_MAX_LINE = 300;
// The escape sequences a TTY-less box would not emit but a progress bar or a colouring tool may: CSI,
// OSC, and single-character escapes. Stripped before a line is kept.
const PROGRESS_ANSI_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
// Every other C0 control char except TAB (kept for readability); \n and \r are already line breaks.
const PROGRESS_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
// A `ctmpair1:` pairing string and a `ctmrelay1:` invitation are credentials — taken to whitespace.
const PAIRING_TOKEN_RE = /ctmpair1:[A-Za-z0-9_-]+/g;
const RELAY_TOKEN_RE = /ctmrelay1:\S*/g;
// `Join code: BCDF-GHJK-LMNP` — the code is a credential; only its label is kept.
const JOIN_CODE_LINE_RE = /^(\s*Join code:\s*)\S.*$/i;

/**
 * Redact ONE already-assembled progress line. '' means "drop this line entirely".
 *   - a `CTM_PAIRING_STRING …` line (the box's final credentials line) is dropped whole;
 *   - every `ctmpair1:` / `ctmrelay1:` token becomes `[redacted]`;
 *   - a `Join code:` line keeps its label and loses its value.
 */
function _redactProgressLine(line) {
  const text = String(line === undefined || line === null ? '' : line);
  if (/^CTM_PAIRING_STRING/.test(text)) return '';
  return text
    .replace(PAIRING_TOKEN_RE, '[redacted]')
    .replace(RELAY_TOKEN_RE, '[redacted]')
    .replace(JOIN_CODE_LINE_RE, '$1[redacted]');
}

/**
 * A per-fd line assembler over the raw chunk stream. curl's progress meters and `dd`'s stats
 * use a bare `\r`, so a line breaks on `\r`, `\n` OR `\r\n`. ANSI escapes and control characters are
 * stripped, empty lines dropped, and each surviving line capped at PROGRESS_MAX_LINE chars before it is
 * redacted and handed to `onLine`.
 *
 * Two safety rules beyond the happy path, both about a credential that spans an unbounded line:
 *   * a line is capped at PROGRESS_MAX_LINE chars, so only a line's HEAD is ever kept (a `ctmpair1:`
 *     token inside that head is redacted by the token rule);
 *   * a line that grows past 2× the cap with NO break is a meter with no CR/LF — or a credential line
 *     with no break. Its head is emitted, and then everything up to the NEXT break is DROPPED
 *     (`skipping`). This is what stops the TAIL of a long `CTMPAIR1:` token arriving later with no
 *     `ctmpair1:` prefix, where redaction cannot see it.
 *
 * A `StringDecoder` per fd carries a multi-byte UTF-8 character split across two chunks.
 */
function _progressAssembler(onLine) {
  const pending = { stdout: '', stderr: '' };
  const skipping = { stdout: false, stderr: false };
  const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
  const emit = (raw) => {
    const cleaned = String(raw).replace(PROGRESS_ANSI_RE, '').replace(PROGRESS_CONTROL_RE, '').replace(/\s+$/, '');
    if (!cleaned) return;
    const line = _redactProgressLine(cleaned.slice(0, PROGRESS_MAX_LINE));
    if (line) onLine(line);
  };
  function push(fd, data) {
    const key = fd === 'stderr' ? 'stderr' : 'stdout';
    let text = Buffer.isBuffer(data)
      ? decoders[key].write(data)
      : String(data === undefined || data === null ? '' : data);
    if (!text) return;
    if (skipping[key]) {
      // Inside an over-long, break-less line: keep nothing until the line ends. The next line starts
      // clean from AFTER the FIRST break (and a CR of a CRLF pair is eaten with it), so a following
      // `done` line is not swallowed.
      const brk = text.search(/[\r\n]/);
      if (brk === -1) return;
      skipping[key] = false;
      text = text.slice(brk + 1).replace(/^[\r\n]+/, '');
      if (!text) return;
    }
    const combined = pending[key] + text;
    // No break anywhere in an over-long line: emit the (truncated, redacted) head, drop the rest.
    if (combined.length > PROGRESS_MAX_LINE * 2 && combined.search(/[\r\n]/) === -1) {
      pending[key] = '';
      emit(combined);
      skipping[key] = true;
      return;
    }
    const parts = combined.split(/\r\n|\r|\n/);
    pending[key] = parts.pop();
    for (const part of parts) emit(part);
  }
  // Flush the final partial line (the box's last line usually has no trailing break). It goes through
  // the same clean → truncate → redact path, so a trailing `CTM_PAIRING_STRING …` is still dropped.
  push.flush = function flush() {
    for (const key of ['stdout', 'stderr']) {
      const tail = skipping[key] ? '' : pending[key] + decoders[key].end();
      pending[key] = '';
      skipping[key] = false;
      if (tail) emit(tail);
    }
  };
  return push;
}

// The relay's own slug rule, shared with tools/relay-ops.sh and ctm-relay/lib/edge.js (`SLUG_RE`), plus
// the names the relay keeps for itself (`RESERVED_SLUGS`). A label relay-ops would refuse is never
// handed to it.
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,30}[a-z0-9]$/;
const RESERVED_SLUGS = new Set(['r', 'www', 'admin', 'api', 'm', 'relay']);

// Which key type a 409 prefers when a host answers with several — ed25519, then ecdsa, then rsa.
const KEY_TYPE_RANK = { ed25519: 0, ecdsa: 1, rsa: 2 };

// The one-liner the owner runs by hand when the hub cannot find an agent at all.
const AGENT_FALLBACK = 'ssh-add -l   # then re-run the add from a shell that holds the agent, or set machines.sshAgentSocket in Settings';

// The six cloud phases mapped onto the FIVE phases of the pair-attempt registry
// (lib/machine-pair-attempts.js PHASES = read/reach/join/save/announce — a frozen list, NOT
// data-driven, so it is not extended here). `read` = parse/target, and `announce` is unused because
// the reused pairing core runs its own announcement:
//   connect|node|install -> reach   (the ssh stream is "reaching the box")
//   relay|join           -> join    (the box connects to the relay and is handed the pool key)
//   save                 -> save    (the machine row is recorded by the pairing core)
const CLOUD_PHASE_TO_ATTEMPT = Object.freeze({ read: 'read', connect: 'reach', node: 'reach', install: 'reach', relay: 'join', join: 'join', save: 'save' });

// Module-level seams, set by a test through `configure()` (there is no route-level injection point in
// lib/api/machines/parts/01-self-hub.js, which is not this worker's file to change).
let _seams = {};
function configure(seams = {}) { _seams = { ..._seams, ...(seams && typeof seams === 'object' ? seams : {}) }; }
function _resetForTests() { _seams = {}; }

/** Parse `user@host[:port]` STRICTLY. Returns null for anything else — including a leading `-`. */
function parseTarget(target) {
  if (typeof target !== 'string') return null;
  const value = target.trim();
  if (!value || value.startsWith('-')) return null; // never pass an option-shaped target to ssh
  const match = TARGET_RE.exec(value);
  if (!match) return null;
  const port = match[3] ? Number(match[3]) : 22;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  // Brackets are the ADDRESS FORM only. ssh and ssh-keyscan both take a bare IPv6 literal, and
  // neither strips brackets from `user@[addr]`, so the host travels UNBRACKETED everywhere except the
  // known_hosts key (`[host]:port`, the form ssh writes for a non-default port).
  const host = match[2].replace(/^\[|\]$/g, '');
  return { user: match[1], host, port, target: value, hostArg: `${match[1]}@${host}` };
}

/** The ssh-keyscan host form: a non-default port is bracketed, `[host]:port`, as ssh-keyscan writes it. */
function _knownHostsKey(parsed) {
  return parsed.port === 22 ? parsed.host : `[${parsed.host}]:${parsed.port}`;
}

/**
 * Does the hub's known_hosts already pin this host? A plain field-1 match; no hashing is required here.
 * For a NON-default port ONLY the `[host]:port` form counts — a bare-host line pins port 22, and
 * accepting it here would skip the gate and then fail LATE inside ssh's own StrictHostKeyChecking.
 */
async function _knownHostsHas(file, parsed, fsImpl) {
  let text = '';
  try {
    text = await fsImpl.readFile(file, 'utf8');
  } catch {
    return false; // expected: no known_hosts yet — nothing is pinned
  }
  const wanted = _knownHostsKey(parsed);
  return String(text).split('\n').some((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return false;
    return trimmed.split(/\s+/)[0] === wanted;
  });
}

/** `2048 SHA256:abc… comment (ED25519)` -> `SHA256:abc…`; '' when the line carries no fingerprint. */
function _firstFingerprint(stdout) {
  for (const line of String(stdout || '').split('\n')) {
    for (const field of line.trim().split(/\s+/)) {
      if (/^SHA256:[A-Za-z0-9+/=]+$/.test(field)) return field;
    }
  }
  return '';
}

/** `fsp.access` as a boolean: a probe path that is not there is simply "not there". */
async function _exists(fsImpl, target) {
  try {
    await fsImpl.access(target);
    return true;
  } catch {
    return false; // expected: ENOENT on a probe path — absence, not an error
  }
}

/** One launcher call as a promise; the error keeps stdout/stderr for the caller. */
function _run(runChild, cmd, args, options) {
  return new Promise((resolve, reject) => {
    runChild(cmd, args, options || {}, (error, stdout, stderr) => {
      if (error) {
        error.stdout = String(stdout || '');
        error.stderr = String(stderr || '');
        return reject(error);
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

/** The key TYPE of one `known_hosts`/keyscan line — the line's own algorithm field (`ssh-ed25519`,
 * `ecdsa-sha2-nistp256`, `ssh-rsa`), taken from the line itself rather than inferred from a suffix. */
function _keyType(line) {
  const fields = String(line).trim().split(/\s+/);
  const type = fields.find((field) => /^(?:ssh-|ecdsa-|sk-)/.test(field)) || '';
  if (type.includes('ed25519')) return 'ed25519';
  if (type.includes('ecdsa')) return 'ecdsa';
  if (type.includes('rsa')) return 'rsa';
  return type || 'unknown';
}

/** The non-comment, non-blank key lines of a keyscan blob. */
function _keyLines(text) {
  return String(text || '').split('\n').map((line) => line.trim()).filter((line) => line && !line.startsWith('#'));
}

/** The entry a 409 names — the preferred type present (ed25519 > ecdsa > rsa > anything else). */
function _preferredEntry(entries) {
  let best = null;
  let bestRank = Infinity;
  for (const entry of entries) {
    const rank = Object.prototype.hasOwnProperty.call(KEY_TYPE_RANK, entry.keyType) ? KEY_TYPE_RANK[entry.keyType] : 9;
    if (rank < bestRank) { best = entry; bestRank = rank; }
  }
  return best;
}

/**
 * The fingerprint of ONE key line, and of nothing else — the line is written ALONE to the spool file,
 * so `ssh-keygen -lf` cannot report a different line's fingerprint. '' when ssh-keygen refuses it.
 */
async function _lineFingerprint(line, { runChild, fsImpl, workDir, index, opts }) {
  const keyFile = path.join(workDir, `key-${index}.pub`);
  try {
    await fsImpl.writeFile(keyFile, `${line}\n`);
    const { stdout } = await _run(runChild, 'ssh-keygen', ['-lf', keyFile], opts);
    return _firstFingerprint(stdout);
  } catch {
    return ''; // expected: an unparsable key line is not a trusted key — the caller refuses
  }
}

/**
 * Pin the host key BEFORE anything runs on the box. An unpinned host whose fingerprint is not
 * already confirmed is refused, having run NOTHING remotely (the ssh session is never launched). The
 * keyscan + fingerprint themselves necessarily touch the host — that is how the fingerprint is learned
 * — but no command is EXECUTED on it.
 *
 * Every key line the host answers with is fingerprinted SEPARATELY, the 409 names the preferred type
 * present, and ONLY the line(s) whose own fingerprint equals `hostKeyConfirm` are appended — an on-path
 * attacker that relays the ed25519 probe cannot get its own rsa key trusted beside it.
 *
 * @returns {{ok:true, fingerprint:string, keyType:string} | {ok:false, unreachable?:boolean, fingerprint:string, keyType:string}}
 */
async function _ensureHostKey({ parsed, knownHosts, hostKeyConfirm, runChild, fsImpl }) {
  if (await _knownHostsHas(knownHosts, parsed, fsImpl)) return { ok: true, fingerprint: '', keyType: '' };

  const keyscanOpts = { timeout: PROBE_TIMEOUT_MS, maxBuffer: PROBE_MAX_BUFFER, encoding: 'utf8' };
  let keyscan = '';
  try {
    ({ stdout: keyscan } = await _run(runChild, 'ssh-keyscan', ['-T', '5', '-p', String(parsed.port), parsed.host], keyscanOpts));
  } catch {
    return { ok: false, unreachable: true, fingerprint: '', keyType: '' };
  }
  const lines = _keyLines(keyscan);
  if (!lines.length) return { ok: false, unreachable: true, fingerprint: '', keyType: '' };

  const tmp = await fsImpl.mkdtemp(path.join(os.tmpdir(), 'ctm-hostkey-'));
  try {
    const entries = [];
    for (let index = 0; index < lines.length; index += 1) {
      const fingerprint = await _lineFingerprint(lines[index], { runChild, fsImpl, workDir: tmp, index, opts: keyscanOpts });
      if (fingerprint) entries.push({ line: lines[index], fingerprint, keyType: _keyType(lines[index]) });
    }
    const preferred = _preferredEntry(entries);
    const confirmed = entries.filter((entry) => entry.fingerprint === hostKeyConfirm);
    if (!confirmed.length) {
      return {
        ok: false,
        fingerprint: preferred ? preferred.fingerprint : '',
        keyType: preferred ? preferred.keyType : '',
      };
    }
    // BOTH the pinned file and its dir are owner-only through the platform seam: `ensurePrivateRoot`
    // creates the dir with the seam's own mode/ACL, `chmodPortable` + `OWNER_FILE_MODE` is the portable
    // file mode — no raw mode literal is spelled in this module.
    await ensurePrivateRoot(path.dirname(knownHosts));
    await fsImpl.appendFile(knownHosts, confirmed.map((entry) => `${entry.line}\n`).join(''));
    try {
      chmodPortable(knownHosts, OWNER_FILE_MODE);
    } catch { /* expected: chmod is best-effort — the file is still hub-local */ }
    return { ok: true, fingerprint: confirmed[0].fingerprint, keyType: confirmed[0].keyType };
  } finally {
    try {
      await fsImpl.rm(tmp, { recursive: true, force: true });
    } catch { /* expected: best-effort temp cleanup */ }
  }
}

/** The dd-spool remote command from bootstrap-node.sh's header, with the script's byte count. */
function _ddSpoolCommand(count) {
  return `mkdir -p $HOME/.memda/installer && dd of=$HOME/.memda/installer/bootstrap.sh bs=1 count=${count} 2>/dev/null && exec sh $HOME/.memda/installer/bootstrap.sh`;
}

/** The npm-fallback remote command (no checkout → no pack): the box installs the published version. */
function _npmInstallCommand(version) {
  return `mkdir -p $HOME/.memda/installer && exec npx --yes create-memda@${version} install $HOME/memda --headless --join --print-pairing-string --relay-invitation -`;
}

/**
 * The ONE ssh session, through the brokered launcher: argv carries no secret (the invitation and the
 * tarball ride the stdin Buffer), the agent socket rides in the environment, and the framed stream is
 * already built. The broker buffers stdout until ssh exits, so the parse happens on the callback.
 *
 * Resolves with the pairing string, or the box's typed failure.
 */
function _runSsh({ parsed, knownHosts, socket, input, remoteCmd, runChild, env, attempt }) {
  const args = [
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', `UserKnownHostsFile=${knownHosts}`,
    '-p', String(parsed.port),
    parsed.hostArg,
    remoteCmd,
  ];
  // The box's output, assembled and REDACTED per line, then handed to the attempt registry.
  const push = _progressAssembler((line) => {
    if (attempt && typeof attempt.progress === 'function') attempt.progress(line);
  });
  return new Promise((resolve) => {
    const done = (value) => resolve(value);
    try {
      runChild('ssh', args, {
        env: { ...env, SSH_AUTH_SOCK: socket },
        input,
        timeout: SSH_TIMEOUT_MS,
        maxBuffer: SSH_MAX_BUFFER,
        encoding: 'utf8',
        // Additive: the launcher streams the child's chunks through here while it runs. The
        // parse-on-exit below is unchanged — the pairing string and failure lines still come off the
        // final callback's `stdout`.
        onChunk: (fd, data) => push(fd, data),
      }, (error, stdout) => {
        // Flush the final partial line (the box's last line usually has no trailing break) so it goes
        // through the same clean → truncate → redact path instead of being lost. A trailing
        // `CTM_PAIRING_STRING …` is dropped here too; a mid-line credential tail already dropped by an
        // overflow stays dropped (`skipping`).
        push.flush();
        const lines = String(stdout || '').split('\n').map((line) => line.trim()).filter(Boolean);
        let pairingString = '';
        let failure = '';
        for (const line of lines) {
          const match = PAIRING_STRING_RE.exec(line);
          if (match) { pairingString = match[1]; continue; }
          const bad = FAILURE_LINE_RE.exec(line);
          if (bad) failure = bad[1];
        }
        if (failure) return done({ ok: false, status: 502, error: failure });
        if (error) return done({ ok: false, status: 502, error: 'ssh_add_failed' });
        if (!pairingString) return done({ ok: false, status: 502, error: 'pairing_string_missing' });
        done({ ok: true, pairingString });
      });
    } catch {
      done({ ok: false, status: 502, error: 'ssh_launch_failed' }); // expected: no broker/ssh — a typed refusal
    }
  });
}

/**
 * The DEFAULT pairing core: reuse lib/api/machine-directory-pairing.js `handleMachinesPair` VERBATIM by
 * feeding it a synthesized `{ pairingString }` request (its own decode/probe/join/save/announce path),
 * so nothing is duplicated and `handleMachinesPair` never grows. Tests inject their own via `configure`.
 */
function _defaultPairing() {
  return async ({ pairingString }) => {
    const pairing = require('./api/machine-directory-pairing');
    const req = Readable.from([Buffer.from(JSON.stringify({ pairingString }))]);
    req.method = 'POST';
    req.headers = { 'content-type': 'application/json' };
    const captured = { status: 0, body: null };
    const res = {
      writeHead(status) { captured.status = status; return res; },
      end(payload) { captured.payload = payload; captured.body = payload ? JSON.parse(payload) : null; },
    };
    await pairing.handleMachinesPair(req, res);
    if (captured.status >= 200 && captured.status < 300) {
      return { ok: true, machine: (captured.body && captured.body.machine) || null };
    }
    return { ok: false, status: captured.status || 502, error: (captured.body && captured.body.error) || 'machine_pair_failed' };
  };
}

/**
 * The slug whose CAA line the new box's ACME account needs is the box's RELAY name — the first
 * label of its relay origin — never the ssh hostname (which is `203` for an IP literal and a different
 * name for every DNS alias the box answers on).
 *
 * The relay origin comes from the pairing string the box itself printed (`decodePairingString`, the same
 * decoder the pairing core uses): the `https:`, non-private-LAN, non-literal candidates — the box dials
 * the hub over the relay — and, failing that, from the paired row's own recorded url. The label is
 * accepted only under the relay's own slug rule, so a name `tools/relay-ops.sh` would refuse (or a name
 * the relay keeps for itself, e.g. the `r.` zone owner) never reaches it.
 *
 * @returns {string} the slug, or '' when nothing yields one (`caa: { error: 'relay_slug_unknown' }`).
 */
function _relaySlug(pairingString, machine) {
  const decoded = decodePairingString(pairingString);
  const candidates = [...((decoded && decoded.urls) || [])];
  if (machine && typeof machine.url === 'string' && machine.url) candidates.push(machine.url);
  for (const candidate of candidates) {
    let parsed;
    try {
      parsed = new URL(String(candidate));
    } catch {
      continue; // expected: an unparsable candidate is not a relay origin
    }
    if (parsed.protocol !== 'https:') continue;
    const hostname = String(parsed.hostname || '').toLowerCase();
    if (!hostname || net.isIP(hostname) !== 0) continue; // an address literal is not a relay NAME
    if (isPrivateLanHost(hostname)) continue; // A private-LAN dial is not the relay origin
    const label = hostname.split('.')[0];
    if (SLUG_RE.test(label) && !RESERVED_SLUGS.has(label)) return label;
  }
  return '';
}

/**
 * Run `tools/relay-ops.sh dns-apply --name <slug>` when the hub holds the operator dir
 * (`RELAY_OPS_HOME`, default `$HOME/.config/ctm-relay-admin`, holding `admin.token`). Exit 0 →
 * `'applied'`; exit 4 → `{ line }` for the UI to show; anything else → `{ error }`. A CAA failure
 * NEVER fails the add. Tests only — this module is never pointed at the live zone.
 *
 * With no relay name there is nothing to write, so relay-ops is never launched at all.
 */
async function _applyCaa({ slug, relayOpsPath, env, runChild, fsImpl, opsHome }) {
  const home = opsHome || env.RELAY_OPS_HOME || path.join(os.homedir(), '.config', 'ctm-relay-admin');
  if (!(await _exists(fsImpl, path.join(home, 'admin.token')))) return { error: 'relay_ops_home_absent' };
  if (!slug) return { error: 'relay_slug_unknown' };
  // The repo-root bin directory comes from its resolver (the export renames `bin/` -> `tools/`); the
  // probe runs only once the operator dir is actually held, so a hub without it never pays for it.
  const relayOps = relayOpsPath || binScript('relay-ops.sh', __dirname);
  return new Promise((resolve) => {
    try {
      runChild('bash', [relayOps, 'dns-apply', '--name', slug], {
        env: { ...env, RELAY_OPS_HOME: home },
        timeout: PROBE_TIMEOUT_MS,
        maxBuffer: PROBE_MAX_BUFFER,
        encoding: 'utf8',
      }, (error, stdout) => {
        if (!error) return resolve('applied');
        const code = error && typeof error.code === 'number' ? error.code
          : (error && typeof error.status === 'number' ? error.status : null);
        if (code === 4) {
          const line = String(stdout || '').split('\n').map((entry) => entry.trim()).filter(Boolean).pop() || '';
          return resolve({ line });
        }
        resolve({ error: 'dns_apply_failed' });
      });
    } catch {
      resolve({ error: 'dns_apply_failed' }); // expected: relay-ops could not be launched — a reported caa
    }
  });
}

async function _readVersion(repoRoot, fsImpl) {
  try {
    const parsed = JSON.parse(await fsImpl.readFile(path.join(repoRoot, 'create-memda', 'package.json'), 'utf8'));
    return String((parsed && parsed.version) || '');
  } catch {
    return ''; // expected: no checkout — the npm fallback path decides what to do next
  }
}

/**
 * Add ONE cloud box over SSH. Returns `{ status, body }` for the route to send; every
 * refusal is a typed `{ ok:false, error }` the UI can act on, and the attempt registry (when given)
 * is advanced along the CLOUD_PHASE_TO_ATTEMPT mapping and closed with the outcome.
 */
async function runCloudAdd({ target, hostKeyConfirm, invitation, attempt, deps = {} } = {}) {
  const d = { ..._seams, ...(deps && typeof deps === 'object' ? deps : {}) };
  const fsImpl = d.fs || fsp;
  const execFile = d.execFile || launchThroughBroker;
  const env = d.env || process.env;
  const platform = d.platform || process.platform;
  const dataDir = d.dataDir || require('./data-dir').getDataDir();
  const repoRoot = d.repoRoot || DEFAULT_REPO_ROOT;
  const version = d.version || await _readVersion(repoRoot, fsImpl);
  const gitSha = d.gitSha || '';

  const phase = (name) => {
    if (attempt && typeof attempt.phase === 'function' && CLOUD_PHASE_TO_ATTEMPT[name]) attempt.phase(CLOUD_PHASE_TO_ATTEMPT[name]);
  };
  const fail = (status, error, extra) => {
    if (attempt && typeof attempt.end === 'function') attempt.end(error);
    return { status, body: { ok: false, error, ...(extra || {}) } };
  };

  phase('read');
  if (!invitation || typeof invitation !== 'string') return fail(400, 'ssh_add_invitation_required');

  const parsed = parseTarget(target);
  if (!parsed) return fail(400, 'ssh_target_invalid');

  phase('connect');
  const knownHosts = d.knownHostsPath || path.join(dataDir, 'ssh', 'known_hosts');
  const hostKey = await _ensureHostKey({ parsed, knownHosts, hostKeyConfirm, runChild: execFile, fsImpl });
  if (!hostKey.ok) {
    if (hostKey.unreachable) return fail(502, 'ssh_host_key_unreachable');
    // ONE fingerprint — the preferred type present — with its `keyType` so the dialog can say
    // "ed25519" and the owner can compare it against what their cloud console shows.
    return fail(409, 'ssh_host_key_unknown', { fingerprint: hostKey.fingerprint, keyType: hostKey.keyType });
  }

  // #1: the explicit Settings value `machines.sshAgentSocket` wins over discovery. The
  // route that owns the db seam reads the row and hands the VALUE in as `settingsSocket`; '' is unset.
  const agent = await sshAgentSocket.resolveAgentSocket({
    env, platform, settingsSocket: d.settingsSocket, settingsPath: d.settingsPath, fs: fsImpl, execFile,
  });
  if (!agent.socket) return fail(409, 'ssh_agent_unavailable', { tried: agent.tried, fallback: AGENT_FALLBACK });

  const pack = await installerPack.ensureInstallerPack({ repoRoot, dataDir, version, gitSha, execFile, fs: fsImpl });
  if (pack.fallback === 'npm') {
    const published = await installerPack.checkPublishedVersion({ version, execFile });
    if (!published) return fail(409, 'installer_version_unpublished', { version });
  }

  // The whole framed stream is built BEFORE the call — the broker carries stdin as one Buffer,
  // and the ssh session is the only phase boundary left (`reach` until it exits).
  phase('node');
  const scriptPath = d.bootstrapScriptPath || path.join(repoRoot, 'create-memda', 'bin', 'bootstrap-node.sh');
  let scriptBytes;
  try {
    scriptBytes = await fsImpl.readFile(scriptPath);
  } catch {
    return fail(500, 'bootstrap_script_missing');
  }
  let input;
  let remoteCmd;
  if (pack && pack.path) {
    const tarball = await fsImpl.readFile(pack.path);
    remoteCmd = _ddSpoolCommand(scriptBytes.length);
    input = Buffer.concat([
      scriptBytes,
      Buffer.from(`CTM_TARBALL ${tarball.length} ${pack.sha256} ${pack.version}\n`),
      tarball,
      Buffer.from(`${invitation}\n`),
    ]);
  } else {
    remoteCmd = _npmInstallCommand(pack.version);
    input = Buffer.from(`${invitation}\n`);
  }

  const run = await _runSsh({
    parsed, knownHosts, socket: agent.socket, input, remoteCmd, runChild: execFile, env, attempt,
  });
  if (!run.ok) return fail(run.status, run.error);

  phase('join');
  const pairing = d.pairing || _defaultPairing();
  let paired;
  try {
    paired = await pairing({ pairingString: run.pairingString });
  } catch {
    return fail(502, 'ssh_add_pair_failed'); // expected: the core's own refusal is caught and typed
  }
  if (!paired || !paired.ok) {
    return fail((paired && paired.status) || 502, (paired && paired.error) || 'ssh_add_pair_failed');
  }

  phase('save');
  let caa;
  try {
    // The slug comes from the box's own relay origin (the pairing string it printed, else the row it
    // was just recorded as) — never from the ssh hostname.
    caa = await _applyCaa({
      slug: _relaySlug(run.pairingString, paired.machine),
      relayOpsPath: d.relayOpsPath,
      env,
      runChild: execFile,
      fsImpl,
      opsHome: d.relayOpsHome,
    });
  } catch {
    caa = { error: 'dns_apply_failed' }; // expected: a CAA failure never fails the add
  }
  if (attempt && typeof attempt.end === 'function') attempt.end('done');
  return { status: 201, body: { ok: true, machine: paired.machine || null, pairingString: run.pairingString, caa } };
}

module.exports = {
  runCloudAdd,
  parseTarget,
  configure,
  _resetForTests,
  CLOUD_PHASE_TO_ATTEMPT,
  AGENT_FALLBACK,
  _redactProgressLine,
  _progressAssembler,
};
