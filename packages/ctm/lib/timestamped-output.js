'use strict';

function linePrefix() {
  return `[${new Date().toISOString()}] `;
}

function installTimestampedOutput(opts = {}) {
  if (process.env.CTM_LOG_TIMESTAMPS === '0') return false;
  const streams = opts.streams || [process.stdout, process.stderr];
  for (const stream of streams) {
    if (!stream || stream.__ctmTimestampedOutput) continue;
    const originalWrite = stream.write.bind(stream);
    let atLineStart = true;
    stream.write = function timestampedWrite(chunk, encoding, cb) {
      let callback = cb;
      let enc = encoding;
      if (typeof enc === 'function') {
        callback = enc;
        enc = undefined;
      }
      if (Buffer.isBuffer(chunk)) chunk = chunk.toString(enc || 'utf8');
      else chunk = String(chunk);
      let out = '';
      for (let i = 0; i < chunk.length; i++) {
        if (atLineStart && chunk[i] !== '\n') {
          out += linePrefix();
          atLineStart = false;
        }
        out += chunk[i];
        if (chunk[i] === '\n') atLineStart = true;
      }
      return originalWrite(out, enc, callback);
    };
    stream.__ctmTimestampedOutput = true;
  }
  return true;
}

module.exports = { installTimestampedOutput };
