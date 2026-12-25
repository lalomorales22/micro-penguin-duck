// The Train page's backend: the policy shelf (server/train/policies.ts), what
// the tasks of microduck_rl teach (server/train/tasks.ts) and the runner that
// drives the user's clone of it (server/train/rl.ts).
//
// No Python and no network take part. What stands in for them:
//   - the official set's own .onnx files as sample networks, some with ONNX
//     metadata appended the way microduck_rl's exporter writes it;
//   - a tiny hand-built ONNX network (ten numbers in, ten out) as the
//     wrong-shaped one;
//   - a script in place of `uv` that prints what the real trainer prints. The
//     trainer lines in this file are copied from a real smoke run on this Mac
//     (rsl-rl-lib 5.0.1, mjlab 1.3.0).
// The user's clone, when it is there, is only read (its task list).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { isPlainFileName, isSkillName } from "../shared/robot/manifest.ts";
import { loadPolicy, readOnnxMetadata } from "../shared/runtime/policy.ts";
import { loadPolicySet, skillFromEntry } from "../shared/runtime/policyset.ts";
import { diskReader, PUBLIC_DIR } from "../shared/sim/node.ts";
import { PolicyShelf, ShelfError } from "../server/train/policies.ts";
import { capability, HISTORY_POINTS, LOG_LINES, parseTrainerLine, Rl, RlError, SMOKE, stripAnsi, type RlJob } from "../server/train/rl.ts";
import { describeTask, familyOf, parseTaskIds } from "../server/train/tasks.ts";
import { makeDuck, ORT, run } from "./helpers.ts";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "mpd-train-"));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const freshDir = (name: string): string => fs.mkdtempSync(path.join(TMP, `${name}-`));
const official = (file: string): Uint8Array => new Uint8Array(fs.readFileSync(path.join(PUBLIC_DIR, "policies/official", file)));
const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => Buffer.from(a).equals(b);

// ── Just enough protobuf to make sample files ───────────────────────────────

function varint(n: number): number[] {
  const out: number[] = [];
  for (; n > 0x7f; n >>>= 7) out.push((n & 0x7f) | 0x80);
  out.push(n);
  return out;
}
const blob = (tag: number, payload: readonly number[] | Uint8Array): number[] => [tag, ...varint(payload.length), ...payload];
const text = (tag: number, value: string): number[] => blob(tag, new TextEncoder().encode(value));

/** The same network with ONNX metadata added (ModelProto.metadata_props, field 14), as the exporter writes it. */
function withMetadata(bytes: Uint8Array, props: Record<string, string>): Uint8Array {
  const extra = Object.entries(props).flatMap(([key, value]) => blob(0x72, [...text(0x0a, key), ...text(0x12, value)]));
  const out = new Uint8Array(bytes.length + extra.length);
  out.set(bytes);
  out.set(extra, bytes.length);
  return out;
}

/** A real, tiny ONNX network that is not a Microduck policy: `width` numbers in, the same numbers out. */
function identityOnnx(width: number): Uint8Array {
  const dim = (n: number): number[] => blob(0x0a, [0x08, ...varint(n)]);
  const tensor = blob(0x0a, [0x08, 1, ...blob(0x12, [...dim(1), ...dim(width)])]);
  const value = (name: string): number[] => [...text(0x0a, name), ...blob(0x12, tensor)];
  const node = [...text(0x0a, "x"), ...text(0x12, "y"), ...text(0x22, "Identity")];
  const graph = [...blob(0x0a, node), ...text(0x12, "g"), ...blob(0x5a, value("x")), ...blob(0x62, value("y"))];
  return Uint8Array.from([0x08, 8, ...blob(0x3a, graph), ...blob(0x42, [0x10, 13])]);
}

async function refused(work: Promise<unknown>, says: RegExp): Promise<void> {
  await assert.rejects(work, (error: unknown) => {
    assert.ok(error instanceof ShelfError, `expected a ShelfError, got ${String(error)}`);
    assert.match(error.message, says);
    return true;
  });
}

// ── The policy shelf ────────────────────────────────────────────────────────

describe("the policy shelf", () => {
  test("lists the official set first, in plain words", async () => {
    const shelf = new PolicyShelf({ dataDir: freshDir("shelf") });
    const list = await shelf.list();
    assert.deepEqual(list.map((p) => p.id), [
      "official/alpha_walking.onnx", "official/velstand.onnx", "official/alpha_stand.onnx", "official/roller.onnx",
      "official/roller_stand_up.onnx", "official/alpha_sitstand.onnx", "official/alpha_ground_pick.onnx",
      "official/roller_crouch.onnx", "official/ball_kick_left.onnx", "official/ball_kick_right.onnx",
    ]);
    for (const p of list) {
      assert.deepEqual([p.source, p.obs, p.actions, p.layout, p.addedAt], ["official", 61, 14, "legacy", null], p.id);
      assert.ok(p.role && p.description, `${p.id} is described`);
    }
    const by = (file: string) => list.find((p) => p.file === file)!;
    assert.deepEqual([by("velstand.onnx").role, by("velstand.onnx").slot, by("velstand.onnx").mode, by("velstand.onnx").canBeSkill], ["Walking", "walk", "walk", false]);
    assert.deepEqual([by("alpha_sitstand.onnx").name, by("alpha_sitstand.onnx").kind, by("alpha_sitstand.onnx").role], ["sitstand", "scripted", "Sitting down and standing up"]);
    assert.deepEqual([by("ball_kick_left.onnx").name, by("ball_kick_left.onnx").role, by("ball_kick_left.onnx").durationS, by("ball_kick_left.onnx").canBeSkill], ["kick_left", "Kick with the left foot", 0.5, true]);
    // The pick ends by its own clock (4 s x 0.7), but the robot paces it: it is not a skill.
    assert.deepEqual([by("alpha_ground_pick.onnx").durationS, by("alpha_ground_pick.onnx").canBeSkill], [2.8, false]);
    assert.deepEqual([by("roller.onnx").mode, by("roller.onnx").metadata.task_id], ["roller", "Mjlab-Velocity-Swizzle-MicroDuck"]);
    assert.equal(by("alpha_walking.onnx").slot, null);
    // Sit-stand and the kicks are the same files on feet and on wheels.
    assert.deepEqual([by("alpha_sitstand.onnx").mode, by("ball_kick_right.onnx").mode, by("alpha_ground_pick.onnx").mode], [null, null, "walk"]);

    // What comes back is the caller's to change: the next listing is whole again.
    by("velstand.onnx").role = "changed";
    by("roller.onnx").metadata = {};
    assert.deepEqual((await shelf.list()).map((p) => [p.role, p.metadata.task_id]).slice(1, 4), [["Walking", undefined], ["An older stand", undefined], ["Skating on wheels", "Mjlab-Velocity-Swizzle-MicroDuck"]]);
  });

  test("a kick added as a skill is what loadPolicySet takes, and the duck runs it by name", async () => {
    const shelf = new PolicyShelf({ dataDir: freshDir("shelf") });
    const kick = official("ball_kick_left.onnx");
    const added = await shelf.add("My Kick (v2).onnx", kick, { name: "My Kick", durationS: 0.6, description: "  The stock left kick, under my own name.  " });
    assert.deepEqual(
      { ...added, metadata: undefined, addedAt: undefined },
      {
        id: "mine/My-Kick-v2.onnx", file: "My-Kick-v2.onnx", name: "my_kick", source: "mine", bytes: kick.length, obs: 61, actions: 14,
        layout: "legacy", mode: null, kind: "episodic", role: "A skill you added", description: "The stock left kick, under my own name.",
        durationS: 0.6, metadata: undefined, canBeSkill: true, slot: "skill", addedAt: undefined,
        // A file added by hand: no memory, no pose, nowhere it was downloaded from, and not tried yet (the server does that).
        memory: false, holds: false, origin: null, trial: null,
        run: { command: [0, 0, 0], unwind: [0, 0, 0], unwindS: 0, chain: false, actionScale: null, entryPose: "standing" },
      },
    );
    assert.ok(Date.now() - Date.parse(added.addedAt!) < 60_000);
    assert.deepEqual((await shelf.list()).at(-1), added);

    // The file does not say which duck it is for, so both get it.
    const skills = await shelf.installed("walk");
    assert.deepEqual(skills.map((s) => [s.entry.name, s.entry.file, s.entry.mode, s.entry.durationS]), [["my_kick", "My-Kick-v2.onnx", "walk", 0.6]]);
    assert.ok(sameBytes(skills[0].bytes, kick));
    assert.deepEqual((await shelf.installed("roller")).map((s) => [s.entry.name, s.entry.mode]), [["my_kick", "roller"]]);

    // The shelf's "can be a skill" is the runtime's own verdict.
    const policy = await loadPolicy(ORT, skills[0].bytes);
    assert.equal(skillFromEntry(skills[0].entry, policy)?.duration, 0.6);
    await policy.dispose();
    const set = await loadPolicySet(ORT, diskReader(), "walk", skills);
    assert.deepEqual(set.networks.skills.map((s) => s.name), ["kick_left", "kick_right", "my_kick"]);
    await set.dispose();

    const duck = await makeDuck("feet", { skills });
    try {
      await run(duck, 1);
      assert.deepEqual(duck.brain.do("my_kick"), { ok: true, did: "my_kick" });
      await run(duck, 0.3);
      assert.equal(duck.brain.state.driving, "my_kick");
      await run(duck, 2);
      assert.equal(duck.brain.state.driving, "walk");
      assert.equal(duck.brain.state.fallen, false);
    } finally {
      await duck.dispose();
    }
  });

  test("a skill given a stock skill's name runs in its place", async () => {
    const shelf = new PolicyShelf({ dataDir: freshDir("shelf") });
    const mine = await shelf.add("lefty.onnx", official("ball_kick_right.onnx"), { name: "kick_left", durationS: 0.7, mode: "walk" });
    assert.deepEqual([mine.name, mine.role, mine.mode], ["kick_left", "Kick with the left foot, in place of the stock one", "walk"]);
    const set = await loadPolicySet(ORT, diskReader(), "walk", await shelf.installed("walk"));
    assert.deepEqual(set.networks.skills.map((s) => [s.name, s.duration]), [["kick_left", 0.7], ["kick_right", 0.5]]);
    await set.dispose();
    // It was added for a duck on feet: one on wheels keeps the stock kick.
    assert.deepEqual(await shelf.installed("roller"), []);
  });

  test("a name nobody chose takes nothing over, and the duck's own names are refused", async () => {
    const shelf = new PolicyShelf({ dataDir: freshDir("shelf") });
    const kick = official("ball_kick_left.onnx");
    assert.equal((await shelf.add("kick_left.onnx", kick)).name, "kick_left_2");
    assert.equal((await shelf.add("stand.onnx", kick)).name, "stand_2");
    assert.equal((await shelf.add("__.onnx", kick)).name, "policy");
    for (const p of (await shelf.list()).filter((q) => q.source === "mine")) assert.ok(isSkillName(p.name), p.name);

    await refused(shelf.add("a.onnx", kick, { name: "sit" }), /already does “sit” by itself/);
    await refused(shelf.add("a.onnx", kick, { name: "Ground Pick" }), /already does “ground_pick” by itself/);
    await refused(shelf.add("a.onnx", kick, { name: "!!!" }), /letters and digits/);
    await refused(shelf.add("a.onnx", kick, { name: "stand_2" }), /already have a skill called “stand_2” \(stand\.onnx\)/);

    // The same name on the other duck is a different skill.
    await shelf.add("wave-feet.onnx", kick, { name: "wave", mode: "walk" });
    await shelf.add("wave-wheels.onnx", kick, { name: "wave", mode: "roller" });
    await refused(shelf.add("wave-again.onnx", kick, { name: "wave", mode: "roller" }), /already have a skill called “wave” \(wave-wheels\.onnx\)/);
    await refused(shelf.add("wave-any.onnx", kick, { name: "wave" }), /already have a skill called “wave”/);
    assert.deepEqual((await shelf.installed("roller")).map((s) => s.entry.name).filter((name) => name === "wave"), ["wave"]);
  });

  test("what the file says about its training decides its job", async () => {
    const shelf = new PolicyShelf({ dataDir: freshDir("shelf") });
    const walk = await shelf.add("retrained.onnx", withMetadata(official("velstand.onnx"), { task_id: "Mjlab-VelStand-Rough-Backlash-MicroDuck", checkpoint: "1250" }), { durationS: 3 });
    assert.deepEqual(
      [walk.slot, walk.kind, walk.mode, walk.canBeSkill, walk.durationS, walk.role, walk.description],
      ["walk", "perpetual", "walk", false, null, "Walking, standing and getting back up", "Trained with Mjlab-VelStand-Rough-Backlash-MicroDuck, saved at iteration 1250."],
    );
    assert.equal(walk.metadata.checkpoint, "1250");

    const left = withMetadata(official("ball_kick_left.onnx"), { task_id: "Mjlab-BallKickLeft-Flat-MicroDuck" });
    const kick = await shelf.add("kick.onnx", left);
    // The task trains a duck on feet, but the robot kicks with the same network on wheels: it is for either.
    assert.deepEqual([kick.slot, kick.mode, kick.durationS, kick.role, kick.canBeSkill], ["skill", null, 0.5, "Kick with the left foot", true]);
    // A length written in the file beats the table; one given by hand beats both.
    assert.equal((await shelf.add("kick.onnx", withMetadata(left, { duration_s: "0.8" }))).durationS, 0.8);
    assert.equal((await shelf.add("kick.onnx", withMetadata(left, { duration_s: "0.8" }), { durationS: 1.5 })).durationS, 1.5);
    assert.equal((await shelf.add("roll.onnx", withMetadata(official("ball_kick_left.onnx"), { task_id: "Mjlab-Roulade-Flat-MicroDuck" }))).durationS, 1);
    assert.equal((await shelf.add("unknown.onnx", official("ball_kick_left.onnx"))).durationS, 2);

    const crouch = await shelf.add("crouch.onnx", withMetadata(official("roller_crouch.onnx"), { task_id: "Mjlab-RollerCrouch-Flat-Backlash-MicroDuck" }));
    assert.deepEqual([crouch.slot, crouch.kind, crouch.mode, crouch.canBeSkill, crouch.name], ["groundPick", "episodic", "roller", false, "crouch"]);
    const seat = await shelf.add("seat.onnx", withMetadata(official("alpha_sitstand.onnx"), { task_id: "Mjlab-SitStand-Flat-MicroDuck" }));
    assert.deepEqual([seat.slot, seat.kind, seat.mode, seat.canBeSkill], ["sitstand", "scripted", null, false]);

    // Only the skills are installed. The kicks go to both ducks, as the stock kicks do; the roll only to the one it was trained on.
    assert.deepEqual((await shelf.installed("walk")).map((s) => s.entry.file), ["kick.onnx", "kick-2.onnx", "kick-3.onnx", "roll.onnx", "unknown.onnx"]);
    assert.deepEqual((await shelf.installed("roller")).map((s) => s.entry.file), ["kick.onnx", "kick-2.onnx", "kick-3.onnx", "unknown.onnx"]);
    // Saying which duck it is for narrows it down again.
    const feetOnly = await shelf.add("feet-kick.onnx", left, { mode: "walk" });
    assert.equal(feetOnly.mode, "walk");
    assert.equal((await shelf.installed("roller")).some((s) => s.entry.file === "feet-kick.onnx"), false);
    assert.equal((await shelf.installed("walk")).find((s) => s.entry.file === "roll.onnx")?.entry.chain, true);
  });

  test("refuses what is not a Microduck policy, in a sentence, and keeps nothing of it", async () => {
    const dataDir = freshDir("shelf");
    const shelf = new PolicyShelf({ dataDir });
    const kick = official("ball_kick_left.onnx");
    await refused(shelf.add("notes.onnx", new TextEncoder().encode("this is not a network")), /not an ONNX network, or it is damaged/);
    await refused(shelf.add("cut.onnx", kick.subarray(0, 5000)), /not an ONNX network, or it is damaged/);
    await refused(shelf.add("other-robot.onnx", identityOnnx(10)), /not shaped like a Microduck policy, which takes 61 numbers and gives 14, or takes 65 and gives 15/);
    await refused(shelf.add("huge.onnx", new Uint8Array(64 * 1024 * 1024 + 1)), /That file is 67 MB/);
    await refused(shelf.add("empty.onnx", new Uint8Array(0)), /empty/);
    await refused(shelf.add("model_4.pt", kick), /ends in \.onnx/);
    await refused(shelf.add("kick.onnx", kick, { durationS: 0 }), /0\.1 to 60 seconds/);
    await refused(shelf.add("kick.onnx", kick, { durationS: 90 }), /0\.1 to 60 seconds/);
    await refused(shelf.add("kick.onnx", kick, { durationS: "3" as unknown as number }), /0\.1 to 60 seconds/);
    await refused(shelf.add("kick.onnx", kick, { mode: "flying" as "walk" }), /feet or a duck on wheels/);
    assert.deepEqual((await shelf.list()).filter((p) => p.source === "mine"), []);
    assert.equal(fs.existsSync(path.join(dataDir, "policies")), false);
  });

  test("a network that cannot be saved is refused in a sentence too", async () => {
    const dataDir = freshDir("shelf");
    // Something is in the way of the shelf's folder.
    fs.writeFileSync(path.join(dataDir, "policies"), "not a folder");
    const shelf = new PolicyShelf({ dataDir });
    await refused(shelf.add("kick.onnx", official("ball_kick_left.onnx")), /could not be saved/);
    assert.deepEqual((await shelf.list()).filter((p) => p.source === "mine"), []);
    assert.deepEqual(fs.readdirSync(dataDir), ["policies"]);
  });

  test("keeps files under plain names inside its own folder, and never overwrites one", async () => {
    const dataDir = freshDir("shelf");
    const shelf = new PolicyShelf({ dataDir });
    const left = official("ball_kick_left.onnx");
    const right = official("ball_kick_right.onnx");
    assert.equal((await shelf.add("../../evil.onnx", left)).id, "mine/evil.onnx");
    // On a disk that ignores case (a Mac's) this is the same name again, so it gets a number.
    const again = await shelf.add("C:\\Users\\me\\Evil.ONNX", right);
    assert.match(again.id, /^mine\/Evil(-2)?\.onnx$/);
    assert.equal((await shelf.add("..onnx", left)).id, "mine/policy.onnx");
    const odd = await shelf.add("  über kick…  n°2 .onnx", left);
    assert.ok(isPlainFileName(odd.file) && odd.file.endsWith(".onnx"), odd.file);
    assert.deepEqual(fs.readdirSync(dataDir), ["policies"]);
    assert.equal(fs.readdirSync(path.join(dataDir, "policies")).length, 8, "four networks and their cards");

    assert.ok(sameBytes(await shelf.read("mine/evil.onnx"), left));
    assert.ok(sameBytes(await shelf.read(again.id), right));
    assert.ok(sameBytes(await shelf.read("official/velstand.onnx"), official("velstand.onnx")));
    for (const id of ["mine/../secrets.json", "mine/evil.onnx.json", "official/manifest.json", "mine/nope.onnx", "official/../../package.json", "theirs/evil.onnx", "mine/a/b.onnx", ""]) {
      await refused(shelf.read(id), /no policy with that id/);
    }

    await refused(shelf.remove("official/velstand.onnx"), /cannot be removed/);
    await refused(shelf.remove("mine/nope.onnx"), /no policy with that id/);
    await shelf.remove("mine/evil.onnx");
    await refused(shelf.remove("mine/evil.onnx"), /no policy with that id/);
    assert.deepEqual(fs.readdirSync(path.join(dataDir, "policies")).filter((name) => name.startsWith("evil.")), []);
    assert.equal((await shelf.list()).some((p) => p.id === "mine/evil.onnx"), false);
    assert.equal(fs.existsSync(path.join(PUBLIC_DIR, "policies/official/velstand.onnx")), true);
  });

  test("remembers across restarts, newest first, and adopts a network dropped into the folder", async () => {
    const dataDir = freshDir("shelf");
    const shelf = new PolicyShelf({ dataDir });
    const first = await shelf.add("first.onnx", official("ball_kick_left.onnx"), { name: "first", durationS: 1.2 });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await shelf.add("second.onnx", official("ball_kick_right.onnx"));
    const mine = (list: Awaited<ReturnType<PolicyShelf["list"]>>) => list.filter((p) => p.source === "mine");
    assert.deepEqual(mine(await shelf.list()), [second, first]);
    assert.deepEqual(mine(await new PolicyShelf({ dataDir }).list()), [second, first]);

    // By hand: one real network, one file that only looks like one.
    fs.writeFileSync(path.join(dataDir, "policies", "dropped.onnx"), official("ball_kick_left.onnx"));
    fs.writeFileSync(path.join(dataDir, "policies", "junk.onnx"), "not a network");
    const later = new PolicyShelf({ dataDir });
    const listed = mine(await later.list());
    assert.deepEqual(listed.map((p) => p.id), ["mine/dropped.onnx", "mine/second.onnx", "mine/first.onnx"]);
    assert.deepEqual([listed[0].name, listed[0].canBeSkill, listed[0].durationS], ["dropped", true, 2]);
    assert.equal(fs.existsSync(path.join(dataDir, "policies", "dropped.onnx.json")), true);
    assert.equal(fs.existsSync(path.join(dataDir, "policies", "junk.onnx")), true, "what is not a policy is left alone");
    assert.deepEqual((await later.installed("walk")).map((s) => s.entry.name), ["first", "second", "dropped"]);

    // A card somebody broke is written again from the network itself.
    fs.writeFileSync(path.join(dataDir, "policies", "first.onnx.json"), "{ not json");
    assert.deepEqual(mine(await new PolicyShelf({ dataDir }).list()).find((p) => p.file === "first.onnx")?.durationS, 2);
  });
});

describe("trying a retrained network in place of an official one", () => {
  // roller.onnx is the one official file that names its task, which tells the networks apart here.
  const SWIZZLE = "Mjlab-Velocity-Swizzle-MicroDuck";

  test("loadPolicySet runs the caller's network in the job it names, and the official ones elsewhere", async () => {
    const stock = await loadPolicySet(ORT, diskReader(), "walk");
    assert.equal(stock.networks.walk.metadata.task_id, undefined);
    await stock.dispose();

    const set = await loadPolicySet(ORT, diskReader(), "walk", [], { walk: official("roller.onnx") });
    assert.equal(set.networks.walk.metadata.task_id, SWIZZLE);
    assert.equal(set.networks.sitstand?.metadata.task_id, undefined);
    assert.equal(set.networks.groundPick?.metadata.task_id, undefined);
    assert.deepEqual(set.networks.skills.map((s) => s.name), ["kick_left", "kick_right"]);
    // The job keeps the official walk's tuning.
    assert.equal(set.tuning.actionScale, stock.tuning.actionScale);
    await set.dispose();
  });

  test("each job can be swapped, and getting up is only a job on wheels", async () => {
    const swizzle = official("roller.onnx");
    const feet = await loadPolicySet(ORT, diskReader(), "walk", [], { sitstand: swizzle, groundPick: swizzle, stand: swizzle });
    assert.deepEqual(
      [feet.networks.walk.metadata.task_id, feet.networks.sitstand?.metadata.task_id, feet.networks.groundPick?.metadata.task_id, feet.networks.stand],
      [undefined, SWIZZLE, SWIZZLE, undefined],
    );
    await feet.dispose();

    const wheels = await loadPolicySet(ORT, diskReader(), "roller", [], { stand: swizzle });
    assert.equal(wheels.networks.stand?.metadata.task_id, SWIZZLE);
    await wheels.dispose();
  });
});

// ── What the tasks are ──────────────────────────────────────────────────────

describe("the tasks of microduck_rl", () => {
  // The shapes the clone's src/mjlab_microduck/tasks/__init__.py registers tasks in.
  const REGISTRY = `
# VelStand — walking + fall recovery + body pose control in one policy.
register_mjlab_task(
    task_id="Mjlab-VelStand-Flat-MicroDuck",
    env_cfg=make_microduck_velstand_env_cfg(),
    runner_cls=MicroduckOnPolicyRunner,
)
register_mjlab_task(
    task_id="Mjlab-Velocity-Swizzle-MicroDuck",
    rl_cfg=MicroduckSwizzleRlCfg,
)
# register_mjlab_task(task_id="Mjlab-Retired-Flat-MicroDuck")
_BACKLASH_TASKS = (
    ("Mjlab-VelStand-Rough-Backlash-MicroDuck", make_microduck_velstand_env_cfg, {"rough": True}, MicroduckVelStandRlCfg, _BL_ALLCOLLISIONS),
    ("Mjlab-Velocity-Flat-Backlash-MicroDuck-Rollers", make_microduck_velocity_rollers_env_cfg, {}, MicroduckRollersRlCfg, _BL_ROLLERS),
    ("Mjlab-VelStand-Flat-MicroDuck", again, {}, X, Y),  # see Mjlab-Ghost-Flat-MicroDuck
)
for _task_id, _make_cfg, _kw, _rl_cfg, _robot_cfg in _BACKLASH_TASKS:
    register_mjlab_task(task_id=_task_id)
`;

  test("task ids are read from the registry, once each, comments left out", () => {
    assert.deepEqual(parseTaskIds(REGISTRY), [
      "Mjlab-VelStand-Flat-MicroDuck", "Mjlab-Velocity-Swizzle-MicroDuck",
      "Mjlab-VelStand-Rough-Backlash-MicroDuck", "Mjlab-Velocity-Flat-Backlash-MicroDuck-Rollers",
    ]);
    assert.deepEqual(parseTaskIds("print('nothing here')"), []);
  });

  test("a task id reads as what it teaches, for which duck, and which official file it makes", () => {
    const velstand = describeTask("Mjlab-VelStand-Rough-Backlash-MicroDuck");
    assert.deepEqual([velstand.label, velstand.mode, velstand.produces], ["Walking, standing and getting back up — rough ground, with gear play", "walk", "velstand.onnx"]);
    assert.match(velstand.about, /bumpy ground/);
    assert.match(velstand.about, /gear play/);
    assert.deepEqual([describeTask("Mjlab-Velocity-Swizzle-MicroDuck").mode, describeTask("Mjlab-Velocity-Swizzle-MicroDuck").produces], ["roller", "roller.onnx"]);
    // The two skating gaits are filed under Velocity in their ids, and are not the walk.
    assert.deepEqual([describeTask("Mjlab-Velocity-Flat-Backlash-MicroDuck-Rollers").mode, describeTask("Mjlab-Velocity-Flat-Backlash-MicroDuck-Rollers").produces], ["roller", null]);
    assert.deepEqual([describeTask("Mjlab-Velocity-Flat-MicroDuck").label, describeTask("Mjlab-Velocity-Flat-MicroDuck").mode], ["Walking", "walk"]);
    assert.deepEqual([familyOf("Mjlab-BallKickLeft-Flat-MicroDuck")?.slot, familyOf("Mjlab-BallKickLeft-Flat-MicroDuck")?.durationS], ["skill", 0.5]);
    assert.equal(familyOf("Mjlab-RollerCrouch-Flat-MicroDuck")?.slot, "groundPick");

    // A task this app has never heard of still gets a name, and no claims.
    const unknown = describeTask("Mjlab-MoonWalk-Rough-MicroDuck");
    assert.deepEqual([unknown.label, unknown.mode, unknown.produces], ["Moon Walk — rough ground", "walk", null]);
    assert.equal(familyOf("Mjlab-MoonWalk-Rough-MicroDuck"), null);
    assert.equal(familyOf("constructor"), null);
  });

  test("the table agrees with what the official set says about its own files", () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(PUBLIC_DIR, "policies/official/manifest.json"), "utf8")) as { policies: { file: string; training?: { task_id?: string } }[] };
    const trained = manifest.policies.filter((p) => p.training?.task_id);
    assert.ok(trained.length >= 2);
    for (const policy of trained) {
      // roller_stand_up.onnx is a copy of velstand.onnx under another name.
      if (policy.file !== "roller_stand_up.onnx") assert.equal(describeTask(policy.training!.task_id!).produces, policy.file);
    }
    assert.equal(describeTask(readOnnxMetadata(official("roller.onnx")).task_id).produces, "roller.onnx");
  });

  const CLONE = process.env.MICRODUCK_RL ?? path.join(os.homedir(), "Desktop", "microduck_rl");
  const cloned = fs.existsSync(path.join(CLONE, "src/mjlab_microduck/tasks/__init__.py"));

  test("the clone on this computer: every task it registers is found and described", { skip: cloned ? false : "microduck_rl is not cloned on this computer" }, async () => {
    const dataDir = freshDir("clone");
    const setup = await new Rl({ dataDir, repo: CLONE }).setup();
    assert.equal(setup.repoFound, true);
    assert.equal(setup.ready, false, "nothing is installed in a fresh data folder");
    const ids = setup.tasks.map((t) => t.id);
    assert.ok(ids.length >= 19, `${ids.length} tasks`);
    assert.equal(new Set(ids).size, ids.length);
    for (const task of setup.tasks) {
      assert.match(task.id, /^Mjlab-[A-Za-z0-9-]+$/);
      assert.ok(task.label.length > 3 && task.about.length > 20, task.id);
      assert.ok(task.mode === "walk" || task.mode === "roller", task.id);
    }
    const makes = (id: string): string | null | undefined => setup.tasks.find((t) => t.id === id)?.produces;
    assert.equal(makes("Mjlab-VelStand-Rough-Backlash-MicroDuck"), "velstand.onnx");
    assert.equal(makes("Mjlab-Velocity-Swizzle-MicroDuck"), "roller.onnx");
    assert.equal(makes("Mjlab-BallKickLeft-Flat-MicroDuck"), "ball_kick_left.onnx");
    assert.equal(makes("Mjlab-BallKick-Flat-MicroDuck"), "ball_kick_right.onnx");
    assert.deepEqual(fs.readdirSync(dataDir), [], "looking does not write");
  });
});

// ── Reading the trainer's output ────────────────────────────────────────────

describe("the trainer's output", () => {
  // One iteration as rsl_rl prints it, from a smoke run of Mjlab-BallKickLeft-Flat-MicroDuck (64 robots, on the processor).
  const BLOCK = [
    "################################################################################",
    "\x1b[1m                             Learning iteration 0/5                             \x1b[0m ",
    "",
    "                               Run name: ball_kick_left",
    "                            Total steps: 1536 ",
    "                       Steps per second: 304 ",
    "                        Collection time: 4.866s ",
    "                          Learning time: 0.173s ",
    "                        Mean value loss: 0.2604",
    "                    Mean surrogate loss: -0.0227",
    "                      Mean entropy loss: 21.2662",
    "                            Mean reward: -1.27",
    "                    Mean episode length: 19.81",
    "                        Mean action std: 1.00",
    "                 Episode_Reward/upright: 0.0350",
    "   Episode_Reward/ball_forward_velocity: 0.0033",
    "          Episode_Termination/fell_over: 0.9167",
    "--------------------------------------------------------------------------------",
    "                         Iteration time: 5.04s",
    "                           Time elapsed: 00:00:05",
    "                                    ETA: 00:00:20",
  ];

  test("an iteration block gives the iteration, the total and the mean reward, and nothing else", () => {
    const said = BLOCK.map((line) => parseTrainerLine(stripAnsi(line))).filter((x) => x !== null);
    assert.deepEqual(said, [{ iteration: 0, iterations: 5 }, { reward: -1.27 }]);
  });

  test("other lines that mention rewards or iterations are not progress", () => {
    for (const line of [
      "                  Mean extrinsic reward: 3.00",
      "                  Mean intrinsic reward: 0.10",
      "                            Mean reward: nan",
      "[INFO] Training with: device=cpu, seed=42, rank=0",
      "Module mujoco_warp._src.solver 2f1f5c6 load on device 'cpu' took 780.65 ms  (compiled)",
      "| Number of environments | 64    |",
    ]) assert.equal(parseTrainerLine(line), null, line);
    assert.deepEqual(parseTrainerLine("                 Learning iteration 2999/30000                  "), { iteration: 2999, iterations: 30000 });
    assert.deepEqual(parseTrainerLine("                            Mean reward: 12.50"), { reward: 12.5 });
  });

  test("colour and cursor codes are taken out", () => {
    assert.equal(stripAnsi(BLOCK[1]).trim(), "Learning iteration 0/5");
    assert.equal(stripAnsi("\x1b[32mInstalled\x1b[0m \x1b[1m124 packages\x1b[0m \x1b[2min 1.2s\x1b[0m"), "Installed 124 packages in 1.2s");
    assert.equal(stripAnsi("\x1b[2K\x1b[1A\x1b[?25lDownloading torch\x1b]8;;https://example.test\x07 (71.0MiB)\x1b]8;;\x07"), "Downloading torch (71.0MiB)");
  });
});

// ── Running jobs ────────────────────────────────────────────────────────────

/** Stands in for `uv`: what it does follows its arguments, and FAKE_UV for the ways a job can go. */
const FAKE_UV = `
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const mood = process.env.FAKE_UV ?? "";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const env = Object.fromEntries(["UV_PROJECT_ENVIRONMENT", "MICRODUCK_IN_HF_JOB", "WANDB_MODE", "WARP_CACHE_PATH", "PYTHONPYCACHEPREFIX", "GIT_OPTIONAL_LOCKS"].map((k) => [k, process.env[k]]));
fs.appendFileSync(process.env.FAKE_UV_CALLS, JSON.stringify({ args, cwd: process.cwd(), env }) + "\\n");

if (args[0] === "sync") {
  const python = path.join(process.env.UV_PROJECT_ENVIRONMENT, "bin", "python");
  fs.mkdirSync(path.dirname(python), { recursive: true });
  fs.writeFileSync(python, "#!/bin/sh\\nexit 0\\n", { mode: 0o755 });
  console.error("Using CPython 3.12.14 interpreter at: /opt/homebrew/opt/python@3.12/bin/python3.12");
  console.error("\\x1b[32mInstalled\\x1b[0m 124 packages in 1.2s");
} else if (args.includes("train")) {
  if (mood === "fail") {
    console.error("Traceback (most recent call last):");
    console.error("RuntimeError: the trainer was told to fail");
    process.exit(3);
  }
  const total = Number(process.env.FAKE_ITERATIONS ?? args[args.indexOf("--agent.max-iterations") + 1]);
  const dir = path.join("logs", "rsl_rl", "ball_kick_left", new Date().toISOString().replace(/[:.]/g, "-") + "_ball_kick_left");
  fs.mkdirSync(dir, { recursive: true });
  console.log("[INFO] Training with: device=cpu, seed=42, rank=0");
  console.log("[INFO] Logging experiment in directory: " + dir);
  if (mood === "hang") {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });
    console.log("grandchild " + child.pid);
    setInterval(() => {}, 1000);
    await new Promise(() => {});
  }
  if (mood === "chatter") {
    for (let i = 0; i < 200; i++) {
      console.log("Module mujoco_warp._src.solver " + i + " load on device 'cpu' took 0.75 ms  (cached)");
      await sleep(3);
    }
  }
  for (let it = 0; it < total; it++) {
    const head = "\\x1b[1m" + (" Learning iteration " + it + "/" + total + " ").padStart(52).padEnd(80) + "\\x1b[0m ";
    const lines = ["#".repeat(80), head, "", "Total steps:".padStart(40) + " " + (it + 1) * 1536 + " ", "Mean reward:".padStart(40) + " " + (-1.5 + it * 0.01).toFixed(2),
      "Mean episode length:".padStart(40) + " 19.81", "-".repeat(80), "ETA:".padStart(40) + " 00:00:20", ""];
    process.stdout.write(lines.join("\\n") + "\\n");
    if (it === 0 || it === total - 1) fs.writeFileSync(path.join(dir, "model_" + it + ".pt"), "checkpoint");
    if (mood !== "long") await sleep(15);
  }
} else if (args.some((arg) => arg.endsWith("export.py"))) {
  const out = args[args.indexOf("--onnx-file") + 1];
  if (mood !== "no-file") fs.writeFileSync(out, "onnx");
  console.log("Written " + out);
}
`;

describe("the job runner", () => {
  const TASK = "Mjlab-BallKickLeft-Flat-MicroDuck";
  const repo = path.join(TMP, "microduck_rl");
  const uv = path.join(TMP, "uv");
  const calls = path.join(TMP, "calls.jsonl");
  const called = (): { args: string[]; cwd: string; env: Record<string, string | undefined> }[] =>
    fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];

  before(() => {
    // A stand-in clone: the two files the app looks for.
    fs.mkdirSync(path.join(repo, "src/mjlab_microduck/tasks"), { recursive: true });
    fs.writeFileSync(path.join(repo, "pyproject.toml"), "[project]\nname = \"mjlab_microduck\"\n");
    fs.writeFileSync(path.join(repo, "src/mjlab_microduck/tasks/__init__.py"), `register_mjlab_task(task_id="${TASK}")\nregister_mjlab_task(task_id="Mjlab-VelStand-Flat-MicroDuck")\n`);
    fs.writeFileSync(path.join(TMP, "fake-uv.mjs"), FAKE_UV);
    fs.writeFileSync(uv, `#!/bin/sh\nexec '${process.execPath}' '${path.join(TMP, "fake-uv.mjs")}' "$@"\n`, { mode: 0o755 });
    process.env.FAKE_UV_CALLS = calls;
  });
  after(() => {
    delete process.env.FAKE_UV_CALLS;
    delete process.env.FAKE_UV;
    delete process.env.FAKE_ITERATIONS;
  });

  /** The job's last state, once it has stopped running; and how many times it was announced on the way. */
  function finished(rl: Rl): Promise<{ job: RlJob; events: number }> {
    return new Promise((resolve) => {
      let events = 0;
      const seen = (job: RlJob): void => {
        events++;
        if (job.state === "running") return;
        rl.off("job", seen);
        resolve({ job, events });
      };
      rl.on("job", seen);
    });
  }
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  async function until(what: () => boolean, ms = 4000): Promise<boolean> {
    for (const end = Date.now() + ms; Date.now() < end;) {
      if (what()) return true;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return what();
  }
  /** A runner whose environment is already installed. */
  async function installed(): Promise<{ rl: Rl; dataDir: string }> {
    const dataDir = freshDir("rl");
    const rl = new Rl({ dataDir, repo, uv });
    const done = finished(rl);
    rl.install();
    assert.equal((await done).job.state, "done");
    return { rl, dataDir };
  }
  const throwsRl = (work: () => unknown, says: RegExp): void => {
    assert.throws(work, (error: unknown) => {
      assert.ok(error instanceof RlError, `expected an RlError, got ${String(error)}`);
      assert.match(error.message, says);
      return true;
    });
  };

  test("says what is missing before anything is installed", async () => {
    const dataDir = freshDir("rl");
    const setup = await new Rl({ dataDir, repo, uv }).setup();
    assert.deepEqual([setup.repo, setup.repoFound, setup.uv, setup.ready], [repo, true, true, false]);
    assert.deepEqual(setup.tasks.map((t) => t.id), [TASK, "Mjlab-VelStand-Flat-MicroDuck"]);
    assert.deepEqual([setup.canTrainHere, setup.why], [capability().canTrainHere, capability().why]);
    assert.ok(setup.why.length > 40);
    assert.equal(setup.problems.length, 1);
    assert.match(setup.problems[0], capability().canTrainHere === "no" ? /Intel Macs/ : /not installed yet\. Press Install/);

    const nowhere = await new Rl({ dataDir, repo: path.join(TMP, "nowhere"), uv }).setup();
    assert.deepEqual([nowhere.repoFound, nowhere.ready, nowhere.tasks], [false, false, []]);
    assert.match(nowhere.problems[0], /microduck_rl folder was not found at .*nowhere/);
    const noUv = new Rl({ dataDir, repo, uv: path.join(TMP, "no-such-uv") });
    assert.equal((await noUv.setup()).uv, false);
    assert.match((await noUv.setup()).problems[0], /uv, the tool that installs the trainer, is not on this computer/);
    throwsRl(() => noUv.install(), /uv, the tool that installs and runs the trainer, is not on this computer/);
    throwsRl(() => new Rl({ dataDir, repo: path.join(TMP, "nowhere"), uv }).install(), /was not found/);
    assert.deepEqual(fs.readdirSync(dataDir), [], "none of this wrote anything");
  });

  test("refuses, in sentences, what it cannot do", async () => {
    const dataDir = freshDir("rl");
    const rl = new Rl({ dataDir, repo, uv });
    throwsRl(() => rl.smoke("Mjlab-Nope-Flat-MicroDuck"), /“Mjlab-Nope-Flat-MicroDuck” is not a task this copy of microduck_rl has/);
    throwsRl(() => rl.smoke(`${TASK}; rm -rf /`), /is not a task/);
    throwsRl(() => rl.smoke(TASK), /not installed yet\. Press Install first/);
    throwsRl(() => rl.cloudCommand("--hf-jobs"), /is not a task/);
    throwsRl(() => rl.exportOnnx(path.join(TMP, "calls.jsonl")), /not a training run or checkpoint this app knows/);
    throwsRl(() => rl.exportOnnx("/etc"), /not a training run or checkpoint this app knows/);
    if (capability().canTrainHere !== "yes") throwsRl(() => rl.train(TASK), /NVIDIA|Intel Macs/);
    rl.stop("no-such-job");
    assert.deepEqual(rl.jobs(), []);
    assert.deepEqual(await rl.runs(), []);
  });

  test("installs, runs a smoke test and exports its checkpoint, one job at a time", async () => {
    const callsBefore = called().length;
    const dataDir = freshDir("rl");
    const rl = new Rl({ dataDir, repo, uv });

    let done = finished(rl);
    const install = rl.install();
    assert.deepEqual([install.kind, install.task, install.state, install.endedAt, install.result], ["install", null, "running", null, null]);
    assert.equal(install.command, `cd ${dataDir}/rl && UV_PROJECT_ENVIRONMENT=${dataDir}/rl-venv uv sync --frozen --project ${repo}`);
    throwsRl(() => rl.install(), /The installation is still running\. Wait for it to finish, or stop it first/);
    const installedJob = (await done).job;
    assert.deepEqual([installedJob.state, installedJob.result, installedJob.error], ["done", path.join(dataDir, "rl-venv"), null]);
    assert.deepEqual(installedJob.log, ["Using CPython 3.12.14 interpreter at: /opt/homebrew/opt/python@3.12/bin/python3.12", "Installed 124 packages in 1.2s"]);
    assert.equal((await rl.setup()).ready, true);
    assert.deepEqual((await rl.setup()).problems, capability().canTrainHere === "no" ? [capability().why] : []);

    done = finished(rl);
    const smoke = rl.smoke(TASK);
    assert.deepEqual([smoke.kind, smoke.task, smoke.state, smoke.iteration, smoke.iterations], ["smoke", TASK, "running", null, SMOKE.iterations]);
    throwsRl(() => rl.smoke(TASK), /A smoke test is still running/);
    throwsRl(() => rl.exportOnnx(dataDir), /not a training run/);
    const ran = await done;
    assert.deepEqual([ran.job.state, ran.job.iteration, ran.job.iterations, ran.job.reward, ran.job.error], ["done", 4, 5, -1.46, null]);
    assert.deepEqual(ran.job.history, [0, 1, 2, 3, 4].map((iteration) => ({ iteration, reward: Number((-1.5 + iteration * 0.01).toFixed(2)) })));
    assert.ok(ran.events >= 3, `${ran.events} announcements: the start, the iterations, the end`);
    assert.ok(ran.job.log.some((line) => line.trim() === "Learning iteration 4/5"));
    assert.ok(ran.job.log.every((line) => !line.includes("\x1b") && line.trim() !== ""), "no colour codes, no blank lines");
    assert.equal(path.dirname(ran.job.result!), path.join(dataDir, "rl", "logs", "rsl_rl", "ball_kick_left"));
    assert.ok(Date.parse(ran.job.endedAt!) >= Date.parse(ran.job.startedAt));

    const runs = await rl.runs();
    assert.deepEqual(runs.map((r) => [r.path, r.task, r.checkpoints.map((file) => path.basename(file))]), [[ran.job.result, TASK, ["model_0.pt", "model_4.pt"]]]);

    done = finished(rl);
    const exporting = rl.exportOnnx(runs[0].path);
    assert.deepEqual([exporting.kind, exporting.task], ["export", TASK]);
    const exported = (await done).job;
    assert.equal(exported.state, "done");
    assert.equal(exported.result, path.join(dataDir, "rl", "exports", `${path.basename(runs[0].path)}-4.onnx`));
    assert.equal(fs.readFileSync(exported.result!, "utf8"), "onnx");
    // One checkpoint can be named too; and an exporter that writes nothing is a failure.
    done = finished(rl);
    rl.exportOnnx(runs[0].checkpoints[0]);
    assert.match((await done).job.result!, /-0\.onnx$/);
    process.env.FAKE_UV = "no-file";
    try {
      done = finished(rl);
      rl.exportOnnx(runs[0].path);
      const empty = (await done).job;
      assert.deepEqual([empty.state, empty.result], ["failed", null]);
      assert.match(empty.error!, /finished without writing a file/);
    } finally {
      delete process.env.FAKE_UV;
    }

    // What was actually run: argument by argument, from the data folder, with the clone only named.
    const ours = called().slice(callsBefore);
    assert.deepEqual(ours.map((call) => call.args.join(" ")), [
      `sync --frozen --project ${repo}`,
      `run --frozen --project ${repo} train ${TASK} --env.scene.num-envs ${SMOKE.envs} --agent.max-iterations ${SMOKE.iterations} --agent.logger tensorboard${capability().canTrainHere === "yes" ? "" : " --gpu-ids None"}`,
      ...[4, 0, 4].map((n) => `run --frozen --project ${repo} python ${repo}/scripts/export.py ${TASK} --checkpoint-file ${path.relative(path.join(dataDir, "rl"), runs[0].path)}/model_${n}.pt --num-envs 1 --onnx-file ${dataDir}/rl/exports/${path.basename(runs[0].path)}-${n}.onnx`),
    ]);
    for (const call of ours) {
      assert.equal(fs.realpathSync(call.cwd), fs.realpathSync(path.join(dataDir, "rl")));
      assert.deepEqual(call.env, {
        UV_PROJECT_ENVIRONMENT: path.join(dataDir, "rl-venv"),
        // Every job runs with the cloud switch disarmed and Weights & Biases off.
        MICRODUCK_IN_HF_JOB: "1",
        WANDB_MODE: "disabled",
        WARP_CACHE_PATH: path.join(dataDir, "rl", "warp-cache"),
        PYTHONPYCACHEPREFIX: path.join(dataDir, "rl", "pycache"),
        GIT_OPTIONAL_LOCKS: "0",
      });
    }
    assert.deepEqual(fs.readdirSync(repo).sort(), ["pyproject.toml", "src"], "the clone was only read");

    // Newest first, and still there after a restart.
    assert.deepEqual(rl.jobs().map((job) => [job.kind, job.state]), [["export", "failed"], ["export", "done"], ["export", "done"], ["smoke", "done"], ["install", "done"]]);
    assert.deepEqual(new Rl({ dataDir, repo, uv }).jobs(), rl.jobs());
  });

  test("the cloud command is only text", async () => {
    const callsBefore = called().length;
    const rl = new Rl({ dataDir: freshDir("rl"), repo, uv });
    const cloud = rl.cloudCommand(TASK);
    assert.equal(cloud.command, `cd ${repo} && uv run train ${TASK} --env.scene.num-envs 4096 --agent.max-iterations 1000 --hf-jobs --flavor l4x1 --timeout 12h`);
    assert.match(rl.cloudCommand("Mjlab-VelStand-Flat-MicroDuck").command, /--agent\.max-iterations 4000 --hf-jobs/);
    assert.ok(cloud.notes.length >= 5);
    assert.match(cloud.notes.join("\n"), /never starts a cloud job/);
    assert.match(cloud.notes.join("\n"), /costs money/);
    assert.match(cloud.notes.join("\n"), /uploads a copy of your microduck_rl folder/);
    assert.deepEqual(rl.jobs(), []);
    assert.equal(called().length, callsBefore, "nothing was run");
  });

  test("stop ends the job and everything it started", async () => {
    const { rl } = await installed();
    process.env.FAKE_UV = "hang";
    try {
      const done = finished(rl);
      const job = rl.smoke(TASK);
      let grandchild = 0;
      assert.ok(await until(() => {
        grandchild = Number(rl.jobs()[0].log.find((line) => line.startsWith("grandchild "))?.split(" ")[1] ?? 0);
        return grandchild > 0;
      }), "the trainer started");
      assert.ok(alive(grandchild));
      rl.stop(job.id);
      rl.stop(job.id);
      const stopped = (await done).job;
      assert.deepEqual([stopped.id, stopped.state, stopped.error, stopped.result], [job.id, "stopped", null, null]);
      assert.ok(stopped.endedAt);
      assert.ok(await until(() => !alive(grandchild)), "the process the trainer started is gone too");
    } finally {
      delete process.env.FAKE_UV;
    }
    // The runner is free again.
    const next = finished(rl);
    rl.smoke(TASK);
    assert.equal((await next).job.state, "done");
  });

  test("a job that fails says so, and keeps the trainer's last words", async () => {
    const { rl } = await installed();
    process.env.FAKE_UV = "fail";
    try {
      const done = finished(rl);
      rl.smoke(TASK);
      const failed = (await done).job;
      assert.deepEqual([failed.state, failed.result, failed.iteration], ["failed", null, null]);
      assert.equal(failed.error, "It stopped with an error (code 3). The last lines of the log say what went wrong.");
      assert.deepEqual(failed.log.slice(-2), ["Traceback (most recent call last):", "RuntimeError: the trainer was told to fail"]);
    } finally {
      delete process.env.FAKE_UV;
    }
  });

  test("a long run keeps a bounded log and an evenly thinned curve", async () => {
    const { rl } = await installed();
    process.env.FAKE_UV = "long";
    process.env.FAKE_ITERATIONS = "1200";
    try {
      const done = finished(rl);
      rl.smoke(TASK);
      const { job } = await done;
      assert.deepEqual([job.state, job.iteration, job.iterations, job.reward], ["done", 1199, 1200, 10.49]);
      assert.equal(job.log.length, LOG_LINES);
      assert.ok(job.history.length > HISTORY_POINTS / 2 && job.history.length <= HISTORY_POINTS, `${job.history.length} points`);
      const steps = new Set(job.history.slice(1).map((point, i) => point.iteration - job.history[i].iteration));
      assert.deepEqual([job.history[0].iteration, [...steps]], [0, [4]], "every fourth iteration, from the first");
      assert.equal(job.history.at(-1)!.reward, Number((-1.5 + job.history.at(-1)!.iteration * 0.01).toFixed(2)));
    } finally {
      delete process.env.FAKE_UV;
      delete process.env.FAKE_ITERATIONS;
    }
  });

  test("chatter is passed on a few times a second, not line by line", async () => {
    const { rl } = await installed();
    process.env.FAKE_UV = "chatter";
    try {
      const done = finished(rl);
      rl.smoke(TASK);
      const { job, events } = await done;
      assert.equal(job.state, "done");
      assert.ok(job.log.some((line) => line.startsWith("Module mujoco_warp._src.solver 199 ")), "the last line of the chatter arrived");
      assert.ok(events < 40, `${events} announcements for 200 separate lines and 5 iterations`);
    } finally {
      delete process.env.FAKE_UV;
    }
  });

  test("a job cut off when the app closed is cleaned up at the next start", async () => {
    const dataDir = freshDir("rl");
    const idle = "setInterval(() => {}, 1000)";
    // Left behind by the app: its command line names the clone. And a bystander that has nothing to do with it.
    const orphan = spawn(process.execPath, ["-e", idle, "--", "--project", repo], { detached: true, stdio: "ignore" });
    const bystander = spawn(process.execPath, ["-e", idle], { detached: true, stdio: "ignore" });
    orphan.unref();
    bystander.unref();
    try {
      const job = { id: "a1b2c3d4", kind: "smoke", task: TASK, state: "running", command: "uv run train", startedAt: new Date().toISOString(), endedAt: null, iteration: 2, iterations: 5, reward: -1.2, history: [], log: ["…"], result: null, error: null };
      fs.mkdirSync(path.join(dataDir, "rl"), { recursive: true });
      const remember = (pid: number): void => fs.writeFileSync(path.join(dataDir, "rl", "jobs.json"), JSON.stringify({ jobs: [job], pid }));

      remember(bystander.pid!);
      assert.deepEqual(new Rl({ dataDir, repo, uv }).jobs().map((j) => [j.id, j.state, j.error]), [["a1b2c3d4", "stopped", "The app closed while this was running, so it was stopped."]]);
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.ok(alive(bystander.pid!), "a process that is not the app's is left alone, whatever the file says");

      remember(orphan.pid!);
      const rl = new Rl({ dataDir, repo, uv });
      assert.equal(rl.jobs()[0].state, "stopped");
      assert.ok(await until(() => !alive(orphan.pid!)), "what was left of the job is gone");
      assert.ok(rl.jobs()[0].endedAt);
    } finally {
      for (const child of [orphan, bystander]) {
        try {
          process.kill(child.pid!, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    }
  });
});
