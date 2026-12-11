'use strict';

const fs = require('fs');
const path = require('path');

/**
 * 10 regex-based trait matchers for detecting code qualities in responses.
 */
const TRAIT_MATCHERS = [
  { trait: 'has-function',      regex: /function\s+\w+|const\s+\w+\s*=\s*(?:async\s*)?\(/ },
  { trait: 'has-class',         regex: /class\s+\w+/ },
  { trait: 'has-error-handling', regex: /try\s*\{|\.catch\(|if\s*\(\s*err/ },
  { trait: 'has-async',         regex: /async\s|await\s|\.then\(/ },
  { trait: 'has-test',          regex: /test\(|describe\(|it\(|assert/ },
  { trait: 'has-import',        regex: /require\(|import\s+/ },
  { trait: 'has-export',        regex: /module\.exports|export\s/ },
  { trait: 'has-loop',          regex: /for\s*\(|\.forEach\(|\.map\(|while\s*\(/ },
  { trait: 'has-conditional',   regex: /if\s*\(|switch\s*\(|\?\s*:/ },
  { trait: 'has-jsdoc',         regex: /\/\*\*[\s\S]*?\*\// },
];

/**
 * Detect traits in a text string.
 * @param {string} text
 * @returns {string[]} matched trait names
 */
function detectTraits(text) {
  if (!text) return [];
  return TRAIT_MATCHERS
    .filter(m => m.regex.test(text))
    .map(m => m.trait);
}

/**
 * Load benchmarks from a JSON file.
 * @param {string} filePath - path to JSON file
 * @returns {object[]} array of benchmark objects
 */
function loadBenchmarks(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const data = JSON.parse(raw);
  return Array.isArray(data) ? data : data.benchmarks || [];
}

/**
 * Load all benchmarks from the benchmarks directory.
 * @param {string} [dir] - benchmarks directory
 * @returns {object[]} all benchmarks with category tag
 */
function loadAll(dir) {
  const benchDir = dir || path.join(__dirname, 'benchmarks');
  const files = fs.readdirSync(benchDir).filter(f => f.endsWith('.json'));
  const all = [];
  for (const f of files) {
    const category = path.basename(f, '.json');
    const benchmarks = loadBenchmarks(path.join(benchDir, f));
    for (const b of benchmarks) {
      all.push({ ...b, category });
    }
  }
  return all;
}

module.exports = { detectTraits, loadBenchmarks, loadAll, TRAIT_MATCHERS };
