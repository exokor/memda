'use strict';

// Outbound send lint — an outward action has exactly ONE door.
//
// Two halves:
//   1. the REAL tree passes, and the two pin lists (the debt list, the local-tools
//      switch forms) are what this test says they are — a site can only ever leave
//      PENDING_WP4B, never join it, and the switch exemptions cannot silently widen;
//   2. the meta-test: plant ONE forbidden form at a time in a throwaway directory
//      and prove the scanner reports it — a lint that passes on everything is worse
//      than no lint, so "passes on the tree" is only half the evidence.
//
// The planted forms are the only code in this file that is allowed to look like a
// forbidden call; they are strings in a temp directory, never executed.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const lint = require('../bin/outbound-send-lint.js');

const MEMDA_ROOT = path.resolve(__dirname, '..');
const LINT_PATH = path.join(MEMDA_ROOT, 'bin', 'outbound-send-lint.js');

function scan(relative, source) {
  return lint.scanSource(relative, source);
}

describe('the real tree passes and the debt is pinned', () => {
  it('reports no unapproved send site in packages/agent/', () => {
    const { violations } = lint.findViolations(MEMDA_ROOT);
    assert.deepEqual(
      violations.map((v) => `${v.file}:${v.line}:${v.form}`),
      [],
      'a new outward send site must go through actions/dispatch.js, not around it'
    );
  });

  it('has an empty debt list — the tree holds no send sites outside the door', () => {
    // Deleted the two files the debt once named (the retired Slack channel
    // and the bundled Slack mentions runner), so the list is empty and must stay
    // that way: a new site can only ever be a violation, never a pin. The loop
    // below is kept so a future re-addition of a pinned row is still checked.
    assert.deepEqual(lint.PENDING_WP4B, []);
    const { pending } = lint.findViolations(MEMDA_ROOT);
    const total = lint.PENDING_WP4B.reduce((sum, entry) => sum + entry.count, 0);
    assert.equal(pending.length, total, 'no site may be pinned — the code is gone, so nothing should be pending');
    for (const entry of lint.PENDING_WP4B) {
      assert.equal(
        pending.filter((hit) => hit.file === entry.file && hit.form === entry.form).length,
        entry.count,
        `${entry.file} must hold exactly ${entry.count} ${entry.form} site(s)`
      );
    }
  });

  it('pins the exemptions — the door itself and the read-back verifier, and nothing else', () => {
    // The lint no longer exempts itself. It used to, on the claim that a
    // scanner cannot scan its own pattern list — a claim that `scanSource`
    // could never falsify, because the exemption short-circuits it. The file
    // scans clean for real now (see the meta-test below), so the entry is gone.
    assert.deepEqual(lint.EXEMPT_FILES, [
      'lib/slack-delivery-verification.js',
    ]);
    assert.deepEqual(lint.EXEMPT_PREFIXES, ['actions/']);
    assert.equal(lint.LOCAL_TOOLS_FILE, 'tools/local-tools.js');
    assert.deepEqual(lint.LOCAL_TOOLS_ALLOWED_FORMS, [
      "case 'notification': return sendNotification(input.title, input.message, input);",
      "case 'calendar_create': return createCalendarEvent(input);",
      "case 'reminder_create': return createReminder(input);",
      "case 'mail_send': return sendMail(input);",
      "case 'mail_reply': return sendMailReply(input);",
    ]);
    // ...and the allowlist really is composed from the table, not restated.
    assert.deepEqual(
      lint.LOCAL_TOOLS_SWITCHES.map(([tool, primitive, args]) => `case '${tool}': return ${primitive}(${args});`),
      lint.LOCAL_TOOLS_ALLOWED_FORMS,
      'the (tool, primitive, args) table must be the single source of the pinned lines'
    );
    assert.deepEqual(lint.SEND_PRIMITIVES, [
      'sendMail', 'sendMailReply', 'createCalendarEvent', 'createReminder', 'sendNotification', 'sendSms',
    ]);
  });

  it('is wired into `npm run lint`', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(MEMDA_ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.scripts['lint:outbound-send'], 'node bin/outbound-send-lint.js');
    const chain = JSON.parse(fs.readFileSync(path.join(MEMDA_ROOT, 'lint', 'lint-chain.json'), 'utf8'));
    assert.ok(
      chain.scripts.some((argv) => argv.length === 2 && argv[0] === 'node' && argv[1] === 'bin/outbound-send-lint.js'),
      'the lint must run as part of the chain, not only on its own'
    );
  });
});

describe('meta-test: each forbidden form is detected', () => {
  const PLANTED = [
    ['slack-call-mcp-send', "const result = await callSlackMcp('slack_send_message', { channel: 'C0FIXTURE' });"],
    ['slack-chat-post-message', "await slackApi('chat.postMessage', { channel: 'C0FIXTURE' });"],
    ['require-actions-senders', "const { SENDERS } = require('../actions/senders');"],
    ['call-sendMail', 'await sendMail(input);'],
    ['call-sendMailReply', 'await sendMailReply(input);'],
    ['call-createCalendarEvent', 'await createCalendarEvent(input);'],
    ['call-createReminder', 'await createReminder(input);'],
    ['call-sendNotification', 'await sendNotification(input.title, input.message);'],
    ['call-sendSms', 'await sendSms(input);'],
  ];

  for (const [form, source] of PLANTED) {
    it(`flags ${form}`, () => {
      const hits = scan('planted.js', `'use strict';\nasync function run() {\n  ${source}\n}\n`);
      assert.equal(hits.length, 1, `${form}: expected exactly one hit, got ${JSON.stringify(hits)}`);
      assert.equal(hits[0].form, form);
      assert.equal(hits[0].line, 3, 'the reported line is the call site');
    });
  }

  it('counts a repeated form once per occurrence', () => {
    const hits = scan('twice.js', 'sendMail(a);\nsendMail(b);\n');
    assert.deepEqual(hits, [{ form: 'call-sendMail', line: 1 }, { form: 'call-sendMail', line: 2 }]);
  });

  it('exits non-zero through the CLI when a form is planted', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outbound-send-root-'));
    const cleanDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outbound-send-clean-'));
    try {
      fs.writeFileSync(path.join(dir, 'rogue.js'), "callSlackMcp('slack_send_message', {});\n");
      const failed = spawnSync(process.execPath, [LINT_PATH, '--root', dir], { encoding: 'utf8' });
      assert.equal(failed.status, 1);
      assert.match(failed.stderr, /rogue\.js:1: callSlackMcp with slack_send_message/);
      // The message DESCRIBES the call rather than quoting it verbatim — a lint
      // whose own output text contains a forbidden call form cannot scan its own
      // source clean, which is exactly why the message was reworded.
      assert.doesNotMatch(failed.stderr, /callSlackMcp\('slack_send_message'\)/);
      assert.match(failed.stderr, /Outbound send lint failed with 1 unapproved send site/);

      const clean = spawnSync(process.execPath, [LINT_PATH, '--root', cleanDir], { encoding: 'utf8' });
      assert.equal(clean.status, 0);
      assert.match(clean.stdout, /Outbound send lint passed \(0 send site\(s\)/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(cleanDir, { recursive: true, force: true });
    }
  });
});

describe('meta-test: the legitimate forms stay legitimate', () => {
  it('a function definition is not a call', () => {
    assert.deepEqual(scan('defs.js', [
      'function sendMail(input) { return input; }',
      'async function sendNotification(title, message) { return title; }',
      'const helper = function sendSms() {};',
      'export function createReminder() {}',
    ].join('\n')), []);
  });

  it('a method on another object is not the local primitive', () => {
    assert.deepEqual(scan('clients.js', [
      'connection.sendNotification(payload);',
      'this._sendNotification(payload);',
      'slack.web.sendMail(payload);',
      'await mcpClient.createReminder(payload);',
    ].join('\n')), []);
  });

  it('a form inside a comment is not a call site', () => {
    assert.deepEqual(scan('comments.js', [
      '// sendMail(input) is the old path',
      '/* callSlackMcp(\'slack_send_message\') is banned */',
    ].join('\n')), []);
  });

  it('the tool switch forms are exempt only verbatim, in tools/local-tools.js only', () => {
    const allowed = "case 'mail_send': return sendMail(input);";
    assert.deepEqual(scan(lint.LOCAL_TOOLS_FILE, `switch (name) {\n  ${allowed}\n}\n`), []);
    // The same call in any other file is a violation...
    assert.equal(scan('loops/other.js', `${allowed}\n`).length, 1);
    // ...and so is a DIFFERENT call in the dispatcher itself (proving the pin is
    // the exact form, not the file).
    assert.equal(scan(lint.LOCAL_TOOLS_FILE, "case 'mail_send': await sendMail(other);\n").length, 1);
  });

  it('the exempt files and the actions/ prefix are exempt by path', () => {
    const form = "callSlackMcp('slack_send_message', {});";
    assert.deepEqual(scan('lib/slack-delivery-verification.js', form), []);
    assert.deepEqual(scan('actions/senders/slack.js', form), []);
    assert.deepEqual(scan('actions/dispatch.js', "require('./senders');"), []);
    // ...but the same form one directory over is not.
    assert.equal(scan('actions-adjacent/rogue.js', form).length, 1);
  });

  it('the lint scans its OWN source clean — no self-exemption needed', () => {
    const own = fs.readFileSync(path.join(MEMDA_ROOT, 'bin', 'outbound-send-lint.js'), 'utf8');
    assert.deepEqual(scan('bin/outbound-send-lint.js', own), []);
    // The proof is not circular: the same source with a forbidden form appended
    // is still caught on this path.
    assert.equal(scan('bin/outbound-send-lint.js', `${own}\nawait sendMail(input);\n`).length, 1);
  });

  it('findViolations walks a planted tree from a --root', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outbound-send-walk-'));
    try {
      fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'node_modules', 'dep.js'), "callSlackMcp('slack_send_message', {});\n");
      fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'tests', 'dep.test.js'), "callSlackMcp('slack_send_message', {});\n");
      fs.writeFileSync(path.join(dir, 'real.js'), "await sendMail(input);\n");
      const { violations, scanned } = lint.findViolations(dir);
      assert.deepEqual(violations, [{ file: 'real.js', form: 'call-sendMail', line: 1 }]);
      assert.equal(scanned, 1, 'dependency and test trees are never scanned');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
