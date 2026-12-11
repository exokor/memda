'use strict';
const S = require('../state');
const collectHeader = require('./01-collect-header');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const PART_MARKER = '// @@part';
const ENTRY_DIGEST_ALGORITHM = 'sha256';



// The statement KEY a block is recorded and re-aligned by. It must be stable across the hand
// edits the sidecar exists for -- a line added inside a function body, a new statement beside it, a
// deleted one -- so it names the STATEMENT, never its line span: a declared name, a bound-name list,
// or (for anything anonymous) the statement's own first source line, whitespace collapsed.
function flattenBindingNames(pattern, names) {
  if (!pattern || typeof pattern.type !== 'string') return names;
  switch (pattern.type) {
    case 'Identifier': names.push(pattern.name); return names;
    case 'ObjectPattern':
      for (const property of pattern.properties || []) {
        if (property.type === 'RestElement') flattenBindingNames(property.argument, names);
        else flattenBindingNames(property.value, names);
      }
      return names;
    case 'ArrayPattern':
      for (const element of pattern.elements || []) flattenBindingNames(element, names);
      return names;
    case 'AssignmentPattern': return flattenBindingNames(pattern.left, names);
    case 'RestElement': return flattenBindingNames(pattern.argument, names);
    default: return names;
  }
}

function blockKey(node, body) {
  if (node.type === 'FunctionDeclaration' && node.id) return `fn:${node.id.name}`;
  if (node.type === 'ClassDeclaration' && node.id) return `class:${node.id.name}`;
  if (node.type === 'VariableDeclaration') {
    const names = [];
    for (const declaration of node.declarations || []) flattenBindingNames(declaration.id, names);
    return `${node.kind}:${names.join(',')}`;
  }
  if (node.type === 'ExpressionStatement' && node.expression && node.expression.type === 'AssignmentExpression') {
    return `assign:${S.collapseWhitespace(body.slice(node.expression.left.start, node.expression.left.end))}`;
  }
  const end = body.indexOf('\n', node.start);
  return `stmt:${S.collapseWhitespace(body.slice(node.start, end < 0 ? body.length : end)).slice(0, 120)}`;
}

// One emitted file's top-level statements as line blocks: block k runs from the end of block k-1
// to the end of statement k, so the comments between two statements travel with the one that
// follows -- exactly how the plan's `[previousEnd, end]` ranges cut the original. A restored
// destructuring declaration (rule 6) is one line where the original may have been several, so it
// pairs with any range at least as long (`wildcard`).
function statementBlocks(body, acorn) {
  const lines = body.split('\n');
  const ast = acorn.parse(body, { ecmaVersion: 'latest', locations: true, allowHashBang: true });
  const blocks = [];
  const seenKeys = new Map();
  let previousEnd = 0;
  for (const node of ast.body) {
    const end = node.loc.end.line;
    const wildcard = (node.type === 'VariableDeclaration' && node.declarations.some((d) => d.id.type !== 'Identifier'))
      || lines.slice(previousEnd, end).some((line) => line.includes('__split_t'));
    const text = lines.slice(previousEnd, end);
    // Whatever follows the statement on its last line (` // a trailing comment`) is the opening of
    // the NEXT range's text; when that range is not adjacent in the original (other files' statements
    // sat between), the emitter's concatenation glued it onto this line and the reassembly hands it
    // to the statement that really ended there (see reassembleSourceOrder).
    const trailing = text.length > 0 ? text[text.length - 1].slice(node.loc.end.column) : '';
    // A key repeated inside one file is disambiguated by occurrence (`fn:foo`, `fn:foo#2`).
    const base = blockKey(node, body);
    const occurrence = (seenKeys.get(base) || 0) + 1;
    seenKeys.set(base, occurrence);
    const leadingDeclaration = blocks.length === 0 && node.type === 'VariableDeclaration'
      && node.declarations.some((d) => d.id.type === 'ObjectPattern' || d.id.type === 'ArrayPattern')
      ? { kind: node.kind, names: node.declarations.flatMap((d) => flattenBindingNames(d.id, [])),
        start: node.loc.start, end: node.loc.end } : null;
    blocks.push({ lines: end - previousEnd, text, wildcard, trailing, leadingDeclaration,
      key: occurrence === 1 ? base : `${base}#${occurrence}` });
    previousEnd = end;
  }
  // Acorn already parsed the whole body: text after its final node is trivia, not executable code.
  blocks.tail = body.trim() === '' ? [] : lines.slice(previousEnd);
  return blocks;
}

// The order-preserving longest common subsequence of two key sequences, as [recordedIndex,
// currentIndex] pairs. Ties keep the earliest match, so a statement and its duplicate align to the
// first pair that can hold the order.
function lcsMatches(recordedKeys, currentKeys) {
  const n = recordedKeys.length;
  const m = currentKeys.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = recordedKeys[i] === currentKeys[j] && recordedKeys[i] !== ''
        ? dp[i + 1][j + 1] + 1
        : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const matches = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (recordedKeys[i] === currentKeys[j] && recordedKeys[i] !== '' && dp[i][j] === dp[i + 1][j + 1] + 1) {
      matches.push([i, j]);
      i += 1;
      j += 1;
      continue;
    }
    if (dp[i + 1][j] >= dp[i][j + 1]) i += 1;
    else j += 1;
  }
  return matches;
}

// Re-derive a file's pairing from the sidecar when the SPAN pairing failed. The
// recorded decisions are replayed through the alignment, and the current blocks the recording never
// saw become `extra` entries, positioned by the caller. Returns null (so the read falls back with
// today's note) when the sidecar does not describe this file.
//   - a matched block takes its recorded decision (pair -> the same range, absorb -> absorb);
//   - recorded drops replay as recorded (their surplus trivia still come from the head of the
//     current block matched to the recorded block that followed the drop, or 0 when that block is
//     gone -- the declaration is emitted with no trivia);
//   - an unmatched current block is a statement the recording never saw: an `extra` entry;
//   - an unmatched recorded block (a deleted statement) emits nothing.
function alignFromSidecar(blocks, ranges, recorded, droppedTotal) {
  if (!recorded || !Array.isArray(recorded.blocks) || !Array.isArray(recorded.decisions)) return null;
  const recordedBlocks = recorded.blocks;
  for (const decision of recorded.decisions) {
    if (!decision || typeof decision.kind !== 'string') return null;
    if (decision.kind === 'pair' || decision.kind === 'absorb') {
      if (!Number.isInteger(decision.si) || decision.si < 0 || decision.si >= recordedBlocks.length) return null;
      if (decision.kind === 'pair' && (!Number.isInteger(decision.ri) || decision.ri < 0 || decision.ri >= ranges.length)) return null;
    } else if (decision.kind === 'drop') {
      if (!Number.isInteger(decision.ri) || decision.ri < 0 || decision.ri >= ranges.length) return null;
      if (!Number.isInteger(decision.di) || decision.di < 0 || decision.di >= droppedTotal) return null;
      if (!Number.isInteger(decision.surplus) || decision.surplus < 0) return null;
    } else {
      return null; // an unknown decision kind: the sidecar is not one this reader wrote
    }
  }
  const decisions = recorded.decisions;
  const matches = lcsMatches(recordedBlocks.map((block) => (block && block.key) || ''), blocks.map((block) => block.key));
  const matchedRecorded = new Set(matches.map(([ri]) => ri));
  const recordedByCurrent = new Map(matches.map(([ri, ci]) => [ci, ri]));
  const decisionIndexByRecorded = new Map();
  decisions.forEach((decision, index) => {
    if (decision.kind !== 'drop') decisionIndexByRecorded.set(decision.si, index);
  });
  const nextBlockDecision = (index) => {
    for (let k = index + 1; k < decisions.length; k += 1) if (decisions[k].kind !== 'drop') return decisions[k];
    return null;
  };
  const entries = [];
  let cursor = 0;
  const replayDrops = (until) => {
    while (cursor < until) {
      const at = cursor;
      const recorded = decisions[at];
      cursor += 1;
      if (recorded.kind !== 'drop') continue; // an unmatched recorded block (a deleted statement): nothing is emitted
      const follower = nextBlockDecision(at);
      entries.push({ kind: 'drop', ri: recorded.ri, di: recorded.di, surplus: follower && matchedRecorded.has(follower.si) ? recorded.surplus : 0 });
    }
  };
  for (let ci = 0; ci < blocks.length; ci += 1) {
    const ri = recordedByCurrent.get(ci);
    const index = ri === undefined ? undefined : decisionIndexByRecorded.get(ri);
    if (index === undefined) {
      // A new statement, or one whose key changed: it lands right after the block it follows.
      entries.push({ kind: 'extra', si: ci });
      continue;
    }
    replayDrops(index);
    cursor = index + 1;
    const decision = decisions[index];
    // An absorbed block is one that shares the previous statement's last line; on a current file
    // that no longer holds, its statement is emitted on its own line instead of vanishing.
    if (decision.kind === 'absorb' && blocks[ci].lines !== 0) entries.push({ kind: 'extra', si: ci });
    else entries.push({ kind: decision.kind === 'absorb' ? 'absorb' : 'pair', si: ci, ri: decision.ri });
  }
  replayDrops(decisions.length);
  return entries;
}

// A surplus line is what a dropped declaration left behind: blank, or comment text (a line comment,
// a block comment's own lines, or the trailing comment of the declaration's line).
function isTriviaLine(line) {
  const t = String(line).trim();
  return t === '' || t.startsWith('//') || t.startsWith('/*') || t.startsWith('*') || t.endsWith('*/');
}

// Pair a container's statement blocks with its ranges, in order. A range with no statement is a
// pure const the emitter removed from this file (the emitter removes the declaration's text
// from the start of its first line to its last byte: the comments above it AND the line terminator
// that opened the range survive, as the NEXT statement's leading lines -- measured on the first
// real split, five consecutive `const http = require('http');` left five empty lines), so a
// dropped range carries `span - declarationLines + 1` surplus lines into the block that follows. Dropped
// ranges consume the plan's pure list in order, `cursor` onward. Depth-first with memoised
// failures: pairing is tried before dropping, so a coincidence of spans can at worst swap a pure
// const with a one-line neighbour. Returns the decisions, or null when nothing reconciles.
function pairContainer(blocks, ranges, spanOf, droppedCount, cursor, surplusOf, tailLines = 0, canPair = () => true) {
  const failed = new Set();
  const decisions = [];
  const solve = (si, ri, di, carry) => {
    if (si === blocks.length && ri === ranges.length) {
      return carry === 0 || (decisions.at(-1)?.kind === 'drop' && carry === tailLines);
    }
    const key = `${si}:${ri}:${di}:${carry}`;
    if (failed.has(key)) return false;
    if (si < blocks.length && ri < ranges.length && canPair(ri)) {
      const block = blocks[si];
      const expected = spanOf(ri) + carry;
      if (block.wildcard ? expected >= block.lines : expected === block.lines) {
        decisions.push({ kind: 'pair', si, ri });
        if (solve(si + 1, ri + 1, di, 0)) return true;
        decisions.pop();
      }
    }
    if (si > 0 && si < blocks.length && blocks[si].lines === 0 && decisions.length > 0 && decisions[decisions.length - 1].kind !== 'drop') {
      decisions.push({ kind: 'absorb', si });
      if (solve(si + 1, ri, di, carry)) return true;
      decisions.pop();
    }
    if (ri < ranges.length && di < droppedCount) {
      const surplus = surplusOf(cursor + di, spanOf(ri), ri);
      if (surplus >= 0) {
        decisions.push({ kind: 'drop', ri, di: cursor + di, surplus });
        if (solve(si, ri + 1, di + 1, carry + surplus)) return true;
        decisions.pop();
      }
    }
    failed.add(key);
    return false;
  };
  return solve(0, 0, 0, 0) ? decisions : null;
}
function noteFallback(entryRelPath, reason) {
  const key = `${entryRelPath}: ${reason}`;
  if (S.fallbackNoted.has(key)) return;
  S.fallbackNoted.add(key);
  process.stderr.write(`[logical-source] ${entryRelPath}: source order unavailable (${reason}); load-order view\n`);
}

// Where the `extra` items of an aligned file land. Each one sits right AFTER the item of the
// closest preceding matched block (same line/end, a fractional sequence between it and the next), or
// right before the file's first matched block when nothing precedes it -- so the final sort keeps a
// new statement exactly where the edit put it.
function positionExtras(items, fileStart, extras, ranges) {
  let first = -1;
  for (let index = fileStart; index < items.length; index += 1) {
    if (items[index].kind === 'pair') { first = index; break; }
  }
  const anchorOf = (index) => {
    for (let at = index - 1; at >= fileStart; at -= 1) if (items[at].kind === 'pair') return at;
    return -1;
  };
  const leading = extras.filter((index) => anchorOf(index) < 0);
  leading.forEach((index, position) => {
    items[index].line = first >= 0 ? items[first].line : (ranges.length > 0 ? ranges[0][0] : 0);
    items[index].end = first >= 0 ? items[first].end : (ranges.length > 0 ? ranges[0][1] : 0);
    items[index].sequence = first >= 0
      ? items[first].sequence - (leading.length - position) / (leading.length + 1)
      : (position + 1) / (leading.length + 1);
  });
  const perAnchor = new Map();
  for (const index of extras) {
    const anchor = anchorOf(index);
    if (anchor < 0) continue;
    const count = (perAnchor.get(anchor) || 0) + 1;
    perAnchor.set(anchor, count);
    items[index].line = items[anchor].line;
    items[index].end = items[anchor].end;
    items[index].sequence = items[anchor].sequence + count / (extras.length + 1);
  }
}

// Directives are wholly omitted tiles, including their leading comments/hashbang. Only their
// initial, contiguous plan slots may consume them; retained statements cannot borrow those slots.
function directiveSlots(context) {
  const slots = [];
  for (const container of context.containers.values()) {
    container.ranges.forEach((range, index) => slots.push({ container, index, range }));
  }
  slots.sort((a, b) => a.range[0] - b.range[0] || a.range[1] - b.range[1]);
  const count = (context.directives || []).length;
  const directives = slots.slice(0, count);
  if (directives.length !== count || directives.some((slot, index) => slot.range[0]
    !== (index === 0 ? 1 : directives[index - 1].range[1]))) return [];
  return directives;
}

// The existing leading-fragment append is also valid for a recorded destructure sharing the
// directive's sole line. Require its declaration identity and exact zero-span successor slot.
function provedDirectiveFragment(block, ranges, container, slots, context) {
  const declaration = block?.leadingDeclaration;
  return (context.directives || []).length === 1 && slots[0]?.container === container
    && slots[0].index === 0 && ranges.length > 1
    && ranges[0][0] === 1 && ranges[0][1] === 1 && ranges[1][0] === 1 && ranges[1][1] === 1
    && declaration && declaration.start.line === 1 && declaration.end.line === 1
    && declaration.start.column > 0 && /^\s+\S/.test(block.text[0])
    && declaration.names.length > 0 && declaration.names.every((name) => context.kinds[name] === declaration.kind);
}

// The normalized view in ORIGINAL statement order. `files` is
// [{ relativePath, body }] in manifest order, bodies already normalized. Returns the text, or
// null (reason noted once) when a file has no plan container, a container cannot be reconciled,
// or the pure consts are not all placed -- the caller then keeps load order.
//
// `collect` is tools/logical-source.js --write-positions' out-parameter: it receives
// `{ files: { <relativePath>: { blocks, decisions } }, failure }`, the pairing every file resolved to,
// and swallows the fallback note (the writer reports the reason itself).
function reassembleSourceOrder(files, context, entryRelPath, collect = null) {
  const fail = (reason) => {
    if (collect) { collect.failure = reason; return null; }
    noteFallback(entryRelPath, reason);
    return null;
  };
  const acorn = collectHeader.loadAcorn();
  if (!acorn) return fail('acorn is not installed');
  // The global first range is the only one whose statement starts ON its first line
  // ([1, end] covers lines 1..end); every other range starts after its first line.
  let first = null;
  for (const container of context.containers.values()) {
    container.ranges.forEach((range, index) => {
      if (!first || range[0] < first.range[0] || (range[0] === first.range[0] && range[1] < first.range[1])) first = { container, index, range };
    });
  }
  // The statements the emitter removed, in original order: the directive prologue (skipped
  // outright -- its line leaves nothing behind), then the pure consts (see pairContainer).
  const dropped = [
    ...(context.directives || []).map((text) => ({ text: [text], directive: true })),
    ...context.pureOrder.map((name) => ({ name, directive: false })),
  ];
  const directives = directiveSlots(context);
  const items = [];
  let cursor = 0;
  let sequence = 0;
  for (const { relativePath, body } of files) {
    const container = context.containers.get(relativePath);
    if (!container) return fail(`${relativePath} is not a part or init file of the plan`);
    let blocks;
    try {
      blocks = statementBlocks(body, acorn);
    } catch (error) {
      return fail(`${relativePath} does not parse (${error.message})`);
    }
    const ranges = container.ranges;
    let fragment = null;
    if (blocks.length > 0 && (context.leadingFragment.has(relativePath)
      || provedDirectiveFragment(blocks[0], ranges, container, directives, context))) {
      fragment = blocks[0].text.shift();
      blocks[0].lines -= 1;
    }
    const fragments = new Map(); // block index -> text to append to the previously emitted line
    if (fragment !== null) fragments.set(0, fragment);
    const spanOf = (index) => ranges[index][1] - ranges[index][0]
      + (first && first.container === container && first.index === index ? 1 : 0);
    const declarationText = (index) => {
      const entry = dropped[index];
      if (entry.directive) return entry.text;
      return context.pureDecls.get(entry.name)
        || [`// @@pure ${entry.name}: declared here before the split; no emitted file retains the declaration`];
    };
    const isDirectiveSlot = (slot, index) => slot?.container === container && slot.index === index;
    const surplusOf = (index, span, rangeIndex) => dropped[index].directive
      ? (isDirectiveSlot(directives[index], rangeIndex) ? 0 : -1)
      : span - declarationText(index).length + 1;
    // How many ranges this file dropped is not `ranges - statements`: an absorbed same-line block
    // hides one, so the search is bounded by the pure consts still unplaced and settled by the end
    // condition (every block and every range consumed). Span pairing is tried FIRST and unchanged;
    // only when it fails does the positions sidecar re-pair the file by statement key.
    const sidecarFile = context.positions && context.positions.files ? context.positions.files[relativePath] : null;
    const frame = context.trailingFrames && context.trailingFrames.get(relativePath);
    const tail = [...(blocks.tail || [])];
    const tailLines = frame ? (blocks.length ? tail.length + frame.blankLines : frame.bodyLines) : tail.length;
    while (tail.length < tailLines) tail.push('');
    const decisions = pairContainer(blocks, ranges, spanOf, dropped.length - cursor, cursor, surplusOf, tail.length,
      (index) => !directives.some((slot) => isDirectiveSlot(slot, index)))
      || (sidecarFile ? alignFromSidecar(blocks, ranges, sidecarFile, dropped.length) : null);
    if (!decisions) return fail(`${relativePath}: ${blocks.length} statements do not fit ${ranges.length} ranges`);
    // Trailing text glued onto a block's last line belongs to the next block's range when the two
    // ranges are not adjacent in the original (see statementBlocks).
    const paired = decisions.filter((d) => d.kind === 'pair');
    for (let k = 0; k + 1 < paired.length; k += 1) {
      const block = blocks[paired[k].si];
      if (!block.trailing || /^\s*$/.test(block.trailing)) continue;
      const next = ranges[paired[k].ri + 1];
      if (next && next[0] === ranges[paired[k].ri][1]) continue; // adjacent in the original (paired or dropped): same line
      const last = block.text.length - 1;
      block.text[last] = block.text[last].slice(0, block.text[last].length - block.trailing.length);
      fragments.set(paired[k + 1].si, block.trailing);
    }
    // A dropped range's leading comments sit at the head of the next paired block: hand them back
    // so the pure const is emitted under its own comments and the next statement under its own.
    const fileStart = items.length;
    const extras = [];
    let pending = [];
    for (const decision of decisions) {
      if (decision.kind === 'absorb') continue; // its text is on the previous block's last line
      if (decision.kind === 'extra') {
        // A statement the sidecar never recorded. Its position is settled below, against
        // the item of the matched block it follows.
        extras.push(items.length);
        items.push({ kind: 'extra', si: decision.si, file: relativePath, text: blocks[decision.si].text });
        continue;
      }
      const line = ranges[decision.ri][0];
      if (decision.kind === 'drop') { pending.push({ line, decision }); continue; }
      let text = blocks[decision.si].text;
      let offset = 0;
      for (const { line: dropLine, decision: drop } of pending) {
        // Carve at most `surplus` lines, and only trivia: a recorded surplus (the positions sidecar replays
        // it) can outlive the blank/comment lines it described once a statement is added above the
        // follower, and carving on would move the follower's own code onto the declaration's line.
        let take = 0;
        while (take < drop.surplus && offset + take < text.length && isTriviaLine(text[offset + take])) take += 1;
        const trivia = text.slice(offset, offset + take);
        offset += take;
        // The last surplus line is what remains of the declaration's own line: empty, or the
        // trailing comment it carried (`const X = 1200; // settle first`), which goes back on it.
        const remainder = trivia.length > 0 ? trivia.pop() : '';
        const declaration = [...declarationText(drop.di)];
        if (remainder.trim() !== '') declaration[declaration.length - 1] += remainder;
        items.push({ kind: 'drop', line: dropLine, end: ranges[drop.ri][1], sequence: sequence += 1, file: relativePath, text: [...trivia, ...declaration] });
      }
      pending = [];
      items.push({ kind: 'pair', line, end: ranges[decision.ri][1], sequence: sequence += 1, file: relativePath, text: text.slice(offset), fragment: fragments.has(decision.si) ? fragments.get(decision.si) : null });
    }
    let tailOffset = 0;
    const editedTail = pending.length > 0 && tail.length !== pending.reduce((sum, item) => sum + item.decision.surplus, 0);
    for (const [index, { line: dropLine, decision: drop }] of pending.entries()) {
      // A sidecar can pair a subsequently expanded comment. Its old line boundaries cannot split
      // the new comment safely: keep the whole trivia block before the final removed declaration.
      const trivia = editedTail ? (index === pending.length - 1 ? [...tail] : [])
        : tail.slice(tailOffset, tailOffset + drop.surplus);
      tailOffset += drop.surplus;
      const remainder = !editedTail && trivia.length ? trivia.pop() : '';
      const declaration = [...declarationText(drop.di)];
      if (remainder.trim() !== '') declaration[declaration.length - 1] += remainder;
      items.push({ kind: 'drop', line: dropLine, end: ranges[drop.ri][1], sequence: sequence += 1,
        file: relativePath, text: [...trivia, ...declaration] });
    }
    if (extras.length > 0) positionExtras(items, fileStart, extras, ranges);
    if (collect) {
      // Step 4: exactly what pairContainer returned, plus the keys of the blocks it saw. An
      // `extra` is re-derivable (an unmatched current block), so it is not part of the record.
      collect.files[relativePath] = {
        blocks: blocks.map((block) => ({ key: block.key, lines: block.lines })),
        decisions: decisions.filter((decision) => decision.kind !== 'extra').map((decision) => ({ ...decision })),
      };
    }
    cursor += decisions.filter((d) => d.kind === 'drop').length;
  }
  if (cursor !== dropped.length) return fail(`${dropped.length - cursor} removed statement(s) (directives, pure consts) not placed`);
  // A range starts on the line the previous statement ended on, so two items share a start
  // exactly when one ends where the other begins: the shorter (earlier-ending) one came first.
  items.sort((a, b) => a.line - b.line || a.end - b.end || a.sequence - b.sequence);
  const out = [];
  let current = null;
  for (const item of items) {
    if (item.fragment !== null && item.fragment !== undefined) {
      let at = out.length - 1;
      while (at >= 0 && out[at].startsWith(PART_MARKER)) at -= 1;
      if (at >= 0) out[at] += item.fragment; else out.push(item.fragment);
    }
    if (item.text.length === 0) continue; // the second statement of a shared line: its text is in the first block
    if (item.file !== current) { out.push(`${PART_MARKER} ${item.file}`); current = item.file; }
    out.push(...item.text);
  }
  return `${out.join('\n')}\n`;
} // `${root}\0${entry}` -> { stamp, text }

// Proof consumers opt out of stat-only memoization: same-size edits may preserve mtime.
// The ordinary reader keeps its existing cache behavior. Invalidate the full entry chain,
// including the root manifest index whose directory stamp does not see in-place edits.
function invalidateLogicalSourceInputs(root, entryRelPath) {
  const key = `${root}\0${entryRelPath}`;
  S.manifestIndexCache.delete(root);
  S.planCache.delete(key);
  S.positionsCache.delete(key);
  S.planDigestCache.delete(key);
  S.viewCache.delete(key);
  S.entryDigestCache.get(root)?.delete(entryRelPath);
}

function readLogicalSource(entryRelPath, { root = collectHeader.repoRoot(), normalized = true, fresh = false } = {}) {
  if (fresh) invalidateLogicalSourceInputs(root, entryRelPath);
  let manifest = collectHeader.manifestFor(entryRelPath, { root });
  if (!manifest) throw new Error(`no split manifest for ${entryRelPath}`);
  if (manifest.version === 3 || manifest.kind === 'browser-classic') {
    const read = file => require('../../split-file/classic-operations').sourceAt(root, file);
    const file = `lint/split-manifests/${require('../../split-file/emit-cjs').slugFor(entryRelPath)}.json`;
    manifest = JSON.parse(read(file));
    if (manifest.version !== 3 || manifest.kind !== 'browser-classic') throw new Error(`BC-LOGICAL: changed classic manifest ${file}`);
    const plan = JSON.parse(read(collectHeader.planPathFor(entryRelPath)));
    return require('../../logical-classic-source').readClassicLogicalSource(entryRelPath, { plan, manifest, read });
  }
  if (manifest.version === 2 && manifest.kind === 'browser-iife') {
    const file = path.resolve(root, ...S.MANIFEST_DIR_SEGMENTS, collectHeader.manifestNameFor(entryRelPath, { root }));
    try { manifest = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) { throw require('../../split-file/rewrite-ops').splitRefusal('BR-LOGICAL', `stale manifest ${file}`); }
    if (manifest.version !== 2 || manifest.kind !== 'browser-iife') {
      throw require('../../split-file/rewrite-ops').splitRefusal('BR-LOGICAL', `changed browser manifest ${file}`);
    }
  }
  if (manifest.version === 2 && manifest.kind === 'browser-iife') {
    return require('../../logical-browser-source').readBrowserLogicalSource(entryRelPath, { root, manifest, normalized });
  }
  // The reassembly below is specified for the CommonJS emitter (its loader, `const S = require
  // headers). A browser-iife layout emits self-contained IIFEs over the core object, and their
  // load-order concatenation is already the runnable program, so it keeps the raw view.
  let loadOrderOnly = false;
  if (normalized) {
    let kind = null;
    try { kind = (collectHeader.planFor(entryRelPath, { root }) || {}).kind || null; } catch { /* expected: no plan yet -- the CJS path below reports it */ }
    // The node-test emitters (node-test, node-test-shared) write `S.<name>` like cjs, so their view is normalized --
    // in load order (the origin reader's view, which tests-integration/platform-skips.test.js reads), not reassembled.
    if (kind === 'node-test' || kind === 'node-test-shared') loadOrderOnly = true;
    else if (kind && kind !== 'cjs') normalized = false;
  }
  if (!normalized) {
    return manifest.files.map((relativePath) => {
      const text = fs.readFileSync(path.resolve(root, relativePath), 'utf8');
      return `${PART_MARKER} ${relativePath}\n${text.endsWith('\n') ? text : `${text}\n`}`;
    }).join('');
  }
  const cacheKey = `${root}\0${entryRelPath}`;
  const stamp = manifest.files.map((relativePath) => {
    const stat = fs.statSync(path.resolve(root, relativePath));
    return `${relativePath}:${stat.mtimeMs}:${stat.size}`;
  }).join('|');
  const cached = S.viewCache.get(cacheKey);
  if (cached && cached.stamp === stamp) return cached.text;
  const context = collectHeader.normalizationContext(entryRelPath, { root });
  const files = [];
  for (const relativePath of manifest.files) {
    if (context.generated.has(relativePath)) continue;
    const text = fs.readFileSync(path.resolve(root, relativePath), 'utf8');
    files.push({ relativePath, body: collectHeader.normalizeEmittedFile(text, relativePath, context) });
  }
  const text = (loadOrderOnly ? null : reassembleSourceOrder(files, context, entryRelPath))
    || files.map(({ relativePath, body }) => `${PART_MARKER} ${relativePath}\n${body.endsWith('\n') ? body : `${body}\n`}`).join('');
  S.viewCache.set(cacheKey, { stamp, text });
  return text;
}

// The same text with strings/comments/regex literals masked (tools/lib/lint-mask.js), i.e. exactly
// what tools/source-slice.js's extractFunctionSource does internally -- for pins and lints that
// must not be satisfied by a mention inside a comment. `opts` is readLogicalSource's: `normalized`
// defaults to true here too (and so does its plan check), and `{ normalized: false }` masks
// the raw view.
function readLogicalSourceMasked(entryRelPath, opts = {}) {
  return S.maskNonCode(readLogicalSource(entryRelPath, opts));
} // root -> Map<entryRelPath, { stamp, digest }>

function entryDigests({ root = collectHeader.repoRoot() } = {}) {
  const index = collectHeader.loadManifestIndex(root);
  let cache = S.entryDigestCache.get(root);
  if (!cache) {
    cache = new Map();
    S.entryDigestCache.set(root, cache);
  }
  const digests = new Map();
  for (const entryRelPath of index.keys()) {
    const absolute = path.resolve(root, entryRelPath);
    let stat = null;
    try {
      stat = fs.statSync(absolute);
    } catch {
      /* expected: a manifest can name an entry that is not on this tree (partial apply) */
    }
    if (!stat) continue;
    const stamp = `${stat.mtimeMs}:${stat.size}`;
    let record = cache.get(entryRelPath);
    if (!record || record.stamp !== stamp) {
      record = { stamp, digest: crypto.createHash(ENTRY_DIGEST_ALGORITHM).update(fs.readFileSync(absolute)).digest('hex') };
      cache.set(entryRelPath, record);
    }
    digests.set(record.digest, entryRelPath);
  }
  return digests;
}

// Step 4: record the pairing of every emitted file of an entry on the CURRENT tree. Span
// pairing is tried first for each file; a file it cannot pair is re-paired from an existing sidecar
// (so a hand-edited tree can be re-recorded without first restoring the spans). Writes
// `lint/split-positions/<manifest file name>` as stable JSON and returns
// `{ path, data }`. Throws (the CLI reports it as `logical-source: <reason>`) when a file cannot be
// paired or the entry has no manifest/plan of record -- never writes a partial sidecar.
function writePositions(entryRelPath, { root = process.cwd() } = {}) {
  const manifest = collectHeader.manifestFor(entryRelPath, { root });
  if (!manifest) throw new Error(`no split manifest for ${entryRelPath}`);
  if (manifest.version === 3 || manifest.kind === 'browser-classic') {
    throw new Error('BC-POSITIONS: classic v3 uses immutable contiguous origins; mutable statement sidecars are unsupported');
  }
  const planRelPath = collectHeader.planPathFor(entryRelPath);
  let planBytes = null;
  try {
    planBytes = fs.readFileSync(path.resolve(root, planRelPath));
  } catch (error) {
    throw new Error(`cannot read ${planRelPath}: ${error.message}`);
  }
  const planSha256 = crypto.createHash(ENTRY_DIGEST_ALGORITHM).update(planBytes).digest('hex');
  if (manifest.version === 2 && manifest.kind === 'browser-iife') {
    const data = require('../../logical-browser-source').browserPositions(entryRelPath,
      { root, manifest, plan: JSON.parse(planBytes.toString('utf8')) });
    const relPath = collectHeader.positionsPathFor(entryRelPath, { root });
    fs.mkdirSync(path.dirname(path.resolve(root, relPath)), { recursive: true });
    fs.writeFileSync(path.resolve(root, relPath), `${JSON.stringify(data, null, 2)}\n`);
    return { path: relPath, data };
  }
  const context = collectHeader.normalizationContext(entryRelPath, { root });
  const files = [];
  for (const relativePath of manifest.files) {
    if (context.generated.has(relativePath)) continue;
    files.push({ relativePath, body: collectHeader.normalizeEmittedFile(fs.readFileSync(path.resolve(root, relativePath), 'utf8'), relativePath, context) });
  }
  const collect = { files: {}, failure: null };
  const text = reassembleSourceOrder(files, context, entryRelPath, collect);
  if (text === null) throw new Error(collect.failure || `${entryRelPath}: source order unavailable`);

  const data = { version: 1, entry: entryRelPath, planSha256, files: {} };
  for (const relativePath of Object.keys(collect.files).sort()) data.files[relativePath] = collect.files[relativePath];
  const relPath = collectHeader.positionsPathFor(entryRelPath, { root });
  const absolute = path.resolve(root, relPath);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, `${JSON.stringify(data, null, 2)}\n`);
  return { path: relPath, data };
}
exports.flattenBindingNames = flattenBindingNames;
exports.blockKey = blockKey;
exports.statementBlocks = statementBlocks;
exports.lcsMatches = lcsMatches;
exports.alignFromSidecar = alignFromSidecar;
exports.pairContainer = pairContainer;
exports.noteFallback = noteFallback;
exports.positionExtras = positionExtras;
exports.directiveSlots = directiveSlots;
exports.provedDirectiveFragment = provedDirectiveFragment;
exports.reassembleSourceOrder = reassembleSourceOrder;
exports.invalidateLogicalSourceInputs = invalidateLogicalSourceInputs;
exports.readLogicalSource = readLogicalSource;
exports.readLogicalSourceMasked = readLogicalSourceMasked;
exports.entryDigests = entryDigests;
exports.writePositions = writePositions;
