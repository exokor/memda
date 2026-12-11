'use strict';

// Codex list markers, at parity with what the TUI paints, ported from
//   codex-rs/tui/src/markdown_render.rs             start_item (:1014-1090), prefix_spans (:2535-2565)
//   codex-rs/tui/src/markdown_render/task_lists.rs  task_list_marker
//   codex-rs/tui/src/markdown_render_tests.rs       list_unordered_single / list_nested / nested_five_levels_mixed_lists / ...
//
// Why this module exists: the reader joins CTM's rendered rows to the rows the live Codex screen
// actually shows, by identity of the row text. Codex draws unordered items as `• ` (PR #47322, on
// by default) and nests by a FIXED 4-column step, while the first CTM renderer drew `- ` indented by
// floor(spaces/2)*2 — so every list row missed the join and the reader drew it twice.
//
// The two facts that make the port non-obvious:
//   * depth is the list nesting level; `width = depth*4 - 3`. The marker of an item at depth d is
//     ONLY its own marker: prefix_spans skips every list context except the innermost, so an outer
//     level contributes nothing to a nested row (no cumulative indent).
//   * depth is NOT floor(spaces/2). It comes from a CommonMark container stack over the source
//     lines; each open level remembers its item's CONTENT column, and a list line either opens a
//     deeper level, lands as a sibling, or closes levels.
//
// Pure: no DOM, no clock, no I/O. Same input => same output. Tabs are already expanded to 4 spaces
// by the caller (renderMarkdownTextBlock does this before the line loop).

const BULLET = '•';
const UNCHECKED = '☐';
const CHECKED = '☑';

// Codex nests by a fixed 4-column step (markdown_render.rs:1042: `width = depth * 4 - 3`).
const HANG_STEP = 4;

// `- x` / `* x` / `+ x` and `1. x` / `1) x`. The content must be non-blank, so a bare rule or a
// lone marker keeps falling through to the renderer's paragraph path exactly as before.
const BULLET_LINE = /^( *)([-*+])( +)(\S.*)$/;
const ORDERED_LINE = /^( *)(\d{1,4})([.)])( +)(\S.*)$/;
// A GFM task checkbox, right after the marker (task_lists.rs:8-24). `[X]` counts as checked.
const TASK = /^\[([ xX])\](?: |$)/;

// `width` for a depth (markdown_render.rs:1042): depth 1 => 1, depth 2 => 5, depth 3 => 9 ...
function markerWidthFor(depth) {
  return depth * HANG_STEP - 3;
}

// The column a wrapped (continuation) row of this item hangs at (markdown_render.rs:1057-1061):
// unordered `width + 1`, ordered `width + 2` whatever the digit count. A task item hangs at its whole
// marker's display width instead (itemOf).
function hangFor(entry) {
  return entry.width + (entry.ordered ? 2 : 1);
}

// markdown_render.rs:1043-1056 + task_lists.rs:15-19: the task checkbox REPLACES a trailing `• `
// and keeps an ordered `N. ` prefix.
function markerFor(entry, index) {
  const glyph = entry.task ? (entry.checked ? CHECKED : UNCHECKED) : BULLET;
  if (!entry.ordered) return ' '.repeat(Math.max(0, entry.width - 1)) + glyph + ' ';
  return String(index).padStart(entry.width) + '. ' + (entry.task ? glyph + ' ' : '');
}

// Builds the row a list item paints: the marker (which already carries its own leading columns)
// plus the source text. `indent` is 0 for an item row because the marker string holds its column,
// and `hang` is the absolute continuation column. The caller adds the message prefix in front
// and strips inline markdown from `text` alone, so the marker never joins a match.
function itemOf(entry, index, text) {
  const marker = markerFor(entry, index);
  // A task item hangs at its WHOLE marker's display width (task_lists.rs:22), so `10. ☐ ` hangs 6;
  // every char of a marker is one column wide.
  return { marker, text, indent: 0, hang: entry.task ? marker.length : hangFor(entry) };
}

// A tracker owns the CommonMark container stack for one text block. `consume(line)` must be called
// with EVERY source line, in order, including blank ones: a blank line does not close the stack,
// and a non-list line may be a continuation paragraph of the innermost item.
function createListTracker() {
  const stack = []; // innermost last; each entry = { ordered, task, checked, width, contentCol, next }

  const push = (fields) => {
    const entry = {
      ordered: fields.ordered,
      task: fields.task,
      checked: fields.checked,
      width: markerWidthFor(stack.length + 1),
      contentCol: fields.contentCol,
      next: fields.next,
    };
    stack.push(entry);
    return entry;
  };

  return {
    // -> null when the line is not a list item (or a continuation of one); otherwise the row
    //    { marker, text, indent, hang } the renderer draws. `marker` is '' for a continuation row.
    consume(rawLine) {
      const line = String(rawLine == null ? '' : rawLine);
      if (!line.trim()) return null; // a blank line does not close

      const bullet = BULLET_LINE.exec(line);
      const ordered = bullet ? null : ORDERED_LINE.exec(line);

      if (!bullet && !ordered) {
        const top = stack[stack.length - 1];
        const indent = line.length - line.replace(/^ */, '').length;
        if (top && indent >= top.contentCol) {
          // A non-blank, non-list line indented to the item's content column continues that item,
          // rendered at the level's hang.
          const hang = hangFor(top);
          return { marker: '', text: line.trim(), indent: hang, hang };
        }
        stack.length = 0; // any other non-blank line closes every level
        return null;
      }

      const markerIndent = (bullet ? bullet[1] : ordered[1]).length;
      // The marker LENGTH is `-` (1) or `N.` (digits + the bracket) — the checkbox is not part of
      // it, so `- [ ] a` still has content column 2.
      const markerLen = bullet ? 1 : ordered[2].length + 1;
      const gap = (bullet ? bullet[3] : ordered[4]).length;
      const contentCol = markerIndent + markerLen + gap;
      const content = bullet ? bullet[4] : ordered[5];
      const task = TASK.exec(content);
      const isOrdered = !bullet;
      const text = task ? content.slice(task[0].length) : content;
      const fields = {
        ordered: isOrdered,
        task: !!task,
        checked: !!task && task[1] !== ' ',
        contentCol,
        next: isOrdered ? Number(ordered[2]) : 0,
      };

      const top = stack[stack.length - 1];
      let entry;
      if (top && markerIndent >= top.contentCol) {
        entry = push(fields); // deeper than the innermost item's content -> a nested level
      } else {
        // Pop while the marker column sits left of the content column of the level BELOW the top.
        while (stack.length >= 2 && markerIndent < stack[stack.length - 2].contentCol) stack.pop();
        const sibling = stack[stack.length - 1];
        if (!sibling || sibling.ordered !== isOrdered) {
          // A sibling of the other type starts a NEW list at this depth; its numbering restarts
          // from its own first source number.
          if (sibling) stack.pop();
          entry = push(fields);
        } else {
          entry = sibling; // same list: keep the level, refresh the per-item task state
          entry.task = fields.task;
          entry.checked = fields.checked;
        }
      }

      let index = 0;
      if (entry.ordered) {
        index = entry.next; // counts from the list's first source number, per sibling
        entry.next += 1;
      }

      return itemOf(entry, index, text);
    },
  };
}

module.exports = { createListTracker };
