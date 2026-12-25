// The policy shelf: every network the app can run, in one list.
//
//   official/<file>   the pinned official set (public/policies/official); read-only
//   mine/<file>       networks you added, in <dataDir>/policies/, each with a
//                     small card beside it (<file>.json)
//
// A network only gets onto the shelf by being loaded the way the simulator
// loads it, so everything listed is known to be a Microduck policy of one of
// the two families (61 observations to 14 actions, or 65 to 15).
//
// What a network of yours is for is read from what came with it. A repo on the
// Hugging Face Hub carries a manifest.json beside the network (shared/robot/
// manifest.ts), which says whether it is a one-shot skill, a gait for one of
// the control loop's jobs, or a pose to hold. A file from microduck_rl's
// exporter names the task it was trained on in its ONNX metadata (task_id), and
// each task has a known job (server/train/tasks.ts). A file that says neither
// is taken for a one-shot skill.
//
// What a skill needs to be runnable. The runtime (skillFromEntry in
// shared/runtime/policyset.ts) runs a network by name when its manifest entry
// has a constant command and a length in seconds: it drives the joints with a
// zero command for that long, then walking takes over again. The exporter
// writes no length, so the shelf picks one, in this order:
//   1. the length you gave when adding it;
//   2. `duration_s` in the file's metadata, should an exporter ever write one;
//   3. the stock robot's own number for that task (a kick 0.5 s, a forward roll 1 s);
//   4. 2 seconds: long enough to see what an unknown network does, and well
//      inside the 5-second episodes one-shot skills are trained on.
//
// Names. A skill is asked for by name, so the name has to be one the remote
// can send (isSkillName). Five names never reach the skill table, because the
// control loop answers them itself (sit, stand, sit_toggle, ground_pick,
// crouch): those are refused. Calling your skill `kick_left` or `kick_right`
// is allowed when you ask for it by name, and it is the point: in the
// simulator your network then runs wherever the stock kick would. A name
// taken from the file name never does that by accident; it gets `_2` instead.

import fs from "node:fs/promises";
import path from "node:path";
import {
  buildManifest, isPlainFileName, isSkillName, parseManifest, runSeconds,
  type Mode, type PolicyEntry, type PolicyKind,
} from "../../shared/robot/manifest.ts";
import { OFFICIAL_DIR } from "../../shared/robot/official-policies.ts";
import type { LayoutName } from "../../shared/robot/spec.ts";
import type { SkillRun } from "../robot/brains.ts";
import { loadPolicy, type Memory } from "../../shared/runtime/policy.ts";
import type { InstalledSkill } from "../../shared/runtime/policyset.ts";
import { PUBLIC_DIR } from "../../shared/sim/node.ts";
import { ORT } from "../engines.ts";
import { familyOf, type Slot } from "./tasks.ts";

export interface PolicyInfo {
  /** "official/<file>" or "mine/<file>". */
  id: string;
  file: string;
  /** What a client asks for: the manifest entry's name, else the file's stem. */
  name: string;
  source: "official" | "mine";
  bytes: number;
  /** Network input and output sizes: 61 and 14, or 65 and 15. */
  obs: number;
  actions: number;
  layout: LayoutName;
  /** Which duck it is for: feet (walk) or wheels (roller). Null when either will do, or the file does not say. */
  mode: Mode | null;
  /** The manifest's kind. */
  kind: PolicyKind | null;
  /** What it does, in plain words. */
  role: string;
  description: string;
  /** Seconds one run takes, for the kinds that end by themselves. */
  durationS: number | null;
  /** The ONNX file's own metadata. */
  metadata: Record<string, string>;
  /** The simulator can run it by name as a one-shot skill. */
  canBeSkill: boolean;
  /** The job it does in the control loop, or was trained for. Null for the two official files nothing uses. */
  slot: Slot | null;
  addedAt: string | null;
  /** It carries a memory from one step to the next (an LSTM). */
  memory: boolean;
  /** A skill that holds a pose until its time is up, then is eased back out of it. */
  holds: boolean;
  /** How a skill runs, for whoever installs it somewhere else. Null for anything that is not a runnable skill. */
  run: SkillRun | null;
  /** Where it was downloaded from. Null for a file you added yourself. */
  origin: Origin | null;
  /** What happened when it was tried in the simulator on its way in. */
  trial: Trial | null;
}

export type { SkillRun };

/** A repo on the Hugging Face Hub, pinned to the revision the file was taken from. */
export interface Origin {
  repo: string;
  revision: string;
  /** The file inside the repo. */
  path: string;
  /** The licence the repo states, or null when it states none. */
  license: string | null;
}

/** One try-out in the simulator, in a sentence. */
export interface Trial {
  at: string;
  /** How it went: fine, something to know about, or it could not be tried. */
  went: "good" | "poor" | "untried";
  text: string;
}

/** The jobs a network can be given. A pose is a skill that holds until its time is up. */
export type Job = Slot | "pose";

/** What you can say about a network when adding it. A length only matters for a skill. */
export interface PolicyHint {
  /** What to call it. Refused when taken; a skill under a stock skill's name runs in its place. */
  name?: string;
  /** A name to start from: it gets _2, _3… rather than take anything over. */
  suggestName?: string;
  mode?: Mode;
  /** Seconds a skill runs, or a pose is held. */
  durationS?: number;
  description?: string;
  /** What the manifest that came with the file says. */
  entry?: PolicyEntry;
  /** The job to give it, when that is not what the manifest or the file says. */
  job?: Job;
  /** The twist to feed a skill while it runs, in place of the manifest's. */
  command?: [number, number, number];
  /** Seconds a pose is eased back for. */
  unwindS?: number;
  /** The family the manifest claims for the network. A file of the other family is refused: the two do not belong together. */
  layout?: LayoutName;
  origin?: Origin;
}

export class ShelfError extends Error {}

/** A Microduck policy is under 1 MB; anything this large is something else. */
const MAX_BYTES = 64 * 1024 * 1024;
/** How long one run of a skill may be told to last (the duck takes up to a minute), and what a pose gets when nobody says. */
export const SKILL_SECONDS = { min: 0.1, max: 60, unknown: 2, hold: 5, unwind: 1.5 } as const;
/** Names the control loop answers itself (Brain.do) before it looks at the skill table. */
const ROBOT_OWN: readonly string[] = ["sit_toggle", "sit", "stand", "ground_pick", "crouch"];
const NO_SUCH = "There is no policy with that id.";

/** What each file of the official set does in this app. `mode` is null where both ducks use it. */
const OFFICIAL: Readonly<Record<string, { role: string; about: string; mode: Mode | null; slot: Slot | null }>> = {
  "velstand.onnx": { role: "Walking", about: "Walks where the stick points, stands still when you let go, and gets back up after a fall.", mode: "walk", slot: "walk" },
  "alpha_sitstand.onnx": { role: "Sitting down and standing up", about: "Sits down gently and stands back up, on feet or on wheels.", mode: null, slot: "sitstand" },
  "alpha_ground_pick.onnx": { role: "Bowing down to the floor (the pick)", about: "Crouches until the beak is just above the floor, then comes back up.", mode: "walk", slot: "groundPick" },
  "ball_kick_left.onnx": { role: "Kick with the left foot", about: "A quick kick with the left foot, on feet or on wheels.", mode: null, slot: "skill" },
  "ball_kick_right.onnx": { role: "Kick with the right foot", about: "A quick kick with the right foot, on feet or on wheels.", mode: null, slot: "skill" },
  "roller.onnx": { role: "Skating on wheels", about: "Skates with both wheels on the ground, the legs spreading and closing.", mode: "roller", slot: "walk" },
  "roller_stand_up.onnx": { role: "Getting back up on wheels", about: "Gets a duck on wheels back up after a fall.", mode: "roller", slot: "stand" },
  "roller_crouch.onnx": { role: "Crouching on wheels", about: "Crouches low while gliding, then rises again.", mode: "roller", slot: "groundPick" },
  "alpha_walking.onnx": { role: "An older walk", about: "The walk from before velstand. It ships with the set, but nothing uses it any more.", mode: "walk", slot: null },
  "alpha_stand.onnx": { role: "An older stand", about: "Standing and getting up, from before velstand did both. It ships with the set, but nothing uses it any more.", mode: "walk", slot: null },
};

const KIND: Record<Slot, PolicyKind> = { skill: "episodic", walk: "perpetual", stand: "perpetual", sitstand: "scripted", groundPick: "episodic" };
/** What each job is, for a network whose training task this app does not know. */
const JOB_ROLE: Record<Exclude<Slot, "skill">, string> = {
  walk: "A walking gait",
  stand: "Getting back up",
  sitstand: "Sitting down and standing up",
  groundPick: "Bowing down to the floor (the pick)",
};
const isJobName = (value: unknown): value is Job => value === "pose" || (typeof value === "string" && Object.hasOwn(KIND, value));

/** The job of the control loop a manifest's `slot` names, or null when it names none of them (a kick's slot is a skill). */
export function slotJob(slot: string | undefined): Exclude<Slot, "skill"> | null {
  const name = (slot ?? "").toLowerCase().replace(/[^a-z]/g, "");
  if (name === "walk" || name === "stand" || name === "sitstand") return name;
  return name === "groundpick" ? "groundPick" : null;
}

/**
 * The job a manifest asks for, by the robot's own reading of one (pollen-robotics/
 * microduck docs/policy-manifest.md): a slot when it names one, the slot the
 * robot drives for a phase or a posture flag, and for a policy that runs until
 * told otherwise a pose when it says how to come back out of it, a gait when
 * it does not.
 */
export function jobOf(entry: PolicyEntry): Job {
  const slot = slotJob(entry.slot);
  if (slot) return slot;
  if (entry.command.encoding === "posture_flag") return "sitstand";
  if (entry.command.encoding === "phase") return "groundPick";
  if (entry.kind === "perpetual") return entry.unwindS !== undefined ? "pose" : "walk";
  return "skill";
}

/** What the shelf writes beside each of your networks. */
interface Card {
  version: 1;
  file: string;
  addedAt: string;
  /** Size of the network the card was written for; another size means the file was swapped by hand. */
  bytes: number;
  obs: number;
  actions: number;
  layout: LayoutName;
  metadata: Record<string, string>;
  mode: Mode | null;
  slot: Slot;
  /** How to run it: a single-policy manifest (schema 2), the file a policy repo carries. */
  manifest: Record<string, unknown>;
  /** The size of its memory, when it has one. */
  memory?: Memory | null;
  origin?: Origin;
  trial?: Trial;
}

type Seen = Pick<Card, "obs" | "actions" | "layout" | "metadata"> & { memory: Memory | null };

/** Load a network the way the simulator would, note what it is, and let it go again. */
async function inspect(bytes: Uint8Array): Promise<Seen> {
  const policy = await loadPolicy(ORT, bytes);
  try {
    return { obs: policy.layout.obsLen, actions: policy.layout.actionLen, layout: policy.layout.name, metadata: { ...policy.metadata }, memory: policy.memory };
  } finally {
    await policy.dispose();
  }
}

/** Why a file was not accepted, as a sentence. */
function refusal(error: unknown): ShelfError {
  const said = error instanceof Error ? error.message : String(error);
  if (/not an ONNX model|could not load the network/.test(said)) {
    return new ShelfError("That file is not an ONNX network, or it is damaged. Export the policy again and add the new file.");
  }
  if (/inputs and \d+ outputs|no (input|output) called|memory/.test(said)) {
    return new ShelfError(`That network's inputs and outputs are not ones a Microduck runs: ${said}.`);
  }
  if (/does neither/.test(said)) {
    return new ShelfError("That network is not shaped like a Microduck policy, which takes 61 numbers and gives 14, or takes 65 and gives 15. It was probably trained for another robot.");
  }
  return new ShelfError(`That network cannot be used: ${said}.`);
}

/** The runtime's rule for a one-shot skill (skillFromEntry): a constant command, and a length. */
const canBeSkill = (entry: PolicyEntry): boolean => entry.command.encoding === "constant" && (entry.durationS ?? 0) > 0;

/** A card's manifest entry. Throws when the card was edited into something that is not a manifest. */
const entryOf = (card: Card): PolicyEntry => ({ ...parseManifest(card.manifest).policies[0], file: card.file });

/** Two skills answer to the same name only when one duck could have both. */
const sameDuck = (a: Mode | null, b: Mode | null): boolean => a === null || b === null || a === b;

/** A name the remote can send: lower case, digits, `-` and `_`. Empty when nothing usable is left. */
function skillName(text: string): string {
  const name = text.toLowerCase().replace(/[^a-z0-9_-]+/g, "_").replace(/^[_-]+/, "").slice(0, 48).replace(/_+$/, "");
  return isSkillName(name) ? name : "";
}

/** The stem a file is kept under: the name it came with, without folders or anything a file name should not hold. */
function fileStem(fileName: string): string {
  const base = String(fileName).split(/[\\/]/).pop() ?? "";
  if (!/\.onnx$/i.test(base)) throw new ShelfError("Choose a policy file: its name ends in .onnx.");
  const stem = base.slice(0, -5).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/\.{2,}/g, ".").replace(/^[^A-Za-z0-9]+/, "").slice(0, 60).replace(/[.-]+$/, "");
  return stem || "policy";
}

function parseId(id: string): { source: "official" | "mine"; file: string } {
  const match = /^(official|mine)\/([^/\\]+\.onnx)$/.exec(String(id));
  if (!match || !isPlainFileName(match[2])) throw new ShelfError(NO_SUCH);
  return { source: match[1] === "official" ? "official" : "mine", file: match[2] };
}

/** Write a file so that neither a crash nor a full disk can leave half of it behind. */
async function writeWhole(file: string, data: string | Uint8Array): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  try {
    await fs.writeFile(temp, data);
    await fs.rename(temp, file);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

export class PolicyShelf {
  readonly #dir: string;
  readonly #officialDir = path.join(PUBLIC_DIR, OFFICIAL_DIR);
  /** The official set as last read, and the manifest it was read from. */
  #official: { stamp: string; list: PolicyInfo[] } | null = null;
  /** Files in the folder that turned out not to be policies, so they are not opened again on every listing. */
  readonly #notPolicies = new Set<string>();
  #last: Promise<unknown> = Promise.resolve();

  constructor(options: { dataDir: string }) {
    this.#dir = path.join(options.dataDir, "policies");
  }

  /** The official set first, then yours, newest first. */
  list(): Promise<PolicyInfo[]> {
    return this.#inTurn(async () => {
      const official = await this.#officialSet();
      const mine = (await this.#cards()).sort((a, b) => b.addedAt.localeCompare(a.addedAt));
      // The official entries are kept between calls, so the caller gets copies to do with as it likes.
      return [...official.map((p) => ({ ...p, metadata: { ...p.metadata } })), ...mine.map((card) => this.#info(card, official))];
    });
  }

  /**
   * Put a network on the shelf. The file is loaded first, and refused with a
   * sentence when it is not a Microduck policy. It is kept under its own name
   * (tidied up), with -2, -3… when that name is taken: nothing is overwritten.
   */
  add(fileName: string, bytes: Uint8Array, hint: PolicyHint = {}): Promise<PolicyInfo> {
    return this.#inTurn(async () => {
      const stem = fileStem(fileName);
      if (bytes.byteLength === 0) throw new ShelfError("That file is empty.");
      if (bytes.byteLength > MAX_BYTES) {
        throw new ShelfError(`That file is ${Math.round(bytes.byteLength / 1e6)} MB. A Microduck policy is about 1 MB, so this is something else.`);
      }
      if (hint.mode !== undefined && hint.mode !== "walk" && hint.mode !== "roller") {
        throw new ShelfError("Say whether it is for a duck on feet or a duck on wheels.");
      }
      if (hint.durationS !== undefined && !(typeof hint.durationS === "number" && hint.durationS >= SKILL_SECONDS.min && hint.durationS <= SKILL_SECONDS.max)) {
        throw new ShelfError(`A skill runs for ${SKILL_SECONDS.min} to ${SKILL_SECONDS.max} seconds.`);
      }
      if (hint.job !== undefined && !isJobName(hint.job)) throw new ShelfError("That is not a job a network can do.");
      if (hint.command !== undefined && !(Array.isArray(hint.command) && hint.command.length === 3 && hint.command.every((v) => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= 10))) {
        throw new ShelfError("A command is three numbers.");
      }
      if (hint.unwindS !== undefined && !(typeof hint.unwindS === "number" && hint.unwindS >= 0 && hint.unwindS <= 10)) {
        throw new ShelfError("A pose is eased back for 0 to 10 seconds.");
      }
      const seen = await inspect(bytes).catch((error: unknown) => {
        throw refusal(error);
      });
      if (hint.layout !== undefined && hint.layout !== seen.layout) {
        const sizes = (layout: LayoutName): string => (layout === "legacy" ? "61 numbers in and 14 out" : "65 numbers in and 15 out");
        throw new ShelfError(`Its manifest says the network takes ${sizes(hint.layout)}, but the file takes ${sizes(seen.layout)}. The two do not belong together, so it was not added.`);
      }

      let file = `${stem}.onnx`;
      for (let n = 2; await this.#exists(file); n++) file = `${stem}-${n}.onnx`;
      const card = this.#describe(file, seen, hint, bytes.byteLength, new Date().toISOString(), await this.#cards(), await this.#officialSet());
      try {
        await writeWhole(path.join(this.#dir, file), bytes);
        await writeWhole(path.join(this.#dir, `${file}.json`), JSON.stringify(card, null, 2) + "\n");
      } catch {
        // Half an addition is none.
        await fs.rm(path.join(this.#dir, file), { force: true }).catch(() => undefined);
        throw new ShelfError("The policy could not be saved. Check that the disk is not full, then add it again.");
      }
      return this.#info(card, await this.#officialSet());
    });
  }

  /** Take one of your networks off the shelf and delete its file. The official set stays. */
  remove(id: string): Promise<void> {
    return this.#inTurn(async () => {
      const { source, file } = parseId(id);
      if (source === "official") throw new ShelfError("The official policies come with the app and cannot be removed.");
      if (!await this.#exists(file)) throw new ShelfError(NO_SUCH);
      await fs.rm(path.join(this.#dir, file));
      await fs.rm(path.join(this.#dir, `${file}.json`), { force: true });
    });
  }

  /** Write down how one of your networks did when it was tried. */
  tried(id: string, trial: Trial): Promise<PolicyInfo> {
    return this.#inTurn(async () => {
      const { source, file } = parseId(id);
      const stat = source === "mine" ? await fs.stat(path.join(this.#dir, file)).catch(() => null) : null;
      const card = stat ? await this.#card(file, stat.size) : null;
      if (!card) throw new ShelfError(NO_SUCH);
      const next: Card = { ...card, trial: { at: trial.at, went: trial.went, text: trial.text.slice(0, 400) } };
      await writeWhole(path.join(this.#dir, `${file}.json`), JSON.stringify(next, null, 2) + "\n");
      return this.#info(next, await this.#officialSet());
    });
  }

  /**
   * How one of your networks is tried in a simulated duck: as a skill run by
   * name, or in place of the official network of its job.
   */
  async installable(id: string): Promise<{ info: PolicyInfo; skill: InstalledSkill | null; bytes: Uint8Array }> {
    const { source, file } = parseId(id);
    const bytes = await this.read(id);
    return this.#inTurn(async () => {
      const card = source === "mine" ? await this.#card(file, bytes.byteLength) : null;
      if (!card) throw new ShelfError(NO_SUCH);
      const entry = entryOf(card);
      const info = this.#info(card, await this.#officialSet());
      return { info, skill: canBeSkill(entry) ? { entry: { ...entry, mode: card.mode ?? "walk" }, bytes } : null, bytes };
    });
  }

  /** The bytes of a network on the shelf. */
  async read(id: string): Promise<Uint8Array> {
    const { source, file } = parseId(id);
    try {
      return new Uint8Array(await fs.readFile(path.join(source === "official" ? this.#officialDir : this.#dir, file)));
    } catch {
      throw new ShelfError(NO_SUCH);
    }
  }

  /**
   * Your skills for one kind of duck, oldest first, ready for `loadPolicySet`
   * (or `SimDuck`'s `skills` option). A skill that does not say which duck it
   * is for is offered to both.
   */
  installed(mode: Mode): Promise<InstalledSkill[]> {
    return this.#inTurn(async () => {
      const skills: InstalledSkill[] = [];
      for (const card of (await this.#cards()).sort((a, b) => a.addedAt.localeCompare(b.addedAt))) {
        const entry = entryOf(card);
        if (!canBeSkill(entry) || (card.mode !== null && card.mode !== mode)) continue;
        skills.push({ entry: { ...entry, mode }, bytes: new Uint8Array(await fs.readFile(path.join(this.#dir, card.file))) });
      }
      return skills;
    });
  }

  // ── The pieces ────────────────────────────────────────────────────────────

  /** One thing at a time: adding, removing and listing all read and write the same folder. */
  #inTurn<T>(work: () => Promise<T>): Promise<T> {
    const turn = this.#last.then(work);
    this.#last = turn.catch(() => undefined);
    return turn;
  }

  async #exists(file: string): Promise<boolean> {
    try {
      await fs.access(path.join(this.#dir, file));
      return true;
    } catch {
      return false;
    }
  }

  /** The official set, read once per version of its manifest. Empty until the set has been downloaded. */
  async #officialSet(): Promise<PolicyInfo[]> {
    let stamp: string;
    let entries: PolicyEntry[];
    try {
      const manifest = path.join(this.#officialDir, "manifest.json");
      const stat = await fs.stat(manifest);
      stamp = `${stat.mtimeMs}:${stat.size}`;
      if (this.#official?.stamp === stamp) return this.#official.list;
      entries = parseManifest(JSON.parse(await fs.readFile(manifest, "utf8"))).policies;
    } catch {
      return [];
    }
    const list: PolicyInfo[] = [];
    for (const entry of entries) {
      let bytes: Uint8Array;
      let seen: Seen;
      try {
        bytes = await fs.readFile(path.join(this.#officialDir, entry.file));
        seen = await inspect(bytes);
      } catch {
        // A file the set names but that is not there (yet) is simply not on the shelf.
        continue;
      }
      const known = Object.hasOwn(OFFICIAL, entry.file) ? OFFICIAL[entry.file] : null;
      list.push({
        id: `official/${entry.file}`,
        file: entry.file,
        name: entry.name,
        source: "official",
        bytes: bytes.byteLength,
        obs: seen.obs,
        actions: seen.actions,
        layout: seen.layout,
        metadata: seen.metadata,
        mode: known ? known.mode : entry.mode,
        kind: entry.kind,
        role: known?.role ?? "Part of the official set",
        description: entry.description ?? known?.about ?? "",
        durationS: runSeconds(entry) ?? null,
        canBeSkill: canBeSkill(entry),
        slot: known ? known.slot : null,
        addedAt: null,
        memory: seen.memory !== null,
        holds: false,
        run: canBeSkill(entry) ? runOf(entry) : null,
        origin: null,
        trial: null,
      });
    }
    this.#official = { stamp, list };
    return list;
  }

  /** Your networks: every .onnx in the folder with its card. One dropped in by hand gets its card written here. */
  async #cards(): Promise<Card[]> {
    let names: string[];
    try {
      names = (await fs.readdir(this.#dir)).filter((name) => name.endsWith(".onnx") && isPlainFileName(name)).sort();
    } catch {
      return [];
    }
    const cards: Card[] = [];
    const strays: { file: string; size: number; changed: Date }[] = [];
    for (const file of names) {
      const stat = await fs.stat(path.join(this.#dir, file));
      const card = await this.#card(file, stat.size);
      if (card) cards.push(card);
      else strays.push({ file, size: stat.size, changed: stat.mtime });
    }
    for (const stray of strays) {
      const key = `${stray.file}:${stray.size}:${stray.changed.getTime()}`;
      if (this.#notPolicies.has(key)) continue;
      try {
        if (stray.size > MAX_BYTES) throw new ShelfError("too large");
        const seen = await inspect(await fs.readFile(path.join(this.#dir, stray.file)));
        const card = this.#describe(stray.file, seen, {}, stray.size, stray.changed.toISOString(), cards, await this.#officialSet());
        // Should the card not get written, the network is simply looked at again next time.
        await writeWhole(path.join(this.#dir, `${stray.file}.json`), JSON.stringify(card, null, 2) + "\n").catch(() => undefined);
        cards.push(card);
      } catch {
        this.#notPolicies.add(key);
      }
    }
    return cards;
  }

  /** The card beside a network, when it is there, whole, and written for the file as it is now. */
  async #card(file: string, size: number): Promise<Card | null> {
    try {
      const card = JSON.parse(await fs.readFile(path.join(this.#dir, `${file}.json`), "utf8")) as Card;
      const whole = card.version === 1 && card.file === file && card.bytes === size && typeof card.addedAt === "string"
        && typeof card.obs === "number" && typeof card.actions === "number" && (card.layout === "legacy" || card.layout === "mouth-v1")
        && typeof card.metadata === "object" && card.metadata !== null && Object.values(card.metadata).every((value) => typeof value === "string")
        && (card.mode === null || card.mode === "walk" || card.mode === "roller") && Object.hasOwn(KIND, card.slot);
      if (!whole) return null;
      entryOf(card);
      return card;
    } catch {
      return null;
    }
  }

  /** Decide what a network is and how it runs, and write that down as its card. */
  #describe(file: string, seen: Seen, hint: PolicyHint, bytes: number, addedAt: string, others: readonly Card[], official: readonly PolicyInfo[]): Card {
    const family = familyOf(seen.metadata.task_id ?? "");
    // What came with the file: a manifest says more than a task name does, and you may know better than both.
    const said = hint.entry;
    const job: Job = hint.job ?? (said ? jobOf(said) : family?.slot ?? "skill");
    const pose = job === "pose";
    const slot: Slot = pose ? "skill" : job;
    if (said && slot === "skill" && said.command.encoding !== "constant") {
      throw new ShelfError("Its manifest says the duck has to drive it with a clock or a flag, so it cannot be a skill of its own. It belongs to the pick, or to sitting down.");
    }
    // Sit-stand and the kicks are the same networks on feet and on wheels: a retrained one is for either duck.
    // A gait is for one kind of duck, and feet when nothing says.
    const mode = hint.mode ?? (family && !family.eitherDuck ? family.mode : slot === "skill" || slot === "sitstand" ? null : "walk");
    const skills = others.filter((card) => canBeSkill(entryOf(card)));

    let name: string;
    if (typeof hint.name === "string") {
      name = skillName(hint.name);
      if (!name) throw new ShelfError("Give it a name made of letters and digits; - and _ are fine too.");
      if (slot === "skill" && ROBOT_OWN.includes(name)) {
        throw new ShelfError(`The duck already does “${name}” by itself, so a skill cannot take that name. Choose another one.`);
      }
      const twin = slot === "skill" ? skills.find((card) => entryOf(card).name === name && sameDuck(card.mode, mode)) : undefined;
      if (twin) throw new ShelfError(`You already have a skill called “${name}” (${twin.file}). Remove it first, or choose another name.`);
    } else {
      // A name nobody chose must not take over anything: not a stock skill, not one of yours.
      const base = skillName(hint.suggestName ?? "") || skillName(file.slice(0, -5)) || "skill";
      const taken = new Set([...ROBOT_OWN, ...official.filter((p) => p.canBeSkill).map((p) => p.name), ...skills.map((card) => entryOf(card).name)]);
      name = base;
      for (let n = 2; slot === "skill" && taken.has(name); n++) name = `${base.slice(0, 44)}_${n}`;
    }

    const inRange = (value: number | undefined): number | undefined =>
      value !== undefined && value >= SKILL_SECONDS.min && value <= SKILL_SECONDS.max ? value : undefined;
    const duration = hint.durationS
      // A pose has no length of its own: whoever adds it says how long to hold it.
      ?? (pose ? SKILL_SECONDS.hold : inRange(said?.durationS) ?? inRange(Number(seen.metadata.duration_s)) ?? family?.durationS ?? SKILL_SECONDS.unknown);
    const trained = seen.metadata.task_id
      ? `Trained with ${seen.metadata.task_id}${seen.metadata.checkpoint ? `, saved at iteration ${seen.metadata.checkpoint}` : ""}.`
      : undefined;
    const described = [hint.description, said?.description].find((text) => typeof text === "string" && text.trim());
    const manifest = buildManifest({
      name,
      kind: pose ? "perpetual" : KIND[slot],
      layout: seen.layout,
      memory: seen.memory !== null,
      description: described?.trim().replace(/\s+/g, " ").slice(0, 300) || trained,
      durationS: slot === "skill" ? duration : undefined,
      chain: slot === "skill" ? said?.chain ?? family?.chain : undefined,
      actionScale: slot === "skill" ? said?.actionScale : undefined,
      unwindS: pose ? hint.unwindS ?? said?.unwindS ?? SKILL_SECONDS.unwind : slot === "skill" ? said?.unwindS : undefined,
      mode: mode ?? undefined,
      // The other jobs are driven differently from a skill, and say so.
      slot: slot === "walk" || slot === "stand" ? slot : undefined,
      encoding: slot === "sitstand" ? "posture_flag" : slot === "groundPick" ? "phase" : "constant",
      entryPose: slot === "skill" ? said?.entryPose : undefined,
      idle: slot === "skill" ? said?.command.idle : undefined,
      active: slot === "skill" ? hint.command ?? said?.command.active : undefined,
      training: said?.training,
    });
    const card: Card = { version: 1, file, addedAt, bytes, obs: seen.obs, actions: seen.actions, layout: seen.layout, metadata: seen.metadata, mode, slot, manifest };
    if (seen.memory) card.memory = seen.memory;
    if (hint.origin) card.origin = hint.origin;
    return card;
  }

  #info(card: Card, official: readonly PolicyInfo[]): PolicyInfo {
    const entry = entryOf(card);
    const skill = canBeSkill(entry);
    const holds = skill && entry.kind === "perpetual";
    // Your skill under a stock skill's name runs in its place.
    const stock = skill ? official.find((p) => p.canBeSkill && p.name === entry.name) : undefined;
    const family = familyOf(card.metadata.task_id ?? "");
    const role = stock ? `${stock.role}, in place of the stock one`
      : holds ? "A pose it holds"
      : card.slot === "skill" ? family?.label ?? "A skill you added"
      : family?.slot === card.slot ? family.label
      // On wheels the gait is a skating one.
      : card.slot === "walk" && card.mode === "roller" ? "A skating gait" : JOB_ROLE[card.slot];
    return {
      id: `mine/${card.file}`,
      file: card.file,
      name: entry.name,
      source: "mine",
      bytes: card.bytes,
      obs: card.obs,
      actions: card.actions,
      layout: card.layout,
      mode: card.mode,
      kind: entry.kind,
      role,
      description: entry.description ?? "",
      durationS: skill ? entry.durationS ?? null : null,
      metadata: card.metadata,
      canBeSkill: skill,
      slot: card.slot,
      addedAt: card.addedAt,
      memory: Boolean(card.memory),
      holds,
      run: skill ? runOf(entry) : null,
      origin: validOrigin(card.origin),
      trial: validTrial(card.trial),
    };
  }
}

/** How a skill's manifest entry says it runs. */
function runOf(entry: PolicyEntry): SkillRun {
  return {
    command: entry.command.active ?? [0, 0, 0],
    unwind: entry.command.idle,
    unwindS: entry.unwindS ?? 0,
    chain: entry.chain,
    actionScale: entry.actionScale ?? null,
    entryPose: entry.entryPose,
  };
}

// A card is a file somebody could have edited: what it says about where the
// network came from is shown only when it has the shape the shelf writes.
function validOrigin(value: unknown): Origin | null {
  const o = value as Partial<Origin> | undefined;
  if (!o || typeof o !== "object") return null;
  if (typeof o.repo !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(o.repo)) return null;
  if (typeof o.revision !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(o.revision)) return null;
  if (typeof o.path !== "string" || o.path.length > 200) return null;
  return { repo: o.repo, revision: o.revision, path: o.path, license: typeof o.license === "string" ? o.license.slice(0, 40) : null };
}

function validTrial(value: unknown): Trial | null {
  const t = value as Partial<Trial> | undefined;
  if (!t || typeof t !== "object" || typeof t.text !== "string" || typeof t.at !== "string") return null;
  if (t.went !== "good" && t.went !== "poor" && t.went !== "untried") return null;
  return { at: t.at, went: t.went, text: t.text.slice(0, 400) };
}
