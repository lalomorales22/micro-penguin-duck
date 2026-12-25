// The simulated duck under the ported stock control loop: what the remote,
// the moves and the AI all stand on.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { SimDuck } from "../shared/sim/duck.ts";
import { makeDuck, run } from "./helpers.ts";

describe("a duck on its feet", () => {
  let duck: SimDuck;
  before(async () => { duck = await makeDuck("feet"); });
  after(async () => { await duck.dispose(); });

  test("stands still without drifting or falling", async () => {
    duck.reset({}, 1);
    await run(duck, 4);
    const p = duck.pose();
    assert.ok(duck.body.upright < -0.97, `upright ${duck.body.upright}`);
    assert.ok(Math.hypot(p.x, p.y) < 0.03, `drifted ${Math.hypot(p.x, p.y)} m`);
    assert.equal(duck.brain.state.driving, "walk");
    assert.equal(duck.brain.state.fallen, false);
  });

  test("walks forward at full stick and stops when the commands stop (deadman)", async () => {
    duck.reset({}, 2);
    await run(duck, 4, () => duck.brain.move(0.4, 0, 0));
    const walked = duck.pose().x;
    assert.ok(walked > 0.3, `walked ${walked} m in 4 s`);
    await run(duck, 2);
    const coasted = duck.pose().x - walked;
    await run(duck, 1.5);
    assert.ok(Math.abs(duck.pose().x - walked - coasted) < 0.02, "still moving 2 s after the last command");
    assert.deepEqual(duck.brain.state.twist.map((v) => Math.abs(v) < 1e-3), [true, true, true]);
    assert.ok(duck.body.upright < -0.95);
  });

  test("turns left for a positive turn command and walks backward for a negative one", async () => {
    duck.reset({}, 3);
    let turned = 0, last = duck.pose().yaw;
    await run(duck, 4, () => {
      duck.brain.move(0, 0, 1.5);
      const yaw = duck.pose().yaw;
      turned += Math.atan2(Math.sin(yaw - last), Math.cos(yaw - last));
      last = yaw;
    });
    assert.ok(turned > 1.5, `turned ${turned} rad`);
    duck.reset({}, 3);
    await run(duck, 4, () => duck.brain.move(-0.4, 0, 0));
    assert.ok(duck.pose().x < -0.25, `went ${duck.pose().x} m`);
  });

  test("sits, refuses a kick while seated, and stands back up", async () => {
    duck.reset({}, 4);
    await run(duck, 0.5);
    assert.deepEqual(duck.brain.do("sit"), { ok: true, did: "sit" });
    await run(duck, 0.5);
    assert.equal(duck.brain.do("stand").ok, false, "cannot stand while still sitting down");
    await run(duck, 2.5);
    assert.equal(duck.brain.state.seat, "seated");
    assert.equal(duck.body.posture().posture, "seated");
    assert.equal(duck.brain.do("kick_left").ok, false);
    assert.equal(duck.brain.do("stand").ok, true);
    await run(duck, 2);
    assert.equal(duck.brain.state.seat, "up");
    assert.equal(duck.body.posture().posture, "standing");
  });

  test("kicks and picks one at a time and ends upright", async () => {
    duck.reset({}, 5);
    await run(duck, 0.5);
    assert.equal(duck.brain.do("kick_left").ok, true);
    await run(duck, 0.1);
    assert.equal(duck.brain.state.driving, "kick_left");
    assert.equal(duck.brain.do("kick_right").ok, false, "one move at a time");
    await run(duck, 1.5);
    assert.equal(duck.brain.state.busy, false);
    assert.equal(duck.brain.do("ground_pick").ok, true);
    let lowest = 1;
    await run(duck, 3.5, () => { lowest = Math.min(lowest, duck.body.posture().heightRatio); });
    assert.ok(lowest < 0.85, `the pick only got down to ${lowest}`);
    assert.equal(duck.brain.state.busy, false);
    assert.ok(duck.body.upright < -0.95);
    assert.equal(duck.brain.do("somersault").ok, false);
  });

  test("goes limp when shoved over and gets back on its feet by itself", async () => {
    duck.reset({}, 6);
    await run(duck, 1);
    duck.body.shove(1.4, 0, 0);
    let wentLimp = false, fell = false;
    await run(duck, 1.2, () => {
      wentLimp ||= duck.brain.state.limp;
      fell ||= duck.body.upright > -0.5;
    });
    assert.ok(fell, "a 1.4 m/s shove should put it down");
    assert.ok(wentLimp, "the fall reflex should have softened the landing");
    await run(duck, 6);
    assert.ok(duck.body.upright < -0.95, `still down: upright ${duck.body.upright}`);
    assert.equal(duck.brain.state.fallen, false);
    assert.equal(duck.brain.state.parked, false);
  });

  test("relax cuts torque, and Start brings it back through the home ramp", async () => {
    duck.reset({}, 7);
    await run(duck, 0.5);
    duck.brain.relax();
    await run(duck, 1.5);
    assert.equal(duck.brain.state.torque, false);
    assert.equal(duck.brain.state.homed, false);
    assert.equal(duck.brain.do("kick_left").ok, false);
    duck.brain.enable(true);
    await run(duck, 0.5);
    assert.equal(duck.brain.state.driving, "homing");
    await run(duck, 6);
    assert.equal(duck.brain.state.homed, true);
    assert.ok(duck.body.upright < -0.95, `upright ${duck.body.upright}`);
  });

  test("follows head and beak commands", async () => {
    duck.reset({}, 8);
    await run(duck, 0.6);
    const yaw0 = duck.body.position[7];
    duck.brain.head(0, 0, 0.8, 0);
    duck.brain.mouth(1);
    await run(duck, 1.5);
    assert.ok(duck.body.position[7] - yaw0 > 0.5, `head yaw moved ${duck.body.position[7] - yaw0}`);
    assert.ok(duck.body.position[9] > 0.4, `beak at ${duck.body.position[9]}`);
    assert.ok(duck.body.upright < -0.95);
  });
});

describe("a duck on wheels", () => {
  let duck: SimDuck;
  before(async () => { duck = await makeDuck("wheels"); });
  after(async () => { await duck.dispose(); });

  test("rolls forward, refuses to sit, and crouches", async () => {
    duck.reset({}, 1);
    assert.equal(duck.mode, "roller");
    await run(duck, 4, () => duck.brain.move(0.6, 0, 0));
    assert.ok(duck.pose().x > 0.2, `rolled ${duck.pose().x} m`);
    await run(duck, 2);
    const refused = duck.brain.do("sit");
    assert.equal(refused.ok, false);
    assert.match(refused.ok ? "" : refused.reason, /roller mode does not sit/);
    assert.equal(duck.brain.do("crouch").ok, true);
    let lowest = 1;
    await run(duck, 4.5, () => { lowest = Math.min(lowest, duck.body.posture().heightRatio); });
    assert.ok(lowest < 0.65, `crouched to ${lowest}`);
    assert.ok(duck.body.upright < -0.95);
  });
});
