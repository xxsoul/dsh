import test from 'node:test';
import assert from 'node:assert/strict';
import { sm3Hex } from '../../host/core/sm3.js';

// Official SM3 test vectors from GM/T 0004-2012 / GB/T 32905-2016, plus
// vectors independently cross-checked with OpenSSL 3 (`openssl dgst -sm3`).
const VECTORS = [
  ['empty string', '', '1ab21d8355cfa17f8e61194831e81a8f22bec8c728fefb747ed035eb5082aa2b'],
  ['abc', 'abc', '66c7f0f462eeedd9d1f2d46bdc10e4e24167c4875cf2f7a2297da02b8f4ba8e0'],
  ['abcd x 16 (official 512-bit block vector)', 'abcd'.repeat(16), 'debe9ff92275b8a138604889c18e5a4d6fdb70e5387e5765293dcba39c0c5732'],
  ['1000 a', 'a'.repeat(1000), 'f4bedca973227d45c5b822551d2e762d4cfb0e9af70b241452545727b5fb046f'],
  ['quick brown fox', 'The quick brown fox jumps over the lazy dog', '5fdfe814b8573ca021983970fc79b2218c9570369b4859684e2e4c3fc76cb8ea'],
  ['UTF-8 Chinese', '会话漫游', '5109baae82e78ee90bd88176a360fe3b21ef6177fed86f88e300d9e7acc75bc2'],
  ['UTF-8 Chinese punctuation', '你好，世界！', '97c2204cd8d43c0cb0cfdca0dba3c395c433e46258ded99a649de38f0a7a3997'],
  ['UTF-8 emoji (surrogate pair)', '😀', 'a98808696345ccad6b058be835a8f786046aeda2be23dd3dd7fcd6eedca83d73'],
  ['55 bytes (padding fits one block)', 'a'.repeat(55), '288337eef51eec62e7544d7270424c8dbe656254c99852870a73b2453a6a7fb1'],
  ['56 bytes (padding spills into a second block)', 'a'.repeat(56), 'ba00ebedaab54065a5fd4f9f56326016203166bcee3eed44ea868d59d67aa3c8'],
  ['63 bytes', 'a'.repeat(63), '587308543551881ebd70d27ad358ff5dcdf24ac54822e2f7b7c3edce0985d21b'],
  ['64 bytes', 'a'.repeat(64), '616ec433c359e7c2b19f360e2b8f2a1b6e9ed76b8dc1a7d207b31a5341c611e9'],
  ['65 bytes', 'a'.repeat(65), '3d1d94afa238ec3e2bbc20ad504702b24c16f2889c94973f2f8da3526c44e4bc'],
];

const BYTE_VECTOR = Buffer.from(Array.from({ length: 256 }, (_, index) => index));
const BYTE_VECTOR_HASH = '59d171dbfd251d5a4cd77d6ba2b7109b7d64a4cd7fa8182beb100a016fa3ac44';

test('sm3Hex matches official and independently computed vectors', () => {
  for (const [label, input, expected] of VECTORS) {
    const actual = sm3Hex(input);
    assert.equal(actual, expected, label);
    assert.match(actual, /^[0-9a-f]{64}$/, label);
  }
});

test('sm3Hex accepts Uint8Array and Buffer and hashes raw bytes', () => {
  assert.equal(sm3Hex(BYTE_VECTOR), BYTE_VECTOR_HASH);
  assert.equal(sm3Hex(new Uint8Array(BYTE_VECTOR)), BYTE_VECTOR_HASH);
  // A subarray must hash only its own view, not the whole backing buffer.
  const view = new Uint8Array([0xff, 0xfe, 0x61, 0x62, 0x63, 0x00]);
  assert.equal(sm3Hex(view.subarray(2, 5)), sm3Hex('abc'));
  // UTF-8 strings and their encoded bytes agree.
  const encoded = new TextEncoder().encode('会话漫游');
  assert.equal(sm3Hex(encoded), sm3Hex('会话漫游'));
  // Hashing must not mutate the input.
  assert.deepEqual([...view], [0xff, 0xfe, 0x61, 0x62, 0x63, 0x00]);
});

test('sm3Hex rejects unsupported input types', () => {
  assert.throws(() => sm3Hex(42), TypeError);
  assert.throws(() => sm3Hex(null), TypeError);
  assert.throws(() => sm3Hex(undefined), TypeError);
  assert.throws(() => sm3Hex(new ArrayBuffer(4)), TypeError);
});
