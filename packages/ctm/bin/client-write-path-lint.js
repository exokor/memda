#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(process.env.CTM_CLIENT_WRITE_PATH_LINT_ROOT || path.join(__dirname, '..'));
const EXEMPTIONS_PATH = path.join(ROOT, 'lib', 'client-write-path-lint-exemptions.json');
const CANONICAL_YIELD_FILE = 'public/js/main-thread-budget.js';

const RULES = [
  {
    kind: 'terminal-write',
    re: /\.\s*write\s*\(/g,
  },
  { kind: 'terminal-scan', re: /\btranslateToString\s*\(/g },
  {
    kind: 'yield-implementation',
    re: /\bnew\s+MessageChannel\s*\(|\bscheduler\s*\.\s*yield\s*\(/g,
  },
];

function targetFiles() {
  const files = [path.join(ROOT, 'public', 'index.html')];
  const jsDir = path.join(ROOT, 'public', 'js');
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory() && entry.name !== 'vendor') visit(file);
      else if (entry.isFile() && entry.name.endsWith('.js')) files.push(file);
    }
  };
  if (fs.existsSync(jsDir)) {
    visit(jsDir);
  }
  return files.filter((file) => fs.existsSync(file));
}

function lineNumberAt(source, offset) {
  let line = 1;
  for (let index = 0; index < offset; index += 1) {
    if (source.charCodeAt(index) === 10) line += 1;
  }
  return line;
}

function javascriptRegions(file, source) {
  if (!file.endsWith('.html')) return [{ source, startLine: 1 }];
  const regions = [];
  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  let match;
  while ((match = scriptRe.exec(source))) {
    const attrs = match[1] || '';
    if (/\bsrc\s*=/i.test(attrs)) continue;
    const type = attrs.match(/\btype\s*=\s*["']([^"']+)["']/i)?.[1]?.toLowerCase() || '';
    if (type && type !== 'module' && !/^(?:text|application)\/javascript$/.test(type)) continue;
    const contentOffset = match.index + match[0].indexOf(match[2]);
    regions.push({ source: match[2], startLine: lineNumberAt(source, contentOffset) });
  }
  return regions;
}

function maskJavaScript(source) {
  const out = source.split('');
  let state = 'code';
  let escaped = false;
  let regexClass = false;
  let canEndExpression = false;
  const templateExpressions = [];
  const mask = (index) => {
    if (source[index] !== '\n' && source[index] !== '\r') out[index] = ' ';
  };

  for (let index = 0; index < source.length; index += 1) {
    const ch = source[index];
    const next = source[index + 1];
    if (state === 'line-comment') {
      if (ch === '\n') state = 'code';
      else mask(index);
      continue;
    }
    if (state === 'block-comment') {
      mask(index);
      if (ch === '*' && next === '/') {
        mask(index + 1);
        index += 1;
        state = 'code';
      }
      continue;
    }
    if (state === 'single' || state === 'double') {
      mask(index);
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if ((state === 'single' && ch === "'") || (state === 'double' && ch === '"')) {
        state = 'code';
        canEndExpression = true;
      }
      continue;
    }
    if (state === 'regex') {
      mask(index);
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '[') regexClass = true;
      else if (ch === ']') regexClass = false;
      else if (ch === '/' && !regexClass) {
        while (/[A-Za-z]/.test(source[index + 1] || '')) {
          index += 1;
          mask(index);
        }
        state = 'code';
        canEndExpression = true;
      }
      continue;
    }
    if (state === 'template') {
      mask(index);
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '`') {
        state = 'code';
        canEndExpression = true;
      } else if (ch === '$' && next === '{') {
        mask(index + 1);
        index += 1;
        templateExpressions.push(1);
        state = 'code';
        canEndExpression = false;
      }
      continue;
    }

    if (templateExpressions.length) {
      if (ch === '{') templateExpressions[templateExpressions.length - 1] += 1;
      if (ch === '}') {
        templateExpressions[templateExpressions.length - 1] -= 1;
        if (templateExpressions[templateExpressions.length - 1] === 0) {
          templateExpressions.pop();
          mask(index);
          state = 'template';
          continue;
        }
      }
    }
    if (ch === '/' && next === '/') {
      mask(index); mask(index + 1); index += 1; state = 'line-comment';
    } else if (ch === '/' && next === '*') {
      mask(index); mask(index + 1); index += 1; state = 'block-comment';
    } else if (ch === "'") {
      mask(index); state = 'single'; escaped = false;
    } else if (ch === '"') {
      mask(index); state = 'double'; escaped = false;
    } else if (ch === '`') {
      mask(index); state = 'template'; escaped = false;
    } else if (ch === '/' && !canEndExpression) {
      mask(index); state = 'regex'; escaped = false; regexClass = false;
    } else if (/[A-Za-z_$]/.test(ch)) {
      let end = index + 1;
      while (/[\w$]/.test(source[end] || '')) end += 1;
      const word = source.slice(index, end);
      canEndExpression = !/^(?:return|throw|case|delete|void|typeof|new|in|of|yield|await)$/.test(word);
      index = end - 1;
    } else if (/[0-9]/.test(ch)) {
      canEndExpression = true;
    } else if (!/\s/.test(ch)) {
      canEndExpression = /[\])}]/.test(ch);
    }
  }
  return out.join('');
}

function functionContexts(codeLines) {
  const contexts = [];
  const stack = [];
  let depth = 0;
  for (const code of codeLines) {
    const declaration = code.match(/\bfunction\s+([A-Za-z_$][\w$]*)/)
      || code.match(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=[^;]*=>/)
      || code.match(/\b([A-Za-z_$][\w$]*)\s*[:=]\s*(?:async\s*)?function\b/);
    const context = declaration?.[1] || stack.at(-1)?.name || '<global>';
    contexts.push(context);
    const opens = (code.match(/\{/g) || []).length;
    const closes = (code.match(/\}/g) || []).length;
    if (declaration && opens > closes) stack.push({ name: declaration[1], depth: depth + 1 });
    depth += opens - closes;
    while (stack.length && depth < stack.at(-1).depth) stack.pop();
  }
  return contexts;
}

function normalizeLine(value) {
  return String(value || '').trim().replace(/\s+/g, ' ');
}

function scanFile(file) {
  const rel = path.relative(ROOT, file);
  const source = fs.readFileSync(file, 'utf8');
  const sites = [];
  for (const region of javascriptRegions(file, source)) {
    const rawLines = region.source.split(/\r?\n/);
    const codeLines = maskJavaScript(region.source).split(/\r?\n/);
    const contexts = functionContexts(codeLines);
    for (let index = 0; index < rawLines.length; index += 1) {
      const text = normalizeLine(rawLines[index]);
      const code = codeLines[index] || '';
      for (const rule of RULES) {
        if (rule.kind === 'yield-implementation' && rel === CANONICAL_YIELD_FILE) continue;
        rule.re.lastIndex = 0;
        let match;
        while ((match = rule.re.exec(code))) {
          const context = contexts[index] || '<global>';
          sites.push({
            key: `${rel}\t${rule.kind}\t${context}\t${text}`,
            rel,
            line: region.startLine + index,
            kind: rule.kind,
            context,
            text,
          });
        }
      }
    }
  }
  return sites;
}

function scan() {
  return targetFiles().flatMap(scanFile);
}

function readExemptions() {
  const entries = [];
  const errors = [];
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(EXEMPTIONS_PATH, 'utf8'));
  } catch (error) {
    return { entries, errors: [`cannot read exemption ledger: ${error.message}`] };
  }
  if (!Array.isArray(parsed.entries)) return { entries, errors: ['exemption ledger entries must be an array'] };
  for (const [index, entry] of parsed.entries.entries()) {
    const key = typeof entry?.key === 'string' ? entry.key : '';
    const justification = typeof entry?.justification === 'string' ? entry.justification.trim() : '';
    if (!key) errors.push(`exemption ${index + 1} missing key`);
    if (!justification) errors.push(`exemption ${index + 1} missing justification: ${key}`);
    if (key) entries.push({ key, justification, index });
  }
  return { entries, errors };
}

function lint() {
  const { entries, errors } = readExemptions();
  const failures = [...errors];
  const remaining = new Map();
  for (const entry of entries) {
    if (!remaining.has(entry.key)) remaining.set(entry.key, []);
    remaining.get(entry.key).push(entry);
  }
  const sites = scan();
  for (const site of sites) {
    const bucket = remaining.get(site.key);
    if (bucket?.length) bucket.shift();
    else failures.push(`${site.rel}:${site.line} new unledgered ${site.kind}: ${site.text} [${site.context}]`);
  }
  for (const [key, bucket] of remaining) {
    for (const unused of bucket) {
      failures.push(`stale exemption ${unused.index + 1} no longer names an active occurrence: ${key}`);
    }
  }
  if (failures.length) {
    console.error('[client-write-path-lint] failed');
    for (const failure of failures.slice(0, 150)) console.error(`  - ${failure}`);
    if (failures.length > 150) console.error(`  ... ${failures.length - 150} more`);
    process.exitCode = 1;
    return { sites, failures };
  }
  console.log(`[client-write-path-lint] ok (${sites.length} reviewed occurrences; ${entries.length} exemptions)`);
  return { sites, failures };
}

if (require.main === module) {
  if (process.argv.includes('--write-exemptions')) {
    console.error('[client-write-path-lint] exemptions require explicit owner review; edit the ledger directly');
    process.exit(2);
  }
  lint();
}

module.exports = {
  ROOT,
  EXEMPTIONS_PATH,
  javascriptRegions,
  maskJavaScript,
  functionContexts,
  scanFile,
  scan,
  targetFiles,
  readExemptions,
  lint,
};
