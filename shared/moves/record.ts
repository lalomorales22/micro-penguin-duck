// Teach by showing: drive the duck around and this writes down what you did
// as a move. Sticks, head, body and beak are sampled every control tick,
// rounded to the coarse positions people actually hold, and squeezed into
// steps; a skill button becomes a skill step.

import { LIMITS, type BodyPose, type HeadPose, type MoveStep, type WalkSticks } from "./schema.ts";

export interface RecordSample {
  walk: Required<WalkSticks>;
  head: Required<HeadPose>;
  body: Required<BodyPose> | null;
  beak: number;
}

/** A recording stops by itself after this long. */
export const RECORD_LIMIT_S = 90;
/** Anything held for less than this is folded into its neighbour. */
const MIN_STEP_S = 0.24;

const snap = (x: number, grid: number): number => {
  const v = Math.round(x / grid) * grid;
  return Math.abs(v) < 1e-9 ? 0 : Number(v.toFixed(3));
};

/** Sticks snap to quarters; below a quarter of the way they count as centred. */
const stick = (x: number): number => (Math.abs(x) < 0.2 ? 0 : snap(Math.max(-1, Math.min(1, x)), 0.25));

function quantize(sample: RecordSample): MoveStep {
  const step: MoveStep = { seconds: 0 };
  const walk = { forward: stick(sample.walk.forward), left: stick(sample.walk.left), turn: stick(sample.walk.turn) };
  if (walk.forward || walk.left || walk.turn) {
    step.walk = {};
    if (walk.forward) step.walk.forward = walk.forward;
    if (walk.left) step.walk.left = walk.left;
    if (walk.turn) step.walk.turn = walk.turn;
  }
  const head = { yaw: snap(sample.head.yaw, 10), pitch: snap(sample.head.pitch, 10), tilt: snap(sample.head.tilt, 5), neck: snap(sample.head.neck, 10) };
  if (head.yaw || head.pitch || head.tilt || head.neck) {
    step.head = {};
    for (const key of ["yaw", "pitch", "tilt", "neck"] as const) if (head[key]) step.head[key] = head[key];
  }
  if (sample.body && !step.walk) {
    const body = { height: snap(sample.body.height, 5), lean: snap(sample.body.lean, 4), bow: snap(sample.body.bow, 4) };
    if (body.height || body.lean || body.bow) {
      step.body = {};
      for (const key of ["height", "lean", "bow"] as const) if (body[key]) step.body[key] = body[key];
    }
  }
  const beak = snap(Math.max(0, Math.min(1, sample.beak)), 0.5);
  if (beak) step.beak = beak;
  return step;
}

const same = (a: MoveStep, b: MoveStep): boolean =>
  !a.skill && !b.skill && !a.sound && !b.sound &&
  JSON.stringify([a.walk ?? null, a.head ?? null, a.body ?? null, a.beak ?? 0]) === JSON.stringify([b.walk ?? null, b.head ?? null, b.body ?? null, b.beak ?? 0]);

const idle = (s: MoveStep): boolean => !s.walk && !s.head && !s.body && !s.beak && !s.skill && !s.sound;

export class MoveRecorder {
  readonly #steps: MoveStep[] = [];
  #seconds = 0;
  #pendingSound: string | null = null;

  /** Seconds recorded so far (time spent inside a skill is not counted). */
  get seconds(): number {
    return this.#seconds;
  }

  get full(): boolean {
    return this.#seconds >= RECORD_LIMIT_S;
  }

  /** One control tick of what the remote is holding. Skip the call while a skill runs. */
  tick(dt: number, sample: RecordSample): void {
    if (this.full) return;
    const now = quantize(sample);
    if (this.#pendingSound) {
      now.sound = this.#pendingSound;
      this.#pendingSound = null;
    }
    const last = this.#steps[this.#steps.length - 1];
    if (last && same(last, now)) last.seconds += dt;
    else this.#steps.push({ ...now, seconds: dt });
    this.#seconds += dt;
  }

  skill(name: string): void {
    if (this.full) return;
    this.#steps.push({ seconds: 0.3, skill: name });
  }

  sound(tag: string): void {
    this.#pendingSound = tag;
  }

  /** The recording as steps: short blips folded away, stillness at both ends trimmed. */
  finish(): MoveStep[] {
    let steps = this.#steps.map((s) => ({ ...s }));
    // Fold blips into the step before them (or after, at the start).
    for (let i = 0; i < steps.length; ) {
      const s = steps[i];
      if (s.skill || s.sound || s.seconds >= MIN_STEP_S || steps.length === 1) {
        i++;
        continue;
      }
      const into = i > 0 && !steps[i - 1].skill ? i - 1 : i + 1 < steps.length && !steps[i + 1].skill ? i + 1 : -1;
      if (into < 0) {
        i++;
        continue;
      }
      steps[into].seconds += s.seconds;
      steps.splice(i, 1);
      if (into < i) i = Math.max(0, i - 1);
    }
    // Neighbours that became equal join up.
    for (let i = 1; i < steps.length; ) {
      if (same(steps[i - 1], steps[i])) {
        steps[i - 1].seconds += steps[i].seconds;
        steps.splice(i, 1);
      } else i++;
    }
    while (steps.length && idle(steps[0])) steps.shift();
    while (steps.length && idle(steps[steps.length - 1])) steps.pop();
    // Too many steps: keep merging the shortest hold into the one before it.
    while (steps.length > LIMITS.steps) {
      let shortest = -1;
      for (let i = 1; i < steps.length; i++) {
        if (steps[i].skill || steps[i - 1].skill) continue;
        if (shortest < 0 || steps[i].seconds < steps[shortest].seconds) shortest = i;
      }
      if (shortest < 0) {
        steps = steps.slice(0, LIMITS.steps);
        break;
      }
      steps[shortest - 1].seconds += steps[shortest].seconds;
      steps.splice(shortest, 1);
    }
    return steps.map((s) => ({ ...s, seconds: Number(Math.min(LIMITS.seconds[1], Math.max(s.skill ? 0 : LIMITS.seconds[0], s.seconds)).toFixed(2)) }));
  }
}
