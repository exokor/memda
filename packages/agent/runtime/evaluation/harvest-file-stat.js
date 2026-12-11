'use strict';

// The stat step of the eval and training harvesters. A vendor transcript can vanish between the directory
// listing and its stat (rotated, trashed by the archiver), or be archived (`.jsonl.zst` beside it, original gone): either one
// skips THAT file; it must never abort the whole source. Returns an fs.Stats-shaped object for a plain file, null otherwise.

const transcriptSource = require('@memda/ctm/lib/transcript-source');

function statPlainHarvestFile(file) {
  try {
    const stat = transcriptSource.statTranscriptOrThrowSync(file);
    return stat.state === 'plain' ? stat : null;
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return null; // expected: the file vanished after the listing; the rest of the source still harvests
    throw error;
  }
}

// The whole file as UTF-8 text, through the resolver (a plain file reads exactly as before).
function readHarvestFileText(file) {
  return transcriptSource.readTranscriptBufferSync(file).toString('utf8');
}

module.exports = { statPlainHarvestFile, readHarvestFileText };
