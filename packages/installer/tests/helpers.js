'use strict';

// Shared fakes for the installer unit tests (not a test file itself).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');

// The release identity the tests install: a tag, the commit it must resolve to, and the digest of the
// fixture archive (helpers.tarGz below). No test ever reaches the network.
const TEST_TAG = 'v1.2.3';
const TEST_COMMIT = 'a'.repeat(40);

function tmpDir(t, prefix = 'cw-test-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

// --- a tiny tar writer, so archive fixtures (including hostile ones) need no external `tar` ---

function octalField(value, width) {
  const text = Math.max(0, Math.floor(value)).toString(8);
  return `${'0'.repeat(Math.max(0, width - 1 - text.length))}${text}\0`;
}

function tarHeader(entry) {
  const header = Buffer.alloc(512);
  const name = String(entry.name);
  if (Buffer.byteLength(name) > 100) throw new Error(`fixture helper: name too long for a plain ustar header: ${name}`);
  const size = entry.data ? Buffer.byteLength(entry.data) : 0;
  header.write(name, 0, 100, 'utf8');
  header.write(octalField(entry.mode === undefined ? 0o644 : entry.mode, 8), 100, 8);
  header.write(octalField(0, 8), 108, 8);
  header.write(octalField(0, 8), 116, 8);
  header.write(octalField(size, 12), 124, 12);
  header.write(octalField(entry.mtime || 0, 12), 136, 12);
  header.write('        ', 148, 8); // checksum, filled in below
  header.write(entry.type && entry.type.length === 1 ? entry.type : '0', 156, 1);
  header.write(String(entry.linkname || '').slice(0, 100), 157, 100, 'utf8');
  header.write('ustar\0', 257, 6);
  header.write('00', 263, 2);
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${octalField(sum, 7)} `, 148, 8);
  return header;
}

// entries: { name, data?, type?, linkname?, mode? }
function makeTar(entries) {
  const blocks = [];
  for (const entry of entries) {
    blocks.push(tarHeader(entry));
    if (entry.data && Buffer.byteLength(entry.data) > 0) {
      const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data));
      const padding = (512 - (data.length % 512)) % 512;
      blocks.push(data, Buffer.alloc(padding));
    }
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

const tarGz = (entries) => zlib.gzipSync(makeTar(entries));

// The happy-path release archive: one top-level directory (the repo-tag dir `--strip-components=1`
// removes), a manifest and a file, exactly the shape a GitHub release tarball has.
function releaseEntries(tag = TEST_TAG) {
  return [
    { name: `${tag}/`, type: '5' },
    { name: `${tag}/package.json`, data: Buffer.from('{"name":"memda","engines":{"node":">=24.22.0"}}\n') },
    { name: `${tag}/app/keep.js`, data: Buffer.from('module.exports = 1;\n') },
  ];
}

// A digest of a directory tree: every relative path, its mode and the sha256 of its bytes. Used to
// prove a failed update left the old source, its node_modules and the marker byte-identical.
function treeDigest(dir) {
  const hash = crypto.createHash('sha256');
  const walk = (current) => {
    let entries;
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries.map((e) => e.name).sort()) {
      const full = path.join(current, entry);
      const rel = path.relative(dir, full);
      const st = fs.lstatSync(full);
      hash.update(`${rel}\0${st.mode & 0o777}\0`);
      if (st.isDirectory()) { hash.update('dir\0'); walk(full); } else if (st.isFile()) hash.update(`${sha256Hex(fs.readFileSync(full))}\0`);
      else hash.update(`${st.isSymbolicLink() ? fs.readlinkSync(full) : 'other'}\0`);
    }
  };
  walk(dir);
  return hash.digest('hex');
}

// node:fs with ONE injected failure: `predicate(method, args)` picks the call, and the first match
// throws (once). Everything else is the real filesystem.
function oneShotFs(predicate) {
  const wrapped = {};
  let fired = false;
  for (const key of Object.keys(fs)) {
    const value = fs[key];
    if (typeof value !== 'function') { wrapped[key] = value; continue; }
    wrapped[key] = (...args) => {
      if (!fired && predicate(key, args)) {
        fired = true;
        const error = new Error(`injected ${key} failure`);
        error.code = 'EINJECTED';
        throw error;
      }
      return value(...args);
    };
  }
  wrapped.__fired = () => fired;
  return wrapped;
}

// The single-hop HTTPS GET the tarball path expects: a routing table from URL to
// { statusCode, headers, body }. Unlisted URLs are an error (never a silent success).
function routeGet(routes, calls = []) {
  const get = async (url) => {
    calls.push(url);
    const route = routes[url];
    if (!route) throw new Error(`unexpected download: ${url}`);
    return { statusCode: 200, headers: {}, body: Buffer.alloc(0), ...route };
  };
  get.calls = calls;
  return get;
}

// A deps object whose every side effect is recorded. `overrides` replaces any member.
function fakeDeps(overrides = {}) {
  const calls = { run: [], runLive: [], spawn: [], kill: [], logs: [] };
  const alive = new Set();
  let clock = 0;
  const { gitHead = TEST_COMMIT, ...rest } = overrides;
  const deps = {
    fs,
    env: {},
    home: path.join(os.tmpdir(), 'cw-no-such-home'),
    platform: 'darwin',
    nodeVersion: 'v24.22.0',
    execPath: '/opt/node/bin/node',
    nodeAbi: '141',
    log: (s) => calls.logs.push(s),
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    run: (cmd, args) => {
      calls.run.push([cmd, ...args]);
      if (cmd === 'npm') return { status: 0, stdout: '11.0.0\n' };
      if (cmd === 'git' && args[0] === '--version') return { status: 0, stdout: 'git version 2.50.0\n' };
      // The release-identity check: the clone is at the commit this installer expects.
      if (cmd === 'git' && args.includes('rev-parse')) return { status: 0, stdout: `${gitHead}\n` };
      // git-pin: the engine asks `git ls-remote --tags <url>` whether a spec's `#ref` is a tag.
      // A CANNED local listing -- never the network -- holding the tags the fixtures pin (`#v1`), so
      // the pin check is exercised offline. A ref not listed here is still refused, as a branch would be.
      if (cmd === 'git' && args[0] === 'ls-remote') {
        return { status: 0, stdout: `${TEST_COMMIT}\trefs/tags/v1\n${'b'.repeat(40)}\trefs/tags/v1.2\n` };
      }
      if (cmd === 'git') return { status: 1, stdout: '' };
      if (cmd === 'xcode-select') return { status: 0, stdout: `${os.tmpdir()}\n` };
      if (cmd === 'ps') return { status: 0, stdout: `${args[3]}\n` };
      return { status: 0, stdout: '' };
    },
    runLive: (cmd, args, opts) => {
      calls.runLive.push([cmd, ...args]);
      if (cmd === 'git' && args[0] === 'clone') {
        fs.mkdirSync(args[args.length - 1], { recursive: true });
        fs.writeFileSync(path.join(args[args.length - 1], 'package.json'), '{"engines":{"node":">=24.22.0"}}');
      }
      if (cmd === 'npm' && args[0] === 'ci') fs.mkdirSync(path.join(opts.cwd, 'node_modules'), { recursive: true });
      return { status: 0 };
    },
    isPortFree: async () => true,
    httpGet: async () => 0,
    isAlive: (pid) => alive.has(pid),
    killGroup: (pid, sig) => { calls.kill.push([pid, sig]); alive.delete(pid); },
    spawnDetached: (cmd, args, opts) => { calls.spawn.push({ cmd, args, ...opts }); alive.add(4242); return 4242; },
    get: async (url) => { throw new Error(`unexpected download: ${url}`); },
    confirm: async () => true,
    ...rest,
  };
  return { deps, calls, alive };
}

// The quiesce step's legacy checkout (lib/migrate/quiesce-checkout.js), already stopped: an empty dir
// beside the fixture, and seams that list no process, never signal and read the port free. No real
// process is listed or signalled and no port is bound.
function stoppedCheckout(base) {
  const legacyCheckout = path.join(base, 'legacy-checkout');
  fs.mkdirSync(legacyCheckout, { recursive: true });
  return {
    legacyCheckout,
    checkoutCtx: {
      listProcesses: () => [],
      signal: (pid) => { throw new Error(`the test checkout signalled pid ${pid}`); },
      isPortFree: async () => true,
    },
  };
}

module.exports = {
  tmpDir, stoppedCheckout, fakeDeps, TEST_TAG, TEST_COMMIT, sha256Hex, makeTar, tarGz, releaseEntries, treeDigest, oneShotFs, routeGet,
};
