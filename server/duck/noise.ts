// Noise_NNpsk0_25519_ChaChaPoly_SHA256 and nothing else: the one handshake the robot speaks
// (duck-auth/src/lib.rs:13). It is written out message by message from the Noise specification
// (revision 34) rather than as a general pattern interpreter:
//
//   -> psk, e
//   <- e, ee
//
// tests/duck-link.test.ts checks every byte of it against the `snow` 0.10.0 the robot is built
// with, using pinned ephemeral keys.
import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  type KeyObject,
} from "node:crypto";
import { aead, TAG_LENGTH, type Aead } from "./chacha20poly1305.ts";

const PROTOCOL = "Noise_NNpsk0_25519_ChaChaPoly_SHA256";
const KEY_LENGTH = 32;
/** A Noise message is at most this long, tag included (specification section 3). */
export const MAX_MESSAGE = 65535;
const EMPTY = Buffer.alloc(0);

/** The peer does not hold the key, or the messages were damaged or out of order. */
export class NoiseError extends Error {}

function sha256(...parts: Uint8Array[]): Buffer {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part);
  return hash.digest();
}

function hmac(key: Uint8Array, ...parts: Uint8Array[]): Buffer {
  const mac = createHmac("sha256", key);
  for (const part of parts) mac.update(part);
  return mac.digest();
}

/** Noise's HKDF (section 4.3). Callers take the first two or all three outputs. */
function hkdf(chainingKey: Uint8Array, material: Uint8Array): [Buffer, Buffer, Buffer] {
  const temp = hmac(chainingKey, material);
  const first = hmac(temp, Buffer.of(1));
  const second = hmac(temp, first, Buffer.of(2));
  const third = hmac(temp, second, Buffer.of(3));
  return [first, second, third];
}

// node:crypto takes an X25519 key only inside its DER wrapper (RFC 8410); these are the fixed
// bytes that go in front of a raw 32-byte private and public key.
const PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");

interface KeyPair {
  privateKey: KeyObject;
  publicBytes: Buffer;
}

function keyPair(privateBytes?: Uint8Array): KeyPair {
  const privateKey = privateBytes
    ? createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, privateBytes]), format: "der", type: "pkcs8" })
    : generateKeyPairSync("x25519").privateKey;
  const spki = createPublicKey(privateKey).export({ format: "der", type: "spki" });
  return { privateKey, publicBytes: Buffer.from(spki.subarray(spki.length - KEY_LENGTH)) };
}

function sharedSecret(mine: KeyPair, theirPublic: Uint8Array): Buffer {
  try {
    const publicKey = createPublicKey({
      key: Buffer.concat([SPKI_PREFIX, theirPublic]),
      format: "der",
      type: "spki",
    });
    return diffieHellman({ privateKey: mine.privateKey, publicKey });
  } catch {
    // OpenSSL and BoringSSL refuse a public value that gives an all-zero secret. snow does not
    // (it multiplies and carries on), but no honest peer sends one.
    throw new NoiseError("the peer sent an unusable key exchange value");
  }
}

/** One direction of an open session: a key and a count of the messages it has protected. */
export class CipherState {
  readonly #key: Buffer;
  readonly #cipher: Aead;
  #count = 0;

  constructor(key: Uint8Array, cipher: Aead = aead) {
    this.#key = Buffer.from(key);
    this.#cipher = cipher;
  }

  /** The ciphertext, 16 bytes longer than `plaintext`. */
  encrypt(plaintext: Uint8Array): Buffer {
    if (plaintext.length > MAX_MESSAGE - TAG_LENGTH) throw new NoiseError("the message is too long");
    const sealed = this.#cipher.seal(this.#key, this.#nonce(), EMPTY, plaintext);
    this.#count += 1;
    return sealed;
  }

  /** Throws NoiseError, and counts nothing, if `sealed` is not the next message from the peer. */
  decrypt(sealed: Uint8Array): Buffer {
    if (sealed.length > MAX_MESSAGE) throw new NoiseError("the message is too long");
    let plaintext: Buffer;
    try {
      plaintext = this.#cipher.open(this.#key, this.#nonce(), EMPTY, sealed);
    } catch {
      throw new NoiseError("a message failed authentication");
    }
    this.#count += 1;
    return plaintext;
  }

  // 32 zero bits, then the message count as 64 bits little-endian (section 12.3; snow-0.10.0
  // src/resolvers/default.rs:380-381).
  #nonce(): Buffer {
    if (this.#count >= Number.MAX_SAFE_INTEGER) throw new NoiseError("this session is used up");
    const nonce = Buffer.alloc(12);
    nonce.writeBigUInt64LE(BigInt(this.#count), 4);
    return nonce;
  }
}

export interface NoiseOptions {
  /** The 32-byte pre-shared key. */
  psk: Uint8Array;
  /** Bytes both sides must agree on without sending them. */
  prologue: Uint8Array;
  /** Tests only: pins the ephemeral key so the messages can be compared with known answers. */
  ephemeralPrivateKey?: Uint8Array;
  /** Tests only: which ChaCha20-Poly1305 to use. */
  cipher?: Aead;
}

export interface NoiseSession {
  send: CipherState;
  receive: CipherState;
  /** The same on both sides of a handshake that succeeded. */
  handshakeHash: Buffer;
}

export type Role = "initiator" | "responder";

// Every key in this handshake protects exactly one payload, so its nonce is always zero.
const ZERO_NONCE = Buffer.alloc(12);

/**
 * One side of one handshake. The initiator calls `writeMessage`, `readMessage`, `split`; the
 * responder calls `readMessage`, `writeMessage`, `split`. After a NoiseError it is finished.
 */
export class NoiseHandshake {
  readonly role: Role;
  readonly #psk: Buffer;
  readonly #cipher: Aead;
  readonly #ephemeral: KeyPair;
  #theirEphemeral: Buffer = EMPTY;
  #chainingKey: Buffer;
  #hash: Buffer;
  #key: Buffer = EMPTY;
  #messages = 0;

  constructor(role: Role, options: NoiseOptions) {
    if (options.psk.length !== KEY_LENGTH) throw new NoiseError("the pre-shared key must be 32 bytes");
    this.role = role;
    this.#psk = Buffer.from(options.psk);
    this.#cipher = options.cipher ?? aead;
    this.#ephemeral = keyPair(options.ephemeralPrivateKey);
    // Section 5.2: a protocol name longer than a hash is hashed, and that is also the first
    // chaining key. Then the prologue. NN has no pre-messages.
    this.#hash = sha256(Buffer.from(PROTOCOL));
    this.#chainingKey = this.#hash;
    this.#mixHash(options.prologue);
  }

  /** This side's handshake message: its ephemeral public key, then the encrypted payload. */
  writeMessage(payload: Uint8Array = EMPTY): Buffer {
    this.#next(this.role === "initiator" ? 0 : 1);
    if (payload.length > MAX_MESSAGE - KEY_LENGTH - TAG_LENGTH) throw new NoiseError("the payload is too long");
    if (this.role === "initiator") this.#mixKeyAndHash(this.#psk); // psk
    const e = this.#ephemeral.publicBytes; // e
    this.#mixHash(e);
    this.#mixKey(e); // with a psk, every `e` is also mixed into the key (section 9.2)
    if (this.role === "responder") this.#mixKey(sharedSecret(this.#ephemeral, this.#theirEphemeral)); // ee
    return Buffer.concat([e, this.#encryptAndHash(payload)]);
  }

  /** The payload of the peer's handshake message. Throws NoiseError if it does not check out. */
  readMessage(message: Uint8Array): Buffer {
    this.#next(this.role === "initiator" ? 1 : 0);
    if (message.length < KEY_LENGTH + TAG_LENGTH || message.length > MAX_MESSAGE) {
      throw new NoiseError("the handshake message has the wrong length");
    }
    if (this.role === "responder") this.#mixKeyAndHash(this.#psk); // psk
    const e = Buffer.from(message.subarray(0, KEY_LENGTH)); // e
    this.#theirEphemeral = e;
    this.#mixHash(e);
    this.#mixKey(e);
    if (this.role === "initiator") this.#mixKey(sharedSecret(this.#ephemeral, e)); // ee
    return this.#decryptAndHash(message.subarray(KEY_LENGTH));
  }

  /** After both messages: the two transport keys (section 5.2, Split). */
  split(): NoiseSession {
    this.#next(2);
    const [first, second] = hkdf(this.#chainingKey, EMPTY);
    const [send, receive] = this.role === "initiator" ? [first, second] : [second, first];
    return {
      send: new CipherState(send, this.#cipher),
      receive: new CipherState(receive, this.#cipher),
      handshakeHash: this.#hash,
    };
  }

  // Counting before doing the work means a handshake that failed part-way cannot be resumed.
  #next(expected: number): void {
    if (this.#messages !== expected) throw new NoiseError("handshake steps are out of order");
    this.#messages += 1;
  }

  #mixHash(data: Uint8Array): void {
    this.#hash = sha256(this.#hash, data);
  }

  #mixKey(material: Uint8Array): void {
    [this.#chainingKey, this.#key] = hkdf(this.#chainingKey, material);
  }

  #mixKeyAndHash(material: Uint8Array): void {
    const [chainingKey, forHash, key] = hkdf(this.#chainingKey, material);
    this.#chainingKey = chainingKey;
    this.#mixHash(forHash);
    this.#key = key;
  }

  #encryptAndHash(plaintext: Uint8Array): Buffer {
    const sealed = this.#cipher.seal(this.#key, ZERO_NONCE, this.#hash, plaintext);
    this.#mixHash(sealed);
    return sealed;
  }

  #decryptAndHash(sealed: Uint8Array): Buffer {
    let plaintext: Buffer;
    try {
      plaintext = this.#cipher.open(this.#key, ZERO_NONCE, this.#hash, sealed);
    } catch {
      throw new NoiseError("the peer does not hold the same key");
    }
    this.#mixHash(sealed);
    return plaintext;
  }
}
