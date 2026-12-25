// The servo, as the policies know it.
//
// Microduck's policies are not trained against an ideal position actuator.
// They are trained against BAM ("Better Actuator Models", Rhoban,
// https://github.com/Rhoban/bam, Apache-2.0): the Dynamixel XL330's firmware
// P-loop producing a PWM duty cycle, a DC motor with back-EMF fed by a battery
// that sags under load, and a friction budget that grows with the torque
// passing through the gearbox. At this scale — tiny servos carrying an 800 g
// biped — that is most of the gap between simulation and the real robot.
//
// This file is a TypeScript port of the three pieces the reference CPU loop
// uses (bam/model.py `Model.compute_frictions` for the M6 variant,
// bam/dynamixel/actuator.py `XL330SupplyCurrentLimitedActuator`, and
// bam/mujoco.py `MujocoController`), with the fitted parameters of the two
// servo variants on the robot. tests/reference.test.ts replays the official
// rehearsal's own traces through it.

import type { MjData, MjModel, Mujoco } from "../sim/mujoco.ts";

/** Fitted BAM M6 parameters of one servo variant. */
export interface ServoModel {
  readonly name: string;
  /** Torque constant [Nm/A] = back-EMF constant [V/(rad/s)]. */
  readonly kt: number;
  /** Winding resistance [Ohm]. */
  readonly R: number;
  /** Reflected rotor inertia [kg m^2]. */
  readonly armature: number;
  readonly frictionBase: number;
  readonly frictionStribeck: number;
  readonly loadFrictionMotor: number;
  readonly loadFrictionExternal: number;
  readonly loadFrictionMotorStribeck: number;
  readonly loadFrictionExternalStribeck: number;
  readonly loadFrictionMotorQuad: number;
  readonly loadFrictionExternalQuad: number;
  readonly dthetaStribeck: number;
  readonly alpha: number;
  readonly frictionViscous: number;
  /** Firmware limit on the SUPPLY current [A]. */
  readonly currentLimit: number;
}

/** A limit large enough that the supply-current limiter never binds. */
const NO_CURRENT_LIMIT = 1.0e6;

/** bam/params/xl330/m6.json — plastic-gear XL330-M288-T. */
export const XL330_PLASTIC: ServoModel = {
  name: "xl330",
  kt: 0.36601349688984386,
  R: 2.8113923539223227,
  armature: 0.0018077432831600838,
  frictionBase: 0.004771183165566,
  frictionStribeck: 0.004676345799486616,
  loadFrictionMotor: 0.2667860954283698,
  loadFrictionExternal: 8.515871897059342e-6,
  loadFrictionMotorStribeck: 1.0722918395099123e-5,
  loadFrictionExternalStribeck: 0.08077928978935671,
  loadFrictionMotorQuad: 0.009972471242139415,
  loadFrictionExternalQuad: 0.004902565732332559,
  dthetaStribeck: 2.890372094130307,
  alpha: 8.683259907618984,
  frictionViscous: 0.005359668274599504,
  currentLimit: NO_CURRENT_LIMIT,
};

/** bam/params/xl330m288t-MG/m6.json — metal gears, ROBOTIS V4 firmware (1 A supply limit). */
export const XL330_METAL: ServoModel = {
  name: "xl330m288t-MG",
  kt: 0.3533070881646633,
  R: 2.5238319044545685,
  armature: 0.0016601102383208657,
  frictionBase: 0.009835757281080295,
  frictionStribeck: 0.0026409653556522653,
  loadFrictionMotor: 0.16770020217190387,
  loadFrictionExternal: 0.15707354877413618,
  loadFrictionMotorStribeck: 0.2286663283910119,
  loadFrictionExternalStribeck: 0.08320882516682129,
  loadFrictionMotorQuad: 0.005397735405350035,
  loadFrictionExternalQuad: 0.003456817566696208,
  dthetaStribeck: 0.18269731212705315,
  alpha: 6.126070720597588,
  frictionViscous: 0.0051149371848746095,
  currentLimit: 1.0,
};

/** Production robots carry metal gears on exactly these five joints. */
const METAL_GEAR_JOINTS = /^(?:(?:left|right)_hip_pitch|(?:left|right)_knee|neck_pitch)$/;

/** XL330 position loop: encoder counts per radian over (Kp divisor x PWM limit). */
const XL330_ERROR_GAIN = (4096 / (2 * Math.PI)) / (256 * 885);
const MAX_PWM = 1.0;

/** Stiff joint-friction constraint, as training uses (it has no noslip solver). */
const STIFF_SOLREF_FRICTION = [-5.0e4, -2.0e2] as const;
const STIFF_SOLIMP_FRICTION = [0.99, 0.9999, 0.001, 0.5, 2.0] as const;

export interface BamOptions {
  /** Firmware position gain. 200 is what the robot runs. */
  kpFw?: number;
  /** Battery voltage [V]. Training randomizes 6.5..8.2 per robot. */
  vin?: number;
  /** Voltage sag per Nm of total motor torque [V/Nm]; null turns sag off. */
  vinDropGain?: number | null;
  /** Floor on the sagged voltage [V]. */
  vinMin?: number;
  /** Plastic gears on every joint (how every policy before the metal-gear model was trained). */
  plasticGears?: boolean;
  /**
   * Which constraint rows count as "this joint's own friction force" when the
   * external torque is estimated. `dof` is what training does. `reference` is
   * what bam.mujoco does on CPU — it matches a friction row's DOF id against
   * the JOINT id — kept only so the port can be checked against that code.
   */
  frictionRows?: "dof" | "reference";
  /** Multiplier on the whole friction budget (training randomizes it per robot). */
  frictionScale?: number;
  /**
   * Per servo, the qpos address of its gear-play hinge (-1 for none). The
   * real encoder sits on the output side of the play, so the firmware loop
   * closes on servo + play; back-EMF and friction stay on the motor side.
   */
  playQpos?: Int32Array;
}

export const BAM_DEFAULTS = {
  kpFw: 200.0,
  vin: 7.4,
  vinDropGain: 0.1,
  vinMin: 6.0,
  /** Command delay in PHYSICS steps (5 ms each): 15..30 ms, redrawn every step. */
  delayMinLag: 3,
  delayMaxLag: 6,
} as const;

function servoFor(jointName: string, plasticGears: boolean): ServoModel {
  return !plasticGears && METAL_GEAR_JOINTS.test(jointName) ? XL330_METAL : XL330_PLASTIC;
}

/**
 * Drives every servo joint of a compiled model the way the real servo would,
 * and rewrites each joint's friction budget every physics step.
 *
 * Usage, per physics step: write `target`, call `update()`, then `mj_step`.
 */
export class BamController {
  /** Position target per servo [rad], in the model's actuator order. */
  readonly target: Float64Array;
  /** Servo joint names, in the model's actuator order. */
  readonly jointNames: readonly string[];
  /** qpos / dof address of each servo joint. */
  readonly qposAdr: Int32Array;
  readonly dofAdr: Int32Array;
  /** Effective battery voltage on the last update [V]. */
  vinEffective: number;
  /** Motor torque written on the last update [Nm]. */
  readonly torque: Float64Array;

  kpFw: number;
  vin: number;
  vinDropGain: number | null;
  vinMin: number;
  frictionScale: number;
  /** When false the motors are unpowered: zero torque, friction still applied. */
  torqueEnabled = true;

  readonly #mujoco: Mujoco;
  readonly #model: MjModel;
  readonly #data: MjData;
  readonly #actIds: Int32Array;
  readonly #jointIds: Int32Array;
  readonly #servo: ServoModel[];
  readonly #frictionRows: "dof" | "reference";
  readonly #frictionDofType: number;
  readonly #frictionByDof: Float64Array;
  readonly #prevTorque: Float64Array;
  readonly #playQpos: Int32Array | null;

  constructor(mujoco: Mujoco, model: MjModel, data: MjData, options: BamOptions = {}) {
    this.#mujoco = mujoco;
    this.#model = model;
    this.#data = data;
    this.kpFw = options.kpFw ?? BAM_DEFAULTS.kpFw;
    this.vin = options.vin ?? BAM_DEFAULTS.vin;
    this.vinDropGain = options.vinDropGain === undefined ? BAM_DEFAULTS.vinDropGain : options.vinDropGain;
    this.vinMin = options.vinMin ?? BAM_DEFAULTS.vinMin;
    this.frictionScale = options.frictionScale ?? 1;
    this.vinEffective = this.vin;
    this.#frictionRows = options.frictionRows ?? "dof";
    this.#frictionDofType = mujoco.mjtConstraint.mjCNSTR_FRICTION_DOF.value;

    // Every actuator whose joint is not passive_* is a servo. Roller wheels
    // and backlash hinges are passive and have no actuator at all.
    const jointKind = mujoco.mjtObj.mjOBJ_JOINT.value;
    const actIds: number[] = [];
    const jointIds: number[] = [];
    const names: string[] = [];
    const trnid = model.actuator_trnid;
    for (let a = 0; a < model.nu; a++) {
      const jid = trnid[a * 2];
      const name = mujoco.mj_id2name(model, jointKind, jid);
      if (name.startsWith("passive_")) continue;
      actIds.push(a);
      jointIds.push(jid);
      names.push(name);
    }
    const n = actIds.length;
    this.jointNames = names;
    this.#actIds = Int32Array.from(actIds);
    this.#jointIds = Int32Array.from(jointIds);
    this.qposAdr = Int32Array.from(jointIds, (j) => model.jnt_qposadr[j]);
    this.dofAdr = Int32Array.from(jointIds, (j) => model.jnt_dofadr[j]);
    this.#servo = names.map((name) => servoFor(name, options.plasticGears ?? false));
    this.target = new Float64Array(n);
    this.torque = new Float64Array(n);
    this.#prevTorque = new Float64Array(n);
    this.#frictionByDof = new Float64Array(model.nv);
    const play = options.playQpos;
    if (play && play.length !== n) throw new Error("playQpos must have one entry per servo");
    this.#playQpos = play && play.some((adr) => adr >= 0) ? play : null;

    this.#rewriteModel();
  }

  /**
   * Turn the MJCF's position actuators into bare torque motors and hand the
   * joints' friction to BAM. Mirrors bam.mjlab.BamActuator.edit_spec, done on
   * the compiled model instead of the spec.
   */
  #rewriteModel(): void {
    const model = this.#model;
    // The force limit is the stall torque at nominal voltage of the strongest variant.
    let forceLimit = 0;
    for (const s of this.#servo) forceLimit = Math.max(forceLimit, (this.vin * s.kt) / s.R);

    const { actuator_gaintype, actuator_biastype, actuator_dyntype, actuator_gainprm, actuator_biasprm,
      actuator_gear, actuator_forcerange,
      dof_damping, dof_frictionloss, dof_armature, dof_solref, dof_solimp } = model;
    const gainStride = actuator_gainprm.length / model.nu;
    const biasStride = actuator_biasprm.length / model.nu;
    const gearStride = actuator_gear.length / model.nu;

    for (let k = 0; k < this.#actIds.length; k++) {
      const a = this.#actIds[k];
      actuator_dyntype[a] = 0; // mjDYN_NONE
      actuator_gaintype[a] = 0; // mjGAIN_FIXED
      actuator_biastype[a] = 0; // mjBIAS_NONE
      actuator_gainprm[a * gainStride] = 1;
      for (let i = 0; i < biasStride; i++) actuator_biasprm[a * biasStride + i] = 0;
      actuator_gear[a * gearStride] = 1;
      for (let i = 1; i < gearStride; i++) actuator_gear[a * gearStride + i] = 0;
      // The MJCF's position actuators are already force-limited, and their
      // +/-10 control range never binds on a torque below 1.1 Nm, so only the
      // force range needs rewriting. (The WebAssembly bindings cannot expose
      // the boolean *limited arrays at all.)
      actuator_forcerange[a * 2] = -forceLimit;
      actuator_forcerange[a * 2 + 1] = forceLimit;

      const d = this.dofAdr[k];
      dof_damping[d] = 0;
      dof_frictionloss[d] = 0;
      dof_armature[d] = this.#servo[k].armature;
      dof_solref[d * 2] = STIFF_SOLREF_FRICTION[0];
      dof_solref[d * 2 + 1] = STIFF_SOLREF_FRICTION[1];
      for (let i = 0; i < 5; i++) dof_solimp[d * 5 + i] = STIFF_SOLIMP_FRICTION[i];
    }
    // Armature changed: recompute the constants derived from the inertia matrix.
    this.#mujoco.mj_setConst(model, this.#data);
  }

  /** Call after every reset: targets snap to the current joint angles, the battery forgets its load. */
  reset(): void {
    const qpos = this.#data.qpos;
    const play = this.#playQpos;
    for (let k = 0; k < this.target.length; k++) {
      this.target[k] = qpos[this.qposAdr[k]] + (play !== null && play[k] >= 0 ? qpos[play[k]] : 0);
    }
    this.#prevTorque.fill(0);
    this.torque.fill(0);
    this.vinEffective = this.vin;
  }

  /** One physics step of servo: torque from the firmware loop, then the friction budget. */
  update(): void {
    const model = this.#model;
    const data = this.#data;
    const n = this.target.length;
    const qpos = data.qpos;
    const qvel = data.qvel;
    const ctrl = data.ctrl;

    // The battery sags with the total torque the motors drew on the previous step.
    let vin = this.vin;
    if (this.vinDropGain !== null) {
      let load = 0;
      for (let k = 0; k < n; k++) load += Math.abs(this.#prevTorque[k]);
      vin = Math.max(vin - this.vinDropGain * load, this.vinMin);
    }
    this.vinEffective = vin;

    const gain = this.kpFw * XL330_ERROR_GAIN;
    const play = this.#playQpos;
    for (let k = 0; k < n; k++) {
      const s = this.#servo[k];
      let q = qpos[this.qposAdr[k]];
      if (play !== null && play[k] >= 0) q += qpos[play[k]];
      const dq = qvel[this.dofAdr[k]];
      let duty = (this.target[k] - q) * gain;
      // Supply-current limit (V4 firmware): the measured current is |duty| x
      // phase current, so the limit bounds the duty to the roots of
      // vin*duty^2 - kt*dq*duty - R*Ilim <= 0.
      const backEmf = s.kt * dq;
      const span = Math.sqrt(backEmf * backEmf + 4.0 * vin * s.R * s.currentLimit);
      const lo = (backEmf - span) / (2.0 * vin);
      const hi = (backEmf + span) / (2.0 * vin);
      duty = duty < lo ? lo : duty > hi ? hi : duty;
      duty = duty < -MAX_PWM ? -MAX_PWM : duty > MAX_PWM ? MAX_PWM : duty;
      const volts = vin * duty;
      // DC motor with back-EMF.
      let tau = (s.kt * volts) / s.R - (s.kt * s.kt * dq) / s.R;
      if (!this.torqueEnabled) tau = 0;
      this.torque[k] = tau;
      ctrl[this.#actIds[k]] = tau;
    }
    if (this.vinDropGain !== null) this.#prevTorque.set(this.torque);

    // Friction budget, from the forces of the previous solve. First take our
    // own friction constraint back out of the constraint force.
    const frictionByDof = this.#frictionByDof;
    frictionByDof.fill(0);
    const nefc = data.nefc;
    if (nefc > 0) {
      const efcType = data.efc_type;
      const efcId = data.efc_id;
      const efcForce = data.efc_force;
      for (let i = 0; i < nefc; i++) {
        if (efcType[i] === this.#frictionDofType) frictionByDof[efcId[i]] += efcForce[i];
      }
    }
    const qfrcBias = data.qfrc_bias;
    const qfrcConstraint = data.qfrc_constraint;
    const qfrcActuator = data.qfrc_actuator;
    const frictionloss = model.dof_frictionloss;
    const damping = model.dof_damping;
    const byJoint = this.#frictionRows === "reference";

    for (let k = 0; k < n; k++) {
      const s = this.#servo[k];
      const d = this.dofAdr[k];
      const own = byJoint ? frictionByDof[this.#jointIds[k]] : frictionByDof[d];
      const external = -qfrcBias[d] + qfrcConstraint[d] - own;
      const motor = qfrcActuator[d];
      const dq = qvel[d];

      // M6: load-dependent, directional, Stribeck, quadratic.
      const gearbox = Math.abs(external * s.loadFrictionExternal - motor * s.loadFrictionMotor);
      const gearboxStribeck = Math.abs(external * s.loadFrictionExternalStribeck - motor * s.loadFrictionMotorStribeck);
      // 1 when stopped, 0 when moving.
      const stribeck = Math.exp(-Math.pow(Math.abs(dq / s.dthetaStribeck), s.alpha));
      let loss = s.frictionBase + gearbox + stribeck * s.frictionStribeck + gearboxStribeck * stribeck;
      if (Math.sign(external) !== Math.sign(motor)) {
        const absExternal = Math.abs(external);
        const absMotor = Math.abs(motor);
        if (absExternal < absMotor) loss += stribeck * s.loadFrictionExternalQuad * absExternal * absExternal;
        else if (absExternal > absMotor) loss += stribeck * s.loadFrictionMotorQuad * absMotor * absMotor;
      }
      frictionloss[d] = loss * this.frictionScale;
      damping[d] = s.frictionViscous;
    }
  }

  /** The servo variant on each joint, for display. */
  describe(): { joint: string; servo: string }[] {
    return this.jointNames.map((joint, k) => ({ joint, servo: this.#servo[k].name }));
  }
}

/** A tiny seedable generator (mulberry32), so a simulation can be replayed exactly. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Command delay in front of the servo, in physics steps, as training applies
 * it: every physics step the commanded target is queued and the servo gets
 * the one from `lag` steps earlier, `lag` redrawn uniformly in
 * [minLag, maxLag] each step. The policies depend on it — without it the
 * walking policy stands still.
 */
export class CommandDelay {
  /** The target the policy is asking for now. */
  readonly command: Float64Array;
  readonly #history: Float64Array[];
  readonly #minLag: number;
  readonly #maxLag: number;
  readonly #random: () => number;
  #head = 0;

  constructor(size: number, minLag: number, maxLag: number, random: () => number = Math.random) {
    if (!(minLag >= 0 && maxLag >= minLag)) throw new Error("command delay needs 0 <= minLag <= maxLag");
    this.command = new Float64Array(size);
    this.#minLag = minLag;
    this.#maxLag = maxLag;
    this.#random = random;
    this.#history = Array.from({ length: maxLag + 1 }, () => new Float64Array(size));
  }

  /** Fill the whole queue with `target`, as if it had been commanded forever. */
  reset(target: ArrayLike<number>): void {
    this.command.set(target);
    for (const slot of this.#history) slot.set(target);
    this.#head = 0;
  }

  /** Queue the current command and write the delayed one into `out`. */
  apply(out: Float64Array): void {
    const size = this.#history.length;
    this.#head = (this.#head + 1) % size;
    this.#history[this.#head].set(this.command);
    const lag = this.#minLag === this.#maxLag
      ? this.#minLag
      : this.#minLag + Math.floor(this.#random() * (this.#maxLag - this.#minLag + 1));
    out.set(this.#history[(this.#head - lag + size) % size]);
  }
}
