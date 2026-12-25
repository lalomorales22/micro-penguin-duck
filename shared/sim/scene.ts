// The MuJoCo scene the duck lives in: the production robot model (included
// untouched from the files scripts/prepare-assets.ts copies out of
// microduck_rl), a floor, and whatever is on it.
//
// The robot files are never edited. Everything the simulation changes about
// them — torque motors instead of position actuators, the servo friction
// model, the timestep — is done on the compiled model (see robot/bam.ts), the
// same way the official CPU rehearsal does it.

import { TIMESTEP, robotXmlFor, type RobotVariant } from "../robot/spec.ts";

/** Something the duck can bump into, kick or climb. */
export type Prop =
  | { kind: "ball"; x: number; y: number }
  | { kind: "box"; x: number; y: number; z?: number; size: [number, number, number]; yaw?: number; mass?: number; color?: string }
  | { kind: "ramp"; x: number; y: number; length: number; width: number; rise: number; yaw?: number }
  | { kind: "cone"; x: number; y: number };

export interface SceneOptions {
  variant: RobotVariant;
  props?: readonly Prop[];
  /** Sliding friction of the floor (the robot's soles bring their own; MuJoCo takes the larger). */
  floorFriction?: number;
}

/** The 70 mm, 15 g floorball the kick policies are trained on (microduck_rl ball.xml). */
export const BALL_RADIUS = 0.035;
export const BALL_BODY = "ball";
export const BALL_JOINT = "ball_free";

const num = (x: number): string => Number(x.toFixed(6)).toString();

function rgba(hex: string | undefined, fallback: string): string {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex ?? "");
  if (!m) return fallback;
  return `${num(parseInt(m[1], 16) / 255)} ${num(parseInt(m[2], 16) / 255)} ${num(parseInt(m[3], 16) / 255)} 1`;
}

function yawQuat(yaw: number): string {
  return `${num(Math.cos(yaw / 2))} 0 0 ${num(Math.sin(yaw / 2))}`;
}

function propXml(prop: Prop, index: number): string {
  switch (prop.kind) {
    case "ball":
      // Thin hollow sphere: I = (2/3) m r^2. Low rolling resistance so a kicked ball rolls away.
      return `
    <body name="${index === 0 ? BALL_BODY : `ball_${index}`}" pos="${num(prop.x)} ${num(prop.y)} ${BALL_RADIUS}">
      <freejoint name="${index === 0 ? BALL_JOINT : `ball_free_${index}`}"/>
      <inertial pos="0 0 0" mass="0.015" diaginertia="1.225e-5 1.225e-5 1.225e-5"/>
      <geom type="sphere" name="prop_${index}_ball" size="${BALL_RADIUS}" rgba="1 0.55 0 1" friction="0.5 0.005 0.0001"/>
    </body>`;
    case "box": {
      const [sx, sy, sz] = prop.size;
      const z = prop.z ?? sz / 2;
      const body = `pos="${num(prop.x)} ${num(prop.y)} ${num(z)}" quat="${yawQuat(prop.yaw ?? 0)}"`;
      const geom = `type="box" name="prop_${index}_box" size="${num(sx / 2)} ${num(sy / 2)} ${num(sz / 2)}" rgba="${rgba(prop.color, "0.93 0.74 0.36 1")}"`;
      if (prop.mass && prop.mass > 0) {
        return `
    <body name="prop_${index}" ${body}>
      <freejoint name="prop_${index}_free"/>
      <geom ${geom} mass="${num(prop.mass)}"/>
    </body>`;
      }
      return `
    <body name="prop_${index}" ${body}>
      <geom ${geom}/>
    </body>`;
    }
    case "ramp": {
      // A wedge approximated by a tilted slab whose top surface starts at the floor.
      const angle = Math.atan2(prop.rise, prop.length);
      const slab = Math.hypot(prop.length, prop.rise);
      const thickness = 0.01;
      const yaw = prop.yaw ?? 0;
      // Centre of the slab: half way up the slope, sunk by half its thickness along its normal.
      const cx = (prop.length / 2) + Math.sin(angle) * (thickness / 2);
      const cz = (prop.rise / 2) - Math.cos(angle) * (thickness / 2);
      const wx = prop.x + Math.cos(yaw) * cx;
      const wy = prop.y + Math.sin(yaw) * cx;
      // Pitch the slab nose-up (a rotation of -angle about y), then yaw it:
      // q = qz * qy with qz = (cz, 0, 0, sz) and qy = (cy, 0, sy, 0).
      const cy = Math.cos(-angle / 2), sy = Math.sin(-angle / 2);
      const cz2 = Math.cos(yaw / 2), sz2 = Math.sin(yaw / 2);
      const q = [cz2 * cy, -sz2 * sy, cz2 * sy, sz2 * cy];
      return `
    <body name="prop_${index}" pos="${num(wx)} ${num(wy)} ${num(cz)}" quat="${q.map(num).join(" ")}">
      <geom type="box" name="prop_${index}_ramp" size="${num(slab / 2)} ${num(prop.width / 2)} ${num(thickness / 2)}" rgba="0.55 0.72 0.82 1"/>
    </body>`;
    }
    case "cone":
      return `
    <body name="prop_${index}" pos="${num(prop.x)} ${num(prop.y)} 0.04">
      <freejoint name="prop_${index}_free"/>
      <geom type="cylinder" name="prop_${index}_cone" size="0.022 0.04" mass="0.02" rgba="0.98 0.45 0.2 1"/>
    </body>`;
  }
}

/**
 * Scene XML for one robot variant. The robot file is resolved by MuJoCo's
 * virtual file system, next to its `assets/` meshes.
 */
export function sceneXml(options: SceneOptions): string {
  const props = (options.props ?? []).map(propXml).join("");
  const friction = options.floorFriction ?? 1;
  return `<mujoco model="micro-penguin-duck">
  <include file="${robotXmlFor(options.variant)}"/>
  <option timestep="${TIMESTEP}"/>
  <worldbody>
    <light pos="0 0 3.5" dir="0 0 -1" directional="true"/>
    <geom name="floor" size="0 0 0.05" pos="0 0 0" type="plane" friction="${num(friction)} 0.005 0.0001"/>${props}
  </worldbody>
</mujoco>`;
}
