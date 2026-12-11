#!/usr/bin/env node
'use strict';

// The outbound-send lint: an outward action has exactly ONE
// door.
//
// Before an external side effect could be performed from anywhere: the
// `slack_send_message` case in tools/local-tools.js, the Skill SDK's bundled
// Slack runners, the initiative loop, the retired Slack channel. Policy and
// approvals are worthless if a caller can walk around them, so this lint freezes
// the set of send sites:
//
//   FORBIDDEN (any .js under packages/agent/, comments stripped first)
//     - `callSlackMcp('slack_send_message' …)` — posting to Slack by hand
//       instead of through actions/senders/slack.js;
//     - `'chat.postMessage'` passed to an API caller;
//     - a call to `sendMail(`, `sendMailReply(`, `createCalendarEvent(`,
//       `createReminder(`, `sendNotification(`, `sendSms(` — the send primitives
//       themselves (a bare call, never a definition: `function sendMail(` and
//       `async function sendMail(` are declarations, not sends);
//     - any `require(… 'actions/senders')` — the sender table is reachable only
//       from actions/dispatch.js and actions/approvals.js.
//
//   EXEMPT
//     - `packages/agent/actions/**` — this layer IS the door;
//     - `packages/agent/lib/slack-delivery-verification.js` — the Slack read-back
//       verifier, which calls callSlackMcp by design;
//     - the pinned switch forms in `packages/agent/tools/local-tools.js` — the local tool
//       dispatcher still executes these directly until it is rerouted, and
//       every one of them is listed verbatim in LOCAL_TOOLS_ALLOWED_FORMS below.
//
// This file is NOT exempt from itself. It used to be, on the
// theory that a scanner cannot scan its own pattern list — which was never
// measured, because `scanSource` short-circuits on the exemption and therefore
// always reported `[]` for this path. Scanned for real, the file's own source
// DID contain seven forbidden forms: two prose messages that quoted a call
// verbatim, and the five raw switch lines in LOCAL_TOOLS_ALLOWED_FORMS. Both are
// fixed structurally rather than by exemption:
//   - the messages describe the call instead of spelling it (`callSlackMcp with
//     slack_send_message`, `require of actions/senders`);
//   - the switch allowlist is COMPOSED from a (switch, primitive, args) table
//     whose literals are never followed by `(`, so the data is identical while
//     no call form appears in the file's text.
// Both are re-checked by the meta-test, which asserts this path scans clean.
//
//   PENDING_WP4B
//     Sites that violate this lint TODAY, each with its file, form and occurrence count.
//     The count is pinned per entry, so a NEW occurrence of a pinned form in a
//     pinned file still fails, and the list can only shrink.
//
//     EMPTY: its two rows named files that were
//     deleted (the retired Slack channel and the bundled Slack mentions runner), so
//     the debt was retired by removing the code. The list stays empty — a new site
//     must not rejoin it.

const fs = require('node:fs');
const { readLintSource } = require('../../../tools/lib/a4-virtual');
const path = require('node:path');
const { stripComments } = require('../../../tools/lib/lint-mask');

const DEFAULT_ROOT = path.resolve(__dirname, '..');
const EXCLUDED_DIRS = new Set(['node_modules', 'test', 'tests', 'tests-integration', 'tests-e2e', 'tests-slow', '.git']);

const EXEMPT_FILES = Object.freeze([
  // The Slack read-back verifier posts nothing — it calls callSlackMcp with
  // 'slack_read_channel', and the lint's own rule is the send call.
  'lib/slack-delivery-verification.js',
]);
const EXEMPT_PREFIXES = Object.freeze(['actions/']);

// The send primitives. Called = a send; declared = a definition. Nothing else is
// matched, so `connection.sendNotification(` / `this._sendNotification(` (LSP and
// MCP clients, which are not local-tools) stay clean.
const SEND_PRIMITIVES = Object.freeze([
  'sendMail', 'sendMailReply', 'createCalendarEvent', 'createReminder', 'sendNotification', 'sendSms',
]);

const LOCAL_TOOLS_FILE = 'tools/local-tools.js';
// The tool dispatcher's own switch cases, whitespace-normalized. Any OTHER
// call in this file is a violation.
//
// Written as a (tool name, primitive, argument list) table rather than five raw
// lines so that this file — which is scanned like every other — does not
// itself contain five send-primitive call forms. The composed values are
// character-for-character what the raw lines were; the pin test asserts them.
const LOCAL_TOOLS_SWITCHES = Object.freeze([
  ['notification', 'sendNotification', 'input.title, input.message, input'],
  ['calendar_create', 'createCalendarEvent', 'input'],
  ['reminder_create', 'createReminder', 'input'],
  ['mail_send', 'sendMail', 'input'],
  ['mail_reply', 'sendMailReply', 'input'],
]);
const LOCAL_TOOLS_ALLOWED_FORMS = Object.freeze(
  LOCAL_TOOLS_SWITCHES.map(([tool, primitive, args]) => `case '${tool}': return ${primitive}(${args});`)
);

const PENDING_WP4B = Object.freeze([]);

const FORMS = Object.freeze([
  {
    id: 'slack-call-mcp-send',
    re: /callSlackMcp\s*\(\s*['"]slack_send_message['"]/g,
    message: 'callSlackMcp with slack_send_message — post through actions/senders/slack.js',
  },
  {
    id: 'slack-chat-post-message',
    re: /\(\s*['"]chat\.postMessage['"]/g,
    message: "'chat.postMessage' — post through actions/senders/slack.js",
  },
  {
    id: 'require-actions-senders',
    re: /require\s*\(\s*['"][^'"]*actions\/senders/g,
    message: 'require of actions/senders — only actions/dispatch.js and actions/approvals.js may load the sender table',
  },
  ...SEND_PRIMITIVES.map((name) => ({
    id: `call-${name}`,
    re: new RegExp(`(?<![\\w$.])${name}\\s*\\(`, 'g'),
    message: `${name}() — send through actions/dispatch.js, whose senders call this once`,
    primitive: name,
  })),
]);

function parseRoot(argv) {
  const index = argv.indexOf('--root');
  return index >= 0 && argv[index + 1] ? path.resolve(argv[index + 1]) : DEFAULT_ROOT;
}

function collectJavaScriptFiles(root) {
  const files = [];
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && EXCLUDED_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile() && entry.name.endsWith('.js')) files.push(full);
    }
  };
  visit(root);
  return files;
}

function isExemptFile(relative) {
  return EXEMPT_FILES.includes(relative) || EXEMPT_PREFIXES.some((prefix) => relative.startsWith(prefix));
}

function lineOf(source, index) {
  return source.slice(0, index).split('\n').length;
}

function normalizedLine(source, index) {
  const start = source.lastIndexOf('\n', index) + 1;
  const end = source.indexOf('\n', index);
  return source.slice(start, end === -1 ? source.length : end).trim().replace(/\s+/g, ' ');
}

// A function DECLARATION (`function sendMail(`, `async function sendMail(`) is the
// definition, not a send — the whole point of the lint is calls.
function isDeclaration(source, index) {
  return /\b(?:async\s+)?function\s*$/.test(source.slice(Math.max(0, index - 24), index));
}

/** Every matching site in one file, as `{form, line}` (exempt files yield none). */
function scanSource(relative, source) {
  if (isExemptFile(relative)) return [];
  const stripped = stripComments(source);
  const hits = [];
  for (const form of FORMS) {
    const re = new RegExp(form.re.source, form.re.flags);
    for (let match = re.exec(stripped); match; match = re.exec(stripped)) {
      if (form.primitive && isDeclaration(stripped, match.index)) continue;
      if (relative === LOCAL_TOOLS_FILE && LOCAL_TOOLS_ALLOWED_FORMS.includes(normalizedLine(stripped, match.index))) continue;
      hits.push({ form: form.id, line: lineOf(stripped, match.index) });
    }
  }
  return hits.sort((a, b) => a.line - b.line || a.form.localeCompare(b.form));
}

function pendingBudget() {
  const budget = new Map();
  for (const entry of PENDING_WP4B) budget.set(`${entry.file}\u0000${entry.form}`, entry.count);
  return budget;
}

/**
 * `{violations, pending, scanned}` — `violations` are sites that neither an
 * exemption nor a PENDING_WP4B budget covers. `--root` selects the tree so the
 * meta-test can plant one form at a time in a throwaway directory.
 */
function findViolations(root = DEFAULT_ROOT) {
  const budget = pendingBudget();
  const violations = [];
  const pending = [];
  let scanned = 0;
  for (const file of collectJavaScriptFiles(root)) {
    const relative = path.relative(root, file).split(path.sep).join('/');
    const source = readLintSource(file);
    const hits = scanSource(relative, source);
    if (hits.length > 0) scanned += hits.length;
    for (const hit of hits) {
      const key = `${relative}\u0000${hit.form}`;
      const left = budget.get(key) || 0;
      if (left > 0) {
        budget.set(key, left - 1);
        pending.push({ file: relative, ...hit });
      } else {
        violations.push({ file: relative, ...hit });
      }
    }
  }
  return { violations, pending, scanned };
}

function formMessage(formId) {
  const form = FORMS.find((entry) => entry.id === formId);
  return form ? form.message : formId;
}

function main() {
  const root = parseRoot(process.argv.slice(2));
  const { violations, pending, scanned } = findViolations(root);
  if (violations.length > 0) {
    for (const violation of violations) {
      process.stderr.write(`${violation.file}:${violation.line}: ${formMessage(violation.form)}\n`);
    }
    process.stderr.write(`Outbound send lint failed with ${violations.length} unapproved send site(s).\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(
    `Outbound send lint passed (${scanned} send site(s): ${pending.length} pinned by policy).\n`
  );
}

if (require.main === module) main();

module.exports = {
  DEFAULT_ROOT,
  EXCLUDED_DIRS,
  EXEMPT_FILES,
  EXEMPT_PREFIXES,
  SEND_PRIMITIVES,
  LOCAL_TOOLS_FILE,
  LOCAL_TOOLS_SWITCHES,
  LOCAL_TOOLS_ALLOWED_FORMS,
  PENDING_WP4B,
  FORMS,
  findViolations,
  scanSource,
  main,
};
