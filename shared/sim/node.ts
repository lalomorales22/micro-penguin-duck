// Node-side loading of the same physics and inference engines the browser
// uses, for the server (move validation, training) and the test suite.
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Mujoco } from "./mujoco.ts";
import type { AssetReader } from "./world.ts";

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const PUBLIC_DIR = path.join(PROJECT_ROOT, "public");

let mujocoPromise: Promise<Mujoco> | null = null;

/** The MuJoCo WebAssembly module, instantiated once per process. */
export function loadMujoco(): Promise<Mujoco> {
  mujocoPromise ??= import("@mujoco/mujoco").then((m) => m.default() as unknown as Promise<Mujoco>);
  return mujocoPromise;
}

/** Reads assets from a directory on disk (by default the app's `public/`). */
export function diskReader(root: string = PUBLIC_DIR): AssetReader {
  return async (relative) => {
    const file = path.resolve(root, relative);
    if (file !== root && !file.startsWith(root + path.sep)) throw new Error(`asset path escapes its root: ${relative}`);
    return new Uint8Array(await fs.readFile(file));
  };
}
