'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { parentPort } = require('node:worker_threads');
const { createShellSemanticAnalyzer } = require('@memda/shared/shell-semantic-runner');

const { analyzeShellStructure } = createShellSemanticAnalyzer({
  async loadParser() {
    const TS = require('web-tree-sitter');
    const ParserClass = TS.Parser || TS.default?.Parser || TS;
    if (typeof ParserClass.init === 'function') await ParserClass.init();
    const parser = new ParserClass();
    const LanguageClass = TS.Language || TS.default?.Language;
    parser.setLanguage(await LanguageClass.load(require.resolve('tree-sitter-bash/tree-sitter-bash.wasm')));
    const warmTree = parser.parse('true');
    if (warmTree) warmTree.delete();
    return parser;
  },
});

async function nearestRealPath(target) {
  let cursor = target;
  const suffix = [];
  while (true) {
    try {
      const real = await fs.realpath(cursor);
      return path.join(real, ...suffix.reverse());
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
      const parent = path.dirname(cursor);
      if (parent === cursor) throw error;
      suffix.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

async function enrichFileChanges(analysis, options) {
  if (analysis.status !== 'complete' || !analysis.fileChanges.length) return analysis;
  const projectRoot = path.resolve(options.projectRoot || options.cwd || process.cwd());
  let realProjectRoot;
  try {
    realProjectRoot = await fs.realpath(projectRoot);
  } catch (error) {
    return {
      ...analysis,
      status: 'unsupported',
      diagnostics: [{ code: 'project_root_unresolvable', detail: String(error?.code || error?.message || 'unknown') }],
    };
  }
  for (const change of analysis.fileChanges) {
    try {
      const realTarget = await nearestRealPath(change.target);
      const relative = path.relative(realProjectRoot, realTarget);
      change.realTarget = realTarget;
      change.symlinkEscape = relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative);
    } catch (error) {
      change.targetUnverifiable = true;
      change.targetDiagnostic = String(error?.code || error?.message || 'unknown');
    }
  }
  return analysis;
}

parentPort.on('message', async message => {
  const id = message?.id;
  try {
    const analysis = await analyzeShellStructure(message.command, message.options || {});
    parentPort.postMessage({ id, analysis: await enrichFileChanges(analysis, message.options || {}) });
  } catch (error) {
    parentPort.postMessage({
      id,
      analysis: {
        status: 'unsupported',
        diagnostics: [{ code: 'analysis_worker_failed', detail: String(error?.message || error).slice(0, 200) }],
        actions: [],
        inputs: [],
        fileChanges: [],
      },
    });
  }
});
