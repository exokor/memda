// @test-inputs: ../../../lib/**/*.js
// Physical reader of the lib JS envelope: the walk reads every `lib/**/*.js` except
// lib/model-id-rule.js, the one canonical rule file, and flags any copy of the model-id spelling.
// The envelope intentionally includes that single unread exception - the canonical parser has no
// negative glob - and is a terminal text-read surface, not an executable dependency.
'use strict';
const S = require('../state');
const assert = require('node:assert/strict');



// ---------------------------------------------------------------------------------------------
// The ONE
// model-id rule. A Portkey model-catalog id (`@slug/model`) and an OpenRouter latest alias
// (`~vendor/x-latest`) are accepted; a leading `-` is still refused (CWE-88), which is the only
// reason the rule exists — the id rides argv as the operand of `--model` / `-m`, and the agent is
// spawned from an argv array with no shell.
// ---------------------------------------------------------------------------------------------
S.describe('one model-id rule: @ (Portkey catalog) and ~ (OpenRouter latest) are accepted, a leading dash is not', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { isValidOverrideModel, applyLaunchModelOverride } = require('../../../lib/launch-model-override');
  const { validateSessionModelIntentRequest } = require('../../../lib/session-model-intent-contract');
  const { createLeadModelTransitionStore } = require('../../../lib/lead-model-transition-store');
  const root = path.join(S.__dirname, '..');

  S.it('accepts every id family this machine\'s catalogs serve, including the two prefix shapes', () => {
    const accepted = [
      '@modal/deepseek-v4p1-flash',
      '@openrouter/deepseek/deepseek-v4.1-flash',
      '~deepseek/deepseek-flash-latest',
      '~typesafe/jev-latest',
      'us.anthropic.claude-fable-5-1-v1:0',
      'accounts/fireworks/models/gpt-oss-120b',
      'anthropic.claude-3-5-sonnet@20240620',
      'claude-opus-5-5[1m]',
      'deepseek/deepseek-v4.1-flash',
    ];
    for (const id of accepted) assert.equal(isValidOverrideModel(id), true, id);
  });

  S.it('still refuses an option-shaped, malformed, over-long or non-string id', () => {
    const refused = ['-m', '--model=x', '--dangerously-skip-permissions', '-', '', 'a b', 'x;rm', '$(id)', 'a=b',
      `@${'a'.repeat(200)}`];
    for (const id of refused) assert.equal(isValidOverrideModel(id), false, JSON.stringify(id));
    assert.equal(`@${'a'.repeat(200)}`.length, 201, 'the over-long case is 201 characters');
    for (const value of [null, undefined, 42, {}, [], true]) {
      assert.equal(isValidOverrideModel(value), false, `non-string ${String(value)}`);
    }
  });

  S.it('places a @/~ id as the operand of --model / -m and still refuses a dash-led id', () => {
    const claude = applyLaunchModelOverride({ agentType: 'claude', args: ['--resume', 'abc'], model: '@modal/deepseek-v4p1-flash' });
    assert.deepEqual(claude, { args: ['--resume', 'abc', '--model', '@modal/deepseek-v4p1-flash'], applied: true, reason: '' });
    const codex = applyLaunchModelOverride({ agentType: 'codex', args: ['--cd', '/w', 'resume', 't1'], model: '~deepseek/deepseek-flash-latest' });
    assert.equal(codex.applied, true);
    assert.deepEqual(codex.args, ['--cd', '/w', '-m', '~deepseek/deepseek-flash-latest', 'resume', 't1']);
    assert.ok(codex.args.indexOf('-m') < codex.args.indexOf('resume'), '-m is a global flag and precedes `resume`');
    assert.deepEqual(applyLaunchModelOverride({ agentType: 'claude', args: ['--resume', 'abc'], model: '-x' }),
      { args: ['--resume', 'abc'], applied: false, reason: 'invalid_model' });
  });

  S.it('the intent contract accepts @/~ ids and still throws for a dash-led one', () => {
    const request = (modelId) => ({ modelId, effort: null, scope: 'session', effortOnly: false });
    assert.equal(validateSessionModelIntentRequest(request('@modal/x')).modelId, '@modal/x');
    assert.equal(validateSessionModelIntentRequest(request('~v/x-latest')).modelId, '~v/x-latest');
    for (const bad of ['-x', '--model=x', '-']) {
      assert.throws(() => validateSessionModelIntentRequest(request(bad)), /request\.modelId is not a bounded model id/, bad);
    }
  });

  S.it('the transition store journals and reads back a transition whose request modelId is "@modal/x"', (t) => {
    const Database = require('better-sqlite3');
    const db = new Database(':memory:');
    t.after(() => db.close());
    // The real v49 shape (lib/migrations/v49-coding-model-transitions.js) minus the cross-table
    // references, exactly as tests/codex-source-handoff.test.js builds it.
    db.exec(`CREATE TABLE coding_model_transitions (
      transition_id TEXT PRIMARY KEY, ctm_session_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision >= 0),
      source_generation INTEGER NOT NULL CHECK(source_generation >= 0),
      target_generation INTEGER NOT NULL CHECK(target_generation > source_generation),
      source_recipe_id TEXT NOT NULL, source_recipe_json TEXT NOT NULL CHECK(json_valid(source_recipe_json)),
      target_recipe_id TEXT NOT NULL, target_recipe_json TEXT NOT NULL CHECK(json_valid(target_recipe_json)),
      request_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(request_json)),
      profile_fingerprint TEXT,
      state TEXT NOT NULL CHECK(state IN ('queued','preparing','compacting','verified','handing_off','awaiting_turn','committed','failed','cancelled')),
      checkpoint TEXT, completed_turn_id TEXT, reason TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;`);
    const store = createLeadModelTransitionStore({ getCoreDb: () => db,
      modelIntentStore: { readOnHandle: () => null, commitFromTransitionOnHandle: () => ({}) } });
    const recipe = (id, processGeneration) => ({ id, sessionId: 'ctm-model-id', providerThreadId: 'thread-model-id',
      harness: 'claude-code', providerId: 'anthropic', processGeneration });
    const begin = (transitionId, request) => store.begin({ transitionId, ctmSessionId: 'ctm-model-id',
      sourceGeneration: 0, targetGeneration: 1,
      sourceRecipeId: `${transitionId}:source`, sourceRecipe: recipe(`${transitionId}:source`, 0),
      targetRecipeId: `${transitionId}:target`, targetRecipe: recipe(`${transitionId}:target`, 1), request });
    assert.equal(begin('t-model-id-at', { modelId: '@modal/x', scope: 'session', effortOnly: false }).state, 'queued');
    assert.equal(store.get('t-model-id-at').request.modelId, '@modal/x', 'the catalog id round-trips verbatim');
    assert.equal(begin('t-model-id-tilde', { modelId: '~v/x-latest', scope: 'session', effortOnly: false }).state, 'queued');
    assert.equal(store.get('t-model-id-tilde').request.modelId, '~v/x-latest');
    assert.throws(() => begin('t-model-id-dash', { modelId: '-x', scope: 'session', effortOnly: false }),
      /transition request modelId is invalid/);
    assert.equal(store.get('t-model-id-dash'), null, 'a refused request writes no journal row');
  });

  S.it('a routed launch recipe keeps a @/~ wire model id (the recipe copy used to drop ~ silently)', () => {
    const { modelExecutionRecipeMetadata } = require('../../../lib/model-execution-recipe-metadata');
    const recipe = (wireModelId) => ({ version: 1, ctmSessionId: 's1', processGeneration: 1, harness: 'codex-cli',
      providerThreadId: null, routeId: 'r1', wireModelId, profileFingerprint: 'a'.repeat(64),
      factsRevision: 'b'.repeat(64), transitionId: null });
    for (const id of ['@modal/deepseek-v4p1-flash', '~deepseek/deepseek-flash-latest', 'deepseek/deepseek-v4.1-flash']) {
      assert.equal(modelExecutionRecipeMetadata(recipe(id)).modelExecutionRecipe?.wireModelId, id, id);
    }
    assert.equal(modelExecutionRecipeMetadata(recipe('-x')).modelExecutionRecipe, undefined);
  });

  // The ONE model-id rule lives in lib/model-id-rule.js (re-exported by launch-model-override.js). Copies have forked twice:
  // An earlier change admitted a leading '-', and three recipe/settings copies refused '~'. No other lib/ file
  // may declare a *MODEL_ID* regex constant or re-type a spelling the rule has had.
  const MODEL_ID_SPELLINGS = [
    /^[A-Za-z0-9][A-Za-z0-9._:/@+\-[\]]*$/, /^[A-Za-z0-9][A-Za-z0-9._:/@+\-\[\]]*$/,
    /^[~A-Za-z0-9._:\/@+-]{1,160}$/, /^[A-Za-z0-9@][A-Za-z0-9@._:/+-]{0,255}$/,
    /^[A-Za-z0-9@][A-Za-z0-9@._:/+-]*$/, /^[A-Za-z0-9@~][A-Za-z0-9._:/@+~\-[\]]*$/,
  ].map((re) => `/${re.source}/`);
  function modelIdRuleCopies(file, text) {
    return text.split('\n').flatMap((line, index) => {
      const copy = /\bconst\s+[A-Z_]*MODEL_ID[A-Z_]*\s*=\s*\//.test(line)
        || MODEL_ID_SPELLINGS.some((spelling) => line.includes(spelling));
      // BARE_SCALAR_RE is a TOML unquoted-scalar grammar that shares the old spelling.
      const allowed = file === 'lib/session-model-launch-policy.js' && /\bBARE_SCALAR_RE\b/.test(line);
      return copy && !allowed ? [`${file}:${index + 1}`] : [];
    });
  }

  S.it('no lib/ file outside model-id-rule.js re-declares the model-id rule', () => {
    const files = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.js')) files.push(path.relative(root, full).split(path.sep).join('/'));
      }
    };
    walk(path.join(root, 'lib'));
    const copies = files.filter((file) => file !== 'lib/model-id-rule.js')
      .flatMap((file) => modelIdRuleCopies(file, fs.readFileSync(path.join(root, file), 'utf8')));
    assert.deepEqual(copies, []);
    // The scan bites: each removed copy, verbatim from an earlier revision, is flagged.
    for (const [file, line] of [
      ['lib/session-model-intent-contract.js', 'const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+\\-\\[\\]]*$/;'],
      ['lib/usage-ledger/task-coordinator.js', 'const ROUTE_MODEL_ID_RE = /^[~A-Za-z0-9._:\\/@+-]{1,160}$/;'],
      ['lib/model-execution-recipe-metadata.js', 'const CANONICAL_MODEL_ID_PATTERN = /^[A-Za-z0-9@][A-Za-z0-9@._:/+-]{0,255}$/;'],
      ['lib/history-transition-read-op.js', '  if (!boundedString(settings.model, 256, /^[A-Za-z0-9@][A-Za-z0-9@._:/+-]*$/)'],
      ['lib/session-model-launch-policy.js', 'const OTHER = /^[A-Za-z0-9][A-Za-z0-9._:/@+\\-[\\]]*$/;'],
    ]) assert.deepEqual(modelIdRuleCopies(file, line), [`${file}:1`], line);
    assert.deepEqual(modelIdRuleCopies('lib/session-model-launch-policy.js',
      'const BARE_SCALAR_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+\\-[\\]]*$/;'), []);
  });
});
// -------------------------------------------------------------------------------------------------
// Truthful recursive source-input metadata for the two REAL scanners in this fragment tree.
//
// init/02.js `productionJsFilesMatching` walks `root = path.join(S.__dirname, '..')` (the
// CTM component) for `.js` text and reads every match; init/07.js walks
// `lib/**` and reads every `.js` except `lib/model-id-rule.js`. Both are RECURSIVE source-text
// reads, not executable dependencies. Under the state-dir handoff (`S.__dirname`) the resolver can
// no longer reach them, so the declarations below re-state those surfaces as READ inputs. The
// envelopes are deliberately conservative: the canonical declared-input parser has no exclusion
// syntax, so the root envelope also covers scanner-excluded trees (tests/docs/dot dirs) and the lib
// envelope includes the intentionally unread `lib/model-id-rule.js`.
// -------------------------------------------------------------------------------------------------
const inputDigestLib = require('../../../../../tools/test-input-digest');
const inputGraphLib = require('../../../../../tools/test-impact-graph');
const inputFs = require('node:fs');
const inputPath = require('node:path');
const inputCrypto = require('node:crypto');
const inputAcorn = require('../../../../../node_modules/acorn');

const inputRepoRoot = require('@memda/shared/repo-root').resolveRepoRoot(__dirname);
// The workspace directories, from the layout table (`packages/ctm`/`packages/agent` in this
// checkout): the read-set controls below name
// repository-relative files, so their directories are read off the table, never spelled.
const inputLayout = require('../../../../../tools/lib-repo-layout');
const inputDirs = inputLayout.projectDirs();
const inputCtmDir = inputDirs.ctm;
const inputAgentDir = inputDirs[inputLayout.NAME_TO_PROJECT.get('@memda/agent')];
const inputEntryRel = 'packages/ctm/tests/native-agent-model-args.test.js';
const inputFragmentRel = 'packages/ctm/tests/native-agent-model-args.test';
const inputReaderRels = [`${inputFragmentRel}/init/02.js`, `${inputFragmentRel}/init/07.js`];
const inputOtherRels = ['state.js', 'parts/01-run-lead.js', 'init/01.js', 'init/03.js', 'init/04.js', 'init/05.js', 'init/06.js']
  .map((rel) => `${inputFragmentRel}/${rel}`);

function inputWalk(node, visit) {
  if (!node || typeof node !== 'object') return;
  if (typeof node.type === 'string') visit(node);
  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end') continue;
    const value = node[key];
    if (Array.isArray(value)) value.forEach((child) => inputWalk(child, visit));
    else inputWalk(value, visit);
  }
}

S.it('declared recursive production-JS read surfaces cover the real scanner reads and select this entry', () => {
  const readSrc = (rel) => inputFs.readFileSync(inputPath.join(inputRepoRoot, rel), 'utf8');
  const entrySrc = readSrc(inputEntryRel);
  const readerSrc = inputReaderRels.map(readSrc);
  const [init02Src, init07Src] = readerSrc;
  const parse = (text) => inputAcorn.parse(text, { ecmaVersion: 'latest', sourceType: 'script' });
  const entryAst = parse(entrySrc);
  const init02Ast = parse(init02Src);
  const init07Ast = parse(init07Src);

  // (1) Bind S.__dirname through the entry's own assignment, then derive each reader's scan root.
  const stateDirBindings = [];
  inputWalk(entryAst, (node) => {
    if (node.type !== 'AssignmentExpression') return;
    if (node.left.type !== 'MemberExpression' || node.left.object.name !== 'S') return;
    if (node.left.property.name !== '__dirname') return;
    stateDirBindings.push(node.right);
  });
  assert.equal(stateDirBindings.length, 1, 'the entry binds S.__dirname exactly once');
  assert.equal(stateDirBindings[0].type, 'Identifier');
  assert.equal(stateDirBindings[0].name, '__dirname', 'the state dir is the entry __dirname itself, not a copy');

  const stateDirJoins = (ast) => {
    const joins = [];
    inputWalk(ast, (node) => {
      if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression') return;
      if (node.callee.object.name !== 'path' || node.callee.property.name !== 'join') return;
      const [first, ...rest] = node.arguments;
      if (!first || first.type !== 'MemberExpression' || first.object.name !== 'S' || first.property.name !== '__dirname') return;
      joins.push(rest.map((arg) => arg.value).join('/'));
    });
    return joins;
  };
  assert.deepEqual(stateDirJoins(init02Ast), ['..'], 'init/02 scans the component dir (state dir + ..)');
  assert.deepEqual(stateDirJoins(init07Ast), ['..'], 'init/07 binds the same component dir');

  const suffixes = (ast) => {
    const out = [];
    inputWalk(ast, (node) => {
      if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && node.callee.property.name === 'endsWith') out.push(node.arguments[0] && node.arguments[0].value);
    });
    return out;
  };
  const namedVariable = (ast, name) => {
    const found = [];
    inputWalk(ast, (node) => {
      if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.id.name === name) found.push(node);
    });
    assert.equal(found.length, 1, `${name} must identify one actual scanner binding`);
    return found[0];
  };
  const memberCalls = (node, object, method) => {
    const found = [];
    inputWalk(node, (child) => {
      if (child.type === 'CallExpression' && child.callee.type === 'MemberExpression'
          && child.callee.object.type === 'Identifier' && child.callee.object.name === object
          && child.callee.property.name === method) found.push(child);
    });
    return found;
  };
  const scanner02 = namedVariable(init02Ast, 'productionJsFilesMatching').init;
  const walk02 = namedVariable(scanner02, 'walk').init;
  const walk07 = namedVariable(init07Ast, 'walk').init;
  for (const [label, walker] of [['init/02', walk02], ['init/07', walk07]]) {
    assert.equal(walker.type, 'ArrowFunctionExpression', `${label} has its actual recursive walker`);
    assert.deepEqual(suffixes(walker), ['.js'], `${label} actual walker filters only .js`);
    const listing = memberCalls(walker, 'fs', 'readdirSync');
    assert.equal(listing.length, 1, `${label} has one directory enumeration in that walker`);
    assert.equal(listing[0].arguments[0].name, walker.params[0].name,
      `${label} enumerates that walker's own directory parameter`);
  }
  const scanReads02 = memberCalls(walk02, 'fs', 'readFileSync');
  assert.equal(scanReads02.length, 1, 'init/02 reads source text inside that same walker');
  assert.equal(scanReads02[0].arguments[0].name, 'full');
  const full02 = namedVariable(walk02, 'full').init;
  assert.equal(full02.callee.object.name, 'path');
  assert.equal(full02.callee.property.name, 'join');
  assert.equal(full02.arguments[0].name, walk02.params[0].name);
  const rootCalls02 = [];
  inputWalk(scanner02, (node) => {
    if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'walk'
        && node.arguments[0] && node.arguments[0].name === 'root') rootCalls02.push(node);
  });
  assert.equal(rootCalls02.length, 1, 'the component scanner starts its own walker at the bound root');
  assert.equal(memberCalls(walk07, 'files', 'push').length, 1, 'the lib walker fills the file list the source reader consumes');
  const libReaders = memberCalls(init07Ast, 'fs', 'readFileSync').filter((node) => {
    const arg = node.arguments[0];
    return arg && arg.type === 'CallExpression' && arg.callee.object && arg.callee.object.name === 'path'
      && arg.callee.property.name === 'join' && arg.arguments[0].name === 'root' && arg.arguments[1].name === 'file';
  });
  assert.equal(libReaders.length, 1, 'the lib source reader reads root/file from the collected file list');

  const excludedNames = [];
  let dotSkip = 0;
  inputWalk(init02Ast, (node) => {
    if (node.type === 'BinaryExpression' && node.operator === '===') {
      const sides = [node.left, node.right];
      const named = sides.find((side) => side.type === 'MemberExpression' && side.property.name === 'name');
      const literal = sides.find((side) => side.type === 'Literal');
      if (named && literal && typeof literal.value === 'string') excludedNames.push(literal.value);
    }
    if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && node.callee.property.name === 'startsWith'
        && node.arguments[0] && node.arguments[0].value === '.') dotSkip += 1;
  });
  assert.deepEqual(excludedNames.sort(), ['docs', 'node_modules', 'playwright-report', 'test-results', 'tests', 'tests-e2e', 'tests-integration'].sort(),
    'the component walker skips exactly these names');
  assert.equal(dotSkip, 1, 'the walker skips dot names');

  // server.js is the split entry LOADER, so its pin read goes through the logical source
  // (`readLogicalSource('packages/ctm/server.js')`, the split retarget)
  // instead of `fs.readFileSync(path.join(root, 'server.js'))`; both spellings name the same
  // component-root-relative file. The walker above reads server.js the same way, so the result is
  // the distinct file set -- what "closed set" means here -- not the call-site count.
  const rootRelativeReads = (ast, rootName) => {
    const targets = new Set();
    const canonicalLogicalTarget = argument => require('../../helpers/logical-read-entry').logicalReadEntry(argument, {
      fromRelPath: inputReaderRels[0], testsRepoRel: inputCtmDir,
      joinSegments(joined) {
        assert.equal(joined.type, 'CallExpression');
        assert.equal(joined.callee.object.name, 'path');
        assert.equal(joined.callee.property.name, 'join');
        assert.equal(joined.arguments[0].name, rootName);
        assert.ok(joined.arguments.slice(1).every(arg => arg.type === 'Literal' && typeof arg.value === 'string'));
        return { segments: joined.arguments.slice(1).map(arg => arg.value), dynamicArgs: [] };
      },
    });
    inputWalk(ast, (node) => {
      if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'readLogicalSource') {
        const logicalArg = node.arguments[0];
        if (logicalArg && logicalArg.type === 'Literal' && typeof logicalArg.value === 'string'
            && logicalArg.value.startsWith('packages/ctm/')) {
          targets.add(logicalArg.value.slice('packages/ctm/'.length));
        } else if (logicalArg && logicalArg.type === 'CallExpression'
            && logicalArg.callee.type === 'MemberExpression' && logicalArg.callee.property.name === 'resolve') {
          targets.add(canonicalLogicalTarget(logicalArg));
        }
        // Dynamic LOGICAL_ENTRIES.get(...) reads belong to the recursive scanner audited above;
        // this set records only the separately anchored pin reads.
        return;
      }
      if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression') return;
      const helper = node.callee.object;
      if (!node.callee.computed && node.callee.property.name === 'readLogicalSource'
          && helper.type === 'CallExpression' && helper.callee.name === 'require'
          && helper.arguments.length === 1 && helper.arguments[0].value === '../../helpers/source-slice') {
        const target = canonicalLogicalTarget(node.arguments[0]);
        targets.add(target);
        return;
      }
      if (node.callee.object.name !== 'fs' || !['readFileSync', 'readdirSync'].includes(node.callee.property.name)) return;
      const arg = node.arguments[0];
      if (!arg || arg.type !== 'CallExpression' || !arg.callee.property || arg.callee.property.name !== 'join') return;
      if (arg.arguments[0].type !== 'Identifier' || arg.arguments[0].name !== rootName) return;
      targets.add(arg.arguments.slice(1).map((part) => part.value).join('/'));
    });
    return [...targets];
  };
  assert.deepEqual(rootRelativeReads(init02Ast, 'root').sort(),
    ['lib/api/session-attach.js', 'lib/session-create/provider-process.js', 'server.js'],
    'the three anchored pin reads are the real closed set');
  const walkStarts = [];
  inputWalk(init07Ast, (node) => {
    if (node.type !== 'CallExpression' || node.callee.type !== 'Identifier' || node.callee.name !== 'walk') return;
    const arg = node.arguments[0];
    if (!arg || arg.type !== 'CallExpression' || !arg.callee.property || arg.callee.property.name !== 'join') return;
    walkStarts.push(arg.arguments.map((part) => (part.type === 'Literal' ? part.value : `<${part.name || part.type}>`)).join('/'));
  });
  assert.deepEqual(walkStarts, ['<root>/lib'], 'init/07 walks the lib subtree from the SAME bound root');

  const exceptionLiterals = [];
  inputWalk(init07Ast, (node) => {
    if (node.type !== 'BinaryExpression' || node.operator !== '!==') return;
    const literal = [node.left, node.right].find((side) => side.type === 'Literal');
    if (literal && typeof literal.value === 'string') exceptionLiterals.push(literal.value);
  });
  assert.ok(exceptionLiterals.includes('lib/model-id-rule.js'), 'init/07 excepts exactly the canonical rule file');

  // (2) The declared envelopes, parsed by the canonical first-40-lines parser.
  const globsOf = (rel) => inputDigestLib.parseDeclaredInputsFromText(inputPath.join(inputRepoRoot, rel), readSrc(rel));
  const componentRoot = inputPath.resolve(inputPath.dirname(inputPath.join(inputRepoRoot, inputEntryRel)), ...stateDirJoins(init02Ast)[0].split('/'));
  const rootEnvelope = inputPath.join(componentRoot, '**/*.js');
  const libEnvelope = inputPath.join(componentRoot, 'lib/**/*.js');
  assert.deepEqual(globsOf(inputEntryRel), [rootEnvelope], 'the logical entry declares the component root JS envelope');
  assert.deepEqual(globsOf(inputReaderRels[0]), [rootEnvelope], 'init/02 declares the same normalized root envelope as the entry');
  assert.deepEqual(globsOf(inputReaderRels[1]), [libEnvelope], 'init/07 declares the lib JS envelope');
  const narrowReaderRel = `${inputFragmentRel}/init/03.js`;
  const narrowTarget = `${inputCtmDir}/server/parts/32-resume-lifecycle.js`;
  for (const rel of inputOtherRels) {
    const expected = rel === narrowReaderRel ? [inputPath.join(inputRepoRoot, narrowTarget)] : [];
    assert.deepEqual(globsOf(rel), expected, `${rel} declares only its exact source input, never a recursive envelope`);
  }

  // (3) Coverage of the real read set and of future dirs, with explicit negative controls.
  const rootRe = inputGraphLib.globRe('packages/ctm/**/*.js');
  const libRe = inputGraphLib.globRe('packages/ctm/lib/**/*.js');
  const futureRoot = 'packages/ctm/future-root.js';
  const futureDeep = 'packages/ctm/lib/future/deep.js';
  for (const rel of ['packages/ctm/server.js', 'packages/ctm/lib/api/session-attach.js',
    'packages/ctm/lib/session-create/provider-process.js', futureRoot, futureDeep]) {
    assert.ok(rootRe.test(rel), `${rel} must be covered by the root envelope`);
  }
  assert.ok(libRe.test('packages/ctm/lib/model-id-rule.js'), 'the lib envelope conservatively includes the intentionally unread rule file');
  // Documented conservative excess: the component walker skips dot names, but the root envelope is a
  // plain `**/*.js`, so a `.js` file under a dot directory is still declared.
  assert.ok(rootRe.test('packages/ctm/.hidden/x.js'), 'the root envelope knowingly includes dot-tree .js files');
  // Only the component's own .js tree is declared: not other extensions, not other components.
  for (const rel of ['packages/ctm/package.json', 'packages/ctm/input.mjs', 'packages/ctm/lib/input.cjs', 'packages/agent/lib/other.js']) {
    assert.equal(rootRe.test(rel), false, `${rel} is deliberately outside the root envelope`);
  }

  // (4) Canonical expansion over a synthetic tracked-file world: complete, deletion- and mutation-sensitive.
  // The world carries the AST-derived real read set (path set from the source, synthetic bytes) plus
  // future paths that do not exist yet, so coverage is proved for both.
  const pinTargets = [...rootRelativeReads(init02Ast, 'root').map((rel) => `packages/ctm/${rel}`), narrowTarget];
  const ownTexts = new Map([inputEntryRel, ...inputReaderRels, ...inputOtherRels].map((rel) => [rel, readSrc(rel)]));
  const synthetic = new Map(ownTexts);
  for (const rel of [...pinTargets, futureRoot, futureDeep, 'packages/ctm/lib/other.js']) synthetic.set(rel, `source:${rel}\n`);
  synthetic.set('packages/ctm/package.json', '{}\n');
  const shaOf = (map) => new Map([...map].map(([rel, text]) => [rel, inputCrypto.createHash('sha1').update(text).digest('hex')]));
  for (const [, sha] of shaOf(synthetic)) assert.match(sha, /^[0-9a-f]{40}$/);
  // All executable-member text and blob identities belong to this bounded world. A missing read
  // fails closed instead of silently borrowing the checkout and hiding an incomplete fixture.
  const readThrough = (map) => (rel) => {
    if (map.has(rel)) return map.get(rel);
    throw new Error(`unexpected declared-input read: ${rel}`);
  };
  const declarations = { readText: readThrough(ownTexts) };
  const expand = (map) => inputDigestLib.declaredTestInputShas(inputRepoRoot, [inputEntryRel, ...inputReaderRels, narrowReaderRel], { blobShaOf: shaOf(map), ...declarations });
  const rows = new Map(expand(synthetic));
  for (const rel of ['packages/ctm/server.js', futureRoot, futureDeep]) assert.ok(rows.has(rel), `${rel} must expand into the declared inputs`);
  assert.equal(rows.has('packages/ctm/package.json'), false, 'a non-JS tracked file is never auto-declared');
  const mutated = new Map(synthetic);
  mutated.set('packages/ctm/server.js', `${synthetic.get('packages/ctm/server.js')}\n// mutation\n`);
  assert.notEqual(new Map(expand(mutated)).get('packages/ctm/server.js'), rows.get('packages/ctm/server.js'),
    'a mutated production JS file must move its declared input sha');
  const deleted = new Map(synthetic);
  deleted.delete('packages/ctm/server.js');
  assert.equal(new Map(expand(deleted)).has('packages/ctm/server.js'), false, 'a deleted production JS file leaves the declared set');

  // (5) Selection linkage on a bounded graph built from the real loader requires plus the declarations.
  const entryAbs = inputPath.join(inputRepoRoot, inputEntryRel);
  const parsedEntry = inputGraphLib.parseFile(inputEntryRel, entrySrc);
  assert.equal(parsedEntry.scanError, null, 'the entry must parse');
  const execTargets = parsedEntry.edges
    .map((spec) => inputGraphLib.resolveSpecifier(entryAbs, spec, inputRepoRoot, inputGraphLib.DEFAULT_ROOTS))
    .map((abs) => abs && inputPath.relative(inputRepoRoot, abs))
    .filter(Boolean);
  assert.equal(execTargets.length, 9, 'the loader requires state + one part + seven init files');
  const declaredTargets = [...new Set([...rows.keys(), futureRoot, futureDeep])];
  const boundedGraph = {
    edges: new Map([[inputEntryRel, new Set(execTargets)]]),
    reverse: new Map(execTargets.map((rel) => [rel, new Set([inputEntryRel])])),
    readEdges: new Map([[inputEntryRel, new Set(declaredTargets)]]),
    readReverse: new Map(declaredTargets.map((rel) => [rel, new Set([inputEntryRel])])),
    execEdges: new Map(),
    execReverse: new Map(),
    dynamicCounts: new Map(),
    scanErrors: new Map(),
  };
  const closure = inputDigestLib.closureFor(boundedGraph, inputEntryRel);
  for (const rel of execTargets) assert.ok(closure.has(rel), `${rel} must be inside the logical entry executable closure`);
  for (const rel of ['packages/ctm/server.js', 'packages/ctm/lib/api/session-attach.js',
    'packages/ctm/lib/session-create/provider-process.js', futureRoot, futureDeep]) {
    const hit = inputGraphLib.selectTests(boundedGraph, [rel], { tests: [inputEntryRel] });
    assert.ok(hit.selected.has(inputEntryRel), `${rel} must select the logical entry`);
    assert.deepEqual(hit.unmapped, [], `${rel} must be a known graph input`);
  }
  for (const rel of [`${inputCtmDir}/package.json`, `${inputCtmDir}/input.mjs`, `${inputAgentDir}/lib/other.js`]) {
    const hit = inputGraphLib.selectTests(boundedGraph, [rel], { tests: [inputEntryRel] });
    assert.equal(hit.selected.has(inputEntryRel), false, `${rel} must not select the logical entry`);
    assert.deepEqual(hit.unmapped, [rel], `${rel} stays an acknowledged control`);
  }
  const digestOf = (map) => inputDigestLib.digestForTest(inputEntryRel, {
    graph: boundedGraph,
    rootDir: inputRepoRoot,
    tier: 'unit',
    resourceClass: ['pure'],
    blobShaOf: shaOf(map),
    readText: readThrough(map),
    assetDigestFor: () => inputCrypto.createHash('sha256').update('fixed-input-assets').digest('hex'),
  }).digest;
  const base = digestOf(synthetic);
  assert.match(base, /^[0-9a-f]{64}$/, 'the bounded probe yields a valid digest');
  for (const rel of [...pinTargets, futureRoot, futureDeep]) {
    const changed = new Map(synthetic);
    changed.set(rel, `${synthetic.get(rel)}\n// target mutation\n`);
    assert.notEqual(digestOf(changed), base, `${rel} must move the final logical entry digest`);
  }
  const futureDeleted = new Map(synthetic);
  futureDeleted.delete(futureDeep);
  assert.notEqual(digestOf(futureDeleted), base, 'deleting a future deep JS input invalidates the digest');
  const futureAdded = new Map(synthetic);
  futureAdded.set(`${inputCtmDir}/new-dir/future.js`, 'new future input\n');
  assert.notEqual(digestOf(futureAdded), base, 'a future directory JS input joins the digest through its envelope');
  const controlMutated = new Map(synthetic);
  controlMutated.set(`${inputCtmDir}/package.json`, '{"mutated":true}\n');
  assert.equal(digestOf(controlMutated), base, 'a file outside the envelopes must not move the digest');
});
