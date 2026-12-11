'use strict';

// An earlier change rewrote
// lib/background-llm.js into a thin client — resolveBackgroundLlmSelection,
// getMemdaDefaultSelection, providerRuntimeState, and the whole per-provider
// selection/auth-method machinery this file used to test were DELETED, not
// just changed shape. That coverage doesn't get "rewritten to the new
// contract" because there IS no new contract for provider selection on the
// CTM side any more — the endpoint (packages/agent/http/background-completion-api.js)
// owns all of it now (task pins, tier fallback, Portkey/auth resolution).
//
// The behavioral replacement for every test that lived here — HTTP call
// shape, task/tier mapping, last-ditch discipline, streak surfacing — is
// tests/background-llm-thin-client.test.js. This file keeps only the one
// helper whose contract is genuinely unchanged.

const assert = require('assert');
const test = require('node:test');

const { extractBackgroundLlmText } = require('../lib/background-llm');

test('background LLM text extraction handles provider content arrays', () => {
  assert.equal(
    extractBackgroundLlmText({ content: [{ text: 'Session' }, { text: ' title' }] }),
    'Session\n title'
  );
});

test('background LLM text extraction handles a plain string content', () => {
  assert.equal(extractBackgroundLlmText({ content: 'Plain text' }), 'Plain text');
});

test('background LLM text extraction falls back to response.text', () => {
  assert.equal(extractBackgroundLlmText({ text: 'Fallback' }), 'Fallback');
});

test('background LLM text extraction returns empty string for no content', () => {
  assert.equal(extractBackgroundLlmText({}), '');
  assert.equal(extractBackgroundLlmText(null), '');
});
