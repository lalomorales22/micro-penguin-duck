// The observation a policy sees, assembled exactly as the robot assembles it.
//
//   [ gyro(3) | gravity(3) | joint pos - HOME (n) | joint vel (n) | last action (n)
//     | twist(3) | head pose(4) | body pose(6) | mouth(1, mouth family only) ]
//
// n is 14 for the legacy family (no mouth) and 15 for the mouth family.

import { SERVO_NAMES, homeFor, type Layout } from "../robot/spec.ts";

/** What a body reports each tick, in the 15-servo order. */
export interface Sensors {
  readonly position: Float32Array;
  readonly velocity: Float32Array;
  readonly gyro: Float32Array;
  readonly gravity: Float32Array;
}

/** The command block, in observation order. */
export interface Command {
  /** Forward m/s, left m/s, counter-clockwise rad/s. Some policies read other things here. */
  readonly twist: Float32Array;
  /** Offsets from HOME, radians: neck pitch, head pitch, head yaw, head roll. */
  readonly head: Float32Array;
  /** Trunk offsets: x, y, z in metres, roll, pitch, yaw in radians. */
  readonly body: Float32Array;
  /** Mouth target, radians from HOME (closed -0.087, open 0.524). */
  mouth: number;
}

export function newCommand(): Command {
  return { twist: new Float32Array(3), head: new Float32Array(4), body: new Float32Array(6), mouth: 0 };
}

/** Per-layout lookup tables, built once. */
export interface ObsPlan {
  readonly layout: Layout;
  /** For each policy joint, its index among the 15 servos. */
  readonly servoIndex: Int32Array;
  /** HOME for each policy joint, single precision. */
  readonly home: Float32Array;
}

const plans = new Map<string, ObsPlan>();

export function planFor(layout: Layout): ObsPlan {
  let plan = plans.get(layout.name);
  if (!plan) {
    plan = {
      layout,
      servoIndex: Int32Array.from(layout.joints, (name) => SERVO_NAMES.indexOf(name)),
      home: homeFor(layout.joints),
    };
    plans.set(layout.name, plan);
  }
  return plan;
}

/** Fill `out` (length layout.obsLen) with the observation for this tick. */
export function writeObservation(
  plan: ObsPlan,
  out: Float32Array,
  sensors: Sensors,
  lastAction: Float32Array,
  command: Command,
): void {
  const { layout, servoIndex, home } = plan;
  const at = layout.at;
  const n = layout.actionLen;
  out.set(sensors.gyro, at.angVel);
  out.set(sensors.gravity, at.gravity);
  for (let i = 0; i < n; i++) {
    const k = servoIndex[i];
    out[at.jointPos + i] = sensors.position[k] - home[i];
    out[at.jointVel + i] = sensors.velocity[k];
  }
  out.set(lastAction, at.lastAction);
  out.set(command.twist, at.twist);
  out.set(command.head, at.head);
  out.set(command.body, at.body);
  if (at.mouth >= 0) out[at.mouth] = command.mouth;
}
