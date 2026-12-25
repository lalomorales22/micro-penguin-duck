// The policy manifest, schema 2 — the `manifest.json` that sits beside every
// Microduck `.onnx` on the Hugging Face Hub and on the robot. It says who ends
// a policy (kind), where it starts (entry_pose) and what the robot feeds it
// (command.encoding). One vocabulary covers a single-policy repo and the
// official ten-file set.
//
// Contract: pollen-robotics/microduck docs/policy-manifest.md. This reader
// follows the robot's rule: absent fields are not evidence, so a policy is
// refused only on a claim that is present and wrong.

import { LEGACY_LAYOUT, MOUTH_LAYOUT, type LayoutName } from "./spec.ts";

export type PolicyKind = "episodic" | "perpetual" | "scripted";
export type CommandEncoding = "constant" | "phase" | "posture_flag";
export type Mode = "walk" | "roller";
export type EntryPose = "standing" | "seated";
export type MouthOwner = "robot" | "policy";

export interface PolicyCommand {
  encoding: CommandEncoding;
  /** The twist that means "stop doing the thing". */
  idle: [number, number, number];
  /**
   * The twist that means "do the thing", when the publisher wrote one down as
   * numbers. Not part of the contract, which leaves it to prose; some repos
   * carry it, and it is what a pose that holds on a flag has to be fed.
   */
  active?: [number, number, number];
  /** phase: seconds per cycle, and the phase at which control is handed back. */
  periodS?: number;
  endPhase?: number;
  /** posture_flag: the values of the flag riding in twist.vx. */
  sit?: number;
  stand?: number;
  /** Prose, for people: what each command block means to this policy. */
  notes: { twist?: string; head?: string; body?: string; mouth?: string };
}

export interface PolicyEntry {
  /** File name inside its repo or set; `policy.onnx` for a single-policy repo. */
  file: string;
  /** What a client asks for. Defaults to the file's stem. */
  name: string;
  kind: PolicyKind;
  description?: string;
  /** Seconds it runs (episodic). */
  durationS?: number;
  /** A held button starts another run when this one ends. */
  chain: boolean;
  /** Its own output scale while it runs; absent = 1. */
  actionScale?: number;
  /** Seconds driving `command.idle` before handing back. */
  unwindS?: number;
  /** Sit-stand: seconds the seat takes to settle. */
  rampS?: number;
  mode: Mode;
  /** For a perpetual gait: the slot it is meant for (walk, stand, …). */
  slot?: string;
  entryPose: EntryPose;
  command: PolicyCommand;
  mouth: MouthOwner;
  training?: Record<string, unknown>;
  eval?: Record<string, unknown>;
}

export interface PolicyManifest {
  schemaVersion: number;
  modelApi: number;
  layout: LayoutName;
  description?: string;
  /** True for the official set's shape (entries under `policies`). */
  isSet: boolean;
  policies: PolicyEntry[];
}

export class ManifestError extends Error {}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** A plain file name: no directory, no leading dot — the robot skips anything else. */
export function isPlainFileName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) && !name.includes("..");
}

/** A skill name a client can ask for. */
export function isSkillName(name: string): boolean {
  return /^[a-z0-9][a-z0-9_-]{0,47}$/.test(name);
}

const isTwist = (v: unknown): v is [number, number, number] =>
  Array.isArray(v) && v.length === 3 && v.every((x) => typeof x === "number" && Number.isFinite(x));

function parseTwist(v: unknown): [number, number, number] {
  return isTwist(v) ? [v[0], v[1], v[2]] : [0, 0, 0];
}

/** A note for people: one sentence, or one per axis. */
function note(v: unknown): string | undefined {
  if (Array.isArray(v)) {
    const lines = v.map((x) => str(x)).filter((x): x is string => x !== undefined);
    return lines.length ? lines.join("; ") : undefined;
  }
  return str(v);
}

function parseEntry(raw: Record<string, unknown>, file: string): PolicyEntry {
  const kindRaw = str(raw.kind);
  const kind: PolicyKind = kindRaw === "perpetual" || kindRaw === "scripted" ? kindRaw : "episodic";
  const commandRaw = isObject(raw.command) ? raw.command : {};
  const encodingRaw = str(commandRaw.encoding);
  const encoding: CommandEncoding = encodingRaw === "phase" || encodingRaw === "posture_flag" ? encodingRaw : "constant";
  const entryRaw = str(raw.entry_pose);
  const mouthRaw = str(raw.mouth);
  if (mouthRaw !== undefined && mouthRaw !== "robot" && mouthRaw !== "policy") {
    throw new ManifestError(`${file}: mouth must be "robot" or "policy", not "${mouthRaw}"`);
  }
  const stem = file.replace(/\.onnx$/i, "");
  return {
    file,
    name: str(raw.name) ?? stem,
    kind,
    description: str(raw.description),
    durationS: num(raw.duration_s),
    chain: raw.chain === true,
    actionScale: num(raw.action_scale),
    unwindS: num(raw.unwind_s),
    rampS: num(raw.ramp_s),
    mode: str(raw.mode) === "roller" ? "roller" : "walk",
    slot: str(raw.slot),
    // The two words are the vocabulary ("sitting" is read as "seated"); anything else is absent.
    entryPose: entryRaw === "seated" || entryRaw === "sitting" ? "seated" : "standing",
    command: {
      encoding,
      idle: parseTwist(commandRaw.idle),
      active: isTwist(commandRaw.active) ? [commandRaw.active[0], commandRaw.active[1], commandRaw.active[2]] : undefined,
      periodS: num(commandRaw.period_s),
      endPhase: num(commandRaw.end_phase),
      sit: num(commandRaw.sit),
      stand: num(commandRaw.stand),
      notes: {
        twist: note(commandRaw.twist),
        head: note(commandRaw.head),
        body: note(commandRaw.body),
        mouth: note(commandRaw.mouth),
      },
    },
    mouth: mouthRaw === "policy" ? "policy" : "robot",
    training: isObject(raw.training) ? raw.training : undefined,
    eval: isObject(raw.eval) ? raw.eval : undefined,
  };
}

/** Read a manifest.json (either shape). Throws ManifestError on a claim that is present and wrong. */
export function parseManifest(json: unknown): PolicyManifest {
  if (!isObject(json)) throw new ManifestError("manifest.json is not an object");

  const robot = isObject(json.robot) ? json.robot : {};
  const robotModel = str(robot.model);
  if (robotModel !== undefined && robotModel !== "microduck") {
    throw new ManifestError(`this policy is for another robot ("${robotModel}")`);
  }

  const obsLen = num(json.obs_len);
  const actionLen = num(json.action_len);
  let layout: LayoutName = "legacy";
  if (obsLen !== undefined || actionLen !== undefined) {
    const legacy = (obsLen ?? LEGACY_LAYOUT.obsLen) === LEGACY_LAYOUT.obsLen && (actionLen ?? LEGACY_LAYOUT.actionLen) === LEGACY_LAYOUT.actionLen;
    const mouth = (obsLen ?? MOUTH_LAYOUT.obsLen) === MOUTH_LAYOUT.obsLen && (actionLen ?? MOUTH_LAYOUT.actionLen) === MOUTH_LAYOUT.actionLen;
    if (!legacy && !mouth) {
      throw new ManifestError(`a Microduck policy is 61 observations to 14 actions or 65 to 15, not ${obsLen ?? "?"} to ${actionLen ?? "?"}`);
    }
    layout = legacy ? "legacy" : "mouth-v1";
  }

  const modelApi = num(json.model_api) ?? (layout === "legacy" ? LEGACY_LAYOUT.modelApi : MOUTH_LAYOUT.modelApi);

  let policies: PolicyEntry[];
  const isSet = Array.isArray(json.policies);
  if (isSet) {
    policies = [];
    for (const item of json.policies as unknown[]) {
      if (!isObject(item)) continue;
      const file = str(item.file);
      // A set entry naming a path is skipped, as the robot's seeder does.
      if (!file || !isPlainFileName(file)) continue;
      policies.push(parseEntry(item, file));
    }
  } else {
    policies = [parseEntry(json, "policy.onnx")];
  }

  for (const policy of policies) {
    if (policy.mouth === "policy" && layout === "legacy") {
      throw new ManifestError(`${policy.file}: a 14-action network has no mouth output to own`);
    }
  }

  return {
    schemaVersion: num(json.schema_version) ?? 1,
    modelApi,
    layout,
    description: str(json.description),
    isSet,
    policies,
  };
}

/** How long an episodic policy runs before control is handed back, in seconds. */
export function runSeconds(policy: PolicyEntry): number | undefined {
  if (policy.command.encoding === "phase" && policy.command.periodS && policy.command.endPhase) {
    return policy.command.periodS * policy.command.endPhase;
  }
  return policy.durationS;
}

/**
 * Whether a policy can be installed as a generic one-shot skill: only a
 * constant-command policy can — a phase or posture-flag policy belongs in the
 * slot the daemon drives.
 */
export function isGenericSkill(policy: PolicyEntry): boolean {
  if (policy.command.encoding !== "constant") return false;
  return policy.kind === "episodic" || (policy.kind === "perpetual" && policy.unwindS !== undefined);
}

export interface NewManifest {
  name: string;
  kind: PolicyKind;
  layout: LayoutName;
  /** The network carries a memory from step to step: it needs a robot that runs those (model_api 2). */
  memory?: boolean;
  description?: string;
  durationS?: number;
  chain?: boolean;
  actionScale?: number;
  unwindS?: number;
  mode?: Mode;
  /** For a gait: the job it is for (walk, stand, sitstand, ground_pick). */
  slot?: string;
  entryPose?: EntryPose;
  /** What the robot feeds it; a constant twist when absent. */
  encoding?: CommandEncoding;
  idle?: [number, number, number];
  /** The twist it runs on, when that is not zeros. */
  active?: [number, number, number];
  /** Who writes the mouth servo, when the network has a mouth output. */
  mouth?: MouthOwner;
  training?: Record<string, unknown>;
  eval?: Record<string, unknown>;
}

/** Write a single-policy manifest the robot's `robotctl policy add` accepts. */
export function buildManifest(m: NewManifest): Record<string, unknown> {
  const layout = m.layout === "legacy" ? LEGACY_LAYOUT : MOUTH_LAYOUT;
  const out: Record<string, unknown> = {
    schema_version: 2,
    // An older robot refuses what it cannot run by this number: 2 is the first that runs a memory.
    model_api: m.memory ? Math.max(layout.modelApi, 2) : layout.modelApi,
    obs_len: layout.obsLen,
    action_len: layout.actionLen,
    robot: { model: "microduck", hw_rev: 1, servos: "xl330", control_hz: 50 },
    name: m.name,
    kind: m.kind,
  };
  if (m.durationS !== undefined) out.duration_s = m.durationS;
  out.chain = m.chain ?? false;
  if (m.actionScale !== undefined && m.actionScale !== 1) out.action_scale = m.actionScale;
  if (m.unwindS !== undefined) out.unwind_s = m.unwindS;
  if (m.mode === "roller") out.mode = "roller";
  if (m.slot) out.slot = m.slot;
  out.entry_pose = m.entryPose ?? "standing";
  if (m.description) out.description = m.description;
  const command: Record<string, unknown> = { encoding: m.encoding ?? "constant", idle: m.idle ?? [0, 0, 0] };
  if (m.active && m.active.some((v) => v !== 0)) command.active = m.active;
  out.command = command;
  if (m.mouth === "policy" && m.layout !== "legacy") out.mouth = "policy";
  if (m.training) out.training = m.training;
  if (m.eval) out.eval = m.eval;
  return out;
}
