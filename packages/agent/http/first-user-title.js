'use strict';

// (Memda chat logs): title recovery for a conversation whose session row was never registered reads the log's first
// user line through CTM's transcript resolver, so a chat log the archiver moved aside (`<id>.jsonl.zst`) still yields its title.

const transcriptSource = require('@memda/ctm/lib/transcript-source');

function titleOf(line) {
  if (!line.trim()) return '';
  let event;
  try { event = JSON.parse(line); } catch { return ''; /* expected: a torn or corrupt line is skipped */ }
  if (event?.type === 'user' && event.message?.role === 'user' && event.message?.content) {
    return String(event.message.content).trim().slice(0, 120);
  }
  return '';
}

async function firstUserLineTitle(filePath) {
  try {
    let pending = '';
    for await (const chunk of transcriptSource.createTranscriptReadStream(filePath).setEncoding('utf8')) {
      const lines = (pending + chunk).split('\n');
      pending = lines.pop();
      for (const line of lines) {
        const title = titleOf(line);
        if (title) return title;
      }
    }
    return titleOf(pending) || 'Recovered session';
  } catch { /* expected: best-effort title recovery — fall through to the default title */ }
  return 'Recovered session';
}

module.exports = { firstUserLineTitle };
