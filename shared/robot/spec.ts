// Everything that is specific to the Microduck body and to the contract its
// policies are trained against. One file knows the indices; nothing else
// writes a raw joint or observation index.
//
// Source of truth: microduck_rl (src/mjlab_microduck/layout.py,
// robot/microduck_constants.py, scripts/infer_policy.py) and the manifest of
// the official policy set. These are not tunables — a policy sees nothing but
// this observation vector, so any drift in order, scale or rate shows up as a
// robot that twitches instead of standing.

export const LEFT_LEG_NAMES = ["left_hip_yaw", "left_hip_roll", "left_hip_pitch", "left_knee", "left_ankle"] as const;
export const NECK_NAMES = ["neck_pitch", "head_pitch", "head_yaw", "head_roll"] as const;
export const MOUTH_NAME = "mouth";
export const RIGHT_LEG_NAMES = ["right_hip_yaw", "right_hip_roll", "right_hip_pitch", "right_knee", "right_ankle"] as const;

/** The 15 servos, in the model's actuator order (= the current policy action order). */
export const SERVO_NAMES: readonly string[] = [...LEFT_LEG_NAMES, ...NECK_NAMES, MOUTH_NAME, ...RIGHT_LEG_NAMES];
/** The 14 servos a pre-mouth ("legacy") policy drives. The official set v12 is this family. */
export const LEGACY_SERVO_NAMES: readonly string[] = [...LEFT_LEG_NAMES, ...NECK_NAMES, ...RIGHT_LEG_NAMES];

/**
 * HOME / STAND2: the reference pose. It is both the zero of the action space
 * (servo target = HOME + action * scale) and the zero of the joint
 * observations (obs = q - HOME).
 */
export const HOME_POSE: Readonly<Record<string, number>> = {
  left_hip_yaw: 0.0,
  left_hip_roll: -0.0873,
  left_hip_pitch: -0.4579,
  left_knee: -0.0049,
  left_ankle: 0.453,
  neck_pitch: 0.3491,
  head_pitch: 0.3491,
  head_yaw: 0.0,
  head_roll: 0.0,
  mouth: 0.0,
  right_hip_yaw: 0.0,
  right_hip_roll: 0.0873,
  right_hip_pitch: 0.4579,
  right_knee: 0.0049,
  right_ankle: -0.453,
};

/** Mouth travel in radians, as the robot's own software drives it. Idle is CLOSED, not home. */
export const MOUTH_CLOSED = -0.0872664626;
export const MOUTH_OPEN = 0.5235987756;
export const MOUTH_HOME = 0.0;

/** Physics at 200 Hz, policy at 50 Hz: the training decimation. */
export const TIMESTEP = 0.005;
export const DECIMATION = 4;
export const CTRL_DT = TIMESTEP * DECIMATION;
export const CONTROL_HZ = 50;

export const TRUNK_BODY = "trunk_base";
export const TRUNK_FREEJOINT = "trunk_base_freejoint";
export const GYRO_SENSOR = "imu_ang_vel";

/** Trunk height the reference loop spawns at (the skates add 13.5 mm). */
export const SPAWN_HEIGHT = 0.125;
export const SPAWN_HEIGHT_ROLLERS = 0.1385;

/** Sizes of the command block, in observation order. */
export const TWIST_DIM = 3;
export const HEAD_DIM = 4;
export const BODY_DIM = 6;
export const COMMAND_DIM = TWIST_DIM + HEAD_DIM + BODY_DIM; // 13

export type LayoutName = "legacy" | "mouth-v1";

export interface Layout {
  /** Our name for the family; `mouth-v1` is also what the exporter writes in the ONNX metadata. */
  readonly name: LayoutName;
  /** Policy joints, in action order. */
  readonly joints: readonly string[];
  readonly obsLen: number;
  readonly actionLen: number;
  /** Start offsets inside one observation. */
  readonly at: {
    readonly angVel: number;
    readonly gravity: number;
    readonly jointPos: number;
    readonly jointVel: number;
    readonly lastAction: number;
    readonly twist: number;
    readonly head: number;
    readonly body: number;
    /** -1 when the family has no mouth command. */
    readonly mouth: number;
  };
  /** Index of the mouth inside `joints`, or -1. */
  readonly mouthSlot: number;
  /** `model_api` the policy manifest declares for this family. */
  readonly modelApi: number;
}

function makeLayout(name: LayoutName, joints: readonly string[], mouth: boolean, modelApi: number): Layout {
  const n = joints.length;
  const jointPos = 6;
  const jointVel = jointPos + n;
  const lastAction = jointVel + n;
  const twist = lastAction + n;
  const head = twist + TWIST_DIM;
  const body = head + HEAD_DIM;
  const end = body + BODY_DIM;
  return {
    name,
    joints,
    obsLen: end + (mouth ? 1 : 0),
    actionLen: n,
    at: { angVel: 0, gravity: 3, jointPos, jointVel, lastAction, twist, head, body, mouth: mouth ? end : -1 },
    mouthSlot: joints.indexOf(MOUTH_NAME),
    modelApi,
  };
}

/** 61 observations -> 14 actions. Every policy in the official set v12. */
export const LEGACY_LAYOUT = makeLayout("legacy", LEGACY_SERVO_NAMES, false, 1);
/** 65 observations -> 15 actions: the mouth is a policy joint and has a command slot. */
export const MOUTH_LAYOUT = makeLayout("mouth-v1", SERVO_NAMES, true, 3);

/** The robot tells the two families apart by the network's shape; so do we. */
export function layoutForShape(obsLen: number, actionLen: number): Layout | null {
  for (const layout of [LEGACY_LAYOUT, MOUTH_LAYOUT]) {
    if (layout.obsLen === obsLen && layout.actionLen === actionLen) return layout;
  }
  return null;
}

/** HOME for a layout's joints, as a Float32Array in action order. */
export function homeFor(joints: readonly string[]): Float32Array {
  return Float32Array.from(joints, (name) => {
    const v = HOME_POSE[name];
    if (v === undefined) throw new Error(`no HOME value for joint ${name}`);
    return v;
  });
}

/**
 * Hinge limits from the production MJCF, radians. Kept here (and asserted
 * against the compiled model by the test suite) because a move has to be
 * rejected before any model exists, and a pose MuJoCo silently clamps is a
 * move that plays back wrong for reasons nothing reports.
 */
export const JOINT_LIMITS: Readonly<Record<string, readonly [number, number]>> = {
  left_hip_yaw: [-0.4363, 0.5236],
  left_hip_roll: [-0.384, 0.384],
  left_hip_pitch: [-1.5708, 1.5708],
  left_knee: [-1.5708, 1.5708],
  left_ankle: [-1.5708, 1.5708],
  neck_pitch: [-1.5708, 1.0472],
  head_pitch: [-1.5708, 1.5708],
  head_yaw: [-2.9671, 2.9671],
  head_roll: [-0.4363, 0.4363],
  mouth: [MOUTH_CLOSED, MOUTH_OPEN],
  right_hip_yaw: [-0.5236, 0.4363],
  right_hip_roll: [-0.384, 0.384],
  right_hip_pitch: [-1.5708, 1.5708],
  right_knee: [-1.5708, 1.5708],
  right_ankle: [-1.5708, 1.5708],
};

/** The up-and-down part of gravity as the trunk feels it: -1 standing, 0 lying on a side, +1 on its head. */
export const FALLEN_GZ = -0.5;
export const UPRIGHT_GZ = -0.85;

/** The two things a Microduck can stand on. */
export type Footwear = "feet" | "wheels";

/**
 * Which parts of the robot can touch things.
 *  - `soles`: only the feet (the fast walking model; the body passes through the floor).
 *  - `body`: soles, battery, hips, legs, head shells and jaw — enough to lie down and get up.
 *  - `full`: every exposed part, servo housings included. What the standing-up policy is trained on.
 */
export type Collisions = "soles" | "body" | "full";

/** Which compiled robot to simulate. */
export interface RobotVariant {
  footwear: Footwear;
  collisions: Collisions;
  /**
   * Two degrees of gear play on every servo, with the encoder read through
   * it — what the real gearboxes have and what the gaits are trained with.
   */
  backlash: boolean;
}

export const DEFAULT_VARIANT: RobotVariant = { footwear: "feet", collisions: "full", backlash: true };

/** Every robot file the app installs, and the variant each one is. */
export const ROBOT_FILES: readonly { file: string; variant: RobotVariant }[] = [
  { file: "robot_walk.xml", variant: { footwear: "feet", collisions: "soles", backlash: false } },
  { file: "robot_walk_backlash.xml", variant: { footwear: "feet", collisions: "soles", backlash: true } },
  { file: "robot_groundcontact.xml", variant: { footwear: "feet", collisions: "body", backlash: false } },
  { file: "robot_groundcontact_backlash.xml", variant: { footwear: "feet", collisions: "body", backlash: true } },
  { file: "robot_allcollisions.xml", variant: { footwear: "feet", collisions: "full", backlash: false } },
  { file: "robot_allcollisions_backlash.xml", variant: { footwear: "feet", collisions: "full", backlash: true } },
  { file: "robot_groundcontact_rollers.xml", variant: { footwear: "wheels", collisions: "body", backlash: false } },
  { file: "robot_groundcontact_rollers_backlash.xml", variant: { footwear: "wheels", collisions: "body", backlash: true } },
  { file: "robot_allcollisions_rollers.xml", variant: { footwear: "wheels", collisions: "full", backlash: false } },
];

/**
 * The robot file for a variant. Upstream ships no soles-only skates and no
 * backlash twin of the full-collision skates, so those fall back to the
 * nearest model that exists.
 */
export function robotXmlFor(variant: RobotVariant): string {
  const exact = ROBOT_FILES.find((f) =>
    f.variant.footwear === variant.footwear && f.variant.collisions === variant.collisions && f.variant.backlash === variant.backlash);
  if (exact) return exact.file;
  if (variant.footwear === "wheels") {
    return variant.backlash ? "robot_groundcontact_rollers_backlash.xml" : "robot_groundcontact_rollers.xml";
  }
  throw new Error(`no robot model for ${JSON.stringify(variant)}`);
}

/** Total gear play of the backlash models, radians (2 degrees peak to peak). */
export const BACKLASH_RANGE = (2 * Math.PI) / 180;

export const clamp = (x: number, lo: number, hi: number): number => (x < lo ? lo : x > hi ? hi : x);
