// A local door a web page can knock on to reach a robot's video signalling.
//
// A page cannot speak Noise, so this listens on the loopback, takes the page's WebSocket upgrade
// and carries its raw bytes through an authenticated tunnel to duck-gateway's media door on port
// 9443, which hands them to mediad's signaller (duck-gateway/src/main.rs:35-37, 156-162). It is
// what the phone app's media_proxy.rs and `duckctl open` (duckctl/src/console.rs) do. Nothing
// here understands WebSocket: after the request head it is all bytes.
//
// Loopback is not private: any page in any tab, and any local program, can connect to a loopback
// port (console.rs:17-26). So a connection is tunnelled only if its path holds this run's random
// token and its Origin is one the caller listed.
import { randomBytes, timingSafeEqual } from "node:crypto";
import net from "node:net";
import type { Duplex } from "node:stream";
import { connectSecure } from "./secure-stream.ts";
import type { SetupCode } from "./setup-code.ts";

/** duck-gateway's `--listen` (duck-gateway/src/main.rs:35; console.rs:38). */
export const SIGNAL_PORT = 9443;
/** A request head longer than this is not a browser's upgrade (console.rs:43). */
const MAX_HEAD = 16 * 1024;
/** How long a caller has to send its request head (microduck-app/src-tauri/src/media_proxy.rs:136). */
const HEAD_TIMEOUT_MS = 10_000;
/** How long one side gets to take what was already sent its way, once the other side has gone. */
const FLUSH_GRACE_MS = 2_000;

const refusal = (status: string): string => `HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`;

/**
 * The bytes to forward when `head` is this run's upgrade from a listed page, otherwise null
 * (console.rs:275-298). Only the request line changes, to the `GET /` mediad expects; Host and
 * every other header go through untouched (console.rs:295-296, media_proxy.rs:167-168).
 */
export function admit(head: Buffer, token: string, allowOrigins: readonly string[]): Buffer | null {
  const expected = Buffer.from(`GET /${token} HTTP/1.1\r\n`);
  // Compared in constant time, because the token is the secret part of the address.
  if (head.length < expected.length || !timingSafeEqual(head.subarray(0, expected.length), expected)) return null;

  const end = head.indexOf("\r\n\r\n");
  const headers = head.subarray(expected.length, end < 0 ? head.length : end).toString("latin1");
  const origins: string[] = [];
  for (const line of headers.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon >= 0 && line.slice(0, colon).toLowerCase() === "origin") origins.push(line.slice(colon + 1).trim());
  }
  // A browser sends exactly one Origin and will not let a page forge it.
  if (origins.length !== 1 || !allowOrigins.includes(origins[0])) return null;

  return Buffer.concat([Buffer.from("GET / HTTP/1.1\r\n"), head.subarray(expected.length)]);
}

/**
 * Close `stream` once everything written to it has gone out. Upstream waits for each write
 * before it reads on (duck-auth/src/tcp.rs:101, 111), so what one side said last still reaches
 * the other when the tunnel ends. Unlike upstream, a reader that has stalled is not waited for
 * beyond a moment: a page that has gone must not keep one of the robot's few sessions.
 */
export function closeWhenFlushed(stream: Duplex, graceMs: number = FLUSH_GRACE_MS): void {
  if (stream.destroyed) return;
  const cut = (): void => void stream.destroy();
  if (stream.writableFinished) return cut();
  const timer = setTimeout(cut, graceMs);
  stream.once("finish", cut).once("close", () => clearTimeout(timer));
  stream.end();
}

/**
 * Carry bytes both ways between the two sides of a tunnel. When either side stops, the whole
 * tunnel stops (duck-auth/src/tcp.rs:116-119), the other side first taking what was already sent
 * its way.
 */
export function join(local: Duplex, remote: Duplex): void {
  const stopWith = (gone: Duplex, other: Duplex): void => {
    if (gone.destroyed) closeWhenFlushed(other);
    else gone.once("close", () => closeWhenFlushed(other));
  };
  stopWith(local, remote);
  stopWith(remote, local);
  if (local.destroyed || remote.destroyed) return;
  local.pipe(remote);
  remote.pipe(local);
}

/** One request head, through its blank line (console.rs:204-218), with whatever arrived stuck to it. */
function readHead(socket: net.Socket): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    let head: Buffer = Buffer.alloc(0);
    const stop = (problem?: string): void => {
      clearTimeout(timer);
      socket.off("data", onData).off("close", onClose);
      socket.pause();
      if (problem) reject(new Error(problem));
      else resolve(head);
    };
    const onData = (chunk: Buffer): void => {
      head = Buffer.concat([head, chunk]);
      if (head.includes("\r\n\r\n")) stop();
      else if (head.length > MAX_HEAD) stop("the request head is too large");
    };
    const onClose = (): void => stop("the connection closed mid-request");
    const timer = setTimeout(() => stop("no request arrived in time"), HEAD_TIMEOUT_MS);
    socket.on("data", onData).on("close", onClose);
  });
}

export interface SignalProxyOptions {
  /** The robot's address. */
  host: string;
  port?: number;
  code: SetupCode;
  /** The origins of the pages allowed to connect, for example `http://localhost:5173`. */
  allowOrigins: string[];
  /** Where to listen. Default 127.0.0.1. */
  listenHost?: string;
  /** For each connection to the robot. Default 10 s. */
  timeoutMs?: number;
}

export interface SignalProxy {
  port: number;
  /** 32 hex characters. The page connects to `ws://<listenHost>:<port>/<token>`. */
  token: string;
  /** Stop listening and cut every tunnel. */
  close(): void;
}

/**
 * Open the local door. Rejects with a LinkError, before listening at all, if the robot cannot
 * be reached with this setup code.
 */
export async function openSignalProxy(options: SignalProxyOptions): Promise<SignalProxy> {
  if (options.allowOrigins.length === 0) {
    throw new Error("openSignalProxy needs at least one allowed origin: with none, no page could ever connect.");
  }
  const robot = {
    host: options.host,
    port: options.port ?? SIGNAL_PORT,
    code: options.code,
    timeoutMs: options.timeoutMs,
  };
  // Prove the code before anyone is told to open a page (console.rs:79-82).
  (await connectSecure(robot)).destroy();

  // 128 random bits from the system's generator (console.rs:165-170).
  const token = randomBytes(16).toString("hex");
  const live = new Set<Duplex>();
  const track = (stream: Duplex): void => {
    live.add(stream);
    stream.on("error", () => {});
    stream.once("close", () => live.delete(stream));
  };

  const serve = async (local: net.Socket): Promise<void> => {
    track(local);
    const forward = admit(await readHead(local), token, options.allowOrigins);
    if (!forward) {
      // console.rs:254-257.
      local.end(refusal("403 Forbidden"), () => local.destroy());
      return;
    }
    // Every admitted connection gets a tunnel of its own (console.rs:259).
    let remote: Duplex;
    try {
      remote = await connectSecure(robot);
    } catch {
      local.end(refusal("502 Bad Gateway"), () => local.destroy());
      return;
    }
    track(remote);
    // The head goes first, even from a caller that has hung up by now (console.rs:259-264).
    remote.write(forward);
    join(local, remote);
  };

  const server = net.createServer((local) => {
    serve(local).catch(() => local.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, options.listenHost ?? "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  return {
    port: (server.address() as net.AddressInfo).port,
    token,
    close(): void {
      server.close();
      for (const stream of live) stream.destroy();
    },
  };
}
