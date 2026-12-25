#!/usr/bin/env python3
"""Regenerate tests/fixtures/reference.json.gz.

Runs the official Microduck deployment rehearsal (microduck_rl
scripts/infer_policy.py: BAM M6 servos + command delay + the ONNX policies)
headless and records what it saw and did, so the app's TypeScript port of that
loop can be checked against it number for number (tests/reference.test.ts).

Needs Python 3.12 with mujoco (the same version as the @mujoco/mujoco package),
onnxruntime, numpy and colorama, a microduck_rl checkout, a checkout of
Rhoban/bam on branch xl330m288t-mg-rl, and the official policy files:

  python -I make_reference.py <microduck_rl> <bam> <policies dir> <out.json.gz>
"""
import contextlib
import gzip
import io
import json
import sys

repo, bam, policies, out_path = sys.argv[1:5]
sys.path.insert(0, f"{repo}/src")
sys.path.insert(0, f"{repo}/scripts")
sys.path.insert(0, bam)

import mujoco  # noqa: E402
import numpy as np  # noqa: E402
import infer_policy as ip  # noqa: E402

ROBOT_DIR = f"{repo}/src/mjlab_microduck/robot/microduck"
DT = 0.005
DECIMATION = 4
CTRL_DT = DT * DECIMATION


class RecordingDelay(ip.BamCommandDelay):
    """The reference command delay, remembering every lag it drew."""

    def __init__(self, min_lag, max_lag, seed):
        super().__init__(min_lag, max_lag, seed=seed)
        self.lags = []

    def apply(self, bam_ctrl):
        self.history = self.history[1:] + [self.command.copy()]
        lag = int(self.rng.integers(self.min_lag, self.max_lag + 1))
        self.lags.append(lag)
        bam_ctrl.q_target[:] = self.history[-1 - lag]


def build(scene, onnx, roller, action_scale, lag, plastic):
    bam_model = ip.load_bam_model(ip.BAM_KP_FW, 7.4, 0.0)
    model, data, bam_ctrl, _ = ip.load_mujoco_with_bam(
        f"{ROBOT_DIR}/{scene}", bam_model, DT, 0.1, ip.BAM_VIN_MIN,
        per_joint_motors=() if plastic else ip.BAM_PER_JOINT_MOTORS)
    policy = ip.PolicyInference(
        model, data, bam_ctrl=bam_ctrl, walking_onnx_path=f"{policies}/{onnx}",
        action_scale=action_scale, use_projected_gravity=True, new_cmd_obs=True)
    if roller:
        import re
        for j in range(model.njnt):
            name = mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_JOINT, j)
            if name and re.match(r"^passive_.*", name):
                model.dof_frictionloss[model.jnt_dofadr[j]] = 0.003
    fj = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_JOINT, "trunk_base_freejoint")
    adr = model.jnt_qposadr[fj]
    data.qpos[adr:adr + 3] = [0.0, 0.0, 0.1385 if roller else 0.125]
    data.qpos[adr + 3:adr + 7] = [1, 0, 0, 0]
    for i, qi in enumerate(policy.joint_qpos_indices):
        data.qpos[qi] = policy.default_pose[i]
    policy.set_mouth(ip.MOUTH_CLOSED)
    mouth = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_JOINT, "mouth")
    data.qpos[model.jnt_qposadr[mouth]] = policy.mouth_cmd
    bam_ctrl.reset(data.qpos)
    policy.bam_delay = RecordingDelay(lag[0], lag[1], seed=0)
    policy.bam_delay.reset(policy.full_targets(policy.default_pose))
    policy.set_position_targets(policy.default_pose)
    mujoco.mj_forward(model, data)
    return model, data, bam_ctrl, policy, adr


def r32(values):
    return [float(np.float32(v)) for v in values]


def rollout(name, script, seconds, scene="scene.xml", onnx="velstand.onnx", roller=False,
            action_scale=1.0, lag=(4, 4), plastic=False, substeps=0):
    quiet = io.StringIO()
    with contextlib.redirect_stdout(quiet):
        model, data, bam_ctrl, policy, adr = build(scene, onnx, roller, action_scale, lag, plastic)
    steps = int(round(seconds / CTRL_DT))
    rec = {"name": name, "variant": "rollers" if roller else "groundcontact", "policy": onnx,
           "actionScale": action_scale, "plasticGears": plastic,
           "obs": [], "action": [], "base": [], "sub": []}
    di = bam_ctrl.dof_indexes
    for k in range(steps):
        with contextlib.redirect_stdout(quiet):
            script(k * CTRL_DT, policy)
        rec["obs"].append(r32(policy.get_observations()))
        action = policy.infer()
        policy.apply_action(action)
        rec["action"].append(r32(action))
        rec["base"].append([float(x) for x in data.qpos[adr:adr + 7]])
        for _ in range(DECIMATION):
            policy.bam_delay.apply(bam_ctrl)
            bam_ctrl.update()
            if k < substeps:
                rec["sub"].append({
                    "target": [float(x) for x in bam_ctrl.q_target],
                    "torque": [float(x) for x in data.ctrl[bam_ctrl.act_indexes]],
                    "frictionloss": [float(x) for x in model.dof_frictionloss[di]],
                    "damping": [float(x) for x in model.dof_damping[di]],
                })
            mujoco.mj_step(model, data)
    rec["lags"] = policy.bam_delay.lags
    base = np.array(rec["base"])
    qw, qx, qy, qz = data.qpos[adr + 3:adr + 7]
    rec["final"] = {"x": float(data.qpos[adr]), "y": float(data.qpos[adr + 1]), "z": float(data.qpos[adr + 2]),
                    "yaw": float(np.arctan2(2 * (qw * qz + qx * qy), 1 - 2 * (qy * qy + qz * qz))),
                    "minZ": float(base[:, 2].min())}
    f = rec["final"]
    print(f"{name:18s} {steps:4d} steps  x={f['x']:+.3f} y={f['y']:+.3f} yaw={f['yaw']:+.3f} minZ={f['minZ']:.4f}")
    return rec


def after(t0, vx=0.0, vy=0.0, wz=0.0):
    def script(t, p):
        if t >= t0:
            p.set_vel_cmd(vx, vy, wz)
        else:
            p.set_vel_cmd(0.0, 0.0, 0.0)
    return script


def head_sweep(t, p):
    p.set_vel_cmd(0.0, 0.0, 0.0)
    p.head_offset[:] = [0.3 * np.sin(2 * np.pi * 0.4 * t), 0.4 * np.sin(2 * np.pi * 0.5 * t),
                        0.8 * np.sin(2 * np.pi * 0.25 * t), 0.2 * np.sin(2 * np.pi * 0.3 * t)]
    p._update_command()


def body_lean(t, p):
    p.set_vel_cmd(0.0, 0.0, 0.0)
    p.body_cmd[:] = 0.0
    p.body_cmd[3] = 0.15 * np.sin(2 * np.pi * 0.4 * t)   # roll
    p.body_cmd[4] = 0.12 * np.sin(2 * np.pi * 0.25 * t)  # pitch
    p._update_command()


runs = [
    rollout("stand", after(99.0), 3.0, substeps=10),
    rollout("walk", after(1.0, vx=0.3), 6.0),
    rollout("walk_random_lag", after(1.0, vx=0.3), 6.0, lag=(ip.BAM_DELAY_MIN_LAG, ip.BAM_DELAY_MAX_LAG)),
    rollout("walk_plastic", after(1.0, vx=0.3), 6.0, plastic=True),
    rollout("turn", after(1.0, wz=1.0), 5.0),
    rollout("strafe", after(1.0, vy=0.2), 5.0),
    rollout("head", head_sweep, 4.0),
    rollout("body", body_lean, 4.0),
    rollout("roller", after(1.0, vx=0.4), 6.0, scene="scene_rollers.xml", onnx="roller.onnx",
            roller=True, action_scale=0.8, lag=(ip.BAM_DELAY_MIN_LAG, ip.BAM_DELAY_MAX_LAG)),
]

with gzip.open(out_path, "wt", compresslevel=9) as f:
    json.dump({"mujoco": mujoco.__version__, "timestep": DT, "decimation": DECIMATION, "runs": runs}, f,
              separators=(",", ":"))
print("wrote", out_path)
