'use strict';

// Tests for
// `appendDshUsageRow`.
//
// The writer's contract is the seam with the ledger-side parser (lib/usage-ledger/dsh-parse.js), so the
// assertions here pin the FILE, not just the return value: the exact seven fields, one whole line per
// call, the modes, and a refused session id that writes nothing at all. Everything runs in a temp dir
// under os.tmpdir() (no in-tree writes) and against the real tokens registry (no listener, no
// child process, no db).

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { appendDshUsageRow, buildDshUsageRow, dshUsagePath, dshUsageDir } = require('../lib/acp/dsh-usage-log');
const tokens = require('../lib/model-proxy/tokens');

const SESSION_ID = 'dsh-usage-unit-session';
const CONTRACT_FIELDS = ['ts', 'requestId', 'model', 'input_tokens', 'output_tokens',
  'cache_read_input_tokens', 'cache_creation_input_tokens'];

let dataDir = null;

function freshDataDir() {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-usage-'));
  return dataDir;
}

function readLines(filePath) {
  return fs.readFileSync(filePath, 'utf8').split('\n').filter((line) => line.length > 0);
}

function row(overrides = {}) {
  return {
    ts: '2026-10-30T00:00:00.000Z',
    requestId: 'req_ctm_test0001',
    model: 'deepseek-v4p1-flash',
    input_tokens: 1200,
    output_tokens: 34,
    cache_read_input_tokens: 7,
    cache_creation_input_tokens: 3,
    ...overrides,
  };
}

beforeEach(() => { freshDataDir(); });
afterEach(() => {
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
  dataDir = null;
});

describe('dsh usage rows: the file contract', () => {
  test('one call writes exactly one contract line, with exactly the seven contract fields', async () => {
    const result = await appendDshUsageRow({ dataDir, ctmSessionId: SESSION_ID, row: row() });
    assert.deepEqual(result, { ok: true });
    const filePath = dshUsagePath(dataDir, SESSION_ID);
    const lines = readLines(filePath);
    assert.equal(lines.length, 1, 'exactly one line per call');
    const parsed = JSON.parse(lines[0]);
    assert.deepEqual(Object.keys(parsed), CONTRACT_FIELDS, 'field order and set are the contract');
    assert.deepEqual(parsed, {
      ts: '2026-10-30T00:00:00.000Z',
      requestId: 'req_ctm_test0001',
      model: 'deepseek-v4p1-flash',
      input_tokens: 1200,
      output_tokens: 34,
      cache_read_input_tokens: 7,
      cache_creation_input_tokens: 3,
    });
    assert.equal(fs.readFileSync(filePath, 'utf8').endsWith('\n'), true, 'newline-terminated');
  });

  test('a missing or malformed count is written as a non-negative integer, never null/NaN', async () => {
    await appendDshUsageRow({ dataDir, ctmSessionId: SESSION_ID,
      row: { ts: '2026-10-30T00:00:00.000Z', requestId: 'r', model: 'm', input_tokens: undefined, output_tokens: -4, cache_read_input_tokens: 'x', cache_creation_input_tokens: null } });
    const parsed = JSON.parse(readLines(dshUsagePath(dataDir, SESSION_ID))[0]);
    assert.deepEqual(parsed, { ts: '2026-10-30T00:00:00.000Z', requestId: 'r', model: 'm',
      input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
  });

  test('extra fields in the input row never reach the file', async () => {
    await appendDshUsageRow({ dataDir, ctmSessionId: SESSION_ID, row: row({
      authorization: 'Bearer ctmw_secret',
      apiKey: 'pk-secret',
      prompt: 'the user asked for something private',
      response: 'the model answered something private',
      headers: { 'x-api-key': 'pk-secret' },
      nested: { usage: { input_tokens: 999 } },
    }) });
    const raw = fs.readFileSync(dshUsagePath(dataDir, SESSION_ID), 'utf8');
    for (const needle of ['ctmw_secret', 'pk-secret', 'private', 'headers', 'nested', 'authorization']) {
      assert.equal(raw.includes(needle), false, `the file must not contain ${needle}`);
    }
    assert.deepEqual(Object.keys(JSON.parse(raw.trim())), CONTRACT_FIELDS);
  });

  test('a bad ctmSessionId is refused and writes nothing (no path traversal)', async () => {
    const bad = ['../x', '', 'a'.repeat(200), 'has/slash', 'has space', 'dot.dot', 'nul\u0000', 42, null];
    for (const ctmSessionId of bad) {
      const result = await appendDshUsageRow({ dataDir, ctmSessionId, row: row() });
      assert.deepEqual(result, { ok: false, reason: 'invalid_ctm_session_id' }, `refused: ${JSON.stringify(ctmSessionId)}`);
    }
    assert.equal(fs.existsSync(dshUsageDir(dataDir)), false, 'nothing was created');
    assert.equal(fs.existsSync(path.join(dataDir, '..', 'x.jsonl')), false, 'no traversal write');
  });

  test('a missing dataDir or a non-object row is refused', async () => {
    assert.deepEqual(await appendDshUsageRow({ ctmSessionId: SESSION_ID, row: row() }), { ok: false, reason: 'data_dir_required' });
    assert.deepEqual(await appendDshUsageRow({ dataDir, ctmSessionId: SESSION_ID, row: null }), { ok: false, reason: 'invalid_row' });
    assert.deepEqual(await appendDshUsageRow({ dataDir, ctmSessionId: SESSION_ID, row: ['x'] }), { ok: false, reason: 'invalid_row' });
  });

  test('20 concurrent calls write 20 whole lines, never an interleaved partial line', async () => {
    await Promise.all(Array.from({ length: 20 }, (_, index) => appendDshUsageRow({
      dataDir,
      ctmSessionId: SESSION_ID,
      row: row({ requestId: `req_ctm_${index}`, output_tokens: index }),
    })));
    const lines = readLines(dshUsagePath(dataDir, SESSION_ID));
    assert.equal(lines.length, 20);
    const parsed = lines.map((line) => JSON.parse(line));
    assert.deepEqual(parsed.map((entry) => entry.output_tokens).sort((a, b) => a - b),
      Array.from({ length: 20 }, (_, index) => index), 'every call produced its own row');
    for (const entry of parsed) assert.deepEqual(Object.keys(entry), CONTRACT_FIELDS);
  });

  test('the directory is 0700 and the file is 0600', async () => {
    await appendDshUsageRow({ dataDir, ctmSessionId: SESSION_ID, row: row() });
    const dirMode = fs.statSync(dshUsageDir(dataDir)).mode & 0o777;
    const fileMode = fs.statSync(dshUsagePath(dataDir, SESSION_ID)).mode & 0o777;
    assert.equal(dirMode.toString(8), '700');
    assert.equal(fileMode.toString(8), '600');
  });

  test('two sessions write to their own files', async () => {
    await appendDshUsageRow({ dataDir, ctmSessionId: SESSION_ID, row: row({ requestId: 'a' }) });
    await appendDshUsageRow({ dataDir, ctmSessionId: 'other-session', row: row({ requestId: 'b' }) });
    assert.deepEqual(readLines(dshUsagePath(dataDir, SESSION_ID)).map((line) => JSON.parse(line).requestId), ['a']);
    assert.deepEqual(readLines(dshUsagePath(dataDir, 'other-session')).map((line) => JSON.parse(line).requestId), ['b']);
  });

  test('buildDshUsageRow defaults a missing ts to an ISO-8601 UTC stamp', () => {
    const built = buildDshUsageRow({ input_tokens: 1 });
    assert.match(built.ts, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.deepEqual(Object.keys(built), CONTRACT_FIELDS);
  });
});

describe('dsh usage rows: tokens.registerLeadToken carries the usageLog mark', () => {
  const TOKEN = `ctml_${'b'.repeat(32)}`;
  const registration = (overrides = {}) => ({
    token: TOKEN,
    ctmSessionId: 'dsh-usage-token-session',
    aliases: ['dsh-route'],
    bindings: [{ alias: 'dsh-route', wireModelId: 'deepseek-v4p1-flash', harness: 'claude-code', metadataRevision: 'c'.repeat(64) }],
    processGeneration: 1,
    purpose: 'routed-primary',
    delegateScope: true,
    harness: 'claude-code',
    ...overrides,
  });

  beforeEach(() => tokens.resetTokens());
  afterEach(() => tokens.resetTokens());

  test("accepts usageLog:'dsh' and projects it through leadTokenBinding", () => {
    tokens.registerLeadToken(registration({ usageLog: 'dsh' }));
    assert.equal(tokens.leadTokenBinding(TOKEN).usageLog, 'dsh');
  });

  test('refuses any other usageLog value with a TypeError, and writes nothing', () => {
    for (const usageLog of ['other', 'DSH', '', ['dsh'], { usageLog: 'dsh' }, 7, true]) {
      assert.throws(() => tokens.registerLeadToken(registration({ usageLog })), {
        name: 'TypeError', message: 'registerLeadToken: unknown usageLog',
      }, `refused: ${JSON.stringify(usageLog)}`);
    }
    assert.equal(tokens.tokenCount(), 0, 'a refused registration leaves the registry empty');
    assert.equal(tokens.leadTokenBinding(TOKEN), null);
  });

  test('a registration without usageLog is byte-for-byte the previous binding', () => {
    const { entry } = tokens.validateLeadTokenRegistration(registration());
    assert.equal(Object.hasOwn(entry, 'usageLog'), false, 'no new field appears on an untouched registration');
    assert.deepEqual(Object.keys(entry).sort(), ['aliases', 'bindings', 'ctmSessionId', 'delegateScope',
      'expiresAt', 'harness', 'kind', 'processGeneration', 'purpose', 'revoked']);
    tokens.registerLeadToken(registration());
    const binding = tokens.leadTokenBinding(TOKEN);
    assert.equal(Object.hasOwn(binding, 'usageLog'), false, 'and none on the projected binding either');
  });

  test('the mark is immutable identity: rebinding a live token with a different mark is refused', () => {
    tokens.registerLeadToken(registration());
    assert.throws(() => tokens.registerLeadToken(registration({ usageLog: 'dsh' })),
      { name: 'TypeError', message: /cannot rebind/ });
    assert.equal(Object.hasOwn(tokens.leadTokenBinding(TOKEN), 'usageLog'), false, 'the live entry is untouched');
  });

  test('an identical replay of a marked registration stays idempotent', () => {
    tokens.registerLeadToken(registration({ usageLog: 'dsh' }));
    tokens.registerLeadToken(registration({ usageLog: 'dsh' }));
    assert.equal(tokens.leadTokenBinding(TOKEN).usageLog, 'dsh');
    assert.equal(tokens.tokenCount(), 1);
  });
});
