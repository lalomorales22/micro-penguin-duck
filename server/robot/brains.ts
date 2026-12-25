// Networks on the duck: saving a trained network where the robot can read it,
// and asking the robot to run it — as one of its jobs (walking, standing,
// sitting, the pick) or as a new one-shot skill.
//
// This goes through the robot's own calls (robot.loadPolicy, robot.setSkill),
// so the robot checks the file itself and writes the choice into its own
// settings: it lasts across restarts until it is taken off again here.
//
// No simulator and no ONNX runtime in this file: it is part of the copy of
// the app that runs on the duck.
import fs from "node:fs";
import path from "node:path";
import type { DuckLink } from "./link.ts";
import type { BrainResult, RobotBrains, RobotdDriver } from "./robotd.ts";

/** What a network is for: one of the control loop's jobs, or a skill of its own. */
export type BrainJob = "walk" | "stand" | "sitstand" | "groundPick" | "skill";

export interface BrainRequest {
  /** The file's name, as it will be kept on the duck. */
  file: string;
  job: BrainJob;
  /** For a skill: what the duck will call it. */
  name: string;
  /** For a skill: how long it runs, in seconds. */
  durationS: number | null;
  /** For a skill: how it runs besides its length. Absent: a one-shot on a zero command, from standing. */
  run?: SkillRun | null;
}

/** Everything about a skill's run besides its file, its name and its length (the robot's `SkillParams`). */
export interface SkillRun {
  /** The twist it is fed while it runs. */
  command: [number, number, number];
  /** The twist it is fed on the way back, and for how many seconds. */
  unwind: [number, number, number];
  unwindS: number;
  /** A request that arrives while it runs starts another when it ends. */
  chain: boolean;
  /** Its own output scale; null for the robot's. */
  actionScale: number | null;
  entryPose: "standing" | "seated";
}

const isTwist = (v: unknown): v is [number, number, number] =>
  Array.isArray(v) && v.length === 3 && v.every((x) => typeof x === "number" && Number.isFinite(x) && Math.abs(x) <= 10);

/**
 * A skill's run settings as the robot takes them (`robot.setSkill`), with only
 * what differs from the robot's defaults: it refuses fields it does not know,
 * and an older robot knows fewer.
 */
export function skillSettings(run: unknown): Record<string, unknown> {
  if (run === null || run === undefined) return {};
  const r = run as Partial<SkillRun>;
  if (typeof r !== "object") throw new BrainProblem("The skill's settings could not be read.");
  const out: Record<string, unknown> = {};
  if (r.command !== undefined) {
    if (!isTwist(r.command)) throw new BrainProblem("A skill's command is three numbers.");
    if (r.command.some((x) => x !== 0)) out.command = [...r.command];
  }
  if (r.unwindS !== undefined && r.unwindS !== 0) {
    if (!(typeof r.unwindS === "number" && r.unwindS > 0 && r.unwindS <= 10)) throw new BrainProblem("A skill is eased back for up to 10 seconds.");
    if (r.unwind !== undefined && !isTwist(r.unwind)) throw new BrainProblem("A skill's way back is three numbers.");
    out.unwind = [...(r.unwind ?? [0, 0, 0])];
    out.unwind_s = r.unwindS;
  }
  if (r.chain === true) out.chain = true;
  if (r.actionScale !== undefined && r.actionScale !== null) {
    if (!(typeof r.actionScale === "number" && r.actionScale > 0 && r.actionScale <= 2)) throw new BrainProblem("A skill's action scale is a number up to 2.");
    out.action_scale = r.actionScale;
  }
  if (r.entryPose === "seated") out.entry_pose = "seated";
  return out;
}

/** One of this app's networks on the duck, and what it is doing there. */
export interface DuckBrain {
  file: string;
  /** "walk", "stand", "sitstand", "ground_pick", "kick_left"… or null for a skill of its own. */
  slot: string | null;
  /** The skill's name, when it is one. */
  skill: string | null;
  error: string | null;
}

export interface DuckBrainsState {
  /** Whether a duck that can take networks is on stage; `why` says what to do when not. */
  ready: boolean;
  why: string;
  /** The networks this app put on the duck. */
  mine: DuckBrain[];
  /** Everything the duck says about its slots and skills. */
  robot: RobotBrains | null;
}

export class BrainProblem extends Error {}

/** The robot's name for each job's slot (duck-ipc-proto, `LoadPolicyParams.slot`). */
const WIRE_SLOT: Record<Exclude<BrainJob, "skill">, string> = { walk: "walk", stand: "stand", sitstand: "sitstand", groundPick: "ground_pick" };
/** Skills that are slots on the robot rather than table entries. */
const SLOT_SKILLS = new Set(["kick_left", "kick_right", "roulade"]);
const MAX_BYTES = 6 * 1024 * 1024;

const plainFile = (name: string): string | null => (/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}\.onnx$/.test(name) ? name : null);
const plainName = (name: string): string | null => (/^[a-z0-9][a-z0-9_-]{0,47}$/.test(name) ? name : null);

export class DuckBrains {
  readonly #link: DuckLink;
  readonly #dir: string;
  #queue: Promise<unknown> = Promise.resolve();

  /** `dir` is where the files are kept; the duck must be able to read it. */
  constructor(link: DuckLink, dir: string) {
    this.#link = link;
    this.#dir = path.resolve(dir);
  }

  /** The duck on stage, if it can take a file from this app. */
  #robot(): RobotdDriver {
    const robot = this.#link.robot;
    if (!robot) throw new BrainProblem(this.#link.onboard ? "The duck's control service is not answering yet. Try again in a moment." : "No duck is on stage. Put the practice duck on stage, or send to the app on your duck.");
    if (!this.#link.sharesDisk) throw new BrainProblem("This duck is reached through a forwarded control socket, so files saved here are not on the duck. Put the app on the duck (Flash now) and send from there.");
    return robot;
  }

  #inTurn<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(work);
    this.#queue = run.catch(() => undefined);
    return run;
  }

  /** What the duck is running, and which of it came from this app. */
  async state(): Promise<DuckBrainsState> {
    let robot: RobotdDriver;
    try {
      robot = this.#robot();
    } catch (error) {
      return { ready: false, why: (error as Error).message, mine: [], robot: null };
    }
    try {
      const brains = await robot.brains();
      return { ready: true, why: "", mine: this.#mine(brains), robot: brains };
    } catch (error) {
      return { ready: false, why: `The duck did not say what it is running: ${(error as Error).message}`, mine: [], robot: null };
    }
  }

  /** The entries whose file lives in this app's folder. */
  #mine(brains: RobotBrains): DuckBrain[] {
    const here = (file: string | null): file is string => file !== null && path.dirname(file) === this.#dir;
    return [
      ...brains.slots.filter((s) => s.overridden && here(s.path)).map((s) => ({ file: path.basename(s.path as string), slot: s.slot, skill: null, error: s.error })),
      ...brains.skills.filter((s) => s.overridden && here(s.path)).map((s) => ({ file: path.basename(s.path as string), slot: null, skill: s.name, error: s.error })),
    ];
  }

  /** Save a network on the duck's disk and ask the duck to run it. */
  install(request: BrainRequest, bytes: Uint8Array): Promise<{ result: BrainResult; state: DuckBrainsState }> {
    return this.#inTurn(async () => {
      const robot = this.#robot();
      const file = plainFile(request.file);
      if (!file) throw new BrainProblem("The network's file name must be plain letters, digits, dots and dashes, ending in .onnx.");
      if (bytes.length < 64) throw new BrainProblem("That file is empty.");
      if (bytes.length > MAX_BYTES) throw new BrainProblem("That file is larger than any Microduck network (6 MB at most).");
      let name = "";
      // Checked before anything is written: a setting the robot would refuse must not leave a file behind.
      const settings = request.job === "skill" ? skillSettings(request.run) : {};
      if (request.job === "skill") {
        name = plainName(request.name) ?? "";
        if (!name) throw new BrainProblem("A skill needs a name made of small letters and digits; - and _ are fine too.");
        if (!SLOT_SKILLS.has(name) && !(typeof request.durationS === "number" && request.durationS > 0 && request.durationS <= 60)) {
          throw new BrainProblem("A skill needs a length: how many seconds it runs, up to 60.");
        }
      } else if (!Object.hasOwn(WIRE_SLOT, request.job)) {
        throw new BrainProblem("That is not a job a network can do on the duck.");
      }

      // Written under a new name and moved into place, so the robot never reads half a file.
      fs.mkdirSync(this.#dir, { recursive: true, mode: 0o755 });
      const target = path.join(this.#dir, file);
      const temp = `${target}.${process.pid}.part`;
      fs.writeFileSync(temp, bytes, { mode: 0o644 });
      fs.renameSync(temp, target);

      const result = request.job !== "skill"
        ? await robot.loadPolicy(WIRE_SLOT[request.job], target)
        : SLOT_SKILLS.has(name)
          ? await robot.loadPolicy(name, target)
          : await robot.setSkill({ name, path: target, duration: request.durationS as number, ...settings });
      if (!result.ok) {
        // Refused: the duck is not using the file, so it does not stay — unless something else there still runs it.
        // A slot that fell back to the robot's own stays marked as asked-for until it is reset.
        if (request.job !== "skill") await robot.loadPolicy(WIRE_SLOT[request.job], null).catch(() => undefined);
        else if (SLOT_SKILLS.has(name)) await robot.loadPolicy(name, null).catch(() => undefined);
        const brains = await robot.brains().catch(() => null);
        if (!brains || !this.#mine(brains).some((b) => b.file === file)) fs.rmSync(target, { force: true });
      }
      return { result, state: await this.state() };
    });
  }

  /** Take one of this app's networks off the duck: the slot goes back to the duck's own, the skill goes away. */
  remove(what: { slot?: string; skill?: string }): Promise<{ result: BrainResult; state: DuckBrainsState }> {
    return this.#inTurn(async () => {
      const robot = this.#robot();
      const before = this.#mine(await robot.brains());
      const entry = before.find((b) => (what.slot ? b.slot === what.slot : b.skill === what.skill));
      if (!entry) throw new BrainProblem("That network is not one this app put on the duck.");
      const result = entry.slot ? await robot.loadPolicy(entry.slot, null) : await robot.removeSkill(entry.skill as string);
      if (result.ok) this.#sweep(this.#mine(await robot.brains()));
      return { result, state: await this.state() };
    });
  }

  /**
   * Give the duck back everything: every slot this app filled returns to the
   * duck's own network and every skill it added is removed. Used before the
   * app is taken off the duck, so nothing there points at a file that is gone.
   */
  releaseAll(): Promise<{ released: number; problems: string[] }> {
    return this.#inTurn(async () => {
      const robot = this.#robot();
      const mine = this.#mine(await robot.brains());
      const problems: string[] = [];
      for (const entry of mine) {
        const result = entry.slot ? await robot.loadPolicy(entry.slot, null) : await robot.removeSkill(entry.skill as string);
        if (!result.ok) problems.push(`${entry.slot ?? entry.skill}: ${result.reason}`);
      }
      this.#sweep(this.#mine(await robot.brains()));
      return { released: mine.length - problems.length, problems };
    });
  }

  /** Delete the files nothing on the duck runs any more. */
  #sweep(still: DuckBrain[]): void {
    let names: string[];
    try {
      names = fs.readdirSync(this.#dir);
    } catch {
      return;
    }
    const used = new Set(still.map((b) => b.file));
    for (const name of names) if (name.endsWith(".onnx") && !used.has(name)) fs.rmSync(path.join(this.#dir, name), { force: true });
  }
}
