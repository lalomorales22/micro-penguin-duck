// The simulated duck, driven the way a real one is.

import type { SimDuck } from "../sim/duck.ts";
import type { DoResult, DriverStatus, DuckDriver } from "./driver.ts";

export class SimDriver implements DuckDriver {
  readonly duck: SimDuck;
  /** Sounds asked for, newest last: the simulator has no speaker, the view shows them instead. */
  readonly sounds: { tag: string; time: number }[] = [];
  #resting = false;

  constructor(duck: SimDuck) {
    this.duck = duck;
  }

  move(forward: number, left: number, turn: number): void {
    this.duck.brain.move(forward, left, turn);
  }

  head(neck: number, nod: number, yaw: number, tilt: number): void {
    this.duck.brain.head(neck, nod, yaw, tilt);
  }

  pose(body: { z: number; roll: number; pitch: number } | null): void {
    this.duck.brain.pose(body);
  }

  mouth(open: number): void {
    this.duck.brain.mouth(open);
  }

  do(name: string): Promise<DoResult> {
    return Promise.resolve(this.duck.brain.do(name));
  }

  sound(tag: string): void {
    this.sounds.push({ tag, time: this.duck.brain.time });
    if (this.sounds.length > 20) this.sounds.shift();
  }

  start(): void {
    this.#resting = false;
    this.duck.brain.enable(true);
  }

  rest(): void {
    const brain = this.duck.brain;
    const s = brain.state;
    if (s.mode === "walk" && s.enabled && s.homed && s.seat === "up" && !s.fallen && !s.limp) {
      const asked = brain.do("sit");
      if (asked.ok) {
        this.#resting = true;
        return;
      }
    }
    if (s.seat === "sitting_down") {
      this.#resting = true;
      return;
    }
    brain.relax();
  }

  relax(): void {
    this.#resting = false;
    this.duck.brain.relax();
  }

  /** Call once per control tick: finishes a `rest` once the duck is seated. */
  update(): void {
    if (!this.#resting) return;
    const s = this.duck.brain.state;
    if (s.seat === "seated" || s.fallen || s.limp || !s.enabled) {
      this.#resting = false;
      this.duck.brain.relax();
    }
  }

  status(): DriverStatus {
    const s = this.duck.brain.state;
    return {
      mode: s.mode,
      ready: s.enabled && s.homed && !s.limp && !s.parked,
      busy: s.busy || s.seat === "sitting_down" || s.seat === "rising",
      seat: s.seat,
      fallen: s.fallen || s.limp,
    };
  }
}
