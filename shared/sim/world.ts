// A compiled MuJoCo world with a duck in it, and the handful of addresses the
// rest of the app needs to read and place the robot. Runs unchanged in the
// browser, in a worker and in Node: the caller supplies the MuJoCo module and
// a way to read files.

import {
  HOME_POSE, MOUTH_CLOSED, SERVO_NAMES, SPAWN_HEIGHT, SPAWN_HEIGHT_ROLLERS, TIMESTEP, TRUNK_BODY,
  TRUNK_FREEJOINT, GYRO_SENSOR, robotXmlFor, type Footwear, type RobotVariant,
} from "../robot/spec.ts";
import { findId, idOf, nameOf, type MjData, type MjModel, type Mujoco } from "./mujoco.ts";
import { BALL_JOINT, BALL_RADIUS, sceneXml, type Prop } from "./scene.ts";

/** Reads a file below the app's asset root, e.g. `model/microduck/robot_walk.xml`. */
export type AssetReader = (path: string) => Promise<Uint8Array>;

export const MODEL_DIR = "model/microduck";

/** What scripts/prepare-assets.ts records about each robot file. */
export interface ModelManifest {
  source: { repo: string; commit: string };
  models: { file: string; meshes: string[]; mass: number; bytes: number }[];
}

export interface WorldOptions {
  variant: RobotVariant;
  props?: readonly Prop[];
  floorFriction?: number;
}

/** The friction the reference loop gives the skates' bearings. */
const WHEEL_FRICTIONLOSS = 0.003;

export interface World {
  readonly mujoco: Mujoco;
  readonly model: MjModel;
  readonly data: MjData;
  readonly variant: RobotVariant;
  readonly footwear: Footwear;
  readonly props: readonly Prop[];
  readonly trunkBody: number;
  /** Address of the trunk's free joint in qpos (7 values) and qvel (6 values). */
  readonly baseQpos: number;
  readonly baseDof: number;
  /** Address of the gyro's three values in sensordata. */
  readonly gyroAdr: number;
  /** The 15 servos in actuator order. */
  readonly servoNames: readonly string[];
  readonly servoQpos: Int32Array;
  readonly servoDof: Int32Array;
  /** Each servo's gear-play hinge (qpos / dof address), or -1 on a model without backlash. */
  readonly playQpos: Int32Array;
  readonly playDof: Int32Array;
  /** Ball free joint addresses, or -1 without a ball. */
  readonly ballQpos: number;
  readonly ballDof: number;
  /** The two foot sites (left, right). */
  readonly footSites: readonly [number, number];
  /** Trunk height above the feet when standing at HOME, metres. */
  readonly standingHeight: number;
  dispose(): void;
}

let manifestCache: Promise<ModelManifest> | null = null;

export function readManifest(read: AssetReader): Promise<ModelManifest> {
  manifestCache ??= read(`${MODEL_DIR}/manifest.json`).then((bytes) => JSON.parse(new TextDecoder().decode(bytes)) as ModelManifest);
  return manifestCache;
}

/**
 * Where the robot files live inside the engine's own (in-memory) file system.
 * Files are written there once per engine instance and compiled by path:
 * handing megabytes of mesh to MjVFS.addBuffer goes through the bindings one
 * byte at a time and takes ten seconds; this takes ten milliseconds.
 */
const FS_DIR = "/duck";
const installed = new WeakMap<Mujoco, Map<string, Promise<void>>>();
let sceneCounter = 0;

function install(mujoco: Mujoco, read: AssetReader, name: string): Promise<void> {
  let files = installed.get(mujoco);
  if (!files) {
    mujoco.FS.mkdirTree(`${FS_DIR}/assets`);
    files = new Map();
    installed.set(mujoco, files);
  }
  let pending = files.get(name);
  if (!pending) {
    const known = files;
    pending = read(`${MODEL_DIR}/${name}`).then((bytes) => mujoco.FS.writeFile(`${FS_DIR}/${name}`, bytes));
    known.set(name, pending);
    pending.catch(() => known.delete(name));
  }
  return pending;
}

export async function loadWorld(mujoco: Mujoco, read: AssetReader, options: WorldOptions): Promise<World> {
  const manifest = await readManifest(read);
  const robotFile = robotXmlFor(options.variant);
  const entry = manifest.models.find((m) => m.file === robotFile);
  if (!entry) throw new Error(`${robotFile} is not installed — run "npm run prepare-assets"`);

  await Promise.all([
    install(mujoco, read, robotFile),
    ...entry.meshes.map((mesh) => install(mujoco, read, `assets/${mesh}`)),
  ]);

  // The scene sits next to the robot file so that its include and the
  // robot's `meshdir="assets"` both resolve.
  const scenePath = `${FS_DIR}/scene-${sceneCounter++}.xml`;
  mujoco.FS.writeFile(scenePath, sceneXml(options));
  let model: MjModel;
  try {
    model = mujoco.MjModel.from_xml_path(scenePath);
  } finally {
    mujoco.FS.unlink(scenePath);
  }
  model.opt.timestep = TIMESTEP;
  const data = new mujoco.MjData(model);

  const freeJoint = idOf(mujoco, model, "JOINT", TRUNK_FREEJOINT);
  const gyro = idOf(mujoco, model, "SENSOR", GYRO_SENSOR);

  // Servos by actuator, never by position: on skates the passive wheel joints
  // sit between the leg joints in qpos.
  const servoNames: string[] = [];
  const servoQpos: number[] = [];
  const servoDof: number[] = [];
  for (let a = 0; a < model.nu; a++) {
    const jid = model.actuator_trnid[a * 2];
    servoNames.push(nameOf(mujoco, model, "JOINT", jid));
    servoQpos.push(model.jnt_qposadr[jid]);
    servoDof.push(model.jnt_dofadr[jid]);
  }
  if (servoNames.join() !== SERVO_NAMES.join()) {
    throw new Error(`${robotFile}: servo order is not the one the policies are trained on (${servoNames.join(", ")})`);
  }

  const playQpos = servoNames.map((name) => {
    const j = findId(mujoco, model, "JOINT", `passive_${name}_backlash`);
    return j >= 0 ? model.jnt_qposadr[j] : -1;
  });
  const playDof = servoNames.map((name) => {
    const j = findId(mujoco, model, "JOINT", `passive_${name}_backlash`);
    return j >= 0 ? model.jnt_dofadr[j] : -1;
  });

  let wheels = 0;
  for (let j = 0; j < model.njnt; j++) {
    const name = nameOf(mujoco, model, "JOINT", j);
    if (/^passive_.*wheel$/.test(name)) {
      model.dof_frictionloss[model.jnt_dofadr[j]] = WHEEL_FRICTIONLOSS;
      wheels++;
    }
  }

  const ballJoint = findId(mujoco, model, "JOINT", BALL_JOINT);
  const trunkBody = idOf(mujoco, model, "BODY", TRUNK_BODY);
  const footSites: [number, number] = [idOf(mujoco, model, "SITE", "left_foot"), idOf(mujoco, model, "SITE", "right_foot")];

  const world: World = {
    mujoco,
    model,
    data,
    variant: options.variant,
    footwear: wheels > 0 ? "wheels" : "feet",
    props: options.props ?? [],
    trunkBody,
    baseQpos: model.jnt_qposadr[freeJoint],
    baseDof: model.jnt_dofadr[freeJoint],
    gyroAdr: model.sensor_adr[gyro],
    servoNames,
    servoQpos: Int32Array.from(servoQpos),
    servoDof: Int32Array.from(servoDof),
    playQpos: Int32Array.from(playQpos),
    playDof: Int32Array.from(playDof),
    ballQpos: ballJoint >= 0 ? model.jnt_qposadr[ballJoint] : -1,
    ballDof: ballJoint >= 0 ? model.jnt_dofadr[ballJoint] : -1,
    footSites,
    standingHeight: 0,
    dispose() {
      data.delete();
      model.delete();
    },
  };
  // How high the trunk rides above the feet at HOME: the yardstick for "is it sitting".
  placeDuck(world);
  (world as { standingHeight: number }).standingHeight = trunkAboveFeet(world);
  return world;
}

/** Trunk height above the midpoint of the feet, along gravity, metres. */
export function trunkAboveFeet(world: World): number {
  const { xpos, site_xpos } = world.data;
  const [left, right] = world.footSites;
  return xpos[world.trunkBody * 3 + 2] - (site_xpos[left * 3 + 2] + site_xpos[right * 3 + 2]) / 2;
}

export interface Placement {
  x?: number;
  y?: number;
  /** Trunk height; defaults to the standing height for the footwear. */
  z?: number;
  yaw?: number;
  /** Roll and pitch, for dropping the duck on its side or its back. */
  roll?: number;
  pitch?: number;
  /** Servo angles by joint name; anything missing takes HOME. */
  pose?: Readonly<Record<string, number>>;
}

/** Put the duck somewhere, at rest, in a pose. Everything else in the world resets too. */
export function placeDuck(world: World, placement: Placement = {}): void {
  const { mujoco, model, data } = world;
  mujoco.mj_resetData(model, data);
  const qpos = data.qpos;
  const b = world.baseQpos;
  qpos[b] = placement.x ?? 0;
  qpos[b + 1] = placement.y ?? 0;
  qpos[b + 2] = placement.z ?? (world.footwear === "wheels" ? SPAWN_HEIGHT_ROLLERS : SPAWN_HEIGHT);
  const [w, x, y, z] = eulerQuat(placement.roll ?? 0, placement.pitch ?? 0, placement.yaw ?? 0);
  qpos[b + 3] = w;
  qpos[b + 4] = x;
  qpos[b + 5] = y;
  qpos[b + 6] = z;
  for (let k = 0; k < world.servoNames.length; k++) {
    const name = world.servoNames[k];
    const fallback = name === "mouth" ? MOUTH_CLOSED : HOME_POSE[name];
    qpos[world.servoQpos[k]] = placement.pose?.[name] ?? fallback;
  }
  mujoco.mj_forward(model, data);
}

/** Teleport the ball (if the world has one) to rest at a floor position. */
export function placeBall(world: World, x: number, y: number): void {
  if (world.ballQpos < 0) return;
  const { qpos, qvel } = world.data;
  qpos.set([x, y, BALL_RADIUS, 1, 0, 0, 0], world.ballQpos);
  for (let i = 0; i < 6; i++) qvel[world.ballDof + i] = 0;
}

/** ZYX (yaw, pitch, roll) Euler angles to a [w, x, y, z] quaternion. */
export function eulerQuat(roll: number, pitch: number, yaw: number): [number, number, number, number] {
  const cr = Math.cos(roll / 2), sr = Math.sin(roll / 2);
  const cp = Math.cos(pitch / 2), sp = Math.sin(pitch / 2);
  const cy = Math.cos(yaw / 2), sy = Math.sin(yaw / 2);
  return [
    cr * cp * cy + sr * sp * sy,
    sr * cp * cy - cr * sp * sy,
    cr * sp * cy + sr * cp * sy,
    cr * cp * sy - sr * sp * cy,
  ];
}

/** Where the trunk is and which way it faces. */
export interface BasePose { x: number; y: number; z: number; yaw: number; roll: number; pitch: number }

export function basePose(world: World): BasePose {
  const q = world.data.qpos;
  const b = world.baseQpos;
  const w = q[b + 3], x = q[b + 4], y = q[b + 5], z = q[b + 6];
  return {
    x: q[b],
    y: q[b + 1],
    z: q[b + 2],
    yaw: Math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z)),
    pitch: Math.asin(Math.max(-1, Math.min(1, 2 * (w * y - z * x)))),
    roll: Math.atan2(2 * (w * x + y * z), 1 - 2 * (x * x + y * y)),
  };
}

/**
 * Gravity direction in the trunk frame: (0, 0, -1) upright. This is the
 * second block of every observation, and the app's "has it fallen" signal.
 */
export function projectedGravity(world: World, out: Float32Array | Float64Array | number[], offset = 0): void {
  const q = world.data.xquat;
  const i = world.trunkBody * 4;
  const w = q[i], x = q[i + 1], y = q[i + 2], z = q[i + 3];
  // v - w*t + xyz x t with t = 2 * (xyz x v), v = (0, 0, -1)
  const tx = -2 * y, ty = 2 * x;
  out[offset] = -w * tx + (y * 0 - z * ty);
  out[offset + 1] = -w * ty + (z * tx - x * 0);
  out[offset + 2] = -1 + (x * ty - y * tx);
}
