// A pretend Microduck to rehearse "Flash now" against, before a real one is on the table.
//
//   node scripts/pretend-duck.ts          its login door on 127.0.0.1:2222 (microduck / microduck)
//   ./start.sh --port 4748                the app, on another port: the duck's copy takes 4747
//   Duck page, Flash now                  address 127.0.0.1, and under "Login details" the port 2222
//
//   --port 2222        another port for the login door
//   --unhealthy  --full  --noexec  --stuck  --crash     a duck with that problem, to see what the app says
//
// What is real: the installer's own command lines, run by a real shell through a real SSH
// connection; the archive is copied over, checked and unpacked; and when the installer starts
// the service, the duck's copy of the app really starts and drives a practice duck through
// the robot's own control protocol. Sending moves and brains to it, and taking it off again,
// work as they will on the robot.
//
// What is pretend: the duck's disk is a folder in this computer's temp directory, the system
// tools (systemctl, mount, robotctl…) are stand-ins, and the program that runs is this
// computer's build of the app rather than the ARM one in the archive. What a real Microduck's
// system says to all this is the one thing a rehearsal cannot show.
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { APP_DIR, APP_PORT, UNIT } from "../server/robot/flash.ts";
import { PracticeRobot } from "../server/robot/practice-robot.ts";
import { PROJECT_ROOT } from "../shared/sim/node.ts";
import { PretendRobot } from "../tests/pretend-robot.ts";

const args = process.argv.slice(2);
const option = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const doorPort = Number(option("port") ?? 2222);

/** Is anything listening on this port of this computer? */
const taken = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const probe = net.connect({ host: "127.0.0.1", port });
    probe.once("connect", () => (probe.destroy(), resolve(true)));
    probe.once("error", () => resolve(false));
  });

if (await taken(APP_PORT)) {
  console.error(`\n  Port ${APP_PORT} is in use, most likely by the app itself.\n  The duck's copy needs that port, as it will on the real duck. Stop the app, start it\n  again on another port, and run this again:\n\n    ./start.sh --port 4748\n`);
  process.exit(1);
}

const duck = new PretendRobot();
const FLAGS: Record<string, string> = { unhealthy: "unhealthy", full: "full", noexec: "noexec", stuck: "readonly-stuck", crash: "crash" };
for (const [word, flag] of Object.entries(FLAGS)) if (args.includes(`--${word}`)) duck.flag(flag);

// The robot's control service: the simulator behind the real robot's protocol, at the place the app expects it.
const socket = path.join(duck.root, "run", "robotd.sock");
fs.rmSync(socket, { force: true });
const robot = await PracticeRobot.create({ name: "duck-pretend", footwear: "feet" });
await robot.listen(socket);
robot.start();

let door: { port: number; close(): Promise<void> };
try {
  door = await duck.listen(doorPort);
} catch {
  console.error(`\n  Port ${doorPort} is in use. Pick another:  node scripts/pretend-duck.ts --port 2223\n`);
  await robot.dispose();
  duck.dispose();
  process.exit(1);
}

// ---- the stand-in for systemd: start and stop the duck's copy of the app when the installer says so ----

const release = path.join(duck.root, APP_DIR, "release");
const program = path.join(release, "micro-penguin-duck");
let app: ChildProcess | null = null;

function halt(): void {
  app?.kill("SIGTERM");
  app = null;
}

function launch(): void {
  halt();
  if (!fs.existsSync(path.join(release, "dist", "index.html"))) return;
  // The archive holds the program for the robot's ARM computer. This computer runs the same code its own way,
  // from the same place, so everything else the installer does to that file still holds.
  fs.writeFileSync(program, `#!/bin/sh\nexec "${process.execPath}" --disable-warning=ExperimentalWarning "${path.join(PROJECT_ROOT, "server", "main.ts")}" "$@"\n`, { mode: 0o755 });
  const child = spawn(program, ["--onboard", "--root", release, "--data", path.join(duck.root, APP_DIR, "data"), "--port", String(APP_PORT), "--robotd", socket, "--no-open"], { stdio: ["ignore", "ignore", "inherit"] });
  child.on("exit", () => {
    if (app === child) app = null;
  });
  app = child;
  console.log(`  The installer started the duck's copy of the app: http://127.0.0.1:${APP_PORT}`);
}

let seen = 0;
const watch = setInterval(() => {
  const lines = duck.log("systemctl");
  for (const line of lines.slice(seen)) {
    if (line === `restart ${UNIT}` || line === `start ${UNIT}`) launch();
    else if (line.startsWith(`stop ${UNIT}`)) {
      if (app) console.log("  The installer stopped the duck's copy of the app.");
      halt();
    }
  }
  seen = lines.length;
}, 250);

console.log(`
  A pretend duck is waiting to be flashed.

  1. Start the app on another port (the duck's copy takes ${APP_PORT}):    ./start.sh --port 4748
  2. Duck page, "Flash now": type the address 127.0.0.1, then open
     "Login details" and set the port to ${door.port}. The login is the stock one.
  3. Press "Check the duck", then "Install on the duck".

  Its disk is this folder, and nothing outside it is touched:
    ${duck.root}
  Every run is a brand-new duck, so the app will ask you to confirm that it "was reset".

  Press Ctrl+C to stop; the folder is removed.
`);

let stopping = false;
const stop = async (): Promise<void> => {
  if (stopping) return;
  stopping = true;
  clearInterval(watch);
  halt();
  await door.close().catch(() => undefined);
  await robot.dispose();
  duck.dispose();
  process.exit(0);
};
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
