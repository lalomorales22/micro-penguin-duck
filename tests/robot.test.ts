// Driving a duck through the robot's own protocol. The practice robot stands
// in for the real one: it is the simulator behind robotd's wire format, so the
// driver, the stage and the picture are exercised exactly as a real duck would
// exercise them — connection, wake-up, a move, the feet-to-wheels switch.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { MovePlayer } from "../shared/moves/player.ts";
import { sanitizeMove } from "../shared/moves/schema.ts";
import { CTRL_DT, type Footwear } from "../shared/robot/spec.ts";
import { findId } from "../shared/sim/mujoco.ts";
import { PUBLIC_DIR } from "../shared/sim/node.ts";
import { RPC, RpcError } from "../server/duck/jsonrpc.ts";
import { DuckStage, type Skeleton } from "../server/duck-stage.ts";
import { PracticeRobot } from "../server/robot/practice-robot.ts";
import { RobotdDriver, openSocket, parseFrame } from "../server/robot/robotd.ts";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what: string, test: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!test()) {
    if (Date.now() > end) throw new Error(`waited ${ms} ms for ${what}`);
    await sleep(20);
  }
}

const skeleton = (footwear: Footwear): Skeleton => {
  const pack = JSON.parse(fs.readFileSync(path.join(PUBLIC_DIR, "model/render", `${footwear}.json`), "utf8")) as { bodies: { name: string }[]; kinematics: Skeleton["kinematics"] };
  return { bodies: pack.bodies.map((b) => b.name), kinematics: pack.kinematics };
};
const SKELETONS = { feet: skeleton("feet"), wheels: skeleton("wheels") };

const socket = path.join(os.tmpdir(), `mpd-test-${process.pid}.sock`);
let robot: PracticeRobot;
let driver: RobotdDriver;
let stage: DuckStage;
const notes: string[] = [];

before(async () => {
  robot = await PracticeRobot.create({ name: "Test duck" });
  await robot.listen(socket);
  robot.start();
  driver = await RobotdDriver.open(() => openSocket(socket));
  stage = new DuckStage(SKELETONS, driver);
  stage.on("note", (note) => notes.push(note.text));
  await stage.start();
});

after(async () => {
  await stage.stop();
  driver.close();
  await robot.dispose();
  fs.rmSync(socket, { force: true });
});

test("the driver greets the robot and learns who it is", () => {
  assert.equal(driver.identity.apiVersion, 79);
  assert.equal(driver.identity.name, "Test duck");
  assert.ok((driver.health.volts ?? 0) > 6, "no battery reading");
  assert.equal(driver.mode, "walk");
  assert.equal(driver.status().ready, false, "a duck that has not been started is not ready");
});

test("the robot wakes up, walks where the sticks say, and its reported place matches the simulator", async () => {
  driver.start();
  await until("the duck to stand ready", () => driver.status().ready);
  await until("a state frame", () => driver.frame !== null);
  const before = driver.frame!.x;

  const end = Date.now() + 2500;
  while (Date.now() < end) {
    stage.drive(1, 0, 0);
    await sleep(50);
  }
  stage.halt();
  await sleep(700);
  const moved = driver.frame!.x - before;
  assert.ok(moved > 0.08, `full stick forward for 2.5 s moved it ${(moved * 100).toFixed(1)} cm`);
  const truth = robot.duck.pose();
  assert.ok(Math.hypot(driver.frame!.x - truth.x, driver.frame!.y - truth.y) < 0.03, "the reported place is not where the simulated duck is");
  assert.ok(Math.abs(stage.state().x - driver.frame!.x) < 0.03, "the stage reports a different place than the robot");
});

test("the sticks spring back: when the remote goes quiet, the duck stops", async () => {
  const applied = (): number => Math.abs(driver.frame!.applied[0]);
  const end = Date.now() + 700;
  while (Date.now() < end) {
    stage.drive(1, 0, 0);
    await sleep(40);
  }
  assert.ok(applied() > 0.05, "the duck never took the command");
  // No more stick messages (a phone that lost its connection): nothing has to say "stop".
  await until("the duck to stop", () => applied() < 0.01, 3000);
  assert.deepEqual(stage.state().sticks, [0, 0, 0]);
});

test("a move plays on the robot through the same player the simulator uses", async () => {
  const move = sanitizeMove({
    name: "Hello there",
    footwear: "feet",
    steps: [
      { seconds: 0.6, look: { yaw: 30 }, sound: "greet" },
      { seconds: 1.2, walk: { forward: 0.8 } },
      { seconds: 0.5, beak: 1, sound: "chirp" },
    ],
  });
  const started = stage.play(move);
  assert.deepEqual(started, { ok: true });
  await until("the move to finish", () => stage.state().playing === null, 9000);
  assert.ok(notes.some((n) => n.includes("Hello there") && n.includes("done")), `no "done" note: ${notes.join(" | ")}`);
  assert.deepEqual(robot.sounds.slice(-2), ["greet", "chirp"]);
  assert.equal(stage.state().sound?.tag, "chirp");
});

test("a skill runs to its end: sit, then stand", async () => {
  const player = new MovePlayer(sanitizeMove({ name: "Sit and up", footwear: "feet", steps: [{ skill: "sit", seconds: 0.4 }, { skill: "stand", seconds: 0.4 }] }), driver);
  let seated = false;
  const end = Date.now() + 20_000;
  while (!player.done && Date.now() < end) {
    player.tick(CTRL_DT);
    seated ||= driver.status().seat === "seated";
    await sleep(CTRL_DT * 1000);
  }
  assert.ok(player.done, "the move never finished");
  assert.deepEqual(player.warnings, []);
  assert.ok(seated, "the duck never sat down");
  assert.equal(driver.status().seat, "up");
});

test("the picture of the duck is the duck: the stage draws every body where the simulator has it", async () => {
  let frame: Float32Array | null = null;
  const keep = (bytes: Float32Array): void => void (frame = Float32Array.from(bytes));
  // Freeze the robot, let two more frames through, then compare with the physics it came from.
  robot.pause();
  await sleep(150);
  stage.on("frame", keep);
  for (let i = 0; i < 4; i++) await robot.tick();
  await until("a frame of the frozen duck", () => frame !== null, 2000);
  await sleep(120);
  stage.off("frame", keep);

  const { mujoco, model, data } = robot.duck.world;
  mujoco.mj_forward(model, data);
  const got = frame as unknown as Float32Array;
  assert.equal(got[0], stage.scene.version);
  let worst = 0;
  stage.scene.bodies.forEach((name, i) => {
    const id = findId(mujoco, model, "BODY", name);
    const o = 2 + i * 7;
    worst = Math.max(worst, Math.hypot(got[o] - data.xpos[id * 3], got[o + 1] - data.xpos[id * 3 + 1], got[o + 2] - data.xpos[id * 3 + 2]));
  });
  assert.ok(worst < 0.015, `a body is drawn ${(worst * 1000).toFixed(1)} mm from where the simulated duck has it`);
  robot.start();
});

test("putting the wheels on: the robot switches mode and the stage follows", async () => {
  let scene = stage.scene;
  stage.on("scene", (next) => (scene = next));
  await stage.arrange({ footwear: "wheels" });
  await until("the stage to show the wheels", () => scene.footwear === "wheels", 15_000);
  assert.equal(driver.mode, "roller");
  assert.equal(stage.state().footwear, "wheels");
  assert.deepEqual(scene.bodies, SKELETONS.wheels.bodies);
  // On wheels it has to be started again, as the robot is after a mode change.
  driver.start();
  await until("the duck to stand ready on wheels", () => driver.status().ready, 10_000);
  assert.deepEqual(stage.play(sanitizeMove({ name: "Feet only", footwear: "feet", steps: [{ skill: "sit", seconds: 1 }] })).ok, false);
});

test("a network of your own is sent to the robot: a new skill, a retrained walk, and back again", async () => {
  await driver.setMode("walk");
  await until("the feet to be back on", () => robot.footwear === "feet" && driver.mode === "walk" && driver.status().ready, 20_000);
  const official = (file: string): string => path.join(PUBLIC_DIR, "policies/official", file);

  // A one-shot skill under a new name.
  const added = await driver.setSkill({ name: "my_kick", path: official("ball_kick_left.onnx"), duration: 0.5 });
  assert.deepEqual(added, { ok: true });
  assert.ok(driver.skills.includes("my_kick"), `the robot's skills are ${driver.skills.join(", ")}`);
  let brains = await driver.brains();
  assert.deepEqual(brains.skills.find((s) => s.name === "my_kick"), { name: "my_kick", path: official("ball_kick_left.onnx"), duration: 0.5, overridden: true, error: null, command: null, unwindS: null });
  assert.deepEqual(brains.builtIn, ["ground_pick", "sit_toggle"]);
  await until("the robot to stand again after loading", () => driver.status().ready && !driver.status().busy, 20_000);
  const did = await driver.do("my_kick");
  assert.equal(did.ok, true, JSON.stringify(did));
  await until("the new skill to start", () => driver.frame?.policy === "my_kick", 4000);
  await until("the new skill to finish", () => driver.frame?.policy !== "my_kick" && !driver.status().busy, 8000);

  // A walking network in the walk slot, and the robot's own again.
  const walk = await driver.loadPolicy("walk", official("velstand.onnx"));
  assert.deepEqual(walk, { ok: true });
  brains = await driver.brains();
  assert.deepEqual(brains.slots.find((s) => s.slot === "walk"), { slot: "walk", path: official("velstand.onnx"), origin: "local", overridden: true, error: null });
  assert.ok(driver.skills.includes("my_kick"), "loading a slot dropped the skill");
  const again = await driver.loadPolicy("walk", official("velstand.onnx"));
  assert.equal(again.ok && again.note?.includes("already running"), true, JSON.stringify(again));
  assert.deepEqual(await driver.loadPolicy("walk", null), { ok: true });
  assert.equal((await driver.brains()).slots.find((s) => s.slot === "walk")?.overridden, false);
  const nothing = await driver.resetPolicies();
  assert.equal(nothing.ok && nothing.note, "every slot is already this robot's own policy");

  // Taking the skill off again.
  assert.deepEqual(await driver.removeSkill("my_kick"), { ok: true });
  assert.ok(!driver.skills.includes("my_kick"));
  const gone = await driver.removeSkill("my_kick");
  assert.equal(gone.ok && gone.note?.includes("no configured skill"), true);
  await until("the robot to stand again", () => driver.status().ready, 20_000);
});

test("a held pose goes to the robot with its numbers, and the robot holds it for its time", async () => {
  await driver.setMode("walk");
  await until("the feet to be on", () => robot.footwear === "feet" && driver.mode === "walk" && driver.status().ready, 20_000);
  // The walking network stands in for a pose: held with a speed, it walks.
  const walk = path.join(PUBLIC_DIR, "policies/official", "velstand.onnx");
  const added = await driver.setSkill({ name: "stride", path: walk, duration: 3, command: [0.4, 0, 0], unwind: [0, 0, 0], unwind_s: 1, chain: false, action_scale: 1, entry_pose: "standing" });
  assert.deepEqual(added, { ok: true });
  assert.deepEqual((await driver.brains()).skills.find((s) => s.name === "stride"), { name: "stride", path: walk, duration: 3, overridden: true, error: null, command: [0.4, 0, 0], unwindS: 1 });
  // The robot's own table, in the robot's own words.
  const table = robot.handle("robot.skills", {}) as { skills: Record<string, unknown>[] };
  assert.deepEqual(table.skills.find((s) => s.name === "stride"), { name: "stride", path: walk, duration: 3, command: [0.4, 0, 0], unwind: [0, 0, 0], unwind_s: 1, chain: false, action_scale: 1, entry_pose: "standing", overridden: true });

  await until("the robot to stand again after loading", () => driver.status().ready && !driver.status().busy, 20_000);
  const from = { x: driver.frame?.x ?? 0, y: driver.frame?.y ?? 0 };
  const did = await driver.do("stride");
  assert.equal(did.ok, true, JSON.stringify(did));
  await until("the pose to start", () => driver.frame?.policy === "stride", 4000);
  const began = Date.now();
  await until("the pose to be let go", () => driver.frame?.policy !== "stride" && !driver.status().busy, 12_000);
  assert.ok(Date.now() - began > 2000, `it was held ${Date.now() - began} ms, not let go at once`);
  const went = Math.hypot((driver.frame?.x ?? 0) - from.x, (driver.frame?.y ?? 0) - from.y);
  assert.ok(went > 0.15, `fed 0.4 m/s for 3 s it went ${(went * 100).toFixed(0)} cm: the numbers reached the network`);

  // Changing only the numbers keeps the rest; a setting of the wrong kind is a malformed call, as it is to the robot.
  assert.deepEqual(robot.handle("robot.setSkill", { name: "stride", command: [0, 0, 0] }), { accepted: true });
  assert.throws(() => robot.handle("robot.setSkill", { name: "stride", command: [1, 2] }), (error: unknown) => error instanceof RpcError && error.code === RPC.INVALID_PARAMS);
  assert.throws(() => robot.handle("robot.setSkill", { name: "stride", unwind_s: "1" }), (error: unknown) => error instanceof RpcError && error.code === RPC.INVALID_PARAMS);
  assert.throws(() => robot.handle("robot.setSkill", { name: "stride", chain: "yes" }), (error: unknown) => error instanceof RpcError && error.code === RPC.INVALID_PARAMS);
  assert.throws(() => robot.handle("robot.setSkill", { name: "stride", hold: 3 }), (error: unknown) => error instanceof RpcError && error.code === RPC.INVALID_PARAMS);
  assert.deepEqual(robot.handle("robot.setSkill", { name: "stride", entry_pose: "flying" }), { accepted: false, reason: 'entry_pose must be "standing" or "seated", not "flying"' });
  assert.deepEqual(robot.handle("robot.setSkill", { name: "stride", unwind_s: -1 }), { accepted: false, reason: "a skill's unwind_s cannot be negative" });
  assert.deepEqual(robot.handle("robot.setSkill", { name: "stride", action_scale: 0 }), { accepted: false, reason: "a skill's action_scale must be more than zero" });
  await until("the robot to stand again", () => driver.status().ready && !driver.status().busy, 20_000);
  assert.deepEqual(await driver.removeSkill("stride"), { ok: true });
  await until("the robot to stand again", () => driver.status().ready, 20_000);
});

test("the robot says why it will not take a network", async () => {
  const relative = await driver.loadPolicy("walk", "policies/walk.onnx");
  assert.equal(!relative.ok && relative.reason, "policies/walk.onnx is not an absolute path");
  const missing = await driver.loadPolicy("walk", "/nowhere/walk.onnx");
  assert.equal(!missing.ok && missing.reason, "no such file: /nowhere/walk.onnx");
  const slot = await driver.loadPolicy("moonwalk", path.join(PUBLIC_DIR, "policies/official/velstand.onnx"));
  assert.match(slot.ok ? "" : slot.reason, /no policy slot named "moonwalk"; expected one of walk, stand, sitstand, ground_pick, kick_left, kick_right, roulade/);
  const own = await driver.setSkill({ name: "sit_toggle", path: path.join(PUBLIC_DIR, "policies/official/ball_kick_left.onnx"), duration: 1 });
  assert.equal(!own.ok && own.reason, "sit_toggle is driven by the robot itself and cannot be a table entry");
  assert.deepEqual(robot.handle("robot.setSkill", { name: "bow" }), { accepted: false, reason: '"bow" is new here, so it needs a duration — how long it runs, in seconds' });
  assert.deepEqual(robot.handle("robot.loadPolicy", { path: "/tmp/x.onnx" }), { accepted: false, reason: "a path needs a slot; omit both to reset every slot to its default" });
  assert.throws(() => robot.handle("robot.loadPolicy", { slot: "walk", file: "/tmp/x.onnx" }), (error: unknown) => error instanceof RpcError && error.code === RPC.INVALID_PARAMS);

  // A file that is not a policy is accepted (it exists), found out when the robot loads it, and reported on its slot; the robot keeps walking on its own network.
  const notPolicy = path.join(PUBLIC_DIR, "policies/official/manifest.json");
  const bad = await driver.loadPolicy("walk", notPolicy);
  assert.equal(bad.ok, false);
  assert.match(bad.ok ? "" : bad.reason, /ONNX|network|policy/i);
  const walk = (await driver.brains()).slots.find((s) => s.slot === "walk");
  assert.equal(walk?.overridden, true);
  assert.equal(walk?.origin, "official");
  assert.ok(walk?.error);
  assert.deepEqual(await driver.loadPolicy("walk", null), { ok: true });
  await until("the robot to stand again", () => driver.status().ready, 20_000);
  const from = { x: driver.frame?.x ?? 0, y: driver.frame?.y ?? 0 };
  const end = Date.now() + 2500;
  while (Date.now() < end) {
    stage.drive(1, 0, 0);
    await sleep(50);
  }
  stage.halt();
  const walked = Math.hypot((driver.frame?.x ?? 0) - from.x, (driver.frame?.y ?? 0) - from.y);
  assert.ok(walked > 0.08, `on its own network again it walked ${(walked * 100).toFixed(1)} cm in 2.5 s`);
});

test("the robot's Wi-Fi door refuses driving, as the real one does", () => {
  for (const method of ["robot.move", "robot.head", "robot.stop", "robot.relax", "robot.subscribe"]) {
    assert.throws(() => robot.handleOnLane(method, {}), (error: unknown) => error instanceof RpcError && error.code === RPC.PERMISSION_DENIED, method);
  }
  const health = robot.handleOnLane("robot.health", {}) as { battery: { volts: number } };
  assert.ok(health.battery.volts > 6);
  assert.deepEqual(robot.handleOnLane("robot.sound", { tag: "coo" }), { accepted: true });
  assert.deepEqual(robot.handleOnLane("robot.sound", { tag: "moo" }), { accepted: false, reason: "no sound called moo" });
});

test("a frame the app cannot read is dropped, not guessed at", () => {
  assert.equal(parseFrame(null), null);
  assert.equal(parseFrame({ joints: [1, 2, 3] }), null);
  const frame = parseFrame({ t: 2, joints: new Array(15).fill(0.1), odom: { position: [1, 2, 0], yaw: 0.5 }, imu: { quat: [2, 0, 0, 0] }, policy: "walk", safety: { fallen: false, limp: false } });
  assert.deepEqual(frame?.quat, [1, 0, 0, 0]);
  assert.equal(frame?.x, 1);
  assert.equal(frame?.policy, "walk");
});
