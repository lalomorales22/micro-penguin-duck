// Networks that come from somewhere else (a repo on Hugging Face, with a
// manifest beside the file): what the shelf makes of one (server/train/
// policies.ts), how each is tried on a simulated duck on its way in
// (server/train/trial.ts), and the settings that go with a skill when it is
// sent to a duck (server/robot/brains.ts).
//
// The sample networks are the official set's own files, used out of their
// usual jobs where that makes a result easy to tell: the walking network held
// as a "pose" walks while it is fed a speed and stands while it is fed zeros.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { parseManifest, type PolicyEntry } from "../shared/robot/manifest.ts";
import { PUBLIC_DIR } from "../shared/sim/node.ts";
import { BrainProblem, skillSettings } from "../server/robot/brains.ts";
import { jobOf, PolicyShelf, ShelfError, slotJob, type Origin, type PolicyHint } from "../server/train/policies.ts";
import { tryOut, type Candidate } from "../server/train/trial.ts";
import { manifest } from "./fake-hub.ts";
import { makeDuck, run } from "./helpers.ts";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "mpd-brains-"));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const freshDir = (name: string): string => fs.mkdtempSync(path.join(TMP, `${name}-`));
const official = (file: string): Uint8Array => new Uint8Array(fs.readFileSync(path.join(PUBLIC_DIR, "policies/official", file)));
const fixture = (file: string): Uint8Array => new Uint8Array(fs.readFileSync(path.join(import.meta.dirname, "fixtures/networks", file)));
/** What a manifest with these fields says about its network, as the app reads it. */
const entry = (fields: Record<string, unknown> = {}): PolicyEntry => parseManifest(JSON.parse(manifest(fields))).policies[0];
const cardOf = (dataDir: string, file: string): { manifest: Record<string, unknown> } & Record<string, unknown> =>
  JSON.parse(fs.readFileSync(path.join(dataDir, "policies", `${file}.json`), "utf8"));

const kick = official("ball_kick_left.onnx");
const walk = official("velstand.onnx");
const ORIGIN: Origin = { repo: "tester/microduck-hop", revision: "0123456789abcdef0123456789abcdef01234567", path: "policy.onnx", license: "apache-2.0" };

async function refused(work: Promise<unknown>, says: RegExp): Promise<void> {
  await assert.rejects(work, (error: unknown) => {
    assert.ok(error instanceof ShelfError, `expected a ShelfError, got ${String(error)}`);
    assert.match(error.message, says);
    return true;
  });
}

// ── What a manifest makes of a network ──────────────────────────────────────

describe("a network that comes with a manifest", () => {
  test("takes its name, its length and its settings from the manifest, and says where it came from", async () => {
    const dataDir = freshDir("shelf");
    const shelf = new PolicyShelf({ dataDir });
    const said = entry({ name: "Happy Hop", description: "  Hops once,\n then stands.  ", duration_s: 1.6, chain: true, action_scale: 0.8, unwind_s: 0.4, entry_pose: "seated", command: { encoding: "constant", idle: [0, 0, 0.1] } });
    const hop = await shelf.add("microduck-hop.onnx", kick, { entry: said, job: "skill", suggestName: said.name, layout: "legacy", origin: ORIGIN });
    assert.deepEqual(
      [hop.name, hop.file, hop.slot, hop.kind, hop.durationS, hop.description, hop.role, hop.mode],
      ["happy_hop", "microduck-hop.onnx", "skill", "episodic", 1.6, "Hops once, then stands.", "A skill you added", null],
    );
    assert.deepEqual(hop.run, { command: [0, 0, 0], unwind: [0, 0, 0.1], unwindS: 0.4, chain: true, actionScale: 0.8, entryPose: "seated" });
    assert.deepEqual(hop.origin, ORIGIN);
    assert.deepEqual([hop.memory, hop.holds, hop.canBeSkill, hop.trial], [false, false, true, null]);

    // What it was told is on the card as a manifest of its own, the file a policy repo carries.
    const card = cardOf(dataDir, hop.file);
    assert.deepEqual(card.origin, ORIGIN);
    assert.deepEqual(
      [card.manifest.name, card.manifest.kind, card.manifest.duration_s, card.manifest.chain, card.manifest.action_scale, card.manifest.unwind_s, card.manifest.entry_pose],
      ["happy_hop", "episodic", 1.6, true, 0.8, 0.4, "seated"],
    );
    // And it comes back the same after a restart.
    assert.deepEqual((await new PolicyShelf({ dataDir }).list()).at(-1), hop);

    // A length the manifest leaves out is the one the person gave; with neither, a guess that is said to be one.
    const given = await shelf.add("wave.onnx", kick, { entry: entry({ name: "wave" }), job: "skill", suggestName: "wave", durationS: 2.5 });
    assert.equal(given.durationS, 2.5);
    assert.equal((await shelf.add("shrug.onnx", kick, { entry: entry({ name: "shrug" }), job: "skill", suggestName: "shrug" })).durationS, 2);
  });

  test("a name that came with the file never takes over a skill that is already there", async () => {
    const shelf = new PolicyShelf({ dataDir: freshDir("shelf") });
    const said = entry({ name: "hop", duration_s: 0.5 });
    const names: string[] = [];
    for (let n = 0; n < 3; n++) names.push((await shelf.add("microduck-hop.onnx", kick, { entry: said, suggestName: said.name })).name);
    assert.deepEqual(names, ["hop", "hop_2", "hop_3"]);
    assert.deepEqual((await shelf.list()).filter((p) => p.source === "mine").map((p) => p.file).sort(), ["microduck-hop-2.onnx", "microduck-hop-3.onnx", "microduck-hop.onnx"]);
    // Not the duck's own kick either, and not a name the control loop answers itself.
    assert.equal((await shelf.add("a.onnx", kick, { entry: entry({ name: "kick_left", duration_s: 0.5 }), suggestName: "kick_left" })).name, "kick_left_2");
    assert.equal((await shelf.add("b.onnx", kick, { entry: entry({ name: "sit", duration_s: 0.5 }), suggestName: "sit" })).name, "sit_2");
    // A name that is not one a remote can send is tidied; one with nothing usable in it falls back to the file's.
    assert.equal((await shelf.add("c.onnx", kick, { suggestName: "Moon Walk!!", durationS: 1 })).name, "moon_walk");
    assert.equal((await shelf.add("dance.onnx", kick, { suggestName: "!!!", durationS: 1 })).name, "dance");
  });

  test("the manifest decides the job: a gait, the sit-stand, the pick", async () => {
    // The robot's own reading of a manifest (docs/policy-manifest.md in pollen-robotics/microduck).
    assert.equal(jobOf(entry({ duration_s: 0.5 })), "skill");
    assert.equal(jobOf(entry({ slot: "kick_left", duration_s: 0.5 })), "skill");
    assert.equal(jobOf(entry({ kind: "perpetual", slot: "walk" })), "walk");
    assert.equal(jobOf(entry({ kind: "perpetual", slot: "stand" })), "stand");
    assert.equal(jobOf(entry({ kind: "perpetual" })), "walk");
    assert.equal(jobOf(entry({ kind: "perpetual", unwind_s: 2 })), "pose");
    assert.equal(jobOf(entry({ kind: "scripted", command: { encoding: "posture_flag", sit: 1, stand: 0 } })), "sitstand");
    assert.equal(jobOf(entry({ command: { encoding: "phase", period_s: 2.2 } })), "groundPick");
    assert.equal(jobOf(entry({ slot: "ground_pick" })), "groundPick");
    assert.deepEqual([slotJob("Ground-Pick"), slotJob("sitstand"), slotJob("roulade"), slotJob(""), slotJob(undefined)], ["groundPick", "sitstand", null, null, null]);

    const dataDir = freshDir("shelf");
    const shelf = new PolicyShelf({ dataDir });
    const stroll = await shelf.add("stroll.onnx", walk, { entry: entry({ name: "stroll", kind: "perpetual", slot: "walk", description: "A slow walk." }), suggestName: "stroll" });
    assert.deepEqual(
      [stroll.name, stroll.slot, stroll.mode, stroll.role, stroll.kind, stroll.canBeSkill, stroll.durationS, stroll.run, stroll.holds, stroll.description],
      ["stroll", "walk", "walk", "A walking gait", "perpetual", false, null, null, false, "A slow walk."],
    );
    assert.equal(cardOf(dataDir, "stroll.onnx").manifest.slot, "walk");
    assert.deepEqual(await shelf.installed("walk"), [], "a gait is not a button on Play");
    assert.equal((await shelf.installable(stroll.id)).skill, null);

    // A gait is for one kind of duck: feet unless something says wheels.
    const glide = await shelf.add("glide.onnx", walk, { entry: entry({ kind: "perpetual", slot: "walk" }), mode: "roller" });
    assert.deepEqual([glide.mode, glide.role], ["roller", "A skating gait"]);

    const sit = await shelf.add("sit.onnx", official("alpha_sitstand.onnx"), { entry: entry({ kind: "scripted", command: { encoding: "posture_flag", sit: 1, stand: 0 } }) });
    assert.deepEqual([sit.slot, sit.mode, sit.role, sit.canBeSkill], ["sitstand", null, "Sitting down and standing up", false]);
    const peck = await shelf.add("peck.onnx", official("alpha_ground_pick.onnx"), { entry: entry({ slot: "ground_pick", command: { encoding: "phase", period_s: 2.2, end_phase: 0.7 } }) });
    assert.deepEqual([peck.slot, peck.mode, peck.role, peck.canBeSkill], ["groundPick", "walk", "Bowing down to the floor (the pick)", false]);

    // A network the duck has to drive with a clock cannot be made a button by saying so.
    const before = fs.readdirSync(path.join(dataDir, "policies")).length;
    await refused(shelf.add("clock.onnx", kick, { entry: entry({ command: { encoding: "phase" } }), job: "skill", durationS: 1 }), /drive it with a clock or a flag, so it cannot be a skill of its own/);
    await refused(shelf.add("x.onnx", kick, { job: "juggle" as PolicyHint["job"] }), /not a job a network can do/);
    await refused(shelf.add("x.onnx", kick, { job: "pose", command: [1, 2] as unknown as [number, number, number] }), /A command is three numbers/);
    await refused(shelf.add("x.onnx", kick, { job: "pose", command: [1, 0, 99] }), /A command is three numbers/);
    await refused(shelf.add("x.onnx", kick, { job: "pose", unwindS: 60 }), /eased back for 0 to 10 seconds/);
    assert.equal(fs.readdirSync(path.join(dataDir, "policies")).length, before, "nothing of a refused network is kept");
  });

  test("a held pose is a skill with a time and a command of its own", async () => {
    const dataDir = freshDir("shelf");
    const shelf = new PolicyShelf({ dataDir });
    const said = entry({ name: "Stride", kind: "perpetual", duration_s: null, command: { encoding: "constant", idle: [0, 0, 0], twist: ["speed ahead", "unused", "unused"] } });
    // The walking network stands in for a pose: held with a speed it walks, held with zeros it stands.
    const going = await shelf.add("microduck-stride.onnx", walk, { entry: said, job: "pose", suggestName: said.name, durationS: 3, command: [0.3, 0, 0], origin: ORIGIN });
    assert.deepEqual(
      [going.name, going.slot, going.kind, going.holds, going.canBeSkill, going.durationS, going.role, going.mode],
      ["stride", "skill", "perpetual", true, true, 3, "A pose it holds", null],
    );
    assert.deepEqual(going.run, { command: [0.3, 0, 0], unwind: [0, 0, 0], unwindS: 1.5, chain: false, actionScale: null, entryPose: "standing" });
    const card = cardOf(dataDir, going.file).manifest;
    assert.deepEqual([card.kind, card.duration_s, card.unwind_s, (card.command as { active?: number[] }).active], ["perpetual", 3, 1.5, [0.3, 0, 0]]);

    // One network can be shelved again to hold something else; with no time given it is held five seconds.
    const still = await shelf.add("microduck-stride.onnx", walk, { entry: said, job: "pose", suggestName: said.name, command: [0, 0, 0] });
    assert.deepEqual([still.name, still.file, still.durationS, still.run?.command], ["stride_2", "microduck-stride-2.onnx", 5, [0, 0, 0]]);
    // Its own way back out, when its manifest gives one, and the person's when they give another.
    const eased = await shelf.add("eased.onnx", walk, { entry: entry({ kind: "perpetual", unwind_s: 3, command: { encoding: "constant", idle: [0, 0, 0], active: [0, 0, 0.5] } }) });
    assert.deepEqual([eased.name, eased.holds, eased.run?.unwindS, eased.run?.command], ["eased", true, 3, [0, 0, 0.5]]);
    assert.equal((await shelf.add("quick.onnx", walk, { entry: entry({ kind: "perpetual", unwind_s: 3 }), job: "pose", unwindS: 0.5 })).run?.unwindS, 0.5);

    // On the simulated duck: pressed by name, held for its time with its command, then eased back and handed over.
    const skills = (await shelf.installed("walk")).filter((s) => s.entry.name.startsWith("stride"));
    // Zeros are what a skill is fed anyway, so they are not written down.
    assert.deepEqual(skills.map((s) => [s.entry.name, s.entry.durationS, s.entry.command.active]), [["stride", 3, [0.3, 0, 0]], ["stride_2", 5, undefined]]);
    const duck = await makeDuck("feet", { skills });
    try {
      await run(duck, 1.5);
      let from = duck.pose();
      assert.deepEqual(duck.brain.do("stride"), { ok: true, did: "stride" });
      await run(duck, 2.9);
      assert.equal(duck.brain.state.driving, "stride", "still holding just before its time is up");
      await run(duck, 0.1 + 1.5 + 1);
      assert.equal(duck.brain.state.driving, "walk", "handed back after the hold and the way back");
      assert.equal(duck.brain.state.fallen, false);
      const walked = Math.hypot(duck.pose().x - from.x, duck.pose().y - from.y);
      // The official walk is a slow one: asked for 0.3 m/s it does about half of that.
      assert.ok(walked > 0.2, `held with a speed of 0.3 m/s for 3 s it went ${(walked * 100).toFixed(0)} cm`);

      from = duck.pose();
      assert.deepEqual(duck.brain.do("stride_2"), { ok: true, did: "stride_2" });
      await run(duck, 4.9);
      assert.equal(duck.brain.state.driving, "stride_2");
      await run(duck, 0.1 + 1.5 + 1);
      assert.equal(duck.brain.state.driving, "walk");
      const drifted = Math.hypot(duck.pose().x - from.x, duck.pose().y - from.y);
      assert.ok(drifted < 0.1, `held with zeros it stayed put (${(drifted * 100).toFixed(0)} cm)`);
    } finally {
      await duck.dispose();
    }
  });

  test("a manifest and a file of different families do not belong together", async () => {
    const dataDir = freshDir("shelf");
    const shelf = new PolicyShelf({ dataDir });
    await refused(
      shelf.add("x.onnx", kick, { entry: entry({ obs_len: 65, action_len: 15 }), layout: "mouth-v1" }),
      /Its manifest says the network takes 65 numbers in and 15 out, but the file takes 61 numbers in and 14 out\. The two do not belong together, so it was not added\./,
    );
    await refused(shelf.add("x.onnx", fixture("memory_mouth.onnx"), { layout: "legacy", durationS: 1 }), /takes 61 numbers in and 14 out, but the file takes 65 numbers in and 15 out/);
    assert.equal(fs.existsSync(path.join(dataDir, "policies", "x.onnx")), false);
    assert.equal((await shelf.add("x.onnx", kick, { layout: "legacy", durationS: 1 })).layout, "legacy");
  });

  test("a network with a memory is marked, and its manifest says so", async () => {
    const dataDir = freshDir("shelf");
    const shelf = new PolicyShelf({ dataDir });
    const hum = await shelf.add("hum.onnx", fixture("memory.onnx"), { durationS: 1 });
    assert.deepEqual([hum.memory, hum.layout, hum.obs, hum.actions, hum.canBeSkill], [true, "legacy", 61, 14, true]);
    // model_api 2 is how a robot is told to carry the memory from step to step.
    assert.equal(cardOf(dataDir, "hum.onnx").manifest.model_api, 2);
    assert.deepEqual(cardOf(dataDir, "hum.onnx").memory, { layers: 1, hidden: 2 });
    const mouth = await shelf.add("chat.onnx", fixture("memory_mouth.onnx"), { durationS: 1 });
    assert.deepEqual([mouth.memory, mouth.layout, cardOf(dataDir, "chat.onnx").manifest.model_api], [true, "mouth-v1", 3]);
    const plain = await shelf.add("kick.onnx", kick, { durationS: 0.5 });
    assert.deepEqual([plain.memory, cardOf(dataDir, "kick.onnx").manifest.model_api, cardOf(dataDir, "kick.onnx").memory], [false, 1, undefined]);
    // After a restart the shelf still knows, without opening the files again.
    assert.deepEqual((await new PolicyShelf({ dataDir }).list()).filter((p) => p.source === "mine").map((p) => [p.file, p.memory]).sort(), [["chat.onnx", true], ["hum.onnx", true], ["kick.onnx", false]]);

    // A network whose inputs are not the ones a Microduck runs is refused in a sentence.
    await refused(shelf.add("odd.onnx", fixture("memory_extra_input.onnx")), /That network's inputs and outputs are not ones a Microduck runs: .*4 inputs and 3 outputs/);
    await refused(shelf.add("odd.onnx", fixture("memory_other_names.onnx")), /That network's inputs and outputs are not ones a Microduck runs: .*no input called/);
  });

  test("what the try-out found is kept on the card; a card edited by hand shows nothing it should not", async () => {
    const dataDir = freshDir("shelf");
    const shelf = new PolicyShelf({ dataDir });
    const added = await shelf.add("kick.onnx", kick, { durationS: 0.5, origin: ORIGIN });
    const found = { at: "2026-12-24T10:00:00.000Z", went: "good" as const, text: "Tried 3 times in the simulator: it ended on its feet every time." };
    const tried = await shelf.tried(added.id, found);
    assert.deepEqual(tried, { ...added, trial: found });
    assert.deepEqual((await new PolicyShelf({ dataDir }).list()).at(-1), tried);
    assert.equal((await shelf.tried(added.id, { ...found, text: "x".repeat(900) })).trial?.text.length, 400);
    await refused(shelf.tried("official/velstand.onnx", found), /no policy with that id/);
    await refused(shelf.tried("mine/gone.onnx", found), /no policy with that id/);
    await refused(shelf.installable("official/velstand.onnx"), /no policy with that id/);

    // The card is a file anybody could edit: where it says the network came from is shown only in the shape the shelf writes.
    const file = path.join(dataDir, "policies", "kick.onnx.json");
    const card = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    fs.writeFileSync(file, JSON.stringify({ ...card, origin: { ...ORIGIN, repo: "javascript:alert(1)//x/y" }, trial: { at: "now", went: "splendid", text: "<b>trust me</b>" } }));
    const edited = (await new PolicyShelf({ dataDir }).list()).at(-1);
    assert.deepEqual([edited?.name, edited?.origin, edited?.trial], ["kick", null, null]);
    fs.writeFileSync(file, JSON.stringify({ ...card, origin: { ...ORIGIN, license: 7 }, trial: "fine" }));
    const again = (await new PolicyShelf({ dataDir }).list()).at(-1);
    assert.deepEqual([again?.origin, again?.trial], [{ ...ORIGIN, license: null }, null]);
  });
});

// ── The try-out ─────────────────────────────────────────────────────────────

describe("trying a network on a simulated duck", () => {
  let shelf: PolicyShelf;
  before(() => {
    shelf = new PolicyShelf({ dataDir: freshDir("trial") });
  });
  const candidate = async (file: string, bytes: Uint8Array, hint: PolicyHint): Promise<Candidate> => shelf.installable((await shelf.add(file, bytes, hint)).id);

  test("a skill is pressed a few times, and how each press ended is said", async (t) => {
    const mine = await candidate("kick.onnx", kick, { name: "my_kick", durationS: 0.5 });
    let breaths = 0;
    const result = await tryOut(mine, { breathe: async () => void breaths++ });
    t.diagnostic(result.text);
    assert.equal(result.went, "good");
    assert.match(result.text, /^Tried 3 times in the simulator: it ended on its feet every time\. Its joints turned up to \d+°/);
    assert.ok(breaths > 20, `the server got to breathe ${breaths} times`);
    assert.ok(Math.abs(Date.now() - Date.parse(result.at)) < 60_000);

    const once = await tryOut(mine, { runs: 1 });
    assert.match(once.text, /^Tried once in the simulator: it ended on its feet\. /);
    // A long skill is pressed fewer times, so a try-out never takes minutes.
    const long = await tryOut(await candidate("long.onnx", walk, { name: "long_stand", durationS: 30 }));
    assert.match(long.text, /^Tried once in the simulator: /);
  });

  test("a skill that does nothing is said to do nothing", async (t) => {
    // The walking network pressed as a skill with no speed asked: it stands there.
    const result = await tryOut(await candidate("idle.onnx", walk, { name: "idle", durationS: 2 }));
    t.diagnostic(result.text);
    assert.equal(result.went, "poor");
    assert.match(result.text, /^Tried 3 times in the simulator: it ended on its feet every time\. It hardly moved: no joint turned more than \d°\.$/);
  });

  test("a held pose is held with the numbers it was given", async (t) => {
    const said = entry({ name: "stride", kind: "perpetual", duration_s: null });
    const result = await tryOut(await candidate("stride.onnx", walk, { entry: said, job: "pose", suggestName: "stride", durationS: 3, command: [0.3, 0, 0] }), { runs: 1 });
    t.diagnostic(result.text);
    assert.equal(result.went, "good");
    const cm = Number(/and it ended up to (\d+) cm from where it began\.$/.exec(result.text)?.[1]);
    assert.ok(cm > 20, `fed a speed of 0.3 m/s for 3 s, the try-out saw it end ${cm} cm away`);
  });

  test("a gait is driven the way Play drives it: full stick ahead for five seconds, then stop", async (t) => {
    const stroll = await tryOut(await candidate("stroll.onnx", walk, { entry: entry({ kind: "perpetual", slot: "walk" }) }));
    t.diagnostic(stroll.text);
    assert.equal(stroll.went, "good");
    const speed = Number(/^Tried in the simulator at full stick \(0\.4 m\/s ahead\) for 5 seconds: it went (\d\.\d\d) m\/s and stayed on its feet\.$/.exec(stroll.text)?.[1]);
    // The official walk goes about half as fast as it is asked to; what counts here is that the try-out measured it.
    assert.ok(speed > 0.1 && speed < 0.4, `the official walk went ${speed} m/s`);

    // On wheels the stick asks for more, and the official skating network needs it: below about half stick it does not start.
    const glide = await tryOut(await candidate("glide.onnx", official("roller.onnx"), { entry: entry({ kind: "perpetual", slot: "walk" }), mode: "roller" }));
    t.diagnostic(glide.text);
    assert.equal(glide.went, "good");
    const rolled = Number(/^Tried in the simulator at full stick \(0\.6 m\/s ahead\) for 5 seconds: it went (\d\.\d\d) m\/s and stayed on its wheels\.$/.exec(glide.text)?.[1]);
    assert.ok(rolled > 0.05 && rolled < 0.6, `the official skates went ${rolled} m/s`);

    // A network that is no gait at all, taken for one: the try-out is where that shows.
    const wrong = await tryOut(await candidate("wrong.onnx", kick, { entry: entry({ kind: "perpetual", slot: "walk" }) }));
    t.diagnostic(wrong.text);
    assert.equal(wrong.went, "poor");
    assert.match(wrong.text, /it fell over|did not go anywhere|went backwards/);
  });

  test("a sit-stand sits down and stands back up; a pick bows and comes back", async (t) => {
    const sit = await tryOut(await candidate("sit.onnx", official("alpha_sitstand.onnx"), { job: "sitstand" }));
    t.diagnostic(sit.text);
    assert.deepEqual([sit.went, sit.text], ["good", "Tried in the simulator: it sat down and stood back up."]);
    const onWheels = await tryOut(await candidate("sit-wheels.onnx", official("alpha_sitstand.onnx"), { job: "sitstand", mode: "roller" }));
    assert.deepEqual([onWheels.went, onWheels.text], ["untried", "Not tried: a duck on wheels does not sit down in this app."]);

    const bow = await tryOut(await candidate("bow.onnx", official("alpha_ground_pick.onnx"), { job: "groundPick" }));
    t.diagnostic(bow.text);
    assert.equal(bow.went, "good");
    assert.match(bow.text, /^Tried in the simulator: it leaned \d+° and came back up\.$/);
    const crouch = await tryOut(await candidate("crouch.onnx", official("roller_crouch.onnx"), { job: "groundPick", mode: "roller" }));
    t.diagnostic(crouch.text);
    assert.match(crouch.text, /^Tried in the simulator: it sank to \d+ % of its height and /);

    assert.equal(crouch.went, "good");
  });

  test("what cannot be tried says so, and a try-out never throws", async () => {
    const up = await tryOut(await candidate("up.onnx", official("roller_stand_up.onnx"), { entry: entry({ kind: "perpetual", slot: "stand" }), mode: "roller" }));
    assert.deepEqual([up.went, up.text], ["untried", "Not tried: getting back up can only be tried after a fall."]);

    const mine = await candidate("k.onnx", kick, { name: "k", durationS: 0.5 });
    const junk = new Uint8Array([1, 2, 3, 4]);
    const broken = await tryOut({ ...mine, bytes: junk, skill: { entry: mine.skill!.entry, bytes: junk } });
    assert.equal(broken.went, "untried");
    assert.match(broken.text, /^It could not be tried in the simulator: /);
    const noLength = await tryOut({ ...mine, skill: null });
    assert.deepEqual([noLength.went, noLength.text], ["untried", "Not tried: it has no length, so it cannot be run as a skill."]);
  });
});

// ── What goes with a skill to a duck ────────────────────────────────────────

describe("a skill's settings on their way to a duck", () => {
  const PLAIN = { command: [0, 0, 0], unwind: [0, 0, 0], unwindS: 0, chain: false, actionScale: null, entryPose: "standing" };

  test("only what differs from the robot's defaults is sent, in the robot's own words", () => {
    // A robot refuses any field it does not know, and an older one knows fewer: a plain one-shot sends nothing extra.
    assert.deepEqual(skillSettings(null), {});
    assert.deepEqual(skillSettings(undefined), {});
    assert.deepEqual(skillSettings(PLAIN), {});
    assert.deepEqual(
      skillSettings({ command: [1, -1, 0], unwind: [0, 0, 0.1], unwindS: 1.5, chain: true, actionScale: 0.8, entryPose: "seated" }),
      { command: [1, -1, 0], unwind: [0, 0, 0.1], unwind_s: 1.5, chain: true, action_scale: 0.8, entry_pose: "seated" },
    );
    // A way back only means something with a time to do it in.
    assert.deepEqual(skillSettings({ ...PLAIN, unwind: [1, 0, 0] }), {});
    assert.deepEqual(skillSettings({ unwindS: 2 }), { unwind: [0, 0, 0], unwind_s: 2 });
    // What is sent is a copy: the shelf's record cannot be changed through it.
    const run = { ...PLAIN, command: [1, 0, 0] };
    (skillSettings(run).command as number[])[0] = 9;
    assert.deepEqual(run.command, [1, 0, 0]);
  });

  test("a setting the robot would refuse is refused here, in a sentence", () => {
    const refuses = (run: unknown, says: RegExp): void => {
      assert.throws(() => skillSettings(run), (error: unknown) => error instanceof BrainProblem && says.test(error.message), JSON.stringify(run));
    };
    refuses("fast", /settings could not be read/);
    refuses({ command: [1, 2] }, /command is three numbers/);
    refuses({ command: ["1", 0, 0] }, /command is three numbers/);
    refuses({ command: [Number.NaN, 0, 0] }, /command is three numbers/);
    refuses({ unwindS: -1 }, /eased back for up to 10 seconds/);
    refuses({ unwindS: 11 }, /eased back for up to 10 seconds/);
    refuses({ unwindS: 1, unwind: [0, 0] }, /way back is three numbers/);
    refuses({ actionScale: 0 }, /action scale/);
    refuses({ actionScale: 3 }, /action scale/);
    refuses({ actionScale: "1" }, /action scale/);
  });
});
