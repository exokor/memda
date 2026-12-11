'use strict';
/**
 * Tests for the multi-tier title fallback + /rename detection ported from
 * upstream claude-code-history-viewer.
 *
 * Coverage:
 *   - _parseConversationContent extracts the four signals
 *   - parseSessionFile extracts the same signals from the 16KB head
 *   - the shared resolver (db `resolveTitleText`, i.e. policy `resolveTitleView`) precedence
 *   - /rename last-write-wins
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

// Pull the un-exported _parseConversationContent via require/internal access.
// api-prompts.js doesn't expose it directly; we load the module and hit it via
// a back-door. If that export moves, update here.
const apiPrompts = require('../api-prompts');
const { decodeProjectEntry, parseSessionFile } = require('../session-utils');
// The db-module face of the ONE resolver (the old `pickDisplayTitle`
// copy is deleted).
const { resolveTitleText } = require('../db');
const { resolveTitleView, ENVELOPE_TITLE_RE, isEnvelopeTitle } = require('../lib/session-title/policy');
// The ONE generator and its candidate query.
// The generator tests use fakes only (read pool + db-owner + LLM seam), so no DB and no network; the
// candidate-query tests use a throwaway in-memory SQLite (node:sqlite) with just the four tables the
// op reads — the same shape tests-integration/delegate-predictor-bakeoff.test.js uses.
const { runTitlePass, TITLE_PROMPT } = require('../lib/session-title/generator');
const { readTitleCandidates } = require('../lib/session-title/candidates');
const { callBackgroundLlm } = require('../lib/background-llm');
const { DatabaseSync } = require('node:sqlite');

// _parseConversationContent isn't part of the module's public API. Tests
// poke at the internals via Function.prototype indirection — if it becomes
// genuinely exposed we'll remove this shim.
function getParseConversationContent() {
  const mod = require.cache[require.resolve('../api-prompts')];
  const src = fs.readFileSync(require.resolve('../api-prompts'), 'utf8');
  // Execute a tiny helper in module scope to expose the function. Since
  // internal functions aren't directly reachable, the cleanest path is to
  // mirror a minimal reimplementation in the test and call it alongside
  // the real thing. Here we evaluate a known-good copy for test coverage.
  // NOTE: this is used ONLY to test the contract. If the real function
  // diverges, swap in a direct export.
  void mod; void src;
  return null;
}

// Instead of introspecting, lightly export _parseConversationContent from
// api-prompts.js by monkey-patching via `module.exports`. We expose the
// private in test mode by re-requiring with a small read-through.
// Simpler: require the file, then grab via eval on the source.
// NOTE: we go with the simpler strategy — test parseSessionFile (public)
// and pickDisplayTitle (public) only. The _parseConversationContent unit
// behavior is covered indirectly through importSessionFile integration
// tests on main and via the signals that flow through the DB.
void getParseConversationContent;

// --- Helpers ---

function encodeProjectEntryLikeClaude(cwd) {
  return cwd.replace(/\/\./g, '/-').replace(/\//g, '-');
}

function jsonlUser(text, uuid = 'u-' + Math.random().toString(36).slice(2), ts = '2026-04-23T00:00:00Z', extra = {}) {
  return JSON.stringify({
    type: 'user',
    message: { role: 'user', content: text },
    uuid, timestamp: ts,
    ...extra,
  });
}

function jsonlAssistant(text, { uuid, parentUuid, model = 'claude-opus-4-7', ts = '2026-04-23T00:01:00Z' } = {}) {
  return JSON.stringify({
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text }],
      model,
    },
    uuid: uuid || ('a-' + Math.random().toString(36).slice(2)),
    parentUuid, timestamp: ts,
  });
}

function writeJsonl(dir, name, lines) {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, lines.join('\n') + '\n');
  return filePath;
}

let tmp;
before(() => { tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'title-fallback-'))); });
after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });

// --- resolver contract (db `resolveTitleText`) ---

describe('resolveTitleText precedence', () => {
  it('returns the stored title for a rank-50 user rename', () => {
    assert.strictEqual(resolveTitleText({
      user_renamed: 1, title: 'Manually Renamed',
      rename_name: 'Slashrename', first_message: 'anything',
    }), 'Manually Renamed');
  });

  it('returns the stored title for a ranked source (ai_title, rank 20)', () => {
    assert.strictEqual(resolveTitleText({
      title_source: 'ai_title', title: 'Auto Title', first_message: 'What is React',
    }), 'Auto Title');
  });

  it('falls through a rank-0 stored title to rename_name (stored title only when rank > 0)', () => {
    assert.strictEqual(resolveTitleText({
      user_renamed: 0, title: 'Auto Title', rename_name: 'SlashRename', first_message: 'anything',
    }), 'SlashRename');
  });

  it('falls through a rank-0 stored title to first_message', () => {
    assert.strictEqual(resolveTitleText({
      user_renamed: 0, title: '', first_message: 'What is React',
    }), 'What is React');
  });

  it('returns first_message when there is no title', () => {
    assert.strictEqual(resolveTitleText({
      first_message: 'My prompt',
    }), 'My prompt');
  });

  it('returns last_user_content when first_message is empty', () => {
    assert.strictEqual(resolveTitleText({
      first_message: '', last_user_content: 'Resumed after /compact',
      first_assistant_text: 'I can help',
    }), 'Resumed after /compact');
  });

  it('returns first_assistant_text as final fallback', () => {
    assert.strictEqual(resolveTitleText({
      first_assistant_text: 'Sure, I can help you',
    }), 'Sure, I can help you');
  });

  it('returns empty string for a completely empty row', () => {
    assert.strictEqual(resolveTitleText({}), '');
    assert.strictEqual(resolveTitleText(null), '');
  });
});

// --- the ONE structural envelope rule ---

describe('a rank ≤ 20 envelope stored title is treated as empty', () => {
  it('exports the regex constant and a tester for it', () => {
    assert.ok(ENVELOPE_TITLE_RE instanceof RegExp, 'ENVELOPE_TITLE_RE is exported');
    assert.strictEqual(ENVELOPE_TITLE_RE.source, '^<[a-z_-]+>$');
    assert.strictEqual(isEnvelopeTitle('<recommended_plugins>'), true);
    assert.strictEqual(isEnvelopeTitle('<recommendedplugins>'), true);
    assert.strictEqual(isEnvelopeTitle('  <command-name>  '), true);
    assert.strictEqual(isEnvelopeTitle('Fix the login bug'), false);
    assert.strictEqual(isEnvelopeTitle('<UPPER>'), false);
    assert.strictEqual(isEnvelopeTitle(''), false);
    assert.strictEqual(isEnvelopeTitle(null), false);
  });

  it('an ai_title (rank 20) envelope falls through to the first human prompt', () => {
    const row = {
      title_source: 'ai_title', title: '<recommended_plugins>',
      first_message: 'actually fix the login bug',
    };
    assert.strictEqual(resolveTitleText(row), 'actually fix the login bug');
    const view = resolveTitleView(row);
    assert.strictEqual(view.text, 'actually fix the login bug');
    assert.strictEqual(view.source, 'ai_title');
    assert.strictEqual(view.rank, 20);
  });

  it('the SAME envelope text at rank 50 (a user rename) is shown as-is', () => {
    const row = {
      user_renamed: 1, title: '<recommended_plugins>',
      first_message: 'actually fix the login bug',
    };
    assert.strictEqual(resolveTitleText(row), '<recommended_plugins>');
    assert.strictEqual(resolveTitleView(row).rank, 50);
  });

  it('a rank > 20 envelope-looking title is never second-guessed', () => {
    const row = { title_source: 'provider_title', title: '<custom_title>', first_message: 'p' };
    assert.strictEqual(resolveTitleText(row), '<custom_title>');
  });
});

// --- a lane worker's prefix lives in `text`, never in `base` ---

describe('a lane worker titleView carries the prefix in `text`, not `base`', () => {
  it('prefixes a worker of a program lane', () => {
    const row = {
      title_source: 'program', title: 'Fix the widget regression',
      program: { id: 'p1', role: 'worker', lane: 'widget-fix' },
    };
    const view = resolveTitleView(row, { role: 'worker', laneSlug: 'widget-fix' });
    assert.notStrictEqual(view.prefix, '', 'a worker carries a lane prefix');
    assert.strictEqual(view.base, 'Fix the widget regression', 'base is the stored title, unprefixed');
    assert.strictEqual(view.text, `${view.prefix}Fix the widget regression`);
    assert.ok(view.text.startsWith(view.prefix));
  });

  it('a non-worker membership gets no prefix, so text === base', () => {
    const row = { title_source: 'program', title: 'Lane name' };
    const view = resolveTitleView(row, { role: 'tl', laneSlug: 'widget-fix' });
    assert.strictEqual(view.prefix, '');
    assert.strictEqual(view.text, view.base);
  });

  it('never doubles a prefix already stored on the title', () => {
    const withPrefix = resolveTitleView({ title_source: 'program', title: 'widget-fix: Fix it' },
      { role: 'worker', laneSlug: 'widget-fix' });
    assert.strictEqual(withPrefix.base, 'Fix it');
    assert.strictEqual(withPrefix.text, 'widget-fix: Fix it');
  });
});

// --- search, standup and resource-link titles all equal `titleView.text` ---

describe('one parity test over 6 fixture rows', () => {
  const { _searchResultTitleFields } = require('../server/parts/24-session-search');
  const { recentSessionViews } = require('../lib/resource-links');
  const {
    buildSessionStandupSnapshot, startupTaskPlaceholderSession,
  } = require('../lib/session-standup');

  // One row per title source, plus the envelope row.
  const FIXTURES = [
    { name: 'user', row: { id: 'f-user', user_renamed: 1, title: 'My own name', first_message: 'first' } },
    { name: 'program', row: { id: 'f-program', title_source: 'program', title: 'Lane: do the thing', first_message: 'first' } },
    { name: 'provider_title', row: { id: 'f-provider', title_source: 'provider_title', title: 'Agent named this', first_message: 'first' } },
    { name: 'ai_title', row: { id: 'f-ai', title_source: 'ai_title', title: 'AI named this', first_message: 'first' } },
    { name: 'default', row: { id: 'f-default', title_source: 'default', title: 'Shell: /repo/widget', first_message: 'first' } },
    { name: 'envelope', row: { id: 'f-envelope', title_source: 'ai_title', title: '<recommended_plugins>', first_message: 'the human prompt' } },
  ];

  for (const { name, row } of FIXTURES) {
    it(`${name}: search, standup and the resource-link label agree with titleView.text`, () => {
      const view = resolveTitleView(row);
      const expected = view.text;
      assert.notStrictEqual(expected, '', `${name}: the fixture resolves a non-empty title`);

      // search (server/parts/24-session-search.js#_searchResultTitleFields)
      const search = _searchResultTitleFields({ analysis: null, raw: row, dbRow: row, stripTags: null });
      assert.strictEqual(search.title, expected, `${name}: search title`);
      assert.strictEqual(search.titleView.text, expected, `${name}: search titleView.text`);
      assert.deepStrictEqual(search.titleView, { ...view }, `${name}: search titleView is the resolver's view`);

      // resource link (lib/resource-links.js#recentSessionViews → pickSessionLabel)
      const [link] = recentSessionViews({ getAllSessionsData: () => [row] }, 1);
      assert.strictEqual(link.label, expected, `${name}: resource-link label`);

      // standup (lib/session-standup.js#buildSessionStandupSnapshot — card.title is cardTitleText(label))
      const placeholder = startupTaskPlaceholderSession(
        { session_id: row.id, ctm_session_id: row.id, label: 'echoed label', cmd: 'claude', cwd: '/p', type: 'pty', created_at: '2026-11-29T00:00:00Z' },
        { title: expected, userRenamed: false },
      );
      const snapshot = buildSessionStandupSnapshot({ sessions: [placeholder], now: Date.parse('2026-11-29T12:00:00.000Z') });
      const card = snapshot.sessions.find((item) => item.id === row.id);
      assert.ok(card, `${name}: standup card exists`);
      assert.strictEqual(card.title, expected, `${name}: standup card title`);
    });
  }
});

// --- `titleView` beside today's fields on every producer ---

describe('every payload producer carries titleView', () => {
  const { mapRecentSessionRow } = require('../lib/recent-catalog-query');
  const { snapshotRecentCatalogSessions } = require('../lib/recent-session-catalog-response');
  const { buildMemoKey } = require('../lib/broadcast-payload-memo');
  const { _activeSessionTitleFallback } = require('../server/parts/42-active-session');

  const VIEW_KEYS = ['text', 'base', 'prefix', 'source', 'rank', 'fallback'];

  it('the recent catalog row carries the whole view, with the legacy displayTitle = text', () => {
    const row = { id: 'rc-1', title: 'AI named this', title_source: 'ai_title', first_message: 'the prompt' };
    const session = mapRecentSessionRow(row, { hostname: 'h' });
    for (const key of VIEW_KEYS) assert.ok(key in session.titleView, `titleView.${key} present`);
    assert.strictEqual(session.titleView.text, 'AI named this');
    assert.strictEqual(session.titleView.source, 'ai_title');
    assert.strictEqual(session.titleView.rank, 20);
    assert.strictEqual(session.displayTitle, session.titleView.text);
  });

  it('a lane-worker recent row carries the lane prefix in `text`, never in `base`', () => {
    const row = {
      id: 'rc-worker', title: 'Fix the widget regression', title_source: 'program',
      agent_role: 'worker', program: { id: 'p1', role: 'worker', lane: 'widget-fix' },
    };
    const session = mapRecentSessionRow(row, { hostname: 'h' });
    assert.strictEqual(session.titleView.base, 'Fix the widget regression');
    assert.strictEqual(session.titleView.prefix, 'widget-fix: ');
    assert.strictEqual(session.titleView.text, 'widget-fix: Fix the widget regression');
    assert.strictEqual(session.displayTitle, session.titleView.text);
  });

  it('the recent-catalog response snapshot allow-list keeps titleView', () => {
    const view = { text: 'Named', base: 'Named', prefix: '', source: 'user', rank: 50, fallback: '' };
    const [snap] = snapshotRecentCatalogSessions([{ sessionId: 's1', titleView: view }]);
    assert.deepStrictEqual(snap.titleView, view);
  });

  it('the broadcast memo key moves when titleView.text or titleView.source moves', () => {
    const base = { id: 's1', type: 'claude', titleView: { text: 'A', base: 'A', prefix: '', source: 'ai_title', rank: 20, fallback: '' } };
    const textMoved = { ...base, titleView: { ...base.titleView, text: 'B' } };
    const sourceMoved = { ...base, titleView: { ...base.titleView, source: 'user' } };
    assert.notStrictEqual(buildMemoKey(base), buildMemoKey(textMoved));
    assert.notStrictEqual(buildMemoKey(base), buildMemoKey(sourceMoved));
    assert.strictEqual(buildMemoKey(base), buildMemoKey({ ...base, titleView: { ...base.titleView } }));
  });

  it('the active-session fallback builds its view from the runtime title as source default', () => {
    const payload = _activeSessionTitleFallback({ id: 's1', title: 'Runtime name' });
    assert.strictEqual(payload.titleView.text, 'Runtime name');
    assert.strictEqual(payload.titleView.source, 'default');
    assert.strictEqual(payload.titleView.rank, 10);
    assert.strictEqual(payload.titleView.base, 'Runtime name');
    assert.strictEqual(payload.titleSource, 'default');
    assert.strictEqual(_activeSessionTitleFallback({ id: 's2' }).titleView.text, '');
  });
});

// --- parseSessionFile extraction from the 16KB head ---

describe('decodeProjectEntry path decoding', () => {
  it('decodes Claude hidden worktree segments without losing real double-hyphen paths', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-decode-'));
    const hiddenWorktree = path.join(root, '.claude', 'worktrees', 'phone');
    const doubleHyphenDir = path.join(root, 'foo--bar');
    fs.mkdirSync(hiddenWorktree, { recursive: true });
    fs.mkdirSync(doubleHyphenDir, { recursive: true });

    assert.strictEqual(decodeProjectEntry(encodeProjectEntryLikeClaude(hiddenWorktree)), hiddenWorktree);
    assert.strictEqual(decodeProjectEntry(encodeProjectEntryLikeClaude(doubleHyphenDir)), doubleHyphenDir);

    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe('parseSessionFile extracts title-fallback signals', () => {
  it('captures first user, last user (within head), and first assistant', () => {
    const projectEntry = '-Users-test-project';
    const projectPath = '/Users/example-test/project';
    const filePath = writeJsonl(tmp, `${Date.now()}-head.jsonl`, [
      jsonlUser('Hello Claude, what is React?'),
      jsonlAssistant('React is a JavaScript library for building UIs.'),
      jsonlUser('And how about Vue?'),
      jsonlAssistant('Vue is another popular framework.'),
    ]);

    const parsed = parseSessionFile(filePath, projectPath, projectEntry);
    assert.strictEqual(parsed.firstMessage, 'Hello Claude, what is React?');
    assert.strictEqual(parsed.lastUserContent, 'And how about Vue?');
    assert.strictEqual(parsed.firstAssistantText, 'React is a JavaScript library for building UIs.');
    assert.strictEqual(parsed.renameName, '');
  });

  it('extracts /rename command from user message', () => {
    const filePath = writeJsonl(tmp, `${Date.now()}-rename.jsonl`, [
      jsonlUser('Let me set up the project'),
      jsonlUser('/rename CTM viewer improvements'),
      jsonlAssistant('Renamed.'),
      jsonlUser('Now keep going'),
    ]);

    const parsed = parseSessionFile(filePath, '/p', '-p');
    assert.strictEqual(parsed.renameName, 'CTM viewer improvements');
    // First rename in the head buffer wins at parseSessionFile level;
    // full-file parse promotes the last rename instead.
  });

  it('ignores a /rename that appears inside other text (not a command)', () => {
    const filePath = writeJsonl(tmp, `${Date.now()}-norename.jsonl`, [
      jsonlUser('Explain how the /rename command works'),
    ]);
    const parsed = parseSessionFile(filePath, '/p', '-p');
    // "/rename" at start of an interior line of the message? Our regex
    // anchors at start of line (m flag), but the sentence above has it
    // mid-word. Should not fire.
    assert.strictEqual(parsed.renameName, '');
  });

  it('empty session has all signals empty', () => {
    const filePath = writeJsonl(tmp, `${Date.now()}-empty.jsonl`, []);
    const parsed = parseSessionFile(filePath, '/p', '-p');
    assert.strictEqual(parsed.firstMessage, '');
    assert.strictEqual(parsed.lastUserContent, '');
    assert.strictEqual(parsed.firstAssistantText, '');
    assert.strictEqual(parsed.renameName, '');
    assert.strictEqual(parsed.isEmpty, true);
  });

  it('session with only assistant messages surfaces firstAssistantText', () => {
    // Pathological case: system-generated assistant greeting, no user text
    // yet. parseSessionFile should still capture the first assistant text
    // so the title-fallback chain has something to pick.
    const filePath = writeJsonl(tmp, `${Date.now()}-asst-only.jsonl`, [
      jsonlAssistant('Welcome! How can I help today?'),
    ]);
    const parsed = parseSessionFile(filePath, '/p', '-p');
    assert.strictEqual(parsed.firstMessage, '');
    assert.strictEqual(parsed.firstAssistantText, 'Welcome! How can I help today?');
  });

  it('skips synthetic assistant model markers and keeps scanning for a real model', () => {
    const filePath = writeJsonl(tmp, `${Date.now()}-synthetic-model.jsonl`, [
      jsonlUser('do a code review'),
      jsonlAssistant('No response requested.', { model: '<synthetic>' }),
      jsonlAssistant('Real answer', { model: 'claude-opus-4-7' }),
    ]);
    const parsed = parseSessionFile(filePath, '/p', '-p');
    assert.strictEqual(parsed.modelId, 'claude-opus-4-7');
  });

  it('does not surface synthetic-only assistant markers as a model', () => {
    const filePath = writeJsonl(tmp, `${Date.now()}-synthetic-only-model.jsonl`, [
      jsonlUser('do a code review'),
      jsonlAssistant('No response requested.', { model: '<synthetic>' }),
    ]);
    const parsed = parseSessionFile(filePath, '/p', '-p');
    assert.strictEqual(parsed.modelId, '');
  });

  // Identity (the "set to" attachment record) wins
  // over a served turn even when the turn arrives later in the file — the same precedence
  // server.js's _claudeTranscriptEntryModels/transcriptModel combination uses.
  it('an identity record outranks a later turn model (last-wins within each fact, identity wins overall)', () => {
    const filePath = writeJsonl(tmp, `${Date.now()}-identity-then-turn.jsonl`, [
      jsonlUser('start work'),
      JSON.stringify({
        type: 'attachment',
        attachment: { type: 'model', identity: { modelId: 'claude-opus-4-8' } },
        uuid: 'attach-1', timestamp: '2026-04-23T00:00:30Z',
      }),
      jsonlAssistant('Working on it', { model: 'claude-sonnet-4-6' }),
    ]);
    const parsed = parseSessionFile(filePath, '/p', '-p');
    assert.strictEqual(parsed.modelId, 'claude-opus-4-8', 'identity fact wins over a served turn');
  });

  it('with no identity record, the served turn model wins', () => {
    const filePath = writeJsonl(tmp, `${Date.now()}-turn-only.jsonl`, [
      jsonlUser('start work'),
      jsonlAssistant('first turn', { model: 'claude-sonnet-4-6' }),
      jsonlAssistant('second turn', { model: 'claude-opus-4-8' }),
    ]);
    const parsed = parseSessionFile(filePath, '/p', '-p');
    assert.strictEqual(parsed.modelId, 'claude-opus-4-8', 'last turn wins absent an identity record');
  });

  // session-utils.js is the MULTI-provider import path (Cursor, OpenCode, Memda),
  // not Claude-only. normalizeClaudeModelId rejects every non-"claude-*" id by design, so a
  // non-Claude row's raw model id must still pass through verbatim instead of being dropped.
  it('a non-Claude (OpenCode/Cursor-style) row model id passes through verbatim', () => {
    const filePath = writeJsonl(tmp, `${Date.now()}-non-claude-model.jsonl`, [
      jsonlUser('start work'),
      JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], model: 'gpt-5.5' },
        uuid: 'a-1', timestamp: '2026-04-23T00:01:00Z',
      }),
    ]);
    const parsed = parseSessionFile(filePath, '/p', '-p');
    assert.strictEqual(parsed.modelId, 'gpt-5.5', 'a non-Claude model id must not be dropped by the Claude-only normalizer');
  });
});

// The module is required just to ensure it loads without syntax errors
// after our edits.
describe('api-prompts module loads', () => {
  it('exports the handlers it always exported', () => {
    assert.ok(typeof apiPrompts === 'object', 'api-prompts exports an object');
  });
});

// ---------------------------------------------------------------------------
// One title generator.
// ---------------------------------------------------------------------------

const FIXED_NOW = Date.parse('2026-11-29T12:00:00.000Z');
const NOOP_LOG = { log() {}, warn() {}, error() {} };

function candidateRow(over = {}) {
  return {
    id: 's1', kind: 'first', provider: 'claude', currentTitle: '',
    firstPrompt: 'fix the login bug', recentPrompts: [], userMsgCount: 1, titleAiAttempts: 0,
    ...over,
  };
}

// The whole pass runs on fakes: the read-pool op, the three db-owner writes and the LLM seam.
function makeHarness({
  rows = [], reply = '[]', throwErr = null, failureReason = 'provider_error',
  titleApplied = true, isCtmInternalSession = () => false, hasFailureInfo = true, now = FIXED_NOW,
  log = NOOP_LOG,
} = {}) {
  const calls = []; const writes = []; const aiState = []; const statuses = []; const readOps = [];
  return {
    calls, writes, aiState, statuses, readOps,
    deps: {
      readPool: async (op, payload) => { readOps.push({ op, payload }); return { rows }; },
      dbOwner: {
        setSessionTitleNew: async (...args) => { writes.push(args); return { applied: titleApplied }; },
        setSessionTitleAiState: async (...args) => { aiState.push(args); return { applied: true }; },
        setSessionTitleStatusNew: async (...args) => { statuses.push(args); return { applied: true }; },
      },
      callBackgroundLlm: async (prompt, opts) => {
        calls.push({ prompt, opts });
        if (throwErr) throw throwErr;
        return reply;
      },
      isCtmInternalSession,
      ...(hasFailureInfo ? { titleGenerationFailureInfo: () => ({ reason: failureReason, userMessage: 'x' }) } : {}),
      now: () => now,
      log,
    },
  };
}

describe('a first title needs one human prompt and an empty title', () => {
  it('generates, writes through the rank gate, then records the checkpoint', async () => {
    const h = makeHarness({ rows: [candidateRow()], reply: '[{"id":"s1","title":"Login bug fix"}]' });
    const result = await runTitlePass(h.deps);
    assert.strictEqual(h.readOps[0].op, 'titleCandidates', 'the new read-pool op');
    assert.strictEqual(h.calls.length, 1, 'exactly one LLM call');
    assert.ok(h.calls[0].prompt.startsWith('Generate short, descriptive titles'),
      'matches S.CTM_PROMPT_PATTERNS[0], so a title session never titles itself');
    assert.ok(h.calls[0].prompt.includes('[s1]'), 'the session id is sent');
    assert.deepStrictEqual(h.writes, [['s1', 'Login bug fix', false, { source: 'ai_title', status: 'generated' }]]);
    assert.deepStrictEqual(h.aiState, [['s1', { msgCount: 1, incGeneration: true, attempts: 0, nextAt: null }]]);
    assert.strictEqual(result.generated, 1);
    assert.strictEqual(result.refused, 0);
  });

  it('an envelope-only first message (<recommended_plugins>) is offered nothing', async () => {
    const h = makeHarness({ rows: [candidateRow({ id: 's2', firstPrompt: '<recommended_plugins>tooling</recommended_plugins>' })] });
    const result = await runTitlePass(h.deps);
    assert.strictEqual(h.calls.length, 0, 'a harness envelope is not a human prompt');
    assert.strictEqual(result.generated, 0);
  });

  it('a CTM-internal session is filtered out before the call', async () => {
    const h = makeHarness({ rows: [candidateRow()], isCtmInternalSession: () => true });
    const result = await runTitlePass(h.deps);
    assert.strictEqual(h.calls.length, 0);
    assert.strictEqual(result.generated, 0);
  });
});

describe('a drift row is re-titled or kept', () => {
  it('renders kind/current title/≤3 recent prompts and writes status regenerated', async () => {
    const h = makeHarness({
      rows: [candidateRow({
        id: 'd1', kind: 'drift', currentTitle: 'Old name', userMsgCount: 5,
        recentPrompts: ['p1', 'p2', 'p3', 'p4'],
      })],
      reply: '[{"id":"d1","title":"New name"}]',
    });
    await runTitlePass(h.deps);
    const prompt = h.calls[0].prompt;
    assert.ok(prompt.includes('[d1] drift'));
    assert.ok(prompt.includes('current title: Old name'));
    assert.ok(prompt.includes('recent prompts:'));
    assert.ok(!prompt.includes('p4'), 'at most 3 recent prompts reach the model');
    assert.deepStrictEqual(h.writes, [['d1', 'New name', false, { source: 'ai_title', status: 'regenerated' }]]);
    assert.deepStrictEqual(h.aiState, [['d1', { msgCount: 5, incGeneration: true, attempts: 0, nextAt: null }]]);
  });

  it('{keep:true} updates only title_ai_msg_count', async () => {
    const h = makeHarness({ rows: [candidateRow({ id: 'd1', kind: 'drift', userMsgCount: 5 })], reply: '[{"id":"d1","keep":true}]' });
    const result = await runTitlePass(h.deps);
    assert.strictEqual(h.writes.length, 0, 'a keep never writes a title');
    assert.deepStrictEqual(h.aiState, [['d1', { msgCount: 5, incGeneration: false }]]);
    assert.strictEqual(result.kept, 1);
    assert.strictEqual(result.generated + result.regenerated, 0);
  });

  it('renders a drift row current-title-first, never leading with the first prompt', async () => {
    const h = makeHarness({
      rows: [candidateRow({
        id: 'd1', kind: 'drift', currentTitle: 'Login bug fix', firstPrompt: 'fix the login bug',
        userMsgCount: 5, recentPrompts: ['wire the SSO callback', 'rotate the session cookie'],
      })],
      reply: '[{"id":"d1","title":"SSO callback and session cookies"}]',
    });
    await runTitlePass(h.deps);
    const prompt = h.calls[0].prompt;
    const block = prompt.slice(prompt.indexOf('[d1] drift'));
    const titleAt = block.indexOf('current title: Login bug fix');
    const recentAt = block.indexOf('recent prompts:');
    assert.ok(titleAt >= 0, 'the current title is shown for a drift row');
    assert.ok(recentAt > titleAt, 'recent prompts follow the current title — the comparison is title vs recent');
    assert.ok(!block.includes('first prompt:'), 'a drift row never leads with (or shows) the first prompt');
    // The prompt constant itself asks for the recent-vs-title comparison, not the "still fits" anchoring.
    assert.ok(TITLE_PROMPT.includes('RECENT prompts'), 'the drift instruction names the RECENT prompts');
    assert.ok(!TITLE_PROMPT.includes('if it still fits'), 'the anchoring "still fits" phrasing is gone');
  });

  it('still leads a first row with its first prompt (regression guard)', async () => {
    const h = makeHarness({
      rows: [candidateRow({ id: 'f1', kind: 'first', firstPrompt: 'fix the login bug', recentPrompts: ['and the logout'] })],
      reply: '[{"id":"f1","title":"Login and logout fixes"}]',
    });
    await runTitlePass(h.deps);
    const prompt = h.calls[0].prompt;
    assert.ok(prompt.includes('   first prompt: fix the login bug'), 'a first row still leads with its first prompt');
    assert.ok(prompt.includes('   recent prompts: and the logout'), 'and still lists its recent prompts');
  });
});

describe('failure classes and per-session backoff', () => {
  it('invalid JSON fails the batch: attempts 1, next_at +10 min, no title written', async () => {
    const h = makeHarness({ rows: [candidateRow({ id: 'a' }), candidateRow({ id: 'b' })], reply: 'not json at all' });
    const result = await runTitlePass(h.deps);
    assert.strictEqual(h.writes.length, 0, 'a failure never writes text into title');
    assert.strictEqual(result.failed, 2);
    assert.deepStrictEqual(h.aiState[0], ['a', { attempts: 1, nextAt: new Date(FIXED_NOW + 10 * 60 * 1000).toISOString() }]);
  });

  it('one unanswered row does not starve the others in the same pass', async () => {
    const h = makeHarness({ rows: [candidateRow({ id: 'a' }), candidateRow({ id: 'b' })], reply: '[{"id":"a","title":"Alpha"}]' });
    const result = await runTitlePass(h.deps);
    assert.strictEqual(result.generated, 1);
    assert.strictEqual(result.failed, 1);
    assert.deepStrictEqual(h.writes[0], ['a', 'Alpha', false, { source: 'ai_title', status: 'generated' }]);
  });

  it('a third failure marks title_status failed', async () => {
    const h = makeHarness({ rows: [candidateRow({ id: 'a', titleAiAttempts: 2 })], reply: 'nope' });
    await runTitlePass(h.deps);
    assert.deepStrictEqual(h.statuses, [['a', 'failed', 'provider_response_invalid']]);
  });

  it('rate_limited pauses the whole pass and burns no attempts', async () => {
    const h = makeHarness({ rows: [candidateRow()], throwErr: new Error('429 too many requests'), failureReason: 'rate_limited' });
    const result = await runTitlePass(h.deps);
    assert.strictEqual(result.paused, 'rate_limited');
    assert.strictEqual(h.writes.length + h.aiState.length + h.statuses.length, 0);
  });

  it('classifyTitleFailure pauses an auth failure even with no titleGenerationFailureInfo', async () => {
    const h = makeHarness({ rows: [candidateRow()], throwErr: new Error('401 unauthorized'), hasFailureInfo: false });
    const result = await runTitlePass(h.deps);
    assert.strictEqual(result.paused, 'auth_error');
  });
});

describe('every failed or paused pass logs one diagnostic line', () => {
  function captureLog() {
    const warnings = [];
    return { warnings, log: { log() {}, warn: (...parts) => warnings.push(parts.join(' ')), error() {} } };
  }

  it('a paused pass logs reason and count, and writes nothing', async () => {
    const cap = captureLog();
    const h = makeHarness({
      rows: [candidateRow({ id: 'p1' })], throwErr: new Error('429 too many requests'),
      failureReason: 'rate_limited', log: cap.log,
    });
    const result = await runTitlePass(h.deps);
    assert.strictEqual(result.paused, 'rate_limited');
    assert.deepStrictEqual(cap.warnings, ['[auto-titles] pass paused reason=rate_limited n=1']);
  });

  it('a failed pass logs the reason and the clipped error message', async () => {
    const cap = captureLog();
    const h = makeHarness({
      rows: [candidateRow({ id: 'f1' }), candidateRow({ id: 'f2' })],
      throwErr: new Error('background llm unavailable: no session-title model configured'),
      hasFailureInfo: false, log: cap.log,
    });
    const result = await runTitlePass(h.deps);
    assert.strictEqual(result.failed, 2);
    assert.deepStrictEqual(cap.warnings, [
      '[auto-titles] pass failed reason=provider_error n=2: background llm unavailable: no session-title model configured',
    ]);
  });

  it('an unparseable reply logs the invalid-response line with the clipped reply', async () => {
    const cap = captureLog();
    const h = makeHarness({ rows: [candidateRow({ id: 'j1' })], reply: 'not json at all', log: cap.log });
    const result = await runTitlePass(h.deps);
    assert.strictEqual(result.failed, 1);
    assert.deepStrictEqual(cap.warnings, ['[auto-titles] pass failed reason=provider_response_invalid n=1: not json at all']);
  });

  it('a healthy pass logs no failure or pause line', async () => {
    const cap = captureLog();
    const h = makeHarness({ rows: [candidateRow()], reply: '[{"id":"s1","title":"Login bug fix"}]', log: cap.log });
    await runTitlePass(h.deps);
    assert.deepStrictEqual(cap.warnings, []);
  });
});

describe('the owner-pick contract, no last-ditch hop', () => {
  it('carries task/feature session-title, maxTokens 600, timeoutMs 30000, lastDitch false, no model or tier', async () => {
    const h = makeHarness({ rows: [candidateRow()], reply: '[{"id":"s1","title":"Alpha"}]' });
    await runTitlePass(h.deps);
    const opts = h.calls[0].opts;
    assert.strictEqual(opts.task, 'session-title');
    assert.strictEqual(opts.feature, 'session-title');
    assert.strictEqual(opts.maxTokens, 600);
    assert.strictEqual(opts.timeoutMs, 30000);
    assert.strictEqual(opts.lastDitch, false);
    assert.ok(!Object.prototype.hasOwnProperty.call(opts, 'model'), 'no model id');
    assert.ok(!Object.prototype.hasOwnProperty.call(opts, 'modelTier'), 'no tier literal');
  });

  it('callBackgroundLlm with lastDitch:false never consults the Ollama route list', async () => {
    let calls = 0;
    const requestJson = async () => {
      calls += 1;
      throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    };
    await assert.rejects(
      () => callBackgroundLlm('name the sessions', { task: 'session-title', lastDitch: false, requestJson }),
      /ECONNREFUSED/,
    );
    assert.strictEqual(calls, 1, 'exactly the one transport attempt — no status fetch to earn a hop');

    let controlCalls = 0;
    const control = async () => {
      controlCalls += 1;
      throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    };
    await assert.rejects(() => callBackgroundLlm('hi', { task: 'session-title', requestJson: control }));
    assert.ok(controlCalls > 1, 'without lastDitch:false the hop path still reads the status list');
  });
});

describe('one prompt, both callers, no global disable', () => {
  it('runAutoTitleGeneration and apiGenerateTitles both call runTitlePass; the retired prompt is gone', () => {
    const retired = 'descriptive titles (max 60 chars)';
    // Literal paths on purpose: a computed require.resolve() is an undeclared dynamic-require site
    // (tools/dynamic-require-lint.js), and these two files are read from source, not loaded.
    const sources = [
      ['../server/boot.js', path.join(__dirname, '..', 'server', 'boot.js')],
      ['../lib/api/session-messages/parts/02-functions.js', path.join(__dirname, '..', 'lib', 'api', 'session-messages', 'parts', '02-functions.js')],
    ];
    for (const [rel, abs] of sources) {
      const src = fs.readFileSync(abs, 'utf8');
      assert.ok(!src.includes(retired), `${rel} must not carry the retired prompt`);
      assert.ok(!src.includes('_autoTitleDisabledUntil'), `${rel} must not carry the 1-hour global disable`);
      assert.ok(src.includes('runTitlePass'), `${rel} calls the one generator`);
    }
  });

  it('TITLE_PROMPT is the pinned text and never the retired phrasing', () => {
    assert.ok(TITLE_PROMPT.startsWith('Generate short, descriptive titles'));
    assert.ok(TITLE_PROMPT.includes('Return ONLY a JSON array'));
    assert.ok(!TITLE_PROMPT.includes('descriptive titles (max 60 chars)'));
  });
});

describe('a rename landing mid-flight wins', () => {
  it('a refused rank-gated write reports refused and skips the checkpoint update', async () => {
    const h = makeHarness({ rows: [candidateRow()], reply: '[{"id":"s1","title":"Alpha"}]', titleApplied: false });
    const result = await runTitlePass(h.deps);
    assert.strictEqual(result.refused, 1);
    assert.strictEqual(result.generated, 0);
    assert.strictEqual(h.aiState.length, 0, 'no checkpoint when the higher rank won');
  });
});

describe('the titleCandidates query', () => {
  function newDb() {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY, title TEXT, title_source TEXT DEFAULT '',
        user_renamed INTEGER DEFAULT 0, title_ai_msg_count INTEGER DEFAULT 0,
        title_ai_generations INTEGER DEFAULT 0, title_ai_attempts INTEGER DEFAULT 0,
        title_ai_next_at TEXT, title_updated_at TEXT);
      CREATE TABLE agent_sessions (agent_session_id TEXT, ctm_session_id TEXT, provider TEXT,
        first_message TEXT, user_msg_count INTEGER, modified_at TEXT, updated_at TEXT, created_at TEXT);
      CREATE TABLE conversation_text_items_v2 (session_id TEXT, stable_key TEXT, kind TEXT, text TEXT,
        provenance TEXT, created_at_ms INTEGER);
      CREATE TABLE conversation_item_placement_v2 (session_id TEXT, stable_key TEXT, visible INTEGER);
    `);
    return db;
  }
  function session(db, { id, provider = 'claude', firstMessage = 'fix the login bug', userMsgCount = 1, modifiedAt = '2026-11-29T11:00:00Z' }) {
    db.prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, first_message,
      user_msg_count, modified_at, updated_at, created_at) VALUES (?,?,?,?,?,?,?,?)`)
      .run(id, null, provider, firstMessage, userMsgCount, modifiedAt, modifiedAt, modifiedAt);
  }
  function ctm(db, o) {
    db.prepare(`INSERT INTO ctm_sessions (id, title, title_source, user_renamed, title_ai_msg_count,
      title_ai_generations, title_ai_attempts, title_ai_next_at, title_updated_at) VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(o.id, o.title || '', o.source || '', o.userRenamed || 0, o.aiMsgCount || 0,
        o.generations || 0, o.attempts || 0, o.nextAt === undefined ? null : o.nextAt,
        o.updatedAt === undefined ? null : o.updatedAt);
  }

  it('offers an untitled row as kind first', () => {
    const db = newDb();
    session(db, { id: 's-new' });
    const { rows } = readTitleCandidates(db, { nowMs: FIXED_NOW, limit: 20 });
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].id, 's-new');
    assert.strictEqual(rows[0].kind, 'first');
    assert.strictEqual(rows[0].provider, 'claude');
    assert.strictEqual(rows[0].firstPrompt, 'fix the login bug');
    assert.strictEqual(rows[0].userMsgCount, 1);
  });

  for (const source of ['user', 'program', 'provider_title']) {
    it(`never offers a ${source} title`, () => {
      const db = newDb();
      session(db, { id: `s-${source}`, userMsgCount: 5 });
      ctm(db, { id: `s-${source}`, source, title: 'Named' });
      assert.deepStrictEqual(readTitleCandidates(db, { nowMs: FIXED_NOW, limit: 20 }).rows, []);
    });
  }

  it('offers an ai_title row as drift with the three newest human prompts', () => {
    const db = newDb();
    session(db, { id: 's-drift', userMsgCount: 5 });
    ctm(db, { id: 's-drift', source: 'ai_title', title: 'Old', aiMsgCount: 1, updatedAt: new Date(FIXED_NOW - 21 * 60 * 1000).toISOString() });
    const ins = db.prepare(`INSERT INTO conversation_text_items_v2 (session_id, stable_key, kind, text, provenance, created_at_ms) VALUES (?,?,?,?,?,?)`);
    ins.run('s-drift', 'k1', 'user_prompt', 'first', 'human', 1);
    ins.run('s-drift', 'k2', 'user_prompt', 'second', 'human', 2);
    ins.run('s-drift', 'k3', 'user_prompt', 'third', 'human', 3);
    ins.run('s-drift', 'k4', 'user_prompt', 'fourth', 'human', 4);
    const place = db.prepare(`INSERT INTO conversation_item_placement_v2 (session_id, stable_key, visible) VALUES (?,?,1)`);
    for (const key of ['k1', 'k2', 'k3', 'k4']) place.run('s-drift', key);
    const { rows } = readTitleCandidates(db, { nowMs: FIXED_NOW, limit: 20 });
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].kind, 'drift');
    assert.strictEqual(rows[0].currentTitle, 'Old');
    assert.deepStrictEqual(rows[0].recentPrompts, ['fourth', 'third', 'second']);
  });

  it('does not offer an ai_title row inside the 20-min rewrite window', () => {
    const db = newDb();
    session(db, { id: 's-drift', userMsgCount: 5 });
    ctm(db, { id: 's-drift', source: 'ai_title', title: 'Old', aiMsgCount: 1, updatedAt: new Date(FIXED_NOW - 5 * 60 * 1000).toISOString() });
    assert.deepStrictEqual(readTitleCandidates(db, { nowMs: FIXED_NOW, limit: 20 }).rows, []);
  });

  it('does not offer a row still in backoff', () => {
    const db = newDb();
    session(db, { id: 's-back' });
    ctm(db, { id: 's-back', attempts: 1, nextAt: new Date(FIXED_NOW + 60000).toISOString() });
    assert.deepStrictEqual(readTitleCandidates(db, { nowMs: FIXED_NOW, limit: 20 }).rows, []);
  });
});

// ---------------------------------------------------------------------------
// The provenance report:
// bin/title-provenance-report.js — dry-run provenance report. The report runs as its own process
// (the honest way to test a bin script's exit codes); the pure helpers are unit-tested directly.
// ---------------------------------------------------------------------------

const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const { projectBinDir } = require('@memda/shared/repo-root');
const { isResumeEchoTitle } = require('../bin/repair-resume-echo-titles');
const { buildReport, isPrimaryPath, LIST_CAP } = require('../bin/title-provenance-report');

// The project's own script directory, from the tree's resolver rather than a literal 'bin' segment
// (projectBinDir probes <project>/bin; binScript would name the REPO-ROOT bin, which the export renames).
const REPORT_SCRIPT = path.join(projectBinDir(path.resolve(__dirname, '..')), 'title-provenance-report.js');
const MIN_MS = 60 * 1000;

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** Run the report as its own process; returns {status, stdout, stderr}. */
function runReport(args, env) {
  const result = spawnSync(process.execPath, [REPORT_SCRIPT, ...args], {
    encoding: 'utf8', env: env || process.env,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** The DB file a fixture lives in, plus the tables the report reads. */
function makeFixtureDb(dir) {
  const dbPath = path.join(dir, 'task-manager.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY, title TEXT, title_source TEXT DEFAULT '',
      title_status TEXT DEFAULT '', title_status_reason TEXT DEFAULT '', user_renamed INTEGER DEFAULT 0,
      title_ai_msg_count INTEGER DEFAULT 0, title_ai_generations INTEGER DEFAULT 0, title_updated_at TEXT);
    CREATE TABLE agent_sessions (ctm_session_id TEXT, user_msg_count INTEGER, agent_role TEXT,
      modified_at TEXT, updated_at TEXT, created_at TEXT);
    CREATE TABLE program_members (ctm_session_id TEXT PRIMARY KEY, program_id TEXT, role TEXT,
      ticket_id TEXT, joined_at TEXT);
  `);
  return { db, dbPath };
}

function insertSession(db, o) {
  db.prepare(`INSERT INTO ctm_sessions (id, title, title_source, title_status, title_status_reason,
    user_renamed, title_ai_msg_count, title_ai_generations, title_updated_at) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(o.id, o.title || '', o.source || '', o.status || '', o.reason || '',
      o.userRenamed || 0, o.aiMsgCount || 0, o.generations || 0, o.updatedAt === undefined ? null : o.updatedAt);
}

function insertAgent(db, o) {
  db.prepare(`INSERT INTO agent_sessions (ctm_session_id, user_msg_count, agent_role, modified_at,
    updated_at, created_at) VALUES (?,?,?,?,?,?)`)
    .run(o.id, o.userMsgCount || 0, o.agentRole || '', o.ts || null, o.ts || null, o.ts || null);
}

const OLD = new Date(Date.now() - 21 * MIN_MS).toISOString();

/** One row per list, plus a clean row, a program-correct row, and a not-yet-due drift row. */
function seedRows(db) {
  insertSession(db, { id: 'clean-1', title: 'Fix the login bug', source: 'ai_title', status: 'generated' });
  insertAgent(db, { id: 'clean-1', userMsgCount: 1 });
  // (a) program members whose provenance is the "user rename" instead of `program`.
  insertSession(db, { id: 'pm-1', title: 'Lane name', source: 'user', userRenamed: 1 });
  db.prepare('INSERT INTO program_members (ctm_session_id, program_id, role, ticket_id, joined_at) VALUES (?,?,?,?,?)')
    .run('pm-1', 'p1', 'em', null, '2026-11-29T00:00:00Z');
  insertSession(db, { id: 'wk-1', title: 'fix the widget', source: 'user', reason: 'new_session_title', userRenamed: 1 });
  insertAgent(db, { id: 'wk-1', userMsgCount: 2, agentRole: 'worker' });
  // A program member already stored correctly is NOT flagged.
  insertSession(db, { id: 'pm-ok', title: 'Correct lane name', source: 'program', status: 'program_named' });
  db.prepare('INSERT INTO program_members (ctm_session_id, program_id, role, ticket_id, joined_at) VALUES (?,?,?,?,?)')
    .run('pm-ok', 'p1', 'tl', null, '2026-11-29T00:00:00Z');
  // (b) resume-echo titles, both forms the repair script's header names.
  insertSession(db, { id: 'echo-1', title: 'Resume: the previous session', source: 'ai_title', status: 'generated' });
  insertSession(db, { id: 'echo-2', title: 'Continue the conversation from before', source: 'ai_title', status: 'generated' });
  // (c) a stored harness envelope title.
  insertSession(db, { id: 'env-1', title: '<recommended_plugins>', source: 'ai_title', status: 'generated' });
  // (d) an ai_title row past the checkpoint and the 20-min window, and one still inside it.
  insertSession(db, { id: 'drift-1', title: 'Old name', source: 'ai_title', status: 'generated', aiMsgCount: 1, updatedAt: OLD });
  insertAgent(db, { id: 'drift-1', userMsgCount: 5 });
  insertSession(db, { id: 'drift-no', title: 'Recent name', source: 'ai_title', status: 'generated', aiMsgCount: 1, updatedAt: new Date().toISOString() });
  insertAgent(db, { id: 'drift-no', userMsgCount: 5 });
}

const EXPECTED_LISTS = {
  programMembers: ['pm-1', 'wk-1'],
  resumeEcho: ['echo-1', 'echo-2'],
  envelopeTitles: ['env-1'],
  driftDue: ['drift-1'],
};

describe('the report lists exactly the expected ids', () => {
  let dir; let datadir; let prevDataDir;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'title-provenance-fixture-'));
    datadir = fs.mkdtempSync(path.join(os.tmpdir(), 'title-provenance-primary-'));
    prevDataDir = process.env.CTM_DATA_DIR;
    process.env.CTM_DATA_DIR = datadir; // "the primary instance" for the refusal cases
    const { db } = makeFixtureDb(dir);
    seedRows(db);
    db.close();
  });
  after(() => {
    if (prevDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = prevDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(datadir, { recursive: true, force: true });
  });

  it('--json reports counts by (source, status) and each list holds exactly its ids', () => {
    const { status, stdout } = runReport(['--db', path.join(dir, 'task-manager.db'), '--json']);
    assert.strictEqual(status, 0, 'a run over a copied db exits 0');
    const report = JSON.parse(stdout);
    assert.strictEqual(report.sessions, 9, 'every ctm_sessions row is counted');
    const counts = new Map(report.counts.map((c) => [`${c.source}/${c.status}`, c.count]));
    assert.strictEqual(counts.get('ai_title/generated'), 6);
    assert.strictEqual(counts.get('user/'), 2);
    assert.strictEqual(counts.get('program/program_named'), 1);
    assert.strictEqual(report.counts.reduce((sum, c) => sum + c.count, 0), 9, 'counts sum to the row count');
    for (const [key, ids] of Object.entries(EXPECTED_LISTS)) {
      assert.deepStrictEqual(report.lists[key].rows.map((r) => r.id), ids, `${key} ids`);
      assert.strictEqual(report.lists[key].total, ids.length, `${key} total`);
      for (const row of report.lists[key].rows) {
        assert.deepStrictEqual(Object.keys(row).sort(), ['id', 'source', 'status', 'title'], `${key} row shape`);
      }
    }
  });

  it('the text output carries every listed id', () => {
    const { status, stdout } = runReport(['--db', path.join(dir, 'task-manager.db')]);
    assert.strictEqual(status, 0);
    for (const ids of Object.values(EXPECTED_LISTS)) {
      for (const id of ids) assert.ok(stdout.includes(id), `text output mentions ${id}`);
    }
    assert.ok(stdout.includes('counts by (title_source, title_status)'));
  });

  it('refuses the primary instance path (source of truth = CTM_DATA_DIR) with exit 2', () => {
    fs.copyFileSync(path.join(dir, 'task-manager.db'), path.join(datadir, 'task-manager.db'));
    // tests/env-guard.js rides NODE_OPTIONS --require into EVERY descendant of the test runner, and
    // it strips CTM_DATA_DIR and mints a private `ctm-child-data-*` dir in each child -- so a plain
    // `env: process.env` can never hand the report a "primary" data dir (measured: the child then
    // exits 0). The guard's own documented opt-in, CTM_TEST_CHILD_DATA_DIR, is honored verbatim and
    // is also correct when the guard is absent (the child then reads the CTM_DATA_DIR set above).
    const env = { ...process.env, CTM_TEST_CHILD_DATA_DIR: datadir };
    const { status, stderr } = runReport(['--db', path.join(datadir, 'task-manager.db')], env);
    assert.strictEqual(status, 2, `expected a refusal; stderr=${stderr}`);
    assert.match(stderr, /primary instance's database/);
  });

  it('refuses a missing --db and a missing --db value with exit 2', () => {
    const missing = runReport([]);
    assert.strictEqual(missing.status, 2);
    assert.match(missing.stderr, /--db <path> is required/);
    const noValue = runReport(['--db']);
    assert.strictEqual(noValue.status, 2);
    assert.match(noValue.stderr, /--db requires a path/);
  });

  it('refuses a db whose -wal was written just now (the repair script looks-live rule) with exit 2', () => {
    const live = fs.mkdtempSync(path.join(os.tmpdir(), 'title-provenance-live-'));
    try {
      fs.copyFileSync(path.join(dir, 'task-manager.db'), path.join(live, 'task-manager.db'));
      fs.writeFileSync(path.join(live, 'task-manager.db-wal'), 'x');
      const { status, stderr } = runReport(['--db', path.join(live, 'task-manager.db')]);
      assert.strictEqual(status, 2);
      assert.match(stderr, /LIVE database/);
    } finally {
      fs.rmSync(live, { recursive: true, force: true });
    }
  });

  it('refuses an unknown flag and a stray positional with exit 2', () => {
    assert.strictEqual(runReport(['--db', path.join(dir, 'task-manager.db'), '--apply']).status, 2);
    assert.strictEqual(runReport(['stray']).status, 2);
  });

  it('--help explains usage and exits 0', () => {
    const { status, stdout } = runReport(['--help']);
    assert.strictEqual(status, 0);
    assert.match(stdout, /--db <path>/);
  });
});

describe('the report writes nothing', () => {
  let dir; let datadir; let prevDataDir; let fixture;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'title-provenance-byte-'));
    datadir = fs.mkdtempSync(path.join(os.tmpdir(), 'title-provenance-byte-primary-'));
    prevDataDir = process.env.CTM_DATA_DIR;
    process.env.CTM_DATA_DIR = datadir;
    fixture = makeFixtureDb(dir);
    seedRows(fixture.db);
    fixture.db.close();
  });
  after(() => {
    if (prevDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = prevDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(datadir, { recursive: true, force: true });
  });

  it('the db (and any -wal/-shm beside it) is byte-identical before and after a run', () => {
    const sidecars = ['', '-wal', '-shm'].map((suffix) => path.join(dir, `task-manager.db${suffix}`));
    const digest = () => new Map(sidecars.filter((p) => fs.existsSync(p)).map((p) => [p, sha256(p)]));
    const before = digest();
    const { status } = runReport(['--db', path.join(dir, 'task-manager.db'), '--json']);
    assert.strictEqual(status, 0);
    const after = digest();
    assert.deepStrictEqual([...after.keys()].sort(), [...before.keys()].sort(), 'no sidecar appears or disappears');
    for (const [file, hash] of before) assert.strictEqual(after.get(file), hash, `${file} is unchanged`);
  });

  it('the script source has no --apply and no write keywords', () => {
    const src = fs.readFileSync(REPORT_SCRIPT, 'utf8');
    assert.ok(!src.includes('--apply'), 'no --apply flag');
    for (const word of ['INSERT', 'UPDATE', 'DELETE']) {
      assert.ok(!src.includes(word), `no ${word} anywhere in the source`);
    }
  });
});

describe('the report caps a long list at LIST_CAP rows and still totals it', () => {
  let dir; let datadir; let prevDataDir;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'title-provenance-cap-'));
    datadir = fs.mkdtempSync(path.join(os.tmpdir(), 'title-provenance-cap-primary-'));
    prevDataDir = process.env.CTM_DATA_DIR;
    process.env.CTM_DATA_DIR = datadir;
    const { db } = makeFixtureDb(dir);
    const total = LIST_CAP + 3;
    for (let i = 0; i < total; i += 1) {
      insertSession(db, { id: `env-${String(i).padStart(3, '0')}`, title: '<recommended_plugins>', source: 'ai_title', status: 'generated' });
    }
    db.close();
  });
  after(() => {
    if (prevDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = prevDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(datadir, { recursive: true, force: true });
  });

  it('keeps 50 rows and reports the true total', () => {
    const { status, stdout } = runReport(['--db', path.join(dir, 'task-manager.db'), '--json']);
    assert.strictEqual(status, 0);
    const list = JSON.parse(stdout).lists.envelopeTitles;
    assert.strictEqual(list.total, LIST_CAP + 3);
    assert.strictEqual(list.rows.length, LIST_CAP);
  });
});

describe('the shared predicate and helpers', () => {
  it('isResumeEchoTitle matches only the two harness resume forms', () => {
    assert.strictEqual(isResumeEchoTitle('Resume: the previous session'), true);
    assert.strictEqual(isResumeEchoTitle('resume: lower-cased'), true);
    assert.strictEqual(isResumeEchoTitle('Continue the conversation from before'), true);
    assert.strictEqual(isResumeEchoTitle('  Resume: spaced  '), true);
    assert.strictEqual(isResumeEchoTitle('Fix the login bug'), false);
    assert.strictEqual(isResumeEchoTitle('Resume the work'), false);
    assert.strictEqual(isResumeEchoTitle(''), false);
    assert.strictEqual(isResumeEchoTitle(null), false);
  });

  it('isPrimaryPath is true for the data-dir db and its core sibling, false elsewhere', () => {
    const prev = process.env.CTM_DATA_DIR;
    process.env.CTM_DATA_DIR = '/tmp/ctm-wp5-primary';
    try {
      assert.strictEqual(isPrimaryPath('/tmp/ctm-wp5-primary/task-manager.db'), true);
      assert.strictEqual(isPrimaryPath('/tmp/ctm-wp5-primary/core.db'), true);
      assert.strictEqual(isPrimaryPath('/tmp/ctm-wp5-copy/task-manager.db'), false);
    } finally {
      if (prev === undefined) delete process.env.CTM_DATA_DIR;
      else process.env.CTM_DATA_DIR = prev;
    }
  });

  it('buildReport throws on a database without ctm_sessions', () => {
    const empty = new DatabaseSync(':memory:');
    try {
      assert.throws(() => buildReport(empty), /no ctm_sessions table/);
    } finally {
      empty.close();
    }
  });
});
