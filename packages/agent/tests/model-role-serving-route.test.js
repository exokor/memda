'use strict';

// The role-serving read.
//   The grouped query returns exactly the documented groups (background: default/claude-cli/
//          claude-haiku-4-5-20251001 x3, then explicit/modal/deepseek-ai/DeepSeek-V4.1-Flash x2),
//          with the out-of-window row and the role-less row excluded.
//   Days=0, days=31, days=abc -> 400 days_out_of_range.
//
// Runs against the real cloned brain fixture (tests/helpers/temp-brain-db.js `cloneDb`) with rows
// written straight into `model_usage_ledger`; the route handler is driven directly with
// `{ getDb: () => d }` as its brainApi (the same read path the sibling /api/models/roles usage read
// uses), which is also how the frozen dispatcher calls it.

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { cloneDb } = require('./helpers/temp-brain-db');
const { handleModelRoleServingGet, parseRoleServingDays } = require('../http/model-role-serving-route');

let dir;
let d;
let brainApi;
let seq = 0;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-role-serving-'));
  d = cloneDb(dir);
  brainApi = { getDb: () => d };
});

after(() => {
  try { d.close(); } catch { /* expected: a setup failure may leave the handle already closed */ }
  fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  d.exec('DELETE FROM model_usage_ledger');
  seq = 0;
});

function isoDaysAgo(days) {
  return new Date(Date.now() - days * 86400000).toISOString();
}

// One ledger row. `metadata` is the JSON the resolver writes; a null role models a completion that
// is not a role call at all. The token/dollar/status fields default to a plain success row so the
// cases above keep inserting exactly what they did; the newer cases set them (made-up values).
function insertRow({ role, pinSource, providerType, modelId, occurredAt, inputTokens, cachedInputTokens, cacheWriteInputTokens, costUsd, status }) {
  seq += 1;
  d.prepare('INSERT INTO model_usage_ledger (id, occurred_at, provider_type, model_id, metadata, input_tokens, cached_input_tokens, cache_write_input_tokens, cost_usd, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(`r-${seq}`, occurredAt, providerType, modelId, role == null ? null : JSON.stringify({ role, pinSource }),
      inputTokens || 0, cachedInputTokens || 0, cacheWriteInputTokens || 0, costUsd == null ? null : costUsd, status || 'success');
}

// Drive the handler and capture the JSON body + status from a minimal res.
function callRoute(search) {
  let status = 0;
  let body = null;
  const res = { writeHead(code) { status = code; }, end(raw) { body = JSON.parse(raw); }, setHeader() {} };
  handleModelRoleServingGet({ method: 'GET' }, res, brainApi, new URL('http://localhost/api/models/role-serving' + (search || '')));
  return { status, body };
}

test('the route groups the rows by role/pinSource/provider/model, calls desc', () => {
  for (let i = 0; i < 3; i += 1) {
    insertRow({ role: 'background', pinSource: 'default', providerType: 'claude-cli', modelId: 'claude-haiku-4-5-20251001', occurredAt: isoDaysAgo(1) });
  }
  for (let i = 0; i < 2; i += 1) {
    insertRow({ role: 'background', pinSource: 'explicit', providerType: 'modal', modelId: 'deepseek-ai/DeepSeek-V4.1-Flash', occurredAt: isoDaysAgo(2) });
  }
  // Outside the 7-day window: must not be counted.
  insertRow({ role: 'background', pinSource: 'default', providerType: 'claude-cli', modelId: 'claude-haiku-4-5-20251001', occurredAt: isoDaysAgo(40) });
  // No role: must be skipped entirely.
  insertRow({ role: null, pinSource: 'default', providerType: 'anthropic', modelId: 'claude-haiku-4-5-20251001', occurredAt: isoDaysAgo(1) });

  const { status, body } = callRoute('');
  assert.equal(status, 200);
  assert.equal(body.days, 7);
  assert.equal(body.roles.length, 2, 'exactly the two in-window role groups');
  assert.deepEqual(body.roles.map((r) => [r.role, r.pinSource, r.provider_type, r.model_id, r.calls]), [
    ['background', 'default', 'claude-cli', 'claude-haiku-4-5-20251001', 3],
    ['background', 'explicit', 'modal', 'deepseek-ai/DeepSeek-V4.1-Flash', 2],
  ]);
  assert.ok(body.roles[0].last_at, 'last_at is carried');
});

test('days outside [1, 30] or non-integer -> 400 days_out_of_range', () => {
  for (const search of ['?days=0', '?days=31', '?days=abc']) {
    const { status, body } = callRoute(search);
    assert.equal(status, 400, `${search} is refused`);
    assert.equal(body.error, 'days_out_of_range');
  }
  // The two in-range edges and the 7-day default are accepted.
  for (const [search, expected] of [['?days=1', 1], ['?days=30', 30], ['', 7], ['?days=7', 7]]) {
    const { status, body } = callRoute(search);
    assert.equal(status, 200, `${search || '(default)'} is accepted`);
    assert.equal(body.days, expected);
  }
});

test('a role with means 500 and 48000 returns both groups with avg_input_tokens and cost_usd', () => {
  for (let i = 0; i < 2; i += 1) {
    insertRow({ role: 'background', pinSource: 'role', providerType: 'made-up-p', modelId: 'made-up-small', occurredAt: isoDaysAgo(1), inputTokens: 500, costUsd: 0.01 });
  }
  for (let i = 0; i < 2; i += 1) {
    insertRow({ role: 'background', pinSource: 'task', providerType: 'made-up-p', modelId: 'made-up-big', occurredAt: isoDaysAgo(1), inputTokens: 48000, costUsd: 0.5 });
  }
  const { status, body } = callRoute('');
  assert.equal(status, 200);
  const byModel = Object.fromEntries(body.roles.map((r) => [r.model_id, r]));
  assert.equal(byModel['made-up-small'].avg_input_tokens, 500);
  assert.equal(byModel['made-up-big'].avg_input_tokens, 48000);
  assert.ok(Math.abs(byModel['made-up-small'].cost_usd - 0.02) < 1e-9, 'small group dollars summed');
  assert.ok(Math.abs(byModel['made-up-big'].cost_usd - 1) < 1e-9, 'big group dollars summed');
  assert.ok(Array.isArray(body.refused), 'the response carries a top-level refused list');
  assert.equal(body.refused.length, 0, 'no refused rows -> empty list');
});

test('mean input-side tokens sum uncached + cache read + cache write', () => {
  // One row of 100 uncached + 300 cache read + 100 cache write = 500 input-side tokens.
  insertRow({ role: 'chat', pinSource: 'role', providerType: 'made-up-p', modelId: 'made-up-m', occurredAt: isoDaysAgo(1), inputTokens: 100, cachedInputTokens: 300, cacheWriteInputTokens: 100, costUsd: 0 });
  // A second row of 500 flat, so the group mean is 500 either way and the sum is proven below.
  insertRow({ role: 'chat', pinSource: 'role', providerType: 'made-up-p', modelId: 'made-up-m', occurredAt: isoDaysAgo(1), inputTokens: 500, costUsd: 0 });
  const { body } = callRoute('');
  assert.equal(body.roles[0].avg_input_tokens, 500);
  assert.equal(body.roles[0].calls, 2);
});

test('three refused rows in the last 24 h for one role -> refused: [{ role, refused_24h: 3 }]', () => {
  for (let i = 0; i < 3; i += 1) {
    insertRow({ role: 'background', pinSource: 'default', providerType: 'made-up-p', modelId: 'made-up-m', occurredAt: isoDaysAgo(0.2), status: 'refused' });
  }
  // Older than 24 h: not counted.
  insertRow({ role: 'background', pinSource: 'default', providerType: 'made-up-p', modelId: 'made-up-m', occurredAt: isoDaysAgo(2), status: 'refused' });
  // A different role is listed separately.
  insertRow({ role: 'judge', pinSource: 'default', providerType: 'made-up-p', modelId: 'made-up-m', occurredAt: isoDaysAgo(0.2), status: 'refused' });
  const { status, body } = callRoute('');
  assert.equal(status, 200);
  const refused = Object.fromEntries(body.refused.map((r) => [r.role, r.refused_24h]));
  assert.deepEqual(refused, { background: 3, judge: 1 });
});

test('a zero-token row is ignored by the mean (NULLIF) but still counted as a call', () => {
  for (let i = 0; i < 2; i += 1) {
    insertRow({ role: 'background', pinSource: 'role', providerType: 'made-up-p', modelId: 'made-up-m', occurredAt: isoDaysAgo(1), inputTokens: 500, costUsd: 0.01 });
  }
  // A row of no input-side tokens: it must not drag the group mean down to 0.
  insertRow({ role: 'background', pinSource: 'role', providerType: 'made-up-p', modelId: 'made-up-m', occurredAt: isoDaysAgo(1) });
  const { body } = callRoute('');
  assert.equal(body.roles.length, 1);
  assert.equal(body.roles[0].calls, 3, 'the zero-token row is still a call');
  assert.equal(body.roles[0].avg_input_tokens, 500, 'only the served rows are averaged');
});

test('a group made only of zero-token rows has avg_input_tokens null, never 0', () => {
  for (let i = 0; i < 3; i += 1) {
    insertRow({ role: 'background', pinSource: 'unset', providerType: 'made-up-p', modelId: 'made-up-m', occurredAt: isoDaysAgo(0.2), status: 'refused' });
  }
  const { body } = callRoute('');
  const group = body.roles.find((r) => r.pinSource === 'unset');
  assert.equal(group.calls, 3, 'the refused calls are still grouped');
  assert.equal(group.avg_input_tokens, null, 'no input tokens -> null, not a 0 mean');
});

test('a refused row whose metadata has no role is not listed', () => {
  insertRow({ role: 'background', pinSource: 'default', providerType: 'made-up-p', modelId: 'made-up-m', occurredAt: isoDaysAgo(0.2), status: 'refused' });
  // A refused row with no role: it must not form a nameless group in the refused list.
  insertRow({ role: null, pinSource: 'default', providerType: 'made-up-p', modelId: 'made-up-m', occurredAt: isoDaysAgo(0.2), status: 'refused' });
  const { body } = callRoute('');
  assert.deepEqual(body.refused, [{ role: 'background', refused_24h: 1 }]);
});

test('the grouped rows keep their earlier keys and add exactly the two new fields', () => {
  insertRow({ role: 'chat', pinSource: 'explicit', providerType: 'made-up-p', modelId: 'made-up-m', occurredAt: isoDaysAgo(1), inputTokens: 10, costUsd: 0 });
  const { body } = callRoute('');
  assert.deepEqual(Object.keys(body).sort(), ['days', 'refused', 'roles']);
  assert.deepEqual(Object.keys(body.roles[0]).sort(), ['avg_input_tokens', 'calls', 'cost_usd', 'last_at', 'model_id', 'pinSource', 'provider_type', 'role']);
});

test('parseRoleServingDays accepts only integers in [1, 30]', () => {
  assert.equal(parseRoleServingDays(null), 7);
  assert.equal(parseRoleServingDays('1'), 1);
  assert.equal(parseRoleServingDays('30'), 30);
  assert.equal(parseRoleServingDays('7.5'), null);
  assert.equal(parseRoleServingDays('-1'), null);
  assert.equal(parseRoleServingDays('abc'), null);
});

test('the frozen dispatcher folds GET /api/models/role-serving onto the existing roles line', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'http', 'model-admin.js'), 'utf8');
  assert.match(source, /if \(p === '\/api\/models\/roles' && m === 'GET'\) return handleModelRolesGet\(req, res, brainApi\); if \(p === '\/api\/models\/role-serving' && m === 'GET'\)/);
});
