// The duck's skeleton, and a twin that stands it up from joint angles alone.
//
// The simulator knows where every body is because it computes the physics. A
// real duck only reports its fifteen joint angles, which way up it is and
// where it thinks it has walked to. The twin turns that into the same list of
// body positions the 3D view draws, with no physics engine: it walks down the
// skeleton from the trunk, turning each joint, then sets the lowest part of
// the duck on the floor.
//
// The skeleton is cut from the production robot model when the app is
// installed (scripts/render-pack.ts) and travels inside the render pack.

export interface KinematicJoint {
  /** Index into the fifteen servos, or -1 for a joint nothing drives (a free-spinning wheel). */
  servo: number;
  /** The hinge's axis and a point on it, in the body's own frame. */
  axis: [number, number, number];
  anchor: [number, number, number];
  /** The joint angle at which the body sits as modelled. */
  ref: number;
}

export interface KinematicBody {
  name: string;
  /** Index of the body this one hangs from; -1 for the trunk. Parents always come first. */
  parent: number;
  /** Where the body sits in its parent's frame, joints at rest: position and rotation [w, x, y, z]. */
  pos: [number, number, number];
  quat: [number, number, number, number];
  joints: KinematicJoint[];
  /** The body's visible shape as a box in its own frame [min x, y, z, max x, y, z]; null when it has none. */
  box: [number, number, number, number, number, number] | null;
}

export interface Kinematics {
  bodies: KinematicBody[];
}

/** Where the trunk is. */
export interface TwinBase {
  x: number;
  y: number;
  /** Heading, radians, counter-clockwise seen from above. */
  yaw: number;
  /** Which way up the trunk is [w, x, y, z]. Only its tilt is used: the heading comes from `yaw`. */
  quat?: ArrayLike<number>;
  /** Trunk height. Left out, the duck is set down so that its lowest part touches the floor. */
  z?: number;
}

/** a * b for quaternions [w, x, y, z], written into out at o. */
function mulQuat(out: Float64Array, o: number, aw: number, ax: number, ay: number, az: number, bw: number, bx: number, by: number, bz: number): void {
  out[o] = aw * bw - ax * bx - ay * by - az * bz;
  out[o + 1] = aw * bx + ax * bw + ay * bz - az * by;
  out[o + 2] = aw * by - ax * bz + ay * bw + az * bx;
  out[o + 3] = aw * bz + ax * by - ay * bx + az * bw;
}

/** v rotated by the quaternion at q[qi…], written into out at o. */
function rotate(out: Float64Array, o: number, q: Float64Array, qi: number, x: number, y: number, z: number): void {
  const w = q[qi], qx = q[qi + 1], qy = q[qi + 2], qz = q[qi + 3];
  const tx = 2 * (qy * z - qz * y), ty = 2 * (qz * x - qx * z), tz = 2 * (qx * y - qy * x);
  out[o] = x + w * tx + (qy * tz - qz * ty);
  out[o + 1] = y + w * ty + (qz * tx - qx * tz);
  out[o + 2] = z + w * tz + (qx * ty - qy * tx);
}

export class Twin {
  /** World position (3 per body) and rotation (4 per body) of every body of the skeleton, after `solve`. */
  readonly positions: Float64Array;
  readonly rotations: Float64Array;
  /** Trunk height the last `solve` settled on. */
  height = 0;

  readonly #bodies: readonly KinematicBody[];
  readonly #drawn: Int32Array;
  readonly #v = new Float64Array(6);
  readonly #q = new Float64Array(8);

  /** `drawn` names the bodies `write` lists, in order: the render pack's bodies. */
  constructor(kinematics: Kinematics, drawn: readonly string[]) {
    this.#bodies = kinematics.bodies;
    const index = new Map(kinematics.bodies.map((body, i) => [body.name, i]));
    this.#drawn = Int32Array.from(drawn, (name) => {
      const i = index.get(name);
      if (i === undefined) throw new Error(`the skeleton has no body named ${name}`);
      return i;
    });
    this.positions = new Float64Array(kinematics.bodies.length * 3);
    this.rotations = new Float64Array(kinematics.bodies.length * 4);
  }

  /** Stand the skeleton up from servo angles (radians, in servo order) and the trunk's place. */
  solve(joints: ArrayLike<number>, base: TwinBase): void {
    const P = this.positions, Q = this.rotations, v = this.#v, q = this.#q;

    // The trunk: heading from `yaw`, tilt from `quat` with its own heading taken out.
    const half = base.yaw / 2;
    let tw = 1, tx = 0, ty = 0, tz = 0;
    if (base.quat) {
      const w = base.quat[0], x = base.quat[1], y = base.quat[2], z = base.quat[3];
      const own = Math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z)) / 2;
      mulQuat(q, 0, Math.cos(own), 0, 0, -Math.sin(own), w, x, y, z);
      [tw, tx, ty, tz] = [q[0], q[1], q[2], q[3]];
    }
    mulQuat(Q, 0, Math.cos(half), 0, 0, Math.sin(half), tw, tx, ty, tz);
    P[0] = base.x;
    P[1] = base.y;
    P[2] = base.z ?? 0;

    for (let b = 1; b < this.#bodies.length; b++) {
      const body = this.#bodies[b];
      const p = body.parent * 3, pq = body.parent * 4, o = b * 3, oq = b * 4;
      rotate(v, 0, Q, pq, body.pos[0], body.pos[1], body.pos[2]);
      P[o] = P[p] + v[0];
      P[o + 1] = P[p + 1] + v[1];
      P[o + 2] = P[p + 2] + v[2];
      mulQuat(Q, oq, Q[pq], Q[pq + 1], Q[pq + 2], Q[pq + 3], body.quat[0], body.quat[1], body.quat[2], body.quat[3]);
      for (const joint of body.joints) {
        const angle = (joint.servo >= 0 ? (joints[joint.servo] ?? 0) : joint.ref) - joint.ref;
        if (angle === 0) continue;
        // Turn about the hinge: the point on the axis stays where it is.
        rotate(v, 0, Q, oq, joint.anchor[0], joint.anchor[1], joint.anchor[2]);
        const ax = P[o] + v[0], ay = P[o + 1] + v[1], az = P[o + 2] + v[2];
        const s = Math.sin(angle / 2);
        mulQuat(q, 4, Q[oq], Q[oq + 1], Q[oq + 2], Q[oq + 3], Math.cos(angle / 2), joint.axis[0] * s, joint.axis[1] * s, joint.axis[2] * s);
        Q[oq] = q[4];
        Q[oq + 1] = q[5];
        Q[oq + 2] = q[6];
        Q[oq + 3] = q[7];
        rotate(v, 3, Q, oq, joint.anchor[0], joint.anchor[1], joint.anchor[2]);
        P[o] = ax - v[3];
        P[o + 1] = ay - v[4];
        P[o + 2] = az - v[5];
      }
    }

    if (base.z === undefined) {
      // Set it down: whatever reaches lowest rests on the floor.
      let lowest = Infinity;
      for (let b = 0; b < this.#bodies.length; b++) {
        const box = this.#bodies[b].box;
        if (!box) continue;
        for (let corner = 0; corner < 8; corner++) {
          rotate(v, 0, Q, b * 4, box[corner & 1 ? 3 : 0], box[corner & 2 ? 4 : 1], box[corner & 4 ? 5 : 2]);
          lowest = Math.min(lowest, P[b * 3 + 2] + v[2]);
        }
      }
      if (Number.isFinite(lowest)) for (let b = 0; b < this.#bodies.length; b++) P[b * 3 + 2] -= lowest;
    }
    this.height = P[2];
  }

  /** The drawn bodies as the 3D view takes them: x, y, z, then w, x, y, z, seven numbers each. */
  write(out: Float32Array, offset: number): void {
    const P = this.positions, Q = this.rotations;
    let o = offset;
    for (const b of this.#drawn) {
      out[o++] = P[b * 3];
      out[o++] = P[b * 3 + 1];
      out[o++] = P[b * 3 + 2];
      out[o++] = Q[b * 4];
      out[o++] = Q[b * 4 + 1];
      out[o++] = Q[b * 4 + 2];
      out[o++] = Q[b * 4 + 3];
    }
  }
}
