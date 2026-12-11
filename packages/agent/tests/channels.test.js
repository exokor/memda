'use strict';
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const ChannelBase = require('../channels/channel-base');
const IMessageChannel = require('../channels/imessage-channel');
const eventBus = require('../events/event-bus');

describe('ChannelBase', () => {
  it('stores name and defaults running to false', () => {
    const ch = new ChannelBase('test');
    assert.equal(ch.name, 'test');
    assert.equal(ch.running, false);
  });

  it('start() throws not-implemented error', async () => {
    const ch = new ChannelBase('test');
    await assert.rejects(() => ch.start(), /test\.start\(\) not implemented/);
  });

  it('send() throws not-implemented error', async () => {
    const ch = new ChannelBase('test');
    await assert.rejects(() => ch.send('target', 'msg'), /test\.send\(\) not implemented/);
  });

  it('stop() sets running to false', async () => {
    const ch = new ChannelBase('test');
    ch.running = true;
    await ch.stop();
    assert.equal(ch.running, false);
  });
});

describe('IMessageChannel', () => {
  it('constructor sets buddyId from opts', () => {
    const ch = new IMessageChannel({ buddyId: '+15551234567' });
    assert.equal(ch.buddyId, '+15551234567');
    assert.equal(ch.name, 'imessage');
    assert.equal(ch.running, false);
  });

  it('constructor defaults buddyId to null', () => {
    const ch = new IMessageChannel();
    assert.equal(ch.buddyId, null);
  });

  it('constructor accepts custom pollInterval', () => {
    const ch = new IMessageChannel({ pollInterval: 5000 });
    assert.equal(ch.pollInterval, 5000);
  });

  it('start() with no buddyId returns without error and does not set running', async () => {
    const ch = new IMessageChannel();
    await ch.start(); // should not throw
    assert.equal(ch.running, false);
  });

  it('stop() clears poll timer', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const ch = new IMessageChannel({ buddyId: '+15551234567' });
    ch.running = true;
    ch._pollTimer = setTimeout(() => {}, 100000);
    await ch.stop();
    assert.equal(ch.running, false);
  });
});

// A log line on the message-ingest path may name the channel, a message id
// and a length — never message text, a phone number, an email, or a buddy handle.
describe('IMessageChannel log redaction', () => {
  const CANARY_TEXT = 'CANARY-TEXT-imessage-0001';
  const BUDDY = '+1-555-0100';

  let logs;
  let origLog;
  let origError;

  beforeEach(() => {
    logs = [];
    origLog = console.log;
    origError = console.error;
    console.log = (...args) => { logs.push(args.map(String).join(' ')); };
    console.error = (...args) => { logs.push(args.map(String).join(' ')); };
  });

  afterEach(() => {
    console.log = origLog;
    console.error = origError;
  });

  async function captureEmit(fn) {
    const orig = eventBus.emitMessage;
    const calls = [];
    eventBus.emitMessage = (...args) => { calls.push(args); };
    try {
      await fn();
    } finally {
      eventBus.emitMessage = orig;
    }
    return calls;
  }

  function makeChannel(execFileAsync) {
    return new IMessageChannel({ buddyId: BUDDY, pollInterval: 1000000, execFileAsync });
  }

  it('ingest logs id + length, never the text or the handle', async () => {
    const ch = makeChannel(async () => ({ stdout: `msg-1|${CANARY_TEXT}` }));

    await ch._checkMessages();

    const joined = logs.join('\n');
    assert.ok(!joined.includes('CANARY-TEXT'), `logs leaked message text:\n${joined}`);
    assert.ok(!joined.includes('555-0100'), `logs leaked buddy handle:\n${joined}`);

    const ingest = logs.find((l) => l.includes('[imessage] new message'));
    assert.ok(ingest, `expected an ingest log line, got:\n${joined}`);
    assert.ok(ingest.includes('id=msg-1'), `ingest line missing id=msg-1: ${ingest}`);
    assert.ok(
      ingest.includes(`chars=${CANARY_TEXT.length}`),
      `ingest line missing chars=${CANARY_TEXT.length}: ${ingest}`,
    );
  });

  it('eventBus.emitMessage still receives the full text and sender', async () => {
    const ch = makeChannel(async () => ({ stdout: `msg-1|${CANARY_TEXT}` }));

    const calls = await captureEmit(() => ch._checkMessages());

    assert.equal(calls.length, 1, 'emitMessage should be called exactly once');
    assert.deepEqual(calls[0], ['imessage', CANARY_TEXT, BUDDY]);
  });

  it('start() and send() log lines contain no handle', async () => {
    const ch = makeChannel(async () => ({ stdout: '' }));
    ch._checkMessages = async () => {}; // no real polling work in this test

    await ch.start();
    await ch.stop();

    const listen = logs.find((l) => l.includes('[imessage] listening'));
    assert.ok(listen, `expected a listening log line, got:\n${logs.join('\n')}`);
    assert.ok(!listen.includes('555-0100'), `listening line leaked handle: ${listen}`);

    logs.length = 0;
    await ch.send(BUDDY, CANARY_TEXT);
    const sent = logs.find((l) => l.includes('[imessage] sent reply'));
    assert.ok(sent, `expected a sent-reply log line, got:\n${logs.join('\n')}`);
    assert.ok(!sent.includes('555-0100'), `sent-reply line leaked handle: ${sent}`);
    assert.ok(!sent.includes('CANARY-TEXT'), `sent-reply line leaked text: ${sent}`);
  });

  it('error paths log no handle or text (osascript errors echo the script)', async () => {
    // A real osascript failure carries err.message = "Command failed: osascript -e
    // <script>\n<stderr>", i.e. the buddy handle and message text. The fix must
    // log only the exit/spawn code, never that message.
    const failingExec = async () => {
      const err = new Error(`Command failed: osascript -e "...${BUDDY}...${CANARY_TEXT}..."`);
      err.code = 1;
      throw err;
    };
    const ch = makeChannel(failingExec);

    await ch._checkMessages();
    const ingestErr = logs.join('\n');
    assert.ok(!ingestErr.includes('CANARY-TEXT'), `AppleScript error leaked text:\n${ingestErr}`);
    assert.ok(!ingestErr.includes('555-0100'), `AppleScript error leaked handle:\n${ingestErr}`);

    logs.length = 0;
    await ch.send(BUDDY, CANARY_TEXT);
    const sendErr = logs.join('\n');
    assert.ok(!sendErr.includes('CANARY-TEXT'), `send error leaked text:\n${sendErr}`);
    assert.ok(!sendErr.includes('555-0100'), `send error leaked handle:\n${sendErr}`);
  });
});


describe('iMessage AppleScript literals', () => {
  // An input that tries to end the literal (`x\" & (do shell script …) & \"`) must stay one
  // literal: backslashes are escaped before quotes.
  const HOSTILE = 'x\\" & (do shell script "touch /tmp/p") & \\"';
  const HOSTILE_ESCAPED = 'x\\\\\\" & (do shell script \\"touch /tmp/p\\") & \\\\\\"';

  it('send() escapes the target and the message', async () => {
    const scripts = [];
    const channel = new IMessageChannel({
      execFileAsync: async (file, args) => { scripts.push(args[args.indexOf('-e') + 1]); return { stdout: '', stderr: '' }; },
    });
    await channel.send(HOSTILE, HOSTILE);
    assert.strictEqual(scripts.length, 1);
    assert.ok(scripts[0].includes(`set targetBuddy to buddy "${HOSTILE_ESCAPED}" of targetService`), scripts[0]);
    assert.ok(scripts[0].includes(`send "${HOSTILE_ESCAPED}" to targetBuddy`), scripts[0]);
  });
});
