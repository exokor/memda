'use strict';

// Coverage for the v3 delegate skill templates:
// skills/_templates/delegate-worker/templates/{claude,codex}/SKILL.md +
// VERSION. Lives under _templates/, not _bundled/, because
// packages/agent/tests/architecture-boundaries.test.js requires every
// skills/_bundled/<name>/ to be a runnable skill (SKILL.md +
// (run.js OR memda.plugin.json)) -- a templates-only store like this one is
// simplest kept out of _bundled/ entirely rather than special-cased into
// that invariant.
//
// The templates must preserve the ORIGINAL exe skill's normative rule
// bullets "verbatim in spirit" -- per the brief, this test copies the rule
// sentences as fixtures (hermetic: it does NOT read the user's own
// ~/.codex/skills/exe/SKILL.md at test time) rather than diffing against
// that live file, which is explicitly out of scope to modify.
//
// It also proves the required v3 changes actually landed:
//   - no model literal at all: the no-phrase path asks Memda which lane to use; the
//     vendor literals live only in packages/agent/llm/delegate-vendor-default.js
//   - model/route selection is passed through the delegation MCP tools
//   - the fail-closed clause covers model_ambiguous / model_unknown /
//     route_not_servable / codex_home_symlinked and forbids silent
//     substitution or claiming delegation occurred
//   - the terminal-state line for memda_worker_status is present verbatim
//   - the brief file has all six required sections
//   - no env-override or router strings leak into the skill prose
//   - Claude frontmatter carries name/description/user-invocable/argument-hint;
//     Codex frontmatter has name/description only
//   - both name the canonical $ctm:delegate / /ctm:delegate invocation
//
// Also verifies Memda's skill loader (skills/skill-loader.js) never even
// looks at skills/_templates/ (it only enumerates skills/_bundled/), so
// delegate-worker can never surface as a runnable skill, and that the
// "no env override" pin actually bites (negative fixture test).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MEMDA_ROOT = path.join(__dirname, '..');
const TEMPLATE_ROOT = path.join(MEMDA_ROOT, 'skills', '_templates', 'delegate-worker');
const skillInstaller = require('@memda/ctm/lib/coding-cli-skill-installer');
const { workspaceDirectories } = require('../../../tools/lib-repo-layout');

// The template text every test below asserts on. Read straight from the bundled template (the
// installer writes these exact bytes); the test further down proves the REAL installer path
// (planSkillInstall + applySkillInstall) delivers them byte-for-byte into a temp HOME.
function bundledSkillText(agent) {
  return fs.readFileSync(path.join(TEMPLATE_ROOT, 'templates', agent, 'SKILL.md'), 'utf8');
}

async function installAndReadSkill(agent) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'delegate-skill-installed-'));
  try {
    const opts = { homeDir: tempRoot, env: {}, isPrimary: true };
    const plan = await skillInstaller.planSkillInstall(agent, 'delegate', opts);
    await skillInstaller.applySkillInstall(plan, { ...opts, mode: 'user' });
    return fs.readFileSync(plan.targetFile);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

const CLAUDE_SKILL_MD = bundledSkillText('claude');
const CODEX_SKILL_MD = bundledSkillText('codex');

test('the installer writes the bundled template bytes into a temp HOME for both agents', async () => {
  for (const [agent, text] of [['claude', CLAUDE_SKILL_MD], ['codex', CODEX_SKILL_MD]]) {
    const installed = await installAndReadSkill(agent);
    assert.ok(installed.equals(Buffer.from(text, 'utf8')), `${agent}: installed bytes differ from the bundled template`);
  }
});
const VERSION = fs.readFileSync(path.join(TEMPLATE_ROOT, 'VERSION'), 'utf8').trim();

const NO_ENV_OVERRIDE_RE = /ANTHROPIC_BASE_URL|OPENAI_BASE_URL|model_provider\b|ANTHROPIC_AUTH_TOKEN|--model\b/;

// Rule sentences the template rewrite does not call out as
// changing, so it must keep them unchanged.
const UNCHANGED_RULE_FIXTURES = [
  'Read the applicable repository instructions and relevant existing work. For a bug, establish the cause and a reproducible failure before assigning a fix.',
  'Define the smallest change, file ownership, acceptance criteria, and appropriate test scope. Do not redo work that is already complete.',
  'Implement the scoped change and run the relevant focused tests. For a regression, demonstrate the failure before the fix where practical.',
  'Starting a server or proposing a fix is not completion.',
  'Return the changed files, explanation, exact test commands and outcomes, evidence artifacts, and unresolved concerns. Distinguish passed, failed, skipped, and unmeasured checks.',
  'Do not commit, merge, push, deploy, restart shared services, or run aggregate repository gates unless the lead explicitly assigns an authorized action.',
  'This is a subtask, not final task sign-off. The lead owns repository-wide verification; do not independently start duplicate full-suite runs.',
  'Personally read the final diff and relevant surrounding code. Review correctness, simplicity, security, compatibility, and whether the tests exercise the actual failure.',
  'Inspect the evidence, not just the worker\'s summary. A test that never reached its assertion, skipped, or only checked a stub is not proof of the intended behavior.',
  'Review the resulting changes again; retain responsibility for the final decision.',
  'Once the implementation is stable, commit and run `land submit`: the landing queue runs the required aggregate checks and serializes gates, so never start a second gate for the same tip. Never bypass required checks.',
  'If the user requested a commit or integration, use `tl-commit` after review and verification, honoring the requested target such as local `main`. This skill alone does not authorize commits, pushes, deployment, or service restarts.',
  'Sign off only when required work is complete and blocking findings are resolved. Report what changed, what was verified, any material limitations, and the actual integration/deployment state. Do not claim a locally committed fix is live without verifying activation.',
  'only for independent, useful subtasks with clear ownership. Avoid overlapping edits and shared browser artifact directories.',
];

function laneSection(content) {
  const start = content.indexOf('## Lead: choose the lane');
  const end = content.indexOf('## Worker: implement and test');
  assert.ok(start !== -1 && end !== -1 && start < end, 'must have a "choose the lane" section before "implement and test"');
  return content.slice(start, end);
}

const MODEL_LITERAL_RE = /\b(?:sonnet|opus|haiku|fable|terra)\b|\b(?:claude-|gpt-|gemini-|deepseek-|kimi-|glm-|gemma)[a-z0-9.-]*\d/i;

for (const [label, content] of [
  ['claude', CLAUDE_SKILL_MD],
  ['codex', CODEX_SKILL_MD],
]) {
  test(`${label} SKILL.md preserves every unchanged rule bullet from the original exe skill`, () => {
    for (const fixture of UNCHANGED_RULE_FIXTURES) {
      assert.ok(content.includes(fixture), `${label} SKILL.md is missing rule: "${fixture}"`);
    }
  });

  test(`${label} SKILL.md names no model literal and asks Memda which lane to use`, () => {
    assert.doesNotMatch(content, MODEL_LITERAL_RE, `${label} SKILL.md must not carry a model literal`);
    const lane = laneSection(content);
    const agent = label;
    // the no-phrase call omits model/route, names the agent and the implementation profile
    assert.ok(lane.includes(`memda_delegate_implementation({ brief_path, cwd, agent: "${agent}", worker_profile: 'implementation' })\` WITHOUT \`model\` or \`route\``));
    assert.match(lane, /session pick, then the stored default for this agent, then the vendor default/);
    assert.match(lane, /`lane: "native"`/);
    assert.match(lane, /`lane: "routed"`/);
    assert.match(lane, /`result\.model`/);
    assert.match(lane, /`source`/);
    assert.match(lane, /delegate_pref_unresolvable/);
    assert.match(lane, /`pref\.model`/);
    assert.match(lane, /Never fall back to another model silently/);
    assert.match(lane, /stored pick could not be read/);
    assert.match(lane, /`source` is `explicit`/);
    assert.match(lane, /default_route_not_servable[^\n]*`source:'default'`/);
    assert.match(content, /^description:.*No model named → the lead's delegate pick \(session pick, then the stored default, then the vendor default\), resolved by Memda;/m);
  });

  test(`${label} SKILL.md routes through the delegation tools`, () => {
    const agent = label === 'claude' ? 'claude' : 'codex';
    assert.match(content, new RegExp(`memda_delegate_implementation\\(\\{ brief_path, cwd, model: "<phrase>", agent: "${agent}", worker_profile: 'implementation' \\}\\)`));
    assert.match(content, /memda_worker_status/);
    assert.match(content, /memda_resume_worker/);
    assert.match(content, /memda_list_worker_routes\(\{ query \}\)/);
  });

  test(`${label} SKILL.md has the fail-closed clause`, () => {
    assert.match(content, /model_ambiguous/);
    assert.match(content, /model_unknown/);
    assert.match(content, /route_not_servable/);
    assert.match(content, /codex_home_symlinked/);
    assert.match(content, /do not substitute a model silently or claim delegation occurred/);
  });

  test(`${label} SKILL.md has the terminal-state line`, () => {
    assert.match(content, /Terminal states are `report_ready`, `failed`, and `exited`; also stop when `exitCode` is not null/);
  });

  test(`${label} SKILL.md's brief has all six required sections`, () => {
    for (const section of ['**Objective**', '**Files owned**', '**Acceptance criteria**', '**Exact commands to run**', '**Out of scope**', '**Report path**']) {
      assert.ok(content.includes(section), `${label} SKILL.md brief is missing section: ${section}`);
    }
  });

  test(`${label} SKILL.md has no env override or router strings (negative pin)`, () => {
    assert.doesNotMatch(content, NO_ENV_OVERRIDE_RE);
  });

  // Both canonical forms are documented (the Claude form names the Codex one and vice
  // versa), and the bare word survives only in the parenthesised "(or /delegate)" clause the
  // description needs for intent matching.
  test(`${label} SKILL.md names the canonical /ctm:delegate and $ctm:delegate invocations`, () => {
    assert.match(content, /`\/ctm:delegate\b/);
    assert.match(content, /`\$ctm:delegate\b/);
    // the bare word survives only here, and only in this harness's own form
    assert.ok(content.includes(`(or ${label === 'claude' ? '/' : '$'}delegate)`), `${label}: the description keeps the bare form in its parenthesised "(or …)" clause`);
  });
}

test('claude native lane spawns the Agent tool with the model Memda returned', () => {
  assert.match(CLAUDE_SKILL_MD, /Agent tool with `subagent_type: "general-purpose"`, `model: <result\.model>`/);
  assert.match(CLAUDE_SKILL_MD, /`result\.model` is `"inherit"`, omit `model`/);
  assert.match(CLAUDE_SKILL_MD, /`effort: <result\.effort>` only when `result\.effort` is non-empty/);
});

test('codex native lane spawns spawn_agent with the model Memda returned', () => {
  assert.match(CODEX_SKILL_MD, /`spawn_agent` with `model: <result\.model>` \(when `result\.model` is `null`, omit `model`\), `reasoning_effort: <result\.effort>` only when `result\.effort` is non-empty, `fork_turns: "none"`/);
  assert.match(CODEX_SKILL_MD, /wait_agent/);
});

// The
// Codex form names what `spawn_agent` will answer on a launch that refused it, at BOTH native-lane
// sites (the lead's "choose the lane" bullet and the read-only review bullet). The Claude form is
// untouched -- its native lane goes through the Agent tool, which has no such refusal.
const CODEX_NATIVE_SUBAGENTS_OFF_SENTENCE = 'If spawn_agent answers unsupported call, this session was launched with native sub-agents off because the saved pick is a routed worker; use memda_delegate_implementation and never retry the spawn.';

test('the Codex template names the native-subagents-off refusal at both native-lane sites', () => {
  assert.equal(CODEX_SKILL_MD.split(CODEX_NATIVE_SUBAGENTS_OFF_SENTENCE).length - 1, 2,
    'the sentence appears exactly once per native-lane bullet');
  assert.ok(laneSection(CODEX_SKILL_MD).includes(CODEX_NATIVE_SUBAGENTS_OFF_SENTENCE),
    'the "Lead: choose the lane" native bullet carries it');
  const reviewAt = CODEX_SKILL_MD.indexOf('## Lead: read-only review work');
  const waitingAt = CODEX_SKILL_MD.indexOf('## Lead: waiting');
  assert.ok(reviewAt > -1 && waitingAt > reviewAt, 'the review section must be present, before "Lead: waiting"');
  assert.ok(CODEX_SKILL_MD.slice(reviewAt, waitingAt).includes(CODEX_NATIVE_SUBAGENTS_OFF_SENTENCE),
    'the read-only review native bullet carries it');
});

test('the Claude form of the skill is unchanged (no native-subagents-off sentence)', () => {
  assert.ok(!CLAUDE_SKILL_MD.includes(CODEX_NATIVE_SUBAGENTS_OFF_SENTENCE),
    'the Claude template must not carry the Codex spawn_agent refusal text');
});

// The canonical
// invocation is the namespaced one -- /ctm:delegate in Claude Code, $ctm:delegate in Codex. The bare
// /delegate survives only inside the description's parenthesised "(or /delegate)" clause (that clause
// is what keeps intent matching firing); it is never the invocation line.
test('claude invocation syntax', () => {
  assert.match(CLAUDE_SKILL_MD, /`\/ctm:delegate \[model phrase\] <task>`/);
  assert.doesNotMatch(CLAUDE_SKILL_MD, /`\/delegate \[model phrase\] <task>`/, 'the pre-rename bare invocation line must be gone');
});

test('codex invocation syntax', () => {
  assert.match(CODEX_SKILL_MD, /`\$ctm:delegate \[model phrase\] <task>`/);
  assert.doesNotMatch(CODEX_SKILL_MD, /`\$delegate \[model phrase\] <task>`/, 'the pre-rename bare invocation line must be gone');
});

test('claude frontmatter: name, description, user-invocable: true, argument-hint', () => {
  assert.match(CLAUDE_SKILL_MD, /^---\nname: delegate\n/);
  assert.match(CLAUDE_SKILL_MD, /description:.+\n/);
  assert.match(CLAUDE_SKILL_MD, /user-invocable:\s*true/);
  assert.match(CLAUDE_SKILL_MD, /argument-hint:/);
});

test('codex frontmatter matches the existing file\'s shape: name + description only, no user-invocable/argument-hint keys', () => {
  assert.match(CODEX_SKILL_MD, /^---\nname: delegate\n/);
  assert.match(CODEX_SKILL_MD, /description:.+\n/);
  assert.doesNotMatch(CODEX_SKILL_MD, /user-invocable/);
  assert.doesNotMatch(CODEX_SKILL_MD, /argument-hint/);
});

// Every managed skill ships as a plugin skill, and a plugin skill answers to its BARE name (the dir
// name == the frontmatter name, per the Agent Skills spec). So the invocation form written in a
// template's own prose must be that name: text that tells the reader `/super-agent` while the skill is
// named `sa` resolves to nothing. This pins all three skills (delegate, fleet-sync, sa), not just
// delegate, and fails on the pre-rename forms.
//
// Moved the canonical
// form one namespace out for the two skills the `ctm` plugin ships: /ctm:sa and /ctm:delegate in
// Claude Code, $ctm:sa and $ctm:delegate in Codex -- a plugin skill is addressed as
// `<plugin>:<name>`, so the bare name is the one that can be shadowed by a user copy. fleet-sync left
// the plugin and is a tracked tools-repo skill, where bare /fleet-sync / $fleet-sync is
// correct. The bare word may still appear in a description's parenthesised "(or /delegate)" clause for
// intent matching.

const MANAGED_TEMPLATES_ROOT = path.join(MEMDA_ROOT, 'skills', '_templates');

// dir -> the namespace its canonical invocation carries ('' = the bare name is canonical).
const CANONICAL_NAMESPACE = Object.freeze({
  'delegate-worker': 'ctm:',
  'super-agent': 'ctm:',
  'fleet-sync': '',
});

/** The frontmatter `name:` of one SKILL.md. */
function frontmatterNameOf(text) {
  const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  assert.ok(block, 'SKILL.md starts with a YAML frontmatter block');
  const line = /^name:[ \t]*(.+?)[ \t]*$/m.exec(block[1]);
  assert.ok(line, 'frontmatter carries a name:');
  return line[1];
}

test('every template invokes its skill by its own frontmatter name, never the old one', () => {
  const dirs = fs.readdirSync(MANAGED_TEMPLATES_ROOT, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(MANAGED_TEMPLATES_ROOT, entry.name, 'templates')))
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(dirs, ['delegate-worker', 'fleet-sync', 'super-agent'], 'every template store that ships a templates/ folder is checked here');

  for (const dir of dirs) {
    const namespace = CANONICAL_NAMESPACE[dir];
    assert.notEqual(namespace, undefined, `${dir}: every template store checked here must declare its canonical namespace`);
    for (const agent of ['claude', 'codex']) {
      const text = fs.readFileSync(path.join(MANAGED_TEMPLATES_ROOT, dir, 'templates', agent, 'SKILL.md'), 'utf8');
      const name = frontmatterNameOf(text);
      const canonical = `${namespace}${name}`;
      const invocation = agent === 'claude' ? `\`/${canonical}` : `\`$${canonical}`;
      const bare = agent === 'claude' ? `\`/${name}` : `\`$${name}`;
      assert.ok(text.includes(invocation), `${dir}/${agent}: the text must invoke the skill as ${invocation}`);
      if (namespace !== '') {
        assert.ok(!text.includes(bare), `${dir}/${agent}: the pre-rename bare ${bare}\` invocation must be gone`);
      }
      assert.ok(!text.includes('`/super-agent'), `${dir}/${agent}: the pre-rename \`/super-agent\` invocation must be gone`);
      assert.ok(!text.includes('`$super-agent'), `${dir}/${agent}: the pre-rename \`$super-agent\` invocation must be gone`);
    }
  }
});

test('super-agent ships as the skill `sa`, with the bare and namespaced forms in both harnesses', () => {
  for (const agent of ['claude', 'codex']) {
    const text = fs.readFileSync(path.join(MANAGED_TEMPLATES_ROOT, 'super-agent', 'templates', agent, 'SKILL.md'), 'utf8');
    assert.equal(frontmatterNameOf(text), 'sa', `${agent}: the renamed skill is \`sa\``);
    assert.match(text, /^description: Super Agent \(sa\) — run a program: /m,
      `${agent}: the description opens "Super Agent (sa) — run a program: " (search still finds it)`);
    assert.ok(text.includes(agent === 'claude' ? '`/ctm:sa`' : '`$ctm:sa`'), `${agent}: the namespaced fallback form is documented`);
    assert.ok(text.includes('## Names'), `${agent}: the worker-title "Names" section is present`);
    // (retire-program-slug): a program is named by the sa session's own title, so no prompt
    // may offer a program slug — neither in the argument hint nor as a sentence asking the model to
    // pick one — and the promote heading takes no `<slug>`.
    const invocation = agent === 'claude' ? '/ctm:sa' : '$ctm:sa';
    assert.ok(!text.includes('[slug]'), `${agent}: no [slug] in the argument hint or the invocation line`);
    assert.ok(!text.includes('program slug'), `${agent}: no sentence tells the model to pick or pass a program slug`);
    assert.ok(text.includes(`## Promote (\`${invocation}\`)`),
      `${agent}: the promote heading is \`## Promote (${invocation})\` with no <slug>`);
    // The owner typing the invocation IS the go, so no
    // promote step may ask for a charter confirmation, and no template may name the dead
    // "Make super agent" menu pick (no such menu exists).
    assert.ok(!text.includes('confirmation question'),
      `${agent}: no promote step asks a charter confirmation question`);
    assert.ok(!text.includes('Wait for the yes'),
      `${agent}: no promote step waits for a confirming yes`);
    assert.ok(!text.includes('Make super agent'),
      `${agent}: no template names the nonexistent "Make super agent" menu pick`);
    assert.ok(text.includes('is the go'),
      `${agent}: the promote text says the owner's invocation is the go`);
    assert.ok(text.includes('never ask them to confirm'),
      `${agent}: the promote text forbids asking the owner to confirm`);
    // (program-rows-cross-machine-and-em-priorities): the EM may implement but is strongly
    // discouraged, and it prioritises the owner's items with a one-question ask rule. The
    // old absolute "You do not implement" pin is gone -- the prompt no longer says that. Sentences wrap
    // across line breaks, so the multi-word pins are regexes with \s+.
    assert.ok(text.includes('strongly discouraged'),
      `${agent}: the EM prompt discourages doing the work itself`);
    assert.ok(text.includes('## Priorities'),
      `${agent}: the EM prompt carries the Priorities section`);
    assert.match(text, /Sequencing and reordering are yours to decide —\s+never ask the owner for permission to proceed/,
      `${agent}: sequencing is the EM's own decision, not an owner question (sa-ask-autonomy Priorities tightening)`);
    assert.match(text, /Ask ONE question only when two\s+orders are both reasonable AND the choice changes an outcome/,
      `${agent}: an unclear order is one owner question naming the options`);
    assert.ok(!text.includes('You do not implement'),
      `${agent}: the EM prompt no longer says it does not implement`);
  }
});

// Sa 2.0.7 tells the EM the ONE channel
// each way -- EM→lane is memda_program_lane_message, lane→EM is memda_program_report -- and names the
// read tools (memda_program_board / memda_get_session) that replace a provider's own thread tools.
// Both harness templates carry the same bullet verbatim; the version pin is what the hash manifest
// records, so an edit without a VERSION bump fails the released-sha256 ratchet below.
test('both sa templates carry the "One channel each way" bullet and VERSION is 2.24.0', () => {
  const version = fs.readFileSync(path.join(MANAGED_TEMPLATES_ROOT, 'super-agent', 'VERSION'), 'utf8').trim();
  assert.equal(version, '2.25.0', 'the sa skill VERSION is 2.25.0');
  for (const agent of ['claude', 'codex']) {
    const text = fs.readFileSync(path.join(MANAGED_TEMPLATES_ROOT, 'super-agent', 'templates', agent, 'SKILL.md'), 'utf8');
    assert.match(text, /One channel each way/, `${agent}: the EM is told there is one channel each way`);
    assert.match(text, /memda_get_session/, `${agent}: the EM is told how to read a lane`);
    assert.match(text, /^## Questions to the owner$/m, `${agent}: the EM records and restates owner questions`);
    assert.match(text, /memda_owner_question_open/, `${agent}: the EM opens an owner question through the tool`);
  }
});

// A finding travels with its source. Both
// sa forms carry the "Findings travel with their source" bullet right after the "One channel each way"
// bullet, and both delegate forms carry the one-sentence rule appended to the brief-file paragraph.
// The sa bullet wraps across lines, so the comparison is on whitespace-normalized text; every other
// character is the doc's.
const FINDINGS_SOURCE_BULLET = '- **Findings travel with their source.** A brief or a lane message states a finding together with where it came from and how its check ended; it never offers an unchecked finding as an example of what to write. A lane\'s report keeps the scope of a negative finding ("not found in <where>").';
const BRIEF_FINDING_SENTENCE = 'State a finding in a brief only with its source; never give an unchecked finding as an example of the output you want.';

test('all four skill templates carry their verification-vocabulary sentence', () => {
  for (const agent of ['claude', 'codex']) {
    const sa = fs.readFileSync(path.join(MANAGED_TEMPLATES_ROOT, 'super-agent', 'templates', agent, 'SKILL.md'), 'utf8')
      .replace(/\s+/g, ' ');
    assert.ok(sa.includes(FINDINGS_SOURCE_BULLET),
      `super-agent/${agent}: the "Findings travel with their source" bullet is missing`);
    assert.ok(sa.indexOf(FINDINGS_SOURCE_BULLET) > sa.indexOf('**One channel each way.**'),
      `super-agent/${agent}: the bullet must follow the "One channel each way" bullet`);

    const delegate = fs.readFileSync(path.join(MANAGED_TEMPLATES_ROOT, 'delegate-worker', 'templates', agent, 'SKILL.md'), 'utf8')
      .replace(/\s+/g, ' ');
    assert.ok(delegate.includes(BRIEF_FINDING_SENTENCE),
      `delegate-worker/${agent}: the brief-file source rule is missing`);
    assert.ok(delegate.includes(`do not append a hard-coded path or render it a second time. ${BRIEF_FINDING_SENTENCE}`),
      `delegate-worker/${agent}: the rule is appended to the end of the "write the brief file" paragraph`);
  }
});

// sa 2.6.2 (the landing-queue program): the skill ships to every CTM user, so its submit rule follows the
// repo's own landing rule instead of always demanding "a green gate" -- which sent TLs into multi-hour
// full gates on repos whose queue verifies after merge.
test('sa 2.6.2: both sa templates integrate the way the repo says, never "a green gate"', () => {
  for (const agent of ['claude', 'codex']) {
    const text = fs.readFileSync(path.join(MANAGED_TEMPLATES_ROOT, 'super-agent', 'templates', agent, 'SKILL.md'), 'utf8');
    const normalized = text.replace(/\s+/g, ' ');
    assert.ok(!normalized.includes('a green gate'), `${agent}: the one-size "a green gate" rule is gone`);
    assert.ok(normalized.includes('**Integrate the way the repo says.**'), `${agent}: the rule defers to the repo`);
    assert.ok(normalized.includes('<!-- land:begin -->'), `${agent}: the CTM landing block is named as the first source`);
    assert.match(normalized, /CONTRIBUTING/, `${agent}: a repo without CTM landing still has its own contributing rule`);
    assert.match(normalized, /verifies after merge, do not run an extra full gate first; fix forward/,
      `${agent}: a post-merge-verified queue needs no extra pre-submit full gate`);
    assert.match(normalized, /requires a gate before merge: run exactly that gate/, `${agent}: a pre-merge gate repo runs exactly its gate`);
    assert.match(normalized, /Never ask the owner to approve skipping hooks/, `${agent}: hooks are never skipped on request`);
  }
});

// Both sa templates carry the lane-lifecycle text VERBATIM. An earlier change replaced the "parked" mechanism with the close the lane
// tool performs (lane_end closes the session; lane_resume relaunches it), so the pin below
// is the rule: end a delivered lane at once, lane_end closes its session while Recent Sessions keeps
// it, lane_resume reopens it with its full history, and the lane_ready_open nudge is named.
const LANE_CLOSE_TEXT = '**End a lane as soon as its work is delivered** (landed or handed in) and nothing is pending for it — never keep a finished lane open "in case". `memda_program_lane_end` closes its session: it leaves Active Sessions and Recent Sessions keeps it, and lane_resume reopens it with its full history (it relaunches the same session), so ending a lane costs you nothing. Pass keep_session: true only when you will message that lane again within the hour. Close what you are not using (close idle sessions and reopen them later if you need them again). A lane is in use only while it is working on a task you gave it or you expect its report within the hour. When the `program.ledger` push lists a lane as needing you — a `ready_open` lane, an unacked correction, a stalled one — decide in that turn: end it, or give it its next task. If you asked a stalled lane to report and it has not reported 30 minutes later, end it with `memda_program_lane_end` (outcome stopped, the reason naming what is unfinished); `lane_resume` reopens it with its history. Never close a lane through the session-cleanup endpoint — `memda_program_lane_end` is how a lane is closed. A lane cannot be pinned: the owner pins the program.';

// Both sa templates carry the DIALOG paragraph
// VERBATIM, right after the stalled-lane rule above. It is the EM half: read the excerpt, answer
// the dialog it understands with `memda_program_lane_key`, never send esc at a prompt it does not
// understand, and ask the owner ONE question otherwise — CTM asks the owner itself after 15 minutes.
// As in the lane-lifecycle pin above, the prose wraps across lines, so the comparison is on
// whitespace-normalized text (the repo's rule for multi-line pins); every other character is the doc's.
const LANE_DIALOG_OWNER_TEXT = '- **A lane blocked on a dialog is waiting on a key, not working.** Read its excerpt. If you understand the dialog and the answer is safe (a notice to continue, a choice your brief already decides), answer it with `memda_program_lane_key`. Never send esc or a "no" on a prompt you do not understand. Otherwise ask the owner ONE question with the excerpt and the keys you could send. CTM asks the owner itself after 15 minutes.';

test('both sa templates carry the blocked-dialog paragraph verbatim, after the stalled-lane rule', () => {
  for (const agent of ['claude', 'codex']) {
    const text = fs.readFileSync(path.join(MANAGED_TEMPLATES_ROOT, 'super-agent', 'templates', agent, 'SKILL.md'), 'utf8');
    const normalized = text.replace(/\s+/g, ' ');
    assert.ok(normalized.includes(LANE_DIALOG_OWNER_TEXT),
      `${agent}: the blocked-dialog paragraph must be present verbatim (whitespace-normalized)`);
    assert.match(normalized, /memda_program_lane_key/, `${agent}: the EM answers a dialog through the key door`);
    assert.match(normalized, /CTM asks the owner itself after 15 minutes/, `${agent}: the owner fallback's 15 minutes are named`);
    // "after the stalled-lane rule": the paragraph sits inside the same bullet list, before End the program.
    const dialogAt = normalized.indexOf(LANE_DIALOG_OWNER_TEXT);
    assert.ok(normalized.indexOf('Close what you are not using') < dialogAt,
      `${agent}: the dialog paragraph follows the stalled-lane rule`);
    assert.ok(dialogAt < normalized.indexOf('- **End the program**'),
      `${agent}: the dialog paragraph precedes the End-the-program bullet`);
  }
});

test('both sa templates carry the lane-lifecycle text verbatim and drop the park/bookkeeping claims', () => {
  for (const agent of ['claude', 'codex']) {
    const text = fs.readFileSync(path.join(MANAGED_TEMPLATES_ROOT, 'super-agent', 'templates', agent, 'SKILL.md'), 'utf8');
    // The prose wraps across lines, so compare on whitespace-normalized text (the repo's rule for
    // multi-line pins) -- every other character is the doc's, verbatim.
    const normalized = text.replace(/\s+/g, ' ');
    assert.ok(normalized.includes(LANE_CLOSE_TEXT), `${agent}: the lane-lifecycle text must be present verbatim (whitespace-normalized)`);
    assert.ok(normalized.includes('**Answer lanes** with `memda_program_lane_message`'), `${agent}: the "Answer lanes" half of the bullet is kept`);
    assert.ok(!text.includes('it does not kill the session'), `${agent}: the earlier "does not kill the session" claim is gone`);
    assert.ok(!text.includes('(bookkeeping'), `${agent}: the earlier "(bookkeeping" wording is gone`);
    assert.match(text, /memda_program_lane_resume/, `${agent}: the resume door is named in the skill text`);
    // Each clause explicitly (so a rewrite that drops one fails here by name).
    // Timing rule (the ``**`` emphasis capitalizes the leading verb, so match case-insensitively).
    assert.match(normalized, /end a lane as soon as its work is delivered/i, `${agent}: the timing rule for ending a delivered lane`);
    assert.match(normalized, /closes its session/, `${agent}: says lane_end closes the session`);
    assert.match(normalized, /leaves Active Sessions/, `${agent}: says where the session goes`);
    assert.match(normalized, /Recent Sessions keeps it/, `${agent}: says the transcript is kept`);
    assert.match(normalized, /lane_resume reopens it with its full history/, `${agent}: says resume brings the history back`);
    assert.match(normalized, /program\.ledger/, `${agent}: names the ledger push (an earlier change retired the lane_ready_open/idle_done alerts)`);
    assert.match(normalized, /ready_open/, `${agent}: names the ready-open ledger reason`);
    assert.match(normalized, /session-cleanup endpoint/, `${agent}: points away from the cleanup endpoint`);
    assert.ok(!normalized.includes('parked'), `${agent}: the earlier "parked" mechanism is gone from the bullet`);
  }
});

// The sa skill defines lane-sized work and turns a work skill invoked in the EM session into a lane.
// The incident: an EM invoked /design-doc and /ctm:delegate in its own session, wrote and committed the
// design doc itself, then led 7 work packages' workers (26 delegate calls, 0 lane_create). The rule
// pins the definition, the redirect, the owner-only exception and the review-worker carve-out in BOTH
// harnesses; the opening paragraph must point at the section.
test('both sa templates carry the "Lane-sized work" rules and the opening paragraph points to them', () => {
  for (const agent of ['claude', 'codex']) {
    const text = fs.readFileSync(path.join(MANAGED_TEMPLATES_ROOT, 'super-agent', 'templates', agent, 'SKILL.md'), 'utf8');
    // The definition itself.
    assert.match(text, /## Lane-sized work/, `${agent}: the section exists (sa-em-lane-work-guard)`);
    assert.match(text, /\*\*Lane-sized\*\* means any of: more than one work package; anything that commits, lands or pushes; a\s+design doc plus its implementation; a review, report or document lane that works outside git; or more\s+than about 30 minutes of work\./,
      `${agent}: defines lane-sized work`);
    // A work skill in the EM session becomes a lane carrying the owner's words verbatim.
    assert.match(text, /When the owner invokes a work skill in this session/,
      `${agent}: names the work-skill trigger`);
    assert.match(text, /carries the owner's words and the skill invocation verbatim/,
      `${agent}: keeps the owner's words and the skill invocation verbatim`);
    assert.match(text, /memda_program_lane_create/, `${agent}: routes to a lane`);
    // Only the owner's own words (or the lane_create refusal answer) allow it here.
    assert.match(text, /A "Here" is valid for four reasons only:\*\* the owner said so in words/,
      `${agent}: gates doing it here on the owner's words`);
    // read-only review workers stay the EM's own tools.
    assert.match(text, /Read-only `review` workers \(census, research, review\) stay yours/,
      `${agent}: keeps read-only review workers with the EM`);
    // The opening paragraph points at the section.
    assert.match(text, /lane-sized work goes to a lane\s+\(see Lane-sized work\)/,
      `${agent}: the opening paragraph points at the Lane-sized work section (sa-em-lane-work-guard)`);
    // The section sits above "## Names" (near the top), as the layout requires.
    assert.ok(text.indexOf('## Lane-sized work') < text.indexOf('## Names'),
      `${agent}: the Lane-sized work section precedes ## Names`);
  }
});

// The sa skill tells the writer what CTM now renders for it — it must not hand-write "From …" or its own
// "not owner approval" line, quote the owner by ruling id, read a ruling's "said to" line before
// treating it as its own, file a ruling with its own `context`, and answer an unreadable message with
// the `declined` / `not_understood` reply. Both harness templates carry the section.
test('both sa templates carry the "Messages to other sessions" section', () => {
  for (const agent of ['claude', 'codex']) {
    const text = fs.readFileSync(path.join(MANAGED_TEMPLATES_ROOT, 'super-agent', 'templates', agent, 'SKILL.md'), 'utf8');
    assert.match(text, /## Messages to other sessions/,
      `${agent}: the section exists (cross-session-message-envelope)`);
    assert.match(text, /said to/,
      `${agent}: a ruling is checked by its "said to" line`);
    assert.match(text, /not_understood/,
      `${agent}: an unreadable message is answered with reason "not_understood"`);
    // The section sits after "## Lane-sized work" and before "## Names", as the layout requires.
    assert.ok(text.indexOf('## Messages to other sessions') > text.indexOf('## Lane-sized work')
      && text.indexOf('## Messages to other sessions') < text.indexOf('## Names'),
      `${agent}: the Messages to other sessions section sits between Lane-sized work and Names`);
  }
});

// Delegate continuation and quota-safe reporting contract; caller door bumped
// the contract to 4.1.0 (parent_agent_session_id removed from the documented arguments,
// the three refusal codes added); 4.2.0 waits on a held route instead of asking (worker-admission-no-cap);
// codex-delegate caller-bearer bumped it to 4.3.0 (the two proxy refusal causes with their
// next steps added to the caller-door bullet); delegated-worker-stop-verb bumped it to 4.4.0
// ("## Files owned" is parsed into owned paths; the stop verb and the ratchet rule in the Worker text).
// worker-lease-resume-no-charge-headroom-truth bumped it to 4.5.0 (a resume never uses a lease);
// routed-worker-visibility-and-review-workers bumped it to 4.6.0 (read-only `review` workers);
// session-stops-mid-job bumped it to 4.7.0 (a non-terminal wake says to re-issue the wait);
// local-landing-queue bumped it to 4.8.0 (integration is `land submit`; a worker submits only
// when its brief says so); codex-delegate-config-parse-caller-door bumped it to 4.9.0
// (a returned error code is a refusal, not unavailability — never a native substitution), and
// codex-native-subagent-pick-enforcement to 4.10.0 (the Codex template names the
// `unsupported call` refusal a routed launch produces at both native-lane sites),
// super-agent-em-programs to 4.11.0 (the Claude template keys waiting on `lead_wake`), and
// proxy-unauthenticated-holder-and-delegate-fallback to 4.12.0 (a proxy hold: wait, retry once,
// fall back). ctm-skills-default-on to 4.13.0 (both forms name the canonical /ctm:delegate and
// $ctm:delegate invocation instead of the bare one). lead-delegation-default to 4.14.0 (both
// forms carry the ONE lead contract verbatim and the conflicting sentences are gone). 4.15.0
// changes BOTH forms: a resume may replace the
// worker's owned paths, an "attention" wake means the worker hit a wall, and a provisional
// report_ready is not terminal.
// 4.17.0 takes a native worker's report from report_text instead of
// reading the report file.
// 4.16.0 adds one sentence to BOTH forms: a brief states a finding only
// with its source.
// 4.18.0 rewords the caller_unresolved next step in BOTH forms:
// a lead no longer has to be CTM-launched — any local Claude Code / Codex session can delegate through
// the Memda MCP stdio proxy, and it never passes its own identity (the proxy supplies it).
test('VERSION is semver 4.21.0', () => {
  assert.equal(VERSION, '4.21.0');
  assert.match(VERSION, /^\d+\.\d+\.\d+$/);
});

// Both templates
// teach the three new facts -- a resume replaces the owned paths (a
// file named only in the message is not writable, and the answer echoes what the worker may edit),
// an "attention" wake means the worker hit a wall, and a report_ready that is provisional is not
// terminal. The prose wraps across lines, so compare on whitespace-normalized text.
const AC_4A_SENTENCE = 'To let a resumed worker edit more (or other) files, pass `owned_paths` with the complete list; a file named only in the message is not writable, and the answer\'s `owned_paths` shows what the worker may edit.';
const AC_4B_SENTENCE = '`woke_on: "attention"` (or a one-line attention notice for a hook-woken lead) means the worker hit a wall, usually an edit outside its owned files; read `memda_worker_status`, then either stop it and resume with `owned_paths`, or let it finish.';
const AC_4C_SENTENCE = 'A `report_ready` with `report_provisional: true` is not terminal — the worker is still running.';

test('both templates carry the owned_paths, attention-wake and provisional-report sentences', () => {
  for (const [label, skillMd] of [['claude', CLAUDE_SKILL_MD], ['codex', CODEX_SKILL_MD]]) {
    const normalized = skillMd.replace(/\s+/g, ' ');
    for (const [ac, sentence] of [['owned_paths', AC_4A_SENTENCE], ['attention-wake', AC_4B_SENTENCE], ['provisional-report', AC_4C_SENTENCE]]) {
      assert.ok(normalized.includes(sentence), `${label}: the ${ac} sentence must be present verbatim (whitespace-normalized)`);
    }
  }
});

// ---- The skill carries the Codex lessons -------------------------------
// The four texts the brief pins verbatim, the forbidden stale budget wording, and the
// whole-task lease sentence that replaces it.
test('both templates carry the shared-workspace, disjoint-files, whole-set wait and next_step texts verbatim', () => {
  // Re-pointed the first bullet: "decide the step you will do yourself right now" is gone
  // The disjoint-files bullet is unchanged.
  const LEAD_ESTABLISH = [
    'While a worker is live, wait on it or do lead work only; put further work into a resume message or a disjoint brief. Never edit the files a live worker owns.',
    'Give each worker a disjoint set of owned files; two workers never own the same file.',
  ];
  const WHOLE_SET_WAIT = 'While workers run, do non-overlapping work. When you are blocked, call `memda_worker_wait({})` with no id: it waits for all of your workers at once, in stretches of minutes, and returns as soon as one finishes or starts a new run. `woke_on: "user_input"` means your user just spoke — answer them before waiting again. Until every worker is terminal, re-issue the wait after any non-terminal wake (`timeout`, `advisory`, `generation`, `user_input` once you have answered your user); the result\'s `lead_next_step` says so. Ending your turn with a live worker and no wait in flight leaves you idle until your user types.';
  const NEXT_STEP_BULLET = 'On `failed`, follow `failure.next_step`; it is written for the exact failure. `budget` means the proxy stopped the worker at a limit of its lease (`failure.budget` names the kind, the task total used, and the lease). The lease renews in place while the worker makes verifiable progress, up to 8 leases for the whole task, resumes included; never ask the user for more below that. A resume never uses a lease: it is accepted while `lease.headroom_requests` in `memda_worker_status` is above zero. Only a 409 `task_lease_ceiling` refusal means the helper reached its emergency cap: tell the user in one plain sentence what it is doing, what it finished and what it cost (`spend_usd`), ask whether to keep it running, and pass `extra_leases` only on their yes. Never switch models because of a budget stop.';
  // The Claude
  // form adds the one wake-contract exception -- a `lead_wake: "hook"` result means the worker-watch
  // hook will wake this lead, so it ends its turn instead of parking. The Codex form is unchanged
  // (a Codex lead has no asyncRewake hook; its wait IS the wake).
  const WHOLE_SET_WAIT_EXCEPTION = ' A result carrying `lead_wake: "hook"` is the exception: end your turn instead — CTM wakes you once per finished worker.';
  const WHOLE_SET_WAIT_BY_AGENT = { claude: `${WHOLE_SET_WAIT}${WHOLE_SET_WAIT_EXCEPTION}`, codex: WHOLE_SET_WAIT };
  for (const [agent, skillMd] of [['claude', CLAUDE_SKILL_MD], ['codex', CODEX_SKILL_MD]]) {
    for (const bullet of LEAD_ESTABLISH) assert.ok(skillMd.includes(`- ${bullet}`), `must contain verbatim: ${bullet}`);
    assert.ok(skillMd.includes(`- ${WHOLE_SET_WAIT_BY_AGENT[agent]}`), `${agent}: the whole-set wait bullet must be verbatim and first in the wait section`);
    assert.ok(skillMd.includes(`- ${NEXT_STEP_BULLET}`), 'the failure.next_step bullet must be verbatim');
    assert.ok(skillMd.includes('- Routed lane: never sleep-loop on the report file'), 'the old routed-lane bullet keeps its remaining sentences');
    assert.doesNotMatch(skillMd, /×2, then ×4|calibrat|max_turns to raise/, 'stale budget wording must be gone');
    assert.match(skillMd, /whole task/, 'the lease sentence must say the ×4 limit covers the whole task');
    assert.doesNotMatch(skillMd, /A resume starts a fresh lease/, 'the earlier resume wording must be gone');
    assert.doesNotMatch(skillMd, /uses one lease/, 'the per-resume lease charge wording must be gone');
    assert.match(skillMd, /A resume never uses a lease/, 'the resume-never-charges-a-lease sentence must still be there');
  }
});

// The block tells a lead to
// park on memda_worker_wait with NO wait_ms -- the wait itself wakes on a finished, failed,
// resumed or stuck worker, on a question, and when the user types -- and never to chop the wait
// into sleep-and-check cells. Inserted right after the read-only review section, in both agents.
const LEAD_WAITING_BLOCK = [
  '## Lead: waiting',
  '- Wait on workers with memda_worker_wait and omit wait_ms. It wakes on a finished, failed, resumed or stuck worker,',
  '  on a question, and when your user types. Do not sleep-and-check and do not wrap it in a script with a short yield.',
].join('\n');

// The wake
// contract is keyed on the RESULT FIELD, and only the Claude form carries it -- a Claude lead whose
// machine has the worker-watch hook installed is told to end its turn (`lead_wake: "hook"`); a Codex
// lead keeps its wait (there is no asyncRewake hook on that harness), so the Codex text is unchanged.
const LEAD_WAKE_BULLET = [
  '- If a delegate or resume result says `lead_wake: "hook"`, end your turn after delegating — you are woken once per',
  '  finished worker; otherwise wait with memda_worker_wait and omit wait_ms.',
].join('\n');
const LEAD_WAITING_BLOCK_BY_AGENT = {
  claude: `${LEAD_WAITING_BLOCK}\n${LEAD_WAKE_BULLET}`,
  codex: LEAD_WAITING_BLOCK,
};

// The templates carry ONE pointer
// line -- the rule itself is never copied into the skill; it arrives in Memda's MCP instructions
// at connect, gated by the lead harness's `explore` cell (mcp-protocol-contract.js
// EXPLORE_GUIDANCE/buildServerInstructions). The pointer sits with the other lead-posture lines,
// directly after the "Lead: waiting" block.
const EXPLORE_POINTER_LINE = '- The exploration hand-off rule (write a four-field brief before the third read; hand it to a review worker) arrives in Memda\'s MCP instructions at connect; follow it when present.';

test('both templates and both installed skills carry the "Lead: waiting" block verbatim', async () => {
  for (const [agent, text] of [['claude', CLAUDE_SKILL_MD], ['codex', CODEX_SKILL_MD]]) {
    assert.equal(text.split('## Lead: waiting').length - 1, 1, `${agent}: exactly one waiting section`);
    assert.ok(text.includes(LEAD_WAITING_BLOCK_BY_AGENT[agent]), `${agent}: the block must be verbatim`);

    // Immediately after the read-only review section, still ahead of the worker section.
    const reviewAt = text.indexOf('## Lead: read-only review work');
    const workerAt = text.indexOf('## Worker: implement and test');
    assert.ok(reviewAt > -1 && workerAt > reviewAt, `${agent}: the two sections must both be present, in order`);
    assert.ok(
      text.slice(reviewAt, workerAt).trimEnd().endsWith(`${LEAD_WAITING_BLOCK_BY_AGENT[agent]}\n${EXPLORE_POINTER_LINE}`),
      `${agent}: the waiting block must sit immediately after the review-work section, with only the exploration pointer below it`,
    );

    // ...and the bytes the installer actually writes carry it too.
    const installed = (await installAndReadSkill(agent)).toString('utf8');
    assert.ok(installed.includes(LEAD_WAITING_BLOCK_BY_AGENT[agent]), `${agent}: installed skill is missing the block`);
  }
});

// The Claude form teaches the wake contract; the Codex form is untouched, and
// the sentence is keyed on the RESULT FIELD (`lead_wake`), never on the harness name.
test('the Claude template carries the lead_wake contract, the Codex template is unchanged', async () => {
  assert.ok(CLAUDE_SKILL_MD.includes(LEAD_WAKE_BULLET), 'claude: the waiting block carries the lead_wake bullet verbatim');
  assert.equal(CLAUDE_SKILL_MD.split('lead_wake').length - 1, 2,
    'claude: the field is named exactly twice -- in the waiting block and in the whole-set wait bullet');
  assert.match(CLAUDE_SKILL_MD, /If a delegate or resume result says `lead_wake: "hook"`, end your turn after delegating/);
  assert.doesNotMatch(CODEX_SKILL_MD, /lead_wake/, 'codex: the template text must not change (no hook wake on that harness)');
  assert.equal(CODEX_SKILL_MD, bundledSkillText('codex'), 'codex: sanity -- the fixture is the bundled template');
  // ...and the installed bytes carry the bullet too.
  const installed = (await installAndReadSkill('claude')).toString('utf8');
  assert.ok(installed.includes(LEAD_WAKE_BULLET), 'installed claude skill is missing the lead_wake bullet');
});

// The pointer line is the ONLY exploration text in the skill -- the rule's body
// must never be duplicated here (it lives in the MCP instructions, where the cell can switch it).
test('both templates and both installed skills carry the exploration hand-off pointer line', async () => {
  for (const [agent, text] of [['claude', CLAUDE_SKILL_MD], ['codex', CODEX_SKILL_MD]]) {
    assert.ok(text.includes(EXPLORE_POINTER_LINE), `${agent}: the pointer line must be present verbatim`);
    assert.equal(text.split('exploration hand-off').length - 1, 1, `${agent}: exactly one exploration pointer`);
    // The block's own text is never copied into the templates.
    for (const leaked of ['## Lead: exploration hand-off', 'Stop when: <the condition that answers the question>', 'Known so far: <facts you already have, with file:line>']) {
      assert.ok(!text.includes(leaked), `${agent}: the MCP instruction body must not be duplicated in the skill (${leaked})`);
    }

    const installed = (await installAndReadSkill(agent)).toString('utf8');
    assert.ok(installed.includes(EXPLORE_POINTER_LINE), `${agent}: installed skill is missing the pointer line`);
  }
});

// The server says when to poll; budget failures are resumable once; execution_profile is reported.
test('installed delegate skills carry the poll_after_ms, budget, execution_profile and brief-400 sentences', () => {
  // 4.14.2: a Claude lead is woken by the worker-watch hook, so its form no
  // longer tells it to poll; the Codex form (no hook) keeps the poll_after_ms sentence.
  assert.ok(!CLAUDE_SKILL_MD.includes('no sooner than its `poll_after_ms`'));
  for (const skillMd of [CLAUDE_SKILL_MD, CODEX_SKILL_MD]) {
    if (skillMd === CODEX_SKILL_MD) assert.ok(skillMd.includes('no sooner than its `poll_after_ms` (30 s when the field is absent)'));
    assert.doesNotMatch(skillMd, /every 30 seconds/);
    assert.doesNotMatch(skillMd, /auth failure, max turns/);
    assert.doesNotMatch(skillMd, /next_extension/);
    assert.ok(skillMd.includes('never sleep-loop on the report file'));
    assert.ok(skillMd.includes('`terminal` with `worker_repeated_action` or `worker_repeated_error` means the worker repeated the same step without new results'));
    assert.doesNotMatch(skillMd, /never pass a larger `max_turns`/);
    assert.doesNotMatch(skillMd, /do not blindly increase it/);
    assert.doesNotMatch(skillMd, /no progress, repeated action/);
    assert.ok(skillMd.includes('Report the `execution_profile` the result returned (route, model, harness, and the five limits with their sources) in the delegation summary.'));
    assert.ok(laneSection(skillMd).includes('A 400 `brief_references_missing_paths` / `brief_placeholder_unknown` means the brief is wrong, not the worker: fix the named paths and redelegate.'));
  }
});

test('installed delegate skills preserve capability admission and support explicit qualified continuation', () => {
  for (const skillMd of [CLAUDE_SKILL_MD, CODEX_SKILL_MD]) {
    assert.match(skillMd, /worker_capability_unavailable/);
    assert.match(skillMd, /Never downgrade to `legacy`/);
    assert.match(skillMd, /worker_profile: 'implementation'/);
    assert.match(skillMd, /needed edit falls outside.*stop and report/i);
  }
});

test('routed lane pins implementation profile, harness, and resolved route details', () => {
  for (const [label, skillMd, agent] of [['claude', CLAUDE_SKILL_MD, 'claude'], ['codex', CODEX_SKILL_MD, 'codex']]) {
    assert.match(skillMd, new RegExp(`agent: "${agent}"`));
    assert.match(skillMd, /worker_profile: 'implementation'/);
    // Caller door: the skill never tells the lead to pass or derive the caller
    // identity — the Memda stdio proxy supplies it, and a forged value is overridden.
    assert.doesNotMatch(skillMd, /parent_agent_session_id/);
    assert.match(skillMd, /agent.*selects the CLI harness, never the model identity/i);
    assert.match(skillMd, /actual route, model, and harness returned/i);
    assert.match(skillMd, /do not silently choose an alternate model or a quantized variant/i);
  }
});

test('native lane checks tool-supported worker models and does not silently substitute', () => {
  assert.match(CLAUDE_SKILL_MD, /supported worker models/i);
  assert.match(CLAUDE_SKILL_MD, /if unavailable.*request a supported choice/i);
  for (const skillMd of [CLAUDE_SKILL_MD, CODEX_SKILL_MD]) assert.match(skillMd, /no[- ]parent[- ]history/i);
});

// Codex's spawn_agent description lists only the first 5 picker-visible models
// (codex-rs child_config.rs MAX_SPAWN_AGENT_MODEL_OVERRIDES) while the spawn accepts the whole
// catalog, so leads read the vendor default gpt-5.6-terra (priority 8, 6th listed) as unsupported
// and stopped to ask. Same VERSION: the installer classifies by sha256, not by version.
test('codex native lane spawns result.model despite the 5-model description; only an Unknown model refusal counts', () => {
  assert.doesNotMatch(CODEX_SKILL_MD, /check the `spawn_agent` runtime tool's supported worker models/);
  assert.match(CODEX_SKILL_MD, /even when the `spawn_agent` tool description does not list it/);
  assert.match(CODEX_SKILL_MD, /Only an `Unknown model` error from `spawn_agent` proves a model is unavailable/);
  assert.match(CODEX_SKILL_MD, /state the refusal and request a supported choice instead of substituting another model/);
});

// Caller door: the failure-handling part names the three
// refusal codes with their next steps, verbatim.
test('both templates document the three caller-door refusal codes with their next steps', () => {
  const REFUSALS = [
    ['caller_unresolved', 'Delegate through the Memda MCP stdio proxy on this machine (a CTM-launched lead or a local Claude Code / Codex session); the proxy supplies your identity, so never pass one.'],
    ['caller_unauthenticated', 'This route needs the CTM runtime bearer; call it through the Memda MCP tools, not directly.'],
    ['worker_not_owned', 'Only the lead that created this worker can resume or wait on it; ask that lead, or delegate your own worker.'],
  ];
  for (const skillMd of [CLAUDE_SKILL_MD, CODEX_SKILL_MD]) {
    for (const [code, nextStep] of REFUSALS) {
      assert.ok(skillMd.includes(`\`${code}\``), `must name the refusal code: ${code}`);
      assert.ok(skillMd.includes(`"${nextStep}"`), `must carry the next step verbatim: ${code}`);
    }
  }
});

// codex-delegate caller-bearer: the
// caller-door bullet also documents the two PROXY-side refusal causes, with the
// PROXY_NEXT_STEPS text verbatim (required from the module, so text drift here
// fails), plus the restart/config.toml rules a lead must follow.
test('both templates document the two proxy refusal causes with PROXY_NEXT_STEPS verbatim', () => {
  const { PROXY_NEXT_STEPS } = require('../llm/worker-mcp-routing');
  for (const skillMd of [CLAUDE_SKILL_MD, CODEX_SKILL_MD]) {
    for (const cause of ['proxy_token_missing', 'non_loopback_daemon']) {
      assert.ok(skillMd.includes(cause), `must name the proxy refusal cause: ${cause}`);
      assert.ok(skillMd.includes(`"${PROXY_NEXT_STEPS[cause]}"`),
        `must carry the ${cause} next step verbatim in double quotes`);
    }
    assert.match(skillMd, /restart/i);
    assert.match(skillMd, /config\.toml/);
  }
});

// codex-delegate-config-parse-caller-door: a returned refusal must
// never read as "unavailable". The sentence is pinned verbatim, and the native-lane permit
// is bounded to the two genuine unavailability cases (not mounted / no JSON-RPC result).
const D7_REFUSAL_SENTENCE = 'A returned error code (caller_*, worker_not_owned, delegate_pref_unresolvable, proxy_*, route_*, model_*; a `proxy_unready`/`route_registry_unavailable` carrying a `hold` follows its own rule below) is a refusal, not unavailability: report it and wait for the user\'s word; never spawn a native helper because of a refusal.';
test('both templates carry the refusal sentence verbatim and bound the native permit to not-mounted/no-result', () => {
  for (const [label, skillMd] of [['claude', CLAUDE_SKILL_MD], ['codex', CODEX_SKILL_MD]]) {
    assert.ok(skillMd.includes(D7_REFUSAL_SENTENCE), `${label}: the refusal sentence must be verbatim`);
    assert.ok(skillMd.includes('the tool is not mounted, or the call returned no JSON-RPC result'), `${label}: the native permit is bounded to not-mounted/no-result`);
    assert.ok(!skillMd.includes('Only after telling them, the native lane may then run'), `${label}: the unbounded native permit must be gone`);
  }
});

// codex-delegate-config-parse-caller-door: no text invites a native
// substitution. This is the exact phrase that let a refusal turn into a native spawn.
test('no template text and no PROXY_NEXT_STEPS value says "use the native lane"', () => {
  const { PROXY_NEXT_STEPS } = require('../llm/worker-mcp-routing');
  for (const [label, skillMd] of [['claude', CLAUDE_SKILL_MD], ['codex', CODEX_SKILL_MD]]) {
    assert.ok(!skillMd.includes('use the native lane'), `${label}: the native-substitution invitation must be gone`);
  }
  for (const [cause, text] of Object.entries(PROXY_NEXT_STEPS)) {
    assert.ok(!String(text).includes('use the native lane'), `PROXY_NEXT_STEPS.${cause} must not invite the native lane`);
  }
});

test('brief report paths render once for routed workers and stay concrete for native workers', () => {
  for (const skillMd of [CLAUDE_SKILL_MD, CODEX_SKILL_MD]) {
    const reportSection = skillMd.slice(skillMd.indexOf('**Report path**'));
    assert.match(reportSection, /routed.*\{\{report_path\}\}.*render once/is);
    assert.match(reportSection, /native.*known concrete local report path/is);
    assert.match(skillMd, /exactly these sections:.*Objective.*Files owned.*Acceptance criteria.*Exact commands to run.*Out of scope.*Report path/);
  }
});

test('status handling distinguishes provisional output, clean exit evidence, and terminal failures', () => {
  for (const skillMd of [CLAUDE_SKILL_MD, CODEX_SKILL_MD]) {
    assert.match(skillMd, /provisional report.*process is alive.*not completion/i);
    assert.match(skillMd, /report_source:'final_result'.*last_message/s);
    assert.match(skillMd, /inspect it and (?:the )?tests\/diff.*without claiming the report file existed/i);
    assert.match(skillMd, /terminal `failed`.*failure\.class.*failure\.code/is);
    assert.match(skillMd, /quota holds stop retries.*trustworthy reset.*verified generation readiness probe/is);
    assert.match(skillMd, /no model substitution/i);
  }
});

test('correction resumes the same transcript as a new generation and requires agent consumption', () => {
  for (const skillMd of [CLAUDE_SKILL_MD, CODEX_SKILL_MD]) {
    assert.match(skillMd, /new process generation.*same provider transcript.*new auth/i);
    assert.match(skillMd, /`accepted` proves process start only/i);
    assert.match(skillMd, /poll.*agent consumption.*new generation activity.*terminal report/i);
    assert.match(skillMd, /recorded envelope or stale report alone is not success/i);
    assert.match(skillMd, /busy.*missing-transcript.*quota.*explicitly/i);
    assert.match(skillMd, /budget is a bounded lease.*renews while the worker progresses.*never raise it yourself/i);
  }
});

// Lifecycle — the delegated-worker-lifecycle-identity-observability design
// requires that a 503 route_throttled from memda_delegate_implementation must say so with
// retry_after_ms, offer an alternative, and wait for the user's word -- never relaunch the
// same route on its own. The bundled VERSION contract is 3.3.0; that assertion above is
// the single active version pin for these template fixtures.
test('both templates document the route_throttled 503 with reason/until and the route wait, and never ask the user', () => {
  for (const skillMd of [CLAUDE_SKILL_MD, CODEX_SKILL_MD]) {
    assert.match(skillMd, /route_throttled/);
    assert.match(skillMd, /retry_after_ms/);
    assert.ok(skillMd.includes('memda_worker_wait({ route:'));
    assert.ok(skillMd.includes('woke_on: "route_clear"'));
    assert.ok(!skillMd.includes("wait for the user's word before trying again on the same route"));
    assert.ok(!skillMd.includes('at capacity'));
  }
});

// Identity: a route_unavailable failure names the
// identity and shows excluded[]/offers[]; the `on <route-id>` qualifier is
// documented as a way to pin an exact route from within the phrase itself.
test('both templates document route_unavailable with excluded/offers, and the `on <route-id>` qualifier', () => {
  for (const skillMd of [CLAUDE_SKILL_MD, CODEX_SKILL_MD]) {
    assert.match(skillMd, /route_unavailable/);
    assert.match(skillMd, /excluded\[\]/);
    assert.match(skillMd, /offers\[\]/);
    assert.match(skillMd, /on <route-id>/);
    assert.match(skillMd, /on portkey/);
    assert.match(skillMd, /on direct/);
    assert.match(skillMd, /on modal/);
    assert.match(skillMd, /on bedrock/);
    assert.match(skillMd, /on team-test/);
    assert.match(skillMd, /chosen\.reason/);
    assert.match(skillMd, /pinned/);
    assert.match(skillMd, /route_not_found/);
    assert.match(skillMd, /excluded\[0\]\.tried/);
    assert.match(skillMd, /wait for the user's word before retrying on a named offer/);
  }
});

test('the MCP contract model description names every qualifier form', () => {
  const { MCP_TOOLS } = require('../mcp-contract');
  const tool = (Array.isArray(MCP_TOOLS) ? MCP_TOOLS : Object.values(MCP_TOOLS)).find((t) => t.name === 'memda_delegate_implementation');
  assert.ok(tool, 'memda_delegate_implementation tool present');
  const desc = tool.inputSchema.properties.model.description;
  for (const re of [/on portkey/, /on direct/, /on modal/, /route_not_found/, /tried\[\]/, /pinned/]) assert.match(desc, re);
});

test('delegate-worker lives under skills/_templates/, not skills/_bundled/', () => {
  assert.ok(!fs.existsSync(path.join(MEMDA_ROOT, 'skills', '_bundled', 'delegate-worker')), 'must not also exist under _bundled/');
  assert.ok(fs.existsSync(TEMPLATE_ROOT));
});

test('Memda skill loader does not surface delegate-worker as a runnable skill (it never scans skills/_templates/), and "delegate" never appears in the loaded bundled-skill names', () => {
  const { skillSearchLocations, BUNDLED_DIR } = require('../skills/skill-loader');
  const locations = skillSearchLocations();
  assert.ok(!locations.some((loc) => /skills[\\/]_templates$/.test(loc.dir)), 'skillSearchLocations must never include skills/_templates');
  assert.match(BUNDLED_DIR, /skills[\\/]_bundled$/, 'the one bundled-skill search root is skills/_bundled, confirming _templates is out of scope by construction');

  const { loadSkillsFromDir } = require('../skills/skill-loader');
  const results = loadSkillsFromDir(path.join(MEMDA_ROOT, 'skills', '_bundled'), 'bundled');
  const names = results.map((s) => s.name);
  assert.ok(!names.includes('delegate'), `delegate must not be loaded as a runnable Memda skill, got: ${names.join(', ')}`);
});

test('negative fixture: the "no env override" pin rejects a template with an env override line appended', () => {
  const tmpFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'delegate-skill-negfixture-')), 'SKILL.md');
  fs.writeFileSync(tmpFile, CLAUDE_SKILL_MD + '\nexport ANTHROPIC_BASE_URL=http://x\n');
  const tainted = fs.readFileSync(tmpFile, 'utf8');
  assert.doesNotMatch(CLAUDE_SKILL_MD, NO_ENV_OVERRIDE_RE, 'sanity: the real template must not already trip the pin');
  assert.match(tainted, NO_ENV_OVERRIDE_RE, 'the pin must reject a template with an env override line appended');
});

// ---- released-sha256 manifest ----
// TEMPLATE_ROOT/released-sha256.json maps the sha256 of every template text
// ever released for /delegate to the VERSION it shipped under; generated from
// git history by tools/delegate-skill-released-hashes.js. Editing a template
// without regenerating the manifest must fail here.
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

const REPO_ROOT = path.resolve(MEMDA_ROOT, '../..');
const RELEASED_SCRIPT = path.join(REPO_ROOT, 'tools', 'delegate-skill-released-hashes.js');
const RELEASED_MANIFEST_PATH = path.join(TEMPLATE_ROOT, 'released-sha256.json');
const RELEASED_AGENTS = ['claude', 'codex'];
const TEMPLATE_REL = 'packages/agent/skills/_templates/delegate-worker/templates';
const sha256Hex = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const readReleasedManifest = () => JSON.parse(fs.readFileSync(RELEASED_MANIFEST_PATH, 'utf8'));

function gitHistoryUnavailableReason() {
  // `--check` compares the manifest against THIS repository's history for the template
  // path, so it is only answerable in the repository that owns that release history. An
  // exported tree is a published COPY of it: it spells the project packages/agent, keeps
  // the sync history instead, and re-pins only the text it just wrote, so the rows the
  // tools releases recorded read as `extra:` there and no history can be walked to
  // confirm them. The tree says which it is itself -- this repo declares no workspaces in
  // its root manifest, the export declares ["packages/*"] (tools/lib-repo-layout.js reads
  // exactly that to tell the two layouts apart).
  if (workspaceDirectories(REPO_ROOT).declared) return 'this checkout is an exported tree (its root manifest declares workspaces), so the manifest is not its own release history';
  // A snapshot checkout (one commit holding the whole tree, e.g. a worker worktree cut from a
  // squashed tree) has the same problem one step further in: the path "has commits", but they
  // are the snapshot itself, not the releases the manifest records.
  const commits = spawnSync('git', ['rev-list', '--count', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8', env: sanitizedGitEnv() });
  if (!commits.error && commits.status === 0 && Number(commits.stdout.trim()) <= 1) return `this checkout has ${commits.stdout.trim()} commit(s): a snapshot, not the release history the manifest records`;
  const r = spawnSync('git', ['log', '--format=%H', '--', `${TEMPLATE_REL}/codex/SKILL.md`], { cwd: REPO_ROOT, encoding: 'utf8', env: sanitizedGitEnv() });
  if (r.error || r.status !== 0) return `git unavailable (${r.error ? r.error.message : `exit ${r.status}`})`;
  if (!r.stdout.trim()) return 'git history has 0 commits for the template (shallow or non-git checkout)';
  return null;
}

// A release that changes
// only ONE form of the skill can only hold the manifest's per-agent "current text -> current VERSION"
// equality for the form it changed; the untouched form keeps the version it last shipped under (the
// installer classifies by content sha, never by version -- coding-cli-skill-installer.js:244).
// The current release changes both forms, so the pin below holds both at the new VERSION.
// The drift pin is unchanged in strength: every current template text must be recorded, or the manifest
// was not regenerated.
test('released-sha256 manifest records the current template text of each agent', () => {
  const manifest = readReleasedManifest();
  for (const agent of RELEASED_AGENTS) {
    const bytes = fs.readFileSync(path.join(TEMPLATE_ROOT, 'templates', agent, 'SKILL.md'));
    const sha = sha256Hex(bytes);
    assert.ok(Object.prototype.hasOwnProperty.call(manifest[agent], sha),
      `${agent} template (sha256 ${sha}) is not recorded; run: node tools/delegate-skill-released-hashes.js --write`);
    assert.match(manifest[agent][sha], /^\d+\.\d+\.\d+$/, `${agent}: bad recorded version for the current text`);
  }
});

test('released-sha256 manifest records the form this release changed at the current VERSION', () => {
  const version = fs.readFileSync(path.join(TEMPLATE_ROOT, 'VERSION'), 'utf8').trim();
  // 4.14.2 changed ONLY the Claude form (the worker-watch hook replaces
  // polling); 4.15.0 changes BOTH forms, so both
  // current texts must be recorded at the new VERSION. 4.18.0
  // also changes BOTH forms (the caller_unresolved next step).
  for (const agent of RELEASED_AGENTS) {
    const sha = sha256Hex(fs.readFileSync(path.join(TEMPLATE_ROOT, 'templates', agent, 'SKILL.md')));
    assert.equal(readReleasedManifest()[agent][sha], version,
      `the ${agent} form this release changed (sha256 ${sha}) is not recorded as ${version}; run: node tools/delegate-skill-released-hashes.js --write`);
  }
});

test('released-sha256 manifest is current with git history (tools/delegate-skill-released-hashes.js --check)', (t) => {
  const reason = gitHistoryUnavailableReason();
  if (reason) { t.skip(reason); return; }
  const r = spawnSync(process.execPath, [RELEASED_SCRIPT, '--check'], { cwd: REPO_ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, `--check failed (status ${r.status}):\n${r.stdout}${r.stderr}`);
});

test('released-sha256 manifest covers the 3.0.0 Codex text', (t) => {
  const reason = gitHistoryUnavailableReason();
  if (reason) { t.skip(reason); return; }
  // The 3.0.0 text is looked up from this checkout's own history rather than pinned by commit id
  // (a rewritten/exported history cannot resolve one).
  const log = spawnSync('git', ['log', '--format=%H', '--', `${TEMPLATE_REL}/codex/SKILL.md`], { cwd: REPO_ROOT, encoding: 'utf8', env: sanitizedGitEnv() });
  if (log.error || log.status !== 0 || !log.stdout.trim()) { t.skip('the template history is unavailable in this checkout'); return; }
  const manifest = readReleasedManifest();
  const recordedVersions = log.stdout.trim().split('\n').map((hash) => {
    const show = spawnSync('git', ['show', `${hash}:${TEMPLATE_REL}/codex/SKILL.md`], { cwd: REPO_ROOT, env: sanitizedGitEnv(), maxBuffer: 16 * 1024 * 1024 });
    return show.status === 0 ? manifest.codex[sha256Hex(show.stdout)] : null;
  });
  const found = recordedVersions.includes('3.0.0');
  if (!found) { t.skip('the 3.0.0 text is not in this checkout\'s history'); return; }
  assert.ok(found, 'a text in the template history is recorded as 3.0.0');
});

test('released-sha256 manifest has the expected shape', () => {
  const manifest = readReleasedManifest();
  const currentVersion = fs.readFileSync(path.join(TEMPLATE_ROOT, 'VERSION'), 'utf8').trim();
  assert.equal(manifest.schema, 1);
  for (const agent of RELEASED_AGENTS) {
    const entries = Object.entries(manifest[agent]);
    assert.ok(entries.length >= 15, `${agent}: expected at least 15 released texts, got ${entries.length}`);
    for (const [sha, version] of entries) {
      assert.match(sha, /^[0-9a-f]{64}$/, `${agent}: bad sha key ${sha}`);
      assert.match(version, /^\d+\.\d+\.\d+$/, `${agent}: bad version ${version} for ${sha}`);
    }
  }
  // 4.11.0 changed only the Claude form; 4.13.0 changed both; 4.14.2 (the wake-budget release)
  // changed only the Claude form; 4.15.0
  // changes both, so both agents carry the current VERSION; 4.18.0 (delegate-for-leads-outside-ctm)
  // changes both too.
  for (const agent of RELEASED_AGENTS) {
    assert.ok(Object.values(manifest[agent]).includes(currentVersion), `${agent}: no entry for the current VERSION ${currentVersion}`);
  }
});

// The worker may not widen scope to fix a harness or lint problem;
// the lead has the stop verb and the overlap rule. Both agents' templates carry the same text.
test('both templates restrict harness fixes to owned files and teach memda_stop_worker', () => {
  for (const [agent, text] of [['claude', CLAUDE_SKILL_MD], ['codex', CODEX_SKILL_MD]]) {
    assert.ok(text.includes('never compact or refactor to satisfy a lint'), `${agent}: ratchet sentence`);
    assert.ok(text.includes('Resolve harness problems only inside your owned files.'), `${agent}: owned-files sentence`);
    assert.ok(text.includes('memda_stop_worker'), `${agent}: stop verb`);
    assert.ok(text.includes('worker_scope_overlap'), `${agent}: overlap refusal`);
    assert.ok(text.includes('woke_on: "advisory"'), `${agent}: advisory wake`);
    // An advisory wake is not a stop --
    // "call `memda_worker_wait` again to keep waiting, or stop it", never a bare "keep waiting".
    assert.ok(text.includes('read its status and decide — call `memda_worker_wait` again to keep waiting, or stop it'), `${agent}: the advisory bullet keeps the lead waiting`);
    assert.ok(!text.includes('decide — keep waiting or stop it'), `${agent}: the earlier advisory wording is gone`);
    assert.ok(!text.includes('resolve ordinary test-harness problems'), `${agent}: old sentence gone`);
  }
});

// routed-worker-visibility-and-review-workers: read-only census/review work goes to a
// `review` worker when the pick is routed; the lead keeps every verdict.
for (const [label, content, agent] of [['claude', CLAUDE_SKILL_MD, 'claude'], ['codex', CODEX_SKILL_MD, 'codex']]) {
  test(`${label} SKILL.md routes read-only review work to a review worker and keeps the verdict with the lead`, () => {
    assert.ok(content.includes(`memda_delegate_implementation({ brief_path, cwd, agent: "${agent}", worker_profile: 'review' })`));
    assert.match(content, /review_brief_owns_files/);
    assert.match(content, /`report_source: 'last_message'`/);
    assert.match(content, /the lead owns every review verdict/);
    assert.doesNotMatch(content, /Diagnosis, design, and review stay with the lead/);
  });
}

// Fleet origin-main sync
// the second managed coding-CLI skill. Its manifest is generated by the same script with --dir fleet-sync; a
// brand-new skill has exactly one released text per agent, so the pin is "current text -> VERSION" for both
// agents and --check passes whether or not the template has git history yet (the worktree text is folded in).
test('fleet-sync released-sha256 manifest records the current text of both agents at VERSION, and --check passes', (t) => {
  const root = path.join(REPO_ROOT, 'packages', 'agent', 'skills', '_templates', 'fleet-sync');
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'released-sha256.json'), 'utf8'));
  const version = fs.readFileSync(path.join(root, 'VERSION'), 'utf8').trim();
  assert.equal(manifest.schema, 1);
  for (const agent of RELEASED_AGENTS) {
    const sha = sha256Hex(fs.readFileSync(path.join(root, 'templates', agent, 'SKILL.md')));
    assert.equal(manifest[agent][sha], version,
      `fleet-sync ${agent} text (sha256 ${sha}) is not recorded as ${version}; run: node tools/delegate-skill-released-hashes.js --dir fleet-sync --write`);
  }
  // The history half of this pin reads THIS repository's releases the same way the
  // delegate-worker one above does, so it skips under the same conditions -- the
  // "current text -> VERSION" assertions above stay unconditional either way.
  const reason = gitHistoryUnavailableReason();
  if (reason) { t.skip(reason); return; }
  const r = spawnSync(process.execPath, [RELEASED_SCRIPT, '--dir', 'fleet-sync', '--check'], { cwd: REPO_ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, `--dir fleet-sync --check failed (status ${r.status}):\n${r.stdout}${r.stderr}`);
});

//
// The skill never mentioned `model_tier`, `lane_class` or the tier at all (0 hits in 234 lines), so an
// EM had no way to know two of its labels unlock a cheaper model. ONE line per template now says it —
// and it names no vendor and no model id, because the tier IS the owner's stored default delegate model
// (Changing the owner's delegate pick changes the tier, with no code and no prompt change).
//
// Replaced the old
// "a lane qualifies by its CLASS" framing: the class is one input, and the program reads the lane's
// DECLARED CELL — `work_type`, then `judgement_kinds` or `recipe_ref`, and `scope_paths` — so an `auto`
// lane runs on the delegate default only in a calibrated cell, never by its class alone.
const MODEL_TIER_LINE = "- **Model tier**: leave `model_tier` unset (it defaults to `auto`) — the program decides who leads. Declare what the lane is at create: `work_type`, then `judgement_kinds` (the lane decides a contract, a matcher, a policy, ...; the closed set is in the lane-create schema) or `recipe_ref` (a repo path whose pattern the work follows), and `scope_paths`. The lead policy reads these as the lane's cell (work type / nature / risk): judgement and protected work is strong-led, an undeclared nature counts as judgement, and an `auto` lane runs on the owner's **default delegate model** only in a cell whose recorded outcomes have earned it (calibrated), never by its class alone. `design` and `risky` lanes are default-only. `work_shape` (one of split, rename, fixture, test-fix, lint-burndown, docs, resync, verify) is an optional declared shape of the work, not what qualifies the lane. Never name a model or a vendor on your own judgment: pass `model` on lane create only when the owner asked for it on **that lane**, quoting their **own words verbatim** as `owner_said`. Declare `needs` (the closed set `web_research`, `long_context`, `multi_repo`) at lane create when the lane will search the web, needs more than 200k of context, or touches more than one repository. Never send `economy` to save money on a lane whose work is not bounded.";

test('both sa templates carry the model-tier line verbatim, with no vendor and no model id', () => {
  for (const agent of ['claude', 'codex']) {
    const text = fs.readFileSync(path.join(MANAGED_TEMPLATES_ROOT, 'super-agent', 'templates', agent, 'SKILL.md'), 'utf8');
    // The prose wraps across lines, so compare on whitespace-normalized text (the repo's rule for
    // multi-line pins) — every other character is this file's, verbatim.
    const normalized = text.replace(/\s+/g, ' ');
    assert.ok(normalized.includes(MODEL_TIER_LINE), `${agent}: the model-tier line must be present verbatim (whitespace-normalized)`);
    assert.equal(normalized.split(MODEL_TIER_LINE).length - 1, 1, `${agent}: exactly one model-tier line`);
    // No vendor and no model id in the line itself.
    assert.ok(!/deepseek|openai|anthropic|gemini|mistral|llama|qwen|grok|claude|codex|gpt-|sonnet|opus|haiku/i.test(MODEL_TIER_LINE),
      'the tier line names no vendor');
    assert.ok(!/\b[a-z]+-[0-9]|\b\d+(\.\d+)+/.test(MODEL_TIER_LINE), 'the tier line names no model id');
    // It says what the tier MEANS, that SA does not choose it, and that the program reads the lane's
    // DECLARED CELL: the declared fields, the cell, and "never by its class alone".
    assert.match(MODEL_TIER_LINE, /default delegate model/);
    assert.match(MODEL_TIER_LINE, /defaults to `auto`/);
    assert.match(MODEL_TIER_LINE, /Declare what the lane is at create: `work_type`, then `judgement_kinds`/);
    assert.match(MODEL_TIER_LINE, /The lead policy reads these as the lane's cell/);
    assert.match(MODEL_TIER_LINE, /never by its class alone/);
    assert.match(MODEL_TIER_LINE, /is an optional declared shape of the work, not what qualifies the lane/);
    // Every value of the closed enum is named, and nothing else.
    assert.deepEqual(
      (MODEL_TIER_LINE.match(/split, rename, fixture, test-fix, lint-burndown, docs, resync, verify/g) || []).length, 1,
      'the enum is listed once',
    );
  }
});

//
// The model tier gains an owner-confirmed companion: a GENERAL preference about models is recorded with
// `memda_routing_rule set` (never in staffing), and a lane ended as dropped says why. The model-tier
// line now also carries the owner's per-lane words rule and the closed `needs` set. Both templates.
const DELEGATE_PREFERENCE_LINE = "- **Owner model preferences** (a standing preference, not one lane): when the owner states a general preference such as \"prefer the delegate model for worker-class work\", record their **own words** with `memda_routing_rule` (`action: 'set'`, `text` the words). Never write a model preference into staffing, and never pick a model from it yourself. When the lane-model rules migration's owner question is answered, apply exactly the owner's choice with `memda_routing_rule`: a rule for a \"keep as a global rule\" answer, nothing for the rest.";
const DROP_CAUSE_LINE = "- **Ending a dropped lane**: pass `drop_cause` (one of `superseded`, `owner_cancelled`, `model_failed`, `blocked`, `other`) to `memda_program_lane_end` whenever you drop a lane, so the ledger says why.";

test('both sa templates carry the delegate-model-preference and drop-cause bullets verbatim', () => {
  for (const agent of ['claude', 'codex']) {
    const text = fs.readFileSync(path.join(MANAGED_TEMPLATES_ROOT, 'super-agent', 'templates', agent, 'SKILL.md'), 'utf8');
    const normalized = text.replace(/\s+/g, ' ');
    assert.ok(normalized.includes(DELEGATE_PREFERENCE_LINE), `${agent}: the delegate-model-preference bullet must be present verbatim (whitespace-normalized)`);
    assert.equal(normalized.split(DELEGATE_PREFERENCE_LINE).length - 1, 1, `${agent}: exactly one delegate-model-preference bullet`);
    assert.ok(normalized.includes(DROP_CAUSE_LINE), `${agent}: the drop-cause bullet must be present verbatim (whitespace-normalized)`);
    assert.equal(normalized.split(DROP_CAUSE_LINE).length - 1, 1, `${agent}: exactly one drop-cause bullet`);
    // The model-tier bullet now names the owner's per-lane words and the closed `needs` set.
    assert.match(MODEL_TIER_LINE, /pass `model` on lane create only when the owner/);
    assert.match(MODEL_TIER_LINE, /own words verbatim/);
    assert.match(MODEL_TIER_LINE, /as `owner_said`/);
    assert.match(MODEL_TIER_LINE, /Declare `needs`/);
    assert.match(MODEL_TIER_LINE, /web_research`, `long_context`, `multi_repo/);
  }
});

// --- the claude-lead-launch-model-owner-default design
// ----------------------------------------------------------------------
//
// The incident: asked to keep "the model I assigned", an EM stored its OWN running
// model as the EM staffing default. The code refuses that now (`model_not_in_owner_words`,
// lib/program/staffing.js), and both templates carry the parallel Staffing rule that tells the EM what
// to do instead: read `em_model`, report a mismatch to the owner in one line and offer the chip switch,
// and never staff from your own or any observed model.
const EM_MODEL_RULE = "Becoming the EM never changes your model. `memda_program_start` returns `em_model`; if `em_model.matches` is false, tell the owner in one line (your model vs. the staffed EM model) and offer the model chip switch — never switch yourself. Never call `memda_program_staffing_set` with your own or any observed model — only a model the owner's words name; CTM refuses others with `model_not_in_owner_words`, and then you ask the owner which model they mean.";

test('both sa templates carry the parallel "never changes your model" Staffing rule, in the Staffing section', () => {
  for (const agent of ['claude', 'codex']) {
    const text = fs.readFileSync(path.join(MANAGED_TEMPLATES_ROOT, 'super-agent', 'templates', agent, 'SKILL.md'), 'utf8');
    const normalized = text.replace(/\s+/g, ' ');
    assert.ok(normalized.includes(EM_MODEL_RULE), `${agent}: the Staffing rule must be present verbatim (whitespace-normalized)`);
    assert.equal(normalized.split(EM_MODEL_RULE).length - 1, 1, `${agent}: exactly one such rule`);
    // It sits inside the Staffing section, after the line it complements and before "## Adopt".
    const staffingAt = normalized.indexOf('## Staffing (the one question)');
    const ruleAt = normalized.indexOf(EM_MODEL_RULE);
    assert.ok(staffingAt > -1 && ruleAt > staffingAt, `${agent}: the rule sits inside the Staffing section`);
    assert.ok(normalized.indexOf('Never fall back to the CLI default or your own model.') < ruleAt,
      `${agent}: the rule follows the line it complements`);
    assert.ok(ruleAt < normalized.indexOf('## Adopt'), `${agent}: the rule stays inside the Staffing section`);
  }
});

//
// The served description of `memda_program_lane_create` claimed "(only mechanical may run
// economy)" — contradicted by the rule, which admits `fanout` too — and called the tier gated.
// An EM reading the tool could never learn the tier exists, let alone that its own label unlocks it.
// The pin below holds the corrected served text: the class is ONE input, and `economy` IS the owner's
// default delegate model — named generically, never by vendor or model id.
test('the lane-create tool description names the tier as the owner\'s default delegate model', () => {
  const PROGRAM_TOOLS = require('../lib/program-tools');
  const entry = PROGRAM_TOOLS.TOOLS.find((tool) => tool.name === 'memda_program_lane_create');
  assert.ok(entry, 'memda_program_lane_create is declared');
  // The two contradicted claims are GONE from the served text.
  assert.ok(!entry.description.includes('only mechanical may run economy'), 'the "only mechanical" claim is gone');
  assert.ok(!entry.description.includes('gated'), 'the "tier is gated" claim is gone');
  // …and the corrected claim is present, on the field an EM actually reads for the tier.
  const tier = entry.inputSchema.properties.model_tier.description;
  assert.match(tier, /DEFAULT DELEGATE MODEL for that harness/, 'the tier is named as the delegate default');
  assert.match(tier, /stored delegate pick is the model/, 'and it says where the model comes from');
  assert.match(tier, /names no vendor and no model id/, 'and that the tool names no vendor');
  assert.match(tier, /default: auto/, 'and that the program decides by default');
  // The class field no longer claims to be the decision, and the new argument is served.
  assert.match(entry.inputSchema.properties.lane_class.description, /one input to the model tier, never the decision/);
  assert.deepEqual(entry.inputSchema.properties.work_shape.enum,
    ['split', 'rename', 'fixture', 'test-fix', 'lint-burndown', 'docs', 'resync', 'verify'],
    'the closed work_shape enum is served');
  // No vendor string and no model id anywhere in the lane-create declaration.
  assert.ok(!/deepseek|gpt-|openai|anthropic/i.test(entry.description), 'the description names no vendor');
});

// --- the session-turned-program design
// -------------------------------------------------------------------------------------
//
// Per a product decision, this retires "activation is explicit / detection only suggests".
// A session that creates or drives another session is now PROMOTED IN PLACE by CTM, and the lane door
// is the ONE axis a non-member has: `memda_program_lane_create` with no program_id. The pins below hold
// the served prose (both harnesses), the served tool description and its schema, and the refusal of
// raw WebSocket input — so a later edit cannot silently restore the wording or drop the door.
test('both sa templates carry the promotion rule, the lane door and the WebSocket refusal', () => {
  for (const agent of ['claude', 'codex']) {
    const text = fs.readFileSync(path.join(MANAGED_TEMPLATES_ROOT, 'super-agent', 'templates', agent, 'SKILL.md'), 'utf8');
    const flat = text.replace(/\s+/g, ' ');
    assert.ok(!text.includes('detection only suggests'), `${agent}: the "detection only suggests" wording is gone`);
    assert.ok(!text.includes('never auto-converted'), `${agent}: the "never auto-converted" wording is gone`);
    assert.ok(flat.includes('A session that creates or drives another session is **promoted in place** per a product decision;'),
      `${agent}: the rule names the promotion and the lane door`);
    assert.ok(flat.includes('To start a lane from any session, call `memda_program_lane_create` (omit `program_id` if you are not in a program yet). Never drive CTM\'s WebSocket or type into another session.'),
      `${agent}: the lane door and the WebSocket refusal are stated`);
    // The frontmatter description carries the same rule, so the invocation hint states it as well.
    const frontmatter = text.split('---')[1] || '';
    assert.ok(frontmatter.includes('promoted in place'),
      `${agent}: the frontmatter description states the promotion rule`);
  }
});

test('the served memda_program_lane_create declares an optional program_id and the omit rule', () => {
  const PROGRAM_TOOLS = require('../lib/program-tools');
  const entry = PROGRAM_TOOLS.TOOLS.find((tool) => tool.name === 'memda_program_lane_create');
  assert.ok(entry, 'memda_program_lane_create is declared');
  assert.ok(!entry.inputSchema.required.includes('program_id'),
    'program_id is optional: a session not yet in a program omits it');
  assert.match(entry.description, /From a session that is not yet in a program, omit program_id: CTM makes the calling session the EM first\./);
  assert.match(entry.inputSchema.properties.program_id.description, /omit program_id: CTM makes the calling session the EM first/);
  // The tool still refuses to invent a caller: no `session`/`ctm_session_id` argument on the create.
  assert.ok(!Object.prototype.hasOwnProperty.call(entry.inputSchema.properties, 'ctm_session_id'));
});
