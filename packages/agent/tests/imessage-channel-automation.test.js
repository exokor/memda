'use strict';
// An AppleEvents "Automation" denial on the iMessage
// channel raises exactly ONE `automation_denied` service alert per channel-instance lifetime,
// using the shared service-alert-store shape. osascript stderr echoes the script fragment
// (buddy handle + message text), so neither the alert nor any console line may carry it.
// 3 polls + 1 send with a -1743 stub -> exactly one alert; a sentinel substring from
// the stderr never appears in the alert or in captured console output.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const IMessageChannel = require('../channels/imessage-channel');

const SENTINEL = 'SECRET-BODY buddy+15551234567';
const DENIED_STDERR =
  `execution error: Not authorized to send Apple events to Messages. ${SENTINEL} (-1743)`;

function osascriptDenial(stderr) {
  return async () => {
    const err = new Error(`Command failed: osascript -e <script>\n${stderr}`);
    err.code = 1;
    err.stderr = stderr;
    throw err;
  };
}

async function captureConsole(run) {
  const lines = [];
  const orig = { log: console.log, error: console.error, warn: console.warn };
  const push = (...args) => lines.push(args.map((a) => (typeof a === 'string' ? a : String(a))).join(' '));
  console.log = push;
  console.error = push;
  console.warn = push;
  try {
    await run();
  } finally {
    console.log = orig.log;
    console.error = orig.error;
    console.warn = orig.warn;
  }
  return lines;
}

function makeChannel(opts) {
  return new IMessageChannel({ buddyId: '+15551234567', execFileAsync: opts.execFileAsync, ...opts });
}

describe('iMessage automation denial — one alert, no script text', () => {
  it('raises exactly one automation_denied alert across 3 polls + 1 send', async () => {
    const alerts = [];
    const channel = makeChannel({
      execFileAsync: osascriptDenial(DENIED_STDERR),
      kvStore: { getKv: () => '', setKv: () => {} },
      addServiceAlert: async (_kv, alert) => { alerts.push(alert); },
    });

    const lines = await captureConsole(async () => {
      await channel._checkMessages();
      await channel._checkMessages();
      await channel._checkMessages();
      await channel.send('+15551234567', 'a reply');
    });

    assert.equal(alerts.length, 1, 'exactly one alert across the channel lifetime');
    assert.equal(alerts[0].service, 'imessage');
    assert.equal(alerts[0].type, 'automation_denied');
    assert.equal(typeof alerts[0].message, 'string');
    assert.ok(alerts[0].message.length > 0);

    // The sentinel echoes message text / buddy handle from stderr — it must not leak.
    assert.equal(JSON.stringify(alerts).includes(SENTINEL), false, 'alert carries no script text');
    assert.equal(lines.join('\n').includes(SENTINEL), false, 'console output carries no script text');
  });

  it('with no kvStore logs exactly one fixed line and nothing else', async () => {
    const channel = makeChannel({ execFileAsync: osascriptDenial(DENIED_STDERR) });
    const lines = await captureConsole(async () => {
      await channel._checkMessages();
      await channel._checkMessages();
      await channel._checkMessages();
      await channel.send('+15551234567', 'a reply');
    });

    const denied = lines.filter((l) => l.includes('automation_denied'));
    assert.equal(denied.length, 1, `exactly one automation line, got ${JSON.stringify(lines)}`);
    assert.equal(denied[0], '[imessage] automation_denied (-1743)');
    assert.equal(lines.join('\n').includes(SENTINEL), false);
  });

  it('-1744 (consent needed) raises no automation_denied alert', async () => {
    const alerts = [];
    const channel = makeChannel({
      execFileAsync: osascriptDenial('execution error: A privilege violation occurred. (-1744)'),
      kvStore: {},
      addServiceAlert: async (_kv, alert) => { alerts.push(alert); },
    });
    await captureConsole(async () => {
      await channel._checkMessages();
      await channel.send('+15551234567', 'x');
    });
    assert.equal(alerts.some((a) => a.type === 'automation_denied'), false);
  });

  it('-600 (app not running) raises no automation_denied alert', async () => {
    const alerts = [];
    const channel = makeChannel({
      execFileAsync: osascriptDenial('execution error: Application isn’t running. (-600)'),
      kvStore: {},
      addServiceAlert: async (_kv, alert) => { alerts.push(alert); },
    });
    await captureConsole(async () => {
      await channel._checkMessages();
      await channel.send('+15551234567', 'x');
    });
    assert.equal(alerts.length, 0);
  });

  it('an unrelated failure logs only the code, never the message', async () => {
    const alerts = [];
    const channel = makeChannel({
      execFileAsync: osascriptDenial(`some transient failure ${SENTINEL}`),
      kvStore: {},
      addServiceAlert: async (_kv, alert) => { alerts.push(alert); },
    });
    const lines = await captureConsole(() => channel._checkMessages());
    assert.equal(alerts.length, 0);
    assert.equal(lines.join('\n').includes(SENTINEL), false, 'never log err.message');
  });
});
