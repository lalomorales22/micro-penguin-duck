import fs from "node:fs";
import path from "node:path";
import * as ort from "onnxruntime-web/wasm";
import { loadPolicy, type OrtModule } from "../shared/runtime/policy.ts";
import { SimBody } from "../shared/sim/body.ts";
import { PUBLIC_DIR, diskReader, loadMujoco } from "../shared/sim/node.ts";
import { loadWorld } from "../shared/sim/world.ts";
ort.env.wasm.numThreads = 1; ort.env.logLevel = "error";
const t = (label: string, t0: number) => console.log(label.padEnd(34), (performance.now() - t0).toFixed(0), "ms");
let t0 = performance.now();
const mujoco = await loadMujoco(); t("load mujoco wasm", t0);
const read = diskReader();
for (const collisions of ["body", "body", "full", "soles"] as const) {
  t0 = performance.now();
  const world = await loadWorld(mujoco, read, { variant: { footwear: "feet", collisions, backlash: false } }); t(`loadWorld ${collisions}`, t0);
  t0 = performance.now(); const body = new SimBody(world); t("  new SimBody (bam + setConst)", t0);
  t0 = performance.now(); for (let i = 0; i < 250; i++) body.step(); t("  250 control steps (5 s sim)", t0);
  world.dispose();
}
t0 = performance.now();
const bytes = new Uint8Array(fs.readFileSync(path.join(PUBLIC_DIR, "policies/official/velstand.onnx")));
const policy = await loadPolicy(ort as unknown as OrtModule, bytes); t("loadPolicy", t0);
const obs = new Float32Array(61);
t0 = performance.now(); for (let i = 0; i < 250; i++) await policy.run(obs); t("250 inferences", t0);
