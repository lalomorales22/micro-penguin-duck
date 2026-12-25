// A move: a short choreography anyone can read. It is a list of steps, and a
// step says "for this long, hold the sticks here, the head there, the beak so"
// or "do this skill". Nothing in a move reaches the servos directly: every
// step becomes the same commands the stock remote sends, so the neural
// policies stay in charge of balance — in the simulator and on the robot.
//
// Units are the ones people (and language models) think in: stick positions
// from -1 to 1, angles in degrees, height in millimetres.

import type { Mode } from "../robot/manifest.ts";
import { SOUNDS } from "../link/driver.ts";

export interface WalkSticks {
  /** Forward stick: 1 is full speed ahead, -1 full reverse. */
  forward?: number;
  /** Sidestep stick: 1 is full left. Ignored on wheels. */
  left?: number;
  /** Turn stick: 1 is full left (counter-clockwise). */
  turn?: number;
}

export interface HeadPose {
  /** Look left (+) or right (-), degrees. */
  yaw?: number;
  /** Look up (+) or down (-), degrees. */
  pitch?: number;
  /** Tilt the head toward the right shoulder (+) or the left (-), degrees. */
  tilt?: number;
  /** Stretch the neck forward (+) or pull it back (-), degrees. */
  neck?: number;
}

export interface BodyPose {
  /** Raise (+) or lower (-) the body, millimetres. */
  height?: number;
  /** Lean right (+) or left (-), degrees. */
  lean?: number;
  /** Bow forward (+) or lean back (-), degrees. */
  bow?: number;
}

export interface MoveStep {
  /** How long the step lasts. A skill step runs until the skill ends, then waits this long. */
  seconds: number;
  walk?: WalkSticks;
  head?: HeadPose;
  body?: BodyPose;
  /** Beak opening, 0 closed to 1 wide open. */
  beak?: number;
  /** A skill to run: sit, stand, kick_left, kick_right, ground_pick, crouch, or an installed one. */
  skill?: string;
  /** One of the robot's sounds, played as the step starts. */
  sound?: string;
  /** A few words for people reading the move. */
  note?: string;
}

export type MoveFootwear = "any" | "feet" | "wheels";

/** The two galleries every install has: the starter moves (read-only) and your own. */
export const STARTER_GALLERY = "starter";
export const MY_GALLERY = "mine";

export interface Move {
  id: string;
  name: string;
  description: string;
  /** Which duck it is for. A move made for feet will not run on skates, and the other way round. */
  footwear: MoveFootwear;
  steps: MoveStep[];
  tags: string[];
  /** The gallery it is filed under. */
  gallery: string;
  /** Who made it. */
  author: "you" | "ai" | "built-in";
  /** What was asked of the AI, when it wrote the move. */
  prompt?: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * Velocity asked for at full stick, per mode: the stock remote's ranges, except
 * that reverse on foot goes to the 0.4 m/s the walking policy is trained to
 * (the stock pad stops at 0.3, which the simulated duck will not start from).
 */
export const STICK_RANGE: Record<Mode, { forward: number; back: number; left: number; turn: number }> = {
  walk: { forward: 0.4, back: 0.4, left: 0.3, turn: 1.5 },
  roller: { forward: 0.6, back: 0.5, left: 0, turn: 0.3 },
};

/** How far each channel may go. Head and body limits are the ranges the walking policy was trained to follow. */
export const LIMITS = {
  seconds: [0.1, 30],
  head: { yaw: 150, pitch: 60, tilt: 17, neck: 60 },
  body: { height: [-25, 10], lean: 12, bow: 12 },
  steps: 60,
  totalSeconds: 180,
} as const;

/** Skills every duck has out of the box, and where they work. */
export const STOCK_SKILLS: readonly { name: string; label: string; modes: readonly Mode[]; about: string }[] = [
  { name: "sit", label: "Sit", modes: ["walk"], about: "Sits down and stays seated." },
  { name: "stand", label: "Stand", modes: ["walk"], about: "Stands up from the seat." },
  { name: "kick_left", label: "Kick left", modes: ["walk", "roller"], about: "A quick kick with the left foot." },
  { name: "kick_right", label: "Kick right", modes: ["walk", "roller"], about: "A quick kick with the right foot." },
  { name: "ground_pick", label: "Pick", modes: ["walk"], about: "Bows down to the floor and comes back up." },
  { name: "crouch", label: "Crouch", modes: ["roller"], about: "Crouches low on the skates and rises again." },
];

const DEG = Math.PI / 180;
const clamp = (x: number, lo: number, hi: number): number => (x < lo ? lo : x > hi ? hi : x);
const num = (x: unknown, fallback = 0): number => (typeof x === "number" && Number.isFinite(x) ? x : fallback);

/** The raw commands one step holds, in the robot's own units. */
export interface StepCommand {
  twist: [number, number, number];
  /** neck pitch, head pitch, head yaw, head roll — radians, the robot's signs. */
  head: [number, number, number, number];
  body: { z: number; roll: number; pitch: number } | null;
  mouth: number;
}

/** Turn a stick position into the velocity the robot is asked for. */
export function sticksToTwist(walk: WalkSticks | undefined, mode: Mode): [number, number, number] {
  const range = STICK_RANGE[mode];
  const f = clamp(num(walk?.forward), -1, 1);
  const l = clamp(num(walk?.left), -1, 1);
  const t = clamp(num(walk?.turn), -1, 1);
  return [f >= 0 ? f * range.forward : f * range.back, l * range.left, t * range.turn];
}

/**
 * On skates only the sticks and the beak are live. The stock remote sends no
 * head or body commands there — the skating policy was seen to lose its
 * balance a few seconds after one — so neither do we.
 */
export const ROLLER_HEAD_NOTE = "On wheels the head and body stay still: the skating policy can lose its balance when they move.";

export function stepCommand(step: MoveStep, mode: Mode): StepCommand {
  const h = step.head ?? {};
  const b = step.body;
  const skating = mode === "roller";
  return {
    twist: sticksToTwist(step.walk, mode),
    // The robot's own signs: head pitch and neck pitch grow downward, head roll toward the left ear.
    head: skating ? [0, 0, 0, 0] : [-num(h.neck) * DEG, -num(h.pitch) * DEG, num(h.yaw) * DEG, -num(h.tilt) * DEG],
    body: b && !skating ? { z: num(b.height) / 1000, roll: num(b.lean) * DEG, pitch: num(b.bow) * DEG } : null,
    mouth: clamp(num(step.beak), 0, 1),
  };
}

export function moveSeconds(move: Pick<Move, "steps">): number {
  return move.steps.reduce((sum, step) => sum + step.seconds, 0);
}

export class MoveError extends Error {}

const SKILL_NAME = /^[a-z][a-z0-9_]{0,31}$/;
const slug = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);

function tidy<T extends object>(source: unknown, keys: readonly (keyof T & string)[], bound: (key: string, value: number) => number): T | undefined {
  if (!source || typeof source !== "object") return undefined;
  const out: Record<string, number> = {};
  for (const key of keys) {
    const value = (source as Record<string, unknown>)[key];
    if (typeof value === "number" && Number.isFinite(value) && value !== 0) out[key] = Number(bound(key, value).toFixed(3));
  }
  return Object.keys(out).length ? (out as T) : undefined;
}

/**
 * Make anything shaped like a move safe to play: every number is brought into
 * range, unknown fields are dropped, and what cannot be repaired is refused
 * with a sentence a person can act on. Language models write moves too, so
 * nothing here trusts its input.
 */
export function sanitizeMove(input: unknown, defaults: Partial<Move> = {}): Move {
  if (!input || typeof input !== "object") throw new MoveError("That is not a move: expected an object with a name and steps.");
  const raw = input as Record<string, unknown>;
  const rawSteps = Array.isArray(raw.steps) ? raw.steps : null;
  if (!rawSteps || rawSteps.length === 0) throw new MoveError("A move needs at least one step.");
  if (rawSteps.length > LIMITS.steps) throw new MoveError(`A move can have at most ${LIMITS.steps} steps (this one has ${rawSteps.length}).`);

  const steps: MoveStep[] = [];
  for (const [index, item] of rawSteps.entries()) {
    if (!item || typeof item !== "object") throw new MoveError(`Step ${index + 1} is not an object.`);
    const s = item as Record<string, unknown>;
    const step: MoveStep = { seconds: 0 };
    const skill = typeof s.skill === "string" ? s.skill.trim().toLowerCase().replace(/[\s-]+/g, "_") : "";
    if (skill) {
      const name = skill === "sit_down" ? "sit" : skill === "stand_up" ? "stand" : skill === "pick" ? "ground_pick" : skill;
      if (!SKILL_NAME.test(name)) throw new MoveError(`Step ${index + 1}: "${String(s.skill)}" is not a skill name.`);
      step.skill = name;
      step.seconds = Number(clamp(num(s.seconds), 0, LIMITS.seconds[1]).toFixed(2));
    } else {
      step.seconds = Number(clamp(num(s.seconds, 1), LIMITS.seconds[0], LIMITS.seconds[1]).toFixed(2));
      const walk = tidy<WalkSticks>(s.walk, ["forward", "left", "turn"], (_, v) => clamp(v, -1, 1));
      if (walk) step.walk = walk;
    }
    const head = tidy<HeadPose>(s.head, ["yaw", "pitch", "tilt", "neck"], (key, v) => {
      const limit = LIMITS.head[key as keyof typeof LIMITS.head];
      return clamp(v, -limit, limit);
    });
    if (head) step.head = head;
    const body = tidy<BodyPose>(s.body, ["height", "lean", "bow"], (key, v) =>
      key === "height" ? clamp(v, LIMITS.body.height[0], LIMITS.body.height[1]) : clamp(v, -LIMITS.body.lean, LIMITS.body.lean));
    if (body && !step.walk && !step.skill) step.body = body;
    if (typeof s.beak === "number" && Number.isFinite(s.beak) && s.beak > 0) step.beak = Number(clamp(s.beak, 0, 1).toFixed(2));
    if (typeof s.sound === "string" && (SOUNDS as readonly string[]).includes(s.sound)) step.sound = s.sound;
    if (typeof s.note === "string" && s.note.trim()) step.note = s.note.trim().slice(0, 80);
    steps.push(step);
  }

  const total = moveSeconds({ steps });
  if (total > LIMITS.totalSeconds) throw new MoveError(`A move can last at most ${LIMITS.totalSeconds} seconds (this one adds up to ${Math.round(total)}).`);

  const name = (typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : defaults.name ?? "Untitled move").slice(0, 48);
  const footwear = raw.footwear === "feet" || raw.footwear === "wheels" || raw.footwear === "any" ? raw.footwear : defaults.footwear ?? "any";
  const now = new Date().toISOString();
  const tags = (Array.isArray(raw.tags) ? raw.tags : defaults.tags ?? [])
    .filter((t): t is string => typeof t === "string")
    .map((t) => t.trim().toLowerCase().slice(0, 20))
    .filter(Boolean)
    .slice(0, 6);
  const author = raw.author === "ai" || raw.author === "built-in" || raw.author === "you" ? raw.author : defaults.author ?? "you";
  const id = typeof raw.id === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(raw.id) ? raw.id : defaults.id ?? `${slug(name) || "move"}-${Math.random().toString(36).slice(2, 8)}`;
  const gallery = typeof raw.gallery === "string" && /^[a-z0-9][a-z0-9-]{0,39}$/.test(raw.gallery) ? raw.gallery : defaults.gallery ?? MY_GALLERY;
  const move: Move = {
    id,
    name,
    description: (typeof raw.description === "string" ? raw.description.trim() : defaults.description ?? "").slice(0, 240),
    footwear,
    steps,
    tags: [...new Set(tags)],
    gallery,
    author,
    createdAt: typeof raw.createdAt === "string" && !Number.isNaN(Date.parse(raw.createdAt)) ? raw.createdAt : defaults.createdAt ?? now,
    updatedAt: now,
  };
  const prompt = typeof raw.prompt === "string" ? raw.prompt : defaults.prompt;
  if (prompt) move.prompt = prompt.slice(0, 600);
  return move;
}

/** Why a move cannot run on a duck in this mode, or null when it can. */
export function modeProblem(move: Pick<Move, "footwear" | "steps">, mode: Mode): string | null {
  if (move.footwear === "feet" && mode === "roller") return "This move is for a duck on its feet — take the wheels off first.";
  if (move.footwear === "wheels" && mode === "walk") return "This move is for a duck on wheels — put the wheels on first.";
  for (const [index, step] of move.steps.entries()) {
    if (!step.skill) continue;
    const stock = STOCK_SKILLS.find((s) => s.name === step.skill);
    if (stock && !stock.modes.includes(mode)) {
      return `Step ${index + 1} uses "${stock.label}", which a duck ${mode === "roller" ? "on wheels" : "on its feet"} cannot do.`;
    }
  }
  return null;
}
