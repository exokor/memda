'use strict';

const {
  DEFAULT_LIMITS,
  SHELL_SEMANTIC_REVISION,
  analyzeParsedShell,
  emptyResult,
  preflightShellSource,
} = require('./shell-semantic-core');

function createShellSemanticAnalyzer({ loadParser, maxQueued = 32, now = Date.now } = {}) {
  if (typeof loadParser !== 'function') throw new TypeError('loadParser is required');

  let parser = null;
  let parserInit = null;
  let parseQueue = Promise.resolve();
  let queued = 0;

  async function getParser() {
    if (parser) return parser;
    if (!parserInit) {
      parserInit = Promise.resolve()
        .then(loadParser)
        .then(instance => {
          if (!instance || typeof instance.parse !== 'function') throw new TypeError('loadParser returned no parser');
          parser = instance;
          return instance;
        })
        .catch(error => {
          parserInit = null;
          throw error;
        });
    }
    return parserInit;
  }

  function resetParser(activeParser) {
    try {
      activeParser.reset();
      return null;
    } catch (error) {
      parser = null;
      parserInit = null;
      return error;
    }
  }

  async function parseSource(source, options, budget) {
    const preflight = preflightShellSource(source, options);
    if (preflight) return preflight;

    let activeParser;
    try {
      activeParser = await getParser();
    } catch (error) {
      return emptyResult('unsupported', [{
        code: 'parser_unavailable',
        detail: String(error?.message || 'parser initialization failed').slice(0, 200),
      }], options, source);
    }
    if (budget.deadlineAt === null) budget.deadlineAt = now() + budget.maxParseMs;

    let tree = null;
    let cancelled = false;
    let result = null;
    let treeDeleteError = null;
    try {
      tree = activeParser.parse(source, null, {
        progressCallback() {
          cancelled = now() > budget.deadlineAt;
          return cancelled;
        },
      });
      if (cancelled || !tree || now() > budget.deadlineAt) {
        const resetError = resetParser(activeParser);
        return emptyResult('unsupported', [{
          code: resetError ? 'parser_reset_failed' : 'parse_timeout',
          limit: budget.maxParseMs,
          ...(resetError ? { detail: String(resetError.message || resetError).slice(0, 200) } : {}),
        }], options, source);
      }
      result = analyzeParsedShell(source, tree.rootNode, {
        ...options,
        limits: { ...options.limits, maxNodes: budget.remainingNodes },
      });
      budget.remainingNodes -= Number(result.nodeCount) || 0;
      if (budget.remainingNodes < 0) {
        return emptyResult('unsupported', [{ code: 'ast_too_large', limit: budget.maxNodes }], options, source);
      }
    } catch (error) {
      const resetError = resetParser(activeParser);
      result = emptyResult('unsupported', [{
        code: resetError ? 'parser_reset_failed' : 'parser_failed',
        detail: String((resetError || error)?.message || resetError || error).slice(0, 200),
      }], options, source);
    } finally {
      if (tree) {
        try { tree.delete(); }
        catch (error) { treeDeleteError = error; }
      }
    }
    if (treeDeleteError) {
      const resetError = resetParser(activeParser);
      return emptyResult('unsupported', [{
        code: resetError ? 'tree_delete_reset_failed' : 'tree_delete_failed',
        detail: String((resetError || treeDeleteError)?.message || resetError || treeDeleteError).slice(0, 200),
      }], options, source);
    }
    return result;
  }

  async function analyzeRecursive(source, options, budget) {
    const result = await parseSource(source, options, budget);
    if (result.status !== 'complete') return result;
    const depth = Number(options.depth) || 0;
    const nestedPrograms = result.inputs
      .filter(input => input.semanticRole === 'nested_shell_program')
      .map(input => ({
        source: input.text,
        digest: input.digest,
        parentInput: input,
        consumer: result.actions[input.consumerAction],
      }));

    for (const action of result.actions) {
      if (!['bash', 'sh', 'zsh'].includes(action.executable)) continue;
      const hasDirectInput = nestedPrograms.some(program => program.consumer?.index === action.index);
      const commandFlag = action.arguments.findIndex(argument => /^-[A-Za-z]*c[A-Za-z]*$/.test(argument));
      if (commandFlag >= 0) {
        const nestedSource = action.arguments[commandFlag + 1];
        if (!nestedSource) {
          return emptyResult('unsupported', [{ code: 'missing_shell_command_source', sourceSpan: action.sourceSpan }], options, source);
        }
        nestedPrograms.push({ source: nestedSource, digest: '', parentInput: null, consumer: action });
      } else if (!hasDirectInput) {
        return emptyResult('unsupported', [{
          code: action.arguments.length ? 'shell_script_file_unverified' : 'shell_stdin_flow_unproven',
          sourceSpan: action.sourceSpan,
        }], options, source);
      }
    }

    for (const nested of nestedPrograms) {
      if (depth >= budget.maxDepth) {
        return emptyResult('unsupported', [{ code: 'nested_shell_depth', limit: budget.maxDepth }], options, source);
      }
      const child = await analyzeRecursive(nested.source, {
        ...options,
        depth: depth + 1,
        shellDialect: nested.consumer?.executable || options.shellDialect,
        source: { kind: 'interpreter_input', complete: true, digest: nested.digest },
      }, budget);
      if (child.status !== 'complete') {
        return {
          ...result,
          status: child.status,
          diagnostics: child.diagnostics.map(diagnostic => ({
            ...diagnostic,
            nestedInputSpan: nested.parentInput?.sourceSpan || nested.consumer?.sourceSpan || null,
          })),
        };
      }

      const actionOffset = result.actions.length;
      for (const action of child.actions) {
        result.actions.push({
          ...action,
          index: actionOffset + action.index,
          parentInputSpan: nested.parentInput?.sourceSpan || nested.consumer?.sourceSpan || null,
          sourceSpace: 'nested',
          launchChain: [nested.consumer?.executable || 'sh', ...action.launchChain],
        });
      }
      for (const input of child.inputs) {
        result.inputs.push({
          ...input,
          consumerAction: Number.isInteger(input.consumerAction) ? actionOffset + input.consumerAction : null,
          parentInputSpan: nested.parentInput?.sourceSpan || nested.consumer?.sourceSpan || null,
          sourceSpace: 'nested',
        });
      }
      for (const change of child.fileChanges) {
        result.fileChanges.push({
          ...change,
          parentInputSpan: nested.parentInput?.sourceSpan || nested.consumer?.sourceSpan || null,
          sourceSpace: 'nested',
        });
      }
      result.nodeCount += Number(child.nodeCount) || 0;
    }
    return result;
  }

  function analyzeShellStructure(command, options = {}) {
    const source = String(command || '');
    const limits = { ...DEFAULT_LIMITS, ...(options.limits || {}) };
    if (queued >= maxQueued) {
      return Promise.resolve(emptyResult('unsupported', [{ code: 'analysis_queue_full', limit: maxQueued }], options, source));
    }
    const budget = {
      // Parser/WASM initialization is a worker-startup concern. The bounded
      // analysis budget starts after the initialized parser is available and
      // is then shared by the outer source and every nested source.
      deadlineAt: null,
      maxParseMs: limits.maxParseMs,
      maxDepth: limits.maxDepth,
      maxNodes: limits.maxNodes,
      remainingNodes: limits.maxNodes,
    };
    queued += 1;
    const run = () => analyzeRecursive(source, options, budget);
    const pending = parseQueue.then(run, run);
    parseQueue = pending.then(
      () => { queued -= 1; },
      () => { queued -= 1; },
    );
    return pending;
  }

  return { analyzeShellStructure };
}

module.exports = {
  SHELL_SEMANTIC_REVISION,
  createShellSemanticAnalyzer,
};
