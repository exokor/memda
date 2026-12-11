'use strict';

// ---------------------------------------------------------------------------
// TEST-ONLY native control carrier (lead-frozen design,
// .worktrees/native-control-pipes-plan.md, corrected by
// .worktrees/native-control-plan-review-adjudication.md).
//
// The fixtures in tests-integration/test-runner-adapter-spawn.test.js used to
// synchronise with their native workload over `fs.watch` on a directory. That is
// NOT a watching-ready barrier on macOS (nodejs/node#52601), and the owned
// observation run proved the consequence: both workload children were live, the
// descendant's own READY report existed, and the leader never observed it.
//
// This carrier replaces ONLY that notification channel with the ordinary Node
// extra-stdio pipes (fd 3 for the direct workload, fd 4 reserved for its
// detached descendant), carrying newline-delimited JSON private frames:
//
//   child -> parent   {"type":"wait","file":"<control path>"}
//   parent -> child   {"type":"release","file":"<control path>"}
//
// Properties this file is responsible for:
//   * No fs.watch / fs.watchFile / custom poll / timer / socket path / TCP port /
//     global manager / new dependency. Pipe bytes are buffered by the kernel, so
//     a release published BEFORE the child registers is latched by the parent and
//     replayed exactly once to the late registrant.
//   * The first three stdio entries of the caller's own options are preserved
//     EXACTLY; the two owned pipes are appended only for marker-bearing private
//     `node -e` code declared in one of the supported three-entry forms. An
//     extended/unsupported stdio shape is NEVER truncated or overwritten -- it is
//     refused explicitly instead.
//   * A genuine native exit/cancellation is never turned into a fixture failure.
//     Transport I/O facts (EPIPE/ECONNRESET/EOF) and protocol errors (malformed
//     or oversized frames) are kept DISTINCT: neither is read as "the other side
//     succeeded" or "the other side failed".
//   * The session never closes, ends or destroys a live channel in order to
//     satisfy an assertion: `assertDrained()` only reads observed facts.
// ---------------------------------------------------------------------------

const assert = require('node:assert/strict');
const fs = require('node:fs');

// The exact private marker a generated control source carries. `prepareSpawn`
// recognises it and nothing else, so no production command can ever be given
// extra pipes by accident.
const CONTROL_MARKER = '@ctm-native-control-pipes:v1:private-marker';

// fd 3 belongs to the direct workload, fd 4 is reserved for its detached
// descendant (which inherits it as stdio entry 4).
const CONTROL_STDIO_INDEXES = [3, 4];

// PRIVATE CONTROL-PROTOCOL GUARD ONLY (never an application request cap, response
// cap, retry policy or source limit): a generous FIXED bound for this private
// fixture protocol, chosen so no legitimate control frame -- a JSON object holding
// one control path -- can approach it. A peer that exceeds it is reported as an
// explicit protocol failure rather than silently buffered without limit.
const FRAME_BUFFER_LIMIT = 65536;

const RELEASE_TYPE = 'release';
const WAIT_TYPE = 'wait';


// The generated fixture-side control. It deliberately keeps the LEGACY
// `watchControl(file, onRelease, onReady)` name and signature so every existing
// generator call site keeps working, but it is a `net.Socket` over the inherited
// extra pipe -- never a filesystem watcher.
//
// Order inside the generated function is the contract:
//   1. the socket is created over the inherited fd and switched to UTF-8 decoding,
//      so a multi-byte character split across two pipe reads is reassembled,
//   2. data/error/end observers are installed BEFORE anything is registered,
//   3. the `wait` registration frame is written,
//   4. only then `onReady()` runs -- so a caller that reports readiness from
//      `onReady` reports "my buffered control channel is prepared", never a guess
//      about OS watcher state.
// A once-only valid release destroys this own channel and then invokes the
// caller's callback, so a duplicated frame can never execute it twice. An
// unexpected EOF, transport error, malformed frame or oversized frame BEFORE the
// release is a FIXED fixture failure: one stderr line naming the reason, then
// exit 1. It is never a fabricated passing observation. After a valid release the
// native outcome is already decided, so nothing that arrives afterwards may
// replace it.
function controlSource(fd = 3) {
  return [
    `/* ${CONTROL_MARKER} */`,
    'function watchControl(file, onRelease, onReady) {',
    '  const net = require("node:net");',
    `  const control = new net.Socket({ fd: ${fd}, readable: true, writable: true });`,
    '  control.setEncoding("utf8");',
    '  let buffered = "";',
    '  let released = false;',
    '  const fail = (reason) => {',
    '    try { process.stderr.write("native-control:" + reason + "\\n"); } catch { /* the exit below is the outcome */ }',
    '    process.exit(1);',
    '  };',
    '  const refuse = (reason) => { if (!released) fail(reason); };',
    '  const accept = (line) => {',
    '    if (!line) return;',
    '    let frame = null;',
    '    try { frame = JSON.parse(line); } catch { refuse("malformed-frame"); return; }',
    '    if (!frame || frame.type !== "release" || frame.file !== file) return;',
    '    if (released) return;',
    '    released = true;',
    '    try { control.destroy(); } catch { /* the release below is already decided */ }',
    '    onRelease();',
    '  };',
    '  control.on("data", (chunk) => {',
    '    buffered += chunk;',
    `    if (buffered.length > ${FRAME_BUFFER_LIMIT}) { refuse("frame-oversize"); return; }`,
    '    for (;;) {',
    '      const end = buffered.indexOf("\\n");',
    '      if (end < 0) break;',
    '      const line = buffered.slice(0, end);',
    '      buffered = buffered.slice(end + 1);',
    '      accept(line);',
    '    }',
    '  });',
    // A transport error or an EOF is a fixture failure ONLY while the release is still undecided: once
    // a valid release ran, the caller\'s own native outcome is the answer and no late I/O event may
    // replace it.
    '  control.on("error", (error) => refuse("transport:" + ((error && error.code) || (error && error.message) || "error")));',
    '  control.on("end", () => refuse("eof-before-release"));',
    '  control.write(JSON.stringify({ type: "wait", file }) + "\\n");',
    '  if (onReady) onReady();',
    '}',
  ].join('\n');
}


// One session per existing fresh observed-module driver, or one per native-wrapper
// cell. It is NOT a global registry: it owns only the children handed to it.
//
//   prepareSpawn(command, args, options) -> options
//       the caller's ORIGINAL object, unmodified, for every ordinary (unmarked)
//       command; for marker-bearing private `node -e` code declared in a SUPPORTED
//       three-entry form (`undefined`, a bare mode string, or exactly three
//       entries), a clone whose first three stdio entries are the caller's own and
//       whose entries 3/4 are 'pipe'. A marker-bearing command with any OTHER
//       stdio declaration is REFUSED explicitly (it throws, and the caller's
//       declaration is left untouched) rather than rewritten.
//   attach(child)
//       reads child.stdio 3/4, UTF-8 line-frames and records peers/wait
//       registrations. It never changes the child's status, signals or stdio.
//   signal(file, markerContents = 'go')
//       writes the caller's own marker bytes to the caller's own path, propagating
//       a marker-write error UNCHANGED to the caller (the existing call sites keep
//       their own try/catch, or none, exactly as before), and only after a
//       successful write latches the file id and delivers ONE release frame to
//       every peer registered for it -- all registered peers, exactly once each --
//       now, or to the late registrant that arrives afterwards. The optional
//       second argument is the marker CONTENT, passed through unchanged to the
//       single write: omitted, it is exactly the 'go' this carrier has always
//       written, and an owner whose own fixtures originally wrote '1' or 'GO'
//       passes those original bytes explicitly. There is no validation, no cap
//       and no coercion of the value, and no second write is ever issued.
//   channelsClosed()
//       a pure synchronous predicate: has every attached channel reported its own
//       'close'? Callers that need coordination await their own bounded condition
//       wait on this (after their native join) and then call assertDrained().
//   assertDrained()
//       a pure synchronous observation: every attached channel reached its own
//       'close' (a read-only EOF is NOT a closed duplex) and no protocol error was
//       recorded. It closes nothing, waits for nothing and claims no death.
//
// `facts` is a read-only observation bag (preparations, refused preparations,
// channels, deliveries, marker writes, transport notes, protocol errors) for
// diagnostics and for assertions about the transport itself.
function createNativeControlSession() {
  // file id -> true once signal() completed a successful marker write for it.
  const latched = new Set();
  // file id -> Set(channel) currently registered for it. This is the explicit
  // broadcast set: every registered peer is served exactly once per file.
  const registrations = new Map();
  const facts = {
    prepared: [],
    preparedRefusals: [],
    channels: [],
    deliveries: [],
    markerWrites: [],
    transportNotes: [],
    protocolErrors: [],
  };

  const isMarkerCommand = (command, args) => command === process.execPath
    && Array.isArray(args)
    && args[0] === '-e'
    && typeof args[1] === 'string'
    && args[1].includes(CONTROL_MARKER);

  // The caller's own first three entries, or null when the option is a shape this
  // carrier must not rewrite. Only three-entry forms are supported: `undefined`
  // (Node's default), a bare mode string, or an array of EXACTLY three entries.
  // Anything else -- in particular an array that already carries extra ipc/fd
  // entries -- is NEVER truncated and NEVER overwritten.
  function baseStdio(stdio) {
    if (stdio === undefined) return ['pipe', 'pipe', 'pipe'];
    if (typeof stdio === 'string') return [stdio, stdio, stdio];
    if (Array.isArray(stdio) && stdio.length === 3) return stdio.slice(0, 3);
    return null;
  }

  function describeStdio(stdio) {
    if (Array.isArray(stdio)) return `array(length=${stdio.length})`;
    return typeof stdio;
  }

  function prepareSpawn(command, args, options) {
    if (!isMarkerCommand(command, args)) return options;
    const declared = options ? options.stdio : undefined;
    const stdio = baseStdio(declared);
    if (!stdio) {
      // Fail closed rather than clobber: a marker-bearing fixture command whose stdio this carrier
      // cannot extend safely gets NO silent rewrite (and no silently truncated caller entries).
      facts.preparedRefusals.push({ command, args, stdio: describeStdio(declared) });
      throw new Error(`native-control-pipes: refusing to rewrite an unsupported stdio shape (${describeStdio(declared)}) `
        + 'for marker-bearing fixture code; declare undefined, a mode string, or exactly three entries');
    }
    const prepared = { ...(options || {}), stdio: [...stdio, 'pipe', 'pipe'] };
    facts.prepared.push({ command, args, stdio: prepared.stdio });
    return prepared;
  }

  function unregister(channel) {
    for (const [file, peers] of registrations) {
      peers.delete(channel);
      if (peers.size === 0) registrations.delete(file);
    }
  }

  // One release frame per (channel, file): a duplicate publication (or a replay for
  // an already-served peer) is a no-op. A closed channel is never written to and
  // never resurrected. Writes are never dropped on backpressure: the handle queues
  // them, and the parent write side is never ended here, so a delivered frame is
  // always the full frame.
  function deliver(channel, file) {
    if (channel.releases.includes(file)) return;
    if (channel.closed || channel.ended) {
      facts.transportNotes.push({ file, index: channel.index, pid: channel.pid, reason: 'channel-already-gone', closed: channel.closed, ended: channel.ended });
      return;
    }
    channel.releases.push(file);
    facts.deliveries.push({ file, index: channel.index, pid: channel.pid, latched: latched.has(file) });
    try {
      channel.socket.write(`${JSON.stringify({ type: RELEASE_TYPE, file })}\n`);
    } catch (error) {
      // An ordinary closed-pipe race (TRANSPORT fact, never a protocol error and never a fabricated
      // success or failure): the socket's own 'error' event records it too.
      facts.transportNotes.push({ file, index: channel.index, pid: channel.pid, reason: 'write-threw', code: (error && error.code) || null, message: (error && error.message) || String(error) });
    }
  }

  function handleFrame(channel, frame) {
    if (!frame || typeof frame !== 'object' || Array.isArray(frame) || typeof frame.type !== 'string') {
      facts.protocolErrors.push({ index: channel.index, pid: channel.pid, reason: 'malformed-frame-shape' });
      return;
    }
    if (frame.type !== WAIT_TYPE) {
      facts.protocolErrors.push({ index: channel.index, pid: channel.pid, reason: `unexpected-frame:${frame.type}` });
      return;
    }
    if (typeof frame.file !== 'string' || frame.file.length === 0) {
      facts.protocolErrors.push({ index: channel.index, pid: channel.pid, reason: 'invalid-wait-file' });
      return;
    }
    // The file id is the caller's own controlled absolute path. Nothing is ever
    // read, written or stat-ed from a received value here.
    const arrivedAfterLatch = latched.has(frame.file);
    channel.waits.push({ file: frame.file, arrivedAfterLatch });
    const peers = registrations.get(frame.file) || new Set();
    peers.add(channel);
    registrations.set(frame.file, peers);
    // A release published before this registration is replayed -- exactly once.
    if (arrivedAfterLatch) deliver(channel, frame.file);
  }

  function attach(child) {
    for (const index of CONTROL_STDIO_INDEXES) {
      const socket = child && child.stdio ? child.stdio[index] : null;
      if (!socket || typeof socket.on !== 'function') continue;
      // UTF-8 decoding is installed on the handle itself, so a multi-byte character split across two
      // pipe reads is reassembled by the stream rather than by ad-hoc byte handling.
      if (typeof socket.setEncoding === 'function') socket.setEncoding('utf8');
      const channel = {
        index,
        pid: Number.isInteger(child.pid) ? child.pid : null,
        socket,
        closed: false,
        ended: false,
        error: null,
        waits: [],
        releases: [],
      };
      facts.channels.push(channel);
      let buffered = '';
      socket.on('data', (chunk) => {
        try {
          buffered += chunk;
          if (buffered.length > FRAME_BUFFER_LIMIT) {
            // PRIVATE protocol guard: fixed diagnostic, explicit protocol failure. The buffer is
            // dropped rather than grown without limit; nothing here closes the channel or decides an
            // outcome.
            facts.protocolErrors.push({ index, pid: channel.pid, reason: 'frame-oversize', limit: FRAME_BUFFER_LIMIT });
            buffered = '';
            return;
          }
          for (;;) {
            const end = buffered.indexOf('\n');
            if (end < 0) break;
            const line = buffered.slice(0, end);
            buffered = buffered.slice(end + 1);
            if (!line) continue;
            let frame = null;
            try {
              frame = JSON.parse(line);
            } catch (error) {
              facts.protocolErrors.push({ index, pid: channel.pid, reason: 'malformed-frame', message: (error && error.message) || String(error) });
              continue;
            }
            handleFrame(channel, frame);
          }
        } catch (error) {
          facts.protocolErrors.push({ index, pid: channel.pid, reason: 'frame-read', message: (error && error.message) || String(error) });
        }
      });
      // EOF from the native peer: its read side is done. Recorded as an I/O fact, never acted on --
      // and explicitly NOT proof that the duplex is closed.
      socket.on('end', () => { channel.ended = true; });
      socket.on('close', () => { channel.closed = true; unregister(channel); });
      socket.on('error', (error) => {
        channel.error = { code: (error && error.code) || null, message: (error && error.message) || String(error) };
        facts.transportNotes.push({ file: null, index, pid: channel.pid, reason: 'socket-error', code: channel.error.code, message: channel.error.message });
      });
    }
  }

  // `markerContents` is OPTIONAL and defaults to the exact 'go' every existing call site already wrote;
  // an owner whose fixtures originally published '1'/'GO' passes its own original bytes through
  // unchanged. The value is written verbatim, exactly once, by the ONE write below.
  function signal(file, markerContents = 'go') {
    const first = !latched.has(file);
    try {
      fs.writeFileSync(file, markerContents);
    } catch (error) {
      // The original call sites were bare `fs.writeFileSync(...)` calls whose errors reached the
      // caller's own try/catch. signal() preserves exactly that: the error object is propagated
      // UNCHANGED, recorded as an I/O fact, and NO latch is taken and NO release frame is delivered.
      facts.markerWrites.push({ file, ok: false, code: (error && error.code) || null });
      throw error;
    }
    facts.markerWrites.push({ file, ok: true, code: null });
    // A duplicate publication is idempotent: the same marker write, no second release frame.
    if (!first) return false;
    latched.add(file);
    const peers = registrations.get(file);
    // Explicit broadcast: every peer registered for this file is served exactly once (and a late
    // registrant is served by the latch replay in handleFrame).
    if (peers) for (const channel of peers) deliver(channel, file);
    return true;
  }

  // Pure, synchronous: has every attached channel reported its OWN 'close'? A read-only EOF is not a
  // closed duplex and does not count. Exposed so a caller can bound its own wait (after its native
  // join) and then make the strict assertion below.
  function channelsClosed() {
    return facts.channels.every((channel) => channel.closed === true);
  }

  // Pure, synchronous: the control paths whose marker write really succeeded (i.e. that are latched for
  // exactly-once delivery). A path whose write failed is NOT here.
  function latchedFiles() {
    return [...latched];
  }

  // Pure, synchronous observation: every attached channel really reached its own 'close', and no
  // protocol error was recorded. It never closes, ends or destroys a channel, never waits and never
  // claims that a process died -- the caller's own native join/ESRCH proof is the separate authority.
  function assertDrained() {
    const open = facts.channels.filter((channel) => channel.closed !== true);
    assert.equal(open.length, 0,
      `every attached native control channel must be CLOSED (not merely read-ended) by its own peer `
      + `(open: ${JSON.stringify(open.map((channel) => ({ index: channel.index, pid: channel.pid, closed: channel.closed, ended: channel.ended, released: channel.releases })))})`);
    assert.deepEqual(facts.protocolErrors, [], 'the native control protocol must be clean');
  }

  return { prepareSpawn, attach, signal, channelsClosed, latchedFiles, assertDrained, facts };
}


module.exports = { CONTROL_MARKER, CONTROL_STDIO_INDEXES, FRAME_BUFFER_LIMIT, controlSource, createNativeControlSession };
