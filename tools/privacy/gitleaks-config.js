'use strict';

// tools/privacy/gitleaks-config.js — compile the policy into a gitleaks config. This module
// REPLACES tools/privacy/match.js — the custom term matcher is gone; gitleaks
// does the matching now, and the ONE rule that survives from the matcher is the per-term mode
// (`token` -> `\\b…\\b`, `substring` -> the bare escaped value).
//
// Two things this module is careful about:
//
//   * the config is GENERATED, never stored: the private term list lives in routing.json,
//     which routes personal, and the compiled TOML only ever exists inside a mode-0700 temp dir
//     that the caller removes in a finally (materializeGitleaksConfig). Nothing durable is written,
//     and nothing is written inside the repo tree.
//   * RE2 safety: gitleaks compiles these patterns with Go's RE2, which has no lookbehind
//     or lookahead. A policy term that RE2 cannot compile is never dropped here — the generated
//     TOML keeps it verbatim and gitleaks itself refuses the config, which the adapter reports as
//     unmeasured ("a policy term whose regex RE2 cannot compile must surface as
//     unmeasured, never silently dropped").

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { STRUCTURAL_RULES, RULE_KINDS, DEFAULT_RULE_ALLOWLISTS } = require('./rules');
const { PolicyError } = require('./policy');

/** rule id -> which check the finding belongs to. */
const TERM_KIND = 'terms';
const NAME_KIND = 'names';
/**
 * A structural rule's check id IS its `kind`. `credential` rules report as `secrets`
 * (unchanged -- credentials are the one class that is never published), `pii` rules report as `pii`,
 * a check that used to be folded into `secrets` and therefore could not be scoped by route.
 */
function checkIdOf(rule) {
  return rule.kind === 'pii' ? 'pii' : 'secrets';
}

/**
 * Enforcement: every structural rule must declare one of RULE_KINDS. A rule without a
 * valid kind cannot be placed on the right side of the publication boundary, so it is refused at
 * load (PolicyError, exit 2) rather than silently reported as a credential -- the check id is what
 * decides whether a finding is scoped to OSS paths, and guessing it is the failure this pin exists
 * to prevent. Called from buildGitleaksConfig, the single compile step every scan path runs.
 */
function validateRuleKinds(rules = STRUCTURAL_RULES) {
  for (const rule of rules) {
    if (!RULE_KINDS.includes(rule.kind)) {
      throw new PolicyError('rule-kind-invalid',
        `structural rule ${JSON.stringify(rule.id)} declares kind ${JSON.stringify(rule.kind)}; `
        + `expected one of ${RULE_KINDS.join(', ')}`);
    }
  }
  return rules;
}

/** A TOML basic string: every `\\`, `"` and control character is escaped, so any value is safe. */
function tomlString(value) {
  let out = '"';
  for (const char of String(value)) {
    if (char === '\\') out += '\\\\';
    else if (char === '"') out += '\\"';
    else if (char === '\n') out += '\\n';
    else if (char === '\r') out += '\\r';
    else if (char === '\t') out += '\\t';
    else if (char < ' ') out += `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`;
    else out += char;
  }
  return `${out}"`;
}

/**
 * The regex source for one policy term. `mode` is the whole per-term semantic: `token` counts only
 * on identifier-token boundaries (RE2 `\\b`), `substring` — the default — counts every hit, an
 * owner or company name embedded in an identifier included. Both are case-insensitive, as the
 * matcher was.
 */
function termPattern(term) {
  const body = `(?:${term.value})`;
  return term.mode === 'token' ? `(?i)\\b${body}\\b` : `(?i)${body}`;
}

/** One `[[rules]]` block, as TOML lines. */
function ruleLines(rule, key, pattern) {
  const lines = ['[[rules]]', `id = ${tomlString(rule.id)}`, `description = ${tomlString(rule.description)}`,
    `${key} = ${tomlString(pattern)}`];
  if (rule.secretGroup !== undefined) lines.push(`secretGroup = ${rule.secretGroup}`);
  lines.push('');
  for (const allowlist of rule.allowlists || []) {
    lines.push('[[rules.allowlists]]', `description = ${tomlString(allowlist.description)}`,
      `regexes = [${allowlist.regexes.map(tomlString).join(', ')}]`, 'regexTarget = "secret"', '');
  }
  return lines;
}

/**
 * One top-level `[[allowlists]]` block, as TOML lines (blank line last). Exported so the export
 * regenerator that carries DEFAULT_RULE_ALLOWLISTS into a destination's own gitleaks config
 * (the carry-secret-exemptions module) renders the very same bytes.
 */
function allowlistLines(allowlist) {
  // `paths` is optional and renders only when the entry declares one -- gitleaks
  // 8.30.1 accepts an allowlist with `paths` alone or with `regexes` alone, and an entry that
  // declares neither would exempt every finding of its target rule (a top-level `[[allowlists]]`
  // entry with only `targetRules` + `paths` exempts that one file and nothing else). An entry with
  // `paths` is the ONE sanctioned path exemption (see rules.js).
  const lines = ['[[allowlists]]', `description = ${tomlString(allowlist.description)}`,
    `targetRules = [${allowlist.targetRules.map(tomlString).join(', ')}]`];
  if (allowlist.paths) lines.push(`paths = [${allowlist.paths.map(tomlString).join(', ')}]`);
  if (allowlist.regexes) {
    lines.push(`regexTarget = ${tomlString(allowlist.regexTarget)}`,
      `regexes = [${allowlist.regexes.map(tomlString).join(', ')}]`);
  }
  lines.push('');
  return lines;
}

/**
 * Compile a policy into a gitleaks config. Pure: no I/O, no temp files.
 *
 * One `[[rules]]` entry per policy term (`term:<class>#<n>`), one path-only rule per term
 * (`name:<class>#<n>` — a path is a FILTER when a regex is present and the match SUBJECT when it is
 * not; a path-only rule reports the file name itself, with StartLine 0), then the structural rule
 * templates and `[extend] useDefault = true` for the
 * provider shapes gitleaks owns.
 *
 * `{ names: false }` drops the path-only rules: a caller that runs gitleaks over a temp file or a
 * strings file it wrote itself would otherwise report that temp path as a finding.
 */
function buildGitleaksConfig(policy, { names = true } = {}) {
  const ruleIds = new Map();
  const lines = [
    '# GENERATED by tools/privacy/gitleaks-config.js -- do not edit, do not commit.',
    'title = "ctm-memda privacy policy"',
    '',
    '[extend]',
    'useDefault = true',
    '',
  ];
  for (const allowlist of DEFAULT_RULE_ALLOWLISTS) lines.push(...allowlistLines(allowlist));
  for (const term of policy.terms) {
    const id = `term:${term.id}`;
    ruleIds.set(id, TERM_KIND);
    lines.push(...ruleLines({ id, description: `a deny term in class ${term.class}` }, 'regex', termPattern(term)));
  }
  if (names) {
    for (const term of policy.terms) {
      const id = `name:${term.id}`;
      ruleIds.set(id, NAME_KIND);
      lines.push(...ruleLines({ id, description: `a deny term in class ${term.class} in a file name` }, 'path', termPattern(term)));
    }
  }
  for (const rule of validateRuleKinds()) {
    ruleIds.set(rule.id, checkIdOf(rule));
    lines.push(...ruleLines(rule, 'regex', rule.regex));
  }
  return { toml: lines.join('\n'), ruleIds };
}

/**
 * Write the config into a FRESH temp dir, mode 0700, config file mode 0600. The caller owns the
 * dir and removes it in a finally (nothing is written inside the repo tree, and no temp
 * artefact survives either path).
 */
function materializeGitleaksConfig(toml) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'privacy-gitleaks-'));
  fs.chmodSync(dir, 0o700);
  const file = path.join(dir, 'gitleaks.toml');
  fs.writeFileSync(file, toml, { mode: 0o600 });
  return { dir, path: file };
}

module.exports = {
  buildGitleaksConfig, materializeGitleaksConfig, validateRuleKinds, checkIdOf, tomlString, termPattern, ruleLines,
  allowlistLines,
};
