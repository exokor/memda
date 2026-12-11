'use strict';

// Off-main-thread corpus scan: the
// large streaming read must never run on the server's event loop. The main thread
// (lib/source-corpus/client.js) resolves the family and sends only
// { files, draft, budgetChars, ownerTurns, rootCtmSessionId, ownerVerifyText }.
//
// Every file is opened through lib/transcript-source.js's createTranscriptReadStream (the transcript-open
// ratchet), so an archived or `.zst` member reads exactly like a live one.

const { parentPort } = require('node:worker_threads');
const { StringDecoder } = require('node:string_decoder');

const { createTranscriptReadStream } = require('../lib/transcript-source');
const { scanCorpus, SCAN_DEADLINE_MS } = require('../lib/source-corpus/scan');

// A file -> its lines. Reassembles multibyte characters split across chunk boundaries with a streaming
// decoder; yields no trailing empty line for a final newline.
function openFile(file) {
  const stream = createTranscriptReadStream(file.path, { highWaterMark: 1 << 20 });
  const decoder = new StringDecoder('utf8');
  return (async function* lines() {
    let partial = '';
    for await (const chunk of stream) {
      const text = partial + decoder.write(chunk);
      let start = 0;
      let idx = text.indexOf('\n', start);
      while (idx !== -1) {
        yield text.slice(start, idx);
        start = idx + 1;
        idx = text.indexOf('\n', start);
      }
      partial = text.slice(start);
    }
    partial += decoder.end();
    if (partial) yield partial;
  })();
}

parentPort.on('message', async (message) => {
  const requestId = message && message.requestId;
  try {
    const result = await scanCorpus({
      files: Array.isArray(message && message.files) ? message.files : [],
      draft: String((message && message.draft) == null ? '' : message.draft),
      budgetChars: message && message.budgetChars,
      deadlineMs: Number.isFinite(message && message.deadlineMs) ? message.deadlineMs : SCAN_DEADLINE_MS,
      // The owner-turn pool is opt-in; a message that never sets it scans exactly as before.
      ownerTurns: message && message.ownerTurns === true,
      rootCtmSessionId: String((message && message.rootCtmSessionId) || ''),
      // The verbatim-proof string crosses as a string, or not at all.
      ownerVerifyText: message && typeof message.ownerVerifyText === 'string' ? message.ownerVerifyText : undefined,
      open: openFile,
    });
    parentPort.postMessage({ requestId, ok: true, result });
  } catch (error) {
    parentPort.postMessage({ requestId, ok: false, error: { message: String((error && error.message) || error), code: (error && error.code) || '' } });
  }
});
