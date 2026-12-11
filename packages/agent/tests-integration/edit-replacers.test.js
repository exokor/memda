const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {
  replace,
  replaceDetailed,
  levenshtein,
  isDisproportionateMatch,
  SimpleReplacer,
  LineTrimmedReplacer,
  BlockAnchorReplacer,
  WhitespaceNormalizedReplacer,
  IndentationFlexibleReplacer,
  EscapeNormalizedReplacer,
  TrimmedBoundaryReplacer,
  ContextAwareReplacer,
  MultiOccurrenceReplacer,
} = require('../tools/edit-replacers');

// ── Levenshtein ──

describe('levenshtein', () => {
  it('should return 0 for identical strings', () => {
    assert.strictEqual(levenshtein('abc', 'abc'), 0);
  });

  it('should return length for empty vs non-empty', () => {
    assert.strictEqual(levenshtein('', 'abc'), 3);
    assert.strictEqual(levenshtein('abc', ''), 3);
  });

  it('should handle single-char edits', () => {
    assert.strictEqual(levenshtein('kitten', 'sitten'), 1);
    assert.strictEqual(levenshtein('sitting', 'kitten'), 3);
  });
});

// ── SimpleReplacer ──

describe('SimpleReplacer', () => {
  it('should yield exact match', () => {
    const results = [...SimpleReplacer('hello world', 'hello')];
    assert.deepStrictEqual(results, ['hello']);
  });
});

// ── LineTrimmedReplacer ──

describe('LineTrimmedReplacer', () => {
  it('should match when content has trailing spaces', () => {
    const content = 'function foo() {  \n  return 1;  \n}  ';
    const find = 'function foo() {\n  return 1;\n}';
    const results = [...LineTrimmedReplacer(content, find)];
    assert.strictEqual(results.length, 1);
    assert.ok(results[0].includes('function foo()'));
  });

  it('should match when search has trailing spaces', () => {
    const content = 'function foo() {\n  return 1;\n}';
    const find = 'function foo() {  \n  return 1;  \n}  ';
    const results = [...LineTrimmedReplacer(content, find)];
    assert.strictEqual(results.length, 1);
  });

  it('should return nothing when content differs', () => {
    const content = 'function bar() {\n  return 2;\n}';
    const find = 'function foo() {\n  return 1;\n}';
    const results = [...LineTrimmedReplacer(content, find)];
    assert.strictEqual(results.length, 0);
  });
});

// ── BlockAnchorReplacer ──

describe('BlockAnchorReplacer', () => {
  it('should match block by first/last line anchors', () => {
    const content = 'function foo() {\n  const a = 1;\n  const b = 2;\n  return a + b;\n}';
    const find = 'function foo() {\n  const x = 1;\n  const y = 2;\n  return x + y;\n}';
    const results = [...BlockAnchorReplacer(content, find)];
    assert.strictEqual(results.length, 1);
    assert.ok(results[0].startsWith('function foo()'));
    assert.ok(results[0].endsWith('}'));
  });

  it('should require at least 3 lines', () => {
    const content = 'line1\nline2';
    const find = 'line1\nline2';
    const results = [...BlockAnchorReplacer(content, find)];
    assert.strictEqual(results.length, 0);
  });

  it('should pick best match among multiple candidates', () => {
    const content = 'if (a) {\n  doA();\n}\nif (a) {\n  doB();\n}';
    const find = 'if (a) {\n  doB();\n}';
    const results = [...BlockAnchorReplacer(content, find)];
    assert.strictEqual(results.length, 1);
    assert.ok(results[0].includes('doB'));
  });

  it('should reject anchor matches whose line count differs too much', () => {
    const content = [
      'function foo() {',
      '  const a = 1;',
      '  const b = 2;',
      '  const c = 3;',
      '  return a + b + c;',
      '}',
    ].join('\n');
    const find = 'function foo() {\n  missing();\n}';

    assert.throws(
      () => [...BlockAnchorReplacer(content, find)],
      /line count differs by more than 25%/,
    );
  });
});

// ── WhitespaceNormalizedReplacer ──

describe('WhitespaceNormalizedReplacer', () => {
  it('should match with extra spaces', () => {
    const content = 'const   x  =   1;';
    const find = 'const x = 1;';
    const results = [...WhitespaceNormalizedReplacer(content, find)];
    assert.ok(results.length >= 1);
  });

  it('should match multi-line with whitespace differences', () => {
    const content = 'const  x  =  1;\nconst  y  =  2;';
    const find = 'const x = 1;\nconst y = 2;';
    const results = [...WhitespaceNormalizedReplacer(content, find)];
    assert.ok(results.length >= 1);
  });
});

// ── IndentationFlexibleReplacer ──

describe('IndentationFlexibleReplacer', () => {
  it('should match with different indentation level', () => {
    const content = '    function foo() {\n      return 1;\n    }';
    const find = '  function foo() {\n    return 1;\n  }';
    const results = [...IndentationFlexibleReplacer(content, find)];
    assert.strictEqual(results.length, 1);
    assert.ok(results[0].startsWith('    function'));
  });
});

// ── EscapeNormalizedReplacer ──

describe('EscapeNormalizedReplacer', () => {
  it('should match when find has escape sequences', () => {
    // EscapeNormalizedReplacer unescapes the find string to match content
    // Content has a real newline; find has a literal \n escape sequence
    const content = 'const s = "hello\nworld";';
    const find = 'const s = "hello\\nworld";';
    const results = [...EscapeNormalizedReplacer(content, find)];
    assert.ok(results.length >= 1);
  });

  it('should match when find has escaped tabs', () => {
    const content = 'const s = "a\tb";';
    const find = 'const s = "a\\tb";';
    const results = [...EscapeNormalizedReplacer(content, find)];
    assert.ok(results.length >= 1);
  });
});

// ── TrimmedBoundaryReplacer ──

describe('TrimmedBoundaryReplacer', () => {
  it('should match when find has leading/trailing whitespace', () => {
    const content = 'hello world';
    const find = '  hello world  ';
    const results = [...TrimmedBoundaryReplacer(content, find)];
    assert.ok(results.length >= 1);
  });

  it('should skip when find is already trimmed', () => {
    const content = 'hello world';
    const find = 'hello world';
    const results = [...TrimmedBoundaryReplacer(content, find)];
    assert.strictEqual(results.length, 0);
  });
});

// ── ContextAwareReplacer ──

describe('ContextAwareReplacer', () => {
  it('should match block with >=50% middle line match', () => {
    const content = 'function foo() {\n  const a = 1;\n  const b = 2;\n  return a + b;\n}';
    const find = 'function foo() {\n  const a = 1;\n  const c = 3;\n  return a + b;\n}';
    // first/last anchors match, 1 of 3 middle lines match (33%) — should NOT match
    const results = [...ContextAwareReplacer(content, find)];
    // 2 middle lines: "const a = 1" matches, "const c = 3" != "const b = 2" → 50% = threshold
    // Actually: middle lines are indices 1..3 exclusive of ends. Lines 1,2,3 minus ends = 1,2
    // Line 1: "const a = 1" vs "const a = 1" → match
    // Line 2: "const b = 2" vs "const c = 3" → no match
    // Line 3: "return a + b" vs "return a + b" → match
    // That's 2/3 = 66% → should match
    assert.strictEqual(results.length, 1);
  });

  it('should require at least 3 lines', () => {
    const content = 'a\nb';
    const find = 'a\nb';
    const results = [...ContextAwareReplacer(content, find)];
    assert.strictEqual(results.length, 0);
  });
});

// ── MultiOccurrenceReplacer ──

describe('MultiOccurrenceReplacer', () => {
  it('should yield all exact matches', () => {
    const content = 'foo bar foo baz foo';
    const find = 'foo';
    const results = [...MultiOccurrenceReplacer(content, find)];
    assert.strictEqual(results.length, 3);
  });

  it('should yield nothing when not found', () => {
    const content = 'hello world';
    const find = 'xyz';
    const results = [...MultiOccurrenceReplacer(content, find)];
    assert.strictEqual(results.length, 0);
  });
});

// ── replace() chain ──

describe('replace()', () => {
  it('should apply exact match (strategy 1)', () => {
    const result = replace('hello world', 'hello', 'goodbye');
    assert.strictEqual(result, 'goodbye world');
  });

  it('should apply line-trimmed match (strategy 2)', () => {
    const content = 'function foo() {  \n  return 1;  \n}';
    const result = replace(content, 'function foo() {\n  return 1;\n}', 'function bar() {\n  return 2;\n}');
    assert.ok(result.includes('bar'));
    assert.ok(result.includes('return 2'));
  });

  it('should apply indentation-flexible match (strategy 5)', () => {
    const content = '    if (true) {\n      doStuff();\n    }';
    const result = replace(content, 'if (true) {\n  doStuff();\n}', 'if (false) {\n  doOther();\n}');
    // Indentation from original should be used in replacement (block is replaced)
    assert.ok(result.includes('doOther'));
  });

  it('should throw for identical old/new', () => {
    assert.throws(() => replace('abc', 'abc', 'abc'), /identical/);
  });

  it('should throw when not found', () => {
    assert.throws(() => replace('hello world', 'xyz', 'abc'), /Could not find/);
  });

  it('should throw for ambiguous matches (non-replaceAll)', () => {
    assert.throws(() => replace('foo foo', 'foo', 'bar'), /multiple matches/);
  });

  it('should replace all with replaceAll=true', () => {
    const result = replace('foo bar foo', 'foo', 'baz', true);
    assert.strictEqual(result, 'baz bar baz');
  });

  it('should return strategy name in metadata when fuzzy match used', () => {
    // Line-trimmed match
    const content = 'hello  \nworld';
    const result = replaceDetailed(content, 'hello\nworld', 'goodbye\nworld');
    assert.ok(result.content.includes('goodbye'));
    assert.strictEqual(result.replacerUsed, 'LineTrimmedReplacer');
  });

  it('should handle CRLF line endings', () => {
    const content = 'line1\r\nline2\r\nline3';
    const result = replace(content, 'line1\nline2\nline3', 'a\nb\nc');
    assert.strictEqual(result, 'a\r\nb\r\nc');
  });

  it('preserves BOM and CRLF line endings', () => {
    const content = '\uFEFFline1\r\nline2\r\nline3';
    const result = replace(content, 'line2', 'changed');
    assert.strictEqual(result.charCodeAt(0), 0xFEFF);
    assert.strictEqual(result, '\uFEFFline1\r\nchanged\r\nline3');
  });

  it('rejects low-similarity BlockAnchor matches instead of accepting wrong spans', () => {
    const content = 'function foo() {\n  alpha();\n  beta();\n}';
    const find = 'function foo() {\n  qqqqqqqqqqqqq();\n  zzzzzzzzzzzzz();\n}';

    assert.throws(
      () => replace(content, find, 'function foo() {\n  fixed();\n}'),
      /Could not find oldString/,
    );
  });

  it('detects disproportionate matches', () => {
    const oldString = 'if (ready) {\n  run();\n}';
    const matched = ['if (ready) {']
      .concat(Array.from({ length: 12 }, (_, i) => `  line${i}();`))
      .concat('}')
      .join('\n');
    assert.strictEqual(isDisproportionateMatch(oldString, matched), true);
  });

  it('should detect binary files', () => {
    const binary = 'hello\x00world';
    assert.throws(() => replace(binary, 'hello', 'goodbye'), /binary/i);
  });
});

// ── multiEdit() ──

describe('multiEdit()', () => {
  const { multiEdit } = require('../tools/edit-replacers');
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'multi-edit-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('should apply multiple edits to same file', () => {
    const filePath = path.join(tmpDir, 'test.js');
    fs.writeFileSync(filePath, 'const a = 1;\nconst b = 2;\nconst c = 3;\n');
    const result = multiEdit(filePath, [
      { old_string: 'const a = 1;', new_string: 'const a = 10;' },
      { old_string: 'const c = 3;', new_string: 'const c = 30;' },
    ]);
    assert.strictEqual(result.edits_applied, 2);
    assert.strictEqual(result.edits_failed, 0);
    const content = fs.readFileSync(filePath, 'utf8');
    assert.ok(content.includes('const a = 10;'));
    assert.ok(content.includes('const b = 2;'));
    assert.ok(content.includes('const c = 30;'));
  });

  it('should return partial results on failure', () => {
    const filePath = path.join(tmpDir, 'test.js');
    fs.writeFileSync(filePath, 'const a = 1;\nconst b = 2;\n');
    const result = multiEdit(filePath, [
      { old_string: 'const a = 1;', new_string: 'const a = 10;' },
      { old_string: 'nonexistent', new_string: 'oops' },
      { old_string: 'const b = 2;', new_string: 'const b = 20;' },
    ]);
    assert.strictEqual(result.edits_applied, 1);
    assert.strictEqual(result.edits_failed, 2); // remaining edits (failed + skipped)
    assert.strictEqual(result.first_failure_index, 1);
    // File should have only the first edit applied
    const content = fs.readFileSync(filePath, 'utf8');
    assert.ok(content.includes('const a = 10;'));
    assert.ok(content.includes('const b = 2;'));  // third edit not applied
  });

  it('should apply each edit seeing previous results', () => {
    const filePath = path.join(tmpDir, 'test.js');
    fs.writeFileSync(filePath, 'hello world\n');
    const result = multiEdit(filePath, [
      { old_string: 'hello', new_string: 'goodbye' },
      { old_string: 'goodbye world', new_string: 'farewell earth' },
    ]);
    assert.strictEqual(result.edits_applied, 2);
    const content = fs.readFileSync(filePath, 'utf8');
    assert.ok(content.includes('farewell earth'));
  });
});
