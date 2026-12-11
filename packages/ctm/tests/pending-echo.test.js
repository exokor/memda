'use strict';
// @test-inputs: ../public/m/pending-echo.js ../public/m/app.js ../public/m/index.html ../public/m/sw.js ../public/js/message-renderer.js ../server/init/12.js ../public/js/message-renderer/
//
// The phone's "Sent from phone"
// echo row (app.js remoteSubmissionNeedsPromptEcho) must clear on EVIDENCE, not only on a timer, and must
// never draw below a newer turn. This file drives the two pure rules in public/m/pending-echo.js:
//
//   For EVERY cut index inside an `[Image #1: "…"]` (and `[File #1: "…"]`) token, a 240-char
//          preview built exactly like the server's (text.replace(/\s+/g,' ').trim().slice(0,240)) is
//          matched against the full transcript text by the app's REAL compare path. The compare is loaded
//          through the shipped app.js source (extractFunctionSource + a `with` VM), not a hand-copy, so the
//          assertion runs the code the phone runs; only the module global (window.CTMSentEcho) is stated.
//   The echoSuperseded truth table.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const CTM_DIR = path.join(__dirname, '..');
const APP_PATH = path.join(CTM_DIR, 'public', 'm', 'app.js');

const echo = require('../public/m/pending-echo.js');

// ── The module is a classic script and a node export (the send-outcome.js pattern) ─────────────
test('public/m/pending-echo.js attaches window.CTMSentEcho and exports for node', () => {
  assert.equal(typeof echo.trimDanglingAttachmentToken, 'function');
  assert.equal(typeof echo.echoSuperseded, 'function');
  assert.ok(echo.DANGLING_ATTACHMENT_RE instanceof RegExp);
  const source = fs.readFileSync(path.join(CTM_DIR, 'public', 'm', 'pending-echo.js'), 'utf8');
  assert.match(source, /root\.CTMSentEcho = api/, 'attaches window.CTMSentEcho');
  assert.match(source, /module\.exports = api/, 'and exports for node');
});

// ── The dangling-token strip ─────────────────────────────────────────────────────────────────
test('trimDanglingAttachmentToken drops a trailing UNTERMINATED token only (end-of-string)', () => {
  const complete = 'fix anything? [Image #1: "/home/u/x.png"]';
  assert.equal(echo.trimDanglingAttachmentToken(complete), complete, 'a COMPLETE token is left for the existing stripper');
  assert.equal(echo.trimDanglingAttachmentToken('fix anything? [Image #1: "/home/u/x.pn'), 'fix anything?');
  assert.equal(echo.trimDanglingAttachmentToken('fix anything? [Image #1:'), 'fix anything?');
  assert.equal(echo.trimDanglingAttachmentToken('fix anything? [Image #1'), 'fix anything?');
  // A File token is the same grammar.
  assert.equal(echo.trimDanglingAttachmentToken('see [File #2: "/home/u/report.pdf'), 'see');
  // End-of-string only: a token-shaped run in the MIDDLE is not a trailing fragment.
  assert.equal(echo.trimDanglingAttachmentToken('[Image #1 x and then prose'), '[Image #1 x and then prose');
  // The whitespace before the fragment goes with it, and a plain string is untouched.
  assert.equal(echo.trimDanglingAttachmentToken('anything?   [Image #3: "a'), 'anything?');
  assert.equal(echo.trimDanglingAttachmentToken('nothing to strip here'), 'nothing to strip here');
  assert.equal(echo.trimDanglingAttachmentToken(''), '');
  assert.equal(echo.trimDanglingAttachmentToken(null), '');
  assert.equal(echo.trimDanglingAttachmentToken(undefined), '');
});

// ── The app's REAL compare path, loaded through the shipped app.js source ───────────────────
// `window.MR` is the REAL renderer the phone loads (public/js/message-renderer.js → init/01.js), so
// normalizeTimelineCompareText takes its production `MR.stripImageAttachmentMetadata` branch, not the
// inline fallback regex.
function loadAppCompare() {
  const { extractFunctionSource } = require('./helpers/source-slice');
  const source = fs.readFileSync(APP_PATH, 'utf8');
  const MR = require('../public/js/message-renderer.js');
  assert.equal(typeof MR.stripImageAttachmentMetadata, 'function', 'the real MR normaliser is available');
  const context = { window: { CTMSentEcho: echo, MR }, console };
  const extract = (name) => new Function('scope', `with (scope) { return (${extractFunctionSource(source, name).text}); }`)(context);
  for (const name of ['normalizeTimelineCompareText', 'normalizeCompareText', 'normalizedTimelineTextMatches']) {
    context[name] = extract(name);
  }
  return context;
}

// The server's own preview transform (lib/remote-relay-store.js:314-316) — reproduced verbatim.
function serverPreview(text) {
  return String(text).replace(/\s+/g, ' ').trim().slice(0, 240);
}

// A faithful copy of the compare composition WITHOUT the strip, so the test can show the bug the
// strip fixes (the pre-fix normalizedTimelineTextMatches, app.js before this change).
function preFixMatch(compare, candidate, reference) {
  const left = compare.normalizeCompareText(candidate);
  const right = compare.normalizeCompareText(reference);
  if (!left || !right || Math.min(left.length, right.length) < 12) return false;
  if (left === right) return true;
  if (Math.min(left.length, right.length) < 24) return false;
  return left.includes(right) || right.includes(left);
}

test('for EVERY cut index inside an [Image #1: …] / [File #1: …] token the app compare path still matches', () => {
  const compare = loadAppCompare();
  const tokens = ['[Image #1: "/home/u/x.png"]', '[File #1: "/home/u/report.pdf"]'];
  for (const token of tokens) {
    for (let i = 0; i < token.length; i += 1) {
      // Filler head: 239 - i chars, so the server's 240-char cut keeps exactly token.slice(0, i).
      const head = 'x'.repeat(239 - i);
      const full = `${head}\n\n${token}`; // the composer appends an attachment ref after a blank line
      const preview = serverPreview(full);
      assert.equal(preview, `${head} ${token.slice(0, i)}`, `cut ${i} of ${token} keeps token.slice(0, ${i})`);
      assert.equal(
        compare.normalizedTimelineTextMatches(full, preview), true,
        `the app compare matches a preview cut at token index ${i} (${JSON.stringify(token.slice(0, i))})`,
      );
    }
  }
});

test('a prompt whose preview cuts mid-path still matches, and the pre-fix compare did not', () => {
  const compare = loadAppCompare();
  // The shape: a full prompt text, its `[Image #1: …]` suffix, and a 240-char preview that ends
  // inside the token's path. k = the path fragment length the cut keeps.
  const promptBody = 'Please look at the deploy logs again and tell me why the retry keeps stopping halfway.';
  const token = '[Image #1: "/data/long-path/bdec68abcdef.png"]';
  const k = 19; // token.slice(0, 19) === '[Image #1: "/data/l'
  const pad = 'y'.repeat(239 - k - promptBody.length);
  const padded = `${pad}${promptBody}\n\n${token}`;
  const preview = serverPreview(padded);
  assert.equal(preview, `${pad}${promptBody} ${token.slice(0, k)}`, 'the preview keeps exactly the mid-path fragment');
  assert.ok(preview.endsWith('[Image #1: "/data/l'), 'the preview is cut inside the token');
  assert.equal(compare.normalizedTimelineTextMatches(padded, preview), true, 'the shipped compare matches');
  assert.equal(preFixMatch(compare, padded, preview), false, 'the pre-fix compare (no strip) did NOT match — the regression this test pins');
  // A prompt whose whole token fits in the preview matches on the existing complete-token stripper alone.
  const short = `${promptBody}\n\n${token}`;
  assert.equal(compare.normalizedTimelineTextMatches(short, serverPreview(short)), true);
});

// ── The echoSuperseded truth table ────────────────────────────────────────────────────
test('echoSuperseded — a newer (or equal) user prompt turn supersedes, an older one does not', () => {
  const submission = { messageId: 'm1', sessionId: 's1', status: 'queued_by_agent', acceptedAt: 1_000 };
  assert.equal(echo.echoSuperseded(submission, { userPromptTurns: [{ timestampMs: 2_000 }], submissions: [] }), true, 'a newer prompt turn → true');
  assert.equal(echo.echoSuperseded(submission, { userPromptTurns: [{ timestampMs: 1_000 }], submissions: [] }), true, 'a turn exactly at acceptedAt → true');
  assert.equal(echo.echoSuperseded(submission, { userPromptTurns: [{ timestampMs: 999 }], submissions: [] }), false, 'only older turns → false');
  // Assistant turns are not user prompt turns: the caller passes only user turns, so an empty list is false.
  assert.equal(echo.echoSuperseded(submission, { userPromptTurns: [], submissions: [] }), false);
});

test('echoSuperseded — a newer same-session durable submission supersedes; older or other-session does not', () => {
  const submission = { messageId: 'm1', sessionId: 's1', status: 'queued_by_agent', acceptedAt: 1_000 };
  const durable = (over) => ({ messageId: 'm2', sessionId: 's1', status: 'durable_user_message_seen', acceptedAt: 2_000, ...over });
  assert.equal(echo.echoSuperseded(submission, { userPromptTurns: [], submissions: [durable()] }), true, 'a newer durable same-session submission → true');
  assert.equal(echo.echoSuperseded(submission, { userPromptTurns: [], submissions: [durable({ acceptedAt: 500 })] }), false, 'an older durable submission → false');
  assert.equal(echo.echoSuperseded(submission, { userPromptTurns: [], submissions: [durable({ sessionId: 's2' })] }), false, 'another session → false');
  // A later NON-durable submission is not evidence the queue drained.
  assert.equal(echo.echoSuperseded(submission, { userPromptTurns: [], submissions: [durable({ status: 'accepted_by_terminal' })] }), false, 'a later non-durable submission → false');
});

test('echoSuperseded — no acceptedAt and no durable later submission is never superseded', () => {
  const noStamp = { messageId: 'm1', sessionId: 's1', status: 'queued_by_agent' };
  assert.equal(echo.echoSuperseded(noStamp, { userPromptTurns: [{ timestampMs: 9_999_999 }], submissions: [] }), false, 'acceptedAt 0/missing → the turn rule cannot fire');
  assert.equal(echo.echoSuperseded({ ...noStamp, acceptedAt: 0 }, { userPromptTurns: [{ timestampMs: 9_999_999 }], submissions: [] }), false);
  // A durable later submission is still evidence, even with no acceptedAt on the echo.
  assert.equal(echo.echoSuperseded(noStamp, {
    userPromptTurns: [],
    submissions: [{ messageId: 'm2', sessionId: 's1', status: 'durable_user_message_seen', acceptedAt: 5 }],
  }), true);
  assert.equal(echo.echoSuperseded(null, { userPromptTurns: [{ timestampMs: 9_999_999 }] }), false, 'no submission → false');
  assert.equal(echo.echoSuperseded({ messageId: 'm1', sessionId: 's1', acceptedAt: 1_000 }), false, 'no options → false');
});

// ── Only a REAL human prompt turn supersedes — role 'user' alone is not enough ─────────
test('isHumanPromptTurn accepts only kind `user_prompt`; a context_note or kind-less row is NOT a prompt', () => {
  assert.equal(echo.isHumanPromptTurn({ role: 'user', kind: 'user_prompt' }), true);
  assert.equal(echo.isHumanPromptTurn({ role: 'user', kind: 'user_prompt', timestampMs: 5 }), true);
  // The phone's transcript page serves these as role 'user' too (`_v2RowToMessage` in
  // lib/session-messages-page.js; `userRowKind` in packages/shared/conversation-provenance.js): a task
  // notification, a [CTM] notice, a peer relay, a compaction summary. None proves the prompt reached
  // the agent, so none may hide the echo (the pre-fix `mobileReviewRole(item) === 'user'` test did).
  assert.equal(echo.isHumanPromptTurn({ role: 'user', kind: 'context_note', provenance: 'task_notification' }), false);
  assert.equal(echo.isHumanPromptTurn({ role: 'user', kind: 'context_note', provenance: 'compact_summary' }), false);
  // FAIL SAFE: an item with no kind at all is NOT a prompt turn. The echo stays; the server's durable
  // status (or the 30-min cap) clears it.
  assert.equal(echo.isHumanPromptTurn({ role: 'user' }), false, 'a kind-less role-user row is not a prompt');
  assert.equal(echo.isHumanPromptTurn({}), false);
  assert.equal(echo.isHumanPromptTurn(null), false);
  // normalizeMobileReviewMessage spreads `data` over the item, so the kind may arrive under `data`.
  assert.equal(echo.isHumanPromptTurn({ role: 'user', data: { kind: 'user_prompt' } }), true);
  assert.equal(echo.isHumanPromptTurn({ role: 'user', data: { kind: 'context_note' } }), false);
});

// ── The app's REAL guard, sliced from app.js — which turns it counts, and the fail-open ──
function loadEchoGuard() {
  const { extractFunctionSource } = require('./helpers/source-slice');
  const source = fs.readFileSync(APP_PATH, 'utf8');
  const context = {
    window: { CTMSentEcho: echo },
    console,
    state: { activeSession: { id: 's1' } },
    REMOTE_SUBMISSION_DURABLE_STATUSES: new Set(['durable_user_message_seen']),
    REMOTE_SUBMISSION_ACCEPTED_STATUSES: new Set(['accepted_by_terminal', 'durable_user_message_seen', 'queued_by_agent', 'response_started']),
    REMOTE_SUBMISSION_PROMPT_ECHO_MAX_AGE_MS: 30 * 60 * 1000,
    timelineTimestampMs: (item) => Number(item && item.timestampMs || 0) || null,
    activeRemoteSubmissionEntries: () => [],
    timelineMessagesCoverPhonePrompt: () => false,
    remoteSubmissionPromptEchoTimestamp: (submission) => Number(submission && submission.acceptedAt || 0) || Date.now(),
  };
  const extract = (name) => new Function('scope', `with (scope) { return (${extractFunctionSource(source, name).text}); }`)(context);
  context.isOptimisticPhoneTimelineMessage = extract('isOptimisticPhoneTimelineMessage');
  context.remoteSubmissionNeedsPromptEcho = extract('remoteSubmissionNeedsPromptEcho');
  return context;
}

test('isHumanPromptTurn wiring: the app guard counts only a kind `user_prompt` row — a context_note or kind-less row does NOT hide the echo', () => {
  const guard = loadEchoGuard();
  const acceptedAt = Date.now();
  const submission = { sessionId: 's1', status: 'queued_by_agent', acceptedAt, textPreview: 'please re-run the failing suite' };
  const row = (extra) => ({ role: 'user', text: 're-run the failing suite', timestampMs: acceptedAt, ...extra });

  // A context_note landing at/after acceptedAt is role 'user' but NOT a prompt: the echo must stay up.
  assert.equal(guard.remoteSubmissionNeedsPromptEcho(submission, [row({ kind: 'context_note', provenance: 'task_notification' })]), true, 'a context_note row does not supersede');
  // A row with no kind at all fails safe: not a prompt turn, the echo stays.
  assert.equal(guard.remoteSubmissionNeedsPromptEcho(submission, [row({})]), true, 'a kind-less row does not supersede');
  // A REAL human prompt turn at/after acceptedAt supersedes the echo.
  assert.equal(guard.remoteSubmissionNeedsPromptEcho(submission, [row({ kind: 'user_prompt' })]), false, 'a user_prompt row does supersede');
  // This echo's OWN optimistic phone row is never considered a turn.
  assert.equal(guard.remoteSubmissionNeedsPromptEcho(submission, [{ ...row({ kind: 'user_prompt' }), uuid: 'phone-queued-1' }]), true, 'an optimistic phone row is not a turn');
  // A prompt turn older than acceptedAt is not evidence the queue drained past this echo.
  assert.equal(guard.remoteSubmissionNeedsPromptEcho(submission, [row({ kind: 'user_prompt', timestampMs: acceptedAt - 60_000 })]), true, 'a turn older than acceptedAt does not supersede');
  // Nothing loaded yet: the echo stays (the 30-min cap owns the backstop).
  assert.equal(guard.remoteSubmissionNeedsPromptEcho(submission, []), true, 'no covered rows → the echo stays');
});

test('fail open: the guard never throws and never supersedes without the module, and a missing echoSuperseded is "not superseded"', () => {
  const guard = loadEchoGuard();
  const acceptedAt = Date.now();
  const submission = { sessionId: 's1', status: 'queued_by_agent', acceptedAt, textPreview: 'please re-run the failing suite' };
  const rows = [{ role: 'user', kind: 'user_prompt', text: 'x'.repeat(40), timestampMs: acceptedAt }];
  const saved = guard.window.CTMSentEcho;
  try {
    guard.window.CTMSentEcho = undefined; // the script never loaded (or a stale shell)
    assert.equal(guard.remoteSubmissionNeedsPromptEcho(submission, rows), true, 'no module ⇒ not superseded (the echo stays)');
    guard.window.CTMSentEcho = {}; // module present but without the two helpers
    assert.equal(guard.remoteSubmissionNeedsPromptEcho(submission, rows), true, 'no echoSuperseded/isHumanPromptTurn ⇒ not superseded');
  } finally {
    guard.window.CTMSentEcho = saved;
  }
});

// ── The compare trims the SUBMITTED side only, and fails open without the module ─────
test('only the reference (submitted/preview) side is trimmed — the transcript side is left intact', () => {
  const compare = loadAppCompare();
  const body = 'CHECK THE BUILD NOW AND REPORT BACK'; // 34 chars: above the 24-char containment floor
  const transcriptWithFragment = `${body} [Image #1`; // a transcript text whose own tail is a bare fragment
  // The transcript tail is NOT trimmed, so it never collapses into a bare body: the pair is compared as
  // written. (The bug's direction — submitted cut mid-token — is a case above.)
  assert.equal(compare.normalizedTimelineTextMatches(transcriptWithFragment, body), true, 'the body still matches through containment');
  assert.equal(compare.normalizedTimelineTextMatches(body, transcriptWithFragment), true, 'and in the other argument order too');
  // Identity fallback: with the module global gone the compare is normalization-only — the bug's
  // fragment case is missed (as before the fix) but nothing throws and the length gate still applies.
  const complete = `${body}\n\n[Image #1: "/data/long-path/x.png"]`;
  const cut = complete.slice(0, complete.indexOf('[Image #1') + 10);
  assert.equal(compare.normalizedTimelineTextMatches(complete, cut), true, 'with the module, the submitted-side cut matches');
  const saved = compare.window.CTMSentEcho;
  try {
    compare.window.CTMSentEcho = undefined;
    assert.equal(compare.normalizedTimelineTextMatches(complete, cut), false, 'without the module the cut is NOT matched (pre-fix behaviour), and it does not throw');
  } finally {
    compare.window.CTMSentEcho = saved;
  }
});

// ── The probe — accepted, with the reasoning recorded here ──
test('a submitted text cut at a bare `[Image #1` still matches a transcript with the complete token', () => {
  const compare = loadAppCompare();
  // The probe's "different prompt" — the SAME body, the submitted side truncated at a bare token, against
  // a transcript carrying the full token. Both texts fit inside the server's 240-char preview, so the
  // difference is real; the 200-char shared body dominates the containment and the pair matches.
  const body = 'A'.repeat(200);
  const submitted = `${body} [Image #1`;
  const transcript = `${body} [Image #1: "/x.png"]`;
  assert.equal(compare.normalizedTimelineTextMatches(transcript, submitted), true, 'candidate=transcript, reference=submitted → true');
  assert.equal(compare.normalizedTimelineTextMatches(submitted, transcript), true, 'the reverse order → true');
  // The pre-fix compare (no trim at all) also said true — the trim on one side is NOT what admits this pair.
  assert.equal(preFixMatch(compare, transcript, submitted), true);
  // Accepted: (1) the composer writes a COMPLETE `[Image #N: "path"]` token — an image placeholder
  // expanded where it sits — so a submitted text ending in a bare `[Image #N` cannot come from a real submit; (2) the shared body
  // is 200 chars of evidence that this IS the same prompt; (3) the failure mode is a hidden echo for a
  // prompt we have positive evidence was delivered. The trim only ever REMOVES the submitted side's
  // truncated token — it can never manufacture the shared body this match rests on.
});

// ── The script is loaded before app.js, precached, and in the mobile shell manifest ───
test('public/m/index.html loads pending-echo.js before app.js and sw.js precaches it', () => {
  const index = fs.readFileSync(path.join(CTM_DIR, 'public', 'm', 'index.html'), 'utf8');
  const load = index.indexOf('<script src="/m/pending-echo.js');
  const app = index.indexOf('<script src="/m/app.js');
  assert.ok(load > 0 && app > 0 && load < app, 'loaded before app.js');
  const sw = fs.readFileSync(path.join(CTM_DIR, 'public', 'm', 'sw.js'), 'utf8');
  assert.match(sw, /'\/m\/pending-echo\.js\?v=__CTM_MOBILE_ASSET__'/, 'precached for an offline boot');
});

test('server/init/12.js MOBILE_SHELL_FILES lists public/m/pending-echo.js (the shell manifest drives the boot snapshot)', () => {
  const init = fs.readFileSync(path.join(CTM_DIR, 'server', 'init', '12.js'), 'utf8');
  assert.match(init, /S\.MOBILE_SHELL_FILES = Object\.freeze\(\[/, 'the manifest is declared');
  assert.match(init, /'packages\/ctm\/public\/m\/pending-echo\.js'/, 'pending-echo.js is in MOBILE_SHELL_FILES');
});
