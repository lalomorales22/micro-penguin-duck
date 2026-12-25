// The whole app, started the way ./start.sh starts it and used the way the
// pages use it: over HTTP, with a fresh data folder. This is where the wiring
// is checked — who may talk to the server, moves and galleries on disk, the
// offline move writer, the shelf of networks, a network's whole trip from
// the shelf into a practice duck and out again, and one fetched from Hugging
// Face (a stand-in for it on this computer: nothing here touches the internet).
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { WebSocket } from "ws";
import { lanAddresses } from "../server/http.ts";
import { PROJECT_ROOT, PUBLIC_DIR } from "../shared/sim/node.ts";
import { FAKE_SHA, manifest, startFakeHub, type FakeHub } from "./fake-hub.ts";

const data = fs.mkdtempSync(path.join(os.tmpdir(), "mpd-app-"));
let server: ChildProcess;
let port = 0;
let log = "";
let hub: FakeHub;
const officialFile = (file: string): Uint8Array => new Uint8Array(fs.readFileSync(path.join(PUBLIC_DIR, "policies/official", file)));

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const probe = net.createServer().listen(0, "127.0.0.1", () => {
      const found = (probe.address() as net.AddressInfo).port;
      probe.close(() => resolve(found));
    });
  });

interface Answer<T> { status: number; body: T; cookie: string; /** How many pushes had gone out when the reply was made. */ pushes: number }
interface CallOptions { body?: unknown; bytes?: Uint8Array; origin?: string; cookie?: string; host?: string }

/** Ask the app something, as a page from `host` would. */
async function call<T = Record<string, unknown>>(method: string, where: string, options: CallOptions = {}): Promise<Answer<T>> {
  const base = `http://${options.host ?? "127.0.0.1"}:${port}`;
  const headers: Record<string, string> = {};
  if (method !== "GET") headers.Origin = options.origin ?? base;
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  if (options.bytes) headers["Content-Type"] = "application/octet-stream";
  if (options.cookie) headers.Cookie = options.cookie;
  const response = await fetch(base + where, { method, headers, body: options.bytes ? Buffer.from(options.bytes) : options.body === undefined ? undefined : JSON.stringify(options.body) });
  const body = (await response.json().catch(() => ({}))) as T;
  return { status: response.status, body, cookie: (response.headers.get("set-cookie") ?? "").split(";")[0], pushes: Number(response.headers.get("x-pushes") ?? Number.NaN) };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface Boot {
  onboard: boolean;
  moves: { id: string; name: string; author: string; gallery: string; steps: unknown[] }[];
  galleries: { id: string; name: string; locked?: boolean }[];
  state: { ready: boolean; skills: string[]; source: string; footwear: string };
  scene: { source: string };
  duck: { onStage: { name: string; kind: string } | null };
  brains: { policies: { id: string; source: string; slot: string | null; name: string }[]; inUse: string[] } | null;
}
const boot = async (): Promise<Boot> => (await call<Boot>("GET", "/api/boot")).body;

/** Wait until the duck on stage is standing and listening. */
async function ready(limitMs = 30_000): Promise<Boot> {
  const until = Date.now() + limitMs;
  for (;;) {
    const now = await boot();
    if (now.state.ready) return now;
    assert.ok(Date.now() < until, "the duck on stage never became ready");
    await sleep(250);
  }
}

before(async () => {
  port = await freePort();
  const kick = officialFile("ball_kick_left.onnx");
  const walk = officialFile("velstand.onnx");
  hub = await startFakeHub([
    { id: "tester/microduck-hop", likes: 6, tags: ["onnx", "microduck", "license:apache-2.0"], files: { "README.md": "# hop", "manifest.json": manifest({ name: "hop", description: "A short hop.", duration_s: 0.5 }), "policy.onnx": kick } },
    // Runs until it is stopped, and does not say what for: the walking network, which can be held (it walks while fed a speed) or walked with.
    { id: "tester/microduck-stride", likes: 3, files: { "manifest.json": manifest({ name: "stride", kind: "perpetual", duration_s: null, command: { encoding: "constant", idle: [0, 0, 0], twist: ["forward velocity in m/s", "unused", "unused"] } }), "policy.onnx": walk } },
    { id: "tester/microduck-many", likes: 1, files: { "a.onnx": kick, "b.onnx": kick, "legacy/manifest.json": manifest({ name: "older", duration_s: 0.4 }), "legacy/policy.onnx": kick } },
    { id: "tester/other-robot", files: { "manifest.json": manifest({ robot: { model: "spot" } }), "policy.onnx": kick } },
    { id: "tester/microduck-empty", files: { "README.md": "# nothing yet" } },
    { id: "tester/microduck-big", files: { "policy.onnx": new Uint8Array(8_000_000) } },
    { id: "tester/microduck-notes", files: { "policy.onnx": "these are not the bytes of a network" } },
  ]);
  server = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "server/main.ts", "--no-open", "--port", String(port), "--data", data], { cwd: PROJECT_ROOT, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, MPD_HUB: hub.url } });
  server.stdout?.on("data", (chunk: Buffer) => (log += chunk));
  server.stderr?.on("data", (chunk: Buffer) => (log += chunk));
  const until = Date.now() + 60_000;
  for (;;) {
    const up = await fetch(`http://127.0.0.1:${port}/api/hello`).then((r) => r.ok, () => false);
    if (up) break;
    assert.ok(Date.now() < until && server.exitCode === null, `the app did not start:\n${log}`);
    await sleep(300);
  }
  await ready(60_000);
});

after(async () => {
  server.kill("SIGTERM");
  await new Promise((resolve) => server.once("exit", resolve));
  await hub.close();
  fs.rmSync(data, { recursive: true, force: true });
});

test("it says who it is, and only answers to a name of its own", async () => {
  const hello = await call<{ app: string; version: string; locked: boolean }>("GET", "/api/hello");
  assert.equal(hello.status, 200);
  assert.equal(hello.body.app, "micro-penguin-duck");
  assert.equal(hello.body.locked, false, "the computer it runs on is let in without a code");

  // A page on another site that points a made-up name at this computer (DNS rebinding) gets nothing.
  const status = await new Promise<number>((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path: "/api/hello", headers: { Host: "duck.evil.example" } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    }).on("error", reject);
  });
  assert.equal(status, 421);
});

test("a page from somewhere else cannot make it do anything", async () => {
  const foreign = await call<{ error: string }>("POST", "/api/moves", { origin: "http://duck.evil.example", body: { move: { name: "Not mine", steps: [{ walk: { forward: 1 }, seconds: 1 }] } } });
  assert.equal(foreign.status, 403);
  assert.match(foreign.body.error, /did not come from this app/);
  assert.ok(!(await boot()).moves.some((m) => m.name === "Not mine"));
});

test("another device is let in by the code on the computer's screen, and by nothing else", async (t) => {
  const [address] = lanAddresses();
  if (!address) return t.skip("this computer has no network address to come in from");
  const host = address;
  const hello = await call<{ locked: boolean }>("GET", "/api/hello", { host });
  assert.equal(hello.body.locked, true);
  assert.equal((await call("GET", "/api/boot", { host })).status, 401);
  assert.equal((await call("POST", "/api/moves", { host, body: { move: { name: "Sneaky", steps: [{ walk: { forward: 1 }, seconds: 1 }] } } })).status, 401);

  const wrong = await call<{ error: string }>("POST", "/api/unlock", { host, body: { code: "AAAA-AAAA" } });
  assert.equal(wrong.status, 403);
  assert.match(wrong.body.error, /not the code/);

  const secrets = JSON.parse(fs.readFileSync(path.join(data, "secrets.json"), "utf8")) as { accessCode: string };
  assert.equal(fs.statSync(path.join(data, "secrets.json")).mode & 0o777, 0o600, "the code and keys are kept private on disk");
  const right = await call("POST", "/api/unlock", { host, body: { code: secrets.accessCode.toLowerCase() } });
  assert.equal(right.status, 200);
  assert.match(right.cookie, /^mpd_device=[0-9a-f]{64}$/);
  const inside = await call<Boot>("GET", "/api/boot", { host, cookie: right.cookie });
  assert.equal(inside.status, 200);
  assert.ok(inside.body.moves.length > 0);
  // Things only the computer itself may do stay closed to a phone that was let in.
  const key = await call<{ error: string }>("POST", "/api/settings", { host, cookie: right.cookie, body: { claudeKey: "sk-ant-not-a-real-key" } });
  assert.equal(key.status, 403);
  assert.match(key.body.error, /only be set on the computer/);
});

test("moves are tidied, kept on disk, and the starter ones cannot be lost", async () => {
  const start = await boot();
  const starters = start.moves.filter((m) => m.author === "built-in");
  assert.ok(starters.length >= 10, "the app comes with starter moves");

  const saved = await call<{ move: { id: string; name: string; author: string; steps: { walk?: { forward?: number }; seconds?: number }[] } }>("POST", "/api/moves", {
    body: { move: { name: "  Dash to the door  ", footwear: "feet", steps: [{ walk: { forward: 7 }, seconds: 2 }, { skill: "kick_left" }] } },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.move.name, "Dash to the door");
  assert.equal(saved.body.move.author, "you");
  assert.equal(saved.body.move.steps[0].walk?.forward, 1, "a stick cannot be pushed past its end");
  assert.ok(fs.existsSync(path.join(data, "moves", `${saved.body.move.id}.json`)));

  const empty = await call<{ error: string }>("POST", "/api/moves", { body: { move: { name: "Nothing", steps: [] } } });
  assert.equal(empty.status, 400);
  assert.ok(empty.body.error.length > 10, "a refusal says why");

  const starter = await call<{ error: string }>("DELETE", `/api/moves/${starters[0].id}`);
  assert.equal(starter.status, 400);
  assert.match(starter.body.error, /Starter moves cannot be deleted/);

  assert.equal((await call("DELETE", `/api/moves/${saved.body.move.id}`)).status, 200);
  assert.ok(!(await boot()).moves.some((m) => m.id === saved.body.move.id));
});

test("galleries and moves leave as one file and come back from it", async () => {
  const gallery = (await call<{ gallery: { id: string; name: string } }>("POST", "/api/galleries", { body: { name: "Party tricks" } })).body.gallery;
  assert.equal(gallery.name, "Party tricks");
  const move = (await call<{ move: { id: string; gallery: string } }>("POST", "/api/moves", { body: { move: { name: "Twirl", footwear: "any", gallery: gallery.id, steps: [{ walk: { turn: 1 }, seconds: 3 }] } } })).body.move;
  assert.equal(move.gallery, gallery.id);

  const file = (await call<{ app: string; moves: { name: string }[]; galleries: { name: string }[] }>("GET", "/api/export")).body;
  assert.equal(file.app, "micro-penguin-duck");
  assert.deepEqual(file.moves.map((m) => m.name), ["Twirl"], "starter moves are not exported: every copy of the app has them");
  assert.ok(file.galleries.some((g) => g.name === "Party tricks"));
  assert.ok(!file.galleries.some((g) => g.name === "Starter moves"), "nor is their gallery");

  await call("DELETE", `/api/moves/${move.id}`);
  await call("DELETE", `/api/galleries/${gallery.id}`);
  assert.ok(!(await boot()).galleries.some((g) => g.name === "Party tricks"));

  const back = await call<{ added: number; skipped: string[] }>("POST", "/api/import", { body: file });
  assert.deepEqual(back.body, { added: 1, skipped: [] });
  const now = await boot();
  const again = now.galleries.find((g) => g.name === "Party tricks");
  assert.ok(again, "the gallery came back");
  assert.equal(now.galleries.filter((g) => g.name === "My moves").length, 1, "a gallery that is already here is not made twice");
  assert.equal(now.moves.find((m) => m.name === "Twirl")?.gallery, again.id, "and the move is in it");

  assert.equal((await call<{ error: string }>("POST", "/api/import", { body: { hello: "there" } })).status, 400);
});

test("a move is measured in the simulator before anyone relies on it", async () => {
  const answer = await call<{ report: { ok: boolean; fell: boolean; distance: number; end: { forward: number }; path: unknown[] } }>("POST", "/api/simulate", {
    body: { footwear: "feet", move: { name: "Three seconds ahead", steps: [{ walk: { forward: 1 }, seconds: 3 }] } },
  });
  assert.equal(answer.status, 200);
  const { report } = answer.body;
  assert.equal(report.fell, false);
  assert.ok(report.end.forward > 0.1, `walked ${report.end.forward.toFixed(2)} m ahead`);
  assert.ok(report.path.length > 20, "the track on the ice is recorded");
});

test("with the AI switched off, a plain request still becomes a tested move", async () => {
  assert.equal((await call("POST", "/api/settings", { body: { ai: { provider: "off" } } })).status, 200);
  const answer = await call<{ provider: string; move: { name: string; steps: unknown[] }; report: { fell: boolean } }>("POST", "/api/ai/compose", { body: { prompt: "walk in a circle and then kick", footwear: "feet" } });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.provider, "off");
  assert.ok(answer.body.move.steps.length >= 2);
  assert.equal(typeof answer.body.report.fell, "boolean", "it was played in the simulator first");
});

test("a network goes on the shelf, into the simulator, into a practice duck, and comes out again", async () => {
  const kick = new Uint8Array(fs.readFileSync(path.join(PUBLIC_DIR, "policies/official", "ball_kick_left.onnx")));
  const shelf = (await boot()).brains;
  assert.ok(shelf && shelf.policies.some((p) => p.source === "official"), "the duck's own networks are listed");

  // Not a network at all.
  const junk = await call<{ error: string }>("POST", "/api/brains?file=notes.onnx", { bytes: new TextEncoder().encode("these are not the bytes of a network") });
  assert.equal(junk.status, 400);
  assert.match(junk.body.error, /not an ONNX network/);
  assert.equal((await call("POST", "/api/brains?file=notes.txt", { bytes: kick })).status, 400);

  const added = await call<{ added: { id: string; name: string; slot: string; source: string } }>("POST", "/api/brains?file=my_kick.onnx&name=my_kick&duration=0.5", { bytes: kick });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.equal(added.body.added.source, "mine");
  assert.equal(added.body.added.slot, "skill");
  const id = added.body.added.id;
  assert.ok(fs.existsSync(path.join(data, "policies", "my_kick.onnx")));

  // The simulated duck can do it at once: its button appears on Play.
  assert.ok((await ready()).state.skills.includes("my_kick"));
  // A skill is not a replacement for a job, so there is nothing to switch on.
  assert.equal((await call("POST", "/api/brains/use", { body: { id, on: true } })).status, 400);

  // Nowhere to send it yet.
  const nowhere = await call<{ error: string }>("POST", "/api/brains/send", { body: { id, to: "stage" } });
  assert.equal(nowhere.status, 400);
  assert.match(nowhere.body.error, /No duck is on stage/);
  assert.equal((await call("POST", "/api/brains/send", { body: { id, to: "companion" } })).status, 400);

  // A practice duck takes the stage: the simulator behind the real robot's own protocol.
  assert.equal((await call("POST", "/api/duck/practice", { body: {} })).status, 200);
  const onStage = await ready();
  assert.equal(onStage.scene.source, "duck");
  assert.equal(onStage.duck.onStage?.kind, "practice");
  assert.ok(!onStage.state.skills.includes("my_kick"), "the duck does not have it until it is sent");

  const sent = await call<{ result: { ok: boolean }; state: { mine: { skill: string | null; file: string }[] } }>("POST", "/api/brains/send", { body: { id, to: "stage" } });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.result.ok, true);
  assert.deepEqual(sent.body.state.mine.map((m) => [m.skill, m.file]), [["my_kick", "my_kick.onnx"]]);
  assert.ok((await ready()).state.skills.includes("my_kick"), "the duck now reports the skill itself");

  const off = await call<{ result: { ok: boolean }; state: { mine: unknown[] } }>("POST", "/api/duck/brains/remove", { body: { skill: "my_kick" } });
  assert.equal(off.body.result.ok, true);
  assert.deepEqual(off.body.state.mine, []);
  assert.ok(!(await ready()).state.skills.includes("my_kick"));
  assert.deepEqual(fs.readdirSync(path.join(data, "on-duck")), [], "and its file is gone from the duck's folder");

  // Back to the simulator, and off the shelf.
  assert.equal((await call("POST", "/api/duck/disconnect", { body: {} })).status, 200);
  assert.equal((await ready()).scene.source, "sim");
  assert.equal((await call("POST", "/api/brains/remove", { body: { id } })).status, 200);
  const end = await ready();
  assert.ok(!end.state.skills.includes("my_kick"));
  assert.ok(!end.brains?.policies.some((p) => p.id === id));
});

test("a network comes from Hugging Face: found, asked about, tried, switched on, and sent on with its numbers", async () => {
  interface Shelved {
    id: string; name: string; file: string; slot: string; mode: string | null; durationS: number | null; holds: boolean; canBeSkill: boolean;
    origin: { repo: string; revision: string; path: string; license: string | null } | null;
    trial: { went: string; text: string } | null;
    run: { command: number[]; unwindS: number } | null;
  }
  interface Got { added: Shelved; assumed: string[]; brains: { policies: { id: string }[]; inUse: string[] } }
  interface Asked { ask: { repo: string; path?: string; name?: string | null; files?: { path: string; name: string | null; what: string | null }[]; own?: boolean; what?: { options: string[]; suggest: string }; seconds?: number; hold?: { seconds: number; command: number[]; axes: string[] | null } } }
  const get = <T>(body: Record<string, unknown>): Promise<Answer<T>> => call<T>("POST", "/api/hub/get", { body });
  const mine: string[] = [];

  // Looking for a word.
  const found = await call<{ query: string; hits: { repo: string; name: string | null; what: string | null; license: string | null; likes: number }[] }>("POST", "/api/hub/search", { body: { q: "hop" } });
  assert.equal(found.status, 200, JSON.stringify(found.body));
  assert.deepEqual(found.body.hits.map((h) => [h.repo, h.name, h.what, h.license, h.likes]), [["tester/microduck-hop", "hop", "One-shot skill, 0.5 s", "apache-2.0", 6]]);
  const liked = await call<{ hits: { repo: string }[] }>("POST", "/api/hub/search", { body: {} });
  assert.deepEqual(liked.body.hits.slice(0, 2).map((h) => h.repo), ["tester/microduck-hop", "tester/microduck-stride"]);
  // A page somewhere else cannot make this computer call out, or put anything on the shelf.
  assert.equal((await call("POST", "/api/hub/search", { origin: "http://duck.evil.example", body: { q: "hop" } })).status, 403);
  assert.equal((await call("POST", "/api/hub/get", { origin: "http://duck.evil.example", body: { repo: "tester/microduck-hop" } })).status, 403);

  // A one-shot skill says everything about itself: nothing is asked.
  const hop = await get<Got>({ repo: "tester/microduck-hop" });
  assert.equal(hop.status, 200, JSON.stringify(hop.body));
  mine.push(hop.body.added.id);
  assert.deepEqual(
    [hop.body.added.name, hop.body.added.file, hop.body.added.slot, hop.body.added.durationS, hop.body.added.origin, hop.body.assumed],
    ["hop", "microduck-hop.onnx", "skill", 0.5, { repo: "tester/microduck-hop", revision: FAKE_SHA, path: "policy.onnx", license: "apache-2.0" }, []],
  );
  assert.equal(hop.body.added.trial?.went, "good");
  assert.match(hop.body.added.trial?.text ?? "", /^Tried 3 times in the simulator: it ended on its feet every time\./);
  assert.ok(hop.body.brains.policies.some((p) => p.id === hop.body.added.id));
  assert.ok(fs.existsSync(path.join(data, "policies", "microduck-hop.onnx")));
  assert.ok((await ready()).state.skills.includes("hop"), "its button is on Play");
  const twice = await get<{ error: string }>({ repo: "https://huggingface.co/tester/microduck-hop" });
  assert.equal(twice.status, 400);
  assert.match(twice.body.error, /already on your shelf, as “hop”/);

  // One that runs until stopped and does not say what for: the app asks, and adds nothing meanwhile.
  const asked = await get<Asked>({ repo: "https://huggingface.co/tester/microduck-stride" });
  assert.equal(asked.status, 200, JSON.stringify(asked.body));
  assert.deepEqual([asked.body.ask.repo, asked.body.ask.path, asked.body.ask.name, asked.body.ask.what], ["tester/microduck-stride", "policy.onnx", "stride", { options: ["walk", "pose"], suggest: "walk" }]);
  assert.deepEqual(asked.body.ask.hold, { seconds: 5, command: [0, 0, 0], notes: null, axes: ["forward velocity in m/s", "unused", "unused"] });
  assert.ok(!fs.readdirSync(path.join(data, "policies")).some((name) => name.includes("stride")));
  // Answers that make no sense are refused in a sentence.
  const tooLong = await get<{ error: string }>({ repo: "tester/microduck-stride", path: "policy.onnx", job: "pose", seconds: 600, command: [0.4, 0, 0] });
  assert.deepEqual([tooLong.status, tooLong.body.error], [400, "Give a length between 0.1 and 60 seconds."]);
  const twoNumbers = await get<{ error: string }>({ repo: "tester/microduck-stride", path: "policy.onnx", job: "pose", seconds: 3, command: [1, 2] });
  assert.equal(twoNumbers.status, 400);
  assert.match(twoNumbers.body.error, /three numbers/);
  // Half an answer gets the rest of the question again.
  assert.ok((await get<Asked>({ repo: "tester/microduck-stride", path: "policy.onnx", job: "pose" })).body.ask.hold);

  // Held as a pose, with the numbers to hold it with.
  const pose = await get<Got>({ repo: "tester/microduck-stride", path: "policy.onnx", job: "pose", seconds: 3, command: [0.4, 0, 0] });
  assert.equal(pose.status, 200, JSON.stringify(pose.body));
  mine.push(pose.body.added.id);
  // Held again with other numbers, under a name of the person's own; a name that is taken is refused in a sentence.
  const named = await get<Got>({ repo: "tester/microduck-stride", path: "policy.onnx", job: "pose", seconds: 2, command: [0, 0, 0], name: "Stand Still" });
  assert.equal(named.status, 200, JSON.stringify(named.body));
  mine.push(named.body.added.id);
  assert.deepEqual([named.body.added.name, named.body.added.durationS, named.body.added.run?.command], ["stand_still", 2, [0, 0, 0]]);
  const taken = await get<{ error: string }>({ repo: "tester/microduck-stride", path: "policy.onnx", job: "pose", seconds: 2, command: [0, 0, 0], name: "stride" });
  assert.equal(taken.status, 400);
  assert.match(taken.body.error, /already have a skill called “stride”/);
  assert.deepEqual([pose.body.added.name, pose.body.added.slot, pose.body.added.holds, pose.body.added.durationS, pose.body.added.run?.command, pose.body.added.run?.unwindS], ["stride", "skill", true, 3, [0.4, 0, 0], 1.5]);
  assert.match(pose.body.added.trial?.text ?? "", /cm from where it began\.$/);

  // The same network walked with: a gait, tried at full stick, and switched on in the simulator.
  const gait = await get<Got>({ repo: "tester/microduck-stride", path: "policy.onnx", job: "walk" });
  assert.equal(gait.status, 200, JSON.stringify(gait.body));
  mine.push(gait.body.added.id);
  assert.deepEqual([gait.body.added.slot, gait.body.added.mode, gait.body.added.canBeSkill, gait.body.added.holds, gait.body.added.trial?.went], ["walk", "walk", false, false, "good"]);
  assert.match(gait.body.added.trial?.text ?? "", /^Tried in the simulator at full stick \(0\.4 m\/s ahead\) for 5 seconds: it went 0\.\d\d m\/s and stayed on its feet\.$/);
  const again = await get<{ error: string }>({ repo: "tester/microduck-stride", path: "policy.onnx", job: "walk" });
  assert.equal(again.status, 400, "a gait is not added twice");
  const used = await call<{ brains: { inUse: string[] } }>("POST", "/api/brains/use", { body: { id: gait.body.added.id, on: true } });
  assert.deepEqual([used.status, used.body.brains.inUse], [200, [gait.body.added.id]]);
  assert.equal((await ready()).state.ready, true, "the simulated duck stands on the fetched gait");
  assert.equal((await call("POST", "/api/brains/use", { body: { id: gait.body.added.id, on: false } })).status, 200);

  // A repo with several networks: which one, then what it is.
  const many = await get<Asked>({ repo: "tester/microduck-many" });
  assert.deepEqual(many.body.ask.files?.map((f) => [f.path, f.name, f.what]), [["a.onnx", null, null], ["b.onnx", null, null], ["legacy/policy.onnx", "older", "One-shot skill, 0.4 s"]]);
  assert.equal(many.body.ask.own, false);
  assert.deepEqual((await get<Asked>({ repo: "tester/microduck-many", path: "b.onnx" })).body.ask.what, { options: ["skill", "walk", "pose"], suggest: "skill" });
  const b = await get<Got>({ repo: "tester/microduck-many", path: "b.onnx", job: "skill", seconds: 0.5 });
  assert.equal(b.status, 200, JSON.stringify(b.body));
  mine.push(b.body.added.id);
  assert.deepEqual([b.body.added.name, b.body.added.file, b.body.added.origin?.path, b.body.added.origin?.license], ["b", "microduck-many-b.onnx", "b.onnx", null]);
  // A link into a folder picks that folder's network.
  const older = await get<Got>({ repo: "https://huggingface.co/tester/microduck-many/tree/main/legacy" });
  assert.equal(older.status, 200, JSON.stringify(older.body));
  mine.push(older.body.added.id);
  assert.deepEqual([older.body.added.name, older.body.added.origin?.path, older.body.added.durationS], ["older", "legacy/policy.onnx", 0.4]);

  // What cannot be added says why, and leaves nothing behind.
  const before = fs.readdirSync(path.join(data, "policies")).sort();
  for (const [repo, says] of [
    ["tester/nothing-here", /no public model repo called tester\/nothing-here/],
    ["https://huggingface.co/spaces/tester/arena", /That is a Space/],
    ["tester/other-robot", /this policy is for another robot \("spot"\)/],
    ["tester/microduck-empty", /has no network in it/],
    ["tester/microduck-big", /policy\.onnx is 8 MB\. A Microduck policy is about 1 MB/],
    ["tester/microduck-many:c.onnx", /There is no network at c\.onnx in tester\/microduck-many/],
    ["a short hop", /Type a repo's name/],
  ] as const) {
    const refused = await get<{ error: string }>({ repo });
    assert.equal(refused.status, 400, `${repo}: ${JSON.stringify(refused.body)}`);
    assert.match(refused.body.error, says);
  }
  assert.equal((await get({ path: "policy.onnx" })).status, 400);
  // A file that is no network is only found out once it is here: it is refused then, in the shelf's own words.
  const notes = await get<{ error: string }>({ repo: "tester/microduck-notes", job: "skill", seconds: 1 });
  assert.equal(notes.status, 400, JSON.stringify(notes.body));
  assert.match(notes.body.error, /not an ONNX network/);
  assert.deepEqual(fs.readdirSync(path.join(data, "policies")).sort(), before);

  // Sent to a practice duck, the pose arrives with the numbers it is held with.
  assert.equal((await call("POST", "/api/duck/practice", { body: {} })).status, 200);
  await ready();
  const sent = await call<{ result: { ok: boolean; reason?: string }; state: { robot: { skills: { name: string; duration: number | null; command: number[] | null; unwindS: number | null }[] } | null } }>("POST", "/api/brains/send", { body: { id: pose.body.added.id, to: "stage" } });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.result.ok, true, JSON.stringify(sent.body.result));
  const onDuck = sent.body.state.robot?.skills.find((s) => s.name === "stride");
  assert.deepEqual([onDuck?.duration, onDuck?.command, onDuck?.unwindS], [3, [0.4, 0, 0], 1.5]);
  assert.ok((await ready()).state.skills.includes("stride"));
  // The plain skill goes without any extra settings, as it always did.
  const plain = await call<{ result: { ok: boolean }; state: { robot: { skills: { name: string; command: number[] | null; unwindS: number | null }[] } | null } }>("POST", "/api/brains/send", { body: { id: hop.body.added.id, to: "stage" } });
  assert.equal(plain.body.result.ok, true);
  const hopOnDuck = plain.body.state.robot?.skills.find((s) => s.name === "hop");
  assert.deepEqual([hopOnDuck?.command, hopOnDuck?.unwindS], [null, null]);

  // Everything back as it was.
  for (const skill of ["stride", "hop"]) assert.equal((await call<{ result: { ok: boolean } }>("POST", "/api/duck/brains/remove", { body: { skill } })).body.result.ok, true);
  assert.equal((await call("POST", "/api/duck/disconnect", { body: {} })).status, 200);
  assert.equal((await ready()).scene.source, "sim");
  for (const id of mine) assert.equal((await call("POST", "/api/brains/remove", { body: { id } })).status, 200);
  const end = await ready();
  assert.deepEqual(end.brains?.policies.filter((p) => p.source === "mine"), []);
  assert.deepEqual(end.brains?.inUse, []);
  // And through all of it, nothing was sent that could say who asked.
  for (const request of hub.requests) {
    assert.equal(request.headers.authorization, undefined);
    assert.equal(request.headers.cookie, undefined);
    assert.equal(request.headers["user-agent"], "micro-penguin-duck");
  }
});

test("a reply and a push about the same thing can be put in order", async () => {
  // A screen hears news twice: in the reply to its own request, and in the push
  // every screen gets. They travel separately. A job that fails at once pushes
  // "it is over" while the reply still says "it has started"; if the reply
  // lands second and wins, the page waits for good. So pushes are numbered and
  // every reply says how many had gone out when it was made.
  const heard: { type: string; seq: number; flash?: { running: boolean; job: string | null } }[] = [];
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  socket.on("message", (data, binary) => {
    if (!binary) heard.push(JSON.parse(String(data)));
  });
  await new Promise((resolve, reject) => socket.once("open", resolve).once("error", reject));
  try {
    const before = (await call("GET", "/api/hello")).pushes;
    assert.ok(Number.isInteger(before) && before >= 0, "a reply says how many pushes had gone out");

    // Nobody listens on this port, so the check is over within a few milliseconds.
    const nobody = await freePort();
    const started = await call<{ flash: { running: boolean; job: string | null } }>("POST", "/api/duck/flash/check", { body: { host: "127.0.0.1", port: nobody } });
    assert.equal(started.status, 200);
    assert.equal(started.body.flash.running, true, "the reply is made while the check is still running");

    const until = Date.now() + 15_000;
    let last = heard.filter((message) => message.type === "flash").at(-1);
    while (!last || last.flash?.running !== false) {
      assert.ok(Date.now() < until, "the end of the check was never pushed");
      await sleep(50);
      last = heard.filter((message) => message.type === "flash").at(-1);
    }
    assert.ok(last.seq > started.pushes, "the push that ends the job is numbered after the reply that started it");
    // (The greeting a screen gets when it connects is for it alone, and is not a push.)
    const numbers = heard.filter((message) => message.type === "flash").map((message) => message.seq);
    assert.ok(numbers.length >= 2 && numbers.every((seq) => Number.isInteger(seq)), "every push is numbered");
    assert.deepEqual(numbers, [...numbers].sort((a, b) => a - b), "and they arrive in order");

    // A reply made after its own push counts as at least as new as it.
    const changed = await call("POST", "/api/settings", { body: { ai: { provider: "off" } } });
    assert.equal(changed.status, 200);
    await sleep(100);
    const pushed = heard.filter((message) => message.type === "settings").at(-1);
    assert.ok(pushed && changed.pushes >= pushed.seq, "a reply is never older than the push it caused");
  } finally {
    socket.close();
  }
});

test("a wrong code can only be guessed a few times a minute", async (t) => {
  const [address] = lanAddresses();
  if (!address) return t.skip("this computer has no network address to come in from");
  const statuses: number[] = [];
  for (let i = 0; i < 9; i++) statuses.push((await call("POST", "/api/unlock", { host: address, body: { code: `AAAA-AAA${i}` } })).status);
  assert.deepEqual(statuses.slice(0, 8), Array(8).fill(403));
  assert.equal(statuses[8], 429);
  // Even the right code waits now.
  const secrets = JSON.parse(fs.readFileSync(path.join(data, "secrets.json"), "utf8")) as { accessCode: string };
  assert.equal((await call("POST", "/api/unlock", { host: address, body: { code: secrets.accessCode } })).status, 429);
});
