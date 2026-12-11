'use strict';

// The Claude Code usage-limit adapter.
//
// Every fact this file produces comes from one of the three allowed sources, and nothing else:
//   * the text the CLI prints to the terminal (its documented "errors" and "interactive-mode" lines),
//   * a documented hook payload (`StopFailure` with `error`, `error_details`,
//     `last_assistant_message`; `Notification` with a `quota_auto_resume_*` type),
//   * the output of the documented `claude auth status --json` command.
//
// It reads no file, no conversation history, no credential store and no provider binary, and it
// never decides an action by row position or digit: the menu is recognised by its documented
// wording, and the cancel key is only ever the one the dialog's own footer advertises (`Esc to cancel`).

const { createHash } = require('node:crypto');
const { validateAdapter } = require('../types');
const { parseResetText } = require('../reset-text');
const { stripAnsi } = require('../../../workers/state-detectors/base');
const { detectActivelyGenerating } = require('../../../workers/state-detectors/claude-code');
const { composerState, hasSelectorDialog } = require('../../terminal-composer');
// The shared screen-position rule (also used by the Codex adapter).
const { lineHashOf, isLastParagraphAboveComposer } = require('../screen-position');

/** How many trailing non-empty screen lines a limit fact may be read from. Older scrollback is not evidence. */
const TAIL_LINES = 20;
/** Bound on `claude auth status --json`, matching the repo's existing status probe. */
const PROBE_TIMEOUT_MS = 15_000;

// Documented menu title (interactive-mode) that precedes a numbered limit choice.
const LIMIT_MENU_TITLE = 'What do you want to do?';
// The documented limit-row labels the menu can offer. Only their presence is read -- never their order.
const LIMIT_ROW_LABELS = [
  'Stop and wait for limit to reset',
  'Wait here, then continue automatically',
  'Switch to usage credits',
  'Don’t continue automatically',
  "Don't continue automatically",
];
// Documented wait/stale lines (interactive-mode).
const WAITING_LINES = ['Continuing automatically at', 'Continuing shortly'];
const STALE_LINES = ['Your usage limit has reset', 'Press enter to continue'];
// Documented spend wording; its presence means a paid option is on the screen.
const PAID_LINES = ['Switch to usage credits', 'Upgrade your plan', 'usage credits'];
// The footer the dialog itself advertises for cancel.
const CANCEL_FOOTER = 'Esc to cancel';

// Documented limit-message forms (errors): "You've hit your session limit", weekly, Opus/Sonnet, the
// kind-less "You've hit your limit", and the generic "Usage limit reached". Straight or curly apostrophe.
// The kind word is optional: a missing one is `unknown`, not "no message".
//
// A *painted* message may be preceded only by decoration (the TUI's "⎿" arm, bullets, box drawing,
// a status glyph) and whitespace. A quote, backtick or bracket before the text means it is being
// QUOTED -- the agent writing about a limit, a diff hunk, a markdown block -- not the CLI painting one,
// so it is not evidence. Hence the anchored, decoration-only prefix on both forms.
const DECORATION_RE = '[^A-Za-z0-9"\'`‘’“”<>\\[\\]]*';
const HIT_LIMIT_RE = new RegExp(`^${DECORATION_RE}You['’]ve hit your (?:(?<what>.+?)\\s+)?limit\\b`, 'i');
const USAGE_LIMIT_REACHED_RE = new RegExp(`^${DECORATION_RE}usage limit reached\\b`, 'i');
const RESETS_RE = /\bresets\b\s*/i;
// A complete IANA zone in parentheses, e.g. "(America/Los_Angeles)".
const ZONE_PARENS_RE = /\([A-Za-z]+(?:\/[A-Za-z0-9_+\-]+)+\)/;
// A month + day ("Nov 30") and a clock time ("11am", "11:00"), used to tell a wrapped reset apart
// from a complete one.
const MONTH_DAY_RE = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}\b/i;
const CLOCK_RE = /(?:\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?))|\b\d{1,2}:\d{2}\b/i;

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// The last `TAIL_LINES` non-empty lines of a screen/message, ANSI stripped. Old scrollback above the
// tail is deliberately dropped so a stale limit message cannot count. ANSI is stripped per line: the
// stripper drops control characters, newline included, so it must not run before the split.
function tailLines(text) {
  const lines = String(text || '')
    .split('\n')
    .map((line) => stripAnsi(line).trim())
    .filter((line) => line.length > 0);
  return lines.slice(-TAIL_LINES);
}

function limitKindOf(what) {
  const word = String(what || '').toLowerCase();
  if (word === 'session') return 'session';
  if (word === 'weekly') return 'weekly';
  if (word === 'opus' || word === 'sonnet') return 'model';
  return 'unknown';
}

// `lineHashOf` and `isLastParagraphAboveComposer` live in `../screen-position` (shared with the Codex
// adapter, which needs the identical rule).

// The reset text the message prints, i.e. everything after "resets " on the matching line.
function resetPortionOf(line) {
  const match = RESETS_RE.exec(line);
  if (!match) return '';
  return line.slice(match.index + match[0].length).trim();
}

function parensUnbalanced(text) {
  let depth = 0;
  for (const char of String(text || '')) {
    if (char === '(') depth += 1;
    else if (char === ')') depth -= 1;
  }
  return depth !== 0;
}

// In a narrow terminal the limit line wraps, so the reset text can be split across two lines:
//   "You've hit your weekly limit · resets Nov 30, 11am" / "(America/Los_Angeles)"
//   "You've hit your weekly limit · resets Nov 30, 11am (America/Los" / "_Angeles)"
//   "You've hit your weekly limit · resets Nov 30," / "11am (America/Los_Angeles)"
// When the portion is empty, ends mid-token (a trailing comma, a month-day with no clock), leaves a
// parenthesis open, or the next line opens one, re-take it from the hit line joined with the next
// non-empty one -- one space first, no space when only that parses.
function joinNeededFor(base, next) {
  if (base === '' || parensUnbalanced(base)) return true;
  if (/,$/.test(base)) return true;
  if (MONTH_DAY_RE.test(base) && !CLOCK_RE.test(base)) return true;
  return next !== undefined && next.startsWith('(');
}

function resetTextAt(lines, index, line, opts) {
  const base = resetPortionOf(line);
  const next = index + 1 < lines.length ? lines[index + 1] : undefined;
  const joinNeeded = joinNeededFor(base, next);
  if (!joinNeeded || next === undefined) return base;
  const spaced = resetPortionOf(`${line} ${next}`);
  const tight = resetPortionOf(`${line}${next}`);
  const parses = (text) => parseResetText(text, opts).resetsAtMs != null;
  // The joined form that keeps a complete zone is the true one; "11am)" and "Los _Angeles" must not win.
  for (const candidate of [spaced, tight]) {
    if (ZONE_PARENS_RE.test(candidate) && parses(candidate)) return candidate;
  }
  for (const candidate of [spaced, tight]) {
    if (parses(candidate)) return candidate;
  }
  return base;
}

/**
 * Recognise a documented limit message in `lines` (already tail-limited). Returns the limit kind, the
 * printed reset text and the matched line's identity (`lineIndex` into `lines`, `lineHash`), or null
 * when no documented form is present.
 * @param {string[]} lines
 * @param {{now?: number, timeZone?: string}} [opts] used only to pick between wrapped join forms
 * @returns {{limitKind: string, resetText: string, lineIndex: number, lineHash: string}|null}
 */
function limitMessageOf(lines, opts) {
  // Newest first: when two limit messages share the tail, the later one carries the current reset.
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const hit = HIT_LIMIT_RE.exec(lines[index]);
    if (hit) {
      return {
        limitKind: limitKindOf(hit.groups && hit.groups.what),
        resetText: resetTextAt(lines, index, lines[index], opts),
        lineIndex: index,
        lineHash: lineHashOf(lines[index]),
      };
    }
  }
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (USAGE_LIMIT_REACHED_RE.test(lines[index])) {
      return {
        limitKind: 'unknown',
        resetText: resetTextAt(lines, index, lines[index], opts),
        lineIndex: index,
        lineHash: lineHashOf(lines[index]),
      };
    }
  }
  return null;
}

function paidOfferedIn(lines) {
  return lines.some((line) => PAID_LINES.some((phrase) => line.includes(phrase)));
}

function factOf(parsed, source, at, opts, paidOptionOffered) {
  const timeZone = isPlainObject(opts) ? opts.timeZone : undefined;
  const { resetsAtMs } = parseResetText(parsed.resetText, { now: at, timeZone });
  return {
    providerId: 'claude-code',
    limitKind: parsed.limitKind,
    resetsAtMs,
    resetText: parsed.resetText,
    paidOptionOffered: !!paidOptionOffered,
    source,
    at,
  };
}

/**
 * A limit fact from one screen, or null when the tail holds no documented limit message. The
 * fact additionally carries the matched line's identity (`lineIndex` into `tailLines(screen.text)`,
 * `lineHash` = sha256 of the line, first 16 hex) so a later consumer can apply its freshness test,
 * and `lastParagraph`: true only when the message is the last paragraph above the
 * composer prompt row, which is the gate the service applies to a `composer` verdict.
 * @param {{text: string, rows: Array|null}} screen
 * @param {number} at epoch ms
 * @param {{timeZone?: string}} [opts]
 */
function factFromScreen(screen, at, opts) {
  const lines = tailLines(screen && screen.text);
  const parsed = limitMessageOf(lines, { now: at, timeZone: isPlainObject(opts) ? opts.timeZone : undefined });
  if (!parsed) return null;
  const fact = factOf(parsed, 'screen', at, opts, paidOfferedIn(lines));
  fact.lineIndex = parsed.lineIndex;
  fact.lineHash = parsed.lineHash;
  fact.lastParagraph = isLastParagraphAboveComposer(screen && screen.text, parsed.lineHash);
  return fact;
}

/**
 * A limit fact from a documented hook payload, or null. Only a `StopFailure`/`rate_limit`
 * carries a usage limit; a `rate_limit` with no documented limit message is transient throttling.
 * @param {{route: string, payload: object, at: number}} event
 * @param {{timeZone?: string}} [opts]
 */
function factFromHook(event, opts) {
  const payload = isPlainObject(event) ? event.payload : null;
  if (!isPlainObject(payload)) return null;
  if (payload.hook_event_name !== 'StopFailure') return null;
  if (payload.error !== 'rate_limit') return null;
  const texts = [];
  if (typeof payload.last_assistant_message === 'string') texts.push(payload.last_assistant_message);
  if (typeof payload.error_details === 'string') texts.push(payload.error_details);
  const parseOpts = { now: event.at, timeZone: isPlainObject(opts) ? opts.timeZone : undefined };
  for (const text of texts) {
    const parsed = limitMessageOf(tailLines(text), parseOpts);
    if (parsed) return factOf(parsed, 'hook', event.at, opts, false);
  }
  return null;
}

/**
 * True only for the documented self-continue notification: the provider continued a waiting session
 * at reset by itself.
 * @param {{route: string, payload: object}} event
 */
function selfContinueFromHook(event) {
  const payload = isPlainObject(event) ? event.payload : null;
  if (!isPlainObject(payload)) return false;
  return payload.hook_event_name === 'Notification' && payload.notification_type === 'quota_auto_resume_fired';
}

function includesAny(text, needles) {
  return needles.some((needle) => text.includes(needle));
}

/**
 * The adapter's reading of one screen. Checked in this order: a running turn (`unknown`), menu,
 * stale, waiting, any other live selector dialog, composer, unknown. A screen whose rows are unreadable
 * (`null`) can never be a composer or a waiting-with-draft; only the text-only rules survive that.
 * @param {{text: string, rows: Array|null}} screen
 * @returns {{ui: string, cancelKey: 'esc'|null, draft: string|null}}
 */
function readUi(screen) {
  const lines = tailLines(screen && screen.text);
  const joined = lines.join('\n');
  const rows = screen ? screen.rows : null;
  const composed = Array.isArray(rows) ? composerState(rows) : null;
  const draftFromComposer = composed && composed.row >= 0 ? composed.text : null;

  // 1. A running turn is never typed into. This is checked FIRST: `menu` and `stale` are the two
  // states that make the core send Esc or Enter, and a menu/stale line can linger in the tail while the
  // session has already moved on and is generating. The busy status line is the decisive, live evidence.
  if (detectActivelyGenerating(screen && screen.text)) {
    return { ui: 'unknown', cancelKey: null, draft: null };
  }

  // 2. The documented limit menu: its title, a numbered row and a documented limit-row label.
  const hasNumberedRow = lines.some((line) => /^\s*(?:❯|>)?\s*\d+\.\s/.test(line));
  if (joined.includes(LIMIT_MENU_TITLE) && hasNumberedRow && includesAny(joined, LIMIT_ROW_LABELS)) {
    const footer = lines.length ? lines[lines.length - 1] : '';
    return { ui: 'menu', cancelKey: footer.includes(CANCEL_FOOTER) ? 'esc' : null, draft: null };
  }

  // 3. The post-sleep stale screen, which asks for Enter.
  if (STALE_LINES.every((line) => joined.includes(line))) {
    return { ui: 'stale', cancelKey: null, draft: null };
  }

  // 4. A provider wait. Its draft can only come from a readable composer row.
  if (includesAny(joined, WAITING_LINES) && composed) {
    return { ui: 'waiting', cancelKey: null, draft: draftFromComposer };
  }

  // 5. Any other live selector dialog is not ours to drive.
  if (Array.isArray(rows) && hasSelectorDialog(rows)) {
    return { ui: 'unknown', cancelKey: null, draft: null };
  }

  // 6. The composer.
  if (composed && composed.row >= 0) {
    return { ui: 'composer', cancelKey: null, draft: composed.empty ? '' : composed.text };
  }

  // 7. Nothing recognised.
  return { ui: 'unknown', cancelKey: null, draft: null };
}

// sha256 of the documented identity output; the raw email never leaves this function.
function identityRefOf(email, orgId) {
  return createHash('sha256').update(`${String(email).toLowerCase()}|${orgId || ''}`).digest('hex');
}

/**
 * Probe the logged-in account with the documented `claude auth status --json` command, and return
 * only a hash (never the raw email). The adapter launches nothing itself: the server injects
 * `runCommand(file, args, options, callback)` (its ledgered launcher, execFile-shaped). Any failure --
 * no runner, not logged in, unparsable output, timeout, non-zero exit -- answers `{identityRef: null}`.
 * The child is bounded by `timeout` with `killSignal: 'SIGKILL'`, which a child cannot ignore, so the
 * callback always arrives without a timer of our own.
 * @param {{runCommand?: Function, env?: object}} [deps]
 * @returns {Promise<{identityRef: string|null}>}
 */
function probeIdentity(deps) {
  const opts = isPlainObject(deps) ? deps : {};
  const runCommand = typeof opts.runCommand === 'function' ? opts.runCommand : null;
  if (!runCommand) return Promise.resolve({ identityRef: null });
  const env = { ...(isPlainObject(opts.env) ? opts.env : process.env) };
  // An API key in the child env would make the command report the key's provider, not the login.
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const onExit = (_error, stdout) => {
      let parsed = null;
      try {
        parsed = JSON.parse(String(stdout || '').trim());
      } catch {
        /* expected: non-JSON status output means no identity (a timeout kill or a plain failure too) */
        parsed = null;
      }
      if (!isPlainObject(parsed) || parsed.loggedIn !== true || typeof parsed.email !== 'string') {
        finish({ identityRef: null });
        return;
      }
      const orgId = typeof parsed.orgId === 'string' ? parsed.orgId : '';
      finish({ identityRef: identityRefOf(parsed.email, orgId) });
    };
    try {
      runCommand('claude', ['auth', 'status', '--json'], { timeout: PROBE_TIMEOUT_MS, killSignal: 'SIGKILL', env }, onExit);
    } catch {
      /* expected: a launch that throws synchronously (ENOENT and friends) is not an answer */
      finish({ identityRef: null });
    }
  });
}

const adapter = {
  providerId: 'claude-code',
  // The UI verdicts from which a limit FACT may be taken. The three modal limit forms — the
  // numbered limit menu, the "Continuing automatically at …" wait and the post-sleep "Your usage limit
  // has reset" screen — plus `composer`: a genuine limit "sits at its composer" with its message above
  // the prompt, so a composer verdict IS a claim when the message is the last
  // paragraph above the prompt (`factFromScreen.lastParagraph`, which the service enforces).
  blockingUiStates: Object.freeze(['menu', 'waiting', 'stale', 'composer']),
  // The provider's human name for the typed excerpt line ("Claude Code weekly limit · resets …").
  // It lives HERE, not in a table inside the generic core, so the core holds no provider spelling.
  displayName: 'Claude Code',
  // The CLI harness names this provider serves — the launcher's own spelling
  // (lib/program/lane-launch.js#HARNESS_AGENT). The registry's `adapterForHarness` reads it, so a
  // caller deriving this box's provider from a lane harness needs no table of its own.
  harnesses: ['claude-code'],
  resumeText: 'continue',
  selfContinues: true,
  readUi,
  factFromScreen,
  factFromHook,
  selfContinueFromHook,
  probeIdentity,
  // The optional usage-percentage source is a slot with no implementation in this phase.
  usageSource: null,
};

validateAdapter(adapter);

module.exports = Object.freeze({
  ...adapter,
  // Pure helpers, exported for tests (extra keys do not affect `validateAdapter`).
  tailLines,
  limitMessageOf,
  limitKindOf,
  resetPortionOf,
  paidOfferedIn,
  identityRefOf,
});
