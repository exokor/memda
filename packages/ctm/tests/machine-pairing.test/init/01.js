'use strict';
const S = require('../state');
const createFake = require('../parts/01-create-fake');
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const T0 = 1_700_000_000_000;
const PIN_HEX = '0123456789abcdef';
const BASE_COMMIT_PAIRING_STRING = 'ctmpair1:eyJ2IjoxLCJpIjoiaW5zdC1hYmMiLCJuIjoiYm94LWEiLCJ1IjpbImh0dHA6Ly8xOTIuMC4yLjU6MzU1NiIsImh0dHA6Ly8xOTguNTEuMTAwLjk6MzU1NiJdLCJjIjoiV0RKQi1NSkhUIn0';



// @test-inputs: ../../../lib/machine-pairing.js ../../../lib/machine-pair-attempts.js ../../../lib/pool-discovery.js ../../../lib/api/machines.js ../../../lib/api/machine-pool.js ../../../lib/api/machine-pairing.js ../../../lib/api/machines/ ../../../lib/machine-pin-upgrade.js ../../../lib/peer-transport.js ../../../lib/lan-listener.js ../../../lib/api/machine-pool/ ../../../lib/peer-transport/

// the pairing code, unit tier.
//
// Pure by construction: lib/machine-pairing.js is a LEAF module (node built-ins only), and every
// case here injects `now` and `randomBytes`. The database is a FAKE that records exactly what it was
// handed — which is the point of the hash-at-rest assertion: if the plaintext code ever reached the
// DB layer, `db.calls` would show it.
//
// Clock-free: no sleeps, no wall-clock reads; TTL and burn behaviour are driven by moving the
// injected `now` forward.


{ const __split_t = require('node:test'); S.describe = __split_t.describe; S.before = __split_t.before; S.after = __split_t.after; }






S.pinUpgrade = require('../../../lib/machine-pin-upgrade');
S.hubJoinApi = require('../../../lib/api/machine-pairing');
S.peerTransport = require('../../../lib/peer-transport');
S.lanListener = require('../../../lib/lan-listener');

S.pairing = require('../../../lib/machine-pairing');
{ const __split_t = S.pairing; S.CODE_ALPHABET = __split_t.CODE_ALPHABET; S.CODE_LENGTH = __split_t.CODE_LENGTH; S.OFFER_TTL_MS = __split_t.OFFER_TTL_MS; S.MAX_LIVE_OFFERS = __split_t.MAX_LIVE_OFFERS; S.MAX_FAILED_REDEEMS = __split_t.MAX_FAILED_REDEEMS; S.PAIRING_STRING_PREFIX = __split_t.PAIRING_STRING_PREFIX; S.JOIN_TAG_LENGTH = __split_t.JOIN_TAG_LENGTH; S.JOIN_CODE_LENGTH = __split_t.JOIN_CODE_LENGTH; S.normalizeCode = __split_t.normalizeCode; S.formatCode = __split_t.formatCode; S.joinTag = __split_t.joinTag; S.splitJoinCode = __split_t.splitJoinCode; S.formatJoinCode = __split_t.formatJoinCode; S.hashCode = __split_t.hashCode; S.codeHashEquals = __split_t.codeHashEquals; S.mintCode = __split_t.mintCode; S.encodePairingString = __split_t.encodePairingString; S.decodePairingString = __split_t.decodePairingString; S.createMachinePairing = __split_t.createMachinePairing; }



test('constants are exactly the documented ones', () => {
  assert.equal(S.CODE_ALPHABET, 'BCDFGHJKLMNPQRSTVWXZ');
  assert.equal(S.CODE_ALPHABET.length, 20);
  assert.equal(S.CODE_LENGTH, 8);
  assert.equal(S.OFFER_TTL_MS, 600_000);
  assert.equal(S.MAX_LIVE_OFFERS, 3);
  assert.equal(S.MAX_FAILED_REDEEMS, 5);
  // The alphabet is deliberately unambiguous: no vowels (no accidental words) and no 0/1/I/O.
  for (const banned of ['A', 'E', 'I', 'O', 'U', '0', '1']) {
    assert.equal(S.CODE_ALPHABET.includes(banned), false, `${banned} must not be in the alphabet`);
  }
});

test('normalizeCode: uppercase, strip everything outside the alphabet (formatting is not content)', () => {
  assert.equal(S.normalizeCode('wdjb-mjht'), 'WDJBMJHT');
  assert.equal(S.normalizeCode(' wdjb mjht '), 'WDJBMJHT');
  assert.equal(S.normalizeCode('WDJB-MJHT'), 'WDJBMJHT');
  assert.equal(S.normalizeCode('aeiou01'), '', 'the excluded letters and digits are dropped, not mapped');
  assert.equal(S.normalizeCode(undefined), '');
  assert.equal(S.normalizeCode(null), '');
  assert.equal(S.normalizeCode(12345), '', 'a non-string normalizes to empty rather than throwing');
});

test('formatCode is the XXXX-XXXX display form and round-trips through normalizeCode', () => {
  assert.equal(S.formatCode('wdjbmjht'), 'WDJB-MJHT');
  assert.equal(S.formatCode('WDJB-MJHT'), 'WDJB-MJHT');
  // 'O' is not in the alphabet, so the off-length input normalizes down rather than being padded.
  assert.equal(S.formatCode('short'), 'SHRT', 'an off-length value is normalized, never padded');
  assert.equal(S.normalizeCode(S.formatCode('WDJBMJHT')), 'WDJBMJHT');
});

// The 12-symbol join code is
// `code8 + tag4`, where the tag is a code-keyed HMAC over the box's LAN leaf SPKI. These are the
// pure-math properties the hub's tag check rests on.

test('joinTag is deterministic, alphabet-only, length 4, and moves with BOTH code and spki', () => {
  const code = 'BCDFGHJK';
  const spki = 'a'.repeat(64); // 64 lowercase hex
  const tag = S.joinTag(code, spki);
  assert.equal(tag.length, S.JOIN_TAG_LENGTH, 'the tag is 4 symbols');
  assert.equal(tag, S.joinTag('bcdf-ghjk', spki), 'formatting is not content: the same code gives the same tag');
  assert.equal(tag, S.joinTag(code, spki), 'joinTag is deterministic');
  for (const ch of tag) assert.equal(S.CODE_ALPHABET.includes(ch), true, `${ch} is outside the alphabet`);

  // A different code is a different HMAC KEY ⇒ a different tag. Spot check across every first letter.
  let movedByCode = 0;
  for (const ch of S.CODE_ALPHABET) {
    if (S.joinTag(`${ch}${code.slice(1)}`, spki) !== tag) movedByCode += 1;
  }
  assert.ok(movedByCode >= 19, `the tag moves with the code (${movedByCode}/20)`);

  // A different SPKI is a different MESSAGE ⇒ a different tag. Spot check across every position.
  let movedBySpki = 0;
  for (let i = 0; i < 64; i += 1) {
    const alt = `${'a'.repeat(i)}b${'a'.repeat(63 - i)}`;
    if (S.joinTag(code, alt) !== tag) movedBySpki += 1;
  }
  assert.ok(movedBySpki >= 60, `the tag moves with the spki (${movedBySpki}/64)`);

  // A malformed code/spki is a TypeError, never a silently wrong tag.
  assert.throws(() => S.joinTag('BCDFGHJ', spki), TypeError, '7 symbols is not a code');
  assert.throws(() => S.joinTag(code, 'a'.repeat(63)), TypeError, '63 hex is not an spki');
  assert.throws(() => S.joinTag(code, ''), TypeError, 'an empty spki is not an spki');
  assert.throws(() => S.joinTag(code, spki.toUpperCase()), TypeError, 'the spki is 64 LOWERCASE hex — the one spelling the box serves');
});

test('joinTag symbol frequency is within ±10% of 5000 per position over 10^5 draws', () => {
  const N = 100_000;
  const counts = Array.from({ length: S.JOIN_TAG_LENGTH }, () => new Map([...S.CODE_ALPHABET].map((ch) => [ch, 0])));
  for (let i = 0; i < N; i += 1) {
    const code = Array.from(crypto.randomBytes(S.CODE_LENGTH), (b) => S.CODE_ALPHABET[b % S.CODE_ALPHABET.length]).join('');
    const spki = crypto.randomBytes(32).toString('hex');
    const tag = S.joinTag(code, spki);
    for (let pos = 0; pos < S.JOIN_TAG_LENGTH; pos += 1) counts[pos].set(tag[pos], counts[pos].get(tag[pos]) + 1);
  }
  const expected = N / S.CODE_ALPHABET.length; // 5000
  const band = expected * 0.1;                // ±500 ≈ 7 sigma — cannot flake, cannot miss modulo bias
  for (let pos = 0; pos < S.JOIN_TAG_LENGTH; pos += 1) {
    for (const [ch, count] of counts[pos]) {
      assert.ok(count > expected - band && count < expected + band,
        `position ${pos} symbol ${ch} drawn ${count} times — outside ${expected} ± ${band}`);
    }
  }
});

test('splitJoinCode accepts formatted input and rejects anything that is not 12 alphabet symbols', () => {
  assert.deepEqual(S.splitJoinCode('bcdf-ghjk lmnp'), { code: 'BCDFGHJK', tag: 'LMNP' });
  assert.deepEqual(S.splitJoinCode('BCDF-GHJK-LMNP'), { code: 'BCDFGHJK', tag: 'LMNP' });
  assert.deepEqual(S.splitJoinCode('bcdfghjklmnp'), { code: 'BCDFGHJK', tag: 'LMNP' });
  assert.deepEqual(S.splitJoinCode('  BCDF GHJK LMNP  '), { code: 'BCDFGHJK', tag: 'LMNP' });
  assert.equal(S.splitJoinCode('BCDFGHJKLMN'), null, '11 symbols');
  assert.equal(S.splitJoinCode('BCDFGHJKLMNPQ'), null, '13 symbols');
  assert.equal(S.splitJoinCode('BCDFGHJKLMNA'), null, 'a vowel is not an alphabet symbol');
  assert.equal(S.splitJoinCode('BCDFGHJKLMN0'), null, 'a look-alike digit is not an alphabet symbol');
  assert.equal(S.splitJoinCode(''), null);
  assert.equal(S.splitJoinCode(undefined), null);
  assert.equal(S.splitJoinCode(null), null);
});

test('formatJoinCode is XXXX-XXXX-XXXX and round-trips through splitJoinCode', () => {
  assert.equal(S.JOIN_CODE_LENGTH, 12);
  assert.equal(S.formatJoinCode('bcdfghjk', 'lmnp'), 'BCDF-GHJK-LMNP');
  assert.equal(S.formatJoinCode('BCDF-GHJK', 'LMNP'), 'BCDF-GHJK-LMNP');
  const code = 'WDJBMJHT';
  const tag = S.joinTag(code, 'a'.repeat(64));
  const formatted = S.formatJoinCode(code, tag);
  assert.match(formatted, /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/);
  assert.deepEqual(S.splitJoinCode(formatted), { code, tag }, 'the display form round-trips to {code, tag}');
  assert.equal(S.formatJoinCode('short', 'lmnp'), '', 'an off-length code renders as "", never a half code');
  assert.equal(S.formatJoinCode(code, 'lm'), '', 'an off-length tag renders as ""');
});

test('code minting is unbiased: every alphabet letter is reachable and the rejection path is exact', () => {
  // 240 = floor(256/20)*20: bytes 0..239 map one-to-one onto the 20 letters (12 apiece), and every
  // byte >= 240 is REJECTED rather than folded. A `% 20` implementation would push 240..255 onto
  // A-D and show up as a distribution skew; here it must show up as extra draws only.
  // Batch 1 is [240, 241, 255, 0, 1, 19, 20, 239, 42, 43, 44, 45, 46, 47, 48, 49]: the three bytes
  // >= 240 are DISCARDED, and the remaining 13 map through `% 20` — so the code is built from
  // positions 3..10 of the batch and never from a folded high byte.
  const scripted = createFake.byteScript([240, 241, 255, 0, 1, 19, 20, 239, 42, 43, 44, 45, 46, 47, 48, 49]);
  const code = S.mintCode(scripted);
  assert.equal(code.length, S.CODE_LENGTH, 'the rejected bytes are redrawn, not consumed as letters');
  assert.equal(code, [
    S.CODE_ALPHABET[0],   // 0
    S.CODE_ALPHABET[1],   // 1
    S.CODE_ALPHABET[19],  // 19 -> Z, the last letter
    S.CODE_ALPHABET[0],   // 20 wraps to the first letter
    S.CODE_ALPHABET[19],  // 239 is still accepted -> Z (only 240..255 are rejected)
    S.CODE_ALPHABET[2],   // 42
    S.CODE_ALPHABET[3],   // 43
    S.CODE_ALPHABET[4],   // 44
  ].join(''), 'rejection sampling must not fold bytes 240..255 into the first four letters');
  for (const ch of code) assert.equal(S.CODE_ALPHABET.includes(ch), true, `${ch} is outside the alphabet`);

  // Distribution: 20 000 codes over a real CSPRNG = 160 000 draws, i.e. 8 000 expected per letter
  // (sigma ~ 19.5). A `byte % 20` implementation pushes the first four letters up by ~13% (~9 040)
  // and the rest down by the same, so the band below is 25 sigma wide — it cannot flake, and it
  // cannot miss the skew it exists to catch.
  const counts = new Map([...S.CODE_ALPHABET].map((ch) => [ch, 0]));
  for (let i = 0; i < 20_000; i += 1) {
    for (const ch of S.mintCode((n) => crypto.randomBytes(n))) counts.set(ch, counts.get(ch) + 1);
  }
  for (const [ch, count] of counts) {
    assert.ok(count > 7_500 && count < 8_500, `letter ${ch} drawn ${count} times — outside the 8000 +/- 500 uniform band`);
  }
});

test('mintCode refuses to spin forever on a randomBytes that never yields an accepted byte', () => {
  assert.throws(() => S.mintCode(() => Buffer.alloc(16, 255)), /unbiased code/);
});

test('hashCode is sha256 hex of the NORMALIZED code, and codeHashEquals is false on a length mismatch', () => {
  const expected = crypto.createHash('sha256').update('WDJBMJHT', 'utf8').digest('hex');
  assert.equal(S.hashCode('wdjb-mjht'), expected, 'the display form hashes to the normalized digest');
  assert.match(S.hashCode('WDJBMJHT'), /^[0-9a-f]{64}$/);
  assert.equal(S.codeHashEquals(expected, expected), true);
  assert.equal(S.codeHashEquals(expected, expected.toUpperCase()), false, 'case matters inside a digest');
  assert.equal(S.codeHashEquals(expected, `${expected}00`), false, 'unequal lengths never reach timingSafeEqual');
  assert.equal(S.codeHashEquals('', ''), false);
  assert.equal(S.codeHashEquals(null, undefined), false);
});

test('the pairing string round-trips {v,i,n,u,c} and rejects anything else', () => {
  const value = S.encodePairingString({
    instanceId: 'inst-abc',
    displayName: 'box-a',
    urls: ['http://192.0.2.5:3556', 'http://198.51.100.9:3556'],
    code: 'WDJB-MJHT',
  });
  assert.equal(value.startsWith('ctmpair1:'), true);
  const decoded = S.decodePairingString(value);
  assert.deepEqual(decoded, {
    version: 1,
    instanceId: 'inst-abc',
    displayName: 'box-a',
    urls: ['http://192.0.2.5:3556', 'http://198.51.100.9:3556'],
    code: 'WDJBMJHT',
    fingerprint: '', // No `f` in, no pin out — and still a non-null decode
  });
  assert.equal(S.decodePairingString(''), null);
  assert.equal(S.decodePairingString('not-a-pairing-string'), null);
  assert.equal(S.decodePairingString('ctmpair1:!!!!'), null, 'unparseable payloads are null, never a throw');
  assert.equal(S.decodePairingString(`ctmpair1:${Buffer.from('{"v":2,"c":"WDJBMJHT"}').toString('base64url')}`), null, 'only v1 is understood');
  assert.equal(S.decodePairingString(`ctmpair1:${Buffer.from('{"v":1,"c":"SHORT"}').toString('base64url')}`), null, 'an off-length code is not a pairing string');
  assert.equal(S.decodePairingString(`ctmpair1:${Buffer.from('{"v":1,"c":"WDJBMJHT"}').toString('base64url')}`), null, 'a string with neither id nor url is unusable');
});


S.PIN64 = 'a4c1'.repeat(16); // 64 lowercase hex chars

test('`f` is written ONLY as 64 lowercase hex — every other value leaves the key absent', () => {
  const base = { instanceId: 'inst-abc', displayName: 'box-a', urls: ['http://192.0.2.5:3556'], code: 'WDJB-MJHT' };

  const good = createFake.pairingPayload(S.encodePairingString({ ...base, fingerprint: S.PIN64.toUpperCase() }));
  assert.equal(good.f, S.PIN64, 'an uppercase fingerprint is canonicalised, not dropped');
  assert.deepEqual(Object.keys(good), ['v', 'i', 'n', 'u', 'c', 'f'], '`f` rides after `c`');

  const rejected = {
    undefined: undefined,
    null: null,
    emptyString: '',
    sixtyThree: 'a'.repeat(63),
    sixtyFive: 'a'.repeat(65),
    nonHexChar: `${'a'.repeat(63)}z`,
    allNonHex: 'z'.repeat(64),
    innerSpace: `${'a'.repeat(32)} ${'a'.repeat(31)}`,
    number: 12345,
    object: { f: S.PIN64 },
    manyElementArray: [S.PIN64, S.PIN64],
    boolean: true,
  };
  for (const [label, fingerprint] of Object.entries(rejected)) {
    const payload = createFake.pairingPayload(S.encodePairingString({ ...base, fingerprint }));
    assert.equal('f' in payload, false, `${label} must not put an \`f\` key in the payload`);
    assert.deepEqual(Object.keys(payload), ['v', 'i', 'n', 'u', 'c'], `${label} leaves the v1 keys alone`);
  }

  // The value the encoder writes is exactly the normalised one — no partial write, no re-quoting.
  const trimmed = createFake.pairingPayload(S.encodePairingString({ ...base, fingerprint: `  ${S.PIN64.toUpperCase()}\n ` }));
  assert.equal(trimmed.f, S.PIN64, 'surrounding whitespace is normalisation, not invalidity');

  // The specified normalisation is `String(value)`, so a value that STRINGIFIES to a canonical pin
  // is written. A one-element array is the only realistic accident and it carries no value the
  // caller did not already hold — pinned here so the coercion is deliberate, not a surprise.
  assert.equal(createFake.pairingPayload(S.encodePairingString({ ...base, fingerprint: [S.PIN64] })).f, S.PIN64);
});

test('decodePairingString pins what it can and never rejects over `f`', () => {
  const accepted = [
    [S.PIN64, S.PIN64, 'lowercase hex passes through'],
    [S.PIN64.toUpperCase(), S.PIN64, 'uppercase normalises to lowercase'],
    [`${S.PIN64.slice(0, 32).toUpperCase()}${S.PIN64.slice(32)}`, S.PIN64, 'mixed case normalises'],
    [` ${S.PIN64.toUpperCase()} `, S.PIN64, 'whitespace normalises'],
  ];
  for (const [wire, expected, why] of accepted) {
    const decoded = S.decodePairingString(createFake.container(createFake.minimalPayload({ f: wire })));
    assert.notEqual(decoded, null, `${why} — still a usable pairing string`);
    assert.equal(decoded.fingerprint, expected, why);
  }

  const degraded = [
    [undefined, 'absent'],
    ['', 'empty string'],
    [null, 'null'],
    [42, 'a number'],
    [{ hex: S.PIN64 }, 'an object'],
    [[S.PIN64, S.PIN64], 'a multi-element array'],
    ['a'.repeat(63), 'one hex char short'],
    ['a'.repeat(65), 'one hex char long'],
    ['z'.repeat(64), 'a non-hex character'],
  ];
  for (const [wire, why] of degraded) {
    const decoded = S.decodePairingString(createFake.container(createFake.minimalPayload({ f: wire })));
    assert.notEqual(decoded, null, `${why} is not a new rejection branch`);
    assert.equal(decoded.fingerprint, '', `${why} degrades to the empty pin`);
  }

  // Decode normalises with the SAME `String(value)` recipe as the encoder, so the two agree on
  // every input — including the one-element array, which is the only non-string that can stringify
  // to a canonical pin. Recorded so the symmetry is asserted rather than assumed.
  const coerced = S.decodePairingString(createFake.container(createFake.minimalPayload({ f: [S.PIN64] })));
  assert.notEqual(coerced, null);
  assert.equal(coerced.fingerprint, S.PIN64);

  // An `f`-less payload is the pre-change wire format, and it must be exactly as usable as before.
  const legacy = S.decodePairingString(createFake.container(createFake.minimalPayload()));
  assert.notEqual(legacy, null);
  assert.equal(legacy.fingerprint, '');
  assert.equal(legacy.version, 1, 'the version stays the literal 1');
});

test('200 seeded values round-trip to the normalised pin, or to an empty one', () => {
  const rand = createFake.seededBytes(0x5a1d0c3f);
  const pick = (n) => Math.floor(rand() * n);
  const hex = (n) => Array.from({ length: n }, () => PIN_HEX[pick(16)]).join('');
  let pinned = 0;
  let unpinned = 0;

  for (let i = 0; i < 200; i += 1) {
    const kind = i % 8;
    let fingerprint;
    let expected;
    if (kind === 0) { fingerprint = hex(64); expected = fingerprint; pinned += 1; }
    else if (kind === 1) { fingerprint = hex(64).toUpperCase(); expected = fingerprint.toLowerCase(); pinned += 1; }
    else if (kind === 2) { fingerprint = `  ${hex(64).toUpperCase()}\t`; expected = fingerprint.trim().toLowerCase(); pinned += 1; }
    else if (kind === 3) { fingerprint = hex(1 + pick(63)); expected = ''; unpinned += 1; }
    else if (kind === 4) { fingerprint = hex(65 + pick(16)); expected = ''; unpinned += 1; }
    else if (kind === 5) { fingerprint = `${hex(63)}${'ghijklmnopqrstuvwxyz'[pick(16)]}`; expected = ''; unpinned += 1; }
    else if (kind === 6) { fingerprint = pick(2) ? null : undefined; expected = ''; unpinned += 1; }
    else { fingerprint = pick(2) ? 42 : { pin: hex(64) }; expected = ''; unpinned += 1; }

    const base = { instanceId: `inst-${i}`, displayName: 'box-a', urls: ['http://192.0.2.5:3556'], code: 'WDJB-MJHT' };
    const payload = createFake.pairingPayload(S.encodePairingString({ ...base, fingerprint }));
    assert.equal('f' in payload, expected !== '', `#${i}: key presence matches validity`);

    const decoded = S.decodePairingString(S.encodePairingString({ ...base, fingerprint }));
    assert.notEqual(decoded, null, `#${i}: an invalid pin never makes the string unusable`);
    assert.equal(decoded.fingerprint, expected, `#${i}: round-trip equals the normalised input`);
    assert.equal(decoded.instanceId, base.instanceId);
    assert.equal(decoded.code, 'WDJBMJHT');
  }

  // Not a vacuous property test: both branches were actually exercised.
  assert.equal(pinned + unpinned, 200);
  assert.equal(pinned > 0 && unpinned > 0, true, 'the loop covered both a valid and an invalid pin');
});

// A pre-change wire-format string: the base encoder's output over the same
// `{instanceId, displayName, urls, code}` shape used above (the `f` key is genuinely absent).


test('a pairing string minted before still decodes, fingerprint ""', () => {
  // The key is genuinely absent on the wire, so this is not the "f: ''" path being re-tested.
  assert.equal('f' in createFake.pairingPayload(BASE_COMMIT_PAIRING_STRING), false);
  // ...and the decode is byte-for-byte the base commit's result plus the new `fingerprint: ''`.
  assert.deepEqual(S.decodePairingString(BASE_COMMIT_PAIRING_STRING), {
    version: 1,
    instanceId: 'inst-abc',
    displayName: 'box-a',
    urls: ['http://192.0.2.5:3556', 'http://198.51.100.9:3556'],
    code: 'WDJBMJHT',
    fingerprint: '',
  });
});

test('createOffer mints XXXX-XXXX, stores ONLY the hash, and never hands the code to the db', async () => {
  const db = createFake.createFakeDb();
  const store = S.createMachinePairing({ db, now: () => T0, randomBytes: (n) => crypto.randomBytes(n) });
  const offer = await store.createOffer();
  assert.equal(offer.ok, true);
  assert.match(offer.code, /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/);
  assert.equal(offer.expiresAt, T0 + S.OFFER_TTL_MS);

  const plaintext = S.normalizeCode(offer.code);
  assert.equal(db.rows.length, 1);
  assert.equal(db.rows[0].codeHash, S.hashCode(plaintext), 'the row holds the sha256 hex of the normalized code');
  // Anti-goal: no plaintext code anywhere in what the db layer saw.
  assert.equal(db.serializedCalls().includes(plaintext), false, 'the plaintext code must never reach the db layer');
  assert.equal(db.serializedCalls().includes(offer.code), false, 'not even the display form reaches it');
  assert.equal(JSON.stringify(db.rows).includes(plaintext), false);
});

test('redeem consumes the offer exactly once and answers a second attempt pairing_code_invalid', async () => {
  const db = createFake.createFakeDb();
  const store = S.createMachinePairing({ db, now: () => T0, randomBytes: (n) => crypto.randomBytes(n) });
  const offer = await store.createOffer();

  const first = await store.redeem(offer.code, { by: 'inst-a' });
  assert.equal(first.ok, true);
  assert.equal(db.rows[0].redeemedBy, 'inst-a');
  assert.equal(db.rows[0].redeemedAt, T0);

  const second = await store.redeem(offer.code, { by: 'inst-a' });
  assert.deepEqual(second, { ok: false, code: 'pairing_code_invalid' }, 'a used code is indistinguishable from a wrong one');
  // The display form, the lowercase form and the hyphen-free form are ONE code.
  const third = await store.redeem(S.normalizeCode(offer.code).toLowerCase(), { by: 'inst-a' });
  assert.equal(third.ok, false);
});

test('TTL: an offer stops redeeming the millisecond past its expiry, and the code is one code regardless of formatting', async () => {
  const db = createFake.createFakeDb();
  let clock = T0;
  const store = S.createMachinePairing({ db, now: () => clock, randomBytes: (n) => crypto.randomBytes(n) });
  const offer = await store.createOffer();

  clock = T0 + S.OFFER_TTL_MS; // exactly at expiry: expires_at > at is already false
  assert.equal((await store.redeem(offer.code)).ok, false, 'expires_at is exclusive');

  const fresh = await store.createOffer();
  clock = T0 + S.OFFER_TTL_MS - 1;
  assert.equal((await store.redeem(`  ${S.formatCode(fresh.code).toLowerCase()}  `)).ok, true, 'formatting is not content');
});

test(`the ${S.MAX_FAILED_REDEEMS}th consecutive wrong code burns every live offer`, async () => {
  const db = createFake.createFakeDb();
  const store = S.createMachinePairing({ db, now: () => T0, randomBytes: (n) => crypto.randomBytes(n) });
  const a = await store.createOffer();
  const b = await store.createOffer();
  assert.equal(db.rows.length, 2);

  for (let attempt = 1; attempt < S.MAX_FAILED_REDEEMS; attempt += 1) {
    const miss = await store.redeem('ZZZZ-ZZZZ');
    assert.equal(miss.ok, false);
    assert.equal(db.rows.every((row) => row.redeemedAt === null), true, `offer burned early on attempt ${attempt}`);
  }
  const fifth = await store.redeem('ZZZZ-ZZZZ');
  assert.equal(fifth.ok, false);
  assert.equal(db.rows.every((row) => row.redeemedBy === 'burned'), true, 'the 5th miss burns every live offer');
  assert.equal(db.calls.some((call) => call.op === 'burnLivePairingOffers'), true);

  // Both REAL codes are dead now — the burn is not a per-code counter.
  assert.equal((await store.redeem(a.code)).ok, false);
  assert.equal((await store.redeem(b.code)).ok, false);
});

test('a wrong code between successes does not accumulate: one success resets the failure counter', async () => {
  const db = createFake.createFakeDb();
  const store = S.createMachinePairing({ db, now: () => T0, randomBytes: (n) => crypto.randomBytes(n) });
  for (let round = 0; round < 4; round += 1) {
    const offer = await store.createOffer();
    for (let miss = 0; miss < S.MAX_FAILED_REDEEMS - 1; miss += 1) {
      assert.equal((await store.redeem('ZZZZ-ZZZZ')).ok, false);
    }
    assert.equal((await store.redeem(offer.code)).ok, true, `round ${round}: the 4 misses must not have burned the offer`);
  }
  assert.equal(db.rows.every((row) => row.redeemedBy !== 'burned'), true, 'no burn ever fired');
});

test(`at most ${S.MAX_LIVE_OFFERS} offers are live at once`, async () => {
  const db = createFake.createFakeDb();
  let clock = T0;
  const store = S.createMachinePairing({ db, now: () => clock, randomBytes: (n) => crypto.randomBytes(n) });
  for (let i = 0; i < S.MAX_LIVE_OFFERS; i += 1) assert.equal((await store.createOffer()).ok, true, `offer ${i + 1}`);

  const refused = await store.createOffer();
  assert.deepEqual(refused, { ok: false, code: 'pairing_offer_limit' });
  assert.equal(db.rows.length, S.MAX_LIVE_OFFERS, 'the refusal writes nothing');

  // Expiring them all frees every slot.
  clock = T0 + S.OFFER_TTL_MS;
  assert.equal((await store.createOffer()).ok, true, 'expired offers do not count against the ceiling');
});

test('redeem never records the code — only the redeeming instance id', async () => {
  const db = createFake.createFakeDb();
  const store = S.createMachinePairing({ db, now: () => T0, randomBytes: (n) => crypto.randomBytes(n) });
  const offer = await store.createOffer();
  await store.redeem(offer.code, { by: 'instance-b' });
  const plaintext = S.normalizeCode(offer.code);
  assert.equal(db.serializedCalls().includes(plaintext), false);
  assert.equal(db.rows[0].redeemedBy, 'instance-b');
});

test('F3: the UPDATE, not the read, decides single use — a lost claim is pairing_code_invalid', async () => {
  // Two joins hold the SAME code. Both reads find the row (it is live), so a read-then-trust redeem
  // would report success twice. The claim is the conditional UPDATE: whoever changes the row wins.
  const db = createFake.createFakeDb({ markChanges: 0 });
  const store = S.createMachinePairing({ db, now: () => T0, randomBytes: (n) => crypto.randomBytes(n) });
  const offer = await store.createOffer();

  const lost = await store.redeem(offer.code, { by: 'inst-late' });
  assert.deepEqual(lost, { ok: false, code: 'pairing_code_invalid' },
    'the row was live when we read it, but our UPDATE claimed nothing — that is not a success');
  assert.equal(db.calls.some((call) => call.op === 'markPairingOfferRedeemed'), true, 'the claim is always attempted');

  // A lost claim means SOMEBODY ELSE used the code; it is not a guess at the space, and the loser
  // must not be able to drive the 5-miss burn by replaying a code it legitimately held.
  assert.equal(db.calls.filter((call) => call.op === 'burnLivePairingOffers').length, 0);
});

test('F3: a lost claim does not advance the failed-redeem counter', async () => {
  const db = createFake.createFakeDb({ markChanges: 0 });
  const store = S.createMachinePairing({ db, now: () => T0, randomBytes: (n) => crypto.randomBytes(n) });
  for (let i = 0; i < S.MAX_FAILED_REDEEMS - 1; i += 1) {
    const offer = await store.createOffer();
    // Each claim is LOST (0 changed) and the fake still shows the row as claimed, exactly as the
    // other join's write would leave it — so the next round mints a fresh offer.
    assert.equal((await store.redeem(offer.code)).ok, false, `lost claim ${i + 1}`);
  }
  db.state.markChanges = 1; // this caller now wins its claims
  const live = await store.createOffer();
  assert.equal((await store.redeem('ZZZZ-ZZZZ')).ok, false, 'one real miss');
  assert.equal(db.calls.some((call) => call.op === 'burnLivePairingOffers'), false,
    `${S.MAX_FAILED_REDEEMS - 1} lost claims + 1 miss must stay below the burn threshold of ${S.MAX_FAILED_REDEEMS}`);
  assert.equal((await store.redeem(live.code)).ok, true, 'the offers survived, so a real code still redeems');
});

test('hasLiveOffers/burnAll: the identity probe boolean and F4\'s post-join burn', async () => {
  const db = createFake.createFakeDb();
  const store = S.createMachinePairing({ db, now: () => T0, randomBytes: (n) => crypto.randomBytes(n) });
  assert.equal(await store.hasLiveOffers(), false, 'no offer: the identity probe must answer 404');
  const first = await store.createOffer();
  const second = await store.createOffer();
  assert.equal(await store.hasLiveOffers(), true);

  assert.equal(await store.burnAll(), 2, 'every live offer is burned, and the count is reported');
  assert.equal(await store.hasLiveOffers(), false, 'a box that just joined shows no code');
  assert.equal((await store.redeem(first.code)).ok, false);
  assert.equal((await store.redeem(second.code)).ok, false);
});

test('F1: the pair flow probes the pre-auth identity route and sends NO Authorization header, probe or join', async () => {
  const machinesApi = require('../../../lib/api/machines');
  const calls = [];
  const sent = [];
  const rows = [];
  machinesApi.configure({
    db: {
      listMachineRows: () => rows,
      upsertMachineRow: async (row) => { rows.push(row); return 1; },
    },
    registry: { noteRegistryChanged() {} },
    pool: {
      hasPool: () => false,
      isMember: () => false,
      members: () => [],
      ensurePool: async () => 'ctmpool1_test.token',
      bumpRoster: async () => 7,
      addMember: async () => {},
    },
    readJsonRequestBody: async () => ({ code: 'WDJB-MJHT', url: 'http://127.0.0.1:7777' }),
    sendJsonResponse: (res, status, payload) => { sent.push({ status, payload }); },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (url === 'http://127.0.0.1:7777/api/machine-pairing/identity') {
        return { ok: true, status: 200, json: async () => ({ ok: true, instanceId: 'box-1', displayName: 'stub box' }) };
      }
      if (url === 'http://127.0.0.1:7777/api/machine-pairing/join') {
        return { ok: true, status: 201, json: async () => ({ ok: true, instanceId: 'box-1', displayName: 'stub box', urls: ['http://127.0.0.1:7777'] }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    },
  });
  createFake.configurePairingSelf();

  await machinesApi.handleMachinesPair({}, {});

  // The probe must hit the PRE-AUTH identity route: /api/sync/manifest is `sync`-scoped, so a member
  // that has not paired yet would 401 there and the pair would die as machine_unreachable.
  assert.equal(calls.length > 0, true);
  assert.equal(calls[0].url, 'http://127.0.0.1:7777/api/machine-pairing/identity');
  const join = calls.find((call) => call.url === 'http://127.0.0.1:7777/api/machine-pairing/join');
  assert.ok(join, 'the join is posted to the box');
  assert.equal(calls.some((call) => call.url.includes('/api/sync/manifest')), false, 'the manifest route is not the probe');
  for (const call of calls) {
    const keys = Object.keys(call.options.headers || {}).map((key) => key.toLowerCase());
    assert.equal(keys.includes('authorization'), false, `${call.url} must carry no credential`);
  }
  assert.equal(join.options.headers['Content-Type'], 'application/json', 'the join body still declares its type');

  const body = JSON.parse(join.options.body);
  assert.equal(body.code, 'WDJB-MJHT');
  assert.equal(body.token, 'ctmpool1_test.token');
  assert.equal(body.version, 7, 'the join carries the bumped roster revision');
  assert.equal(body.members.some((member) => member.instanceId === 'box-1'), true, 'the box is a member of the set it stores');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].status, 201);
});

test('createMachinePairing requires a db with the liveness read', () => {
  assert.throws(() => S.createMachinePairing({ db: {} }), /listLivePairingOffers/);
  assert.throws(() => S.createMachinePairing(), /listLivePairingOffers/);
});

test('a loopback-only bind yields NO candidate and NO copyable pairing string; a bound tailnet address does', async () => {
  const poolApi = createFake.configurePoolReach({
    listeners: () => [
      { id: 'primary', host: '127.0.0.1', port: 3456, scheme: 'http', secure: false },
      { id: 'loopback-http', host: '127.0.0.1', port: 3456, scheme: 'http', secure: false },
      { id: 'ingress:relay:blob', path: '/tmp/ctm/blob.sock', scheme: 'http', secure: false, ingress: { pluginId: 'relay', listenerId: 'blob' } },
    ],
  });
  assert.deepEqual(poolApi.selfUrls(), [], 'a loopback listener is not a dial list');
  assert.deepEqual(poolApi.reachCandidates(), {
    candidates: [],
    state: 'setup_required',
    reason: 'loopback_only',
  });
  // …and the OFFER says so: the code survives (Advanced can still type code + address), but the
  // operator is not handed a string built from an address the peer can never dial.
  const pairingApi = require('../../../lib/api/machine-pairing');
  const sent = [];
  pairingApi.configure({
    pool: { hasPool: () => false, members: () => [] },
    pairing: { createOffer: async () => ({ ok: true, code: 'BCDF-GHJK', expiresAt: T0 + S.OFFER_TTL_MS }) },
    machineSelf: { current: () => ({ displayName: 'reach-box' }) },
    selfUrls: poolApi.selfUrls,
    sendJsonResponse: (res, status, payload) => { sent.push({ status, payload }); },
  });
  await pairingApi.handleOffers({}, {});
  assert.equal(sent.length, 1);
  assert.equal(sent[0].status, 201);
  assert.equal(sent[0].payload.code, 'BCDF-GHJK', 'the code is still usable by hand');
  assert.deepEqual(sent[0].payload.candidates, []);
  assert.equal(sent[0].payload.pairingString, '', 'no address ⇒ no copyable connection string');
  assert.deepEqual(sent[0].payload.reach, { state: 'setup_required', reason: 'loopback_only' });

  // An explicitly bound tailnet address is eligible as-is — the bind is read, never widened.
  const bound = createFake.configurePoolReach({
    listeners: () => [
      { id: 'primary', host: '100.64.0.1', port: 3456, scheme: 'http', secure: false },
      { id: 'loopback-http', host: '127.0.0.1', port: 3456, scheme: 'http', secure: false },
    ],
  });
  assert.deepEqual(bound.selfUrls(), ['http://100.64.0.1:3456']);
  pairingApi.configure({
    pool: { hasPool: () => false, members: () => [] },
    pairing: { createOffer: async () => ({ ok: true, code: 'BCDF-GHJK', expiresAt: T0 + S.OFFER_TTL_MS }) },
    machineSelf: { current: () => ({ displayName: 'reach-box' }) },
    selfUrls: bound.selfUrls,
    sendJsonResponse: (res, status, payload) => { sent.push({ status, payload }); },
  });
  await pairingApi.handleOffers({}, {});
  const withCandidate = sent[sent.length - 1];
  assert.equal(withCandidate.status, 201);
  assert.deepEqual(withCandidate.payload.candidates, ['http://100.64.0.1:3456']);
  assert.equal(String(withCandidate.payload.pairingString).indexOf('ctmpair1:'), 0, 'a reachable box still mints the string');
  assert.deepEqual(withCandidate.payload.reach, { state: 'candidate_available', reason: 'bound_listener' });

  // A registered HTTPS origin is the other eligible candidate, and it needs no listener at all.
  const originOnly = createFake.configurePoolReach({ listeners: () => [], publicOrigin: () => 'https://box.example.test' });
  assert.deepEqual(originOnly.reachCandidates(), {
    candidates: ['https://box.example.test'],
    state: 'candidate_available',
    reason: 'bound_listener',
  });
  // A bare-box process that was never wired to the listener table claims nothing rather than guessing.
  const unwired = createFake.configurePoolReach({ listeners: null });
  assert.deepEqual(unwired.reachCandidates(), {
    candidates: [],
    state: 'setup_required',
    reason: 'no_bound_listener',
  });
});

test('expectedInstanceId is checked against the string AND the unauthenticated probe before any secret, and a matching repeat is already', async () => {
  const machinesApi = require('../../../lib/api/machines');
  const makeDeps = ({ rows = [], hasPool = false, isMember = () => false } = {}) => {
    const state = { calls: [], sent: [], redeemed: 0, ensured: 0 };
    machinesApi.configure({
      db: {
        listMachineRows: () => rows,
        upsertMachineRow: async (row) => { rows.push(row); return 1; },
      },
      registry: { noteRegistryChanged() {} },
      pool: {
        hasPool: () => hasPool,
        isMember,
        members: () => [],
        ensurePool: async () => { state.ensured += 1; return 'ctmpool1_test.token'; },
        bumpRoster: async () => 7,
        addMember: async () => {},
      },
      readJsonRequestBody: async () => state.body,
      sendJsonResponse: (res, status, payload) => { state.sent.push({ status, payload }); },
      fetchImpl: async (url, options) => {
        state.calls.push({ url, options });
        if (url.endsWith('/api/machine-pairing/identity')) {
          return { ok: true, status: 200, json: async () => ({ ok: true, instanceId: 'box-1', displayName: 'stub box' }) };
        }
        return { ok: true, status: 201, json: async () => ({ ok: true, instanceId: 'box-1', displayName: 'stub box', urls: ['http://127.0.0.1:7777'] }) };
      },
    });
    createFake.configurePairingSelf();
    return state;
  };

  // (1) A WRONG assertion: refused at the probe, with NO join call, no row written and no secret.
  const wrong = makeDeps();
  wrong.body = { code: 'WDJB-MJHT', url: 'http://127.0.0.1:7777', expectedInstanceId: 'someone-else' };
  await machinesApi.handleMachinesPair({}, {});
  assert.equal(wrong.sent.length, 1);
  assert.equal(wrong.sent[0].status, 409);
  assert.equal(wrong.sent[0].payload.error, 'machine_identity_mismatch');
  assert.equal(wrong.calls.some((call) => call.url.endsWith('/api/machine-pairing/join')), false, 'no join is attempted');
  assert.equal(wrong.calls.every((call) => !(call.options.headers || {}).Authorization), true, 'the probe stays unauthenticated');
  assert.equal(wrong.ensured, 0, 'no pool secret is minted for an unproven identity');

  // (2) A container id that CONTRADICTS the assertion: refused before anything is dialled at all.
  const conflict = makeDeps();
  conflict.body = {
    pairingString: S.encodePairingString({ instanceId: 'string-box', displayName: 'x', urls: ['http://127.0.0.1:7777'], code: 'WDJBMJHT' }),
    expectedInstanceId: 'other-box',
  };
  await machinesApi.handleMachinesPair({}, {});
  assert.equal(conflict.sent[0].status, 409);
  assert.equal(conflict.sent[0].payload.error, 'machine_identity_mismatch');
  assert.equal(conflict.calls.length, 0, 'two different answers to "which machine" are never resolved by dialling');

  // (3) The MATCHING assertion: the probe is the address's proof, and then the join happens.
  const ok = makeDeps();
  ok.body = { code: 'WDJB-MJHT', url: 'http://127.0.0.1:7777', expectedInstanceId: 'box-1' };
  await machinesApi.handleMachinesPair({}, {});
  assert.equal(ok.sent[0].status, 201);
  assert.equal(ok.calls.some((call) => call.url.endsWith('/api/machine-pairing/join')), true, 'the verified identity is joined');

  // (4) The SAME upgrade again — the code is spent and the box BURNED its offers at the first join, so
  // its PRE-AUTH identity probe now 404s. A repeat is answered locally, before any dial:
  // {ok:true,already:true}, with nothing redeemed, minted, probed or sent anywhere.
  const rows = [{ instanceId: 'box-1', url: 'http://127.0.0.1:7777', urls: ['http://127.0.0.1:7777'] }];
  const repeat = makeDeps({ rows, hasPool: true, isMember: (id) => id === 'box-1' });
  repeat.body = { code: 'WDJB-MJHT', url: 'http://127.0.0.1:7777', expectedInstanceId: 'box-1' };
  await machinesApi.handleMachinesPair({}, {});
  assert.equal(repeat.sent[0].status, 201);
  assert.equal(repeat.sent[0].payload.ok, true);
  assert.equal(repeat.sent[0].payload.already, true);
  assert.deepEqual(repeat.sent[0].payload.machine, {
    instanceId: 'box-1',
    url: 'http://127.0.0.1:7777',
    urls: ['http://127.0.0.1:7777'],
  });
  // The pool ack asks the member ONE question first — does it still hold our pool? —
  // so a member that lost its pool file is re-joined instead of acked. Still no probe, join or mint.
  assert.deepEqual(repeat.calls.map((call) => call.url.replace(/^https?:\/\/[^/]+/, '')), ['/api/pool/roster'],
    'the ack dials only the pool-state check: no identity probe, no join');
  assert.equal(repeat.ensured, 0);

  // (5) …and the local ack is NARROW. A pasted address the row does not already know must NOT
  // short-circuit: the fresh unauthenticated probe runs first, exactly as for any other pair.
  const newUrl = makeDeps({ rows, hasPool: true, isMember: (id) => id === 'box-1' });
  newUrl.body = { code: 'WDJB-MJHT', url: 'http://127.0.0.1:9999', expectedInstanceId: 'box-1' };
  await machinesApi.handleMachinesPair({}, {});
  assert.equal(newUrl.calls.length, 2, 'the probe, then the join — the fresh check is never skipped');
  assert.equal(newUrl.calls[0].url, 'http://127.0.0.1:9999/api/machine-pairing/identity');
  assert.equal(newUrl.sent[0].status, 201);
  assert.equal(newUrl.sent[0].payload.already, undefined, 'a new address is a real pair, never an ack');

  // (6) An asserted id this hub holds NO row for (or holds only as a legacy env row) also keeps the
  // probe: `already` is a statement about membership, never about the assertion alone.
  const noRow = makeDeps({ rows: [], hasPool: true, isMember: (id) => id === 'box-1' });
  noRow.body = { code: 'WDJB-MJHT', url: 'http://127.0.0.1:7777', expectedInstanceId: 'box-1' };
  await machinesApi.handleMachinesPair({}, {});
  assert.equal(noRow.calls[0].url, 'http://127.0.0.1:7777/api/machine-pairing/identity', 'no registry row ⇒ the probe runs');
  assert.equal(noRow.sent[0].payload.already, undefined);
  const notMember = makeDeps({ rows, hasPool: true, isMember: () => false });
  notMember.body = { code: 'WDJB-MJHT', url: 'http://127.0.0.1:7777', expectedInstanceId: 'box-1' };
  await machinesApi.handleMachinesPair({}, {});
  assert.equal(notMember.calls[0].url, 'http://127.0.0.1:7777/api/machine-pairing/identity', 'not a pool member ⇒ the probe runs');
  assert.equal(notMember.sent[0].payload.already, undefined);
});

// ── the /api/machines row projection is a WHITELIST, not a spread ──────────────
test('the machine row carries a BOUNDED access summary and probe path — producer fields cannot ride out', () => {
  const api = require('../../../lib/api/machines');
  const method = {
    schema: 1,
    pluginId: 'relay',
    instanceId: 'box-1',
    availability: 'available',
    enabled: true,
    enrolled: true,
    connector: 'connected',
    reason: null,
    service: 'running',
    origin: 'https://box.example.test',
    providerOrigin: null,
    checkedAt: 1700000000000,
    certificateNotAfter: 1800000000000,
    quota: { usedBytes: 10, limitBytes: 100, resetAt: 1700000600000, checkedAt: 1700000000000, stale: false },
    // Hostile/unknown extras a producer might add: none of them may appear in the projection.
    token: 'ctmpool1_secret',
    stdout: 'raw producer text',
    internal: { anything: true },
  };
  const access = api._accessBlockFor({ schema: 1, instanceId: 'box-1', revision: 3, checkedAt: 1700000000000, stale: true, unknown: false, methods: [method] });
  assert.deepEqual(Object.keys(access).sort(),
    ['checkedAt', 'instanceId', 'methods', 'revision', 'schema', 'stale', 'unknown']);
  assert.equal(access.stale, true);
  assert.equal(access.unknown, false);
  assert.equal(access.methods.length, 1);
  const projected = access.methods[0];
  assert.deepEqual(Object.keys(projected).sort(), [
    'availability', 'certificateNotAfter', 'checkedAt', 'connector', 'enabled', 'enrolled',
    'origin', 'pluginId', 'providerOrigin', 'quota', 'reason', 'service',
  ]);
  assert.equal(JSON.stringify(projected).includes('ctmpool1_secret'), false, 'no producer secret survives the whitelist');
  assert.equal(JSON.stringify(projected).includes('raw producer text'), false);
  assert.equal(projected.internal, undefined);
  assert.equal(projected.origin, 'https://box.example.test');
  // Bounds: at most 8 methods, and a non-object block is null (never an empty object that reads "Off").
  const many = api._accessBlockFor({
    checkedAt: 1, stale: false, unknown: false,
    methods: Array.from({ length: 12 }, () => ({ pluginId: 'relay', enabled: false })),
  });
  assert.equal(many.methods.length, 8, 'the methods array is capped');
  assert.equal(api._accessBlockFor(null), null);
  assert.equal(api._accessBlockFor('nonsense'), null);

  // Its distributed-schema identity survives: an integer schema, the producing instance, a
  // non-negative integer revision — and each degrades to null/'' rather than to a guess.
  assert.equal(access.schema, 1);
  assert.equal(access.instanceId, 'box-1');
  assert.equal(access.revision, 3);
  assert.equal(api._accessBlockFor({ schema: undefined, instanceId: undefined, revision: undefined }).schema, null);
  assert.equal(api._accessBlockFor({ schema: undefined, revision: undefined }).instanceId, '');
  assert.equal(api._accessBlockFor({ revision: 0 }).revision, 0, 'revision 0 is a revision, not "missing"');
  assert.equal(api._accessBlockFor({ revision: -1 }).revision, null);
  assert.equal(api._accessBlockFor({ revision: 1.5 }).revision, null);
  // The host's authoritative contract is a NUMBER: a string that merely looks like one is not a
  // revision, and neither is an integer the platform cannot represent exactly.
  assert.equal(api._accessBlockFor({ revision: '2' }).revision, null, 'no string coercion');
  assert.equal(api._accessBlockFor({ revision: Number.MAX_SAFE_INTEGER + 2 }).revision, null, 'no unsafe integers');
  assert.equal(api._accessBlockFor({ schema: '1' }).schema, null, 'the same rule for the schema version');
  assert.equal(api._accessBlockFor({ schema: 2 }).schema, 2);
  assert.equal(api._accessBlockFor({ schema: Number.MAX_SAFE_INTEGER + 2 }).schema, null);
  // A zero/absent stamp is the same fact: nothing was recorded.
  assert.equal(api._accessBlockFor({ checkedAt: 0 }).checkedAt, null);
  assert.equal(access.methods[0].checkedAt, 1700000000000);

  // A provider origin must be a BARE public HTTPS origin: credentials, a path, a query, a fragment or
  // another scheme are not an origin at all, so they read null instead of riding out as text.
  const originOf = (value) => api._accessBlockFor({ methods: [{ pluginId: 'relay', origin: value }] }).methods[0].origin;
  assert.equal(originOf('https://box.example.test'), 'https://box.example.test');
  assert.equal(originOf('https://box.example.test:8443'), 'https://box.example.test:8443');
  assert.equal(originOf('https://BOX.Example.Test/'), 'https://box.example.test');
  assert.equal(originOf('https://user:pass@box.example.test'), null);
  assert.equal(originOf('https://box.example.test/edge'), null);
  assert.equal(originOf('https://box.example.test/?token=abc'), null);
  assert.equal(originOf('https://box.example.test/#frag'), null);
  assert.equal(originOf('http://box.example.test'), null, 'plaintext is not a provider origin');
  assert.equal(originOf('javascript:alert(1)'), null);
  assert.equal(originOf(undefined), null);

  // The probe path keeps its own bounded fields; a path with no kind is null. `lanSince`
  // rides the same shape and is null when the answering address is
  // not the row's private-LAN https one.
  assert.deepEqual(api._probePathFor({ kind: 'local_network', url: 'http://192.0.2.2:3456', checkedAt: 5, extra: 'x' }), {
    kind: 'local_network',
    url: 'http://192.0.2.2:3456',
    checkedAt: 5,
    lanSince: null,
  });
  assert.equal(api._probePathFor({ url: 'http://x' }), null, 'no kind ⇒ no claim about the path');
  assert.equal(api._probePathFor(null), null);
  assert.equal(api._probePathFor({ kind: 'other', url: 'x'.repeat(2000), checkedAt: 0 }).url, '', 'an unparsable URL is dropped');
  assert.equal(api._probePathFor({ kind: 'other', url: 'http://h:1', checkedAt: 0 }).checkedAt, null);
  // The probe URL is SANITIZED — credentials, a query and a fragment never reach a browser.
  assert.equal(api._probePathFor({ kind: 'relay', url: 'https://user:pass@box.example.test/#x' }).url, 'https://box.example.test');
  assert.equal(api._probePathFor({ kind: 'local_network', url: 'http://192.0.2.2:3456/?token=abc' }).url, 'http://192.0.2.2:3456');
  assert.equal(api._probePathFor({ kind: 'relay', url: 'ftp://box.example.test' }).url, '', 'only http(s) can be dialled');
});

/* ------------------------------------------------------------------------------------------------
 * The pairing
 * ATTEMPT registry (lib/machine-pair-attempts.js) — the state a browser poller reads through
 * GET /api/machines/pair/attempt while POST /api/machines/pair is still in flight.
 *
 * Pure by construction: no I/O, no timers, no wall clock. Capacity and TTL are driven by the injected
 * `now`, so nothing here sleeps and nothing here depends on how fast the machine is.
 * ---------------------------------------------------------------------------------------------- */

{ const __split_t = require('../../../lib/machine-pair-attempts'); S.ATTEMPT_PHASES = __split_t.PHASES; S.PHASE_BOUND_MS = __split_t.PHASE_BOUND_MS; S.ATTEMPT_ID_RE = __split_t.ATTEMPT_ID_RE; S.MAX_ATTEMPTS = __split_t.MAX_ATTEMPTS; S.ATTEMPT_TTL_MS = __split_t.ATTEMPT_TTL_MS; S.createPairAttempts = __split_t.createPairAttempts; }

S.attemptStatuses = (snapshot) => Object.fromEntries(snapshot.steps.map((step) => [step.id, step.status]));

test('the ladder, the per-phase bounds, the id shape and the capacity are the documented constants', () => {
  assert.deepEqual(S.ATTEMPT_PHASES, ['read', 'reach', 'join', 'save', 'announce']);
  assert.ok(Object.isFrozen(S.ATTEMPT_PHASES), 'the ladder is frozen — a phase name is not a runtime choice');
  // The bounds mirror the constants the handler really dials under (5 s per candidate probe,
  // 10 s for the join push, 15 s for the announcement), and the two local phases cost no dial.
  assert.deepEqual(S.PHASE_BOUND_MS, { read: 0, reach: 5000, join: 10000, save: 0, announce: 15000 });
  assert.ok(Object.isFrozen(S.PHASE_BOUND_MS));
  assert.equal(S.MAX_ATTEMPTS, 32);
  assert.equal(S.ATTEMPT_TTL_MS, 600000, 'the same lifetime a pairing offer has (10 min)');

  // The id is a client-minted opaque token — 8..64 chars of [A-Za-z0-9_-], nothing else.
  for (const good of ['abcd1234', 'A'.repeat(64), 'a-b_c-D9', '_'.repeat(8), 'attempt-abcd1234']) {
    assert.equal(S.ATTEMPT_ID_RE.test(good), true, good);
  }
  for (const bad of ['', 'a'.repeat(7), 'A'.repeat(65), 'has space', 'has/slash', 'has.dot', 'ünïcode1', '1e+30']) {
    assert.equal(S.ATTEMPT_ID_RE.test(bad), false, bad);
  }
});

test('an id that fails the shape is IGNORED — never refused, never registered — and a live id is never taken over', () => {
  const attempts = S.createPairAttempts({ now: () => T0 });
  for (const bad of ['short', '', undefined, null, 42, {}, 'has space']) {
    assert.equal(attempts.begin(bad), null, `begin(${String(bad)})`);
    assert.equal(attempts.get(bad), null, `get(${String(bad)})`);
  }
  assert.equal(attempts.size(), 0, 'a shape-invalid id is never registered');

  // The caller falls back to `untracked()`, which is a real handle over a record nobody can read.
  const untracked = attempts.untracked();
  assert.equal(untracked.id, '');
  assert.equal(attempts.size(), 0, 'an untracked handle is never registered');
  assert.equal(attempts.get(''), null, 'and it is never visible as a snapshot');
  untracked.phase('read');
  untracked.end('done');
  assert.equal(untracked.outcome, 'done');
  assert.equal(untracked.timings().totalMs, 0);

  // A live id: the second begin is refused (no takeover) and the FIRST handle stays the one that counts.
  const first = attempts.begin('attempt-dup1234');
  assert.ok(first);
  assert.equal(attempts.begin('attempt-dup1234'), null, 'a live id is not taken over');
  assert.equal(attempts.size(), 1);
  first.phase('reach', { index: 1, total: 1, host: '192.0.2.9:3556' });
  first.end('machine_unreachable');
  assert.equal(attempts.get('attempt-dup1234').outcome, 'machine_unreachable');
  assert.equal(attempts.begin('attempt-dup1234'), null, 'an ENDED id is still present — one record per id, never a silent replace');
});