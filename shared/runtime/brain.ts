// The robot's brain: the stock control loop, in TypeScript.
//
// A simulated Microduck is a body (shared/sim/body.ts) with this on top. It is
// a port of the loop the real robot runs (microduck: robotd/src/main.rs), in
// the same order and with the same shipped numbers:
//
//   read -> fall verdict -> deadman -> limp-fall -> smooth the command
//        -> bring-up -> policy (controller.ts) -> clamp -> write
//
// so what a client can ask of it, what it refuses, how a command is smoothed
// on its way to the network and what happens when the robot tips over are
// what they will be on the robot. Left out, because they concern hardware the
// simulator does not have: pick-up detection, the shutdown sit, IMU warm-up,
// and loading a policy while the robot waits at home.

import { CTRL_DT, MOUTH_CLOSED, MOUTH_OPEN, clamp } from "../robot/spec.ts";
import type { Mode } from "../robot/manifest.ts";
import { Controller, HOME, MOUTH_INDEX, type Seat } from "./controller.ts";
import { DEFAULT_FALL_PREDICTOR, FallPredictor, FallVerdict, HeldFor, StandUpWatch, type FallPredictorConfig } from "./fall.ts";
import { newCommand, type Sensors } from "./obs.ts";

const N = 15;

/** The seat a sitting robot is ramped to as torque comes on: the sit-stand network's own. */
export const SEAT_POSE: Float64Array = Float64Array.from([
  0, 0, -0.4079, 1.35, 0,
  HOME[5], HOME[6], HOME[7], HOME[8], HOME[9],
  0, 0, 0.4079, -1.35, 0,
]);

/** What the brain needs of a body. A simulated one and (one day) a bus of servos both fit. */
export interface Body extends Sensors {
  /** Battery voltage, volts. */
  readonly voltage: number;
  readonly torqueOn: boolean;
  setTargets(targets: ArrayLike<number>): void;
  setGain(kp: number): void;
  setTorque(on: boolean): void;
  posture(): { posture: "standing" | "seated" | "lying" | "unsure"; heightRatio: number; tiltDeg: number };
}

export interface BrainConfig {
  mode: Mode;
  /** Per-tick smoothing of the velocity command (weight of the new value). */
  cmdAlpha: number;
  /** Same, for head targets. */
  headAlpha: number;
  /** Acceleration limit per twist axis, per second; null is none. Wheels limit forward speed. */
  twistAccel: readonly [number | null, number | null, number | null];
  /** Scale the action by nominal / measured voltage, so a sagging pack does not soften the gait. */
  voltageAdapt: boolean;
  nominalVoltage: number;
  /** No velocity command for this long zeroes the velocity; the robot keeps standing. */
  deadmanS: number;
  /** Seconds to ramp from wherever the joints are to the home pose when torque comes on. */
  homeRampS: number;
  /** Go limp when a fall starts, land soft, pose back to standing and hand over again. */
  limpFall: boolean;
  predictor: FallPredictorConfig;
  gainLimp: number;
  limpStillRate: number;
  limpStillS: number;
  limpMaxS: number;
  limpPoseS: number;
  limpPoseGain: number;
  standupS: number;
  standupRetries: number;
  standupResumeS: number;
  /** A roller on its back gets up with the walking gait, held upright this long before handing back. */
  rollerGetupUprightS: number;
  fallGravityZ: number;
  fallDebounceS: number;
}

export const WALK_BRAIN: BrainConfig = {
  mode: "walk",
  cmdAlpha: 0.2,
  headAlpha: 0.2,
  twistAccel: [null, null, null],
  voltageAdapt: true,
  nominalVoltage: 7.4,
  deadmanS: 0.5,
  homeRampS: 2.0,
  limpFall: true,
  predictor: DEFAULT_FALL_PREDICTOR,
  gainLimp: 50,
  limpStillRate: 1.0,
  limpStillS: 0.2,
  limpMaxS: 1.5,
  limpPoseS: 0.6,
  limpPoseGain: 160,
  standupS: 3.0,
  standupRetries: 3,
  standupResumeS: 1.0,
  rollerGetupUprightS: 1.0,
  fallGravityZ: -0.5,
  fallDebounceS: 0.2,
};

export const ROLLER_BRAIN: BrainConfig = { ...WALK_BRAIN, mode: "roller", twistAccel: [1.0, null, null] };

type Bringup =
  | { kind: "limp" }
  | { kind: "homing"; from: Float64Array; since: number; to: Float64Array }
  | { kind: "ready" };

type LimpFall =
  | { kind: "idle" }
  | { kind: "limp"; since: number; still: HeldFor }
  | { kind: "posing"; from: Float64Array; since: number };

/** A request the loop answers on the spot. */
export type DoResult = { ok: true; did: string } | { ok: false; reason: string };

/** One tick's report: what a client subscribed to the robot's state sees. */
export interface BrainState {
  /** Seconds the loop has run. */
  time: number;
  mode: Mode;
  /** The policy is allowed to drive ("Start" is on). */
  enabled: boolean;
  torque: boolean;
  /** Torque is on and the joints have reached the home pose (or the seat). */
  homed: boolean;
  /** What drove this tick: walk, stand, sit, rise, ground_pick, a skill's name, held, homing, limp_fall, limp_pose. */
  driving: string;
  seat: Seat;
  /** A scripted move is mid-flight. */
  busy: boolean;
  /** Projected gravity says the robot is down. A report: it gates nothing. */
  fallen: boolean;
  /** Mid limp-fall: gone soft to land. */
  limp: boolean;
  /** Stand-up retries ran out; holding the home pose until someone stands it on its feet. */
  parked: boolean;
  gain: number;
  batteryV: number;
  /** The velocity command the policy was fed, after the deadman and smoothing. */
  twist: [number, number, number];
  limitedBy: string[];
  skills: string[];
}

export class Brain {
  readonly body: Body;
  config: BrainConfig;
  controller: Controller;

  #time = 0;
  #enabled = false;
  #bringup: Bringup = { kind: "limp" };
  #hold = Float64Array.from(HOME);
  #wasDriving = false;
  #postureChecked = false;

  // Intents, as the last request left them.
  readonly #twist = [0, 0, 0];
  #twistAt = -Infinity;
  #twistEver = false;
  readonly #head = [0, 0, 0, 0];
  #headAlpha: number | null = null;
  #poseActive = false;
  readonly #pose = [0, 0, 0];
  #mouthOpen = 0;

  readonly #twistEma = [0, 0, 0];
  readonly #headEma = [0, 0, 0, 0];
  readonly #bodyEma = [0, 0, 0];
  readonly #command = newCommand();

  #limpFall: LimpFall = { kind: "idle" };
  readonly #falling: FallPredictor;
  readonly #fallen: FallVerdict;
  #standup: StandUpWatch | null = null;
  #parked: HeldFor | null = null;

  #state: BrainState;

  constructor(body: Body, controller: Controller, config: BrainConfig = WALK_BRAIN) {
    this.body = body;
    this.controller = controller;
    this.config = config;
    this.#falling = new FallPredictor(config.predictor);
    this.#fallen = new FallVerdict(config.fallGravityZ, config.fallDebounceS);
    this.#state = this.#report("held", config.mode === "roller" ? controller.tuning.gain : controller.tuning.gain, []);
  }

  get state(): BrainState {
    return this.#state;
  }

  get time(): number {
    return this.#time;
  }

  // ── Intents ───────────────────────────────────────────────────────────────

  /** Walk (or roll): forward m/s, left m/s, counter-clockwise rad/s. Must be refreshed or the deadman stops it. */
  move(vx: number, vy: number, wz: number): void {
    if (![vx, vy, wz].every(Number.isFinite)) return;
    this.#twist[0] = vx;
    this.#twist[1] = vy;
    this.#twist[2] = wz;
    this.#twistAt = this.#time;
    this.#twistEver = true;
  }

  /** Head offsets from the home pose, radians: neck pitch, head pitch, head yaw, head roll. Stays until changed. */
  head(neckPitch: number, headPitch: number, headYaw: number, headRoll: number, alpha: number | null = null): void {
    const v = [neckPitch, headPitch, headYaw, headRoll];
    if (!v.every(Number.isFinite)) return;
    for (let i = 0; i < 4; i++) this.#head[i] = v[i];
    this.#headAlpha = alpha === null ? null : clamp(alpha, 0, 1);
  }

  /** Body-pose mode: lean and bob while standing. `null` leaves the mode (the body snaps back to nominal). */
  pose(body: { z: number; roll: number; pitch: number } | null): void {
    if (body === null) {
      this.#poseActive = false;
      return;
    }
    if (![body.z, body.roll, body.pitch].every(Number.isFinite)) return;
    this.#poseActive = true;
    this.#pose[0] = body.z;
    this.#pose[1] = body.roll;
    this.#pose[2] = body.pitch;
  }

  /** Beak opening, 0 (closed) to 1. */
  mouth(open: number): void {
    this.#mouthOpen = Number.isFinite(open) ? clamp(open, 0, 1) : 0;
  }

  /** Start / Stop: let the policy drive, or return to the home pose and hold it. */
  enable(on: boolean): void {
    this.#enabled = on;
  }

  get enabled(): boolean {
    return this.#enabled;
  }

  /** Cut torque. The robot goes limp and forgets what it was doing. */
  relax(): void {
    this.#enabled = false;
    this.body.setTorque(false);
    this.#bringup = { kind: "limp" };
    this.controller.forget();
    this.#limpFall = { kind: "idle" };
    this.#standup = null;
    this.#parked = null;
    this.#falling.reset();
    this.#wasDriving = false;
  }

  /**
   * The robot is standing at home with torque on and the policy driving —
   * where a simulated duck starts, skipping the two-second ramp from limp.
   */
  adoptStanding(): void {
    this.body.setTorque(true);
    this.#bringup = { kind: "ready" };
    this.#hold.set(HOME);
    this.#enabled = true;
    this.#postureChecked = false;
    this.#wasDriving = false;
    this.#limpFall = { kind: "idle" };
    this.#standup = null;
    this.#parked = null;
    this.#falling.reset();
    this.#fallen.reset();
    this.#twistEma.fill(0);
    this.#headEma.fill(0);
    this.#bodyEma.fill(0);
    this.controller.forget();
  }

  /** Run something by name: `sit_toggle`, `ground_pick`, or a skill. */
  do(name: string, command: readonly [number, number, number] | null = null): DoResult {
    if (!this.#enabled || this.#bringup.kind !== "ready") return { ok: false, reason: "the policy is not running — press Start first" };
    if (this.#limpFall.kind !== "idle" || this.#parked) return { ok: false, reason: "the robot is getting back up" };
    const c = this.controller;
    if (name === "sit_toggle" || name === "sit" || name === "stand") {
      const seat = c.seat();
      if (name === "sit" && seat !== "up") return { ok: false, reason: "already sitting" };
      if (name === "stand" && seat === "up") return { ok: false, reason: "already standing" };
      const result = c.sitToggle();
      return "did" in result ? { ok: true, did: result.did } : { ok: false, reason: result.refused };
    }
    if (name === "ground_pick" || (name === "crouch" && this.config.mode === "roller")) {
      const refused = c.startGroundPick();
      return refused ? { ok: false, reason: refused } : { ok: true, did: name };
    }
    const index = c.skillNames().indexOf(name);
    if (index < 0) return { ok: false, reason: `no skill called "${name}" on this robot` };
    const result = c.startSkill(index, command);
    return "refused" in result ? { ok: false, reason: result.refused } : { ok: true, did: name };
  }

  // ── The loop ──────────────────────────────────────────────────────────────

  /** One 20 ms tick: read the body's sensors, decide, write targets and gain. The caller then steps the body. */
  async tick(dt: number = CTRL_DT): Promise<BrainState> {
    const body = this.body;
    const cfg = this.config;
    const controller = this.controller;
    const now = (this.#time += dt);
    const gz = body.gravity[2];
    const gyroRate = Math.hypot(body.gyro[0], body.gyro[1], body.gyro[2]);
    this.#fallen.observe(gz, dt);

    // Deadman: a stale velocity command is zeroed. Head and body are left alone.
    const limitedBy: string[] = [];
    let twistTarget = this.#twist;
    if (now - this.#twistAt > cfg.deadmanS + 1e-9) {
      twistTarget = [0, 0, 0];
      if (this.#twistEver && (this.#twist[0] !== 0 || this.#twist[1] !== 0 || this.#twist[2] !== 0)) limitedBy.push("deadman");
    }

    const ready = this.#bringup.kind === "ready";
    const rollerGetup = cfg.mode === "roller" && controller.canGetUp();

    // ── Limp-fall: take the fall away from the policy ──
    if (cfg.limpFall) {
      if (this.#limpFall.kind !== "idle" && !(this.#enabled && ready)) {
        // Abandoned mid-sequence: somebody else took the robot. Hold where it is.
        this.#limpFall = { kind: "idle" };
        this.#falling.reset();
        this.#hold.set(body.position);
      }
      const lf = this.#limpFall;
      if (lf.kind === "idle") {
        const eligible = this.#wasDriving && !this.#fallen.fallen && !controller.busy() && !controller.isSitting();
        if (eligible) {
          if (this.#falling.observe(body.gyro, body.gravity, dt)) {
            this.#limpFall = { kind: "limp", since: now, still: new HeldFor() };
          }
        } else {
          this.#falling.reset();
        }
      } else if (lf.kind === "limp") {
        const landed = lf.still.observe(gyroRate < cfg.limpStillRate, dt) >= cfg.limpStillS - 1e-9;
        if (landed || now - lf.since >= cfg.limpMaxS - 1e-9) {
          this.#limpFall = { kind: "posing", from: Float64Array.from(body.position), since: now };
          if (cfg.mode === "roller" && !rollerGetup) {
            // The roller network cannot get up: park at home until someone stands it on its wheels.
            this.#standup = null;
            this.#parked = new HeldFor();
          }
        }
      } else if (now - lf.since >= cfg.limpPoseS - 1e-9) {
        // Posed: hand back to the policy, and let it choose.
        this.#limpFall = { kind: "idle" };
        this.#falling.reset();
        this.#hold.set(HOME);
        controller.reset();
        if (rollerGetup && !this.#parked && !this.#standup) this.#standup = new StandUpWatch(now);
      }

      // A stand-up that stalls: pose again and hand over again, a few times, then park.
      const watch = this.#standup;
      if (watch) {
        const stillOurs = this.#enabled && ready && !controller.busy() && !controller.isSitting();
        if (!stillOurs || cfg.standupRetries === 0 || (cfg.mode === "roller" && !rollerGetup)) {
          this.#standup = null;
        } else if (this.#limpFall.kind !== "idle" || !this.#wasDriving) {
          watch.restart(now);
        } else {
          const held = rollerGetup ? cfg.rollerGetupUprightS : cfg.predictor.arm;
          const timeout = rollerGetup ? cfg.standupS + Math.max(0, cfg.rollerGetupUprightS - cfg.predictor.arm) : cfg.standupS;
          const verdict = watch.observe(gz, now, dt, cfg.predictor.tiltZ, held, timeout);
          if (verdict === "up") {
            this.#standup = null;
          } else if (verdict === "stuck") {
            this.#limpFall = { kind: "posing", from: Float64Array.from(body.position), since: now };
            this.#falling.reset();
            if (watch.retries < cfg.standupRetries) {
              watch.retries += 1;
              watch.restart(now);
            } else {
              this.#standup = null;
              this.#parked = new HeldFor();
            }
          }
        }
      }

      // Parked after giving up: wait to be stood on its feet.
      if (this.#parked) {
        if (!(this.#enabled && ready)) {
          this.#parked = null;
        } else if (this.#limpFall.kind === "idle") {
          const onFeet = gz <= cfg.predictor.tiltZ && gyroRate < cfg.limpStillRate;
          if (this.#parked.observe(onFeet, dt) >= cfg.standupResumeS - 1e-9) this.#parked = null;
        }
      }
    }
    const inLimpFall = this.#limpFall.kind !== "idle";
    controller.setGetup(rollerGetup && this.#standup !== null);

    // ── Smooth the command ──
    if (inLimpFall) {
      twistTarget = [0, 0, 0];
      this.#twistEma.fill(0);
    }
    for (let i = 0; i < 3; i++) {
      const before = this.#twistEma[i];
      let next = before + cfg.cmdAlpha * (twistTarget[i] - before);
      const accel = cfg.twistAccel[i];
      if (accel !== null) next = before + clamp(next - before, -accel * dt, accel * dt);
      this.#twistEma[i] = next;
    }
    const headRate = this.#headAlpha ?? cfg.headAlpha;
    for (let i = 0; i < 4; i++) this.#headEma[i] += headRate * (this.#head[i] - this.#headEma[i]);
    if (this.#poseActive) {
      for (let i = 0; i < 3; i++) this.#bodyEma[i] += cfg.cmdAlpha * (this.#pose[i] - this.#bodyEma[i]);
    } else {
      this.#bodyEma.fill(0);
    }
    const mouthTarget = MOUTH_CLOSED + this.#mouthOpen * (MOUTH_OPEN - MOUTH_CLOSED);
    const command = this.#command;
    command.twist.set(this.#twistEma);
    command.head.set(this.#headEma);
    command.body.fill(0);
    command.body[2] = this.#bodyEma[0];
    command.body[3] = this.#bodyEma[1];
    command.body[4] = this.#bodyEma[2];
    command.mouth = mouthTarget - HOME[MOUTH_INDEX];

    // ── Bring-up: torque on, ramp to home (or to the seat a sitting robot is in) ──
    if (this.#bringup.kind === "limp" && this.#enabled) {
      body.setTorque(true);
      let to = HOME;
      if (controller.hasSitstand() && body.posture().posture === "seated") {
        controller.enterSeat();
        to = SEAT_POSE;
      }
      this.#bringup = { kind: "homing", from: Float64Array.from(body.position), since: now, to };
    }
    if (this.#bringup.kind === "homing" && now - this.#bringup.since >= cfg.homeRampS - 1e-9) {
      this.#hold.set(this.#bringup.to);
      this.#bringup = { kind: "ready" };
    }
    const homed = this.#bringup.kind === "ready";

    // Before the policy takes a robot over, look at it: seated, the sit-stand network rises first.
    if (!this.#enabled) this.#postureChecked = false;
    let startFromHold = false;
    if (this.#enabled && !this.#postureChecked && !this.#wasDriving && homed && !inLimpFall) {
      this.#postureChecked = true;
      if (!controller.busy()) {
        if (body.posture().posture === "seated" && controller.hasSitstand()) {
          controller.settleThenRise();
          startFromHold = true;
        } else {
          controller.leaveSeat();
        }
      }
    }

    const driving = this.#enabled && homed && !inLimpFall && !this.#parked;
    if (driving && !this.#wasDriving) {
      controller.reset();
      if (startFromHold) controller.seedFromPose(this.#hold);
      if (cfg.limpFall && cfg.standupRetries > 0 && (cfg.mode === "walk" || (rollerGetup && this.#fallen.fallen)) && !this.#standup) {
        this.#standup = new StandUpWatch(now);
      }
    }
    if (this.#wasDriving && !driving) {
      if (!this.#enabled) {
        // A deliberate stop returns to the home pose — or holds the seat a sitting robot is in.
        controller.reset();
        controller.stopMoves();
        if (controller.isSitting()) this.#hold.set(body.position);
        else this.#hold.set(HOME);
      } else {
        this.#hold.set(body.position);
      }
    }
    this.#wasDriving = driving;

    const scaleMult = cfg.voltageAdapt && body.voltage > 0 ? cfg.nominalVoltage / clamp(body.voltage, 6.0, 9.5) : 1;

    // ── Targets ──
    let targets: Float64Array;
    let gain = controller.tuning.gain;
    let label = "held";
    let policyMouth = false;
    const lf = this.#limpFall;
    if (lf.kind === "limp") {
      // Command the joints where they already are, at limp gain: that is what makes it soft.
      targets = Float64Array.from(body.position);
      gain = cfg.gainLimp;
      label = "limp_fall";
    } else if (lf.kind === "posing") {
      const t = Math.min(1, (now - lf.since) / cfg.limpPoseS);
      targets = new Float64Array(N);
      for (let j = 0; j < N; j++) targets[j] = lf.from[j] + (HOME[j] - lf.from[j]) * t;
      gain = cfg.limpPoseGain;
      label = "limp_pose";
    } else if (driving) {
      try {
        const step = await controller.step(body, command, this.#poseActive, dt, scaleMult);
        targets = step.targets;
        gain = step.gain;
        label = step.label;
        policyMouth = step.drivesMouth;
      } catch {
        targets = Float64Array.from(this.#hold);
      }
    } else if (this.#bringup.kind === "homing") {
      const b = this.#bringup;
      const t = Math.min(1, (now - b.since) / cfg.homeRampS);
      targets = new Float64Array(N);
      for (let j = 0; j < N; j++) targets[j] = b.from[j] + (b.to[j] - b.from[j]) * t;
      label = "homing";
    } else {
      targets = Float64Array.from(this.#hold);
    }

    // The mouth is the loop's to drive unless the network that drove owns it.
    if (!policyMouth && label !== "limp_fall") targets[MOUTH_INDEX] = mouthTarget;

    // The only path to the motors: non-finite is refused, travel is clamped.
    if (targets.some((v) => !Number.isFinite(v))) {
      targets = Float64Array.from(this.#hold);
      limitedBy.push("not_finite");
    }
    let clamped = false;
    for (let j = 0; j < N; j++) {
      const v = clamp(targets[j], -Math.PI, Math.PI);
      if (v !== targets[j]) clamped = true;
      targets[j] = v;
    }
    if (clamped) limitedBy.push("range");

    if (body.torqueOn) {
      body.setGain(gain);
      body.setTargets(targets);
    }
    return (this.#state = this.#report(label, gain, limitedBy));
  }

  #report(label: string, gain: number, limitedBy: string[]): BrainState {
    return {
      time: this.#time,
      mode: this.config.mode,
      enabled: this.#enabled,
      torque: this.body.torqueOn,
      homed: this.#bringup.kind === "ready",
      driving: label,
      seat: this.controller.seat(),
      busy: this.controller.busy(),
      fallen: this.#fallen.fallen,
      limp: this.#limpFall.kind === "limp",
      parked: this.#parked !== null,
      gain,
      batteryV: this.body.voltage,
      twist: [this.#twistEma[0], this.#twistEma[1], this.#twistEma[2]],
      limitedBy,
      skills: this.controller.skillNames(),
    };
  }
}
