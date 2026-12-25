// The whole app, started the way ./start.sh starts it and used the way the
// pages use it: over HTTP, with a fresh data folder. This is where the wiring
// is checked — who may talk to the server, moves and galleries on disk, the
// offline move writer, the shelf of networks, and a network's whole trip from
// the shelf into a practice duck and out again.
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

const data = fs.mkdtempSync(path.join(os.tmpdir(), "mpd-app-"));
let server: ChildProcess;
let port = 0;
let log = "";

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
  server = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "server/main.ts", "--no-open", "--port", String(port), "--data", data], { cwd: PROJECT_ROOT, stdio: ["ignore", "pipe", "pipe"] });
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
