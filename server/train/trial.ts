// Trying a network in the simulator on its way onto the shelf.
//
// A network that loads is not yet a network that works: one trained for a
// rope, a ramp or another duck loads just the same. So every network you add
// is run on a simulated duck of its own, the way it would be used (a skill is
// pressed, a gait is driven at full stick, a sit-stand sits and stands), and
// what happened is written on its card in a sentence.
//
// The try-out is a rehearsal on flat ground with the stock tuning. It says
// what the simulator saw, never what a real duck will do.

import { STICK_RANGE } from "../../shared/moves/schema.ts";
import type { Mode } from "../../shared/robot/manifest.ts";
import { CTRL_DT, type Footwear } from "../../shared/robot/spec.ts";
import type { InstalledSkill } from "../../shared/runtime/policyset.ts";
import type { SimDuck } from "../../shared/sim/duck.ts";
import { makeSimDuck } from "../engines.ts";
import type { PolicyInfo, Trial } from "./policies.ts";

/** A network of yours, as the shelf hands it over (PolicyShelf.installable). */
export interface Candidate {
  info: PolicyInfo;
  /** How it runs as a skill pressed by name; null for a network that does one of the loop's jobs. */
  skill: InstalledSkill | null;
  bytes: Uint8Array;
}

export interface TrialOptions {
  /** Called every few ticks, so a server can keep its live stage going. */
  breathe?: () => Promise<void>;
  /** How many times a skill is pressed, each from a different seed. Long skills get fewer. */
  runs?: number;
}

/** Simulated seconds a whole try-out may take: three presses of a ten-second skill fit. */
const BUDGET_S = 60;
const SETTLE_S = 1.5;
/** After a skill hands back: long enough for a stumble to become a fall, or a fall to be got up from. */
const AFTER_S = 3;
const WALK = { seconds: 5, stopSeconds: 2 } as const;
/** Slower than this over the whole run is not going anywhere. */
const CRAWL = 0.03;

const footwearOf = (mode: Mode | null): Footwear => (mode === "roller" ? "wheels" : "feet");
const degrees = (radians: number): number => Math.round((radians * 180) / Math.PI);
const cm = (metres: number): number => Math.round(metres * 100);
const times = (n: number): string => (n === 1 ? "once" : n === 2 ? "twice" : `${n} times`);
const down = (duck: SimDuck): boolean => {
  const state = duck.brain.state;
  return state.fallen || state.limp || state.parked;
};

async function run(duck: SimDuck, seconds: number, options: TrialOptions, each?: () => void): Promise<void> {
  const ticks = Math.round(seconds / CTRL_DT);
  for (let k = 0; k < ticks; k++) {
    each?.();
    await duck.tick();
    if (options.breathe && k % 10 === 9) await options.breathe();
  }
}

const trial = (went: Trial["went"], text: string): Trial => ({ at: new Date().toISOString(), went, text });

/** Try one of your networks the way it would be used, and say what happened. Never throws. */
export async function tryOut(candidate: Candidate, options: TrialOptions = {}): Promise<Trial> {
  try {
    const { info } = candidate;
    if (info.slot === "skill") return await trySkill(candidate, options);
    if (info.slot === "walk") return await tryWalk(candidate, options);
    if (info.slot === "sitstand") return await trySitStand(candidate, options);
    if (info.slot === "groundPick") return await tryPick(candidate, options);
    return trial("untried", "Not tried: getting back up can only be tried after a fall.");
  } catch (error) {
    return trial("untried", `It could not be tried in the simulator: ${(error as Error).message}.`);
  }
}

/** A skill: press it a few times, and see how each press ends. */
async function trySkill(candidate: Candidate, options: TrialOptions): Promise<Trial> {
  const { info, skill } = candidate;
  if (!skill || !info.run || !info.durationS) return trial("untried", "Not tried: it has no length, so it cannot be run as a skill.");
  const seconds = info.durationS + info.run.unwindS;
  const runs = Math.max(1, Math.min(options.runs ?? 3, Math.floor(BUDGET_S / (SETTLE_S + seconds + AFTER_S))));
  const seated = info.run.entryPose === "seated";
  const duck = await makeSimDuck(footwearOf(info.mode), { skills: [skill], seed: 1 });
  try {
    let clean = 0, recovered = 0, travel = 0, went = 0;
    for (let seed = 1; seed <= runs; seed++) {
      duck.reset({}, seed);
      await run(duck, SETTLE_S, options);
      if (seated) {
        const sat = duck.brain.do("sit");
        if (!sat.ok) return trial("untried", `Not tried: it starts from the seat, and the simulated duck would not sit down (${sat.reason}).`);
        for (let waited = 0; waited < 8 && duck.brain.controller.seat() !== "seated"; waited += 0.5) await run(duck, 0.5, options);
      }
      const start = duck.pose();
      const home = Float64Array.from(duck.body.position);
      const pressed = duck.brain.do(info.name);
      if (!pressed.ok) return trial("untried", `Not tried: the simulated duck would not start it (${pressed.reason}).`);
      let over = false, downAfter = false;
      await run(duck, seconds + AFTER_S, options, () => {
        // The loop is busy from the press until the skill, and its way back, are over.
        if (!duck.brain.controller.busy()) over = true;
        if (over && down(duck)) downAfter = true;
        if (!over) for (let j = 0; j < home.length; j++) travel = Math.max(travel, Math.abs(duck.body.position[j] - home[j]));
      });
      const end = duck.pose();
      went = Math.max(went, Math.hypot(end.x - start.x, end.y - start.y));
      const posture = duck.body.posture().posture;
      const up = !down(duck) && (seated ? posture !== "lying" : posture === "standing");
      if (up && !downAfter) clean++;
      else if (up) recovered++;
    }
    const lost = runs - clean - recovered;
    const ending = seated ? "upright" : "on its feet";
    const tried = runs === 1 ? "Tried once in the simulator" : `Tried ${times(runs)} in the simulator`;
    const how: string[] = [];
    if (clean === runs) how.push(runs === 1 ? `it ended ${ending}` : `it ended ${ending} every time`);
    else {
      if (clean) how.push(`it ended ${ending} ${times(clean)}`);
      if (recovered) how.push(`${clean ? "" : "it "}fell and got back up ${times(recovered)}`);
      if (lost) how.push(`${clean || recovered ? "" : "it "}ended on the floor ${times(lost)}`);
    }
    const still = degrees(travel) < 10 && went < 0.02;
    const moved = still
      ? `It hardly moved: no joint turned more than ${degrees(travel)}°.`
      : `Its joints turned up to ${degrees(travel)}°${went >= 0.03 ? `, and it ended up to ${cm(went)} cm from where it began` : ""}.`;
    return trial(clean === runs && !still ? "good" : "poor", `${tried}: ${how.join(", ").replace(/, ([^,]*)$/, " and $1")}. ${moved}`);
  } finally {
    await duck.dispose();
  }
}

/**
 * A gait: stand, go forward, stop. It is asked for what the stick on Play asks
 * at full push, because that is how it will be driven: each duck's networks
 * answer to their own range of speeds (the official skates do not start below
 * about half of theirs). One that falls at full stick is tried once more at
 * half, so a gait that only wants a gentler hand is told from one that cannot
 * stand on a flat floor at all.
 */
async function tryWalk(candidate: Candidate, options: TrialOptions): Promise<Trial> {
  const { info, bytes } = candidate;
  const footwear = footwearOf(info.mode);
  const full = STICK_RANGE[footwear === "wheels" ? "roller" : "walk"].forward;
  const feet = footwear === "wheels" ? "wheels" : "feet";
  const duck = await makeSimDuck(footwear, { overrides: { walk: bytes }, seed: 1 });
  try {
    /** Metres a second it made ahead, or where it fell. */
    const go = async (speed: number, seed: number): Promise<number | "fell standing" | "fell"> => {
      duck.reset({}, seed);
      let fell = false;
      const watch = (): void => {
        if (down(duck)) fell = true;
      };
      await run(duck, SETTLE_S, options, watch);
      if (fell) return "fell standing";
      const start = duck.pose();
      await run(duck, WALK.seconds, options, () => {
        duck.brain.move(speed, 0, 0);
        watch();
      });
      const mid = duck.pose();
      await run(duck, WALK.stopSeconds, options, () => {
        duck.brain.move(0, 0, 0);
        watch();
      });
      if (fell) return "fell";
      return ((mid.x - start.x) * Math.cos(start.yaw) + (mid.y - start.y) * Math.sin(start.yaw)) / WALK.seconds;
    };

    const first = await go(full, 1);
    if (first === "fell standing") return trial("poor", "Tried in the simulator: it fell over while standing still, before it was asked to move.");
    const asked = `Tried in the simulator at full stick (${full} m/s ahead) for ${WALK.seconds} seconds`;
    if (first === "fell") {
      const half = await go(full / 2, 2);
      return typeof half === "number" && half >= CRAWL
        ? trial("poor", `${asked}: it fell over. At half stick it went ${half.toFixed(2)} m/s and stayed on its ${feet}, so go easy on the stick.`)
        : trial("poor", `${asked}: it fell over. It may be made for a course or a prop the simulator's flat floor does not have.`);
    }
    if (Math.abs(first) < CRAWL) return trial("poor", `${asked}: it stayed on its ${feet} but did not go anywhere.`);
    const went = first < 0 ? `it went backwards at ${Math.abs(first).toFixed(2)} m/s` : `it went ${first.toFixed(2)} m/s`;
    return trial(first > 0 ? "good" : "poor", `${asked}: ${went} and stayed on its ${feet}.`);
  } finally {
    await duck.dispose();
  }
}

/** A sit-stand: sit down, stand back up. */
async function trySitStand(candidate: Candidate, options: TrialOptions): Promise<Trial> {
  const { info, bytes } = candidate;
  if (info.mode === "roller") return trial("untried", "Not tried: a duck on wheels does not sit down in this app.");
  const duck = await makeSimDuck("feet", { overrides: { sitstand: bytes }, seed: 1 });
  try {
    await run(duck, SETTLE_S, options);
    const sat = duck.brain.do("sit");
    if (!sat.ok) return trial("untried", `Not tried: the simulated duck would not sit down (${sat.reason}).`);
    await run(duck, 5, options);
    if (duck.body.posture().posture === "lying") return trial("poor", "Tried in the simulator: it fell over while sitting down.");
    if (duck.brain.controller.seat() !== "seated") return trial("poor", "Tried in the simulator: it did not get down onto the seat in five seconds.");
    const rose = duck.brain.do("stand");
    if (!rose.ok) return trial("poor", `Tried in the simulator: it sat down, and then would not stand up (${rose.reason}).`);
    await run(duck, 5, options);
    const up = !down(duck) && duck.body.posture().posture === "standing";
    return up ? trial("good", "Tried in the simulator: it sat down and stood back up.") : trial("poor", "Tried in the simulator: it sat down, but did not get back onto its feet.");
  } finally {
    await duck.dispose();
  }
}

/** A pick: bow down, come back up. */
async function tryPick(candidate: Candidate, options: TrialOptions): Promise<Trial> {
  const { info, bytes } = candidate;
  const footwear = footwearOf(info.mode);
  const duck = await makeSimDuck(footwear, { overrides: { groundPick: bytes }, seed: 1 });
  try {
    await run(duck, SETTLE_S, options);
    const start = duck.pose();
    const pressed = duck.brain.do("ground_pick");
    if (!pressed.ok) return trial("untried", `Not tried: the simulated duck would not start it (${pressed.reason}).`);
    let lean = 0, low = 1;
    await run(duck, 6, options, () => {
      const p = duck.pose();
      lean = Math.max(lean, Math.abs(p.pitch - start.pitch), Math.abs(p.roll - start.roll));
      low = Math.min(low, duck.body.posture().heightRatio);
    });
    const up = !down(duck) && duck.body.posture().posture === "standing";
    const what = footwear === "wheels"
      ? `it sank to ${Math.round(low * 100)} % of its height`
      : `it leaned ${degrees(lean)}°`;
    if (!up) return trial("poor", `Tried in the simulator: ${what} and did not come back up.`);
    const little = footwear === "wheels" ? low > 0.9 : degrees(lean) < 10;
    return trial(little ? "poor" : "good", `Tried in the simulator: ${what} and came back up${little ? ", which is hardly a bow" : ""}.`);
  } finally {
    await duck.dispose();
  }
}
