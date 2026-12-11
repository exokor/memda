#!/usr/bin/env node
'use strict';

/**
 * session-prefix-lint — a session id's brand prefix is decided in ONE place.
 *
 * A coding session's id is `<brand prefix><bare id>` (`memda-<uuid>`, plus one
 * `memda-claude-<…>` form). The oss export renames every `memda-` literal it finds in code
 * (`the export's transform 01-escape-reg.js:84-94`), so a site that NEVER rewrote a
 * carried id would, in the export, mint/look up `memda-<id>` and silently miss the `memda-<id>`
 * value a data move carried over. The fix is one shared helper (packages/shared/session-id.js) that reads
 * BOTH prefixes; this lint keeps every NEW site from spelling the prefix itself.
 *
 * Failing: a session-id-prefix CONSTRUCTION or TEST on a line matching
 *   `` `memda-${ ``  |  `'memda-' +`  |  `startsWith('memda-')`  |  `slice('memda-'`
 *   |  `LIKE 'memda-%'`  |  `(?:memda-)`
 * in the non-test code of `packages/ctm/`, `packages/agent/` and `packages/shared/`, outside
 * `packages/shared/session-id.js` (the one file whose job is to name it) — with a REASONED allow-list for
 * the hits that are NOT session ids (WS channels, event types, job kinds, dev dir names, model
 * names, instance ids) and for the one client site that cannot load the helper.
 *
 * Scanned: `git ls-files --cached --others --exclude-standard` under `--root` (tracked AND new,
 * untracked, non-ignored files), so a run before `git add` sees the file the hook will stage.
 *
 * `PENDING_ALLOW` is the stepped ratchet (empty once every site is switched).
 *
 * Exit 0 on a clean tree, 1 with one `path:line` row per hit, 2 when the scan itself fails.
 */

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

/** A session-id-prefix construction or test. (`memda-` is not a session id shape.) */
const PREFIX_SITE_RE = /`memda-\$\{|'memda-'\s*\+|"memda-"\s*\+|startsWith\('memda-'\)|startsWith\("memda-"\)|slice\('memda-'|slice\("memda-"\)|LIKE\s+'memda-%'|\(\?:memda-\)/;

/**
 * The scanned roots: the three trees whose code decides a session id (the brief's scope). Every
 * other path (plugins/, tools/, docs, …) is out of scope — a brand-shaped id there is another
 * value class with its own owner.
 */
const SCAN_ROOTS = [
  /^packages\/ctm\//,
  /^packages\/agent\//,
  /^packages\/shared\//,
];

/**
 * Paths the scan does not cover: the scan roots' tests (a fixture may replay the prefix on purpose),
 * docs (they describe it), and this lint itself (its job is to name the pattern).
 */
const SKIP = [
  /(^|\/)(tests|tests-integration|tests-e2e|tests-slow|__tests__|__snapshots__)\//,
  /\.(?:test|spec)\.[cm]?[jt]sx?$/,
  /(^|\/)fixtures?\//,
  /\.(?:md|html|txt|json)$/,
  /(^|\/)\.deflake\//,
  /^tools\/session-prefix-lint\.js$/,
];

/**
 * Hits that are NOT session ids, or the one site that cannot use the helper. `file` and `text`
 * must BOTH match; the reason says why the site is not a session-id prefix site.
 */
const ALLOW = [
  {
    file: /^packages\/ctm\/lib\/ws-send-admission\.js$/,
    text: /channel\.startsWith\('memda-'\)/,
    reason: 'WS CHANNEL class, not a session id (bulk vs visible delivery) — lib/ws-send-admission.js:118',
  },
  {
    file: /^packages\/ctm\/server\/parts\/01-ws-outbound\.js$/,
    text: /startsWith\('memda-'\)/,
    reason: 'WS EVENT TYPE test on decoded.type/opts.channel, not a session id — server/parts/01-ws-outbound.js:448',
  },
  {
    file: /^packages\/ctm\/public\/m\/app\.js$/,
    text: /\^memda-/,
    reason: 'mobile WS msg.type test (event type), not a session id — public/m/app.js:5862',
  },
  {
    file: /^packages\/ctm\/public\/m\/app\.js$/,
    text: /startsWith\('memda-'\)/,
    reason: 'status REASON token test, not a session id — public/m/app.js:8258',
  },
  {
    file: /^packages\/ctm\/lib\/conversation-import-priority\.js$/,
    text: /\^memda-/,
    reason: 'import JOB KIND names (memda-session-rows-, memda-file-…), not session ids — lib/conversation-import-priority.js:7,17',
  },
  {
    file: /^packages\/ctm\/server\/parts\/15-runtime-dev\.js$/,
    text: /\^memda-dev-/,
    reason: 'dev-instance DATA DIR name, not a session id — server/parts/15-runtime-dev.js:166',
  },
  {
    file: /^packages\/agent\/lib\/brain-host-identity\.js$/,
    text: /`memda-\$\{host\}/,
    reason: 'brain INSTANCE id (host + path hash), not a session id — lib/brain-host-identity.js:39',
  },
  {
    file: /^packages\/agent\/runtime\/evaluation\/trainer\.js$/,
    text: /`memda-\$\{opts\.baseModel\}/,
    reason: 'MODEL NAME (memda-<base>-v<n>), not a session id — runtime/evaluation/trainer.js:40',
  },
  {
    file: /^packages\/agent\/workers\/brain-owner-worker\.js$/,
    text: /`memda-\$\{baseModel\}/,
    reason: 'MODEL NAME (memda-<base>-v<n>), not a session id — workers/brain-owner-worker.js:451',
  },
  {
    file: /^packages\/ctm\/public\/js\/memda-session\.js$/,
    text: /'memda-'\s*\+/,
    reason: 'browser boot script (no module loader, cannot require packages/shared/session-id.js); LAST-resort mint only — every server-provided chatSessionId/agentSessionId wins (server/parts/44-session-payload.js) — public/js/memda-session.js:702',
  },
];

/**
 * RATCHET (EM condition, three-step ordering): rows for sites NOT YET switched, each naming the step
 * that removes it. EMPTY in the finished change — every site is switched by step 2/3. It exists so
 * each intermediate step's export tree passes this lint on its own.
 */
const PENDING_ALLOW = [];

/** packages/shared/session-id.js is the one file whose job is to spell the prefix. */
const PREFIX_OWNER = /^packages\/shared\/session-id\.js$/;

function parseArgs(argv) {
  let root = process.cwd();
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--root') {
      root = argv[i + 1];
      i += 1;
    } else if (argv[i].startsWith('--root=')) {
      root = argv[i].slice('--root='.length);
    }
  }
  return { root: path.resolve(root) };
}

function listFiles(root) {
  const out = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return [...new Set(out.split('\0').filter(Boolean))];
}

function isSkipped(rel) {
  if (!SCAN_ROOTS.some((re) => re.test(rel))) return true;
  return SKIP.some((re) => re.test(rel));
}

function isAllowed(rel, line) {
  return ALLOW.some((entry) => entry.file.test(rel) && entry.text.test(line))
    || PENDING_ALLOW.some((entry) => entry.file.test(rel) && entry.text.test(line));
}

function scan({ root }) {
  const files = listFiles(root);
  const hits = [];
  let scanned = 0;
  for (const rel of files) {
    if (isSkipped(rel) || PREFIX_OWNER.test(rel)) continue;
    let text;
    try {
      text = fs.readFileSync(path.join(root, rel), 'utf8');
    } catch {
      continue; // HANDLE: a tracked path that is unreadable here (broken symlink) has no text to scan
    }
    if (text.includes('\0')) continue; // binary
    scanned += 1;
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      if (!PREFIX_SITE_RE.test(lines[i])) continue;
      if (isAllowed(rel, lines[i])) continue;
      hits.push(`${rel}:${i + 1}`);
    }
  }
  return { hits, scanned };
}

function main() {
  const { root } = parseArgs(process.argv.slice(2));
  let result;
  try {
    result = scan({ root });
  } catch (err) {
    process.stderr.write(`[session-prefix-lint] ${err.message}\n`);
    process.exit(2);
  }
  if (result.hits.length) {
    process.stderr.write(
      `[session-prefix-lint] ${result.hits.length} hard-coded session-id prefix site(s); ` +
      'route them through packages/shared/session-id.js (mint the current prefix, read both — see tools/session-prefix-lint.js for the allow-list):\n',
    );
    for (const hit of result.hits) process.stderr.write(`  ${hit}\n`);
    process.exit(1);
  }
  process.stdout.write(`[session-prefix-lint] ok (${result.scanned} files)\n`);
}

main();
