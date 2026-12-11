#!/bin/sh
# landing-ref-guard (managed)
#
# Fence the landing target branch. Installed as the repository's `reference-transaction` hook (git >= 2.28)
# by `land init --guard` / `land guard install`, and by tools/install-hooks.sh in the repository that
# opts in with `.ctm.json` `landing.guard: true`. Do not edit the installed copy: the installer
# rewrites the LANDING_TARGET_REF= line below and a hand edit makes it non-identical (and therefore
# no longer recognisably ours).
#
# Contract, exactly:
#   $1                the transaction phase; only `prepared` can abort, and it is the only phase we act on
#   stdin             one `<old-oid> <new-oid> <refname>` line per ref in the transaction
#   exit 0            allowed (the update proceeds)
#   exit 1            refused: the message on stderr aborts the WHOLE transaction
#
# A line naming the target ref is allowed iff ONE of:
#   (a) LAND_TOKEN is exported and equals the `token` field of the live runner lease record at
#       `<git-common-dir>/landing/runner/lease/owner.json` (written by lib/landing/lease.js), or
#   (a') LAND_TOKEN equals the `token` field of the live TRAIN's cross-process claim at
#       `<git-common-dir>/landing/train-claim.json` (written by lib/landing/train-claim.js) and that
#       claim's `pid` is still alive (`kill -0`). At a runner handoff the old runner has already
#       released the lease to its successor, so (a) no longer vouches for the train it is still
#       gating; the claim does, and only while the gating process is alive. A stale claim (dead pid)
#       grants nothing, exactly like a stale lease.
#   (b) LAND_ALLOW_MANUAL=1 and the update is a creation (old oid all zeros) or a pure fast-forward
#       (`git merge-base --is-ancestor <old> <new>`). A delete or a rewind is refused even then.
#       git hands the hook an all-zero old oid for a bare `git update-ref <ref> <new>` as well, so
#       "all zeros" is resolved against the ref's real current value before it counts as a creation.
#   (c) the proposed new oid equals the nonempty actual current value of the target ref.
#       This is identity, not movement (for example pack-refs --no-prune); old == new alone is not proof.
#       Git's prepared phase holds the ref locks before any queued ref update is committed.
#       Identity rows still reach the chained hook with their original input unchanged.
#   (c') PACK-REFS PRUNE identity. `git pack-refs --all --prune` (what git's auto gc runs) moves the
#       loose target ref into packed-refs and then prunes the loose file in a SECOND transaction whose
#       row is `<nonzero old> <all-zero new> <target>`. That row is identity, never a deletion, and is
#       allowed when: old equals the ref's real current value (`git rev-parse --verify --quiet`), and
#       `<common-dir>/packed-refs.lock` does NOT exist, and `<common-dir>/packed-refs` already carries
#       the exact line `<old> <target>`. A real delete can never match: a packed (or packed+loose)
#       delete has git holding `packed-refs.lock` at prepared (it rewrites packed-refs in the SAME
#       transaction), and a loose-only delete leaves packed-refs with no line for the ref at all. So
#       packing with prune no longer needs write authorization; a genuine delete of the target is
#       still refused.
#   (c) the PULL rule (checked LAST, after (a) and (b); it keeps the letter (c) too — this
#       file's own identity rule above keeps its own letter). LAND_PULL_FF=1 and the
#       move is a fast-forward to a commit `refs/remotes/<publish remote>/<target>` already holds.
#       A `land sync` pull claims no runner lease, so (a) cannot vouch for it, and (b) is not the
#       answer either: the manual rule permits a fast-forward to ANY commit, while this one is
#       additionally pinned to what origin holds. It grants nothing to any other move — with
#       LAND_PULL_FF=1 and an unreachable or rewinding new oid, the transaction is refused as usual.
#
# MIRROR rule (the landing-speed and single-integrator design), checked
# between (c) and (a): on a box whose local git config `landing.boxId` differs from the
# `landing.integrator` the target branch's `.ctm.json` names, the ONLY allowed move of the target ref
# is a fast-forward to a commit reachable from `refs/remotes/<publish remote>/<target>`. (a) the
# runner lease and (b) LAND_ALLOW_MANUAL are inert there — a mirror's `main` has exactly one writer,
# the pull-only origin follower — and a refused move names `not_integrator`. No integrator
# configured (or an unreadable id) => not a mirror, i.e. exactly today's behaviour.
#
# The MANUAL-MOVE rule,
# inside (b) and only there:
#   A (b) move needs a REASON: LAND_OM_RECEIPT=<om-id> (set by a manual merge) or a non-empty
#        LAND_MANUAL_REASON ("<why>"). Without either, `prepared` refuses with
#        `refused: manual_unrecorded`, so the refusal happens BEFORE the move (nothing to undo).
#        The reason is demanded only of a move (b) would otherwise allow — a rewind or a delete is
#        still refused for being a rewind or a delete — and only while the record is ON: with
#        LAND_MANUAL_RECORD=0 the decision is byte-for-byte today's (allowed, unrecorded),
#        because demanding a reason for a record nobody will write is not "today's behaviour".
#   In `committed` — the phase that cannot abort, i.e. the ref really moved — the guard launches
#        `node packages/ctm/lib/landing/manual-move.js record --from <old> --to <new>
#        --target <ref>` DETACHED, which writes the same `om-` receipt a manual merge writes
#        (kind `manual`), its metrics row, the containment settle and the deferred post-merge check.
#   A record failure never undoes the move: it is REPORTED (the module's stderr line plus one
#        `<common>/landing/manual-moves.failed.jsonl` row `land status` prints).
#   Runner moves (a) and mirror moves are NOT manual and are unchanged: a mirror never reaches
#        this rule, a runner move is recognized by its own lease token in `committed` too, and
#        a manual merge passes LAND_OM_RECEIPT so its move is recorded exactly once.
# `LAND_MANUAL_RECORD=0` restores the earlier behaviour exactly.
#
# Cost: the fast path — every transaction that does not touch the target ref — reads stdin with the
# shell's builtin `read` and stats at most one path (the chained hook); it spawns no process and
# opens no file. Only a transaction that DOES name the target ref runs `git`/`sed`.
#
# Chaining: a foreign `reference-transaction` hook found at install time is moved aside once to
# `reference-transaction.chained` next to this file. After its own decision ALLOWS, this guard
# re-feeds the buffered stdin to that hook with the same `$1` and exits with its status. We buffer
# the whole transaction (builtin `read` only) instead of `exec`-ing the chained hook with the
# remaining stdin, because a POSIX shell cannot both inspect an stdin line and hand that same line
# on: buffering is what makes the chained hook see the identical stream. Re-feeding is a `printf`
# (a builtin) piped into the hook, so nothing extra is spawned when there is no chained hook.

# The installer rewrites the next line to the repository's configured landing target.
LANDING_TARGET_REF=refs/heads/main

# Two knobs, both seams with production spellings: the interpreter the `land` CLI itself runs
# under, and the module path relative to the worktree root (exactly like the `mirror-sync:` hint
# below). A fixture repository that does not carry the module points the path at its own copy.
land_manual_node=${LAND_MANUAL_NODE:-node}
land_manual_record_module=${LAND_MANUAL_RECORD_MODULE:-packages/ctm/lib/landing/manual-move.js}

# `prepared` decides (it can abort), `committed` records, `aborted` is informational.
case "$1" in
  prepared) land_phase=prepared ;;
  committed) land_phase=committed ;;
  *) exit 0 ;;
esac

# Our own directory, taken from $0 (git invokes a hook by absolute path) with parameter expansion
# only — `dirname` would be a process, and this runs on the fast path.
case "$0" in
  */*) hook_dir=${0%/*} ;;
  *) hook_dir=. ;;
esac
chained="$hook_dir/reference-transaction.chained"

# Buffer the transaction and look for the target ref. Builtin `read` only: no process, no file.
buf=''
matched=0
allowed=1
lease_checked=0
lease_token=
# The train-claim rule's own lazily-read state (the `git-common-dir` the lease rule above
# already resolved, plus the claim's own token/pid).
common_dir=
claim_token=
claim_pid=
# Set when (b) would have allowed the move but no reason was given.
manual_unrecorded=0
# Rule (a)'s answer for this line, and the committed phase's own record — the target ref, the
# transaction's own old/new oids, and whether this line was a manual move at all.
runner=0
manual=0
manual_from=
manual_to=
# The mirror rule's own lazy state — resolved once, and only because a line named the
# target ref (see the mirror block below).
role_checked=0
mirror=0
mirror_refused=0
mirror_ref=

while read -r old_oid new_oid ref_name; do
  [ -n "$ref_name" ] || continue
  buf="$buf$old_oid $new_oid $ref_name
"
  [ "$ref_name" = "$LANDING_TARGET_REF" ] || continue
  matched=1
  runner=0

  # (a) the runner's lease token. Read once, and only because a line named the target ref — in BOTH
  # phases: `prepared` allows a move with it, and `committed` uses it to tell a runner move (which
  # the queue already recorded) from a manual one.
  if [ -n "${LAND_TOKEN:-}" ] && [ "$lease_checked" = 0 ]; then
    lease_checked=1
    common_dir=$(git rev-parse --git-common-dir 2>/dev/null)
    case "$common_dir" in
      '') : ;;
      /*) : ;;
      *) common_dir="$PWD/$common_dir" ;;
    esac
    if [ -n "$common_dir" ] && [ -f "$common_dir/landing/runner/lease/owner.json" ]; then
      lease_token=$(sed -n 's/.*"token"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' \
        "$common_dir/landing/runner/lease/owner.json" | head -n 1)
    fi
  fi
  if [ -n "${LAND_TOKEN:-}" ] && [ -n "$lease_token" ] && [ "$lease_token" = "$LAND_TOKEN" ]; then
    runner=1
  fi

  # --- committed: record, never decide -------------------------------------------------
  # The move HAS happened. The only question here is whether it was MANUAL: not a runner move
  # (`runner` above), not an identity write, not a deletion, and with (b) opted in but no owner-merge
  # receipt. The record is launched once, after the whole transaction is read, DETACHED.
  # The mirror half needs no separate test HERE: the flag this test requires is (b)'s opt-in, and
  # the one writer a mirror has (`land sync --pull-only`) exports no LAND_ALLOW_MANUAL, so a mirror
  # move cannot reach this branch at all.
  if [ "$land_phase" = committed ]; then
    if [ "$runner" = 0 ] && [ "$old_oid" != "$new_oid" ]; then
      case "$new_oid" in
        *[!0]*) : ;;
        *) continue ;;
      esac
      case "${LAND_ALLOW_MANUAL:-}" in
        1) : ;;
        *) continue ;;
      esac
      if [ -z "${LAND_OM_RECEIPT:-}" ]; then
        case "${LAND_MANUAL_RECORD:-}" in
          # With the feature off this phase is exactly as inert as it was before.
          0) : ;;
          *) manual=1; manual_from=$old_oid; manual_to=$new_oid ;;
        esac
      fi
    fi
    continue
  fi

  # --- prepared: the decision ------------------------------------------------------------------
  # Git has locked these refs at prepared; their queued values are not committed yet.
  # A failed lookup gains no identity exemption and falls through to movement checks.
  # The buffer already holds this row, so continue preserves foreign-hook chaining.
  actual_oid=$(git rev-parse --verify --quiet "$LANDING_TARGET_REF" 2>/dev/null || true)
  if [ -n "$actual_oid" ] && [ "$actual_oid" = "$new_oid" ]; then
    continue
  fi

  # (c') PACK-REFS PRUNE identity (git's auto gc). `git pack-refs --all --prune` moves the loose
  # target ref into packed-refs and then prunes the loose file in a SECOND transaction whose row is
  # `<old> <zeros> <target>`. That row is identity, not a deletion: the ref still resolves to <old>,
  # git has already committed the `<old> <target>` line into packed-refs, and — unlike any real
  # delete — it does NOT hold `packed-refs.lock` for this row (a deletion rewrites packed-refs in the
  # same transaction, so its lock is held at prepared). A loose-only ref's delete leaves packed-refs
  # with no line for the ref at all. So the exemption needs ALL of: a nonzero old oid that equals the
  # ref's real current value, an all-zero new oid, no `packed-refs.lock`, and an exact
  # `<old> <target>` line already in the committed `<common-dir>/packed-refs`. The buffer already
  # holds this row, so `continue` preserves foreign-hook chaining, exactly like the identity rule.
  # Note the hook runs with cwd = the worktree; `--git-common-dir` can be relative, so prefix $PWD.
  prune_identity=0
  if [ -n "$actual_oid" ] && [ "$old_oid" = "$actual_oid" ]; then
    case "$old_oid" in
      *[!0]*)
        case "$new_oid" in
          *[!0]*) : ;;
          *) prune_identity=1 ;;
        esac
        ;;
    esac
  fi
  if [ "$prune_identity" = 1 ]; then
    if [ -z "$common_dir" ]; then
      common_dir=$(git rev-parse --git-common-dir 2>/dev/null)
      case "$common_dir" in
        '') : ;;
        /*) : ;;
        *) common_dir="$PWD/$common_dir" ;;
      esac
    fi
    if [ -n "$common_dir" ] && [ ! -e "$common_dir/packed-refs.lock" ] \
      && grep -qxF "$old_oid $LANDING_TARGET_REF" "$common_dir/packed-refs" 2>/dev/null; then
      continue
    fi
  fi

  ok=0

  # Are we a mirror? Resolved once, lazily, from two reads — this clone's own id (local
  # config `landing.boxId`) and the integrator the TARGET BRANCH's `.ctm.json` names (the committed
  # policy, `git show <target>:.ctm.json`). `.ctm.json` is flattened first so the extraction works for
  # pretty-printed JSON too; `[^"]*` cannot cross a quote, so a nested key cannot bleed into the value.
  if [ "$role_checked" = 0 ]; then
    role_checked=1
    box_id=$(git config --get landing.boxId 2>/dev/null || true)
    integrator_id=$(git show "$LANDING_TARGET_REF:.ctm.json" 2>/dev/null \
      | tr -d '\n' \
      | sed -n 's/.*"integrator"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)
    if [ -n "$integrator_id" ] && [ "$box_id" != "$integrator_id" ]; then
      mirror=1
      # The publish remote is config-derived, not baked into this file: the installer rewrites only
      # LANDING_TARGET_REF, and a repository may publish to another remote.
      publish_remote=${LANDING_PUBLISH_REMOTE:-origin}
      mirror_ref="refs/remotes/$publish_remote/${LANDING_TARGET_REF#refs/heads/}"
    fi
  fi
  if [ "$mirror" = 1 ]; then
    # The only permitted move: a fast-forward (an all-zero old oid resolved against the ref's real
    # value, exactly like (b) below) to a commit origin already holds. The lease (a) is deliberately
    # NOT consulted here — a mirror's every other writer would be a split brain.
    m_old=$old_oid
    case "$m_old" in
      *[!0]*) : ;;
      *) [ -n "$actual_oid" ] && m_old=$actual_oid ;;
    esac
    case "$m_old" in
      *[!0]*) git merge-base --is-ancestor "$m_old" "$new_oid" >/dev/null 2>&1 && ok=1 ;;
      *) ok=1 ;;
    esac
    if [ "$ok" = 1 ]; then
      mirror_tip=$(git rev-parse --verify --quiet "$mirror_ref" 2>/dev/null || true)
      if [ -z "$mirror_tip" ] || ! git merge-base --is-ancestor "$new_oid" "$mirror_tip" >/dev/null 2>&1; then
        ok=0
      fi
    fi
    [ "$ok" = 1 ] || { allowed=0; mirror_refused=1; }
    continue
  fi

  # (a) a runner move is allowed. (`runner` above; nothing left to read here.)
  if [ "$runner" = 1 ]; then
    ok=1
  fi

  # (a') a TRAIN's own token, from its cross-process claim. At a handoff the old runner
  # releases the lease and its successor takes it, so the old train's CAS carries a token the
  # lease above no longer matches — while the train itself is still gating, which is exactly what
  # `landing/train-claim.json` (written by train-async.start, removed when the train settles) says. The
  # claim is accepted only while its pid is ALIVE: a runner killed mid-gate leaves a stale claim, and a
  # stale claim grants nothing (the same rule (a) applies to the lease itself).
  if [ "$ok" = 0 ] && [ -n "${LAND_TOKEN:-}" ] && [ -n "$common_dir" ] && [ -f "$common_dir/landing/train-claim.json" ]; then
    claim_token=$(sed -n 's/.*"token"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' \
      "$common_dir/landing/train-claim.json" | head -n 1)
    claim_pid=$(sed -n 's/.*"pid"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' \
      "$common_dir/landing/train-claim.json" | head -n 1)
    if [ -n "$claim_token" ] && [ "$claim_token" = "$LAND_TOKEN" ] && [ -n "$claim_pid" ] \
      && kill -0 "$claim_pid" 2>/dev/null; then
      ok=1
    fi
  fi

  # (b) a human who opted in, for a creation or a pure fast-forward only — and with a reason.
  if [ "$ok" = 0 ] && [ "${LAND_ALLOW_MANUAL:-}" = 1 ]; then
    case "$old_oid" in
      *[!0]*) : ;;
      *)
        # git reports an all-zero old oid BOTH for a genuine creation and for a bare
        # `git update-ref <ref> <new>` on an existing ref (observed: the transaction is created
        # without an old value and the hook is handed the null oid). An all-zero old oid is
        # therefore only a creation when the ref really does not exist yet; resolving the current
        # value here is what keeps a bare REWIND refused on the manual path too.
        resolved=$(git rev-parse --verify --quiet "$ref_name" 2>/dev/null)
        [ -n "$resolved" ] && old_oid="$resolved"
        ;;
    esac
    case "$old_oid" in
      *[!0]*) git merge-base --is-ancestor "$old_oid" "$new_oid" >/dev/null 2>&1 && ok=1 ;;
      *) ok=1 ;;
    esac
    # A move this option would allow still needs a REASON — a free-text reason, or the receipt
    # a manual merge already wrote. A move (b) refuses on
    # its own terms (a rewind, a delete) keeps ITS message: the reason is demanded of a move that
    # would otherwise happen.
    if [ "$ok" = 1 ] && [ -z "${LAND_OM_RECEIPT:-}" ] && [ -z "${LAND_MANUAL_REASON:-}" ]; then
      case "${LAND_MANUAL_RECORD:-}" in
        # The feature is off, so nothing will be written — today's decision stands, unconditionally.
        0) : ;;
        *) ok=0; manual_unrecorded=1 ;;
      esac
    fi
  fi

  # (c) the PULL rule: LAND_PULL_FF=1 and the move
  # is a fast-forward (an all-zero old oid resolved against the ref's real value, exactly like the
  # mirror block above) to a commit `refs/remotes/<publish remote>/<target>` already holds. This is
  # the one move a runner-less pull may make while a verifier gates in another worktree: the pull
  # claims no lease, so (a) cannot vouch for it. It grants nothing beyond that — every other move
  # falls through to (a)/(b) and is refused exactly as before.
  if [ "$ok" = 0 ] && [ "${LAND_PULL_FF:-}" = 1 ]; then
    pull_ok=0
    p_old=$old_oid
    case "$p_old" in
      *[!0]*) : ;;
      *) [ -n "$actual_oid" ] && p_old=$actual_oid ;;
    esac
    case "$p_old" in
      *[!0]*) git merge-base --is-ancestor "$p_old" "$new_oid" >/dev/null 2>&1 && pull_ok=1 ;;
      *) pull_ok=1 ;;
    esac
    if [ "$pull_ok" = 1 ]; then
      # Config-derived, like the mirror block: the installer rewrites only LANDING_TARGET_REF.
      publish_remote=${LANDING_PUBLISH_REMOTE:-origin}
      pull_ref="refs/remotes/$publish_remote/${LANDING_TARGET_REF#refs/heads/}"
      pull_tip=$(git rev-parse --verify --quiet "$pull_ref" 2>/dev/null || true)
      if [ -z "$pull_tip" ] || ! git merge-base --is-ancestor "$new_oid" "$pull_tip" >/dev/null 2>&1; then
        pull_ok=0
      fi
    fi
    if [ "$pull_ok" = 1 ]; then
      ok=1
    fi
  fi

  [ "$ok" = 1 ] || allowed=0
done

if [ "$matched" = 1 ] && [ "$allowed" = 0 ]; then
  if [ "$mirror_refused" = 1 ]; then
    printf 'refused: not_integrator — this box is a mirror; %s may only fast-forward to %s\n' \
      "${LANDING_TARGET_REF#refs/heads/}" "${mirror_ref:-origin}" >&2
    printf 'mirror-sync: node packages/ctm/bin/land.js sync --pull-only --json\n' >&2
    printf 'the integrator is the only writer of %s; see land integrator status (cut-over runbook)\n' \
      "${LANDING_TARGET_REF#refs/heads/}" >&2
    exit 1
  fi
  if [ "$manual_unrecorded" = 1 ]; then
    target_name=${LANDING_TARGET_REF#refs/heads/}
    printf "%s\n" "refused: manual_unrecorded — set LAND_MANUAL_REASON=\"<why>\"" >&2
    printf 'a manual merge sets LAND_OM_RECEIPT=<om-id> instead; both record the move and start its check\n' >&2
    printf 'the move of %s did NOT happen; nothing was recorded and nothing moved\n' "$target_name" >&2
    exit 1
  fi
  printf 'refused: %s is queue-owned; run land submit\n' "${LANDING_TARGET_REF#refs/heads/}" >&2
  printf 'origin-sync: node packages/ctm/bin/land.js sync --wait --json\n' >&2
  printf 'a refused fast-forward may stage incoming changes: preserve and inspect your local work, retry land sync; inspect any overlap it names, and never reset or stash\n' >&2
  exit 1
fi

# The transaction COMMITTED — the target really moved, and this phase cannot take it back. A
# manual move is recorded by the module below, DETACHED (`</dev/null >/dev/null 2>&1 &`): git must
# never wait on a receipt, and the record is a report about a move that already happened (its failure
# stays visible through the failed-moves row the module writes). Only a target-ref line reaches
# here with `manual=1`, so the fast path stays exactly as cheap as it was.
if [ "$land_phase" = committed ] && [ "$manual" = 1 ]; then
  "$land_manual_node" "$land_manual_record_module" record \
    --from "$manual_from" --to "$manual_to" --target "$LANDING_TARGET_REF" \
    </dev/null >/dev/null 2>&1 &
fi

if [ -f "$chained" ]; then
  printf '%s' "$buf" | "$chained" "$1"
  exit $?
fi

exit 0
