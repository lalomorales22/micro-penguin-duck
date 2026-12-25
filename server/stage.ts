// The simulated duck on stage.
//
// The remote is StageBase; this puts the simulated robot behind it, stepping
// its physics in real time (50 control ticks a second) and reading where every
// body is straight from the physics engine. The view never runs physics — a
// phone only draws.
import { performance } from "node:perf_hooks";
import { SimDriver } from "../shared/link/sim-driver.ts";
import { CTRL_DT, type Footwear } from "../shared/robot/spec.ts";
import type { SimDuck } from "../shared/sim/duck.ts";
import { findId } from "../shared/sim/mujoco.ts";
import { BALL_RADIUS, type Prop } from "../shared/sim/scene.ts";
import { placeBall } from "../shared/sim/world.ts";
import { makeSimDuckWith, type BrainsFor } from "./engines.ts";
import { StageBase, nextSceneVersion, type SceneProp, type StageScene, type StageState } from "./stage-base.ts";

export { StageBase, type SceneProp, type StageEvents, type StageScene, type StageState } from "./stage-base.ts";

/** Places to play. A ball, when there is one, comes first: the kick skills look for it by name. */
export const PLAYGROUNDS: Readonly<Record<string, { label: string; props: readonly Prop[] }>> = {
  open: { label: "Open floor", props: [] },
  ball: { label: "Ball", props: [{ kind: "ball", x: 0.09, y: 0.042 }] },
  course: {
    label: "Obstacle course",
    props: [
      { kind: "ball", x: 0.45, y: -0.45 },
      { kind: "cone", x: 0.55, y: 0.22 },
      { kind: "cone", x: 0.95, y: -0.22 },
      { kind: "cone", x: 1.35, y: 0.22 },
      { kind: "box", x: -0.45, y: 0.4, size: [0.09, 0.09, 0.09], mass: 0.04, color: "#7cc6f2" },
      { kind: "box", x: -0.45, y: 0.55, size: [0.09, 0.09, 0.09], mass: 0.04, color: "#f2b05c" },
      { kind: "ramp", x: 1.75, y: -0.2, length: 0.45, width: 0.4, rise: 0.04 },
    ],
  },
};

export type PlaygroundId = keyof typeof PLAYGROUNDS;

const FRAME_EVERY = 2;
const STATE_EVERY = 5;
const IDLE_PAUSE_MS = 20_000;
const clamp = (x: number, lo: number, hi: number): number => (Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : 0);

function sceneProps(props: readonly Prop[]): SceneProp[] {
  return props.map((prop, index): SceneProp => {
    switch (prop.kind) {
      case "ball":
        return { body: index === 0 ? "ball" : `ball_${index}`, kind: "ball", size: [BALL_RADIUS, 0, 0], color: "#ff8c1a" };
      case "box":
        return { body: `prop_${index}`, kind: "box", size: [...prop.size], color: prop.color ?? "#edbd5c" };
      case "ramp":
        return { body: `prop_${index}`, kind: "ramp", size: [Math.hypot(prop.length, prop.rise), prop.width, 0.01], color: "#8cb8d1" };
      case "cone":
        return { body: `prop_${index}`, kind: "cone", size: [0.03, 0.08, 0], color: "#fa7333" };
    }
  });
}

/** The simulated duck on stage: the same remote, with real physics behind it. */
export class Stage extends StageBase {
  readonly source = "sim" as const;

  readonly #bodyNames: Record<Footwear, string[]>;
  readonly #brains: BrainsFor | undefined;
  #duck: SimDuck | null = null;
  #driver: SimDriver | null = null;
  #scene: StageScene;
  #bodyIds: number[] = [];
  #frame = new Float32Array(2);
  #version = 0;
  #building: Promise<void> = Promise.resolve();
  #loading = true;

  #timer: NodeJS.Timeout | null = null;
  #running = false;
  #stepping = false;
  #due = 0;
  #tick = 0;
  #load = 0;

  /** `bodyNames` lists, per footwear, the bodies the render pack draws. */
  constructor(bodyNames: Record<Footwear, string[]>, footwear: Footwear = "feet", playground = "open", brains?: BrainsFor) {
    super(footwear, playground in PLAYGROUNDS ? playground : "open");
    this.#bodyNames = bodyNames;
    this.#brains = brains;
    this.#scene = { version: 0, source: "sim", footwear, playground: this.playground, bodies: [], props: [] };
  }

  protected get driver(): SimDriver | null {
    return this.#driver;
  }

  get scene(): StageScene {
    return this.#scene;
  }

  /** Build the world and start the clock. */
  async start(): Promise<void> {
    if (this.#running) return;
    await this.#rebuild();
    this.#running = true;
    this.#due = performance.now();
    this.#schedule();
  }

  /** Stop the clock and let the world go. `start` brings it back. */
  async stop(): Promise<void> {
    this.#running = false;
    if (this.#timer) clearTimeout(this.#timer);
    await this.#building;
    this.player = null;
    this.recorder = null;
    const duck = this.#duck;
    this.#duck = null;
    this.#driver = null;
    await duck?.dispose();
  }

  /** With nobody watching, the simulation rests. */
  override setViewers(count: number): void {
    if (count > 0 && this.viewers === 0) this.#due = performance.now();
    super.setViewers(count);
  }

  /** Put the simulated duck back on its feet where it started. */
  override reset(): void {
    if (!this.#duck) return;
    this.stopMove(null);
    this.recorder = null;
    this.#duck.reset();
    this.#driver = new SimDriver(this.#duck);
    this.neutral();
    this.last = { x: 0, y: 0, yaw: 0, turned: 0, speed: 0 };
  }

  /** Give the simulated duck a push, in its own frame, metres per second. */
  override shove(forward: number, left: number): void {
    const duck = this.#duck;
    if (!duck) return;
    const { yaw } = duck.pose();
    const f = clamp(forward, -2, 2), l = clamp(left, -2, 2);
    duck.body.shove(Math.cos(yaw) * f - Math.sin(yaw) * l, Math.sin(yaw) * f + Math.cos(yaw) * l);
  }

  /** Roll the ball to just in front of a foot, ready to be kicked. */
  override kickoff(side: "left" | "right" = "left"): boolean {
    const duck = this.#duck;
    if (!duck || duck.world.ballQpos < 0) return false;
    const { x, y, yaw } = duck.pose();
    const fx = 0.09, fy = side === "left" ? 0.042 : -0.042;
    placeBall(duck.world, x + Math.cos(yaw) * fx - Math.sin(yaw) * fy, y + Math.sin(yaw) * fx + Math.cos(yaw) * fy);
    return true;
  }

  /** Swap feet for skates (or back), or move to another playground. The world is rebuilt; the duck starts fresh. */
  async arrange(change: { footwear?: Footwear; playground?: string }): Promise<void> {
    const footwear = change.footwear === "feet" || change.footwear === "wheels" ? change.footwear : this.footwear;
    const playground = change.playground !== undefined && change.playground in PLAYGROUNDS ? change.playground : this.playground;
    if (footwear === this.footwear && playground === this.playground) return;
    this.footwear = footwear;
    this.playground = playground;
    if (this.#running) await this.#rebuild();
  }

  /** The networks changed: build the duck again with them. */
  async reload(): Promise<void> {
    if (this.#running) await this.#rebuild();
  }

  state(): StageState {
    const brain = this.#duck?.brain.state;
    const status = this.#driver?.status();
    return {
      ...this.remote(),
      source: "sim",
      loading: this.#loading,
      time: brain?.time ?? 0,
      awake: brain?.enabled ?? false,
      limp: brain ? !brain.torque : false,
      ready: status?.ready ?? false,
      busy: status?.busy ?? false,
      seat: status?.seat ?? "up",
      fallen: status?.fallen ?? false,
      parked: brain?.parked ?? false,
      doing: brain?.driving ?? "loading",
      battery: brain?.batteryV ?? 0,
      skills: brain?.skills ?? [],
      load: this.#load,
    };
  }

  // ---- inside -----------------------------------------------------------------

  #rebuild(): Promise<void> {
    const next = this.#building.then(async () => {
      this.#loading = true;
      this.emit("state", this.state());
      const footwear = this.footwear, playground = this.playground;
      const props = PLAYGROUNDS[playground].props;
      const old = this.#duck;
      this.#duck = null;
      this.#driver = null;
      this.player = null;
      this.recorder = null;
      await old?.dispose();
      const duck = await makeSimDuckWith(footwear, { props }, this.#brains, (why) => this.emit("note", { kind: "warn", text: why }));
      const { mujoco, model } = duck.world;
      const described = sceneProps(props);
      const names = [...this.#bodyNames[footwear], ...described.map((p) => p.body)];
      const ids = names.map((name) => findId(mujoco, model, "BODY", name));
      const missing = names.filter((_, i) => ids[i] < 0);
      if (missing.length) throw new Error(`the simulated model has no body named ${missing.join(", ")} — rebuild the assets with "npm run prepare-assets"`);
      this.#bodyIds = ids;
      this.#frame = new Float32Array(2 + ids.length * 7);
      this.#version = nextSceneVersion();
      this.#scene = { version: this.#version, source: "sim", footwear, playground, bodies: this.#bodyNames[footwear], props: described };
      this.#duck = duck;
      this.#driver = new SimDriver(duck);
      this.neutral();
      this.last = { x: 0, y: 0, yaw: 0, turned: 0, speed: 0 };
      this.#loading = false;
      this.#due = performance.now();
      this.emit("scene", this.#scene);
      this.emit("state", this.state());
    });
    this.#building = next.catch(() => undefined);
    return next;
  }

  #schedule(): void {
    if (!this.#running) return;
    const now = performance.now();
    this.#due += CTRL_DT * 1000;
    // Far behind (the laptop slept, or a rebuild took a while): do not try to catch up.
    if (now - this.#due > 250) this.#due = now;
    this.#timer = setTimeout(() => void this.#step(), Math.max(0, this.#due - now));
  }

  async #step(): Promise<void> {
    if (this.#stepping) return;
    this.#stepping = true;
    try {
      const idle = this.viewers === 0 && performance.now() - this.idleSince > IDLE_PAUSE_MS;
      if (this.#duck && this.#driver && !idle) await this.#advance(this.#duck, this.#driver);
    } catch (error) {
      this.emit("note", { kind: "warn", text: `The simulator hit a problem: ${(error as Error).message}` });
    } finally {
      this.#stepping = false;
      this.#schedule();
    }
  }

  async #advance(duck: SimDuck, driver: SimDriver): Promise<void> {
    const began = performance.now();
    this.command(driver);
    await duck.tick();
    if (this.#duck !== duck) return;
    this.#tick++;

    if (this.#tick % FRAME_EVERY === 0) this.#sendFrame(duck);
    if (this.#tick % STATE_EVERY === 0) {
      const pose = duck.pose();
      this.track(pose.x, pose.y, pose.yaw, STATE_EVERY * CTRL_DT);
      this.emit("state", this.state());
    }
    this.#load = this.#load * 0.95 + (performance.now() - began) * 0.05;
  }

  #sendFrame(duck: SimDuck): void {
    const { xpos, xquat } = duck.world.data;
    const frame = this.#frame;
    frame[0] = this.#version;
    frame[1] = duck.brain.time;
    let o = 2;
    for (const id of this.#bodyIds) {
      frame[o++] = xpos[id * 3];
      frame[o++] = xpos[id * 3 + 1];
      frame[o++] = xpos[id * 3 + 2];
      frame[o++] = xquat[id * 4];
      frame[o++] = xquat[id * 4 + 1];
      frame[o++] = xquat[id * 4 + 2];
      frame[o++] = xquat[id * 4 + 3];
    }
    this.emit("frame", frame);
  }
}
