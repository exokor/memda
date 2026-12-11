'use strict';

// The durable `memda_part`/error read path must not drop the structured
// `providerError`/`code` payload that the write side (_appendMemdaPart in
// server.js) already persists. Two readers project the same on-disk part —
// lib/transcript-store.js#messageFromEntry (row-store / near-realtime pool)
// and lib/jsonl-conversation-parser.js#_parseJsonlIntoMessages (legacy JSONL
// pool) — and they must agree, or the two pools render differently.

const test = require('node:test');
const assert = require('node:assert/strict');

const { messageFromEntry } = require('../lib/transcript-store');
const { _parseJsonlIntoMessages } = require('../lib/jsonl-conversation-parser');

// A durable `error` memda_part whose `data` already carries `message`,
// `code`, and the full classified `providerError` the write side classifies.
const RAW_MESSAGE =
  'Anthropic (claude-fable-5): The provider rejected the request as invalid. ' +
  'Retrying the same request will not help. Details: {"error":{"message":' +
  '"anthropic error: In order to access this model, your organization or ' +
  'workspace must have data retention enabled.","type":"invalid_request_error",' +
  '"param":null,"code":null},"provider":"anthropic"}';

const PROVIDER_ERROR = {
  code: 'AI_PROVIDER_ERROR',
  signatureCode: 'MODEL_REQUIRES_DATA_RETENTION',
  remediation: {
    label: 'Open Anthropic Console',
    url: 'https://console.anthropic.com/settings/workspaces',
  },
  type: 'model_unavailable',
  userMessage: RAW_MESSAGE,
  rawMessage: RAW_MESSAGE,
  title: 'Model requires data retention',
  provider: 'anthropic',
  model: 'claude-fable-5',
  status: 400,
  retryable: false,
  actionLabel: 'Open Anthropic Console',
  actionUrl: 'https://console.anthropic.com/settings/workspaces',
};

function makeErrorEntry({ withProviderError = true } = {}) {
  return {
    type: 'memda_part',
    partType: 'error',
    timestamp: '2026-08-05T12:00:00.000Z',
    data: {
      message: RAW_MESSAGE,
      code: 'AI_PROVIDER_ERROR',
      ...(withProviderError ? { providerError: PROVIDER_ERROR } : {}),
    },
  };
}

// Drive the same durable part through the JSONL reader, mirroring how
// _parseJsonlIntoMessages is fed in production (one JSON line + newline).
function messageFromJsonlParser(entry) {
  const messages = [];
  _parseJsonlIntoMessages(JSON.stringify(entry) + '\n', messages, {});
  return messages[0] || null;
}

test('transcript-store reader retains providerError.signatureCode and .remediation', () => {
  const entry = makeErrorEntry();
  const msg = messageFromEntry(entry, 'claude', {});
  assert.ok(msg, 'expected a message to be produced');
  assert.equal(msg.metadata.providerError.signatureCode, 'MODEL_REQUIRES_DATA_RETENTION');
  assert.deepEqual(msg.metadata.providerError.remediation, {
    label: 'Open Anthropic Console',
    url: 'https://console.anthropic.com/settings/workspaces',
  });
  assert.equal(msg.metadata.code, 'AI_PROVIDER_ERROR');
  // Text is untouched here — rendering is owned elsewhere.
  assert.equal(msg.text, `[Memda error] ${RAW_MESSAGE}`);
});

test('jsonl-conversation-parser reader retains providerError.signatureCode and .remediation', () => {
  const entry = makeErrorEntry();
  const msg = messageFromJsonlParser(entry);
  assert.ok(msg, 'expected a message to be produced');
  assert.equal(msg.metadata.providerError.signatureCode, 'MODEL_REQUIRES_DATA_RETENTION');
  assert.deepEqual(msg.metadata.providerError.remediation, {
    label: 'Open Anthropic Console',
    url: 'https://console.anthropic.com/settings/workspaces',
  });
  assert.equal(msg.metadata.code, 'AI_PROVIDER_ERROR');
  assert.equal(msg.text, `[Memda error] ${RAW_MESSAGE}`);
});

test('both readers produce a deep-equal object for the same durable part', () => {
  const entry = makeErrorEntry();
  const fromStore = messageFromEntry(entry, 'claude', {});
  const fromParser = messageFromJsonlParser(entry);
  assert.deepEqual(fromParser, fromStore);
});

test('(legacy): both readers stay deep-equal when providerError is absent', () => {
  const entry = makeErrorEntry({ withProviderError: false });
  const fromStore = messageFromEntry(entry, 'claude', {});
  const fromParser = messageFromJsonlParser(entry);
  assert.deepEqual(fromParser, fromStore);
});

test('a legacy part with no providerError still parses, renders today\'s text, and never throws', () => {
  const entry = makeErrorEntry({ withProviderError: false });

  assert.doesNotThrow(() => messageFromEntry(entry, 'claude', {}));
  assert.doesNotThrow(() => messageFromJsonlParser(entry));

  const fromStore = messageFromEntry(entry, 'claude', {});
  const fromParser = messageFromJsonlParser(entry);

  assert.equal(fromStore.text, `[Memda error] ${RAW_MESSAGE}`);
  assert.equal(fromParser.text, `[Memda error] ${RAW_MESSAGE}`);
  // Never undefined-property-access: absent providerError must normalize to null.
  assert.equal(fromStore.metadata.providerError, null);
  assert.equal(fromParser.metadata.providerError, null);
  // data.code is still present on this fixture (only providerError is missing);
  // it must round-trip unmodified, not be clobbered to null.
  assert.equal(fromStore.metadata.code, 'AI_PROVIDER_ERROR');
  assert.equal(fromParser.metadata.code, 'AI_PROVIDER_ERROR');
});

test('legacy part with no data.code at all (rows from before the code column existed) still parses without throwing', () => {
  const entry = {
    type: 'memda_part',
    partType: 'error',
    timestamp: '2026-01-01T00:00:00.000Z',
    data: { message: 'plain legacy error text' },
  };
  const fromStore = messageFromEntry(entry, 'claude', {});
  const fromParser = messageFromJsonlParser(entry);
  assert.deepEqual(fromParser, fromStore);
  assert.equal(fromStore.text, '[Memda error] plain legacy error text');
  assert.equal(fromStore.metadata.providerError, null);
  assert.equal(fromStore.metadata.code, null);
});

test('cancelled part (non-error memda_part) still round-trips identically across readers', () => {
  const entry = {
    type: 'memda_part',
    partType: 'cancelled',
    timestamp: '2026-08-05T12:00:00.000Z',
    data: {},
  };
  const fromStore = messageFromEntry(entry, 'claude', {});
  const fromParser = messageFromJsonlParser(entry);
  assert.deepEqual(fromParser, fromStore);
  assert.equal(fromStore.text, '[Memda cancelled]');
});
