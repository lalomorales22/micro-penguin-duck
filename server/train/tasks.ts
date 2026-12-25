// What each microduck_rl task teaches, in plain words.
//
// The task ids are read from the user's clone (parseTaskIds); this table only
// says what a family of them is for, which official file came out of it and
// what job such a network does in the robot's control loop. Sources: the
// clone's README, AGENTS.md and task cfg docstrings, the official set's
// manifest (training.task_id), and roller.onnx's own ONNX metadata.

import type { Mode } from "../../shared/robot/manifest.ts";

/** The job a network does in the runtime: one of the control loop's four slots, or a one-shot skill. */
export type Slot = "walk" | "stand" | "sitstand" | "groundPick" | "skill";

export interface Family {
  label: string;
  about: string;
  mode: Mode;
  /** The official file this family's network ships as, when one ships. */
  produces: string | null;
  slot: Slot;
  /** The folder its runs are written to, under logs/rsl_rl/. */
  experiment: string;
  /** PPO iterations to plan for at 4096 robots (AGENTS.md: simple tricks about 1000, gaits and recovery 4000 to 6000). */
  iterations: number;
  /** Skills only: seconds the stock robot runs it for, and whether a held button repeats it. */
  durationS?: number;
  chain?: boolean;
  /**
   * The stock robot runs this network on feet and on wheels alike (its roller
   * preset keeps sit/stand and the kicks as walking has them), so a retrained
   * one is for either duck. `mode` still says which duck the task trains.
   */
  eitherDuck?: boolean;
}

const TRICK = 1000;
const GAIT = 4000;

/** Keyed by the word that names the family in a task id (see familyKey). */
export const FAMILIES: Readonly<Record<string, Family>> = {
  Velocity: {
    label: "Walking",
    about: "Walk where the stick points while the head follows its own commands. The main walking recipe, and the one the others build on; the set's older alpha_walking.onnx came from it.",
    mode: "walk", produces: "alpha_walking.onnx", slot: "walk", experiment: "velocity", iterations: GAIT,
  },
  VelStand: {
    label: "Walking, standing and getting back up",
    about: "One network that walks, stands still at zero command, falls softly and gets up again. The stock walking policy (velstand.onnx) is its Rough-Backlash variant. It learns from two of Pollen's teacher checkpoints, which it downloads from the Hugging Face Hub when it starts.",
    mode: "walk", produces: "velstand.onnx", slot: "walk", experiment: "velstand", iterations: GAIT,
  },
  StandUp: {
    label: "Getting up and standing still",
    about: "Get up from lying or sitting, then hold the stand and lean the body on command. The set's older alpha_stand.onnx came from it.",
    mode: "walk", produces: "alpha_stand.onnx", slot: "stand", experiment: "microduck_stand", iterations: GAIT,
  },
  SitStand: {
    label: "Sitting down and standing up",
    about: "Sit and stand on command, gently, with the head still steerable. The stock alpha_sitstand.onnx is its Flat variant.",
    mode: "walk", produces: "alpha_sitstand.onnx", slot: "sitstand", experiment: "microduck_sitstand", iterations: 2500, eitherDuck: true,
  },
  GroundPick: {
    label: "Bowing down to the floor (the pick)",
    about: "Crouch until the beak is just above the floor, then come back up. The robot paces it with a clock rather than a button press.",
    mode: "walk", produces: "alpha_ground_pick.onnx", slot: "groundPick", experiment: "ground_pick", iterations: TRICK,
  },
  BallKick: {
    label: "Kick with the right foot",
    about: "Kick a small ball forward with the right foot and settle back into a stand. The network never sees the ball: you aim the robot.",
    mode: "walk", produces: "ball_kick_right.onnx", slot: "skill", experiment: "ball_kick_right", iterations: TRICK, durationS: 0.5, eitherDuck: true,
  },
  BallKickLeft: {
    label: "Kick with the left foot",
    about: "The same kick with the left foot.",
    mode: "walk", produces: "ball_kick_left.onnx", slot: "skill", experiment: "ball_kick_left", iterations: TRICK, durationS: 0.5, eitherDuck: true,
  },
  Roulade: {
    label: "Forward roll",
    about: "Roll forward over the top of the head and land back on the feet. Not part of the official set since v12.",
    mode: "walk", produces: null, slot: "skill", experiment: "microduck_roulade", iterations: GAIT, durationS: 1.0, chain: true,
  },
  Rollers: {
    label: "Skating with alternating strides",
    about: "Roller skating by pushing one foot after the other. Upstream says this gait does not carry over well to the real robot; the swizzle replaced it.",
    mode: "roller", produces: null, slot: "walk", experiment: "velocity_rollers", iterations: GAIT,
  },
  Swizzle: {
    label: "Skating (the swizzle)",
    about: "Roller skating with both skates on the ground, the legs spreading and closing together. The stock roller.onnx is this task at iteration 6000.",
    mode: "roller", produces: "roller.onnx", slot: "walk", experiment: "velocity_swizzle", iterations: 6000,
  },
  RollerCrouch: {
    label: "Crouching on wheels",
    about: "Crouch low while gliding, hold it for a moment and rise again. Ships as roller_crouch.onnx.",
    mode: "roller", produces: "roller_crouch.onnx", slot: "groundPick", experiment: "roller_crouch", iterations: TRICK,
  },
  RollerSlope: {
    label: "Gliding down a slope on wheels",
    about: "Stay upright while rolling down a ramp without steering. The stock robot does not use it.",
    mode: "roller", produces: null, slot: "walk", experiment: "roller_slope", iterations: GAIT,
  },
  RollerStandUp: {
    label: "Getting back up onto the wheels",
    about: "Stand up from the ground onto the skates and hold the stand. The stock robot does not use it yet: on wheels it gets up with a copy of the walking policy.",
    mode: "roller", produces: null, slot: "stand", experiment: "roller_standup", iterations: GAIT,
  },
  Spin: {
    label: "Spinning on the spot on wheels",
    about: "About one fast turn on the skates, then a clean stop. Paced by the same clock as the crouch; the stock robot does not use it.",
    mode: "roller", produces: null, slot: "groundPick", experiment: "spin", iterations: TRICK,
  },
};

/** The family word of a task id: `Mjlab-<Family>-…`, except that the two skating gaits are filed under Velocity. */
export function familyKey(taskId: string): string {
  const words = taskId.split("-");
  if (words[1] === "Velocity" && words.includes("Rollers")) return "Rollers";
  if (words[1] === "Velocity" && words.includes("Swizzle")) return "Swizzle";
  return words[1] ?? "";
}

export function familyOf(taskId: string): Family | null {
  return Object.hasOwn(FAMILIES, familyKey(taskId)) ? FAMILIES[familyKey(taskId)] : null;
}

export interface TaskAbout {
  id: string;
  label: string;
  about: string;
  mode: Mode;
  produces: string | null;
}

/** A task id in plain words. An id this table has never heard of still gets a name and a best guess. */
export function describeTask(id: string): TaskAbout {
  const family = familyOf(id);
  const words = id.split("-");
  const rough = words.includes("Rough");
  const backlash = words.includes("Backlash");
  const variant = [rough ? "rough ground" : "", backlash ? "with gear play" : ""].filter(Boolean).join(", ");
  const extra = [
    rough ? "Trains on bumpy ground as well as flat." : "",
    backlash ? "The simulated servos have the two degrees of gear play the real ones have." : "",
  ].filter(Boolean).join(" ");
  const label = family?.label ?? familyKey(id).replace(/([a-z])([A-Z])/g, "$1 $2");
  const about = family?.about ?? "This app has no description for this task yet; see the microduck_rl README.";
  return {
    id,
    label: variant ? `${label} — ${variant}` : label,
    about: extra ? `${about} ${extra}` : about,
    mode: family?.mode ?? (/roller|swizzle|spin/i.test(id) ? "roller" : "walk"),
    produces: family?.produces ?? null,
  };
}

/**
 * The task ids a microduck_rl checkout registers, in the order its
 * `src/mjlab_microduck/tasks/__init__.py` lists them: every quoted
 * `Mjlab-…` outside a comment (the base tasks, then the backlash table).
 */
export function parseTaskIds(source: string): string[] {
  const ids: string[] = [];
  for (const line of source.split("\n")) {
    const code = line.replace(/#.*$/, "");
    for (const match of code.matchAll(/["'](Mjlab-[A-Za-z0-9-]+)["']/g)) {
      if (!ids.includes(match[1])) ids.push(match[1]);
    }
  }
  return ids;
}
