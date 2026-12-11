'use strict';

const MAX_BYTES = 25 * 1024 * 1024;
const MAX_PIXELS = 40 * 1000 * 1000;

function invalid(message) {
  const error = new Error(message);
  error.code = 'CTM_DRAFT_IMAGE_INVALID';
  return error;
}

function jpegSize(buffer) {
  let offset = 2;
  while (offset + 9 < buffer.length) {
    if (buffer[offset] !== 0xff) { offset++; continue; }
    const marker = buffer[offset + 1];
    if (marker === 0xd8 || marker === 0xd9) { offset += 2; continue; }
    const length = buffer.readUInt16BE(offset + 2);
    if (length < 2 || offset + length + 2 > buffer.length) break;
    if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
      return { width: buffer.readUInt16BE(offset + 7), height: buffer.readUInt16BE(offset + 5) };
    }
    offset += length + 2;
  }
  return null;
}

function webpSize(buffer) {
  const kind = buffer.subarray(12, 16).toString('ascii');
  if (kind === 'VP8X' && buffer.length >= 30) {
    return { width: 1 + buffer.readUIntLE(24, 3), height: 1 + buffer.readUIntLE(27, 3) };
  }
  if (kind === 'VP8L' && buffer.length >= 25 && buffer[20] === 0x2f) {
    const bits = buffer.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (kind === 'VP8 ' && buffer.length >= 30 && buffer[23] === 0x9d && buffer[24] === 0x01 && buffer[25] === 0x2a) {
    return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff };
  }
  return null;
}

function validateImageFile(input, suppliedMime, options = {}) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input || []);
  const maxBytes = Number(options.maxBytes || MAX_BYTES);
  const maxPixels = Number(options.maxPixels || MAX_PIXELS);
  if (!buffer.length || buffer.length > maxBytes) throw invalid(`Image must be between 1 byte and ${maxBytes} bytes`);
  const mime = String(suppliedMime || '').split(';')[0].trim().toLowerCase();
  let dimensions = null;
  if (mime === 'image/png' && buffer.length >= 24 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    dimensions = { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  } else if (mime === 'image/jpeg' && buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    dimensions = jpegSize(buffer);
  } else if (mime === 'image/gif' && buffer.length >= 10 && /^GIF8[79]a$/.test(buffer.subarray(0, 6).toString('ascii'))) {
    dimensions = { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) };
  } else if (mime === 'image/webp' && buffer.length >= 20 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') {
    dimensions = webpSize(buffer);
  }
  if (!dimensions || !(dimensions.width > 0) || !(dimensions.height > 0)) {
    throw invalid('Image content does not match a supported PNG, JPEG, GIF, or WebP file');
  }
  if (dimensions.width * dimensions.height > maxPixels) throw invalid(`Image exceeds the ${maxPixels} pixel safety limit`);
  return { buffer, mime, width: dimensions.width, height: dimensions.height };
}

module.exports = { validateImageFile, MAX_BYTES, MAX_PIXELS };
