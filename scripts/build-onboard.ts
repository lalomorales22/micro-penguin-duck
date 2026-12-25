// Builds the duck's own copy of the app: one program for the robot's computer
// (64-bit ARM Linux) with the pages and the 3D model beside it, packed into
// one archive the Duck page's "Flash now" sends over.
//
//   node scripts/build-onboard.ts            → onboard/dist/micro-penguin-duck-linux-arm64.tar.gz
//   node scripts/build-onboard.ts --host     also a copy for this computer, to try it here
//
// The robot has no Node and no package manager, so the server is compiled with
// Bun into a single self-contained program. The simulator is left out: on the
// duck, the duck is the stage.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PROJECT_ROOT } from "../shared/sim/node.ts";

const OUT = path.join(PROJECT_ROOT, "onboard", "dist");
const STAGE = path.join(OUT, "stage");
const NAME = "micro-penguin-duck";
const version = (JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8")) as { version: string }).version;

function findBun(): string {
  for (const candidate of [process.env.BUN, "bun", path.join(os.homedir(), ".bun", "bin", "bun")]) {
    if (candidate && spawnSync(candidate, ["--version"], { stdio: "ignore" }).status === 0) return candidate;
  }
  console.error("\n  Building the duck's copy needs Bun (https://bun.sh). Install it, then run this again:\n\n    curl -fsSL https://bun.sh/install | bash\n");
  process.exit(1);
}

function compile(bun: string, target: string, outfile: string): void {
  const result = spawnSync(bun, [
    "build", path.join(PROJECT_ROOT, "server", "main.ts"), "--compile", "--minify-syntax", `--target=${target}`, `--outfile=${outfile}`,
    "--define", 'process.env.MPD_BUILD="onboard"', "--define", `process.env.MPD_VERSION=${JSON.stringify(version)}`,
  ], { cwd: PROJECT_ROOT, stdio: ["ignore", "inherit", "inherit"] });
  if (result.status !== 0) {
    console.error(`\n  Could not build for ${target}.\n`);
    process.exit(1);
  }
}

const bun = findBun();
if (!fs.existsSync(path.join(PROJECT_ROOT, "dist", "index.html"))) {
  console.log("  Building the pages first…");
  execFileSync("npm", ["run", "--silent", "build"], { cwd: PROJECT_ROOT, stdio: "inherit" });
}
const render = path.join(PROJECT_ROOT, "public", "model", "render");
if (!fs.existsSync(path.join(render, "feet.json"))) {
  console.error("\n  The robot's 3D model is not installed yet. Run ./install.sh first.\n");
  process.exit(1);
}

fs.rmSync(STAGE, { recursive: true, force: true });
fs.mkdirSync(STAGE, { recursive: true });
console.log("  Compiling the server for the duck (64-bit ARM Linux)…");
compile(bun, "bun-linux-arm64", path.join(STAGE, NAME));
fs.cpSync(path.join(PROJECT_ROOT, "dist"), path.join(STAGE, "dist"), { recursive: true });
fs.cpSync(render, path.join(STAGE, "public", "model", "render"), { recursive: true });
fs.writeFileSync(path.join(STAGE, "VERSION"), `${version}\n`);

// The simulator must not have come along: it would never run there, and it is most of the weight.
const program = fs.readFileSync(path.join(STAGE, NAME));
for (const stowaway of ["mj_step", "onnxruntime"]) {
  if (program.includes(stowaway)) {
    console.error(`\n  The duck's copy still contains the simulator ("${stowaway}"). Check the MPD_BUILD guards in server/main.ts.\n`);
    process.exit(1);
  }
}

const archive = path.join(OUT, `${NAME}-linux-arm64.tar.gz`);
// Plain ustar, no macOS extras: the robot's tar is a small one.
execFileSync("tar", ["--no-xattrs", "--no-mac-metadata", "--format", "ustar", "-czf", archive, "-C", STAGE, "."], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
const bytes = fs.statSync(archive).size;
const sha256 = createHash("sha256").update(fs.readFileSync(archive)).digest("hex");
fs.writeFileSync(path.join(OUT, "bundle.json"), `${JSON.stringify({ name: NAME, version, target: "linux-arm64", file: path.basename(archive), bytes, sha256, builtAt: new Date().toISOString() }, null, 2)}\n`);
console.log(`  ${path.relative(PROJECT_ROOT, archive)}  ${(bytes / 1e6).toFixed(1)} MB`);

if (process.argv.includes("--host")) {
  const host = `bun-${process.platform}-${process.arch === "arm64" ? "arm64" : "x64"}`;
  console.log(`  Compiling a copy for this computer (${host})…`);
  compile(bun, host, path.join(OUT, `${NAME}-host`));
  console.log(`  Try it:  onboard/dist/${NAME}-host --root onboard/dist/stage --data /tmp/duck-data --robotd /path/to/robotd.sock`);
}
console.log("  done.");
