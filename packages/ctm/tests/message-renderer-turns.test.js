'use strict';
// Conversation-view turn provenance and scroller truth:
// MR.buildTurns(records, ctx) is the ONE turn
// builder for both the Review string path (MR.renderReviewTurn) and the
// Conversation DOM path (MR.createConversationTurn/MR.refreshPromptTurnMeta).
//
// parity: the same fixture records, rendered through BOTH paths, must
// produce identical turn keys/order, identical badge texts, and identical
// context/response/reasoning counts.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { readLogicalSource } = require('./helpers/source-slice.js');

if (typeof globalThis.escHtml !== 'function') {
  globalThis.escHtml = (value) => String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const { makeElement, parseHtmlFragment, installDocument, reviewConvParity } = require('./helpers/mr-dom-shim');

installDocument();

// test-hygiene-lint: this file also reads public/index.html's raw
// source text (the truncate and header-guard pins below), so the lint
// requires a literal production `require(...)` — not one built from a
// resolved path variable — to prove the file imports real production code
// rather than only grepping it.
delete require.cache[require.resolve('../public/js/message-renderer.js')];
const MR = require('../public/js/message-renderer.js');
// The renderer's OWN API, before core/session-update-runs.js (below) extends MR: the physical-owner
// test runs message-renderer alone in its realm, so it is compared against this list.
const MR_OWN_KEYS = Object.keys(MR).sort();
// The automated session-update run renderer lives in its own core module, loaded right after
// message-renderer.js in both index.html files — require it the same way (it extends MR).
require('../public/js/core/session-update-runs.js');

const {
  SID, rec, buildFixture, makeCtx, domTurnKeysAndBadges, stringTurnKeysAndBadges, T4_EXPECTED,
} = require('./helpers/message-renderer-turns-fixtures');

test('physical renderer owner publishes the same API on distinct window and globalThis', () => {
  const fs = require('node:fs');
  assert.ok(fs.existsSync(path.join(__dirname, 'helpers/browser-owner.js')),
    'physical browser-owner execution must be available');
  const context = { window: {}, escHtml: globalThis.escHtml,
    MemdaMessageContract: require('../public/js/memda-message-contract'),
    CTMConversationTurnCards: require('../public/js/conversation-turn-cards.js'),
    CTMTurnSteps: require('../public/js/turn-step-model.js'),
  };
  const { files } = require('./helpers/browser-owner.js').runBrowserOwner(
    path.relative(require('../../../tools/logical-source').repoRoot(), path.join(__dirname, '..', 'public', 'js', 'message-renderer.js')).split(path.sep).join('/'), { context });
  assert.ok(files.length > 0);
  assert.equal(context.window.MR, context.MR);
  assert.notEqual(context.MR, MR, 'an independent browser realm owns its API');
  assert.deepEqual(Object.keys(context.MR).sort(), MR_OWN_KEYS, 'the physical owner alone exposes the same base renderer API');
  require('./helpers/browser-owner.js').runBrowserOwner(
    path.relative(require('../../../tools/logical-source').repoRoot(), path.join(__dirname, '..', 'public', 'js', 'core', 'session-update-runs.js'))
      .split(path.sep).join('/'), { context });
  assert.deepEqual(Object.keys(context.MR).sort(), Object.keys(MR).sort(), 'both realms execute the same existing extending companion');
  const imageText = '[Image #1] /tmp/images/example.png';
  assert.equal(context.MR.formatMsgText(imageText), MR.formatMsgText(imageText));
  assert.deepEqual(Object.getOwnPropertyDescriptor(context.window, 'MR'), {
    value: context.MR, writable: true, enumerable: true, configurable: true,
  });
});

// ── Fixture: ~30 records covering every kind/provenance + a setup group ──

test('buildTurns: setup group is a singleton, first, and holds pre-prompt items', () => {
  const turns = MR.buildTurns(buildFixture(), makeCtx());
  assert.equal(turns[0].type, 'setup');
  assert.equal(turns[0].key, 'setup:' + SID);
  assert.equal(turns.filter(t => t.type === 'setup').length, 1, 'exactly one setup group');
  assert.equal(turns[0].responses.length, 1);
  assert.equal(turns[0].activity, undefined, 'no activity bucket: tool calls are not conversation rows');
  assert.equal(turns[0].status, null, 'setup groups carry no status');
});

test('buildTurns: setup group is absent when it has no items', () => {
  const turns = MR.buildTurns([
    { kind: 'user_prompt', provenance: 'human', role: 'user', text: 'hi', turnId: 't1' },
  ], makeCtx({ latestTurnId: 't1' }));
  assert.equal(turns.length, 1);
  assert.equal(turns[0].type, 'turn');
});

test('buildTurns: buckets context/reasoning/responses correctly for turn 1', () => {
  const turns = MR.buildTurns(buildFixture(), makeCtx());
  const t1 = turns.find(t => t.key === 'turn:t1');
  assert.ok(t1, 'turn 1 exists');
  assert.equal(t1.context.length, 7, 'peer/task_notification/local_command/skill_load/compaction/interrupted/subagent');
  assert.equal(t1.reasoning.length, 2, 'one shown + one hidden');
  assert.equal(t1.responses.length, 2, 'assistant_progress + assistant_final');
  assert.equal(t1.status, 'answered');
});

test('buildTurns: context note labels are provenance-specific', () => {
  const turns = MR.buildTurns(buildFixture(), makeCtx());
  const t1 = turns.find(t => t.key === 'turn:t1');
  const labels = t1.context.map(r => MR.contextNoteLabel(r));
  assert.equal(labels[0], 'Message from teammate Bob');
  assert.equal(labels[1], 'Subagent finished: Subtask A done');
  assert.equal(labels[2], '/test');
  assert.equal(labels[3], 'Skill loaded: my-skill');
  assert.equal(labels[4], 'Context compacted');
  assert.equal(labels[5], 'Interrupted');
  assert.equal(labels[6], 'Subagent prompt');
});

test('buildTurns: harness_context label defaults to Notice', () => {
  const label = MR.contextNoteLabel({ provenance: 'harness_context', text: 'x' });
  assert.equal(label, 'Notice');
});

// skill_load label: the skill name is the LAST directory segment of the
// "Base directory for this skill:" path (a live superpowers skill lives at
// /Users/.../superpowers/6.4.1/skills/<name>), not the first (which was
// "Users"). A trailing SKILL.md filename (the shape the fixture at the top
// of this file uses) is stripped; a trailing slash is tolerated.
test('skill_load label uses the LAST path segment of the skill directory', () => {
  const live = MR.contextNoteLabel({
    provenance: 'skill_load',
    text: 'Base directory for this skill: /Users/example/.claude/plugins/cache/claude-plugins-official/superpowers/6.4.1/skills/systematic-debugging\n\n# Systematic Debugging',
  });
  assert.equal(live, 'Skill loaded: systematic-debugging');

  const withSkillMd = MR.contextNoteLabel({
    provenance: 'skill_load',
    text: 'Base directory for this skill: /Users/example/.claude/skills/ctm-perf/SKILL.md',
  });
  assert.equal(withSkillMd, 'Skill loaded: ctm-perf');

  const relativeSkillMd = MR.contextNoteLabel({
    provenance: 'skill_load',
    text: 'Base directory for this skill: my-skill/SKILL.md',
  });
  assert.equal(relativeSkillMd, 'Skill loaded: my-skill');

  const trailingSlash = MR.contextNoteLabel({
    provenance: 'skill_load',
    text: 'Base directory for this skill: /Users/example/.claude/skills/ctm-perf/',
  });
  assert.equal(trailingSlash, 'Skill loaded: ctm-perf');

  // Review fix: the old label code trimmed the captured path before
  // splitting; trailing whitespace (a CRLF-flavored envelope) must not end
  // up inside the name.
  const trailingWhitespace = MR.contextNoteLabel({
    provenance: 'skill_load',
    text: 'Base directory for this skill: /Users/example/.claude/skills/ctm-perf  \r',
  });
  assert.equal(trailingWhitespace, 'Skill loaded: ctm-perf');
});

// parseSkillBody feeds the Review-tab skill pill (MR.renderMessageHtml's
// 'skill-body' branch); it must use the SAME last-segment name as the
// conversation-view label above, so a ".../ctm-perf/SKILL.md" envelope reads
// "Skill loaded: ctm-perf", not "Skill loaded: SKILL.md".
test('parseSkillBody: skill name is the skill directory, never SKILL.md', () => {
  const withSkillMd = MR.parseSkillBody(
    'Base directory for this skill: /Users/example/.claude/skills/ctm-perf/SKILL.md\n\n# CTM perf',
  );
  assert.equal(withSkillMd.kind, 'skill-body');
  assert.equal(withSkillMd.skillName, 'ctm-perf');
  assert.equal(withSkillMd.skillPath, '/Users/example/.claude/skills/ctm-perf/SKILL.md');

  // Regression guard: a directory-shaped envelope (superpowers plugin cache)
  // keeps its last segment.
  const live = MR.parseSkillBody(
    'Base directory for this skill: /Users/example/.claude/plugins/cache/claude-plugins-official/superpowers/6.4.1/skills/systematic-debugging\n\n# Systematic Debugging',
  );
  assert.equal(live.skillName, 'systematic-debugging');
  assert.equal(live.skillPath, '/Users/example/.claude/plugins/cache/claude-plugins-official/superpowers/6.4.1/skills/systematic-debugging');

  // A relative ".../my-skill/SKILL.md" envelope reduces the same way.
  const relativeSkillMd = MR.parseSkillBody('Base directory for this skill: my-skill/SKILL.md');
  assert.equal(relativeSkillMd.skillName, 'my-skill');

  // No envelope marker → null, unchanged.
  assert.equal(MR.parseSkillBody('nothing here'), null);
});

// context-note card CSS hooks: renderContextNoteHtml already emits the same
// collapsible-card shape as .review-msg.skill-body (chevron + .msg-text +
// .expanded toggle), so app.css must hide the body until the header is
// clicked. These tests read public/css/app.css as text and pin both halves.
test('context-note card: app.css collapses .msg-text until .expanded, like skill-body/local-cmd', () => {
  const fs = require('fs');
  const css = fs.readFileSync(path.resolve(__dirname, '../public/css/app.css'), 'utf8');
  const flat = css.replace(/\s+/g, ' ');
  assert.match(
    flat,
    /\.review-msg\.context-note \.msg-text\s*{\s*display: none;/,
    'app.css must hide the context-note body by default (collapsed card)',
  );
  assert.match(
    flat,
    /\.review-msg\.context-note\.expanded \.msg-text\s*{\s*display: block;/,
    'app.css must show the context-note body once the card is expanded',
  );
  assert.match(
    flat,
    /\.review-msg\.context-note\.expanded \.thought-chevron\s*{\s*transform: rotate\(90deg\);/,
    'the chevron rotates when a context-note card is expanded',
  );
});

// Regression guard: the CSS above keys off these exact class names, so
// renderContextNoteHtml must keep emitting them (single collapsible card,
// chevron span, .msg-text body).
test('renderContextNoteHtml keeps the collapsible-card hook names the CSS keys off', () => {
  const html = MR.renderContextNoteHtml({
    kind: 'context_note', provenance: 'skill_load', role: 'user',
    text: 'Base directory for this skill: /Users/example/.claude/plugins/cache/claude-plugins-official/superpowers/6.4.1/skills/systematic-debugging\n\n# Systematic Debugging',
    timestamp: '2026-10-10T00:00:00.000Z',
  }, 3);
  assert.match(html, /class="review-msg subagent-prompt context-note"/);
  assert.match(html, /thought-chevron/);
  assert.match(html, /msg-text/);
  assert.match(html, /Skill loaded: systematic-debugging/, 'the fixed label reaches the rendered header');
});

// The peer label is presentation over the stored text plus the
// already-known provenance — a cross-session relay names its sender, a
// subagent hand-back says what it is, and an unattributed peer note no longer
// claims to come from "teammate teammate"/"teammate".
test('contextNoteLabel(peer): cross-session name, subagent hand-back, teammate, unattributed', () => {
  const peer = (text, metadata) => MR.contextNoteLabel({ provenance: 'peer', text, metadata });

  assert.equal(
    peer('Another Claude session sent a message:\n<agent-message from="a0000000000000001">\n[Subagent hand-back] body</agent-message>'),
    'Subagent report from a0000000000000001',
  );
  assert.equal(
    peer('<cross-session-message from="uds:/tmp/x.sock" from-name="tools-33" from-mode="prompting">hi</cross-session-message>'),
    'Message from tools-33',
  );
  assert.equal(peer('<agent-message from="Bob">hi</agent-message>'), 'Message from teammate Bob');
  assert.equal(peer('hello'), 'Message from another session');
  // The pre-existing metadata-driven shape keeps working (see the label test
  // above, which pins the same text through the fixture).
  assert.equal(
    peer('<agent-message from="Bob">status</agent-message>', { provenanceFrom: 'Bob' }),
    'Message from teammate Bob',
  );
});

// A hand-back with no recoverable sender still says what it is, and a
// non-hand-back <agent-message> is never mislabelled as a subagent report.
test('contextNoteLabel(peer): hand-back without a sender reads "Subagent report"', () => {
  assert.equal(
    MR.contextNoteLabel({ provenance: 'peer', text: '<agent-message>\n[Subagent hand-back] body</agent-message>' }),
    'Subagent report',
  );
  assert.equal(
    MR.contextNoteLabel({ provenance: 'peer', text: '<agent-message from="a1">[Subagent hand-back] done</agent-message>' }),
    'Subagent report from a1',
  );
});

// A peer note is the report the
// lead acted on, but a wall of open peer cards is what buried the owner's own
// prompts — every context note, peer included, renders collapsed until clicked.
test('renderContextNoteHtml: every context note renders collapsed', () => {
  const peer = MR.renderContextNoteHtml({ provenance: 'peer', text: 'report body' }, 0);
  assert.match(peer, /^<div class="review-msg subagent-prompt context-note" /);
  assert.doesNotMatch(peer, / expanded/, 'peer must render collapsed');

  for (const provenance of ['skill_load', 'task_notification', 'harness_context']) {
    const html = MR.renderContextNoteHtml({ provenance, text: 'x' }, 1);
    assert.doesNotMatch(html, / expanded/, provenance + ' must stay collapsed');
  }
});

// The phone stylesheet collapses context notes exactly like the
// desktop one (public/css/app.css:3079-3090) — phone = desktop parity.
test('phone app.css collapses .review-msg.context-note like the collapsed-row list', () => {
  const fs = require('fs');
  const css = fs.readFileSync(path.resolve(__dirname, '../public/m/app.css'), 'utf8');
  const flat = css.replace(/\s+/g, ' ');
  assert.match(
    flat,
    /\.detail-messages \.review-msg\.context-note \.msg-text\s*{\s*display: none;/,
    'phone app.css must hide the context-note body by default (collapsed card)',
  );
  assert.match(
    flat,
    /\.detail-messages \.review-msg\.context-note\.expanded \.msg-text\s*{\s*display: block;/,
    'phone app.css must show the context-note body once the card is expanded',
  );
  assert.match(
    flat,
    /\.detail-messages \.review-msg\.context-note\.expanded \.thought-chevron\s*{\s*transform: rotate\(90deg\);/,
    'the phone chevron rotates when a context-note card is expanded',
  );
});

// ── Status matrix: (runtimeLive × isLatest × responses>0 × importState) ──
test('buildTurns: status matrix — every combination matches its expected status', () => {
  const base = (overrides) => Object.assign({
    kind: 'user_prompt', provenance: 'human', role: 'user', text: 'hi', turnId: 't1',
  }, overrides);
  const withResponse = (records) => records.concat([
    { kind: 'assistant_final', role: 'assistant', text: 'ok', turnId: 't1' },
  ]);

  // latest=true, live=true, hasResponse=false → running (live wins over unanswered)
  assert.equal(MR.buildTurns([base()], makeCtx({ runtimeLive: true, latestTurnId: 't1' }))[0].status, 'running');
  // latest=true, live=true, hasResponse=true → running (live wins over answered)
  assert.equal(MR.buildTurns(withResponse([base()]), makeCtx({ runtimeLive: true, latestTurnId: 't1' }))[0].status, 'running');
  // latest=true, live=false, hasResponse=false → unanswered
  assert.equal(MR.buildTurns([base()], makeCtx({ runtimeLive: false, latestTurnId: 't1' }))[0].status, 'unanswered');
  // latest=true, live=false, hasResponse=true → answered
  assert.equal(MR.buildTurns(withResponse([base()]), makeCtx({ runtimeLive: false, latestTurnId: 't1' }))[0].status, 'answered');
  // latest=false, hasResponse=true → answered (regardless of live/importState)
  assert.equal(MR.buildTurns(withResponse([base()]), makeCtx({ runtimeLive: false, latestTurnId: 'other' }))[0].status, 'answered');
  assert.equal(MR.buildTurns(withResponse([base()]), makeCtx({ runtimeLive: true, latestTurnId: 'other' }))[0].status, 'answered');
  // latest=false, hasResponse=false, importState=in_sync → no_record/provider_dropped
  {
    const t = MR.buildTurns([base()], makeCtx({ runtimeLive: false, latestTurnId: 'other', importState: 'in_sync' }))[0];
    assert.equal(t.status, 'no_record');
    assert.equal(t.noRecordReason, 'provider_dropped');
  }
  // latest=false, hasResponse=false, importState=store_behind → no_record/import_gap
  {
    const t = MR.buildTurns([base()], makeCtx({ runtimeLive: false, latestTurnId: 'other', importState: 'store_behind' }))[0];
    assert.equal(t.status, 'no_record');
    assert.equal(t.noRecordReason, 'import_gap');
  }
});

// The matrix above only ever varied
// `assistant_final`. The "answered" axis is not "has a FINAL response", it is
// "the agent produced ANYTHING on its side". These rows used to read
// `no_record`/`unanswered` — an affirmative "the provider recorded no response"
// on a Codex turn whose own meta row said "3 details"/"Thinking". The
// expectations below are changed DELIBERATELY: `no_record` is now reserved for
// a promptful turn with NO assistant-side child at all.
test('buildTurns: status matrix — reasoning-only turns are ANSWERED, not no_record', () => {
  const prompt = () => ({
    kind: 'user_prompt', provenance: 'human', role: 'user', text: 'hi', turnId: 't1',
  });
  const reasoningOnly = [prompt(), {
    kind: 'assistant_reasoning', role: 'assistant', text: 'Working through it', turnId: 't1',
  }];
  const contextOnly = [prompt(), {
    kind: 'context_note', provenance: 'harness_context', role: 'user', text: 'Notice', turnId: 't1',
  }];

  for (const [label, records] of [['reasoning', reasoningOnly]]) {
    const notLatest = MR.buildTurns(records, makeCtx({ runtimeLive: false, latestTurnId: 'other' }))[0];
    assert.equal(notLatest.status, 'answered', `${label}-only, not latest → answered (was no_record)`);
    assert.equal(notLatest.noRecordReason, null);
    const latest = MR.buildTurns(records, makeCtx({ runtimeLive: false, latestTurnId: 't1' }))[0];
    assert.equal(latest.status, 'answered', `${label}-only, latest, not live → answered (was unanswered)`);
    // Live still wins over answered — that precedence is unchanged.
    assert.equal(MR.buildTurns(records, makeCtx({ runtimeLive: true, latestTurnId: 't1' }))[0].status, 'running');
  }

  // A context note is on the USER's side of the turn, so it is NOT an answer:
  // `no_record` still holds, and this is what keeps the rule honest.
  const contextTurn = MR.buildTurns(contextOnly, makeCtx({ runtimeLive: false, latestTurnId: 'other' }))[0];
  assert.equal(contextTurn.status, 'no_record');
  assert.equal(contextTurn.noRecordReason, 'provider_dropped');
});

test('buildTurns: "no response yet" never appears on a setup group or a non-latest turn', () => {
  const records = [
    { kind: 'context_note', provenance: 'harness_context', role: 'user', text: 'setup note', turnId: 'setup' },
    { kind: 'user_prompt', provenance: 'human', role: 'user', text: 'first', turnId: 't1' },
    { kind: 'user_prompt', provenance: 'human', role: 'user', text: 'second', turnId: 't2' },
  ];
  const turns = MR.buildTurns(records, makeCtx({ runtimeLive: false, latestTurnId: 't2' }));
  const setup = turns.find(t => t.type === 'setup');
  const t1 = turns.find(t => t.key === 'turn:t1');
  const t2 = turns.find(t => t.key === 'turn:t2');
  assert.equal(setup.status, null);
  assert.equal(t1.status, 'no_record', 'non-latest, no response');
  assert.equal(t2.status, 'unanswered', 'latest, no response, not live');
  const setupHtml = MR.renderReviewTurn(setup);
  const t1Html = MR.renderReviewTurn(t1);
  assert.doesNotMatch(setupHtml, /No response yet/);
  assert.doesNotMatch(t1Html, /No response yet/);
  assert.match(MR.renderReviewTurn(t2), /No response yet/);
});

// ── Review string path: badge text assertions ──
test('renderReviewTurn: badge vocabulary — Running', () => {
  const turns = MR.buildTurns(buildFixture(), makeCtx());
  const t2 = turns.find(t => t.key === 'turn:t2');
  const html = MR.renderReviewTurn(t2);
  assert.match(html, />Running</);
});

test('renderReviewTurn: badge vocabulary — N details, Thinking N (M hidden), no reply count', () => {
  const turns = MR.buildTurns(buildFixture(), makeCtx());
  const t1 = turns.find(t => t.key === 'turn:t1');
  const html = MR.renderReviewTurn(t1);
  assert.doesNotMatch(html, /repl(y|ies)/, '"N replies" is gone');
  assert.match(html, />7 details</, 'context(7); tool activity is not a detail');
  assert.match(html, /Thinking/);
  assert.match(html, /1 \(1 hidden\)/, 'one shown reasoning pill, one hidden');
});

test('renderReviewTurn: badge vocabulary — No response recorded with reason tooltip', () => {
  const records = [
    { kind: 'user_prompt', provenance: 'human', role: 'user', text: 'a', turnId: 't1' },
    { kind: 'user_prompt', provenance: 'human', role: 'user', text: 'b', turnId: 't2' },
  ];
  const droppedTurns = MR.buildTurns(records, makeCtx({ runtimeLive: false, latestTurnId: 't2', importState: 'in_sync' }));
  const droppedHtml = MR.renderReviewTurn(droppedTurns.find(t => t.key === 'turn:t1'));
  assert.match(droppedHtml, /No response recorded/);
  assert.match(droppedHtml, /title="The provider recorded no response for this turn"/);

  const gapTurns = MR.buildTurns(records, makeCtx({ runtimeLive: false, latestTurnId: 't2', importState: 'store_behind' }));
  const gapHtml = MR.renderReviewTurn(gapTurns.find(t => t.key === 'turn:t1'));
  assert.match(gapHtml, /title="The transcript import is behind the store"/);
});

test('renderReviewTurn: reasoning_hidden pill has the hidden copy and no expand affordance', () => {
  const turns = MR.buildTurns([
    { kind: 'user_prompt', provenance: 'human', role: 'user', text: 'a', turnId: 't1' },
    { kind: 'reasoning_hidden', role: 'assistant', text: '', turnId: 't1' },
  ], makeCtx({ latestTurnId: 't1' }));
  const html = MR.renderReviewTurn(turns[0]);
  assert.match(html, /Reasoning hidden by the model/);
  assert.match(html, /class="review-msg thinking-block encrypted"/);
  assert.doesNotMatch(html, /role="button"[^>]*data-step-kind="reasoning" data-step-role[^>]*>\s*<div class="msg-header">\s*<span class="msg-role">Thinking/, 'the hidden variant is not the expandable card markup');
});

// ── parity: string path vs DOM path ──

test('parity: turn keys, badge text, and body child counts are LITERAL and match on both the DOM and string paths', () => {
  const turns = MR.buildTurns(buildFixture(), makeCtx());
  assert.equal(turns.length, T4_EXPECTED.length, 'fixture produces exactly setup + t1 + t2, no more, no fewer');
  T4_EXPECTED.forEach((expected, i) => {
    const turn = turns[i];
    assert.equal(turn.key, expected.key, `buildTurns turn ${i} key`);
    assert.equal(turn.context.length, expected.context, `buildTurns turn ${i} context count`);
    assert.equal(turn.reasoning.length, expected.reasoning, `buildTurns turn ${i} reasoning count`);
    assert.equal(turn.responses.length, expected.responses, `buildTurns turn ${i} responses count`);
  });

  const domResult = domTurnKeysAndBadges(turns);
  T4_EXPECTED.forEach((expected, i) => {
    assert.equal(domResult[i].key, expected.key, `DOM path turn ${i} key`);
    assert.equal(domResult[i].metaText, expected.metaText, `DOM path turn ${i} badge text`);
    assert.equal(domResult[i].bodyChildCount, expected.bodyChildCount, `DOM path turn ${i} rendered body child count`);
  });

  const stringResult = stringTurnKeysAndBadges(turns);
  T4_EXPECTED.forEach((expected, i) => {
    assert.equal(stringResult[i].key, expected.key, `string path turn ${i} key`);
    assert.equal(stringResult[i].metaText, expected.metaText, `string path turn ${i} badge text`);
    assert.equal(stringResult[i].bodyChildCount, expected.bodyChildCount, `string path turn ${i} rendered body child count`);
  });
});

// ────────────────────────────────────────────────────────────────────
// index.html's selectTruncatePoint reads data-msg-idx as the PAGE-GLOBAL
// index and POSTs it as cutFromMsgIndex — a per-turn/per-response-run
// counter that restarts at 0 would make "cut from here" truncate every
// session from message 0. Every card's data-msg-idx must be the record's
// own position in the page array passed to buildTurns.
test('data-msg-idx carries each record\'s page-global index — never restarts at 0 per turn', () => {
  const records = [
    { kind: 'user_prompt', provenance: 'human', role: 'user', turnId: 't1', text: 'A' },
    { kind: 'assistant_final', role: 'assistant', turnId: 't1', text: 'A reply 1' },
    { kind: 'assistant_final', role: 'assistant', turnId: 't1', text: 'A reply 2' },
    { kind: 'user_prompt', provenance: 'human', role: 'user', turnId: 't2', text: 'B' },
    { kind: 'assistant_final', role: 'assistant', turnId: 't2', text: 'B reply' },
    { kind: 'user_prompt', provenance: 'human', role: 'user', turnId: 't3', text: 'C' },
  ];
  const turns = MR.buildTurns(records, { runtimeLive: false, latestTurnId: 't3', importState: 'in_sync', sessionId: 's1' });
  assert.equal(turns.length, 3);

  const msgIdxSequence = (html) => Array.from(html.matchAll(/data-msg-idx="(\d+)"/g)).map((m) => Number(m[1]));

  const t1Html = MR.renderReviewTurn(turns[0]);
  // prompt card (idx 0), then its two responses (idx 1, idx 2) — in order,
  // never [0, 0] / [0, 1] as a per-turn counter would produce.
  assert.deepEqual(msgIdxSequence(t1Html), [0, 1, 2]);

  const t2Html = MR.renderReviewTurn(turns[1]);
  // turn 2's prompt is page index 3, NOT 0 — this is the exact regression:
  // a per-turn/per-run counter restarting at 0 here is what broke
  // cutFromMsgIndex for every turn after the first.
  assert.deepEqual(msgIdxSequence(t2Html), [3, 4]);

  const t3Html = MR.renderReviewTurn(turns[2]);
  assert.deepEqual(msgIdxSequence(t3Html), [5]);
});

// ────────────────────────────────────────────────────────────────────
// public/index.html's _loadOlderReviewMessages calls MR.buildTurns(page.
// messages, ctx) with ONLY the newly-fetched OLDER page — a page-relative
// 0..n-1 stamp would COLLIDE with the already-rendered newer page's own
// 0..m-1 range. server.js's apiTruncateSession resolves cutFromMsgIndex
// against the full, absolutely-ordered session message list, and
// lib/session-messages-page.js already stamps that exact absolute position
// on every row it returns as `historyIndex` (`start + index`, the same
// field lib/conversation-read-protocol.js's page-boundary code reads). Use
// it instead of the page-relative array position whenever a record carries
// one.
test('data-msg-idx prefers a record\'s server-provided historyIndex over its page-relative position (older-page load)', () => {
  // Simulates the SECOND buildTurns call _loadOlderReviewMessages makes,
  // fetching an OLDER page in isolation — page-relative positions 0..1
  // here would collide with the FIRST (newer) page's own 0..1 range.
  const olderPageRecords = [
    { kind: 'user_prompt', provenance: 'human', role: 'user', turnId: 'older-t1', text: 'older A', historyIndex: 40 },
    { kind: 'assistant_final', role: 'assistant', turnId: 'older-t1', text: 'older A reply', historyIndex: 41 },
  ];
  const olderTurns = MR.buildTurns(olderPageRecords, { runtimeLive: false, latestTurnId: null, importState: 'in_sync', sessionId: 's1' });
  const msgIdxSequence = (html) => Array.from(html.matchAll(/data-msg-idx="(\d+)"/g)).map((m) => Number(m[1]));
  assert.deepEqual(msgIdxSequence(MR.renderReviewTurn(olderTurns[0])), [40, 41], 'absolute historyIndex used, not the page-relative [0, 1]');

  // A record with no historyIndex (e.g. a kind-less live-tail event, which
  // has no page to be relative to) still falls back to its position in the
  // array passed to buildTurns.
  const kindLessRecords = [
    { kind: 'user_prompt', provenance: 'human', role: 'user', turnId: 'kl-t1', text: 'no index here' },
    { kind: 'assistant_final', role: 'assistant', turnId: 'kl-t1', text: 'reply' },
  ];
  const kindLessTurns = MR.buildTurns(kindLessRecords, { runtimeLive: false, latestTurnId: null, importState: 'in_sync', sessionId: 's1' });
  assert.deepEqual(msgIdxSequence(MR.renderReviewTurn(kindLessTurns[0])), [0, 1], 'falls back to the page-relative position when historyIndex is absent');
});

// ────────────────────────────────────────────────────────────────────
// A page cut mid-turn (turnContinuation.partial) can hand buildTurns a
// turn whose FIRST item is an assistant_final with a turnId but no
// user_prompt for that turnId anywhere on the page. Both render paths must
// say "Prompt unavailable" — never an empty "You" card, and
// never a status badge (the turn has no prompt to derive status from).
test('a turn with no prompt record (older page cut mid-turn) renders "Prompt unavailable", no You, no badge', () => {
  const records = [
    { kind: 'assistant_final', role: 'assistant', turnId: 'X', text: 'the tail of a truncated turn' },
  ];
  const turns = MR.buildTurns(records, makeCtx({ runtimeLive: false, latestTurnId: 'other', sessionId: SID }));
  assert.equal(turns.length, 1, 'exactly one turn — no setup group, no synthesized prompt');
  const turn = turns[0];
  assert.equal(turn.key, 'turn:X');
  assert.equal(turn.status, null, 'a promptless turn carries no status');

  const html = MR.renderReviewTurn(turn);
  assert.match(html, /Prompt unavailable/, 'the placeholder header text');
  assert.doesNotMatch(html, /Continued turn/, 'no "Continued turn" header');
  assert.match(html, /class="prompt-turn-prompt-unavailable"/, 'placeholder header class');
  assert.doesNotMatch(html, />You</, 'no "You" role label for a turn with no prompt record');
  const metaMatch = /<div class="prompt-turn-meta">([\s\S]*?)<\/div>/.exec(html);
  assert.equal((metaMatch ? metaMatch[1] : '').trim(), '', 'no status badge in the meta row');

  const el = MR.createConversationTurn(turn, { expanded: false });
  assert.match(el.querySelector('.prompt-turn-head-main').textContent, /Prompt unavailable/);
  assert.doesNotMatch(el.querySelector('.prompt-turn-head-main').textContent, /You/);
  assert.equal((el.querySelector('.prompt-turn-meta').textContent || '').trim(), '', 'DOM path: no status badge either');
});

// End-to-end truncate: a v2 page record's `msgIdx` is
// a SESSION ORDINAL over the durable store; the server resolves a cut point
// against the full JSONL timeline. The two can never be equal (the store
// synthesizes and drops rows), so the card has to carry the store identity.
test('truncate identity: a prompt card emits its record stableKey', () => {
  const turns = MR.buildTurns(buildFixture(), makeCtx());
  const t1 = turns.find(t => t.key === 'turn:t1');
  const html = MR.renderReviewTurn(t1);
  assert.match(html, /data-stable-key="t1"/,
    'the prompt card must publish the record stableKey the server can resolve');
  assert.match(html, /data-msg-idx="/,
    'data-msg-idx stays for kind-less/legacy records with no store row');
});

test('truncate identity: a record with no stableKey emits no data-stable-key', () => {
  const turns = MR.buildTurns([
    rec({ kind: 'user_prompt', provenance: 'human', role: 'user', text: 'legacy', turnId: 'legacy' }),
  ], makeCtx({ latestTurnId: null, runtimeLive: false }));
  const html = MR.renderReviewTurn(turns[0]);
  assert.doesNotMatch(html, /data-stable-key=/,
    'an empty identity attribute would make the scan loop match every card');
});

test('index.html contract: selectTruncatePoint keys on the turn card\'s stableKey and doTruncate sends it', () => {
  const fs = require('fs');
  const html = fs.readFileSync(path.resolve(__dirname, '../public/index.html'), 'utf8');

  const selStart = html.indexOf('function selectTruncatePoint(headerEl) {');
  assert.ok(selStart >= 0, 'selectTruncatePoint must exist');
  const sel = html.slice(selStart, html.indexOf('\nfunction cancelTruncate', selStart));
  assert.match(sel, /msgEl\.dataset\.messageId/, 'the clicked turn card\'s store identity (MR.createConversationTurn stamps it) is captured');
  assert.match(sel, /_truncateState\.stableKey = cutStableKey/, 'and stored on the truncate state');
  assert.match(sel, /item\.dataset\.messageId === cutStableKey/, 'the marker/scan loop keys on the stableKey');

  const doStart = html.indexOf('async function doTruncate() {');
  assert.ok(doStart >= 0, 'doTruncate must exist');
  const doFn = html.slice(doStart, doStart + 2000);
  assert.match(doFn, /cutFromMsgIndex: cutMsgIdx, stableKey/,
    'the POST body carries stableKey so the server resolves by identity');
});

// The server's 409 truncate_requires_stable_key response
// carries a human-readable `message` explaining WHY it refused (see
// lib/conversation-store-v2.js's truncateStableKeyRefusal) alongside the
// machine-readable `error` code, but doTruncate's toast dropped `message`
// and showed only the bare code ("Truncate failed: truncate_requires_stable_key").
test('index.html contract: doTruncate shows the server\'s message when present, not just the error code', () => {
  const fs = require('fs');
  const html = fs.readFileSync(path.resolve(__dirname, '../public/index.html'), 'utf8');

  const doStart = html.indexOf('async function doTruncate() {');
  assert.ok(doStart >= 0, 'doTruncate must exist');
  const doFn = html.slice(doStart, doStart + 2000);
  assert.match(doFn, /toast\('Truncate failed: '\s*\+\s*\(data\.message\s*\|\|\s*data\.error\)/,
    'the toast must prefer data.message (the 409\'s explanation) over the bare data.error code');
});

// Tool calls are not conversation rows: a record that
// still carries the retired activity_summary kind is ignored by the turn
// builder, never bucketed, never counted as a detail.
test('buildTurns: a retired activity_summary record is ignored entirely', () => {
  const turns = MR.buildTurns([
    rec({ kind: 'user_prompt', provenance: 'human', role: 'user', text: 'go', turnId: 'a1', stableKey: 'a1' }),
    rec({ kind: 'activity_summary', role: 'assistant', text: '3 tool calls: Read x3', turnId: 'a1' }),
    rec({ kind: 'assistant_final', role: 'assistant', text: 'done', turnId: 'a1' }),
  ], makeCtx({ latestTurnId: null, runtimeLive: false }));
  assert.equal(turns[0].responses.length, 1);
  assert.equal(turns[0].activity, undefined);
  const html = MR.renderReviewTurn(turns[0]);
  assert.doesNotMatch(html, /detail<\/span>|tool call/);
});

test('badges: a two-response turn shows no reply count', () => {
  const turns = MR.buildTurns([
    rec({ kind: 'user_prompt', provenance: 'human', role: 'user', text: 'go', turnId: 'a2', stableKey: 'a2' }),
    rec({ kind: 'assistant_final', role: 'assistant', text: 'one', turnId: 'a2' }),
    rec({ kind: 'assistant_final', role: 'assistant', text: 'two', turnId: 'a2' }),
  ], makeCtx({ latestTurnId: null, runtimeLive: false }));
  assert.doesNotMatch(MR.renderReviewTurn(turns[0]), /repl(y|ies)/);
});

// Real-browser evidence (conversation-layout.spec.js:328): a Claude turn with
// three tool cards, two user-side tool rows and ONE prose answer badged itself
// "6 replies". The durable ladder keeps tool rows out of the store entirely;
// the live/kind-less path does not, so the badge has to.
test('badges: live tool cards and user-side rows never produce a reply count', () => {
  const live = (text, role) => ({ role: role || 'assistant', text, timestamp: '2026-05-14T00:00:00Z' });
  const turns = MR.buildTurns([
    rec({ kind: 'user_prompt', provenance: 'human', role: 'user', text: 'continue', turnId: 'tl', stableKey: 'tl' }),
    Object.assign(live('[Tool: Bash]'), { turnId: 'tl' }),
    Object.assign(live('<local-command-stdout>made the files</local-command-stdout>', 'user'), { turnId: 'tl' }),
    Object.assign(live('[Tool: Read]'), { turnId: 'tl' }),
    Object.assign(live('### Result\n- [Screenshot](./x.png)', 'user'), { turnId: 'tl' }),
    Object.assign(live('[Tool: TaskUpdate]'), { turnId: 'tl' }),
    Object.assign(live('Diagnosis from reading the existing tokens.'), { turnId: 'tl' }),
  ], makeCtx({ latestTurnId: null, runtimeLive: false }));

  const turn = turns.find(t => t.key === 'turn:tl');
  assert.ok(turn.responses.length > 1,
    'the live path buckets tool cards and user-side rows into responses alongside the answer');
  const html = MR.renderReviewTurn(turn);
  assert.doesNotMatch(html, /[0-9]+ repl(y|ies)/);
});

// Real-browser evidence (conversation-layout.spec.js:913): selecting prompt
// text must never toggle the turn. The Conversation path already routed every
// header click through MR.shouldIgnorePromptTurnHeaderToggle; Review used only
// the prompt-text clause, so a selection ending elsewhere in the header still
// collapsed the turn.
test('selection guard: Review and Conversation share ONE header-toggle guard', () => {
  const fs = require('fs');
  const html = fs.readFileSync(path.resolve(__dirname, '../public/index.html'), 'utf8');
  // Review has no header-toggle handler of its own any more: its cards are MR.createConversationTurn
  // nodes, wired by MR's _wirePromptTurnHeader, which calls the shared guard.
  assert.doesNotMatch(html, /closest\('#review-messages \.prompt-turn-header'\)[\s\S]{0,200}togglePromptTurn/,
    'index.html must not carry a second (Review-only) header toggle');
  const mrSource = readLogicalSource(path.join(__dirname, '..', 'public', 'js', 'message-renderer.js'));
  const wire = mrSource.slice(mrSource.indexOf('function _wirePromptTurnHeader('), mrSource.indexOf('function _looksLikeTurn('));
  assert.match(wire, /MR\.shouldIgnorePromptTurnHeaderToggle\(ev, header\)/,
    'the one wired handler uses the shared guard');

  // And the guard itself really refuses a toggle while a selection is live
  // anywhere inside the header, not only over the prompt text — but ONLY when
  // the toggle would COLLAPSE an already-expanded turn. Real-browser evidence
  // (conversation-layout.spec.js:923): Review never explicitly expands a
  // turn before the user's first click, and it never clears a stale
  // selection either — an unconditional guard made "click to expand" dead on
  // arrival. Expanding a collapsed turn is always safe and must never be
  // suppressed by a selection; only collapsing an expanded one is guarded.
  function turnWithHeader(expanded) {
    const turn = makeElement('div');
    turn.className = 'prompt-turn' + (expanded ? ' expanded' : '');
    const header = makeElement('div');
    header.className = 'prompt-turn-header';
    header.contains = node => node === header || (header.children || []).includes(node);
    turn.appendChild(header);
    const meta = makeElement('div');
    meta.className = 'prompt-turn-meta';
    header.appendChild(meta);
    const text = makeElement('div');
    text.className = 'msg-text';
    header.appendChild(text);
    return { turn, header, meta };
  }

  const prior = globalThis.window.getSelection;
  globalThis.window.getSelection = () => ({
    isCollapsed: false, toString: () => 'selected words',
  });
  try {
    const expandedCase = turnWithHeader(true);
    globalThis.window.getSelection = () => ({
      isCollapsed: false, toString: () => 'selected words',
      anchorNode: expandedCase.meta, focusNode: expandedCase.meta,
    });
    assert.equal(MR.shouldIgnorePromptTurnHeaderToggle({ target: expandedCase.meta }, expandedCase.header), true,
      'a live selection inside an EXPANDED turn\'s header suppresses the collapse');
    globalThis.window.getSelection = () => ({ isCollapsed: true, toString: () => '' });
    assert.equal(MR.shouldIgnorePromptTurnHeaderToggle({ target: expandedCase.meta }, expandedCase.header), false,
      'a plain click still toggles');

    const collapsedCase = turnWithHeader(false);
    globalThis.window.getSelection = () => ({
      isCollapsed: false, toString: () => 'selected words',
      anchorNode: collapsedCase.meta, focusNode: collapsedCase.meta,
    });
    assert.equal(MR.shouldIgnorePromptTurnHeaderToggle({ target: collapsedCase.meta }, collapsedCase.header), false,
      'a live selection inside a COLLAPSED turn\'s header must NOT block expanding it');
  } finally {
    globalThis.window.getSelection = prior;
  }
});

// ── Conversation-view turn-addressed history ────────────────────────
// A turn whose prompt record renders to null must never leave an empty header.
function _turnWithPrompt(prompt) {
  const turns = MR.buildTurns([
    Object.assign({ kind: 'user_prompt', role: 'user', provenance: 'human', turnId: 'H1', id: 'p-h1' }, prompt),
    { kind: 'assistant_final', role: 'assistant', turnId: 'H1', text: 'an answer' },
  ], makeCtx({ runtimeLive: false, latestTurnId: 'other' }));
  const turn = turns.find(t => t.type !== 'setup');
  // A non-prompt kind never becomes a turn's prompt through buildTurns; force it for the
  // system-only classification case.
  if (prompt.kind && prompt.kind !== 'user_prompt') turn.prompt = Object.assign({}, turn.prompt || {}, prompt, { role: 'user' });
  return turn;
}

test('a turn whose prompt renders to null still has a non-empty header', () => {
  const turn = _turnWithPrompt({ text: '' });
  const el = MR.createConversationTurn(turn, { expanded: false, sessionId: SID });
  const text = el.querySelector('.prompt-turn-head-main').textContent;
  assert.notEqual(String(text).trim(), '', 'header must not be empty');
  assert.match(text, /Prompt unavailable/);
});

// The beacon: conversation_card_headerless_total{reason} is recorded (client-diag channel)
// each time the prompt node is null; the header itself is unchanged (observe only).
test('headerless-card beacon records the reason for each null-prompt branch', () => {
  const sent = [];
  const priorSend = globalThis._sendClientDiagBeacon;
  // Force the null-render site: which prompt shapes reach it naturally is renderer-internal;
  // this test pins only the reason classification recorded at that site.
  const priorRender = MR.renderConversationEvent;
  MR.renderConversationEvent = () => null;
  globalThis._sendClientDiagBeacon = (id, event, details) => sent.push({ id, event, details });
  try {
    const cases = [
      ['render-null', { text: '' }],
      ['role-not-in-roles', { role: 'bogus', text: 'hello' }],
      ['system-only', { kind: 'context_note', provenance: 'peer', text: 'peer relay' }],
      ['no-meaningful-markdown', { text: '---' }],
    ];
    for (const [reason, prompt] of cases) {
      const turn = _turnWithPrompt(prompt);
      turn.key = `turn:beacon-case-${reason}`;
      const before = sent.length;
      MR.createConversationTurn(turn, { expanded: false, sessionId: SID });
      assert.equal(sent.length, before + 1, `${reason}: exactly one beacon`);
      MR.createConversationTurn(turn, { expanded: false, sessionId: SID });
      assert.equal(sent.length, before + 1, `${reason}: a re-mint of the same turn does not beacon again`);
      const last = sent[sent.length - 1];
      assert.equal(last.id, SID);
      assert.equal(last.event, 'conversation_card_headerless_total');
      assert.equal(last.details.reason, reason);
    }
    assert.ok(MR.headerlessCounts['render-null'] >= 1);
  } finally {
    MR.renderConversationEvent = priorRender;
    if (priorSend === undefined) delete globalThis._sendClientDiagBeacon;
    else globalThis._sendClientDiagBeacon = priorSend;
  }
});

// ── Conversation-view turn-addressed history: one builder over contract-v4 TurnRecords ──────
// MR.buildTurns(TurnRecord[]) -> MR.createConversationTurn(turn) is the Conversation tab's ONE
// turn-building path; the row form above stays for the Review page.

function v4Turn(overrides) {
  return Object.assign({
    turnId: 'T1', ordinal: 3, kind: 'human', firstPositionKey: '00003|a', cursor: '00003|a|T1|2',
    startedAtMs: 1000, endedAtMs: 1000, rowCount: 3, byteCount: 30,
    prompt: { stableKey: 'p1', text: 'do the thing', createdAtMs: 1000, provenance: 'human' },
    entries: [
      { kind: 'answer', stableKeys: ['a1'], text: 'Done.', createdAtMs: 1001, final: true, hiddenReasoningCount: 0 },
    ],
  }, overrides);
}

const v4Ctx = (overrides) => makeCtx(Object.assign({ runtimeLive: false, latestTurnId: 'other', sessionId: SID }, overrides));

test('v4: buildTurns accepts TurnRecords, keeps record order (a setup turn is not unshifted) and merges answer chunks', () => {
  const turns = MR.buildTurns([
    v4Turn({ turnId: 'H0', ordinal: 0 }),
    v4Turn({ turnId: 'setup', ordinal: 1, kind: 'setup', prompt: undefined, entries: [
      { kind: 'context_note', stableKey: 'n1', provenance: 'harness_context', text: 'setup note', createdAtMs: 5 },
    ] }),
    v4Turn({ turnId: 'H2', ordinal: 2, entries: [
      { kind: 'answer', stableKeys: ['x', 'y'], text: 'part one', createdAtMs: 10, final: false, hiddenReasoningCount: 1 },
      { kind: 'answer', stableKeys: ['z'], text: 'part two', createdAtMs: 11, final: true, hiddenReasoningCount: 2 },
      { kind: 'assistant_reasoning', stableKey: 'r1', text: 'thought', createdAtMs: 12 },
    ] }),
  ], v4Ctx());
  assert.deepEqual(turns.map(t => [t.key, t.type, t.kind]), [
    ['turn:H0', 'turn', 'human'], ['turn:setup', 'setup', 'setup'], ['turn:H2', 'turn', 'human'],
  ], 'record order is the index order: setup renders where the index put it');
  const h2 = turns[2];
  assert.equal(h2.responses.length, 1, 'consecutive answer entries are chunks of ONE answer');
  assert.equal(h2.responses[0].text, 'part one\n\npart two', 'one continuous body, no seam');
  assert.equal(h2.responses[0].stableKey, 'x', 'identified by the first row of the run');
  assert.equal(h2.responses[0].final, true);
  assert.equal(h2.hiddenReasoningCount, 3);
  assert.equal(h2.reasoning.length, 1);
});

test('v4: header — a live answer that beat its prompt row says "Prompt unavailable" with a pending beacon', () => {
  const sent = [];
  const priorSend = globalThis._sendClientDiagBeacon;
  globalThis._sendClientDiagBeacon = (id, event, details) => sent.push({ id, event, details });
  try {
    const pending = MR.buildTurns([v4Turn({ prompt: undefined, provisional: true })], v4Ctx())[0];
    const el = MR.createConversationTurn(pending, { expanded: false, ctx: v4Ctx() });
    const head = el.querySelector('.prompt-turn-head-main').textContent;
    assert.match(head, /Prompt unavailable/);
    assert.match(head, /#3/, 'the turn ordinal identifies the card');
    assert.doesNotMatch(head, /Continued turn/);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].event, 'conversation_card_headerless_total');
    assert.equal(sent[0].details.reason, 'prompt-pending', 'a live answer that beat its prompt row is not a real loss');
    assert.equal(sent[0].id, SID, 'the beacon takes the session id from opts.ctx');
  } finally {
    if (priorSend === undefined) delete globalThis._sendClientDiagBeacon;
    else globalThis._sendClientDiagBeacon = priorSend;
  }
});

test('v4: a turn the server knows has no prompt row reads "Context · <first note label>" with its ordinal, no beacon', () => {
  const sent = [];
  const priorSend = globalThis._sendClientDiagBeacon;
  globalThis._sendClientDiagBeacon = (id, event, details) => sent.push({ id, event, details });
  try {
    const turn = MR.buildTurns([v4Turn({ prompt: undefined, entries: [
      { kind: 'context_note', stableKey: 'sn', provenance: 'subagent', text: 'You are a subagent.', createdAtMs: 5 },
    ] })], v4Ctx())[0];
    const el = MR.createConversationTurn(turn, { expanded: false, sessionId: SID });
    const head = el.querySelector('.prompt-turn-head-main');
    assert.equal(head.textContent, 'Context · Subagent prompt · #3');
    assert.doesNotMatch(head.textContent, /Prompt unavailable/);
    assert.equal(sent.length, 0, 'not a lost prompt: no headerless beacon');
    const bare = MR.buildTurns([v4Turn({ prompt: undefined, entries: [] })], v4Ctx())[0];
    assert.equal(MR.createConversationTurn(bare, { sessionId: SID }).querySelector('.prompt-turn-head-main').textContent, 'Context · #3');
  } finally {
    if (priorSend === undefined) delete globalThis._sendClientDiagBeacon;
    else globalThis._sendClientDiagBeacon = priorSend;
  }
});

test('v4: an automatic compaction inside a human turn renders in place as an inline divider; the prompt card stays', () => {
  const stamp = Date.parse('2026-09-20T10:20:00.000Z');
  const turn = MR.buildTurns([v4Turn({
    turnId: 'H12', ordinal: 12, kind: 'human',
    prompt: { stableKey: 'hp', text: 'do a deep dive', createdAtMs: stamp, provenance: 'human' },
    entries: [
      { kind: 'answer', stableKeys: ['a1'], text: 'Working on it.', createdAtMs: stamp + 1, final: false, hiddenReasoningCount: 0 },
      { kind: 'assistant_context_summary', stableKey: 'cs', text: '## Summary\n\n- kept **this**', truncated: true, createdAtMs: stamp + 2 },
      { kind: 'answer', stableKeys: ['a2'], text: 'Done after compaction.', createdAtMs: stamp + 3, final: true, hiddenReasoningCount: 0 },
    ],
  })], v4Ctx())[0];
  const el = MR.createConversationTurn(turn, { expanded: true, ctx: v4Ctx() });
  assert.match(el.className, /\bprompt-turn\b/, 'still a prompt card, not a divider');
  assert.match(el.querySelector('.prompt-turn-head-main').textContent, /do a deep dive/);
  const body = el.querySelector('.prompt-turn-response');
  const inline = body.querySelector('.conversation-compaction-inline');
  assert.ok(inline, 'the summary is an inline divider inside the turn body');
  assert.match(inline.querySelector('.conversation-compaction-divider').textContent, /^Context compacted · /);
  const details = inline.querySelector('.conversation-compaction-summary');
  assert.equal(details.children[0].textContent, 'Summary');
  assert.equal(details.open, undefined, 'collapsed');
  assert.equal(details.querySelector('.conversation-compaction-truncated').textContent, '(truncated)');
  const order = Array.from(body.children).map(child => (child.classList.contains('conversation-compaction-inline') ? 'divider' : 'row'));
  assert.deepEqual(order, ['row', 'divider', 'row'], 'in place: between the answers around it');
});

test('v4: createConversationTurn takes a Turn only — the raw-event form is gone', () => {
  assert.throws(() => MR.createConversationTurn({ type: 'stream-event', data: { type: 'user', text: 'hi' } }, {}), TypeError);
  assert.throws(() => MR.createConversationTurn(null, { setup: true }), TypeError);
});

test('v4: empty body copy comes from the record — zero entries only, one owner', () => {
  const bodyText = (record, ctx) => {
    const turn = MR.buildTurns([record], ctx)[0];
    const el = MR.createConversationTurn(turn, { expanded: false, ctx });
    const empty = el.querySelector('.prompt-turn-empty');
    return empty ? { text: empty.textContent, cls: empty.className } : null;
  };
  const none = { entries: [] };
  assert.equal(bodyText(v4Turn(none), v4Ctx({ latestTurnId: 'T1' })).text, 'No agent response recorded yet.',
    'latest, not generating');
  assert.equal(bodyText(v4Turn(none), v4Ctx({ latestTurnId: 'T1', runtimeLive: true })).text, 'Running…');
  assert.equal(bodyText(v4Turn({ entries: [], generating: true }), v4Ctx({ latestTurnId: 'T1' })).text, 'Running…',
    'the server says the newest turn is generating');
  const queued = bodyText(v4Turn(none), v4Ctx({ latestTurnId: 'T2' }));
  assert.equal(queued.text, 'No separate response', 'the queued-second-prompt case is not a dropped response');
  assert.match(queued.cls, /\bdim\b/);
  assert.equal(bodyText(v4Turn(none), v4Ctx({ latestTurnId: 'T2', importState: 'store_behind' })).text,
    'No agent response recorded yet.', 'an import that is behind cannot claim "no separate response"');
  assert.equal(bodyText(v4Turn({}), v4Ctx({ latestTurnId: 'T1' })), null, 'a record with entries never gets the placeholder');
  assert.equal(bodyText(v4Turn({ entries: [], elided: { count: 2, bytes: 9, entriesCursor: 'T1|00003|b' } }), v4Ctx()), null,
    'an elided record is not empty');
});

test('v4: an elided turn shows one "Show N more entries" row that asks for the entries by cursor', () => {
  const turn = MR.buildTurns([v4Turn({ elided: { count: 5, bytes: 999, entriesCursor: 'T1|00003|b' } })], v4Ctx())[0];
  const el = MR.createConversationTurn(turn, { expanded: false, ctx: v4Ctx() });
  const rows = el.querySelector('.prompt-turn-response').children.filter(c => c.className === 'conversation-elided-row');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].textContent, 'Show 5 more entries');
  const asked = [];
  const priorCustomEvent = globalThis.CustomEvent;
  globalThis.CustomEvent = class { constructor(type, init) { this.type = type; this.detail = init.detail; this.bubbles = init.bubbles; } };
  rows[0].addEventListener('conversation-elided-expand', (event) => asked.push(event.detail));
  try { rows[0].click(); } finally { globalThis.CustomEvent = priorCustomEvent; }
  assert.equal(asked.length, 1);
  assert.equal(asked[0].turnId, 'T1');
  assert.equal(asked[0].entriesCursor, 'T1|00003|b');
  assert.match(rows[0].textContent, /Loading 5 entries/);
});

test('v4: badges are duration · N details · Thinking N (M hidden) — never a reply count', () => {
  const turn = MR.buildTurns([v4Turn({
    startedAtMs: 0, endedAtMs: 134000,
    entries: [
      { kind: 'assistant_reasoning', stableKey: 'r1', text: 't1', createdAtMs: 1 },
      { kind: 'assistant_reasoning', stableKey: 'r2', text: 't2', createdAtMs: 2 },
      { kind: 'context_note', stableKey: 'c1', provenance: 'hook', text: 'note', createdAtMs: 3 },
      { kind: 'answer', stableKeys: ['a1'], text: 'one', createdAtMs: 4, final: false, hiddenReasoningCount: 3 },
      { kind: 'context_note', stableKey: 'c2', provenance: 'hook', text: 'note 2', createdAtMs: 5 },
      { kind: 'answer', stableKeys: ['a2'], text: 'two', createdAtMs: 6, final: true, hiddenReasoningCount: 0 },
    ],
  })], v4Ctx())[0];
  assert.deepEqual(MR.turnBadges(turn), { duration: '2m 14s', details: 2, thinking: 2, hidden: 3 });
  const el = MR.createConversationTurn(turn, { expanded: false, ctx: v4Ctx() });
  assert.equal(el.querySelector('.prompt-turn-meta').textContent, '2m 14s2 detailsThinking 2 (3 hidden)');
  assert.doesNotMatch(MR.renderReviewTurn(turn), /repl(y|ies)/);
  assert.equal(MR.turnBadges(MR.buildTurns([v4Turn({ startedAtMs: 5, endedAtMs: 500 })], v4Ctx())[0]).duration, '',
    'a sub-second turn has no duration badge');
});

test('v4: a running latest turn badges Running; a non-latest turn never claims "No response recorded"', () => {
  const running = MR.buildTurns([v4Turn({ entries: [] })], v4Ctx({ latestTurnId: 'T1', runtimeLive: true }))[0];
  assert.equal(running.status, 'running');
  const older = MR.buildTurns([v4Turn({ entries: [] })], v4Ctx({ latestTurnId: 'T9', runtimeLive: false }))[0];
  assert.equal(older.status, null);
  assert.doesNotMatch(MR.createConversationTurn(older, { expanded: false, ctx: v4Ctx() })
    .querySelector('.prompt-turn-meta').textContent, /No response recorded/);
});

test('v4: compaction renders as a divider with a collapsed, markdown-rendered Summary (typed or local_command)', () => {
  const stamp = Date.parse('2026-09-20T10:20:00.000Z');
  for (const promptText of ['/compact', '<command-name>/compact</command-name>']) {
    const turn = MR.buildTurns([v4Turn({
      turnId: 'C1', ordinal: 20, kind: 'compaction', startedAtMs: stamp, endedAtMs: stamp,
      prompt: { stableKey: 'cp', text: promptText, createdAtMs: stamp, provenance: 'human' },
      entries: [
        { kind: 'context_note', stableKey: 'cn', provenance: 'local_command', text: 'Compacted', createdAtMs: stamp },
        { kind: 'assistant_context_summary', stableKey: 'cs', text: '## Summary\n\n- kept **this**', truncated: true, createdAtMs: stamp + 1 },
        { kind: 'answer', stableKeys: ['ca'], text: 'Continuing after the compaction.', createdAtMs: stamp + 2, final: true, hiddenReasoningCount: 0 },
      ],
    })], v4Ctx())[0];
    const el = MR.createConversationTurn(turn, { expanded: false, ctx: v4Ctx() });
    assert.match(el.className, /conversation-compaction/);
    assert.doesNotMatch(el.className, /\bprompt-turn\b/, 'a divider is not a prompt card');
    assert.equal(el.dataset.turnKey, 'turn:C1');
    assert.equal(el.dataset.turnId, 'C1');
    const divider = el.querySelector('.conversation-compaction-divider');
    assert.match(divider.textContent, /^Context compacted · /);
    const details = el.querySelector('.conversation-compaction-summary');
    assert.equal(details.children[0].textContent, 'Summary');
    assert.equal(details.open, undefined, 'the disclosure is collapsed');
    assert.match(details.querySelector('.conversation-compaction-summary-body').textContent, /kept this|kept \*\*this\*\*/);
    assert.equal(details.querySelector('.conversation-compaction-truncated').textContent, '(truncated)');
    // The compaction's own echo is the divider; what followed it stays visible.
    const extra = el.querySelector('.conversation-compaction-extra');
    assert.match(extra.textContent, /Continuing after the compaction/);
    assert.doesNotMatch(extra.textContent, /Compacted/, 'the local-command echo of /compact is not repeated');
  }
  const bare = MR.buildTurns([v4Turn({ turnId: 'C2', kind: 'compaction', entries: [] })], v4Ctx())[0];
  const bareEl = MR.renderCompactionDivider(bare);
  assert.equal(bareEl.querySelector('.conversation-compaction-summary'), null, 'no summary row, no empty disclosure');
});

// parity: the Review page mounts MR.createConversationTurn nodes, and MR.renderReviewTurn of a
// contract-v4 turn is that node's markup - so text, card classes and badges cannot drift between the
// two views. Shapes cover every card kind the v4 builder emits.
test('parity: Review string output equals the Conversation DOM card for every v4 turn shape', () => {
  const stamp = Date.parse('2026-09-28T10:00:00Z');
  const shapes = [
    v4Turn({ turnId: 'P1', ordinal: 0 }),
    v4Turn({ turnId: 'P2', ordinal: 1, startedAtMs: 0, endedAtMs: 134000, entries: [
      { kind: 'assistant_reasoning', stableKey: 'r1', text: 'thinking', createdAtMs: 1 },
      { kind: 'context_note', stableKey: 'c1', provenance: 'hook', text: 'hook note', createdAtMs: 2 },
      { kind: 'answer', stableKeys: ['a1', 'a2'], text: 'first chunk', createdAtMs: 3, final: false, hiddenReasoningCount: 3 },
      { kind: 'answer', stableKeys: ['a3'], text: 'last **chunk**', createdAtMs: 4, final: true, hiddenReasoningCount: 0 },
    ] }),
    v4Turn({ turnId: 'P3', ordinal: 2, entries: [] }),
    v4Turn({ turnId: 'P4', ordinal: 3, prompt: undefined, entries: [
      { kind: 'context_note', stableKey: 'n1', provenance: 'task_notification', text: 'a task finished', createdAtMs: 5 },
    ] }),
    v4Turn({ turnId: 'P5', ordinal: 4, elided: { count: 5, bytes: 999, entriesCursor: 'P5|00003|b' } }),
    v4Turn({ turnId: 'P6', ordinal: 5, entries: [
      { kind: 'answer', stableKeys: ['b1'], text: 'before', createdAtMs: stamp + 1, final: false, hiddenReasoningCount: 0 },
      { kind: 'assistant_context_summary', stableKey: 'cs1', text: 'auto summary', createdAtMs: stamp + 2, truncated: true },
      { kind: 'answer', stableKeys: ['b2'], text: 'after compaction', createdAtMs: stamp + 3, final: true, hiddenReasoningCount: 0 },
    ] }),
    v4Turn({ turnId: 'C1', ordinal: 6, kind: 'compaction', startedAtMs: stamp, endedAtMs: stamp, prompt: {
      stableKey: 'cp', text: '/compact', createdAtMs: stamp, provenance: 'human',
    }, entries: [
      { kind: 'assistant_context_summary', stableKey: 'cs2', text: 'The summary body', createdAtMs: stamp + 1 },
      { kind: 'answer', stableKeys: ['ca'], text: 'Continuing.', createdAtMs: stamp + 2, final: true, hiddenReasoningCount: 0 },
    ] }),
    v4Turn({ turnId: 'S0', ordinal: 7, kind: 'setup', prompt: undefined, entries: [
      { kind: 'context_note', stableKey: 's1', provenance: 'harness_context', text: 'setup note', createdAtMs: 1 },
    ] }),
  ];
  const ctx = v4Ctx({ latestTurnId: 'P3' });
  const built = MR.buildTurns(shapes, ctx);
  assert.equal(built.length, shapes.length);
  for (const turn of built) {
    const parity = reviewConvParity(MR, turn, ctx);
    assert.ok(parity.html.length > 0, turn.key + ': the string renderer produced markup');
    assert.equal(parity.strText, parity.domText, turn.key + ': text content');
    assert.deepEqual(parity.strClasses, parity.domClasses, turn.key + ': card classes');
    assert.equal(parity.strBadges, parity.domBadges, turn.key + ': badge row');
  }
  // the parity is not vacuous: the placeholders and badges named above are in the compared text
  assert.match(reviewConvParity(MR, built[2], ctx).strText, /No agent response recorded yet\.|No separate response|Running/);
  assert.match(reviewConvParity(MR, built[1], ctx).strBadges, /2m 14s.*Thinking 1 \(3 hidden\)/);
  assert.match(reviewConvParity(MR, built[3], ctx).strText, /Context · /);
  assert.match(reviewConvParity(MR, built[4], ctx).strText, /Show 5 more entries/);
  assert.match(reviewConvParity(MR, built[6], ctx).strText, /Context compacted/);
  assert.match(reviewConvParity(MR, built[5], ctx).strText, /Context compacted/);
});

// ── Notice entries and the empty-body claim ─────────────────────────────────────
test('a v4 notice entry renders a non-collapsible Memda notice card (failed/stopped/blocked) with escaped text', () => {
  const turn = MR.buildTurns([v4Turn({ entries: [
    { kind: 'notice', stableKey: 'n1', text: 'Provider <b>rejected</b> the request', status: 'failed', createdAtMs: 1002 },
    { kind: 'notice', stableKey: 'n2', text: 'Stopped by the user', status: 'stopped', createdAtMs: 1003 },
    { kind: 'notice', stableKey: 'n3', text: 'Waiting on approval', createdAtMs: 1004 },
  ] })], makeCtx({ runtimeLive: false, latestTurnId: 'T1' }))[0];
  assert.equal(turn.notices.length, 3);
  const el = MR.createConversationTurn(turn, { expanded: true, ctx: makeCtx() });
  const cards = el.querySelectorAll('.conversation-notice');
  assert.equal(cards.length, 3);
  assert.equal(cards[0].getAttribute('data-notice-status'), 'failed');
  assert.match(cards[0].textContent, /Memda Failed/);
  assert.match(cards[0].textContent, /Provider <b>rejected<\/b> the request/, 'text is escaped, not injected');
  assert.equal(cards[0].querySelector('b'), null);
  assert.match(cards[1].textContent, /Memda Stopped/);
  assert.match(cards[2].textContent, /Memda Notice/);
  assert.equal(cards[0].querySelector('details'), null, 'non-collapsible');
  assert.equal(el.querySelector('.prompt-turn-empty'), null, 'a notice is content, not "no response"');
  assert.equal(turn.status, 'answered');
  // Review parity: the Review string path is the same renderer.
  assert.match(MR.renderReviewTurn(turn, { expanded: true, ctx: makeCtx() }), /conversation-notice/);
});

test('a v4 turn whose entries all render to nothing shows the honest empty copy, with or without a prompt', () => {
  for (const withPrompt of [true, false]) {
    const turn = MR.buildTurns([v4Turn({
      prompt: withPrompt ? undefined : null,
      entries: [{ kind: 'answer', stableKeys: ['e1'], text: '   ', createdAtMs: 1001, final: true, hiddenReasoningCount: 0 }],
    })], makeCtx({ runtimeLive: false, latestTurnId: 'other' }))[0];
    const el = MR.createConversationTurn(turn, { expanded: true, ctx: makeCtx() });
    assert.ok(el.querySelector('.prompt-turn-empty'), `empty copy shown (prompt=${withPrompt})`);
  }
});

test('Review parity: MR.attachOverflowLoader is the one loader - a failed load reads "Retry full content", a good one hydrates', async () => {
  const priorFetch = globalThis.fetch;
  const hydrated = [];
  const card = makeElement('div');
  const body = makeElement('div');
  body.className = 'msg-text';
  card.appendChild(body);
  const record = { stableKey: 'k9', contentOverflow: { sessionId: 'S', messageIndex: 4, originalBytes: 99000 } };
  MR.attachOverflowLoader(card, record, { hydrate: (text, rec) => { hydrated.push([text, rec.stableKey]); return true; } });
  MR.attachOverflowLoader(card, record, { hydrate: () => true });
  const buttons = () => body.children.filter(child => child.className === 'conversation-overflow-load');
  assert.equal(buttons().length, 1, 'attached once');
  const button = buttons()[0];
  assert.equal(button.textContent, 'Load full content');
  try {
    globalThis.fetch = async () => ({ ok: false, status: 500, json: async () => ({ error: 'boom' }) });
    button.click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(button.textContent, 'Retry full content');
    assert.equal(button.disabled, false);
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ message: { text: 'the whole thing' } }) });
    button.click();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(hydrated, [['the whole thing', 'k9']]);
  } finally {
    globalThis.fetch = priorFetch;
  }
});

// _turnFromRecord's
// 11-field prompt rebuild is the one client hop that dropped the field, so the turn prompt must
// carry a non-empty rec.prompt.image_refs verbatim and leave the key ABSENT otherwise (never
// null/[]/undefined) — the renderer reads the key's presence, not its truthiness.
const IMAGE_REF_FIXTURE = {
  kind: 'image', label: '[Image #1]', filename: 'abc.png',
  url: '/api/images/file/abc.png', mediaType: 'image/png',
};

test('v4: buildTurns carries a non-empty prompt.image_refs and leaves the key absent when it is absent or empty', () => {
  const carried = MR.buildTurns([v4Turn({
    prompt: { stableKey: 'p1', text: '[Image #1] do the thing', createdAtMs: 1000, provenance: 'human', image_refs: [IMAGE_REF_FIXTURE] },
  })], v4Ctx())[0];
  assert.deepEqual(carried.prompt.image_refs, [IMAGE_REF_FIXTURE], 'the ref array is copied verbatim');

  for (const value of [undefined, null, [], 'nope', {}]) {
    const record = v4Turn({ prompt: { stableKey: 'p1', text: 'do the thing', createdAtMs: 1000, provenance: 'human' } });
    if (value !== undefined) record.prompt.image_refs = value;
    const turn = MR.buildTurns([record], v4Ctx())[0];
    assert.equal('image_refs' in turn.prompt, false, `key stays absent for ${JSON.stringify(value)}`);
  }
});

// The server makes every manifest-derived
// image_refs[].url session-scoped (/api/sessions/<sid>/images/<name>, served through a hub-forwarded GET).
// The client's _imageApiUrlForReference must keep that path verbatim — its basename fallback would
// collapse it to /api/images/file/<name> and re-break box sessions (the hub has no such file).
const SESSION_IMAGE_URL = '/api/sessions/s1/images/ab.webp';

test('v4: session-scoped image_refs urls survive extraction verbatim', () => {
  const ref = { url: SESSION_IMAGE_URL, label: '[Image #1]' };
  assert.equal(MR.extractImageAttachments({ image_refs: [ref] })[0].src, SESSION_IMAGE_URL,
    'a relative session-scoped ref keeps its path (not the /api/images/file/ basename fallback)');
  assert.equal(MR.extractImageAttachments({ image_refs: [{ url: 'http://host' + SESSION_IMAGE_URL, label: '[Image #1]' }] })[0].src,
    SESSION_IMAGE_URL,
    'an absolute session-scoped ref keeps the origin-less path + query');
});

// probeImageAttachment drives the status line — a placeholder response routes
// the card into `restoring` and a failed probe must SAY so rather than leave the line blank forever.
// Minimal card stand-in (the mr-dom-shim selector set has no tag selector, so build the two nodes it reads).
function makeProbeCard(src) {
  const image = { src };
  const status = { textContent: '' };
  const classes = new Set(['msg-image-attachment']);
  return {
    image,
    status,
    querySelector(sel) {
      if (sel === 'img') return image;
      if (sel === '.msg-image-attachment-status') return status;
      return null;
    },
    classList: {
      contains: (cls) => classes.has(cls),
      add: (cls) => { classes.add(cls); },
      remove: (cls) => { classes.delete(cls); },
    },
    setAttribute() {},
    removeAttribute() {},
  };
}

test('v4: a failed image probe labels the status line and a placeholder still says restoring', async () => {
  const placeholderCard = makeProbeCard(SESSION_IMAGE_URL);
  const placeholder = await MR.probeImageAttachment(placeholderCard, async () => ({
    ok: true, headers: { get: (name) => (String(name).toLowerCase() === 'x-ctm-image' ? 'placeholder' : '') },
  }));
  assert.equal(placeholder, 'placeholder');
  assert.equal(placeholderCard.status.textContent, 'Restoring image…');

  const failedCard = makeProbeCard(SESSION_IMAGE_URL);
  const outcome = await MR.probeImageAttachment(failedCard, async () => ({ ok: false, headers: { get: () => '' } }));
  assert.equal(outcome, 'unavailable');
  assert.equal(failedCard.status.textContent, 'Image unavailable',
    'a failed probe must not leave the status line blank');
});

// ── A run of CTM's own automated prompts
// ("[program merge] 1 update — lane …") folds into ONE collapsed "Session updates" entry instead of a
// full "YOU" card per update, so the owner's own prompts stay findable. Such a prompt is tagged at
// read time: `prompt.automation = { source, messageId, sender }` (v4) / top-level `automation` on the
// contract-2 row (the phone page). An UNTAGGED prompt is the owner's own and must render exactly as
// it did before. ──

function updateRec(turnId, sender, text, timestamp) {
  return rec({
    kind: 'user_prompt', provenance: 'human', role: 'user', text, turnId, stableKey: turnId,
    automation: { source: 'program-events', messageId: 'pe-' + turnId, sender }, timestamp,
  });
}

function ownerRec(turnId, text, timestamp) {
  return rec({ kind: 'user_prompt', provenance: 'human', role: 'user', text, turnId, stableKey: turnId, timestamp });
}

// [owner, upd, upd, upd, owner, upd] — this fixture: two runs, lengths 3 and 1.
function automationFixture() {
  return [
    ownerRec('o1', 'owner ask', '2026-11-11T12:00:00.000Z'),
    updateRec('u1', 'lane-alpha', '[program merge] 1 update — lane-alpha\nNext: open program_board', '2026-11-11T12:01:00.000Z'),
    updateRec('u2', 'lane-beta', '[program merge] 1 update — lane-beta\nNext: open program_board', '2026-11-11T12:02:00.000Z'),
    updateRec('u3', 'lane-gamma', '[program merge] 1 update — lane-gamma\nNext: open program_board', '2026-11-11T12:03:00.000Z'),
    ownerRec('o2', 'owner again', '2026-11-11T12:04:00.000Z'),
    updateRec('u4', 'lane-alpha', '[program merge] 1 update — lane-alpha\nNext: open program_board', '2026-11-11T12:05:00.000Z'),
  ];
}

function autoCtx(overrides) {
  return makeCtx(Object.assign({ runtimeLive: false, latestTurnId: 'u4' }, overrides));
}

test('buildTurns marks every maximal run of automated turns; an owner prompt breaks the run', () => {
  const turns = MR.buildTurns(automationFixture(), autoCtx());
  assert.deepEqual(turns.map(t => t.key), ['turn:o1', 'turn:u1', 'turn:u2', 'turn:u3', 'turn:o2', 'turn:u4'],
    'record order is preserved; no setup group in this fixture');

  const byKey = new Map(turns.map(t => [t.key, t]));
  assert.equal(byKey.get('turn:o1').updateRun, undefined, 'the owner\'s own prompt is not part of a run');
  assert.equal(byKey.get('turn:o2').updateRun, undefined, 'the second owner prompt breaks the run too');

  const runA = byKey.get('turn:u1').updateRun;
  assert.equal(runA.key, 'turn:u1', 'the run key is the FIRST turn of the run');
  assert.equal(runA.length, 3);
  assert.deepEqual(runA.senders, ['lane-alpha', 'lane-beta', 'lane-gamma'],
    'unique senders, first-seen order');
  assert.equal(runA.fromMs, Date.parse('2026-11-11T12:01:00.000Z'));
  assert.equal(runA.toMs, Date.parse('2026-11-11T12:03:00.000Z'));
  assert.deepEqual(['turn:u1', 'turn:u2', 'turn:u3'].map(k => byKey.get(k).updateRun.index), [0, 1, 2],
    'index is the member position inside the run');
  assert.deepEqual(['turn:u1', 'turn:u2', 'turn:u3'].map(k => byKey.get(k).updateRun.length), [3, 3, 3]);

  const runB = byKey.get('turn:u4').updateRun;
  assert.equal(runB.key, 'turn:u4');
  assert.equal(runB.length, 1, 'the trailing update is its own run of one');
  assert.equal(runB.index, 0);
});

test('an update turn renders as a collapsed row — no "You" label, the sender, hidden members', () => {
  const turns = MR.buildTurns(automationFixture(), autoCtx());
  const byKey = new Map(turns.map(t => [t.key, t]));

  const first = MR.renderReviewTurn(byKey.get('turn:u1'));
  assert.match(first, /class="[^"]*session-update-turn/, 'the row carries its own class');
  assert.doesNotMatch(first, />You</, 'an update is never a "YOU" card');
  assert.match(first, /data-update-run="turn:u1"/);
  assert.match(first, /data-update-run-index="0"/);
  assert.doesNotMatch(first, /data-update-run-index="0" hidden/, 'the first member of the run is visible');
  assert.match(first, /Session updates · 3/, 'the run header is on index 0');
  assert.match(first, /lane-alpha, lane-beta, lane-gamma/, 'all 3 senders, max 3');
  assert.match(first, /lane-alpha/);
  assert.match(first, /\[program merge\] 1 update — lane-alpha/, 'the first line of the update text');

  const second = MR.renderReviewTurn(byKey.get('turn:u2'));
  assert.doesNotMatch(second, />You</);
  assert.match(second, /lane-beta/);
  assert.match(second, /data-update-run="turn:u1"/, 'every member is matched by the run key');
  assert.match(second, /data-update-run-index="1" hidden/, 'members after index 0 start hidden');
  assert.doesNotMatch(second, /session-update-run-header/, 'only index 0 carries the run header');

  // Header shape: "Session updates · N · <senders, max 3, then +k> · <time range>".
  assert.equal(MR.sessionUpdateRunHeaderText({ length: 5, senders: ['a', 'b', 'c', 'd', 'e'], fromMs: 100, toMs: 200 }),
    MR.sessionUpdateRunHeaderText({ length: 5, senders: ['a', 'b', 'c', 'd', 'e'], fromMs: 100, toMs: 200 }),
    'stable');
  const header = MR.sessionUpdateRunHeader({ length: 5, senders: ['a', 'b', 'c', 'd', 'e'], fromMs: 0, toMs: 0 });
  assert.equal(header.title, 'Session updates · 5');
  assert.equal(header.senders, 'a, b, c +2', 'max 3 senders, then +k');
});

test('(dom): the Conversation DOM path renders the same compact row, not a You card', () => {
  const turns = MR.buildTurns(automationFixture(), autoCtx());
  const byKey = new Map(turns.map(t => [t.key, t]));
  const el = MR.createConversationTurn(byKey.get('turn:u2'), {});
  const head = el.querySelector('.prompt-turn-head-main');
  assert.match(head.textContent, /lane-beta/);
  assert.doesNotMatch(head.textContent, /You/, 'never a "YOU" card on the desktop path either');
  assert.equal(el.dataset.updateRun, 'turn:u1');
  assert.match(el.querySelector('.session-update-preview').textContent, /\[program merge\] 1 update — lane-beta/);
  const body = el.querySelector('.prompt-turn-response');
  assert.match(body.textContent, /\[program merge\] 1 update — lane-beta/,
    'the collapsible body carries the full update text');
  assert.ok(el.querySelector('.session-update-full-text'), 'the full update text lives in the row body');
});

test('runs: expanding a run reveals its members; the member carrying the header never hides', () => {
  const turns = MR.buildTurns(automationFixture(), autoCtx());
  const container = makeElement('div');
  for (const turn of turns.filter(t => t.updateRun)) container.appendChild(MR.createConversationTurn(turn, {}));
  MR.bindSessionUpdateRuns(container);
  const nodes = container.children.filter(n => n.dataset && n.dataset.updateRun);
  assert.equal(nodes.length, 4, 'three members of run A, one of run B');
  const hidden = (n) => n.hidden === true || !!n.getAttribute('hidden');
  assert.equal(hidden(nodes[0]), false, 'the header row of run A is visible');
  assert.equal(hidden(nodes[1]), true, 'run A member 1 starts hidden');
  assert.equal(hidden(nodes[2]), true, 'run A member 2 starts hidden');
  assert.equal(hidden(nodes[3]), false, 'run B (length 1) is its own visible header row');

  MR.setSessionUpdateRunExpanded(container, 'turn:u1', true);
  assert.equal(hidden(nodes[0]), false);
  assert.equal(hidden(nodes[1]), false, 'expanding run A reveals its members');
  assert.equal(hidden(nodes[2]), false);
  assert.equal(hidden(nodes[3]), false, 'run B is untouched');

  MR.setSessionUpdateRunExpanded(container, 'turn:u1', false);
  assert.equal(hidden(nodes[0]), false, 'the header row never hides');
  assert.equal(hidden(nodes[1]), true);
  assert.equal(hidden(nodes[2]), true);
});

test('a session with no automation renders no update-run markup and no updateRun annotations', () => {
  const records = [
    ownerRec('o1', 'first ask', '2026-11-11T12:00:00.000Z'),
    rec({ kind: 'assistant_final', role: 'assistant', turnId: 'o1', text: 'done' }),
    ownerRec('o2', 'second ask', '2026-11-11T12:01:00.000Z'),
    rec({ kind: 'assistant_final', role: 'assistant', turnId: 'o2', text: 'done again' }),
  ];
  const turns = MR.buildTurns(records, makeCtx({ runtimeLive: false, latestTurnId: 'o2', sessionId: SID }));
  for (const turn of turns) {
    assert.equal('updateRun' in turn, false, `turn ${turn.key} must carry no updateRun`);
    assert.equal(MR.promptAutomation(turn), null, `turn ${turn.key} has no automation`);
  }
  const html = turns.map(turn => MR.renderReviewTurn(turn)).join('');
  for (const token of ['session-update-turn', 'session-update-run-header', 'session-update-sender',
    'session-update-preview', 'session-update-full-text', 'data-update-run', 'update-run-toggle']) {
    assert.equal(html.includes(token), false, `untagged output must not contain ${token}`);
  }
  assert.match(html, />You</, 'the owner\'s own prompt still renders as a You card');
  // The DOM path is untouched too (byte-identical classes/attrs on an untagged turn).
  const el = MR.createConversationTurn(turns[0], {});
  assert.equal(el.className, 'prompt-turn conversation-turn');
  assert.equal(el.dataset.updateRun, undefined);
  assert.equal(el.querySelector('.session-update-run-header'), null);
});

test('carry: promptAutomation reads both shapes and never invents one', () => {
  const [v4] = MR.buildTurns([v4Turn({
    prompt: { stableKey: 'p1', text: 'update', createdAtMs: 1000, provenance: 'human', automation: { source: 'program-events', sender: 'lane x' } },
  })], v4Ctx());
  assert.deepEqual(MR.promptAutomation(v4), { source: 'program-events', sender: 'lane x' });
  assert.equal(MR.sessionUpdateSender(v4), 'lane x');
  assert.equal(v4.updateRun.length, 1, 'a single automated turn is a run of one');

  const [plain] = MR.buildTurns([v4Turn()], v4Ctx());
  assert.equal(MR.promptAutomation(plain), null);
  assert.equal(plain.updateRun, undefined);
  assert.equal(MR.sessionUpdateSender(plain), 'Session update', 'a missing sender never renders "undefined"');
});

// ── Conv view UX ────────────
const convUxTurn = (overrides) => MR.buildTurns([v4Turn(Object.assign({ turnId: 'U1', startedAtMs: new Date(2026, 10, 4, 12, 45).getTime(), endedAtMs: new Date(2026, 10, 4, 12, 45, 17).getTime(),
  prompt: { stableKey: 'up', text: 'fix the pager', createdAtMs: new Date(2026, 10, 4, 12, 45).getTime(), provenance: 'human' } }, overrides))], v4Ctx())[0];

test('Conv UX: turnAnswerPreviewText is the last final answer as plain text, ≤ 280 chars, "" without one', () => {
  const turn = convUxTurn({ entries: [
    { kind: 'answer', stableKeys: ['a1'], text: 'interim', createdAtMs: 1, final: false, hiddenReasoningCount: 0 },
    { kind: 'context_note', stableKey: 'c1', provenance: 'hook', text: 'note', createdAtMs: 2 },
    { kind: 'answer', stableKeys: ['a2'], text: '## Done\n\nUpdated **the store** in `src/store.js` — see [the PR](https://x.test/1).\n\n- 2 of 3 pass\n- snake_case_name kept', createdAtMs: 3, final: true, hiddenReasoningCount: 0 },
  ] });
  assert.equal(MR.turnAnswerPreviewText(turn), 'Done Updated the store in src/store.js — see the PR. 2 of 3 pass snake_case_name kept');
  const long = convUxTurn({ entries: [{ kind: 'answer', stableKeys: ['a'], text: 'word '.repeat(100), createdAtMs: 1, final: true, hiddenReasoningCount: 0 }] });
  const text = MR.turnAnswerPreviewText(long);
  assert.equal(text.length, 280);
  assert.ok(text.endsWith('…'));
  assert.equal(MR.turnAnswerPreviewText(convUxTurn({ entries: [{ kind: 'answer', stableKeys: ['a'], text: 'streaming', createdAtMs: 1, final: false, hiddenReasoningCount: 0 }] })), '');
  assert.equal(MR.turnAnswerPreviewText(convUxTurn({ entries: [] })), '');
});

test('Conv UX: formatTurnTime is h:mm AM today, MMM d, h:mm AM otherwise; full time is toLocaleString()', () => {
  const at = new Date(2026, 10, 4, 12, 45, 19).getTime();
  assert.deepEqual(MR.formatTurnTime(at, new Date(2026, 10, 4, 18, 0).getTime()), { short: '12:45 PM', full: new Date(at).toLocaleString() });
  assert.equal(MR.formatTurnTime(at, new Date(2026, 11, 5, 9, 0).getTime()).short, 'Nov 4, 12:45 PM');
  assert.equal(MR.formatTurnTime(new Date(2026, 0, 2, 0, 5).getTime(), new Date(2026, 0, 2, 1, 0).getTime()).short, '12:05 AM');
  assert.equal(MR.formatTurnTime(new Date(2026, 0, 2, 9, 3).toISOString(), new Date(2026, 0, 2, 10, 0).getTime()).short, '9:03 AM', 'an ISO timestamp is accepted');
  assert.deepEqual(MR.formatTurnTime(0), { short: '', full: '' });
});

test('Conv UX: the Conv card previews its answer, shows the short time and is a named article; Review keeps neither', () => {
  const turn = convUxTurn();
  const conv = MR.createConversationTurn(turn, { expanded: false, answerPreview: true, ctx: v4Ctx(), sessionId: SID });
  const preview = conv.querySelector('.prompt-turn-answer-preview');
  assert.ok(preview, 'a collapsed turn with a final answer carries a preview');
  assert.equal(preview.id, 'tp-U1');
  assert.equal(preview.textContent, 'Agent Done.');
  assert.equal(conv.querySelector('.prompt-turn-header').getAttribute('aria-describedby'), 'tp-U1');
  const when = MR.formatTurnTime(turn.prompt.createdAtMs);
  const time = conv.querySelector('.prompt-turn-prompt').querySelector('.msg-time');
  assert.equal(time.textContent, when.short);
  assert.equal(time.title, when.full);
  assert.equal(conv.getAttribute('role'), 'article');
  assert.equal(conv.getAttribute('aria-label'), 'You, ' + when.short);
  const review = MR.createConversationTurn(turn, { expanded: false, ctx: v4Ctx(), sessionId: SID });
  assert.equal(review.querySelector('.prompt-turn-answer-preview'), null, 'the Review tab never gets a preview');
  assert.equal(review.querySelector('.prompt-turn-prompt').querySelector('.msg-time').textContent, new Date(turn.prompt.createdAtMs).toLocaleString());
  assert.equal(review.getAttribute('aria-label'), 'You, ' + when.short, 'the article name is attribute-only, so every surface gets it');
  const noFinal = convUxTurn({ entries: [] });
  assert.equal(MR.createConversationTurn(noFinal, { answerPreview: true, ctx: v4Ctx() }).querySelector('.prompt-turn-answer-preview'), null);
  const setup = MR.createConversationTurn(MR.emptyTurn('setup:' + SID, 'setup'), { expanded: true, answerPreview: true });
  assert.equal(setup.getAttribute('aria-label'), 'Session setup');
});

test('Conv UX: each fact pill has a title and aria-label; the visible text is unchanged', () => {
  const turn = convUxTurn({ startedAtMs: 0, endedAtMs: 134000, entries: [
    { kind: 'assistant_reasoning', stableKey: 'r1', text: 't1', createdAtMs: 1 },
    { kind: 'assistant_reasoning', stableKey: 'r2', text: 't2', createdAtMs: 2 },
    { kind: 'context_note', stableKey: 'c1', provenance: 'hook', text: 'note', createdAtMs: 3 },
    { kind: 'answer', stableKeys: ['a1'], text: 'one', createdAtMs: 4, final: true, hiddenReasoningCount: 3 },
  ] });
  const el = MR.createConversationTurn(turn, { expanded: false, answerPreview: true, ctx: v4Ctx() });
  assert.equal(el.querySelector('.prompt-turn-meta').textContent, '2m 14s1 detailThinking 2 (3 hidden)');
  const [duration, details, thinking] = parseHtmlFragment(el.querySelector('.prompt-turn-meta').innerHTML);
  const expectLabel = (node, label) => {
    assert.equal(node.getAttribute('title'), label);
    assert.equal(node.getAttribute('aria-label'), label);
    assert.equal(node.getAttribute('role'), 'img');
  };
  expectLabel(duration, 'Agent worked 2m 14s on this turn');
  expectLabel(details, '1 context note in this turn (session messages and CTM updates)');
  expectLabel(thinking, '2 thinking blocks, plus 3 hidden by the model (expand the turn to read them)');
  const hiddenOnly = MR.buildTurns([v4Turn({ entries: [{ kind: 'answer', stableKeys: ['a'], text: 'x', createdAtMs: 1, final: true, hiddenReasoningCount: 4 }] })], v4Ctx())[0];
  const [hiddenPill] = parseHtmlFragment(MR.createConversationTurn(hiddenOnly, {}).querySelector('.prompt-turn-meta').innerHTML);
  expectLabel(hiddenPill, '4 thinking blocks hidden by the model');
});

test('Conv UX: the latest or running turn opens by default; the owner\'s recorded toggle wins across a redraw', () => {
  const DS = require('../public/js/core/disclosure-state.js');
  globalThis.DisclosureState = DS;
  try {
    DS._reset();
    const turn = convUxTurn();
    assert.equal(MR.conversationTurnOpenByDefault(turn, v4Ctx({ latestTurnId: 'U1' }), SID), true, 'the latest turn opens');
    assert.equal(MR.conversationTurnOpenByDefault(turn, v4Ctx({ latestTurnId: 'U9' }), SID), false, 'an older turn stays collapsed');
    assert.equal(MR.conversationTurnOpenByDefault(Object.assign({}, turn, { status: 'running' }), v4Ctx({ latestTurnId: '' }), SID), true, 'a running turn opens');
    assert.equal(MR.conversationTurnOpenByDefault(MR.emptyTurn('setup:x', 'setup'), v4Ctx({ latestTurnId: 'U1' }), SID), false);
    const el = MR.createConversationTurn(turn, { expanded: true, answerPreview: true, ctx: v4Ctx(), sessionId: SID });
    el.querySelector('.prompt-turn-header').dispatchEvent({ type: 'click', target: el.querySelector('.prompt-turn-header') });
    assert.equal(el.classList.contains('expanded'), false);
    assert.equal(MR.promptTurnChoice(SID, 'turn:U1'), 'closed');
    assert.equal(MR.conversationTurnOpenByDefault(turn, v4Ctx({ latestTurnId: 'U1' }), SID), false, 'a user-collapsed latest turn re-mints collapsed');
    el.querySelector('.prompt-turn-header').dispatchEvent({ type: 'keydown', key: 'Enter', preventDefault() {}, target: el.querySelector('.prompt-turn-header') });
    assert.equal(MR.promptTurnChoice(SID, 'turn:U1'), 'open');
    assert.equal(MR.conversationTurnOpenByDefault(turn, v4Ctx({ latestTurnId: 'U9' }), SID), true, 'an owner-opened older turn re-mints open');
    MR.createConversationTurn(turn, { ctx: v4Ctx(), sessionId: SID }).querySelector('.prompt-turn-header')
      .dispatchEvent({ type: 'click', target: null });
    assert.equal(MR.promptTurnChoice(SID, 'turn:U1'), 'open', 'a Review card (no answerPreview) records nothing');
  } finally {
    DS._reset();
    delete globalThis.DisclosureState;
  }
});

test('Conv UX: skill / local-command / tool-result rows are keyboard buttons with aria-expanded', () => {
  const long = 'x'.repeat(120);
  for (const text of ['Base directory for this skill: /tmp/skills/demo\n\n' + long, '<local-command-stdout>\n' + long + '\n</local-command-stdout>',
    '### Result\n- ' + long + '\n### Ran Playwright code\n```js\n1\n```']) {
    const row = MR.renderConversationEvent({ type: 'user', timestamp: '2026-11-26T10:00:00.000Z', data: { text } });
    const header = row.querySelector('[role="button"]');
    assert.ok(header && header.className === 'msg-header', 'the row header is the button');
    assert.equal(header.getAttribute('tabindex'), '0');
    assert.equal(header.getAttribute('aria-expanded'), 'false');
    let prevented = 0;
    header.dispatchEvent({ type: 'keydown', key: ' ', preventDefault() { prevented += 1; } });
    assert.equal(row.classList.contains('expanded'), true);
    assert.equal(header.getAttribute('aria-expanded'), 'true');
    assert.equal(prevented, 1, 'Space does not scroll the page');
    header.dispatchEvent({ type: 'keydown', key: 'Tab', preventDefault() { prevented += 1; } });
    assert.equal(row.classList.contains('expanded'), true, 'other keys do nothing');
    row.click();
    assert.equal(header.getAttribute('aria-expanded'), 'false', 'a click keeps aria-expanded in step');
  }
});
