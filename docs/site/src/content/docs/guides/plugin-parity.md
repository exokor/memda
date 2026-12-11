---
sidebar:
  order: 4
title: Plugin parity
---

Every box in the pool is expected to run the same set of plugins. When a box runs a different set
— a plugin is missing, an extra one is loaded, or a checkout has moved to a different commit — the
dashboard shows a dismissable warning on that box, and this page is the one fix path.

The warning never blocks anything. A drifted box keeps serving sessions and routing work; the
warning only tells you which box differs, and how.

## The expected set

The expected set is the pool's single register `pool.plugins.expected`. It holds one entry per
plugin — `{ id, version?, commit?, spec? }` — and every box compares its own loaded plugins against
it on boot and whenever the register changes.

**Only the owner can set it.** The register is written through the owner's dashboard session; an
agent or a peer cannot originate a change.

| Action | Route | Notes |
|---|---|---|
| Set the expected set | `PUT /api/pool/plugins/expected` | The body names the plugins (and optional `strictExtras`). Refused with `owner_required` for a non-owner caller. |
| Adopt from a box | `POST /api/pool/plugins/expected/adopt` | Body `{ machineId }`. Builds the set from that box's active plugins — "same as the box that works". |

The easiest way to seed the register is to adopt from a box you know is correct; a `spec` is copied
from that box's engine pin only where one exists.

## The one fix path

1. **Open the warning.** The banner names each drifted box and what differs — for example
   `box-a: missing example-alpha; different version example-beta (expected 1111111, has 2222222)`.
2. **Click Fix on the drifted box.** Fix asks that box to reconcile itself against the expected set.
   It installs or updates every missing or mismatched entry that carries a `spec`, using the box's
   own git credentials.
3. **The box restarts when idle.** A reconcile that installs something marks the box
   `restart pending` in the banner and restarts it only once it is idle, so an in-flight session is
   never cut off. A boot reconcile needs no restart at all.

Fix never runs a command on another machine: it asks the drifted box to fix itself.

## The two owner-only cases

Some rows cannot be fixed by a click alone.

| What the banner says | Why | What to do |
|---|---|---|
| `no install source in the expected set` (`needs_source`) | The expected entry has no `spec`, so no box can install it automatically. | Adopt again from a box that has the plugin engine-installed (its pin becomes the `spec`), or add the `spec` to the entry. |
| The box reports `source_unreachable` | The box cannot reach the plugin's git source with its own credentials, so the install fails. | Give that box read access to the plugin source, then click **Fix** again. |

## The CLI equivalent

From the box you want to fix, the same reconcile is one request:

```bash
curl -X POST http://127.0.0.1:<port>/api/pool/plugins/fix \
  -H 'Content-Type: application/json' \
  -d '{"machineId":"<box>"}'
```

To check a box's loaded plugins against an expected list — and to see the same missing/mismatch
detail the banner shows — run the plugin-host CLI from the repository root:

```bash
node packages/shared/plugin-host/cli.js status --expect example-alpha,example-beta --json
```

It prints the loader's JSON and exits `3` when any named plugin is not active (listing the missing
ids on stderr), so it works as a wait loop after a restart.
