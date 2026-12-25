// A stand-in for a robot's lane door, for tests and for working with no robot on the desk:
// duck-gateway's handshake (duck-gateway/src/main.rs:142-170) in front of btd's lane loop
// (btd/src/lane.rs:76-140), with a handler where the robot's daemons would be.
import net from "node:net";
import type { Duplex } from "node:stream";
import { LineSplitter, RPC, RpcError } from "./jsonrpc.ts";
import { LANE_IDLE_MS, LANE_MAX_REQUEST } from "./lane.ts";
import { acceptSecure } from "./secure-stream.ts";
import type { SetupCode } from "./setup-code.ts";

/** duck-gateway serves this many sessions and drops any caller beyond them (main.rs:28, 96-100). */
const MAX_SESSIONS = 8;

/** Answers one request. Throw an RpcError to answer with that error. */
export type FakeRobotHandler = (method: string, params: unknown) => unknown | Promise<unknown>;

export interface FakeRobotOptions {
  code: SetupCode;
  /** The port to listen on. 0, the default, picks a free one. */
  lanePort?: number;
  handler: FakeRobotHandler;
  /** The address to listen on. Default 127.0.0.1. */
  listenHost?: string;
  /** Hang up after this long without a request. Default 60 s, the robot's. */
  idleMs?: number;
}

export interface FakeRobot {
  lanePort: number;
  /** Stop listening and drop every open lane. */
  close(): Promise<void>;
}

export async function startFakeRobot(options: FakeRobotOptions): Promise<FakeRobot> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    if (sockets.size >= MAX_SESSIONS) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    acceptSecure(socket, options.code).then(
      (lane) => serveLane(lane, options.handler, options.idleMs ?? LANE_IDLE_MS),
      // A caller without the code has already been dropped without a word, as the gateway does.
      () => {},
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.lanePort ?? 0, options.listenHost ?? "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  return {
    lanePort: (server.address() as net.AddressInfo).port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
      }),
  };
}

function serveLane(lane: Duplex, handler: FakeRobotHandler, idleMs: number): void {
  const splitter = new LineSplitter(LANE_MAX_REQUEST);
  const hangUp = (): void => void lane.destroy();
  let idle = setTimeout(hangUp, idleMs);

  const reply = (message: object): void => {
    if (!lane.destroyed) lane.write(`${JSON.stringify(message)}\n`);
  };

  const answer = async (line: string): Promise<void> => {
    let request: { id?: unknown; method?: unknown; params?: unknown } | null = null;
    try {
      request = JSON.parse(line);
    } catch {
      // Handled just below: it is not a request either.
    }
    if (typeof request?.method !== "string") {
      // No id is taken from a line that is not a request, so the reply carries null
      // (btd/src/session.rs:138-147).
      reply({ jsonrpc: "2.0", id: null, error: { code: RPC.PARSE_ERROR, message: "this line is not a JSON-RPC request" } });
      return;
    }
    // A request without an id is a notification and is never answered (session.rs:150-161).
    const id = request.id ?? null;
    const fail = (code: number, message: string, data?: unknown): void => {
      if (id !== null) reply({ jsonrpc: "2.0", id, error: data === undefined ? { code, message } : { code, message, data } });
    };
    try {
      const result = await handler(request.method, request.params);
      if (id !== null) reply({ jsonrpc: "2.0", id, result: result === undefined ? null : result });
    } catch (error) {
      if (error instanceof RpcError) fail(error.code, error.message, error.data);
      else fail(RPC.INTERNAL_ERROR, error instanceof Error ? error.message : String(error));
    }
  };

  lane.on("error", () => {});
  lane.on("close", () => clearTimeout(idle));
  lane.on("data", (chunk: Buffer) => {
    for (const text of splitter.push(chunk)) {
      // A line too long to be a request closes the lane (lane.rs:104-107).
      if (text === null) return hangUp();
      const line = text.endsWith("\r") ? text.slice(0, -1) : text;
      if (line === "") continue;
      // Only a request renews the lease (lane.rs:113).
      clearTimeout(idle);
      idle = setTimeout(hangUp, idleMs);
      void answer(line);
    }
    // The robot does not wait for the newline of an over-long line (lane.rs:164-169).
    if (splitter.overflowing) hangUp();
  });
}
