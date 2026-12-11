'use strict';

// Reserve 10 low bits for connections opened during one server boot. Seeding the
// high bits from wall-clock milliseconds makes a replacement process start beyond
// the prior process's ordinary connection range, while staying far below MAX_SAFE_INTEGER.
const CONNECTIONS_PER_BOOT_MILLISECOND = 1024;

function socketGenerationSeed(nowMs = Date.now()) {
  const milliseconds = Math.floor(Number(nowMs));
  const seed = milliseconds * CONNECTIONS_PER_BOOT_MILLISECOND;
  if (!Number.isSafeInteger(seed) || seed <= 0) {
    throw new RangeError('socket generation clock is outside the safe integer range');
  }
  return seed;
}

module.exports = {
  CONNECTIONS_PER_BOOT_MILLISECOND,
  socketGenerationSeed,
};
