'use strict';

const REGEX_PREFIX_KEYWORDS = new Set([
  'await',
  'case',
  'delete',
  'do',
  'else',
  'in',
  'instanceof',
  'new',
  'of',
  'return',
  'throw',
  'typeof',
  'void',
  'yield',
]);

const CONTROL_PAREN_KEYWORDS = new Set([
  'catch',
  'for',
  'if',
  'switch',
  'while',
  'with',
]);

function hide(out, index) {
  if (out[index] !== '\n' && out[index] !== '\r') out[index] = ' ';
}

function hideRange(out, start, end) {
  for (let index = start; index < end; index += 1) hide(out, index);
}

// Character-class tests here are the engine's inner loop (one call per source character, over the
// whole corpus). Code-unit comparisons are exactly equivalent to the previous /[A-Za-z_$]/,
// /[\w$]/ and /\d/ regexes for every input -- `\w` is [A-Za-z0-9_], `\d` is [0-9] -- and keep the
// same output bytes while avoiding a regex dispatch per character.
function isIdentifierStart(char) {
  return (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') || char === '_' || char === '$';
}

function isIdentifierPart(char) {
  return (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z')
    || (char >= '0' && char <= '9') || char === '_' || char === '$';
}

function isDigit(char) {
  return char >= '0' && char <= '9';
}

function isNumberPart(char) {
  return (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z')
    || (char >= '0' && char <= '9') || char === '_' || char === '.';
}

// `/\s/` is ECMAScript WhiteSpace + LineTerminator. The ASCII cases are the overwhelming majority,
// so they are code-unit comparisons; anything above U+007F falls back to the regex so the full
// Unicode set (NBSP, the U+2000 block, U+FEFF, ...) keeps masking exactly as before.
function isWhitespace(char) {
  if (char === ' ' || char === '\t' || char === '\n' || char === '\r' || char === '\v' || char === '\f') return true;
  return char > '\u007f' && /\s/.test(char);
}

function transformSource(source, {
  maskComments = false,
  maskRegex = false,
  maskStrings = false,
  maskTemplateRaw = false,
} = {}) {
  const text = String(source || '');
  const out = text.split('');
  const templateExpressions = [];
  const parens = [];
  let state = 'code';
  let escaped = false;
  let regexClass = false;
  let canStartRegex = true;
  let pendingControlParen = false;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const next = text[index + 1];

    if (state === 'line-comment') {
      if (char === '\n' || char === '\r') {
        state = 'code';
      } else if (maskComments) {
        hide(out, index);
      }
      continue;
    }

    if (state === 'block-comment') {
      if (char === '*' && next === '/') {
        if (maskComments) hideRange(out, index, index + 2);
        index += 1;
        state = 'code';
      } else if (maskComments) {
        hide(out, index);
      }
      continue;
    }

    if (state === 'html-comment') {
      if (char === '-' && text.slice(index, index + 3) === '-->') {
        if (maskComments) hideRange(out, index, index + 3);
        index += 2;
        state = 'code';
      } else if (maskComments) {
        hide(out, index);
      }
      continue;
    }

    if (state === 'single' || state === 'double') {
      if (maskStrings) hide(out, index);
      if (escaped) {
        if (char === '\r' && next === '\n') {
          if (maskStrings) hide(out, index + 1);
          index += 1;
        }
        escaped = false;
        continue;
      }
      if (char === '\\') {
        escaped = true;
        continue;
      }
      if ((state === 'single' && char === "'") || (state === 'double' && char === '"')) {
        state = 'code';
        canStartRegex = false;
        continue;
      }
      if (char === '\n' || char === '\r') state = 'code';
      continue;
    }

    if (state === 'regex') {
      if (maskRegex) hide(out, index);
      if (escaped) {
        escaped = false;
        continue;
      }
      if (char === '\\') {
        escaped = true;
        continue;
      }
      if (char === '[') {
        regexClass = true;
        continue;
      }
      if (char === ']' && regexClass) {
        regexClass = false;
        continue;
      }
      if (char === '/' && !regexClass) {
        while (isIdentifierPart(text[index + 1])) {
          index += 1;
          if (maskRegex) hide(out, index);
        }
        state = 'code';
        canStartRegex = false;
      } else if (char === '\n' || char === '\r') {
        state = 'code';
      }
      continue;
    }

    if (state === 'template') {
      if (char === '$' && next === '{' && !escaped) {
        if (maskTemplateRaw) hide(out, index);
        templateExpressions.push(1);
        index += 1;
        state = 'code';
        canStartRegex = true;
        pendingControlParen = false;
        continue;
      }
      if (maskTemplateRaw) hide(out, index);
      if (escaped) {
        escaped = false;
        continue;
      }
      if (char === '\\') {
        escaped = true;
      } else if (char === '`') {
        state = 'code';
        canStartRegex = false;
      }
      continue;
    }

    if (char === '<' && text.slice(index, index + 4) === '<!--') {
      if (maskComments) hideRange(out, index, index + 4);
      index += 3;
      state = 'html-comment';
      continue;
    }
    if (char === '/' && next === '/') {
      if (maskComments) hideRange(out, index, index + 2);
      index += 1;
      state = 'line-comment';
      continue;
    }
    if (char === '/' && next === '*') {
      if (maskComments) hideRange(out, index, index + 2);
      index += 1;
      state = 'block-comment';
      continue;
    }
    if (char === "'" || char === '"') {
      if (maskStrings) hide(out, index);
      state = char === "'" ? 'single' : 'double';
      escaped = false;
      pendingControlParen = false;
      continue;
    }
    if (char === '`') {
      if (maskTemplateRaw) hide(out, index);
      state = 'template';
      escaped = false;
      pendingControlParen = false;
      continue;
    }
    if (char === '/' && canStartRegex) {
      if (maskRegex) hide(out, index);
      state = 'regex';
      escaped = false;
      regexClass = false;
      pendingControlParen = false;
      continue;
    }

    if (isIdentifierStart(char)) {
      let end = index + 1;
      while (isIdentifierPart(text[end])) end += 1;
      const word = text.slice(index, end);
      pendingControlParen = CONTROL_PAREN_KEYWORDS.has(word);
      canStartRegex = REGEX_PREFIX_KEYWORDS.has(word);
      index = end - 1;
      continue;
    }
    if (isDigit(char)) {
      let end = index + 1;
      while (isNumberPart(text[end])) end += 1;
      index = end - 1;
      canStartRegex = false;
      pendingControlParen = false;
      continue;
    }
    if (isWhitespace(char)) continue;

    if (char === '(') {
      parens.push(pendingControlParen ? 'control' : 'expression');
      canStartRegex = true;
      pendingControlParen = false;
      continue;
    }
    if (char === ')') {
      canStartRegex = parens.pop() === 'control';
      pendingControlParen = false;
      continue;
    }
    if (char === '{') {
      if (templateExpressions.length) {
        templateExpressions[templateExpressions.length - 1] += 1;
      }
      canStartRegex = true;
      pendingControlParen = false;
      continue;
    }
    if (char === '}') {
      if (templateExpressions.length) {
        const top = templateExpressions.length - 1;
        templateExpressions[top] -= 1;
        if (templateExpressions[top] === 0) {
          templateExpressions.pop();
          state = 'template';
        }
      }
      canStartRegex = false;
      pendingControlParen = false;
      continue;
    }
    if ((char === '+' || char === '-') && next === char) {
      index += 1;
      canStartRegex = false;
      pendingControlParen = false;
      continue;
    }
    if (char === ']' || char === '.') {
      canStartRegex = false;
    } else {
      canStartRegex = true;
    }
    pendingControlParen = false;
  }

  return out.join('');
}

// transformSource() is a PURE function of its input text and its option set: two calls with the
// same text and the same options produce byte-identical output. The lint corpus re-masks the same
// source several times per file (each text-level scanner opens its own masked copy), so both
// entry points below memoize their result. A hit returns the EXACT bytes a recompute would -- the
// memo is invisible to callers and cannot change a verdict.
//
// The cache is process-local and bounded two ways so a long-lived process (the CTM server runs
// lints in-process) can never grow without limit: an entry ceiling and a total-character budget.
// Eviction is oldest-first (insertion order, refreshed on a hit), which keeps the very-next-repeat
// working set -- the only reuse the corpus actually exhibits -- resident.
//
// A different option set is a different cache: the two entry points never share entries, so a
// masked-comment view can never be served where a strings-and-comments view was asked for.
const MASK_CACHE_MAX_ENTRIES = 256;
const MASK_CACHE_MAX_CHARS = 8 * 1024 * 1024;

function createMaskCache(transform) {
  const cache = new Map(); // masked input -> masked output, in least-recently-used order
  let cachedChars = 0;
  let hits = 0;
  let misses = 0;
  function cachedMask(source) {
    const text = String(source || '');
    const prior = cache.get(text);
    if (prior !== undefined) {
      hits += 1;
      cache.delete(text); // move to most-recently-used
      cache.set(text, prior);
      return prior;
    }
    misses += 1;
    const result = transform(text);
    cache.set(text, result);
    cachedChars += text.length + result.length;
    while (cache.size > MASK_CACHE_MAX_ENTRIES || cachedChars > MASK_CACHE_MAX_CHARS) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cachedChars -= oldest.length + cache.get(oldest).length;
      cache.delete(oldest);
    }
    return result;
  }
  // Exposed non-enumerably so the module's public shape (Object.keys / spread / destructuring)
  // is unchanged; used by tests and by a profiling preload to report the observed hit rate.
  Object.defineProperty(cachedMask, 'cacheStats', {
    value: () => ({ hits, misses, entries: cache.size, chars: cachedChars }),
  });
  return cachedMask;
}

// Preserve source offsets while hiding non-code from text-level JavaScript
// contract scanners.
const maskNonCode = createMaskCache((text) => transformSource(text, {
  maskComments: true,
  maskRegex: true,
  maskStrings: true,
  maskTemplateRaw: true,
}));

const stripComments = createMaskCache((text) => transformSource(text, { maskComments: true }));

module.exports = {
  maskNonCode,
  stripComments,
};
