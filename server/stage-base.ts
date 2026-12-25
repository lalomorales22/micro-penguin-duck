// The remote control every stage shares.
//
// The stage is the one duck everybody connected to this server is looking at.
// `StageBase` takes the sticks, the head, the tricks, plays and records moves,
// and sends out what the 3D view draws — where every body is, 25 times a
// second, plus a small status message. It speaks to a duck only through
// `DuckDriver`, so it does not care which duck that is: the simulator
// (stage.ts) or a real one (duck-stage.ts). Nothing in this file needs the
// simulator, which is what lets the app run on the duck itself.
import { EventEmitter } from "node:events";
import { performance } from "node:perf_hooks";
import { SOUNDS, type DoResult, type DuckDriver } from "../shared/link/driver.ts";
import { MovePlayer, type PlayerProgress } from "../shared/moves/player.ts";
import { MoveRecorder, type RecordSample } from "../shared/moves/record.ts";
import { LIMITS, modeProblem, sticksToTwist, type Move, type MoveStep } from "../shared/moves/schema.ts";
import { CTRL_DT, type Footwear } from "../shared/robot/spec.ts";
import type { Seat } from "../shared/runtime/controller.ts";

export interface SceneProp {
  body: string;
  kind: "ball" | "box" | "ramp" | "cone";
  /** Box: full width, depth, height. Ball: radius in [0]. Cone: radius, height. Ramp: the slab's length, width, thickness. */
  size: [number, number, number];
  color: string;
}

export interface StageScene {
  version: number;
  source: "sim" | "duck";
  footwear: Footwear;
  playground: string;
  /** Robot bodies, in the order every frame lists them. Names match the render pack. */
  bodies: string[];
  /** Props, in frame order after the robot's bodies. */
  props: SceneProp[];
}

export interface StageState {
  source: "sim" | "duck";
  footwear: Footwear;
  playground: string;
  /** Still building the world (after a footwear or playground change). */
  loading: boolean;
  time: number;
  /** "Start" is on: the policy is allowed to drive. */
  awake: boolean;
  /** The motors are off: the duck is limp. */
  limp: boolean;
  /** Standing and listening: sticks, skills and moves will work. */
  ready: boolean;
  busy: boolean;
  seat: Seat;
  fallen: boolean;
  parked: boolean;
  /** What is driving the joints right now: walk, stand, sit, a skill, homing, limp… */
  doing: string;
  battery: number;
  x: number;
  y: number;
  /** Heading in degrees, counter-clockwise from the start. */
  heading: number;
  speed: number;
  sticks: [number, number, number];
  look: { yaw: number; pitch: number; tilt: number; neck: number };
  lean: { height: number; lean: number; bow: number } | null;
  beak: number;
  playing: PlayerProgress | null;
  recording: { seconds: number } | null;
  /** The last sound asked for, and a counter that goes up with each one. */
  sound: { tag: string; n: number } | null;
  skills: string[];
  /** Average milliseconds one tick costs: under 20 means real time. */
  load: number;
}

export interface StageEvents {
  frame: [bytes: Float32Array];
  state: [state: StageState];
  scene: [scene: StageScene];
  note: [note: { kind: "info" | "warn" | "done"; text: string }];
}

/** Scene numbers never repeat, whichever stage hands them out, so a view can tell a stale frame from a current one. */
let sceneVersion = 0;
export const nextSceneVersion = (): number => ++sceneVersion;

const STICK_HOLD_MS = 450;
const DEG = 180 / Math.PI;
const clamp = (x: number, lo: number, hi: number): number => (Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : 0);


/** What main.ts needs of a stage, whichever duck is on it. */
export abstract class StageBase extends EventEmitter<StageEvents> {
  footwear: Footwear;
  playground: string;
  abstract readonly source: "sim" | "duck";

  protected sticks = { forward: 0, left: 0, turn: 0, at: -Infinity };
  protected head = { yaw: 0, pitch: 0, tilt: 0, neck: 0 };
  protected body: { height: number; lean: number; bow: number } | null = null;
  protected mouth = 0;
  protected dirty = true;
  protected player: MovePlayer | null = null;
  protected recorder: MoveRecorder | null = null;
  protected heard: { tag: string; n: number } | null = null;
  protected heardAt = -1;
  protected last = { x: 0, y: 0, yaw: 0, turned: 0, speed: 0 };
  protected viewers = 0;
  protected idleSince = performance.now();

  constructor(footwear: Footwear, playground: string) {
    super();
    this.footwear = footwear;
    this.playground = playground;
  }

  /** The duck on stage, once there is one to talk to. */
  protected abstract get driver(): DuckDriver | null;
  abstract get scene(): StageScene;
  abstract start(): Promise<void>;
  abstract stop(): Promise<void>;
  abstract state(): StageState;
  /** Swap feet for skates (or back), or move to another playground. */
  abstract arrange(change: { footwear?: Footwear; playground?: string }): Promise<void>;

  /** How many screens are watching. */
  setViewers(count: number): void {
    if (count === 0 && this.viewers > 0) this.idleSince = performance.now();
    this.viewers = count;
  }

  // ---- what a remote can ask -------------------------------------------------

  /** Stick positions, each -1..1. Must be repeated while held: they spring back after half a second of silence. */
  drive(forward: number, left: number, turn: number): void {
    this.sticks = { forward: clamp(forward, -1, 1), left: clamp(left, -1, 1), turn: clamp(turn, -1, 1), at: performance.now() };
    const pushed = Math.max(Math.abs(this.sticks.forward), Math.abs(this.sticks.left), Math.abs(this.sticks.turn));
    if (pushed > 0.3 && this.player && !this.player.done) this.stopMove("You took over the sticks.");
  }

  look(head: Partial<StageState["look"]>): void {
    this.head = {
      yaw: clamp(head.yaw ?? this.head.yaw, -LIMITS.head.yaw, LIMITS.head.yaw),
      pitch: clamp(head.pitch ?? this.head.pitch, -LIMITS.head.pitch, LIMITS.head.pitch),
      tilt: clamp(head.tilt ?? this.head.tilt, -LIMITS.head.tilt, LIMITS.head.tilt),
      neck: clamp(head.neck ?? this.head.neck, -LIMITS.head.neck, LIMITS.head.neck),
    };
    this.dirty = true;
  }

  lean(body: { height?: number; lean?: number; bow?: number } | null): void {
    this.body = body && (body.height || body.lean || body.bow)
      ? {
          height: clamp(body.height ?? 0, LIMITS.body.height[0], LIMITS.body.height[1]),
          lean: clamp(body.lean ?? 0, -LIMITS.body.lean, LIMITS.body.lean),
          bow: clamp(body.bow ?? 0, -LIMITS.body.bow, LIMITS.body.bow),
        }
      : null;
    this.dirty = true;
  }

  beak(open: number): void {
    this.mouth = clamp(open, 0, 1);
    this.dirty = true;
  }

  async skill(name: string): Promise<DoResult> {
    const driver = this.driver;
    if (!driver) return { ok: false, reason: "The duck is still getting ready." };
    if (this.player && !this.player.done) return { ok: false, reason: "A move is playing — stop it first." };
    const result = await driver.do(name);
    if (result.ok) this.recorder?.skill(name);
    return result;
  }

  sound(tag: string): boolean {
    if (!(SOUNDS as readonly string[]).includes(tag)) return false;
    this.driver?.sound(tag);
    this.recorder?.sound(tag);
    return true;
  }

  /** Wake the duck up, put it gently to sleep, or cut the motors. */
  power(action: "start" | "rest" | "relax"): void {
    const driver = this.driver;
    if (!driver) return;
    if (action !== "start") this.stopMove("The duck was put to sleep.");
    if (action === "start") driver.start();
    else if (action === "rest") driver.rest();
    else driver.relax();
  }

  /** Stop moving now: centre the sticks and end any move. The duck keeps its balance. */
  halt(): void {
    this.sticks = { forward: 0, left: 0, turn: 0, at: -Infinity };
    this.stopMove("Stopped.");
    this.driver?.move(0, 0, 0);
  }

  /** Put the duck back on its feet where it started. Only a simulated duck can. */
  reset(): void {
    this.emit("note", { kind: "info", text: "A real duck cannot be put back with a button — pick it up and set it on its feet." });
  }

  /** Give the duck a push, in its own frame, metres per second. Only a simulated duck takes one. */
  shove(_forward: number, _left: number): void {}

  /** Roll the ball to just in front of a foot, ready to be kicked. */
  kickoff(_side: "left" | "right" = "left"): boolean {
    return false;
  }

  /** Play a move on the duck on stage. */
  play(move: Move): { ok: true } | { ok: false; reason: string } {
    const driver = this.driver;
    if (!driver) return { ok: false, reason: "The duck is still getting ready." };
    const status = driver.status();
    const problem = modeProblem(move, status.mode);
    if (problem) return { ok: false, reason: problem };
    if (!status.ready) return { ok: false, reason: status.fallen ? "The duck is down — wait for it to get up, or press Reset." : "The duck is asleep — press Start first." };
    if (status.seat !== "up") return { ok: false, reason: "The duck is sitting — stand it up first." };
    this.stopMove(null);
    this.recorder = null;
    this.sticks.at = -Infinity;
    this.player = new MovePlayer(move, driver);
    return { ok: true };
  }

  stopMove(reason: string | null = "Stopped."): void {
    const player = this.player;
    if (!player || player.done) return;
    player.stop(reason ?? "Stopped.");
    this.afterMove(reason === null);
  }

  /** Start writing down what the remote does. */
  record(): { ok: true } | { ok: false; reason: string } {
    if (this.player && !this.player.done) return { ok: false, reason: "A move is playing — stop it first." };
    if (!this.driver?.status().ready) return { ok: false, reason: "Start the duck first, then record." };
    this.recorder = new MoveRecorder();
    return { ok: true };
  }

  /** Stop recording and hand back the steps (empty when nothing happened). */
  finishRecording(): MoveStep[] {
    const steps = this.recorder?.finish() ?? [];
    this.recorder = null;
    return steps;
  }

  // ---- for the stage that owns the duck ----------------------------------------

  protected neutral(): void {
    this.head = { yaw: 0, pitch: 0, tilt: 0, neck: 0 };
    this.body = null;
    this.mouth = 0;
    this.dirty = true;
  }

  protected afterMove(silent = false): void {
    const player = this.player;
    if (!player) return;
    const p = player.progress;
    this.neutral();
    if (silent) return;
    this.player = null;
    if (p.stopped) this.emit("note", { kind: "warn", text: `${p.name}: ${p.stopped}` });
    else this.emit("note", { kind: "done", text: `${p.name} — done.` });
  }

  /**
   * One control tick of the remote: pass on what the sticks, the move being
   * played and the head sliders ask for, and note it down when recording.
   */
  protected command(driver: DuckDriver): void {
    const status = driver.status();
    const mode = status.mode;
    const fresh = performance.now() - this.sticks.at < STICK_HOLD_MS;
    const sticks = fresh ? this.sticks : { forward: 0, left: 0, turn: 0 };
    const player = this.player;

    if (player && !player.done) {
      player.tick(CTRL_DT);
      if (player.done) this.afterMove();
    } else {
      driver.move(...sticksToTwist(sticks, mode));
      if (this.dirty) {
        this.dirty = false;
        const DEGREE = Math.PI / 180;
        const skating = mode === "roller";
        // The robot's own signs: head pitch and neck pitch grow downward, head roll toward the left ear.
        if (!skating) driver.head(-this.head.neck * DEGREE, -this.head.pitch * DEGREE, this.head.yaw * DEGREE, -this.head.tilt * DEGREE);
        driver.pose(this.body && !skating ? { z: this.body.height / 1000, roll: this.body.lean * DEGREE, pitch: this.body.bow * DEGREE } : null);
        driver.mouth(this.mouth);
      }
      const recorder = this.recorder;
      if (recorder && status.ready && !status.busy) {
        const sample: RecordSample = {
          walk: { forward: sticks.forward, left: sticks.left, turn: sticks.turn },
          head: this.head,
          body: this.body,
          beak: this.mouth,
        };
        recorder.tick(CTRL_DT, sample);
        if (recorder.full) this.emit("note", { kind: "info", text: "That is as long as a recording can be — press Stop to keep it." });
      }
    }
    driver.update?.();

    const heard = driver.sounds?.[driver.sounds.length - 1];
    if (heard && heard.time !== this.heardAt) {
      this.heardAt = heard.time;
      this.heard = { tag: heard.tag, n: (this.heard?.n ?? 0) + 1 };
    }
  }

  /** Note where the duck is now, `seconds` after the last time. */
  protected track(x: number, y: number, yaw: number, seconds: number): void {
    const moved = Math.hypot(x - this.last.x, y - this.last.y) / seconds;
    const turn = Math.atan2(Math.sin(yaw - this.last.yaw), Math.cos(yaw - this.last.yaw));
    this.last = { x, y, yaw, turned: this.last.turned + turn, speed: this.last.speed * 0.6 + Math.min(moved, 3) * 0.4 };
  }

  /** The part of the status every stage reports the same way. */
  protected remote(): Pick<StageState, "footwear" | "playground" | "x" | "y" | "heading" | "speed" | "sticks" | "look" | "lean" | "beak" | "playing" | "recording" | "sound"> {
    const fresh = performance.now() - this.sticks.at < STICK_HOLD_MS;
    return {
      footwear: this.footwear,
      playground: this.playground,
      x: this.last.x,
      y: this.last.y,
      heading: this.last.turned * DEG,
      speed: this.last.speed,
      sticks: fresh ? [this.sticks.forward, this.sticks.left, this.sticks.turn] : [0, 0, 0],
      look: this.head,
      lean: this.body,
      beak: this.mouth,
      playing: this.player && !this.player.done ? this.player.progress : null,
      recording: this.recorder ? { seconds: this.recorder.seconds } : null,
      sound: this.heard,
    };
  }
}
