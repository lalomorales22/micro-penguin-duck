// The simulated robot body, as the robot's own software sees a body: joint
// encoders, an IMU, position targets in, a gain and a torque switch. It is the
// in-app counterpart of microduck_rl's `duck-body` — everything above it (the
// control loop, the policies, safety) neither knows nor cares that there is no
// robot.
//
// One control tick is four physics steps of 5 ms, as the policies are trained.

import { BAM_DEFAULTS, BamController, CommandDelay, type BamOptions } from "../robot/bam.ts";
import { DECIMATION } from "../robot/spec.ts";
import { placeDuck, trunkAboveFeet, type Placement, type World } from "./world.ts";

/** Uniform sensor noise, half-width. What every Microduck policy is trained under. */
export const TRAINED_NOISE = { gyro: 0.03, gravity: 0.01, position: 0.001, velocity: 0.25 } as const;

export interface BodyOptions {
  servo?: BamOptions;
  /**
   * Delay between a target being written and the servo acting on it, in
   * physics steps, redrawn every step. `null` for none. Default 3..6
   * (15-30 ms), as trained — without it the walking policy stands still.
   */
  delay?: { minLag: number; maxLag: number } | null;
  /** Sensor noise as a multiple of the training level. 0 = perfect sensors. */
  noise?: number;
  /** Source of randomness for the delay and the noise (seed it to replay a run exactly). */
  random?: () => number;
}

const f = Math.fround;

export class SimBody {
  readonly world: World;
  readonly servo: BamController;

  /** Joint angles as the encoders report them, radians, in servo order. */
  readonly position = new Float32Array(15);
  /** Joint velocities as the servos report them, rad/s. */
  readonly velocity = new Float32Array(15);
  /** Trunk angular velocity in the trunk frame, rad/s. */
  readonly gyro = new Float32Array(3);
  /** Direction of gravity in the trunk frame; (0, 0, -1) upright. */
  readonly gravity = new Float32Array(3);
  /** Gravity z without sensor noise, for the UI's own "is it up" checks. */
  upright = -1;

  noise: number;

  readonly #delay: CommandDelay | null;
  readonly #random: () => number;
  readonly #targets = new Float64Array(15);

  constructor(world: World, options: BodyOptions = {}) {
    this.world = world;
    this.#random = options.random ?? Math.random;
    this.noise = options.noise ?? 0;
    this.servo = new BamController(world.mujoco, world.model, world.data, { ...options.servo, playQpos: world.playQpos });
    const delay = options.delay === undefined
      ? { minLag: BAM_DEFAULTS.delayMinLag, maxLag: BAM_DEFAULTS.delayMaxLag }
      : options.delay;
    this.#delay = delay ? new CommandDelay(15, delay.minLag, delay.maxLag, this.#random) : null;
    this.reset();
  }

  /** Simulated seconds since the last reset. */
  get time(): number {
    return this.world.data.time;
  }

  /** Battery voltage under the present load, volts. */
  get voltage(): number {
    return this.servo.vinEffective;
  }

  /** Motor torque on each servo at the last physics step, Nm. */
  get torque(): Float64Array {
    return this.servo.torque;
  }

  /** The targets most recently written, radians. */
  get targets(): Float64Array {
    return this.#targets;
  }

  /** Put the duck down somewhere at rest and hold the pose it was put in. */
  reset(placement: Placement = {}): void {
    placeDuck(this.world, placement);
    this.servo.reset();
    this.#targets.set(this.servo.target);
    this.#delay?.reset(this.#targets);
    this.#read();
  }

  /** Position targets for the 15 servos, radians, in servo order. */
  setTargets(targets: ArrayLike<number>): void {
    this.#targets.set(targets);
    if (this.#delay) this.#delay.command.set(this.#targets);
    else this.servo.target.set(this.#targets);
  }

  /** The firmware position gain (the Dynamixel register value; 200 is what the robot runs). */
  setGain(kp: number): void {
    this.servo.kpFw = kp;
  }

  get gain(): number {
    return this.servo.kpFw;
  }

  /** Torque off is limp, not frozen: the motors stop pushing and the joints follow gravity. */
  setTorque(on: boolean): void {
    if (on && !this.servo.torqueEnabled) {
      // Torque arriving must not fling the robot at a stale target.
      this.#read(false);
      for (let k = 0; k < 15; k++) this.#targets[k] = this.position[k];
      this.#delay?.reset(this.#targets);
      this.servo.target.set(this.#targets);
    }
    this.servo.torqueEnabled = on;
  }

  get torqueOn(): boolean {
    return this.servo.torqueEnabled;
  }

  /**
   * Advance one control tick (20 ms) and refresh the sensors. `inspect`, if
   * given, is called on each physics step after the servos have written their
   * torque and friction and before the step is taken.
   */
  step(inspect?: (servo: BamController, substep: number) => void): void {
    const { mujoco, model, data } = this.world;
    for (let s = 0; s < DECIMATION; s++) {
      if (this.#delay) this.#delay.apply(this.servo.target);
      this.servo.update();
      inspect?.(this.servo, s);
      mujoco.mj_step(model, data);
    }
    this.#read();
  }

  /**
   * Standing, sitting or lying, judged as the robot judges it: how high the
   * trunk rides above the feet (as a fraction of standing) and how far it is
   * tilted. Between 50 % and 80 % it is "unsure" on purpose.
   */
  posture(): { posture: "standing" | "seated" | "lying" | "unsure"; heightRatio: number; tiltDeg: number } {
    const heightRatio = trunkAboveFeet(this.world) / this.world.standingHeight;
    const tiltDeg = (Math.acos(Math.max(-1, Math.min(1, -this.upright))) * 180) / Math.PI;
    const posture = tiltDeg > 45 ? "lying" : heightRatio < 0.5 ? "seated" : heightRatio > 0.8 ? "standing" : "unsure";
    return { posture, heightRatio, tiltDeg };
  }

  /** A shove: change the trunk's velocity by this much (m/s, world frame), as training's pushes do. */
  shove(dvx: number, dvy: number, dvz = 0): void {
    const v = this.world.data.qvel;
    const b = this.world.baseDof;
    v[b] += dvx;
    v[b + 1] += dvy;
    v[b + 2] += dvz;
  }

  #read(noisy = true): void {
    const world = this.world;
    const { qpos, qvel, sensordata, xquat } = world.data;
    const amount = noisy ? this.noise : 0;
    const rand = this.#random;
    const jitter = (halfWidth: number): number => (amount > 0 ? (rand() * 2 - 1) * halfWidth * amount : 0);

    for (let k = 0; k < 15; k++) {
      let q = qpos[world.servoQpos[k]];
      let dq = qvel[world.servoDof[k]];
      if (world.playQpos[k] >= 0) {
        // The encoder is on the output side of the gear play.
        q += qpos[world.playQpos[k]];
        dq += qvel[world.playDof[k]];
      }
      this.position[k] = q + jitter(TRAINED_NOISE.position);
      this.velocity[k] = dq + jitter(TRAINED_NOISE.velocity);
    }
    for (let i = 0; i < 3; i++) this.gyro[i] = sensordata[world.gyroAdr + i] + jitter(TRAINED_NOISE.gyro);

    // World gravity (0, 0, -1) rotated into the trunk frame, in single
    // precision and in the order the reference loop does it, so observations
    // match it to the last bit: v - w*t + xyz x t, with t = 2 * (xyz x v).
    const i = world.trunkBody * 4;
    const w = f(xquat[i]), x = f(xquat[i + 1]), y = f(xquat[i + 2]), z = f(xquat[i + 3]);
    const tx = f(-y * 2), ty = f(x * 2);
    const gx = f(f(0 - f(w * tx)) + f(0 - f(z * ty)));
    const gy = f(f(0 - f(w * ty)) + f(z * tx));
    const gz = f(-1 + f(f(x * ty) - f(y * tx)));
    this.upright = gz;
    this.gravity[0] = gx + jitter(TRAINED_NOISE.gravity);
    this.gravity[1] = gy + jitter(TRAINED_NOISE.gravity);
    this.gravity[2] = gz + jitter(TRAINED_NOISE.gravity);
  }
}
