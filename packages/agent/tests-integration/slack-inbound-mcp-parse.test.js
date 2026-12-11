'use strict';

// The Slack MCP result parsers.
//
// The parsers turn Slack's hosted MCP answers (markdown inside a JSON envelope) into
// the raw message objects the inbound lanes take:
//
//   {ts, thread_ts, user, text, channel: {id}, permalink}   + the next-page token
//
// What is covered here: a multi-result search page, a thread reply
// (`thread_ts` set), an empty result, a malformed block (SKIPPED, never thrown) and
// pagination — plus the two error shapes the MCP client can produce.
//
// Every fixture is SYNTHESIZED in the measured shape with fake ids and fake text.
// The real token file is never read and nothing here touches the network.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  contentText,
  mcpPayload,
  nextCursor,
  threadTsFromPermalink,
  slackErrorCode,
  slackErrorFromResult,
  parseSearchPage,
  parseChannelPage,
} = require('../slack/inbound/mcp-parse');

const CH = 'C0FAKECHANNEL';
const DM = 'D0FAKEDMCHANNEL';
const U1 = 'U0FAKEUSER';
const U2 = 'U1FAKEUSER';
const TS_1 = '1799999000.000001';
const TS_2 = '1799999100.000001';
const TS_3 = '1799999200.000002';
const PERMALINK = `https://fake.slack.com/archives/${CH}/p${TS_1.replace('.', '')}`;
const CURSOR = 'FAKECURSORPAGE2';

const text = (body) => ({ content: [{ type: 'text', text: body }] });
const search = (results, pagination) => text(JSON.stringify({ results, pagination_info: pagination }));
const read = (messages, pagination) => text(JSON.stringify({ messages, pagination_info: pagination }));
const NO_MORE_SEARCH = 'No more results are available for this search.';
const NO_MORE_MESSAGES = 'No more messages are available.';

/** One multi-result page, in the measured label order. */
function searchBody(count = 2) {
  return [
    '# Search Results for: ',
    '',
    `## Messages (${count} results)`,
    '',
    '### Result 1 of 2',
    `Channel: fake-channel (ID: ${CH})`,
    'Participants: <@U0FAKEUSER> <@U1FAKEUSER>',
    `From: Fake Person <fake.person@example.com> (ID: ${U1}) `,
    'Time: 2026-10-18 09:59:59 PDT',
    `Message_ts: ${TS_1}`,
    `Permalink: [link](${PERMALINK})`,
    'Text: ',
    'first fake message',
    '',
    '---',
    '',
    '### Result 2 of 2',
    `Channel: fake-channel (ID: ${CH})`,
    `From: Other Person <other.person@example.com> (ID: ${U2}) `,
    'Time: 2026-10-18 10:00:59 PDT',
    `Message_ts: ${TS_2}`,
    'Reply count: 1',
    `Permalink: [link](https://fake.slack.com/archives/${CH}/p${TS_2.replace('.', '')}?thread_ts=${TS_1}&cid=${CH})`,
    'Text: ',
    'second fake message, second line too',
    '',
    '---',
    '',
  ].join('\n');
}

describe('slack.inbound MCP parsers — search', () => {
  it('parses a multi-result page into raw messages', () => {
    const page = parseSearchPage(search(searchBody(), NO_MORE_SEARCH));
    assert.equal(page.messages.length, 2);
    assert.equal(page.malformed, 0);
    assert.equal(page.nextCursor, null, 'the "no more" wording means the walk commits');

    const [first, second] = page.messages;
    assert.deepEqual(
      { ts: first.ts, thread_ts: first.thread_ts, user: first.user, text: first.text, channel: first.channel, permalink: first.permalink },
      { ts: TS_1, thread_ts: null, user: U1, text: 'first fake message', channel: { id: CH, name: 'fake-channel' }, permalink: PERMALINK },
    );
    // A threaded result keeps its thread root (measured: the permalink carries it).
    assert.equal(second.thread_ts, TS_1);
    assert.equal(second.channel.id, CH, 'the channel comes from the block, not the permalink');
    assert.equal(second.text, 'second fake message, second line too', 'a multi-line body is kept whole');
    assert.equal(second.permalink.includes(`thread_ts=${TS_1}`), true);
  });

  // The `Thread replies:` label is the accepted VARIANT, not what the live server
  // answered on 2026-10-18 (it sent `Context before:/after:` neighbour sections, which
  // are skipped on purpose — see the parser header). The measured reply path is the
  // permalink above; this test keeps the variant from silently rotting.
  it('parses a `Thread replies:` section into raw replies carrying thread_ts', () => {
    const replies = [
      '',
      'Thread replies:',
      '- From: Reply Person <reply.person@example.com> (ID: U2FAKEREPLY) ',
      `  Message_ts: ${TS_3}`,
      '  a fake reply',
      '  with a second line',
    ].join('\n');
    const body = searchBody().replace('second fake message, second line too', `second fake message, second line too${replies}`);
    const page = parseSearchPage(search(body, NO_MORE_SEARCH));
    assert.equal(page.messages.length, 2);
    assert.equal(page.replies.length, 1);
    const [reply] = page.replies;
    assert.equal(reply.ts, TS_3);
    assert.equal(reply.thread_ts, TS_2, 'the reply is filed under its parent result');
    assert.equal(reply.user, 'U2FAKEREPLY');
    assert.equal(reply.text, 'a fake reply\nwith a second line');
    assert.equal(reply.channel.id, CH);
    // The parent's own text is unaffected by the reply section.
    assert.equal(page.messages[1].text, 'second fake message, second line too');
  });

  it('an empty result is an empty page, not an error', () => {
    const page = parseSearchPage(search('# Search Results for: \n\n## Messages (0 results)\n', NO_MORE_SEARCH));
    assert.deepEqual(page.messages, []);
    assert.deepEqual(page.replies, []);
    assert.equal(page.nextCursor, null);
  });

  it('a malformed block is SKIPPED, and the rest of the page still parses', () => {
    const body = searchBody().replace(
      `Message_ts: ${TS_2}`,
      'Message_ts: not-a-timestamp', // unparseable ts → the block cannot be deduped
    );
    const page = parseSearchPage(search(body, NO_MORE_SEARCH));
    assert.equal(page.messages.length, 1, 'the good block survives');
    assert.equal(page.messages[0].ts, TS_1);
    assert.equal(page.malformed, 1, 'the bad block is counted, not thrown');
    // A result block with no channel id at all is skipped the same way.
    const noChannel = parseSearchPage(search('### Result 1 of 1\nMessage_ts: 1799999000.000001\nText: \norphan\n', NO_MORE_SEARCH));
    assert.deepEqual(noChannel.messages, []);
    assert.equal(noChannel.malformed, 1);
  });

  it('does NOT harvest a `Context before:/after:` section as replies', () => {
    // Measured: neighbours, not replies (a `Reply count: 3` block carried none; a
    // `Reply count: 0` block carried four). Filing them would put unrelated channel
    // messages under the wrong thread_ts, so they are skipped and the matched
    // message's own text stays intact.
    const context = [
      '',
      'Text: ',
      'the fake matched message',
      '',
      `Context after:`,
      '- From: Neighbour Person <neighbour.person@example.com> (ID: U0FAKENEIGHBOUR) ',
      '  Message_ts: 1799999300.000001',
      '  a neighbour message, not a reply',
      '',
    ].join('\n');
    const page = parseSearchPage(search(
      `### Result 1 of 1\nChannel: fake-channel (ID: ${CH})\n`
        + `From: Fake Person <fake.person@example.com> (ID: ${U1}) \n`
        + `Time: 2026-10-18 09:59:59 PDT\nMessage_ts: ${TS_1}\n`
        + `Permalink: [link](${PERMALINK})\n`
        + context,
      NO_MORE_SEARCH,
    ));
    assert.equal(page.messages.length, 1);
    assert.deepEqual(page.replies, [], 'a context neighbour is not a thread reply');
    assert.equal(page.messages[0].text, 'the fake matched message');
    assert.equal(page.messages[0].thread_ts, null);
  });

  it('returns the next-page token from `pagination_info`', () => {
    const page = parseSearchPage(search(searchBody(), `More pages are available for this search. Use cursor: \`${CURSOR}\``));
    assert.equal(page.nextCursor, CURSOR);
    // A page whose payload is plain prose (a tool-level failure) parses as empty
    // rather than throwing — the caller decides what a prose answer means.
    const prose = parseSearchPage(text('missing_argument'));
    assert.deepEqual(prose.messages, []);
    assert.equal(prose.nextCursor, null);
    assert.equal(parseSearchPage(undefined).messages.length, 0);
  });
});

describe('slack.inbound MCP parsers — channel read', () => {
  const channelBody = [
    `Channel: direct message (${DM})`,
    '',
    `=== Message from Fake Person <fake.person@example.com> (${U1}) at 2026-10-18 09:59:59 PDT === `,
    `Message TS: ${TS_1}`,
    'first fake dm',
    '',
    `=== Message from Other Person <other.person@example.com> (${U2}) at 2026-10-18 10:00:59 PDT === `,
    `Message TS: ${TS_2}`,
    'second fake dm',
    '',
  ].join('\n');

  it('parses message blocks, keeping the caller channel and the block author', () => {
    const page = parseChannelPage(read(channelBody, NO_MORE_MESSAGES), DM);
    assert.equal(page.messages.length, 2);
    assert.equal(page.nextCursor, null);
    assert.deepEqual(
      { ts: page.messages[0].ts, user: page.messages[0].user, text: page.messages[0].text, channel: page.messages[0].channel.id },
      { ts: TS_1, user: U1, text: 'first fake dm', channel: DM },
    );
    assert.equal(page.messages[1].text, 'second fake dm');
    // The tool does not expose a thread ts on a channel page: every message is
    // top-level here, which is what the walk's caller must expect.
    assert.deepEqual(page.messages.map((m) => m.thread_ts), [null, null]);
  });

  it('skips a block with no ts and still returns the readable ones', () => {
    const broken = channelBody.replace(`Message TS: ${TS_2}`, 'Message TS: nope');
    const page = parseChannelPage(read(broken, NO_MORE_MESSAGES), DM);
    assert.equal(page.messages.length, 1);
    assert.equal(page.malformed, 1);
  });

  it('returns the next-page token and tolerates an empty page', () => {
    const page = parseChannelPage(read(channelBody, `More messages are available. Use cursor: \`${CURSOR}\``), DM);
    assert.equal(page.nextCursor, CURSOR);
    const empty = parseChannelPage(read(`Channel: direct message (${DM})\n`, NO_MORE_MESSAGES), DM);
    assert.deepEqual(empty.messages, []);
    assert.equal(empty.nextCursor, null);
  });
});

describe('slack.inbound MCP parsers — envelope and errors', () => {
  it('reads the JSON envelope out of the content parts', () => {
    assert.equal(contentText(text('plain')), 'plain');
    assert.equal(contentText({ content: [{ type: 'image' }] }), '');
    assert.equal(contentText(null), '');
    assert.deepEqual(mcpPayload(text('{"a":1}')), { a: 1 });
    assert.equal(mcpPayload(text('not json')), null, 'prose is not an envelope');
  });

  it('classifies MCP client failure messages, including the rate-limit wording', () => {
    assert.equal(slackErrorCode('MCP error: "invalid_auth"'), 'invalid_auth');
    assert.equal(slackErrorCode('MCP error: {"code":-32001,"message":"nope"}'), '', 'a JSON-RPC object is not a slack code');
    assert.equal(slackErrorCode('Slack MCP error (429): {}'), 'http_429');
    assert.equal(slackErrorCode('Slack MCP error (500): boom'), 'http_500');
    assert.equal(slackErrorCode('too many requests'), 'ratelimited');
    assert.equal(slackErrorCode(''), '');
    assert.equal(slackErrorCode(undefined), '');
  });

  it('turns a tool-level isError result into a throwable that carries the slack code', () => {
    const err = slackErrorFromResult({ content: [{ type: 'text', text: 'missing_argument' }], isError: true });
    assert.equal(err.slackError, 'missing_argument');
    assert.match(err.message, /missing_argument/);
    const rl = slackErrorFromResult({ content: [{ type: 'text', text: 'ratelimited' }], isError: true });
    assert.equal(rl.slackError, 'ratelimited', 'the lanes rate-limit path keys on this');
    assert.equal(slackErrorFromResult({ content: [] }).slackError, undefined);
  });

  it('extracts the next-page token, and only from a cursor-shaped string', () => {
    assert.equal(nextCursor(`Use cursor: \`${CURSOR}\``), CURSOR);
    assert.equal(nextCursor(`Use cursor: "${CURSOR}"`), CURSOR);
    assert.equal(nextCursor('No more results are available.'), null);
    assert.equal(nextCursor('Use cursor: `short`'), null, 'a short token is not a cursor');
    assert.equal(nextCursor(null), null);
  });

  it('reads a thread root out of a permalink, and only when it is there', () => {
    assert.equal(threadTsFromPermalink(`${PERMALINK}?thread_ts=${TS_1}&cid=${CH}`), TS_1);
    assert.equal(threadTsFromPermalink(PERMALINK), null);
    assert.equal(threadTsFromPermalink(null), null);
  });
});
