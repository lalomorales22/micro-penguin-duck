// Shared by the tests that need a simulated duck: building one costs about a
// second, so each file makes one per footwear and resets it between cases.
import * as ort from "onnxruntime-web/wasm";
import type { OrtModule } from "../shared/runtime/policy.ts";
import type { Footwear } from "../shared/robot/spec.ts";
import { SimDuck, type SimDuckOptions } from "../shared/sim/duck.ts";
import { diskReader, loadMujoco } from "../shared/sim/node.ts";

ort.env.wasm.numThreads = 1;
ort.env.logLevel = "error";

export const ORT = ort as unknown as OrtModule;

export async function makeDuck(footwear: Footwear = "feet", options: SimDuckOptions = {}): Promise<SimDuck> {
  const mujoco = await loadMujoco();
  return SimDuck.create(mujoco, ORT, diskReader(), {
    variant: { footwear, collisions: footwear === "wheels" ? "body" : "full", backlash: true },
    seed: 1,
    ...options,
  });
}

export async function run(duck: SimDuck, seconds: number, each?: (tick: number) => void): Promise<void> {
  const ticks = Math.round(seconds * 50);
  for (let k = 0; k < ticks; k++) {
    each?.(k);
    await duck.tick();
  }
}
