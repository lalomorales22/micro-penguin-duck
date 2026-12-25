// Turning sensors and a command into joint targets, and scheduling the skills.
//
// A port of the stock robot's controller (microduck: robotd/src/control.rs),
// kept in the same shape and the same order so that a move rehearsed here
// reaches the networks the way it will on the robot:
//
//   skill windows <- advance / expire (skill timer, ground-pick phase, sit <-> stand rise)
//   command       <- the smoothed command, re-encoded for whatever is active
//   net           <- skill > ground pick > sit/rise > stand-by-magnitude > walk
//   action        <- ONNX, in the layout of the network's own family (61-D or 65-D)
//   targets       <- HOME + action_scale * action
//   filters       <- first-order low-pass on head and legs
//
// Two things in it look like bugs and are not: a skill or a rise whose
// command is all-zero runs at the *standing* scale and gain whenever a
// separate standing network is loaded, and the seat always runs at scale 1.

import { HOME_POSE, MOUTH_CLOSED, MOUTH_OPEN, SERVO_NAMES, clamp } from "../robot/spec.ts";
import type { EntryPose } from "../robot/manifest.ts";
import { newCommand, planFor, type Command, type Sensors } from "./obs.ts";
import type { Policy } from "./policy.ts";

const N = 15;
export const MOUTH_INDEX = SERVO_NAMES.indexOf("mouth");
/** Servo indices the head low-pass covers: neck_pitch, head_pitch, head_yaw, head_roll. */
const HEAD_FROM = SERVO_NAMES.indexOf("neck_pitch");
const HEAD_TO = SERVO_NAMES.indexOf("head_roll") + 1;

/** HOME in servo order, double precision, as the robot holds it. */
export const HOME: Float64Array = Float64Array.from(SERVO_NAMES, (name) => HOME_POSE[name]);

/** Below this command size the standing network (when there is one) takes over. */
export const STANDING_THRESHOLD = 0.05;
/** A chaining skill replays if it was asked for again within this long of its window ending. */
const CHAIN_WINDOW = 0.15;

export const SITTING = "the robot is sitting — stand it up first";
export const STANDING = "this skill starts from the seat — sit the robot down first";
export const ROLLER_NO_SIT = "roller mode does not sit — the wheels cannot take the seat";

export interface Tuning {
  /** Scales raw policy output before it becomes a joint offset. */
  actionScale: number;
  standingActionScale: number;
  /** Standing runs softer, at this fraction of the running gain. */
  standingGainRatio: number;
  /** The servo position gain the gait runs at (Dynamixel register units). */
  gain: number;
  /** First-order low-pass on the head joints (weight of the new target). `null` is none. */
  headLowpass: number | null;
  /** Same, for the ten leg joints. */
  legsLowpass: number | null;
  /** The scale a get-up runs at: the walking gait's own. */
  getupActionScale: number;
}

/** What `robotd` runs a walking Microduck at. */
export const WALK_TUNING: Tuning = {
  actionScale: 0.9,
  standingActionScale: 1.0,
  standingGainRatio: 0.8,
  gain: 200,
  headLowpass: 0.5,
  legsLowpass: 0.7,
  getupActionScale: 0.9,
};

/** A one-shot skill: a network that drives for a while and hands back. */
export interface SkillDef {
  name: string;
  policy: Policy;
  /** Seconds the network drives before handing back (or before it starts unwinding). */
  duration: number;
  /** Holding the button replays it. */
  chain: boolean;
  /** The twist the network is fed while it runs. */
  command: readonly [number, number, number];
  /** The range a per-run command must sit in; absent means the skill takes none. */
  commandMin?: readonly [number, number, number];
  commandMax?: readonly [number, number, number];
  /** The twist fed for `unwindS` afterwards — the ending for a policy that has none of its own. */
  unwind: readonly [number, number, number];
  unwindS: number;
  entryPose: EntryPose;
  actionScale?: number;
  gainRatio?: number;
  description?: string;
}

export interface SkillTuning {
  groundPickPeriod: number;
  /** The pick hands back at this fraction of its cycle. */
  groundPickEndPhase: number;
  groundPickActionScale: number;
  groundPickGainRatio: number;
  /** How long the sitstand network rises before the gait takes over. */
  sitstandRiseS: number;
  /** How long the seat takes to settle after the posture flag flips. */
  sitstandRampS: number;
}

export const DEFAULT_SKILL_TUNING: SkillTuning = {
  groundPickPeriod: 4.0,
  groundPickEndPhase: 0.7,
  groundPickActionScale: 1.0,
  groundPickGainRatio: 1.0,
  sitstandRiseS: 1.0,
  sitstandRampS: 2.0,
};

/** The networks a robot runs, by the job each does. */
export interface Networks {
  walk: Policy;
  stand?: Policy;
  sitstand?: Policy;
  groundPick?: Policy;
  skills: SkillDef[];
}

export type Seat = "up" | "sitting_down" | "seated" | "rising";

export interface Step {
  /** Position targets for the 15 servos. The mouth's is meaningful only when `drivesMouth`. */
  targets: Float64Array;
  /** Which network drove: walk, stand, ground_pick, sit, rise, or a skill's own name. */
  label: string;
  /** The servo gain this tick should run at. */
  gain: number;
  /** A scripted move is mid-flight. */
  busy: boolean;
  /** The network that drove owns the mouth; otherwise the loop drives it. */
  drivesMouth: boolean;
}

type Net =
  | { kind: "walk" }
  | { kind: "stand" }
  | { kind: "sitstand" }
  | { kind: "ground_pick" }
  | { kind: "skill"; index: number };

type Sit = { kind: "up" } | { kind: "sitting" } | { kind: "rising"; remaining: number };

interface ActiveSkill {
  index: number;
  phase: "holding" | "unwinding";
  remaining: number;
  chain: number;
  command: readonly [number, number, number] | null;
}

const sameNet = (a: Net | null, b: Net): boolean =>
  a !== null && a.kind === b.kind && (a.kind !== "skill" || a.index === (b as { index: number }).index);

/** Why a move that starts from `entry` cannot start with the robot at `seat`, or null when it can. */
export function poseBlocks(seat: Seat, entry: EntryPose): string | null {
  if (seat === "rising") return "the robot is standing up";
  if (seat === "sitting_down") return entry === "seated" ? "still sitting down" : SITTING;
  if (seat === "seated") return entry === "seated" ? null : SITTING;
  return entry === "seated" ? STANDING : null;
}

/** Why `command` is not one this skill takes, or null when it is. */
export function commandRefusal(def: SkillDef, command: readonly number[]): string | null {
  if (!def.commandMin || !def.commandMax) return `${def.name} does not take a command`;
  for (let i = 0; i < 3; i++) {
    const v = command[i];
    if (!Number.isFinite(v) || v < def.commandMin[i] - 1e-9 || v > def.commandMax[i] + 1e-9) {
      return `${def.name} takes ${def.commandMin[i]} to ${def.commandMax[i]} on axis ${i + 1}, not ${v}`;
    }
  }
  return null;
}

export class Controller {
  readonly networks: Networks;
  readonly tuning: Tuning;
  readonly skillTuning: SkillTuning;

  /** Command size no longer selects the standing network (roller mode keeps it for getting up). */
  standingDisabled = false;

  /** Raw previous policy output, in servo order, all 15 — what the next observation feeds back. */
  readonly #lastAction = new Float32Array(N);
  /** Previous filtered targets, for the low-pass. Null until the first tick. */
  #previous: Float64Array | null = null;
  #groundPick: number | null = null;
  #active: ActiveSkill | null = null;
  #sit: Sit = { kind: "up" };
  #sitSettle = 0;
  #autoRise = false;
  #lastNet: Net | null = null;
  /** The network whose episode is running, so a switch starts the next one fresh. */
  #activeNet: Net | null = null;
  #standForGetup = false;
  #getup = false;
  #noSit = false;

  readonly #effective = newCommand();
  readonly #offsets = new Float64Array(N);
  readonly #obs = new Map<number, Float32Array>();
  readonly #gathered = new Map<number, Float32Array>();

  constructor(networks: Networks, tuning: Tuning = WALK_TUNING, skillTuning: SkillTuning = DEFAULT_SKILL_TUNING) {
    this.networks = networks;
    this.tuning = tuning;
    this.skillTuning = skillTuning;
  }

  /** Roller mode: refuse to sit when asked. A seated robot may still stand. */
  forbidSitting(): void {
    this.#noSit = true;
  }

  /** Keep the standing network for getting up and nothing else (roller mode). */
  reserveStandForGetup(): void {
    this.#standForGetup = true;
    this.standingDisabled = true;
  }

  canGetUp(): boolean {
    return this.#standForGetup && this.networks.stand !== undefined;
  }

  /** Get up, or stop: while on, the standing network drives at a zero command whatever is asked. */
  setGetup(on: boolean): void {
    this.#getup = on && this.canGetUp();
  }

  /** Which network drove on the last step. */
  driving(): string | null {
    const net = this.#lastNet;
    if (!net) return null;
    if (net.kind === "sitstand") return this.#sit.kind === "sitting" ? "seated" : "sitstand";
    if (net.kind === "skill") return this.networks.skills[net.index]?.name ?? "skill";
    return net.kind;
  }

  /** Reset the feedback state: the policy is taking a standing robot from scratch. */
  reset(): void {
    this.#activeNet = null;
    this.#lastAction.fill(0);
    this.#previous = null;
    for (const policy of this.#allPolicies()) policy.reset?.();
  }

  /** The policy was stopped on purpose: end whatever move is in flight, and keep the seat. */
  stopMoves(): void {
    this.#groundPick = null;
    this.#active = null;
    this.#sitSettle = 0;
    this.#autoRise = false;
    if (this.#sit.kind === "rising") this.#sit = { kind: "up" };
  }

  /** Torque went away: forget the seat, any move in flight, and the feedback state. */
  forget(): void {
    this.reset();
    this.#groundPick = null;
    this.#active = null;
    this.#sit = { kind: "up" };
    this.#sitSettle = 0;
    this.#autoRise = false;
  }

  seat(): Seat {
    if (this.#sit.kind === "up") return "up";
    if (this.#sit.kind === "rising") return "rising";
    if (this.#autoRise) return "rising";
    return this.#sitSettle > 0 ? "sitting_down" : "seated";
  }

  hasSitstand(): boolean {
    return this.networks.sitstand !== undefined;
  }

  hasGroundPick(): boolean {
    return this.networks.groundPick !== undefined;
  }

  isSitting(): boolean {
    return this.#sit.kind === "sitting";
  }

  /** A scripted move is mid-flight. Sitting is not busy: a seated robot is parked. */
  busy(): boolean {
    return this.#groundPick !== null || this.#active !== null || this.#sit.kind === "rising";
  }

  skillNames(): string[] {
    return this.networks.skills.map((skill) => skill.name);
  }

  #moveBlocked(entry: EntryPose): string | null {
    if (this.#groundPick !== null) return "a ground pick is running";
    if (this.#active !== null) return "a scripted move is already running";
    return poseBlocks(this.seat(), entry);
  }

  /** Start a one-shot ground pick. Returns why not, or null when it started. */
  startGroundPick(): string | null {
    if (!this.networks.groundPick) return "no ground-pick policy loaded";
    const blocked = this.#moveBlocked("standing");
    if (blocked) return blocked;
    this.#groundPick = 0;
    return null;
  }

  /**
   * Start a one-shot skill, or — for a chaining one already running — keep the
   * chain alive. `command` replaces the skill's stored twist for this run.
   */
  startSkill(index: number, command: readonly [number, number, number] | null = null): { started: boolean } | { refused: string } {
    const def = this.networks.skills[index];
    if (!def) return { refused: "no such skill on this robot" };
    if (command && commandRefusal(def, command)) return { refused: "its command is not one this skill takes" };
    const active = this.#active;
    if (active && active.index === index && def.chain) {
      const same = command === null || (active.command !== null && command.every((v, i) => v === active.command![i]));
      if (!same) return { refused: "it is already running; a command is given when a move starts, not while it runs" };
      active.chain = CHAIN_WINDOW;
      return { started: false };
    }
    const blocked = this.#moveBlocked(def.entryPose);
    if (blocked) return { refused: blocked };
    this.#active = { index, phase: "holding", remaining: def.duration, chain: 0, command };
    return { started: true };
  }

  /** Sit if standing, stand if sitting. */
  sitToggle(): { did: "sit" | "stand" } | { refused: string } {
    if (this.#groundPick !== null) return { refused: "a ground pick is running" };
    if (this.#active !== null) return { refused: "a scripted move is already running" };
    if (this.#sit.kind === "up") {
      if (this.#noSit) return { refused: ROLLER_NO_SIT };
      if (!this.networks.sitstand) return { refused: "no sitstand policy loaded" };
      this.#sit = { kind: "sitting" };
      this.#sitSettle = this.skillTuning.sitstandRampS;
      return { did: "sit" };
    }
    if (this.#sit.kind === "sitting") {
      if (this.#sitSettle > 0) return { refused: "still sitting down" };
      this.#sit = { kind: "rising", remaining: this.skillTuning.sitstandRiseS };
      return { did: "stand" };
    }
    return { refused: "already standing up" };
  }

  /** The robot was found sitting as torque came on: this is the seat it is in, already settled. */
  enterSeat(): void {
    this.#sit = { kind: "sitting" };
    this.#sitSettle = 0;
  }

  /** The robot is not in a seat after all. */
  leaveSeat(): void {
    if (this.#sit.kind === "sitting") this.#sit = { kind: "up" };
    this.#sitSettle = 0;
    this.#autoRise = false;
  }

  /** Found sitting as the policy took over: settle into the seat, then rise, then the gait. */
  settleThenRise(): void {
    this.#sit = { kind: "sitting" };
    this.#sitSettle = this.skillTuning.sitstandRampS;
    this.#autoRise = true;
  }

  /** Start the feedback state from a pose the robot is holding rather than from zero. */
  seedFromPose(pose: ArrayLike<number>): void {
    for (let j = 0; j < N; j++) this.#lastAction[j] = pose[j] - HOME[j];
    this.#previous = Float64Array.from(pose);
  }

  *#allPolicies(): Generator<Policy> {
    const n = this.networks;
    yield n.walk;
    if (n.stand) yield n.stand;
    if (n.sitstand) yield n.sitstand;
    if (n.groundPick) yield n.groundPick;
    for (const skill of n.skills) yield skill.policy;
  }

  #willStand(twistMagnitude: number): boolean {
    return this.networks.stand !== undefined && !this.standingDisabled && twistMagnitude <= STANDING_THRESHOLD;
  }

  /** The network that actually answers for `net`: a missing optional one falls back to walking. */
  #resolve(net: Net): { net: Net; policy: Policy } {
    const n = this.networks;
    if (net.kind === "stand" && n.stand) return { net, policy: n.stand };
    if (net.kind === "sitstand" && n.sitstand) return { net, policy: n.sitstand };
    if (net.kind === "ground_pick" && n.groundPick) return { net, policy: n.groundPick };
    if (net.kind === "skill" && n.skills[net.index]) return { net, policy: n.skills[net.index].policy };
    return { net: { kind: "walk" }, policy: n.walk };
  }

  /** Re-encode the command for whatever is active and pick the network. Changes no state. */
  #route(command: Command, bodyActive: boolean): { net: Net; label: string } {
    const c = this.#effective;
    c.twist.fill(0);
    c.head.fill(0);
    c.body.fill(0);
    c.mouth = command.mouth;

    const active = this.#active;
    if (active) {
      // Head and body are zeroed: every one-shot trains with them padded to zero.
      const def = this.networks.skills[active.index];
      if (def) c.twist.set(active.phase === "holding" ? (active.command ?? def.command) : def.unwind);
      const name = def?.name ?? "skill";
      return { net: { kind: "skill", index: active.index }, label: active.phase === "holding" ? name : `${name}:unwind` };
    }
    if (this.#groundPick !== null) {
      const angle = 2 * Math.PI * this.#groundPick;
      c.twist[0] = Math.cos(angle);
      c.twist[1] = Math.sin(angle);
      return { net: { kind: "ground_pick" }, label: "ground_pick" };
    }

    c.head.set(command.head);
    c.body.set(command.body);
    if (this.#sit.kind === "sitting") {
      // The posture flag rides the forward-speed slot: 1 = sit, 0 = stand.
      c.twist[0] = 1;
      return { net: { kind: "sitstand" }, label: "sit" };
    }
    if (this.#sit.kind === "rising") {
      return { net: { kind: "sitstand" }, label: "rise" };
    }
    if (this.#getup) {
      c.head.fill(0);
      c.body.fill(0);
      return { net: { kind: "stand" }, label: "stand" };
    }
    if (!bodyActive) c.twist.set(command.twist);
    const standing = this.#willStand(Math.hypot(c.twist[0], c.twist[1], c.twist[2]))
      || (bodyActive && this.networks.stand !== undefined && !this.#standForGetup);
    return standing ? { net: { kind: "stand" }, label: "stand" } : { net: { kind: "walk" }, label: "walk" };
  }

  /**
   * One tick. `bodyActive` says a client is holding body-pose mode (the twist
   * is zeroed). `scaleMult` multiplies the action scale (voltage adaptation).
   */
  async step(sensors: Sensors, command: Command, bodyActive: boolean, dt: number, scaleMult = 1): Promise<Step> {
    const skills = this.networks.skills;

    // Expire windows first, so a tick after the deadline runs the next thing.
    const active = this.#active;
    if (active && active.remaining <= 1e-9) {
      const def = skills[active.index];
      if (active.phase === "holding" && def && def.unwindS > 0) {
        this.#active = { ...active, phase: "unwinding", remaining: def.unwindS };
      } else if (active.phase === "holding" && def?.chain && active.chain > 0) {
        // The button is still held: a new episode of the same skill, aimed where this one was.
        this.#active = { ...active, phase: "holding", remaining: def.duration, chain: 0 };
        this.#activeNet = null;
      } else {
        this.#active = null;
      }
    }
    if (this.#sit.kind === "rising" && this.#sit.remaining <= 1e-9) this.#sit = { kind: "up" };
    if (this.#autoRise && this.#sit.kind === "sitting" && this.#sitSettle <= 0) {
      this.#autoRise = false;
      this.#sit = { kind: "rising", remaining: this.skillTuning.sitstandRiseS };
    }

    const routed = this.#route(command, bodyActive);
    const effective = this.#effective;
    this.#lastNet = routed.net;
    const { net, policy } = this.#resolve(routed.net);
    if (!sameNet(this.#activeNet, net)) policy.reset?.();
    this.#activeNet = net;

    // The observation is built in the layout of the network about to read it.
    const layout = policy.layout;
    const plan = planFor(layout);
    let obs = this.#obs.get(layout.obsLen);
    if (!obs) this.#obs.set(layout.obsLen, (obs = new Float32Array(layout.obsLen)));
    let gathered = this.#gathered.get(layout.actionLen);
    if (!gathered) this.#gathered.set(layout.actionLen, (gathered = new Float32Array(layout.actionLen)));
    const at = layout.at;
    const n = layout.actionLen;
    obs.set(sensors.gyro, at.angVel);
    obs.set(sensors.gravity, at.gravity);
    for (let i = 0; i < n; i++) {
      const k = plan.servoIndex[i];
      obs[at.jointPos + i] = sensors.position[k] - HOME[k];
      obs[at.jointVel + i] = sensors.velocity[k];
      obs[at.lastAction + i] = this.#lastAction[k];
    }
    obs.set(effective.twist, at.twist);
    obs.set(effective.head, at.head);
    obs.set(effective.body, at.body);
    if (at.mouth >= 0) obs[at.mouth] = clamp(effective.mouth, MOUTH_CLOSED - HOME[MOUTH_INDEX], MOUTH_OPEN - HOME[MOUTH_INDEX]);

    let action: Float32Array;
    try {
      action = await policy.run(obs);
    } catch (error) {
      // Never carry a failed inference's state into another tick.
      this.#activeNet = null;
      throw error;
    }

    // Scale and gain follow the active state, recomputed every tick.
    const t = this.tuning;
    const seated = this.#sit.kind === "sitting";
    const magnitude = Math.hypot(effective.twist[0], effective.twist[1], effective.twist[2]);
    const standingTuned = routed.net.kind === "stand"
      || ((routed.net.kind === "skill" || routed.net.kind === "sitstand") && !seated && this.#willStand(magnitude));
    const softGain = Math.round(t.gain * t.standingGainRatio);
    let scale: number;
    let gain: number;
    if (routed.net.kind === "skill") {
      const def = skills[routed.net.index];
      const base = seated ? [1, 1] : standingTuned ? [t.standingActionScale, t.standingGainRatio] : [t.actionScale, 1];
      scale = def?.actionScale ?? base[0];
      gain = Math.round(t.gain * (def?.gainRatio ?? base[1]));
    } else if (routed.net.kind === "ground_pick") {
      scale = this.skillTuning.groundPickActionScale;
      gain = Math.round(t.gain * this.skillTuning.groundPickGainRatio);
    } else if (routed.net.kind === "sitstand") {
      scale = 1;
      gain = standingTuned ? softGain : t.gain;
    } else if (routed.net.kind === "stand" && this.#getup) {
      scale = t.getupActionScale;
      gain = t.gain;
    } else if (standingTuned) {
      scale = t.standingActionScale;
      gain = softGain;
    } else {
      scale = t.actionScale;
      gain = t.gain;
    }
    scale *= scaleMult;

    // Targets: HOME + scale * action, joint by joint. A legacy action has no mouth.
    const offsets = this.#offsets;
    offsets.fill(0);
    for (let i = 0; i < n; i++) offsets[plan.servoIndex[i]] = action[i];
    const drivesMouth = layout.mouthSlot >= 0 && policy.mouthOwner === "policy";
    const targets = new Float64Array(N);
    for (let j = 0; j < N; j++) targets[j] = HOME[j] + scale * offsets[j];

    // What the next observation feeds back: the policy's own output wherever it
    // drives, and for a mouth it does not own, the action that would have put
    // the mouth where it was asked to be.
    for (let j = 0; j < N; j++) this.#lastAction[j] = offsets[j];
    if (!drivesMouth) this.#lastAction[MOUTH_INDEX] = Math.abs(scale) > 1e-6 ? effective.mouth / scale : 0;

    const previous = this.#previous;
    if (previous) {
      for (let j = 0; j < N; j++) {
        if (j === MOUTH_INDEX) continue;
        const alpha = j >= HEAD_FROM && j < HEAD_TO ? t.headLowpass : t.legsLowpass;
        if (alpha !== null) targets[j] = alpha * targets[j] + (1 - alpha) * previous[j];
      }
    }
    this.#previous = Float64Array.from(targets);

    // Advance the windows, after the tick that used them.
    if (this.#groundPick !== null) {
      this.#groundPick += dt / this.skillTuning.groundPickPeriod;
      if (this.#groundPick >= this.skillTuning.groundPickEndPhase - 1e-9) this.#groundPick = null;
    }
    if (this.#active) {
      this.#active.remaining -= dt;
      this.#active.chain = Math.max(0, this.#active.chain - dt);
    }
    if (this.#sit.kind === "rising") this.#sit.remaining -= dt;
    this.#sitSettle = Math.max(0, this.#sitSettle - dt);

    return { targets, label: routed.label, gain, busy: this.busy(), drivesMouth };
  }
}
