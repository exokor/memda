#!/bin/bash
# Scripted busy agent TUI: 40 lines of text, a spinner status line redrawn every 100 ms, a new tool line every 2 s.
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
sed -n 1,40p "$SCRIPT_DIR/../../lib/tunnel-egress-ledger.js"
i=0; sp='⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'
while true; do
  i=$((i+1)); c=${sp:$((i%10)):1}
  printf '\r\033[2K%s Thinking… (%ds · ↓ %d tokens · esc to interrupt)' "$c" $((i/10)) $((i*37))
  if [ $((i%20)) -eq 0 ]; then printf '\n  ⎿  Read lib/file-%d.js (%d lines)\n' $((i/20)) $((i*3)); fi
  sleep 0.1
done
