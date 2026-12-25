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
// What a network of yours is for is read from the file itself: microduck_rl's
// exporter writes the task it was trained on into the ONNX metadata (task_id),
// and each task has a known job (server/train/tasks.ts). A file that does not
// say is taken for a one-shot skill.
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
import { loadPolicy } from "../../shared/runtime/policy.ts";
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
}

/** What you can say about a network when adding it. A length only matters for a skill. */
export interface PolicyHint {
  name?: string;
  mode?: Mode;
  durationS?: number;
  description?: string;
}

export class ShelfError extends Error {}

/** A Microduck policy is under 1 MB; anything this large is something else. */
const MAX_BYTES = 64 * 1024 * 1024;
/** How long one run of a skill may be told to last. */
const SKILL_SECONDS = { min: 0.1, max: 20, unknown: 2 } as const;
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
}

type Seen = Pick<Card, "obs" | "actions" | "layout" | "metadata">;

/** Load a network the way the simulator would, note what it is, and let it go again. */
async function inspect(bytes: Uint8Array): Promise<Seen> {
  const policy = await loadPolicy(ORT, bytes);
  try {
    return { obs: policy.layout.obsLen, actions: policy.layout.actionLen, layout: policy.layout.name, metadata: { ...policy.metadata } };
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
  if (/one input, one output/.test(said)) {
    return new ShelfError("That network has more than one input or output, as a recurrent policy does. This app only runs plain Microduck policies.");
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
      const seen = await inspect(bytes).catch((error: unknown) => {
        throw refusal(error);
      });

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
        ...seen,
        mode: known ? known.mode : entry.mode,
        kind: entry.kind,
        role: known?.role ?? "Part of the official set",
        description: entry.description ?? known?.about ?? "",
        durationS: runSeconds(entry) ?? null,
        canBeSkill: canBeSkill(entry),
        slot: known ? known.slot : null,
        addedAt: null,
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
    const slot: Slot = family?.slot ?? "skill";
    // Sit-stand and the kicks are the same networks on feet and on wheels: a retrained one is for either duck.
    const mode = hint.mode ?? (family && !family.eitherDuck ? family.mode : null);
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
      const base = skillName(file.slice(0, -5)) || "skill";
      const taken = new Set([...ROBOT_OWN, ...official.filter((p) => p.canBeSkill).map((p) => p.name), ...skills.map((card) => entryOf(card).name)]);
      name = base;
      for (let n = 2; slot === "skill" && taken.has(name); n++) name = `${base.slice(0, 44)}_${n}`;
    }

    const written = Number(seen.metadata.duration_s);
    const duration = hint.durationS ?? (written >= SKILL_SECONDS.min && written <= SKILL_SECONDS.max ? written : family?.durationS ?? SKILL_SECONDS.unknown);
    const trained = seen.metadata.task_id
      ? `Trained with ${seen.metadata.task_id}${seen.metadata.checkpoint ? `, saved at iteration ${seen.metadata.checkpoint}` : ""}.`
      : undefined;
    const manifest = buildManifest({
      name,
      kind: KIND[slot],
      layout: seen.layout,
      description: (typeof hint.description === "string" && hint.description.trim().slice(0, 300)) || trained,
      durationS: slot === "skill" ? duration : undefined,
      chain: slot === "skill" ? family?.chain : undefined,
      mode: mode ?? undefined,
    });
    // buildManifest writes a skill's command; the other jobs are driven differently, and say so.
    if (slot === "walk" || slot === "stand") manifest.slot = slot;
    if (slot === "sitstand") manifest.command = { encoding: "posture_flag", idle: [0, 0, 0] };
    if (slot === "groundPick") manifest.command = { encoding: "phase", idle: [0, 0, 0] };
    return { version: 1, file, addedAt, bytes, ...seen, mode, slot, manifest };
  }

  #info(card: Card, official: readonly PolicyInfo[]): PolicyInfo {
    const entry = entryOf(card);
    const skill = canBeSkill(entry);
    // Your skill under a stock skill's name runs in its place.
    const stock = skill ? official.find((p) => p.canBeSkill && p.name === entry.name) : undefined;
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
      role: stock ? `${stock.role}, in place of the stock one` : familyOf(card.metadata.task_id ?? "")?.label ?? "A skill you added",
      description: entry.description ?? "",
      durationS: skill ? entry.durationS ?? null : null,
      metadata: card.metadata,
      canBeSkill: skill,
      slot: card.slot,
      addedAt: card.addedAt,
    };
  }
}
