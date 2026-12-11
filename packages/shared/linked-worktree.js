'use strict';

// Is this code running from a LINKED git worktree (`git worktree add`, e.g. .claude/worktrees/<name>)?
//
// Why it exists: a process in a feature-branch worktree can run `node -e "require('./server.js')"`
// with no CTM_DATA_DIR override. server.js would boot against the default data dir (the user's
// PRIMARY) and the branch's unmerged schema migration could run on the live DB, so a later primary
// respawn would die with SchemaAheadError.
//
// A primary install never runs from a linked worktree: the primary checkout is a plain clone (`.git` is
// a directory) and an npm install has no `.git` at all. So "linked worktree" is a precise marker for
// "unmerged branch code". The DB guards in packages/ctm/db.js and packages/agent/brain.js refuse the
// primary data dir in that case, so a branch's migrations can only reach a live DB after they land on
// main and ship, where every install applies them automatically at boot.
//
// Detection: walk up from `startDir` to the first `.git`. A linked worktree's `.git` is a FILE whose
// `gitdir:` line points into `<repo>/.git/worktrees/<name>`. Memoized per start dir; sync fs, called
// only on the (already sync) DB-open path.

const fs = require('fs');
const path = require('path');

const _memo = new Map();

function isLinkedWorktreeCheckout(startDir = __dirname) {
  const key = path.resolve(startDir);
  if (_memo.has(key)) return _memo.get(key);
  let answer = false;
  let dir = key;
  for (;;) {
    const gitPath = path.join(dir, '.git');
    let stat = null;
    try { stat = fs.statSync(gitPath); } catch { /* expected: no .git at this level -- keep walking up */ }
    if (stat) {
      if (stat.isFile()) {
        let text = '';
        try { text = fs.readFileSync(gitPath, 'utf8'); } catch { /* expected: unreadable .git file -- treat as not linked */ }
        const match = /^gitdir:\s*(.+)$/m.exec(text);
        answer = !!(match && /[\\/]worktrees[\\/][^\\/]+[\\/]?$/.test(match[1].trim()));
      }
      break;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  _memo.set(key, answer);
  return answer;
}

module.exports = { isLinkedWorktreeCheckout };
