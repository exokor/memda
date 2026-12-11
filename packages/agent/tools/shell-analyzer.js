// packages/agent/tools/shell-analyzer.js
// Ported from OpenCode (https://github.com/anomalyco/opencode)
// Source: packages/opencode/src/tool/bash.ts
// Tree-sitter-based shell command analysis for safety checking.
'use strict';

const path = require('path');
const os = require('os');
const {
  createShellActionPlan,
  normalizeShellActionTokens,
  nestedShellSource,
  xargsCommandTokens,
  findExecTokens,
} = require('@memda/shared/shell-action-plan');

let Parser, bashLanguage;

/**
 * Initialize the tree-sitter parser. Call once at startup.
 * Loads web-tree-sitter WASM runtime and tree-sitter-bash grammar.
 */
async function initParser() {
  if (Parser) return; // already initialized
  const TS = require('web-tree-sitter');
  // web-tree-sitter CJS: init() is a static on Parser class
  const ParserClass = TS.Parser || TS.default?.Parser || TS;
  if (typeof ParserClass.init === 'function') {
    await ParserClass.init();
  }
  Parser = new ParserClass();
  const langPath = require.resolve('tree-sitter-bash/tree-sitter-bash.wasm');
  const LanguageClass = TS.Language || TS.default?.Language;
  bashLanguage = await LanguageClass.load(langPath);
  Parser.setLanguage(bashLanguage);
}

// ── File-touching commands (need path extraction) ──
const FILE_COMMANDS = new Set([
  'cd', 'rm', 'cp', 'mv', 'mkdir', 'touch', 'chmod', 'chown', 'cat',
  'ln', 'rmdir',
]);

// ── PowerShell support ──
// Ported from OpenCode (https://github.com/anomalyco/opencode)
// Source: packages/opencode/src/tool/bash.ts — PS cmdlet sets and flag handling

const PS_CMDLET_PREFIXES = ['get-', 'set-', 'new-', 'remove-', 'invoke-', 'test-',
  'write-', 'read-', 'out-', 'start-', 'stop-', 'copy-', 'move-', 'rename-',
  'add-', 'clear-', 'select-', 'where-', 'foreach-', 'sort-', 'measure-',
  'import-', 'export-', 'convertto-', 'convertfrom-', 'push-location', 'set-location'];

const PS_FILE_COMMANDS = new Set([
  'get-content', 'set-content', 'add-content', 'copy-item', 'move-item',
  'remove-item', 'new-item', 'rename-item', 'push-location', 'set-location',
]);

// Ported from OpenCode bash.ts FLAGS set — PS parameter names that take path arguments
const PS_PATH_FLAGS = new Set(['-path', '-destination', '-literalpath']);

// Ported from OpenCode bash.ts SWITCHES set — PS switch parameters (no value)
const PS_SWITCHES = new Set(['-confirm', '-debug', '-force', '-nonewline',
  '-recurse', '-verbose', '-whatif']);

// PowerShell cmdlet risk mapping
const PS_RISK = {
  'remove-item': 'deny',
  'set-content': 'write',
  'add-content': 'write',
  'new-item': 'write',
  'rename-item': 'write',
  'copy-item': 'write',
  'move-item': 'write',
  'get-content': 'read',
  'get-childitem': 'read',
  'get-item': 'read',
  'test-path': 'read',
  'push-location': 'read',
  'set-location': 'read',
};

/**
 * Detect if a command looks like PowerShell.
 * Ported from OpenCode bash.ts — PS detection heuristics.
 * @param {string} commandStr
 * @returns {boolean}
 */
function isPowerShell(commandStr) {
  if (!commandStr) return false;
  const lower = commandStr.toLowerCase().trim();
  // Check if it starts with a known PS cmdlet pattern (Verb-Noun)
  for (const prefix of PS_CMDLET_PREFIXES) {
    if (lower.startsWith(prefix)) return true;
  }
  // Check for PS-style parameters or pipe to PS cmdlets
  if (/\|\s*(get|set|new|remove|invoke|where|select|foreach|sort|measure)-/i.test(commandStr)) return true;
  if (/-(Path|Destination|LiteralPath)\s/i.test(commandStr)) return true;
  // $env:VAR is PS-only syntax
  if (/\$env:/i.test(commandStr)) return true;
  return false;
}

/**
 * Extract path arguments from PowerShell command parts.
 * Ported from OpenCode bash.ts pathArgs() for PS mode.
 * @param {Array<{type: string, text: string}>} parts
 * @returns {string[]}
 */
function extractPSPathArgs(parts) {
  const out = [];
  let wantPath = false;
  for (const item of parts.slice(1)) { // skip cmdlet name
    const lower = item.text.toLowerCase();
    if (wantPath) {
      out.push(item.text);
      wantPath = false;
      continue;
    }
    if (PS_SWITCHES.has(lower)) continue;
    if (PS_PATH_FLAGS.has(lower)) {
      wantPath = true;
      continue;
    }
    // Skip other flags (start with -)
    if (item.text.startsWith('-')) continue;
    out.push(item.text);
  }
  return out;
}

/**
 * Analyze a PowerShell command string using regex-based parsing.
 * Ported from OpenCode bash.ts — PowerShell uses simpler syntax, no tree-sitter needed.
 *
 * @param {string} commandStr
 * @param {string} cwd
 * @returns {{ allowed: boolean, reason?: string, commands: string[], paths: string[], riskLevel: string }}
 * @deprecated Compatibility-only PowerShell analyzer. New verdict policy belongs in analyzeShellCommand.
 */
/* verdict-authority: deprecated-compat */
function analyzePowerShellCommand(commandStr, cwd) {
  const result = {
    allowed: true,
    reason: undefined,
    commands: [],
    paths: [],
    commandTokens: [],
    riskLevel: 'read', // overall risk: read | write | deny
  };

  if (!commandStr || !commandStr.trim()) return result;

  // Split on pipes to get individual commands
  const segments = commandStr.split(/\s*\|\s*/);

  for (const segment of segments) {
    const tokens = segment.trim().split(/\s+/);
    if (tokens.length === 0) continue;

    const cmdlet = tokens[0].toLowerCase();
    result.commands.push(cmdlet);
    result.commandTokens.push(tokens);

    // Risk classification
    const risk = PS_RISK[cmdlet];
    if (risk === 'deny') {
      result.allowed = false;
      result.reason = `Denied: ${cmdlet} (destructive PowerShell operation)`;
      result.riskLevel = 'deny';
      return result;
    }
    if (risk === 'write' && result.riskLevel !== 'deny') {
      result.riskLevel = 'write';
    }

    // Path extraction for file-touching PS cmdlets
    if (PS_FILE_COMMANDS.has(cmdlet)) {
      const parts = tokens.map(t => ({ type: 'word', text: t }));
      for (const arg of extractPSPathArgs(parts)) {
        const cleaned = expandEnvVars(expandHome(unquote(arg)), cwd);
        if (isDynamic(cleaned) || isPSDynamic(cleaned)) continue;
        const resolved = path.resolve(cwd, cleaned);
        result.paths.push(resolved);
      }
    }
  }

  return result;
}

/**
 * Check if a PS expression is dynamic (can't resolve statically).
 * Ported from OpenCode bash.ts dynamic() for PS mode.
 */
function isPSDynamic(text) {
  if (text.startsWith('(') || text.startsWith('@(')) return true;
  // $var (but not $env:) is dynamic in PS
  if (/\$(?!env:)[a-z]/i.test(text)) return true;
  return false;
}

/**
 * Get the default shell for the current platform.
 * On Windows, default to PowerShell; elsewhere, bash.
 * Ported from OpenCode bash.ts — PS.has() check for Windows shells.
 */
function getDefaultShell() {
  if (process.platform === 'win32') return 'powershell';
  return process.env.SHELL || '/bin/bash';
}

/**
 * Unquote a shell string (remove surrounding quotes).
 */
function unquote(text) {
  if (text.length < 2) return text;
  const first = text[0], last = text[text.length - 1];
  if ((first === '"' || first === "'") && first === last) return text.slice(1, -1);
  return text;
}

/**
 * Expand ~ to home directory.
 */
function expandHome(text) {
  if (text === '~') return os.homedir();
  if (text.startsWith('~/') || text.startsWith('~\\')) return path.join(os.homedir(), text.slice(2));
  return text;
}

/**
 * Check if a string contains dynamic expressions that can't be statically analyzed.
 * Ported from OpenCode bash.ts dynamic() — excludes known env vars we can expand.
 */
function isDynamic(text) {
  // Subshell and backtick expansions are always dynamic
  if (text.includes('$(') || text.includes('`')) return true;
  // ${VAR} with unknown vars is dynamic, but we handle known ones in expandEnvVars
  // so only flag truly unresolvable patterns
  const withoutKnown = text
    .replace(/\$\{?(HOME|PWD)\}?/g, '')
    .replace(/\$env:[A-Za-z_][A-Za-z0-9_]*/gi, '')
    .replace(/\$\{[A-Za-z_][A-Za-z0-9_]*\}/g, '')
    .replace(/%[A-Za-z_][A-Za-z0-9_]*%/g, '');
  // If there's still a $ left, it's a dynamic variable we can't resolve
  return withoutKnown.includes('$');
}

function isDynamicActionToken(text, effectiveExecutable = '') {
  if (!isDynamic(text)) return false;
  // `$?` is the previous command's integer exit status. When it is merely
  // printed by `echo`, it cannot choose an executable, target, or argument
  // shape, so it is diagnostic data rather than dynamic execution. Keep this
  // exemption deliberately local to echo; every other expansion (including a
  // second variable/subshell in the same token) remains dynamic.
  if (effectiveExecutable === 'echo' && String(text).includes('$?')) {
    return isDynamic(String(text).replace(/\$\?/g, ''));
  }
  return true;
}

// ── Environment variable expansion ──
// Ported from OpenCode (https://github.com/anomalyco/opencode)
// Source: packages/opencode/src/tool/bash.ts — expand(), auto(), envValue() functions

/**
 * Look up an environment variable value (case-insensitive on Windows).
 * Ported from OpenCode bash.ts envValue().
 * @param {string} key
 * @returns {string|undefined}
 */
function envValue(key) {
  if (process.platform !== 'win32') return process.env[key];
  const name = Object.keys(process.env).find(k => k.toLowerCase() === key.toLowerCase());
  return name ? process.env[name] : undefined;
}

/**
 * Expand environment variables in a path string.
 * Handles: $HOME, ~, $PWD, $env:VAR (PowerShell), ${VAR} (bash), %VAR% (cmd.exe on Windows).
 * Ported from OpenCode bash.ts expand() + auto().
 *
 * @param {string} text - Path string to expand
 * @param {string} cwd - Current working directory for $PWD
 * @returns {string} Expanded path, or original if contains unresolvable expressions
 */
function expandEnvVars(text, cwd) {
  let out = text;

  // Expand ${env:VAR} (PowerShell brace syntax)
  out = out.replace(/\$\{env:([^}]+)\}/gi, (_, key) => envValue(key) || '');

  // Expand $env:VAR (PowerShell bare syntax)
  out = out.replace(/\$env:([A-Za-z_][A-Za-z0-9_]*)/gi, (_, key) => envValue(key) || '');

  // Expand ${VAR} (bash brace syntax)
  out = out.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, key) => {
    if (key === 'HOME') return os.homedir();
    if (key === 'PWD') return cwd;
    return envValue(key) || '';
  });

  // Expand $HOME and $PWD (bare, not already caught)
  out = out.replace(/\$(HOME|PWD)(?=$|[/\\])/g, (_, key) => {
    if (key === 'HOME') return os.homedir();
    if (key === 'PWD') return cwd;
    return '';
  });

  // On Windows, also handle %VAR% cmd.exe syntax
  if (process.platform === 'win32') {
    out = out.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (_, key) => envValue(key) || '');
  }

  // Expand ~ (tilde) to home directory
  out = expandHome(out);

  return out;
}

/**
 * Extract parts (command name + arguments) from a command AST node.
 * Ported from OpenCode's parts() function in bash.ts.
 */
function extractParts(node) {
  const out = [];
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (!child) continue;
    // Skip redirections and other non-argument nodes
    if (child.type === 'file_redirect' || child.type === 'heredoc_redirect' ||
        child.type === 'herestring_redirect') continue;
    if (child.type === 'command_name' || child.type === 'word' ||
        child.type === 'string' || child.type === 'raw_string' ||
        child.type === 'concatenation' || child.type === 'number') {
      out.push({ type: child.type, text: child.text });
    }
  }
  return out;
}

/**
 * Recursively collect all 'command' nodes from the AST.
 */
function collectCommandNodes(node) {
  const results = [];
  if (node.type === 'command') {
    results.push(node);
  }
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (child) results.push(...collectCommandNodes(child));
  }
  return results;
}

function staticOutputRedirects(commandNode) {
  const outputs = [];
  let ancestor = commandNode?.parent;
  while (ancestor && ancestor.type !== 'program') {
    if (ancestor.type === 'redirected_statement') {
      const body = ancestor.namedChild(0);
      const commands = body ? collectCommandNodes(body) : [];
      const lastCommand = commands[commands.length - 1];
      if (lastCommand
          && lastCommand.startIndex === commandNode.startIndex
          && lastCommand.endIndex === commandNode.endIndex) {
        for (let index = 0; index < ancestor.childCount; index += 1) {
          const redirect = ancestor.child(index);
          if (!redirect || redirect.type !== 'file_redirect') continue;
          const operator = redirect.child(0)?.text || '';
          if (!['>', '>>', '>|', '&>', '&>>'].includes(operator)) continue;
          const targetNode = redirect.namedChildCount > 0
            ? redirect.namedChild(redirect.namedChildCount - 1)
            : null;
          const target = unquote(String(targetNode?.text || ''));
          if (target && !isDynamic(target)) outputs.push(target);
        }
      }
    }
    ancestor = ancestor.parent;
  }
  return [...new Set(outputs)];
}

/**
 * Extract non-flag arguments (potential file paths) from a command's parts.
 */
function extractPathArgs(parts) {
  return parts
    .slice(1) // skip command name
    .filter(p => !p.text.startsWith('-') && !(parts[0]?.text === 'chmod' && p.text.startsWith('+')))
    .map(p => p.text);
}

function inlineProcessWrapperReason(cmdName, tokens) {
  const evalFlag = ['node', 'nodejs'].includes(cmdName)
    ? tokens.findIndex((token) => token === '-e' || token === '--eval')
    : ['python', 'python3', 'ruby', 'perl'].includes(cmdName)
      ? tokens.findIndex((token) => token === '-c' || token === '-e')
      : -1;
  if (evalFlag >= 0) {
    const source = tokens.slice(evalFlag + 1).join(' ');
    const launchesProcess = ['node', 'nodejs'].includes(cmdName)
      ? /child_process|execFile(?:Sync)?\s*\(|exec(?:Sync)?\s*\(|spawn(?:Sync)?\s*\(/.test(source)
      : /\bsubprocess\b|\bos\.system\s*\(|\bos\.popen\s*\(|\bexecv\w*\s*\(|\bspawn\w*\s*\(|\bsystem\s*\(/.test(source);
    if (launchesProcess) {
      return `Denied: ${cmdName} inline process-launch wrapper. Call the target command directly so it can be authorized and audited.`;
    }
  }
  if (['bash', 'sh', 'zsh'].includes(cmdName) && tokens.some((token) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(token))) {
    return `Denied: ${cmdName} -c wrapper. Pass the underlying command directly so it can be authorized and audited.`;
  }
  return '';
}

function wrapperHeuristic(cmdName, tokens) {
  const reason = inlineProcessWrapperReason(cmdName, tokens);
  if (!reason) return null;
  return {
    id: ['bash', 'sh', 'zsh'].includes(cmdName) ? 'shell_dash_c' : 'inline_process_wrapper',
    reason: reason.replace(/^Denied:\s*/i, '').replace(/\.$/, ''),
    persistBan: true,
  };
}

function actionKind(executable) {
  if (executable === 'cd') return 'navigate';
  if (executable === 'rm' || executable === 'rmdir') return 'delete_files';
  if (['ls', 'find'].includes(executable)) return 'read_directory';
  if (['cat', 'head', 'tail', 'grep', 'rg'].includes(executable)) return 'read_files';
  return 'execute';
}

function actionTargets(normalized, cwd) {
  if (!FILE_COMMANDS.has(normalized.effectiveExecutable)) return [];
  const access = ['rm', 'rmdir'].includes(normalized.effectiveExecutable)
    ? 'delete'
    : (normalized.effectiveExecutable === 'cd' || normalized.effectiveExecutable === 'cat' ? 'read' : 'write');
  return normalized.effectiveArgv
    .filter((token) => !token.startsWith('-') && !isDynamic(token))
    .map((token) => ({ path: path.resolve(cwd, expandEnvVars(token, cwd)), access }));
}

function generatedExecutionReason(normalized) {
  if (normalized.effectiveExecutable === 'eval') return 'generated_eval_source';
  if (['node', 'nodejs', 'python', 'python3', 'ruby', 'perl'].includes(normalized.effectiveExecutable)
      && normalized.effectiveArgv.some((token) => ['-c', '-e', '--eval'].includes(token))) {
    return 'inline_generated_source';
  }
  return '';
}

function materializeAction(normalized, cwd, launchPrefix = [], overrides = {}) {
  const generatedReason = generatedExecutionReason(normalized);
  return {
    connectorBefore: overrides.connectorBefore || 'sequence',
    raw: normalized.original.join(' '),
    argv: normalized.tokens,
    launchChain: [...launchPrefix, ...normalized.launchChain],
    effectiveExecutable: normalized.effectiveExecutable,
    effectiveArgv: normalized.effectiveArgv,
    kind: overrides.kind || actionKind(normalized.effectiveExecutable),
    fileTargets: overrides.fileTargets || actionTargets(normalized, cwd),
    dynamic: overrides.dynamic === true
      || Boolean(generatedReason)
      || normalized.tokens.some((token) => isDynamicActionToken(token, normalized.effectiveExecutable)),
    opaqueReason: overrides.opaqueReason || normalized.opaqueReason || generatedReason,
  };
}

async function materializeShellActions(rawClauses, cwd, depth = 0, projectRoot = cwd) {
  const actions = [];
  const environmentDelta = {};
  let effectiveCwd = cwd;
  let priorStaticCwd = '';
  for (const rawClause of rawClauses) {
    const clause = Array.isArray(rawClause) ? rawClause : rawClause.tokens;
    const connectorBefore = Array.isArray(rawClause) ? 'sequence' : rawClause.connectorBefore;
    if (connectorBefore === 'and' && priorStaticCwd) effectiveCwd = priorStaticCwd;
    else if (connectorBefore !== 'start') effectiveCwd = cwd;
    priorStaticCwd = '';
    const normalized = normalizeShellActionTokens(clause);
    Object.assign(environmentDelta, normalized.environmentDelta);
    const shellSource = nestedShellSource(normalized);
    if (shellSource) {
      if (depth >= 3) {
        actions.push({ ...materializeAction(normalized, effectiveCwd, [], { connectorBefore }), opaqueReason: 'nested_shell_depth' });
      } else {
        const nested = await analyzeShellCommand(shellSource, effectiveCwd, { depth: depth + 1, projectRoot });
        for (const action of nested.actionPlan.actions) {
          actions.push({
            ...action,
            connectorBefore: action.index === 0 ? connectorBefore : action.connectorBefore,
            launchChain: [...normalized.launchChain, normalized.effectiveExecutable, ...action.launchChain],
          });
        }
      }
      continue;
    }
    const xargsTokens = xargsCommandTokens(normalized);
    if (xargsTokens) {
      const nested = normalizeShellActionTokens(xargsTokens);
      actions.push(materializeAction(nested, effectiveCwd, [...normalized.launchChain, 'xargs'], {
        connectorBefore,
        dynamic: true,
        opaqueReason: 'xargs_dynamic_input',
      }));
      continue;
    }
    const findDeletes = normalized.effectiveExecutable === 'find'
      && normalized.effectiveArgv.includes('-delete');
    const declaredOutputs = Array.isArray(rawClause.outputTargets)
      ? rawClause.outputTargets.map((target) => ({
        path: path.resolve(effectiveCwd, expandEnvVars(target, effectiveCwd)),
        access: 'write',
      }))
      : [];
    const fileTargets = [...actionTargets(normalized, effectiveCwd), ...declaredOutputs]
      .filter((target, index, all) => all.findIndex((candidate) => (
        candidate.path === target.path && candidate.access === target.access
      )) === index);
    actions.push(materializeAction(normalized, effectiveCwd, [], findDeletes ? {
      connectorBefore,
      kind: 'delete_files',
      fileTargets: [],
      dynamic: true,
      opaqueReason: 'find_dynamic_delete',
    } : { connectorBefore, fileTargets }));
    if (normalized.effectiveExecutable === 'cd'
        && normalized.effectiveArgv.length === 1
        && !isDynamic(normalized.effectiveArgv[0])) {
      priorStaticCwd = path.resolve(effectiveCwd, expandEnvVars(normalized.effectiveArgv[0], effectiveCwd));
    }
    const findTokens = findExecTokens(normalized);
    if (findTokens) {
      actions.push(materializeAction(
        normalizeShellActionTokens(findTokens),
        effectiveCwd,
        [...normalized.launchChain, 'find'],
        { connectorBefore: 'sequence', fileTargets: [], dynamic: true, opaqueReason: 'find_dynamic_targets' }
      ));
    }
  }
  return { actions, environmentDelta };
}

/**
 * Analyze a shell command string using tree-sitter.
 *
 * @param {string} commandStr - Shell command to analyze
 * @param {string} cwd - Current working directory for path resolution
 * @returns {{ allowed: boolean, reason?: string, commands: string[], paths: string[], commandTokens: string[][] }}
 */
async function analyzeShellCommand(commandStr, cwd, options = {}) {
  if (!Parser) await initParser();

  const result = {
    allowed: true,
    denied: false,
    askReason: '',
    destructiveAsk: '',
    heuristic: null,
    reason: undefined,
    commands: [],      // extracted command names (e.g., ['grep', 'wc'])
    paths: [],         // resolved file paths
    commandTokens: [], // raw token arrays per command (for BashArity)
  };

  if (!commandStr || !commandStr.trim()) return result;

  const tree = Parser.parse(commandStr);
  if (!tree) return result;

  const { resolveShellPolicy, SHELL_FORBIDDEN_FLOOR, SHELL_DESTRUCTIVE_ASK, destructiveAskEnabled } = require('./shell-policy');
  const { allow: shellAllowlist, deny: shellDenylist } = resolveShellPolicy({ projectRoot: cwd });
  const commandNodes = collectCommandNodes(tree.rootNode);
  let previousEnd = 0;
  const rawCommandTokens = commandNodes
    .map((node, index) => {
      const separator = commandStr.slice(previousEnd, node.startIndex);
      previousEnd = node.endIndex;
      const connectorBefore = index === 0
        ? 'start'
        : separator.includes('&&') ? 'and'
          : separator.includes('||') ? 'or'
            : separator.includes('|') ? 'pipe'
              : 'sequence';
      return {
        tokens: extractParts(node).map((part) => unquote(part.text)),
        connectorBefore,
        outputTargets: staticOutputRedirects(node),
      };
    })
    .filter((clause) => clause.tokens.length > 0);
  const projectRoot = options.projectRoot || cwd;
  const materialized = await materializeShellActions(rawCommandTokens, cwd, Number(options.depth) || 0, projectRoot);
  result.actionPlan = createShellActionPlan({
    rawCommand: commandStr,
    cwd,
    projectRoot,
    actions: materialized.actions,
    environmentDelta: materialized.environmentDelta,
    hasDynamicExecution: materialized.actions.some((action) => action.dynamic || action.opaqueReason),
  });
  const askOnDestructive = destructiveAskEnabled();

  let firstUnlisted = '';
  for (const node of commandNodes) {
    const parts = extractParts(node);
    if (parts.length === 0) continue;

    const rawTokens = parts.map(p => unquote(p.text));
    const normalized = normalizeShellActionTokens(rawTokens);
    const cmdName = normalized.effectiveExecutable;
    result.commands.push(cmdName);

    // Collect raw tokens for BashArity prefix matching
    const tokens = normalized.tokens;
    result.commandTokens.push(tokens);

    if (askOnDestructive) {
      // Forbidden-floor check — immutable, never approvable.
      if (SHELL_FORBIDDEN_FLOOR.has(cmdName)) {
        result.allowed = false;
        /* verdict-authority: floor */
        result.denied = true;
        result.reason = `Denied: ${cmdName} (forbidden operation)`;
        return result;
      }

      // Destructive-ask check — blocked by default, escalates to approval.
      // First destructive head wins; scanning continues so a later floor
      // head (e.g. `rm x && sudo y`) still produces a hard deny.
      if (SHELL_DESTRUCTIVE_ASK.has(cmdName)) {
        result.allowed = false;
        if (!result.destructiveAsk) {
          result.destructiveAsk = cmdName;
          result.askReason = `${cmdName} is a destructive command; approval required`;
          result.reason = `Destructive command requires approval: ${cmdName}`;
        }
      }
    } else {
      // Legacy path: flag off — byte-identical to pre-WP-0 behavior.
      if (shellDenylist.has(cmdName)) {
        result.allowed = false;
        /* verdict-authority: legacy-flag-off */
        result.denied = true;
        result.reason = `Denied: ${cmdName} (destructive operation)`;
        return result;
      }
    }

    const heuristic = wrapperHeuristic(cmdName, tokens);
    if (heuristic) {
      result.allowed = false;
      if (process.env.MEMDA_VERDICT_AUTHORITY === '0') {
        /* verdict-authority: legacy-flag-off */
        result.denied = true;
        result.reason = inlineProcessWrapperReason(cmdName, tokens);
        return result;
      }
      if (!result.heuristic) {
        result.heuristic = heuristic;
        result.askReason = heuristic.reason;
        result.reason = `Approval required: ${heuristic.reason}`;
      }
    }

    // Allowlist check
    if (!shellAllowlist.has(cmdName)) {
      result.allowed = false;
      if (!firstUnlisted) firstUnlisted = cmdName;
    }

    // Path extraction for file-touching commands
    if (FILE_COMMANDS.has(cmdName)) {
      for (const arg of extractPathArgs(parts)) {
        const cleaned = expandEnvVars(unquote(arg), cwd);
        if (isDynamic(cleaned)) continue; // can't resolve dynamic paths
        const resolved = path.resolve(cwd, cleaned);
        result.paths.push(resolved);
      }
    }
  }

  const opaqueAction = result.actionPlan.actions.find((action) => action.dynamic || action.opaqueReason);
  if (opaqueAction) {
    result.allowed = false;
    if (!result.askReason) {
      result.askReason = opaqueAction.opaqueReason || 'Dynamic shell action requires approval';
      result.reason = `Approval required: ${result.askReason}`;
    }
    if (opaqueAction.kind === 'delete_files' && !result.destructiveAsk) {
      result.destructiveAsk = opaqueAction.effectiveExecutable || 'dynamic delete';
    }
  }

  if (!result.allowed && !result.reason) result.reason = `Not in allowlist: ${firstUnlisted}`;
  if (!result.allowed && !result.denied && !result.destructiveAsk && !result.askReason && process.env.MEMDA_SHELL_ASK_ON_UNLISTED !== '0') {
    result.askReason = `${path.basename(String(firstUnlisted || '').trim()) || 'command'} is not in the built-in allowlist`;
  }

  return result;
}

// ── BashArity: command -> token count lookup ──
// Ported from OpenCode (https://github.com/anomalyco/opencode)
// Source: packages/opencode/src/permission/arity.ts
// 162-entry lookup table mapping command prefixes to their arity
// (how many tokens define the "command" vs "arguments").

const ARITY = {
  cat: 1, cd: 1, chmod: 1, chown: 1, cp: 1, echo: 1, env: 1,
  export: 1, grep: 1, kill: 1, killall: 1, ln: 1, ls: 1, mkdir: 1,
  mv: 1, ps: 1, pwd: 1, rm: 1, rmdir: 1, sleep: 1, source: 1,
  tail: 1, touch: 1, unset: 1, which: 1,
  aws: 3, az: 3,
  bazel: 2, brew: 2, bun: 2, 'bun run': 3, 'bun x': 3,
  cargo: 2, 'cargo add': 3, 'cargo run': 3,
  cdk: 2, cf: 2, cmake: 2, composer: 2,
  consul: 2, 'consul kv': 3,
  crictl: 2, deno: 2, 'deno task': 3,
  doctl: 3,
  docker: 2, 'docker builder': 3, 'docker compose': 3,
  'docker container': 3, 'docker image': 3,
  'docker network': 3, 'docker volume': 3,
  eksctl: 2, 'eksctl create': 3,
  firebase: 2, flyctl: 2,
  gcloud: 3, gh: 3,
  git: 2, 'git config': 3, 'git remote': 3, 'git stash': 3,
  go: 2, gradle: 2,
  helm: 2, heroku: 2, hugo: 2,
  ip: 2, 'ip addr': 3, 'ip link': 3, 'ip netns': 3, 'ip route': 3,
  kind: 2, 'kind create': 3,
  kubectl: 2, 'kubectl kustomize': 3, 'kubectl rollout': 3,
  kustomize: 2,
  make: 2, mc: 2, 'mc admin': 3,
  minikube: 2, mongosh: 2, mysql: 2, mvn: 2,
  ng: 2, npm: 2, 'npm exec': 3, 'npm init': 3, 'npm run': 3, 'npm view': 3,
  nvm: 2, nx: 2,
  openssl: 2, 'openssl req': 3, 'openssl x509': 3,
  pip: 2, pipenv: 2,
  pnpm: 2, 'pnpm dlx': 3, 'pnpm exec': 3, 'pnpm run': 3,
  poetry: 2, podman: 2, 'podman container': 3, 'podman image': 3,
  psql: 2, pulumi: 2, 'pulumi stack': 3,
  pyenv: 2, python: 2,
  rake: 2, rbenv: 2, 'redis-cli': 2,
  rustup: 2,
  serverless: 2, sfdx: 3, skaffold: 2, sls: 2, sst: 2,
  swift: 2, systemctl: 2,
  terraform: 2, 'terraform workspace': 3,
  tmux: 2, turbo: 2,
  ufw: 2,
  vault: 2, 'vault auth': 3, 'vault kv': 3,
  vercel: 2, volta: 2,
  wp: 2,
  yarn: 2, 'yarn dlx': 3, 'yarn run': 3,
};

// Git global options that sit BEFORE the subcommand and are safe to skip when
// identifying that subcommand: they only point git at a different repo/worktree
// or tweak pager/locking — they cannot change WHAT runs. `-C <path>`,
// `--git-dir`, `--work-tree`, `--namespace` take a value (separate token or
// `=value`); the booleans take none. Exec-affecting options (`-c name=value`,
// `--config-env`, `--exec-path`, `--super-prefix`) are deliberately absent:
// `-c alias.x='!cmd'` and `--exec-path=/evil` are command-injection vectors, so
// any of them aborts normalization and the request falls through to `ask`.
const GIT_GLOBAL_VALUE_OPTS = new Set(['-C', '--git-dir', '--work-tree', '--namespace']);
const GIT_GLOBAL_BOOL_OPTS = new Set([
  '-p', '-P', '--paginate', '--no-pager', '--bare', '--no-replace-objects',
  '--literal-pathspecs', '--glob-pathspecs', '--noglob-pathspecs',
  '--icase-pathspecs', '--no-optional-locks', '--no-advice',
]);

/**
 * Normalize a `git` invocation by stripping its known-safe global options so the
 * subcommand becomes the second token. `git -C <repo> status` -> `git status`.
 * Matches how Claude Code and Codex classify git read commands regardless of the
 * leading `-C`/`--no-pager`/etc. Non-git token lists and any list carrying an
 * exec-affecting option are returned unchanged (the latter then resolves to a
 * conservative `git -c *`/`git --exec-path=* *` pattern -> ask).
 *
 * @param {string[]} tokens
 * @returns {string[]}
 */
function stripGitGlobalOptions(tokens) {
  if (!Array.isArray(tokens) || tokens[0] !== 'git') return tokens;
  let i = 1;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (typeof tok !== 'string' || tok[0] !== '-') break; // subcommand reached
    const eq = tok.indexOf('=');
    const name = eq >= 0 ? tok.slice(0, eq) : tok;
    if (GIT_GLOBAL_VALUE_OPTS.has(name)) { i += eq >= 0 ? 1 : 2; continue; }
    if (GIT_GLOBAL_BOOL_OPTS.has(name)) { i += 1; continue; }
    return tokens; // unknown / exec-affecting global option -> do not normalize
  }
  return i > 1 ? ['git', ...tokens.slice(i)] : tokens;
}

/**
 * Given a command's raw tokens, return the prefix tokens that identify
 * the "command" (vs arguments). Uses the ARITY lookup table.
 *
 * Examples:
 *   ['git', 'push', '--force'] -> ['git', 'push']  (arity 2)
 *   ['git', '-C', '/repo', 'status'] -> ['git', 'status']  (global opts stripped)
 *   ['npm', 'run', 'dev']     -> ['npm', 'run', 'dev']  (arity 3)
 *   ['ls', '-la']             -> ['ls']  (arity 1)
 *   ['mycmd', 'arg']          -> ['mycmd']  (default: 1)
 *
 * @param {string[]} tokens - Raw command tokens
 * @returns {string[]} Prefix tokens identifying the command
 */
function bashArityPrefix(tokens) {
  if (tokens.length === 0) return [];
  // Read past git's leading global options so a `git -C <repo> status` is
  // classified by its real subcommand, not the `git -C` arity prefix.
  tokens = stripGitGlobalOptions(tokens);
  // Try longest prefix first (matches OpenCode's algorithm)
  for (let len = Math.min(tokens.length, 3); len > 0; len--) {
    const prefix = tokens.slice(0, len).join(' ');
    const arity = ARITY[prefix];
    if (arity !== undefined) return tokens.slice(0, Math.min(arity, tokens.length));
  }
  // Unknown command: default to 1 token
  return tokens.slice(0, 1);
}

/**
 * Expand a path argument, returning null if it contains unresolvable dynamic expressions.
 * Combines env var expansion + dynamic detection in one call.
 * Ported from OpenCode bash.ts argPath().
 *
 * @param {string} arg - Raw argument string (may be quoted)
 * @param {string} cwd - Current working directory
 * @param {boolean} [ps=false] - Whether to treat as PowerShell
 * @returns {{ resolved: string, dynamic: boolean }} Expanded path or dynamic marker
 */
function expandPath(arg, cwd, ps = false) {
  const text = unquote(arg);
  // Check for subshell / backtick expressions first
  if (text.includes('$(') || text.includes('`')) {
    return { resolved: null, dynamic: true };
  }
  // PS-specific dynamic checks
  if (ps && isPSDynamic(text)) {
    return { resolved: null, dynamic: true };
  }
  const expanded = expandEnvVars(expandHome(text), cwd);
  // After expansion, check if there are still unresolvable vars
  if (isDynamic(expanded)) {
    return { resolved: null, dynamic: true };
  }
  return { resolved: path.resolve(cwd, expanded), dynamic: false };
}

module.exports = {
  initParser, analyzeShellCommand, bashArityPrefix, stripGitGlobalOptions, ARITY,
  // PowerShell support (Task 1)
  isPowerShell, analyzePowerShellCommand, getDefaultShell,
  PS_FILE_COMMANDS, PS_RISK, extractPSPathArgs, isPSDynamic,
  // Environment variable expansion (Task 2)
  expandEnvVars, expandPath, envValue, isDynamic, expandHome, unquote,
};
