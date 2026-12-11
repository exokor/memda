#!/usr/bin/env node
// Read-only report of what the CTM hook installer and the boot prune WOULD change.
//
//   node bin/agent-hooks-dry-run.js [--home <dir>] [--port <n>]
//
// --home redirects ~/.claude and ~/.codex to <dir>/.claude and <dir>/.codex (point it at a scratch
// copy); without it the real home is READ. Nothing is ever written — this file has no write path.
// Applying the migration to the live files is a user decision.

const fs = require('fs');
const os = require('os');
const path = require('path');

const argv = process.argv.slice(2);
const opt = (name, dflt) => { const i = argv.indexOf(name); return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt; };
if (opt('--home')) process.env.HOME = path.resolve(opt('--home'));
const port = Number(opt('--port', 3456));

const installer = require('../lib/agent-hooks-installer');
const { planPruneClaudeHooks } = require('../lib/agent-hooks-prune');
const { migrateCodexNotify } = require('../lib/agent-hooks-codex-toml');

// In-process line diff (LCS): only changed lines, `-` before / `+` after, each run headed by `@ <line>`.
function unifiedDiff(label, before, after) {
  if (before === after) return `  (no change: ${label})\n`;
  const a = before.split('\n');
  const b = after.split('\n');
  const lcs = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  const lines = [`--- ${label} (current)`, `+++ ${label} (after)`];
  let i = 0;
  let j = 0;
  let inRun = false;
  const mark = () => { if (!inRun) { lines.push(`@ current line ${i + 1}`); inRun = true; } };
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { i++; j++; inRun = false; }
    else if (j >= b.length || (i < a.length && lcs[i + 1][j] >= lcs[i][j + 1])) { mark(); lines.push(`-${a[i++]}`); }
    else { mark(); lines.push(`+${b[j++]}`); }
  }
  return lines.join('\n') + '\n';
}

const out = [];
out.push(`# agent-hooks dry run (port ${port}, HOME=${os.homedir()}) — read-only`);

out.push('\n## 1. boot prune — Claude settings.json');
const claude = installer.readClaudeSettings();
const prune = planPruneClaudeHooks(claude.data, { scriptExists: () => true, portListening: () => true, ownPort: port });
out.push(`  removed ${prune.removedDuplicates} duplicate, ${prune.removedStale} stale; kept ${prune.kept}`);
for (const r of prune.removed) out.push(`    - ${r.reason} ${r.event}: ${r.command}`);
out.push(unifiedDiff(claude.__path, claude.rawText, prune.changed ? JSON.stringify(prune.data, null, 2) + '\n' : claude.rawText));

out.push('## 2. boot prune — Codex config.toml');
const codex = installer.planInstall('codex', port);
const mig = migrateCodexNotify(codex.currentText);
out.push(`  stranded notify keys migrated: ${mig.removed.length}${mig.removed.map((r) => `\n    - [${r.table}] ${r.line}`).join('')}`);
out.push(unifiedDiff(codex.filePath, codex.currentText, mig.text));

out.push('## 3. installer — claude-code (install from this checkout)');
const ic = installer.planInstall('claude-code', port);
out.push(unifiedDiff(ic.filePath, ic.currentText, ic.nextText));
out.push('## 4. installer — codex');
out.push(unifiedDiff(codex.filePath, codex.currentText, codex.nextText));
process.stdout.write(out.join('\n') + '\n');
