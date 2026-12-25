// Which network does which job, for each of the robot's two drive modes.
//
// The stock robot resolves this from its config and the installed policy
// set's manifest; this is the same resolution for the pinned official set
// (shared/robot/official-policies.ts), plus whatever skills the user has
// installed on top.

import { parseManifest, type Mode, type PolicyEntry, type PolicyManifest } from "../robot/manifest.ts";
import { OFFICIAL_DIR } from "../robot/official-policies.ts";
import type { AssetReader } from "../sim/world.ts";
import { ROLLER_BRAIN, WALK_BRAIN, type BrainConfig } from "./brain.ts";
import {
  DEFAULT_SKILL_TUNING, WALK_TUNING,
  type Networks, type SkillDef, type SkillTuning, type Tuning,
} from "./controller.ts";
import { loadPolicy, type OrtModule, type Policy } from "./policy.ts";

/** The official set's files by job. `stand` exists only on wheels, and only for getting up. */
const OFFICIAL_SLOTS: Record<Mode, { walk: string; stand?: string; sitstand: string; groundPick: string; skills: string[] }> = {
  walk: {
    walk: "velstand.onnx",
    sitstand: "alpha_sitstand.onnx",
    groundPick: "alpha_ground_pick.onnx",
    skills: ["ball_kick_left.onnx", "ball_kick_right.onnx"],
  },
  roller: {
    walk: "roller.onnx",
    stand: "roller_stand_up.onnx",
    sitstand: "alpha_sitstand.onnx",
    groundPick: "roller_crouch.onnx",
    skills: ["ball_kick_left.onnx", "ball_kick_right.onnx"],
  },
};

/** A skill the user installed: its network and the manifest entry that says how to run it. */
export interface InstalledSkill {
  entry: PolicyEntry;
  bytes: Uint8Array;
}

/**
 * Networks to run in place of the official ones, by job: how a retrained walk
 * (or sit-stand, pick, get-up) is tried in the simulator. The job keeps the
 * official policy's tuning. `stand` is only a job on wheels.
 */
export type SlotOverrides = Partial<Record<"walk" | "stand" | "sitstand" | "groundPick", Uint8Array>>;

export interface PolicySet {
  mode: Mode;
  networks: Networks;
  tuning: Tuning;
  skillTuning: SkillTuning;
  brain: BrainConfig;
  manifest: PolicyManifest;
  dispose(): Promise<void>;
}

/** How a manifest entry runs as a one-shot skill, or null when it cannot be one. */
export function skillFromEntry(entry: PolicyEntry, policy: Policy): SkillDef | null {
  if (entry.command.encoding !== "constant") return null;
  // A perpetual policy has no length of its own: whoever installs it says how long to hold it.
  const hold = entry.durationS;
  if (hold === undefined || !(hold > 0)) return null;
  return {
    name: entry.name,
    policy,
    duration: hold,
    chain: entry.chain,
    // Zeros unless the entry says otherwise: every one-shot is trained on a zero twist, a held pose on a flag.
    command: entry.command.active ?? [0, 0, 0],
    unwind: entry.command.idle,
    unwindS: entry.unwindS ?? 0,
    entryPose: entry.entryPose,
    actionScale: entry.actionScale,
    description: entry.description,
  };
}

/**
 * Load the networks a mode runs: the official set's, then `extra` skills.
 * `ort` is ONNX Runtime Web; `read` fetches files under the app's public root.
 * `overrides` swaps the network of a job for one of the caller's.
 */
export async function loadPolicySet(
  ort: OrtModule,
  read: AssetReader,
  mode: Mode,
  extra: readonly (InstalledSkill & { command?: readonly [number, number, number]; holdS?: number })[] = [],
  overrides: SlotOverrides = {},
): Promise<PolicySet> {
  const manifest = parseManifest(JSON.parse(new TextDecoder().decode(await read(`${OFFICIAL_DIR}/manifest.json`))));
  const entryFor = (file: string): PolicyEntry => {
    const entry = manifest.policies.find((p) => p.file === file);
    if (!entry) throw new Error(`the official set has no ${file}`);
    return entry;
  };

  const loaded: Policy[] = [];
  const cache = new Map<string, Promise<Policy>>();
  const open = (file: string): Promise<Policy> => {
    let pending = cache.get(file);
    if (!pending) {
      pending = read(`${OFFICIAL_DIR}/${file}`).then((bytes) => loadPolicy(ort, bytes)).then((policy) => {
        loaded.push(policy);
        return policy;
      });
      cache.set(file, pending);
    }
    return pending;
  };

  /** A job's network: the caller's when one is given, the official file otherwise. */
  const fill = async (job: keyof SlotOverrides, file: string): Promise<Policy> => {
    const bytes = overrides[job];
    if (!bytes) return open(file);
    const policy = await loadPolicy(ort, bytes);
    loaded.push(policy);
    return policy;
  };

  const slots = OFFICIAL_SLOTS[mode];
  const [walk, stand, sitstand, groundPick, skillPolicies] = await Promise.all([
    fill("walk", slots.walk),
    slots.stand ? fill("stand", slots.stand) : Promise.resolve(undefined),
    fill("sitstand", slots.sitstand),
    fill("groundPick", slots.groundPick),
    Promise.all(slots.skills.map(open)),
  ]);

  const skills: SkillDef[] = [];
  slots.skills.forEach((file, i) => {
    const skill = skillFromEntry(entryFor(file), skillPolicies[i]);
    if (skill) skills.push(skill);
  });
  for (const item of extra) {
    if (item.entry.mode !== mode) continue;
    const policy = await loadPolicy(ort, item.bytes);
    loaded.push(policy);
    const entry = item.holdS !== undefined ? { ...item.entry, durationS: item.holdS } : item.entry;
    const skill = skillFromEntry(entry, policy);
    if (!skill) continue;
    if (item.command) skill.command = item.command;
    // A user's skill replaces a stock one of the same name.
    const at = skills.findIndex((s) => s.name === skill.name);
    if (at >= 0) skills[at] = skill;
    else skills.push(skill);
  }

  const walkEntry = entryFor(slots.walk);
  const pick = entryFor(slots.groundPick);
  const seat = entryFor(slots.sitstand);
  const tuning: Tuning = { ...WALK_TUNING };
  if (walkEntry.actionScale !== undefined) {
    tuning.actionScale = walkEntry.actionScale;
  }
  const skillTuning: SkillTuning = {
    ...DEFAULT_SKILL_TUNING,
    groundPickPeriod: pick.command.periodS ?? DEFAULT_SKILL_TUNING.groundPickPeriod,
    groundPickEndPhase: pick.command.endPhase ?? DEFAULT_SKILL_TUNING.groundPickEndPhase,
    groundPickActionScale: pick.actionScale ?? 1,
    sitstandRiseS: seat.unwindS ?? DEFAULT_SKILL_TUNING.sitstandRiseS,
    sitstandRampS: seat.rampS ?? DEFAULT_SKILL_TUNING.sitstandRampS,
  };

  return {
    mode,
    networks: { walk, stand, sitstand, groundPick, skills },
    tuning,
    skillTuning,
    brain: mode === "roller" ? ROLLER_BRAIN : WALK_BRAIN,
    manifest,
    dispose: async () => {
      await Promise.all(loaded.map((policy) => policy.dispose()));
    },
  };
}
