// A whole simulated Microduck: the compiled body, the servo and sensor model
// around it, and the stock control loop on top, running the official policies.
//
// One `tick()` is one 20 ms pass of the robot's loop followed by 20 ms of
// physics. Everything a client can ask of the robot is on `brain`.

import type { Mode } from "../robot/manifest.ts";
import { DEFAULT_VARIANT, type RobotVariant } from "../robot/spec.ts";
import { seededRandom, type BamOptions } from "../robot/bam.ts";
import { Brain, type BrainConfig, type BrainState } from "../runtime/brain.ts";
import { Controller, type Tuning } from "../runtime/controller.ts";
import type { OrtModule } from "../runtime/policy.ts";
import { loadPolicySet, type InstalledSkill, type PolicySet, type SlotOverrides } from "../runtime/policyset.ts";
import { SimBody } from "./body.ts";
import type { Mujoco } from "./mujoco.ts";
import type { Prop } from "./scene.ts";
import { basePose, loadWorld, type AssetReader, type BasePose, type Placement, type World } from "./world.ts";

export interface SimDuckOptions {
  variant?: RobotVariant;
  props?: readonly Prop[];
  floorFriction?: number;
  /** Sensor noise as a multiple of what the policies are trained under. Default 1. */
  noise?: number;
  /** Seed for the servo delay and the sensor noise; omit for a different run every time. */
  seed?: number;
  servo?: BamOptions;
  /** Skills installed on top of the official set. */
  skills?: readonly (InstalledSkill & { command?: readonly [number, number, number]; holdS?: number })[];
  /** Networks to run in place of the official ones, by job: a retrained walk, stand, sit-stand or pick. */
  overrides?: SlotOverrides;
  /** Overrides of the stock tuning, for experiments. */
  tuning?: Partial<Tuning>;
  brain?: Partial<BrainConfig>;
}

export class SimDuck {
  readonly world: World;
  readonly body: SimBody;
  readonly set: PolicySet;
  readonly mode: Mode;
  /** The control loop. Replaced by a fresh one on every `reset`, so nothing leaks between runs. */
  brain: Brain;

  readonly #options: SimDuckOptions;
  readonly #dice: { next: () => number };

  private constructor(world: World, body: SimBody, set: PolicySet, options: SimDuckOptions, dice: { next: () => number }) {
    this.world = world;
    this.body = body;
    this.set = set;
    this.mode = set.mode;
    this.#options = options;
    this.#dice = dice;
    this.brain = this.#newBrain();
  }

  static async create(mujoco: Mujoco, ort: OrtModule, read: AssetReader, options: SimDuckOptions = {}): Promise<SimDuck> {
    const variant = options.variant ?? DEFAULT_VARIANT;
    const mode: Mode = variant.footwear === "wheels" ? "roller" : "walk";
    const [world, set] = await Promise.all([
      loadWorld(mujoco, read, { variant, props: options.props, floorFriction: options.floorFriction }),
      loadPolicySet(ort, read, mode, options.skills, options.overrides),
    ]);
    const dice = { next: options.seed === undefined ? Math.random : seededRandom(options.seed) };
    const body = new SimBody(world, { servo: options.servo, noise: options.noise ?? 1, random: () => dice.next() });
    return new SimDuck(world, body, set, options, dice);
  }

  #newBrain(): Brain {
    const { set } = this;
    const controller = new Controller(set.networks, { ...set.tuning, ...this.#options.tuning }, set.skillTuning);
    if (set.mode === "roller") {
      controller.forbidSitting();
      controller.reserveStandForGetup();
    }
    const brain = new Brain(this.body, controller, { ...set.brain, ...this.#options.brain });
    brain.adoptStanding();
    return brain;
  }

  /** One control tick: the loop decides, then the body moves for 20 ms. */
  async tick(): Promise<BrainState> {
    const state = await this.brain.tick();
    this.body.step();
    return state;
  }

  /**
   * Stand the duck back up somewhere, at rest, with a fresh control loop
   * driving. Give a seed to make what follows repeat exactly.
   */
  reset(placement: Placement = {}, seed?: number): void {
    if (seed !== undefined) this.#dice.next = seededRandom(seed);
    this.body.reset(placement);
    this.brain = this.#newBrain();
  }

  /** Where the trunk is and which way it faces. */
  pose(): BasePose {
    return basePose(this.world);
  }

  async dispose(): Promise<void> {
    await this.set.dispose();
    this.world.dispose();
  }
}
