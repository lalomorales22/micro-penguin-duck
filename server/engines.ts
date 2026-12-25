// The physics and inference engines, set up once for the server process.
import * as ort from "onnxruntime-web/wasm";
import type { Footwear, RobotVariant } from "../shared/robot/spec.ts";
import type { OrtModule } from "../shared/runtime/policy.ts";
import { SimDuck, type SimDuckOptions } from "../shared/sim/duck.ts";
import { diskReader, loadMujoco } from "../shared/sim/node.ts";

ort.env.wasm.numThreads = 1;
ort.env.logLevel = "error";

export const ORT = ort as unknown as OrtModule;

/** The robot model each footwear is simulated with: every part collides on foot, the body and tires on skates, gear play on both. */
export function variantFor(footwear: Footwear): RobotVariant {
  return { footwear, collisions: footwear === "wheels" ? "body" : "full", backlash: true };
}

/** Your own networks for a simulated duck: skills on top of the stock set, and replacements for its jobs. */
export type Brains = Pick<SimDuckOptions, "skills" | "overrides">;
export type BrainsFor = (footwear: Footwear) => Promise<Brains>;

export async function makeSimDuck(footwear: Footwear, options: SimDuckOptions = {}): Promise<SimDuck> {
  return SimDuck.create(await loadMujoco(), ORT, diskReader(), { variant: variantFor(footwear), ...options });
}

/**
 * A simulated duck with your networks in it. If one of them cannot be run the
 * duck is built with the stock set instead, and `onProblem` hears why: a bad
 * file must never leave the app without a duck.
 */
export async function makeSimDuckWith(footwear: Footwear, options: SimDuckOptions, brains: BrainsFor | undefined, onProblem: (why: string) => void): Promise<SimDuck> {
  if (!brains) return makeSimDuck(footwear, options);
  let extra: Brains = {};
  try {
    extra = await brains(footwear);
  } catch (error) {
    onProblem(`Your networks could not be read, so the duck is running the stock ones: ${(error as Error).message}`);
  }
  if (!extra.skills?.length && !Object.keys(extra.overrides ?? {}).length) return makeSimDuck(footwear, options);
  try {
    return await makeSimDuck(footwear, { ...options, ...extra });
  } catch (error) {
    onProblem(`One of your networks could not be run, so the duck is running the stock ones: ${(error as Error).message}`);
    return makeSimDuck(footwear, options);
  }
}

/** Let timers and sockets have a turn in the middle of a long computation. */
export const breathe = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
