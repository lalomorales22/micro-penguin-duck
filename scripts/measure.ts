// What does the duck actually do when it is asked to move?
//
// Runs the simulated robot (stock loop, official policies) through a list of
// velocity commands and prints what it achieved. Used to choose the joystick
// and AI command ranges, and to see what each realism setting changes.
//
//   node scripts/measure.ts [--wheels] [--seeds 3] [--seconds 6]
import * as ort from "onnxruntime-web/wasm";
import type { OrtModule } from "../shared/runtime/policy.ts";
import { SimDuck, type SimDuckOptions } from "../shared/sim/duck.ts";
import { diskReader, loadMujoco } from "../shared/sim/node.ts";

ort.env.wasm.numThreads = 1;
ort.env.logLevel = "error";

const args = process.argv.slice(2);
const flag = (name: string): boolean => args.includes(`--${name}`);
const value = (name: string, fallback: number): number => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? Number(args[i + 1]) : fallback;
};
const wheels = flag("wheels");
const seeds = value("seeds", 3);
const seconds = value("seconds", 6);

const mujoco = await loadMujoco();
const read = diskReader();

const walkCommands: [number, number, number][] = [
  [0, 0, 0], [0.1, 0, 0], [0.2, 0, 0], [0.3, 0, 0], [0.4, 0, 0], [-0.2, 0, 0], [-0.3, 0, 0],
  [0, 0.2, 0], [0, 0.3, 0], [0, -0.3, 0], [0, 0, 0.5], [0, 0, 1.0], [0, 0, -1.0], [0.3, 0, 0.6],
];
const rollerCommands: [number, number, number][] = [
  [0, 0, 0], [0.2, 0, 0], [0.4, 0, 0], [0.6, 0, 0], [-0.3, 0, 0], [-0.5, 0, 0], [0, 0, 0.3], [0, 0, -0.3], [0.4, 0, 0.3],
];

const configs: { name: string; options: SimDuckOptions }[] = wheels
  ? [
      { name: "stock (0.8, low-pass, backlash, noise)", options: { variant: { footwear: "wheels", collisions: "body", backlash: true } } },
      { name: "no backlash, no noise", options: { variant: { footwear: "wheels", collisions: "body", backlash: false }, noise: 0 } },
      { name: "unfiltered, scale 0.8", options: { variant: { footwear: "wheels", collisions: "body", backlash: true }, tuning: { headLowpass: null, legsLowpass: null } } },
    ]
  : [
      { name: "stock (0.9, low-pass, backlash, noise)", options: {} },
      { name: "stock, no backlash, no noise", options: { variant: { footwear: "feet", collisions: "full", backlash: false }, noise: 0 } },
      { name: "unfiltered, scale 1.0 (infer_policy.py)", options: { tuning: { headLowpass: null, legsLowpass: null, actionScale: 1.0 }, brain: { voltageAdapt: false } } },
      { name: "unfiltered, scale 0.9", options: { tuning: { headLowpass: null, legsLowpass: null } } },
      { name: "low-pass, scale 1.0", options: { tuning: { actionScale: 1.0 } } },
    ];

const fmt = (v: number): string => (v >= 0 ? "+" : "") + v.toFixed(2);

for (const config of configs) {
  console.log(`\n== ${config.name} ==`);
  console.log("  command (vx vy wz)      achieved, mean over seeds (m/s, m/s, rad/s)     per-seed forward / turn      falls");
  for (const cmd of wheels ? rollerCommands : walkCommands) {
    const got: number[][] = [];
    let falls = 0;
    for (let seed = 1; seed <= seeds; seed++) {
      const duck = await SimDuck.create(mujoco, ort as unknown as OrtModule, read, { ...config.options, seed });
      // One second standing, then the command, measured over the last (seconds - 2).
      const ticks = Math.round(seconds * 50);
      let x0 = 0, y0 = 0, yaw0 = 0, yawAcc = 0, prevYaw = 0, fell = false;
      let t0 = 0;
      for (let k = 0; k < ticks; k++) {
        if (k >= 50) duck.brain.move(cmd[0], cmd[1], cmd[2]);
        const state = await duck.tick();
        const pose = duck.pose();
        let dyaw = pose.yaw - prevYaw;
        if (dyaw > Math.PI) dyaw -= 2 * Math.PI;
        if (dyaw < -Math.PI) dyaw += 2 * Math.PI;
        yawAcc += dyaw;
        prevYaw = pose.yaw;
        if (k === 149) { x0 = pose.x; y0 = pose.y; yaw0 = yawAcc; t0 = (k + 1) / 50; }
        if (state.fallen || state.limp || state.driving.startsWith("limp")) fell = true;
      }
      const pose = duck.pose();
      const T = ticks / 50 - t0;
      // Displacement in the robot's own starting frame (it starts facing +x), per second.
      const dx = pose.x - x0, dy = pose.y - y0;
      const c = Math.cos(yaw0), s = Math.sin(yaw0);
      got.push([(c * dx + s * dy) / T, (-s * dx + c * dy) / T, (yawAcc - yaw0) / T]);
      if (fell) falls++;
      await duck.dispose();
    }
    const mean = [0, 1, 2].map((i) => got.reduce((a, g) => a + g[i], 0) / got.length);
    console.log(
      `  ${cmd.map(fmt).join(" ")}        ${mean.map(fmt).join(" ")}                      ` +
      `${got.map((g) => `${fmt(g[0])}/${fmt(g[2])}`).join("  ")}      ${falls ? falls + "/" + seeds : "-"}`,
    );
  }
}
