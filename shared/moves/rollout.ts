// Try a move on a simulated duck and say what actually happened: where it
// went, how far it turned, whether it stayed on its feet. A move's sticks are
// requests — the walking policy decides what the body does with them — so
// this is the only honest way to know what a move does before the robot
// tries it.

import { CTRL_DT } from "../robot/spec.ts";
import { SimDriver } from "../link/sim-driver.ts";
import type { SimDuck } from "../sim/duck.ts";
import { MovePlayer } from "./player.ts";
import type { Move } from "./schema.ts";

export interface StepReport {
  /** Seconds the step really took (skills take as long as they take). */
  seconds: number;
  /** Metres travelled along the way the duck faced when the step began, and to its left. */
  forward: number;
  left: number;
  /** Degrees turned, counter-clockwise positive. */
  turned: number;
}

export interface MoveReport {
  footwear: "feet" | "wheels";
  seconds: number;
  /** It played to the end and the duck was upright all the way. */
  ok: boolean;
  fell: boolean;
  warnings: string[];
  steps: StepReport[];
  /** Net travel in the frame the duck started in. */
  end: { forward: number; left: number; turned: number };
  /** Total ground covered, metres. */
  distance: number;
  /** [forward, left, heading in degrees, step index] ten times a second, from the start pose. */
  path: [number, number, number, number][];
  simulatedAt: string;
}

export interface RolloutOptions {
  /** Makes the run repeatable. */
  seed?: number;
  /** Called now and then so a server can keep doing other things. */
  breathe?: () => Promise<void>;
  /** Called every control tick (for recording frames). */
  onTick?: (duck: SimDuck, player: MovePlayer) => void;
}

const SETTLE_TICKS = 25;
const TAIL_TICKS = 40;
const round = (x: number, digits = 3): number => Number(x.toFixed(digits));
const wrap = (a: number): number => Math.atan2(Math.sin(a), Math.cos(a));

export async function simulateMove(duck: SimDuck, move: Move, options: RolloutOptions = {}): Promise<MoveReport> {
  duck.reset({}, options.seed ?? 1);
  const driver = new SimDriver(duck);
  for (let k = 0; k < SETTLE_TICKS; k++) await duck.tick();

  const start = duck.pose();
  const cos0 = Math.cos(start.yaw), sin0 = Math.sin(start.yaw);
  const local = (x: number, y: number): [number, number] => {
    const dx = x - start.x, dy = y - start.y;
    return [dx * cos0 + dy * sin0, -dx * sin0 + dy * cos0];
  };

  const player = new MovePlayer(move, driver);
  const steps: StepReport[] = [];
  const path: MoveReport["path"] = [[0, 0, 0, 0]];
  let stepStart = { ...start, time: 0, turned: 0 };
  let lastYaw = start.yaw, turned = 0, distance = 0, lastX = start.x, lastY = start.y;
  let current = 0, time = 0, fell = false, minUpright = -1;
  const closeStep = (): void => {
    const p = duck.pose();
    const c = Math.cos(stepStart.yaw), s = Math.sin(stepStart.yaw);
    const dx = p.x - stepStart.x, dy = p.y - stepStart.y;
    steps.push({
      seconds: round(time - stepStart.time, 2),
      forward: round(dx * c + dy * s),
      left: round(-dx * s + dy * c),
      turned: round(((turned - stepStart.turned) * 180) / Math.PI, 1),
    });
    stepStart = { ...p, time, turned };
  };

  const limit = Math.ceil((move.steps.reduce((sum, s) => sum + s.seconds + (s.skill ? 15 : 0), 0) + 5) / CTRL_DT);
  let tail = 0;
  for (let k = 0; k < limit; k++) {
    if (!player.done) player.tick(CTRL_DT);
    else if (++tail > TAIL_TICKS) break;
    const state = await duck.tick();
    time += CTRL_DT;
    options.onTick?.(duck, player);
    const p = duck.pose();
    turned += wrap(p.yaw - lastYaw);
    lastYaw = p.yaw;
    distance += Math.hypot(p.x - lastX, p.y - lastY);
    lastX = p.x;
    lastY = p.y;
    if (state.fallen || state.limp) fell = true;
    minUpright = Math.max(minUpright, duck.body.upright);
    if (!player.done && player.step > current) {
      while (current < player.step) {
        closeStep();
        current++;
      }
    }
    if (k % 5 === 4) {
      const [fx, fy] = local(p.x, p.y);
      path.push([round(fx), round(fy), round((turned * 180) / Math.PI, 1), Math.min(current, move.steps.length - 1)]);
    }
    if (options.breathe && k % 10 === 9) await options.breathe();
  }
  while (steps.length < Math.min(move.steps.length, current + 1)) closeStep();

  const end = duck.pose();
  const [forward, left] = local(end.x, end.y);
  const warnings = [...player.warnings];
  const mode = duck.mode;
  for (const [i, step] of move.steps.entries()) {
    const done = steps[i];
    if (!done || !step.walk || step.seconds < 1) continue;
    const asked = Math.abs(step.walk.forward ?? 0) + Math.abs(step.walk.left ?? 0) + Math.abs(step.walk.turn ?? 0);
    const moved = Math.hypot(done.forward, done.left) > 0.015 || Math.abs(done.turned) > 6;
    if (asked > 0.05 && !moved && !(mode === "roller" && !step.walk.forward && !step.walk.turn)) {
      warnings.push(`Step ${i + 1}: the sticks were too gentle to get the duck going — it stayed put. Push further, or start with a firmer step.`);
    }
  }
  if (fell && !warnings.some((w) => w.includes("fell"))) warnings.push("The duck lost its balance during this move.");

  return {
    footwear: mode === "roller" ? "wheels" : "feet",
    seconds: round(time, 2),
    ok: !fell && player.progress.stopped === null,
    fell,
    warnings,
    steps,
    end: { forward: round(forward), left: round(left), turned: round((turned * 180) / Math.PI, 1) },
    distance: round(distance),
    path,
    simulatedAt: new Date().toISOString(),
  };
}
