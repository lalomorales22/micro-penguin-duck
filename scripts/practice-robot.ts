// A practice duck you can leave running in a terminal.
//
//   node scripts/practice-robot.ts                       its control socket, like /run/robotd.sock on the robot
//   node scripts/practice-robot.ts --wifi                also its Wi-Fi door, with a setup code it prints
//   --socket /tmp/duck.sock   --wheels   --lane-port 9444   --name duck-test
//
// It is the simulator behind the real robot's protocol. Point the app at the
// socket (node server/main.ts --robotd /tmp/duck.sock), or type the address
// and setup code it prints into the Duck page, to rehearse without a duck.
import { randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { startFakeRobot } from "../server/duck/fake-robot.ts";
import { formatSetupCode } from "../server/duck/setup-code.ts";
import { PracticeRobot } from "../server/robot/practice-robot.ts";

const args = process.argv.slice(2);
const option = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

const socket = path.resolve(option("socket") ?? path.join(os.tmpdir(), "practice-duck.sock"));
const name = option("name") ?? "duck-practice";
const robot = await PracticeRobot.create({ name, footwear: args.includes("--wheels") ? "wheels" : "feet" });
await robot.listen(socket);
robot.start();
console.log(`\n  A practice duck is running.\n\n  Control socket:  ${socket}\n  Put it on stage: node server/main.ts --robotd ${socket}`);

let lane: { close(): Promise<void> } | null = null;
if (args.includes("--wifi")) {
  const code = { robotId: name, key: new Uint8Array(randomBytes(32)) };
  const fake = await startFakeRobot({ code, lanePort: Number(option("lane-port") ?? 0), handler: (method, params) => robot.handleOnLane(method, params) });
  lane = fake;
  // This is a pretend duck's code, made up a moment ago: showing it is the point.
  console.log(`\n  Wi-Fi door:      127.0.0.1:${fake.lanePort}\n  Setup code:      ${formatSetupCode(code)}`);
}
console.log("\n  Press Ctrl+C to stop.\n");

const stop = async (): Promise<void> => {
  await lane?.close();
  await robot.dispose();
  process.exit(0);
};
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
