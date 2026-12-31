/**
 * Pure JavaScript SM3 (GM/T 0004-2012 / GB/T 32905-2016).
 *
 * Electron's Node build rejects `createHash('sm3')`, so the plugin must not
 * depend on OpenSSL for this hash. The implementation below only uses integer
 * arithmetic and never allocates per block beyond the two work arrays.
 */

const IV = new Uint32Array([
  0x7380166f, 0x4914b2b9, 0x172442d7, 0xda8a0600,
  0xa96f30bc, 0x163138aa, 0xe38dee4d, 0xb0fb0e4e,
]);

const T = new Uint32Array(64);
for (let j = 0; j < 16; j += 1) {
  T[j] = 0x79cc4519;
}
for (let j = 16; j < 64; j += 1) {
  T[j] = 0x7a879d8a;
}

/**
 * Rotate a 32-bit unsigned integer left by `bits` (0..31).
 *
 * @param {number} value
 * @param {number} bits
 * @returns {number}
 */
function rotl(value, bits) {
  const shift = bits & 31;
  return ((value << shift) | (value >>> (32 - shift))) >>> 0;
}

/**
 * @param {number} x
 * @returns {number}
 */
function p0(x) {
  return (x ^ rotl(x, 9) ^ rotl(x, 17)) >>> 0;
}

/**
 * @param {number} x
 * @returns {number}
 */
function p1(x) {
  return (x ^ rotl(x, 15) ^ rotl(x, 23)) >>> 0;
}

/**
 * Hash a string (UTF-8) or byte sequence with SM3.
 *
 * @param {string | Uint8Array} input
 * @returns {string} 64 lowercase hexadecimal characters.
 */
export function sm3Hex(input) {
  let bytes;
  if (typeof input === 'string') {
    bytes = Buffer.from(input, 'utf8');
  } else if (input instanceof Uint8Array) {
    bytes = input;
  } else {
    throw new TypeError('sm3Hex() expects a string or Uint8Array.');
  }

  const bitLength = BigInt(bytes.length) * 8n;
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes, 0);
  padded[bytes.length] = 0x80;
  // The 64-bit big-endian bit length occupies the final 8 bytes.
  const view = new DataView(padded.buffer);
  view.setBigUint64(paddedLength - 8, bitLength, false);

  const state = new Uint32Array(IV);
  const w = new Uint32Array(68);
  const w1 = new Uint32Array(64);

  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let j = 0; j < 16; j += 1) {
      w[j] = view.getUint32(offset + j * 4, false);
    }
    for (let j = 16; j < 68; j += 1) {
      const mixed = (w[j - 16] ^ w[j - 9] ^ rotl(w[j - 3], 15)) >>> 0;
      w[j] = (p1(mixed) ^ rotl(w[j - 13], 7) ^ w[j - 6]) >>> 0;
    }
    for (let j = 0; j < 64; j += 1) {
      w1[j] = (w[j] ^ w[j + 4]) >>> 0;
    }

    let a = state[0];
    let b = state[1];
    let c = state[2];
    let d = state[3];
    let e = state[4];
    let f = state[5];
    let g = state[6];
    let h = state[7];

    for (let j = 0; j < 64; j += 1) {
      const a12 = rotl(a, 12);
      const ss1 = rotl((a12 + e + rotl(T[j], j % 32)) >>> 0, 7);
      const ss2 = (ss1 ^ a12) >>> 0;
      const ff = j < 16 ? (a ^ b ^ c) : ((a & b) | (a & c) | (b & c));
      const gg = j < 16 ? (e ^ f ^ g) : ((e & f) | (~e & g));
      const tt1 = (ff + d + ss2 + w1[j]) >>> 0;
      const tt2 = (gg + h + ss1 + w[j]) >>> 0;
      d = c;
      c = rotl(b, 9);
      b = a;
      a = tt1;
      h = g;
      g = rotl(f, 19);
      f = e;
      e = p0(tt2);
    }

    state[0] = (state[0] ^ a) >>> 0;
    state[1] = (state[1] ^ b) >>> 0;
    state[2] = (state[2] ^ c) >>> 0;
    state[3] = (state[3] ^ d) >>> 0;
    state[4] = (state[4] ^ e) >>> 0;
    state[5] = (state[5] ^ f) >>> 0;
    state[6] = (state[6] ^ g) >>> 0;
    state[7] = (state[7] ^ h) >>> 0;
  }

  let hex = '';
  for (let i = 0; i < 8; i += 1) {
    hex += state[i].toString(16).padStart(8, '0');
  }
  return hex;
}
