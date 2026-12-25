// What it takes to drive a duck, simulated or real. The remote, the move
// player and the AI all speak to this and nothing else, which is what makes a
// move built in the simulator play the same way on the robot: both ends take
// the same commands the stock control loop takes.

import type { Mode } from "../robot/manifest.ts";
import type { Seat } from "../runtime/controller.ts";

export type DoResult = { ok: true; did: string } | { ok: false; reason: string };

export interface DriverStatus {
  mode: Mode;
  /** The policy is driving ("Start" is on and the joints are at home). */
  ready: boolean;
  /** A scripted move (sit, kick, pick…) is mid-flight. */
  busy: boolean;
  seat: Seat;
  fallen: boolean;
}

export interface DuckDriver {
  /** Walk or roll: forward m/s, left m/s, counter-clockwise rad/s. Expires after half a second unless repeated. */
  move(forward: number, left: number, turn: number): void;
  /** Head offsets from the rest pose, radians. Stay until changed. */
  head(neck: number, nod: number, yaw: number, tilt: number): void;
  /** Lean and bob while standing; null returns the body to normal. */
  pose(body: { z: number; roll: number; pitch: number } | null): void;
  /** Beak: 0 closed, 1 wide open. */
  mouth(open: number): void;
  /** Run a skill by name: sit, stand, kick_left, kick_right, ground_pick, crouch, or an installed one. */
  do(name: string): Promise<DoResult>;
  /** Play one of the robot's sounds. A simulated duck just notes it. */
  sound(tag: string): void;
  /** Wake up: motors on, go to the home pose, let the policy drive. */
  start(): void;
  /** Sit down, then let the motors go soft. On wheels it goes soft where it stands. */
  rest(): void;
  /** Motors off right now. A standing duck drops — hold it first. */
  relax(): void;
  status(): DriverStatus;
  /** Sounds asked for, newest last, each stamped with a time that never repeats. */
  readonly sounds?: readonly { tag: string; time: number }[];
  /** Called once per control tick by whoever owns the driver, when it has housekeeping to do. */
  update?(): void;
}

/** Sounds the stock robot knows. */
export const SOUNDS = ["chirp", "greet", "inquire", "coo", "alarm"] as const;
export type Sound = (typeof SOUNDS)[number];
