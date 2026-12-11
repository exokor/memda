#!/usr/bin/env node
'use strict';

// The admission bound a file-size freeze ledger check applies to a MERGE.
//
// The freeze ledgers (root `lint/file-size-freeze.json`, `packages/ctm/lint/…`, `packages/agent/lint/…`)
// may only move DOWN. Two checks enforce that — (tools/check-isolated-commit.js) at commit time and
// tools/file-size-lint.js on a mid-merge tree. In a branch-first merge (`git merge main` on a branch:
// HEAD = branch, MERGE_HEAD = main) a value MAIN raised in its own admitted commit looks like a new
// raise to both of them: compared the composed ledger against the SMALLEST value either parent
// carried, and the lint compared it against `HEAD:` alone (tools/file-size-lint.js readCommittedFreeze).
// Neither can tell "one side raised the value" from "one side lowered it and the other did not",
// because that distinction lives in the MERGE BASE, not in the two parents.
//
// The bound is therefore the ledger merge driver's own ceiling rule applied to the same three inputs
// git hands it — (merge base, HEAD, MERGE_HEAD) — via tools/ledger-merge.js `mergeDocuments('ceiling',
// …)` (one copy of the rule, so a check can never drift from what the driver writes). A staged
// ledger is admitted iff every key is <= the value the driver computes for it; the driver's
// `o + t - b` composition of two concurrent raises is admitted by construction.
//
// This is NOT "max over parents": the base read keeps the un-lowering refusal — a value one side
// lowered stays lowered even when the other side carries the pre-lowering value
// (tests/check-isolated-commit.test.js, "taking the other parent verbatim un-lowers a.js").
//
//   freezeMergeBound({ cwd, spec, git }) -> { files: Record<string, number> } | null
//
//   cwd   directory git runs in (the repository root for the project root for file-size-lint)
//   spec  the `<path>` half of `<ref>:<path>` exactly as the caller already spells it
//         (passes a repo-relative path; file-size-lint passes `./<rel>` from the project root —
//         the `./` is required, see the comment on readCommittedFreeze in tools/file-size-lint.js)
//   git   optional (args: string[]) => string | null test seam; the default runs git in `cwd`
//
// Returns null — "no bound; the caller keeps its own stricter rule" — when the merge state or
// the ledgers cannot be read: MERGE_HEAD does not resolve, HEAD or MERGE_HEAD lacks the ledger, the
// blob is not JSON with a plain-object `files`, `merge-base --all HEAD MERGE_HEAD` does not yield
// exactly one base (an octopus or criss-cross merge), or the ceiling rule itself refuses the
// composition (a delete-vs-edit disagreement returns `{ conflict }`). A merge base that predates the
// ledger is not evidence of anything and reads as `{ version: 1, files: {} }`, which is the same
// bootstrap rule readCommittedFreeze's caller already applies to a missing other parent.

const { execFileSync } = require('node:child_process');

const { mergeDocuments } = require('./ledger-merge.js');

const MAX_BUFFER = 64 * 1024 * 1024;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

// The default seam: git in `cwd`, stdout as utf8, null on a non-zero exit (a ref or path git does
// not hold is an answer, not an error).
function gitIn(cwd) {
  return (args) => {
    try {
      return execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        maxBuffer: MAX_BUFFER,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      return null; /* expected: git exits non-zero for a missing MERGE_HEAD, ref or path */
    }
  };
}

// A ledger blob: JSON parsing to an object whose `files` is a plain object. Anything else is not
// evidence of a merged ceiling.
function parseLedger(text) {
  if (typeof text !== 'string') return null;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null; /* expected: a blob that is not JSON at all is not a ledger */
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.files)) return null;
  return parsed;
}

function freezeMergeBound({ cwd, spec, git } = {}) {
  if (typeof spec !== 'string' || !spec) return null;
  const run = typeof git === 'function' ? git : gitIn(cwd);
  const read = (args) => {
    const out = run(args);
    return typeof out === 'string' ? out : null;
  };
  if (read(['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']) === null) return null;
  const head = parseLedger(read(['show', `HEAD:${spec}`]));
  const mergeHead = parseLedger(read(['show', `MERGE_HEAD:${spec}`]));
  if (!head || !mergeHead) return null;
  const bases = (read(['merge-base', '--all', 'HEAD', 'MERGE_HEAD']) || '')
    .split('\n')
    .filter((line) => line.trim() !== '');
  if (bases.length !== 1) return null;
  const baseText = read(['show', `${bases[0]}:${spec}`]);
  const base = baseText === null ? { version: 1, files: {} } : parseLedger(baseText);
  if (!base) return null;
  const merged = mergeDocuments('ceiling', base, head, mergeHead);
  if (!merged || merged.conflict || !isPlainObject(merged.value) || !isPlainObject(merged.value.files)) return null;
  return { files: merged.value.files };
}

module.exports = { freezeMergeBound };
