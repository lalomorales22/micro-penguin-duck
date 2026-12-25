// The network link to a stock Microduck: server/duck/* and src/lib/stock-webrtc.ts.
//
// No robot takes part. What stands in for one:
//   - tests/fixtures/duck-link-vectors.json: handshakes and records made by `snow` 0.10.0, the
//     crate the robot's duck-auth is built on, with pinned ephemeral keys;
//   - server/duck/fake-robot.ts, and a peer in this file that speaks the tunnel by hand;
//   - when its binary is there, a small Rust harness that links Pollen's own duck-auth crate,
//     unmodified, and runs upstream's handshake and proxy against this code over real TCP.
//     Those tests are named "interop" and are skipped, with a reason, when the binary is
//     missing. `npm run build-harness` builds it (tests/harness/duck-link); DUCK_LINK_HARNESS
//     names one built somewhere else.
//
// Every code and key in this file is made up.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import type { IncomingMessage } from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Duplex, duplexPair } from "node:stream";
import test from "node:test";
import { WebSocket as WsClient, WebSocketServer } from "ws";
import { type Aead, hasNativeCipher, native, poly1305, portable } from "../server/duck/chacha20poly1305.ts";
import { startFakeRobot } from "../server/duck/fake-robot.ts";
import { JsonRpcLine, RPC, RpcError, RpcTimeout } from "../server/duck/jsonrpc.ts";
import { API_VERSION, connectRobotdSocket, DuckLane, LANE_PORT } from "../server/duck/lane.ts";
import { NoiseError, NoiseHandshake, type NoiseSession } from "../server/duck/noise.ts";
import { acceptSecure, connectSecure, initiateSecure, LinkError } from "../server/duck/secure-stream.ts";
import { formatSetupCode, parseSetupCode, type SetupCode } from "../server/duck/setup-code.ts";
import { admit, closeWhenFlushed, join, openSignalProxy, SIGNAL_PORT } from "../server/duck/signal-proxy.ts";
import { connectStock, type SignalMessage, type SignalStep, StockSignalling } from "../src/lib/stock-webrtc.ts";

const KEY_HEX = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
const CODE_TEXT = `md1:duck-test:${KEY_HEX}`;
const CODE = parseSetupCode(CODE_TEXT);
const OTHER_KEY = parseSetupCode(`md1:duck-test:${"ff".repeat(32)}`);
const OTHER_DUCK = parseSetupCode(`md1:duck-else:${KEY_HEX}`);
const ORIGIN = "http://localhost:5173";
const HOST = "127.0.0.1";
const MIB = 1024 * 1024;

const hex = (text: string): Buffer => Buffer.from(text, "hex");
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// ── helpers ──────────────────────────────────────────────────────────────────

type Defer = (undo: () => unknown) => void;

/** Leave a test out, saying why. Node prints the reason; Bun's node:test only knows the bare `test.skip`. */
function skipped(name: string, reason: string): void {
  if ("Bun" in globalThis) test.skip(`${name} (${reason})`, () => {});
  else test(name, { skip: reason }, () => {});
}

/** A promise that has to settle soon. A test that waits for ever says nothing about what broke. */
function soon<T>(promise: Promise<T>, what: string, ms = 10_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/**
 * A test whose clean-up runs whatever happens, even when the body never finishes, so a failure
 * cannot leave a listener, a socket or a child process behind.
 */
function scenario(name: string, body: (defer: Defer) => Promise<void>, skip?: string | false): void {
  if (skip) return skipped(name, skip);
  test(name, { timeout: 60_000 }, async () => {
    const undo: (() => unknown)[] = [];
    const problems: unknown[] = [];
    const note = (problem: unknown): void => void problems.push(problem);
    let over = false;
    // A body that is still running after its time is up has whatever it sets up taken down at once.
    const defer: Defer = (step) => void (over ? Promise.resolve().then(step).catch(() => {}) : undo.push(step));
    await soon(body(defer), "this test to finish", 30_000).catch(note);
    over = true;
    for (const step of undo.reverse()) {
      await soon(Promise.resolve().then(step), "the clean-up after this test", 5000).catch(note);
    }
    if (problems.length > 0) throw problems[0];
  });
}

async function until(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

async function listen(server: net.Server): Promise<number> {
  server.listen(0, HOST);
  await once(server, "listening");
  return (server.address() as net.AddressInfo).port;
}

/** A TCP server that stops listening, and whose connections are cut, when the test is over. */
function serverFor(defer: Defer, onConnection: (socket: net.Socket) => void = () => {}): net.Server {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket.on("error", () => {}));
    onConnection(socket);
  });
  defer(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return server;
}

/** A TCP connection that is cut when the test is over. */
function dial(defer: Defer, port: number, host: string = HOST): net.Socket {
  const socket = net.connect(port, host).on("error", () => {});
  defer(() => socket.destroy());
  return socket;
}

/**
 * `opening` must fail the way `check` says. Should it succeed after all, what it opened is shut
 * before the test says so: a test that fails must not leave the run unable to finish.
 */
async function fails(
  opening: Promise<{ destroy?(): unknown; close?(): unknown }>,
  check: RegExp | ((error: unknown) => boolean),
  message?: string,
): Promise<void> {
  const shut = opening.then((opened) => void (opened.destroy ? opened.destroy() : opened.close?.()));
  await assert.rejects(shut, check, message);
}

/** Reads a stream in exact amounts, and remembers how it finished. */
class Reader {
  ended = false;
  closed = false;
  error: Error | null = null;
  #chunks: Buffer[] = [];
  #size = 0;
  #wake: () => void = () => {};

  constructor(stream: Duplex) {
    stream.on("data", (chunk: Buffer) => {
      this.#chunks.push(chunk);
      this.#size += chunk.length;
      this.#wake();
    });
    stream.on("end", () => this.#note("ended"));
    stream.on("close", () => this.#note("closed"));
    stream.on("error", (error: Error) => {
      this.error = error;
      this.#wake();
    });
  }

  #note(what: "ended" | "closed"): void {
    this[what] = true;
    this.#wake();
  }

  get waiting(): number {
    return this.#size;
  }

  /** Wait for something to happen on the stream, but not for ever: a hung test says nothing. */
  async #change(wanted: string): Promise<void> {
    if (this.ended || this.closed || this.error) {
      assert.fail(`the stream finished while waiting for ${wanted} (${this.error?.message ?? "no error"})`);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`nothing arrived in 10 s while waiting for ${wanted}`)), 10_000);
      this.#wake = resolve;
    }).finally(() => clearTimeout(timer));
  }

  async take(count: number): Promise<Buffer> {
    while (this.#size < count) await this.#change(`${count} bytes, with ${this.#size} here`);
    const all = Buffer.concat(this.#chunks);
    this.#chunks = all.length > count ? [all.subarray(count)] : [];
    this.#size = all.length - count;
    return all.subarray(0, count);
  }

  async line(): Promise<string> {
    for (;;) {
      const all = Buffer.concat(this.#chunks);
      const newline = all.indexOf(0x0a);
      if (newline >= 0) return (await this.take(newline + 1)).subarray(0, newline).toString();
      await this.#change("the end of a line");
    }
  }
}

/** A TCP server that does what the robot's gateway does: authenticate, then hand over the tunnel. */
async function secureServer(
  defer: Defer,
  code: SetupCode,
  onTunnel: (tunnel: Duplex, socket: net.Socket) => void,
  onRefused: (error: LinkError) => void = () => {},
): Promise<number> {
  return listen(serverFor(defer, (socket) => void acceptSecure(socket, code).then((tunnel) => onTunnel(tunnel, socket), onRefused)));
}

/** Both ends of one authenticated tunnel over real TCP. */
async function pair(defer: Defer, via?: (port: number) => Promise<number>): Promise<{ app: Duplex; robot: Duplex }> {
  let arrived: (tunnel: Duplex) => void = () => {};
  const robotSide = new Promise<Duplex>((resolve) => {
    arrived = resolve;
  });
  const robotPort = await secureServer(defer, CODE, arrived);
  const app = await connectSecure({ host: HOST, port: via ? await via(robotPort) : robotPort, code: CODE });
  defer(() => app.destroy());
  return { app, robot: await soon(robotSide, "the robot's side of the handshake") };
}

/** A relay that remembers every byte it carries each way. */
async function tap(defer: Defer, targetPort: number): Promise<{ port: number; up(): Buffer; down(): Buffer }> {
  const up: Buffer[] = [];
  const down: Buffer[] = [];
  const server = serverFor(defer, (near) => {
    const far = dial(defer, targetPort);
    near.on("data", (chunk: Buffer) => up.push(chunk));
    far.on("data", (chunk: Buffer) => down.push(chunk));
    near.pipe(far);
    far.pipe(near);
  });
  return { port: await listen(server), up: () => Buffer.concat(up), down: () => Buffer.concat(down) };
}

/** The record lengths in a captured direction of the wire. */
function recordSizes(wire: Buffer): number[] {
  const sizes: number[] = [];
  for (let at = 0; at + 2 <= wire.length; at += 2 + sizes[sizes.length - 1]) sizes.push(wire.readUInt16BE(at));
  return sizes;
}

/** Two joined byte streams whose traffic is re-cut into pieces of the sizes `cut` returns. */
function choppedWire(cut: () => number): [Duplex, Duplex] {
  const [near, nearFar] = duplexPair();
  const [far, farFar] = duplexPair();
  const carry = (from: Duplex, to: Duplex): void => {
    let queue: Promise<void> = Promise.resolve();
    from.on("data", (chunk: Buffer) => {
      queue = queue.then(async () => {
        for (let offset = 0; offset < chunk.length; ) {
          const size = Math.max(1, cut());
          to.write(chunk.subarray(offset, offset + size));
          offset += size;
          await new Promise((resolve) => setImmediate(resolve));
        }
      });
    });
    from.on("end", () => {
      queue = queue.then(() => void to.end());
    });
  };
  carry(nearFar, farFar);
  carry(farFar, nearFar);
  return [near, far];
}

const frame = (record: Buffer): Buffer => {
  const header = Buffer.alloc(2);
  header.writeUInt16BE(record.length);
  return Buffer.concat([header, record]);
};

/**
 * The app's side of the tunnel spoken by hand, from duck-auth/src/tcp.rs, so a test can send
 * what the real sender never would. It shares only the Noise code with the implementation.
 */
async function byHand(socket: Duplex, code: SetupCode): Promise<{ session: NoiseSession; send(record: Buffer): void; reads: Reader }> {
  const reads = new Reader(socket);
  const record = async (): Promise<Buffer> => reads.take((await reads.take(2)).readUInt16BE(0));
  const send = (bytes: Buffer): void => void socket.write(frame(bytes));
  const noise = new NoiseHandshake("initiator", {
    psk: code.key,
    prologue: Buffer.from(`microduck-ble-auth-v1:${code.robotId}`),
  });
  send(noise.writeMessage());
  assert.equal(noise.readMessage(await record()).length, 0);
  const session = noise.split();
  send(session.send.encrypt(Buffer.from("microduck client confirmed v1")));
  assert.equal(session.receive.decrypt(await record()).toString(), "microduck robot confirmed v1");
  return { session, send, reads };
}

/** A by-hand app joined in memory to a real `acceptSecure`. */
async function handAndRobot(): Promise<{ hand: Awaited<ReturnType<typeof byHand>>; robot: Duplex; reads: Reader; wire: Duplex }> {
  const [near, far] = duplexPair();
  const accepting = acceptSecure(far, CODE);
  const hand = await byHand(near, CODE);
  const robot = await accepting;
  return { hand, robot, reads: new Reader(robot), wire: near };
}

function isLinkError(reason: LinkError["reason"], says: RegExp): (error: unknown) => boolean {
  return (error) => {
    assert.ok(error instanceof LinkError, `expected a LinkError, got ${String(error)}`);
    assert.equal(error.reason, reason);
    assert.match(error.message, says);
    assert.ok(!error.message.includes(KEY_HEX.slice(0, 12)), "an error message must never carry the key");
    return true;
  };
}

// ── setup codes ──────────────────────────────────────────────────────────────

test("setup code: both written forms are read, and written back the same", () => {
  const bare = parseSetupCode(CODE_TEXT);
  assert.equal(bare.robotId, "duck-test");
  assert.deepEqual([...bare.key], [...Array(32).keys()]);
  assert.equal("serial" in bare, false);
  assert.equal(formatSetupCode(bare), CODE_TEXT);

  // The label's line, with the 18-digit serial in front, pasted with stray whitespace.
  const labelled = parseSetupCode(`  123456789012345678:${CODE_TEXT}\r\n`);
  assert.equal(labelled.serial, "123456789012345678");
  assert.equal(labelled.robotId, "duck-test");
  assert.deepEqual(labelled.key, bare.key);
  assert.equal(formatSetupCode(labelled), `123456789012345678:${CODE_TEXT}`);

  // Capital hex digits are the same key; it is written back in lower case.
  const capitals = parseSetupCode(`md1:Duck_1.A-b:${"AB".repeat(32)}`);
  assert.equal(capitals.robotId, "Duck_1.A-b");
  assert.equal(formatSetupCode(capitals), `md1:Duck_1.A-b:${"ab".repeat(32)}`);
  assert.equal(parseSetupCode(`md1:${"n".repeat(128)}:${KEY_HEX}`).robotId.length, 128);
  // A duck may even be called md1.
  assert.equal(parseSetupCode(`md1:md1:${KEY_HEX}`).robotId, "md1");
});

test("setup code: each wrong shape gets its own sentence, which never repeats the key", () => {
  const wrong: [what: string, text: string, says: RegExp][] = [
    ["nothing at all", "  \n ", /^No setup code was entered\./],
    ["the 6-digit PIN", "482913", /6-digit PIN, not the setup code/],
    ["some other text", "hello there", /^That is not a setup code\./],
    ["a newer kind of code", `md2:duck-test:${KEY_HEX}`, /^That is not a setup code\./],
    ["a capitalised tag", `MD1:duck-test:${KEY_HEX}`, /^That is not a setup code\./],
    ["a space in the middle", `md1:duck-test:${KEY_HEX.slice(0, 30)} ${KEY_HEX.slice(30)}`, /space or a line break in the middle/],
    ["a line break in the middle", `md1:duck-test:\n${KEY_HEX}`, /space or a line break in the middle/],
    ["the key left off", "md1:duck-test", /Part of it is missing\.$/],
    ["an empty key", "md1:duck-test:", /64 characters long, and this one is 0\./],
    ["a key cut short", `md1:duck-test:${KEY_HEX.slice(0, 62)}`, /64 characters long, and this one is 62\./],
    ["a key that runs on", `md1:duck-test:${KEY_HEX}00`, /64 characters long, and this one is 66\./],
    ["a letter that is not hex", `md1:duck-test:${KEY_HEX.slice(0, 63)}O`, /only have the digits 0 to 9 and the letters a to f/],
    ["no duck name", `md1::${KEY_HEX}`, /^The duck's name in the setup code/],
    ["a duck name with a slash", `md1:duck/1:${KEY_HEX}`, /^The duck's name in the setup code/],
    ["a duck name that is too long", `md1:${"n".repeat(129)}:${KEY_HEX}`, /^The duck's name in the setup code/],
    ["an extra part", `${CODE_TEXT}:extra`, /This one has too many parts\.$/],
    ["a serial that is not 18 digits", `12345:${CODE_TEXT}`, /18-digit serial number/],
    ["something else in front", `x:123456789012345678:${CODE_TEXT}`, /Something else is in front of it\.$/],
  ];
  for (const [what, text, says] of wrong) {
    assert.throws(
      () => parseSetupCode(text),
      (error: Error) => {
        assert.match(error.message, says, what);
        assert.match(error.message, /^[A-Z].*\.$/s, `${what}: a whole sentence`);
        assert.ok(!/[0-9a-f]{12}/i.test(error.message), `${what}: the message repeats part of the key`);
        return true;
      },
      what,
    );
  }

  assert.throws(() => formatSetupCode({ robotId: "duck-test", key: new Uint8Array(31) }), /32-byte key/);
  assert.throws(() => formatSetupCode({ robotId: "duck test", key: new Uint8Array(32) }), /duck's name/);
  assert.throws(() => formatSetupCode({ robotId: "duck-test", key: new Uint8Array(32), serial: "12" }), /18 digits/);
});

// ── the cipher ───────────────────────────────────────────────────────────────

const CIPHERS: [name: string, cipher: Aead][] = hasNativeCipher
  ? [["node:crypto", native], ["portable", portable]]
  : [["portable", portable]];

test("chacha20-poly1305: RFC 8439's own vectors", () => {
  // Section 2.5.2.
  assert.equal(
    poly1305(
      hex("85d6be7857556d337f4452fe42d506a80103808afb0db2fd4abff6af4149f51b"),
      Buffer.from("Cryptographic Forum Research Group"),
    ).toString("hex"),
    "a8061dc1305136c6c22b8baf0c0127a9",
  );
  // Section 2.8.2.
  const key = hex("808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f");
  const nonce = hex("070000004041424344454647");
  const associated = hex("50515253c0c1c2c3c4c5c6c7");
  const plaintext = Buffer.from(
    "Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.",
  );
  const sealed =
    "d31a8d34648e60db7b86afbc53ef7ec2a4aded51296e08fea9e2b5a736ee62d63dbea45e8ca9671282fafb69da92728b" +
    "1a71de0a9e060b2905d6a5b67ecd3b3692ddbd7f2d778b8c9803aee328091b58fab324e4fad675945585808b4831d7bc" +
    "3ff4def08e4b7a9de576d26586cec64b6116" +
    "1ae10b594f09e26a7e902ecbd0600691";
  for (const [name, cipher] of CIPHERS) {
    assert.equal(cipher.seal(key, nonce, associated, plaintext).toString("hex"), sealed, name);
    assert.deepEqual(cipher.open(key, nonce, associated, hex(sealed)), plaintext, name);
    const damaged = hex(sealed);
    damaged[damaged.length - 1] ^= 1;
    assert.throws(() => cipher.open(key, nonce, associated, damaged), name);
    assert.throws(() => cipher.open(key, nonce, Buffer.from("other"), hex(sealed)), name);
    assert.throws(() => cipher.open(key, nonce, associated, hex(sealed).subarray(0, 15)), name);
    assert.throws(() => cipher.seal(key.subarray(1), nonce, associated, plaintext), name);
  }
});

const AGREE = "chacha20-poly1305: the portable cipher and node:crypto's agree on every size";
if (!hasNativeCipher) {
  skipped(AGREE, "this runtime's node:crypto has no chacha20-poly1305, so the portable one is all there is");
} else {
  test(AGREE, () => {
    for (const size of [0, 1, 15, 16, 17, 63, 64, 65, 127, 128, 129, 1000, 4096, 16368, 65519]) {
      const key = randomBytes(32);
      const nonce = randomBytes(12);
      const associated = randomBytes(size % 41);
      const plaintext = randomBytes(size);
      const sealed = native.seal(key, nonce, associated, plaintext);
      assert.ok(portable.seal(key, nonce, associated, plaintext).equals(sealed), `sealing ${size} bytes`);
      assert.ok(portable.open(key, nonce, associated, sealed).equals(plaintext), `opening ${size} bytes`);
      sealed[Math.floor(Math.random() * sealed.length)] ^= 0x10;
      assert.throws(() => portable.open(key, nonce, associated, sealed), `a damaged ${size} bytes`);
      assert.throws(() => native.open(key, nonce, associated, sealed), `a damaged ${size} bytes`);
    }
  });
}

// ── Noise ────────────────────────────────────────────────────────────────────

interface Vector {
  name: string;
  psk: string;
  robotId: string;
  initiatorEphemeral: string;
  responderEphemeral: string;
  message1: string;
  message2: string;
  handshakeHash: string;
  records: { from: "initiator" | "responder"; plaintext: string; ciphertext: string }[];
}

const VECTORS_FILE = new URL("./fixtures/duck-link-vectors.json", import.meta.url);
const VECTORS: Vector[] = JSON.parse(fs.readFileSync(VECTORS_FILE, "utf8"));
const prologueFor = (robotId: string): Buffer => Buffer.from(`microduck-ble-auth-v1:${robotId}`);

test("noise: every byte matches the robot's snow 0.10.0, with either cipher", () => {
  assert.equal(VECTORS.length, 2);
  for (const [cipherName, cipher] of CIPHERS) {
    for (const vector of VECTORS) {
      const label = `${cipherName}, ${vector.name}`;
      const shared = { psk: hex(vector.psk), prologue: prologueFor(vector.robotId), cipher };
      const app = new NoiseHandshake("initiator", { ...shared, ephemeralPrivateKey: hex(vector.initiatorEphemeral) });
      const robot = new NoiseHandshake("responder", { ...shared, ephemeralPrivateKey: hex(vector.responderEphemeral) });

      const first = app.writeMessage();
      assert.equal(first.toString("hex"), vector.message1, `${label}: message 1`);
      assert.equal(first.length, 48);
      assert.equal(robot.readMessage(hex(vector.message1)).length, 0);
      const second = robot.writeMessage();
      assert.equal(second.toString("hex"), vector.message2, `${label}: message 2`);
      assert.equal(second.length, 48);
      assert.equal(app.readMessage(hex(vector.message2)).length, 0);

      const appSide = app.split();
      const robotSide = robot.split();
      assert.equal(appSide.handshakeHash.toString("hex"), vector.handshakeHash, `${label}: handshake hash`);
      assert.equal(robotSide.handshakeHash.toString("hex"), vector.handshakeHash, `${label}: handshake hash`);

      // The first two records are the confirmations (45 and 44 bytes), then data each way.
      assert.equal(Buffer.from(vector.records[0].plaintext, "hex").toString(), "microduck client confirmed v1");
      assert.equal(Buffer.from(vector.records[1].plaintext, "hex").toString(), "microduck robot confirmed v1");
      assert.deepEqual(vector.records.slice(0, 2).map((record) => record.ciphertext.length / 2), [45, 44]);
      for (const [index, record] of vector.records.entries()) {
        const [sender, receiver] = record.from === "initiator" ? [appSide, robotSide] : [robotSide, appSide];
        assert.equal(sender.send.encrypt(hex(record.plaintext)).toString("hex"), record.ciphertext, `${label}: record ${index}`);
        assert.equal(receiver.receive.decrypt(hex(record.ciphertext)).toString("hex"), record.plaintext, `${label}: record ${index}`);
      }
    }
  }
});

test("noise: another key, another duck name or one changed bit is refused", () => {
  const good = { psk: CODE.key, prologue: prologueFor("duck-test") };
  const start = (): { app: NoiseHandshake; first: Buffer } => {
    const app = new NoiseHandshake("initiator", good);
    return { app, first: app.writeMessage() };
  };

  assert.throws(() => new NoiseHandshake("responder", { ...good, psk: OTHER_KEY.key }).readMessage(start().first), NoiseError);
  assert.throws(
    () => new NoiseHandshake("responder", { ...good, prologue: prologueFor("duck-else") }).readMessage(start().first),
    NoiseError,
  );
  assert.throws(() => new NoiseHandshake("responder", { ...good, psk: new Uint8Array(31) }), NoiseError);

  // Any single bit of either message.
  for (let bit = 0; bit < 48 * 8; bit += 7) {
    const { app, first } = start();
    const damagedFirst = Buffer.from(first);
    damagedFirst[bit >> 3] ^= 1 << (bit & 7);
    assert.throws(() => new NoiseHandshake("responder", good).readMessage(damagedFirst), NoiseError, `message 1, bit ${bit}`);

    const robot = new NoiseHandshake("responder", good);
    robot.readMessage(first);
    const damagedSecond = robot.writeMessage();
    damagedSecond[bit >> 3] ^= 1 << (bit & 7);
    assert.throws(() => app.readMessage(damagedSecond), NoiseError, `message 2, bit ${bit}`);
  }

  // A key exchange value that would give an all-zero secret is an error, not a crash.
  assert.throws(() => start().app.readMessage(Buffer.alloc(48)), NoiseError);
  // Wrong lengths.
  assert.throws(() => start().app.readMessage(Buffer.alloc(47)), NoiseError);
  assert.throws(() => new NoiseHandshake("responder", good).readMessage(Buffer.alloc(0)), NoiseError);
});

test("noise: steps out of order, replays and reordering are refused", () => {
  const options = { psk: CODE.key, prologue: prologueFor("duck-test") };
  assert.throws(() => new NoiseHandshake("initiator", options).readMessage(Buffer.alloc(48)), /out of order/);
  assert.throws(() => new NoiseHandshake("responder", options).writeMessage(), /out of order/);
  assert.throws(() => new NoiseHandshake("initiator", options).split(), /out of order/);

  const app = new NoiseHandshake("initiator", options);
  const robot = new NoiseHandshake("responder", options);
  const first = app.writeMessage();
  assert.throws(() => app.writeMessage(), /out of order/);
  robot.readMessage(first);
  const second = robot.writeMessage();
  // A handshake that has failed once stays failed, even for the right message.
  assert.throws(() => app.readMessage(Buffer.concat([second.subarray(0, 47), Buffer.of(second[47] ^ 1)])), NoiseError);
  assert.throws(() => app.readMessage(second), /out of order/);

  const again = new NoiseHandshake("initiator", options);
  const responder = new NoiseHandshake("responder", options);
  responder.readMessage(again.writeMessage());
  again.readMessage(responder.writeMessage());
  const [appSide, robotSide] = [again.split(), responder.split()];
  const one = appSide.send.encrypt(Buffer.from("one"));
  const two = appSide.send.encrypt(Buffer.from("two"));
  // Out of order fails and counts nothing; in order then works; a replay fails.
  assert.throws(() => robotSide.receive.decrypt(two), NoiseError);
  assert.equal(robotSide.receive.decrypt(one).toString(), "one");
  assert.throws(() => robotSide.receive.decrypt(one), NoiseError);
  assert.equal(robotSide.receive.decrypt(two).toString(), "two");
  // The two directions use different keys.
  assert.throws(() => appSide.receive.decrypt(appSide.send.encrypt(Buffer.from("echo"))), NoiseError);
  assert.equal(appSide.send.encrypt(Buffer.alloc(0)).length, 16);
  assert.throws(() => appSide.send.encrypt(Buffer.alloc(65520)), /too long/);
});

// ── the secure stream ────────────────────────────────────────────────────────

scenario("secure stream: four messages, then bytes both ways over TCP", async (defer) => {
  const wires: { up(): Buffer; down(): Buffer }[] = [];
  const { app, robot } = await pair(defer, async (port) => {
    const wire = await tap(defer, port);
    wires.push(wire);
    return wire.port;
  });
  const [appReads, robotReads] = [new Reader(app), new Reader(robot)];
  // Nothing but the handshake has crossed: two records each way, of the sizes upstream's are.
  assert.deepEqual(recordSizes(wires[0].up()), [48, 45]);
  assert.deepEqual(recordSizes(wires[0].down()), [48, 44]);

  app.write("quack?");
  assert.equal((await robotReads.take(6)).toString(), "quack?");
  robot.write("QUACK!");
  assert.equal((await appReads.take(6)).toString(), "QUACK!");
  assert.deepEqual(recordSizes(wires[0].up()).slice(2), [6 + 16]);
  // The plaintext is nowhere on the wire.
  assert.ok(!wires[0].up().includes("quack?") && !wires[0].down().includes("QUACK!"));
});

scenario("secure stream: a megabyte each way at once, in records of at most 4096 bytes", async (defer) => {
  const wires: { up(): Buffer; down(): Buffer }[] = [];
  const { app, robot } = await pair(defer, async (port) => {
    const wire = await tap(defer, port);
    wires.push(wire);
    return wire.port;
  });
  const [appReads, robotReads] = [new Reader(app), new Reader(robot)];
  const up = randomBytes(MIB + 123);
  const down = randomBytes(MIB + 4321);
  app.write(up);
  robot.write(down.subarray(0, 70_000));
  robot.write(down.subarray(70_000));
  const [gotUp, gotDown] = await Promise.all([robotReads.take(up.length), appReads.take(down.length)]);
  assert.ok(gotUp.equals(up), "app to robot");
  assert.ok(gotDown.equals(down), "robot to app");

  for (const [what, wire, payload] of [["up", wires[0].up(), up], ["down", wires[0].down(), down]] as const) {
    const data = recordSizes(wire).slice(2);
    assert.ok(data.every((size) => size > 16 && size <= 4096 + 16), `${what}: every record holds 1 to 4096 bytes`);
    assert.equal(data.reduce((sum, size) => sum + size - 16, 0), payload.length, `${what}: nothing added or lost`);
    assert.ok(data.filter((size) => size === 4096 + 16).length >= Math.floor(payload.length / 4096) - 1, `${what}: full records`);
  }
});

scenario("secure stream: the wire may be cut anywhere, down to single bytes", async (defer) => {
  let seed = 20261224;
  const random = (): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const cases: [what: string, cut: () => number, size: number][] = [
    ["one byte at a time", () => 1, 2500],
    ["random pieces up to 20000 bytes", () => 1 + Math.floor(random() * 20000), 400_000],
    ["three bytes at a time", () => 3, 5000],
  ];
  for (const [what, cut, size] of cases) {
    const [near, far] = choppedWire(cut);
    const [app, robot] = await Promise.all([initiateSecure(near, CODE), acceptSecure(far, CODE)]);
    defer(() => {
      app.destroy();
      robot.destroy();
    });
    const [appReads, robotReads] = [new Reader(app), new Reader(robot)];
    const up = randomBytes(size);
    const down = randomBytes(size + 1);
    app.write(up);
    robot.write(down);
    const [gotUp, gotDown] = await Promise.all([robotReads.take(up.length), appReads.take(down.length)]);
    assert.ok(gotUp.equals(up) && gotDown.equals(down), what);
  }
});

scenario("secure stream: reads every legal record size, including upstream's largest", async (defer) => {
  const { hand, robot, reads } = await handAndRobot();
  defer(() => robot.destroy());
  // Upstream seals whole request heads as one record of up to 16 KiB (tcp.rs:14, console.rs:261-266).
  const largest = randomBytes(16 * 1024 - 16);
  hand.send(hand.session.send.encrypt(Buffer.alloc(0))); // legal, and carries nothing
  hand.send(hand.session.send.encrypt(Buffer.from("a")));
  hand.send(hand.session.send.encrypt(largest));
  hand.send(hand.session.send.encrypt(Buffer.from("z")));
  assert.equal((await reads.take(1)).toString(), "a");
  assert.ok((await reads.take(largest.length)).equals(largest));
  assert.equal((await reads.take(1)).toString(), "z");

  // And what it writes, a by-hand reader can open.
  robot.write("to the hand");
  const sealed = await hand.reads.take((await hand.reads.take(2)).readUInt16BE(0));
  assert.equal(hand.session.receive.decrypt(sealed).toString(), "to the hand");

  // A robot that speaks first: its confirmation and its first data arrive as one piece, and the
  // data is not lost with the handshake.
  const [mine, other] = duplexPair();
  const fromApp = new Reader(mine);
  const record = async (): Promise<Buffer> => fromApp.take((await fromApp.take(2)).readUInt16BE(0));
  const opening = initiateSecure(other, CODE);
  const noise = new NoiseHandshake("responder", { psk: CODE.key, prologue: prologueFor(CODE.robotId) });
  noise.readMessage(await record());
  mine.write(frame(noise.writeMessage()));
  const session = noise.split();
  assert.equal(session.receive.decrypt(await record()).toString(), "microduck client confirmed v1");
  mine.write(
    Buffer.concat([
      frame(session.send.encrypt(Buffer.from("microduck robot confirmed v1"))),
      frame(session.send.encrypt(Buffer.from("already talking"))),
    ]),
  );
  const app = await opening;
  defer(() => app.destroy());
  assert.equal((await new Reader(app).take(15)).toString(), "already talking");
});

scenario("secure stream: an illegal, damaged, replayed or unfinished record ends the session", async () => {
  const cases: [what: string, reason: LinkError["reason"], says: RegExp, misbehave: (peer: Awaited<ReturnType<typeof handAndRobot>>) => void][] = [
    ["a record one byte over 16 KiB", "protocol", /not the duck's secure protocol/, ({ wire }) => {
      const header = Buffer.alloc(2);
      header.writeUInt16BE(16 * 1024 + 1);
      wire.write(header);
    }],
    ["a record of length zero", "protocol", /not the duck's secure protocol/, ({ wire }) => void wire.write(Buffer.alloc(2))],
    ["a damaged record", "protocol", /failed its integrity check/, ({ hand }) => {
      const sealed = hand.session.send.encrypt(Buffer.from("spoiled"));
      sealed[3] ^= 0x80;
      hand.send(sealed);
    }],
    ["a replayed record", "protocol", /failed its integrity check/, ({ hand }) => {
      const sealed = hand.session.send.encrypt(Buffer.from("twice"));
      hand.send(sealed);
      hand.send(sealed);
    }],
    ["a record cut off by the end of the connection", "closed", /cut off in the middle of a message/, ({ hand, wire }) => {
      wire.write(frame(hand.session.send.encrypt(Buffer.from("unfinished"))).subarray(0, 9));
      wire.end();
    }],
  ];
  for (const [what, reason, says, misbehave] of cases) {
    const peer = await handAndRobot();
    misbehave(peer);
    await until(() => peer.reads.closed, `${what}: the stream to close`);
    assert.ok(isLinkError(reason, says)(peer.reads.error), what);
    assert.equal(peer.reads.ended, false, `${what}: not a clean end`);
    assert.ok(peer.robot.destroyed);
  }
});

scenario("secure stream: a reader that stops makes the writer wait, and nothing is lost", async (defer) => {
  const [near, far] = duplexPair();
  const [app, robot] = await Promise.all([initiateSecure(near, CODE), acceptSecure(far, CODE)]);
  defer(() => {
    app.destroy();
    robot.destroy();
  });
  const payload = randomBytes(4 * MIB);
  let wrote = true;
  for (let offset = 0; offset < payload.length; offset += 64 * 1024) {
    wrote = app.write(payload.subarray(offset, offset + 64 * 1024));
  }
  await sleep(100);
  // Nobody is reading the robot's side: almost all of it is still with the writer, who was told.
  assert.equal(wrote, false);
  assert.ok(app.writableLength > 3 * MIB, `the writer holds ${app.writableLength} bytes`);
  assert.ok(robot.readableLength < MIB / 2, `the unread side holds ${robot.readableLength} bytes`);

  const drained = once(app, "drain");
  const got = await new Reader(robot).take(payload.length);
  assert.ok(got.equals(payload));
  await drained;
  assert.equal(app.writableLength, 0);
});

scenario("secure stream: a wrong key or duck name is refused in silence, and the caller is told why", async (defer) => {
  for (const [what, wrong] of [["another key", OTHER_KEY], ["another duck's name", OTHER_DUCK]] as const) {
    const refused: LinkError[] = [];
    let opened = 0;
    const port = await secureServer(defer, CODE, () => void (opened += 1), (error) => refused.push(error));
    await fails(
      connectSecure({ host: HOST, port, code: wrong }),
      isLinkError("wrong-code", /closed the connection instead of accepting this setup code/),
      what,
    );
    await until(() => refused.length === 1, `${what}: the robot's side to give up`);
    assert.ok(isLinkError("wrong-code", /does not hold this duck's setup code/)(refused[0]));
    assert.equal(opened, 0);
  }

  // What the caller sees on the wire: not one byte, then the connection closing
  // (duck-gateway/src/main.rs:112, 142-155).
  const port = await secureServer(defer, CODE, () => {});
  const raw = dial(defer, port);
  const reads = new Reader(raw);
  raw.write(frame(new NoiseHandshake("initiator", { psk: OTHER_KEY.key, prologue: prologueFor("duck-test") }).writeMessage()));
  await until(() => reads.closed, "the robot's side to hang up");
  assert.equal(reads.waiting, 0);
});

scenario("secure stream: the right key does not excuse a handshake that breaks duck-auth's rules", async () => {
  const keyed = { psk: CODE.key, prologue: prologueFor(CODE.robotId) };
  // The far end of a wire, worked by hand.
  const wire = (): { other: Duplex; reads: Reader; send(record: Buffer): void; record(): Promise<Buffer> } => {
    const [mine, other] = duplexPair();
    const reads = new Reader(mine);
    return {
      other,
      reads,
      send: (record) => void mine.write(frame(record)),
      record: async () => reads.take((await reads.take(2)).readUInt16BE(0)),
    };
  };
  const refusedByRobot = isLinkError("wrong-code", /does not hold this duck's setup code/);
  const refusedByApp = isLinkError("wrong-code", /closed the connection instead of accepting this setup code/);

  // A handshake message may carry nothing (duck-auth/src/lib.rs:92-99). Message 1 with a payload:
  {
    const { other, reads, send } = wire();
    const outcome = assert.rejects(acceptSecure(other, CODE), refusedByRobot);
    send(new NoiseHandshake("initiator", keyed).writeMessage(Buffer.from("extra")));
    await outcome;
    await sleep(20);
    assert.equal(reads.waiting, 0, "the robot's side answers nothing");
    assert.ok(other.destroyed);
  }
  // Message 2 with a payload:
  {
    const { other, reads, send, record } = wire();
    const outcome = assert.rejects(initiateSecure(other, CODE), refusedByApp);
    const robot = new NoiseHandshake("responder", keyed);
    robot.readMessage(await record());
    send(robot.writeMessage(Buffer.from("extra")));
    await outcome;
    await sleep(20);
    assert.equal(reads.waiting, 0, "the app's side sends no confirmation after it");
  }
  // The app's confirmation must be the app's (lib.rs:167-173). Sealed properly, worded wrongly:
  {
    const { other, reads, send, record } = wire();
    const outcome = assert.rejects(acceptSecure(other, CODE), refusedByRobot);
    const app = new NoiseHandshake("initiator", keyed);
    send(app.writeMessage());
    app.readMessage(await record());
    send(app.split().send.encrypt(Buffer.from("microduck client confirmed v2")));
    await outcome;
    await sleep(20);
    assert.equal(reads.waiting, 0, "the robot's side does not confirm in return");
  }
  // And the robot's must be the robot's (lib.rs:146-151): the app's own words back will not do.
  {
    const { other, send, record } = wire();
    const outcome = assert.rejects(initiateSecure(other, CODE), refusedByApp);
    const robot = new NoiseHandshake("responder", keyed);
    robot.readMessage(await record());
    send(robot.writeMessage());
    const session = robot.split();
    assert.equal(session.receive.decrypt(await record()).toString(), "microduck client confirmed v1");
    send(session.send.encrypt(Buffer.from("microduck client confirmed v1")));
    await outcome;
    assert.ok(other.destroyed);
  }
});

scenario("secure stream: silence, a closed port and a stranger each get their own error", async (defer) => {
  // A listener that accepts, reads, and never says anything.
  const quiet: net.Socket[] = [];
  const mute = serverFor(defer, (socket) => void quiet.push(socket.resume()));
  const started = Date.now();
  await fails(
    connectSecure({ host: HOST, port: await listen(mute), code: CODE, timeoutMs: 150 }),
    isLinkError("timeout", /accepted the connection but did not finish the secure handshake in time/),
  );
  assert.ok(Date.now() - started < 2000);
  await until(() => quiet.length === 1 && quiet[0].destroyed, "the caller to hang up after its timeout");

  // The robot's side waiting on a caller that says nothing.
  const [, far] = duplexPair();
  await assert.rejects(acceptSecure(far, CODE, { timeoutMs: 80 }), isLinkError("timeout", /did not finish the secure handshake in time/));
  assert.ok(far.destroyed);

  // Nothing listening.
  const gone = serverFor(defer);
  const port = await listen(gone);
  gone.close();
  await once(gone, "close");
  await fails(connectSecure({ host: HOST, port, code: CODE }), isLinkError("unreachable", /refused the connection/));

  // Something that is not a duck.
  const web = serverFor(defer, (socket) => void socket.end("HTTP/1.1 400 Bad Request\r\n\r\n"));
  await fails(
    connectSecure({ host: HOST, port: await listen(web), code: CODE }),
    isLinkError("protocol", /not the duck's secure protocol/),
  );
});

scenario("secure stream: ending or breaking a session leaves nothing attached to the socket", async (defer) => {
  const server = serverFor(defer);
  const port = await listen(server);
  const counted = ["data", "end", "close", "error"];

  for (const how of ["the app says goodbye", "the app vanishes", "the robot vanishes"]) {
    const arriving = once(server, "connection");
    const connecting = connectSecure({ host: HOST, port, code: CODE });
    const [socket] = (await arriving) as [net.Socket];
    const before = counted.map((event) => socket.listenerCount(event));
    const [app, robot] = await Promise.all([connecting, acceptSecure(socket, CODE)]);
    defer(() => app.destroy());
    const [appReads, robotReads] = [new Reader(app), new Reader(robot)];

    if (how === "the app says goodbye") {
      app.end("last words");
      assert.equal((await robotReads.take(10)).toString(), "last words");
    } else if (how === "the app vanishes") {
      app.destroy();
    } else {
      robot.destroy();
    }
    await until(() => appReads.closed && robotReads.closed && socket.destroyed, `${how}: both ends to close`);
    assert.equal(appReads.error, null, how);
    assert.equal(robotReads.error, null, how);
    if (how === "the app says goodbye") assert.ok(appReads.ended && robotReads.ended, "a goodbye is a clean end on both sides");
    const after = counted.map((event) => socket.listenerCount(event));
    // One error listener stays on purpose, so a late socket error cannot become an uncaught one.
    assert.deepEqual(after, [before[0], before[1], before[2], before[3] + 1], how);
  }
});

// ── JSON-RPC ─────────────────────────────────────────────────────────────────

/** A JsonRpcLine and the far end of its stream, which hangs up when hung up on. */
function rpcPair(defer: Defer, options?: ConstructorParameters<typeof JsonRpcLine>[1]): { rpc: JsonRpcLine; far: Duplex; reads: Reader } {
  const [mine, far] = duplexPair();
  const rpc = new JsonRpcLine(mine, options);
  far.on("end", () => far.end());
  defer(() => {
    rpc.close();
    far.destroy();
  });
  return { rpc, far, reads: new Reader(far) };
}

scenario("json-rpc: ids count from 1, params are always sent, replies are matched in any order", async (defer) => {
  const { rpc, far, reads } = rpcPair(defer);
  const info = rpc.call("system.info");
  const head = rpc.call("robot.head", { yaw: 0.25 });
  const video = rpc.call("media.video", undefined);
  assert.equal(await reads.line(), '{"jsonrpc":"2.0","id":1,"method":"system.info","params":{}}');
  assert.equal(await reads.line(), '{"jsonrpc":"2.0","id":2,"method":"robot.head","params":{"yaw":0.25}}');
  assert.equal(await reads.line(), '{"jsonrpc":"2.0","id":3,"method":"media.video","params":{}}');

  far.write('{"jsonrpc":"2.0","id":3,"result":{"rotation":90}}\n{"jsonrpc":"2.0","id":1,"result":null}\n');
  far.write('{"jsonrpc":"2.0","id":2,"error":{"code":14,"message":"robot.head is not allowed here","data":{"door":"lane"}}}\n');
  assert.deepEqual(await video, { rotation: 90 });
  assert.equal(await info, null);
  await assert.rejects(head, (error: unknown) => {
    assert.ok(error instanceof RpcError && error instanceof Error);
    assert.equal(error.code, RPC.PERMISSION_DENIED);
    assert.equal(error.message, "robot.head is not allowed here");
    assert.deepEqual(error.data, { door: "lane" });
    return true;
  });

  // An error reply that is not shaped like one is still an error.
  const odd = rpc.call("odd");
  far.write('{"jsonrpc":"2.0","id":4,"error":"nope"}\n');
  await assert.rejects(odd, (error: unknown) => error instanceof RpcError && error.code === RPC.INTERNAL_ERROR && error.data === "nope");
  assert.equal(rpc.ignoredLines, 0);
  assert.equal(rpc.unmatchedReplies, 0);
});

scenario("json-rpc: a call that is not answered times out, and its late answer is set aside", async (defer) => {
  const { rpc, far, reads } = rpcPair(defer);
  const started = Date.now();
  await assert.rejects(rpc.call("robot.sit", {}, 60), (error: unknown) => {
    assert.ok(error instanceof RpcTimeout);
    assert.equal(error.method, "robot.sit");
    assert.match(error.message, /No answer to robot\.sit within 0\.1 s\./);
    return true;
  });
  assert.ok(Date.now() - started < 1500);
  await reads.line();
  far.write('{"jsonrpc":"2.0","id":1,"result":true}\n{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"parse error"}}\n');
  await until(() => rpc.unmatchedReplies === 2, "the late reply and the id-less one to be counted");
  // The next call is unaffected, and takes the default time allowed from the options.
  const next = rpc.call("robot.stand");
  assert.equal(await reads.line(), '{"jsonrpc":"2.0","id":2,"method":"robot.stand","params":{}}');
  far.write('{"jsonrpc":"2.0","id":2,"result":"up"}\n');
  assert.equal(await next, "up");

  const brief = rpcPair(defer, { callTimeoutMs: 40 });
  await assert.rejects(brief.rpc.call("anything"), RpcTimeout);
});

scenario("json-rpc: closing rejects what is waiting, from either end, and says so afterwards", async (defer) => {
  const ours = rpcPair(defer);
  const waiting = ours.rpc.call("robot.stand");
  ours.rpc.notify("robot.stop");
  ours.rpc.close();
  await assert.rejects(waiting, /The connection closed before robot\.stand was answered\./);
  await ours.rpc.closed;
  // What was written before closing still went out.
  assert.equal(await ours.reads.line(), '{"jsonrpc":"2.0","id":1,"method":"robot.stand","params":{}}');
  assert.equal(await ours.reads.line(), '{"jsonrpc":"2.0","method":"robot.stop","params":{}}');
  await assert.rejects(ours.rpc.call("system.info"), /Cannot call system\.info: the connection is closed\./);
  assert.equal(ours.rpc.notify("robot.stop"), false);
  ours.rpc.close();

  // The other end hangs up.
  const theirs = rpcPair(defer);
  const pending = theirs.rpc.call("robot.sit");
  await theirs.reads.line();
  theirs.far.end();
  await assert.rejects(pending, /closed before robot\.sit was answered/);
  await theirs.rpc.closed;
  assert.equal(theirs.rpc.closeError, null);

  // An other end that never hangs up in return is cut off after a moment.
  const [mine, far] = duplexPair();
  defer(() => far.destroy());
  const stubborn = new JsonRpcLine(mine);
  far.resume();
  const unanswered = stubborn.call("robot.sit");
  const started = Date.now();
  stubborn.close();
  await assert.rejects(unanswered, /closed before robot\.sit was answered/);
  assert.ok(Date.now() - started < 500, "a waiting call is told at once, not when the other end is given up on");
  await stubborn.closed;
  assert.ok(Date.now() - started >= 900 && Date.now() - started < 4000, `took ${Date.now() - started} ms`);
  assert.ok(mine.destroyed);
  assert.deepEqual(["data", "end", "error", "close"].map((event) => mine.listenerCount(event)), [0, 0, 0, 0]);
});

scenario("json-rpc: what the other end says unasked is heard, in order", async (defer) => {
  const { rpc, far, reads } = rpcPair(defer);
  const heard: unknown[] = [];
  const stop = rpc.onNotification((method, params) => heard.push([method, params]));
  const second: string[] = [];
  rpc.onNotification((method) => second.push(method));

  assert.equal(rpc.notify("robot.move", { vx: 0.1, vy: 0, vyaw: 0 }), true);
  assert.equal(rpc.notify("robot.stop"), true);
  assert.equal(await reads.line(), '{"jsonrpc":"2.0","method":"robot.move","params":{"vx":0.1,"vy":0,"vyaw":0}}');
  assert.equal(await reads.line(), '{"jsonrpc":"2.0","method":"robot.stop","params":{}}');

  far.write('{"jsonrpc":"2.0","method":"robot.state","params":{"battery":0.8}}\n{"jsonrpc":"2.0","method":"robot.fell"}\n');
  await until(() => heard.length === 2, "two notifications");
  assert.deepEqual(heard, [["robot.state", { battery: 0.8 }], ["robot.fell", undefined]]);
  stop();
  far.write('{"jsonrpc":"2.0","method":"robot.state","params":{"battery":0.7}}\n');
  await until(() => second.length === 3, "the third notification");
  assert.equal(heard.length, 2, "a listener that stopped hears no more");

  // A listener that throws ends the connection, which says why, on any kind of stream.
  const fragile = rpcPair(defer);
  fragile.rpc.onNotification(() => {
    throw new Error("the listener broke");
  });
  const unanswered = fragile.rpc.call("robot.sit");
  fragile.far.write('{"jsonrpc":"2.0","method":"robot.fell"}\n{"jsonrpc":"2.0","id":1,"result":null}\n');
  await assert.rejects(unanswered, (error: Error) => {
    assert.match(error.message, /closed before robot\.sit was answered/);
    assert.equal((error.cause as Error).message, "the listener broke");
    return true;
  });
  await fragile.rpc.closed;
  assert.equal(fragile.rpc.closeError?.message, "the listener broke");
});

scenario("json-rpc: lines arrive in any pieces; junk and over-long lines are counted and skipped", async (defer) => {
  const { rpc, far } = rpcPair(defer);
  const heard: unknown[] = [];
  rpc.onNotification((method, params) => heard.push([method, params]));

  const text =
    '{"jsonrpc":"2.0","method":"robot.state","params":{"mood":"hé 🦆"}}\r\n' +
    "\n\r\n" +
    "this is not json\n" +
    "[1,2,3]\n" +
    '"just a string"\n' +
    '{"jsonrpc":"2.0","method":"robot.fell","params":null}\n';
  // One byte at a time, which also splits the accented letter and the duck.
  for (const byte of Buffer.from(text)) far.write(Buffer.of(byte));
  await until(() => heard.length === 2, "both notifications");
  assert.deepEqual(heard, [["robot.state", { mood: "hé 🦆" }], ["robot.fell", null]]);
  assert.equal(rpc.ignoredLines, 3);

  // A reply line may be 64 KiB (duck-ble/src/framing.rs:41); one byte more is skipped.
  const line = (bytes: number): string => {
    const empty = '{"jsonrpc":"2.0","method":"blob","params":""}';
    return empty.replace('""', `"${"x".repeat(bytes - empty.length)}"`);
  };
  assert.equal(Buffer.byteLength(line(64 * 1024)), 64 * 1024);
  far.write(`${line(64 * 1024)}\n`);
  await until(() => heard.length === 3, "the longest legal line");
  far.write(`${line(64 * 1024 + 1)}\n{"jsonrpc":"2.0","method":"after"}\n`);
  await until(() => heard.length === 4, "the line after the over-long one");
  assert.deepEqual(heard[3], ["after", undefined]);
  assert.equal(rpc.ignoredLines, 4);
  // An endless line is dropped as it comes, and the stream recovers at its newline.
  for (let i = 0; i < 40; i++) far.write("y".repeat(8192));
  far.write('\n{"jsonrpc":"2.0","method":"recovered"}\n');
  await until(() => heard.length === 5, "the line after the endless one");
  assert.equal(rpc.ignoredLines, 5);
});

scenario("json-rpc: a request the other end would refuse for its size is never sent", async (defer) => {
  const { rpc, reads } = rpcPair(defer, { maxRequestBytes: 120 });
  await assert.rejects(rpc.call("config.set", { text: "z".repeat(200) }), /is \d+ bytes long and the other end accepts at most 120\./);
  assert.throws(() => rpc.notify("config.set", { text: "z".repeat(200) }), /at most 120/);
  void rpc.call("small").catch(() => {});
  // The refused call used up id 1 and wrote nothing.
  assert.equal(await reads.line(), '{"jsonrpc":"2.0","id":2,"method":"small","params":{}}');
});

// ── the lane, against the fake robot ─────────────────────────────────────────

scenario("lane: opens with the app's greeting, then calls reach the handler and come back", async (defer) => {
  assert.equal(LANE_PORT, 9444);
  const seen: [string, unknown][] = [];
  const robot = await startFakeRobot({
    code: CODE,
    handler: async (method, params) => {
      seen.push([method, params]);
      if (method === "hello") return { api_version: 79, daemon_version: "0.25.1", revision: null };
      if (method === "slow") return sleep(80).then(() => "slow done");
      if (method === "fast") return "fast done";
      if (method === "nothing") return undefined;
      if (method === "robot.move") throw new RpcError(RPC.PERMISSION_DENIED, "robot.move is not allowed on this door", { door: "lane" });
      if (method === "broken") throw new Error("the handler fell over");
      throw new RpcError(RPC.METHOD_NOT_FOUND, `no such method: ${method}`);
    },
  });
  defer(() => robot.close());
  const lane = await DuckLane.connect({ host: HOST, port: robot.lanePort, code: CODE });
  defer(() => lane.close());
  assert.ok(lane instanceof JsonRpcLine);

  // The opening call: the version and nothing else, as microduck-app's session.rs:671-677 sends it.
  assert.equal(API_VERSION, 79);
  assert.deepEqual(seen, [["hello", { api_version: 79 }]]);
  assert.deepEqual(lane.greeting, { api_version: 79, daemon_version: "0.25.1", revision: null });
  assert.equal(lane.greetingError, null);

  const order: string[] = [];
  const [slow, fast] = await Promise.all([
    lane.call("slow").then((result) => (order.push("slow"), result)),
    lane.call("fast", { n: 1 }).then((result) => (order.push("fast"), result)),
  ]);
  assert.deepEqual([slow, fast, order], ["slow done", "fast done", ["fast", "slow"]]);
  assert.deepEqual(seen.slice(1), [["slow", {}], ["fast", { n: 1 }]]);
  assert.equal(await lane.call("nothing"), null);

  await assert.rejects(lane.call("robot.move", { vx: 1 }), (error: unknown) => {
    assert.ok(error instanceof RpcError);
    assert.deepEqual([error.code, error.message, error.data], [14, "robot.move is not allowed on this door", { door: "lane" }]);
    return true;
  });
  await assert.rejects(lane.call("broken"), (error: unknown) => error instanceof RpcError && error.code === -32603 && error.message === "the handler fell over");
  await assert.rejects(lane.call("robot.dance"), (error: unknown) => error instanceof RpcError && error.code === -32601);
  assert.equal(lane.unmatchedReplies + lane.ignoredLines, 0);
});

scenario("lane: the greeting is optional, may be refused, and must be answered", async (defer) => {
  const seen: string[] = [];
  const robot = await startFakeRobot({
    code: CODE,
    handler: (method) => {
      seen.push(method);
      if (method !== "hello") return "ok";
      throw new RpcError(RPC.PROTOCOL_MISMATCH, "this robot speaks API v60");
    },
  });
  defer(() => robot.close());

  // Exactly what the official lane clients do on opening: nothing.
  const silent = await DuckLane.connect({ host: HOST, port: robot.lanePort, code: CODE, hello: false });
  defer(() => silent.close());
  assert.equal(await silent.call("system.info"), "ok");
  assert.deepEqual(seen, ["system.info"]);
  assert.equal(silent.greeting, null);

  // A robot that refuses the greeting still has an open lane.
  const refused = await DuckLane.connect({ host: HOST, port: robot.lanePort, code: CODE });
  defer(() => refused.close());
  assert.equal(refused.greeting, null);
  assert.equal(refused.greetingError?.code, RPC.PROTOCOL_MISMATCH);
  assert.equal(await refused.call("system.info"), "ok");

  // A lane on which nothing answers is not a working lane, and is not left open.
  const unanswered: Duplex[] = [];
  const mute = await secureServer(defer, CODE, (tunnel) => void unanswered.push(tunnel.resume()));
  await fails(
    DuckLane.connect({ host: HOST, port: mute, code: CODE, timeoutMs: 150 }),
    isLinkError("timeout", /accepted the setup code, but nothing answered/),
  );
  await until(() => unanswered.length === 1 && unanswered[0].destroyed, "the caller to hang up after its greeting went unanswered");
  // Nor is one the gateway drops because the service behind the door is down
  // (duck-gateway/src/main.rs:116-119, 164-165).
  const doorOnly = await secureServer(defer, CODE, (tunnel) => void tunnel.destroy());
  await fails(
    DuckLane.connect({ host: HOST, port: doorOnly, code: CODE }),
    isLinkError("closed", /accepted the setup code, but nothing answered/),
  );
});

scenario("lane: a wrong setup code, and a robot that is not there", async (defer) => {
  let reached = 0;
  const robot = await startFakeRobot({ code: CODE, handler: () => void (reached += 1) });
  defer(() => robot.close());
  await fails(DuckLane.connect({ host: HOST, port: robot.lanePort, code: OTHER_KEY }), isLinkError("wrong-code", /Check that the code is typed correctly and belongs to this duck/));
  await fails(DuckLane.connect({ host: HOST, port: robot.lanePort, code: OTHER_DUCK }), isLinkError("wrong-code", /setup code/));
  assert.equal(reached, 0);
  await robot.close();
  await fails(DuckLane.connect({ host: HOST, port: robot.lanePort, code: CODE }), isLinkError("unreachable", /refused the connection/));
});

scenario("fake robot: keeps the robot's rules for idleness, line length, junk and crowding", async (defer) => {
  const seen: string[] = [];
  const robot = await startFakeRobot({ code: CODE, idleMs: 150, handler: (method) => void seen.push(method) });
  defer(() => robot.close());

  // Idle for longer than the lease: the robot hangs up, cleanly (btd/src/lane.rs:45, 95-98).
  const lane = await DuckLane.connect({ host: HOST, port: robot.lanePort, code: CODE });
  defer(() => lane.close());
  const started = Date.now();
  await lane.closed;
  assert.ok(Date.now() - started >= 100 && Date.now() - started < 3000, `closed after ${Date.now() - started} ms`);
  assert.equal(lane.closeError, null);

  // Blank lines are not requests, and do not keep a lane open (lane.rs:109-113).
  const idler = await connectSecure({ host: HOST, port: robot.lanePort, code: CODE });
  defer(() => idler.destroy());
  const idlerReads = new Reader(idler);
  const nagging = setInterval(() => void (idler.destroyed || idler.write("\r\n")), 40);
  defer(() => clearInterval(nagging));
  await until(() => idlerReads.closed, "the robot to hang up on a caller that only sends blank lines", 2000);
  clearInterval(nagging);

  // A request over 8 KiB is stopped here, because the robot would close the lane on it.
  const second = await DuckLane.connect({ host: HOST, port: robot.lanePort, code: CODE, hello: false });
  defer(() => second.close());
  await assert.rejects(second.call("config.set", { text: "z".repeat(9000) }), /accepts at most 8192/);
  assert.equal(await second.call("still.open"), null);

  // By hand: junk gets a parse error with a null id, a notification gets nothing, a call gets its answer.
  const raw = await connectSecure({ host: HOST, port: robot.lanePort, code: CODE });
  defer(() => raw.destroy());
  const reads = new Reader(raw);
  raw.write('this is not json\n\r\n{"jsonrpc":"2.0","method":"robot.stop","params":{}}\n{"jsonrpc":"2.0","id":"seven","method":"ping"}\r\n');
  assert.deepEqual(JSON.parse(await reads.line()), { jsonrpc: "2.0", id: null, error: { code: -32700, message: "this line is not a JSON-RPC request" } });
  assert.deepEqual(JSON.parse(await reads.line()), { jsonrpc: "2.0", id: "seven", result: null });
  assert.deepEqual(seen.slice(-3), ["still.open", "robot.stop", "ping"]);
  // And a line too long to be a request closes the lane without waiting for its end (lane.rs:104-107, 164-169).
  raw.write("x".repeat(8193));
  await until(() => reads.closed, "the robot to hang up on the over-long line");

  // The gateway serves 8 sessions and drops a ninth caller (duck-gateway/src/main.rs:28, 96-100).
  const roomy = await startFakeRobot({ code: CODE, handler: () => null });
  defer(() => roomy.close());
  const eight = await Promise.all(Array.from({ length: 8 }, () => DuckLane.connect({ host: HOST, port: roomy.lanePort, code: CODE, hello: false })));
  defer(() => eight.forEach((each) => each.close()));
  await fails(DuckLane.connect({ host: HOST, port: roomy.lanePort, code: CODE, hello: false }), isLinkError("wrong-code", /already has 8 connections open/));
  eight[0].close();
  await eight[0].closed;
  // Once the robot has noticed that one left, there is room again.
  let ninth: DuckLane | null = null;
  for (let attempt = 0; attempt < 200 && !ninth; attempt++) {
    ninth = await DuckLane.connect({ host: HOST, port: roomy.lanePort, code: CODE, hello: false }).catch(() => sleep(10).then(() => null));
  }
  assert.ok(ninth, "a lane opens once one of the eight has closed");
  defer(() => ninth?.close());
  assert.equal(await ninth.call("room.now"), null);
});

scenario("robotd socket: plain JSON lines over a Unix socket", async (defer) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "duck-link-"));
  defer(() => fs.rmSync(folder, { recursive: true, force: true }));
  const socketPath = path.join(folder, "robotd.sock");
  const robotd = serverFor(defer, (socket) => {
    const reads = new Reader(socket);
    void (async () => {
      for (;;) {
        const request = JSON.parse(await reads.line());
        socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { method: request.method, params: request.params } })}\n`);
      }
    })().catch(() => {});
  });
  robotd.listen(socketPath);
  await once(robotd, "listening");

  const rpc = await connectRobotdSocket(socketPath);
  defer(() => rpc.close());
  assert.deepEqual(await rpc.call("robot.state"), { method: "robot.state", params: {} });
  assert.deepEqual(await rpc.call("hello", { api_version: 79, client: "penguin" }), { method: "hello", params: { api_version: 79, client: "penguin" } });
  rpc.close();
  await rpc.closed;
  await fails(connectRobotdSocket(path.join(folder, "absent.sock")), /Could not open .*absent\.sock: nothing is listening there/);
});

// ── the signalling proxy ─────────────────────────────────────────────────────

const TOKEN = "0123456789abcdef0123456789abcdef";

function upgrade(pathAndQuery: string, headers: string[]): Buffer {
  return Buffer.from([`GET ${pathAndQuery} HTTP/1.1`, "Host: 127.0.0.1:5000", "Upgrade: websocket", ...headers, "", ""].join("\r\n"));
}

test("signal proxy: only this run's token and a listed Origin are admitted (duckctl's rules)", () => {
  const forward = admit(upgrade(`/${TOKEN}`, [`Origin: ${ORIGIN}`]), TOKEN, [ORIGIN, "http://localhost:4173"]);
  assert.ok(forward);
  // Only the request line changes; Host and everything after it go through as they came.
  assert.equal(forward.toString(), `GET / HTTP/1.1\r\nHost: 127.0.0.1:5000\r\nUpgrade: websocket\r\nOrigin: ${ORIGIN}\r\n\r\n`);
  assert.ok(admit(upgrade(`/${TOKEN}`, ["oRiGiN:   http://localhost:4173  "]), TOKEN, [ORIGIN, "http://localhost:4173"]));
  // Bytes that came stuck to the head are forwarded too.
  const early = Buffer.concat([upgrade(`/${TOKEN}`, [`Origin: ${ORIGIN}`]), Buffer.from([0x81, 0x00])]);
  assert.deepEqual(admit(early, TOKEN, [ORIGIN])?.subarray(-2), Buffer.from([0x81, 0x00]));

  const refused: [what: string, head: Buffer][] = [
    ["no token", upgrade("/", [`Origin: ${ORIGIN}`])],
    ["a token one character short", upgrade(`/${TOKEN.slice(1)}`, [`Origin: ${ORIGIN}`])],
    ["a token with one wrong character", upgrade(`/${TOKEN.slice(0, 31)}0`, [`Origin: ${ORIGIN}`])],
    ["the token in capitals", upgrade(`/${TOKEN.toUpperCase()}`, [`Origin: ${ORIGIN}`])],
    ["the token with a query", upgrade(`/${TOKEN}?x=1`, [`Origin: ${ORIGIN}`])],
    ["the token one folder down", upgrade(`/a/${TOKEN}`, [`Origin: ${ORIGIN}`])],
    ["a POST", Buffer.from(upgrade(`/${TOKEN}`, [`Origin: ${ORIGIN}`]).toString().replace("GET", "POST"))],
    ["a page from somewhere else", upgrade(`/${TOKEN}`, ["Origin: https://evil.example"])],
    ["no Origin, as a program would send", upgrade(`/${TOKEN}`, [])],
    ["two Origins", upgrade(`/${TOKEN}`, [`Origin: ${ORIGIN}`, "Origin: https://evil.example"])],
    ["an Origin that only starts the same", upgrade(`/${TOKEN}`, [`Origin: ${ORIGIN}.evil.example`])],
    ["an Origin mentioned in another header", upgrade(`/${TOKEN}`, [`X-Note: Origin: ${ORIGIN}`])],
    ["a head cut short", Buffer.from(`GET /${TOKEN.slice(0, 10)}`)],
  ];
  for (const [what, head] of refused) assert.equal(admit(head, TOKEN, [ORIGIN]), null, what);
});

/** What duck-gateway does with a tunnel: join it to a plain TCP service (duck-gateway/src/main.rs:156-170). */
function tsGateway(defer: Defer, code: SetupCode, targetPort: () => number): Promise<number> {
  return secureServer(defer, code, (tunnel) => {
    const service = dial(defer, targetPort());
    const stop = (): void => {
      tunnel.destroy();
      service.destroy();
    };
    tunnel.on("error", () => {}).once("close", stop).pipe(service);
    service.once("close", stop).pipe(tunnel);
  });
}

/** Send one request head by hand and read whatever comes back until the other end stops. */
async function rawRequest(defer: Defer, port: number, head: Buffer | string, then?: (socket: net.Socket, reads: Reader) => Promise<void>): Promise<string> {
  const socket = dial(defer, port);
  const chunks: Buffer[] = [];
  socket.on("data", (chunk: Buffer) => chunks.push(chunk));
  const reads = new Reader(socket);
  socket.write(head);
  if (then) await then(socket, reads);
  await until(() => reads.closed, "the proxy to finish with the connection");
  return Buffer.concat(chunks).toString();
}

scenario("signal proxy: carries an admitted upgrade to the robot byte for byte, and answers the rest 403", async (defer) => {
  // A stand-in for mediad's signaller that shows what reached it and answers like a WebSocket server.
  const reached: string[] = [];
  const serving = new Set<net.Socket>();
  const service = serverFor(defer, (socket) => {
    serving.add(socket.once("close", () => serving.delete(socket)));
    const reads = new Reader(socket);
    void (async () => {
      let head = "";
      while (!head.endsWith("\r\n\r\n")) head += (await reads.take(1)).toString("latin1");
      reached.push(head);
      socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\r\nfirst frame");
      socket.write(Buffer.concat([Buffer.from("echo:"), await reads.take(5)]));
    })().catch(() => {});
  });
  const servicePort = await listen(service);
  const gatewayPort = await tsGateway(defer, CODE, () => servicePort);

  assert.equal(SIGNAL_PORT, 9443);
  const proxy = await openSignalProxy({ host: HOST, port: gatewayPort, code: CODE, allowOrigins: [ORIGIN] });
  defer(() => proxy.close());
  assert.match(proxy.token, /^[0-9a-f]{32}$/);
  assert.notEqual(proxy.port, gatewayPort);
  // The door is on the loopback only: this machine's other addresses do not let anyone in on its
  // port (refused here; a firewall may leave the caller without any answer instead).
  const elsewhere = Object.values(os.networkInterfaces()).flat().filter((address) => address && !address.internal && address.family === "IPv4");
  for (const address of elsewhere.slice(0, 3)) {
    const knock = dial(defer, proxy.port, address!.address);
    await assert.rejects(soon(once(knock, "connect"), "an answer", 1500), `the proxy answered on ${address!.address}`);
  }

  const head = `GET /${proxy.token} HTTP/1.1\r\nHost: 127.0.0.1:${proxy.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nOrigin: ${ORIGIN}\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`;
  // Sent in two pieces, to show the head is reassembled.
  const answer = await rawRequest(defer, proxy.port, head.slice(0, 20), async (socket, reads) => {
    await sleep(20);
    socket.write(head.slice(20));
    await reads.take("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\r\nfirst frame".length);
    socket.write("12345");
    await reads.take("echo:12345".length);
    socket.end();
  });
  assert.equal(answer, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\r\nfirst frameecho:12345");
  // mediad saw `GET /` and, untouched, every header the page sent, Host included.
  assert.deepEqual(reached, [head.replace(`/${proxy.token}`, "/")]);

  const forbidden = "HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";
  assert.equal(await rawRequest(defer, proxy.port, head.replace(proxy.token, TOKEN)), forbidden, "another token");
  assert.equal(await rawRequest(defer, proxy.port, head.replace(ORIGIN, "https://evil.example")), forbidden, "another origin");
  assert.equal(await rawRequest(defer, proxy.port, head.replace(`Origin: ${ORIGIN}\r\n`, "")), forbidden, "no origin");
  assert.equal(await rawRequest(defer, proxy.port, `GET / HTTP/1.1\r\nOrigin: ${ORIGIN}\r\n\r\n`), forbidden, "no token");
  assert.equal(await rawRequest(defer, proxy.port, `GET /${"a".repeat(17000)}`), "", "a head that never ends is dropped");
  assert.equal(reached.length, 1, "none of those reached the robot");

  // A caller that hangs up before its tunnel is open has its upgrade carried all the same
  // (console.rs:259-264 seals the head without asking what became of the caller).
  dial(defer, proxy.port).end(head);
  await until(() => reached.length === 2, "the upgrade of a caller that had already hung up");
  assert.equal(reached[1], reached[0]);
  await until(() => serving.size === 0, "the robot to be let go of once each caller had gone");

  // Closing the proxy cuts a tunnel that is open, and stops the listening.
  const open = dial(defer, proxy.port);
  const openReads = new Reader(open);
  open.write(head);
  await openReads.take(10);
  proxy.close();
  await until(() => openReads.closed, "the open tunnel to be cut");
  await assert.rejects(once(dial(defer, proxy.port), "connect"), /ECONNREFUSED/);
});

/** One side of a tunnel whose writes finish when the test says so. What it "says" is pushed into it. */
function slowSide(defer: Defer): { stream: Duplex; written: string[]; release(): void } {
  const written: string[] = [];
  let release = (): void => {};
  const stream = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, callback) {
      release = () => {
        written.push(chunk.toString());
        callback();
      };
    },
  });
  defer(() => stream.destroy());
  return { stream: stream.on("error", () => {}), written, release: () => release() };
}

scenario("signal proxy: a side is closed when it has taken what was sent, or after a moment if it will not", async (defer) => {
  const slow = (): ReturnType<typeof slowSide> => slowSide(defer);

  const patient = slow();
  patient.stream.write("the last words");
  closeWhenFlushed(patient.stream, 5000);
  await sleep(30);
  assert.equal(patient.stream.destroyed, false, "not closed while its last write is still going out");
  patient.release();
  await until(() => patient.stream.destroyed, "the stream to close once its write was done", 1000);
  assert.deepEqual(patient.written, ["the last words"]);

  // One that never takes it is not waited for beyond the grace period.
  const stuck = slow();
  stuck.stream.write("never taken");
  const started = Date.now();
  closeWhenFlushed(stuck.stream, 60);
  await until(() => stuck.stream.destroyed, "the stuck stream to be cut", 1000);
  assert.ok(Date.now() - started >= 50, `cut after ${Date.now() - started} ms`);
  assert.deepEqual(stuck.written, []);

  // Nothing to wait for: closed at once. And one that is closed already is left alone.
  const idle = slow();
  idle.stream.end();
  await once(idle.stream, "finish");
  closeWhenFlushed(idle.stream);
  assert.equal(idle.stream.destroyed, true);
  closeWhenFlushed(idle.stream);
});

scenario("signal proxy: when one side of a tunnel goes, the other is closed, but only once it has what was said", async (defer) => {
  for (const goes of ["the page", "the robot"]) {
    const [page, robot] = [slowSide(defer), slowSide(defer)];
    join(page.stream, robot.stream);
    const [leaving, staying] = goes === "the page" ? [page, robot] : [robot, page];
    // Bytes go both ways.
    staying.stream.push("hello");
    await until(() => (leaving.release(), leaving.written.length === 1), `${goes} to be written to`);
    assert.deepEqual(leaving.written, ["hello"]);
    // What the one who goes said last is still on its way to the other at that moment.
    leaving.stream.push("the last words");
    await sleep(10);
    leaving.stream.destroy();
    await sleep(30);
    assert.equal(staying.stream.destroyed, false, `${goes} going does not cut the other side off from what was said`);
    staying.release();
    await until(() => staying.stream.destroyed, `the other side to be closed once ${goes} has gone`, 1000);
    assert.deepEqual(staying.written, ["the last words"]);
  }

  // A page that had gone before its tunnel was ready: the robot gets what it sent, and is let go.
  const [gone, robot] = [slowSide(defer), slowSide(defer)];
  gone.stream.destroy();
  await once(gone.stream, "close");
  robot.stream.write("the upgrade");
  join(gone.stream, robot.stream);
  await sleep(30);
  assert.equal(robot.stream.destroyed, false);
  robot.release();
  await until(() => robot.stream.destroyed, "the robot's side to be closed", 1000);
  assert.deepEqual(robot.written, ["the upgrade"]);
});

/** A count that has stopped moving: how much a path takes while nobody reads at its far end. */
async function settled(count: () => number): Promise<number> {
  let last = 0;
  for (let same = 0, tries = 0; same < 5 && tries < 200; tries += 1) {
    await sleep(10);
    const now = count();
    same = now > 0 && now === last ? same + 1 : 0;
    last = now;
  }
  return last;
}

/** The most a path is offered while it is measured. One that takes this much is holding nothing back. */
const MEASURE_LIMIT = 16 * MIB;

/** A connection that reads nothing until it is resumed. */
async function unreading(defer: Defer, port: number): Promise<net.Socket> {
  const socket = new net.Socket().on("error", () => {});
  defer(() => socket.destroy());
  socket.pause();
  socket.connect(port, HOST);
  await once(socket, "connect");
  // Again, because Bun 1.3 forgets a pause that was made before connecting.
  return socket.pause();
}

/** How many bytes the kernel takes, on a loopback connection, for a reader that is not reading. */
async function kernelHolds(defer: Defer): Promise<number> {
  let writer: net.Socket | undefined;
  const server = serverFor(defer, (socket) => {
    writer = socket;
    const block = Buffer.alloc(4096);
    const fill = (): void => {
      while (socket.bytesWritten < MEASURE_LIMIT && socket.write(block));
    };
    socket.on("drain", fill);
    fill();
  });
  await unreading(defer, await listen(server));
  const holds = await settled(() => (writer ? writer.bytesWritten - writer.writableLength : 0));
  assert.ok(holds > 0 && holds < MEASURE_LIMIT, `a reader that is not reading holds its writer back (it took ${holds} bytes)`);
  return holds;
}

scenario("signal proxy: what one side said last reaches an other side that is slow to read it", async (defer) => {
  // Upstream waits for each write before it reads on (duck-auth/src/tcp.rs:101, 111), so whoever
  // says something and hangs up is heard to the end. In this process the last bytes are still on
  // their way at that moment whenever the reader is not reading and the kernel has taken all it
  // will, so each case sends just past what its path holds.
  let onPage: (tunnel: Duplex) => void = () => {};
  let tunnels = 0;
  const robotPort = await secureServer(defer, CODE, (tunnel) => {
    tunnel.on("error", () => {});
    // The first tunnel is the proxy proving the code.
    if ((tunnels += 1) === 1) tunnel.resume();
    else onPage(tunnel);
  });
  const proxy = await openSignalProxy({ host: HOST, port: robotPort, code: CODE, allowOrigins: [ORIGIN] });
  defer(() => proxy.close());
  const head = `GET /${proxy.token} HTTP/1.1\r\nOrigin: ${ORIGIN}\r\n\r\n`;

  // The robot says it and goes; the page reads late.
  const pageHolds = await kernelHolds(defer);
  for (const extra of [8, 24]) {
    const size = pageHolds + extra * 1024;
    onPage = (tunnel) => void tunnel.once("data", () => tunnel.end(Buffer.alloc(size, 0x61)));
    const page = await unreading(defer, proxy.port);
    page.write(head);
    await sleep(150); // long enough for the robot to have said it all and gone
    let got = 0;
    page.on("data", (chunk: Buffer) => void (got += chunk.length));
    page.resume();
    await soon(once(page, "close"), "the proxy to close a page whose robot has gone", 5000);
    assert.equal(got, size, `to the page, ${extra} KiB past what its path holds`);
  }

  // The page says it and goes; the robot reads late. What that path holds is measured with a
  // tunnel of its own to a robot that never reads.
  onPage = () => {};
  const feeder = await connectSecure({ host: HOST, port: robotPort, code: CODE });
  defer(() => feeder.destroy());
  feeder.on("error", () => {});
  const block = Buffer.alloc(4096);
  let offered = 0;
  let flushed = 0;
  const feed = (): void => {
    while (offered < MEASURE_LIMIT) {
      offered += block.length;
      if (!feeder.write(block, () => void (flushed += block.length))) return;
    }
  };
  feeder.on("drain", feed);
  feed();
  const robotHolds = await settled(() => flushed);
  feeder.destroy();
  assert.ok(robotHolds > 0 && robotHolds < MEASURE_LIMIT, `a robot that is not reading holds the page back (it took ${robotHolds} bytes)`);

  // All but the end of what the page says goes through while the path has room. The end of it no
  // longer fits, and is little enough for the proxy to take whole: the proxy still has it when the
  // page has gone. What a path holds shifts by some tens of KiB from one tunnel to the next, so
  // the page stops short of the measured figure by three different amounts.
  const over = 56 * 1024;
  for (const short of [72, 24, -24]) {
    const fits = Math.max(0, robotHolds - short * 1024);
    let robot: Duplex | undefined;
    onPage = (tunnel) => void (robot = tunnel);
    const page = dial(defer, proxy.port);
    page.write(Buffer.concat([Buffer.from(head), Buffer.alloc(fits, 0x62)]));
    await sleep(100);
    page.end(Buffer.alloc(over, 0x63));
    await sleep(100); // long enough for the proxy to have seen the page go
    let got = 0;
    let ended = false;
    assert.ok(robot, "the page's tunnel reached the robot");
    const listening = robot.on("data", (chunk: Buffer) => void (got += chunk.length)).on("end", () => void (ended = true));
    await until(() => ended || listening.destroyed, "the robot to hear the page out");
    // The robot sees `GET /` where the page wrote its 32-character token.
    assert.equal(got, head.length - 32 + fits + over, `to the robot, from a page that paused ${short} KiB short of what the path holds`);
  }
});

scenario("signal proxy: will not open for a wrong code, and answers 502 when the robot has gone", async (defer) => {
  const gatewayPort = await tsGateway(defer, CODE, () => 9);
  const asking = { host: HOST, port: gatewayPort, allowOrigins: [ORIGIN] };
  await fails(openSignalProxy({ ...asking, code: OTHER_KEY }), isLinkError("wrong-code", /setup code/));
  await fails(openSignalProxy({ ...asking, code: CODE, allowOrigins: [] }), /at least one allowed origin/);

  // A robot that was there when the door opened and is gone when a page knocks.
  const goingSockets: net.Socket[] = [];
  const going = serverFor(defer, (socket) => {
    goingSockets.push(socket);
    acceptSecure(socket, CODE).catch(() => {});
  });
  const goingPort = await listen(going);
  const proxy = await openSignalProxy({ host: HOST, port: goingPort, code: CODE, allowOrigins: [ORIGIN] });
  defer(() => proxy.close());
  going.close();
  for (const socket of goingSockets) socket.destroy();
  await once(going, "close");
  const answer = await rawRequest(defer, proxy.port, `GET /${proxy.token} HTTP/1.1\r\nOrigin: ${ORIGIN}\r\n\r\n`);
  assert.equal(answer, "HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
});

// ── signalling and WebRTC ────────────────────────────────────────────────────

const OFFER = { type: "offer", sdp: "v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\ns=robot offer\r\n" };
const ROBOT_ICE = { candidate: "candidate:1 1 UDP 2015363327 192.0.2.7 50000 typ host", sdpMLineIndex: 0 };

interface Signaller {
  port: number;
  /** Every message a consumer sent, in order. */
  heard: Record<string, unknown>[];
  requests: IncomingMessage[];
  /** Say something to every consumer. */
  say(message: object): void;
  open(): number;
}

/** mediad's signaller, scripted: what gst-plugins-rs's webrtcsink signalling says to a consumer. */
async function fakeSignaller(defer: Defer, producers: object[] = [{ id: "producer-1", meta: { name: "duck" } }]): Promise<Signaller> {
  const server = new WebSocketServer({ host: HOST, port: 0 });
  await once(server, "listening");
  defer(() => {
    for (const socket of server.clients) socket.terminate();
    server.close();
  });
  const heard: Record<string, unknown>[] = [];
  const requests: IncomingMessage[] = [];
  server.on("connection", (socket, request) => {
    requests.push(request);
    const say = (message: object): void => socket.send(JSON.stringify(message));
    say({ type: "welcome", peerId: "consumer-1" });
    socket.on("message", (data) => {
      const message = JSON.parse(String(data));
      heard.push(message);
      if (message.type === "list") say({ type: "list", producers });
      if (message.type === "startSession") {
        say({ type: "sessionStarted", peerId: message.peerId, sessionId: "session-1" });
        say({ type: "peer", sessionId: "session-1", sdp: OFFER });
        say({ type: "peer", sessionId: "session-1", ice: ROBOT_ICE });
      }
    });
  });
  return {
    port: (server.address() as net.AddressInfo).port,
    heard,
    requests,
    say: (message) => server.clients.forEach((socket) => socket.send(JSON.stringify(message))),
    open: () => server.clients.size,
  };
}

test("stock signalling: each message from the robot leads to the official app's next step", () => {
  const machine = new StockSignalling();
  const send = (message: SignalMessage): SignalStep => ({ do: "send", message });
  // Before there is a session, a `peer` has nowhere to go.
  assert.deepEqual(machine.receive(JSON.stringify({ type: "peer", sessionId: "x", sdp: OFFER })), []);
  assert.deepEqual(machine.receive('{"type":"welcome","peerId":"me"}'), [send({ type: "list" })]);
  assert.deepEqual(machine.receive('{"type":"peerStatusChanged","peerId":"p","roles":["producer"]}'), []);
  assert.deepEqual(machine.receive('{"type":"list","producers":[{"id":"p-1","meta":{}},{"id":"p-2"}]}'), [send({ type: "startSession", peerId: "p-1" })]);
  // A second listing is a producer appearing, not an invitation.
  assert.deepEqual(machine.receive('{"type":"list","producers":[{"id":"p-1"}]}'), []);
  assert.equal(machine.sessionId, null);
  assert.deepEqual(machine.receive('{"type":"sessionStarted","peerId":"p-1","sessionId":"s-9"}'), [{ do: "createPeer" }]);
  assert.equal(machine.sessionId, "s-9");
  assert.deepEqual(machine.receive(JSON.stringify({ type: "peer", sessionId: "s-9", sdp: OFFER })), [{ do: "answer", offer: OFFER }]);
  assert.deepEqual(machine.receive(JSON.stringify({ type: "peer", sessionId: "s-9", ice: ROBOT_ICE })), [{ do: "addCandidate", ...ROBOT_ICE }]);
  assert.deepEqual(machine.receive('{"type":"peer","sessionId":"s-9","ice":{"candidate":""}}'), [{ do: "addCandidate", candidate: "", sdpMLineIndex: null }]);
  assert.deepEqual(machine.receive('{"type":"peer","sessionId":"s-9"}'), []);
  // What the page sends back, in mediad's shapes.
  assert.deepEqual(machine.answer("v=0 answer"), { type: "peer", sessionId: "s-9", sdp: { type: "answer", sdp: "v=0 answer" } });
  assert.deepEqual(machine.candidate("candidate:9", 1), { type: "peer", sessionId: "s-9", ice: { candidate: "candidate:9", sdpMLineIndex: 1 } });
  // The robot ending it, and silence afterwards.
  assert.deepEqual(machine.receive('{"type":"endSession","sessionId":"s-9"}'), [{ do: "fail", reason: "The duck ended the video session." }]);
  assert.deepEqual(machine.receive('{"type":"welcome"}'), []);

  const failures: [message: string, says: RegExp][] = [
    ['{"type":"list","producers":[]}', /not producing video yet/],
    ['{"type":"list"}', /not producing video yet/],
    ['{"type":"error","details":"only one consumer at a time"}', /^only one consumer at a time$/],
    ["not json", /does not understand/],
    ["null", /does not understand/],
    ['{"type":"list","producers":[{"name":"no id"}]}', /does not understand/],
    ['{"type":"sessionStarted"}', /does not understand/],
  ];
  for (const [message, says] of failures) {
    const steps = new StockSignalling().receive(message);
    assert.equal(steps.length, 1, message);
    assert.ok(steps[0].do === "fail" && says.test(steps[0].reason), message);
  }
  const started = new StockSignalling();
  started.receive('{"type":"sessionStarted","sessionId":"s"}');
  assert.equal(started.receive('{"type":"peer","sessionId":"s","sdp":{"type":"answer","sdp":"x"}}')[0].do, "fail");
});

scenario("stock signalling: a whole conversation with a scripted signalling server, no WebRTC involved", async (defer) => {
  const signaller = await fakeSignaller(defer);
  const socket = new WsClient(`ws://${HOST}:${signaller.port}`);
  defer(() => socket.terminate());
  const machine = new StockSignalling();
  const steps: SignalStep[] = [];
  socket.on("message", (data) => {
    for (const step of machine.receive(String(data))) {
      steps.push(step);
      if (step.do === "send") socket.send(JSON.stringify(step.message));
      // Stand in for the peer connection: answer the offer, then find one candidate.
      if (step.do === "answer") {
        socket.send(JSON.stringify(machine.answer("v=0 page answer")));
        socket.send(JSON.stringify(machine.candidate("candidate:page", 0)));
      }
    }
  });
  await until(() => signaller.heard.length === 4 && steps.length === 5, "the conversation to finish");
  assert.deepEqual(signaller.heard, [
    { type: "list" },
    { type: "startSession", peerId: "producer-1" },
    { type: "peer", sessionId: "session-1", sdp: { type: "answer", sdp: "v=0 page answer" } },
    { type: "peer", sessionId: "session-1", ice: { candidate: "candidate:page", sdpMLineIndex: 0 } },
  ]);
  assert.deepEqual(steps.map((step) => step.do), ["send", "send", "createPeer", "answer", "addCandidate"]);
  signaller.say({ type: "endSession", sessionId: "session-1" });
  await until(() => steps.length === 6, "the end of the session");
  assert.deepEqual(steps[5], { do: "fail", reason: "The duck ended the video session." });
});

/** Just enough of a browser's RTCPeerConnection to carry `connectStock` through a session. */
class FakePeerConnection {
  static made: FakePeerConnection[] = [];
  static channelFirst = false;
  connectionState = "new";
  remote: unknown = null;
  local: unknown = null;
  candidates: unknown[] = [];
  channel = new FakeChannel();
  stream = { id: "the robot's camera" };
  ontrack: ((event: unknown) => void) | null = null;
  onicecandidate: ((event: unknown) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  ondatachannel: ((event: unknown) => void) | null = null;
  readonly configuration: unknown;

  constructor(configuration: unknown) {
    this.configuration = configuration;
    FakePeerConnection.made.push(this);
  }

  async setRemoteDescription(description: unknown): Promise<void> {
    await sleep(15); // long enough for the robot's candidate to arrive behind it
    this.remote = description;
    this.ontrack?.({ streams: [this.stream], track: {} });
  }

  async createAnswer(): Promise<{ type: string; sdp: string }> {
    return { type: "answer", sdp: "v=0 fake answer" };
  }

  async setLocalDescription(description: unknown): Promise<void> {
    this.local = description;
    setTimeout(() => {
      this.onicecandidate?.({ candidate: { candidate: "candidate:page 1", sdpMLineIndex: 0 } });
      this.onicecandidate?.({ candidate: null });
      // The robot's channel arrives, then the media connects, and only then does the channel
      // open: the order a real session has. `channelFirst` turns the last two round.
      this.ondatachannel?.({ channel: this.channel });
      this.channel.receive('{"jsonrpc":"2.0","method":"too.early"}');
      const steps = [() => this.move("connected"), () => this.channel.open()];
      if (FakePeerConnection.channelFirst) steps.reverse();
      steps[0]();
      setTimeout(steps[1], 5);
    }, 5);
  }

  async addIceCandidate(candidate: unknown): Promise<void> {
    assert.ok(this.remote, "a candidate must not overtake the offer");
    this.candidates.push(candidate);
  }

  move(state: string): void {
    this.connectionState = state;
    this.onconnectionstatechange?.();
  }

  close(): void {
    this.connectionState = "closed";
  }
}

class FakeChannel {
  label = "control";
  readyState = "connecting";
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  open(): void {
    this.readyState = "open";
    this.receive('{"jsonrpc":"2.0","method":"media.video","params":{"rotation":90}}');
    this.onopen?.();
  }

  send(text: string): void {
    this.sent.push(text);
  }

  receive(text: string): void {
    this.onmessage?.({ data: text });
  }

  close(): void {
    this.readyState = "closed";
  }
}

const globals = globalThis as unknown as Record<string, unknown>;

/** Run `body` as if in a page at ORIGIN: a fake peer connection, and WebSockets that carry the Origin header. */
async function inPage(body: () => Promise<void>): Promise<void> {
  const saved = { RTCPeerConnection: globals.RTCPeerConnection, WebSocket: globals.WebSocket };
  const NodeSocket = globalThis.WebSocket as unknown as new (url: string, options: object) => WebSocket;
  globals.RTCPeerConnection = FakePeerConnection;
  globals.WebSocket = class extends NodeSocket {
    constructor(url: string) {
      super(url, { headers: { Origin: ORIGIN } });
    }
  };
  FakePeerConnection.made = [];
  try {
    await body();
  } finally {
    Object.assign(globals, saved);
  }
}

/** One whole session through `connectStock`, checked at both ends. */
async function watchAndDrive(defer: Defer, url: string, signaller: Signaller): Promise<void> {
  const session = await connectStock(url);
  defer(() => session.close());
  const [peer] = FakePeerConnection.made;
  assert.equal(FakePeerConnection.made.length, 1);
  // Handed over only when both halves are up: the media, and the control channel that opens after it.
  assert.equal(peer.connectionState, "connected");
  assert.equal(peer.channel.readyState, "open");
  assert.deepEqual(peer.configuration, { iceServers: [] });
  assert.equal(session.stream, peer.stream as unknown);
  assert.deepEqual(peer.remote, OFFER);
  assert.deepEqual(peer.local, { type: "answer", sdp: "v=0 fake answer" });
  // The page's answer and candidate, and the robot's candidate, are still on their way when the
  // session opens.
  await until(() => signaller.heard.length === 4 && peer.candidates.length === 1, "the last signalling messages");
  assert.deepEqual(peer.candidates, [ROBOT_ICE]);
  assert.deepEqual(signaller.heard, [
    { type: "list" },
    { type: "startSession", peerId: "producer-1" },
    { type: "peer", sessionId: "session-1", sdp: { type: "answer", sdp: "v=0 fake answer" } },
    { type: "peer", sessionId: "session-1", ice: { candidate: "candidate:page 1", sdpMLineIndex: 0 } },
  ]);

  // The control channel: one JSON-RPC object per message, and what came before anyone listened is kept.
  const heard: unknown[] = [];
  session.onMessage((message) => heard.push(message));
  assert.deepEqual(heard, [
    { jsonrpc: "2.0", method: "too.early" },
    { jsonrpc: "2.0", method: "media.video", params: { rotation: 90 } },
  ]);
  session.send({ jsonrpc: "2.0", id: 1, method: "robot.subscribe", params: { hz: 5 } });
  assert.deepEqual(peer.channel.sent, ['{"jsonrpc":"2.0","id":1,"method":"robot.subscribe","params":{"hz":5}}']);
  peer.channel.receive('{"jsonrpc":"2.0","id":1,"result":{}}');
  peer.channel.receive("not json");
  assert.deepEqual(heard[2], { jsonrpc: "2.0", id: 1, result: {} });
  assert.equal(heard.length, 3);

  assert.equal(signaller.open(), 1);
  session.close();
  await session.closed;
  assert.equal(peer.connectionState, "closed");
  assert.equal(peer.channel.readyState, "closed");
  await until(() => signaller.open() === 0, "the signalling connection to close");
  session.send({ jsonrpc: "2.0", method: "robot.stop", params: {} });
  assert.equal(peer.channel.sent.length, 1, "nothing is sent after closing");
}

scenario("stock webrtc: connectStock reaches the signaller through the proxy and the tunnel", async (defer) => {
  const signaller = await fakeSignaller(defer);
  const gatewayPort = await tsGateway(defer, CODE, () => signaller.port);
  const proxy = await openSignalProxy({ host: HOST, port: gatewayPort, code: CODE, allowOrigins: [ORIGIN] });
  defer(() => proxy.close());
  await inPage(() => watchAndDrive(defer, `ws://${HOST}:${proxy.port}/${proxy.token}`, signaller));
  // What mediad's signaller saw of the page: the bare path, and the page's own headers.
  assert.equal(signaller.requests.length, 1);
  assert.equal(signaller.requests[0].url, "/");
  assert.equal(signaller.requests[0].headers.host, `${HOST}:${proxy.port}`);
  assert.equal(signaller.requests[0].headers.origin, ORIGIN);
});

scenario("stock webrtc: each way a session can fail or end is reported", async (defer) => {
  await inPage(async () => {
    // A robot whose camera is not producing.
    const idle = await fakeSignaller(defer, []);
    await fails(connectStock(`ws://${HOST}:${idle.port}`), /not producing video yet/);
    await until(() => idle.open() === 0, "the socket to be closed after a failure");

    // The door refusing the page: wrong token.
    const signaller = await fakeSignaller(defer);
    const gatewayPort = await tsGateway(defer, CODE, () => signaller.port);
    const proxy = await openSignalProxy({ host: HOST, port: gatewayPort, code: CODE, allowOrigins: [ORIGIN] });
    defer(() => proxy.close());
    await fails(connectStock(`ws://${HOST}:${proxy.port}/${TOKEN}`), /Could not reach the duck's video service|closed the connection/);
    assert.equal(signaller.requests.length, 0);

    // A robot that never gets as far as video.
    const stuck = new WebSocketServer({ host: HOST, port: 0 });
    await once(stuck, "listening");
    defer(() => {
      for (const socket of stuck.clients) socket.terminate();
      stuck.close();
    });
    await fails(connectStock(`ws://${HOST}:${(stuck.address() as net.AddressInfo).port}`, { timeoutMs: 120 }), /did not start its video in time/);

    // The robot ending a session that was running.
    const session = await connectStock(`ws://${HOST}:${signaller.port}`);
    defer(() => session.close());
    let over = false;
    void session.closed.then(() => void (over = true));
    await sleep(20);
    assert.equal(over, false);
    signaller.say({ type: "endSession", sessionId: "session-1" });
    await session.closed;

    // The media connection dropping.
    const dropped = await connectStock(`ws://${HOST}:${signaller.port}`);
    defer(() => dropped.close());
    FakePeerConnection.made[FakePeerConnection.made.length - 1].move("disconnected");
    await dropped.closed;

    // A control channel that is open before the media connects: still not ready until both are.
    FakePeerConnection.channelFirst = true;
    try {
      const other = await connectStock(`ws://${HOST}:${signaller.port}`);
      defer(() => other.close());
      const peer = FakePeerConnection.made[FakePeerConnection.made.length - 1];
      assert.deepEqual([peer.channel.readyState, peer.connectionState], ["open", "connected"]);
      other.close();
      await other.closed;
    } finally {
      FakePeerConnection.channelFirst = false;
    }

    // The media connection never coming up.
    const original = FakePeerConnection.prototype.setLocalDescription;
    FakePeerConnection.prototype.setLocalDescription = async function (this: FakePeerConnection): Promise<void> {
      setTimeout(() => this.move("failed"), 5);
    };
    try {
      await fails(connectStock(`ws://${HOST}:${signaller.port}`), /could not be set up/);
    } finally {
      FakePeerConnection.prototype.setLocalDescription = original;
    }
  });
});

// ── interop with Pollen's own Rust code ──────────────────────────────────────

const HARNESS = process.env.DUCK_LINK_HARNESS ?? path.join(import.meta.dirname, "harness/duck-link/target/release/duck-link-harness");
const NO_HARNESS = fs.existsSync(HARNESS)
  ? false
  : "the Rust interop harness is not built: run `npm run build-harness` (it needs Rust), or set DUCK_LINK_HARNESS to where one is";

interface Harness {
  port: number;
  /** What it has printed, one event per line, after the LISTENING line. */
  events: string[];
  count(prefix: string): number;
}

/** Start upstream's code as a robot's gateway, or as the app's side, in front of `targetPort`. */
async function harness(defer: Defer, mode: "gateway" | "client", code: SetupCode, targetPort: number): Promise<Harness> {
  const child = spawn(HARNESS, [mode, Buffer.from(code.key).toString("hex"), code.robotId, `${HOST}:${targetPort}`], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  defer(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill();
    await once(child, "exit");
  });
  const lines: string[] = [];
  let partial = "";
  child.stdout.setEncoding("utf8").on("data", (text: string) => {
    const parts = (partial + text).split("\n");
    partial = parts.pop() ?? "";
    lines.push(...parts);
  });
  await until(() => lines.length > 0, "the harness to listen", 10_000);
  assert.match(lines[0], /^LISTENING \d+$/);
  const events = lines;
  const port = Number(events.shift()?.split(" ")[1]);
  return { port, events, count: (prefix) => events.filter((line) => line.startsWith(prefix)).length };
}

async function exchange(what: string, one: Duplex, other: Duplex): Promise<void> {
  const [oneReads, otherReads] = [new Reader(one), new Reader(other)];
  one.write("a line from one side\n");
  assert.equal(await otherReads.line(), "a line from one side", what);
  other.write("and one from the other\n");
  assert.equal(await oneReads.line(), "and one from the other", what);
  const up = randomBytes(MIB + 7);
  const down = randomBytes(MIB + 4099);
  one.write(up);
  other.write(down);
  const [gotUp, gotDown] = await Promise.all([otherReads.take(up.length), oneReads.take(down.length)]);
  assert.ok(gotUp.equals(up), `${what}: a megabyte one way`);
  assert.ok(gotDown.equals(down), `${what}: a megabyte the other way`);
}

scenario("interop: the checked-in vectors are what the harness's snow produces today", async () => {
  const live = JSON.parse(execFileSync(HARNESS, ["vectors"], { encoding: "utf8", maxBuffer: 16 * MIB }));
  assert.deepEqual(live, VECTORS);
}, NO_HARNESS);

scenario("interop (a): upstream's robot_handshake and proxy accept this initiator, data both ways", async (defer) => {
  // The plain service a gateway joins an authenticated caller to: mediad or btd on a robot.
  const service = serverFor(defer);
  const gateway = await harness(defer, "gateway", CODE, await listen(service));
  const arriving = once(service, "connection");
  const app = await connectSecure({ host: HOST, port: gateway.port, code: CODE });
  defer(() => app.destroy());
  const [inside] = (await arriving) as [net.Socket];
  await until(() => gateway.events.length > 0, "upstream to report the handshake");
  assert.deepEqual(gateway.events, ["AUTH_OK"]);

  await exchange("through upstream's gateway", app, inside);

  // Hanging up: what was written just before still arrives, then upstream ends both directions.
  const last = new Reader(inside);
  app.end("the last line\n");
  assert.equal(await last.line(), "the last line");
  await until(() => gateway.count("SESSION_ENDED") === 1, "upstream to end the session");
  await until(() => last.ended || last.closed, "the service's connection to end");
}, NO_HARNESS);

scenario("interop (a): the lane client and the signalling proxy work through upstream's gateway", async (defer) => {
  // btd's lane, reduced to a plain line server behind the gateway.
  const lineServer = serverFor(defer, (socket) => {
    const reads = new Reader(socket);
    void (async () => {
      for (;;) {
        const request = JSON.parse(await reads.line());
        const result = request.method === "hello" ? { api_version: 79, daemon_version: "0.25.1", revision: null } : { echo: request.params };
        socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
      }
    })().catch(() => {});
  });
  const laneDoor = await harness(defer, "gateway", CODE, await listen(lineServer));
  const lane = await DuckLane.connect({ host: HOST, port: laneDoor.port, code: CODE });
  defer(() => lane.close());
  assert.deepEqual(lane.greeting, { api_version: 79, daemon_version: "0.25.1", revision: null });
  assert.deepEqual(await lane.call("system.info", { n: 1 }), { echo: { n: 1 } });
  const blob = "q".repeat(8000);
  assert.deepEqual(await lane.call("config.set", { blob }), { echo: { blob } });

  // mediad's signaller behind the gateway's other door, and a page's whole session through it.
  const signaller = await fakeSignaller(defer);
  const mediaDoor = await harness(defer, "gateway", CODE, signaller.port);
  const proxy = await openSignalProxy({ host: HOST, port: mediaDoor.port, code: CODE, allowOrigins: [ORIGIN] });
  defer(() => proxy.close());
  await inPage(() => watchAndDrive(defer, `ws://${HOST}:${proxy.port}/${proxy.token}`, signaller));
  assert.equal(signaller.requests[0].url, "/");
  // Two authentications: the proxy proving the code when it opened, then the page's tunnel.
  await until(() => mediaDoor.count("AUTH_OK") === 2, "upstream to report both handshakes");
  assert.equal(mediaDoor.count("AUTH_FAILED"), 0);
}, NO_HARNESS);

scenario("interop (b): upstream's app_handshake and proxy are accepted by this responder, data both ways", async (defer) => {
  let arrived: (tunnel: Duplex) => void = () => {};
  const robotSide = new Promise<Duplex>((resolve) => {
    arrived = resolve;
  });
  const robotPort = await secureServer(defer, CODE, arrived);
  const client = await harness(defer, "client", CODE, robotPort);
  const plain = dial(defer, client.port);
  const robot = await soon(robotSide, "this responder to accept upstream's initiator");
  await until(() => client.count("AUTH_OK") === 1, "upstream's side to finish the handshake");

  await exchange("through upstream's app side", plain, robot);

  // And the fake robot's lane, driven by upstream's initiator.
  const fake = await startFakeRobot({ code: CODE, handler: (method, params) => ({ method, params }) });
  defer(() => fake.close());
  const lanePhone = await harness(defer, "client", CODE, fake.lanePort);
  const rpc = new JsonRpcLine(dial(defer, lanePhone.port));
  defer(() => rpc.close());
  assert.deepEqual(await rpc.call("hello", { api_version: 79 }), { method: "hello", params: { api_version: 79 } });
  assert.deepEqual(await rpc.call("system.info"), { method: "system.info", params: {} });
  await until(() => lanePhone.events.length > 0, "upstream to report the handshake");
  assert.deepEqual(lanePhone.events, ["AUTH_OK"]);
}, NO_HARNESS);

scenario("interop (c): a wrong key or duck name fails against upstream, whichever side holds it", async (defer) => {
  // This initiator, with the wrong code, against upstream's responder.
  let reached = 0;
  const service = serverFor(defer, () => void (reached += 1));
  const gateway = await harness(defer, "gateway", CODE, await listen(service));
  for (const wrong of [OTHER_KEY, OTHER_DUCK]) {
    await fails(connectSecure({ host: HOST, port: gateway.port, code: wrong }), isLinkError("wrong-code", /setup code/));
  }
  await until(() => gateway.events.length === 2, "upstream to report both refusals");
  assert.deepEqual(gateway.events, ["AUTH_FAILED app authentication failed", "AUTH_FAILED app authentication failed"]);
  assert.equal(reached, 0, "upstream's gateway never connected a wrong caller to its service");
  // The same gateway still takes the right code.
  (await connectSecure({ host: HOST, port: gateway.port, code: CODE })).destroy();
  await until(() => gateway.count("AUTH_OK") === 1, "the right code to be accepted afterwards");

  // Upstream's initiator, with the wrong code, against this responder.
  for (const wrong of [OTHER_KEY, OTHER_DUCK]) {
    const refused: LinkError[] = [];
    let opened = 0;
    const robotPort = await secureServer(defer, CODE, () => void (opened += 1), (error) => refused.push(error));
    const client = await harness(defer, "client", wrong, robotPort);
    const plain = dial(defer, client.port);
    const reads = new Reader(plain);
    await until(() => client.events.length === 1 && refused.length === 1 && reads.closed, "both sides to give up");
    assert.match(client.events[0], /^AUTH_FAILED /);
    assert.equal(refused[0].reason, "wrong-code");
    assert.equal(opened, 0);
    assert.equal(reads.waiting, 0, "nothing reaches the program behind upstream's app side");
  }
}, NO_HARNESS);
