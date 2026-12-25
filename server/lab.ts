// The lab: a second, invisible duck per footwear that tries moves from start
// to finish, faster than real time, and reports what happened. It shares the
// process with the live stage and steps aside for it every few milliseconds.
import type { Footwear } from "../shared/robot/spec.ts";
import { simulateMove, type MoveReport } from "../shared/moves/rollout.ts";
import type { Move } from "../shared/moves/schema.ts";
import type { SimDuck } from "../shared/sim/duck.ts";
import { breathe, makeSimDuckWith, type BrainsFor } from "./engines.ts";

export class Lab {
  readonly #ducks = new Map<Footwear, Promise<SimDuck>>();
  readonly #brains: BrainsFor | undefined;
  #queue: Promise<unknown> = Promise.resolve();

  /** `brains` says which of your own networks the lab duck runs, so it measures what the stage shows. */
  constructor(brains?: BrainsFor) {
    this.#brains = brains;
  }

  #duck(footwear: Footwear): Promise<SimDuck> {
    let duck = this.#ducks.get(footwear);
    if (!duck) {
      duck = makeSimDuckWith(footwear, { seed: 1 }, this.#brains, () => undefined);
      this.#ducks.set(footwear, duck);
      duck.catch(() => this.#ducks.delete(footwear));
    }
    return duck;
  }

  /** Play a move on the lab duck. One at a time; the same move and seed always give the same report. */
  simulate(move: Move, footwear: Footwear, seed = 1): Promise<MoveReport> {
    const run = this.#queue.then(async () => {
      const duck = await this.#duck(footwear);
      // The live stage needs a turn every 20 ms, so the rollout steps aside every few ticks.
      return simulateMove(duck, move, { seed, breathe });
    });
    this.#queue = run.catch(() => undefined);
    return run;
  }

  /** The networks changed: the next rollout builds its duck again. */
  reload(): Promise<void> {
    const done = this.#queue.then(async () => {
      const old = [...this.#ducks.values()];
      this.#ducks.clear();
      for (const pending of old) await (await pending.catch(() => null))?.dispose();
    });
    this.#queue = done.catch(() => undefined);
    return done;
  }

  async dispose(): Promise<void> {
    await this.reload();
  }
}
