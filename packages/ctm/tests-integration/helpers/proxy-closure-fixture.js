'use strict';

// Loopback fixtures for the proxy-closure test.
//
// The installed proxy chain is proxy-agent -> pac-proxy-agent -> get-uri -> basic-ftp. The
// patched get-uri must never report a normal EOF for a failed, partial or cancelled FTP
// transfer, and the patched pac-proxy-agent must admit a fetched PAC stream as its reusable
// cache only after the payload was read completely. Proving either needs real peers, so this
// fixture owns a minimal FTP control+data server and a minimal HTTP PAC source.
//
// Every listener binds an ephemeral loopback port with `listen(0, '127.0.0.1')` and reports
// the port from its OWN `.address()` while alive: never a probe-close-rebind, never a fixed
// literal port, never the primary 3456/3457. Every socket and server is tracked and settled
// by the fixture's own `close()`.
//
// This file is deliberately self-contained: no shared proxy fixture is available in this tree,
// so the peers it needs are built here.

const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

const CTM_ROOT = path.resolve(__dirname, '..', '..');
const INSTALLED_CHAIN = ['proxy-agent', 'pac-proxy-agent', 'get-uri', 'basic-ftp'];

// ---------------------------------------------------------------------------
// installed closure
// ---------------------------------------------------------------------------

function packageRootOf(entry, expectedName) {
  let dir = path.dirname(entry);
  for (;;) {
    const manifestPath = path.join(dir, 'package.json');
    if (fs.existsSync(manifestPath)) {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (manifest.name === expectedName) return { dir, manifest };
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`could not locate the package root of ${expectedName} above ${entry}`);
}

// Resolves each chain edge from its OWN actual ancestor (Node's nearest-node_modules rule):
// proxy-agent from the CTM project root, pac-proxy-agent from the selected proxy-agent,
// get-uri from the selected pac-proxy-agent, basic-ftp from the selected get-uri. An
// unrelated copy elsewhere in the tree therefore cannot rescue a missing edge.
function resolveInstalledChain() {
  const chain = {};
  let baseDir = CTM_ROOT;
  for (const name of INSTALLED_CHAIN) {
    const resolvedFrom = baseDir;
    const entry = createRequire(path.join(resolvedFrom, 'package.json')).resolve(name);
    const { dir, manifest } = packageRootOf(entry, name);
    chain[name] = { name, entry, dir, manifest, resolvedFrom };
    baseDir = dir;
  }
  return chain;
}

function installedPathOf(chain, name, relative) {
  return path.join(chain[name].dir, relative);
}

function installedRoot() {
  return fs.realpathSync(path.join(CTM_ROOT, 'node_modules'));
}

// Every node_modules Node's resolution can reach from CTM: CTM's own and each ancestor's (in a
// workspace export, npm hoists the chain to the repository root's node_modules).
function installedRoots() {
  const roots = [];
  for (let dir = CTM_ROOT; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, 'node_modules');
    if (fs.existsSync(candidate)) roots.push(fs.realpathSync(candidate));
    if (path.dirname(dir) === dir) break;
  }
  return roots;
}

function containedIn(candidate, parent) {
  const resolved = fs.realpathSync(candidate);
  const base = fs.realpathSync(parent);
  return resolved === base || resolved.startsWith(`${base}${path.sep}`);
}

// ---------------------------------------------------------------------------
// payload + formatting helpers
// ---------------------------------------------------------------------------

function binaryPayload(size) {
  const buffer = Buffer.allocUnsafe(size);
  let state = 0x2545f491;
  for (let index = 0; index < size; index += 1) {
    state = (state * 1103515245 + 12345) >>> 0;
    buffer[index] = (state >>> 16) & 0xff;
  }
  return buffer;
}

function formatMdtm(date) {
  const part = (value, width = 2) => String(value).padStart(width, '0');
  return `${part(date.getUTCFullYear(), 4)}${part(date.getUTCMonth() + 1)}${part(date.getUTCDate())}`
    + `${part(date.getUTCHours())}${part(date.getUTCMinutes())}${part(date.getUTCSeconds())}`;
}

function listenLoopback(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve(server);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

// ---------------------------------------------------------------------------
// minimal FTP control + passive data server
// ---------------------------------------------------------------------------

// Per-path transfer plans: `plan(remotePath, { fail })` where `fail` is one of
//   'before-data'  -- answer RETR with 550, never open a data connection
//   'mid-data'     -- send `midDataBytes` then reset the data connection, answer 426
//   'after-data'   -- send every byte, then answer 550 for the transfer itself
// and `withholdCompletion: true`, which sends the bytes and holds the final 226 until
// `releaseTransferCompletion(path)`.
function createFtpServer(options = {}) {
  const files = new Map();
  const plans = new Map();
  const held = new Map();
  const sessions = new Set();
  const allSockets = new Set();
  const allListeners = new Set();
  const config = {
    epsv: options.epsv !== false,
    accessReply: options.accessReply ?? null,
  };
  const observed = {
    commands: [],
    controlConnections: 0,
    dataConnections: 0,
    retrPaths: [],
    errors: [],
  };

  const server = net.createServer();
  server.on('connection', (control) => {
    observed.controlConnections += 1;
    track(control);
    const session = { control, passive: undefined };
    sessions.add(session);
    control.once('close', () => {
      sessions.delete(session);
      if (session.passive) closePassive(session, session.passive);
    });
    control.setEncoding('utf8');
    control.write('220 proxy closure fixture FTP ready\r\n');
    let buffer = '';
    let queue = Promise.resolve();
    control.on('data', (chunk) => {
      buffer += chunk;
      let index = buffer.indexOf('\r\n');
      while (index !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        index = buffer.indexOf('\r\n');
        const run = () => handleCommand(session, line);
        queue = queue.then(run, run);
      }
    });
    control.on('error', () => { /* peer reset: the fixture owns the teardown */ });
  });

  function track(socket) {
    allSockets.add(socket);
    socket.once('close', () => allSockets.delete(socket));
  }

  async function handleCommand(session, line) {
    const separator = line.indexOf(' ');
    const command = (separator === -1 ? line : line.slice(0, separator)).toUpperCase();
    const argument = separator === -1 ? '' : line.slice(separator + 1);
    observed.commands.push({ command, argument });
    try {
      await dispatch(session, command, argument);
    } catch (error) {
      observed.errors.push(error);
    }
  }

  async function dispatch(session, command, argument) {
    switch (command) {
      case 'USER':
        session.control.write('331 Password required\r\n');
        return;
      case 'PASS':
        if (config.accessReply) {
          session.control.write(`${config.accessReply.code} ${config.accessReply.message}\r\n`);
          return;
        }
        session.control.write('230 Logged in\r\n');
        return;
      case 'FEAT':
        session.control.write('211 No features\r\n');
        return;
      case 'TYPE':
      case 'STRU':
      case 'OPTS':
        session.control.write('200 Accepted\r\n');
        return;
      case 'PWD':
        session.control.write('257 "/"\r\n');
        return;
      case 'MDTM':
        answerMdtm(session, argument);
        return;
      case 'EPSV':
        await answerEpsv(session);
        return;
      case 'PASV':
        await answerPasv(session);
        return;
      case 'LIST':
        await answerListing(session, argument);
        return;
      case 'RETR':
        await answerRetr(session, argument);
        return;
      case 'QUIT':
        session.control.write('221 Bye\r\n');
        session.control.end();
        return;
      default:
        session.control.write(`502 Command not implemented: ${command}\r\n`);
    }
  }

  function planOf(remotePath) {
    return plans.get(remotePath) || {};
  }

  function answerMdtm(session, remotePath) {
    const file = files.get(remotePath);
    if (!file) {
      session.control.write('550 File not found\r\n');
      return;
    }
    session.control.write(`213 ${formatMdtm(file.modifiedAt)}\r\n`);
  }

  // The passive listener exists BEFORE the 227/229 reply is written and the incoming
  // connection is captured from that moment on, so the client can never win the race.
  function createPassiveListener() {
    const listener = net.createServer();
    allListeners.add(listener);
    const accepted = new Promise((resolve, reject) => {
      listener.once('connection', (socket) => {
        track(socket);
        socket.on('error', () => socket.destroy());
        observed.dataConnections += 1;
        resolve(socket);
      });
      listener.once('error', reject);
    });
    accepted.catch(() => { /* observed by the waiting command handler */ });
    return new Promise((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(0, '127.0.0.1', () => {
        resolve({ listener, port: listener.address().port, accepted });
      });
    });
  }

  function closeListener(listener) {
    if (!allListeners.has(listener)) return;
    allListeners.delete(listener);
    listener.close();
  }

  function closePassive(session, passive) {
    closeListener(passive.listener);
  }

  async function takePassive(session) {
    const passive = session.passive;
    session.passive = undefined;
    return passive || createPassiveListener();
  }

  async function answerEpsv(session) {
    if (!config.epsv) {
      session.control.write('500 EPSV not understood\r\n');
      return;
    }
    const passive = await createPassiveListener();
    session.passive = passive;
    session.control.write(`229 Entering Extended Passive Mode (|||${passive.port}|)\r\n`);
  }

  async function answerPasv(session) {
    const passive = await createPassiveListener();
    session.passive = passive;
    session.control.write(`227 Entering Passive Mode (127,0,0,1,${Math.floor(passive.port / 256)},${passive.port % 256})\r\n`);
  }

  async function answerListing(session, argument) {
    const directory = String(argument).trim() === '' ? '/' : String(argument).trim();
    const listing = [...files.entries()]
      .filter(([remotePath]) => path.posix.dirname(remotePath) === directory)
      .map(([remotePath, file]) => `-rw-r--r-- 1 ftp ftp ${String(file.content.length).padStart(8)} Jan 01 00:00 ${path.posix.basename(remotePath)}\r\n`)
      .join('');
    const passive = await takePassive(session);
    session.control.write('150 Here comes the directory listing\r\n');
    const data = await passive.accepted;
    closePassive(session, passive);
    await writeAll(data, Buffer.from(listing, 'utf8'));
    data.end();
    session.control.write('226 Directory send OK\r\n');
  }

  async function answerRetr(session, remotePath) {
    const plan = planOf(remotePath);
    const file = files.get(remotePath);
    observed.retrPaths.push(remotePath);
    if (!file || plan.fail === 'before-data') {
      session.control.write(`${plan.retrCode || 550} ${plan.retrMessage || 'File not found or transfer refused'}\r\n`);
      return;
    }
    const passive = await takePassive(session);
    session.control.write('150 Opening data connection\r\n');
    const data = await passive.accepted;
    closePassive(session, passive);
    if (plan.fail === 'mid-data') {
      const cut = plan.midDataBytes ?? Math.max(1, Math.floor(file.content.length / 2));
      await writeAll(data, file.content.subarray(0, cut));
      data.destroy();
      session.control.write('426 Connection closed; transfer aborted\r\n');
      return;
    }
    await writeAll(data, file.content);
    data.end();
    if (plan.fail === 'after-data') {
      // Every byte arrived, but the transfer is never confirmed as successful.
      session.control.write('550 Transfer failed after the data connection closed\r\n');
      return;
    }
    if (plan.withholdCompletion) {
      held.set(remotePath, session.control);
      return;
    }
    session.control.write('226 Transfer complete\r\n');
  }

  // Writes until the payload is out or the peer goes away; a destroyed data socket is an
  // expected outcome for the failure and cancellation cases, never a fixture error.
  function writeAll(socket, buffer) {
    return new Promise((resolve) => {
      if (socket.destroyed) {
        resolve({ aborted: true });
        return;
      }
      socket.write(buffer, () => resolve({ aborted: false }));
      socket.once('error', () => resolve({ aborted: true }));
      socket.once('close', () => resolve({ aborted: true }));
    });
  }

  return {
    server,
    observed,
    port: undefined,
    async listen() {
      await listenLoopback(server);
      this.port = server.address().port;
      return this;
    },
    get activeSockets() {
      return allSockets.size;
    },
    file(remotePath, { content, modifiedAt }) {
      files.set(remotePath, { content: Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8'), modifiedAt });
    },
    plan(remotePath, plan) {
      plans.set(remotePath, plan);
    },
    hasHeldCompletion(remotePath) {
      return held.has(remotePath);
    },
    releaseTransferCompletion(remotePath) {
      const control = held.get(remotePath);
      if (!control) return false;
      held.delete(remotePath);
      control.write('226 Transfer complete\r\n');
      return true;
    },
    async close() {
      for (const [remotePath] of held) this.releaseTransferCompletion(remotePath);
      for (const listener of [...allListeners]) closeListener(listener);
      for (const session of [...sessions]) session.control.destroy();
      for (const socket of [...allSockets]) socket.destroy();
      await closeServer(server);
    },
  };
}

function ftpFixtureUrl(fixture, remotePath) {
  return new URL(`ftp://127.0.0.1:${fixture.port}${remotePath}`);
}

// ---------------------------------------------------------------------------
// minimal HTTP PAC source
// ---------------------------------------------------------------------------

// Serves `body` with the given headers at every path. `truncateAt` makes the response
// advertise the full length but deliver only that many bytes before the socket is
// destroyed: a transfer that ends in failure, not in a short-but-complete read.
function createPacServer(options = {}) {
  // A live knob: a byte count makes the next response advertise the full length but
  // deliver only that many bytes before the socket is destroyed; `undefined` serves the
  // whole body. Read through a closure -- a request listener's `this` is the server.
  const state = { truncateAt: options.truncateAt };
  let body = Buffer.from(options.body ?? '', 'utf8');
  const headers = options.headers ?? {};
  const observed = { requests: [], truncations: 0 };
  const server = http.createServer((req, res) => {
    observed.requests.push(req.url);
    const truncated = typeof state.truncateAt === 'number';
    res.writeHead(200, {
      'Content-Type': 'application/x-ns-proxy-autoconfig',
      'Content-Length': String(truncated ? state.truncateAt : body.length),
      ...headers,
    });
    if (truncated) {
      observed.truncations += 1;
      res.write(body.subarray(0, state.truncateAt));
      res.socket.destroy();
      return;
    }
    res.end(body);
  });
  return {
    server,
    observed,
    get truncateAt() { return state.truncateAt; },
    set truncateAt(value) { state.truncateAt = value; },
    port: undefined,
    async listen() {
      await listenLoopback(server);
      this.port = server.address().port;
      return this;
    },
    setBody(next) {
      body = Buffer.from(next, 'utf8');
    },
    get url() {
      return `pac+http://127.0.0.1:${this.port}/proxy.pac`;
    },
    async close() {
      await closeServer(server);
    },
  };
}

// A minimal HTTP origin: one small body behind an ephemeral loopback port.
function createHttpOrigin(options = {}) {
  const body = options.body ?? 'origin-payload';
  const observed = { requests: [] };
  const server = http.createServer((req, res) => {
    observed.requests.push(req.url);
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(body);
  });
  return {
    server,
    observed,
    port: undefined,
    async listen() {
      await listenLoopback(server);
      this.port = server.address().port;
      return this;
    },
    async close() {
      await closeServer(server);
    },
  };
}

async function consumeStream(readable) {
  const chunks = [];
  for await (const chunk of readable) chunks.push(chunk);
  return Buffer.concat(chunks);
}

module.exports = {
  installedRoots,
  CTM_ROOT,
  INSTALLED_CHAIN,
  binaryPayload,
  consumeStream,
  containedIn,
  createFtpServer,
  createHttpOrigin,
  createPacServer,
  formatMdtm,
  ftpFixtureUrl,
  installedPathOf,
  installedRoot,
  listenLoopback,
  resolveInstalledChain,
};
