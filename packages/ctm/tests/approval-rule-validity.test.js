'use strict';

// lib/approval-rule-validity.js is the pure risk-ordering helper the
// deterministic-policy gate uses to floor a learned rule's risk at the
// heuristic's. The same module also holds the rule validators.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { RISK_ORDER, maxRisk, ruleNamesGrantTarget, LEARNED_RULE_HEADER_PROBES, validateLearnedPattern, learnedPatternUsable } = require('../lib/approval-rule-validity');

describe('approval-rule-validity: maxRisk', () => {
  test('returns the higher of the two, in the low < medium < high < critical order', () => {
    assert.equal(maxRisk('low', 'high'), 'high');
    assert.equal(maxRisk('high', 'low'), 'high');
    assert.equal(maxRisk('medium', 'low'), 'medium');
    assert.equal(maxRisk('low', 'medium'), 'medium');
    assert.equal(maxRisk('critical', 'high'), 'critical');
    assert.equal(maxRisk('high', 'critical'), 'critical');
    assert.equal(maxRisk('critical', 'critical'), 'critical');
    assert.equal(maxRisk('low', 'low'), 'low');
  });

  test('an unknown/absent value counts as low', () => {
    assert.equal(maxRisk(undefined, 'low'), 'low');
    assert.equal(maxRisk('low', undefined), 'low');
    assert.equal(maxRisk(undefined, undefined), 'low');
    assert.equal(maxRisk(null, 'medium'), 'medium');
    assert.equal(maxRisk('nonsense', 'high'), 'high');
    assert.equal(maxRisk('nonsense', 'medium'), 'medium');
  });

  test('RISK_ORDER lists exactly the four levels', () => {
    assert.deepEqual(RISK_ORDER, { low: 0, medium: 1, high: 2, critical: 3 });
    assert.ok(Object.isFrozen(RISK_ORDER));
  });
});

// The egress gates mint a rule whose pattern NAMES the host /
// dir being granted. This predicate is what lets the risk floor stop asking
// forever, without letting a generic rule ('bash command', ':') satisfy them.
describe('approval-rule-validity: ruleNamesGrantTarget', () => {
  const HOST = 'approval-fixture.example.test';
  const DIR = '/Users/example/ws/team';

  test('a rule whose escaped pattern names the target matches', () => {
    assert.equal(ruleNamesGrantTarget(`network ${HOST.replace(/\./g, '\\.')}`, HOST), true);
    assert.equal(ruleNamesGrantTarget(`Artifact(${DIR})`, DIR), true);
    assert.equal(ruleNamesGrantTarget(HOST, HOST), true);
  });

  test('case-insensitive and unescapes regex source', () => {
    assert.equal(ruleNamesGrantTarget(`NETWORK APPROVAL-FIXTURE\\.EXAMPLE\\.TEST`, HOST), true);
    assert.equal(ruleNamesGrantTarget(`network ${HOST.replace(/\./g, '\\.')}`, HOST.toUpperCase()), true);
  });

  test('a rule naming a different host/dir does not match', () => {
    assert.equal(ruleNamesGrantTarget('network other.example.test', HOST), false);
    assert.equal(ruleNamesGrantTarget('Artifact(/Users/example/ws/other)', DIR), false);
  });

  test('empty / non-string / absent targets never match', () => {
    assert.equal(ruleNamesGrantTarget('network anything', ''), false);
    assert.equal(ruleNamesGrantTarget('network anything', undefined), false);
    assert.equal(ruleNamesGrantTarget('network anything', null), false);
    assert.equal(ruleNamesGrantTarget('network anything', 42), false);
  });

  test('a generic or loose rule never matches', () => {
    assert.equal(ruleNamesGrantTarget(':', HOST), false);
    assert.equal(ruleNamesGrantTarget(':', DIR), false);
    assert.equal(ruleNamesGrantTarget('bash command', HOST), false);
    assert.equal(ruleNamesGrantTarget('network', HOST), false);
    assert.equal(ruleNamesGrantTarget('', HOST), false);
    assert.equal(ruleNamesGrantTarget(undefined, HOST), false);
  });
});

// ─── A learned rule must NAME something ───────────
// findMatchingRule tests an unanchored case-insensitive regex against
// `${toolName} ${command} ${warning}`, so a rule that names only the tool header
// ('bash command') or a one/two-char fragment (':') matches EVERY prompt of that
// tool. The refusals below pin that.
describe('approval-rule-validity: validateLearnedPattern refuses rules that name no object', () => {
  test('a pattern that matches the bare tool header is refused, naming the header', () => {
    assert.deepEqual(validateLearnedPattern('bash command'), { ok: false, code: 'matches_bare_header', header: 'bash command' });
    assert.deepEqual(validateLearnedPattern('Edit'), { ok: false, code: 'matches_bare_header', header: 'edit' });
    assert.deepEqual(validateLearnedPattern('unknown'), { ok: false, code: 'matches_bare_header', header: 'unknown' });
  });

  test('a fragment that rides a header is refused too (fetch -> webfetch, cp\\s -> "mcp ")', () => {
    assert.deepEqual(validateLearnedPattern('fetch'), { ok: false, code: 'matches_bare_header', header: 'webfetch' });
    assert.deepEqual(validateLearnedPattern('cp\\s'), { ok: false, code: 'matches_bare_header', header: 'mcp' });
  });

  test('a pattern whose literal residue is under three characters is too unspecific', () => {
    assert.deepEqual(validateLearnedPattern(':'), { ok: false, code: 'too_unspecific' });
    assert.deepEqual(validateLearnedPattern('ls\\s'), { ok: false, code: 'too_unspecific' });
    // Structure only (escape classes, no literal content) names nothing either.
    assert.deepEqual(validateLearnedPattern('\\d\\d'), { ok: false, code: 'too_unspecific' });
    assert.deepEqual(validateLearnedPattern('(?:x)'), { ok: false, code: 'too_unspecific' });
    // `\s*` is worse than unspecific: it matches the empty string, so it matches
    // every header (and every prompt).
    assert.deepEqual(validateLearnedPattern('\\s*'), { ok: false, code: 'matches_bare_header', header: 'bash command' });
  });

  test('non-string / empty / whitespace-only is too unspecific', () => {
    for (const bad of [undefined, null, 42, '', '   ']) {
      assert.deepEqual(validateLearnedPattern(bad), { ok: false, code: 'too_unspecific' }, String(bad));
    }
  });

  test('an unsafe (ReDoS-shaped) pattern is refused as unsafe_regex, before any header probe', () => {
    const never = () => false;
    assert.deepEqual(validateLearnedPattern('(a+)+', { isSafeRegex: never }), { ok: false, code: 'unsafe_regex' });
    // …and the same pattern with no injected screen still fails the compile test.
    assert.deepEqual(validateLearnedPattern('git (status'), { ok: false, code: 'unsafe_regex' });
  });

  test('the header probe list is frozen and carries the tool headers + empty-signature forms', () => {
    assert.ok(Object.isFrozen(LEARNED_RULE_HEADER_PROBES));
    for (const h of ['bash command', 'edit', 'write', 'read', 'glob', 'grep', 'webfetch', 'network', 'mcp', 'unknown']) {
      assert.ok(LEARNED_RULE_HEADER_PROBES.includes(h), h);
    }
  });
});

// ─── A perm_rules entry CTM's matcher can honor ────────
// perm_rules holds `Tool(spec)` rules matched by lib/permission-match.js
// matchPermission. A rule whose syntax CTM's matcher can never satisfy (a `**`
// glob for Read/Edit/Write, a WebFetch(domain:…) form, a `*` inside a Bash
// exact spec) silently grants nothing; a rule carrying credential-shaped text
// stores a secret. validatePermRule is the single refusal gate for every mint path.
const { SECRET_LIKE, validatePermRule } = require('../lib/approval-rule-validity');
const { parseRule } = require('../lib/permission-match');
const INJECT = { parseRule };
const refused = (code) => ({ ok: false, code, error: `Permission rule refused: ${code}` });

describe('approval-rule-validity: validatePermRule refuses rules the matcher can never honor', () => {
  test('exports the secret screen as a RegExp', () => {
    assert.ok(SECRET_LIKE instanceof RegExp);
  });

  test('empty / whitespace-only is unparseable', () => {
    assert.deepEqual(validatePermRule('', INJECT), refused('unparseable'));
    assert.deepEqual(validatePermRule('   ', INJECT), refused('unparseable'));
    assert.deepEqual(validatePermRule(undefined, INJECT), refused('unparseable'));
    assert.deepEqual(validatePermRule(null, INJECT), refused('unparseable'));
  });

  test('a rule over 500 characters is too_long', () => {
    assert.deepEqual(validatePermRule(`Bash(${'a'.repeat(600)}:*)`, INJECT), refused('too_long'));
  });

  test('a rule containing a newline or carriage return is multiline', () => {
    assert.deepEqual(validatePermRule('Read\nBash(rm)', INJECT), refused('multiline'));
    assert.deepEqual(validatePermRule('Read\rBash(rm)', INJECT), refused('multiline'));
  });

  test('an injected parseRule that rejects the text is unparseable', () => {
    assert.deepEqual(validatePermRule('Bash(git status:*)', { parseRule: () => null }), refused('unparseable'));
  });

  test('credential-shaped text is secret_like', () => {
    assert.deepEqual(
      validatePermRule('CLIENT_ID="1234567-abcdefghijklmnopqrstuvwx.apps.googleusercontent.com"', INJECT),
      refused('secret_like'),
    );
    assert.deepEqual(validatePermRule('Bash(X-Token: abcdefghijkl)', INJECT), refused('secret_like'));
    assert.deepEqual(validatePermRule('mcp(apikey=abcdef123456)', INJECT), refused('secret_like'));
    assert.deepEqual(validatePermRule('Bash(curl -H "xoxb-abcdefghijkl")', INJECT), refused('secret_like'));
    assert.deepEqual(validatePermRule('Bash(FOO_SECRET=abc123def node:*)', INJECT), refused('secret_like'));
  });

  test('a keyword followed by the :* prefix separator (no value) is not secret_like', () => {
    assert.equal(validatePermRule('Bash(get-login-password:*)', INJECT).ok, true);
    assert.equal(validatePermRule('Bash(aws ecr get-login-password:*)', INJECT).ok, true);
  });

  test('a Read/Edit/Write ** glob is glob_never_matches', () => {
    assert.deepEqual(validatePermRule('Read(//tmp/**)', INJECT), refused('glob_never_matches'));
    assert.deepEqual(validatePermRule('Edit(/x/**)', INJECT), refused('glob_never_matches'));
    assert.deepEqual(validatePermRule('Write(**/y)', INJECT), refused('glob_never_matches'));
    assert.deepEqual(validatePermRule('Read(/tmp/*)', INJECT), refused('glob_never_matches'));
    // `Read(*)` is the whole-tool wildcard, which matchPermission DOES honor.
    assert.deepEqual(validatePermRule('Read(*)', INJECT), { ok: true, rule: 'Read(*)' });
    // A bare Read (no glob) is fine — only the glob form is refused.
    assert.deepEqual(validatePermRule('Read', INJECT), { ok: true, rule: 'Read' });
  });

  test('WebFetch(domain:…) is domain_never_matches', () => {
    assert.deepEqual(validatePermRule('WebFetch(domain:example.com)', INJECT), refused('domain_never_matches'));
  });

  test('a wildcard inside a Bash exact spec is bash_glob_never_matches', () => {
    assert.deepEqual(validatePermRule('Bash(rm *)', INJECT), refused('bash_glob_never_matches'));
    assert.deepEqual(validatePermRule('Bash(git *.js)', INJECT), refused('bash_glob_never_matches'));
    // The prefix form (`cmd:*`) IS CTM's supported wildcard — accepted.
    assert.deepEqual(validatePermRule('Bash(git status:*)', INJECT), { ok: true, rule: 'Bash(git status:*)' });
  });

  test('accepts the three supported shapes and returns the trimmed canonical rule', () => {
    assert.deepEqual(validatePermRule('Bash(git status:*)', INJECT), { ok: true, rule: 'Bash(git status:*)' });
    assert.deepEqual(validatePermRule('Read', INJECT), { ok: true, rule: 'Read' });
    assert.deepEqual(validatePermRule('mcp(memda:*)', INJECT), { ok: true, rule: 'mcp(memda:*)' });
    assert.deepEqual(validatePermRule('  Read  ', INJECT), { ok: true, rule: 'Read' });
  });
});

describe('approval-rule-validity: validateLearnedPattern accepts a rule that names its object', () => {
  test('host-, verb- and dir-anchored patterns are usable', () => {
    for (const good of [
      'network raw\\.githubusercontent\\.com',
      'git\\s+(status|log|diff|branch|show)',
      'npm\\s+(run|test|start)',
      'network approval-fixture\\.example\\.test',
    ]) {
      assert.deepEqual(validateLearnedPattern(good), { ok: true }, good);
    }
  });

  test('a real signature-pattern (escaped mine) is usable', () => {
    assert.equal(validateLearnedPattern('network example\\.com').ok, true);
    assert.equal(validateLearnedPattern('git push --force origin main').ok, true);
  });
});

// The hot-path memoized form must agree with the full validator for every input.
describe('approval-rule-validity: learnedPatternUsable mirrors validateLearnedPattern.ok', () => {
  test('same verdicts, cached per pattern string', () => {
    const patterns = ['bash command', 'Edit', 'fetch', ':', 'ls\\s', '\\s*', 'network raw\\.githubusercontent\\.com', 'npm install'];
    for (const p of patterns) {
      assert.equal(learnedPatternUsable(p), validateLearnedPattern(p).ok, p);
      assert.equal(learnedPatternUsable(p), validateLearnedPattern(p).ok, `${p} (cached)`);
    }
    assert.equal(learnedPatternUsable('bash command'), false);
    assert.equal(learnedPatternUsable('git status'), true);
  });
});
