'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { before, describe, it } = require('node:test');
const brain = require('../../../brain.js');

exports.register = (S) => {
  S.describe('agent-memory-audit CLI', () => {
    const http = require('node:http');
    const { EventEmitter } = require('node:events');
    const { run, parseArgs, parseOwnerUrl, httpPostJson, EXIT, REQUEST_TIMEOUT_MS, MAX_RESPONSE_BYTES } = require('../../../bin/agent-memory-audit');
    const { commitAgentMemoryAudit } = require('../../../loops/brain-custom-writes');
    const TOKEN = 'audit-cli-fixture-token';

    let dbPath;
    let seq = 0;
    function unique(name) {
      seq += 1;
      return path.join(S.testDir, `audit-${name}-${seq}.json`);
    }
    function mark() {
      return brain.getDb().prepare('SELECT COALESCE(MAX(rowid), 0) AS m FROM knowledge').get().m;
    }
    let memSeq = 0;
    // Resolvable, non-native, non-owner evidence. Provenance is required before the retired-heuristic
    // rule applies, so every CLI fixture row (all heuristic) carries one.
    function evidence() {
      memSeq += 1;
      const result = brain.insertMemory({
        // A GENERIC non-owner positive fixture: an ordinary stored assistant message. A refused legacy
        // coding type would be UNKNOWN authorship (report-only), so a row citing one has no candidate —
        // the CLI lifecycle cases below need the positive retired-heuristic shape, not legacy coding.
        source: 'test', memory_type: 'assistant_message',
        direction: 'inbound', content: `audit-cli-evidence-${memSeq}`,
        timestamp: '2026-05-02T00:00:00.000Z',
      });
      assert.ok(result && result.id, 'CLI fixture memory must insert');
      return result.id;
    }
    function row(over = {}) {
      seq += 1;
      return brain.insertKnowledge({
        category: 'work', subject: `audit-cli-${seq}`, predicate: 'p', object: 'o',
        extraction_method: 'heuristic', source_memory_ids: JSON.stringify([evidence()]), ...over,
      }).id;
    }
    function readStatus(id) {
      return brain.getDb().prepare('SELECT status FROM knowledge WHERE id = ?').get(id).status;
    }
    function collect() {
      const chunks = [];
      return { stdout: { write: (chunk) => { chunks.push(String(chunk)); return true; } }, text: () => chunks.join('') };
    }
    // A real in-process owner door: same routes/auth contract, real commitAgentMemoryAudit.
    function startOwnerDoor() {
      const requests = [];
      const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          requests.push({ url: req.url, method: req.method, authorization: req.headers.authorization, raw });
          if (req.headers.authorization !== `Bearer ${TOKEN}`) {
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
            return;
          }
          let payload = null;
          try {
            payload = JSON.parse(raw);
          } catch {
            payload = null; // expected: a malformed body is answered 403, never executed
          }
          if (!payload || payload.method !== 'commitAgentMemoryAudit') {
            res.writeHead(403, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'method not whitelisted' }));
            return;
          }
          const args = Array.isArray(payload.args) ? payload.args : [];
          const result = commitAgentMemoryAudit(args[0] || {});
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, via: 'owner-worker', result }));
        });
      });
      return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve({ server, requests, port: server.address().port }));
      });
    }
    function closeDoor(server) {
      return new Promise((resolve) => server.close(resolve));
    }

    before(() => {
      dbPath = path.join(S.testDir, 'brain.db');
      assert.ok(fs.existsSync(dbPath), 'the suite database must exist');
    });

    it('parses arguments strictly and rejects unknown, repeated and conflicting flags', () => {
      assert.equal(parseArgs(['--db', '/tmp/x.db']).limit, null);
      assert.equal(parseArgs(['--db=/tmp/x.db', '--limit=7']).limit, 7);
      assert.equal(parseArgs(['--db', '/tmp/x.db', '--after-rowid', '12']).afterRowid, 12);
      const usage = (argv) => assert.throws(() => parseArgs(argv), (error) => error.exitCode === EXIT.usage, argv.join(' '));
      usage([]);
      usage(['--db', '/tmp/x.db', '--bogus', '1']);
      usage(['--db', '/tmp/x.db', '--db', '/tmp/y.db']);
      usage(['--db']);
      usage(['--db', '/tmp/x.db', '--limit', '0']);
      usage(['--db', '/tmp/x.db', '--limit', '201']);
      usage(['--db', '/tmp/x.db', '--limit', 'x']);
      // Strict decimal: no hex/exponent-text/float/whitespace coercion for either integer flag (argv
      // values are strings, so `'1e2'` is refused text — a numeric literal 1e2 is just the number 100
      // and never reaches this parser as exponent notation).
      usage(['--db', '/tmp/x.db', '--limit', '1.5']);
      usage(['--db', '/tmp/x.db', '--limit', '1e2']);
      usage(['--db', '/tmp/x.db', '--limit', '0x10']);
      usage(['--db', '/tmp/x.db', '--limit', ' 7']);
      usage(['--db', '/tmp/x.db', '--after-rowid', '-1']);
      usage(['--db', '/tmp/x.db', '--after-rowid', '1.5']);
      usage(['--db', '/tmp/x.db', '--after-rowid', '1e2']);
      usage(['--db', '/tmp/x.db', '--apply', 'm.json', '--restore', 'r.json', '--owner-url', 'http://127.0.0.1:1']);
      usage(['--db', '/tmp/x.db', '--owner-url', 'http://127.0.0.1:1']);
      usage(['--db', '/tmp/x.db', '--apply', 'm.json']);
      usage(['--db', '/tmp/x.db', '--apply', 'm.json', '--owner-url', 'http://127.0.0.1:1', '--limit', '5']);
      usage(['--db', '/tmp/x.db', '--restore', 'r.json', '--owner-url', 'http://127.0.0.1:1', '--after-rowid', '2']);
      // A mutation with no durable --out is a usage error (the receipt is the only way back).
      usage(['--db', '/tmp/x.db', '--apply', 'm.json', '--owner-url', 'http://127.0.0.1:1']);
      usage(['--db', '/tmp/x.db', '--restore', 'r.json', '--owner-url', 'http://127.0.0.1:1']);
      // …and --out is still audit-legal on its own.
      assert.equal(parseArgs(['--db', '/tmp/x.db', '--out', '/tmp/report.json']).out, '/tmp/report.json');
    });

    // `--policy` selects the EXPLICIT integrity audit and is AUDIT-MODE ONLY. The
    // default stays `legacy`, an unknown policy is refused, and a mutation is never replayed under a
    // policy the caller picked afterwards.
    it('parses --policy strictly, defaults to legacy, and refuses it with a mutation', () => {
      assert.equal(parseArgs(['--db', '/tmp/x.db']).policy, 'legacy');
      assert.equal(parseArgs(['--db', '/tmp/x.db', '--policy', 'legacy']).policy, 'legacy');
      assert.equal(parseArgs(['--db', '/tmp/x.db', '--policy=integrity']).policy, 'integrity');
      const usage = (argv) => assert.throws(() => parseArgs(argv), (error) => error.exitCode === EXIT.usage, argv.join(' '));
      usage(['--db', '/tmp/x.db', '--policy', 'Legacy']);
      usage(['--db', '/tmp/x.db', '--policy', 'integrity2']);
      usage(['--db', '/tmp/x.db', '--policy', '']);
      usage(['--db', '/tmp/x.db', '--policy', 'legacy', '--policy', 'integrity']);
      // A mutation takes its policy from the manifest/receipt it is handed, never from argv.
      usage(['--db', '/tmp/x.db', '--apply', 'm.json', '--owner-url', 'http://127.0.0.1:1', '--out', 'r.json', '--policy', 'integrity']);
      usage(['--db', '/tmp/x.db', '--restore', 'r.json', '--owner-url', 'http://127.0.0.1:1', '--out', 'r2.json', '--policy', 'legacy']);
    });

    it('writes a policy-2 manifest on request without touching the database', async () => {
      const after = mark();
      row({ extraction_method: 'heuristic' }); // unknown legacy origin: report-only under policy 2
      const reportPath = unique('report-integrity');
      let networkCalls = 0;
      const result = await run(['--db', dbPath, '--after-rowid', String(after), '--policy', 'integrity', '--out', reportPath], {
        stdout: collect().stdout,
        request: () => { networkCalls += 1; throw new Error('audit mode must not open a request'); },
      });
      assert.equal(result.code, EXIT.ok);
      assert.equal(networkCalls, 0);
      const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
      assert.equal(report.version, 1);
      assert.equal(report.policy_version, 2);
      assert.equal(report.candidates.length, 0);
      assert.equal(report.page.classification_counts.unsupported, 1);
      // The default policy is unchanged: policy 1, with the legacy heuristic candidate.
      const legacyPath = unique('report-legacy');
      assert.equal((await run(['--db', dbPath, '--after-rowid', String(after), '--out', legacyPath], {})).code, EXIT.ok);
      assert.equal(JSON.parse(fs.readFileSync(legacyPath, 'utf8')).policy_version, 1);
    });

    it('accepts only an explicit loopback http origin', () => {
      assert.deepEqual(parseOwnerUrl('http://127.0.0.1:3457'), { hostname: '127.0.0.1', port: '3457' });
      assert.deepEqual(parseOwnerUrl('http://localhost:8080'), { hostname: 'localhost', port: '8080' });
      assert.deepEqual(parseOwnerUrl('http://[::1]:8080/'), { hostname: '::1', port: '8080' });
      const usage = (raw) => assert.throws(() => parseOwnerUrl(raw), (error) => error.exitCode === EXIT.usage, raw);
      usage('https://127.0.0.1:3457');
      usage('http://example.com:80');
      usage('http://127.0.0.1');
      usage('http://user:pw@127.0.0.1:3457');
      usage('http://127.0.0.1:3457/api/memda');
      usage('http://127.0.0.1:3457/?x=1');
      usage('http://127.0.0.1:3457/#frag');
      usage('not-a-url');
    });

    it('audits read-only — no network, no mutation, an exclusive 0600 report', async () => {
      const after = mark();
      const id = row({ extraction_method: 'heuristic' });
      const reportPath = unique('report');
      let networkCalls = 0;
      const sink = collect();
      const result = await run(['--db', dbPath, '--after-rowid', String(after), '--out', reportPath], {
        stdout: sink.stdout,
        request: () => { networkCalls += 1; throw new Error('audit mode must not open a request'); },
      });
      assert.equal(result.code, EXIT.ok);
      assert.equal(networkCalls, 0);
      assert.equal(sink.text(), '');
      const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
      assert.equal(report.version, 1);
      assert.deepEqual(report.candidates.map((c) => c.id), [id]);
      assert.equal(fs.statSync(reportPath).mode & 0o777, 0o600);
      assert.equal(readStatus(id), 'active', 'audit mode never mutates');

      // The report path is created exclusively: an existing file is never overwritten.
      const again = await run(['--db', dbPath, '--out', reportPath], { stdout: collect().stdout });
      assert.equal(again.code, EXIT.io);
      assert.equal(JSON.parse(fs.readFileSync(reportPath, 'utf8')).candidates.length, 1);

      // Without --out the manifest goes to stdout, still with no network.
      const toStdout = collect();
      const streamed = await run(['--db', dbPath, '--after-rowid', String(after)], { stdout: toStdout.stdout });
      assert.equal(streamed.code, EXIT.ok);
      assert.equal(JSON.parse(toStdout.text()).candidates.length, 1);
    });

    it('requires the bearer token before it will touch the owner', async () => {
      const after = mark();
      const id = row({ extraction_method: 'heuristic' });
      const manifestPath = unique('manifest-no-token');
      assert.equal((await run(['--db', dbPath, '--after-rowid', String(after), '--out', manifestPath], {})).code, EXIT.ok);
      const receiptPath = unique('receipt-no-token');
      let networkCalls = 0;
      const result = await run(['--db', dbPath, '--apply', manifestPath, '--owner-url', 'http://127.0.0.1:1', '--out', receiptPath], {
        token: '',
        request: () => { networkCalls += 1; throw new Error('no token: no request'); },
      });
      assert.equal(result.code, EXIT.usage);
      assert.match(result.error, /MEMDA_API_TOKEN/);
      assert.equal(networkCalls, 0);
      assert.equal(readStatus(id), 'active');
      assert.equal(fs.existsSync(receiptPath), false);
    });

    it('requires a durable --out before a mutation, with zero network calls', async () => {
      const after = mark();
      const id = row({ extraction_method: 'heuristic' });
      const manifestPath = unique('manifest-no-out');
      assert.equal((await run(['--db', dbPath, '--after-rowid', String(after), '--out', manifestPath], {})).code, EXIT.ok);
      let networkCalls = 0;
      for (const action of ['--apply', '--restore']) {
        const result = await run(['--db', dbPath, action, manifestPath, '--owner-url', 'http://127.0.0.1:1'], {
          token: TOKEN,
          request: () => { networkCalls += 1; throw new Error('missing --out: no request'); },
        });
        assert.equal(result.code, EXIT.usage, action);
        assert.match(result.error, /--out/);
      }
      assert.equal(networkCalls, 0);
      assert.equal(readStatus(id), 'active');
    });

    it('refuses a batch built against a different database before any request', async () => {
      const after = mark();
      row({ extraction_method: 'heuristic' });
      const manifestPath = unique('manifest-db-mismatch');
      assert.equal((await run(['--db', dbPath, '--after-rowid', String(after), '--out', manifestPath], {})).code, EXIT.ok);
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      manifest.database_id = 'f'.repeat(64);
      fs.writeFileSync(manifestPath, JSON.stringify(manifest));

      const door = await startOwnerDoor();
      const receiptPath = unique('receipt-db-mismatch');
      try {
        const result = await run(['--db', dbPath, '--apply', manifestPath, '--owner-url', `http://127.0.0.1:${door.port}`, '--out', receiptPath], { token: TOKEN });
        assert.equal(result.code, EXIT.invalid);
        assert.match(result.error, /different database/);
        assert.equal(door.requests.length, 0, 'the database is checked before the request');
        assert.equal(fs.existsSync(receiptPath), false);
      } finally {
        await closeDoor(door.server);
      }
    });

    it('applies and restores through the owner door, end to end', async () => {
      const after = mark();
      const id = row({ extraction_method: 'heuristic', metadata_json: '{"k":3}', object: 'audit-round-trip' });
      const manifestPath = unique('manifest-round');
      const receiptPath = unique('receipt-round');
      assert.equal((await run(['--db', dbPath, '--after-rowid', String(after), '--out', manifestPath], {})).code, EXIT.ok);

      const door = await startOwnerDoor();
      try {
        const applied = await run(['--db', dbPath, '--apply', manifestPath, '--owner-url', `http://127.0.0.1:${door.port}`, '--out', receiptPath], { token: TOKEN });
        assert.equal(applied.code, EXIT.ok);
        assert.equal(applied.out.action, 'quarantine');
        assert.equal(applied.out.quarantined, 1);
        assert.equal(readStatus(id), 'disputed');
        assert.equal(fs.statSync(receiptPath).mode & 0o777, 0o600);
        assert.equal(door.requests[0].url, '/api/memda/internal/brain-op');
        assert.equal(door.requests[0].method, 'POST');
        assert.equal(door.requests[0].authorization, `Bearer ${TOKEN}`);
        assert.equal(JSON.parse(door.requests[0].raw).method, 'commitAgentMemoryAudit');
        assert.equal(fs.readFileSync(receiptPath, 'utf8').includes(TOKEN), false, 'the bearer never lands in a receipt');

        const restored = await run(['--db', dbPath, '--restore', receiptPath, '--owner-url', `http://127.0.0.1:${door.port}`, '--out', unique('receipt-restored')], { token: TOKEN });
        assert.equal(restored.code, EXIT.ok);
        assert.equal(restored.out.action, 'restore');
        assert.equal(restored.out.restored, 1);
        assert.equal(readStatus(id), 'active');
        assert.equal(brain.getDb().prepare('SELECT metadata_json AS m FROM knowledge WHERE id = ?').get(id).m, '{"k":3}');
      } finally {
        await closeDoor(door.server);
      }
    });

    it('surfaces an owner refusal as a refusal, without leaving a receipt behind', async () => {
      const after = mark();
      row({ extraction_method: 'heuristic' });
      const manifestPath = unique('manifest-tampered');
      const receiptPath = unique('receipt-tampered');
      assert.equal((await run(['--db', dbPath, '--after-rowid', String(after), '--out', manifestPath], {})).code, EXIT.ok);
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      manifest.candidates[0].expected_hash = 'a'.repeat(64); // the manifest no longer matches itself
      fs.writeFileSync(manifestPath, JSON.stringify(manifest));

      const door = await startOwnerDoor();
      try {
        const result = await run(['--db', dbPath, '--apply', manifestPath, '--owner-url', `http://127.0.0.1:${door.port}`, '--out', receiptPath], { token: TOKEN });
        assert.equal(result.code, EXIT.refused);
        assert.match(result.error, /manifest_digest_mismatch/);
        assert.equal(door.requests.length, 1);
        assert.equal(fs.existsSync(receiptPath), false, 'the reserved receipt is removed on failure');
      } finally {
        await closeDoor(door.server);
      }
    });

    it('reports a rejected bearer as invalid input', async () => {
      const after = mark();
      row({ extraction_method: 'heuristic' });
      const manifestPath = unique('manifest-bad-token');
      const receiptPath = unique('receipt-bad-token');
      assert.equal((await run(['--db', dbPath, '--after-rowid', String(after), '--out', manifestPath], {})).code, EXIT.ok);

      const door = await startOwnerDoor();
      try {
        const result = await run(['--db', dbPath, '--apply', manifestPath, '--owner-url', `http://127.0.0.1:${door.port}`, '--out', receiptPath], { token: 'wrong-token' });
        assert.equal(result.code, EXIT.invalid);
        assert.match(result.error, /HTTP 401/);
        assert.equal(fs.existsSync(receiptPath), false);
      } finally {
        await closeDoor(door.server);
      }
    });

    it('reports an unreachable owner plainly and never leaves a placeholder receipt', async () => {
      const after = mark();
      const id = row({ extraction_method: 'heuristic' });
      const manifestPath = unique('manifest-unreachable');
      const receiptPath = unique('receipt-unreachable');
      assert.equal((await run(['--db', dbPath, '--after-rowid', String(after), '--out', manifestPath], {})).code, EXIT.ok);

      const failingRequest = () => {
        const req = new EventEmitter();
        req.end = () => {
          setImmediate(() => {
            req.emit('error', new Error('connect ECONNREFUSED 127.0.0.1:9'));
            req.emit('close');
          });
        };
        req.destroy = () => {};
        return req;
      };
      const result = await run(['--db', dbPath, '--apply', manifestPath, '--owner-url', 'http://127.0.0.1:9', '--out', receiptPath], {
        token: TOKEN, request: failingRequest, timeoutMs: 50,
      });
      assert.equal(result.code, EXIT.owner);
      assert.match(result.error, /idempotent/);
      assert.equal(fs.existsSync(receiptPath), false);
      assert.equal(readStatus(id), 'active');
    });

    // The receipt path is created EXCLUSIVELY and an existing file is never
    // reclaimed, truncated or deleted — a zero-byte file is exactly what a killed run leaves behind,
    // and it may be the only record that can reverse a quarantine already committed. The operator
    // recovers with a NEW --out path.
    it('refuses an existing receipt path before any request, preserving the file', async () => {
      const after = mark();
      const id = row({ extraction_method: 'heuristic' });
      const manifestPath = unique('manifest-receipt-exists');
      const receiptPath = unique('receipt-exists');
      assert.equal((await run(['--db', dbPath, '--after-rowid', String(after), '--out', manifestPath], {})).code, EXIT.ok);

      fs.writeFileSync(receiptPath, ''); // the zero-byte placeholder an interrupted run leaves
      let networkCalls = 0;
      const result = await run(['--db', dbPath, '--apply', manifestPath, '--owner-url', 'http://127.0.0.1:1', '--out', receiptPath], {
        token: TOKEN,
        request: () => { networkCalls += 1; throw new Error('an existing receipt must be refused before the request'); },
      });
      assert.equal(result.code, EXIT.io);
      assert.match(result.error, /receipt already exists/);
      assert.match(result.error, /NEW --out path/);
      assert.equal(networkCalls, 0, 'no HTTP request is opened');
      assert.equal(fs.existsSync(receiptPath), true, 'the existing file is preserved, never deleted');
      assert.equal(fs.readFileSync(receiptPath, 'utf8'), '', 'and never overwritten');
      assert.equal(fs.statSync(receiptPath).size, 0);
      assert.equal(readStatus(id), 'active', 'nothing was quarantined');

      // The refusal names no path and no token: the recovery is a NEW --out path, which works.
      assert.equal(result.error.includes(receiptPath), false);
      assert.equal(result.error.includes(TOKEN), false);
      const door = await startOwnerDoor();
      const newReceiptPath = unique('receipt-new-path');
      try {
        const retry = await run(['--db', dbPath, '--apply', manifestPath, '--owner-url', `http://127.0.0.1:${door.port}`, '--out', newReceiptPath], { token: TOKEN });
        assert.equal(retry.code, EXIT.ok);
        assert.equal(retry.out.quarantined, 1);
        assert.equal(readStatus(id), 'disputed');

        // --restore takes the same reservation: an existing output refuses identically, and the
        // quarantined row is left exactly as it was (nothing is written and nothing is reclaimed).
        const restoreOut = unique('receipt-restore-exists');
        fs.writeFileSync(restoreOut, '');
        const restoreRefused = await run(['--db', dbPath, '--restore', newReceiptPath, '--owner-url', `http://127.0.0.1:${door.port}`, '--out', restoreOut], {
          token: TOKEN,
          request: () => { networkCalls += 1; throw new Error('an existing receipt must be refused before the request'); },
        });
        assert.equal(restoreRefused.code, EXIT.io);
        assert.match(restoreRefused.error, /receipt already exists/);
        assert.equal(networkCalls, 0, 'still no HTTP request');
        assert.equal(fs.readFileSync(restoreOut, 'utf8'), '');
        assert.equal(readStatus(id), 'disputed', 'the restore never ran');
      } finally {
        await closeDoor(door.server);
      }
    });

    // One bounded POST with EXACTLY ONE terminal settlement. A fake clock and scripted
    // EventEmitters drive every path with no sleeps and no real socket.
    describe('httpPostJson request bounds', () => {
      const target = { hostname: '127.0.0.1', port: 9 };

      function scriptedRequest() {
        const req = new EventEmitter();
        const calls = { destroy: 0, end: 0, options: null };
        req.destroy = () => { calls.destroy += 1; };
        req.end = () => { calls.end += 1; };
        let respond = null;
        const request = (options, onResponse) => { calls.options = options; respond = onResponse; return req; };
        return { req, calls, request, respondWith: (res) => respond(res) };
      }
      function fakeResponse() {
        const res = new EventEmitter();
        res.statusCode = 200;
        let destroyed = 0;
        res.destroy = () => { destroyed += 1; };
        res.destroyedCount = () => destroyed;
        return res;
      }
      function fakeClock() {
        let captured = null;
        return {
          setTimeout: (cb, ms) => { captured = { cb, ms }; return 1; },
          clearTimeout: () => { captured = null; },
          pending: () => captured !== null,
          ms: () => (captured ? captured.ms : null),
          fire: () => { const held = captured; captured = null; if (held) held.cb(); },
        };
      }
      const call = (script, clock, extra = {}) => httpPostJson({
        target, token: 'fixture-token', payload: { method: 'x' },
        request: script.request, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, ...extra,
      });

      it('settles exactly once on the total deadline, disposes the request and consumes a late error', async () => {
        const script = scriptedRequest();
        const clock = fakeClock();
        const promise = call(script, clock, { timeoutMs: 25 });
        assert.equal(script.calls.end, 1, 'the body is written');
        assert.equal(clock.ms(), 25, 'the deadline is armed for the whole request');
        clock.fire();
        // Late transport events after the deadline are no-ops, never a throw or a second result.
        script.req.emit('error', new Error('ECONNRESET after the deadline'));
        script.req.emit('close');
        assert.deepEqual(await promise, { ok: false, code: 'request_timeout' });
        assert.equal(script.calls.destroy, 1, 'the deadline tears the request down exactly once');
        assert.equal(clock.pending(), false, 'settlement cleared the timer');
      });

      it('disposes the response immediately at the byte cap and ignores everything after', async () => {
        const script = scriptedRequest();
        const clock = fakeClock();
        const promise = call(script, clock, { maxBytes: 8, timeoutMs: 1000 });
        const res = fakeResponse();
        script.respondWith(res);
        res.emit('data', Buffer.from('0123456789')); // 10 bytes > cap 8
        assert.equal(res.destroyedCount(), 1, 'the response is destroyed the moment the cap is crossed');
        assert.equal(script.calls.destroy, 1, 'the request is torn down too');
        res.emit('data', Buffer.from('ignored'));
        res.emit('end');
        assert.deepEqual(await promise, { ok: false, code: 'response_too_large' });
        assert.equal(clock.pending(), false);
      });

      it('fails a response whose connection aborts or closes before end', async () => {
        const abortedScript = scriptedRequest();
        const abortedClock = fakeClock();
        const abortedPromise = call(abortedScript, abortedClock);
        const abortedRes = fakeResponse();
        abortedScript.respondWith(abortedRes);
        abortedRes.emit('data', Buffer.from('{"ok":'));
        abortedRes.emit('aborted');
        assert.deepEqual(await abortedPromise, { ok: false, code: 'response_aborted' });

        const closedScript = scriptedRequest();
        const closedClock = fakeClock();
        const closedPromise = call(closedScript, closedClock);
        const closedRes = fakeResponse();
        closedScript.respondWith(closedRes);
        closedRes.emit('close'); // the response connection closed before 'end'
        assert.deepEqual(await closedPromise, { ok: false, code: 'response_closed_early' });

        // A request whose connection closes before ANY response is a request-side failure.
        const noResponseScript = scriptedRequest();
        const noResponseClock = fakeClock();
        const noResponsePromise = call(noResponseScript, noResponseClock);
        noResponseScript.req.emit('close');
        assert.deepEqual(await noResponsePromise, { ok: false, code: 'request_closed_early' });
      });

      it('resolves a complete response once and treats a later close as a no-op', async () => {
        const script = scriptedRequest();
        const clock = fakeClock();
        const promise = call(script, clock, { timeoutMs: 1000 });
        const res = fakeResponse();
        script.respondWith(res);
        res.emit('data', Buffer.from('{"ok":true}'));
        res.emit('end');
        res.emit('close');
        script.req.emit('close');
        const result = await promise;
        assert.deepEqual(result, { ok: true, status: 200, body: { ok: true } }, 'the ordinary complete response is preserved');
        assert.deepEqual(Object.keys(result).sort(), ['body', 'ok', 'status'], 'no transport text leaks into a result');
        assert.equal(clock.pending(), false);
        // Disposal is uniform (one path, once): the one-shot request handle is released exactly once
        // after the result is committed, and the later close events change nothing.
        assert.equal(script.calls.destroy, 1, 'the request handle is released exactly once');
      });

      it('fails a request that throws synchronously and reports only a fixed code', async () => {
        const clock = fakeClock();
        const thrown = await httpPostJson({
          target, token: 'fixture-token', payload: {},
          request: () => { throw new Error('bad options'); },
          setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
        });
        assert.deepEqual(thrown, { ok: false, code: 'request_error' });
      });

      // The gap this closes: a response arriving AFTER the deadline used to be destroyed with no
      // 'error' listener attached, so a later socket error threw uncaught.
      it('consumes an error from a response that arrives after the deadline and keeps the timeout result', async () => {
        const script = scriptedRequest();
        const clock = fakeClock();
        const promise = call(script, clock, { timeoutMs: 25 });
        clock.fire(); // the deadline settles request_timeout while no response exists yet
        const late = fakeResponse();
        script.respondWith(late); // headers only arrive after settlement
        assert.equal(late.destroyedCount(), 1, 'the late response is released');
        // None of these may throw (the listeners are attached before disposal) or re-settle.
        late.emit('error', new Error('late ECONNRESET'));
        late.emit('aborted');
        late.emit('close');
        late.emit('data', Buffer.from('ignored'));
        late.emit('end');
        assert.deepEqual(await promise, { ok: false, code: 'request_timeout' });
      });

      // The chosen failure must be committed BEFORE disposal: a destroy() that synchronously emits
      // 'close'/'error' (as a real socket can) must not be able to win with another reason.
      it('keeps the deadline result when disposal synchronously emits close/error on both handles', async () => {
        const script = scriptedRequest();
        const clock = fakeClock();
        const res = fakeResponse();
        script.req.destroy = () => {
          script.calls.destroy += 1;
          script.req.emit('close');
          script.req.emit('error', new Error('sync close'));
        };
        res.destroy = () => {
          res.emit('close');
          res.emit('error', new Error('sync close'));
        };
        const promise = call(script, clock, { timeoutMs: 25 });
        script.respondWith(res); // headers arrived, body still streaming when the deadline fires
        clock.fire();
        assert.deepEqual(await promise, { ok: false, code: 'request_timeout' });
        assert.equal(script.calls.destroy, 1, 'the shared disposal runs once');
      });

      it('keeps the byte-cap result when disposal synchronously emits close/error on the response', async () => {
        const script = scriptedRequest();
        const clock = fakeClock();
        const res = fakeResponse();
        res.destroy = () => {
          res.emit('close');
          res.emit('error', new Error('sync close'));
        };
        const promise = call(script, clock, { maxBytes: 4, timeoutMs: 1000 });
        script.respondWith(res);
        res.emit('data', Buffer.from('0123456789')); // 10 bytes > cap 4
        assert.deepEqual(await promise, { ok: false, code: 'response_too_large' });
        assert.equal(script.calls.destroy, 1, 'the shared disposal runs once');
      });

      // The shared disposal must release the ACTIVE response too — not just the request.
      it('closes the active response as well as the request on a terminal failure', async () => {
        const script = scriptedRequest();
        const clock = fakeClock();
        const res = fakeResponse();
        const promise = call(script, clock, { timeoutMs: 25 });
        script.respondWith(res);
        clock.fire();
        assert.deepEqual(await promise, { ok: false, code: 'request_timeout' });
        assert.equal(res.destroyedCount(), 1, 'the in-flight response is disposed, not leaked');
        assert.equal(script.calls.destroy, 1);
      });

      it('defaults to the documented deadline and cap', () => {
        assert.equal(REQUEST_TIMEOUT_MS, 10_000);
        assert.equal(MAX_RESPONSE_BYTES, 1024 * 1024);
      });
    });
  });
};
