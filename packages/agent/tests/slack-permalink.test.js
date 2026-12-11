'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  permalinkTsToSlackTs,
  slackTsToPermalinkTs,
  parseSlackPermalink,
  buildSlackPermalink,
} = require('../lib/slack-permalink');

describe('slack-permalink ts conversion', () => {
  it('converts a permalink p-timestamp to a Slack ts (decimal 6 from the end)', () => {
    assert.equal(permalinkTsToSlackTs('1782003051755479'), '1782003051.755479');
    assert.equal(permalinkTsToSlackTs('p1782003051755479'), '1782003051.755479');
  });
  it('converts a Slack ts back to a permalink p-timestamp', () => {
    assert.equal(slackTsToPermalinkTs('1782003051.755479'), '1782003051755479');
    // pads/truncates microseconds to 6 digits
    assert.equal(slackTsToPermalinkTs('1782003051'), '1782003051000000');
    assert.equal(slackTsToPermalinkTs('1782003051.5'), '1782003051500000');
  });
});

describe('slack-permalink parseSlackPermalink', () => {
  it('parses the user-provided exampleco archive link', () => {
    const r = parseSlackPermalink('https://exampleco.slack.com/archives/C0EXAMPLE01/p1782003051755479');
    assert.equal(r.channelId, 'C0EXAMPLE01');
    assert.equal(r.ts, '1782003051.755479');
    assert.equal(r.threadTs, null);
    assert.equal(r.workspace, 'exampleco');
    assert.equal(r.isEnterprise, false);
  });

  it('parses a threaded permalink with thread_ts and cid query params', () => {
    const r = parseSlackPermalink(
      'https://ghostbusters.slack.com/archives/C1H9RESGL/p135854651700023?thread_ts=1358546515.000008&cid=C1H9RESGL',
    );
    assert.equal(r.channelId, 'C1H9RESGL');
    assert.equal(r.ts, '135854651.700023'); // mechanical: last 6 digits are microseconds
    assert.equal(r.threadTs, '1358546515.000008');
  });

  it('parses an enterprise host and a DM channel link', () => {
    const r = parseSlackPermalink('https://exampleco.enterprise.slack.com/archives/D0EXAMPLE01/p1782008253352669');
    assert.equal(r.channelId, 'D0EXAMPLE01');
    assert.equal(r.ts, '1782008253.352669');
    assert.equal(r.isEnterprise, true);
  });

  it('uses the cid query param as the channel fallback when the path lacks it', () => {
    const r = parseSlackPermalink('https://x.slack.com/archives//p1782003051755479?cid=C0EXAMPLE01');
    assert.equal(r.channelId, 'C0EXAMPLE01');
  });

  it('returns null for non-permalink / garbage input', () => {
    assert.equal(parseSlackPermalink('https://example.com/foo'), null);
    assert.equal(parseSlackPermalink('not a url'), null);
    assert.equal(parseSlackPermalink(''), null);
    assert.equal(parseSlackPermalink(null), null);
    assert.equal(parseSlackPermalink('https://x.slack.com/archives/C0EXAMPLE01/nope'), null);
  });
});

describe('slack-permalink buildSlackPermalink', () => {
  it('builds an archive permalink from channel + ts', () => {
    assert.equal(
      buildSlackPermalink({ channelId: 'C0EXAMPLE01', ts: '1782003051.755479', workspace: 'exampleco' }),
      'https://exampleco.slack.com/archives/C0EXAMPLE01/p1782003051755479',
    );
  });

  it('round-trips parse(build(x))', () => {
    const built = buildSlackPermalink({ channelId: 'D0EXAMPLE01', ts: '1782008253.352669', workspace: 'acme' });
    const parsed = parseSlackPermalink(built);
    assert.equal(parsed.channelId, 'D0EXAMPLE01');
    assert.equal(parsed.ts, '1782008253.352669');
  });

  it('appends thread_ts + cid for threaded links', () => {
    const url = buildSlackPermalink({
      channelId: 'C1H9RESGL',
      ts: '1358546517.000023',
      threadTs: '1358546515.000008',
      workspace: 'ghostbusters',
    });
    const parsed = parseSlackPermalink(url);
    assert.equal(parsed.channelId, 'C1H9RESGL');
    assert.equal(parsed.threadTs, '1358546515.000008');
  });
});
