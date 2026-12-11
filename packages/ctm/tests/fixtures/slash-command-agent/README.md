# `slash-command-agent/claude` — fake Claude-Code-shaped TUI for the phone slash-command census

A single self-contained, dependency-free Node script that emulates a Claude-Code-2.x TUI closely
enough that CTM classifies it as provider **`claude`** and renders it as a live idle composer on its
headless mirror — then lets a driver walk the in-session slash commands (`/status`, `/login`,
`/model`) the owner can actually type into an existing session's composer.

It exists to answer one question: **what does the CTM
phone UI do TODAY when the owner types a slash command into an existing session?** That cannot be
answered against a real `claude` — it would need a real login and would run real work — so this
fixture stands in for the provider.

## Why CTM treats it as `claude`

CTM classifies a session's provider from the **command word** of the spawn command, not from
anything in this file:

- `packages/ctm/public/js/agent-command.js` → `detectAgentType` → `commandWord` takes the
  basename of the first non-wrapper token and matches the alias list; `claude` ⇒ `'claude'`.
- `packages/ctm/lib/agent-capabilities.js:308` re-exports the same detector.

So publishing this file under the name **`claude`** on the launch `PATH` is what makes CTM route it
as provider `claude`. `lib/hermetic-agent-launch-guard.js:317` only refuses a *live* agent when
`CTM_TEST_AGENT_LAUNCH_DISABLED=1`; a dev instance does not set that, so the PATH wins.

## The composer shape CTM recognises (quoted)

The phone shows the "Current terminal input" card only for a non-empty composer, and the server
refuses to press Enter on an empty one. The detector is
`packages/ctm/lib/terminal-composer.js`:

```js
const PROMPT_GLYPH_RE = /^\s*(?:›|❯|➜|▶|▸|>)(?:\s|$)/;   // terminal-composer.js:11
```

and the provider-side detector is
`packages/ctm/workers/state-detectors/claude-code.js`:

```js
const CLAUDE_PROMPT_LINE_RE = /^(?:›|❯|>)\s*(?:\S.*)?$/;                       // :14
const CLAUDE_IDLE_FOOTER_LINE_RE = /(?:accept edits|auto mode)\s+on\s+\(shift\+tab\s+to\s+cycle\)|\besc\s+to\s+interrupt\b|\bctrl\+t\s+to\s+(?:show|hide)\s+tasks?\b|\bctrl\+o\s+to\s+expand\b|\?\s+for\s+shortcuts/i; // :15
```

This fixture therefore paints a **bare prompt row at column 0** (`❯ …`, no leading box border — a
leading `│` would defeat both `PROMPT_GLYPH_RE`'s `^\s*` anchor and `CLAUDE_PROMPT_LINE_RE`) plus a
`? for shortcuts` footer. Between them sit the horizontal rules a real Claude Code paints around the
composer. Every frame is wrapped in synchronized-output markers (`ESC[?2026h … ESC[?2026l`) and is
repainted by cursor address (`ESC[<row>;1H ESC[0m ESC[K`), the shape CTM's rendered-frame probe and
headless mirror expect.

## Screen grammar (one state = one live widget)

Fixed fake identity: `Version 2.1.999 (fake)`, `Model claude-fake-4-20260101`,
`Account fake@example.invalid`. Rows are bottom-anchored; row 1 is the title.

| state | entry | screen | exit |
| --- | --- | --- | --- |
| **ready** | boot / cancel | `❯ <typed>` between two `─` rules, then `? for shortcuts` | non-slash `Enter` ⇒ appends `● echo: <text>`; `/<known>` ⇒ that widget; `/<unknown>` ⇒ appends `Unknown slash command: /x` |
| **status** | `/status` + Enter | boxed panel laid out to the PTY's **current** columns (the box is exactly `cols` wide, and it redraws on `resize`, so a phone that borrows the geometry sees it re-lay-out instead of scrolling a desktop-width box): `Status`, blank, `Version:`, `Model:`, `Account:`, blank, one row deliberately longer than 48 columns (`Session:  4 workers · well past forty-eight columns on a phone`), blank, `Esc to close` | `Esc` ⇒ appends `⎿ Status dialog dismissed`, back to ready |
| **login-menu** | `/login` + Enter | `Select login method:` then three **numbered** rows, the highlighted one prefixed with `❯` (`❯ 1. Claude account with subscription` / `  2. Anthropic Console account` / `  3. 3rd-party platform`). Enables bracketed paste (`ESC[?2004h`) | `↑`/`↓` move the highlight; digits `1`–`3` select directly; `Enter` confirms; `Esc` cancels → ready |
| **login-url** | a `login-menu` confirmation | `Browser didn't open? Use the url below to sign in:`, blank, a **~200-char URL wrapped in OSC 8** (`ESC]8;;<url>ESC\ <url> ESC]8;;ESC\`, longer than any phone width so it wraps), blank, `Paste code here if prompted > <typed code>` | `Enter` on `FAKE-CODE-1234` ⇒ `Login successful` → ready; anything else ⇒ `Invalid code` and re-prompt; `Esc` cancels → ready |
| **model** | `/model` + Enter | `Select model:` then four rows with **no digits, no cursor glyph**; the selected row is shown **only** by inverse video (`ESC[7m…ESC[27m`); footer `Enter to confirm · Esc to exit` | `↑`/`↓` move the selection; `Enter` ⇒ appends `Set model to <name>` and returns to ready; `Esc` exits |
| **config** | `/config` + Enter | a **layered** full-screen panel, drawn to the PTY's current columns: `Settings`, a search row (`⌕ Search settings…`, or `⌕ <text>` once something lands in the box), toggle rows (`Show tips  on`, `Auto-compact  on`, `Theme  dark`), and a **focus-dependent** footer — `↓ to navigate · ↑ to switch tabs · Esc to go back` while the search field has focus, `↑/↓ to navigate · Space to toggle · / to search · Esc to close` on the panel body | `Esc` is consumed **one layer per key**: with text in the search box it clears the text (still in the field), then it leaves the field for the panel body, then it closes the panel and appends `⎿ Config dialog dismissed` → ready. A clean `/config` therefore costs **two** Esc; a send that reached the panel with text seeded into its search box costs three — the 2-vs-3 layering the real v2.1.332 `/config` showed, and exactly what the phone's bounded Close escalation is built for |
| **working** | the fixture-only input `work <seconds>` + Enter at the ready composer (no real CLI has this verb; it exists to hold an in-flight screen still) | an in-flight line `· Sock-hopping… (<elapsed>s · ↓ <tokens>k tokens)`, then the composer `❯` between two `─` rules, then a footer containing `esc to interrupt`. The elapsed seconds and token counter repaint every 250 ms | `Esc` ⇒ appends `⎿ Interrupted` and returns to ready; when `<seconds>` elapse it returns to ready on its own with `✻ Worked for <n>s`; typed text is ignored while in flight |

The `working` state was added so the
server's classification can be measured against a genuine in-flight screen. Verified:
`workers/state-detectors/claude-code.js` `detectActivelyGenerating` is `true` and `detectReadyComposer`
is `false` on the captured `working` viewport, so `lib/terminal-screen-wire.js` `buildInteractive`
returns `{active:false, reason:'working', screenClass:'working'}` for it (the same screen, replayed
from its own row text, classifies the same way).

### Captured screens (`screens.json`)

`screens.json` holds the raw stdout bytes of each state above (base64, cumulative) so
`tests/screen-wire-generic.test.js` can replay them into a headless mirror instead of spawning this
file. Its own `_regenerate` value records the exact keystroke order and frame counts. The update added the
layered panel: the sequence is now `/status`, `Esc`, `/login`, `Enter`, `Esc`, `/model`, `Esc`,
`/config`, `Esc` (search level), `Esc` (panel body), then `work 30` — and the file carries
`config-search`, `config-body` and `ready-after-config` beside the older states, i.e. the two Esc
layers one Close tap has to walk.

Regenerate ONLY through that recipe (copy the `_regenerate` snippet out of the file and run it): the
fixture mints a fresh random `state=` token per run, so a regenerated file legitimately differs in
that token — assert the URL's **shape**, never the token.

CLI flags: every argument CTM passes (`--resume`, `--session-id`, `--settings`, `--model`,
`--add-dir`, …) is ignored. `--version` / `-v` prints `2.1.999 (Claude Code)` and exits 0, and the
one-shot `plugin` subcommand family answers and exits too (see "One-shot CLI probes" below), so no
capability probe ever waits on a TUI that only renders on input.

Optional traces (both off by default; neither changes the screen):

- `CTM_FAKE_SLASH_TRACE=<file>` appends every raw stdin chunk as one JSON line.
- `CTM_FAKE_SLASH_TRACE_FILE=<file>` is the death-forensics trace: one `start` line with the full
  argv/pid/ppid + tty geometry, one `stdin` line per chunk (hex), one `transcript-skip` line if the
  resume evidence could not be written, a 1 s `beat` heartbeat, and a terminal `exit` / `signal` /
  `stdin-end` / `stdout-error` line. A process killed from outside stops beating and writes no exit
  line — that distinction is what named the cause below.

## One-shot CLI probes — `claude plugin …` must answer and exit (second fixture defect, fixed)

`lib/ctm-plugin.js:1052-1115` runs six one-shot CLI calls per boot through `execFile` **with no
timeout** — `plugin marketplace list --json`, `plugin marketplace add <dir>`,
`plugin marketplace remove <name>`, `plugin list --json`, `plugin enable <id>`, `plugin <verb> <id>`.
The first version of this fixture ignored every non-`--version` argv, so each of those calls became a
second live TUI: it read a stdin that `execFile` had already ended (the fixture tolerates `end`) and
never exited.

That is a fixture bug, and it broke the render lane's teardown even when the spec passed: those
children are in the CTM server's process group, so `tests/rendering/helpers/dev-server.js`
`globalTeardown` → `_cleanupRecordedProcess` → `_signalRecordedProcess` refused to signal a group
whose recorded leader was already gone (`leader_identity_unverified ... leader_identity_changed_before_kill`)
and the runner exited 1 on `Unable to verify render-harness process-group cleanup` after
`1 passed`, leaving orphaned children behind.

The fix (in this file, top of the script): `argv[0] === 'plugin'` ⇒ the two `--json` list commands
print `[]` on stdout (what `parseJsonArray` expects when nothing is registered/installed) and the
rest print nothing; all exit 0 immediately. A bare `claude` and one carrying session flags are still
the TUI. `--version`/`-v` stays as-is. Both probes exit before the trace block, so they never appear
in `CTM_FAKE_SLASH_TRACE_FILE`.

## Root cause — CTM's sandbox login tripwire kills a session that prints a login picker

The census symptom is a session that logs `crashed (exit 0) — auto-restarting (attempt 1/3)…`, then
`[resume-preflight] … code=missing_claude_transcript` and a `restoreDeferred` session. **The fixture
is not at fault, and it is not a stdin EOF either: CTM deliberately SIGKILLs the process.** The
chain, with `file:line`:

1. `packages/ctm/workers/session-host-pool-process.js:298` (and
   `workers/session-host-process.js:282`) arm
   `armSessionLoginTripwire({ proc, env: childEnv, onBlocked })` on the real session PTY.
2. It arms because the child env carries `CTM_SANDBOX_TRIPWIRE_LOG` (`packages/shared/sandbox-cli-env.js:124`,
   set by `buildSandboxCliEnv`), the guard is ON in source (`sandboxGuardEnabled` —
   `CTM_SANDBOX_CLI_GUARD !== '0'`, `packages/shared/sandbox-cli-env.js:49`), and `lib/instance-role.js:85`
   `shouldSandboxCli()` is true for `dev`/`unknown` (fail closed; `bash tools/dev.sh` logs
   `[instance-role] role=unknown reason=non-canonical`).
3. `lib/login-tripwire.js:43` matches this fixture's own faithful picker:
   `{ id: 'claude-login-picker', re: /Select login method/ }`.
4. `lib/login-tripwire.js:119` then runs `killTree(pid, { signal: 'SIGKILL' })` and neuters later
   writes (`proc.write = () => {}`); the pool answers later input with code `login_blocked`
   (`workers/session-host-pool-process.js:574`). SIGKILL runs no JS handler, so node-pty reports
   `exitCode: 0, signal: 9` — the unexplained "exit 0".

So the walk is clean *only* with the tripwire disarmed: the fixture is not the cause, and on a
guarded instance the `/login` leg is unreachable by design (a real unauthenticated `claude`
dies the same way).

What this means for callers:

- `/status`, `/model` and plain sends match no `LOGIN_PATTERNS` entry, so they survive on a guarded
  instance — that is exactly what `tests/rendering/scenarios/mobile-screen-sheet.spec.js` (the
  phone-width spec) drives.
- **`/login` cannot survive on a sandbox-guarded instance by design**: a real, unauthenticated
  `claude` printing the same picker is killed identically (hence "do not add a CTM special case").
  The `/login` walk therefore runs with the documented negative
  control `CTM_SANDBOX_CLI_GUARD=0`,
  which disarms the tripwire only — no product code is changed.

## Faked provider transcript (resume evidence)

When CTM passes `--session-id <id>` **and** `CLAUDE_CONFIG_DIR` is set, the fixture appends a minimal
Claude-shaped JSONL to `$CLAUDE_CONFIG_DIR/projects/<project>/<id>.jsonl`: one identity record at
boot, then one record per submitted prompt. The project directory is computed by CTM's own encoder
(`lib/resume-cwd.js` `claudeProjectDirForCwd`) — the same rule
`tests/fixtures/resume-agents/claude` follows — so a resume preflight
(`lib/resume-cwd.js` `deriveClaudeTranscriptPath`) finds the file instead of refusing
`missing_claude_transcript`.

Two deliberate limits: nothing is written when `CLAUDE_CONFIG_DIR` is absent (a dev instance does not
set it), and nothing is written when it resolves to the **invoking user's real `~/.claude`** (per
`os.userInfo().homedir`, which ignores `$HOME`) — a fixture must not append fake threads to real
Claude Code history. `CTM_FAKE_SLASH_TRACE_FILE` records `{"event":"transcript-skip","reason":…}` when
either limit fires.

## Launching it on a dev instance

```bash
# from the repo root; the fake must precede any real `claude` on PATH
export PATH="$PWD/packages/ctm/tests/fixtures/slash-command-agent:$PATH"
which claude          # must print the fixture path
bash tools/dev.sh --fresh
```

CTM resolves the session binary through
`packages/shared/platform/shell.js:144` `resolveCommand` → `where(name, {env})` (a PATH lookup honouring the
spawn env), and the launch plan's CLI discovery (`lib/agent-cli-cache.js:374` `discoverAgent` →
`_findOnPath(agent, envPath, …)`) scans the same `PATH`, so the fixture dir being first is what makes
the session exec the fake. Verify the live process with `ps` (its argv[1] is the fixture path) before
touching the composer.

## Self-test

The render lane drives it through `tests/rendering/helpers/slash-agent-phone.js` +
`tests/rendering/scenarios/mobile-screen-sheet.spec.js` (the pair's PATH `claude` is this file, and
the spec types `/status` from the phone composer):

```bash
cd packages/ctm
npx playwright test --project=full --config tests/rendering/playwright.config.js \
  scenarios/mobile-screen-sheet.spec.js --retries=0
```

For a plain-PTY walk (no CTM), the fixture is also directly spawnable — it reads line-ish input,
never needs a TTY, and exits only on Ctrl-D at an empty ready composer or SIGTERM/SIGHUP:

```bash
node -e "require('node-pty')"   # from a tree with node-pty installed
# a 100x30 PTY, write '/status\r', ESC, '/login\r', '\r', 'FAKE-CODE-1234\r', '/model\r', '\r'
```

The captured screens for every state are recorded in `screens.json` beside this file.
