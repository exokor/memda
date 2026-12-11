'use strict';

const REMOTE_COMMAND_RESULT_MAX_BYTES = 240 * 1024;
const REMOTE_COMMAND_METADATA_MAX_BYTES = 16 * 1024;

// The receipt JSON is bounded by result + metadata. Framing adds at most six
// format bytes plus one separator per nonempty JSON token; for token size L >=
// 1 that is <= 8L. Container counts/delimiters are covered by the same factor.
// UTF-16LE chunk bytes base64-expand by <= 8x the original JSON string/key
// bytes, including lone surrogates written as six-byte JSON escapes. The final
// 16 KiB covers receipt/header records, batch punctuation, and inter-frame LFs.
const REMOTE_COMMAND_RECEIPT_WIRE_MAX_BYTES = 8 * (
  REMOTE_COMMAND_RESULT_MAX_BYTES + REMOTE_COMMAND_METADATA_MAX_BYTES
) + (16 * 1024);

module.exports = {
  REMOTE_COMMAND_METADATA_MAX_BYTES,
  REMOTE_COMMAND_RECEIPT_WIRE_MAX_BYTES,
  REMOTE_COMMAND_RESULT_MAX_BYTES,
};
