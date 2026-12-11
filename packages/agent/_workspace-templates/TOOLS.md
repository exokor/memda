# TOOLS.md — Tool usage guidance

_How Memda should use its tools. Override defaults here without touching
code. Each section is optional — leave blank for default behavior._

## Slack

- Default channel for proactive messages: _(channel ID, e.g. C0123ABCDE — your DM)_
- Mention etiquette: _e.g. "never @here, use DMs unless explicitly asked"_
- Thread vs new message: _e.g. "always reply in thread when on a thread"_

## iMessage

- Outbound rate limit: _e.g. "max 1 per hour unless I explicitly ask"_
- Style: _e.g. "lowercase, no emoji, like texting a friend"_

## Telegram

- Allowed chat IDs: _list the chats Memda may write to_

## Calendar

- Show full event titles? _yes/no — sensitive event names_
- Default lookahead window: _e.g. "next 7 days"_

## Memory write

- Auto-promote signals to knowledge: _yes/no_
- Topics to never auto-extract: _e.g. "personal therapy notes"_

---

_Save at `~/.memda/TOOLS.md`. Memda reads this on each chat tick + each
loop tick where the relevant tools are in scope._
