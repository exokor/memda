'use strict';

// The TRANSFORM COMMAND grammar and the allowlist of tools a `work_type:'transform'` lane may
// declare as its `transform_cmd`.
//
// PURE: no I/O, no clock, no DB. This module turns a declared `transform_cmd` string into the exact
// argv list the replay would run, or refuses it with a reason.
//
// WHY A CLOSED GRAMMAR (no shell). The replay (lib/lane-review/transform-replay.js) reproduces a
// lane's change by RE-RUNNING its declared command at the merge-base. That is only a proof if the
// command cannot do arbitrary things: a `;`, a pipe, a `$(…)`, a backtick or a redirect would let a
// lane's marker name a different program than the one this grammar admits, so every shell
// metacharacter is refused up front and the command is run with `shell:false`. See
// `transform-replay.js` for the bounded, no-shell spawn.
//
// GRAMMAR. One or more STEPS joined by ` && ` (space-ampersand-ampersand-space). Each step is split
// on whitespace into an argv, and must be one of:
//   * `node <tool> …args`  — `<tool>` is a repo-relative script on TRANSFORM_TOOLS below;
//   * `git mv <a> <b>`     — exactly two paths.
// Every argument must be REPO-RELATIVE: no absolute path and no `..` segment may appear.

// (determinism census, `packages/ctm/bin/transform-determinism-census.js`):
// a tool is admitted here ONLY if, run twice from the same base in a scratch worktree of this repo
// at HEAD, it produced the IDENTICAL `git write-tree` hash (`identical:true`). Each entry's `evidence`
// names the census run and its two-run tree hash. A tool that differs must NOT be added.
const TRANSFORM_TOOLS = Object.freeze([
  Object.freeze({
    tool: 'tools/split-file.js',
    evidence: 'determinism census 0000-00-00: plan+apply on a large cjs file, two runs identical (tree 0000000000000000000000000000000000000000)',
  }),
  Object.freeze({
    tool: 'tools/generate-doc-index.js',
    evidence: 'determinism census 0000-00-00: --docs-dir <dir> --out <file>, two runs identical (tree 1111111111111111111111111111111111111111)',
  }),
  Object.freeze({
    tool: 'tools/docs-index.js',
    evidence: 'determinism census 0000-00-00: bare run, two runs identical (tree 2222222222222222222222222222222222222222)',
  }),
  Object.freeze({
    tool: 'tools/generate-feature-manifest.js',
    evidence: 'determinism census 0000-00-00: --write --project ctm (a baseline/manifest writer, no network), two runs identical (tree 3333333333333333333333333333333333333333)',
  }),
]);

// The set of admitted tool scripts, for O(1) membership.
const TRANSFORM_TOOL_NAMES = Object.freeze(new Set(TRANSFORM_TOOLS.map((entry) => entry.tool)));

// Every shell metacharacter the grammar refuses: command separators, pipes, redirections, command
// substitution, grouping, globbing, quoting, history expansion and escapes. A backslash is refused
// too (it is a shell escape; the grammar has no need of it). `&` is deliberately ABSENT here because
// ` && ` IS the step separator and must survive the split below -- a leftover `&` is refused by
// `parseTransformCmd` itself, which is where the separator is known (see the comment there).
const SHELL_METACHARACTERS = /[;|<>$`(){}*?~'"\\]/;

/**
 * Is `arg` a forbidden path argument — an absolute path, or one carrying a `..` segment? Checks the
 * whole argument AND, for a `--flag=value` form, the value, so `--out=/etc/x` cannot slip past.
 * PURE.
 * @param {string} arg
 * @returns {string|null} the reason it is refused, or null when it is a safe relative path
 */
function forbiddenPath(arg) {
  const candidates = [arg];
  const eq = arg.indexOf('=');
  if (eq > 0) candidates.push(arg.slice(eq + 1));
  for (const value of candidates) {
    if (!value) continue;
    if (value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value)) return `absolute path not allowed: ${value}`;
    if (value.split('/').includes('..')) return `'..' path segment not allowed: ${value}`;
  }
  return null;
}

/**
 * Validate ONE step's argv. PURE.
 * @param {string[]} argv
 * @returns {string|null} a reason, or null when the step is admitted
 */
function validateStep(argv) {
  const program = argv[0];
  let args;
  if (program === 'node') {
    const tool = argv[1];
    if (!tool) return "a 'node' step needs a tool script";
    if (!TRANSFORM_TOOL_NAMES.has(tool)) {
      return `tool is not on the transform allowlist: ${tool} (allowed: ${TRANSFORM_TOOLS.map((entry) => entry.tool).join(', ')})`;
    }
    args = argv.slice(2);
  } else if (program === 'git' && argv[1] === 'mv') {
    if (argv.length !== 4) return "'git mv' takes exactly two paths";
    args = argv.slice(2);
  } else {
    return `only 'node <tool> …args' or 'git mv <a> <b>' steps are allowed, not '${argv.slice(0, 2).join(' ')}'`;
  }
  for (const arg of args) {
    const reason = forbiddenPath(arg);
    if (reason) return reason;
  }
  return null;
}

/**
 * Parse a declared `transform_cmd` into the argv steps the replay runs. PURE.
 *
 * @param {string} cmd
 * @returns {{ok:true, steps:string[][]} | {ok:false, reason:string}}
 */
function parseTransformCmd(cmd) {
  const raw = typeof cmd === 'string' ? cmd : '';
  const text = raw.trim();
  if (!text) return { ok: false, reason: 'the command is empty' };
  if (/[\n\r]/.test(raw)) return { ok: false, reason: 'the command contains a newline' };
  const metacharacter = SHELL_METACHARACTERS.exec(text);
  if (metacharacter) return { ok: false, reason: `shell metacharacter not allowed: ${metacharacter[0]}` };

  const steps = [];
  for (const rawStep of text.split(' && ')) {
    const argv = rawStep.trim().split(/\s+/).filter((token) => token.length > 0);
    if (!argv.length) return { ok: false, reason: 'an empty step (a doubled " && ")' };
    // THE ONLY `&` THIS GRAMMAR HAS IS THE SEPARATOR. It is not a metacharacter above (a ` && ` must
    // survive the split), so a leftover one — a separator that lost its surrounding space to the trim,
    // a run of three, or a bare `a & b` — is caught here rather than admitted as an inert argument.
    const ampersand = argv.find((token) => token.includes('&'));
    if (ampersand) return { ok: false, reason: `a malformed step separator: '${ampersand}' is not ' && '` };
    const reason = validateStep(argv);
    if (reason) return { ok: false, reason };
    steps.push(argv);
  }
  return { ok: true, steps };
}

/** The allowlist as a plain array of tool names — for a refusal message (the field hint). PURE. */
function transformToolNames() {
  return TRANSFORM_TOOLS.map((entry) => entry.tool);
}

module.exports = {
  TRANSFORM_TOOLS,
  TRANSFORM_TOOL_NAMES,
  parseTransformCmd,
  transformToolNames,
};
