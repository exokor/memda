'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  buildExternalActionEnvelope,
  inputForExternalActionEnvelope,
  reviewExternalAction,
} = require('../external-action-controller');

const fixedNow = () => new Date('2026-05-18T17:00:00.000Z');

test('draft email prompt stages an email preview instead of admitting send execution', () => {
  const review = reviewExternalAction({
    toolName: 'mail_send',
    userMessage: 'help me draft an email to Test Arborist requesting for service',
    input: {
      account: 'owner@example.com',
      to: 'arborist@example.com',
      subject: 'Birch tree treatment inquiry',
      body: 'Hi Test Arborist,\n\nWould you be available to inspect our birch tree?\n\nBest,\nTest Owner',
    },
    now: fixedNow,
  });

  assert.equal(review.admitted, false);
  assert.equal(review.result.sent, false);
  assert.equal(review.result.decision, 'stage_preview');
  assert.equal(review.result.draft.account, 'owner@example.com');
  assert.match(review.result.model_instruction, /Do not claim this external action was executed/);
});

test('explicit send still requires a confirmed external-action envelope', () => {
  const review = reviewExternalAction({
    toolName: 'mail_send',
    userMessage: 'send this email to Test Arborist now',
    input: {
      account: 'owner@example.com',
      to: 'arborist@example.com',
      subject: 'Birch tree treatment inquiry',
      body: 'Hi Test Arborist,\n\nCan you inspect the birch tree?\n',
    },
    now: fixedNow,
  });

  assert.equal(review.admitted, false);
  assert.equal(review.result.decision, 'requires_confirmation');
  assert.equal(
    review.result.action.validation.confirmations.some(issue => issue.code === 'external_action_confirmation_required'),
    true
  );
});

test('reply intent blocks mail_send and requires mail_reply with source message id', () => {
  const sendReview = reviewExternalAction({
    toolName: 'mail_send',
    userMessage: 'reply to the original email with this response',
    input: {
      account: 'owner@example.com',
      to: 'made.up@example.com',
      subject: 'Re: Birch tree treatment inquiry',
      body: 'Tuesday at 11 works for me.',
    },
    now: fixedNow,
  });

  assert.equal(sendReview.admitted, false);
  assert.equal(
    sendReview.result.action.validation.issues.some(issue => issue.code === 'reply_requires_mail_reply'),
    true
  );

  const replyReview = reviewExternalAction({
    toolName: 'mail_reply',
    userMessage: 'reply to the original email with this response',
    input: {
      account: 'owner@example.com',
      message_id: 'gmail:owner@example.com:msg-1',
      body: 'Tuesday at 11 works for me.',
    },
    now: fixedNow,
  });

  assert.equal(replyReview.admitted, false);
  assert.equal(replyReview.result.decision, 'requires_confirmation');
  assert.equal(replyReview.result.action.validation.issues.length, 0);
  assert.equal(replyReview.result.draft.to, 'derived_from_original_message');
  assert.equal(replyReview.result.draft.reply_to_message_id, 'gmail:owner@example.com:msg-1');
});

test('calendar tool schema start_date is accepted as an event start time', () => {
  const review = reviewExternalAction({
    toolName: 'calendar_create',
    userMessage: 'create this calendar event now',
    input: {
      title: 'Tree treatment',
      start_date: 'May 26, 2026 11:00 AM',
      end_date: 'May 26, 2026 11:30 AM',
      calendar: 'Personal',
      account: 'owner@example.com',
      source: 'gws',
      location: '123 Test Ave',
      notes: 'Preventive treatment.',
    },
    now: fixedNow,
  });

  assert.equal(review.admitted, false);
  assert.equal(review.result.decision, 'requires_confirmation');
  assert.equal(review.result.action.payload.start, 'May 26, 2026 11:00 AM');
  assert.equal(review.result.action.payload.end, 'May 26, 2026 11:30 AM');
  assert.equal(review.result.action.payload.location, '123 Test Ave');
  assert.equal(review.result.action.actor.account, 'owner@example.com');
  assert.equal(review.result.action.target.source, 'gws');
  assert.equal(review.result.approval_policy.allow_always, false);
  assert.equal(
    review.result.action.validation.issues.some(issue => issue.code === 'missing_start'),
    false
  );
  assert.equal(
    review.result.action.validation.confirmations.some(issue => issue.code === 'calendar_target_requires_resolution'),
    true
  );
  assert.match(review.result.model_instruction, /Do not say you lack the ability/);
});

test('email payload validation flags call invitation without phone number', () => {
  const envelope = buildExternalActionEnvelope({
    toolName: 'mail_send',
    userMessage: 'send this email',
    input: {
      account: 'owner@example.com',
      to: 'arborist@example.com',
      subject: 'Birch tree treatment inquiry',
      body: 'Feel free to give me a call at your convenience.',
    },
    now: fixedNow,
  });

  assert.equal(
    envelope.validation.confirmations.some(issue => issue.code === 'call_invitation_without_phone'),
    true
  );
});

test('approved envelope can be admitted only when id and payload hash match', () => {
  const envelope = buildExternalActionEnvelope({
    toolName: 'mail_send',
    userMessage: 'send this email',
    input: {
      account: 'owner@example.com',
      to: 'arborist@example.com',
      subject: 'Birch tree treatment inquiry',
      body: 'Hi Test Arborist,\n\nCan you inspect the birch tree?\n',
    },
    now: fixedNow,
  });

  const review = reviewExternalAction({
    toolName: 'mail_send',
    userMessage: 'send this email',
    input: {
      account: 'owner@example.com',
      to: 'arborist@example.com',
      subject: 'Birch tree treatment inquiry',
      body: 'Hi Test Arborist,\n\nCan you inspect the birch tree?\n',
    },
    approvals: [{ id: envelope.id, payloadHash: envelope.payloadHash, decision: 'allow' }],
    now: fixedNow,
  });

  assert.equal(review.admitted, true);
  assert.equal(review.envelope.approval.source, 'external_action_approval');
});

test('current-turn approval admits validated same-turn email dispatch', () => {
  const review = reviewExternalAction({
    toolName: 'mail_send',
    userMessage: 'yes, please send both emails',
    input: {
      account: 'owner@example.com',
      to: 'arborist@example.com',
      subject: 'Birch tree treatment inquiry',
      body: 'Hi Test Arborist,\n\nCan you inspect the birch tree?\n',
    },
    approvals: [{
      decision: 'allow',
      scope: 'current_turn_external_actions',
      domains: ['email'],
      source: 'ctm_user_current_turn_confirmation',
    }],
    now: fixedNow,
  });

  assert.equal(review.admitted, true);
  assert.equal(review.envelope.approval.source, 'ctm_user_current_turn_confirmation');
});

test('current-turn approval does not bypass validation issues or unrelated domains', () => {
  const wrongDomain = reviewExternalAction({
    toolName: 'calendar_create',
    userMessage: 'yes, please send both emails',
    input: {
      title: 'Tree treatment',
      start_date: 'May 26, 2026 11:00 AM',
      end_date: 'May 26, 2026 11:30 AM',
    },
    approvals: [{
      decision: 'allow',
      scope: 'current_turn_external_actions',
      domains: ['email'],
    }],
    now: fixedNow,
  });
  assert.equal(wrongDomain.admitted, false);

  const validationIssue = reviewExternalAction({
    toolName: 'mail_send',
    userMessage: 'reply to the original email with this response',
    input: {
      account: 'owner@example.com',
      to: 'made.up@example.com',
      subject: 'Re: Birch tree treatment inquiry',
      body: 'Tuesday at 11 works for me.',
    },
    approvals: [{
      decision: 'allow',
      scope: 'current_turn_external_actions',
      domains: ['email'],
    }],
    now: fixedNow,
  });
  assert.equal(validationIssue.admitted, false);
  assert.equal(
    validationIssue.result.action.validation.issues.some(issue => issue.code === 'reply_requires_mail_reply'),
    true
  );
});

test('approval envelope reconstructs executable mail_send input', () => {
  const envelope = buildExternalActionEnvelope({
    toolName: 'mail_send',
    userMessage: 'send this email',
    input: {
      account: 'owner@example.com',
      to: ['arborist@example.com'],
      cc: 'assistant@example.com',
      subject: 'Birch tree treatment inquiry',
      body: 'Hi Test Arborist,\n\nCan you inspect the birch tree?\n',
    },
    now: fixedNow,
  });

  assert.deepEqual(inputForExternalActionEnvelope(envelope), {
    account: 'owner@example.com',
    to: ['arborist@example.com'],
    cc: ['assistant@example.com'],
    bcc: [],
    subject: 'Birch tree treatment inquiry',
    body: 'Hi Test Arborist,\n\nCan you inspect the birch tree?\n',
    attachments: [],
  });
});

test('approval envelope reconstructs executable mail_reply input', () => {
  const envelope = buildExternalActionEnvelope({
    toolName: 'mail_reply',
    userMessage: 'reply to the original email',
    input: {
      account: 'owner@example.com',
      message_id: 'gmail:owner@example.com:msg-1',
      cc: 'assistant@example.com',
      subject: 'Re: Birch tree treatment inquiry',
      body: 'Tuesday at 11 works for me.',
    },
    now: fixedNow,
  });

  assert.deepEqual(inputForExternalActionEnvelope(envelope), {
    account: 'owner@example.com',
    message_id: 'gmail:owner@example.com:msg-1',
    cc: ['assistant@example.com'],
    bcc: [],
    subject: 'Re: Birch tree treatment inquiry',
    body: 'Tuesday at 11 works for me.',
    attachments: [],
  });
});

test('approval envelope preserves executable calendar account, source, calendar, and location', () => {
  const envelope = buildExternalActionEnvelope({
    toolName: 'calendar_create',
    userMessage: 'create this calendar event',
    input: {
      account: 'owner@example.com',
      source: 'gws',
      calendar: 'owner@example.com',
      calendarId: 'owner@example.com',
      title: 'Tree treatment',
      start_date: 'May 26, 2026 11:00 AM',
      end_date: 'May 26, 2026 11:30 AM',
      location: '123 Test Ave',
      notes: 'Preventive treatment.',
    },
    now: fixedNow,
  });

  assert.deepEqual(inputForExternalActionEnvelope(envelope), {
    calendar: 'owner@example.com',
    calendarId: 'owner@example.com',
    account: 'owner@example.com',
    source: 'gws',
    attendees: [],
    title: 'Tree treatment',
    start_date: 'May 26, 2026 11:00 AM',
    end_date: 'May 26, 2026 11:30 AM',
    location: '123 Test Ave',
    notes: 'Preventive treatment.',
  });
});
