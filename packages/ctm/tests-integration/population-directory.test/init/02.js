'use strict';
const S = require('../state');
const pmakeRows = require('../parts/01-make-rows');
const assert = require('node:assert/strict');
const FIXED_URL = 'http://directory.example.test:3456';



// ------------------------------------------------------------------------------------------------
// the ROLE decides the 304 path. A root holds the verified full membership and may answer
// from its own query-bound tag with no enumeration; a NON-ROOT's local roster version is partial by
// design, so it may never answer 304 from it and may never forward it as If-None-Match.
// ------------------------------------------------------------------------------------------------

S.test('a NON-ROOT never 304s on its own local version, and the client tag is what travels', async () => {
  const assignment = pmakeRows.assignmentOf(['root-0001', 'root-0002']);
  const rosterVersion = { revision: 9, updatedAt: 10 };
  const sent = [];
  const calls = [];
  let scans = 0;
  const roots = [{ instanceId: 'root-0001', urls: ['http://directory.example.test:3456'], enabled: 1 }, { instanceId: 'root-0002', urls: ['http://standby.example.test:3456'], enabled: 1 }];
  S.directory.configure({
    configuration: () => ({ configured: true, revision: 1, assignment, updatedAt: 1 }),
    // The leaf holds ONLY the pinned roots' rows — its local view is partial by design.
    listRows: () => { scans += 1; return roots; },
    isPoolMember: () => true, selfInstanceId: () => 'leaf-0001',
    selfMember: () => ({ instanceId: 'leaf-0001', urls: [FIXED_URL] }),
  });
  S.directoryApi.configure({
    pool: { rosterVersion: () => rosterVersion, isMember: () => true, isCurrent: () => true },
    transport: { getDirectory: async ({ baseUrl, query, headers }) => {
      calls.push({ baseUrl, query, headers });
      const page = { ok: true, members: [{ instanceId: 'machine-0002', urls: [FIXED_URL] }], nextCursor: '', revision: 12 };
      return { ok: true, status: 200, etag: '"pd-primary-advanced"', body: { ...page, etag: '"pd-primary-advanced"' } };
    } },
    sendJsonResponse: (res, status, payload) => { sent.push({ status, payload }); },
  });
  // The tag this leaf would compute LOCALLY — the pre-fix code answered 304 to exactly this and never
  // asked the primary, so a client was told "unchanged" from a partial, stale local membership.
  const ownTag = S.directory.directoryEtag(assignment, rosterVersion, { limit: 10, after: '', instanceId: '' });
  const res = pmakeRows.makeRouteRes();
  await S.directoryApi.handleDirectoryGet({ headers: { 'if-none-match': ownTag } }, res.res, new URL('http://localhost/api/pool/directory?limit=10'));
  assert.equal(calls.length, 1, 'the local tag did NOT short-circuit: exactly one primary read');
  assert.equal(calls[0].headers['If-None-Match'], ownTag, "the client's own tag is what travels");
  assert.equal(sent.length, 1, 'the client got a body, not a 304 from local state');
  assert.equal(sent[0].status, 200);
  assert.equal(res.state.status, 0, 'no local 304 was ever written');
  assert.equal(sent[0].payload.proxiedFrom, 'root-0001');
  assert.equal(sent[0].payload.revision, 12, "the primary's advanced revision is what the client sees");
  assert.equal(sent[0].payload.members[0].instanceId, 'machine-0002');
  assert.ok(scans >= 1, 'the pinned root was resolved from this machine\'s own rows, not from a fleet search');
  assert.equal(res.state.headers.ETag, '"pd-primary-advanced"', 'the primary tag is relayed');
});

S.test('a proxied 304 is propagated ONLY when the primary itself answered 304', async () => {
  const assignment = pmakeRows.assignmentOf(['root-0001', 'root-0002']);
  const sent = [];
  const calls = [];
  S.directory.configure({
    configuration: () => ({ configured: true, revision: 1, assignment, updatedAt: 1 }),
    listRows: () => [{ instanceId: 'root-0001', urls: ['http://directory.example.test:3456'], enabled: 1 }],
    isPoolMember: () => true, selfInstanceId: () => 'leaf-0001',
    selfMember: () => ({ instanceId: 'leaf-0001', urls: [FIXED_URL] }),
  });
  S.directoryApi.configure({
    pool: { rosterVersion: () => ({ revision: 9, updatedAt: 10 }), isMember: () => true, isCurrent: () => true },
    transport: { getDirectory: async ({ baseUrl, query, headers }) => { calls.push({ baseUrl, query, headers }); return { ok: true, status: 304, body: null, etag: '"pd-primary-304"' }; } },
    sendJsonResponse: (res, status, payload) => { sent.push({ status, payload }); },
  });
  // An over-long client tag is not a tag: nothing is invented for it and nothing is forwarded.
  const res = pmakeRows.makeRouteRes();
  const longTag = `"${'x'.repeat(S.directory.MAX_IF_NONE_MATCH_LENGTH)}"`;
  await S.directoryApi.handleDirectoryGet({ headers: { 'if-none-match': longTag } }, res.res, new URL('http://localhost/api/pool/directory?limit=10&after=machine-0009'));
  assert.equal(calls.length, 1, 'exactly one read of the pinned primary');
  assert.equal(calls[0].baseUrl, 'http://directory.example.test:3456');
  assert.equal(calls[0].query, '?limit=10&after=machine-0009', 'limit and cursor are preserved verbatim');
  assert.equal(Object.prototype.hasOwnProperty.call(calls[0].headers, 'If-None-Match'), false, 'an over-long tag is not forwarded');
  assert.equal(res.state.status, 304, "the PRIMARY's own 304 is what the client sees");
  assert.equal(res.state.headers.ETag, '"pd-primary-304"');
  assert.equal(sent.length, 0, 'a 304 carries no body');

  // A tag inside the bound IS forwarded, and a primary that answers 200 (its page moved) is served.
  calls.length = 0;
  const moved = pmakeRows.makeRouteRes();
  S.directoryApi.configure({
    pool: { rosterVersion: () => ({ revision: 9, updatedAt: 10 }), isMember: () => true, isCurrent: () => true },
    transport: { getDirectory: async ({ query, headers }) => { calls.push({ query, headers }); return { ok: true, status: 200, etag: '"pd-primary-page-2"', body: { ok: true, members: [], nextCursor: '', revision: 13 } }; } },
    sendJsonResponse: (res, status, payload) => { sent.push({ status, payload }); },
  });
  await S.directoryApi.handleDirectoryGet({ headers: { 'if-none-match': '"pd-primary-page-1"' } }, moved.res, new URL('http://localhost/api/pool/directory?limit=10'));
  assert.equal(calls[0].headers['If-None-Match'], '"pd-primary-page-1"');
  assert.equal(sent[sent.length - 1].status, 200, 'the primary moved on: the client gets the new page');
  assert.equal(moved.state.headers.ETag, '"pd-primary-page-2"');
});

S.test('a configured population with no dialable primary row is a NAMED 503, never a local page', async () => {
  const sent = [];
  let dialled = 0;
  S.directory.configure({
    configuration: () => ({ configured: true, revision: 1, assignment: pmakeRows.assignmentOf(['root-0001']), updatedAt: 1 }),
    // The pinned primary is a row this machine holds but NOT as an enabled pool member here.
    listRows: () => [{ instanceId: 'root-0001', urls: ['http://directory.example.test:3456'], enabled: 0 }],
    isPoolMember: () => false, selfInstanceId: () => 'leaf-0001',
    selfMember: () => ({ instanceId: 'leaf-0001', urls: [FIXED_URL] }),
    fetchImpl: async () => { dialled += 1; return { ok: true, status: 200, body: null, text: async () => '{}' }; },
  });
  S.directoryApi.configure({
    pool: { rosterVersion: () => ({ revision: 1, updatedAt: 10 }), isMember: () => false, isCurrent: () => true },
    sendJsonResponse: (res, status, payload) => { sent.push({ status, payload }); },
  });
  await S.directoryApi.handleDirectoryGet({ headers: {} }, pmakeRows.makeRouteRes().res, new URL('http://localhost/api/pool/directory?limit=10'));
  assert.equal(sent[0].status, 503, 'a configured-but-undialable primary is 503, not a setup_required 409');
  assert.equal(sent[0].payload.code, 'directory_unavailable');
  assert.equal(dialled, 0, 'nothing is dialled without a verified primary row');

  // …while an UNCONFIGURED population keeps its own named 409, unchanged.
  sent.length = 0;
  S.directory.configure({ configuration: () => ({ configured: false, revision: 0, assignment: null, updatedAt: 0 }) });
  await S.directoryApi.handleDirectoryGet({ headers: {} }, pmakeRows.makeRouteRes().res, new URL('http://localhost/api/pool/directory?limit=10'));
  assert.equal(sent[0].status, 409);
  assert.equal(sent[0].payload.code, 'population_setup_required');
});

// ------------------------------------------------------------------------------------------------
// the byte budget is the ACTUAL response — envelope included — measured through the real
// route, and the walk that follows it strands no row and repeats none.
// ------------------------------------------------------------------------------------------------

S.test('the real response payload fits 48 KiB, and the walk serves every row exactly once', async () => {
  const padded = (letter) => `${FIXED_URL}/${letter.repeat(900)}`;
  const rows = pmakeRows.fixedIds(20).map((instanceId) => ({ instanceId, displayName: `long-${'n'.repeat(190)}`, urls: [padded('u'), padded('v'), padded('w')], enabled: 1 }));
  for (const row of rows) assert.ok(row.displayName.length <= 200 && row.urls.every((url) => url.length <= S.directory.MAX_URL_LENGTH), 'the fixture rows are VALID bounded rows');
  const assignment = pmakeRows.assignmentOf(['root-0001']);
  S.directory.configure({
    configuration: () => ({ configured: true, revision: 1, assignment, updatedAt: 1 }),
    listRows: () => rows, isPoolMember: () => true, selfInstanceId: () => 'root-0001',
    selfMember: () => ({ instanceId: 'root-0001', urls: [FIXED_URL] }),
  });
  S.directoryApi.configure({
    pool: { rosterVersion: () => ({ revision: 3, updatedAt: 10 }), isMember: () => true, isCurrent: () => true },
    // The response the API really writes, byte for byte: the payload is encoded once, here.
    sendJsonResponse: (res, status, payload) => { res.writeHead(status, {}); res.end(JSON.stringify(payload)); },
  });
  const walked = []; const tags = new Set(); const sizes = [];
  let cursor = '';
  for (let step = 0; step < S.directory.DIRECTORY_PAGE_MAX; step += 1) {
    const res = pmakeRows.makeRouteRes();
    const suffix = cursor ? `&after=${encodeURIComponent(cursor)}` : '';
    await S.directoryApi.handleDirectoryGet({ headers: {} }, res.res, new URL(`http://localhost/api/pool/directory?limit=${S.directory.DIRECTORY_PAGE_MAX}${suffix}`));
    assert.equal(res.state.status, 200);
    sizes.push(Buffer.byteLength(JSON.stringify(res.state.payload), 'utf8'));
    tags.add(res.state.payload.etag);
    walked.push(...res.state.payload.members.map((row) => row.instanceId));
    cursor = res.state.payload.nextCursor;
    if (!cursor) break;
  }
  assert.ok(sizes.length > 1, 'the 20-row window really was split by the byte budget');
  for (const size of sizes) assert.ok(size <= S.directory.DIRECTORY_PAGE_BYTE_LIMIT, `a REAL response of ${size} bytes is over the 48 KiB budget`);
  assert.deepEqual(walked, [...pmakeRows.fixedIds(20), 'root-0001'], 'every row is served exactly once, self last');
  assert.equal(tags.size, sizes.length, 'each page carries its own query-bound ETag');
});

// ------------------------------------------------------------------------------------------------
// a PEER caller (machine-proxy / exact lookup) is held to the member route's own standard.
// The auth ROW that admits the pool peer bearer to GET /api/pool/directory is owned by another worker
// (lib/auth-rules.js), so this drives the HANDLER contract only — that row is UNMEASURED until it lands.
// ------------------------------------------------------------------------------------------------

S.test('a peer caller must present the CURRENT pool secret AND a known enabled pool member', async () => {
  const sent = [];
  const assignment = pmakeRows.assignmentOf(['root-0001']);
  S.directory.configure({
    configuration: () => ({ configured: true, revision: 1, assignment, updatedAt: 1 }),
    listRows: () => [{ instanceId: 'peer-0001', urls: [FIXED_URL], enabled: 1 }],
    isPoolMember: (id) => String(id) === 'peer-0001', selfInstanceId: () => 'root-0001',
    selfMember: () => ({ instanceId: 'root-0001', urls: [FIXED_URL] }),
  });
  S.directoryApi.configure({
    pool: { rosterVersion: () => ({ revision: 1, updatedAt: 10 }), isMember: (id) => String(id) === 'peer-0001', isCurrent: (bearer) => bearer === 'ctmpool1_current.token' },
    sendJsonResponse: (res, status, payload) => { sent.push({ status, payload }); },
  });
  const url = new URL('http://localhost/api/pool/directory?limit=10');
  const peer = (peerInstanceId, bearer) => ({ headers: { authorization: `Bearer ${bearer}` }, ctmAuth: { authenticated: true, scopes: new Set(['sync', 'peer-control']), peerInstanceId } });
  await S.directoryApi.handleDirectoryGet(peer('peer-0001', 'ctmpool1_grace.token'), pmakeRows.makeRouteRes().res, url);
  assert.equal(sent[0].status, 403);
  assert.equal(sent[0].payload.code, 'directory_secret_stale', 'the rotation grace is never the current secret');
  await S.directoryApi.handleDirectoryGet(peer('stranger-0001', 'ctmpool1_current.token'), pmakeRows.makeRouteRes().res, url);
  assert.equal(sent[1].status, 403);
  assert.equal(sent[1].payload.code, 'directory_source_unknown', 'an id this machine does not hold as a pool member is refused');
  await S.directoryApi.handleDirectoryGet(peer('peer-0001', 'ctmpool1_current.token'), pmakeRows.makeRouteRes().res, url);
  assert.equal(sent[2].status, 200, 'a known enabled pool member with the current secret is served');
  assert.ok(Array.isArray(sent[2].payload.members));
  // An ordinary authorized LOCAL read (no peer chip at all) is untouched by the peer guard.
  await S.directoryApi.handleDirectoryGet({ headers: {} }, pmakeRows.makeRouteRes().res, url);
  assert.equal(sent[3].status, 200);
});

// ------------------------------------------------------------------------------------------------
// POST /api/pool/roster — the ORIGINAL version is validated before the version gate and
// before any write. `Number(x) || 0` in Pool.normalize turned a JSON `1e999` into `Infinity`, which
// passed isNewer and was persisted as `null` (a silent version reset).
// ------------------------------------------------------------------------------------------------

S.test('a poisoned or malformed roster version is 400 roster_version_invalid with zero writes', async () => {
  // REAL overflow text, parsed exactly as the reader would parse it: `1e999` IS `Infinity` in JS.
  const overflow = JSON.parse('{"version":{"revision":1e999},"members":[]}');
  assert.equal(overflow.version.revision, Infinity, 'the fixture really carries Infinity');
  const invalid = [
    ['Infinity (JSON 1e999)', overflow],
    ['-Infinity (JSON -1e999)', JSON.parse('{"version":{"revision":-1e999},"members":[]}')],
    ['NaN', { version: { revision: NaN }, members: [] }], ['a fractional revision', { version: { revision: 1.5 }, members: [] }],
    ['a numeric string revision', { version: { revision: '2' }, members: [] }], ['a negative revision', { version: { revision: -1 }, members: [] }],
    ['an unsafe integer revision', { version: { revision: Number.MAX_SAFE_INTEGER + 2 }, members: [] }],
    ['a null revision', { version: { revision: null }, members: [] }], ['null', { version: null, members: [] }],
    ['an array', { version: [], members: [] }], ['a primitive number', { version: 7, members: [] }],
    ['a fractional updatedAt', { version: { revision: 2, updatedAt: 1.5 }, members: [] }],
    ['a non-string by', { version: { revision: 2, by: 42 }, members: [] }], ['a whitespace by', { version: { revision: 2, by: 'a b' } }],
    ['an over-long by', { version: { revision: 2, by: 'x'.repeat(161) } }],
  ];
  for (const [label, body] of invalid) {
    for (const mode of [undefined, 'delta', 'replace']) {
      const fakes = pmakeRows.rosterFakes({ members: ['box-a'], revision: 5 });
      const sample = mode === undefined ? body : { ...body, mode, removed: ['box-a'], upsert: [] };
      const result = await pmakeRows.postRoster(sample, fakes);
      const where = `${label} (mode ${String(mode)})`;
      assert.equal(result.status, 400, where);
      assert.equal(result.payload.error, 'roster_version_invalid', where);
      for (const key of ['setRosterVersion', 'replaces', 'deletes']) assert.deepEqual(fakes.calls[key], [], `${where}: ${key} never ran`);
      assert.equal(fakes.calls.notified, 0, `${where}: nobody was told the registry changed`);
      assert.deepEqual(fakes.state.members, ['box-a']);
      assert.equal(fakes.state.revision, 5, `${where}: the poisoned revision never landed`);
    }
  }
  // A TYPED mode is an explicit new-protocol push: revision 0 is not a positive revision.
  for (const mode of ['delta', 'replace']) {
    const fakes = pmakeRows.rosterFakes({ members: ['box-a'], revision: 0 });
    const zero = await pmakeRows.postRoster(mode === 'delta'
      ? { mode, version: { revision: 0 }, removed: ['box-a'], upsert: [] }
      : { mode, version: { revision: 0 }, members: [] }, fakes);
    assert.equal(zero.status, 400, `a typed ${mode} with revision 0 is refused`);
    assert.equal(zero.payload.error, 'roster_version_invalid');
    assert.deepEqual(fakes.calls.setRosterVersion, []);
  }
});

S.test('the valid legacy and typed version shapes still apply exactly as before', async () => {
  // Legacy, mode omitted, version ABSENT: the documented no-op — nothing is written.
  const absent = pmakeRows.rosterFakes({ members: ['box-a'], revision: 5 });
  const noVersion = await pmakeRows.postRoster({ members: [{ instanceId: 'box-a', urls: [FIXED_URL] }] }, absent);
  assert.equal(noVersion.status, 200);
  assert.equal(noVersion.payload.applied, false, 'the legacy version-less push is the documented no-op');
  assert.deepEqual(absent.calls.setRosterVersion, [], 'a version-less legacy push still writes nothing');

  // Legacy, mode omitted, a valid revision-only version: still the legacy replace, and the validated
  // object (revision + updatedAt, no invented `by`) is what the pool stores.
  const legacy = pmakeRows.rosterFakes({ members: ['box-a'], revision: 5 });
  const applied = await pmakeRows.postRoster({ version: { revision: 6, updatedAt: 11 }, members: [{ instanceId: 'box-b', urls: [FIXED_URL] }] }, legacy);
  assert.equal(applied.status, 200);
  assert.equal(applied.payload.applied, true);
  assert.equal(legacy.state.revision, 6);
  assert.deepEqual(legacy.calls.setRosterVersion[0], { revision: 6, updatedAt: 11 });
  // The documented EMPTY `by` is still accepted, and an older revision is still the no-op it always was.
  const emptyBy = pmakeRows.rosterFakes({ members: ['box-a'], revision: 5 });
  const withEmptyBy = await pmakeRows.postRoster({ version: { revision: 6, by: '' }, members: [] }, emptyBy);
  assert.equal(withEmptyBy.status, 200);
  assert.equal(withEmptyBy.payload.applied, true);
  assert.equal(emptyBy.state.revision, 6);
  const older = pmakeRows.rosterFakes({ members: ['box-a'], revision: 5 });
  const stale = await pmakeRows.postRoster({ mode: 'replace', version: { revision: 4 }, members: [] }, older);
  assert.equal(stale.status, 200);
  assert.equal(stale.payload.applied, false);
  assert.deepEqual(older.calls.replaces, [], 'an older revision never rewrites the membership');
  // …and both TYPED modes still apply with a positive revision.
  const delta = pmakeRows.rosterFakes({ members: ['box-a', 'box-b'], revision: 5 });
  const deleted = await pmakeRows.postRoster({ mode: 'delta', version: { revision: 6 }, removed: ['box-a'], upsert: [] }, delta);
  assert.equal(deleted.status, 200);
  assert.deepEqual([deleted.payload.applied, deleted.payload.deleted], [true, 1]);
  assert.equal(delta.state.revision, 6);
});
// ------------------------------------------------------------------------------------------------
// the self record and its LOCAL revision. One leaf module (lib/population-self-record.js) owns this
// machine's own address facts, and its `rev` moves only when the record's content digest moves.
// ------------------------------------------------------------------------------------------------

const selfRecordModule = require('../../../lib/population-self-record');
const machinePoolModule = require('../../../lib/machine-pool');

S.test('selfRecord() carries urls/lanTls/peer/displayName from the self facts, with no loopback url', () => {
  const fingerprint = 'a'.repeat(64);
  const memberKey = 'k'.repeat(43);
  const record = selfRecordModule.selfRecord({
    instanceId: () => 'self-0001',
    displayName: () => '  box one  ',
    // selfUrls() already excludes these; the record is the defensive second gate (a forward is
    // transport, not identity), so every loopback form below must be dropped even when injected.
    selfUrls: () => [
      'https://box.example.test:3466', 'http://localhost:3456', 'https://laptop.localhost:3466',
      'http://127.0.0.1:3456', 'http://[::1]:3456', 'https://box.example.test:3466',
    ],
    lanTls: () => ({ fingerprint, urls: ['https://192.0.2.5:3466'] }),
    peerBlock: () => ({ memberKey, relayOrigins: ['https://relay.example.test'], relayVerified: { ok: true, at: 7, code: 'ok' } }),
  });
  assert.equal(record.instanceId, 'self-0001');
  assert.equal(record.displayName, 'box one', 'the display name is trimmed');
  assert.deepEqual(record.urls, ['https://box.example.test:3466'], 'loopback/`.localhost` urls are dropped and the list is de-duped');
  assert.deepEqual(record.lanTls, { fingerprint, urls: ['https://192.0.2.5:3466'] });
  assert.deepEqual(record.peer, { memberKey, relayOrigins: ['https://relay.example.test'], relayVerified: { ok: true, at: 7, code: 'ok' } });
  assert.equal(record.rev, 1, 'a store-less record still reads — never a throw');

  // A record with no pin and no peer OMITS both keys rather than emitting empty ones, so the encoded
  // record is exactly the three fields such a member has always published.
  const bare = selfRecordModule.selfRecord({ instanceId: () => 'self-0002', selfUrls: () => ['https://b.example.test'] });
  assert.deepEqual(Object.keys(bare).sort(), ['displayName', 'instanceId', 'rev', 'urls']);
  assert.match(selfRecordModule.recordDigest(bare), /^[0-9a-f]{64}$/, 'the digest is a sha256 hex');
});

S.test('rev moves only when the digest moves, and the pair survives a restart (persisted)', async () => {
  // The pool state file, in memory: lib/machine-pool.js derives the path from the data dir, so both
  // "processes" below read and write the SAME key (an unpaired box has no file, which is why the first
  // instance is paired with ensurePool()).
  const files = new Map();
  let poolFile = '';
  const io = {
    readFile: async (file) => {
      poolFile = file;
      if (!files.has(file)) { const error = new Error('ENOENT'); error.code = 'ENOENT'; throw error; }
      return files.get(file);
    },
    writeFileAtomic: async (file, data) => { poolFile = file; files.set(file, String(data)); },
    randomBytes: (n) => Buffer.alloc(n, 7),
  };
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const pool1 = machinePoolModule.createMachinePool(io);
  await pool1.load();
  await pool1.ensurePool();
  const deps = (url) => ({ instanceId: () => 'self-0001', displayName: () => 'box', selfUrls: () => [url], revStore: pool1.selfRecordStore() });

  const first = selfRecordModule.selfRecord(deps('https://a.example.test'));
  await flush();
  assert.equal(first.rev, 1, 'the first record under this store is');
  assert.match(JSON.parse(files.get(poolFile)).selfRecord.digest, /^[0-9a-f]{64}$/, 'the pair rides the pool state file');

  // The SAME facts re-read after a "restart" — a fresh pool instance loading the same file — keep the
  // revision: a re-announce of an unchanged record is not news.
  const pool2 = machinePoolModule.createMachinePool(io);
  await pool2.load();
  const again = selfRecordModule.selfRecord({ ...deps('https://a.example.test'), revStore: pool2.selfRecordStore() });
  assert.equal(again.rev, 1, 'an unchanged digest does not bump the revision across a restart');

  // A moved fact IS news: the revision advances, and the new pair is persisted.
  const moved = selfRecordModule.selfRecord({ ...deps('https://b.example.test'), revStore: pool2.selfRecordStore() });
  await flush();
  assert.equal(moved.rev, 2);
  assert.equal(JSON.parse(files.get(poolFile)).selfRecord.rev, 2, 'the advanced revision was persisted');
});

// ------------------------------------------------------------------------------------------------
// the paged
// read over the SAME transport ladder. `readDirectory` walks to the END over the target's REAL route
// handler — page limits, cursor and per-page ETag are the production ones — and a tag the walk itself
// returned is answered by the target with a zero-enumeration `304` carrying no rows.
// ------------------------------------------------------------------------------------------------

S.test('readDirectory walks every page over the real route, then 304s on the tag it returned', async () => {
  const assignment = pmakeRows.assignmentOf(['root-0001']);
  const rosterVersion = { revision: 3, updatedAt: 10 };
  // 60 peers plus THIS machine's own entry (self last, and never through a `machines` row). The target
  // `root-0001` also has a registered row HERE — that row IS the direct lane's dial url, and the page
  // builder excludes it from the peers because the own entry stands in for it.
  const rows = [
    ...pmakeRows.fixedIds(60).map((instanceId) => ({ instanceId, urls: [FIXED_URL], enabled: 1 })),
    { instanceId: 'root-0001', urls: [FIXED_URL], enabled: 1 },
  ];
  S.directory.configure({
    configuration: () => ({ configured: true, revision: 1, assignment, updatedAt: 1 }),
    listRows: () => rows, isPoolMember: () => true, selfInstanceId: () => 'root-0001',
    selfMember: () => ({ instanceId: 'root-0001', urls: [FIXED_URL] }),
  });
  S.directoryApi.configure({
    pool: { rosterVersion: () => rosterVersion, isMember: () => true, isCurrent: () => true },
    // The response the API really writes, byte for byte — the SAME encoder the direct walk reads back.
    sendJsonResponse: (res, status, payload) => { res.writeHead(status, {}); res.end(JSON.stringify(payload)); },
  });
  // The direct lane dials the target's registered row url; here that transport IS the target's own
  // production route, so the client ladder, the page limits, the cursor and the ETag are all real. The
  // fixture stands in for the SOCKET, so it lowercases the header names exactly as Node's HTTP server
  // does — the route reads `req.headers['if-none-match']`, never the client's own spelling.
  const dialled = [];
  const transport = {
    getDirectory: async ({ baseUrl, query, headers }) => {
      dialled.push({ baseUrl, query, headers });
      const reqHeaders = {};
      for (const [name, value] of Object.entries(headers || {})) reqHeaders[name.toLowerCase()] = value;
      const res = pmakeRows.makeRouteRes();
      await S.directoryApi.handleDirectoryGet({ headers: reqHeaders }, res.res, new URL(`http://localhost/api/pool/directory${query}`));
      return { ok: true, status: res.state.status, etag: res.state.headers.ETag, body: res.state.payload };
    },
  };

  const read = await S.directory.readDirectory({ transport });
  assert.equal(read.status, 200);
  assert.ok(dialled.length > 1, `the 61-row directory needs more than one page (got ${dialled.length})`);
  assert.equal(dialled[0].baseUrl, FIXED_URL, "the direct lane dials the target row's own url, never a caller url");
  assert.deepEqual(read.rows.map((row) => row.instanceId), [...pmakeRows.fixedIds(60), 'root-0001'], 'every row across every page, self last');
  assert.equal(Object.prototype.hasOwnProperty.call(read, 'truncated'), false, 'a walk that ended on a short page is the whole directory');
  assert.match(read.etag, /^"pd-/, 'the walk reports the target\'s own page tag');

  // The tag the walk returned identifies ITS first page: a second read with exactly that tag is the
  // target's own 304, carries no rows, and stops at page 1 — nothing further is dialled.
  dialled.length = 0;
  const again = await S.directory.readDirectory({ transport, ifNoneMatch: read.etag });
  assert.equal(again.status, 304);
  assert.deepEqual(again.rows, [], 'a matched tag carries no rows');
  assert.equal(again.etag, read.etag, 'the 304 carries the tag of the page that is still current');
  assert.equal(dialled.length, 1, 'a matched tag short-circuits at page 1 — no further page is walked');
  assert.equal(dialled[0].headers['If-None-Match'], read.etag, 'the client tag travels as the route reads it');
});

// ------------------------------------------------------------------------------------------------
// THE ASSIGNMENT SWITCH, END TO END, WITH NO OWNER ACTION BUT THE PIN.
//
// THE DEFECT THIS PINS. The member's address facts reached the fleet ONCE, at join
// and no member ever read a directory back. When the primary moved to another box, nothing
// re-announced to the new coordinator, the new coordinator kept the DEAD forward rows it had copied for
// its members (`http://<hub>.localhost:<port>` — served on the hub and nowhere else), and every member
// kept its own stale copy. The access hub then listed no box but itself, and only an owner restart
// could move it. The fix closes that: the authority is resolved LIVE from the assignment on every
// tick, a member re-announces whose facts moved (or whose row the primary does not hold), and it reads
// the primary's page back on its own 5-minute cadence.
//
// THE THREE INSTANCES ARE IN THIS PROCESS, AND THE CODE IS THE PRODUCTION CODE. `A` and `B` are
// coordinator boxes, `M` is the member. Each holds its OWN machine-row table and its own pool store,
// and each is configured into the two real directory modules by `applyBox` exactly as
// server/init/13.js configures one box; `live.assignment` is the ONE owner-pinned fleet fact all three
// read. The only fake is the SOCKET: `dial` routes a lane call to the named box's REAL receiver
// (`lib/api/population-directory.js` `receiveMemberAnnouncement` for the announcement,
// `handleDirectoryGet` — the real route, its real ETag and its real page budget — for the read), and
// the box half is the REAL lib/population-roster-sync.js over the REAL ladder in
// lib/population-directory.js. No port is opened and no name is resolved.
// ------------------------------------------------------------------------------------------------

const rosterSyncModule = require('../../../lib/population-roster-sync');
const BOX_A = 'root-0001'; // the coordinator the assignment names first
const BOX_B = 'root-0002'; // the coordinator the owner pins next
const BOX_M = 'member-0001'; // the box that must find its way across the switch
const BOX_C = 'machine-0003'; // a THIRD member — a row M has never seen before the switch
const A_URL = 'http://primary.example.test:3456';
const B_URL = 'http://standby.example.test:3456';
const C_URL = 'http://third.example.test:3456';
const M_URL = 'http://member.example.test:3466';
// The row B copies out of the hub's roster for M: the hub's ssh forward, which no machine but the hub
// serves. It is the defect state, and it is what B must be talked out of.
const M_FORWARD = 'http://member-fixture.localhost:3556';
const POOL_TOKEN = 'ctmpool1_fixture.token';

/** The row THIS box holds for `instanceId`, or null — the assertion surface for a converged roster. */
function heldRow(box, instanceId) {
  return box.table.rows.find((row) => row.instanceId === instanceId) || null;
}

/**
 * The three boxes, the one live assignment they all read, and the one `dial` that stands in for the
 * socket. Every box's row table holds PEERS only (never itself), exactly as the real `machines` table
 * does; a box's own entry reaches a page through its `selfMember` seam.
 */
function syncWorld() {
  const live = { assignment: pmakeRows.assignmentOf([BOX_A], 1) };
  const dials = [];
  const urlIndex = new Map([[A_URL, BOX_A], [B_URL, BOX_B], [M_URL, BOX_M]]);
  let activeBox = null;
  let clock = 100000;

  function applyBox(id) {
    S.directory.configure(boxes[id].directory);
    S.directoryApi.configure(boxes[id].api);
    activeBox = id;
  }

  /** Run one lane call AS `id`: the box's real configuration is installed, the caller's restored after. */
  async function asBox(id, fn) {
    const previous = activeBox;
    applyBox(id);
    try {
      return await fn();
    } finally {
      if (previous) applyBox(previous);
    }
  }

  /** The socket: one lane call, to the box the dialled row url names, over that box's REAL receiver. */
  const transport = {
    async postMember({ baseUrl, body }) {
      const caller = activeBox;
      const target = urlIndex.get(baseUrl) || '';
      dials.push({ lane: 'announce', from: caller, target, baseUrl, body });
      if (!target) return { ok: false, status: 0, body: null, code: 'directory_transport_failed' };
      return asBox(target, async () => {
        // The authenticated peer id is the box that DIALLED — the same identity the HTTP route reads
        // from `req.ctmAuth.peerInstanceId`, never a field of the bounded body.
        const answer = await S.directoryApi.receiveMemberAnnouncement(caller, body, {});
        return answer.ok === true
          ? { ok: true, status: 200, body: { ok: true, code: answer.code, directoryState: answer.directoryState } }
          : { ok: false, status: 400, body: { ok: false, code: answer.code }, code: answer.code };
      });
    },
    async getDirectory({ baseUrl, query, headers }) {
      const caller = activeBox;
      const target = urlIndex.get(baseUrl) || '';
      dials.push({ lane: 'read', from: caller, target, baseUrl, query });
      if (!target) return { ok: false, status: 0, body: null, code: 'directory_transport_failed' };
      return asBox(target, async () => {
        const reqHeaders = { authorization: `Bearer ${POOL_TOKEN}` };
        for (const [name, value] of Object.entries(headers || {})) {
          reqHeaders[String(name).toLowerCase()] = String(value);
        }
        const res = pmakeRows.makeRouteRes();
        await S.directoryApi.handleDirectoryGet({
          headers: reqHeaders,
          // The peer chip the pool bearer mints: a machine read is held to the member route's own
          // standard on the target (current secret + a known enabled pool-member row for the caller).
          ctmAuth: { authenticated: true, scopes: new Set(['peer-control']), peerInstanceId: caller },
        }, res.res, new URL(`http://localhost/api/pool/directory${query}`));
        return { ok: true, status: res.state.status, etag: res.state.headers.ETag, body: res.state.payload };
      });
    },
  };

  function boxFor({ id, url, rows, members }) {
    const table = pmakeRows.makeRows(rows);
    const pool = pmakeRows.makePool({ members: [id, ...members] });
    const notified = [];
    return {
      id,
      url,
      table,
      pool,
      notified,
      directory: {
        configuration: () => ({ configured: true, revision: 1, assignment: live.assignment, updatedAt: 1 }),
        listRows: () => table.rows,
        isPoolMember: (memberId) => pool.isMember(memberId),
        selfInstanceId: () => id,
        selfMember: () => ({ instanceId: id, urls: [url] }),
        fetchImpl: null, // the transport above is the only lane; nothing here dials a global fetch
      },
      api: {
        pool,
        db: table,
        registry: { noteRegistryChanged: () => notified.push(id) },
        peerHeaders: () => ({ Authorization: `Bearer ${POOL_TOKEN}` }),
        selfMember: () => ({ instanceId: id, urls: [url] }),
        readJsonRequestBody: null,
        sendJsonResponse: null, // the route's own encoder writes the real payload into makeRouteRes
        transport,
      },
    };
  }

  // A holds B + M; B holds A + M + C (a member M has never seen); M holds only the two coordinators it
  // was pinned to. B's row for M is the DEAD forward — the copy it made at join and never refreshed.
  const boxes = {
    [BOX_A]: boxFor({ id: BOX_A, url: A_URL, members: [BOX_B, BOX_M], rows: [
      { instanceId: BOX_B, urls: [B_URL], enabled: 1 },
      { instanceId: BOX_M, urls: [M_FORWARD], enabled: 1 },
    ] }),
    [BOX_B]: boxFor({ id: BOX_B, url: B_URL, members: [BOX_A, BOX_M, BOX_C], rows: [
      { instanceId: BOX_A, urls: [A_URL], enabled: 1 },
      { instanceId: BOX_M, urls: [M_FORWARD], enabled: 1 },
      { instanceId: BOX_C, urls: [C_URL], enabled: 1 },
    ] }),
    [BOX_M]: boxFor({ id: BOX_M, url: M_URL, members: [BOX_A, BOX_B], rows: [
      { instanceId: BOX_A, urls: [A_URL], enabled: 1 },
      { instanceId: BOX_B, urls: [B_URL], enabled: 1 },
    ] }),
  };

  const sync = rosterSyncModule.createRosterSync({
    configuration: () => ({ configured: true, revision: 1, assignment: live.assignment, updatedAt: 1 }),
    selfInstanceId: () => BOX_M,
    // The REAL self record over an empty local store: the member publishes its own current
    // address facts at its first revision.
    selfRecord: () => selfRecordModule.selfRecord({
      instanceId: () => BOX_M,
      displayName: () => 'member-fixture',
      selfUrls: () => [M_URL],
      revStore: { get: () => null, set: () => {} },
    }),
    peerHeaders: () => ({ Authorization: `Bearer ${POOL_TOKEN}` }),
    transport,
    db: boxes[BOX_M].table,
    pool: boxes[BOX_M].pool,
    noteRegistryChanged: () => {},
    now: () => clock,
  });

  return {
    boxes,
    live,
    dials,
    sync,
    applyBox,
    advance: (ms) => { clock += ms; },
    /** `announce M->A`, `read M->B` — the lane, the speaker and the box it reached. */
    lanes: () => dials.map((dial) => `${dial.lane} ${dial.from}->${dial.target}`),
  };
}

S.test('the switch A→B makes the member announce to B and read B on the next tick, and B ends with its current row', async () => {
  const world = syncWorld();
  const { boxes, live, dials } = world;

  // The DEFECT STATE this case starts from: B holds M only as the hub's dead forward, with no revision.
  assert.equal(heldRow(boxes[BOX_B], BOX_M).urls[0], M_FORWARD, 'B starts with the dead forward row');
  assert.equal(heldRow(boxes[BOX_B], BOX_M).recordRev, undefined, 'and with no revision of M at all');

  // ---- tick 1: the assignment still names A ----------------------------------------------------
  world.applyBox(BOX_M);
  const first = await world.sync.tick();
  assert.equal(first.role, 'member');
  assert.equal(first.announceReason, 'never_acknowledged', JSON.stringify(first));
  assert.equal(first.announced, true, JSON.stringify(first));
  assert.equal(first.acknowledged, true, JSON.stringify(first));
  assert.equal(first.readStatus, 200, JSON.stringify(first));
  assert.deepEqual(world.lanes(), ['announce member-0001->root-0001', 'read member-0001->root-0001'], 'the LIVE assignment names A');
  assert.equal(dials[0].body.targetInstanceId, BOX_A);
  assert.equal(dials[0].body.member.instanceId, BOX_M, 'a member authors its own row and nothing else');
  assert.equal(dials[0].body.member.rev, 1, 'the record rides its local revision');
  assert.equal(heldRow(boxes[BOX_A], BOX_M).urls[0], M_URL, 'A applied the member current row');
  assert.equal(heldRow(boxes[BOX_A], BOX_M).recordRev, 1);

  // ---- the switch: the owner re-pins the assignment, and NOTHING else moves --------------------
  live.assignment = pmakeRows.assignmentOf([BOX_B, BOX_A], 2);
  world.advance(1000);
  dials.length = 0;

  const second = await world.sync.tick();
  // the very NEXT tick speaks to B — never to the box that dialled us last time, never to A.
  assert.equal(second.announceReason, 'primary_changed', JSON.stringify(second));
  assert.equal(second.announced, true, JSON.stringify(second));
  assert.equal(second.acknowledged, true, JSON.stringify(second));
  assert.equal(second.readStatus, 200, JSON.stringify(second));
  assert.deepEqual(world.lanes(), [
    'announce member-0001->root-0002',
    // …and B, the new PRIMARY, relays the SAME one row to its own pinned standby A — the reason
    // A converges too without either member dialling it.
    'announce root-0002->root-0001',
    'read member-0001->root-0002',
  ]);
  assert.equal(dials[0].body.targetInstanceId, BOX_B);
  assert.equal(dials[0].body.member.instanceId, BOX_M);

  // B ENDS WITH THE MEMBER'S CURRENT PINNED ROW: the dead forward is gone, replaced by M's own record
  // at its own revision — and A, now the standby, holds exactly the same row through B's relay.
  assert.equal(heldRow(boxes[BOX_B], BOX_M).urls[0], M_URL, 'B converged on the member current row');
  assert.equal(heldRow(boxes[BOX_B], BOX_M).recordRev, 1);
  assert.equal(heldRow(boxes[BOX_A], BOX_M).urls[0], M_URL, 'the standby A still holds the same row');
  assert.equal(heldRow(boxes[BOX_A], BOX_M).recordRev, 1);

  // …and the read taught M an id it never held (added, and added to its pool set).
  assert.equal(heldRow(boxes[BOX_M], BOX_C).urls[0], C_URL, 'the learned id was added');
  assert.equal(boxes[BOX_M].pool.isMember(BOX_C), true, 'and it joined the pool member set additively');
  assert.ok(second.applied >= 1, JSON.stringify(second));
  // our OWN row is never written by a read — the machines table still holds PEERS only.
  assert.equal(heldRow(boxes[BOX_M], BOX_M), null, 'the member never writes a row for itself');

  // back to the steady state — one acknowledgement, and no next read inside 5 minutes ---
  world.advance(1000);
  dials.length = 0;
  const third = await world.sync.tick();
  assert.equal(third.announced, false, JSON.stringify(third));
  assert.equal(third.announceReason, 'up_to_date', 'B holds our current revision, so there is nothing to say');
  assert.deepEqual(world.lanes(), [], 'inside the window a tick dials nothing at all');
});
