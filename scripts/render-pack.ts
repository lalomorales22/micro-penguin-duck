// Builds what the 3D view draws: one light mesh per robot body, cut down from
// the production CAD meshes the physics engine loads.
//
//   public/model/render/feet.json + feet.bin      the duck on its feet
//   public/model/render/wheels.json + wheels.bin  the duck on its roller skates
//
// The viewer never needs the physics engine: it loads a pack and moves each
// body to the position and rotation the simulator (or the real robot) reports.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { MeshoptSimplifier } from "meshoptimizer";
import type { KinematicBody, Kinematics } from "../shared/robot/kinematics.ts";
import { TRUNK_BODY, type Footwear, type RobotVariant } from "../shared/robot/spec.ts";
import { findId, nameOf, type Mujoco } from "../shared/sim/mujoco.ts";
import { loadWorld, type AssetReader } from "../shared/sim/world.ts";

export const RENDER_DIR = "model/render";
export const RENDER_PACK_VERSION = 2;
const HINGE_JOINT = 3;

/** The production models mark everything that is only there to be looked at as group 2. */
const VISUAL_GROUP = 2;
const MESH_GEOM = 7;
/** Share of each part's triangles to keep, and how far (relative to the part's size) a surface may move. */
const KEEP = 0.22;
const MAX_ERROR = 0.012;
const SMALL_PART = 300;

const SOURCES: readonly { footwear: Footwear; variant: RobotVariant }[] = [
  { footwear: "feet", variant: { footwear: "feet", collisions: "full", backlash: false } },
  { footwear: "wheels", variant: { footwear: "wheels", collisions: "full", backlash: false } },
];

export interface RenderPackBody {
  name: string;
  /** [byte offset, element count] into the .bin file. */
  positions: [number, number];
  colors: [number, number];
  indices: [number, number];
}

export interface RenderPack {
  version: number;
  footwear: Footwear;
  bin: string;
  triangles: number;
  bodies: RenderPackBody[];
  /** How the bodies hang together, so a duck can be drawn from its joint angles alone. */
  kinematics: Kinematics;
}

interface Part { positions: Float32Array; indices: Uint32Array }

function simplify(vertices: Float32Array, faces: Int32Array): Part {
  let indices: Uint32Array = Uint32Array.from(faces);
  if (indices.length / 3 > SMALL_PART) {
    const target = Math.max(SMALL_PART * 3, Math.floor((indices.length * KEEP) / 3) * 3);
    [indices] = MeshoptSimplifier.simplify(indices, vertices, 3, target, MAX_ERROR);
  }
  // Drop the vertices nothing refers to any more.
  const remap = new Int32Array(vertices.length / 3).fill(-1);
  const kept: number[] = [];
  const out = new Uint32Array(indices.length);
  for (let i = 0; i < indices.length; i++) {
    const v = indices[i];
    if (remap[v] < 0) {
      remap[v] = kept.length / 3;
      kept.push(vertices[v * 3], vertices[v * 3 + 1], vertices[v * 3 + 2]);
    }
    out[i] = remap[v];
  }
  return { positions: Float32Array.from(kept), indices: out };
}

/** Rotate v by the unit quaternion [w, x, y, z]. */
function rotate(q: ArrayLike<number>, qi: number, x: number, y: number, z: number): [number, number, number] {
  const w = q[qi], qx = q[qi + 1], qy = q[qi + 2], qz = q[qi + 3];
  const tx = 2 * (qy * z - qz * y), ty = 2 * (qz * x - qx * z), tz = 2 * (qx * y - qy * x);
  return [x + w * tx + (qy * tz - qz * ty), y + w * ty + (qz * tx - qx * tz), z + w * tz + (qx * ty - qy * tx)];
}

export async function buildRenderPacks(mujoco: Mujoco, read: AssetReader, publicDir: string): Promise<{ footwear: Footwear; triangles: number; bytes: number }[]> {
  await MeshoptSimplifier.ready;
  const outDir = path.join(publicDir, RENDER_DIR);
  fs.mkdirSync(outDir, { recursive: true });
  const report: { footwear: Footwear; triangles: number; bytes: number }[] = [];

  for (const { footwear, variant } of SOURCES) {
    const world = await loadWorld(mujoco, read, { variant });
    const m = world.model;
    const cache = new Map<number, Part>();
    const perBody = new Map<number, { positions: number[]; colors: number[]; indices: number[] }>();

    for (let g = 0; g < m.ngeom; g++) {
      if (m.geom_group[g] !== VISUAL_GROUP || m.geom_type[g] !== MESH_GEOM) continue;
      const mesh = m.geom_dataid[g];
      if (mesh < 0) continue;
      let part = cache.get(mesh);
      if (!part) {
        const v0 = m.mesh_vertadr[mesh], vn = m.mesh_vertnum[mesh];
        const f0 = m.mesh_faceadr[mesh], fn = m.mesh_facenum[mesh];
        part = simplify(m.mesh_vert.slice(v0 * 3, (v0 + vn) * 3), m.mesh_face.slice(f0 * 3, (f0 + fn) * 3));
        cache.set(mesh, part);
      }
      const body = m.geom_bodyid[g];
      let target = perBody.get(body);
      if (!target) perBody.set(body, (target = { positions: [], colors: [], indices: [] }));
      const mat = m.geom_matid[g];
      const rgba = mat >= 0 ? m.mat_rgba.subarray(mat * 4, mat * 4 + 3) : m.geom_rgba.subarray(g * 4, g * 4 + 3);
      const color = [Math.round(rgba[0] * 255), Math.round(rgba[1] * 255), Math.round(rgba[2] * 255)];
      const base = target.positions.length / 3;
      const px = m.geom_pos[g * 3], py = m.geom_pos[g * 3 + 1], pz = m.geom_pos[g * 3 + 2];
      for (let i = 0; i < part.positions.length; i += 3) {
        const [x, y, z] = rotate(m.geom_quat, g * 4, part.positions[i], part.positions[i + 1], part.positions[i + 2]);
        target.positions.push(x + px, y + py, z + pz);
        target.colors.push(color[0], color[1], color[2]);
      }
      for (let i = 0; i < part.indices.length; i++) target.indices.push(part.indices[i] + base);
    }

    const chunks: Buffer[] = [];
    let offset = 0;
    const push = (bytes: Uint8Array): number => {
      const at = offset;
      chunks.push(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
      offset += bytes.byteLength;
      const pad = (4 - (offset % 4)) % 4;
      if (pad) {
        chunks.push(Buffer.alloc(pad));
        offset += pad;
      }
      return at;
    };

    // The skeleton: every body from the trunk down, with the joint that moves it.
    const trunk = findId(mujoco, m, "BODY", TRUNK_BODY);
    const servoOf = new Map<number, number>();
    for (let a = 0; a < m.nu; a++) servoOf.set(m.actuator_trnid[a * 2], a);
    const slot = new Map<number, number>();
    const skeleton: KinematicBody[] = [];
    const three = (a: ArrayLike<number>, i: number): [number, number, number] => [a[i * 3], a[i * 3 + 1], a[i * 3 + 2]];
    for (let b = trunk; b < m.nbody; b++) {
      const parent = m.body_parentid[b];
      if (b !== trunk && !slot.has(parent)) continue;
      const joints: KinematicBody["joints"] = [];
      for (let j = m.body_jntadr[b]; b !== trunk && j >= 0 && j < m.body_jntadr[b] + m.body_jntnum[b]; j++) {
        if (m.jnt_type[j] !== HINGE_JOINT) throw new Error(`${nameOf(mujoco, m, "JOINT", j)}: only hinge joints can be drawn from joint angles`);
        joints.push({ servo: servoOf.get(j) ?? -1, axis: three(m.jnt_axis, j), anchor: three(m.jnt_pos, j), ref: m.qpos0[m.jnt_qposadr[j]] });
      }
      const mesh = perBody.get(b);
      let box: KinematicBody["box"] = null;
      if (mesh && mesh.positions.length) {
        box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
        for (let i = 0; i < mesh.positions.length; i++) {
          const axis = i % 3;
          box[axis] = Math.min(box[axis], mesh.positions[i]);
          box[axis + 3] = Math.max(box[axis + 3], mesh.positions[i]);
        }
      }
      slot.set(b, skeleton.length);
      skeleton.push({
        name: nameOf(mujoco, m, "BODY", b),
        parent: b === trunk ? -1 : (slot.get(parent) as number),
        pos: b === trunk ? [0, 0, 0] : three(m.body_pos, b),
        quat: b === trunk ? [1, 0, 0, 0] : [m.body_quat[b * 4], m.body_quat[b * 4 + 1], m.body_quat[b * 4 + 2], m.body_quat[b * 4 + 3]],
        joints,
        box,
      });
    }
    const round = (x: number): number => Number(x.toFixed(6));
    const kinematics: Kinematics = {
      bodies: skeleton.map((body) => ({
        ...body,
        pos: body.pos.map(round) as [number, number, number],
        quat: body.quat.map(round) as [number, number, number, number],
        joints: body.joints.map((joint) => ({ ...joint, axis: joint.axis.map(round) as [number, number, number], anchor: joint.anchor.map(round) as [number, number, number] })),
        box: body.box ? (body.box.map(round) as KinematicBody["box"]) : null,
      })),
    };

    const bodies: RenderPackBody[] = [];
    let triangles = 0;
    for (const [body, mesh] of [...perBody].sort((a, b) => a[0] - b[0])) {
      const positions = Float32Array.from(mesh.positions);
      const colors = Uint8Array.from(mesh.colors);
      const indices = Uint32Array.from(mesh.indices);
      bodies.push({
        name: nameOf(mujoco, m, "BODY", body),
        positions: [push(new Uint8Array(positions.buffer)), positions.length],
        colors: [push(colors), colors.length],
        indices: [push(new Uint8Array(indices.buffer)), indices.length],
      });
      triangles += indices.length / 3;
    }
    world.dispose();

    const bin = Buffer.concat(chunks);
    const pack: RenderPack = { version: RENDER_PACK_VERSION, footwear, bin: `${footwear}.bin`, triangles, bodies, kinematics };
    fs.writeFileSync(path.join(outDir, `${footwear}.bin`), bin);
    fs.writeFileSync(path.join(outDir, `${footwear}.bin.gz`), zlib.gzipSync(bin, { level: 9 }));
    fs.writeFileSync(path.join(outDir, `${footwear}.json`), JSON.stringify(pack) + "\n");
    report.push({ footwear, triangles, bytes: bin.length });
  }
  return report;
}
