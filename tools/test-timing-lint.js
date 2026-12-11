#!/usr/bin/env node
'use strict';

// The one timing-rule ratchet for test code.
// Counts sites per rule under <project-root>/{tests,tests-integration,tests-e2e,tests-slow}
// in every *.test.js and every *.js under a helpers/ directory, against a baseline ceiling: above it
// fails and names every site; below it prints the lower-it command. --browser-specs applies separate
// ceilings to non-soak tests/rendering/**/*.spec.js and tests/rendering/helpers/**/*.js.
//
// node tools/test-timing-lint.js --project-root <dir> --baseline <file>
//   [--browser-specs] [--report] [--write-baseline]
//
// Sleep as synchronization: a promise-resolving setTimeout(fn, N) or timers/promises
//     setTimeout(N), sleep|delay|pause|nap|wait|settle|waitMs(N), a `while (Date.now() <` /
//     `while (performance.now() <` busy-wait, and in specs (page.)waitForTimeout(N), N >= 20, or waitForTimeout(<expression>). A
//     callback setTimeout is promise-resolving when the callback is (or starts with) the resolver or
//     calls the enclosing `new Promise` executor's resolve anywhere in its body. A sleep-poll: a
//     promise-resolving setTimeout with ANY delay (an identifier, or a literal below 20, included) in
//     the body of ANY for/while/do loop whose body awaits it — the loop condition is irrelevant (the
//     clock-deadline requirement was dropped). No `settle:` comment exempts a site.
// Time budget: assert(...) / expect(...).toBeLessThan*|toBeGreaterThan*(...) bounding a
//     measured duration in either direction (a lower bound of 0 excepted) (Date.now, performance.now, hrtime, elapsed, duration, latency, took, wallMs,
//     cpuMs, lagMs, p50/p95/p99), CPU time included, or bounding an identifier tainted by a
//     clock read: assigned (const/let/var, =, +=, x[i] =, x.push(...)) from an expression holding
//     process.hrtime, hrtime.bigint, Date.now(), performance.now(), process.cpuUsage,
//     threadCpuUsage or cpuMsOf(, or from a tainted identifier, in the same function or an
//     enclosing one (object-literal contents, e.g. `{ createdAt: Date.now() }`, do not taint). Exempt only with
//     `/* fake-clock: <reason> */` on the same or previous line AND a file that uses mock.timers or
//     an injected clock option.
// Per-test `timeout:` on test|it|describe options below 10000, or (tests and helpers, not
//     specs) below the file's hang guard: a per-test cap under the tier budget is a load
//     verdict like a TM-5 deadline -- the test fails on a slow host instead of the guard naming a hang.
// Short wait deadline: a literal `timeoutMs:`/`timeout:` below the file's hang guard
//     in a wait helper's options argument (its last argument, an object literal; a destructured-
//     require alias of a helper counts too), or a Promise.race([...]) racing setTimeout(fn, N) (or
//     timers/promises setTimeout(N)) with 0 < N < the hang guard; a race timer is never also a sleep.
//     Positional form: a function declared in the same file (`function f(`, `const f = (...) =>`,
//     `const f = function (`) whose body calls setTimeout and whose parameter at index i is named
//     timeout|timeoutMs|budgetMs|deadlineMs|waitMs is a positional wait helper; a call passing a
//     numeric literal 0 < N < the hang guard at index i is a site (at the argument), and so is that
//     parameter's default when it is such a literal or a same-file `const X = <literal>` (at the
//     declaration); any other default (hangGuardMsFor(), an expression) is not. Hang guard: tools/wait-for.js hangGuardMsFor(file) (tier budget x 0.9,
//     env overrides ignored so ceilings are host-independent); specs: test.setTimeout(N) or 60000.
// Shrunk production timeout: in tests-integration/, tests-e2e/, tests-slow/ files,
//     `<name>TimeoutMs|DeadlineMs|TtlMs|GraceMs: N` (or a `timeoutMs: N` outside every
//     wait helper's options) with 0 < N < the hang guard. A key in a wait helper's options is TM-5's,
//     never TM-6's; a key inside its predicate (first) argument is a repeated per-probe deadline and
//     is neither. One site is counted once.
// Fake-clock exemption for TM-1/TM-3/TM-6 is per site, never per file: a site is exempt when
//     it lies in a scope that enables mock timers (`mock.timers.enable`, `.timers.enable`,
//     `useFakeTimers`) — the enclosing test|it|describe call, the describe enclosing a
//     before/beforeEach hook that enables them (the whole file for a top-level hook), or the whole file
//     for a top-level enable — or when its line carries `/* fake-clock: <reason> */` in a file that
//     uses mock timers or an injected clock option.
// KEEP: a site whose line or the line above it carries `/* timing-keep: <reason> */`
//     (reason >= 10 chars) is counted under the KEEP column instead of its TM rule — for every rule,
//     the browser ones included — and --report prints `  <rel>:<line> KEEP(<rule>) <reason>`. The
//     baseline carries its own `KEEP` ceiling (a missing key reads as 0), and --write-baseline
//     refuses a write that raises KEEP while the TM total did not fall by at least as much: a tag may
//     only move a site out of a TM column, never add one.

const fs = require('node:fs');
const path = require('node:path');
const { maskNonCode } = require('./lib/lint-mask');
const { hangGuardMsFor } = require('./wait-for');

const RULES = ['TM-1', 'TM-2', 'TM-3', 'TM-5', 'TM-6'];
const BROWSER_RULES = ['TM-1', 'TM-2', 'TM-5'];
const TIERS = ['tests', 'tests-integration', 'tests-e2e', 'tests-slow'];
const TM6_TIERS = /^(?:tests-integration|tests-e2e|tests-slow)\//;
const MIN_SLEEP_MS = 20;
const MIN_TEST_TIMEOUT_MS = 10000;
const DEFAULT_SPEC_TIMEOUT_MS = 60_000;
// The unit-tier hang guard, read from hangGuardMsFor itself so this
// fallback for a rel outside every tier root can never drift from the guard the wait
// helpers actually use (budget x 0.9 stopped being right when the guard also had to
// sit under the launcher's silent-file stall grace -- see tools/wait-for.js).
const DEFAULT_UNIT_GUARD_MS = hangGuardMsFor('tests/a.test.js', { env: {} });

const MOCK_TIMERS = /\bmock\.timers\b|\.timers\.enable\b|\buseFakeTimers\b/;
// An injected clock: a now/clock function, or a timers object / setTimeoutFn the test supplies itself.
const INJECTED_CLOCK = /\b(?:now|clock|nowFn)\s*[:=]\s*(?:\(|Date\.now|\w+\.now)|\btimers\s*[:=]\s*\{|\bsetTimeoutFn\s*[:=]\s*(?!setTimeout\b)\w/;
const FAKE_CLOCK_COMMENT = /\/\*\s*fake-clock:\s*\S[^*]*\*\//;
// The tag alone on the line above a site covers it; a trailing tag covers only its own line.
const FAKE_CLOCK_LINE = /^\s*\/\*\s*fake-clock:\s*\S[^*]*\*\/\s*$/;
// A KEEP tag: `/* timing-keep: <reason> */` with a reason of at least 10 characters (no `*` inside).
const TIMING_KEEP_COMMENT = /\/\*\s*timing-keep:\s*(\S[^*]{9,})\*\//;
const KEEP = 'KEEP';
const NUMBER = '(\\d[\\d_]*(?:\\.\\d+)?)';
// `wait(` only as a bare call: `\s*\(` right after the name keeps waitFor(/waitForX( out.
const SLEEP_CALL = new RegExp(`\\b(?:sleep|delay|pause|nap|wait|settle|waitMs)\\s*\\(\\s*${NUMBER}\\s*\\)`, 'g');
const BUSY_WAIT = /\bwhile\s*\(\s*(?:Date|performance)\.now\s*\(\s*\)\s*</g;
const WAIT_FOR_TIMEOUT = new RegExp(`\\bwaitForTimeout\\s*\\(\\s*${NUMBER}\\s*\\)`, 'g');
// A computed delay (`waitForTimeout(delay)`, `waitForTimeout(ms + 300)`, `waitForTimeout(3000 + jitter)`)
// is a sleep whatever its value: anything but one bare literal (WAIT_FOR_TIMEOUT above) or `()`.
const WAIT_FOR_TIMEOUT_EXPR = new RegExp(`\\bwaitForTimeout\\s*\\(\\s*(?![\\s)]|${NUMBER}\\s*\\))`, 'g');
const SET_TIMEOUT = /\bsetTimeout\s*\(/g;
// `test.setTimeout(N)`, `socket.setTimeout(N)` are not timers; `timers.setTimeout(N)`,
// `require('node:timers/promises').setTimeout(N)` and `globalThis.setTimeout(fn, N)` are.
const MEMBER_CALL = /\.\s*$/;
const TIMER_RECEIVER = /(?:\btimers|promises|\bglobalThis|\bglobal|\bwindow|\))\s*\.\s*$/i;
const PROMISE_RACE = /\bPromise\s*\.\s*race\s*\(/g;
const RESOLVER = /^(?:async\s+)?(?:(?:\([^)]*\)|[\w$]+)\s*=>\s*\{?\s*|function\s*\w*\s*\([^)]*\)\s*\{\s*)?(?:resolve|res|r|ok|done|fulfill)\b/;
const ASSERT_CALL = /\bassert(?:\.\w+)*\s*\(/g;
const EXPECT_CALL = /\bexpect(?:\.soft)?\s*\(/g;
const BOUND_MATCHER = /^\s*\.\s*toBe(LessThan|GreaterThan)(?:OrEqual)?\s*\(\s*([^,()]*?)\s*[,)]/;
// `x < N`, `x <= N`, `x > N`, `x >= N`: not `<<`, `>>`, or a `=>` arrow.
const BOUND = new RegExp(`(?<![<=>!])([<>])=?(?![<=>])\\s*${NUMBER}\\b`, 'g');
// Reversed `N > x`, `N >= x`, `N < x`, `N <= x`.
const REVERSED_BOUND = new RegExp(`(?<![\\w$.])${NUMBER}\\s*([<>])=?(?![<=>])`, 'g');
const TIMING_NAME = /Date\.now|performance\.now|hrtime|elapsed|duration|latency|took|wallMs|cpuMs|lagMs|p50|p95|p99/i;
const BROWSER_TIMING_NAME = /delay/i;
const BROWSER_MS_SUFFIX = /\b[A-Za-z_$][\w$]*Ms\b/;
const TEST_CALL = /\b(?:test|it|describe)(?:\.\w+)?\s*\(\s*(?:[^,(){}[\]]*,\s*)?\{([^{}]*)\}/g;
const TIMEOUT_OPT = /\btimeout\s*:\s*(\d[\d_]*)\b/;
const WAIT_HELPERS = ['waitFor', 'waitForHttpOk', 'pollUntil', 'waitUntil', 'waitForEvent', 'waitForCondition',
  'waitForFrame', 'waitForMessage', 'waitForReply', 'poll', 'toPass', 'waitForFunction', 'waitForSelector',
  'waitForResponse', 'toBeVisible', 'toBeHidden', 'toHaveText', 'toHaveCount',
  // The browser waits whose own default is the test lifetime: the CTM terminal-output wait
  // (tests/rendering/helpers/terminal-helpers.js, timeout = 0), Playwright's other web-first
  // assertions (expect.timeout) and its page/locator waits and actions (actionTimeout unset = 0).
  'waitForTerminalOutput', 'toContainText', 'toHaveAttribute', 'toHaveCSS', 'toHaveURL', 'toHaveClass',
  'toHaveValue', 'toHaveJSProperty', 'toBeEnabled', 'toBeDisabled', 'toBeChecked', 'toBeFocused',
  'toBeAttached', 'toBeInViewport', 'toBeEditable', 'toBeEmpty', 'waitForURL', 'waitForLoadState',
  'waitForRequest', 'click', 'dblclick', 'fill', 'press', 'hover', 'check', 'scrollIntoViewIfNeeded',
  'screenshot'];
// `const { waitFor: sharedWaitFor } = require(...)`: the alias is the same wait helper.
const DESTRUCTURED_REQUIRE = /\{([^{}]*)\}\s*=\s*(?:require\s*\(|await\s+import\s*\()/g;
const RENAME = /\b([A-Za-z_$][\w$]*)\s*:\s*([A-Za-z_$][\w$]*)/g;
const WAIT_DEADLINE = /\b(?:timeoutMs|timeout)\s*:\s*(\d[\d_]*)\b/g;
const PRODUCTION_TIMEOUT = /\b(?:[a-z]\w*(?:Timeout|Deadline|Ttl|Grace)Ms|timeoutMs)\s*:\s*(\d[\d_]*)\b/g;
const SPEC_TIMEOUT = /\btest\s*\.\s*setTimeout\s*\(\s*(\d[\d_]*)\s*\)/;
// Per-site fake-clock scopes: only an enable (not `mock.timers.reset()`) fakes the clock.
const MOCK_ENABLE = /\bmock\.timers\.enable\b|\.timers\.enable\b|\buseFakeTimers\b/g;
const TEST_SCOPE_CALL = /(?<![.\w$])(?:test|it|describe|suite)(?:\s*\.\s*\w+)*\s*\(/g;
const SETUP_HOOK_CALL = /(?<![.\w$])(?:before|beforeEach|beforeAll)\s*\(/g;
// Dataflow: a clock read taints the identifier it is assigned to.
const CLOCK_SOURCE = /process\s*\.\s*hrtime|hrtime\s*\.\s*bigint|\bDate\s*\.\s*now\s*\(|\bperformance\s*\.\s*now\s*\(|process\s*\.\s*cpuUsage|\bthreadCpuUsage\b|\bcpuMsOf\s*\(/;
// A value that builds a string (an id, a label) or a function is not a measurement.
const STRING_VALUE = /\bString\s*\(|\.\s*toString\s*\(|\.\s*toISOString\s*\(/;
const QUOTE = /['"`]/;
const FUNCTION_VALUE = /^(?:async\b\s*)?(?:function\b|\([^()]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/;
const COUNT_MEMBER = /^\s*\.\s*(?:length|size)\b/;
const IDENT = /(?<![.\w$])[A-Za-z_$][\w$]*/g;
const ASSIGNMENT = /(?<![.\w$])(?:(const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*(?:\[[^\]\n]*\]\s*)?(?:[-+*/%]|\*\*)?=(?![=>])/g;
const PUSH_CALL = /(?<![.\w$])([A-Za-z_$][\w$]*)\s*\.\s*(?:push|unshift)\s*\(/g;
const DECLARATION = /(?<![.\w$])(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g;
const FUNCTION_HEAD = /=>\s*\{|\bfunction\b\s*\*?\s*[\w$]*\s*\(/g;
// Sleep-poll: a loop (the condition is irrelevant) whose body awaits a setTimeout promise.
const LOOP_HEAD = /(?<![.\w$])(?:while|for)\s*(?:await\s+)?\(/g;
const NEW_PROMISE = /\bnew\s+Promise\s*\(/g;
const EXECUTOR_PARAM = /^\s*(?:async\s*)?(?:\(\s*([A-Za-z_$][\w$]*)|([A-Za-z_$][\w$]*)\s*=>|function\s*[\w$]*\s*\(\s*([A-Za-z_$][\w$]*))/;
const FILE_SCOPE = -1;
// The text right before an awaited timer: `await setTimeout(`, `await timers.setTimeout(`.
const AWAITED = /\bawait\s+(?:[\w$]+\s*\.\s*)*$/;
const BUSY_WAIT_HEAD = /^while\s*\(\s*(?:Date|performance)\.now\s*\(\s*\)\s*</;
// Positional deadline: a same-file helper declaration and its deadline-named parameter.
const HELPER_DECL = /(?<![.\w$])(?:function\b\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(|(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\b\s*)?(?:function\b\s*\*?\s*[\w$]*\s*\(|\())/g;
const DEADLINE_PARAM = /^(?:timeout|timeoutMs|budgetMs|deadlineMs|waitMs)$/i;
const PARAM = /^([A-Za-z_$][\w$]*)\s*(?:=\s*([\s\S]+))?$/;
const NUMERIC_CONST = new RegExp(`(?<![.\\w$])const\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*${NUMBER}\\s*(?=[;,\\n]|$)`, 'g');
const NUMERIC_LITERAL = /^\d[\d_]*(?:\.\d+)?$/;

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

function lineStarts(source) {
  const starts = [0];
  for (let index = 0; index < source.length; index += 1) {
    if (source.charCodeAt(index) === 10) starts.push(index + 1);
  }
  return starts;
}

function lineNumber(starts, index) {
  let low = 0;
  let high = starts.length;
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2);
    if (starts[middle] <= index) low = middle;
    else high = middle;
  }
  return low + 1;
}

function matchingParen(source, openIndex, open = '(', close = ')') {
  let depth = 0;
  for (let index = openIndex; index < source.length; index += 1) {
    if (source[index] === open) depth += 1;
    else if (source[index] === close) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

// Index of the `{` matching the `}` at closeIndex, scanning backwards, or -1.
function matchingOpenBrace(source, closeIndex) {
  let depth = 0;
  for (let index = closeIndex; index >= 0; index -= 1) {
    if (source[index] === '}') depth += 1;
    else if (source[index] === '{') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

// Unclosed ( { [ before index: 0 means a top-level statement.
function depthAt(masked, index) {
  let depth = 0;
  for (let at = 0; at < index; at += 1) {
    const char = masked[at];
    if (char === '(' || char === '{' || char === '[') depth += 1;
    else if (char === ')' || char === '}' || char === ']') depth -= 1;
  }
  return depth;
}

// End index (exclusive) of the expression starting at `from`: a `;` or `,` at depth 0, a bracket
// closing past depth 0, or a newline at depth 0 that does not continue the expression.
function expressionEnd(masked, from) {
  let depth = 0;
  for (let index = from; index < masked.length; index += 1) {
    const char = masked[index];
    if ('({['.includes(char)) depth += 1;
    else if (')}]'.includes(char)) {
      if (depth === 0) return index;
      depth -= 1;
    } else if (depth === 0 && (char === ';' || char === ',')) return index;
    else if (depth === 0 && char === '\n') {
      const sofar = masked.slice(from, index).trim();
      const rest = masked.slice(index + 1).trimStart();
      if (sofar && !/[=+\-*/%(,?:&|]$/.test(sofar) && !/^[.+\-*/%?:&|]/.test(rest)) return index;
    }
  }
  return masked.length;
}

// The text with every `{...}` group's contents blanked: object-literal values and callback bodies
// are data or other scopes, not the assigned value.
function stripBraceGroups(text) {
  let depth = 0;
  let out = '';
  for (const char of text) {
    if (char === '{') depth += 1;
    out += depth > 0 ? ' ' : char;
    if (char === '}' && depth > 0) depth -= 1;
  }
  return out;
}

// True when source[from, end) builds a string: a quote at bracket depth 0 (`'id-' + Date.now()`,
// a template literal) or String(...)/.toString()/.toISOString(). A quote nested in a call
// argument (`req.on('close', ...)`) does not count.
function buildsString(masked, source, from, end) {
  if (STRING_VALUE.test(masked.slice(from, end))) return true;
  let depth = 0;
  for (let index = from; index < end; index += 1) {
    const char = masked[index];
    if ('({['.includes(char)) depth += 1;
    else if (')}]'.includes(char)) depth -= 1;
    else if (depth === 0 && QUOTE.test(source[index])) return true;
  }
  return false;
}

// Function bodies as { open, close } brace spans: `=> {` arrows and `function (...) {`.
function functionScopes(masked) {
  const scopes = [];
  let match;
  FUNCTION_HEAD.lastIndex = 0;
  while ((match = FUNCTION_HEAD.exec(masked))) {
    let brace = match.index + match[0].length - 1;
    if (!match[0].startsWith('=>')) {
      const close = matchingParen(masked, brace);
      if (close < 0) continue;
      brace = close + 1;
      while (brace < masked.length && /\s/.test(masked[brace])) brace += 1;
      if (masked[brace] !== '{') continue;
    }
    const end = matchingParen(masked, brace, '{', '}');
    if (end >= 0) scopes.push({ open: brace, close: end });
  }
  return scopes;
}

// Spans (inclusive of the call start) in which mock timers are enabled; `all` when file-wide.
function mockTimerScopes(masked) {
  const testCalls = callSpans(masked, TEST_SCOPE_CALL);
  const hooks = callSpans(masked, SETUP_HOOK_CALL);
  const smallest = (list, index) => list
    .filter(span => index > span.start && index < span.close)
    .sort((a, b) => (a.close - a.start) - (b.close - b.start))[0];
  const spans = [];
  let all = false;
  let match;
  MOCK_ENABLE.lastIndex = 0;
  while ((match = MOCK_ENABLE.exec(masked))) {
    if (depthAt(masked, match.index) === 0) {
      all = true;
      break;
    }
    const scope = smallest([...testCalls, ...hooks], match.index);
    if (!scope) continue; // a helper function: its callers are not provably faked
    if (hooks.includes(scope)) {
      const parent = smallest(testCalls, scope.start);
      if (!parent) {
        all = true;
        break;
      }
      spans.push(parent);
    } else spans.push(scope);
  }
  return { all, spans };
}

// The first parameter name of each `new Promise(executor)`: { open, close, name }.
function promiseExecutors(masked) {
  return callSpans(masked, NEW_PROMISE).map((span) => {
    const param = EXECUTOR_PARAM.exec(masked.slice(span.open + 1, span.close));
    return { ...span, name: param ? (param[1] || param[2] || param[3]) : null };
  }).filter(span => span.name);
}

// Index of the last comma at paren/brace/bracket depth 0, or -1.
function lastTopLevelComma(text) {
  let depth = 0;
  let found = -1;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if ('({['.includes(char)) depth += 1;
    else if (')}]'.includes(char)) depth -= 1;
    else if (char === ',' && depth === 0) found = index;
  }
  return found;
}

function num(text) {
  return Number(String(text).replace(/_/g, ''));
}

// [{ open, close }] argument spans (open = '(' index) of every call matching `re`.
function callSpans(masked, re) {
  const spans = [];
  let match;
  re.lastIndex = 0;
  while ((match = re.exec(masked))) {
    const open = match.index + match[0].length - 1;
    const close = matchingParen(masked, open);
    if (close >= 0) spans.push({ start: match.index, open, close });
  }
  return spans;
}

function waitHelperRe(masked) {
  const names = new Set(WAIT_HELPERS);
  let match;
  DESTRUCTURED_REQUIRE.lastIndex = 0;
  while ((match = DESTRUCTURED_REQUIRE.exec(masked))) {
    let rename;
    RENAME.lastIndex = 0;
    while ((rename = RENAME.exec(match[1]))) if (WAIT_HELPERS.includes(rename[1])) names.add(rename[2]);
  }
  return new RegExp(`\\b(?:${[...names].join('|')})\\s*\\(`, 'g');
}

// Top-level argument spans of a call, as { open, close } exclusive bounds around the trimmed text:
// index i is inside an argument when open < i < close. `keepEmpty` keeps an argument whose masked text
// is blank (a string literal) so positional indexes hold.
function topLevelArgs(masked, call, { keepEmpty = false } = {}) {
  const args = [];
  let depth = 0;
  let start = call.open + 1;
  const push = (end) => {
    let from = start;
    let to = end;
    while (from < to && /\s/.test(masked[from])) from += 1;
    while (to > from && /\s/.test(masked[to - 1])) to -= 1;
    if (to > from || keepEmpty) args.push({ open: from - 1, close: to });
  };
  for (let index = call.open + 1; index < call.close; index += 1) {
    const char = masked[index];
    if ('({['.includes(char)) depth += 1;
    else if (')}]'.includes(char)) depth -= 1;
    else if (char === ',' && depth === 0) {
      push(index);
      start = index + 1;
    }
  }
  push(call.close);
  return args;
}

const inside = (spans, index) => spans.some(span => index > span.open && index < span.close);

// Positional wait helpers declared in this file: a function whose parameter at index i is
// deadline-named and whose body calls setTimeout. Returns [{ name, params: { open, close } (the
// parameter-list parens), index, defaultValue (masked text or null), declIndex }].
function positionalWaitHelpers(masked, timers) {
  const helpers = [];
  let match;
  HELPER_DECL.lastIndex = 0;
  while ((match = HELPER_DECL.exec(masked))) {
    const name = match[1] || match[2];
    const open = match.index + match[0].length - 1;
    const close = matchingParen(masked, open);
    if (close < 0) continue;
    let body = close + 1;
    while (body < masked.length && /\s/.test(masked[body])) body += 1;
    if (!match[1] && !/function\b/.test(match[0])) {
      // `const name = (...) =>`: anything else (a parenthesised value) is not a function.
      if (masked.slice(body, body + 2) !== '=>') continue;
      body += 2;
      while (body < masked.length && /\s/.test(masked[body])) body += 1;
    }
    const bodyEnd = masked[body] === '{' ? matchingParen(masked, body, '{', '}') : expressionEnd(masked, body);
    if (bodyEnd < 0 || !timers.some(timer => timer.start >= body && timer.start < bodyEnd)) continue;
    topLevelArgs(masked, { open, close }).forEach((arg, index) => {
      const param = PARAM.exec(masked.slice(arg.open + 1, arg.close));
      if (!param || !DEADLINE_PARAM.test(param[1])) return;
      helpers.push({ name, params: { open, close }, index, defaultValue: param[2] ? param[2].trim() : null, declIndex: match.index });
    });
  }
  return helpers;
}

// The file's hang guard. Specs: the per-test timeout. Tests and helpers: hangGuardMsFor on the
// project-relative path; `env` defaults to {} so a host's CTM_/MEMDA_TEST_FILE_TIMEOUT_MS override
// cannot move a checked-in ceiling.
function hangGuardFor(rel, masked, { browserSpecs, env }) {
  if (browserSpecs) {
    const spec = SPEC_TIMEOUT.exec(masked);
    return spec ? num(spec[1]) : DEFAULT_SPEC_TIMEOUT_MS;
  }
  return hangGuardMsFor(rel || '', { env }) ?? DEFAULT_UNIT_GUARD_MS;
}

// A setTimeout(fn, N) / setTimeout(N) call: { delay, hasCallback, callback } or null for a
// non-literal delay.
function literalTimer(masked, span) {
  const args = masked.slice(span.open + 1, span.close);
  const comma = lastTopLevelComma(args);
  const delay = comma < 0 ? args.trim() : args.slice(comma + 1).trim();
  if (!/^\d[\d_]*(?:\.\d+)?$/.test(delay)) return null;
  return { delay: num(delay), hasCallback: comma >= 0, callback: comma < 0 ? '' : args.slice(0, comma).trim() };
}

// Bodies ({ open, close } exclusive) of every while/for/do-while loop, whatever its condition:
// a promise-resolving setTimeout awaited inside one is a sleep-poll, an identifier delay or
// a literal below 20 included. A `while (Date.now() <` loop is already one TM-1 busy-wait site at its
// head, so its body is not scanned again.
function loopBodies(masked) {
  const bodies = [];
  for (const loop of callSpans(masked, LOOP_HEAD)) {
    if (BUSY_WAIT_HEAD.test(masked.slice(loop.start, loop.close))) continue;
    let back = loop.start - 1;
    while (back >= 0 && /\s/.test(masked[back])) back -= 1;
    if (masked[back] === '}' && masked.slice(loop.start, loop.start + 5) === 'while') {
      const open = matchingOpenBrace(masked, back);
      if (open >= 0 && /\bdo\s*$/.test(masked.slice(Math.max(0, open - 10), open))) {
        bodies.push({ open, close: back });
        continue;
      }
    }
    let index = loop.close + 1;
    while (index < masked.length && /\s/.test(masked[index])) index += 1;
    if (masked[index] === '{') {
      const end = matchingParen(masked, index, '{', '}');
      if (end >= 0) bodies.push({ open: index, close: end });
    } else if (masked[index] !== ';') {
      bodies.push({ open: index - 1, close: expressionEnd(masked, index) });
    }
  }
  return bodies;
}

// Any setTimeout(...) call: { delay (text), hasCallback, callback (text) }.
function timerArgs(masked, span) {
  const args = masked.slice(span.open + 1, span.close);
  const comma = lastTopLevelComma(args);
  return comma < 0
    ? { delay: args.trim(), hasCallback: false, callback: '' }
    : { delay: args.slice(comma + 1).trim(), hasCallback: true, callback: args.slice(0, comma).trim() };
}

const escapeRe = text => text.replace(/[$]/g, '\\$');

// A callback timer resolves a promise when the callback is (or starts with) a resolver, is the
// enclosing executor's resolve, or calls it anywhere in its body.
function resolvesPromise(timer, callback, executors) {
  if (RESOLVER.test(callback)) return true;
  return executors.some((executor) => {
    if (timer.start <= executor.open || timer.close >= executor.close) return false;
    if (callback === executor.name) return true;
    return new RegExp(`(?<![.\\w$])${escapeRe(executor.name)}\\s*\\(`).test(callback);
  });
}

// Taint: identifiers assigned (transitively) from a clock read, keyed by function scope.
// Returns isTainted(name, index): the name is tainted in a scope enclosing index.
function clockTaint(masked, source) {
  const scopes = functionScopes(masked);
  const chain = (index) => {
    const keys = scopes.filter(scope => index > scope.open && index < scope.close).map(scope => scope.open);
    keys.push(FILE_SCOPE);
    return keys;
  };
  const innermost = (index) => {
    let best = null;
    for (const scope of scopes) {
      if (index > scope.open && index < scope.close && (!best || scope.open > best.open)) best = scope;
    }
    return best ? best.open : FILE_SCOPE;
  };
  const declared = new Map();
  let match;
  DECLARATION.lastIndex = 0;
  while ((match = DECLARATION.exec(masked))) {
    if (!declared.has(match[1])) declared.set(match[1], new Set());
    declared.get(match[1]).add(innermost(match.index));
  }
  // An undeclared assignment taints the innermost enclosing scope that declares the name.
  const ownerScope = (name, index) => {
    const decls = declared.get(name);
    const keys = chain(index);
    if (decls) {
      let best = null;
      for (const key of keys) if (decls.has(key) && (best === null || key > best)) best = key;
      if (best !== null) return best;
    }
    return innermost(index); // a parameter or an undeclared name: never the whole file
  };
  const flows = [];
  ASSIGNMENT.lastIndex = 0;
  while ((match = ASSIGNMENT.exec(masked))) {
    const from = match.index + match[0].length;
    const end = expressionEnd(masked, from);
    const value = stripBraceGroups(masked.slice(from, end));
    if (buildsString(masked, source, from, end) || FUNCTION_VALUE.test(value.trim())) continue;
    const target = match[1] ? innermost(match.index) : ownerScope(match[2], match.index);
    flows.push({ name: match[2], target, at: match.index, value });
  }
  PUSH_CALL.lastIndex = 0;
  while ((match = PUSH_CALL.exec(masked))) {
    const open = match.index + match[0].length - 1;
    const close = matchingParen(masked, open);
    if (close < 0) continue;
    const value = stripBraceGroups(masked.slice(open + 1, close));
    if (buildsString(masked, source, open + 1, close)) continue;
    flows.push({ name: match[1], target: ownerScope(match[1], match.index), at: match.index, value });
  }
  const tainted = new Set();
  const isTainted = (name, index) => chain(index).some(key => tainted.has(`${key}:${name}`));
  const mentionsTaint = (text, index) => {
    IDENT.lastIndex = 0;
    let ident;
    const spread = text.replace(/\.\.\./g, '   '); // `Math.min(...runs)` reads runs
    while ((ident = IDENT.exec(spread))) {
      // `started.length`, `runs.size`: a count, not the measured value.
      if (COUNT_MEMBER.test(spread.slice(ident.index + ident[0].length))) continue;
      if (isTainted(ident[0], index)) return true;
    }
    return false;
  };
  let changed = true;
  for (let pass = 0; changed && pass < 20; pass += 1) {
    changed = false;
    for (const flow of flows) {
      const key = `${flow.target}:${flow.name}`;
      if (tainted.has(key)) continue;
      if (CLOCK_SOURCE.test(flow.value) || mentionsTaint(flow.value, flow.at)) {
        tainted.add(key);
        changed = true;
      }
    }
  }
  return { mentionsTaint, any: tainted.size > 0 };
}

function scanSource(source, { browserSpecs = false, rel = '', env = {} } = {}) {
  const masked = maskNonCode(source);
  const lines = source.split('\n');
  const starts = lineStarts(source);
  const mockTimers = MOCK_TIMERS.test(masked);
  const guard = hangGuardFor(rel, masked, { browserSpecs, env });
  const matches = { 'TM-1': [], 'TM-2': [], 'TM-3': [], 'TM-5': [], 'TM-6': [] };
  const keeps = [];
  const at = index => lineNumber(starts, index);
  let match;
  // These are exempt per site, never per file.
  const fakeClockFile = mockTimers || INJECTED_CLOCK.test(masked);
  const faked = mockTimers ? mockTimerScopes(masked) : { all: false, spans: [] };
  const fakedSite = index => faked.all
    || faked.spans.some(span => index >= span.start && index <= span.close)
    || (fakeClockFile && (FAKE_CLOCK_COMMENT.test(lines[at(index) - 1] || '')
      || FAKE_CLOCK_LINE.test(lines[at(index) - 2] || '')));
  // A `/* timing-keep: <reason> */` on the site's line or the line above moves it to KEEP.
  const keepReason = (line) => {
    const here = TIMING_KEEP_COMMENT.exec(lines[line - 1] || '');
    if (here) return here[1].trim();
    const above = TIMING_KEEP_COMMENT.exec(lines[line - 2] || '');
    return above ? above[1].trim() : null;
  };
  const site = (rule, index) => {
    const line = at(index);
    const reason = keepReason(line);
    if (reason) keeps.push({ rule, line, reason });
    else matches[rule].push(line);
  };
  const addTimed = (rule, index) => {
    if (!fakedSite(index)) site(rule, index);
  };

  // Promise.race deadlines. A setTimeout inside a race span is a deadline, never a TM-1 sleep.
  const races = callSpans(masked, PROMISE_RACE);
  const timers = callSpans(masked, SET_TIMEOUT).filter((timer) => {
    const before = masked.slice(Math.max(0, timer.start - 40), timer.start);
    return !MEMBER_CALL.test(before) || TIMER_RECEIVER.test(before);
  });
  for (const race of races) {
    const deadline = timers.some((timer) => {
      if (timer.start <= race.open || timer.close >= race.close) return false;
      const literal = literalTimer(masked, timer);
      return literal && literal.delay > 0 && literal.delay < guard;
    });
    if (deadline) site('TM-5', race.start);
  }

  SLEEP_CALL.lastIndex = 0;
  while ((match = SLEEP_CALL.exec(masked))) {
    if (num(match[1]) >= MIN_SLEEP_MS) addTimed('TM-1', match.index);
  }
  BUSY_WAIT.lastIndex = 0;
  while ((match = BUSY_WAIT.exec(masked))) addTimed('TM-1', match.index);
  if (browserSpecs) {
    WAIT_FOR_TIMEOUT.lastIndex = 0;
    while ((match = WAIT_FOR_TIMEOUT.exec(masked))) {
      if (num(match[1]) >= MIN_SLEEP_MS) addTimed('TM-1', match.index);
    }
    WAIT_FOR_TIMEOUT_EXPR.lastIndex = 0;
    while ((match = WAIT_FOR_TIMEOUT_EXPR.exec(masked))) {
      if (!/\bfunction\s*$/.test(masked.slice(Math.max(0, match.index - 16), match.index))) addTimed('TM-1', match.index);
    }
  }
  const executors = promiseExecutors(masked);
  const sleepTimers = new Set();
  for (const timer of timers) {
    if (inside(races, timer.start)) continue;
    const literal = literalTimer(masked, timer);
    if (!literal || literal.delay < MIN_SLEEP_MS) continue;
    // timers/promises form `setTimeout(N)` has no callback; callback form must resolve a promise.
    if (!literal.hasCallback || resolvesPromise(timer, literal.callback, executors)) sleepTimers.add(timer.start);
  }
  // Sleep-polls: a setTimeout awaited in the body of any for/while/do loop, whatever its condition
  // and whatever its delay (an identifier, or a literal below 20, included).
  for (const body of loopBodies(masked)) {
    for (const timer of timers) {
      if (timer.start <= body.open || timer.start >= body.close || inside(races, timer.start)) continue;
      const call = timerArgs(masked, timer);
      const awaited = AWAITED.test(masked.slice(Math.max(0, timer.start - 80), timer.start));
      if (call.hasCallback ? resolvesPromise(timer, call.callback, executors) : awaited) sleepTimers.add(timer.start);
    }
  }
  for (const index of sleepTimers) addTimed('TM-1', index);

  TEST_CALL.lastIndex = 0;
  while ((match = TEST_CALL.exec(masked))) {
    const timeout = TIMEOUT_OPT.exec(match[1]);
    if (timeout && num(timeout[1]) < (browserSpecs ? MIN_TEST_TIMEOUT_MS : Math.max(MIN_TEST_TIMEOUT_MS, guard))) addTimed('TM-3', match.index);
  }

  // Time budgets: a timing name or a clock-tainted identifier under a bound.
  const fakeClock = line => fakeClockFile
    && (FAKE_CLOCK_COMMENT.test(lines[line - 1] || '') || FAKE_CLOCK_COMMENT.test(lines[line - 2] || ''));
  const addBudget = (index) => {
    const line = at(index);
    if (!fakeClock(line)) site('TM-2', index);
  };
  const taint = CLOCK_SOURCE.test(masked) ? clockTaint(masked, source) : null;
  const timed = (text, index) => TIMING_NAME.test(text) || Boolean(taint && taint.mentionsTaint(text, index));
  const clauseStart = text => Math.max(text.lastIndexOf('&&'), text.lastIndexOf('||'), text.lastIndexOf(',')) + 1;
  const clauseEnd = (text) => {
    const ends = ['&&', '||', ','].map(token => text.indexOf(token)).filter(index => index >= 0);
    return ends.length ? Math.min(...ends) : text.length;
  };
  // Both directions count. A lower bound of 0 cannot be falsified by load, so it is not a budget.
  for (const call of callSpans(masked, ASSERT_CALL)) {
    const args = masked.slice(call.open + 1, call.close);
    BOUND.lastIndex = 0;
    while ((match = BOUND.exec(args))) {
      if (match[1] === '>' && num(match[2]) === 0) continue;
      const before = args.slice(0, match.index);
      if (timed(before.slice(clauseStart(before)), call.open + 1 + match.index)) addBudget(call.open + 1 + match.index);
    }
    REVERSED_BOUND.lastIndex = 0;
    while ((match = REVERSED_BOUND.exec(args))) {
      if (match[2] === '<' && num(match[1]) === 0) continue;
      const after = args.slice(match.index + match[0].length);
      if (timed(after.slice(0, clauseEnd(after)), call.open + 1 + match.index)) addBudget(call.open + 1 + match.index);
    }
  }
  for (const call of callSpans(masked, EXPECT_CALL)) {
    const matcher = BOUND_MATCHER.exec(masked.slice(call.close + 1, call.close + 200));
    if (!matcher || (matcher[1] === 'GreaterThan' && /^0(?:\.0*)?$/.test(matcher[2]))) continue;
    const expression = masked.slice(call.open + 1, call.close);
    // Taint counts only against a numeric bound (as BOUND does for assert): `expect(aAt).toBeLessThan(bAt)`
    // orders two events, it does not budget a duration.
    const subject = topLevelArgs(masked, call)[0]; // the measured value, not the message
    const subjectText = subject ? masked.slice(subject.open + 1, subject.close) : '';
    const numericBound = /^-?\d[\d_]*(?:\.\d+)?$/.test(matcher[2]);
    const timing = TIMING_NAME.test(expression)
      || (numericBound && Boolean(taint && taint.mentionsTaint(subjectText, call.open + 1)))
      || (browserSpecs && (BROWSER_TIMING_NAME.test(expression) || BROWSER_MS_SUFFIX.test(expression)));
    if (timing) addBudget(call.start);
  }

  // Wait deadlines and TM-6 shrunk production timeouts: one key index is one site.
  // A wait helper's options argument is its last top-level argument when that is an object literal.
  // A key there is the wait's deadline. A key inside the first (predicate) argument is a
  // per-probe deadline the poll repeats, not a verdict, so neither TM-5 nor TM-6 fires on it.
  const optionSpans = [];
  const predicateSpans = [];
  for (const wait of callSpans(masked, waitHelperRe(masked))) {
    const args = topLevelArgs(masked, wait);
    const last = args[args.length - 1];
    const hasOptions = last && masked[last.open + 1] === '{';
    if (hasOptions) optionSpans.push(last);
    if (args.length && (!hasOptions || args.length > 1)) predicateSpans.push(args[0]);
  }
  WAIT_DEADLINE.lastIndex = 0;
  while ((match = WAIT_DEADLINE.exec(masked))) {
    if (!inside(optionSpans, match.index) || inside(predicateSpans, match.index)) continue;
    const value = num(match[1]);
    if (value > 0 && value < guard) site('TM-5', match.index);
  }
  // Positional deadlines: a short literal passed at a same-file wait helper's deadline index, or
  // a short default for it (a literal, or a same-file `const X = <literal>`).
  const helpers = positionalWaitHelpers(masked, timers);
  if (helpers.length) {
    const consts = new Map();
    NUMERIC_CONST.lastIndex = 0;
    while ((match = NUMERIC_CONST.exec(masked))) if (!consts.has(match[1])) consts.set(match[1], num(match[2]));
    const short = value => value > 0 && value < guard;
    const flagged = new Set();
    for (const helper of helpers) {
      const value = helper.defaultValue === null ? null
        : NUMERIC_LITERAL.test(helper.defaultValue) ? num(helper.defaultValue) : consts.get(helper.defaultValue);
      const key = `decl:${helper.params.open}:${helper.index}`;
      if (value !== undefined && value !== null && short(value) && !flagged.has(key)) {
        flagged.add(key);
        site('TM-5', helper.declIndex);
      }
      for (const call of callSpans(masked, new RegExp(`(?<![.\\w$])${escapeRe(helper.name)}\\s*\\(`, 'g'))) {
        if (call.open === helper.params.open) continue; // the declaration itself
        const arg = topLevelArgs(masked, call, { keepEmpty: true })[helper.index];
        if (!arg || flagged.has(arg.open)) continue;
        const text = masked.slice(arg.open + 1, arg.close);
        if (NUMERIC_LITERAL.test(text) && short(num(text))) {
          flagged.add(arg.open);
          site('TM-5', arg.open + 1);
        }
      }
    }
  }
  if (!browserSpecs && TM6_TIERS.test(rel)) {
    PRODUCTION_TIMEOUT.lastIndex = 0;
    while ((match = PRODUCTION_TIMEOUT.exec(masked))) {
      if (inside(optionSpans, match.index) || inside(predicateSpans, match.index)) continue;
      const value = num(match[1]);
      if (value > 0 && value < guard) addTimed('TM-6', match.index);
    }
  }

  for (const lineList of Object.values(matches)) lineList.sort((a, b) => a - b);
  keeps.sort((a, b) => a.line - b.line);
  return { ...matches, [KEEP]: keeps };
}

function walk(dir, files = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, files);
    else if (entry.isFile() && entry.name.endsWith('.js')) files.push(full);
  }
  return files;
}

const isHelper = rel => /(?:^|\/)helpers\//.test(rel);

// Node tiers: *.test.js plus helpers/**/*.js, minus tests/rendering helpers (browser scope).
// Browser: non-soak tests/rendering/**/*.spec.js plus tests/rendering/helpers/**/*.js that are not
// Node *.test.js files. Soak specs are excluded: they are a non-gating performance lane.
function inScope(rel, browserSpecs) {
  if (browserSpecs) {
    if (rel.startsWith('tests/rendering/soak/')) return false;
    if (rel.endsWith('.spec.js')) return true;
    return rel.startsWith('tests/rendering/helpers/') && !rel.endsWith('.test.js');
  }
  if (rel.endsWith('.test.js')) return true;
  return isHelper(rel) && !rel.startsWith('tests/rendering/');
}

function scanProject(projectRoot, { browserSpecs = false, env = {} } = {}) {
  const rules = browserSpecs ? BROWSER_RULES : RULES;
  const sites = [];
  const counts = Object.fromEntries([...rules, KEEP].map(rule => [rule, 0]));
  for (const tier of browserSpecs ? ['tests/rendering'] : TIERS) {
    const dir = path.join(projectRoot, tier);
    if (!fs.existsSync(dir)) continue;
    for (const file of walk(dir, []).sort()) {
      const rel = path.relative(projectRoot, file).replace(/\\/g, '/');
      if (!inScope(rel, browserSpecs)) continue;
      const found = scanSource(fs.readFileSync(file, 'utf8'), { browserSpecs, rel, env });
      for (const rule of rules) {
        counts[rule] += found[rule].length;
        for (const line of found[rule]) sites.push({ rule, rel, line });
      }
      counts[KEEP] += found[KEEP].length;
      for (const keep of found[KEEP]) sites.push({ rule: KEEP, rel, line: keep.line, keepRule: keep.rule, reason: keep.reason });
    }
  }
  return { counts, sites };
}

// One report line per site: a KEEP site names the rule it was moved out of and its reason.
function formatSite(site, indent = '  ') {
  if (site.rule === KEEP) return `${indent}${site.rel}:${site.line} KEEP(${site.keepRule}) ${site.reason}`;
  return `${indent}${site.rel}:${site.line} ${site.rule}`;
}

// A rule missing from the baseline has ceiling 0 (a new rule starts closed). A missing file is all
// zeros, so --write-baseline can guard the first write too.
function readBaseline(file, rules = RULES) {
  const parsed = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const ceilings = {};
  for (const rule of rules) {
    const value = parsed[rule] === undefined ? 0 : parsed[rule];
    if (!Number.isInteger(value) || value < 0) throw new Error(`invalid test-timing baseline (${rule}): ${file}`);
    ceilings[rule] = value;
  }
  return ceilings;
}

function main() {
  const args = process.argv.slice(2);
  const rootArg = option(args, '--project-root');
  const baselineArg = option(args, '--baseline');
  if (!rootArg || !baselineArg) {
    throw new Error('usage: test-timing-lint.js --project-root <dir> --baseline <file> [--browser-specs] [--report] [--write-baseline]');
  }
  const projectRoot = path.resolve(rootArg);
  const baselinePath = path.resolve(baselineArg);
  const browserSpecs = args.includes('--browser-specs');
  const tmRules = browserSpecs ? BROWSER_RULES : RULES;
  const activeRules = [...tmRules, KEEP];
  const { counts, sites } = scanProject(projectRoot, { browserSpecs });
  const summary = activeRules.map(rule => `${rule}=${counts[rule]}`).join(' ');

  if (args.includes('--write-baseline')) {
    // A KEEP may only move a site out of a TM column, never add one. Refuse a write that raises
    // KEEP while the whole total (TM rules + KEEP) did not fall by at least as much.
    const baseline = readBaseline(baselinePath, activeRules);
    const sum = keys => keys.reduce((total, rule) => total + counts[rule], 0);
    const baselineSum = keys => keys.reduce((total, rule) => total + baseline[rule], 0);
    const totalNow = sum(activeRules);
    const totalBaseline = baselineSum(activeRules);
    if (counts[KEEP] > baseline[KEEP] && totalNow > totalBaseline) {
      process.stderr.write(`[test-timing-lint] refuse --write-baseline: KEEP ${counts[KEEP]} > baseline KEEP ${baseline[KEEP]}, and the whole total did not fall (now TM+KEEP ${totalNow} > baseline ${totalBaseline}); a /* timing-keep: */ tag may only move a site out of a TM column, never add one\n`);
      return 1;
    }
    fs.mkdirSync(path.dirname(baselinePath), { recursive: true });
    fs.writeFileSync(baselinePath, `${JSON.stringify(Object.fromEntries(activeRules.map(rule => [rule, counts[rule]])), null, 2)}\n`);
    process.stdout.write(`[test-timing-lint] wrote ${baselinePath}: ${summary}\n`);
    return 0;
  }
  if (args.includes('--report')) {
    process.stdout.write(`[test-timing-lint] ${summary}\n`);
    for (const site of sites) process.stdout.write(`${formatSite(site)}\n`);
    return 0;
  }

  const baseline = readBaseline(baselinePath, activeRules);
  const over = activeRules.filter(rule => counts[rule] > baseline[rule]);
  if (over.length) {
    process.stderr.write(`[test-timing-lint] FAIL ${summary} (ceiling ${activeRules.map(rule => `${rule}=${baseline[rule]}`).join(' ')})\n`);
    for (const rule of over) {
      process.stderr.write(`  ${rule}: ${counts[rule]} exceeds ceiling ${baseline[rule]} (+${counts[rule] - baseline[rule]}); every site:\n`);
      for (const site of sites.filter(item => item.rule === rule)) process.stderr.write(`${formatSite(site, '    ')}\n`);
    }
    process.stderr.write('  fix: wait on a condition (tools/wait-for.js waitFor, default hang guard, no shorter deadline); fake or inject the clock (mock.timers, now/clock option) and tick; assert absence after a causal barrier, never after a delay; replace a time budget with a work counter or move it to tests-slow/ as a bench; never shrink a production timeout (pass its disabling value or race a peer that never answers); per-test timeouts >= 10000 ms; a KEEP tag is only for a one-sided race and needs a reason >= 10 chars\n');
    return 1;
  }
  process.stdout.write(`[test-timing-lint] OK ${summary}\n`);
  if (activeRules.some(rule => counts[rule] < baseline[rule])) {
    const command = `node ${path.relative(process.cwd(), __filename) || __filename} --project-root ${rootArg} --baseline ${baselineArg}${browserSpecs ? ' --browser-specs' : ''} --write-baseline`;
    process.stdout.write(`  below ceiling (${activeRules.map(rule => `${rule}=${baseline[rule]}`).join(' ')}); lower it in an isolated commit: ${command}\n`);
  }
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (error) {
    process.stderr.write(`[test-timing-lint] ${error.message}\n`);
    process.exitCode = 2;
  }
}

module.exports = { scanSource, scanProject, readBaseline, RULES, BROWSER_RULES, KEEP };
