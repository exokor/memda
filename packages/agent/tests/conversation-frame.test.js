'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildConversationFramePrompt,
  deriveConversationFrame,
  validateFrameAnswer,
} = require('../chat/conversation-frame');

const travelMessages = [
  {
    role: 'user',
    content: 'Plan Zephyr Bay lodging for Apr 10-12, 2031. We fly into Fernwood and drop the rental car at ZZQ on Apr 13.',
  },
  {
    role: 'assistant',
    content: [
      '1. **Silver Pine Inn** - Larkspur Hotels beach resort',
      '2. **Coastal Suites** - Larkspur Hotels resort',
      '3. **Bayview Lodge** - waterfront hotel',
    ].join('\n'),
  },
  {
    role: 'user',
    content: "the same options? it's not larkspur-only — an airbnb would work too.",
  },
];

test('conversation frame keeps corrected lodging scope separate from transport context', () => {
  const frame = deriveConversationFrame(travelMessages, { cwd: '/tmp/project' });

  assert.equal(frame.domain, 'travel');
  assert.equal(frame.scope.lodgingLocation, 'Zephyr Bay');
  assert.ok(frame.scope.dates.includes('Apr 10-12, 2031'));
  assert.ok(frame.inactiveRelatedFrames.includes('Fernwood'));
  assert.ok(frame.inactiveRelatedFrames.includes('ZZQ'));
  assert.ok(frame.constraints.includes('include_supply_type:alternative_rentals'));
  assert.ok(frame.constraints.includes('not_brand_limited:larkspur'));
  assert.ok(frame.constraints.includes('requires_novel_recommendations'));
  assert.ok(frame.previousRecommendations.includes('Silver Pine Inn'));

  const prompt = buildConversationFramePrompt(frame);
  assert.match(prompt, /Active Conversation Frame/);
  assert.match(prompt, /lodgingLocation: Zephyr Bay/);
  assert.match(prompt, /latest user correction wins/i);
});

test('travel validator rejects inactive-city drift and unchanged recommendations', () => {
  const frame = deriveConversationFrame(travelMessages);

  const badScope = validateFrameAnswer(
    'For ZZQ, pick Fernwood Central Hotel, Fernwood Riverside Hotel, and Fernwood Beach Towers.',
    frame,
  );
  assert.equal(badScope.ok, false);
  assert.ok(badScope.violations.some(v => v.code === 'scope_drift'));
  assert.ok(badScope.violations.some(v => v.code === 'missing_allowed_supply_type'));

  const badNovelty = validateFrameAnswer(
    'For ZZQ, pick Silver Pine Inn, Coastal Suites, and Bayview Lodge.',
    frame,
  );
  assert.equal(badNovelty.ok, false);
  assert.ok(badNovelty.violations.some(v => v.code === 'not_novel_recommendations'));
});

test('travel validator accepts scoped novel direct-booking recommendations', () => {
  const frame = deriveConversationFrame(travelMessages);

  const good = validateFrameAnswer(
    [
      'For Zephyr Bay Apr 10-12, I would change the top 3 to:',
      '1. **Elmwood vacation rental** - best direct host booking fit for the group.',
      '2. **Marina Walk rental condo** - walkable and not brand-limited.',
      '3. **Cedar Quay Hotel** - independent boutique hotel to compare against rentals.',
    ].join('\n'),
    frame,
  );

  assert.equal(good.ok, true);
});

test('travel validator flags a brand-limited answer for the captured brand', () => {
  const frame = deriveConversationFrame(travelMessages);

  const limited = validateFrameAnswer(
    'I kept it to Larkspur properties: Silver Pine Inn and Coastal Suites.',
    frame,
  );
  assert.equal(limited.ok, false);
  assert.ok(limited.violations.some(v => v.code === 'brand_limited'));
});

test('brand-limit capture is generic across invented brands', () => {
  const frame = deriveConversationFrame([
    { role: 'user', content: 'Plan Zephyr Bay lodging for Apr 10-12, 2031.' },
    { role: 'user', content: "the hotel picks don't have to be Marigold Resorts — show me other options too." },
  ]);

  assert.equal(frame.domain, 'travel');
  assert.ok(frame.constraints.includes('not_brand_limited:marigold'));

  const limited = validateFrameAnswer(
    'Marigold Resorts still has the best rooms for that weekend.',
    frame,
  );
  assert.equal(limited.ok, false);
  assert.ok(limited.violations.some(v => v.code === 'brand_limited'));

  const withAlternative = validateFrameAnswer(
    'Marigold Resorts is one option, and a local vacation rental would also work.',
    frame,
  );
  assert.ok(!withAlternative.violations.some(v => v.code === 'brand_limited'));
});

test('email frame validator catches new-thread drift after reply request', () => {
  const frame = deriveConversationFrame([
    { role: 'user', content: 'Reply to the original email thread from the sender. Do not start a new email.' },
  ]);

  assert.equal(frame.domain, 'email');
  assert.ok(frame.constraints.includes('email_action:reply_to_original_thread'));

  const validation = validateFrameAnswer('I sent a new email to the sender.', frame);
  assert.equal(validation.ok, false);
  assert.ok(validation.violations.some(v => v.code === 'email_thread_drift'));
});

test('coding frame validator accepts concrete screenshot verification evidence', () => {
  const frame = deriveConversationFrame([
    { role: 'user', content: 'Fix the website UX and verify it with a screenshot.' },
  ], { cwd: '/tmp/project' });

  assert.equal(frame.domain, 'coding');
  assert.ok(frame.constraints.includes('verification_required'));

  const validation = validateFrameAnswer(
    'Implemented the website fix after a successful retry screenshot.',
    frame,
  );
  assert.equal(validation.ok, true);
});

test('conversation frame does not prompt on a generic cwd-only turn', () => {
  const frame = deriveConversationFrame([
    { role: 'user', content: 'hello' },
  ], { cwd: '/tmp/project' });

  assert.equal(frame.domain, 'general');
  assert.equal(buildConversationFramePrompt(frame), '');
});
