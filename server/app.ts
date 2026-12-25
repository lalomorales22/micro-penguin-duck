// What every part of the server shares.
import type { WebSocket } from "ws";
import type { Lab } from "./lab.ts";
import type { StageBase } from "./stage-base.ts";
import type { Store } from "./store.ts";

export interface App {
  readonly version: string;
  readonly root: string;
  readonly port: number;
  readonly store: Store;
  /** The duck everybody is looking at: the simulator, or a real duck. */
  stage: StageBase;
  /** The invisible ducks that try moves out. There are none when the app runs on the duck itself. */
  readonly lab: Lab | null;
  /** Send a JSON message to every connected screen. */
  broadcast(message: object): void;
  /** Every connected screen. */
  readonly sockets: Set<WebSocket>;
}
