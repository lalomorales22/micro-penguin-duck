// A stock duck over Wi-Fi, opened with its setup code.
//
// The robot's Wi-Fi door (its "lane", TCP 9444) lets a program read its status
// and press its buttons — wake up, rest, do a trick, make a sound, switch
// between feet and wheels, fetch a policy — and refuses everything continuous:
// no stick driving, no head, no live joint stream (btd/src/route.rs). So this
// is a status card and a row of buttons, not a remote. Driving needs the app's
// companion on the duck (Duck page, "Flash now").
import { EventEmitter } from "node:events";
import { RPC, RpcError, RpcTimeout } from "../duck/jsonrpc.ts";
import { DuckLane } from "../duck/lane.ts";
import { parseSetupCode } from "../duck/setup-code.ts";

export interface WifiDuck {
  /** The address it was reached at, as typed. */
  host: string;
  name: string | null;
  serial: string | null;
  api: number | null;
  daemon: string | null;
  volts: number | null;
  percent: number | null;
  healthy: boolean;
  reason: string | null;
  mode: "walk" | "roller" | null;
  /** The policy is switched on. */
  awake: boolean | null;
  /** Standing at its home pose, ready for a trick. */
  standing: boolean | null;
  sitting: boolean | null;
  skills: string[];
}

export type WifiAction =
  | { do: "start" }
  | { do: "stand" }
  | { do: "hold" }
  | { do: "rest" }
  | { do: "skill"; name: string }
  | { do: "sound"; tag: string }
  | { do: "mode"; mode: "walk" | "roller" };

export type WifiResult = { ok: true } | { ok: false; reason: string };

const POLL_MS = 3000;

/** "duck.local", "192.168.1.20" or "host:9444". */
export function splitHost(text: string): { host: string; port: number | undefined } {
  const trimmed = text.trim().replace(/^[a-z]+:\/\//i, "").replace(/\/.*$/, "").replace(/:+$/, "");
  const match = /^(.*):(\d{1,5})$/.exec(trimmed);
  if (match && !match[1].includes(":")) return { host: match[1], port: Number(match[2]) };
  return { host: trimmed, port: undefined };
}

/** Why a call did not work, as a sentence. */
function explain(error: unknown): string {
  if (error instanceof RpcError) {
    if (error.code === RPC.PERMISSION_DENIED) return "the duck does not allow that over Wi-Fi";
    if (error.code === RPC.METHOD_NOT_FOUND) return "this duck's software does not know how";
    return error.message;
  }
  if (error instanceof RpcTimeout) return "the duck did not answer in time";
  return (error as Error).message;
}

export class WifiSession extends EventEmitter<{ change: [duck: WifiDuck]; lost: [reason: string] }> {
  readonly duck: WifiDuck;
  readonly #lane: DuckLane;
  #timer: NodeJS.Timeout | null = null;
  #polling = false;
  #closed = false;

  private constructor(lane: DuckLane, host: string) {
    super();
    this.#lane = lane;
    this.duck = {
      host, name: null, serial: null, api: lane.greeting?.api_version ?? null, daemon: lane.greeting?.daemon_version ?? null,
      volts: null, percent: null, healthy: true, reason: null, mode: null, awake: null, standing: null, sitting: null, skills: [],
    };
  }

  /**
   * Open the door. `code` is the setup code as typed, pasted or scanned.
   * Rejects with an Error whose message is a sentence for the duck's owner.
   */
  static async open(host: string, code: string): Promise<WifiSession> {
    const parsed = parseSetupCode(code);
    const where = splitHost(host);
    if (!where.host) throw new Error("Type the duck's address: its name on your network (like duck-1a2b.local) or its IP address.");
    const lane = await DuckLane.connect({ host: where.host, port: where.port, code: parsed });
    const session = new WifiSession(lane, host.trim());
    session.duck.name = parsed.robotId;
    session.duck.serial = parsed.serial ?? null;
    await session.#refresh(true);
    session.#timer = setInterval(() => void session.#refresh(false), POLL_MS);
    void lane.closed.then(() => {
      if (session.#closed) return;
      session.close();
      session.emit("lost", "The Wi-Fi connection to the duck closed.");
    });
    return session;
  }

  /** Ask the duck how it is. This is also what keeps the door open: it closes after a minute of silence. */
  async #refresh(first: boolean): Promise<void> {
    if (this.#polling || this.#closed) return;
    this.#polling = true;
    const duck = this.duck;
    const ask = async <T>(method: string): Promise<T | null> => {
      try {
        return (await this.#lane.call(method, {}, 6000)) as T;
      } catch {
        return null;
      }
    };
    try {
      if (first) {
        const info = await ask<{ name?: string; serial?: string }>("system.info");
        if (typeof info?.name === "string" && info.name) duck.name = info.name;
        if (typeof info?.serial === "string" && info.serial) duck.serial = info.serial;
      }
      const health = await ask<{ healthy?: boolean; reason?: string; battery?: { volts?: number; percent?: number } }>("robot.health");
      if (health) {
        duck.healthy = health.healthy !== false;
        duck.reason = typeof health.reason === "string" ? health.reason : null;
        duck.volts = typeof health.battery?.volts === "number" ? health.battery.volts : null;
        duck.percent = typeof health.battery?.percent === "number" ? health.battery.percent : null;
      }
      const policies = await ask<{ mode?: string; enabled?: boolean; homed?: boolean; sitting?: boolean; skills?: unknown[] }>("robot.policies");
      if (policies) {
        if (policies.mode === "walk" || policies.mode === "roller") duck.mode = policies.mode;
        duck.awake = typeof policies.enabled === "boolean" ? policies.enabled : null;
        duck.standing = typeof policies.homed === "boolean" ? policies.homed : null;
        duck.sitting = typeof policies.sitting === "boolean" ? policies.sitting : null;
        if (Array.isArray(policies.skills)) duck.skills = policies.skills.filter((s): s is string => typeof s === "string");
      } else {
        const mode = await ask<{ mode?: string }>("robot.mode");
        if (mode?.mode === "walk" || mode?.mode === "roller") duck.mode = mode.mode;
      }
      if (!this.#closed) this.emit("change", duck);
    } finally {
      this.#polling = false;
    }
  }

  /** Press one of the duck's buttons. A refusal comes back as a reason, not an exception. */
  async act(action: WifiAction): Promise<WifiResult> {
    if (this.#closed) return { ok: false, reason: "the connection is closed" };
    const call = (): Promise<unknown> => {
      switch (action.do) {
        case "start":
          return this.#lane.call("robot.enable", { on: true });
        case "stand":
          return this.#lane.call("robot.init", {});
        case "hold":
          return this.#lane.call("robot.enable", { on: false });
        case "rest":
          return this.#lane.call("robot.rest", {});
        case "skill":
          // The robot has one button for sitting and standing.
          return this.#lane.call("robot.do", { skill: action.name === "sit" || action.name === "stand" ? "sit_toggle" : action.name === "crouch" ? "ground_pick" : action.name });
        case "sound":
          return this.#lane.call("robot.sound", { tag: action.tag });
        case "mode":
          return this.#lane.call("robot.setMode", { mode: action.mode });
      }
    };
    try {
      const answer = (await call()) as { accepted?: boolean; reason?: string } | null;
      void this.#refresh(false);
      if (answer && answer.accepted === false) return { ok: false, reason: answer.reason ?? "the duck refused" };
      return { ok: true };
    } catch (error) {
      return { ok: false, reason: explain(error) };
    }
  }

  /**
   * Have the duck download a policy from a Hugging Face model repo. It can take
   * minutes. The answer is the robot's own description of what it fetched.
   */
  async fetchPolicy(repo: string, file?: string): Promise<{ ok: true; fetched: unknown } | { ok: false; reason: string }> {
    try {
      const fetched = await this.#lane.call("policy.fetch", file ? { repo, file } : { repo }, 11 * 60_000);
      return { ok: true, fetched };
    } catch (error) {
      return { ok: false, reason: explain(error) };
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#timer) clearInterval(this.#timer);
    this.#lane.close();
  }

  get closed(): boolean {
    return this.#closed;
  }
}
