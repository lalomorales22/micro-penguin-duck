// "Flash now" against a pretend duck. The installer's real command lines run
// in a real shell against a folder that stands in for the duck's disk, first
// directly and then through a real SSH connection. What this cannot show is
// how a real Microduck's system answers: that waits for the hardware.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, beforeEach } from "node:test";
import { execFileSync } from "node:child_process";
import { APP_DIR, Flasher, UNIT, connectSsh, plan, quote, unitFile, type FlashState, type FlasherOptions } from "../server/robot/flash.ts";
import { PretendRobot } from "./pretend-robot.ts";

const work = fs.mkdtempSync(path.join(os.tmpdir(), "mpd-flash-"));
const bundleDir = path.join(work, "bundle");
const backupDir = path.join(work, "backups");

// A small stand-in for the duck's copy of the app: the same shape as the real archive.
fs.mkdirSync(path.join(bundleDir, "stage", "dist"), { recursive: true });
fs.writeFileSync(path.join(bundleDir, "stage", "micro-penguin-duck"), '#!/bin/sh\necho "$@" >> "$FAKE/log/app"\n[ -f "$FAKE/flags/robotd-down" ] && { echo "Could not ask the duck: nothing is listening"; exit 2; }\necho "The duck runs only its own networks."\n', { mode: 0o755 });
fs.writeFileSync(path.join(bundleDir, "stage", "VERSION"), "9.9.9\n");
fs.writeFileSync(path.join(bundleDir, "stage", "dist", "index.html"), "<!doctype html>");
const archive = path.join(bundleDir, "micro-penguin-duck-linux-arm64.tar.gz");
execFileSync("tar", ["--format", "ustar", "-czf", archive, "-C", path.join(bundleDir, "stage"), "."], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
const bytes = fs.statSync(archive).size;
fs.writeFileSync(path.join(bundleDir, "bundle.json"), JSON.stringify({ version: "9.9.9", file: path.basename(archive), bytes, sha256: createHash("sha256").update(fs.readFileSync(archive)).digest("hex"), builtAt: "2026-12-24T00:00:00Z" }));

let robot: PretendRobot;
let known: Record<string, string>;
let answers = true;

function flasher(extra: Partial<FlasherOptions> = {}): Flasher {
  return new Flasher({ bundleDir, backupDir, knownKeys: known, remember: (host, key) => void (known[host] = key), connect: async () => robot.shell(), probe: async () => answers, ...extra });
}
const TARGET = { host: "duck.test" };
const status = (state: FlashState, id: string): string => state.steps.find((s) => s.id === id)?.status ?? "missing";
const detail = (state: FlashState, id: string): string => state.steps.find((s) => s.id === id)?.detail ?? "";

beforeEach(() => {
  robot?.dispose();
  robot = new PretendRobot();
  known = {};
  answers = true;
  fs.rmSync(backupDir, { recursive: true, force: true });
});
after(() => {
  robot?.dispose();
  fs.rmSync(work, { recursive: true, force: true });
});

test("checking a duck changes nothing on it", async () => {
  const before = execFileSync("find", [robot.root, "-not", "-path", "*/log/*", "-not", "-name", "log"]).toString();
  const state = await flasher().check(TARGET);
  assert.equal(state.result?.ok, true, state.result?.text);
  assert.deepEqual(state.steps.map((s) => s.status), new Array(state.steps.length).fill("ok"));
  assert.equal(state.found?.build, "20261201");
  assert.equal(state.found?.installed, null);
  assert.equal(execFileSync("find", [robot.root, "-not", "-path", "*/log/*", "-not", "-name", "log"]).toString(), before);
  assert.deepEqual(robot.log("mount"), []);
  assert.ok(!robot.log("systemctl").some((line) => /^(start|restart|stop|enable|disable|daemon-reload)/.test(line)), "the check touched the duck's services");
});

for (const [flag, step, says] of [
  ["unhealthy", "health", /not healthy/],
  ["noexec", "exec", /does not allow programs to run/],
  ["full", "space", /needs about/],
  ["port-busy", "port", /already uses port 4747/],
  ["x86", "board", /64-bit ARM/],
] as const) {
  test(`an install is refused when the check finds a problem: ${flag}`, async () => {
    robot.flag(flag);
    const state = await flasher().install(TARGET, { accessCode: "ABCD-2345" });
    assert.equal(state.result?.ok, false);
    assert.equal(status(state, step), "failed");
    assert.match(state.result?.text ?? "", says);
    assert.ok(!robot.has(APP_DIR), "something was installed anyway");
    assert.deepEqual(robot.log("mount"), []);
  });
}

test("a computer that is not a Microduck is left alone", async () => {
  fs.writeFileSync(path.join(robot.root, "proc/device-tree/compatible"), "raspberrypi,4-model-b\0");
  const state = await flasher().install(TARGET, { accessCode: "ABCD-2345" });
  assert.equal(state.result?.ok, false);
  assert.match(state.result?.text ?? "", /does not look like a Microduck/);
  assert.ok(!robot.has(APP_DIR));
});

test("an install copies the app, starts it, and leaves the system partition alone", async () => {
  const state = await flasher().install(TARGET, { accessCode: "ABCD-2345" });
  assert.equal(state.result?.ok, true, `${state.result?.text} ${JSON.stringify(state.steps.filter((s) => s.status === "failed"))}`);
  assert.equal(state.result?.url, "http://duck.test:4747");
  assert.equal(state.result?.code, "ABCD-2345");
  assert.equal(robot.read(`${APP_DIR}/release/VERSION`).trim(), "9.9.9");
  assert.ok(robot.has(`${APP_DIR}/release/dist/index.html`));
  assert.ok(!robot.has(`${APP_DIR}/bundle.part`) && !robot.has(`${APP_DIR}/release.old`), "leftovers on the duck");
  assert.equal(JSON.parse(robot.read(`${APP_DIR}/data/secrets.json`)).accessCode, "ABCD-2345");
  assert.equal(robot.read(`run/systemd/system/${UNIT}`), unitFile(), "the service file did not arrive as written");
  assert.deepEqual(robot.log("systemctl").filter((l) => /^(daemon-reload|restart)/.test(l)), ["daemon-reload", `restart ${UNIT}`]);
  assert.deepEqual(robot.log("mount"), [], "the system partition was opened without being asked");
  assert.ok(!robot.has(`etc/systemd/system/${UNIT}`));
  assert.equal(status(state, "keep"), "skipped");
  assert.deepEqual(robot.log("osupdate"), [], "updates were paused without being asked");
  assert.equal(known["duck.test"], "SHA256:pretend");

  // The settings backup is on this computer, private, and leaves the big policy files out.
  const [backup] = fs.readdirSync(backupDir);
  assert.equal(fs.statSync(path.join(backupDir, backup)).mode & 0o777, 0o600);
  const listed = execFileSync("tar", ["-tzf", path.join(backupDir, backup)]).toString();
  assert.match(listed, /robot\/robotd\.toml/);
  assert.doesNotMatch(listed, /onnx|micro-penguin-duck/);
});

test("keeping it after a restart opens the system partition and always closes it again", async () => {
  const state = await flasher().install(TARGET, { accessCode: "ABCD-2345", keep: true, pauseUpdates: true });
  assert.equal(state.result?.ok, true, state.result?.text);
  assert.deepEqual(robot.log("mount"), ["remount,rw", "remount,ro"]);
  assert.equal(robot.read(`etc/systemd/system/${UNIT}`), unitFile());
  assert.ok(robot.has(`etc/systemd/system/multi-user.target.wants/${UNIT}`));
  assert.deepEqual(robot.log("osupdate"), ["auto off"]);
});

test("when the system partition will not open, the app still runs and says what to do", async () => {
  robot.flag("readonly-stuck");
  const state = await flasher().install(TARGET, { accessCode: "ABCD-2345", keep: true });
  assert.equal(state.result?.ok, true);
  assert.equal(status(state, "keep"), "warn");
  assert.match(detail(state, "keep"), /press Install again/);
  assert.ok(!robot.has(`etc/systemd/system/${UNIT}`));
});

test("an app that does not answer is taken off again", async () => {
  answers = false;
  robot.flag("crash");
  const state = await flasher().install(TARGET, { accessCode: "ABCD-2345" });
  assert.equal(state.result?.ok, false);
  assert.equal(status(state, "answer"), "failed");
  assert.match(state.result?.text ?? "", /does not answer.*something broke at start.*taken off again/s);
  assert.ok(!robot.has(`${APP_DIR}/release`), "the broken copy was left on the duck");
  assert.ok(!robot.has(`run/systemd/system/${UNIT}`), "the service was left behind");
  assert.ok(robot.has("var/lib/robot/robotd.toml"), "the duck's own settings were touched");
});

test("a failed update puts the working copy back, moves and all", async () => {
  assert.equal((await flasher().install(TARGET, { accessCode: "ABCD-2345" })).result?.ok, true);
  fs.writeFileSync(path.join(robot.root, APP_DIR, "release", "VERSION"), "1.0.0\n");
  fs.writeFileSync(path.join(robot.root, APP_DIR, "data", "moves.json"), '["my move"]');
  answers = false;
  robot.flag("crash");
  const state = await flasher().install(TARGET, { accessCode: "ZZZZ-9999" });
  assert.equal(state.result?.ok, false);
  assert.match(state.result?.text ?? "", /previous copy of the app was put back/);
  assert.equal(robot.read(`${APP_DIR}/release/VERSION`).trim(), "1.0.0");
  assert.equal(robot.read(`${APP_DIR}/data/moves.json`), '["my move"]');
  assert.equal(JSON.parse(robot.read(`${APP_DIR}/data/secrets.json`)).accessCode, "ABCD-2345", "a reinstall replaced the code phones already use");
  assert.equal(robot.log("systemctl").at(-1), `restart ${UNIT}`);
});

test("a copy that arrives damaged is not installed", async () => {
  const good = fs.readFileSync(path.join(bundleDir, "bundle.json"), "utf8");
  fs.writeFileSync(path.join(bundleDir, "bundle.json"), good.replace(/"sha256":"[0-9a-f]{8}/, '"sha256":"00000000'));
  try {
    const state = await flasher().install(TARGET, { accessCode: "ABCD-2345" });
    assert.equal(status(state, "copy"), "failed");
    assert.match(state.result?.text ?? "", /does not match/);
    assert.ok(!robot.has(`${APP_DIR}/release`) && !robot.has(`${APP_DIR}/bundle.part`));
  } finally {
    fs.writeFileSync(path.join(bundleDir, "bundle.json"), good);
  }
});

test("a duck whose identity key changed is not touched until that is confirmed", async () => {
  known["duck.test"] = "SHA256:someone-else";
  const refused = await flasher().install(TARGET, { accessCode: "ABCD-2345" });
  assert.equal(refused.result?.ok, false);
  assert.match(refused.result?.text ?? "", /identity key is not the one seen last time/);
  assert.ok(!robot.has(APP_DIR));
  const accepted = await flasher().install(TARGET, { accessCode: "ABCD-2345", acceptNewKey: true });
  assert.equal(accepted.result?.ok, true);
  assert.equal(known["duck.test"], "SHA256:pretend");
});

test("removing takes everything off, start-up entry included, or keeps the moves when asked", async () => {
  await flasher().install(TARGET, { accessCode: "ABCD-2345", keep: true });
  fs.writeFileSync(path.join(robot.root, APP_DIR, "data", "moves.json"), "[]");
  const kept = await flasher().remove(TARGET, true);
  assert.equal(kept.result?.ok, true, kept.result?.text);
  // Before anything is stopped or deleted, the duck is asked to let go of networks that live in the app's folder.
  assert.equal(status(kept, "brains"), "ok");
  assert.equal(detail(kept, "brains"), "The duck runs only its own networks.");
  assert.deepEqual(robot.log("app"), [`--onboard --root ${APP_DIR}/release --data ${APP_DIR}/data --robotd /run/robotd.sock --release-brains`]);
  assert.ok(robot.log("systemctl").indexOf(`stop ${UNIT}`) > 0);
  assert.ok(!robot.has(`${APP_DIR}/release`) && robot.has(`${APP_DIR}/data/moves.json`));
  assert.ok(!robot.has(`etc/systemd/system/${UNIT}`) && !robot.has(`etc/systemd/system/multi-user.target.wants/${UNIT}`) && !robot.has(`run/systemd/system/${UNIT}`));
  assert.deepEqual(robot.log("mount"), ["remount,rw", "remount,ro", "remount,rw", "remount,ro"]);
  const gone = await flasher().remove(TARGET);
  assert.equal(gone.result?.ok, true);
  assert.equal(status(gone, "brains"), "skipped");
  assert.equal(status(gone, "entry"), "skipped");
  assert.ok(!robot.has(APP_DIR));
  assert.ok(robot.has("var/lib/robot/robotd.toml"), "the duck's own settings were removed");
});

test("the plan says what will be done, and the service is a modest one", () => {
  assert.ok(plan({ keep: false }).some((line) => line.includes("Leave the system partition alone")));
  assert.ok(plan({ keep: true, pauseUpdates: true }).some((line) => line.includes("open the system partition")));
  const unit = unitFile();
  for (const line of ["User=microduck", "SupplementaryGroups=robot", "MemoryMax=256M", "Nice=10", "--onboard", "--robotd /run/robotd.sock"]) assert.ok(unit.includes(line), line);
  assert.ok(!unit.includes("'"), "a quote in the service file would break the command that writes it");
  assert.equal(quote("it's"), `'it'\\''s'`);
});

test("the whole install works through a real SSH connection, and a wrong password is explained", async () => {
  const server = await robot.listen();
  try {
    const viaSsh = flasher({ connect: connectSsh });
    const state = await viaSsh.install({ host: "127.0.0.1", port: server.port }, { accessCode: "ABCD-2345", keep: true });
    assert.equal(state.result?.ok, true, `${state.result?.text} ${JSON.stringify(state.steps.filter((s) => s.status === "failed"))}`);
    assert.equal(robot.read(`${APP_DIR}/release/VERSION`).trim(), "9.9.9");
    assert.equal(robot.read(`run/systemd/system/${UNIT}`), unitFile());
    assert.deepEqual(robot.log("mount"), ["remount,rw", "remount,ro"]);
    assert.match(known["127.0.0.1"], /^SHA256:[A-Za-z0-9+/]{43}$/);
    assert.ok(robot.asRoot.length > 3 && robot.asRoot.every((line) => line.startsWith("sudo -S -p '' sh -c ")));
    const [backup] = fs.readdirSync(backupDir);
    assert.match(execFileSync("tar", ["-tzf", path.join(backupDir, backup)]).toString(), /robot\/robotd\.toml/);

    const wrong = await flasher({ connect: connectSsh }).check({ host: "127.0.0.1", port: server.port, password: "quack" });
    assert.equal(wrong.result?.ok, false);
    assert.match(wrong.result?.text ?? "", /did not accept the login/);
  } finally {
    await server.close();
  }
  const nobody = await flasher({ connect: connectSsh }).check({ host: "127.0.0.1", port: server.port });
  assert.match(nobody.result?.text ?? "", /remote login is closed|Nothing answered|Could not log in/);
});

test("taking the app off a duck whose control service is down says how to be sure", async () => {
  await flasher().install(TARGET, { accessCode: "ABCD-2345" });
  robot.flag("robotd-down");
  const state = await flasher().remove(TARGET);
  assert.equal(state.result?.ok, true, state.result?.text);
  assert.equal(status(state, "brains"), "warn");
  assert.match(detail(state, "brains"), /nothing is listening.*sudo robotctl policy reset/s);
  // Asked once as the login, once more as that login with the control socket's group.
  assert.equal(robot.log("app").length, 2);
  assert.ok(robot.asRoot.some((line) => line.includes('sudo -u "$SUDO_USER" -g "$(stat -c %G /run/robotd.sock)"')));
  assert.ok(!robot.has(APP_DIR));
});
