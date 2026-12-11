'use strict';

const { createShellSemanticAnalyzer, SHELL_SEMANTIC_REVISION } = require('@memda/shared/shell-semantic-runner');

const { analyzeShellStructure } = createShellSemanticAnalyzer({
  async loadParser() {
    const TS = require('web-tree-sitter');
    const ParserClass = TS.Parser || TS.default?.Parser || TS;
    if (typeof ParserClass.init === 'function') await ParserClass.init();
    const parser = new ParserClass();
    const LanguageClass = TS.Language || TS.default?.Language;
    parser.setLanguage(await LanguageClass.load(require.resolve('tree-sitter-bash/tree-sitter-bash.wasm')));
    // Compile/warm the WASM parse path before the per-request 50 ms budget
    // starts. Cold startup is infrastructure readiness, not command cost.
    const warmTree = parser.parse('true');
    if (warmTree) warmTree.delete();
    return parser;
  },
});

module.exports = {
  SHELL_SEMANTIC_REVISION,
  analyzeShellStructure,
};
