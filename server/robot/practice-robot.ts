// A practice robot: the simulated duck behind the real robot's own protocol.
//
// It answers the calls robotd answers (robot.move, robot.do, robot.subscribe…)
// and sends the same robot.state frames, so everything the app does to a real
// duck — connecting, driving, playing a move, drawing the duck from its joint
// angles — can be tried, and tested, with no duck on the desk.
//
// Where the wire format is concerned this follows the stock software
// (duck-ipc-proto); where behaviour is concerned it is the same control loop
// and policies the simulator runs. It is not robotd: calls it does not know
// are refused the way an unknown method is.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { SimDriver } from "../../shared/link/sim-driver.ts";
import { buildManifest, parseManifest, type Mode } from "../../shared/robot/manifest.ts";
import { CTRL_DT, SERVO_NAMES, type Footwear } from "../../shared/robot/spec.ts";
import { loadPolicy } from "../../shared/runtime/policy.ts";
import type { SlotOverrides } from "../../shared/runtime/policyset.ts";
import type { SimDuck } from "../../shared/sim/duck.ts";
import { LineSplitter, RPC, RpcError } from "../duck/jsonrpc.ts";
import { ORT, makeSimDuck, type Brains } from "../engines.ts";

/** What the robot refuses over Bluetooth and over its Wi-Fi lane (btd/src/route.rs:235-262, 532-547). */
export const NOT_ON_THE_LANE: ReadonlySet<string> = new Set([
  "robot.move", "robot.head", "robot.look", "robot.pose", "robot.mouth", "robot.stop", "robot.relax", "robot.subscribe", "robot.shutdown",
]);

/** The policy slots robotd has (robotd/src/main.rs, `Slot`), and the job each one does in the control loop. */
const SLOTS = ["walk", "stand", "sitstand", "ground_pick", "kick_left", "kick_right", "roulade"] as const;
type SlotName = (typeof SLOTS)[number];
const JOB: Partial<Record<SlotName, keyof SlotOverrides>> = { walk: "walk", stand: "stand", sitstand: "sitstand", ground_pick: "groundPick" };
/** The slots that are one-shot skills, and how long the stock ones run. */
const SLOT_SECONDS: Partial<Record<SlotName, number>> = { kick_left: 0.5, kick_right: 0.5, roulade: 1 };
/** Where the stock robot keeps the file each slot runs, by mode; absent means the mode has no such slot. */
const STOCK_FILE: Record<Mode, Partial<Record<SlotName, string>>> = {
  walk: { walk: "velstand.onnx", sitstand: "alpha_sitstand.onnx", ground_pick: "alpha_ground_pick.onnx", kick_left: "ball_kick_left.onnx", kick_right: "ball_kick_right.onnx" },
  roller: { walk: "roller.onnx", sitstand: "alpha_sitstand.onnx", ground_pick: "roller_crouch.onnx", kick_left: "ball_kick_left.onnx", kick_right: "ball_kick_right.onnx" },
};
/** Skills the robot drives itself, which cannot be table entries (robotd/src/params.rs, DAEMON_OWNED_SKILLS). */
const ROBOT_OWN_SKILLS = ["ground_pick", "sit_toggle"];
const SKILL_FIELDS = new Set(["name", "path", "duration", "command", "unwind", "unwind_s", "chain", "action_scale", "gain_ratio", "entry_pose", "overridden", "error"]);

interface SkillRow {
  name: string; path: string; duration: number; command: [number, number, number] | null;
  unwind: [number, number, number] | null; unwindS: number | null; chain: boolean | null; actionScale: number | null; entryPose: "standing" | "seated" | null;
  error: string | null;
}
type ExtraSkill = NonNullable<Brains["skills"]>[number];

/** Read a file as a one-shot skill. Throws, with the reason, when it is not a policy. */
async function skillFrom(name: string, file: string, seconds: number, mode: Mode, row: Partial<SkillRow> = {}): Promise<ExtraSkill> {
  const bytes = new Uint8Array(await fs.promises.readFile(file));
  const policy = await loadPolicy(ORT, bytes);
  const layout = policy.layout.name;
  await policy.dispose();
  const manifest = buildManifest({
    name, kind: "episodic", layout, durationS: seconds, mode,
    chain: row.chain ?? undefined,
    actionScale: row.actionScale ?? undefined,
    unwindS: row.unwindS ?? undefined,
    idle: row.unwind ?? undefined,
    entryPose: row.entryPose ?? undefined,
  });
  const entry = { ...parseManifest(manifest).policies[0], file: path.basename(file), mode };
  return row.command ? { entry, bytes, command: row.command } : { entry, bytes };
}

interface Intent { accepted: boolean; reason?: string }
type Params = Record<string, unknown>;
type Send = (method: string, params: unknown) => void;

const num = (value: unknown, fallback = 0): number => (typeof value === "number" && Number.isFinite(value) ? value : fallback);
const accepted = (reason?: string): Intent => (reason ? { accepted: true, reason } : { accepted: true });
const refused = (reason: string): Intent => ({ accepted: false, reason });

export class PracticeRobot {
  readonly name: string;
  /** Sounds it was asked to make, newest last. */
  readonly sounds: string[] = [];

  #duck: SimDuck;
  #driver: SimDriver;
  #footwear: Footwear;
  #changing: Promise<void> = Promise.resolve();
  #loading = false;
  #requested: [number, number, number] = [0, 0, 0];
  #head: [number, number, number, number] = [0, 0, 0, 0];
  #subscribers = new Map<Send, { every: number; n: number }>();
  #timer: NodeJS.Timeout | null = null;
  #running = false;
  #stepping = false;
  #due = 0;
  #ticks = 0;
  #born = performance.now();
  #servers = new Set<net.Server>();
  #sockets = new Set<net.Socket>();
  /** Slots running a file of the caller's instead of the robot's own, as `robot.loadPolicy` left them. */
  #slots = new Map<SlotName, { path: string; error: string | null }>();
  /** The skills `robot.setSkill` added. */
  #table = new Map<string, SkillRow>();

  private constructor(name: string, footwear: Footwear, duck: SimDuck) {
    this.name = name;
    this.#footwear = footwear;
    this.#duck = duck;
    this.#driver = new SimDriver(duck);
  }

  static async create(options: { name?: string; footwear?: Footwear } = {}): Promise<PracticeRobot> {
    const footwear = options.footwear ?? "feet";
    return new PracticeRobot(options.name ?? "Practice duck", footwear, await makeSimDuck(footwear));
  }

  get footwear(): Footwear {
    return this.#footwear;
  }

  /** The simulated duck inside, for tests that want to look. */
  get duck(): SimDuck {
    return this.#duck;
  }

  /** Run in real time, fifty control ticks a second, like the robot. */
  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#due = performance.now();
    this.#schedule();
  }

  /** One control tick, for tests that would rather not wait for the clock. */
  async tick(): Promise<void> {
    if (this.#loading) return;
    const duck = this.#duck;
    this.#driver.update();
    await duck.tick();
    if (duck !== this.#duck) return;
    this.#ticks++;
    if (this.#subscribers.size === 0) return;
    let frame: unknown = null;
    for (const [send, sub] of this.#subscribers) {
      if (++sub.n % sub.every !== 0) continue;
      send("robot.state", (frame ??= this.#frame()));
    }
  }

  #schedule(): void {
    if (!this.#running) return;
    const now = performance.now();
    this.#due += CTRL_DT * 1000;
    if (now - this.#due > 250) this.#due = now;
    this.#timer = setTimeout(() => {
      if (this.#stepping) return this.#schedule();
      this.#stepping = true;
      this.tick()
        .catch(() => undefined)
        .finally(() => {
          this.#stepping = false;
          this.#schedule();
        });
    }, Math.max(0, this.#due - now));
  }

  /** One robot.state frame (duck-ipc-proto/src/lib.rs:5732-5830), with the members this robot can fill. */
  #frame(): unknown {
    const duck = this.#duck;
    const s = duck.brain.state;
    const { xquat, sensordata } = duck.world.data;
    const q = duck.world.trunkBody * 4, g = duck.world.gyroAdr;
    const pose = duck.pose();
    return {
      t: s.time,
      t_ns: Math.round(s.time * 1e9),
      move: { requested: this.#requested, applied: s.twist, ...(s.limitedBy.length ? { limited_by: s.limitedBy } : {}) },
      head: this.#head,
      policy: s.driving,
      safety: { fallen: s.fallen, limp: s.limp || !s.torque, gravity: Array.from(duck.body.gravity), gain: s.limp || !s.torque ? null : Math.round(s.gain), picked_up: false },
      loop: { hz: 50, missed: 0 },
      joints: this.#angles(),
      targets: Array.from(duck.body.targets),
      velocities: Array.from(duck.body.velocity),
      odom: { position: [pose.x, pose.y, 0], yaw: pose.yaw },
      imu: { gyro: [sensordata[g], sensordata[g + 1], sensordata[g + 2]], quat: [xquat[q], xquat[q + 1], xquat[q + 2], xquat[q + 3]] },
    };
  }

  /** The servo angles as the robot's encoders read them: exact, on the output side of the gear play. */
  #angles(): number[] {
    const { world } = this.#duck;
    const { qpos } = world.data;
    return Array.from(world.servoQpos, (adr, k) => qpos[adr] + (world.playQpos[k] >= 0 ? qpos[world.playQpos[k]] : 0));
  }

  /** Stop the clock `start` set going. Ticks can still be asked for one at a time. */
  pause(): void {
    this.#running = false;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
  }

  /**
   * Answer one call. `subscribe` is how this connection is sent robot.state
   * frames; without it (the Wi-Fi lane) a subscription is refused.
   */
  handle(method: string, raw: unknown, subscribe?: Send): unknown {
    const p: Params = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Params) : {};
    const brain = this.#duck.brain;
    const state = brain.state;
    switch (method) {
      case "hello":
        return { api_version: 79, daemon_version: "practice-duck", revision: null };
      case "system.info":
        return { name: this.name, serial: "PRACTICE-0001", uptime_seconds: Math.round((performance.now() - this.#born) / 1000), looks: null };
      case "robot.health": {
        const volts = Number(state.batteryV.toFixed(2));
        return {
          healthy: true,
          battery: { volts, percent: Math.max(0, Math.min(100, Math.round(((volts - 6.4) / 2) * 100))) },
          control_loop: { target_hz: 50, achieved_hz: 50, ticks: this.#ticks, missed: 0, last_tick_age_ms: 0 },
          bus: { consecutive_errors: 0, startup_failures: 0 },
          imu: { ready: true, stale_blocks: 0, consecutive_stale_blocks: 0 },
        };
      }
      case "robot.mode":
        return { mode: state.mode };
      case "robot.modelApi":
        return { model_api: 3 };
      case "robot.model":
        return { asset: "practice", trunk_height_m: this.#duck.world.standingHeight, joint_names: [...SERVO_NAMES], head_joints: ["neck_pitch", "head_pitch", "head_yaw", "head_roll"] };
      case "robot.policies":
        return { mode: state.mode, enabled: state.enabled, slots: this.#slotList(state.mode), skills: state.skills, homed: !this.#loading && state.homed, sitting: state.seat === "seated" };
      case "robot.skills":
        return {
          skills: [...this.#table.values()].map((row) => ({
            name: row.name, path: row.path, duration: row.duration,
            ...(row.command ? { command: row.command } : {}),
            ...(row.unwind ? { unwind: row.unwind } : {}),
            ...(row.unwindS !== null ? { unwind_s: row.unwindS } : {}),
            ...(row.chain !== null ? { chain: row.chain } : {}),
            ...(row.actionScale !== null ? { action_scale: row.actionScale } : {}),
            ...(row.entryPose ? { entry_pose: row.entryPose } : {}),
            overridden: true,
            ...(row.error ? { error: row.error } : {}),
          })),
          built_in: [...ROBOT_OWN_SKILLS],
        };
      case "robot.loadPolicy": {
        for (const key of Object.keys(p)) if (key !== "slot" && key !== "path") throw new RpcError(RPC.INVALID_PARAMS, `unknown field \`${key}\`, expected \`slot\` or \`path\``);
        const file = typeof p.path === "string" ? p.path : null;
        const named = typeof p.slot === "string" ? p.slot : null;
        if (named === null && file !== null) return refused("a path needs a slot; omit both to reset every slot to its default");
        if (named !== null && !SLOTS.includes(named as SlotName)) return refused(`no policy slot named ${JSON.stringify(named)}; expected one of ${SLOTS.join(", ")}`);
        const slot = named as SlotName | null;
        if (file === null) {
          // No path: back to the robot's own, for one slot or for all of them.
          if (slot ? !this.#slots.has(slot) : this.#slots.size === 0) return accepted(slot ? `${slot} is already this robot's own policy` : "every slot is already this robot's own policy");
          if (slot) this.#slots.delete(slot);
          else this.#slots.clear();
          void this.#reload();
          return accepted();
        }
        if (!path.isAbsolute(file)) return refused(`${file} is not an absolute path`);
        if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return refused(`no such file: ${file}`);
        const now = this.#slots.get(slot!);
        if (now && now.path === file && !now.error) return accepted(`${slot} is already running ${file}`);
        this.#slots.set(slot!, { path: file, error: null });
        void this.#reload();
        return accepted();
      }
      case "robot.setSkill": {
        for (const key of Object.keys(p)) if (!SKILL_FIELDS.has(key)) throw new RpcError(RPC.INVALID_PARAMS, `unknown field \`${key}\``);
        const name = typeof p.name === "string" ? p.name.trim() : "";
        if (!name) return refused("a skill needs a name; it is what `robot.do` asks for");
        if (ROBOT_OWN_SKILLS.includes(name)) return refused(`${name} is driven by the robot itself and cannot be a table entry`);
        const had = this.#table.get(name);
        const duration = typeof p.duration === "number" ? p.duration : had?.duration;
        if (duration === undefined) return refused(`${JSON.stringify(name)} is new here, so it needs a duration — how long it runs, in seconds`);
        if (!(duration > 0)) return refused("a skill's duration must be more than zero");
        const file = typeof p.path === "string" ? p.path : had?.path;
        if (!file) return refused(`${JSON.stringify(name)} is not a skill this robot ships, so it needs a path`);
        if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return refused(`no such file: ${file}`);
        // Each setting is the robot's own type; one of the wrong type is a malformed call, as it is to the robot.
        const twist = (key: string): [number, number, number] | undefined => {
          const value = p[key];
          if (value === undefined || value === null) return undefined;
          if (!Array.isArray(value) || value.length !== 3 || !value.every((x) => typeof x === "number" && Number.isFinite(x))) throw new RpcError(RPC.INVALID_PARAMS, `\`${key}\` must be three numbers`);
          return [value[0], value[1], value[2]];
        };
        const number = (key: string): number | undefined => {
          const value = p[key];
          if (value === undefined || value === null) return undefined;
          if (typeof value !== "number" || !Number.isFinite(value)) throw new RpcError(RPC.INVALID_PARAMS, `\`${key}\` must be a number`);
          return value;
        };
        if (p.chain !== undefined && p.chain !== null && typeof p.chain !== "boolean") throw new RpcError(RPC.INVALID_PARAMS, "`chain` must be true or false");
        const pose = p.entry_pose;
        if (pose !== undefined && pose !== null && pose !== "standing" && pose !== "seated") return refused(`entry_pose must be "standing" or "seated", not ${JSON.stringify(pose)}`);
        const unwindS = number("unwind_s");
        if (unwindS !== undefined && unwindS < 0) return refused("a skill's unwind_s cannot be negative");
        const scale = number("action_scale");
        if (scale !== undefined && !(scale > 0)) return refused("a skill's action_scale must be more than zero");
        this.#table.set(name, {
          name, path: file, duration,
          command: twist("command") ?? had?.command ?? null,
          unwind: twist("unwind") ?? had?.unwind ?? null,
          unwindS: unwindS ?? had?.unwindS ?? null,
          chain: typeof p.chain === "boolean" ? p.chain : had?.chain ?? null,
          actionScale: scale ?? had?.actionScale ?? null,
          entryPose: pose === "standing" || pose === "seated" ? pose : had?.entryPose ?? null,
          error: null,
        });
        void this.#reload();
        return accepted();
      }
      case "robot.removeSkill": {
        const name = typeof p.name === "string" ? p.name : "";
        if (!this.#table.delete(name)) return accepted(`no configured skill called ${JSON.stringify(name)}`);
        void this.#reload();
        return accepted();
      }

      case "robot.move":
        this.#requested = [num(p.vx), num(p.vy), num(p.vyaw)];
        brain.move(...this.#requested);
        return accepted();
      case "robot.stop":
        this.#requested = [0, 0, 0];
        brain.move(0, 0, 0);
        return accepted();
      case "robot.head":
        this.#head = [num(p.neck_pitch), num(p.head_pitch), num(p.head_yaw), num(p.head_roll)];
        brain.head(...this.#head, typeof p.alpha === "number" ? p.alpha : null);
        return accepted();
      case "robot.pose":
        brain.pose(p.active === false ? null : { z: num(p.z), roll: num(p.roll), pitch: num(p.pitch) });
        return accepted();
      case "robot.mouth":
        brain.mouth(num(p.open));
        return accepted();

      case "robot.enable": {
        const on = p.toggle === true ? !brain.enabled : p.on === true;
        if (on) this.#driver.start();
        else brain.enable(false);
        return accepted(on ? "enabled - driving" : "disabled - holding");
      }
      case "robot.relax":
        this.#driver.relax();
        return accepted();
      case "robot.rest":
        this.#driver.rest();
        return accepted();
      case "robot.do": {
        const asked = typeof p.skill === "string" ? p.skill : "";
        // The robot's own names: one toggle for sitting, and the fourth slot is the crouch on skates.
        const name = asked === "sit_toggle" ? (state.seat === "up" ? "sit" : "stand") : asked === "ground_pick" && state.mode === "roller" ? "crouch" : asked;
        const result = brain.do(name, Array.isArray(p.command) && p.command.length === 3 ? (p.command.map((x) => num(x)) as [number, number, number]) : null);
        return result.ok ? accepted() : refused(result.reason);
      }
      case "robot.sound": {
        const tag = typeof p.tag === "string" ? p.tag : "";
        if (!["alarm", "greet", "inquire", "peck", "chirp", "coo", "wheee", "bwep"].includes(tag)) return refused(`no sound called ${tag || "that"}`);
        this.sounds.push(tag);
        if (this.sounds.length > 20) this.sounds.shift();
        return accepted();
      }
      case "robot.setMode": {
        if (p.mode !== "walk" && p.mode !== "roller") throw new RpcError(RPC.INVALID_PARAMS, 'mode must be "walk" or "roller"');
        const footwear: Footwear = p.mode === "roller" ? "wheels" : "feet";
        if (footwear !== this.#footwear) void this.wear(footwear);
        return accepted();
      }
      case "robot.subscribe": {
        if (!subscribe) throw new RpcError(RPC.PERMISSION_DENIED, "robot.subscribe is not available over this connection");
        const hz = num(p.hz);
        this.#subscribers.set(subscribe, { every: hz > 0 ? Math.max(1, Math.round(50 / Math.min(50, hz))) : 1, n: 0 });
        return { accepted: true, skills: state.skills };
      }
      default:
        throw new RpcError(RPC.METHOD_NOT_FOUND, `the practice duck does not know ${method}`);
    }
  }

  /** The same, as the robot's Wi-Fi lane answers: no driving and no state stream (btd/src/lane.rs:242). */
  handleOnLane(method: string, params: unknown): unknown {
    if (NOT_ON_THE_LANE.has(method)) throw new RpcError(RPC.PERMISSION_DENIED, `${method} is not available over this connection`);
    return this.handle(method, params);
  }

  /** What each slot is running (duck-ipc-proto `PolicySlot`): the file, whose it is, and why not the one asked for. */
  #slotList(mode: Mode): unknown[] {
    return SLOTS.map((slot) => {
      const mine = this.#slots.get(slot);
      const stock = STOCK_FILE[mode][slot];
      const own = stock ? `/opt/robot/policies/current/${stock}` : null;
      if (mine && !mine.error) return { slot, path: mine.path, origin: "local", overridden: true, error: null };
      return { slot, path: own, origin: own ? "official" : null, overridden: mine !== undefined, error: mine?.error ?? null };
    });
  }

  /** The caller's networks, ready for a simulated duck. A file that is not a policy is noted on its slot or skill and left out. */
  async #brains(mode: Mode): Promise<Brains> {
    const overrides: SlotOverrides = {};
    const skills: ExtraSkill[] = [];
    for (const [slot, mine] of this.#slots) {
      try {
        const job = JOB[slot];
        if (job) {
          const bytes = new Uint8Array(await fs.promises.readFile(mine.path));
          await (await loadPolicy(ORT, bytes)).dispose();
          overrides[job] = bytes;
        } else {
          skills.push(await skillFrom(slot, mine.path, SLOT_SECONDS[slot] ?? 1, mode));
        }
        mine.error = null;
      } catch (error) {
        mine.error = (error as Error).message;
      }
    }
    for (const row of this.#table.values()) {
      try {
        skills.push(await skillFrom(row.name, row.path, row.duration, mode, row));
        row.error = null;
      } catch (error) {
        row.error = (error as Error).message;
      }
    }
    return { skills, overrides };
  }

  /** Whether a reload is under way (the robot is at its home pose, swapping networks). */
  get loading(): boolean {
    return this.#loading;
  }

  /** Wait for a mode switch or a policy reload that is under way. */
  settled(): Promise<void> {
    return this.#changing;
  }

  /** A slot or a skill changed: go to the home pose, load the networks again, and stand up — as the robot does. */
  #reload(): Promise<void> {
    return this.#remake(this.#footwear, true);
  }

  /** Swap feet for skates or back: the robot loads the other policy set and stands up again. */
  wear(footwear: Footwear): Promise<void> {
    return this.#remake(footwear, false);
  }

  #remake(footwear: Footwear, always: boolean): Promise<void> {
    const next = this.#changing.then(async () => {
      if (!always && footwear === this.#footwear) return;
      this.#loading = true;
      try {
        const old = this.#duck;
        const brains = await this.#brains(footwear === "wheels" ? "roller" : "walk");
        const duck = await makeSimDuck(footwear, brains).catch(async (error: Error) => {
          // The robot keeps running what it has when a load fails; here that is its own set.
          for (const mine of this.#slots.values()) mine.error ??= error.message;
          for (const row of this.#table.values()) row.error ??= error.message;
          return makeSimDuck(footwear);
        });
        this.#duck = duck;
        this.#driver = new SimDriver(duck);
        this.#footwear = footwear;
        this.#requested = [0, 0, 0];
        this.#head = [0, 0, 0, 0];
        await old.dispose();
      } finally {
        this.#loading = false;
      }
    });
    this.#changing = next.catch(() => undefined);
    return next;
  }

  /**
   * Listen on a Unix socket the way robotd does on /run/robotd.sock: one JSON
   * object per line, calls answered in order, frames sent to whoever subscribed.
   */
  listen(socketPath: string): Promise<void> {
    fs.rmSync(socketPath, { force: true });
    const server = net.createServer((socket) => {
      this.#sockets.add(socket);
      const splitter = new LineSplitter(64 * 1024);
      const write = (message: object): void => {
        // A reader that stops reading loses frames rather than filling memory (the robot drops them past 256).
        if (!socket.destroyed && socket.writableLength < 512 * 1024) socket.write(`${JSON.stringify(message)}\n`);
      };
      const send: Send = (method, params) => write({ jsonrpc: "2.0", method, params });
      socket.on("error", () => undefined);
      socket.on("close", () => {
        this.#sockets.delete(socket);
        this.#subscribers.delete(send);
      });
      socket.on("data", (chunk: Buffer) => {
        for (const line of splitter.push(chunk)) {
          if (line === null) return void socket.destroy();
          if (line.trim() === "") continue;
          let request: { id?: unknown; method?: unknown; params?: unknown } | null = null;
          try {
            request = JSON.parse(line);
          } catch {
            request = null;
          }
          if (typeof request?.method !== "string") {
            write({ jsonrpc: "2.0", id: null, error: { code: RPC.PARSE_ERROR, message: "this line is not a JSON-RPC request" } });
            continue;
          }
          const id = request.id ?? null;
          try {
            // Every method with parameters refuses a call that leaves them out (duck-ipc-proto/src/lib.rs:2435-2540).
            if (request.params === undefined || request.params === null) throw new RpcError(RPC.INVALID_PARAMS, "params is required: send {}");
            const result = this.handle(request.method, request.params, send);
            if (id !== null) write({ jsonrpc: "2.0", id, result: result ?? null });
          } catch (error) {
            if (id === null) continue;
            const known = error instanceof RpcError;
            write({ jsonrpc: "2.0", id, error: { code: known ? error.code : RPC.INTERNAL_ERROR, message: (error as Error).message } });
          }
        }
      });
    });
    this.#servers.add(server);
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => {
        server.off("error", reject);
        resolve();
      });
    });
  }

  async dispose(): Promise<void> {
    this.#running = false;
    if (this.#timer) clearTimeout(this.#timer);
    for (const socket of this.#sockets) socket.destroy();
    await Promise.all([...this.#servers].map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    this.#servers.clear();
    this.#subscribers.clear();
    await this.#changing;
    await this.#duck.dispose();
  }
}
