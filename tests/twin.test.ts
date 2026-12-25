// The kinematic twin has to put every body where the physics engine puts it,
// given nothing but the joint angles and the trunk's place: that is what makes
// the 3D view of a real duck trustworthy.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { Twin, type Kinematics } from "../shared/robot/kinematics.ts";
import type { Footwear } from "../shared/robot/spec.ts";
import type { SimDuck } from "../shared/sim/duck.ts";
import { findId } from "../shared/sim/mujoco.ts";
import { PUBLIC_DIR } from "../shared/sim/node.ts";
import { makeDuck, run } from "./helpers.ts";

interface Pack { bodies: { name: string }[]; kinematics: Kinematics }
const pack = (footwear: Footwear): Pack => JSON.parse(fs.readFileSync(path.join(PUBLIC_DIR, "model/render", `${footwear}.json`), "utf8")) as Pack;

/** The largest distance (m) and rotation error (degrees) between the twin's bodies and the simulator's. */
function compare(duck: SimDuck, names: readonly string[], frame: Float32Array, skipRotation: ReadonlySet<string>): { metres: number; degrees: number } {
  const { mujoco, model, data } = duck.world;
  let metres = 0, degrees = 0;
  names.forEach((name, i) => {
    const id = findId(mujoco, model, "BODY", name);
    const o = i * 7;
    metres = Math.max(metres, Math.hypot(frame[o] - data.xpos[id * 3], frame[o + 1] - data.xpos[id * 3 + 1], frame[o + 2] - data.xpos[id * 3 + 2]));
    if (skipRotation.has(name)) return;
    const dot = Math.abs(frame[o + 3] * data.xquat[id * 4] + frame[o + 4] * data.xquat[id * 4 + 1] + frame[o + 5] * data.xquat[id * 4 + 2] + frame[o + 6] * data.xquat[id * 4 + 3]);
    degrees = Math.max(degrees, (2 * Math.acos(Math.min(1, dot)) * 180) / Math.PI);
  });
  return { metres, degrees };
}

/**
 * After a physics step the engine's body positions are one substep behind its
 * joint angles. Bring them level before comparing.
 */
function level(duck: SimDuck): void {
  const { mujoco, model, data } = duck.world;
  mujoco.mj_forward(model, data);
}

/** True servo angles, as the robot's encoders would report them. */
function servoAngles(duck: SimDuck): Float64Array {
  const { qpos } = duck.world.data;
  return Float64Array.from(duck.world.servoQpos, (adr, k) => qpos[adr] + (duck.world.playQpos[k] >= 0 ? qpos[duck.world.playQpos[k]] : 0));
}

function trunk(duck: SimDuck): { x: number; y: number; z: number; yaw: number; quat: number[] } {
  const { xquat } = duck.world.data;
  const i = duck.world.trunkBody * 4;
  const pose = duck.pose();
  return { x: pose.x, y: pose.y, z: pose.z, yaw: pose.yaw, quat: [xquat[i], xquat[i + 1], xquat[i + 2], xquat[i + 3]] };
}

for (const footwear of ["feet", "wheels"] as const) {
  test(`the twin matches the simulator body for body, on ${footwear}`, async () => {
    const { bodies, kinematics } = pack(footwear);
    const names = bodies.map((b) => b.name);
    const twin = new Twin(kinematics, names);
    // The pack is cut from the model without gear play, so compare against that one exactly.
    const duck = await makeDuck(footwear, { variant: { footwear, collisions: "full", backlash: false }, noise: 0 });
    const spinning = new Set(kinematics.bodies.filter((b) => b.joints.some((j) => j.servo < 0)).map((b) => b.name));
    const frame = new Float32Array(names.length * 7);
    try {
      let worst = { metres: 0, degrees: 0 }, sink = 0;
      await run(duck, 6, (tick) => {
        duck.brain.move(tick > 50 && tick < 200 ? 0.2 : 0, 0, tick >= 200 ? 0.8 : 0);
        if (tick % 10 !== 0) return;
        level(duck);
        const base = trunk(duck);
        twin.solve(servoAngles(duck), base);
        twin.write(frame, 0);
        const exact = compare(duck, names, frame, spinning);
        worst = { metres: Math.max(worst.metres, exact.metres), degrees: Math.max(worst.degrees, exact.degrees) };
        // And with the height left for the twin to work out from the floor.
        twin.solve(servoAngles(duck), { x: base.x, y: base.y, yaw: base.yaw, quat: base.quat });
        sink = Math.max(sink, Math.abs(twin.height - base.z));
      });
      assert.ok(worst.metres < 2e-4, `bodies up to ${(worst.metres * 1000).toFixed(2)} mm out of place`);
      assert.ok(worst.degrees < 0.05, `bodies up to ${worst.degrees.toFixed(3)} degrees out of line`);
      assert.ok(sink < 0.006, `set on the floor, the trunk is up to ${(sink * 1000).toFixed(1)} mm off the simulator's height`);
    } finally {
      await duck.dispose();
    }
  });
}

test("the twin stays within a few millimetres of the duck with gear play", async () => {
  const { bodies, kinematics } = pack("feet");
  const names = bodies.map((b) => b.name);
  const twin = new Twin(kinematics, names);
  const duck = await makeDuck("feet");
  const frame = new Float32Array(names.length * 7);
  try {
    let worst = 0;
    await run(duck, 4, (tick) => {
      duck.brain.move(tick > 50 ? 0.2 : 0, 0, 0);
      if (tick % 10 !== 0) return;
      level(duck);
      twin.solve(servoAngles(duck), trunk(duck));
      twin.write(frame, 0);
      worst = Math.max(worst, compare(duck, names, frame, new Set()).metres);
    });
    assert.ok(worst < 0.006, `bodies up to ${(worst * 1000).toFixed(1)} mm out of place`);
  } finally {
    await duck.dispose();
  }
});

test("the twin ignores the heading inside the tilt it is given", () => {
  const { bodies, kinematics } = pack("feet");
  const names = bodies.map((b) => b.name);
  const a = new Twin(kinematics, names), b = new Twin(kinematics, names);
  const joints = new Float64Array(15);
  // The same small forward lean, reported by an IMU that thinks it faces two different ways.
  const lean = (yaw: number): number[] => {
    const hy = yaw / 2, hp = 0.1;
    return [Math.cos(hy) * Math.cos(hp), -Math.sin(hy) * Math.sin(hp), Math.cos(hy) * Math.sin(hp), Math.sin(hy) * Math.cos(hp)];
  };
  a.solve(joints, { x: 0, y: 0, yaw: 0.5, quat: lean(0) });
  b.solve(joints, { x: 0, y: 0, yaw: 0.5, quat: lean(2.2) });
  for (let i = 0; i < a.positions.length; i++) assert.ok(Math.abs(a.positions[i] - b.positions[i]) < 1e-9);
});
