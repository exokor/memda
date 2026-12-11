'use strict';

function parseUnifiedDiff(text) {
  const files = [];
  let file = null;
  let hunk = null;
  for (const line of String(text || '').split('\n')) {
    const header = line.match(/^diff --git a\/(.+) b\/(.+)$/);
    if (header) {
      file = { path: header[2], op: 'update', movedTo: '', hunks: [] };
      files.push(file);
      hunk = null;
      continue;
    }
    if (!file) continue;
    if (/^new file mode /.test(line)) file.op = 'add';
    else if (/^deleted file mode /.test(line)) file.op = 'delete';
    else if (/^rename to /.test(line)) file.movedTo = line.slice('rename to '.length);
    const hunkHeader = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@\s?(.*)$/);
    if (hunkHeader) {
      hunk = {
        header: hunkHeader[5] || '',
        oldStart: Number(hunkHeader[1]) || 0,
        newStart: Number(hunkHeader[3]) || 0,
        lines: [],
      };
      file.hunks.push(hunk);
      continue;
    }
    if (!hunk || /^(---|\+\+\+) /.test(line) || line === '\\ No newline at end of file') continue;
    const prefix = line[0];
    if (prefix === '+' || prefix === '-' || prefix === ' ') {
      hunk.lines.push({
        type: prefix === '+' ? 'add' : (prefix === '-' ? 'del' : 'ctx'),
        text: line.slice(1),
      });
    }
  }
  return files;
}

function summarizeUnifiedDiff(text) {
  const files = parseUnifiedDiff(text);
  let totalAdditions = 0;
  let totalDeletions = 0;
  for (const file of files) {
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.type === 'add') totalAdditions += 1;
        if (line.type === 'del') totalDeletions += 1;
      }
    }
  }
  return {
    files,
    filePaths: files.map((file) => file.path),
    totalAdditions,
    totalDeletions,
  };
}

module.exports = { parseUnifiedDiff, summarizeUnifiedDiff };
