// Play moves in the simulator and print what happened.
//   node scripts/try-moves.ts [name-filter] [--seeds 3]
import * as ort from "onnxruntime-web/wasm";
import { parseArgs } from "node:util";
import type { OrtModule } from "../shared/runtime/policy.ts";
import { BUILTIN_MOVES } from "../shared/moves/builtin.ts";
import { simulateMove } from "../shared/moves/rollout.ts";
import { SimDuck } from "../shared/sim/duck.ts";
import { diskReader, loadMujoco } from "../shared/sim/node.ts";

const { values, positionals } = parseArgs({ options: { seeds: { type: "string", default: "1" } }, allowPositionals: true });
ort.env.wasm.numThreads = 1;
ort.env.logLevel = "error";
const mujoco = await loadMujoco();
const read = diskReader();
const ducks = {
  feet: await SimDuck.create(mujoco, ort as unknown as OrtModule, read, { variant: { footwear: "feet", collisions: "full", backlash: true } }),
  wheels: await SimDuck.create(mujoco, ort as unknown as OrtModule, read, { variant: { footwear: "wheels", collisions: "body", backlash: true } }),
};
const filter = positionals[0]?.toLowerCase();
for (const move of BUILTIN_MOVES) {
  if (filter && !move.id.includes(filter)) continue;
  for (const footwear of move.footwear === "any" ? (["feet", "wheels"] as const) : [move.footwear]) {
    for (let seed = 1; seed <= Number(values.seeds); seed++) {
      const t0 = performance.now();
      const r = await simulateMove(ducks[footwear], move, { seed });
      const steps = r.steps.map((s) => `${s.forward >= 0 ? "+" : ""}${(s.forward * 100).toFixed(0)}/${(s.left * 100).toFixed(0)}cm ${s.turned.toFixed(0)}°`).join(" | ");
      console.log(`${r.ok ? "ok  " : "FAIL"} ${move.id.padEnd(26)} ${footwear.padEnd(6)} s${seed} ${r.seconds.toFixed(1)}s  end ${(r.end.forward * 100).toFixed(0)}/${(r.end.left * 100).toFixed(0)}cm ${r.end.turned.toFixed(0)}°  dist ${(r.distance * 100).toFixed(0)}cm  [${(performance.now() - t0).toFixed(0)}ms]`);
      console.log(`       ${steps}`);
      for (const w of r.warnings) console.log(`       ! ${w}`);
    }
  }
}
await ducks.feet.dispose();
await ducks.wheels.dispose();
