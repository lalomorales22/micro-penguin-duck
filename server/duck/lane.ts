// A JSON-RPC session with a robot over Wi-Fi: its "lane" (btd/src/lane.rs), behind the second
// door of duck-gateway (duck-gateway/src/main.rs:40-43, 163-170). After the secure handshake the
// lane is plain JSON lines, already authenticated (lane.rs:85-87).
//
// What the robot holds a caller to:
//   - a request line is at most 8 KiB; a longer one closes the lane (lane.rs:104-107);
//   - 60 seconds without a request closes the lane (lane.rs:45, 95-98, 113). The official
//     clients do not keep it alive: they open a new one when they next need it
//     (microduck-app/src-tauri/src/wifi_lane.rs:172-190, microduck-companion/src/lane.rs:178-183).
import net from "node:net";
import { JsonRpcLine, RpcError, RpcTimeout } from "./jsonrpc.ts";
import { connectSecure, LinkError } from "./secure-stream.ts";
import type { SetupCode } from "./setup-code.ts";

/** duck-gateway's `--lane-listen` (duck-gateway/src/main.rs:40; microduck-app/src-tauri/src/wifi_lane.rs:94). */
export const LANE_PORT = 9444;
/** duck-ble/src/framing.rs:27, MAX_LINE. */
export const LANE_MAX_REQUEST = 8 * 1024;
/** btd/src/lane.rs:45, IDLE. */
export const LANE_IDLE_MS = 60_000;
/** The protocol version this code was written against (duck-ipc-proto/src/lib.rs:790). */
export const API_VERSION = 79;
/** duck-ipc-proto/src/lib.rs:862. */
export const ROBOTD_SOCKET = "/run/robotd.sock";
/** robotd/src/main.rs:74, MAX_LINE. */
const ROBOTD_MAX_REQUEST = 64 * 1024;

/** The robot's answer to `hello` (duck-ipc-proto/src/lib.rs:5045-5053). */
export interface Greeting {
  api_version: number;
  daemon_version: string | null;
  revision: string | null;
}

export interface DuckLaneOptions {
  host: string;
  port?: number;
  code: SetupCode;
  /** For connecting and authenticating, and again for the greeting. Default 10 s, then 15 s. */
  timeoutMs?: number;
  /**
   * Send the opening `hello`. Default true. The official lane clients send nothing when a lane
   * opens (wifi_lane.rs, microduck-companion/src/lane.rs), so `false` is exactly what they do.
   */
  hello?: boolean;
}

export class DuckLane extends JsonRpcLine {
  /** What the robot answered to `hello`, when it was asked and answered. */
  greeting: Greeting | null = null;
  /** The robot's refusal of `hello`, if it refused. The lane is open all the same. */
  greetingError: RpcError | null = null;

  /**
   * Open a lane to the robot at `host`. Rejects with a LinkError when the robot cannot be reached,
   * does not accept the setup code, or accepts it and then does not answer.
   */
  static async connect(options: DuckLaneOptions): Promise<DuckLane> {
    const stream = await connectSecure({
      host: options.host,
      port: options.port ?? LANE_PORT,
      code: options.code,
      timeoutMs: options.timeoutMs,
    });
    const lane = new DuckLane(stream, { maxRequestBytes: LANE_MAX_REQUEST });
    if (options.hello === false) return lane;
    try {
      // The greeting the official app opens its session with: the version, and no `client`,
      // which a v59 robot refuses (microduck-app/src-tauri/src/session.rs:671-677). The app
      // sends it over Bluetooth; `hello` is allowed on the lane too (btd/src/route.rs:83).
      const answer = await lane.call("hello", { api_version: API_VERSION }, options.timeoutMs);
      if (typeof (answer as Greeting | null)?.api_version === "number") lane.greeting = answer as Greeting;
    } catch (error) {
      if (error instanceof RpcError) {
        lane.greetingError = error;
      } else {
        // The gateway is there and the service behind its lane door is not (duck-gateway/src/
        // main.rs:116-119, 164-165), or it is there and silent.
        lane.close();
        throw new LinkError(
          error instanceof RpcTimeout ? "timeout" : "closed",
          "The duck accepted the setup code, but nothing answered on its control connection. Try again in a moment; if it keeps happening, restart the duck.",
          error,
        );
      }
    }
    return lane;
  }
}

/**
 * A JSON-RPC session with robotd through its Unix socket, for code running on the robot itself.
 * Plain lines: the socket's permissions are the only protection.
 */
export function connectRobotdSocket(path: string = ROBOTD_SOCKET): Promise<JsonRpcLine> {
  return new Promise<JsonRpcLine>((resolve, reject) => {
    const socket = net.connect({ path });
    const onError = (error: NodeJS.ErrnoException): void => {
      socket.destroy();
      const why =
        error.code === "ENOENT" || error.code === "ECONNREFUSED"
          ? "nothing is listening there. robotd is not running, or this is not the robot."
          : error.code === "EACCES"
            ? "this user is not allowed to use it."
            : error.message;
      reject(new Error(`Could not open ${path}: ${why}`, { cause: error }));
    };
    socket.once("error", onError);
    socket.once("connect", () => {
      socket.off("error", onError);
      resolve(new JsonRpcLine(socket, { maxRequestBytes: ROBOTD_MAX_REQUEST }));
    });
  });
}
