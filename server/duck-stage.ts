// A real duck on stage.
//
// The remote is the same one the simulator has (StageBase); what differs is
// where the picture comes from. A real duck reports its fifteen joint angles,
// its tilt and where it thinks it has walked to, 25 times a second; the
// kinematic twin turns that into the body positions the 3D view draws. So the
// duck on screen is the duck on the floor, not a guess — and when the app runs
// on the duck itself, this is all there is: no simulator at all.
import { Twin, type Kinematics } from "../shared/robot/kinematics.ts";
import { CTRL_DT, HOME_POSE, SERVO_NAMES, type Footwear } from "../shared/robot/spec.ts";
import type { RobotFrame, RobotdDriver } from "./robot/robotd.ts";
import { StageBase, nextSceneVersion, type StageScene, type StageState } from "./stage-base.ts";

/** What the render pack says about one footwear: the bodies it draws, and how they hang together. */
export interface Skeleton {
  bodies: string[];
  kinematics: Kinematics;
}

const STATE_EVERY = 5;
const footwearOf = (mode: string): Footwear => (mode === "roller" ? "wheels" : "feet");

export class DuckStage extends StageBase {
  readonly source = "duck" as const;

  readonly #robot: RobotdDriver;
  readonly #skeletons: Record<Footwear, Skeleton>;
  #twin: Twin;
  #scene: StageScene;
  #frame: Float32Array;
  #timer: NodeJS.Timeout | null = null;
  #tick = 0;
  /** Where the duck was when it came on stage: it is drawn from there, facing forward. */
  #origin: { x: number; y: number; yaw: number } | null = null;
  #here = { x: 0, y: 0, yaw: 0 };
  #changing = false;
  readonly #onFrame = (frame: RobotFrame): void => this.#draw(frame);

  constructor(skeletons: Record<Footwear, Skeleton>, robot: RobotdDriver) {
    super(footwearOf(robot.mode), "open");
    this.#robot = robot;
    this.#skeletons = skeletons;
    this.#twin = new Twin(skeletons[this.footwear].kinematics, skeletons[this.footwear].bodies);
    this.#frame = new Float32Array(2 + skeletons[this.footwear].bodies.length * 7);
    this.#scene = this.#describe();
  }

  protected get driver(): RobotdDriver {
    return this.#robot;
  }

  get scene(): StageScene {
    return this.#scene;
  }

  #describe(): StageScene {
    return { version: nextSceneVersion(), source: "duck", footwear: this.footwear, playground: "open", bodies: this.#skeletons[this.footwear].bodies, props: [] };
  }

  async start(): Promise<void> {
    if (this.#timer) return;
    this.#robot.on("frame", this.#onFrame);
    this.#timer = setInterval(() => this.#step(), CTRL_DT * 1000);
    this.emit("scene", this.#scene);
    this.emit("state", this.state());
  }

  /** Let go of the duck: stop any move and centre the sticks. The connection itself belongs to whoever made it. */
  async stop(): Promise<void> {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    this.#robot.off("frame", this.#onFrame);
    if (this.player && !this.player.done) this.player.stop("The duck left the stage.");
    this.player = null;
    this.recorder = null;
    if (!this.#robot.closed) this.#robot.move(0, 0, 0);
  }

  /** Tell the duck which it is wearing. It loads the other set of policies and stands up again. */
  async arrange(change: { footwear?: Footwear; playground?: string }): Promise<void> {
    const footwear = change.footwear;
    if ((footwear !== "feet" && footwear !== "wheels") || footwear === this.footwear || this.#changing) return;
    this.stopMove("The duck is changing shoes.");
    this.#changing = true;
    try {
      const answer = await this.#robot.setMode(footwear === "wheels" ? "roller" : "walk");
      if (!answer.ok) this.emit("note", { kind: "warn", text: `The duck would not switch: ${answer.reason}.` });
    } finally {
      this.#changing = false;
    }
  }

  state(): StageState {
    const robot = this.#robot;
    const frame = robot.frame;
    const status = robot.status();
    return {
      ...this.remote(),
      source: "duck",
      loading: frame === null || this.#changing,
      time: frame?.time ?? 0,
      awake: robot.enabled,
      limp: frame?.limp ?? false,
      ready: status.ready,
      busy: status.busy,
      seat: status.seat,
      fallen: status.fallen,
      parked: false,
      doing: frame?.policy ?? "waiting",
      battery: robot.health.volts ?? 0,
      skills: robot.skills,
      load: 0,
    };
  }

  #step(): void {
    const robot = this.#robot;
    if (robot.closed) return;
    // The duck says which shoes it has on; follow it.
    const footwear = footwearOf(robot.mode);
    if (footwear !== this.footwear) {
      this.footwear = footwear;
      this.stopMove(null);
      this.player = null;
      this.recorder = null;
      this.neutral();
      this.#twin = new Twin(this.#skeletons[footwear].kinematics, this.#skeletons[footwear].bodies);
      this.#frame = new Float32Array(2 + this.#skeletons[footwear].bodies.length * 7);
      this.#scene = this.#describe();
      this.emit("scene", this.#scene);
    }
    try {
      this.command(robot);
    } catch (error) {
      this.emit("note", { kind: "warn", text: `Could not pass that on to the duck: ${(error as Error).message}` });
    }
    if (++this.#tick % STATE_EVERY === 0) {
      this.track(this.#here.x, this.#here.y, this.#here.yaw, STATE_EVERY * CTRL_DT);
      this.emit("state", this.state());
    }
  }

  #draw(frame: RobotFrame): void {
    this.#origin ??= { x: frame.x, y: frame.y, yaw: frame.yaw };
    const o = this.#origin;
    const dx = frame.x - o.x, dy = frame.y - o.y;
    const c = Math.cos(-o.yaw), s = Math.sin(-o.yaw);
    this.#here = { x: c * dx - s * dy, y: s * dx + c * dy, yaw: frame.yaw - o.yaw };
    this.#twin.solve(frame.joints, { ...this.#here, quat: frame.quat });
    const out = this.#frame;
    out[0] = this.#scene.version;
    out[1] = frame.time;
    this.#twin.write(out, 2);
    this.emit("frame", out);
  }
}

/**
 * An empty floor with the duck drawn standing still on it: what the app shows,
 * running on the duck, until the duck's control service answers.
 */
export class WaitingStage extends StageBase {
  readonly source = "duck" as const;
  readonly #scene: StageScene;
  readonly #frame: Float32Array;
  #timer: NodeJS.Timeout | null = null;

  constructor(skeletons: Record<Footwear, Skeleton>) {
    super("feet", "open");
    const { bodies, kinematics } = skeletons.feet;
    this.#scene = { version: nextSceneVersion(), source: "duck", footwear: "feet", playground: "open", bodies, props: [] };
    const twin = new Twin(kinematics, bodies);
    twin.solve(SERVO_NAMES.map((name) => HOME_POSE[name] ?? 0), { x: 0, y: 0, yaw: 0 });
    this.#frame = new Float32Array(2 + bodies.length * 7);
    this.#frame[0] = this.#scene.version;
    twin.write(this.#frame, 2);
  }

  protected get driver(): null {
    return null;
  }

  get scene(): StageScene {
    return this.#scene;
  }

  async start(): Promise<void> {
    if (this.#timer) return;
    this.emit("scene", this.#scene);
    this.emit("state", this.state());
    this.#timer = setInterval(() => {
      this.emit("frame", this.#frame);
      this.emit("state", this.state());
    }, 500);
  }

  async stop(): Promise<void> {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  async arrange(): Promise<void> {}

  state(): StageState {
    return {
      ...this.remote(),
      source: "duck", loading: true, time: 0, awake: false, limp: false, ready: false, busy: false, seat: "up", fallen: false, parked: false,
      doing: "waiting", battery: 0, skills: [], load: 0,
    };
  }
}
