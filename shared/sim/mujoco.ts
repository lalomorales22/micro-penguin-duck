// A thin, hand-written typing over the parts of the official @mujoco/mujoco
// WebAssembly bindings this app touches. The package's own declarations type
// every array as `any`; these say what the arrays are.
//
// Nothing here loads the runtime: the browser fetches it as a static file and
// Node imports the package, so callers pass a `Mujoco` in (see
// src/lib/platform.ts and shared/sim/node.ts).

/**
 * A MuJoCo array view. The WASM heap can grow and detach earlier views, so
 * never cache one across a step or a compile: re-read it from model/data.
 */
export type MjFloats = Float64Array;
export type MjInts = Int32Array;

export interface MjOption {
  timestep: number;
  gravity: MjFloats;
}

export interface MjModel {
  readonly nq: number;
  readonly nv: number;
  readonly nu: number;
  readonly nbody: number;
  readonly njnt: number;
  readonly ngeom: number;
  readonly nmesh: number;
  readonly nmat: number;
  readonly nkey: number;
  readonly nsensor: number;
  readonly nsensordata: number;
  readonly nsite: number;
  readonly opt: MjOption;

  readonly body_mass: MjFloats;
  readonly body_parentid: MjInts;
  /** Where each body sits in its parent's frame: [nbody, 3] and [nbody, 4] (w, x, y, z). */
  readonly body_pos: MjFloats;
  readonly body_quat: MjFloats;
  readonly body_jntadr: MjInts;
  readonly body_jntnum: MjInts;
  /** Hinge axes and anchor points in the body's frame, [njnt, 3] each. */
  readonly jnt_axis: MjFloats;
  readonly jnt_pos: MjFloats;
  readonly qpos0: MjFloats;

  readonly jnt_type: MjInts;
  readonly jnt_qposadr: MjInts;
  readonly jnt_dofadr: MjInts;
  readonly jnt_bodyid: MjInts;
  /** [njnt, 2] hinge limits. (The boolean jnt_limited array cannot cross the WebAssembly boundary.) */
  readonly jnt_range: MjFloats;

  readonly dof_damping: MjFloats;
  readonly dof_frictionloss: MjFloats;
  readonly dof_armature: MjFloats;
  /** [nv, 2] solver reference of the joint-friction constraint. */
  readonly dof_solref: MjFloats;
  /** [nv, 5] solver impedance of the joint-friction constraint. */
  readonly dof_solimp: MjFloats;

  readonly actuator_trnid: MjInts;
  readonly actuator_gaintype: MjInts;
  readonly actuator_biastype: MjInts;
  readonly actuator_dyntype: MjInts;
  readonly actuator_gainprm: MjFloats;
  readonly actuator_biasprm: MjFloats;
  readonly actuator_gear: MjFloats;
  readonly actuator_ctrlrange: MjFloats;
  readonly actuator_forcerange: MjFloats;

  readonly geom_type: MjInts;
  readonly geom_bodyid: MjInts;
  readonly geom_dataid: MjInts;
  readonly geom_group: MjInts;
  readonly geom_matid: MjInts;
  readonly geom_size: MjFloats;
  /** [ngeom, 3] and [ngeom, 4]: each geom's frame in its body. */
  readonly geom_pos: MjFloats;
  readonly geom_quat: MjFloats;
  readonly geom_rgba: Float32Array;
  readonly geom_friction: MjFloats;
  readonly geom_contype: MjInts;
  readonly geom_conaffinity: MjInts;
  readonly mat_rgba: Float32Array;

  readonly mesh_vertadr: MjInts;
  readonly mesh_vertnum: MjInts;
  readonly mesh_vert: Float32Array;
  readonly mesh_normal: Float32Array;
  readonly mesh_faceadr: MjInts;
  readonly mesh_facenum: MjInts;
  readonly mesh_face: MjInts;

  readonly sensor_adr: MjInts;
  readonly sensor_dim: MjInts;

  readonly key_qpos: MjFloats;
  readonly key_ctrl: MjFloats;

  delete(): void;
}

export interface MjData {
  time: number;
  readonly qpos: MjFloats;
  readonly qvel: MjFloats;
  readonly ctrl: MjFloats;
  readonly sensordata: MjFloats;
  readonly xpos: MjFloats;
  readonly xquat: MjFloats;
  readonly xmat: MjFloats;
  readonly geom_xpos: MjFloats;
  readonly geom_xmat: MjFloats;
  readonly site_xpos: MjFloats;
  readonly xfrc_applied: MjFloats;
  readonly qfrc_bias: MjFloats;
  readonly qfrc_constraint: MjFloats;
  readonly qfrc_actuator: MjFloats;
  readonly cfrc_ext: MjFloats;
  /** Number of active constraint rows; efc_* hold exactly this many. */
  readonly nefc: number;
  readonly ncon: number;
  readonly efc_type: MjInts;
  readonly efc_id: MjInts;
  readonly efc_force: MjFloats;
  delete(): void;
}

export interface MjVFS {
  /** Slow for large files: the bindings copy the buffer one element at a time. Prefer `FS`. */
  addBuffer(name: string, data: Uint8Array): void;
  deleteFile(name: string): void;
  delete(): void;
}

/** The engine's in-memory file system (Emscripten's). */
export interface MjFS {
  mkdirTree(path: string): void;
  writeFile(path: string, data: Uint8Array | string): void;
  readFile(path: string): Uint8Array;
  unlink(path: string): void;
}

interface EnumValue { readonly value: number }

export interface Mujoco {
  MjVFS: new () => MjVFS;
  FS: MjFS;
  MjModel: {
    from_xml_string(xml: string, vfs?: MjVFS): MjModel;
    from_xml_path(path: string): MjModel;
  };
  MjData: new (model: MjModel) => MjData;
  mjtObj: Record<string, EnumValue>;
  mjtConstraint: Record<string, EnumValue>;
  mjtJoint: Record<string, EnumValue>;
  mj_step(model: MjModel, data: MjData): void;
  mj_forward(model: MjModel, data: MjData): void;
  mj_kinematics(model: MjModel, data: MjData): void;
  mj_resetData(model: MjModel, data: MjData): void;
  mj_resetDataKeyframe(model: MjModel, data: MjData, key: number): void;
  mj_setConst(model: MjModel, data: MjData): void;
  mj_name2id(model: MjModel, type: number, name: string): number;
  mj_id2name(model: MjModel, type: number, id: number): string;
}

/** MuJoCo's numbers for the shapes a geom can have (its mjtGeom), as far as the viewer draws them. */
export const GEOM = { PLANE: 0, HFIELD: 1, SPHERE: 2, CAPSULE: 3, ELLIPSOID: 4, CYLINDER: 5, BOX: 6, MESH: 7 } as const;

export type ObjKind = "BODY" | "JOINT" | "GEOM" | "SITE" | "ACTUATOR" | "SENSOR" | "KEY" | "MESH";

/** Name -> id, throwing with a readable message instead of returning -1. */
export function idOf(mujoco: Mujoco, model: MjModel, kind: ObjKind, name: string): number {
  const id = mujoco.mj_name2id(model, mujoco.mjtObj[`mjOBJ_${kind}`].value, name);
  if (id < 0) throw new Error(`model has no ${kind.toLowerCase()} named "${name}"`);
  return id;
}

/** Like idOf, but -1 when absent. */
export function findId(mujoco: Mujoco, model: MjModel, kind: ObjKind, name: string): number {
  return mujoco.mj_name2id(model, mujoco.mjtObj[`mjOBJ_${kind}`].value, name);
}

export function nameOf(mujoco: Mujoco, model: MjModel, kind: ObjKind, id: number): string {
  return mujoco.mj_id2name(model, mujoco.mjtObj[`mjOBJ_${kind}`].value, id);
}
