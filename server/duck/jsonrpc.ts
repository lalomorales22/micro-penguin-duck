// JSON-RPC 2.0, one object per line: how every Microduck daemon is spoken to
// (duck-ipc-proto/src/lib.rs, `Request`, `Response` and `Error`).
import type { Duplex } from "node:stream";

/** A reply line is at most this long (duck-ble/src/framing.rs:41, MAX_REPLY_LINE). */
export const MAX_REPLY_LINE = 64 * 1024;
/** The time the official app allows an ordinary call (microduck-app/src-tauri/src/session.rs:220). */
export const CALL_TIMEOUT_MS = 15_000;
/** After `close()`, how long the other end has to hang up before it is cut off. */
const CLOSE_GRACE_MS = 1_000;

/** Error codes the robot uses (duck-ipc-proto/src/lib.rs:1551-1594). */
export const RPC = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  BUSY: 1,
  UNKNOWN_COMPONENT: 2,
  PROTOCOL_MISMATCH: 3,
  PERMISSION_DENIED: 14,
  NOT_SUPPORTED: 15,
  SESSIONS_CONNECTED: 16,
} as const;

/** The other end answered a call with an error. */
export class RpcError extends Error {
  code: number;
  data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "RpcError";
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}

/** No answer came in time. The call may still have been carried out. */
export class RpcTimeout extends Error {
  readonly method: string;

  constructor(method: string, timeoutMs: number) {
    super(`No answer to ${method} within ${Math.round(timeoutMs / 100) / 10} s.`);
    this.name = "RpcTimeout";
    this.method = method;
  }
}

/** Cuts a byte stream into lines, wherever the chunks happen to be split. */
export class LineSplitter {
  readonly #limit: number;
  #parts: Buffer[] = [];
  #length = 0;
  #tooLong = false;

  /** `limit` is the longest line allowed, in bytes, not counting its newline. */
  constructor(limit: number) {
    this.#limit = limit;
  }

  /** True while in the middle of a line that is already over the limit. */
  get overflowing(): boolean {
    return this.#tooLong;
  }

  /** The lines completed by `chunk`, in order. A line over the limit comes back as null. */
  push(chunk: Buffer): (string | null)[] {
    const lines: (string | null)[] = [];
    let start = 0;
    for (let newline = chunk.indexOf(0x0a); newline >= 0; newline = chunk.indexOf(0x0a, start)) {
      const piece = chunk.subarray(start, newline);
      start = newline + 1;
      if (this.#tooLong || this.#length + piece.length > this.#limit) lines.push(null);
      else lines.push(Buffer.concat([...this.#parts, piece]).toString("utf8"));
      this.#parts = [];
      this.#length = 0;
      this.#tooLong = false;
    }
    const rest = chunk.subarray(start);
    if (this.#tooLong || this.#length + rest.length > this.#limit) {
      this.#tooLong = true;
      this.#parts = [];
      this.#length = 0;
    } else if (rest.length > 0) {
      this.#parts.push(rest);
      this.#length += rest.length;
    }
    return lines;
  }
}

export interface JsonRpcLineOptions {
  /** The longest request the other end accepts, in bytes without the newline. Longer ones are not sent. */
  maxRequestBytes?: number;
  /** The longest reply line to accept. Default 64 KiB. */
  maxReplyBytes?: number;
  /** How long a call may take when it does not say. Default 15 s. */
  callTimeoutMs?: number;
}

export type NotificationListener = (method: string, params: unknown) => void;

interface Waiting {
  method: string;
  resolve(result: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

/** A JSON-RPC client on any stream of bytes. */
export class JsonRpcLine {
  /** Resolves, and never rejects, once the connection is gone. */
  readonly closed: Promise<void>;
  /** The error that ended the connection, if one did. */
  closeError: Error | null = null;
  /** Lines that were not usable: not JSON, not an object, or too long. */
  ignoredLines = 0;
  /** Replies nobody was waiting for, such as one that arrives after its call timed out. */
  unmatchedReplies = 0;

  readonly #stream: Duplex;
  readonly #maxRequestBytes: number;
  readonly #callTimeoutMs: number;
  readonly #waiting = new Map<number, Waiting>();
  readonly #listeners = new Set<NotificationListener>();
  #lastId = 0;
  #open = true;

  constructor(stream: Duplex, options: JsonRpcLineOptions = {}) {
    this.#stream = stream;
    this.#maxRequestBytes = options.maxRequestBytes ?? Infinity;
    this.#callTimeoutMs = options.callTimeoutMs ?? CALL_TIMEOUT_MS;
    const splitter = new LineSplitter(options.maxReplyBytes ?? MAX_REPLY_LINE);

    this.closed = new Promise<void>((resolve) => {
      const onData = (chunk: Buffer): void => {
        for (const line of splitter.push(chunk)) if (this.#open) this.#onLine(line);
      };
      const onEnd = (): void => this.close();
      const onError = (error: Error): void => {
        this.closeError ??= error;
        stream.destroy();
      };
      const onClose = (): void => {
        stream.off("data", onData).off("end", onEnd).off("error", onError).off("close", onClose);
        this.#open = false;
        this.#failWaiting();
        resolve();
      };
      if (stream.destroyed) onClose();
      else stream.on("data", onData).on("end", onEnd).on("error", onError).on("close", onClose);
    });
  }

  /**
   * Ask for something and wait for the answer. Rejects with RpcError if the other end refuses,
   * RpcTimeout if it says nothing in time, and a plain Error if the connection goes away.
   */
  call(method: string, params?: unknown, timeoutMs?: number): Promise<unknown> {
    if (!this.#open) return Promise.reject(new Error(`Cannot call ${method}: the connection is closed.`));
    // Ids are numbers counting up from 1, as in the official clients
    // (microduck-companion/src/lane.rs:116, 198-199; microduck-app/src-tauri/src/session.rs:348).
    const id = ++this.#lastId;
    let line: string;
    try {
      // A call with nothing to say still sends `"params": {}`: a missing `params` reads as null,
      // which a method that takes parameters refuses (duck-ipc-proto/src/lib.rs:2346-2400).
      line = this.#encode({ jsonrpc: "2.0", id, method, params: params ?? {} });
    } catch (error) {
      return Promise.reject(error);
    }
    return new Promise<unknown>((resolve, reject) => {
      const allowed = timeoutMs ?? this.#callTimeoutMs;
      const timer = setTimeout(() => {
        this.#waiting.delete(id);
        reject(new RpcTimeout(method, allowed));
      }, allowed);
      this.#waiting.set(id, { method, resolve, reject, timer });
      this.#stream.write(line);
    });
  }

  /** Say something that gets no answer. Returns false if the connection is closed. */
  notify(method: string, params?: unknown): boolean {
    if (!this.#open) return false;
    this.#stream.write(this.#encode({ jsonrpc: "2.0", method, params: params ?? {} }));
    return true;
  }

  /**
   * Hear what the other end says unasked. Returns a function that stops listening. A listener
   * that throws ends the connection, and `closeError` is what it threw.
   */
  onNotification(listener: NotificationListener): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  /** Send what is already written, then hang up. Calls still waiting are rejected. */
  close(): void {
    if (!this.#open) return;
    this.#open = false;
    this.#failWaiting();
    const stream = this.#stream;
    if (stream.destroyed) return;
    stream.end();
    const timer = setTimeout(() => stream.destroy(), CLOSE_GRACE_MS);
    void this.closed.then(() => clearTimeout(timer));
  }

  #encode(message: object): string {
    const text = JSON.stringify(message);
    const bytes = Buffer.byteLength(text);
    if (bytes > this.#maxRequestBytes) {
      throw new Error(`This request is ${bytes} bytes long and the other end accepts at most ${this.#maxRequestBytes}.`);
    }
    return `${text}\n`;
  }

  #failWaiting(): void {
    for (const waiting of this.#waiting.values()) {
      clearTimeout(waiting.timer);
      waiting.reject(
        new Error(`The connection closed before ${waiting.method} was answered.`, { cause: this.closeError ?? undefined }),
      );
    }
    this.#waiting.clear();
  }

  #onLine(text: string | null): void {
    if (text === null) {
      this.ignoredLines += 1;
      return;
    }
    const line = text.endsWith("\r") ? text.slice(0, -1) : text;
    if (line === "") return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      this.ignoredLines += 1;
      return;
    }
    if (typeof message !== "object" || message === null || Array.isArray(message)) {
      this.ignoredLines += 1;
      return;
    }
    const fields = message as Record<string, unknown>;
    if (typeof fields.method === "string") {
      // The other end never calls us, so anything with a method is something it is telling us.
      try {
        for (const listener of [...this.#listeners]) listener(fields.method, fields.params);
      } catch (error) {
        // Left to unwind through the stream, the error would take the rest of this chunk's
        // lines with it, answers included. So the connection stops here, and says why.
        this.closeError ??= error instanceof Error ? error : new Error(String(error));
        this.close();
      }
      return;
    }
    const waiting = typeof fields.id === "number" ? this.#waiting.get(fields.id) : undefined;
    if (!waiting) {
      // Includes the robot's `"id": null` reply to a line it could not parse.
      this.unmatchedReplies += 1;
      return;
    }
    this.#waiting.delete(fields.id as number);
    clearTimeout(waiting.timer);
    if (fields.error === undefined || fields.error === null) waiting.resolve(fields.result);
    else waiting.reject(asRpcError(fields.error));
  }
}

function asRpcError(error: unknown): RpcError {
  const fields = (typeof error === "object" && error !== null ? error : {}) as Record<string, unknown>;
  if (typeof fields.code === "number" && typeof fields.message === "string") {
    return new RpcError(fields.code, fields.message, fields.data);
  }
  return new RpcError(RPC.INTERNAL_ERROR, "The other end sent an error that could not be read.", error);
}
