// A real duck, driven through robotd — the daemon that owns its motors.
//
// This is the same `DuckDriver` the simulator implements, speaking robotd's
// JSON-RPC (duck-ipc-proto) over any connection that carries it whole: the
// Unix socket on the robot itself, that socket forwarded over SSH, or the
// practice robot. (The robot's Wi-Fi lane and Bluetooth refuse the driving
// calls, so they are handled elsewhere.)
//
// Two connections, as the protocol notes advise: one for commands, one that
// only listens to the state stream.
import { EventEmitter } from "node:events";
import net from "node:net";
import type { DoResult, DriverStatus, DuckDriver } from "../../shared/link/driver.ts";
import type { Mode } from "../../shared/robot/manifest.ts";
import type { Seat } from "../../shared/runtime/controller.ts";
import { JsonRpcLine } from "../duck/jsonrpc.ts";

/** What the app keeps of one robot.state frame. */
export interface RobotFrame {
  time: number;
  /** The fifteen servo angles, radians, in the model's order. */
  joints: number[];
  x: number;
  y: number;
  yaw: number;
  /** The trunk's orientation from the IMU [w, x, y, z]. */
  quat: [number, number, number, number];
  /** What is driving the joints: walk, stand, sit, rise, a skill's name, homing, held, limp_fall, limp_pose, rest. */
  policy: string;
  fallen: boolean;
  limp: boolean;
  pickedUp: boolean;
  applied: [number, number, number];
}

export interface RobotHealth {
  healthy: boolean;
  reason: string | null;
  volts: number | null;
  percent: number | null;
}

export interface RobotIdentity {
  name: string | null;
  serial: string | null;
  apiVersion: number | null;
  daemon: string | null;
}

interface Intent { accepted?: boolean; reason?: string }
interface Policies { mode?: string; enabled?: boolean; homed?: boolean; sitting?: boolean; skills?: string[]; slots?: unknown }

/** What one policy slot is running (duck-ipc-proto `PolicySlot`). */
export interface RobotSlot {
  /** "walk", "stand", "sitstand", "ground_pick", "kick_left", "kick_right" or "roulade". */
  slot: string;
  /** The file running in it; null when this robot has no such slot. */
  path: string | null;
  /** "official", "community" or "local". */
  origin: string | null;
  /** Whether a file other than the robot's own was asked for. */
  overridden: boolean;
  /** Why it is not running the file that was asked for. */
  error: string | null;
}

/** One skill in the robot's table (duck-ipc-proto `SkillParams`), as far as this app uses it. */
export interface RobotSkill {
  name: string;
  path: string | null;
  duration: number | null;
  /** True for one that was added to this robot; false for one its software ships. */
  overridden: boolean;
  error: string | null;
  /** What it is fed while it runs, when that is not zeros (a held pose's numbers). */
  command: [number, number, number] | null;
  /** Seconds it is eased back for afterwards, when the robot says. */
  unwindS: number | null;
}

/** What `robot.setSkill` takes (duck-ipc-proto `SkillParams`). The robot refuses any field it does not know. */
export interface SkillParams {
  name: string;
  path: string;
  duration: number;
  command?: [number, number, number];
  unwind?: [number, number, number];
  unwind_s?: number;
  chain?: boolean;
  action_scale?: number;
  entry_pose?: "standing" | "seated";
}

export interface RobotBrains {
  slots: RobotSlot[];
  skills: RobotSkill[];
  /** Names `robot.do` answers to that the robot drives itself. */
  builtIn: string[];
}

/** How a change to the robot's networks ended. `note` is set when there was nothing to do. */
export type BrainResult = { ok: true; note?: string } | { ok: false; reason: string };

const text = (value: unknown): string | null => (typeof value === "string" && value ? value : null);

function parseSlots(raw: unknown): RobotSlot[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item): RobotSlot[] => {
    const s = item as Record<string, unknown> | null;
    if (!s || typeof s.slot !== "string") return [];
    return [{ slot: s.slot, path: text(s.path), origin: text(s.origin), overridden: s.overridden === true, error: text(s.error) }];
  });
}

const SEND_EVERY_MS = 40;
/** After the sticks are let go, a few more zero commands are sent, then silence (the robot's deadman does the rest). */
const ZEROS_AFTER_RELEASE = 5;
/** `robot.do` answers "queued": allow this long for the skill to show up in the state stream. */
const SKILL_GRACE_MS = 700;
const IDLE_LABELS = new Set(["walk", "stand"]);
const DOWN_LABELS = new Set(["held", "homing", "limp_fall", "limp_pose", "rest"]);

const finite = (value: unknown, fallback = 0): number => (typeof value === "number" && Number.isFinite(value) ? value : fallback);

/** Open robotd's socket (or one forwarded from the robot) as a JSON-RPC line. */
export function openSocket(path: string): Promise<JsonRpcLine> {
  return new Promise<JsonRpcLine>((resolve, reject) => {
    const socket = net.connect({ path });
    const failed = (error: NodeJS.ErrnoException): void => {
      socket.destroy();
      const why = error.code === "ENOENT" || error.code === "ECONNREFUSED" ? "nothing is listening there" : error.code === "EACCES" ? "this user may not use it" : error.message;
      reject(new Error(`Could not open the robot's control socket at ${path}: ${why}.`));
    };
    socket.once("error", failed);
    socket.once("connect", () => {
      socket.off("error", failed);
      resolve(new JsonRpcLine(socket, { maxRequestBytes: 64 * 1024, maxReplyBytes: 256 * 1024 }));
    });
  });
}

export function parseFrame(raw: unknown): RobotFrame | null {
  if (!raw || typeof raw !== "object") return null;
  const f = raw as Record<string, any>;
  if (!Array.isArray(f.joints) || f.joints.length < 15) return null;
  const quat = Array.isArray(f.imu?.quat) && f.imu.quat.length === 4 ? f.imu.quat.map((x: unknown) => finite(x)) : [1, 0, 0, 0];
  const length = Math.hypot(quat[0], quat[1], quat[2], quat[3]);
  const position = Array.isArray(f.odom?.position) ? f.odom.position : [0, 0, 0];
  const applied = Array.isArray(f.move?.applied) ? f.move.applied : [0, 0, 0];
  return {
    time: finite(f.t),
    joints: f.joints.slice(0, 15).map((x: unknown) => finite(x)),
    x: finite(position[0]),
    y: finite(position[1]),
    yaw: finite(f.odom?.yaw),
    quat: length > 0.5 ? (quat.map((x: number) => x / length) as RobotFrame["quat"]) : [1, 0, 0, 0],
    policy: typeof f.policy === "string" ? f.policy : "held",
    fallen: f.safety?.fallen === true,
    limp: f.safety?.limp === true,
    pickedUp: f.safety?.picked_up === true,
    applied: [finite(applied[0]), finite(applied[1]), finite(applied[2])],
  };
}

export interface RobotdEvents {
  frame: [frame: RobotFrame];
  /** The connection is gone; the reason is a sentence. */
  lost: [reason: string];
}

export class RobotdDriver extends EventEmitter<RobotdEvents> implements DuckDriver {
  identity: RobotIdentity = { name: null, serial: null, apiVersion: null, daemon: null };
  health: RobotHealth = { healthy: true, reason: null, volts: null, percent: null };
  /** The newest frame of the state stream. */
  frame: RobotFrame | null = null;
  /** Skills the robot says it can run. */
  skills: string[] = [];
  /** Sounds it was asked to make, newest last. */
  readonly sounds: { tag: string; time: number }[] = [];

  readonly #commands: JsonRpcLine;
  readonly #stream: JsonRpcLine;
  #mode: Mode = "walk";
  #policies: Policies = {};
  #twist = { vx: 0, vy: 0, vyaw: 0, zeros: 0, dirty: false };
  #head = "";
  #pose = "";
  #mouth = -1;
  #skillUntil = 0;
  #soundCount = 0;
  #timers: NodeJS.Timeout[] = [];
  #closed = false;

  private constructor(commands: JsonRpcLine, stream: JsonRpcLine) {
    super();
    this.#commands = commands;
    this.#stream = stream;
  }

  /**
   * Connect and start listening. `open` is called twice (commands, stream).
   * Rejects with a sentence when the robot cannot be reached or does not
   * speak the protocol.
   */
  static async open(open: () => Promise<JsonRpcLine>, options: { client?: string; hz?: number } = {}): Promise<RobotdDriver> {
    const commands = await open();
    let stream: JsonRpcLine;
    try {
      stream = await open();
    } catch (error) {
      commands.close();
      throw error;
    }
    const driver = new RobotdDriver(commands, stream);
    try {
      await driver.#begin(options.client ?? "micro-penguin-duck", options.hz ?? 25);
    } catch (error) {
      driver.close();
      throw new Error(`The duck's control service did not answer as expected: ${(error as Error).message}`);
    }
    return driver;
  }

  async #begin(client: string, hz: number): Promise<void> {
    const greet = async (line: JsonRpcLine): Promise<Record<string, unknown> | null> => {
      try {
        return (await line.call("hello", { api_version: 79, client }, 5000)) as Record<string, unknown>;
      } catch {
        return null; // An older daemon may refuse the greeting; everything else still works.
      }
    };
    const greeting = await greet(this.#commands);
    await greet(this.#stream);
    this.identity.apiVersion = typeof greeting?.api_version === "number" ? greeting.api_version : null;
    this.identity.daemon = typeof greeting?.daemon_version === "string" ? greeting.daemon_version : null;

    await this.#refreshPolicies(true);
    await this.#refreshHealth();
    try {
      const info = (await this.#commands.call("system.info", {}, 4000)) as { name?: unknown; serial?: unknown };
      this.identity.name = typeof info?.name === "string" ? info.name : null;
      this.identity.serial = typeof info?.serial === "string" ? info.serial : null;
    } catch {
      // robotd does not serve system.info (another daemon does): the name is simply unknown here.
    }

    this.#stream.onNotification((method, params) => {
      if (method !== "robot.state") return;
      const frame = parseFrame(params);
      if (!frame) return;
      this.frame = frame;
      if (!IDLE_LABELS.has(frame.policy)) this.#skillUntil = 0;
      this.emit("frame", frame);
    });
    const subscribed = (await this.#stream.call("robot.subscribe", { hz }, 8000)) as { accepted?: boolean; skills?: unknown };
    if (subscribed?.accepted === false) throw new Error("it refused to send its state.");
    if (Array.isArray(subscribed?.skills)) this.skills = subscribed.skills.filter((s): s is string => typeof s === "string");

    this.#timers.push(setInterval(() => this.#sendTwist(), SEND_EVERY_MS));
    this.#timers.push(setInterval(() => void this.#refreshPolicies(false), 500));
    this.#timers.push(setInterval(() => void this.#refreshHealth(), 2500));
    const gone = (which: string) => (): void => this.#lose(`The ${which} connection to the duck closed.`);
    void this.#commands.closed.then(gone("command"));
    void this.#stream.closed.then(gone("state"));
  }

  async #refreshPolicies(strict: boolean): Promise<void> {
    try {
      const p = (await this.#commands.call("robot.policies", {}, 4000)) as Policies;
      this.#policies = p ?? {};
      if (p?.mode === "walk" || p?.mode === "roller") this.#mode = p.mode;
      if (Array.isArray(p?.skills)) this.skills = p.skills.filter((s): s is string => typeof s === "string");
    } catch (error) {
      if (strict) throw error;
    }
  }

  async #refreshHealth(): Promise<void> {
    try {
      const h = (await this.#commands.call("robot.health", {}, 4000)) as { healthy?: boolean; reason?: string; battery?: { volts?: number; percent?: number } };
      this.health = {
        healthy: h?.healthy !== false,
        reason: typeof h?.reason === "string" ? h.reason : null,
        volts: typeof h?.battery?.volts === "number" ? h.battery.volts : null,
        percent: typeof h?.battery?.percent === "number" ? h.battery.percent : null,
      };
    } catch {
      // Keep the last reading.
    }
  }

  #lose(reason: string): void {
    if (this.#closed) return;
    this.close();
    this.emit("lost", reason);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const timer of this.#timers) clearInterval(timer);
    this.#timers = [];
    this.#commands.close();
    this.#stream.close();
  }

  get closed(): boolean {
    return this.#closed;
  }

  get mode(): Mode {
    return this.#mode;
  }

  // ---- the driver -------------------------------------------------------------

  move(forward: number, left: number, turn: number): void {
    const t = this.#twist;
    if (forward !== t.vx || left !== t.vy || turn !== t.vyaw) t.dirty = true;
    t.vx = finite(forward);
    t.vy = finite(left);
    t.vyaw = finite(turn);
  }

  /** The twist goes out at a steady pace, newest value only: the robot stops by itself if this stops. */
  #sendTwist(): void {
    const t = this.#twist;
    const still = t.vx === 0 && t.vy === 0 && t.vyaw === 0;
    if (still && !t.dirty) {
      if (t.zeros >= ZEROS_AFTER_RELEASE) return;
      t.zeros++;
    } else if (!still) {
      t.zeros = 0;
    }
    t.dirty = false;
    this.#commands.notify("robot.move", { vx: t.vx, vy: t.vy, vyaw: t.vyaw });
  }

  head(neck: number, nod: number, yaw: number, tilt: number): void {
    const params = { neck_pitch: finite(neck), head_pitch: finite(nod), head_yaw: finite(yaw), head_roll: finite(tilt) };
    const key = JSON.stringify(params);
    if (key === this.#head) return;
    this.#head = key;
    this.#commands.notify("robot.head", params);
  }

  pose(body: { z: number; roll: number; pitch: number } | null): void {
    const params = body ? { z: finite(body.z), roll: finite(body.roll), pitch: finite(body.pitch), active: true } : { z: 0, roll: 0, pitch: 0, active: false };
    const key = JSON.stringify(params);
    if (key === this.#pose) return;
    this.#pose = key;
    this.#commands.notify("robot.pose", params);
  }

  mouth(open: number): void {
    const value = Math.max(0, Math.min(1, finite(open)));
    if (value === this.#mouth) return;
    this.#mouth = value;
    this.#commands.notify("robot.mouth", { open: value });
  }

  async do(name: string): Promise<DoResult> {
    const status = this.status();
    // The robot has one toggle for sitting, and on skates its fourth slot is the crouch.
    let skill = name;
    if (name === "sit") {
      if (status.seat !== "up") return { ok: false, reason: "already sitting" };
      skill = "sit_toggle";
    } else if (name === "stand") {
      if (status.seat === "up") return { ok: false, reason: "already standing" };
      skill = "sit_toggle";
    } else if (name === "crouch") {
      skill = "ground_pick";
    }
    const answer = await this.#intent("robot.do", { skill });
    if (answer.ok) this.#skillUntil = Date.now() + SKILL_GRACE_MS;
    return answer.ok ? { ok: true, did: name } : answer;
  }

  sound(tag: string): void {
    this.#commands.notify("robot.sound", { tag });
    this.sounds.push({ tag, time: ++this.#soundCount });
    if (this.sounds.length > 20) this.sounds.shift();
  }

  start(): void {
    void this.#intent("robot.enable", { on: true });
  }

  rest(): void {
    void this.#intent("robot.rest", {});
  }

  relax(): void {
    void this.#intent("robot.relax", {});
  }

  /** Zero the twist on the robot now, without waiting for the deadman. */
  stop(): void {
    this.move(0, 0, 0);
    void this.#intent("robot.stop", {});
  }

  /** Feet or wheels: the robot loads the other set of policies and stands up again. */
  async setMode(mode: Mode): Promise<DoResult> {
    const answer = await this.#intent("robot.setMode", { mode });
    return answer.ok ? { ok: true, did: mode } : answer;
  }

  // ---- the networks it runs ---------------------------------------------------------

  /** What every slot is running, and the skills in the robot's table. */
  async brains(): Promise<RobotBrains> {
    const [policies, table] = await Promise.all([
      this.#commands.call("robot.policies", {}, 6000) as Promise<Policies | null>,
      // Older software has no skill table: that is an empty one, not a failure.
      (this.#commands.call("robot.skills", {}, 6000) as Promise<{ skills?: unknown; built_in?: unknown } | null>).catch(() => null),
    ]);
    const skills = Array.isArray(table?.skills) ? table.skills : [];
    return {
      slots: parseSlots(policies?.slots),
      skills: skills.flatMap((item): RobotSkill[] => {
        const s = item as Record<string, unknown> | null;
        if (!s || typeof s.name !== "string") return [];
        const command = Array.isArray(s.command) && s.command.length === 3 && s.command.every((v) => typeof v === "number" && Number.isFinite(v)) ? (s.command as [number, number, number]) : null;
        return [{
          name: s.name, path: text(s.path), duration: typeof s.duration === "number" ? s.duration : null, overridden: s.overridden === true, error: text(s.error),
          command: command && command.some((v) => v !== 0) ? [command[0], command[1], command[2]] : null,
          unwindS: typeof s.unwind_s === "number" && Number.isFinite(s.unwind_s) ? s.unwind_s : null,
        }];
      }),
      builtIn: Array.isArray(table?.built_in) ? table.built_in.filter((s): s is string => typeof s === "string") : [],
    };
  }

  /**
   * Run a file in one of the robot's slots, or with `file` null give the slot
   * back to the robot's own policy. The file must already be ON THE ROBOT, at
   * an absolute path. The robot writes the choice into its own settings, so
   * it lasts across restarts until the slot is reset.
   *
   * The robot answers "accepted" and swaps at its home pose a few seconds
   * later, so this waits until `robot.policies` shows what came of it.
   */
  async loadPolicy(slot: string, file: string | null, waitMs = 20_000): Promise<BrainResult> {
    const answer = await this.#change("robot.loadPolicy", file === null ? { slot } : { slot, path: file });
    if (!answer.ok || answer.note) return answer;
    return this.#settle(waitMs, (brains) => {
      const now = brains.slots.find((s) => s.slot === slot);
      if (!now) return { ok: false, reason: `the duck has no slot called ${slot}` };
      if (now.error) return { ok: false, reason: now.error };
      if (file === null ? !now.overridden : now.path === file) return { ok: true };
      return null;
    });
  }

  /** Give every slot back to the robot's own policies. */
  async resetPolicies(waitMs = 20_000): Promise<BrainResult> {
    const answer = await this.#change("robot.loadPolicy", {});
    if (!answer.ok || answer.note) return answer;
    return this.#settle(waitMs, (brains) => (brains.slots.some((s) => s.overridden) ? null : { ok: true }));
  }

  /** Add a one-shot skill, or replace the one with this name. The file must already be on the robot. */
  async setSkill(skill: SkillParams, waitMs = 20_000): Promise<BrainResult> {
    const answer = await this.#change("robot.setSkill", skill);
    if (!answer.ok || answer.note) return answer;
    return this.#settle(waitMs, (brains) => {
      const row = brains.skills.find((s) => s.name === skill.name);
      if (row?.error) return { ok: false, reason: row.error };
      return row && row.path === skill.path && this.skills.includes(skill.name) ? { ok: true } : null;
    });
  }

  async removeSkill(name: string, waitMs = 20_000): Promise<BrainResult> {
    const answer = await this.#change("robot.removeSkill", { name });
    if (!answer.ok || answer.note) return answer;
    return this.#settle(waitMs, (brains) => (brains.skills.some((s) => s.name === name && s.overridden) ? null : { ok: true }));
  }

  /** An intent whose acceptance can carry "there was nothing to do". */
  async #change(method: string, params: object): Promise<BrainResult> {
    try {
      const answer = (await this.#commands.call(method, params, 15_000)) as Intent | null;
      if (answer && answer.accepted === false) return { ok: false, reason: answer.reason ?? "the duck refused" };
      return answer?.reason ? { ok: true, note: answer.reason } : { ok: true };
    } catch (error) {
      return { ok: false, reason: (error as Error).message };
    }
  }

  /** Ask the robot what it runs until `done` has an answer, or time runs out. */
  async #settle(waitMs: number, done: (brains: RobotBrains) => BrainResult | null): Promise<BrainResult> {
    const until = Date.now() + waitMs;
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, 400));
      if (this.#closed) return { ok: false, reason: "the connection to the duck closed" };
      try {
        await this.#refreshPolicies(true);
        const result = done(await this.brains());
        if (result) return result;
      } catch (error) {
        if (Date.now() > until) return { ok: false, reason: (error as Error).message };
      }
      if (Date.now() > until) return { ok: false, reason: "the duck accepted it, but has not said it is running it yet — look again in a moment" };
    }
  }

  /** A command whose refusal comes back as a result, not an error. */
  async #intent(method: string, params: object): Promise<{ ok: true } | { ok: false; reason: string }> {
    try {
      const answer = (await this.#commands.call(method, params, 8000)) as Intent | null;
      if (answer && answer.accepted === false) return { ok: false, reason: answer.reason ?? "the duck refused" };
      return { ok: true };
    } catch (error) {
      return { ok: false, reason: (error as Error).message };
    }
  }

  status(): DriverStatus {
    const frame = this.frame;
    const policies = this.#policies;
    const label = frame?.policy ?? "held";
    const limp = frame?.limp ?? false;
    const fallen = frame?.fallen ?? false;
    const driving = policies.enabled !== false && policies.homed !== false && frame !== null && !limp && !DOWN_LABELS.has(label);
    const seat: Seat = label === "rise" ? "rising" : label === "sit" ? (policies.sitting ? "seated" : "sitting_down") : policies.sitting ? "seated" : "up";
    const settled = IDLE_LABELS.has(label) || (label === "sit" && seat === "seated");
    return {
      mode: this.#mode,
      ready: driving,
      busy: driving && (!settled || Date.now() < this.#skillUntil),
      seat,
      // Soft while the policy is on means it let go to break a fall; soft with the policy off is just asleep.
      fallen: fallen || (limp && policies.enabled === true),
    };
  }

  /** Is the policy switched on (as far as the robot last said)? */
  get enabled(): boolean {
    return this.#policies.enabled === true;
  }
}
