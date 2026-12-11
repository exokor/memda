'use strict';
const S = require('../state');



async function loadTestParser() {
  const TS = require('web-tree-sitter');
  const ParserClass = TS.Parser || TS.default?.Parser || TS;
  if (typeof ParserClass.init === 'function') await ParserClass.init();
  if (!S.testLanguage) {
    const LanguageClass = TS.Language || TS.default?.Language;
    S.testLanguage = await LanguageClass.load(S.__require.resolve('tree-sitter-bash/tree-sitter-bash.wasm'));
  }
  const parser = new ParserClass();
  parser.setLanguage(S.testLanguage);
  return parser;
}
exports.loadTestParser = loadTestParser;
