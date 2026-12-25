// Getting a network from the Hugging Face Hub (server/train/hub.ts): reading a
// repo out of what was typed, asking the Hub about it, and deciding what its
// network is from what its manifest says. The Hub here is a stand-in on this
// computer (tests/fake-hub.ts); nothing in this file touches the internet.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { decide, Hub, HubError, looksLikeRepo, mainNetwork, MAX_NETWORK, parseRepo, settledJob, whatItIs, whichFile, type HubAsk, type Plan } from "../server/train/hub.ts";
import { PUBLIC_DIR } from "../shared/sim/node.ts";
import { FAKE_SHA, manifest, startFakeHub, type FakeHub } from "./fake-hub.ts";

const official = (file: string): Uint8Array => new Uint8Array(fs.readFileSync(path.join(PUBLIC_DIR, "policies/official", file)));
const kick = official("ball_kick_left.onnx");
const refused = (pattern: RegExp) => (error: unknown): boolean => error instanceof HubError && pattern.test(error.message);

describe("reading a repo out of what was typed", () => {
  test("a name, a link, a link into a folder or to a file", () => {
    assert.deepEqual(parseRepo("joanfox/microduck-happy-hop"), { repo: "joanfox/microduck-happy-hop", revision: undefined, path: undefined });
    assert.deepEqual(parseRepo("  <https://huggingface.co/RemiFabre/microduck-flamingo-cycle>  "), { repo: "RemiFabre/microduck-flamingo-cycle", revision: undefined, path: undefined });
    assert.deepEqual(parseRepo("huggingface.co/a/b/tree/main"), { repo: "a/b", revision: undefined, path: undefined });
    assert.deepEqual(parseRepo("https://hf.co/a/b/tree/main/legacy/iteration-8749"), { repo: "a/b", revision: undefined, path: "legacy/iteration-8749" });
    assert.deepEqual(parseRepo("https://huggingface.co/a/b/blob/abc123/legacy/policy.onnx"), { repo: "a/b", revision: "abc123", path: "legacy/policy.onnx" });
    assert.deepEqual(parseRepo("https://huggingface.co/a/b/resolve/main/policy.onnx?download=true"), { repo: "a/b", revision: undefined, path: "policy.onnx" });
    // A link to the README or the manifest still says which folder is meant.
    assert.deepEqual(parseRepo("https://huggingface.co/a/b/blob/main/README.md"), { repo: "a/b", revision: undefined, path: undefined });
    assert.deepEqual(parseRepo("https://huggingface.co/a/b/blob/main/legacy/manifest.json"), { repo: "a/b", revision: undefined, path: "legacy" });
    // The robot's own tools spell it owner/name@revision:file.
    assert.deepEqual(parseRepo("a/b@v2:legacy/policy.onnx"), { repo: "a/b", revision: "v2", path: "legacy/policy.onnx" });
  });

  test("what is not a model repo is refused in a sentence", () => {
    assert.throws(() => parseRepo(""), refused(/Type a repo's name/));
    assert.throws(() => parseRepo("happy hop"), refused(/named owner\/name/));
    assert.throws(() => parseRepo("a/b/c"), refused(/named owner\/name/));
    assert.throws(() => parseRepo("https://huggingface.co/spaces/pollen-robotics/microduck-arena"), refused(/That is a Space/));
    assert.throws(() => parseRepo("https://huggingface.co/datasets/someone/clips"), refused(/dataset/));
    assert.throws(() => parseRepo("https://huggingface.co/joanfox"), refused(/not to one repo/));
    // A path may not climb out of the repo, and a version is one plain word.
    assert.throws(() => parseRepo("a/b:../../etc/passwd"), refused(/file this app cannot read/));
    assert.throws(() => parseRepo("https://huggingface.co/a/b/blob/main/..%2f..%2fsecret.onnx"), refused(/file this app cannot read/));
    assert.throws(() => parseRepo("https://huggingface.co/a/b/blob/main/%252e%252e/secret.onnx"), refused(/file this app cannot read/));
    // Dots a link spells out are folded away before anything is read from it: no path is left to climb with.
    assert.equal(parseRepo("https://huggingface.co/a/b/blob/main/%2e%2e/secret.onnx").path, undefined);
    assert.equal(parseRepo("https://huggingface.co/a/b/tree/main/legacy/../..").path, undefined);
    assert.throws(() => parseRepo("a/b@refs/pr/1"), refused(/named owner\/name|version this app cannot read/));
  });

  test("a line is a repo or words to look for", () => {
    for (const repo of ["a/b", "joanfox/microduck-happy-hop", "https://huggingface.co/a/b", "hf.co/a/b", "a/b@v2:legacy/policy.onnx"]) assert.equal(looksLikeRepo(repo), true, repo);
    for (const words of ["hop", "happy hop", "walk/run fast", ""]) assert.equal(looksLikeRepo(words), false, words);
  });
});

describe("the Hub, as the app asks it", () => {
  let fake: FakeHub;
  let hub: Hub;
  const big = new Uint8Array(MAX_NETWORK + 4096);

  before(async () => {
    fake = await startFakeHub([
      {
        id: "tester/microduck-hop", likes: 6, tags: ["onnx", "microduck", "license:apache-2.0"],
        files: { "README.md": "# hop", "manifest.json": manifest({ name: "hop", description: "  A short hop,\n then stand. ", duration_s: 0.5 }), "policy.onnx": kick, "media/clip~2.mp4": "x", "we ird/policy.onnx": kick },
      },
      { id: "tester/microduck-stroll", likes: 2, files: { "manifest.json": manifest({ name: "stroll", kind: "perpetual", slot: "walk" }), "policy.onnx": official("velstand.onnx") } },
      {
        id: "tester/microduck-many", likes: 1, tags: ["onnx", "microduck", "license:mit"],
        files: {
          "manifest.json": JSON.stringify({ schema_version: 1, policies: [{ file: "a.onnx", name: "first", kind: "episodic", duration_s: 1, description: "The first one." }, { file: "b.onnx", name: "second", kind: "perpetual", slot: "walk" }] }),
          "a.onnx": kick, "b.onnx": kick, "c.onnx": kick,
          "legacy/manifest.json": manifest({ name: "older", duration_s: 2 }), "legacy/policy.onnx": kick,
        },
      },
      { id: "tester/other-robot", files: { "manifest.json": manifest({ robot: { model: "spot" } }), "policy.onnx": kick } },
      { id: "tester/microduck-garbled", likes: 3, files: { "manifest.json": "{ not json", "policy.onnx": kick } },
      { id: "tester/microduck-big", files: { "policy.onnx": big } },
      { id: "tester/microduck-big-unsaid", files: { "policy.onnx": { bytes: big, chunked: true } } },
      { id: "tester/microduck-elsewhere", files: { "policy.onnx": { to: "http://localhost:9/stolen.onnx" } } },
      { id: "tester/microduck-loop", files: { "policy.onnx": { to: `/tester/microduck-loop/resolve/${FAKE_SHA}/policy.onnx` } } },
      { id: "tester/microduck-gated", gated: true, files: { "policy.onnx": kick } },
      { id: "tester/microduck-secret", private: true, files: { "policy.onnx": kick } },
    ]);
    hub = new Hub({ base: fake.url });
  });
  after(() => fake.close());

  test("looking at a repo: the commit, the licence, and the files that could be networks", async () => {
    const repo = await hub.look(parseRepo("tester/microduck-hop"));
    assert.equal(repo.repo, "tester/microduck-hop");
    assert.equal(repo.revision, FAKE_SHA);
    assert.equal(repo.license, "apache-2.0");
    assert.equal(repo.likes, 6);
    // A path this client would not ask for is not listed at all.
    assert.deepEqual(repo.networks, [{ path: "policy.onnx", bytes: kick.byteLength }]);
    assert.deepEqual(repo.manifests, ["manifest.json"]);

    const many = await hub.look({ repo: "tester/microduck-many" });
    assert.deepEqual(many.networks.map((n) => n.path), ["a.onnx", "b.onnx", "c.onnx", "legacy/policy.onnx"], "top-level files first");
    assert.equal(many.license, "mit");
    assert.equal((await hub.look({ repo: "tester/microduck-stroll" })).license, null);
  });

  test("a repo that is missing or private is said to be so, alike", async () => {
    await assert.rejects(hub.look({ repo: "tester/nothing-here" }), refused(/no public model repo called tester\/nothing-here.*never signs in/));
    await assert.rejects(hub.look({ repo: "tester/microduck-secret" }), refused(/no public model repo called tester\/microduck-secret/));
    await assert.rejects(new Hub({ base: "http://127.0.0.1:9" }).look({ repo: "tester/microduck-hop" }), refused(/could not be reached/));
    // A version that is not there is said to be that, not a missing repo.
    await assert.rejects(hub.look(parseRepo("tester/microduck-hop@v9")), refused(/tester\/microduck-hop has no version called v9/));
    assert.equal((await hub.look(parseRepo("https://huggingface.co/tester/microduck-hop/tree/main"))).revision, FAKE_SHA);
  });

  test("what a manifest says about its network", async () => {
    const repo = await hub.look({ repo: "tester/microduck-hop" });
    const said = await hub.said(repo, "policy.onnx");
    assert.ok(said);
    assert.equal(said.entry.name, "hop");
    assert.equal(said.named, true);
    assert.equal(said.entry.durationS, 0.5);
    assert.equal(said.statedKind, true);
    assert.equal(said.layout, "legacy");
    assert.equal(said.arena, null);
    assert.equal(settledJob(said), "skill");
    assert.equal(whatItIs(said), "One-shot skill, 0.5 s");
  });

  test("a set's manifest describes the files it names, a folder's its own network", async () => {
    const repo = await hub.look({ repo: "tester/microduck-many" });
    assert.equal((await hub.said(repo, "a.onnx"))?.entry.name, "first");
    assert.equal((await hub.said(repo, "b.onnx"))?.entry.slot, "walk");
    assert.equal(await hub.said(repo, "c.onnx"), null, "a file the set does not name is not described");
    assert.equal((await hub.said(repo, "legacy/policy.onnx"))?.entry.name, "older");
    assert.equal(mainNetwork(repo), null, "several networks and no policy.onnx at the top: someone has to choose");
    assert.equal(mainNetwork(repo, "legacy")?.path, "legacy/policy.onnx");

    const which = await whichFile(hub, repo);
    assert.deepEqual(which.files?.map((f) => [f.path, f.name, f.what]), [
      ["a.onnx", "first", "One-shot skill, 1 s"],
      ["b.onnx", "second", "A way of moving"],
      ["c.onnx", null, null],
      ["legacy/policy.onnx", "older", "One-shot skill, 2 s"],
    ]);
    assert.equal(which.own, false);
  });

  test("a manifest for another robot refuses the repo; one that cannot be read is as good as none", async () => {
    await assert.rejects(hub.said(await hub.look({ repo: "tester/other-robot" }), "policy.onnx"), refused(/Its manifest says: this policy is for another robot \("spot"\)/));
    assert.equal(await hub.said(await hub.look({ repo: "tester/microduck-garbled" }), "policy.onnx"), null);
  });

  test("a download follows the Hub's own hand-off, pinned to the commit that was looked at", async () => {
    const repo = await hub.look({ repo: "tester/microduck-hop" });
    const before = fake.requests.length;
    const bytes = await hub.download(repo, "policy.onnx");
    assert.deepEqual(Buffer.from(bytes), Buffer.from(kick));
    assert.deepEqual(fake.requests.slice(before).map((r) => r.path), [`/tester/microduck-hop/resolve/${FAKE_SHA}/policy.onnx`, "/cdn/tester/microduck-hop/policy.onnx"]);
  });

  test("it never signs in: no request carries a token or a cookie", async () => {
    assert.ok(fake.requests.length > 5);
    for (const request of fake.requests) {
      assert.equal(request.headers.authorization, undefined, request.path);
      assert.equal(request.headers.cookie, undefined, request.path);
      assert.equal(request.headers["user-agent"], "micro-penguin-duck", request.path);
    }
  });

  test("a download is not followed to another address, nor round in circles", async () => {
    await assert.rejects(hub.download(await hub.look({ repo: "tester/microduck-elsewhere" }), "policy.onnx"), refused(/an address this app does not trust/));
    await assert.rejects(hub.download(await hub.look({ repo: "tester/microduck-loop" }), "policy.onnx"), refused(/round in circles/));
  });

  test("a file far too large for a policy is cut off, whether or not its size is said up front", async () => {
    await assert.rejects(hub.download(await hub.look({ repo: "tester/microduck-big" }), "policy.onnx"), refused(/larger than 6 MB/));
    await assert.rejects(hub.download(await hub.look({ repo: "tester/microduck-big-unsaid" }), "policy.onnx"), refused(/larger than 6 MB/));
  });

  test("files that need a sign-in, or are gone, or are not networks", async () => {
    await assert.rejects(hub.download(await hub.look({ repo: "tester/microduck-gated" }), "policy.onnx"), refused(/sign in or accept its terms/));
    const repo = await hub.look({ repo: "tester/microduck-hop" });
    await assert.rejects(hub.download(repo, "gone.onnx"), refused(/gone\.onnx is no longer in tester\/microduck-hop/));
    await assert.rejects(hub.download(repo, "README.md"), refused(/not a network file/));
    await assert.rejects(hub.download(repo, "../policy.onnx"), refused(/not a network file/));
  });

  test("looking for a word: the most liked first, each with what its page says", async () => {
    const before = fake.requests.length;
    const hits = await hub.search("  Microduck HOP!  ");
    assert.deepEqual(hits.map((h) => h.repo), ["tester/microduck-hop"]);
    assert.deepEqual(hits[0], { repo: "tester/microduck-hop", likes: 6, downloads: 0, license: "apache-2.0", name: "hop", description: "A short hop, then stand.", what: "One-shot skill, 0.5 s", networks: 1 });
    const asked = new URL(fake.requests[before].path, fake.url).searchParams;
    assert.equal(asked.get("search"), "microduck hop", "the robot's name is always part of the question, once");
    assert.equal(asked.get("filter"), "onnx");
    assert.equal(asked.get("sort"), "likes");

    const all = await hub.search("");
    assert.deepEqual(all.slice(0, 3).map((h) => h.repo), ["tester/microduck-hop", "tester/microduck-garbled", "tester/microduck-stroll"]);
    assert.ok(!all.some((h) => h.repo === "tester/microduck-secret"));
    // A manifest that cannot be read does not cost the repo its place in the list.
    assert.equal(all[1].what, null);
    assert.equal(all.find((h) => h.repo === "tester/microduck-many")?.what, "4 networks");
    assert.deepEqual(await hub.search("zzzz"), []);
  });
});

describe("deciding what a network from a repo is", () => {
  let fake: FakeHub;
  let hub: Hub;
  const AXES = ["flag: 0 = two feet, 1 = one foot", "side: +1 right foot down, -1 left", "unused (0)"];

  before(async () => {
    fake = await startFakeHub([
      { id: "tester/microduck-hop", tags: ["onnx", "license:apache-2.0"], files: { "manifest.json": manifest({ name: "hop", duration_s: 0.5 }), "policy.onnx": kick } },
      { id: "tester/microduck-stroll", files: { "manifest.json": manifest({ name: "stroll", kind: "perpetual", slot: "walk" }), "policy.onnx": kick } },
      { id: "tester/microduck-game-sprinter", files: { "manifest.json": manifest({ kind: "perpetual", arena: { event: "sprint-2m" } }), "policy.onnx": kick } },
      { id: "tester/microduck-game-glide", files: { "manifest.json": manifest({ kind: "perpetual", arena: { event: "roller-sprint-2m" } }), "policy.onnx": kick } },
      { id: "tester/microduck-flamingo", files: { "manifest.json": manifest({ name: "flamingo", description: "Stands on one foot.", kind: "perpetual", duration_s: null, command: { encoding: "constant", idle: [0, 0, 0], twist: AXES } }), "policy.onnx": kick } },
      { id: "tester/microduck-fast", files: { "manifest.json": manifest({ kind: "perpetual", command: { encoding: "constant", idle: [0, 0, 0], twist: ["forward velocity in m/s", "lateral velocity; use 0", "yaw rate; use 0"] } }), "policy.onnx": kick } },
      { id: "tester/microduck-dodge", files: { "manifest.json": manifest({ name: "dodge", kind: "perpetual", unwind_s: 3, command: { encoding: "constant", idle: [0, 0, 0], twist: "unused (zeros)" } }), "policy.onnx": kick } },
      { id: "tester/microduck-peck", files: { "manifest.json": manifest({ name: "peck", slot: "ground_pick", command: { encoding: "phase", period_s: 2.2, end_phase: 0.7, idle: [0.8, -0.6, 0] } }), "policy.onnx": kick } },
      { id: "tester/microduck-unsaid", files: { "manifest.json": manifest({ name: "unsaid" }), "policy.onnx": kick } },
      { id: "tester/microduck-bare-walk", files: { "policy.onnx": kick } },
      { id: "tester/microduck-wave", files: { "wave.onnx": kick } },
    ]);
    hub = new Hub({ base: fake.url });
  });
  after(() => fake.close());

  const decided = async (id: string, choices: Parameters<typeof decide>[3] = {}): Promise<{ plan?: Plan; ask?: HubAsk }> => {
    const repo = await hub.look({ repo: id });
    const network = mainNetwork(repo);
    assert.ok(network, `${id} has one network`);
    return decide(repo, network.path, await hub.said(repo, network.path), choices);
  };

  test("a one-shot skill needs nothing asked", async () => {
    const { plan } = await decided("tester/microduck-hop");
    assert.ok(plan);
    assert.equal(plan.fileName, "microduck-hop.onnx");
    assert.equal(plan.hint.job, "skill");
    assert.equal(plan.hint.suggestName, "hop");
    assert.equal(plan.hint.layout, "legacy");
    assert.equal(plan.hint.mode, undefined, "a skill is for either duck unless its page says otherwise");
    assert.equal(plan.hint.durationS, undefined, "its own manifest says how long it runs");
    assert.deepEqual(plan.assumed, []);
  });

  test("a gait that names its job, or was entered in the Arena, needs nothing asked", async () => {
    const stroll = (await decided("tester/microduck-stroll")).plan;
    assert.deepEqual([stroll?.hint.job, stroll?.hint.mode], ["walk", "walk"]);
    const sprinter = (await decided("tester/microduck-game-sprinter")).plan;
    assert.deepEqual([sprinter?.hint.job, sprinter?.hint.mode, sprinter?.hint.suggestName], ["walk", "walk", "game-sprinter"]);
    // An Arena event on wheels is a gait for a duck on wheels, and the app says that it took that from the name.
    const glide = (await decided("tester/microduck-game-glide")).plan;
    assert.deepEqual([glide?.hint.job, glide?.hint.mode], ["walk", "roller"]);
    assert.match(glide?.assumed[0] ?? "", /wheels/);
    const peck = (await decided("tester/microduck-peck")).plan;
    assert.deepEqual([peck?.hint.job, peck?.hint.mode], ["groundPick", "walk"], "a clock-driven move belongs to the pick");
  });

  test("a network that runs until stopped, and does not say what for, is asked about", async () => {
    const { ask } = await decided("tester/microduck-flamingo");
    assert.ok(ask?.what && ask.hold);
    assert.deepEqual(ask.what, { options: ["walk", "pose"], suggest: "pose" }, "its author describes a flag: a pose is the likelier");
    assert.deepEqual(ask.hold, { seconds: 5, command: [1, 0, 0], notes: null, axes: AXES });
    assert.equal(ask.name, "flamingo");
    assert.equal(ask.description, "Stands on one foot.");

    // Steered by a velocity: a gait is the likelier, but it is still a person's call.
    assert.deepEqual((await decided("tester/microduck-fast")).ask?.what, { options: ["walk", "pose"], suggest: "walk" });

    const pose = (await decided("tester/microduck-flamingo", { job: "pose", seconds: 4, command: [1, -1, 0] })).plan;
    assert.deepEqual([pose?.hint.job, pose?.hint.durationS, pose?.hint.command], ["pose", 4, [1, -1, 0]]);
    const gait = (await decided("tester/microduck-flamingo", { job: "walk", mode: "roller" })).plan;
    assert.deepEqual([gait?.hint.job, gait?.hint.mode], ["walk", "roller"]);
    // A pose without its numbers is asked for them again, not guessed.
    assert.ok((await decided("tester/microduck-flamingo", { job: "pose", seconds: 4 })).ask?.hold);
    assert.ok((await decided("tester/microduck-flamingo", { job: "pose", command: [1, 0, 0] })).ask?.hold);
  });

  test("a pose that says how it comes back is a pose: only how long, and on what, is asked", async () => {
    const { ask } = await decided("tester/microduck-dodge");
    assert.equal(ask?.what, undefined);
    // No flag is described, so the numbers start at zeros.
    assert.deepEqual(ask?.hold, { seconds: 5, command: [0, 0, 0], notes: "unused (zeros)", axes: null });
    const { plan } = await decided("tester/microduck-dodge", { seconds: 6, command: [0, 0, 0] });
    assert.deepEqual([plan?.hint.job, plan?.hint.durationS, plan?.hint.command], ["pose", 6, [0, 0, 0]]);
  });

  test("with no manifest, or one that says too little, the person is asked rather than the name trusted", async () => {
    const bare = (await decided("tester/microduck-bare-walk")).ask;
    assert.deepEqual(bare?.what, { options: ["skill", "walk", "pose"], suggest: "walk" }, "the name is a clue for the suggestion, no more");
    assert.equal(bare?.seconds, 3);
    assert.deepEqual((await decided("tester/microduck-wave")).ask?.what, { options: ["skill", "walk", "pose"], suggest: "skill" });

    const wave = (await decided("tester/microduck-wave", { job: "skill", seconds: 2 })).plan;
    assert.deepEqual([wave?.hint.job, wave?.hint.durationS, wave?.fileName, wave?.hint.suggestName, wave?.hint.name], ["skill", 2, "microduck-wave-wave.onnx", "wave", undefined]);
    // A name the person chose goes along as theirs; an empty one is no name.
    assert.equal((await decided("tester/microduck-wave", { job: "skill", seconds: 2, name: "  Big Wave " })).plan?.hint.name, "Big Wave");
    assert.equal((await decided("tester/microduck-wave", { job: "skill", seconds: 2, name: "  " })).plan?.hint.name, undefined);
    assert.deepEqual((await decided("tester/microduck-bare-walk")).ask?.hold, { seconds: 5, command: [0, 0, 0], notes: null, axes: null });
    assert.equal((await decided("tester/microduck-wave", { job: "skill" })).ask?.seconds, 3, "a skill with no length is asked for one");

    // A manifest with a kind and no length: it is a skill, and only its length is missing.
    const unsaid = (await decided("tester/microduck-unsaid")).ask;
    assert.equal(unsaid?.what, undefined);
    assert.equal(unsaid?.seconds, 3);
    assert.equal((await decided("tester/microduck-unsaid", { seconds: 1.5 })).plan?.hint.durationS, 1.5);
  });
});
