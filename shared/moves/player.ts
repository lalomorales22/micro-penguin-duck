// Plays a move on any duck, one control tick at a time.

import type { DuckDriver } from "../link/driver.ts";
import { modeProblem, moveSeconds, stepCommand, type Move, type StepCommand } from "./schema.ts";

export interface PlayerProgress {
  moveId: string;
  name: string;
  /** Step being played, from 0. */
  step: number;
  steps: number;
  elapsed: number;
  total: number;
  done: boolean;
  /** Why it ended early, when it did. */
  stopped: string | null;
  warnings: string[];
}

/** A skill that has not finished after this long is given up on. */
const SKILL_TIMEOUT_S = 14;
/** The loop needs a tick or two before a skill shows as running. */
const SKILL_SETTLE_S = 0.12;
const FALL_GRACE_S = 0.3;

type Phase = "hold" | "asking" | "running" | "after";

export class MovePlayer {
  readonly move: Move;
  readonly warnings: string[] = [];

  readonly #driver: DuckDriver;
  #index = -1;
  #phase: Phase = "hold";
  #inStep = 0;
  #elapsed = 0;
  #command: StepCommand | null = null;
  #stopped: string | null = null;
  #done = false;
  #fallenFor = 0;
  #answer: { ok: boolean; reason?: string } | null = null;

  constructor(move: Move, driver: DuckDriver) {
    this.move = move;
    this.#driver = driver;
  }

  get done(): boolean {
    return this.#done;
  }

  /** The step being played, from 0 (-1 before the first tick). */
  get step(): number {
    return this.#index;
  }

  get progress(): PlayerProgress {
    return {
      moveId: this.move.id,
      name: this.move.name,
      step: Math.max(0, Math.min(this.#index, this.move.steps.length - 1)),
      steps: this.move.steps.length,
      elapsed: this.#elapsed,
      total: moveSeconds(this.move),
      done: this.#done,
      stopped: this.#stopped,
      warnings: this.warnings,
    };
  }

  /** Advance by `dt` seconds. Call once per control tick, before the robot's own. */
  tick(dt: number): void {
    if (this.#done) return;
    const driver = this.#driver;
    const status = driver.status();

    if (this.#index < 0) {
      const problem = modeProblem(this.move, status.mode);
      if (problem) return this.#finish(problem);
      if (!status.ready) return this.#finish("The duck is not ready — press Start and let it stand first.");
      this.#enter(0);
    }

    this.#fallenFor = status.fallen ? this.#fallenFor + dt : 0;
    if (this.#fallenFor > FALL_GRACE_S) return this.#finish(`The duck fell during step ${this.#index + 1}.`);

    const step = this.move.steps[this.#index];
    this.#elapsed += dt;
    this.#inStep += dt;

    if (this.#phase === "hold") {
      const c = this.#command!;
      driver.move(c.twist[0], c.twist[1], c.twist[2]);
      if (this.#inStep >= step.seconds) this.#next();
      return;
    }

    driver.move(0, 0, 0);
    if (this.#phase === "asking") {
      if (!this.#answer) {
        if (this.#inStep > SKILL_TIMEOUT_S) this.#skip(`Step ${this.#index + 1}: the duck never answered "${step.skill}".`);
        return;
      }
      if (!this.#answer.ok) return this.#skip(`Step ${this.#index + 1}: ${step.skill} was refused — ${this.#answer.reason}.`);
      this.#phase = "running";
      this.#inStep = 0;
      return;
    }
    if (this.#phase === "running") {
      const settled = step.skill === "sit" ? status.seat === "seated" : step.skill === "stand" ? status.seat === "up" : !status.busy;
      if (this.#inStep >= SKILL_SETTLE_S && settled) {
        this.#phase = "after";
        this.#inStep = 0;
      } else if (this.#inStep > SKILL_TIMEOUT_S) {
        this.#skip(`Step ${this.#index + 1}: "${step.skill}" did not finish.`);
      }
      return;
    }
    if (this.#inStep >= step.seconds) this.#next();
  }

  /** Stop now and leave the duck standing still with its head centred. */
  stop(reason = "Stopped."): void {
    if (!this.#done) this.#finish(reason);
  }

  #enter(index: number): void {
    const driver = this.#driver;
    const step = this.move.steps[index];
    this.#index = index;
    this.#inStep = 0;
    this.#answer = null;
    const c = stepCommand(step, driver.status().mode);
    this.#command = c;
    driver.head(c.head[0], c.head[1], c.head[2], c.head[3]);
    driver.pose(c.body);
    driver.mouth(c.mouth);
    if (step.sound) driver.sound(step.sound);
    if (step.skill) {
      this.#phase = "asking";
      driver.do(step.skill).then(
        (result) => {
          if (this.#index === index) this.#answer = result.ok ? { ok: true } : { ok: false, reason: result.reason };
        },
        (error: unknown) => {
          if (this.#index === index) this.#answer = { ok: false, reason: error instanceof Error ? error.message : String(error) };
        },
      );
    } else {
      this.#phase = "hold";
    }
  }

  #skip(warning: string): void {
    this.warnings.push(warning);
    this.#next();
  }

  #next(): void {
    if (this.#index + 1 >= this.move.steps.length) this.#finish(null);
    else this.#enter(this.#index + 1);
  }

  #finish(stopped: string | null): void {
    this.#done = true;
    this.#stopped = stopped;
    if (stopped) this.warnings.push(stopped);
    const driver = this.#driver;
    driver.move(0, 0, 0);
    driver.head(0, 0, 0, 0);
    driver.pose(null);
    driver.mouth(0);
  }
}
