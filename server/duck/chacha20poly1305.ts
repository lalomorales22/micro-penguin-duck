// ChaCha20-Poly1305 (RFC 8439): the cipher of the robot's Noise sessions.
//
// Node's node:crypto has it. Bun 1.3.9's does not ("Unknown cipher: chacha20-poly1305", and its
// WebCrypto has no such algorithm either), so `portable` below is the same cipher in plain
// TypeScript and `aead` picks whichever this runtime can do. The two are checked against
// RFC 8439's vectors, against each other and against the robot's own `snow` in
// tests/duck-link.test.ts.
//
// `portable` is not constant time (it does its sums with BigInt). It is there so the link works
// under Bun on the owner's own network, not to stand up to an attacker who can time it closely.
import { createCipheriv, createDecipheriv, getCiphers, timingSafeEqual } from "node:crypto";

export const KEY_LENGTH = 32;
export const NONCE_LENGTH = 12;
export const TAG_LENGTH = 16;

export interface Aead {
  /** The ciphertext followed by its 16-byte tag. */
  seal(key: Uint8Array, nonce: Uint8Array, associated: Uint8Array, plaintext: Uint8Array): Buffer;
  /** The plaintext. Throws if the tag does not match. */
  open(key: Uint8Array, nonce: Uint8Array, associated: Uint8Array, sealed: Uint8Array): Buffer;
}

function check(key: Uint8Array, nonce: Uint8Array, sealed?: Uint8Array): void {
  if (key.length !== KEY_LENGTH) throw new Error("ChaCha20-Poly1305 needs a 32-byte key");
  if (nonce.length !== NONCE_LENGTH) throw new Error("ChaCha20-Poly1305 needs a 12-byte nonce");
  if (sealed && sealed.length < TAG_LENGTH) throw new Error("the message is shorter than its tag");
}

export const native: Aead = {
  seal(key, nonce, associated, plaintext) {
    check(key, nonce);
    const cipher = createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: TAG_LENGTH });
    cipher.setAAD(associated, { plaintextLength: plaintext.length });
    return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  },
  open(key, nonce, associated, sealed) {
    check(key, nonce, sealed);
    const body = sealed.subarray(0, sealed.length - TAG_LENGTH);
    const decipher = createDecipheriv("chacha20-poly1305", key, nonce, { authTagLength: TAG_LENGTH });
    decipher.setAAD(associated, { plaintextLength: body.length });
    decipher.setAuthTag(sealed.subarray(sealed.length - TAG_LENGTH));
    return Buffer.concat([decipher.update(body), decipher.final()]);
  },
};

function words(bytes: Uint8Array): number[] {
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: number[] = [];
  for (let offset = 0; offset < view.length; offset += 4) out.push(view.readUInt32LE(offset));
  return out;
}

const rotate = (value: number, bits: number): number => (value << bits) | (value >>> (32 - bits));

// RFC 8439 section 2.1. The Uint32Array does the "mod 2^32" of every sum.
function quarterRound(x: Uint32Array, a: number, b: number, c: number, d: number): void {
  x[a] += x[b];
  x[d] = rotate(x[d] ^ x[a], 16);
  x[c] += x[d];
  x[b] = rotate(x[b] ^ x[c], 12);
  x[a] += x[b];
  x[d] = rotate(x[d] ^ x[a], 8);
  x[c] += x[d];
  x[b] = rotate(x[b] ^ x[c], 7);
}

/** One 64-byte block of key stream (RFC 8439 section 2.3). */
function block(key: number[], counter: number, nonce: number[]): Buffer {
  // "expand 32-byte k", then the key, the block counter and the nonce.
  const start = Uint32Array.of(0x61707865, 0x3320646e, 0x79622d32, 0x6b206574, ...key, counter, ...nonce);
  const x = start.slice();
  for (let round = 0; round < 10; round++) {
    quarterRound(x, 0, 4, 8, 12);
    quarterRound(x, 1, 5, 9, 13);
    quarterRound(x, 2, 6, 10, 14);
    quarterRound(x, 3, 7, 11, 15);
    quarterRound(x, 0, 5, 10, 15);
    quarterRound(x, 1, 6, 11, 12);
    quarterRound(x, 2, 7, 8, 13);
    quarterRound(x, 3, 4, 9, 14);
  }
  const out = Buffer.alloc(64);
  for (let i = 0; i < 16; i++) out.writeUInt32LE((x[i] + start[i]) >>> 0, i * 4);
  return out;
}

/** XOR `input` with the key stream, starting at block 1: block 0 makes the Poly1305 key. */
function chacha20(key: Uint8Array, nonce: Uint8Array, input: Uint8Array): Buffer {
  const keyWords = words(key);
  const nonceWords = words(nonce);
  const out = Buffer.alloc(input.length);
  for (let offset = 0, counter = 1; offset < input.length; offset += 64, counter++) {
    const stream = block(keyWords, counter, nonceWords);
    const end = Math.min(offset + 64, input.length);
    for (let i = offset; i < end; i++) out[i] = input[i] ^ stream[i - offset];
  }
  return out;
}

function littleEndian(bytes: Uint8Array): bigint {
  let value = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) value = (value << 8n) | BigInt(bytes[i]);
  return value;
}

const P = (1n << 130n) - 5n;
const R_CLAMP = 0x0ffffffc0ffffffc0ffffffc0fffffffn;

/** RFC 8439 section 2.5. */
export function poly1305(key: Uint8Array, message: Uint8Array): Buffer {
  const r = littleEndian(key.subarray(0, 16)) & R_CLAMP;
  const s = littleEndian(key.subarray(16, 32));
  let sum = 0n;
  for (let offset = 0; offset < message.length; offset += 16) {
    const chunk = message.subarray(offset, offset + 16);
    // Each chunk is read as a number with one extra high bit just past its last byte.
    sum = ((sum + littleEndian(chunk) + (1n << BigInt(8 * chunk.length))) * r) % P;
  }
  let tag = (sum + s) & ((1n << 128n) - 1n);
  const out = Buffer.alloc(TAG_LENGTH);
  for (let i = 0; i < TAG_LENGTH; i++) {
    out[i] = Number(tag & 0xffn);
    tag >>= 8n;
  }
  return out;
}

const padding = (length: number): Buffer => Buffer.alloc((16 - (length % 16)) % 16);

/** RFC 8439 section 2.8: the tag covers the associated data, the ciphertext and both lengths. */
function tagFor(key: Uint8Array, nonce: Uint8Array, associated: Uint8Array, ciphertext: Uint8Array): Buffer {
  const oneTimeKey = block(words(key), 0, words(nonce)).subarray(0, 32);
  const lengths = Buffer.alloc(16);
  lengths.writeBigUInt64LE(BigInt(associated.length), 0);
  lengths.writeBigUInt64LE(BigInt(ciphertext.length), 8);
  return poly1305(
    oneTimeKey,
    Buffer.concat([associated, padding(associated.length), ciphertext, padding(ciphertext.length), lengths]),
  );
}

export const portable: Aead = {
  seal(key, nonce, associated, plaintext) {
    check(key, nonce);
    const ciphertext = chacha20(key, nonce, plaintext);
    return Buffer.concat([ciphertext, tagFor(key, nonce, associated, ciphertext)]);
  },
  open(key, nonce, associated, sealed) {
    check(key, nonce, sealed);
    const ciphertext = sealed.subarray(0, sealed.length - TAG_LENGTH);
    const tag = sealed.subarray(sealed.length - TAG_LENGTH);
    if (!timingSafeEqual(tagFor(key, nonce, associated, ciphertext), tag)) {
      throw new Error("the message failed authentication");
    }
    return chacha20(key, nonce, ciphertext);
  },
};

export const hasNativeCipher: boolean = getCiphers().includes("chacha20-poly1305");

/** The cipher to use on this runtime. */
export const aead: Aead = hasNativeCipher ? native : portable;
