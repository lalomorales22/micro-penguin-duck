// The coach: a move practised in the simulator until it does what was asked.
//
// This is reinforcement learning in its plainest form. The walking network
// keeps the duck on its feet; what is learned here is the choreography on top
// of it — how long each step lasts and where the sticks sit. The coach tries a
// handful of variations of the move on the simulated duck, scores each by how
// far it ended from the goal, keeps the best few and tries again around them
// (the cross-entropy method). Twelve rounds of that usually turn "roughly a
// square" into a square that closes.
//
// Every try is a full physics rollout with the real policies, sensor noise
// and servo lag, on two different seeds, so a result that only worked by luck
// scores badly.
import { EventEmitter } from "node:events";
import type { MoveReport } from "../shared/moves/rollout.ts";
import { LIMITS, moveSeconds, sanitizeMove, type Move, type MoveStep } from "../shared/moves/schema.ts";
import type { Footwear } from "../shared/robot/spec.ts";
import type { Lab } from "./lab.ts";

/** Where the move should end, measured from where it began: metres ahead, metres to the left, degrees turned (left positive, whole turns count). */
export interface Goal {
  forward: number;
  left: number;
  turned: number;
}

export interface Score {
  /** One number, lower is better: centimetres off, plus a third of a point per degree off, plus a heavy penalty for falling. */
  miss: number;
  offCm: number;
  offDeg: number;
  fell: boolean;
}

export interface PracticeState {
  id: string;
  moveName: string;
  footwear: Footwear;
  goal: Goal;
  running: boolean;
  round: number;
  rounds: number;
  /** Simulated tries so far, and the seconds of duck time they add up to. */
  tries: number;
  practised: number;
  /** How the move did before any practice. */
  before: { score: Score; report: MoveReport };
  /** The best version found so far. */
  best: { score: Score; report: MoveReport; move: Move };
  /** One entry per round: the best version's miss so far (and its two parts), and the average miss of that round's tries. */
  history: { round: number; best: number; mean: number; offCm: number; offDeg: number }[];
  /** The best version played twice more with different luck, once practice is over: the honest result. */
  checked: Score | null;
  ended: null | "reached" | "finished" | "stopped" | "failed";
  note: string;
}

export class CoachError extends Error {}

/** Good enough to stop early: within about two centimetres and a few degrees. */
const REACHED = 3;
/** Every try is played with two different rolls of the dice (servo lag, sensor noise)… */
const SEEDS = [1, 2] as const;
/** …and the winner is played with two more that practice never saw. */
const CHECK_SEEDS = [11, 12] as const;
const POPULATION = 8;
const ELITES = 3;

const clamp = (x: number, lo: number, hi: number): number => (x < lo ? lo : x > hi ? hi : x);

export function scoreOf(report: MoveReport, goal: Goal): Score {
  const offCm = Math.hypot(report.end.forward - goal.forward, report.end.left - goal.left) * 100;
  const offDeg = Math.abs(report.end.turned - goal.turned);
  const trouble = (report.fell ? 200 : 0) + (report.ok ? 0 : 40);
  return { miss: offCm + offDeg / 3 + trouble, offCm, offDeg, fell: report.fell };
}

/** One number the coach may change: which step, which field, and how far it may go. */
interface Knob {
  step: number;
  field: "seconds" | "turn";
  lo: number;
  hi: number;
  /** How boldly to vary it at first. */
  spread: number;
}

/**
 * What the coach may tune in a move: how long every walking step lasts, and
 * on steps that walk forward or back, a small steering trim — which is how a
 * duck that drifts to the right learns to hold a line. The sticks that do the
 * driving are left alone: anything gentler than a firm push does not start
 * the gait, so there is nothing useful to learn there.
 */
export function knobsFor(move: Pick<Move, "steps">): { knobs: Knob[]; start: number[] } {
  const knobs: Knob[] = [];
  const start: number[] = [];
  move.steps.forEach((step, index) => {
    if (step.skill || !step.walk) return;
    const forward = step.walk.forward ?? 0, left = step.walk.left ?? 0, turn = step.walk.turn ?? 0;
    if (Math.max(Math.abs(forward), Math.abs(left), Math.abs(turn)) < 0.05) return;
    knobs.push({ step: index, field: "seconds", lo: Math.max(0.3, step.seconds * 0.4), hi: Math.min(LIMITS.seconds[1], step.seconds * 2.2 + 0.5), spread: Math.max(0.12, step.seconds * 0.1) });
    start.push(step.seconds);
    if (Math.abs(forward) >= 0.5 && Math.abs(turn) < 0.5) {
      knobs.push({ step: index, field: "turn", lo: -0.45, hi: 0.45, spread: 0.1 });
      start.push(turn);
    }
  });
  return { knobs, start };
}

/** The move with the coach's numbers written into it. */
export function withKnobs(move: Move, knobs: readonly Knob[], values: readonly number[]): Move {
  const steps: MoveStep[] = move.steps.map((step) => ({ ...step, walk: step.walk ? { ...step.walk } : undefined }));
  knobs.forEach((knob, i) => {
    const step = steps[knob.step];
    const value = clamp(values[i], knob.lo, knob.hi);
    if (knob.field === "seconds") step.seconds = Number(value.toFixed(2));
    else if (step.walk) step.walk[knob.field] = Math.abs(value) < 0.02 ? 0 : Number(value.toFixed(2));
  });
  return { ...move, steps };
}

/** A normally distributed number (Box–Muller). */
function gaussian(random: () => number): number {
  let u = 0;
  while (u === 0) u = random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * random());
}

export class Coach extends EventEmitter<{ progress: [state: PracticeState] }> {
  readonly #lab: Lab;
  #state: PracticeState | null = null;
  #stop = false;
  #count = 0;

  constructor(lab: Lab) {
    super();
    this.#lab = lab;
  }

  state(): PracticeState | null {
    return this.#state;
  }

  stop(): void {
    if (this.#state?.running) this.#stop = true;
  }

  /** Begin practising. Answers as soon as the move's starting score is known; progress follows as events. */
  async start(input: { move: Move; footwear: Footwear; goal: Goal; rounds?: number }): Promise<PracticeState> {
    if (this.#state?.running) throw new CoachError("The duck is already practising a move. Stop that first.");
    const footwear = input.footwear;
    const goal: Goal = {
      forward: clamp(Number(input.goal.forward) || 0, -5, 5),
      left: clamp(Number(input.goal.left) || 0, -5, 5),
      turned: clamp(Number(input.goal.turned) || 0, -1440, 1440),
    };
    const base = sanitizeMove(input.move, { footwear });
    if (base.footwear !== "any" && base.footwear !== footwear) throw new CoachError(`“${base.name}” is a move for ${base.footwear}, and the practice duck is on ${footwear}.`);
    const { knobs, start } = knobsFor(base);
    if (knobs.length === 0) throw new CoachError("This move has no walking in it, so there is nothing for practice to adjust. Practice tunes how long the duck walks and turns.");
    const rounds = clamp(Math.round(input.rounds ?? 12), 1, 30);

    const first = await this.#try(base, footwear, goal);
    const state: PracticeState = {
      id: `practice-${Date.now().toString(36)}-${++this.#count}`,
      moveName: base.name,
      footwear,
      goal,
      running: true,
      round: 0,
      rounds,
      tries: SEEDS.length,
      practised: first.seconds,
      before: { score: first.score, report: first.report },
      best: { score: first.score, report: first.report, move: base },
      history: [{ round: 0, best: first.score.miss, mean: first.score.miss, offCm: first.score.offCm, offDeg: first.score.offDeg }],
      checked: null,
      ended: null,
      note: "",
    };
    this.#state = state;
    this.#stop = false;
    this.emit("progress", state);
    void this.#run(state, base, knobs, start).catch((error: Error) => {
      state.running = false;
      state.ended = "failed";
      state.note = `Practice stopped: ${error.message}`;
      this.emit("progress", state);
    });
    return state;
  }

  /** Play one version on every seed and average what happened. */
  async #try(move: Move, footwear: Footwear, goal: Goal, seeds: readonly number[] = SEEDS): Promise<{ score: Score; report: MoveReport; seconds: number }> {
    let miss = 0, offCm = 0, offDeg = 0, fell = false, seconds = 0;
    let shown: MoveReport | null = null;
    for (const seed of seeds) {
      const report = await this.#lab.simulate(move, footwear, seed);
      const score = scoreOf(report, goal);
      miss += score.miss;
      offCm += score.offCm;
      offDeg += score.offDeg;
      fell ||= score.fell;
      seconds += report.seconds;
      shown ??= report;
    }
    const n = seeds.length;
    return { score: { miss: miss / n, offCm: offCm / n, offDeg: offDeg / n, fell }, report: shown as MoveReport, seconds };
  }

  async #run(state: PracticeState, base: Move, knobs: Knob[], start: number[]): Promise<void> {
    let mean = [...start];
    let spread = knobs.map((k) => k.spread);
    const floor = knobs.map((k) => k.spread * 0.15);
    // The best version ever tried stays in the running, so a lucky round is never thrown away.
    let champion: { values: number[]; miss: number } = { values: [...start], miss: state.best.score.miss };

    for (let round = 1; round <= state.rounds; round++) {
      if (this.#stop || state.best.score.miss <= REACHED) break;
      const tried: { values: number[]; miss: number }[] = [];
      for (let i = 0; i < POPULATION; i++) {
        if (this.#stop) break;
        const values = mean.map((m, k) => clamp(m + gaussian(Math.random) * spread[k], knobs[k].lo, knobs[k].hi));
        const candidate = withKnobs(base, knobs, values);
        if (moveSeconds(candidate) > LIMITS.totalSeconds) continue;
        const result = await this.#try(candidate, state.footwear, state.goal);
        state.tries += SEEDS.length;
        state.practised += result.seconds;
        tried.push({ values, miss: result.score.miss });
        if (result.score.miss < state.best.score.miss) {
          state.best = { score: result.score, report: result.report, move: candidate };
          champion = { values, miss: result.score.miss };
          this.emit("progress", state);
        }
      }
      if (tried.length === 0) break;
      const elites = [...tried, champion].sort((a, b) => a.miss - b.miss).slice(0, ELITES);
      // Move toward the best tries, and narrow the search as they agree — but never to nothing.
      mean = mean.map((_, k) => elites.reduce((sum, e) => sum + e.values[k], 0) / elites.length);
      spread = spread.map((old, k) => {
        const variance = elites.reduce((sum, e) => sum + (e.values[k] - mean[k]) ** 2, 0) / elites.length;
        return Math.max(floor[k], 0.5 * Math.sqrt(variance) + 0.45 * old);
      });
      state.round = round;
      const { miss, offCm, offDeg } = state.best.score;
      state.history.push({ round, best: miss, mean: tried.reduce((sum, t) => sum + t.miss, 0) / tried.length, offCm, offDeg });
      this.emit("progress", state);
    }

    const better = state.before.score.miss - state.best.score.miss;
    if (better >= 0.5) state.checked = (await this.#try(state.best.move, state.footwear, state.goal, CHECK_SEEDS)).score;
    state.running = false;
    state.ended = this.#stop ? "stopped" : state.best.score.miss <= REACHED ? "reached" : "finished";
    state.note =
      state.ended === "reached"
        ? "On target."
        : better < 0.5
          ? "Practice did not find a better version. The move may already be as close as this duck gets, or the goal needs different steps."
          : state.ended === "stopped"
            ? "Stopped. The best version so far is kept below."
            : "That is as close as it got in this session. Practise again from the best version to push further.";
    this.emit("progress", state);
  }
}
