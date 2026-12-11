# BOOT.md — Startup checklist

_Memda reads this file ONCE at daemon startup. Use it for "session-start
automation" — things you want done the moment Memda wakes up._

## When to leave this empty

If you don't need a startup turn, leave the section below empty. Memda
will skip the boot LLM call entirely (saves $$ + latency).

## Examples (uncomment to use)

<!--
- Read the last 24h of memories from think-domain="work" and send me a
  Slack DM summarizing any open loops.
- Check ~/.memda/scratchpad.md for notes I left overnight; if any need
  follow-up, queue a task.
- If today is Monday morning (in my timezone), send me last week's
  knowledge-graph delta.
-->

## Reply protocol

When you finish, reply with ONLY the silent token `NO_REPLY`. Do not
acknowledge or summarize — your work is logged separately.

If BOOT.md asks you to send a message, use the `message` tool (action=send
with channel + target), then reply `NO_REPLY`.

## Notes

- Save at `~/.memda/BOOT.md`.
- Memda re-reads on each daemon restart, not on file edit. Restart
  Memda (or call `/api/memda/boot/run`) to test changes.
