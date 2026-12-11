'use strict';

// The coordinator's PPPC
// sync loop, driven with plain fakes — no port, no real NanoMDM, no Mac. The temp data dir is the only
// touch of the filesystem (never a write inside the tree).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  MDM_PPPC_TICK_MS,
  MDM_CONFIG_REL,
  MDM_STATE_REL,
  MDM_PPPC_CHECK_AFTER_MS,
  MDM_PPPC_ANNOTATE_CACHE_MS,
  createMdmPppcSync,
} = require('../lib/mdm-pppc-sync');
const { buildPppcProfile, machineSlug } = require('@memda/shared/macos-pppc-profile');
const { buildProfileFor } = require('../lib/api/mdm-pppc');
// The hub's OPTIONAL annotator. The hub-annotation tests live HERE
// because `tests/owner-asks-hub.test.js` sits at the 1,500-line cap (root CLAUDE.md "Split files").
const { createOwnerAskHub } = require('../lib/owner-asks-hub');

const MACHINE = 'studio-1';
const UDID = '00008030-001A2B3C4D5E001F';
const CLIENT_ID = 'com.example.Memda';
const DESIGNATED = 'identifier "com.example.Memda" and anchor apple generic and certificate leaf[subject.OU] = "ABC123"';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mdm-pppc-'));
}

function identity(over = {}) {
  return { kind: 'bundle', clientId: CLIENT_ID, path: '', tier: 1, designatedRequirement: DESIGNATED, ...over };
}

/** One merged permission ask, shaped exactly like lib/owner-asks-permission.js emits it. */
function ask({ id = 'permission:fda:fp1', ref = {}, machine = MACHINE } = {}) {
  return {
    id,
    kind: 'permission',
    machine,
    machineName: 'Studio 1',
    ref: {
      rowId: 'fda',
      status: 'denied',
      identityKind: 'bundle',
      identityPath: '',
      clientId: CLIENT_ID,
      fingerprint: 'fp1',
      designatedRequirement: DESIGNATED,
      tier: 1,
      hardwareUuid: UDID,
      mdmEnrolled: false,
      pppc: 'eligible',
      ...ref,
    },
  };
}

/** A fetch double: records every call and answers from `respond`. */
function fakeFetch(respond = () => ({ ok: true, status: 200 })) {
  const calls = [];
  const impl = async (url, options = {}) => {
    calls.push({ url, method: options.method, headers: options.headers || {}, body: options.body || '' });
    return respond(url, options);
  };
  impl.calls = calls;
  return impl;
}

function writeConfig(dir, { apiUrl = 'http://127.0.0.1:19000', key = 's3cret-key', udidByMachine } = {}) {
  const keyFile = path.join(dir, 'api.key');
  fs.writeFileSync(keyFile, `${key}\n`, 'utf8');
  fs.mkdirSync(path.join(dir, 'mdm'), { recursive: true });
  fs.writeFileSync(path.join(dir, MDM_CONFIG_REL), JSON.stringify({ apiUrl, apiKeyFile: keyFile, ...(udidByMachine ? { udidByMachine } : {}) }), 'utf8');
  return { keyFile, key };
}

function make(dir, { asks = [ask()], fetchImpl, forwardDecide = null, report = () => {} } = {}) {
  return createMdmPppcSync({
    dataDir: dir,
    readMergedAsks: () => ({ asks: typeof asks === 'function' ? asks() : asks }),
    fetchImpl,
    forwardDecide,
    report,
  });
}

test('no mdm/config.json → tick() is unconfigured and calls fetch zero times', async () => {
  const dir = tempDir();
  const fetchImpl = fakeFetch();
  const sync = make(dir, { fetchImpl });
  const result = await sync.tick();
  assert.equal(result.state, 'unconfigured');
  assert.equal(fetchImpl.calls.length, 0);
  assert.deepEqual(result.pushed, []);
});

test('CTM_MDM_PPPC=0 is inert even with a valid config', async () => {
  const dir = tempDir();
  writeConfig(dir);
  const fetchImpl = fakeFetch();
  const sync = make(dir, { fetchImpl });
  process.env.CTM_MDM_PPPC = '0';
  try {
    const result = await sync.tick();
    assert.equal(result.state, 'disabled');
    assert.equal(fetchImpl.calls.length, 0);
    assert.equal(sync.status().state, 'disabled');
  } finally {
    delete process.env.CTM_MDM_PPPC;
  }
  // and ON again by default
  const on = await sync.tick();
  assert.equal(on.state, 'ok');
  assert.equal(fetchImpl.calls.length, 2);
});

test('one eligible FDA ask → one enqueue + one push, Basic auth, InstallProfile body parse-back', async () => {
  const dir = tempDir();
  const { key } = writeConfig(dir);
  const fetchImpl = fakeFetch();
  const sync = make(dir, { fetchImpl });
  const result = await sync.tick();

  assert.equal(result.state, 'ok');
  assert.deepEqual(result.pushed, [MACHINE]);
  assert.equal(fetchImpl.calls.length, 2);
  const [enqueue, push] = fetchImpl.calls;
  assert.equal(enqueue.method, 'PUT');
  assert.equal(enqueue.url, `http://127.0.0.1:19000/v1/enqueue/${UDID}`);
  assert.equal(push.method, 'PUT');
  assert.equal(push.url, `http://127.0.0.1:19000/v1/push/${UDID}`);

  const expectedAuth = `Basic ${Buffer.from(`nanomdm:${key}`).toString('base64')}`;
  assert.equal(enqueue.headers.Authorization, expectedAuth);
  assert.equal(enqueue.headers['Content-Type'], 'application/xml');
  assert.equal(push.headers.Authorization, expectedAuth);

  // The enqueue body must parse back to RequestType InstallProfile with the generated XML in Payload.
  const built = buildPppcProfile({ identity: identity(), rowIds: ['fda'], machineSlug: machineSlug(MACHINE) });
  assert.equal(built.ok, true);
  assert.match(enqueue.body, /<key>RequestType<\/key>\s*<string>InstallProfile<\/string>/);
  const data = /<key>Payload<\/key>\s*<data>([\s\S]*?)<\/data>/.exec(enqueue.body);
  assert.ok(data, 'the command plist carries a <data> Payload element');
  assert.equal(Buffer.from(data[1].trim(), 'base64').toString('utf8'), built.xml);
  assert.match(enqueue.body, /<key>CommandUUID<\/key>\s*<string>[0-9A-F-]{36}<\/string>/);
});

test('100 ticks with the same asks enqueue exactly once', async () => {
  const dir = tempDir();
  writeConfig(dir);
  const fetchImpl = fakeFetch();
  const sync = make(dir, { fetchImpl });
  for (let i = 0; i < 100; i += 1) {
    const result = await sync.tick();
    if (i > 0) {
      assert.deepEqual(result.pushed, []);
      assert.equal(result.skipped[0].reason, 'unchanged');
    }
  }
  const enqueues = fetchImpl.calls.filter((c) => c.url.includes('/v1/enqueue/'));
  assert.equal(enqueues.length, 1);
  assert.equal(fetchImpl.calls.length, 2); // one enqueue + one push, never more
});

test('a new fingerprint rebuilds and enqueues once with a different sha', async () => {
  const dir = tempDir();
  writeConfig(dir);
  const fetchImpl = fakeFetch();
  let asks = [ask()];
  const sync = make(dir, { asks: () => asks, fetchImpl });
  await sync.tick();
  const firstSha = sync.status().machines[MACHINE].sentSha;

  // A rebuild changes the designated requirement (so the sha changes), same machine + udid.
  asks = [ask({ ref: { designatedRequirement: 'identifier "com.example.Memda" and anchor apple generic and certificate leaf[subject.OU] = "ZZZ999"' } })];
  const second = await sync.tick();
  assert.deepEqual(second.pushed, [MACHINE]);
  const secondSha = sync.status().machines[MACHINE].sentSha;
  assert.notEqual(secondSha, firstSha);
  assert.equal(fetchImpl.calls.filter((c) => c.url.includes('/v1/enqueue/')).length, 2);
});

test('mdmEnrolled true with an unknown udid → no enqueue, reason managed_elsewhere', async () => {
  const dir = tempDir();
  writeConfig(dir);
  const fetchImpl = fakeFetch();
  const sync = make(dir, { asks: [ask({ ref: { mdmEnrolled: true } })], fetchImpl });
  const result = await sync.tick();
  assert.deepEqual(result.pushed, []);
  assert.deepEqual(result.skipped, [{ machine: MACHINE, reason: 'managed_elsewhere' }]);
  assert.equal(fetchImpl.calls.length, 0);
  // An explicit udidByMachine entry marks it as OURS, so the same ask then enqueues.
  const dir2 = tempDir();
  writeConfig(dir2, { udidByMachine: { [MACHINE]: UDID } });
  const fetch2 = fakeFetch();
  const sync2 = make(dir2, { asks: [ask({ ref: { mdmEnrolled: true } })], fetchImpl: fetch2 });
  assert.deepEqual((await sync2.tick()).pushed, [MACHINE]);
  assert.equal(fetch2.calls.length, 2);
});

test('no udid at all → skip no_udid', async () => {
  const dir = tempDir();
  writeConfig(dir);
  const fetchImpl = fakeFetch();
  const sync = make(dir, { asks: [ask({ ref: { hardwareUuid: '' } })], fetchImpl });
  const result = await sync.tick();
  assert.deepEqual(result.skipped, [{ machine: MACHINE, reason: 'no_udid' }]);
  assert.equal(fetchImpl.calls.length, 0);
});

test('the API key never appears in any report argument or console output', async () => {
  const dir = tempDir();
  const { key } = writeConfig(dir, { key: 'UNIQUE-SECRET-VALUE-42' });
  const seen = [];
  const fetchImpl = fakeFetch(() => ({ ok: false, status: 500 }));
  const consoleArgs = [];
  const origWarn = console.warn;
  console.warn = (...args) => { consoleArgs.push(args.map(String).join(' ')); };
  try {
    const sync = make(dir, { fetchImpl, report: (event, detail) => seen.push([event, JSON.stringify(detail)]) });
    await sync.tick();
    await sync.tick(); // the failure is reported once per (udid, sha)
    const status = JSON.stringify(sync.status());
    assert.ok(seen.length >= 1, 'the failure was reported');
    for (const [event, json] of seen) {
      assert.ok(!json.includes(key), `report(${event}) leaked the key`);
    }
    assert.ok(!status.includes(key), 'status() leaked the key');
    assert.ok(!consoleArgs.join('\n').includes(key), 'console leaked the key');
  } finally {
    console.warn = origWarn;
  }
});

test('enqueue failure: 500 reported once per (udid, sha), never thrown, retried later', async () => {
  const dir = tempDir();
  writeConfig(dir);
  let status = 500;
  const fetchImpl = fakeFetch(() => ({ ok: status < 400, status }));
  const reports = [];
  const sync = make(dir, { fetchImpl, report: (event, detail) => reports.push({ event, ...detail }) });
  assert.equal((await sync.tick()).state, 'ok');
  assert.equal(reports.length, 1);
  assert.equal(reports[0].event, 'mdm_pppc_enqueue_failed');
  assert.equal(reports[0].status, 500);
  // Same (udid, sha) failing on later ticks is NOT reported again…
  await sync.tick();
  await sync.tick();
  assert.equal(reports.length, 1);
  // …but it IS retried: once the server recovers, the profile goes out.
  status = 200;
  assert.deepEqual((await sync.tick()).pushed, [MACHINE]);
  assert.equal(fetchImpl.calls.filter((c) => c.url.includes('/v1/enqueue/')).length, 4); // one per tick: 3 failures + the retry that worked
});

test('a network error never escapes tick()', async () => {
  const dir = tempDir();
  writeConfig(dir);
  const fetchImpl = async () => { throw new Error('ECONNREFUSED'); };
  const sync = make(dir, { fetchImpl, report: () => {} });
  const result = await sync.tick();
  assert.equal(result.state, 'ok');
  assert.deepEqual(result.skipped, [{ machine: MACHINE, reason: 'enqueue_failed' }]);
});

test('90 s after a send, forwardDecide(machine, askId, "check") runs ONCE; granted → ackedSha', async () => {
  const dir = tempDir();
  writeConfig(dir);
  const fetchImpl = fakeFetch();
  let clock = 1_000_000;
  const forwards = [];
  const sync = createMdmPppcSync({
    dataDir: dir,
    readMergedAsks: () => ({ asks: [ask({ id: 'permission:fda:fp1' })] }),
    fetchImpl,
    now: () => clock,
    forwardDecide: async (machine, id, decision) => { forwards.push([machine, id, decision]); return { status: 200, payload: { ok: true, state: 'granted' } }; },
    report: () => {},
  });
  await sync.tick();
  assert.equal(forwards.length, 0);
  clock += MDM_PPPC_CHECK_AFTER_MS - 1;
  await sync.tick();
  assert.equal(forwards.length, 0, 'not yet 90 s');
  clock += 2;
  await sync.tick();
  assert.deepEqual(forwards, [[MACHINE, 'permission:fda:fp1', 'check']]);
  assert.equal(sync.status().machines[MACHINE].ackedSha, sync.status().machines[MACHINE].sentSha);
  clock += MDM_PPPC_TICK_MS;
  await sync.tick();
  assert.equal(forwards.length, 1, 'one check per sent sha');
});

test('state file is written atomically with mode 0600 and tolerates corruption', async () => {
  const dir = tempDir();
  writeConfig(dir);
  const sync = make(dir, { fetchImpl: fakeFetch() });
  await sync.tick();
  const stateFile = path.join(dir, MDM_STATE_REL);
  const mode = fs.statSync(stateFile).mode & 0o777;
  assert.equal(mode, 0o600);
  assert.equal(fs.readdirSync(path.join(dir, 'mdm')).filter((f) => f.endsWith('.tmp')).length, 0);

  // A corrupt state file reads as empty state — the next tick re-enqueues rather than throwing.
  fs.writeFileSync(stateFile, '{not json', 'utf8');
  const fetchImpl = fakeFetch();
  const sync2 = make(dir, { fetchImpl });
  assert.deepEqual((await sync2.tick()).pushed, [MACHINE]);
});

test('a non-eligible / unstable identity is skipped, never pushed', async () => {
  const dir = tempDir();
  writeConfig(dir);
  const fetchImpl = fakeFetch();
  const sync = make(dir, { asks: [ask({ ref: { pppc: 'not_grantable', rowId: 'screen' } })], fetchImpl });
  const result = await sync.tick();
  assert.deepEqual(result.pushed, []);
  assert.equal(fetchImpl.calls.length, 0);
  // …and a plain non-permission ask is ignored entirely.
  const sync2 = make(dir, { asks: [{ id: 'x', kind: 'access', machine: MACHINE, ref: {} }], fetchImpl });
  const result2 = await sync2.tick();
  assert.deepEqual(result2.pushed, []);
  assert.deepEqual(result2.skipped, []);
});

test('route half: buildProfileFor matches the XML and 409s a tier-3 ask', () => {
  const asks = [ask()];
  const ok = buildProfileFor({ machine: MACHINE, fingerprint: 'fp1', asks });
  const built = buildPppcProfile({ identity: identity(), rowIds: ['fda'], machineSlug: machineSlug(MACHINE) });
  assert.equal(ok.status, 200);
  assert.equal(ok.xml, built.xml);
  assert.equal(ok.sha256, built.sha256);
  assert.equal(ok.slug, machineSlug(MACHINE));
  // A fingerprint that names no ask at all is a 404.
  assert.equal(buildProfileFor({ machine: MACHINE, fingerprint: 'nope', asks }).status, 404);
  // A tier-3 (ad-hoc) identity is the producer's `identity_unstable`.
  const tier3 = ask({ ref: { pppc: 'identity_unstable', tier: 3 } });
  assert.deepEqual(buildProfileFor({ machine: MACHINE, fingerprint: 'fp1', asks: [tier3] }), { status: 409, error: 'identity_unstable' });
});

test('status() exposes no profile bytes and no key file contents', async () => {
  const dir = tempDir();
  writeConfig(dir);
  const sync = make(dir, { fetchImpl: fakeFetch() });
  await sync.tick();
  const status = sync.status();
  assert.equal(status.state, 'ok');
  assert.equal(typeof status.lastTickAt, 'number');
  assert.deepEqual(Object.keys(status.machines[MACHINE]).sort(), ['ackedSha', 'sentSha', 'skipped', 'udid']);
  assert.equal(status.machines[MACHINE].udid, UDID);
});

// ---------------------------------------------------------------------------------------------
// The hub annotation (`sync.annotate`) and the owner's forced re-send (`sync.pushNow`).
// ---------------------------------------------------------------------------------------------

/** A PROMISES-shaped fs (like the module's default) that counts every read, so a test can prove the
 *  annotate() snapshot really reuses one refresh. */
function countingFs(reads) {
  return {
    ...fs.promises,
    readFile: (file, ...rest) => { reads.push(String(file)); return fs.promises.readFile(file, ...rest); },
  };
}

test('annotate() state table — unconfigured / ready / sent / managed_elsewhere / non-eligible', async () => {
  // flag OFF → unconfigured, even with a perfectly good config on disk.
  process.env.CTM_MDM_PPPC = '0';
  try {
    const offDir = tempDir();
    writeConfig(offDir);
    assert.equal(make(offDir, { fetchImpl: fakeFetch() }).annotate(MACHINE, ask()).state, 'unconfigured');
  } finally {
    delete process.env.CTM_MDM_PPPC;
  }

  // no config on disk → unconfigured, but the IT-admin profile URL is still offered for an eligible ask.
  const noCfg = make(tempDir(), { fetchImpl: fakeFetch() }).annotate(MACHINE, ask());
  assert.equal(noCfg.state, 'unconfigured');
  assert.equal(noCfg.profileUrl, `/api/mdm/pppc/profile?machine=${MACHINE}&fingerprint=fp1`);

  // a non-eligible identity names its own producer reason ("identity_unstable") and offers no profile.
  const unstable = make(tempDir()).annotate(MACHINE, ask({ ref: { pppc: 'identity_unstable' } }));
  assert.equal(unstable.state, 'identity_unstable');
  assert.equal(unstable.profileUrl, undefined);

  // config + a hardware uuid, nothing sent yet → ready. annotate() reads the in-memory snapshot, which
  // the async refresh (started by annotate, or awaited here) primes.
  const dir = tempDir();
  writeConfig(dir);
  const sync = make(dir, { fetchImpl: fakeFetch() });
  assert.equal(sync.annotate(MACHINE, ask()).state, 'unconfigured', 'unknown until the first refresh completes');
  await sync.refresh();
  assert.equal(sync.annotate(MACHINE, ask()).state, 'ready');

  // after a tick the same identity reads `sent`…
  await sync.tick();
  assert.equal(sync.annotate(MACHINE, ask()).state, 'sent');
  // …and an ack (`ackedSha`) makes it offer the push again.
  const stateFile = path.join(dir, MDM_STATE_REL);
  const persisted = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  persisted.machines[MACHINE].ackedSha = persisted.machines[MACHINE].sentSha;
  fs.writeFileSync(stateFile, JSON.stringify(persisted), 'utf8');
  const sync2 = make(dir, { fetchImpl: fakeFetch() });
  await sync2.refresh();
  assert.equal(sync2.annotate(MACHINE, ask()).state, 'ready', 'a box that acked the profile needs no re-push');

  // mdmEnrolled true with no udidByMachine of ours → managed_elsewhere…
  const dir3 = tempDir();
  writeConfig(dir3);
  const sync3 = make(dir3, { fetchImpl: fakeFetch() });
  await sync3.refresh();
  assert.equal(sync3.annotate(MACHINE, ask({ ref: { mdmEnrolled: true } })).state, 'managed_elsewhere');
  // …but an explicit udidByMachine entry marks it as OURS → ready.
  const dir4 = tempDir();
  writeConfig(dir4, { udidByMachine: { [MACHINE]: UDID } });
  const sync4 = make(dir4);
  await sync4.refresh();
  assert.equal(sync4.annotate(MACHINE, ask({ ref: { mdmEnrolled: true } })).state, 'ready');

  // no udid anywhere → nothing to target, so unconfigured (the "nothing to push" state).
  const sync5 = make(tempDir());
  await sync5.refresh();
  assert.equal(sync5.annotate(MACHINE, ask({ ref: { hardwareUuid: '' } })).state, 'unconfigured');
});

test('annotate() reuses one async config refresh for many merged() items inside the window', async () => {
  const dir = tempDir();
  writeConfig(dir);
  const reads = [];
  let clock = 500_000;
  const sync = createMdmPppcSync({
    dataDir: dir,
    readMergedAsks: () => ({ asks: [ask()] }),
    fs: countingFs(reads),
    now: () => clock,
    report: () => {},
  });
  const configReads = () => reads.filter((file) => file === path.join(dir, MDM_CONFIG_REL)).length;

  // The first annotate() starts the refresh without blocking and answers from the empty snapshot.
  assert.equal(sync.annotate(MACHINE, ask()).state, 'unconfigured', 'before the first refresh completes');
  await sync.refresh(); // join the single-flight refresh annotate() started
  assert.equal(configReads(), 1, 'one config read primes the snapshot');
  // 25 annotate() calls inside the window reuse that snapshot — no further reads.
  const before = configReads();
  for (let i = 0; i < 25; i += 1) sync.annotate(MACHINE, ask());
  assert.equal(configReads() - before, 0, '25 annotate() calls inside the window read the config zero more times');
  // Past the window the next call kicks one more refresh (the cache is a short reuse, never a freeze).
  clock += MDM_PPPC_ANNOTATE_CACHE_MS + 1;
  sync.annotate(MACHINE, ask());
  await sync.refresh();
  assert.equal(configReads() - before, 1, 'a stale window reads the config again');
});

test('annotate() never touches the filesystem — it reads the in-memory snapshot', async () => {
  // A spy fs whose EVERY member access throws, so any synchronous fs reach from annotate() would escape.
  let accesses = 0;
  const spy = new Proxy({}, { get() { accesses += 1; throw new Error('fs touched during annotate'); } });
  const sync = createMdmPppcSync({ dataDir: tempDir(), readMergedAsks: () => ({ asks: [ask()] }), fs: spy, fetchImpl: fakeFetch(), report: () => {} });
  assert.doesNotThrow(() => { sync.annotate(MACHINE, ask()); }, 'annotate() never calls fs synchronously');
  assert.equal(accesses, 0, 'annotate() issued zero fs member accesses in its synchronous frame');
  // The refresh it kicked runs on a microtask and its rejection is swallowed; a later call is still safe.
  await new Promise((resolve) => setImmediate(resolve));
  assert.doesNotThrow(() => { sync.annotate(MACHINE, ask()); });
});

test('a read that rejects leaves refresh() resolving and every sync call reporting unconfigured', async () => {
  // The failure path of the async refresh: fs.readFile rejects, _readConfig yields null, and the loop
  // must report `unconfigured` rather than reject tick()/pushNow() or hang annotate().
  const dir = tempDir();
  const failingFs = {
    ...fs.promises,
    readFile: async () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); },
  };
  const sync = createMdmPppcSync({
    dataDir: dir,
    readMergedAsks: () => ({ asks: [ask()] }),
    fs: failingFs,
    fetchImpl: fakeFetch(),
    report: () => {},
  });
  await assert.doesNotReject(() => sync.refresh(), 'a failed refresh resolves, never rejects');
  assert.equal(sync.annotate(MACHINE, ask()).state, 'unconfigured');
  assert.deepEqual(await sync.tick(), { pushed: [], skipped: [], state: 'unconfigured' });
  assert.deepEqual(await sync.pushNow(MACHINE, 'fp1'), { ok: false, state: 'unconfigured' });
});

test('a refresh that throws leaves the snapshot null, so tick() reads `unconfigured` (never a rejected tick)', async () => {
  // Reaches the `!_snapshot` guard: the refresh body itself throws (here an injected clock fails on the
  // refresh call), so the snapshot is never assigned and tick() must answer `unconfigured`.
  const dir = tempDir();
  writeConfig(dir);
  let calls = 0;
  const now = () => {
    calls += 1;
    if (calls === 2) throw new Error('clock failed');
    return 1_000_000;
  };
  const sync = createMdmPppcSync({
    dataDir: dir,
    readMergedAsks: () => ({ asks: [ask()] }),
    fetchImpl: fakeFetch(),
    now,
    report: () => {},
  });
  // now() #1 sets tick's `at`; now() #2 runs inside the refresh and throws → snapshot stays null.
  assert.deepEqual(await sync.tick(), { pushed: [], skipped: [], state: 'unconfigured' });
  assert.equal(sync.annotate(MACHINE, ask()).state, 'unconfigured');
});

test('pushNow() forces a re-enqueue even when the sha is unchanged, and reports sent', async () => {
  const dir = tempDir();
  writeConfig(dir);
  const fetchImpl = fakeFetch();
  const sync = make(dir, { fetchImpl });
  // First push by hand — no tick needed.
  assert.deepEqual(await sync.pushNow(MACHINE, 'fp1'), { ok: true, state: 'sent' });
  const firstEnqueues = fetchImpl.calls.filter((c) => c.url.includes('/v1/enqueue/')).length;
  assert.equal(firstEnqueues, 1);
  // Same content again: tick() would skip `unchanged`, but the owner's click must re-send.
  assert.deepEqual(await sync.pushNow(MACHINE, 'fp1'), { ok: true, state: 'sent' });
  assert.equal(fetchImpl.calls.filter((c) => c.url.includes('/v1/enqueue/')).length, 2, 'forced, not deduped');
  // …while a plain tick after the forced sends still dedupes (unchanged).
  const ticked = await sync.tick();
  assert.deepEqual(ticked.pushed, []);
  assert.equal(ticked.skipped[0].reason, 'unchanged');
});

test('pushNow() maps each skip reason — bad_request / unconfigured / no_ask / managed_elsewhere / read_failed / enqueue_failed', async () => {
  const dir = tempDir();
  writeConfig(dir);
  const sync = make(dir, { fetchImpl: fakeFetch() });
  assert.deepEqual(await sync.pushNow('', 'fp1'), { ok: false, state: 'bad_request' });
  assert.deepEqual(await sync.pushNow(MACHINE, ''), { ok: false, state: 'bad_request' });
  assert.deepEqual(await sync.pushNow(MACHINE, 'nope'), { ok: false, state: 'no_ask' }, 'no ask matches machine+fingerprint');

  // no config → unconfigured
  assert.deepEqual(await make(tempDir()).pushNow(MACHINE, 'fp1'), { ok: false, state: 'unconfigured' });

  // managed_elsewhere
  const elsewhere = make(dir, { asks: [ask({ ref: { mdmEnrolled: true } })], fetchImpl: fakeFetch() });
  assert.deepEqual(await elsewhere.pushNow(MACHINE, 'fp1'), { ok: false, state: 'managed_elsewhere' });

  // a throwing hub view → read_failed
  const broken = createMdmPppcSync({ dataDir: dir, readMergedAsks: () => { throw new Error('hub down'); }, fetchImpl: fakeFetch(), report: () => {} });
  assert.deepEqual(await broken.pushNow(MACHINE, 'fp1'), { ok: false, state: 'read_failed' });

  // a network error → enqueue_failed, never a throw
  const net = make(dir, { fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
  assert.deepEqual(await net.pushNow(MACHINE, 'fp1'), { ok: false, state: 'enqueue_failed' });

  // a non-eligible ask is never grouped, so the push is a no_ask (nothing to grant).
  const unstable = make(dir, { asks: [ask({ ref: { pppc: 'identity_unstable' } })], fetchImpl: fakeFetch() });
  assert.deepEqual(await unstable.pushNow(MACHINE, 'fp1'), { ok: false, state: 'no_ask' });

  // an eligible ask on a machine id with no slug characters is identity_invalid (the builder refuses it).
  const badSlug = make(dir, { asks: [ask({ machine: '###' })], fetchImpl: fakeFetch() });
  assert.deepEqual(await badSlug.pushNow('###', 'fp1'), { ok: false, state: 'identity_invalid' });

  // flag off is inert
  process.env.CTM_MDM_PPPC = '0';
  try {
    assert.deepEqual(await sync.pushNow(MACHINE, 'fp1'), { ok: false, state: 'unconfigured' });
  } finally {
    delete process.env.CTM_MDM_PPPC;
  }
});

// ---------------------------------------------------------------------------------------------
// The hub's OPTIONAL annotator, driven through the REAL hub store and the REAL sync.annotate.
// ---------------------------------------------------------------------------------------------

/** One hub-store ask row, the shape the hub's own frame payload carries. */
function hubAsk(machine, id, createdAt, kind = 'approval') {
  return { id, kind, machine, machineName: 'M', sessionId: '', sessionLabel: '', title: id, detail: '', createdAt, expiresAt: null, actions: ['open'], ref: {} };
}

/** A `permission` row on the hub, carrying the ref a machine's own build emits. */
function permissionRow(machine = MACHINE, ref = {}) {
  const row = ask({ machine, ref: { rowId: 'fda', fingerprint: 'fp1', pppc: 'eligible', clientId: CLIENT_ID, designatedRequirement: DESIGNATED, tier: 1, identityKind: 'bundle', identityPath: '', ...ref } });
  return { ...hubAsk(machine, row.id, 6, 'permission'), ref: { ...row.ref } };
}

function hubWith(asks) {
  const logs = [];
  const hub = createOwnerAskHub({
    selfInstanceId: () => 'self',
    localSnapshot: () => null,
    catalogRows: () => [],
    broadcastToBrowsers: () => {},
    now: () => 777,
    log: (message) => logs.push(String(message)),
  });
  hub.noteFrame(MACHINE, { type: 'owner-asks', machine: MACHINE, machineName: 'name', bootId: 'boot-1', seq: 1, at: 0, asks, truncated: false });
  return { hub, logs };
}

test('with NO annotator the hub view is byte-for-byte today\'s, and annotating never mutates the stored ask', () => {
  const rows = [hubAsk(MACHINE, 'approval:a', 5), permissionRow()];
  const { hub } = hubWith(rows);
  const before = JSON.stringify(hub.merged());
  assert.equal(before.includes('"mdm"'), false, 'no annotator → no mdm field anywhere');

  const sync = createMdmPppcSync({ dataDir: tempDir(), readMergedAsks: () => ({ asks: [] }), fetchImpl: fakeFetch(), report: () => {} });
  hub.setMdmAnnotator((machine, item) => sync.annotate(machine, item));
  const perm = hub.merged().asks.find((a) => a.kind === 'permission');
  assert.equal(perm.mdm.state, 'unconfigured', 'no mdm/config.json → unconfigured…');
  assert.equal(perm.mdm.profileUrl, `/api/mdm/pppc/profile?machine=${MACHINE}&fingerprint=fp1`, '…but the IT-admin profile is still offered');
  assert.equal(perm.id, rows[1].id, 'the item id survives annotation');
  assert.equal('mdm' in hub.merged().asks.find((a) => a.kind === 'approval'), false, 'only permission items are annotated');
  assert.equal('mdm' in rows[1], false, 'the hub copies the ask it was handed, never mutating the stored frame');

  hub.setMdmAnnotator(null);
  assert.equal(JSON.stringify(hub.merged()), before, 'setMdmAnnotator(null) restores the original bytes exactly');
});

test('a configured hub annotates the permission item "ready", and a managed Mac reads managed_elsewhere', async () => {
  const dir = tempDir();
  writeConfig(dir, { udidByMachine: { [MACHINE]: UDID } });
  const sync = createMdmPppcSync({ dataDir: dir, readMergedAsks: () => ({ asks: [] }), fetchImpl: fakeFetch(), report: () => {} });
  await sync.refresh();

  const ready = hubWith([permissionRow()]);
  ready.hub.setMdmAnnotator((machine, item) => sync.annotate(machine, item));
  assert.equal(ready.hub.merged().asks[0].mdm.state, 'ready', 'a configured Mac with a known udid offers the grant');

  // Enrolled in another org and NOT ours. A FRESH data dir — no `udidByMachine` entry and no
  // recorded sentSha — is what makes the Mac "not ours"; reusing `dir` above would make it ours.
  const theirsDir = tempDir();
  writeConfig(theirsDir, {});
  const theirsSync = createMdmPppcSync({ dataDir: theirsDir, readMergedAsks: () => ({ asks: [] }), fetchImpl: fakeFetch(), report: () => {} });
  await theirsSync.refresh();
  const theirs = hubWith([permissionRow(MACHINE, { mdmEnrolled: true })]);
  theirs.hub.setMdmAnnotator((machine, item) => theirsSync.annotate(machine, item));
  assert.equal(theirs.hub.merged().asks[0].mdm.state, 'managed_elsewhere');
});

test('a non-function annotator is ignored, and a THROWING one leaves the item unannotated and logs once', () => {
  const { hub, logs } = hubWith([permissionRow()]);
  hub.setMdmAnnotator('not a function');
  assert.equal('mdm' in hub.merged().asks[0], false, 'a non-function is treated as no annotator');

  hub.setMdmAnnotator(() => { throw new Error('annotator exploded'); });
  assert.equal('mdm' in hub.merged().asks[0], false, 'a broken annotator never breaks the view');
  assert.equal(logs.filter((line) => line.includes('mdm annotate failed')).length, 1, 'and the failure is reported once per pass');
});
