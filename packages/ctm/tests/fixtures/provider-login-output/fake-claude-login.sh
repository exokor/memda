#!/bin/sh
# Test double for the `claude` CLI's sign-in surface.
#
# THE REAL CLI IS NEVER RUN BY TESTS: this script is
# pinned as the login tab's CLI through CTM_PROVIDER_LOGIN_CLAUDE_CLI, and it never touches
# the network. It reproduces exactly the surface the code-return route depends on:
#   * `auth status`  -> the probe's JSON answer (lib/coding-agent-auth shape).
#   * `auth login`   -> the three lines the real CLI prints, then ONE line read from the tab's
#                       stdin; `$CODE#$STATE` is the only accepted line.
# Any other argv exits 2, so a wrong invocation can never be mistaken for a login.
#
# The hosts are example.test on purpose: lib/login-tripwire.js matches
# `claude.(com/cai|ai)/oauth` and would (correctly) kill a PTY that printed a real vendor URL.
#
# Env:
#   FAKE_CLAUDE_STATE_DIR  state dir: `logged-in` marker + `lines.log` (every line read)
#   FAKE_CLAUDE_STATE      the flow's OAuth state (43 chars of [A-Za-z0-9._~-])
#   FAKE_CLAUDE_CODE       the code the CLI accepts
#   FAKE_CLAUDE_EXIT_DELAY_S  seconds to stay alive after a successful login (default 0).
#                          The abuse test fires 200 concurrent code submissions; holding the
#                          tab open across the burst keeps every refusal classified by its
#                          own payload instead of racing the tab's exit.

state_dir="${FAKE_CLAUDE_STATE_DIR:-}"
state="${FAKE_CLAUDE_STATE:-Ab1-_Ab1-_Ab1-_Ab1-_Ab1-_Ab1-_Ab1-_Ab1-_Ab2}"
code="${FAKE_CLAUDE_CODE:-fakecode-0123456789}"
exit_delay="${FAKE_CLAUDE_EXIT_DELAY_S:-0}"
# A 43-char PKCE challenge: never validated, present so the printed URL has the vendor's shape.
challenge='Ab1-_Ab1-_Ab1-_Ab1-_Ab1-_Ab1-_Ab1-_Ab1-_Ab2'

case "$*" in
  'auth status')
    if [ -n "$state_dir" ] && [ -f "$state_dir/logged-in" ]; then
      echo '{"loggedIn":true}'
    else
      echo '{"loggedIn":false}'
    fi
    exit 0
    ;;
  'auth login')
    ;;
  *)
    exit 2
    ;;
esac

echo 'Opening browser to sign in…'
echo "If the browser didn't open, visit: https://claude.example.test/oauth/authorize?code=true&client_id=00000000-0000-4000-8000-000000000000&response_type=code&redirect_uri=https%3A%2F%2Fplatform.example.test%2Foauth%2Fcode%2Fcallback&scope=user%3Aprofile&code_challenge=${challenge}&code_challenge_method=S256&state=${state}"
printf 'Paste code here if prompted > '

tries=0
while [ "$tries" -lt 3 ]; do
  tries=$((tries + 1))
  if ! IFS= read -r line; then
    # EOF (the tab was closed under us): not a login.
    exit 1
  fi
  if [ -n "$state_dir" ]; then
    printf '%s\n' "$line" >> "$state_dir/lines.log"
  fi
  if [ "$line" = "${code}#${state}" ]; then
    echo 'Login successful.'
    if [ -n "$state_dir" ]; then
      : > "$state_dir/logged-in"
    fi
    # Optional hold: bound (never unbounded), and only ever reached after a real login.
    case "$exit_delay" in
      0|'') ;;
      *[!0-9.]*) ;;
      *) sleep "$exit_delay" ;;
    esac
    exit 0
  fi
  echo 'Invalid code.'
done
exit 1
