// The robot's authenticated TCP tunnel (duck-auth/src/tcp.rs) as a Node stream.
//
// Both directions carry records: a 16-bit big-endian length and that many bytes, never zero and
// never more than 16 KiB (tcp.rs:14, 21-39; tokio's write_u16 is big-endian). The first four
// records are the handshake (tcp.rs:42-77, duck-auth/src/lib.rs:122-174):
//
//   app   -> robot   Noise message 1
//   robot -> app     Noise message 2
//   app   -> robot   "microduck client confirmed v1", sealed
//   robot -> app     "microduck robot confirmed v1", sealed
//
// Every record after that is one sealed piece of an opaque byte stream (tcp.rs:81-120).
import net from "node:net";
import { Duplex } from "node:stream";
import { NoiseError, NoiseHandshake, type NoiseSession, type Role } from "./noise.ts";
import type { SetupCode } from "./setup-code.ts";

/** The largest record either side accepts (tcp.rs:14). */
export const MAX_RECORD = 16 * 1024;
/** Plaintext bytes sealed into one record when sending: upstream's own read size (tcp.rs:91). */
export const PLAINTEXT_PER_RECORD = 4096;
/** How long the robot's gateway gives a caller to authenticate (duck-gateway/src/main.rs:148-155). */
export const HANDSHAKE_TIMEOUT_MS = 10_000;

const CLIENT_CONFIRM = Buffer.from("microduck client confirmed v1"); // lib.rs:14
const ROBOT_CONFIRM = Buffer.from("microduck robot confirmed v1"); // lib.rs:15
const EMPTY = Buffer.alloc(0);

export type LinkFailure = "timeout" | "unreachable" | "wrong-code" | "protocol" | "closed";

/** Why a secure connection could not be made or did not last. `message` is fit to show a person. */
export class LinkError extends Error {
  readonly reason: LinkFailure;

  constructor(reason: LinkFailure, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "LinkError";
    this.reason = reason;
  }
}

/** The peer closed the connection while a record was still expected. */
class HungUp extends Error {}

const idle = (): void => {};

/** Length-prefixed records on a byte stream: tcp.rs's write_record and read_record. */
class Records {
  readonly socket: Duplex;
  /** The peer has finished sending. */
  ended = false;
  /** The socket is gone. */
  closed = false;
  failure: Error | null = null;
  /** Called when any of the above, or what `take` would return, may have changed. */
  onChange: () => void = idle;
  #pending: Buffer = EMPTY;

  constructor(socket: Duplex) {
    this.socket = socket;
    socket.on("data", this.#onData);
    socket.on("end", this.#onEnd);
    socket.on("close", this.#onClose);
    socket.on("error", this.#onError);
  }

  #onData = (chunk: Buffer): void => {
    this.#pending = this.#pending.length === 0 ? chunk : Buffer.concat([this.#pending, chunk]);
    this.onChange();
  };

  #onEnd = (): void => {
    this.ended = true;
    this.onChange();
  };

  #onClose = (): void => {
    this.closed = true;
    this.onChange();
  };

  #onError = (error: Error): void => {
    this.failure ??= error;
    this.onChange();
  };

  /** The next whole record, or null if it has not all arrived. Throws on a forbidden length. */
  take(): Buffer | null {
    if (this.#pending.length < 2) return null;
    const size = this.#pending.readUInt16BE(0);
    if (size === 0 || size > MAX_RECORD) {
      throw new LinkError("protocol", "The other end sent something that is not the duck's secure protocol.");
    }
    if (this.#pending.length < 2 + size) return null;
    const record = this.#pending.subarray(2, 2 + size);
    this.#pending = this.#pending.subarray(2 + size);
    return record;
  }

  /** Bytes of a record that has not finished arriving. */
  get partial(): number {
    return this.#pending.length;
  }

  /** The next record, for the handshake, which reads them one at a time. */
  next(): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const look = (): void => {
        try {
          const record = this.take();
          if (record) {
            this.onChange = idle;
            resolve(record);
          } else if (this.failure || this.ended || this.closed) {
            this.onChange = idle;
            reject(this.failure ?? new HungUp());
          }
        } catch (error) {
          this.onChange = idle;
          reject(error);
        }
      };
      this.onChange = look;
      look();
    });
  }

  static frame(record: Buffer): Buffer {
    const header = Buffer.alloc(2);
    header.writeUInt16BE(record.length);
    return Buffer.concat([header, record]);
  }

  send(record: Buffer): void {
    this.socket.write(Records.frame(record));
  }

  /** Close the socket and stop listening to it. The error listener stays, so a late error is not thrown. */
  drop(): void {
    this.onChange = idle;
    this.socket.off("data", this.#onData);
    this.socket.off("end", this.#onEnd);
    this.socket.off("close", this.#onClose);
    this.socket.destroy();
  }
}

// The robot's name is bound into the handshake. The text says "ble" on TCP too: both transports
// share one handshake function (duck-auth/src/lib.rs:70-74).
const prologue = (robotId: string): Buffer => Buffer.from(`microduck-ble-auth-v1:${robotId}`);

// A handshake message with anything in it is refused (lib.rs:92-99).
function mustBeEmpty(payload: Buffer): void {
  if (payload.length !== 0) throw new NoiseError("the handshake carried unexpected data");
}

function mustEqual(text: Buffer, expected: Buffer): void {
  if (!text.equals(expected)) throw new NoiseError("the confirmation is not the expected one");
}

/** tcp.rs:42-59, app_handshake. */
async function appHandshake(records: Records, code: SetupCode): Promise<NoiseSession> {
  const noise = new NoiseHandshake("initiator", { psk: code.key, prologue: prologue(code.robotId) });
  records.send(noise.writeMessage());
  mustBeEmpty(noise.readMessage(await records.next()));
  const session = noise.split();
  records.send(session.send.encrypt(CLIENT_CONFIRM));
  mustEqual(session.receive.decrypt(await records.next()), ROBOT_CONFIRM);
  return session;
}

/** tcp.rs:62-77, robot_handshake. */
async function robotHandshake(records: Records, code: SetupCode): Promise<NoiseSession> {
  const noise = new NoiseHandshake("responder", { psk: code.key, prologue: prologue(code.robotId) });
  mustBeEmpty(noise.readMessage(await records.next()));
  records.send(noise.writeMessage());
  const session = noise.split();
  mustEqual(session.receive.decrypt(await records.next()), CLIENT_CONFIRM);
  records.send(session.send.encrypt(ROBOT_CONFIRM));
  return session;
}

/** The plaintext side of an authenticated tunnel. */
class SecureStream extends Duplex {
  readonly #records: Records;
  readonly #session: NoiseSession;
  /** The reader has asked for more and has not since been told to wait. */
  #wanted = false;
  #sawEnd = false;

  constructor(records: Records, session: NoiseSession) {
    // Upstream ends the whole tunnel when either direction ends (tcp.rs:116-119), so there is
    // no half-open state to offer.
    super({ allowHalfOpen: false });
    this.#records = records;
    this.#session = session;
    records.onChange = () => this.#pump();
    this.#pump();
  }

  override _read(): void {
    this.#wanted = true;
    this.#pump();
  }

  /** Pass on what has arrived, for as long as the reader wants it, and follow the socket's fate. */
  #pump(): void {
    const records = this.#records;
    if (this.destroyed || this.#sawEnd) return;
    try {
      while (this.#wanted && !this.destroyed) {
        const record = records.take();
        if (!record) break;
        const plaintext = this.#session.receive.decrypt(record);
        // An empty record is legal (16 bytes of tag) and carries nothing.
        if (plaintext.length > 0 && !this.push(plaintext)) this.#wanted = false;
      }
    } catch (error) {
      // Like duck-auth's Session, one bad record ends the session (lib.rs:193-201).
      this.destroy(
        error instanceof NoiseError
          ? new LinkError("protocol", "A message from the other end failed its integrity check, so the connection was closed.")
          : (error as Error),
      );
      return;
    }
    if (this.destroyed) return;
    if (records.failure) {
      this.destroy(new LinkError("closed", `The secure connection was lost: ${records.failure.message}`, records.failure));
    } else if (records.closed && !records.ended) {
      this.destroy();
    } else if (this.#wanted && records.ended) {
      if (records.partial > 0) {
        this.destroy(new LinkError("closed", "The secure connection was cut off in the middle of a message."));
      } else {
        this.#sawEnd = true;
        this.push(null);
      }
    } else if (this.#wanted) {
      records.socket.resume();
    } else {
      records.socket.pause();
    }
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    try {
      const frames: Buffer[] = [];
      for (let offset = 0; offset < chunk.length; offset += PLAINTEXT_PER_RECORD) {
        const piece = chunk.subarray(offset, offset + PLAINTEXT_PER_RECORD);
        frames.push(Records.frame(this.#session.send.encrypt(piece)));
      }
      // The socket's own callback is what makes a slow peer slow the writer down.
      this.#records.socket.write(Buffer.concat(frames), callback);
    } catch (error) {
      callback(error as Error);
    }
  }

  override _final(callback: (error?: Error | null) => void): void {
    const socket = this.#records.socket;
    if (socket.destroyed || socket.writableEnded) callback();
    // A failure here also arrives as the socket's "error", which #pump reports.
    else socket.end(() => callback());
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    this.#records.drop();
    callback(error);
  }
}

interface Wording {
  /** No reply in time. */
  timeout: string;
  /** The peer hung up, or answered without the key. */
  refused: string;
}

function handshake(socket: Duplex, role: Role, code: SetupCode, timeoutMs: number, wording: Wording): Promise<Duplex> {
  const records = new Records(socket);
  return new Promise<Duplex>((resolve, reject) => {
    const fail = (error: LinkError): void => {
      clearTimeout(timer);
      records.drop();
      reject(error);
    };
    const timer = setTimeout(() => fail(new LinkError("timeout", wording.timeout)), timeoutMs);
    const work = role === "initiator" ? appHandshake(records, code) : robotHandshake(records, code);
    work.then(
      (session) => {
        clearTimeout(timer);
        resolve(new SecureStream(records, session));
      },
      (error: unknown) => {
        if (error instanceof LinkError) fail(error);
        else if (error instanceof NoiseError || error instanceof HungUp) fail(new LinkError("wrong-code", wording.refused));
        else if (isReset(error)) fail(new LinkError("wrong-code", wording.refused, error));
        else fail(new LinkError("closed", `The connection failed: ${(error as Error).message}`, error));
      },
    );
  });
}

function isReset(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ECONNRESET" || code === "EPIPE";
}

export interface ConnectSecureOptions {
  host: string;
  port: number;
  code: SetupCode;
  /** For the TCP connection and the handshake together. Default 10 seconds. */
  timeoutMs?: number;
}

/**
 * Connect to a robot's gateway and authenticate with its setup code. Resolves, after all four
 * handshake messages, with a stream of plain bytes; rejects with a LinkError.
 */
export function connectSecure(options: ConnectSecureOptions): Promise<Duplex> {
  const { host, port, code } = options;
  const timeoutMs = options.timeoutMs ?? HANDSHAKE_TIMEOUT_MS;
  const where = `${host}:${port}`;
  const seconds = `${Math.round(timeoutMs / 100) / 10} s`;
  return new Promise<Duplex>((resolve, reject) => {
    const started = Date.now();
    const socket = net.connect({ host, port });
    const onError = (error: NodeJS.ErrnoException): void => {
      clearTimeout(timer);
      socket.destroy();
      reject(unreachable(error, where));
    };
    const timer = setTimeout(() => {
      socket.off("error", onError);
      socket.on("error", idle);
      socket.destroy();
      reject(
        new LinkError(
          "timeout",
          `${where} did not answer within ${seconds}. Check that the duck is switched on and on the same Wi-Fi network as this computer.`,
        ),
      );
    }, timeoutMs);
    socket.once("error", onError);
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.off("error", onError);
      socket.setNoDelay(true);
      initiateSecure(socket, code, {
        timeoutMs: Math.max(1, timeoutMs - (Date.now() - started)),
        where: `The duck at ${where}`,
      }).then(resolve, reject);
    });
  });
}

function unreachable(error: NodeJS.ErrnoException, where: string): LinkError {
  switch (error.code) {
    case "ECONNREFUSED":
      // duckctl/src/console.rs:181-184: nothing listens there when the robot has no setup code.
      return new LinkError(
        "unreachable",
        `${where} refused the connection. The duck's secure gateway is not running there; a duck that has no setup code does not start one.`,
        error,
      );
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return new LinkError("unreachable", `Nothing called ${where} could be found on this network. Check the duck's address.`, error);
    default:
      return new LinkError(
        "unreachable",
        `Could not reach ${where} (${error.code ?? error.message}). Check that the duck is switched on and on the same Wi-Fi network as this computer.`,
        error,
      );
  }
}

export interface HandshakeOptions {
  timeoutMs?: number;
  /** What to call the other end in error messages. */
  where?: string;
}

/** The app's side of the handshake over a stream that is already connected. */
export function initiateSecure(socket: Duplex, code: SetupCode, options: HandshakeOptions = {}): Promise<Duplex> {
  const where = options.where ?? "The duck";
  return handshake(socket, "initiator", code, options.timeoutMs ?? HANDSHAKE_TIMEOUT_MS, {
    timeout: `${where} accepted the connection but did not finish the secure handshake in time.`,
    // A robot that cannot verify message 1 drops the connection without a word, and so does one
    // that already serves 8 sessions (duck-gateway/src/main.rs:28, 96-100, 142-155).
    refused:
      `${where} closed the connection instead of accepting this setup code. ` +
      "Check that the code is typed correctly and belongs to this duck. " +
      "(A duck that already has 8 connections open does the same: close the other apps using it.)",
  });
}

/**
 * The robot's side of the handshake, over a connection someone made to us. Like the robot, it
 * closes the connection without replying when the caller does not hold the code.
 */
export function acceptSecure(socket: Duplex, code: SetupCode, options: HandshakeOptions = {}): Promise<Duplex> {
  const where = options.where ?? "The caller";
  return handshake(socket, "responder", code, options.timeoutMs ?? HANDSHAKE_TIMEOUT_MS, {
    timeout: `${where} did not finish the secure handshake in time.`,
    refused: `${where} does not hold this duck's setup code.`,
  });
}
