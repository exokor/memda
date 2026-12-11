'use strict';

// The Slack activation patterns spell every product-name spelling in full, so the public export's
// name rename reaches each of them. These cases pin both spellings the module accepts today.
//
// CUT-WP-13: the mention matcher and the address normalizer must agree on the ONE string the
// normalizer emits. `normalizeMemdaAddress` rewrites a Slack mention (`<@U0EXAMPLE>`) to the
// product's own address, and `hasMemdaActivation` / `cleanMemdaAddressText` must accept exactly that
// string -- otherwise a mention of the bot normalizes into something the activation check no longer
// recognizes. The brand rename spells the brand with LITERAL alternations (`/@(?:memda|memda)\b/i`),
// because a pattern written as a separator FRAGMENT is invisible to it and would reach the
// destination tree with the OLD spelling intact. (That the transformed module still agrees with
// itself is checked by the tools-side export tests, which can reach the transform.)

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  cleanMemdaAddressText,
  hasMemdaActivation,
  normalizeMemdaAddress,
} = require('../slack/activation');

// A mention-shaped token, never a real Slack id ("must be accepted by the mention regex" is the
// whole point; its value carries no information).
const MENTION = '<@U0EXAMPLE>';

describe('slack activation', () => {
  it('activates on an @-mention in either spelling', () => {
    assert.equal(hasMemdaActivation('@memda summarize this'), true);
    assert.equal(hasMemdaActivation('@memda summarize this'), true);
    assert.equal(hasMemdaActivation('@MEMDA summarize this'), true);
  });

  it('does not activate on a longer word that merely starts with the name', () => {
    assert.equal(hasMemdaActivation('@wallets are empty'), false);
    assert.equal(hasMemdaActivation('no mention here'), false);
    assert.equal(hasMemdaActivation('@memdated ping'), false);
  });

  it('activates on a greeting in either spelling', () => {
    assert.equal(hasMemdaActivation('hey memda, what is new'), true);
    assert.equal(hasMemdaActivation('hi memda what is new'), true);
  });

  it('strips the address from the text in either spelling', () => {
    assert.equal(cleanMemdaAddressText('@memda summarize'), 'summarize');
    assert.equal(cleanMemdaAddressText('@memda: summarize'), 'summarize');
    assert.equal(cleanMemdaAddressText('hello memda, plan my day'), 'plan my day');
  });

  it('maps a Slack user mention to the canonical address only when allowed', () => {
    assert.equal(normalizeMemdaAddress('<@U024BE7LH> summarize', { allowSlackMentions: true }), '@memda summarize');
    assert.equal(normalizeMemdaAddress('<@U024BE7LH> summarize'), '<@U024BE7LH> summarize');
    assert.equal(hasMemdaActivation('<@U024BE7LH> summarize', { allowSlackMentions: true }), true);
    assert.equal(cleanMemdaAddressText('<@U024BE7LH> summarize', { allowSlackMentions: true }), 'summarize');
  });

  it('emits the address the mention matcher accepts', () => {
    const emitted = normalizeMemdaAddress(`hey ${MENTION} ping`, { allowSlackMentions: true });
    assert.equal(emitted, 'hey @memda ping', 'the normalizer emits the product address, not the raw mention');
    assert.equal(hasMemdaActivation(emitted), true, 'the emitted address must activate');
    assert.equal(hasMemdaActivation(`hey ${MENTION} ping`, { allowSlackMentions: true }), true, 'the raw mention must activate');
    // Cleaning strips the address itself, not the greeting around it.
    assert.equal(cleanMemdaAddressText(emitted), 'hey ping');
    assert.equal(cleanMemdaAddressText('@memda ping'), 'ping');
    assert.equal(cleanMemdaAddressText(`hey ${MENTION} ping`, { allowSlackMentions: true }), 'hey ping');
  });
});
