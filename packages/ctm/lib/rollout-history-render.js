'use strict';

const { getMessagesPage } = require('./session-messages-page');
const { renderCodexHistoryAnsi } = require('./codex-history-terminal-renderer');
const { renderClaudeHistoryMessages: renderClaudeHistoryAnsi } = require('./claude-transcript-terminal-renderer');
const { capHistoryAnsiLines } = require('./codex-rollout-snapshot');

function tailSeed(seedMsgs, { minMessages = 256, maxMessages = 1000 } = {}) {
  return Math.min(
    maxMessages,
    Math.max(minMessages, Math.ceil(Number(seedMsgs) || 0)),
  );
}

function nextTailSeed(messageCount, renderedLineCount, lineCap, maxMessages = 1000) {
  const lines = Number(renderedLineCount) || 0;
  const count = Number(messageCount) || 0;
  if (!(lines > 0) || !(count > 0) || !(lineCap > 0)) return 0;
  return Math.min(maxMessages, Math.ceil((count * lineCap * 1.3) / lines));
}

function renderRolloutHistoryTail({
  db,
  rowSourceId,
  agentType,
  cols,
  cliVersion = '',
  lineCap,
  historyRenderFidelity = true,
  seedMsgs = 0,
  minSeedMessages = 256,
  maxMessages = 1000,
  getPage = getMessagesPage,
  // The true session_message_rows depth (server.js's
  // rowBase.count), independent of whatever store getPage reads from (v2 conversation
  // turns can be a far smaller count than the granular row store). When present, this
  // grounds the elided-messages marker instead of the render window's own page.total.
  rowBaseCount = 0,
  // When > 0, the backward pager starts its page walk
  // this many messages before the tail (skipping the newest `fromMessageOffset` messages)
  // instead of at the tail itself. Tail callers are unaffected — default 0 reproduces the
  // exact prior behavior byte-for-byte. getMessagesPage's `offset` is newest-relative (see
  // lib/session-messages-page.js getMessagesPage: offset=0 returns the newest `limit`
  // messages; increasing offset walks further into the past) — so this is added straight
  // onto the same `offset: messages.length` the tail walk already uses.
  fromMessageOffset = 0,
}) {
  const ceiling = Math.max(1, Math.min(1000, Number(maxMessages) || 1000));
  const baseOffset = Math.max(0, Number(fromMessageOffset) || 0);
  const render = (messages) => (agentType === 'claude'
    ? renderClaudeHistoryAnsi(messages, { cols })
    : renderCodexHistoryAnsi(messages, {
      cols,
      cliVersion,
      fidelity: historyRenderFidelity !== false,
    }));

  let messages = [];
  let rendered = null;
  let availableMessages = 0;
  while (messages.length < ceiling) {
    const want = Math.min(
      messages.length === 0
        ? tailSeed(seedMsgs, { minMessages: minSeedMessages, maxMessages: ceiling })
        : Math.max(
          messages.length,
          nextTailSeed(messages.length, rendered?.lineCount, lineCap, ceiling) - messages.length,
        ),
      ceiling - messages.length,
    );
    if (want <= 0) break;
    const page = getPage(db, {
      sessionId: rowSourceId,
      offset: baseOffset + messages.length,
      limit: want,
    });
    const older = Array.isArray(page?.messages) ? page.messages : [];
    if (Number.isFinite(Number(page?.total))) {
      availableMessages = Math.max(0, Number(page.total));
    }
    if (older.length === 0) break;
    messages = older.concat(messages);
    rendered = render(messages);
    if (older.length < want || Number(rendered?.lineCount || 0) >= lineCap) break;
  }

  if (!rendered?.ansi || messages.length === 0) return { empty: true };
  // Prefer the true store depth (rowBaseCount) over
  // the render window's own page.total. They usually agree, but when the page store is a
  // smaller, collapsed view (e.g. v2 conversation turns) of a much larger granular row
  // store, page.total silently undercounts what a "full transcript" actually holds — the
  // ~50x gap this fixes. rowBaseCount, when supplied, is always the ground truth.
  const totalMessages = Number(rowBaseCount) > 0 ? Number(rowBaseCount) : availableMessages;
  const capped = capHistoryAnsiLines(rendered.ansi, lineCap, {
    spans: historyRenderFidelity === false ? undefined : rendered.messageSpans,
    messageAligned: historyRenderFidelity !== false,
    elidedMessagesBefore: Math.max(0, totalMessages - baseOffset - messages.length),
  });
  return {
    ansi: capped.ansi,
    lineCount: capped.lineCount,
    renderedLineCount: rendered.lineCount,
    fellBack: rendered.fellBack,
    messages: messages.length,
    capped: capped.capped,
    spans: capped.spans,
    elidedMessages: capped.elidedMessages,
    elidedLines: Math.max(0, Number(rendered.lineCount || 0) - Number(capped.lineCount || 0)),
    displayMode: rendered.displayMode || 'terminal-markdown',
    rowMessages: messages.length,
    nextSeed: nextTailSeed(messages.length, rendered.lineCount, lineCap, ceiling),
    // Window metadata for the backward pager. `from`
    // is the (newest-relative) offset this window started at; `to` is where the NEXT older
    // window must start (`beforeMessageOffset` on the next call) so consecutive windows
    // partition the message space exactly — no overlap, no hole.
    fromMessageOffset: baseOffset,
    toMessageOffset: baseOffset + messages.length,
    totalMessages,
  };
}

// RenderTranscriptRows — a standalone batch
// adapter over renderCodexHistoryAnsi/renderClaudeHistoryAnsi — has been retired; no
// second renderer or batch adapter exists.
// A later change retired the v3 "formatted transcript" path entirely (its projection builder
// and renderHistoryMessageLines consumer are gone) -- the v1/v2 windows here are the
// only remaining callers of the style table.

module.exports = {
  nextTailSeed,
  renderRolloutHistoryTail,
  tailSeed,
};
