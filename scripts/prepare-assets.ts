// One-time setup: gather everything the app needs that is not ours to commit.
//
//   node scripts/prepare-assets.ts [--rl <microduck_rl checkout>] [--skip-policies] [--force]
//
//   public/model/microduck/ the production robot models + meshes (from microduck_rl)
//   public/model/render/    light meshes for the 3D view, cut down from those
//   public/policies/official/ Pollen's official policy set, pinned by SHA-256
//
// Robot meshes are CC BY-NC-SA 4.0 and the policies are Pollen's; both stay
// out of git (see .gitignore) and are fetched from their source instead.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { ROBOT_FILES, SERVO_NAMES } from "../shared/robot/spec.ts";
import { OFFICIAL_SET } from "../shared/robot/official-policies.ts";
import { PROJECT_ROOT, PUBLIC_DIR, diskReader, loadMujoco } from "../shared/sim/node.ts";
import { nameOf } from "../shared/sim/mujoco.ts";
import { buildRenderPacks } from "./render-pack.ts";

const { values: args } = parseArgs({
  options: {
    rl: { type: "string" },
    "skip-policies": { type: "boolean", default: false },
    force: { type: "boolean", default: false },
  },
});

const RL_REPO = "https://github.com/pollen-robotics/microduck_rl";
/** The commit the app's robot spec was written against. A fresh install fetches exactly this one. */
const RL_COMMIT = "5cb94acc14fdaeca0e0e2b20e076b18761db0aaf";
const ROBOT_SUBDIR = "src/mjlab_microduck/robot/microduck";
/** Total mass each kind of robot must come out at, kg (the skates add about 18 g). */
const EXPECTED_MASS = { feet: [0.80, 0.84], wheels: [0.82, 0.86] } as const;

const log = (message: string) => console.log(message);
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function copyIfChanged(from: string, to: string): boolean {
  const bytes = fs.readFileSync(from);
  if (!args.force && fs.existsSync(to) && fs.statSync(to).size === bytes.length && sha256(fs.readFileSync(to)) === sha256(bytes)) {
    return false;
  }
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.writeFileSync(to, bytes);
  return true;
}

// --- 2. Robot models ---------------------------------------------------------

function findRlCheckout(): string {
  const candidates = [
    args.rl,
    process.env.MICRODUCK_RL,
    path.resolve(PROJECT_ROOT, "../microduck_rl"),
    path.join(PROJECT_ROOT, ".cache/microduck_rl"),
  ].filter((p): p is string => Boolean(p));
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, ROBOT_SUBDIR, "robot_groundcontact.xml"))) return candidate;
  }
  const target = path.join(PROJECT_ROOT, ".cache/microduck_rl");
  log(`models     no microduck_rl checkout found; fetching ${RL_REPO} into ${path.relative(PROJECT_ROOT, target)} …`);
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(target, { recursive: true });
  const git = (...argv: string[]): void => void execFileSync("git", ["-C", target, ...argv], { stdio: "inherit" });
  git("init", "--quiet");
  git("remote", "add", "origin", RL_REPO);
  try {
    git("fetch", "--quiet", "--depth", "1", "origin", RL_COMMIT);
  } catch {
    log("models     that exact commit could not be fetched; using the newest one instead (the checks below still apply)");
    git("fetch", "--quiet", "--depth", "1", "origin", "HEAD");
  }
  git("-c", "advice.detachedHead=false", "checkout", "--quiet", "FETCH_HEAD");
  return target;
}

async function installModels(): Promise<void> {
  const checkout = findRlCheckout();
  const sourceDir = path.join(checkout, ROBOT_SUBDIR);
  const targetDir = path.join(PUBLIC_DIR, "model/microduck");
  let commit = "unknown";
  try {
    commit = execFileSync("git", ["-C", checkout, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  } catch { /* not a git checkout: keep "unknown" */ }

  const mujoco = await loadMujoco();
  const models: { file: string; meshes: string[]; mass: number; bytes: number }[] = [];
  const wanted = new Set<string>();
  const checked = new Set<string>();
  let copied = 0;

  for (const { file, variant } of ROBOT_FILES) {
    const xml = fs.readFileSync(path.join(sourceDir, file), "utf8");
    const meshes = [...new Set([...xml.matchAll(/<mesh\b[^>]*\bfile="([^"]+)"/g)].map((m) => m[1]))].sort();
    if (copyIfChanged(path.join(sourceDir, file), path.join(targetDir, file))) copied++;
    let bytes = Buffer.byteLength(xml);
    for (const mesh of meshes) {
      if (mesh.includes("..") || path.isAbsolute(mesh)) throw new Error(`${file}: refusing mesh path ${mesh}`);
      const target = path.join(targetDir, "assets", mesh);
      if (copyIfChanged(path.join(sourceDir, "assets", mesh), target)) copied++;
      wanted.add(mesh);
      bytes += fs.statSync(target).size;
    }

    // Compile it with the engine the app runs, and check it is the robot we think it is.
    mujoco.FS.mkdirTree("/check/assets");
    mujoco.FS.writeFile(`/check/${file}`, new Uint8Array(fs.readFileSync(path.join(targetDir, file))));
    for (const mesh of meshes) {
      if (checked.has(mesh)) continue;
      checked.add(mesh);
      mujoco.FS.writeFile(`/check/assets/${mesh}`, new Uint8Array(fs.readFileSync(path.join(targetDir, "assets", mesh))));
    }
    const model = mujoco.MjModel.from_xml_path(`/check/${file}`);
    let mass = 0;
    for (let b = 1; b < model.nbody; b++) mass += model.body_mass[b];
    const servos: string[] = [];
    for (let a = 0; a < model.nu; a++) servos.push(nameOf(mujoco, model, "JOINT", model.actuator_trnid[a * 2]));
    let backlashJoints = 0;
    for (let j = 0; j < model.njnt; j++) if (/^passive_.*_backlash$/.test(nameOf(mujoco, model, "JOINT", j))) backlashJoints++;
    model.delete();
    if ((backlashJoints > 0) !== variant.backlash) throw new Error(`${file}: expected ${variant.backlash ? "backlash joints" : "no backlash joints"}, found ${backlashJoints}`);
    const [lo, hi] = EXPECTED_MASS[variant.footwear];
    if (!(mass >= lo && mass <= hi)) throw new Error(`${file}: total mass ${mass.toFixed(4)} kg is outside ${lo}–${hi} kg`);
    if (servos.join() !== SERVO_NAMES.join()) {
      throw new Error(`${file}: servo order changed upstream (${servos.join(", ")}); the app's robot spec needs updating first`);
    }
    models.push({ file, meshes, mass: Number(mass.toFixed(5)), bytes });
  }

  // Drop meshes no installed model references any more.
  const assetsDir = path.join(targetDir, "assets");
  for (const existing of fs.readdirSync(assetsDir)) {
    if (!wanted.has(existing)) fs.rmSync(path.join(assetsDir, existing));
  }

  const manifest = { source: { repo: RL_REPO, commit }, models };
  fs.writeFileSync(path.join(targetDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  log(`models     ${models.length} robot models, ${wanted.size} meshes from microduck_rl@${commit.slice(0, 8)} ${copied ? `(${copied} file(s) updated)` : "(up to date)"}`);
  for (const m of models) log(`           ${m.file.padEnd(34)} ${m.mass.toFixed(4)} kg  ${(m.bytes / 1e6).toFixed(1)} MB`);
}

// --- 3. Official policies ----------------------------------------------------

async function installPolicies(): Promise<void> {
  const dir = path.join(PUBLIC_DIR, "policies/official");
  fs.mkdirSync(dir, { recursive: true });
  let fetched = 0;
  for (const policy of [OFFICIAL_SET.manifest, ...OFFICIAL_SET.policies]) {
    const target = path.join(dir, policy.file);
    if (fs.existsSync(target) && sha256(fs.readFileSync(target)) === policy.sha256) continue;
    const url = `https://huggingface.co/${OFFICIAL_SET.repo}/resolve/${OFFICIAL_SET.revision}/${policy.file}`;
    const response = await fetch(url, { redirect: "follow" });
    if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    const digest = sha256(bytes);
    if (digest !== policy.sha256) {
      throw new Error(`${policy.file}: downloaded file hashes to ${digest}, expected ${policy.sha256}. Not installing it.`);
    }
    fs.writeFileSync(target, bytes);
    fetched++;
  }
  log(`policies   ${OFFICIAL_SET.policies.length} official policies (${OFFICIAL_SET.repo}@${OFFICIAL_SET.revision}) ${fetched ? `(${fetched} downloaded)` : "(up to date)"}`);
}

async function installRenderPacks(): Promise<void> {
  const packs = await buildRenderPacks(await loadMujoco(), diskReader(), PUBLIC_DIR);
  for (const pack of packs) {
    log(`3D view    ${pack.footwear.padEnd(6)} ${String(pack.triangles).padStart(7)} triangles  ${(pack.bytes / 1e6).toFixed(1)} MB`);
  }
}

await installModels();
await installRenderPacks();
if (!args["skip-policies"]) await installPolicies();
fs.rmSync(path.join(PUBLIC_DIR, "vendor"), { recursive: true, force: true });
log("done.");
