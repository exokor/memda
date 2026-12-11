#!/usr/bin/env node
'use strict';

// exemption-expiry-lint.js — every DATED exemption in this repo is checked
// 72 h before it lapses and once it has lapsed.
//
// Why this exists next to the machinery that already fails on expiry. The nightly backstop
// (tools/flaky-report.js --nightly-check) already turns red on a lapsed quarantine row, and the
// main-loop contract (packages/agent/scripts/check-main-loop-contract.js) already fails on a lapsed
// telemetry exemption — but BOTH fail only once the date has passed, and neither is in either
// project's lint chain. A telemetry exemption that lapsed once let every batch built on that main
// inherit a red gate, which is what this earlier check prevents.
// So this lint reuses tools/quarantine-lib.js for the quarantine ledgers (its exact schema, split and
// expiry rule — it does not re-implement them) and adds the same verdict, 72 h earlier, for the two
// other dated-exemption ledgers in the tree.
//
// Verdicts (one line per finding, always naming the exemption, its file and its owner):
//   EXPIRY WARN  the exemption lapses within --warn-h hours (default 72) — exit 0.
//   EXPIRY FAIL  the exemption has lapsed — exit 1, and expiry is never allowed to be a surprise
//                failure on main again.
// An entry that expires at this exact millisecond stays a WARN: tools/quarantine-lib.js decides
// "expired" with `expiresAt < now`, and this lint must not disagree with the runner that decides
// whether the entry still quarantines.
//
// `--warn-only` (both lint chains pass it): the SAME scan and the SAME lines, but exit 0 for the
// ledgers it was written for, plus `[exemption-expiry] N expired, M expiring within <warn-h>h
// (warn-only: the nightly fails on expiry)`. A chain runs in every commit gate and every landing
// train, so an unrelated expired row must not turn every batch on main red — that base-red storm is
// the thing this guard exists to stop, and the row
// already stops quarantining, so its test runs live while tools/flaky-report.js --nightly-check fails
// on the expiry. Without the flag, expiry fails — which is the manual and nightly verdict.
//
// A gitleaks VALUE WAIVER is the exception, and it FAILS CLOSED: a required date that is missing, is
// malformed, or has lapsed exits 1 even under `--warn-only` (`mustFail` below). The quarantines and
// telemetry exemptions above warn only because they are self-correcting — the row stops filtering the
// moment it lapses, so main stays honest while the nightly nags. A value waiver does the opposite:
// lapsed, it keeps letting a real credential-shaped string past the scanner, and nothing else in the
// round would ever notice the date. So the destination's normal verification path (the ctm/agent
// `npm run lint` step, which carries this lint with `--warn-only`) is where a lapsed waiver must
// block, and it does.
//
// ONE EXCEPTION PATH. The OSS destination's live exception for a reviewed value is now its own
// `.gitleaks-waivers.json` (a value-free `{ path, rule, valueSha256, owner, expires }` projection of
// `privacy.allow`), and the exported scan entry tools/gitleaks-waiver-scan.js reads it — FAILING
// CLOSED on any expired, malformed or missing-field row, so the scan (not this lint) is what enforces
// that file's dates. This `.gitleaks.toml` provider is therefore kept ONLY as a guard, not as a live
// exception: if a future round or candidate re-adds a dated value waiver to a destination's own
// `.gitleaks.toml`, an undated or lapsed one still blocks a `--warn-only` chain run here. Pointing
// this provider at the waiver file instead would add a second enforcement of a file the scan already
// fails closed on, so it is deliberately left as-is.
//
// Providers (all resolved from the repository root, never from cwd, and every path DERIVED from the
// layout — packages/ctm/ and packages/agent/ here, packages/ctm/ and packages/agent/ in the OSS
// export, tools/ here and tools/ there — so the same ledgers are read in both layouts):
//   <ctm project>/tests/quarantine.json       the CTM ledger of quarantined flaky tests
//   <agent project>/tests/quarantine.json      the agent project's ledger of the same
//   tests/quarantine.json                      the repository ROOT's own ledger (the queue writes
//                                              a root-owned test file's auto entry here, and
//                                              the root is not a workspace package, so its ledger is the
//                                              repo root's own, named `root` below)
//   <agent project>/config/main-loop-exemptions.json   shared main-loop / telemetry exemptions
//   the export routing registry                shared OSS value waivers (per-value, expiring)
//   the export quarantine store                the per-destination quarantine ledgers of the OSS
//                                              sync — a destination's own reds live
//                                              here (`file` is a DESTINATION repo-relative path), so
//                                              they are scanned by the same rule and warned 72 h early;
//                                              the directory is discovered, so a tree that
//                                              ships no export tooling scans nothing new.
//   <root>/.gitleaks.toml                     the OSS destination's own gitleaks policy: its
//                                              `[[allowlists]]` blocks that suppress on the matched
//                                              SECRET VALUE are value waivers, and this lint REQUIRES
//                                              each to carry `expires=YYYY-MM-DD` in its `description`
//                                              (gitleaks 8.30.1 has no date field of its own). The
//                                              file is discovered — tools itself ships none, and a
//                                              missing one is "no entries", never an error.
// A missing provider file is "no entries", never a failure — tools/quarantine-lib.js's rule for a
// project that never quarantined anything, and the only rule that lets the export (which ships no
// export tooling) be linted at all. A malformed one is reported and fails.
//
// CLI: node tools/exemption-expiry-lint.js [--project <name>|all] [--root <dir>] [--now <ISO>]
//                                         [--warn-h <n>] [--report] [--warn-only]
//   --project    which ledgers to check: `all` (default, and the root ledger is one of them) or ONE
//                project, named by whatever spelling this tree's layout table knows it under — its
//                project id (`ctm`, `memda`), its workspace
//                directory (`packages/ctm`, `packages/agent`), or a
//                package name from the same table. The repository ROOT is the extra id `root`, and it
//                is the one project no workspace directory names (the tree root itself). Both chains
//                name their own workspace project; the export rewrites that literal to the DIRECTORY it
//                belongs to (path map), so a directory spelling has to be legal here — `--project ctm`
//                therefore does NOT scan the root ledger, and `--project all` does.
//   --root       repository root; defaults to this script's own repo, so cwd never matters.
//   --now        the clock (tests pin it); defaults to the wall clock.
//   --warn-h     warning horizon in hours; defaults to 72.
//   --report     inventory mode: same scan, always exit 0 (mirrors tools/landing-rule-lint.js).
//   --warn-only  chain mode: same scan and lines, always exit 0, plus the one [exemption-expiry]
//                summary line. Both lint chains pass it; a manual/nightly run does not.

const fs = require('node:fs');
const path = require('node:path');

const { projectDirs, NAME_TO_PROJECT } = require('./lib-repo-layout');
const { binDirName } = require('../packages/shared/repo-root.js');
const { loadQuarantine } = require('./quarantine-lib');

const WARN_HOURS_DEFAULT = 72;
const HOUR_MS = 60 * 60 * 1000;

// The repository ROOT owns a quarantine ledger too — `tests/quarantine.json`
// at the tree root. No workspace DIRECTORY owns it (the landing queue's auto-quarantine writes a
// root-owned test file's entry there), so this lint names it `root`, the id
// `tools/lib-repo-layout.js#projectFor` gives a path that no layout directory owns, and its `dir` is the
// empty (root-relative) prefix — `path.join('', 'tests', 'quarantine.json')` is `tests/quarantine.json`.
const ROOT_PROJECT = 'root';
const ROOT_QUARANTINE_REL = path.join('tests', 'quarantine.json');

class ExemptionReadError extends Error {}

// --- providers ------------------------------------------------------------------------------------
// Each provider returns `[{ file, test, label, owner, expires }]` — `file`/`test` name the
// exemption, `owner` is who to wake. `test` is null for a ledger row that names no test.

function quarantineProvider(project, rel) {
  return {
    id: `${project}-quarantine`,
    group: project,
    kind: 'quarantine',
    rel,
    read(root, now) {
      const data = loadQuarantine(path.join(root, rel), { now });
      const row = (entry) => ({
        file: entry.file,
        test: entry.test,
        label: `${entry.file} :: ${entry.test}`,
        owner: entry.owner,
        expires: entry.expires,
      });
      // `loadQuarantine` splits on the same rule this lint applies, so the two sets are the two
      // verdicts: `expired` is FAIL, `entries` is then checked against the warning horizon.
      return { all: [...data.entries.map(row), ...(data.expired || []).map(row)] };
    },
  };
}

// A per-destination quarantine ledger
// (the export quarantine store's <dest>/quarantine.json, its dest-quarantine module). It is a
// tools-owned ledger whose rows name DESTINATION repo-relative files, so it is read exactly like a
// project ledger -- same schema (tools/quarantine-lib.js), same split, same 72 h window, same verdicts
// -- and its id carries the destination it belongs to. `rel` is root-relative, like every provider's.
function destQuarantineProvider(dest, rel) {
  return { ...quarantineProvider(dest, rel), id: `dest-quarantine:${dest}` };
}

// Every destination directory of `relDir` (this tree's export quarantine store) that carries a
// ledger. The DIRECTORY is discovered and only an existing ledger becomes a provider, so a tree
// without it (the OSS export ships no export tooling) scans nothing new and prints nothing new.
// Sorted by path, so the summary and the "not present" note read the same on every run.
function destQuarantineProviders(root, relDir) {
  let entries;
  try {
    entries = fs.readdirSync(path.join(root, relDir), { withFileTypes: true });
  } catch (error) {
    /* expected: no export quarantine directory in this tree -- there are no destination ledgers */
    return [];
  }
  const providers = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const rel = path.join(relDir, entry.name, 'quarantine.json');
    if (fs.existsSync(path.join(root, rel))) providers.push(destQuarantineProvider(entry.name, rel));
  }
  return providers.sort((a, b) => a.rel.localeCompare(b.rel));
}

// The main-loop / telemetry exemption ledger (`<agent project>/config/main-loop-exemptions.json`):
// three arrays of entries that each carry an ISO `expires` and an `owner`. `rel` comes from the
// caller, so the ledger is found at this tree's packages/agent/ and the export's packages/agent/ alike.
function telemetryProvider(rel) {
  return {
    id: 'main-loop-exemptions',
    group: 'shared',
    kind: 'main-loop exemption',
    rel,
    read(root) {
      const data = readJson(path.join(root, rel)) || {};
      const all = [];
      for (const [list, entries] of Object.entries(data)) {
        if (!Array.isArray(entries)) continue;
        for (const entry of entries) {
          const id = entry.id || `${list}[${all.length}]`;
          // `file :: function :: id` — the zone file, what the exemption covers, and the ledger row.
          const parts = [entry.file || id, entry.function || entry.capability, entry.file ? id : null].filter(Boolean);
          all.push({
            file: entry.file || id,
            test: entry.function || entry.capability || null,
            label: parts.join(' :: '),
            owner: entry.owner || '(unowned)',
            expires: entry.expires,
          });
        }
      }
      return { all };
    },
  };
}

// the export routing registry: the expiring per-value waiver lists of the leak-prevention
// design. Walked generically — any object carrying `expires` is a dated waiver, whatever list it
// sits in. `rel` is the bin directory's own name, so it is `tools/` here and `tools/` in the export;
// neither tree's export tooling is exported, so the caller only builds this provider for a file that is
// there and an absent one is reported as absent, never as an error.
function routingProvider(rel) {
  return {
    id: 'oss-value-waivers',
    group: 'shared',
    kind: 'oss value waiver',
    rel,
    read(root) {
      const data = readJson(path.join(root, rel));
      const all = [];
      const walk = (value, at) => {
        if (Array.isArray(value)) {
          value.forEach((item, index) => walk(item, `${at}[${index}]`));
          return;
        }
        if (value === null || typeof value !== 'object') return;
        if (typeof value.expires === 'string' && typeof value.owner === 'string') {
          const id = [value.rule, value.sha256 || value.valueSha256].filter(Boolean).join(' ');
          all.push({
            file: value.path || at,
            test: id || null,
            label: [value.path || at, id].filter(Boolean).join(' :: '),
            owner: value.owner,
            expires: value.expires,
          });
        }
        for (const [key, child] of Object.entries(value)) walk(child, `${at}.${key}`);
      };
      walk(data, 'routing.json');
      return { all };
    },
  };
}

// --- the destination gitleaks policy -----------------------------------------------------------------
//
// memda-oss owns a root `.gitleaks.toml` (never exported; tools ships none), and the OSS round's hard
// `gitleaks` step scans with it (the release-checks step). gitleaks 8.30.1 has no
// expiry field, so an `[[allowlists]]` block that suppresses a detection has no date of its own and
// nothing enforces one. This provider gives it one: the block's own `description` — free text
// gitleaks ignores — carries `expires=YYYY-MM-DD`, and this lint reads it back and enforces it.
//
// WHICH BLOCKS REQUIRE A DATE (the value-waiver rule). A block with `regexes` whose `regexTarget` is
// `"secret"` or absent is a VALUE waiver: it suppresses a match on the SECRET its rule captured, i.e.
// it lets a real credential-shaped string past the scanner, and that is the exception that must
// expire. gitleaks' own default target for allowlist regexes IS the secret (measured against 8.30.1:
// an absent `regexTarget` suppresses on the captured secret, `"match"` on the whole match, `"line"`
// on the containing line), so an absent field is a value waiver too. A `regexTarget = "line"` block
// suppresses a code PATTERN instead — a false positive on code, not credential debt — so it carries
// no expiry; had the broader "any block with `regexes`" rule been taken, the two line waivers this
// destination already ships would newly require dates, which is exactly why the cut is "suppresses
// the secret value". A block with no `regexes` never requires one.
//
// Nothing here ever echoes a matched value: a finding names the file, the block's line and its
// `description`, and the date — never `regexes`.

const GITLEAKS_CONFIG_REL = '.gitleaks.toml';
const GITLEAKS_PROVIDER_ID = 'gitleaks-allowlist';
// `expires=YYYY-MM-DD`, terminated by whitespace, `;` or end of the description.
const EXPIRY_MARKER = /expires=([^\s;]+)/g;

// A minimal TOML reader for exactly the shapes a gitleaks config uses: `[[allowlists]]` tables of
// `key = value`, values that are literal strings (`'''` or `'`), basic strings (`"`), arrays of
// those, and bare booleans. Comments are whole-line only. It is never asked to do more, and it is
// deliberately self-contained — this lint must not grow a TOML dependency for one file.
function parseTomlValue(raw) {
  const text = raw.trim();
  if (text.startsWith("'''")) return { type: 'string', value: text.slice(3, text.lastIndexOf("'''")) };
  if (text.startsWith("'")) return { type: 'string', value: text.slice(1, text.lastIndexOf("'")) };
  if (text.startsWith('"')) {
    const inner = text.slice(1, text.lastIndexOf('"'));
    let value = inner;
    try { value = JSON.parse(`"${inner}"`); } catch { /* expected: a TOML escape JSON does not know -- keep the raw text */ }
    return { type: 'string', value };
  }
  if (text.startsWith('[')) {
    return { type: 'array', value: splitArrayItems(text.slice(1, text.lastIndexOf(']'))).map((item) => parseTomlValue(item).value) };
  }
  return { type: 'bare', value: text };
}

// True when a value's text is self-contained (every string closed, every bracket balanced), so a
// multi-line array or `'''` block is gathered completely before it is parsed.
function valueIsComplete(raw) {
  let depth = 0;
  for (let index = 0; index < raw.length; index += 1) {
    if (raw.startsWith("'''", index)) {
      const end = raw.indexOf("'''", index + 3);
      if (end === -1) return false;
      index = end + 2;
      continue;
    }
    const ch = raw[index];
    if (ch === "'" || ch === '"') {
      let cursor = index + 1;
      while (cursor < raw.length && raw[cursor] !== ch) { if (raw[cursor] === '\\') cursor += 1; cursor += 1; }
      if (cursor >= raw.length) return false;
      index = cursor;
      continue;
    }
    if (ch === '[') depth += 1;
    else if (ch === ']') depth -= 1;
  }
  return depth <= 0;
}

// Split the inside of a TOML array on its top-level commas, respecting strings and nested brackets.
function splitArrayItems(inner) {
  const items = [];
  let depth = 0;
  let current = '';
  for (let index = 0; index < inner.length; index += 1) {
    if (inner.startsWith("'''", index)) {
      const end = inner.indexOf("'''", index + 3);
      const stop = end === -1 ? inner.length : end + 3;
      current += inner.slice(index, stop);
      index = stop - 1;
      continue;
    }
    const ch = inner[index];
    if (ch === "'" || ch === '"') {
      let cursor = index + 1;
      while (cursor < inner.length && inner[cursor] !== ch) { if (inner[cursor] === '\\') cursor += 1; cursor += 1; }
      current += inner.slice(index, Math.min(cursor + 1, inner.length));
      index = cursor;
      continue;
    }
    if (ch === '[' || ch === '{') depth += 1;
    else if (ch === ']' || ch === '}') depth -= 1;
    if (ch === ',' && depth === 0) { items.push(current); current = ''; continue; }
    current += ch;
  }
  if (current.trim() !== '') items.push(current);
  return items.map((item) => item.trim()).filter((item) => item !== '');
}

// Every `[[allowlists]]` block in the config, in file order: `{ line, description, regexTarget,
// regexes, targetRules }`. `line` is the 1-based line of the `[[allowlists]]` header, so a finding
// can name the block without ever touching its `regexes`.
function parseAllowlists(text) {
  const lines = text.split(/\r?\n/);
  const blocks = [];
  let current = null;
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index].trim();
    if (trimmed === '[[allowlists]]') {
      current = { line: index + 1, description: null, regexTarget: null, regexes: null, targetRules: null };
      blocks.push(current);
      continue;
    }
    if (current === null) continue;
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('[')) { current = null; continue; }
    const match = /^([A-Za-z0-9_-]+)\s*=\s*([\s\S]*)$/.exec(trimmed);
    if (match === null) continue;
    let value = match[2];
    while (!valueIsComplete(value) && index + 1 < lines.length) {
      index += 1;
      value += `\n${lines[index]}`;
    }
    const parsed = parseTomlValue(value).value;
    if (match[1] === 'description') current.description = parsed;
    else if (match[1] === 'regexTarget') current.regexTarget = parsed;
    else if (match[1] === 'regexes') current.regexes = parsed;
    else if (match[1] === 'targetRules') current.targetRules = parsed;
  }
  return blocks;
}

// The value-waiver rule: a block with `regexes` that suppresses on the captured SECRET.
function requiresExpiry(block) {
  if (!Array.isArray(block.regexes) || block.regexes.length === 0) return false;
  const target = block.regexTarget === null || block.regexTarget === undefined ? 'secret' : block.regexTarget;
  return target === 'secret';
}

// The date a description binds: `{ state: 'ok'|'missing'|'malformed', value }`. The LAST `expires=`
// token wins, so a stale date earlier in the text cannot shadow the live one.
function readExpiry(description) {
  if (typeof description !== 'string') return { state: 'missing', value: null };
  const tokens = [...description.matchAll(EXPIRY_MARKER)].map((match) => match[1]);
  if (tokens.length === 0) return { state: 'missing', value: null };
  const token = tokens[tokens.length - 1];
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(token);
  if (parts === null) return { state: 'malformed', value: token };
  const date = new Date(Date.UTC(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3])));
  const valid = date.getUTCFullYear() === Number(parts[1])
    && date.getUTCMonth() === Number(parts[2]) - 1
    && date.getUTCDate() === Number(parts[3]);
  return valid ? { state: 'ok', value: token } : { state: 'malformed', value: token };
}

// `<root>/.gitleaks.toml`: the destination's own gitleaks policy. Only its dated value waivers become
// findings; a required date that is missing or malformed carries no parseable `expires` (so it lands
// in `expired`, fail-closed) and a `dateState` the renderer names. `mustFail` marks the class
// `--warn-only` may NOT excuse.
function gitleaksAllowlistProvider(rel) {
  return {
    id: GITLEAKS_PROVIDER_ID,
    group: 'gitleaks',
    kind: 'secret waiver',
    rel,
    read(root) {
      const text = fs.readFileSync(path.join(root, rel), 'utf8');
      const all = [];
      for (const block of parseAllowlists(text)) {
        if (!requiresExpiry(block)) continue;
        const expiry = readExpiry(block.description);
        const name = block.description || '(no description)';
        all.push({
          file: rel,
          test: null,
          // `line <n> :: description` — the block and the date, never the `regexes` text; the file is
          // `finding.path`, which the renderer already prints.
          label: `line ${block.line} :: ${name}`,
          owner: '(gitleaks allowlist)',
          expires: expiry.value,
          dateState: expiry.state,
          mustFail: true,
        });
      }
      return { all };
    },
  };
}

// The destination gitleaks provider, discovered: tools ships no `.gitleaks.toml`, so an absent file
// adds no provider and prints nothing new ("no entries", never an error — the rule every provider
// follows), while a destination that ships one is scanned by every invocation, whatever `--project`
// names, because the policy is the destination tree's own.
function gitleaksProviders(root) {
  return fs.existsSync(path.join(root, GITLEAKS_CONFIG_REL)) ? [gitleaksAllowlistProvider(GITLEAKS_CONFIG_REL)] : [];
}

// Which project a `--project` value names in this tree, as `{ id, dir }` — or null when this tree's
// layout knows no such project. Three spellings are legal because all three are in circulation: the
// project ID the layout table is keyed by (`ctm`, `memda`), the
// workspace DIRECTORY a chain's literal resolves to (`packages/ctm`, `packages/agent`), and a
// package name from the same table
// (NAME_TO_PROJECT). The repository ROOT is the fourth: the id `root`, whose directory is the tree root
// itself (`dir: ''`), so it is never shadowed by a workspace project.
function resolveProject(root, value) {
  const dirs = projectDirs(root);
  if (value === ROOT_PROJECT) return { id: ROOT_PROJECT, dir: '' };
  if (Object.prototype.hasOwnProperty.call(dirs, value)) return { id: value, dir: dirs[value] };
  for (const [id, dir] of Object.entries(dirs)) if (dir === value) return { id, dir };
  const id = NAME_TO_PROJECT.get(value);
  if (id !== undefined && Object.prototype.hasOwnProperty.call(dirs, id)) return { id, dir: dirs[id] };
  return null;
}

// The provider set for `project` in the tree rooted at `root`, with every path DERIVED from the
// layout (tools/lib-repo-layout.js, the same table the planner reads): the project directories are
// `packages/ctm/` and `packages/agent/` in this checkout and `packages/ctm/` and `packages/agent/` in
// the OSS export, and the bin directory is `tools/` here and `tools/` there (packages/shared/repo-root.js). No
// path below is a literal, so the lint reads the same ledgers in both layouts.
//
// `project` is `all` or one project, spelled any way this tree's table knows it (resolveProject).
//
// Absence is legitimate and per-ledger: a project with no `tests/quarantine.json`, a tree with no
// telemetry ledger, and the export (which ships no export tooling) each contribute no entries — reported
// as "not present", never as a failure.
function providersFor(root, project = 'all') {
  const dirs = projectDirs(root);
  let selected;
  if (project === 'all') {
    // Every workspace project, plus the repository ROOT. `all` is the manual and nightly scan, so
    // the root ledger is one of the ledgers it reports; a named workspace project (`--project ctm`, the
    // CTM chain) is scoped to that project alone and does not pull the root ledger in.
    selected = [...Object.entries(dirs).map(([id, dir]) => ({ id, dir })), { id: ROOT_PROJECT, dir: '' }];
  } else {
    const resolved = resolveProject(root, project);
    if (resolved === null) {
      const known = [...Object.entries(dirs).map(([id, dir]) => `${id}=${dir}`), `${ROOT_PROJECT}=<repo root>`].join(', ');
      throw new ExemptionReadError(
        `--project must be all or a project this tree has (got ${JSON.stringify(project)}); this tree has ${known}`,
      );
    }
    selected = [resolved];
  }
  const providers = selected.map(({ id, dir }) => quarantineProvider(
    id,
    id === ROOT_PROJECT ? ROOT_QUARANTINE_REL : path.join(dir, 'tests', 'quarantine.json'),
  ));
  // The telemetry ledger is shared: in both layouts exactly one project directory carries it, so it
  // is discovered rather than named, and a tree that carries none (a fixture) simply has none.
  for (const dir of Object.values(dirs).sort()) {
    const rel = path.join(dir, 'config', 'main-loop-exemptions.json');
    if (fs.existsSync(path.join(root, rel))) providers.push(telemetryProvider(rel));
  }
  // The private export pipeline's routing registry (owner tooling; this export ships no such
  // directory, so this provider contributes no entries here).
  providers.push(routingProvider(path.join(binDirName(__dirname), 'export', 'routing.json')));
  // The destination's own gitleaks policy (its `[[allowlists]]` value waivers). It is the DESTINATION
  // tree's, not a workspace project's, so it is scanned by every invocation, whatever `--project`
  // names — tools ships no `.gitleaks.toml`, so this tree adds no provider.
  providers.push(...gitleaksProviders(root));
  // The private export pipeline's per-DESTINATION quarantine ledgers (owner tooling; absent from
  // this export, so they contribute no entries here). They are pipeline-owned, not a workspace
  // project's, so they are scanned by every invocation (the manual `all` scan and a chain's own
  // `--project <dir>` alike) -- a lapsed destination row is then visible ahead of time wherever the
  // lint runs, never a surprise.
  providers.push(...destQuarantineProviders(root, path.join(binDirName(__dirname), 'export', 'quarantine')));
  return providers;
}

function readJson(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw new ExemptionReadError(`cannot read ${file}: ${error.message}`);
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new ExemptionReadError(`${file} is not valid JSON: ${error.message}`);
  }
}

// --- the scan -------------------------------------------------------------------------------------

// Every dated exemption the selected providers hold, oldest expiry first. A provider whose file is
// absent contributes nothing and is reported as missing, not as an error.
function collect({ root, project = 'all', now = new Date() } = {}) {
  const findings = [];
  const providers = [];
  for (const provider of providersFor(root, project)) {
    const file = path.join(root, provider.rel);
    const present = fs.existsSync(file);
    let entries = [];
    if (present) entries = provider.read(root, now).all;
    providers.push({ id: provider.id, group: provider.group, rel: provider.rel, present, count: entries.length });
    for (const entry of entries) {
      findings.push({
        ...entry,
        provider: provider.id,
        group: provider.group,
        kind: provider.kind,
        path: provider.rel,
        expiresMs: Date.parse(entry.expires),
      });
    }
  }
  findings.sort((a, b) => a.expiresMs - b.expiresMs || a.label.localeCompare(b.label));
  return { findings, providers };
}

// Split findings into the two verdicts: lapsed, or lapsing inside the warning horizon.
// An unparseable `expires` is expired -- conservatively, and in step with tools/flaky-report.js's
// "an unparseable date fails the run" (.). A gitleaks value waiver whose date is missing or
// malformed is expired too, even when `Date.parse` would roll the token forward (`2027-02-30` parses
// as March 2), because a date the block cannot state is a date nothing enforces.
function classify(findings, { now = new Date(), warnMs = WARN_HOURS_DEFAULT * HOUR_MS } = {}) {
  const nowMs = now.getTime();
  const expired = [];
  const warn = [];
  for (const finding of findings) {
    const remainingMs = finding.expiresMs - nowMs;
    const unusable = finding.dateState === 'missing' || finding.dateState === 'malformed';
    if (unusable || !Number.isFinite(remainingMs) || remainingMs < 0) expired.push({ ...finding, remainingMs });
    else if (remainingMs <= warnMs) warn.push({ ...finding, remainingMs });
  }
  return { expired, warn };
}

function hours(ms) {
  return `${Math.abs(ms / HOUR_MS).toFixed(1)} h`;
}

function renderLine(finding, state) {
  const owner = `owner=${finding.owner}`;
  let when;
  if (finding.dateState === 'missing') when = 'no expires= date (a value waiver must carry one)';
  else if (finding.dateState === 'malformed' || !Number.isFinite(finding.remainingMs)) when = `expires=${finding.expires} (unparseable date)`;
  else if (state === 'expired') when = `expires=${finding.expires} (expired ${hours(finding.remainingMs)} ago)`;
  else when = `expires=${finding.expires} (in ${hours(finding.remainingMs)})`;
  const verb = state === 'expired' ? 'FAIL' : 'WARN';
  // `label` is the provider's own identity string (`<file> :: <test>` for a quarantine row), so one
  // line shape names the ledger, the exemption and its owner for every provider.
  return `EXPIRY ${verb}  [${finding.provider}] ${finding.path} :: ${finding.label}  ${owner}  ${when}`;
}

function renderSummary(providers, { expired, warn }, { warnHours }) {
  const missing = providers.filter((provider) => !provider.present).map((provider) => provider.rel);
  const total = providers.reduce((sum, provider) => sum + provider.count, 0);
  const parts = [
    `scanned ${providers.length} provider(s)`,
    `${providers.filter((provider) => provider.present).length} present`,
    `${total} entr${total === 1 ? 'y' : 'ies'}`,
    `${expired.length} expired`,
    `${warn.length} expiring within ${warnHours} h`,
  ];
  const line = `summary: ${parts.join(', ')}`;
  return missing.length ? `${line}\nnote: no such file (treated as empty): ${missing.join(', ')}` : line;
}

// `--warn-only`'s one line: it says both the counts and WHY this run is allowed to be green while a
// row is expired, so a reader of a chain log never has to guess which check owns expiry. A gitleaks
// value waiver is NOT excused by the flag, so when one is expired it says so — a reader of a red
// chain never has to wonder why a `--warn-only` entry failed.
function renderWarnOnly({ expired, warn }, { warnHours }) {
  const blocking = expired.filter((finding) => finding.mustFail === true).length;
  const line = `[exemption-expiry] ${expired.length} expired, ${warn.length} expiring within ${warnHours}h (warn-only: the nightly fails on expiry)`;
  return blocking ? `${line} -- ${blocking} gitleaks value waiver(s) still fail this run` : line;
}

// --- CLI ------------------------------------------------------------------------------------------

function parseArgs(argv) {
  const value = (flag) => {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const project = value('--project') || 'all';
  const nowRaw = value('--now');
  const now = nowRaw === undefined ? new Date() : new Date(nowRaw);
  if (Number.isNaN(now.getTime())) throw new ExemptionReadError(`--now must be an ISO timestamp (got ${JSON.stringify(nowRaw)})`);
  const warnRaw = value('--warn-h');
  const warnHours = warnRaw === undefined ? WARN_HOURS_DEFAULT : Number(warnRaw);
  if (!Number.isFinite(warnHours) || warnHours < 0) throw new ExemptionReadError(`--warn-h must be a non-negative number (got ${JSON.stringify(warnRaw)})`);
  return {
    project,
    now,
    warnHours,
    report: argv.includes('--report'),
    warnOnly: argv.includes('--warn-only'),
    root: path.resolve(value('--root') || path.join(__dirname, '..')),
  };
}

function run(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`exemption-expiry-lint: ${error.message}\n`);
    return 1;
  }
  const warnMs = opts.warnHours * HOUR_MS;
  let collected;
  try {
    collected = collect({ root: opts.root, project: opts.project, now: opts.now });
  } catch (error) {
    // REPORT: an unreadable or malformed ledger is a real problem with the tree, not "no entries".
    process.stderr.write(`exemption-expiry-lint: ${error.message}\n`);
    return 1;
  }
  const { expired, warn } = classify(collected.findings, { now: opts.now, warnMs });
  for (const finding of warn) process.stdout.write(`${renderLine(finding, 'warn')}\n`);
  for (const finding of expired) process.stdout.write(`${renderLine(finding, 'expired')}\n`);
  process.stdout.write(`${renderSummary(collected.providers, { expired, warn }, { warnHours: opts.warnHours })}\n`);
  if (opts.warnOnly) process.stdout.write(`${renderWarnOnly({ expired, warn }, { warnHours: opts.warnHours })}\n`);
  // `--report` is inventory mode: always green. `--warn-only` excuses the self-correcting ledgers it
  // was written for, but never a gitleaks VALUE waiver (`mustFail`): a lapsed or undated one blocks
  // even a chain run, which is the only place the destination's normal verification path would ever
  // see it (the release-checks step runs this lint through `npm run lint`).
  if (opts.report) return 0;
  const blocking = expired.some((finding) => finding.mustFail === true);
  if (opts.warnOnly && !blocking) return 0;
  return expired.length ? 1 : 0;
}

if (require.main === module) process.exitCode = run();

module.exports = {
  WARN_HOURS_DEFAULT,
  ROOT_PROJECT,
  ROOT_QUARANTINE_REL,
  GITLEAKS_CONFIG_REL,
  GITLEAKS_PROVIDER_ID,
  ExemptionReadError,
  resolveProject,
  destQuarantineProvider,
  destQuarantineProviders,
  parseTomlValue,
  parseAllowlists,
  requiresExpiry,
  readExpiry,
  gitleaksAllowlistProvider,
  gitleaksProviders,
  providersFor,
  collect,
  classify,
  renderLine,
  renderSummary,
  renderWarnOnly,
  parseArgs,
  run,
};
