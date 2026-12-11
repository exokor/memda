'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createGoogleProvider } = require('../../llm/google');

describe('Google Gemini provider', () => {
  it('should create a provider with type "google"', () => {
    const provider = createGoogleProvider({ apiKey: 'test-key' });
    assert.equal(provider.type, 'google');
  });

  it('should have a chat function', () => {
    const provider = createGoogleProvider({ apiKey: 'test-key' });
    assert.equal(typeof provider.chat, 'function');
  });

  it('should have a listModels function', () => {
    const provider = createGoogleProvider({ apiKey: 'test-key' });
    assert.equal(typeof provider.listModels, 'function');
  });

  it('listModels returns the supported Gemini catalog', async () => {
    const provider = createGoogleProvider({ apiKey: 'test-key' });
    const models = await provider.listModels();
    assert.equal(models.length, 2);
    const ids = models.map((m) => m.id);
    assert.ok(ids.includes('gemini-2.5-pro'));
    assert.ok(ids.includes('gemini-2.5-flash'));
  });

  it('accepts custom config', () => {
    const provider = createGoogleProvider({ apiKey: 'my-custom-key' });
    assert.equal(provider.type, 'google');
  });

  it('returns fallback models for OAuth mode before a token is available', async () => {
    const provider = createGoogleProvider({ authMode: 'oauth' });
    const models = await provider.listModels();
    assert.ok(models.some((m) => m.id === 'gemini-2.5-flash'));
  });

  it('fails OAuth chat clearly when no token source is configured', async () => {
    const provider = createGoogleProvider({ authMode: 'oauth' });
    await assert.rejects(
      () => provider.chat({ messages: [{ role: 'user', content: 'hello' }] }),
      /OAuth mode requires an access token or refresh token/,
    );
  });

  it('stops retry backoff when the abort signal fires', async () => {
    let calls = 0;
    class FakeGoogleGenAI {
      constructor() {
        this.models = {
          generateContent: async () => {
            calls++;
            const err = new Error('429 rate limit');
            err.status = 429;
            throw err;
          },
        };
      }
    }

    const provider = createGoogleProvider({
      apiKey: 'test-google-api-key',
      _GoogleGenAI: FakeGoogleGenAI,
    });
    const ac = new AbortController();
    // The abort lands while the provider sits in its retry backoff (2 s+ after a 429);
    // the verdict is the two assertions below, never how fast the host got there.
    setTimeout(() => ac.abort(), 50);

    await assert.rejects(
      () => provider.chat({
        messages: [{ role: 'user', content: 'hello' }],
        signal: ac.signal,
      }),
      /provider request aborted/,
    );
    // calls === 1 proves the abort ended the backoff before a second attempt was made;
    // the rejection reason above proves the abort — not the 429 — was the outcome.
    assert.equal(calls, 1);
  });
});
