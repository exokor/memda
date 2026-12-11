#!/usr/bin/env node
'use strict';

// No new default-off memory guard.
// Follows the repo-local, config-driven lint pattern established by
// ../../tools/silent-catch-lint.js.
//
// WHY THIS EXISTS. A flag-gated fix is not done until it is
// default-ON in source -- `!== '0'` or a non-zero numeric default in the .js file, never a
// plist entry or a .env line, both of which are invisible to review and absent on a fresh
// install. Every memory guard this lint covers (the mirror right-sizing, the idle
// reclaim and RSS budget, the mirror-aware trim, the archive) is one `=== '1'` away
// from being silently inert while still looking implemented.
//
// WHAT IT CHECKS, per guard declared in lint/memory-guard-default.config.json:
//   * form 'default-on'  -- the symbol must be read as `<SYMBOL> !== '0'` or through the
//                           canonical `boolFlag('<SYMBOL>', true)` parser. Opt-in/default-off
//                           shapes are failures.
//   * form 'numeric'     -- the symbol must be read with a default, and that default's source
//                           text must match the `default` string declared in the config
//                           exactly. Declaring it (rather than just "is it non-zero?") means a
//                           change from 300 to 0 AND a change from 300 to 30 both have to be
//                           made in front of a reviewer.
//   * form 'declared-off' -- an explicitly justified default-off flag. Requires a `note`.
//
// AND, the part that keeps it from going stale: any symbol matching one of the configured
// prefixes that is NOT declared fails as undeclared, and any declared symbol that is no longer
// present fails as stale. A new guard must be declared, not just written.
//
// Re-arm. Two gaps let this lint be disarmed while still printing "passed":
//   scan scope: it used to iterate only config.files, a fixed list of 2 files. A guard
//   whose real read sites lived elsewhere (lib/scrollback-archive-store.js,
//   lib/headless-term-service.js, server.js) was invisible to it -- flipping its default there
//   passed. Now it walks config.roots (directories or single files) minus config.exclude,
//   `.js` only, so a new guard-shaped read anywhere under lib/, bin/, workers/, or server.js
//   surfaces as "undeclared" rather than passing silently.
//   lexer: its hand-rolled comment stripper had no regex-literal state, so a `/['"]/`-
//   style regex above a guard-naming comment left the stripper stuck out of 'code' mode and
//   the comment unmasked -- a false "undeclared memory guard" on an untouched file. It now
//   reuses tools/lib/lint-mask.js's shared, offset-preserving stripComments (one
//   lexer, no second comment stripper, ever) -- the same lexer toast-key-lint.js and
//   client-write-path-lint.js already use, which does track regex literals, character
//   classes, and template expressions.
//   A guard's read sites may now span multiple files. `guards[SYMBOL].file` may be a string
//   (single site, unchanged) or an array of relative paths (multi-site); the form check runs
//   against EVERY file where the symbol is actually found, not just the first one seen, so a
//   guard read correctly in one file and wrongly in another is still caught.
//   The staleness check treats the declared file(s) as the required site(s): every listed file
//   must still contain the symbol, or the declaration is stale there.
//
// STALE-FAILURE MODE (read before trusting a green run): this is source-text analysis, not
// evaluation. A guard read through an intermediate variable, a computed env key, or a helper
// in another file is invisible to it. It is a cheap tripwire on the shapes this repo actually
// uses, not a proof. The behavioural backstops are tests/session-lifecycle.test.js (the
// lifecycleConfigFromEnv defaults matrix) and tests/headless-term-mirror-budget.test.js.

const fs = require('node:fs');
const path = require('node:path');
const { readLintSource, isLinkSectionFile } = require('../../../tools/lib/a4-virtual');
const { stripComments } = require('../../../tools/lib/lint-mask');

const SOURCE_EXTENSION = '.js';

function lineOf(source, index) {
  return source.slice(0, index).split('\n').length;
}

// Reads the argument that follows `startIndex` (which points just past an opening paren or a
// comma), respecting nesting and string literals, and returns its trimmed source text.
function readArgument(source, startIndex) {
  let depth = 0;
  let quote = '';
  for (let i = startIndex; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if ('([{'.includes(ch)) { depth += 1; continue; }
    if (')]}'.includes(ch)) {
      if (depth === 0) return source.slice(startIndex, i).trim();
      depth -= 1;
      continue;
    }
    if (ch === ',' && depth === 0) return source.slice(startIndex, i).trim();
  }
  return '';
}

// The default text for a numeric guard, in the two shapes this repo uses:
//   Number(process.env.SYMBOL) || <default>
//   envInt(env, 'SYMBOL', <default>[, min])   /   envBool(env, 'SYMBOL', <default>)
function extractNumericDefault(source, symbol) {
  const orForm = new RegExp(`(?:process\\.)?env\\.${symbol}\\s*\\)?\\s*\\|\\|\\s*`, 'g');
  const orMatch = orForm.exec(source);
  if (orMatch) {
    const rest = source.slice(orMatch.index + orMatch[0].length);
    const value = rest.match(/^[^,;)\n]+/);
    if (value) return value[0].trim();
  }
  const helperForm = new RegExp(`env(?:Int|Bool|Num)\\s*\\(\\s*env\\s*,\\s*['"]${symbol}['"]\\s*,\\s*`, 'g');
  const helperMatch = helperForm.exec(source);
  if (helperMatch) return readArgument(source, helperMatch.index + helperMatch[0].length);
  return null;
}

// Normalizes a guard entry's `file` field (string or array) to an array of relative paths.
function declaredFiles(spec) {
  return Array.isArray(spec.file) ? spec.file : [spec.file];
}

function defaultOnForms(source, symbol) {
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return {
    on: new RegExp(
      `(?:${escaped}\\s*!==\\s*'0'|boolFlag\\s*\\(\\s*['\"]${escaped}['\"]\\s*,\\s*true\\s*\\))`,
    ).test(source),
    off: new RegExp(
      `(?:${escaped}\\s*===\\s*'1'|boolFlag\\s*\\(\\s*['\"]${escaped}['\"]\\s*,\\s*false\\s*\\))`,
    ).test(source),
  };
}

// Walks config.roots (directories or single files, relative to `root`), skipping any relative
// path that matches config.exclude (exact segment or prefix match), collecting `.js` files.
// Mirrors the walk shape of ../../../tools/silent-catch-lint.js's collectFiles/walk. A declared
// root that no longer exists is pushed onto `failures` -- a scanned root disappearing is a
// lint failure, not a silently smaller scan (same policy as a scanned file disappearing).
function collectFiles(root, roots, excludes, failures, configBasename) {
  const isExcluded = (relative) => excludes.some(
    exclude => relative === exclude || relative.startsWith(`${exclude}/`),
  );
  const files = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const full = path.join(dir, entry.name);
      const relative = path.relative(root, full).replace(/\\/g, '/');
      if (isExcluded(relative)) continue;
      if (entry.isDirectory()) { walk(full); continue; }
      if (entry.isFile() && path.extname(entry.name) === SOURCE_EXTENSION) files.push(relative);
    }
  }
  for (const rootEntry of roots || []) {
    const relRoot = String(rootEntry).replace(/\\/g, '/').replace(/\/$/, '');
    if (isExcluded(relRoot)) continue;
    const full = path.join(root, relRoot);
    let stat;
    try { stat = fs.statSync(full); } catch (error) {
      failures.push(`${relRoot}: cannot be read (${error.code}). A scanned root disappearing is a lint failure, not a pass — update ${configBasename}.`);
      continue;
    }
    if (stat.isDirectory()) walk(full);
    else if (stat.isFile() && path.extname(full) === SOURCE_EXTENSION) files.push(relRoot);
  }
  return [...new Set(files)].sort();
}

// A4: a declaration may name a link section; the lint reads its entry's link-virtual text, so the
// site is found in the entry. A section 'moved verbatim from <entry>' covers that entry.
function isSectionOf(root, sectionRel, entryRel) {
  if (!isLinkSectionFile(path.join(root, sectionRel))) return false;
  let head = '';
  try {
    head = fs.readFileSync(path.join(root, sectionRel), 'utf8').slice(0, 400);
  } catch {
    /* expected: a section that cannot be read is not this entry's section, and the unreadable-file
       failure is reported by the scan loop that owns the read */
    return false;
  }
  const m = /moved verbatim from (\S+) \(V lines/.exec(head);
  return !!m && path.relative(root, path.resolve(path.dirname(path.join(root, sectionRel)), m[1])).replace(/\\/g, '/') === entryRel;
}

function run(configPath) {
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const root = path.resolve(path.dirname(configPath), '..');
  const prefixes = config.prefixes || [];
  const declared = config.guards || {};
  const failures = [];
  const globallySeen = new Set(); // symbol -> ever matched, anywhere (staleness needs per-file below)
  const seenInFile = new Map(); // symbol -> Set(relative files it was actually found in)

  const relativeFiles = collectFiles(root, config.roots, config.exclude || [], failures, path.basename(configPath));

  for (const relative of relativeFiles) {
    const abs = path.join(root, relative);
    let raw;
    try { raw = readLintSource(abs); } catch (error) {
      failures.push(`${relative}: cannot be read (${error.code}). A scanned file disappearing is a lint failure, not a pass — update ${path.basename(configPath)}.`);
      continue;
    }
    const source = stripComments(raw);
    const symbolPattern = /\bCTM_[A-Z0-9_]+\b/g;
    const symbolsInFile = new Set();
    let match;
    while ((match = symbolPattern.exec(source)) !== null) {
      const symbol = match[0];
      if (!prefixes.some(prefix => symbol.startsWith(prefix))) continue;
      if (symbolsInFile.has(symbol)) continue; // one form check per symbol per file is enough -- the check below re-scans the whole file's source
      symbolsInFile.add(symbol);
      globallySeen.add(symbol);
      if (!seenInFile.has(symbol)) seenInFile.set(symbol, new Set());
      seenInFile.get(symbol).add(relative);

      const spec = declared[symbol];
      const at = `${relative}:${lineOf(source, match.index)}`;
      if (!spec) {
        failures.push(`${at}: ${symbol} is an undeclared memory guard. Every guard matching ${prefixes.join(' / ')} must be declared in lint/${path.basename(configPath)} with its form and default, so a new default-off flag cannot slip past review.`);
        continue;
      }
      const allowed = declaredFiles(spec);
      // A declared file may be a link section of this entry, or this entry a section of a declared
      // file's entry: the read sites are the same logical source, so neither is a new site.
      if (!allowed.includes(relative) && !allowed.some(file => isSectionOf(root, file, relative) || isSectionOf(root, relative, file))) {
        failures.push(`${at}: ${symbol} is declared against ${allowed.join(', ')} but was found in ${relative}. Add ${relative} to its declaration's "file" list (a string or array) if this is a genuine additional read site.`);
        continue;
      }
      if (spec.form === 'default-on') {
        const forms = defaultOnForms(source, symbol);
        if (!forms.on) {
          failures.push(`${at}: ${symbol} must be read as \`${symbol} !== '0'\` or \`boolFlag('${symbol}', true)\` (default-ON in source).${forms.off ? ` It currently has an opt-in/default-off read (\`=== '1'\` or \`boolFlag('${symbol}', false)\`), which is opt-IN — the fix ships inert.` : ''} A flag-gated fix is not done until it is default-ON in the .js file; a plist entry or a .env line does not count.`);
        } else if (forms.off) {
          // Presence of one correct `!== '0'` read must not shield a second, flipped read in
          // the SAME file: a file with two read sites, one correct and one `=== '1'`, is the
          // exact live bypass this gate exists to catch (found on the reviewer's own
          // acceptance run — lib/scrollback-archive-store.js has two read sites).
          failures.push(`${at}: ${symbol} has a correct default-ON read AND an opt-in/default-off read (\`=== '1'\` or \`boolFlag('${symbol}', false)\`) in the same file. Every read site must use \`!== '0'\` or \`boolFlag('${symbol}', true)\`.`);
        }
      } else if (spec.form === 'numeric') {
        const actual = extractNumericDefault(source, symbol);
        if (actual === null) {
          failures.push(`${at}: ${symbol} is declared numeric but no default could be read from its use site. Expected \`Number(process.env.${symbol}) || <default>\` or \`envInt(env, '${symbol}', <default>)\`.`);
        } else if (actual !== spec.default) {
          failures.push(`${at}: ${symbol} defaults to \`${actual}\`, but lint/${path.basename(configPath)} declares \`${spec.default}\`. Update the declaration in the same change that moves the default, so the new value is reviewed rather than inferred.`);
        } else if (/^(0|0\.0+|false)$/.test(actual)) {
          failures.push(`${at}: ${symbol} defaults to ${actual} — a zero default makes the guard inert. Declare it as "declared-off" with a note if that is genuinely intended.`);
        }
      } else if (spec.form === 'declared-off') {
        if (!spec.note) failures.push(`${at}: ${symbol} is declared default-off but carries no note explaining why it is exempt from the default-ON rule.`);
      } else {
        failures.push(`${at}: ${symbol} has unknown form "${spec.form}" in lint/${path.basename(configPath)}.`);
      }
    }
  }

  for (const symbol of Object.keys(declared)) {
    const allowed = declaredFiles(declared[symbol]);
    const found = seenInFile.get(symbol) || new Set();
    const missing = allowed.filter(file => !found.has(file) && ![...found].some(entry => isSectionOf(root, file, entry)));
    if (!globallySeen.has(symbol)) {
      failures.push(`${allowed.join(',')}: ${symbol} is declared in lint/${path.basename(configPath)} but no longer appears there. Remove the declaration in the same change that removes the guard, so the declared set stays the real set.`);
    } else if (missing.length) {
      failures.push(`${missing.join(',')}: ${symbol} is declared against this file but no longer appears there. Update its "file" list in lint/${path.basename(configPath)} in the same change that moves the read, so the declared set stays the real set.`);
    }
  }

  const guardsChecked = [...globallySeen].sort();
  if (failures.length) {
    return {
      ok: false,
      output: `memory-guard-default-lint: FAILED — ${failures.length} issue(s):\n${failures.map(f => `  ${f}`).join('\n')}`,
      files: relativeFiles,
      guards: guardsChecked,
    };
  }
  return {
    ok: true,
    output: `memory-guard-default-lint: passed (${guardsChecked.length} memory guard(s) checked across ${relativeFiles.length} file(s))`,
    files: relativeFiles,
    guards: guardsChecked,
  };
}

if (require.main === module) {
  const argIndex = process.argv.indexOf('--config');
  const configPath = argIndex >= 0 && process.argv[argIndex + 1]
    ? path.resolve(process.argv[argIndex + 1])
    : path.resolve(__dirname, '..', 'lint', 'memory-guard-default.config.json');
  const result = run(configPath);
  (result.ok ? console.log : console.error)(result.output);
  if (!result.ok) process.exitCode = 1;
}

module.exports = { run, stripComments, extractNumericDefault };
