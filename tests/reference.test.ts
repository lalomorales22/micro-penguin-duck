// The app's physics against the official one.
//
// tests/fixtures/reference.json.gz holds rollouts of microduck_rl's own CPU
// deployment rehearsal (scripts/infer_policy.py: MuJoCo + the BAM servo model
// + the command delay + the official ONNX policies). Each test replays one of
// them through this app's TypeScript port, on the MuJoCo and ONNX Runtime
// WebAssembly builds the browser uses, feeding it the same commands and the
// same delay draws.
//
// Native MuJoCo and WebAssembly MuJoCo do not round identically, and a biped
// on the ground amplifies the difference, so the comparison is tight where
// nothing has had time to diverge (the first control steps, the per-physics-
// step servo torques and friction) and statistical where it has (where the
// robot ends up after seconds of walking).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import * as ort from "onnxruntime-web/wasm";
import { OFFICIAL_DIR } from "../shared/robot/official-policies.ts";
import { DECIMATION, LEGACY_LAYOUT, MOUTH_CLOSED, SERVO_NAMES, HOME_POSE } from "../shared/robot/spec.ts";
import { newCommand, planFor, writeObservation } from "../shared/runtime/obs.ts";
import { loadPolicy, type OrtModule } from "../shared/runtime/policy.ts";
import { SimBody } from "../shared/sim/body.ts";
import { PROJECT_ROOT, PUBLIC_DIR, diskReader, loadMujoco } from "../shared/sim/node.ts";
import { basePose, loadWorld } from "../shared/sim/world.ts";

interface Run {
  name: string;
  variant: "groundcontact" | "rollers";
  policy: string;
  actionScale: number;
  plasticGears: boolean;
  obs: number[][];
  action: number[][];
  base: number[][];
  lags: number[];
  sub: { target: number[]; torque: number[]; frictionloss: number[]; damping: number[] }[];
  final: { x: number; y: number; z: number; yaw: number; minZ: number };
}

ort.env.wasm.numThreads = 1;
ort.env.logLevel = "error";

const fixture = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(PROJECT_ROOT, "tests/fixtures/reference.json.gz"))).toString("utf8")) as {
  mujoco: string;
  decimation: number;
  runs: Run[];
};
const mujoco = await loadMujoco();
const read = diskReader();
const f = Math.fround;

interface Result {
  obsError: number[];
  actionError: number[];
  subError: { torque: number; frictionloss: number; damping: number; target: number };
  final: { x: number; y: number; z: number; yaw: number; minZ: number };
}

async function replay(run: Run, options: { frictionRows?: "dof" | "reference" } = {}): Promise<Result> {
  const world = await loadWorld(mujoco, read, {
    variant: { footwear: run.variant === "rollers" ? "wheels" : "feet", collisions: "body", backlash: false },
  });
  // The reference draws its lags from numpy's generator; replay the draws it recorded.
  const lagMin = Math.min(...run.lags), lagMax = Math.max(...run.lags);
  let lagIndex = 0;
  const body = new SimBody(world, {
    servo: { frictionRows: options.frictionRows ?? "reference", plasticGears: run.plasticGears },
    delay: { minLag: lagMin, maxLag: lagMax },
    random: () => (run.lags[lagIndex++] - lagMin + 0.5) / (lagMax - lagMin + 1),
  });
  // The reference places the robot with single-precision joint angles.
  const pose: Record<string, number> = {};
  for (const name of SERVO_NAMES) pose[name] = name === "mouth" ? MOUTH_CLOSED : f(HOME_POSE[name]);
  body.reset({ pose });

  const policy = await loadPolicy(ort as unknown as OrtModule, new Uint8Array(fs.readFileSync(path.join(PUBLIC_DIR, OFFICIAL_DIR, run.policy))));
  assert.equal(policy.layout, LEGACY_LAYOUT);
  const plan = planFor(policy.layout);
  const obs = new Float32Array(policy.layout.obsLen);
  const lastAction = new Float32Array(policy.layout.actionLen);
  const command = newCommand();
  const targets = new Float64Array(15);
  const scale = f(run.actionScale);
  const at = policy.layout.at;

  const result: Result = {
    obsError: [], actionError: [],
    subError: { torque: 0, frictionloss: 0, damping: 0, target: 0 },
    final: { x: 0, y: 0, z: 0, yaw: 0, minZ: Infinity },
  };
  const { model, data } = world;

  for (let k = 0; k < run.obs.length; k++) {
    // Same command as the reference fed its policy on this step.
    const ref = run.obs[k];
    for (let i = 0; i < 3; i++) command.twist[i] = ref[at.twist + i];
    for (let i = 0; i < 4; i++) command.head[i] = ref[at.head + i];
    for (let i = 0; i < 6; i++) command.body[i] = ref[at.body + i];

    writeObservation(plan, obs, body, lastAction, command);
    let worst = 0;
    for (let i = 0; i < obs.length; i++) worst = Math.max(worst, Math.abs(obs[i] - ref[i]));
    result.obsError.push(worst);

    const action = await policy.run(obs);
    worst = 0;
    for (let i = 0; i < action.length; i++) worst = Math.max(worst, Math.abs(action[i] - run.action[k][i]));
    result.actionError.push(worst);
    lastAction.set(action);

    // target = HOME + action * scale, in single precision as the reference computes it.
    for (let i = 0; i < action.length; i++) targets[plan.servoIndex[i]] = f(plan.home[i] + f(action[i] * scale));
    targets[SERVO_NAMES.indexOf("mouth")] = MOUTH_CLOSED;
    body.setTargets(targets);

    result.final.minZ = Math.min(result.final.minZ, data.qpos[world.baseQpos + 2]);

    if (k * DECIMATION < run.sub.length) {
      // Look at what the servo model wrote before each physics step.
      body.step((servo, s) => {
        const expected = run.sub[k * DECIMATION + s];
        for (let j = 0; j < 15; j++) {
          const d = servo.dofAdr[j];
          result.subError.target = Math.max(result.subError.target, Math.abs(servo.target[j] - expected.target[j]));
          result.subError.torque = Math.max(result.subError.torque, Math.abs(servo.torque[j] - expected.torque[j]));
          result.subError.frictionloss = Math.max(result.subError.frictionloss, Math.abs(model.dof_frictionloss[d] - expected.frictionloss[j]));
          result.subError.damping = Math.max(result.subError.damping, Math.abs(model.dof_damping[d] - expected.damping[j]));
        }
      });
    } else {
      body.step();
    }
  }
  const pose2 = basePose(world);
  Object.assign(result.final, { x: pose2.x, y: pose2.y, z: pose2.z, yaw: pose2.yaw });
  await policy.dispose();
  world.dispose();
  return result;
}

const byName = (name: string): Run => {
  const run = fixture.runs.find((r) => r.name === name);
  assert.ok(run, `fixture has no run "${name}"`);
  return run;
};
const max = (values: number[], from = 0, to = values.length): number => Math.max(...values.slice(from, to));

test("the engine is the version the reference was recorded with", () => {
  assert.equal(fixture.mujoco, "3.12.0");
  assert.equal(fixture.decimation, DECIMATION);
});

test("standing: servo torques and friction match the reference step by step", async () => {
  const run = byName("stand");
  const result = await replay(run);
  console.log(`    first step obs error ${result.obsError[0].toExponential(2)}, action error ${result.actionError[0].toExponential(2)}`);
  console.log(`    servo trace over ${run.sub.length} physics steps: target ${result.subError.target.toExponential(2)} rad, torque ${result.subError.torque.toExponential(2)} Nm, ` +
    `frictionloss ${result.subError.frictionloss.toExponential(2)}, damping ${result.subError.damping.toExponential(2)}`);
  console.log(`    obs error: 0.5 s ${max(result.obsError, 0, 25).toExponential(2)}, 3 s ${max(result.obsError).toExponential(2)}`);
  assert.ok(result.obsError[0] < 1e-6, "the first observation is the reference's");
  assert.ok(result.actionError[0] < 1e-5, "the first action is the reference's");
  assert.ok(result.subError.target < 1e-5);
  assert.ok(result.subError.torque < 2e-3, `torque off by ${result.subError.torque}`);
  assert.ok(result.subError.frictionloss < 2e-3, `frictionloss off by ${result.subError.frictionloss}`);
  assert.ok(result.subError.damping < 1e-12);
  assert.ok(max(result.obsError, 0, 25) < 0.05, "half a second in, observations still agree");
  assert.ok(Math.abs(result.final.z - run.final.z) < 0.003, "it stands at the same height");
  assert.ok(Math.hypot(result.final.x - run.final.x, result.final.y - run.final.y) < 0.01, "it stays where the reference stays");
});

for (const name of ["walk", "walk_random_lag", "walk_plastic"]) {
  test(`${name}: walks as far as the reference`, async () => {
    const run = byName(name);
    const result = await replay(run);
    console.log(`    reference x=${run.final.x.toFixed(3)} y=${run.final.y.toFixed(3)} yaw=${run.final.yaw.toFixed(3)} | ` +
      `port x=${result.final.x.toFixed(3)} y=${result.final.y.toFixed(3)} yaw=${result.final.yaw.toFixed(3)} | ` +
      `obs error first second ${max(result.obsError, 0, 50).toExponential(2)}`);
    assert.ok(max(result.obsError, 0, 50) < 0.05, "standing second matches");
    assert.ok(result.final.minZ > 0.09, "it does not fall");
    assert.ok(Math.abs(result.final.x - run.final.x) < 0.25 * Math.abs(run.final.x), `distance ${result.final.x} vs ${run.final.x}`);
  });
}

for (const name of ["turn", "strafe", "head", "body"]) {
  test(`${name}: stays up and tracks the reference`, async () => {
    const run = byName(name);
    const result = await replay(run);
    console.log(`    reference x=${run.final.x.toFixed(3)} y=${run.final.y.toFixed(3)} yaw=${run.final.yaw.toFixed(3)} | ` +
      `port x=${result.final.x.toFixed(3)} y=${result.final.y.toFixed(3)} yaw=${result.final.yaw.toFixed(3)} | ` +
      `obs error first second ${max(result.obsError, 0, 50).toExponential(2)}, whole run ${max(result.obsError).toExponential(2)}`);
    assert.ok(max(result.obsError, 0, 50) < 0.05);
    assert.ok(result.final.minZ > 0.09, "it does not fall");
    assert.ok(Math.hypot(result.final.x - run.final.x, result.final.y - run.final.y) < 0.05);
    assert.ok(Math.abs(result.final.yaw - run.final.yaw) < 0.25);
  });
}

test("roller: the skating policy on the wheeled model", async () => {
  const run = byName("roller");
  const result = await replay(run);
  console.log(`    reference x=${run.final.x.toFixed(3)} y=${run.final.y.toFixed(3)} minZ=${run.final.minZ.toFixed(4)} | ` +
    `port x=${result.final.x.toFixed(3)} y=${result.final.y.toFixed(3)} minZ=${result.final.minZ.toFixed(4)} | obs error first second ${max(result.obsError, 0, 50).toExponential(2)}`);
  assert.ok(max(result.obsError, 0, 50) < 0.05);
  assert.ok(result.final.minZ > 0.1, "it stays on its wheels");
});

test("the corrected friction indexing behaves like the reference's", async () => {
  // bam.mujoco matches a friction row's DOF id against JOINT ids; training
  // (bam.mjlab) and this app's default use the DOF. Both must stand and walk.
  const stand = await replay(byName("stand"), { frictionRows: "dof" });
  assert.ok(stand.final.minZ > 0.1);
  const run = byName("walk");
  const walk = await replay(run, { frictionRows: "dof" });
  console.log(`    walk with dof-indexed friction rows: x=${walk.final.x.toFixed(3)} (reference ${run.final.x.toFixed(3)})`);
  assert.ok(walk.final.minZ > 0.09);
  assert.ok(Math.abs(walk.final.x - run.final.x) < 0.3 * Math.abs(run.final.x));
});
