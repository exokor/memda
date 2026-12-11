'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');

const { parseObjectiveContract, ObjectiveMode, RequirementStatus } = require('./objective-contract');
const {
  VerificationStatus,
  VerificationReason,
  createVerificationResult,
} = require('./goal-state');
const { detectVerificationHooks, runCommand } = require('../project-verification');
const {
  normalizeArtifactManifest,
  decideVerificationApplicability,
  validateArtifactManifestFiles,
} = require('./artifact-manifest');

const VerificationPlanReason = Object.freeze({
  EXPLICIT_USER_COMMAND: 'explicit_user_command',
  REPOSITORY_POLICY: 'repository_policy',
  OWNING_PROJECT: 'owning_project',
  SAFE_DEFAULT: 'safe_default',
  NO_SAFE_VERIFIER: 'no_safe_verifier',
  NOT_REQUIRED: 'not_required',
});

const PLAN_REASONS = new Set(Object.values(VerificationPlanReason));
const MANIFESTS = Object.freeze(['package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod']);

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

function requiredString(value, name) {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${name} must be a non-empty string`);
  return value;
}

function safeRevision(value, name = 'workspaceRevision') {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`${name} must be a non-negative safe integer`);
  return value;
}

function inside(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function physicalDirectory(value, name) {
  const absolute = path.resolve(requiredString(value, name));
  let stat;
  try { stat = fs.statSync(absolute); } catch { throw new TypeError(`${name} must exist and be a directory`); }
  if (!stat.isDirectory()) throw new TypeError(`${name} must exist and be a directory`);
  return fs.realpathSync(absolute);
}

function physicalPathFromExistingAncestor(repositoryRoot, absolute, description) {
  let cursor = absolute;
  const missing = [];
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) throw new TypeError(`${description} has no existing ancestor`);
    missing.unshift(path.basename(cursor));
    cursor = parent;
  }
  const physicalAncestor = fs.realpathSync(cursor);
  if (!inside(repositoryRoot, physicalAncestor)) throw new TypeError(`${description} escapes repository root`);
  const reconstructed = path.resolve(physicalAncestor, ...missing);
  if (!inside(repositoryRoot, reconstructed)) throw new TypeError(`${description} escapes repository root`);
  return reconstructed;
}

function physicalProjectRoot(repositoryRoot, candidate, name) {
  const lexical = path.resolve(requiredString(candidate, name));
  const physical = physicalDirectory(lexical, name);
  if (!inside(repositoryRoot, physical)) throw new TypeError(`${name} escapes repository root`);
  return physical;
}

function normalizeCheck(raw, index, root) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError(`checks[${index}] must be an object`);
  const projectRoot = root
    ? physicalProjectRoot(root, raw.projectRoot, `checks[${index}].projectRoot`)
    : physicalDirectory(raw.projectRoot, `checks[${index}].projectRoot`);
  if (!Array.isArray(raw.requirementIds) || raw.requirementIds.length === 0) {
    throw new TypeError(`checks[${index}].requirementIds must be a non-empty array`);
  }
  const requirementIds = [...new Set(raw.requirementIds.map((id, idIndex) => (
    requiredString(id, `checks[${index}].requirementIds[${idIndex}]`)
  )))].sort();
  const check = {
    checkId: requiredString(raw.checkId || `check_${index + 1}`, `checks[${index}].checkId`),
    requirementIds,
    projectRoot,
    command: requiredString(raw.command, `checks[${index}].command`),
    source: requiredString(raw.source, `checks[${index}].source`),
  };
  if (raw.sourcePath != null) {
    check.sourcePath = containedRegularFile(root, raw.sourcePath, `checks[${index}].sourcePath`);
    if (!check.sourcePath) throw new TypeError(`checks[${index}].sourcePath must exist`);
  }
  return check;
}

function createVerificationPlan(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError('VerificationPlan must be an object');
  if (typeof raw.required !== 'boolean') throw new TypeError('VerificationPlan.required must be boolean');
  if (!PLAN_REASONS.has(raw.reason)) throw new TypeError(`unknown VerificationPlan reason: ${String(raw.reason)}`);
  if (!Array.isArray(raw.checks)) throw new TypeError('VerificationPlan.checks must be an array');
  const repositoryRoot = physicalDirectory(raw.repositoryRoot || process.cwd(), 'VerificationPlan.repositoryRoot');
  const workspaceRevision = safeRevision(raw.workspaceRevision, 'VerificationPlan.workspaceRevision');
  const checks = raw.checks.map((check, index) => normalizeCheck(check, index, repositoryRoot));
  if (raw.required && raw.reason !== VerificationPlanReason.NO_SAFE_VERIFIER && checks.length === 0) {
    throw new TypeError('required VerificationPlan must contain checks unless no safe verifier exists');
  }
  if (!raw.required && (raw.reason !== VerificationPlanReason.NOT_REQUIRED || checks.length !== 0)) {
    throw new TypeError('non-required VerificationPlan must be not_required with no checks');
  }
  if (raw.reason === VerificationPlanReason.NO_SAFE_VERIFIER && (!raw.required || checks.length !== 0)) {
    throw new TypeError('no_safe_verifier VerificationPlan must be required with no checks');
  }
  const body = { required: raw.required, reason: raw.reason, repositoryRoot, workspaceRevision, checks };
  const expectedPlanId = `verification_plan_${sha256(stableJson(body)).slice(0, 24)}`;
  if (raw.planId != null && raw.planId !== expectedPlanId) throw new TypeError('VerificationPlan.planId does not match plan contents');
  return deepFreeze({ planId: expectedPlanId, ...body });
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function containedRegularFile(repositoryRoot, file, description) {
  const lexical = path.resolve(file);
  if (!inside(repositoryRoot, lexical)) throw new TypeError(`${description} escapes repository root`);
  try { fs.lstatSync(lexical); } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  let physical;
  try { physical = fs.realpathSync(lexical); } catch {
    throw new TypeError(`${description} could not resolve to a regular file`);
  }
  if (!inside(repositoryRoot, physical)) throw new TypeError(`${description} escapes repository root`);
  if (!fs.statSync(physical).isFile()) throw new TypeError(`${description} must be a file`);
  return physical;
}

function readContainedJson(repositoryRoot, file, description) {
  const physical = containedRegularFile(repositoryRoot, file, description);
  return physical ? readJson(physical) : null;
}

function nearestManifestRoot(repositoryRoot, changedFile) {
  const absolute = path.resolve(repositoryRoot, changedFile);
  if (!inside(repositoryRoot, absolute)) throw new TypeError(`changed file escapes repository root: ${changedFile}`);
  const physical = physicalPathFromExistingAncestor(repositoryRoot, absolute, `changed file ${changedFile}`);
  let cursor = fs.existsSync(physical) && fs.statSync(physical).isDirectory() ? physical : path.dirname(physical);
  while (inside(repositoryRoot, cursor)) {
    for (const name of MANIFESTS) {
      const manifest = path.join(cursor, name);
      if (!fs.existsSync(manifest)) continue;
      containedRegularFile(repositoryRoot, manifest, `manifest ${manifest}`);
      return cursor;
    }
    if (cursor === repositoryRoot) break;
    cursor = path.dirname(cursor);
  }
  return null;
}

function manifestHooks(repositoryRoot, projectRoot = repositoryRoot) {
  const packagePath = containedRegularFile(
    repositoryRoot,
    path.join(projectRoot, 'package.json'),
    `manifest ${path.join(projectRoot, 'package.json')}`,
  );
  const packageJson = packagePath ? readJson(packagePath) : null;
  if (packageJson) {
    const scripts = packageJson.scripts || {};
    const useful = (name) => typeof scripts[name] === 'string'
      && scripts[name].trim().length > 0
      && !/no test specified/i.test(scripts[name]);
    if (useful('verify')) {
      return [{ command: 'npm run --silent verify', source: 'package.json', sourcePath: packagePath, scriptBody: scripts.verify }];
    }
    return ['test', 'lint'].filter(useful).map((name) => ({
      command: `npm run --silent ${name}`,
      source: 'package.json',
      sourcePath: packagePath,
      scriptBody: scripts[name],
    }));
  }
  const cargoPath = containedRegularFile(repositoryRoot, path.join(projectRoot, 'Cargo.toml'), `manifest ${path.join(projectRoot, 'Cargo.toml')}`);
  if (cargoPath) {
    return [{ command: 'cargo test', source: 'Cargo.toml', sourcePath: cargoPath }];
  }
  const goPath = containedRegularFile(repositoryRoot, path.join(projectRoot, 'go.mod'), `manifest ${path.join(projectRoot, 'go.mod')}`);
  if (goPath) {
    return [{ command: 'go test ./...', source: 'go.mod', sourcePath: goPath }];
  }
  const pythonPath = containedRegularFile(repositoryRoot, path.join(projectRoot, 'pyproject.toml'), `manifest ${path.join(projectRoot, 'pyproject.toml')}`);
  if (pythonPath) {
    return [{ command: 'python -m pytest', source: 'pyproject.toml', sourcePath: pythonPath }];
  }
  return [];
}

function workspacePatterns(repositoryRoot) {
  const packageJson = readContainedJson(
    repositoryRoot,
    path.join(repositoryRoot, 'package.json'),
    'repository package manifest',
  );
  const rawWorkspaces = Array.isArray(packageJson?.workspaces)
    ? packageJson.workspaces
    : packageJson?.workspaces?.packages;
  const patterns = Array.isArray(rawWorkspaces) ? rawWorkspaces : [];
  const pnpmFile = path.join(repositoryRoot, 'pnpm-workspace.yaml');
  if (fs.existsSync(pnpmFile)) {
    const physical = containedRegularFile(repositoryRoot, pnpmFile, 'pnpm workspace manifest');
    try {
      const parsed = yaml.load(fs.readFileSync(physical, 'utf8'));
      if (Array.isArray(parsed?.packages)) patterns.push(...parsed.packages);
    } catch (error) {
      throw new TypeError(`pnpm workspace manifest is invalid: ${error.message}`);
    }
  }
  return [...new Set(patterns.map((value) => String(value || '').trim()).filter(Boolean))];
}

function globRegex(pattern) {
  let source = '';
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === '*' && pattern[index + 1] === '*') {
      source += '.*';
      index += 1;
    } else if (char === '*') {
      source += '[^/]*';
    } else {
      source += char.replace(/[|\\{}()[\]^$+?.]/g, '\\$&');
    }
  }
  return new RegExp(`^${source.replace(/\/$/, '')}/?$`);
}

function declaredWorkspace(repositoryRoot, owner, patterns) {
  const relative = path.relative(repositoryRoot, owner).replace(/\\/g, '/');
  const included = patterns.filter((pattern) => !pattern.startsWith('!')).some((pattern) => globRegex(pattern).test(relative));
  const excluded = patterns.filter((pattern) => pattern.startsWith('!')).some((pattern) => globRegex(pattern.slice(1)).test(relative));
  return included && !excluded;
}

function workspaceIdentity(repositoryRoot, owner) {
  const packageJson = readContainedJson(
    repositoryRoot,
    path.join(owner, 'package.json'),
    `manifest ${path.join(owner, 'package.json')}`,
  );
  return {
    relative: path.relative(repositoryRoot, owner).replace(/\\/g, '/'),
    name: typeof packageJson?.name === 'string' ? packageJson.name : null,
  };
}

function normalizedSelector(value) {
  return String(value || '').replace(/^['"]|['"]$/g, '').replace(/^\.\//, '').replace(/\/$/, '');
}

function tokenizeShellWords(script) {
  const tokens = [];
  let token = '';
  let quote = null;
  let escaped = false;
  for (const char of script) {
    if (char === '\n' || char === '\r') {
      return null;
    } else if (escaped) {
      token += char;
      escaped = false;
    } else if (char === '\\' && quote !== "'") {
      escaped = true;
    } else if (quote) {
      if (char === quote) quote = null;
      else if (quote !== "'" && (char === '$' || char === '`' || char === '<' || char === '>'
        || char === '(' || char === ')' || char === '*' || char === '?'
        || char === '[' || char === ']' || char === '{' || char === '}'
        || (char === '~' && token.length === 0))) return null;
      else token += char;
    } else if (char === "'" || char === '"') {
      quote = char;
    } else if (/\s/.test(char)) {
      if (token) tokens.push(token);
      token = '';
    } else if (/[;&|]/.test(char)) {
      return null;
    } else if (char === '~' && token.length === 0) {
      return null;
    } else if (char === '$' || char === '`' || char === '<' || char === '>'
      || char === '(' || char === ')' || char === '*' || char === '?'
      || char === '[' || char === ']' || char === '{' || char === '}') {
      return null;
    } else {
      token += char;
    }
  }
  if (escaped || quote) return null;
  if (token) tokens.push(token);
  return tokens;
}

function optionParts(token) {
  const equals = token.indexOf('=');
  return equals === -1 ? [token, null] : [token.slice(0, equals), token.slice(equals + 1)];
}

function optionValues(tokens, names) {
  const values = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const [name, inlineValue] = optionParts(tokens[index]);
    if (!names.has(name)) continue;
    if (inlineValue != null) {
      if (!inlineValue) return null;
      values.push(inlineValue);
      continue;
    }
    const value = tokens[index + 1];
    if (!value || value.startsWith('-')) return null;
    values.push(value);
    index += 1;
  }
  return values;
}

function hasOption(tokens, names) {
  return tokens.some((token) => names.has(optionParts(token)[0]));
}

function hasUnsupportedOption(tokens, allowedNames) {
  return tokens.some((token) => token.startsWith('-') && !allowedNames.has(optionParts(token)[0]));
}

function consumedOperands(tokens, valueOptions, flagOptions) {
  const operands = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    const [name, inlineValue] = optionParts(token);
    if (valueOptions.has(name)) {
      if (inlineValue != null) {
        if (!inlineValue) return null;
      } else {
        const value = tokens[index + 1];
        if (!value || value.startsWith('-')) return null;
        index += 1;
      }
    } else if (flagOptions.has(name)) {
      if (inlineValue != null && inlineValue !== 'true') return null;
    } else if (token.startsWith('-')) {
      return null;
    } else {
      operands.push(token);
    }
  }
  return operands;
}

function exactCommandOperands(operands) {
  return operands.length === 1
    || (operands.length === 2 && (operands[0] === 'run' || operands[0] === 'run-script'));
}

function exactSelectorCoverage(selectors, identities) {
  if (!selectors || selectors.length !== identities.length) return false;
  const matched = new Set();
  for (const rawSelector of selectors) {
    const selector = normalizedSelector(rawSelector);
    if (!selector || selector.startsWith('!')) return false;
    const indexes = identities
      .map((identity, index) => ({ identity, index }))
      .filter(({ identity }) => selector === identity.relative || selector === identity.name)
      .map(({ index }) => index);
    if (indexes.length !== 1 || matched.has(indexes[0])) return false;
    matched.add(indexes[0]);
  }
  return matched.size === identities.length;
}

function scriptCoversAffectedWorkspaces(scriptBody, identities) {
  const script = String(scriptBody || '').trim();
  if (!script) return false;
  const tokens = tokenizeShellWords(script);
  if (!tokens || tokens.length === 0) return false;
  const manager = tokens[0];
  const args = tokens.slice(1);
  const disabling = new Set(['--no-workspaces', '--no-recursive']);
  if (hasOption(args, disabling)) return false;
  for (const token of args) {
    const [name, value] = optionParts(token);
    if ((name === '--workspaces' || name === '--recursive') && value != null && value !== 'true') return false;
  }
  const unsupportedNarrowing = new Set(['--include', '--exclude', '--scope', '--from', '--since', '--to']);
  if (hasOption(args, unsupportedNarrowing)) return false;

  if (manager === 'npm') {
    const allowed = new Set(['--workspaces', '-ws', '--workspace', '-w']);
    if (hasUnsupportedOption(args, allowed)) return false;
    const operands = consumedOperands(
      args,
      new Set(['--workspace', '-w']),
      new Set(['--workspaces', '-ws']),
    );
    if (!operands || !exactCommandOperands(operands)) return false;
    const selectors = optionValues(args, new Set(['--workspace', '-w']));
    if (selectors === null) return false;
    const broad = args.some((token) => token === '-ws'
      || token === '--workspaces'
      || token === '--workspaces=true');
    if (broad) return selectors.length === 0;
    return exactSelectorCoverage(selectors, identities);
  }

  if (manager === 'yarn') {
    if (hasUnsupportedOption(args, new Set())) return false;
    const operands = consumedOperands(args, new Set(), new Set());
    if (!operands) return false;
    const broad = operands.length === 4
      && operands[0] === 'workspaces'
      && operands[1] === 'foreach'
      && operands[2] === 'run';
    if (broad) return true;
    const explicit = (operands.length === 3
        || (operands.length === 4 && operands[2] === 'run'))
      && operands[0] === 'workspace';
    const selectors = explicit ? [operands[1]] : [];
    return exactSelectorCoverage(selectors, identities);
  }

  if (manager === 'pnpm') {
    const allowed = new Set(['--recursive', '-r', '--filter', '-F']);
    if (hasUnsupportedOption(args, allowed)) return false;
    const operands = consumedOperands(
      args,
      new Set(['--filter', '-F']),
      new Set(['--recursive', '-r']),
    );
    if (!operands || !exactCommandOperands(operands)) return false;
    const selectors = optionValues(args, new Set(['--filter', '-F']));
    if (selectors === null) return false;
    const broad = args.some((token) => token === '-r'
      || token === '--recursive'
      || token === '--recursive=true');
    if (broad) return selectors.length === 0;
    return exactSelectorCoverage(selectors, identities);
  }
  return false;
}

function workspaceCoveringRootHooks(repositoryRoot, affectedOwners) {
  const patterns = workspacePatterns(repositoryRoot);
  if (patterns.length === 0 || !affectedOwners.every((owner) => declaredWorkspace(repositoryRoot, owner, patterns))) return [];
  const identities = affectedOwners.map((owner) => workspaceIdentity(repositoryRoot, owner));
  return manifestHooks(repositoryRoot).filter((hook) => scriptCoversAffectedWorkspaces(hook.scriptBody, identities));
}

function currentRequirementIds(contract) {
  return contract.requirements
    .filter((requirement) => requirement.status === RequirementStatus.CURRENT)
    .map((requirement) => requirement.requirementId)
    .sort();
}

function resolveExplicitRoot(repositoryRoot, cwdHint) {
  if (cwdHint == null || cwdHint === '' || cwdHint === '.') return repositoryRoot;
  const direct = path.resolve(repositoryRoot, cwdHint);
  if (!inside(repositoryRoot, direct)) throw new TypeError(`explicit verification cwd escapes repository root: ${cwdHint}`);
  if (fs.existsSync(direct) && fs.statSync(direct).isDirectory()) {
    const resolved = fs.realpathSync(direct);
    if (!inside(repositoryRoot, resolved)) throw new TypeError(`explicit verification cwd escapes repository root: ${cwdHint}`);
    return resolved;
  }
  throw new TypeError(`explicit verification cwd could not be resolved: ${cwdHint}`);
}

function makeChecks(rows) {
  return rows.map((row, index) => ({ checkId: `check_${index + 1}`, ...row }));
}

function repositoryPolicyHooks(repositoryRoot, config) {
  containedRegularFile(
    repositoryRoot,
    path.join(repositoryRoot, 'package.json'),
    'repository package manifest',
  );
  const explicitConfig = config && Object.keys(config).length > 0
    ? detectVerificationHooks(repositoryRoot, config).filter((hook) => hook.source !== 'package.json')
    : [];
  if (explicitConfig.length) return explicitConfig;
  const projectHooks = detectVerificationHooks(repositoryRoot, {});
  return projectHooks.filter((hook) => hook.source !== 'package.json');
}

function planVerification({
  cwd = process.cwd(),
  contract: rawContract,
  changedFiles = [],
  artifactManifest: rawArtifactManifest = null,
  workspaceRevision,
  config = {},
} = {}) {
  const repositoryRoot = fs.realpathSync(path.resolve(cwd));
  const contract = parseObjectiveContract(rawContract);
  const revision = safeRevision(workspaceRevision);
  const requirementIds = currentRequirementIds(contract);
  const artifactManifest = rawArtifactManifest == null
    ? null
    : normalizeArtifactManifest(rawArtifactManifest, { cwd: repositoryRoot });
  if (artifactManifest) validateArtifactManifestFiles(artifactManifest, { cwd: repositoryRoot });
  if (contract.explicitVerificationCommands.length > 0) {
    return createVerificationPlan({
      required: true,
      reason: VerificationPlanReason.EXPLICIT_USER_COMMAND,
      repositoryRoot,
      workspaceRevision: revision,
      checks: makeChecks(contract.explicitVerificationCommands.map((entry) => ({
        command: entry.command,
        projectRoot: resolveExplicitRoot(repositoryRoot, entry.cwdHint),
        requirementIds: [entry.requirementId],
        source: 'user',
      }))),
    });
  }

  const policy = repositoryPolicyHooks(repositoryRoot, config);
  if (policy.length > 0) {
    return createVerificationPlan({
      required: true,
      reason: VerificationPlanReason.REPOSITORY_POLICY,
      repositoryRoot,
      workspaceRevision: revision,
      checks: makeChecks(policy.map((hook) => ({
        command: hook.command,
        projectRoot: repositoryRoot,
        requirementIds,
        source: hook.source || 'repository-policy',
        sourcePath: hook.sourcePath,
      }))),
    });
  }

  const applicability = decideVerificationApplicability({ artifactManifest });
  if (applicability && !applicability.required) {
    return createVerificationPlan({
      required: false,
      reason: VerificationPlanReason.NOT_REQUIRED,
      repositoryRoot,
      workspaceRevision: revision,
      checks: [],
    });
  }
  if (applicability?.reason === 'artifact_checks_required') {
    return createVerificationPlan({
      required: true,
      reason: VerificationPlanReason.NO_SAFE_VERIFIER,
      repositoryRoot,
      workspaceRevision: revision,
      checks: [],
    });
  }

  if (config.verify === false || config.verification === false) {
    const required = contract.mode !== ObjectiveMode.READ_ONLY;
    return createVerificationPlan({
      required,
      reason: required ? VerificationPlanReason.NO_SAFE_VERIFIER : VerificationPlanReason.NOT_REQUIRED,
      repositoryRoot,
      workspaceRevision: revision,
      checks: [],
    });
  }

  const changedOwners = changedFiles.map((file) => nearestManifestRoot(repositoryRoot, file));
  const ownerRoots = [...new Set(changedOwners.filter(Boolean))]
    .sort((left, right) => left.localeCompare(right));
  const nestedOwners = ownerRoots.filter((owner) => owner !== repositoryRoot);
  const ownerGroups = ownerRoots.map((owner) => ({ owner, hooks: manifestHooks(repositoryRoot, owner) }));
  const everyChangedScopeCovered = changedOwners.every(Boolean)
    && ownerGroups.every((group) => group.hooks.length > 0);
  if (nestedOwners.length > 0 && everyChangedScopeCovered) {
    const ownerChecks = ownerGroups.flatMap(({ owner, hooks }) => hooks.map((hook) => ({
      command: hook.command,
      projectRoot: owner,
      requirementIds,
      source: hook.source,
      sourcePath: hook.sourcePath,
    })));
    return createVerificationPlan({
      required: true,
      reason: VerificationPlanReason.OWNING_PROJECT,
      repositoryRoot,
      workspaceRevision: revision,
      checks: makeChecks(ownerChecks),
    });
  }

  const affectedNestedOwners = ownerRoots.filter((owner) => owner !== repositoryRoot);
  const safeDefault = affectedNestedOwners.length > 0
    ? workspaceCoveringRootHooks(repositoryRoot, affectedNestedOwners)
    : manifestHooks(repositoryRoot);
  if (safeDefault.length > 0 && changedFiles.length > 0) {
    return createVerificationPlan({
      required: true,
      reason: VerificationPlanReason.SAFE_DEFAULT,
      repositoryRoot,
      workspaceRevision: revision,
      checks: makeChecks(safeDefault.map((hook) => ({
        command: hook.command,
        projectRoot: repositoryRoot,
        requirementIds,
        source: hook.source,
        sourcePath: hook.sourcePath,
      }))),
    });
  }

  const required = contract.mode !== ObjectiveMode.READ_ONLY;
  return createVerificationPlan({
    required,
    reason: required ? VerificationPlanReason.NO_SAFE_VERIFIER : VerificationPlanReason.NOT_REQUIRED,
    repositoryRoot,
    workspaceRevision: revision,
    checks: [],
  });
}

function outputDigest(stdout, stderr) {
  return sha256(stableJson({ stdout: String(stdout || ''), stderr: String(stderr || '') }));
}

function normalizedTimestamp(value) {
  const text = requiredString(value, 'verification timestamp');
  const parsed = new Date(text);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== text) {
    throw new TypeError('verification timestamp must be an ISO-8601 UTC timestamp');
  }
  return text;
}

function executionCheck(planCheck, raw, timestamp, { workspaceRevision, planId }) {
  const result = raw && typeof raw === 'object' ? raw : {};
  const exactCommand = result.command === planCheck.command;
  let exactCwd = false;
  if (typeof result.cwd === 'string' && result.cwd.length > 0) {
    try {
      exactCwd = fs.statSync(result.cwd).isDirectory()
        && fs.realpathSync(result.cwd) === planCheck.projectRoot;
    } catch {
      exactCwd = false;
    }
  }
  const reportedExitCode = Number.isSafeInteger(result.exitCode) && result.exitCode >= 0 ? result.exitCode : null;
  const signal = result.signal == null ? null : String(result.signal);
  const timedOut = result.timedOut === true;
  const truncated = result.truncated === true;
  const exitCode = exactCommand && exactCwd ? reportedExitCode : null;
  const interrupted = !exactCommand || !exactCwd || signal != null || timedOut || truncated || exitCode == null;
  const status = interrupted ? VerificationStatus.NOT_RUN : (exitCode === 0 ? VerificationStatus.PASSED : VerificationStatus.FAILED);
  const digest = outputDigest(result.stdout, result.stderr);
  const refBody = {
    schema: 'memda.verification-result-ref.v1',
    planId,
    workspaceRevision,
    checkId: planCheck.checkId,
    requirementIds: [...planCheck.requirementIds].sort(),
    command: planCheck.command,
    projectRoot: planCheck.projectRoot,
    exitCode,
    status,
    outputDigest: digest,
    timestamp,
    signal,
    timedOut,
    truncated,
  };
  return {
    checkId: planCheck.checkId,
    requirementIds: planCheck.requirementIds,
    projectRoot: planCheck.projectRoot,
    command: planCheck.command,
    exitCode,
    resultRef: `verification_result_${sha256(stableJson(refBody)).slice(0, 24)}`,
    status,
    outputDigest: digest,
    timestamp,
    signal,
    timedOut,
    truncated,
  };
}

async function runVerificationPlan({
  plan: rawPlan,
  workspaceRevision,
  execute = async ({ command, projectRoot }) => ({
    ...await runCommand(command, { cwd: projectRoot }),
    command,
    cwd: projectRoot,
  }),
  now = () => new Date().toISOString(),
} = {}) {
  const plan = createVerificationPlan(rawPlan);
  const currentRevision = safeRevision(workspaceRevision);
  if (currentRevision !== plan.workspaceRevision) {
    return createVerificationResult({
      required: plan.required,
      status: VerificationStatus.NOT_RUN,
      reason: plan.required ? VerificationReason.STALE_AFTER_CHANGE : VerificationReason.NOT_REQUIRED,
      planId: plan.planId,
      workspaceRevision: currentRevision,
      checks: [],
    });
  }
  if (plan.checks.length === 0) {
    return createVerificationResult({
      required: plan.required,
      status: VerificationStatus.NOT_RUN,
      reason: plan.required ? VerificationReason.NO_SAFE_VERIFIER : VerificationReason.NOT_REQUIRED,
      planId: plan.planId,
      workspaceRevision: currentRevision,
      checks: [],
    });
  }

  const checks = [];
  for (const check of plan.checks) {
    const timestamp = normalizedTimestamp(now());
    let execution;
    try {
      execution = await execute({ command: check.command, cwd: check.projectRoot, projectRoot: check.projectRoot });
    } catch (error) {
      execution = { exitCode: null, signal: error?.signal || null, timedOut: error?.timedOut === true, truncated: error?.truncated === true, stderr: error?.message || String(error) };
    }
    const fact = executionCheck(check, execution, timestamp, {
      workspaceRevision: currentRevision,
      planId: plan.planId,
    });
    checks.push(fact);
    if (fact.status !== VerificationStatus.PASSED) break;
  }
  const interrupted = checks.some((check) => check.status === VerificationStatus.NOT_RUN);
  const failed = checks.some((check) => check.status === VerificationStatus.FAILED);
  return createVerificationResult({
    required: plan.required,
    status: interrupted ? VerificationStatus.NOT_RUN : (failed ? VerificationStatus.FAILED : VerificationStatus.PASSED),
    reason: interrupted ? VerificationReason.INTERRUPTED : (failed ? VerificationReason.COMMAND_FAILED : VerificationReason.PASSED),
    planId: plan.planId,
    workspaceRevision: currentRevision,
    checks,
  });
}

module.exports = {
  VerificationPlanReason,
  createVerificationPlan,
  planVerification,
  runVerificationPlan,
};
