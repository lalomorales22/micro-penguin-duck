// Noticing a fall, and getting through one.
//
// A port of the stock robot's own fall handling (microduck: duck-control/src/
// fall.rs, safety.rs and the limp-fall sequence in robotd/src/main.rs), so a
// simulated duck goes limp, lands and stands back up the way the real one
// will. Times are seconds; `gz` is projected-gravity z (-1 upright, 0 on its
// side).

export interface FallPredictorConfig {
  /** The robot must already be tilted past this before a prediction counts (-0.90 is about 26 degrees). */
  tiltZ: number;
  /** Where the extrapolated gravity z has to reach to count as a fall in progress. */
  predictedZ: number;
  /** How far ahead to extrapolate, seconds. */
  lookahead: number;
  /** How long the verdict must hold before it fires, seconds. */
  debounce: number;
  /** How long the robot must have stood before a fall can fire, seconds. */
  arm: number;
}

export const DEFAULT_FALL_PREDICTOR: FallPredictorConfig = {
  tiltZ: -0.9,
  predictedZ: -0.5,
  lookahead: 0.3,
  debounce: 0.06,
  arm: 0.2,
};

/** Rate of change of gravity z from the gyro: positive is tipping away from upright. */
export function gravityZRate(gyro: ArrayLike<number>, gravity: ArrayLike<number>): number {
  return -(gyro[0] * gravity[1] - gyro[1] * gravity[0]);
}

/** Sees a fall start, early enough to soften the landing. Fires once per fall. */
export class FallPredictor {
  readonly config: FallPredictorConfig;
  #fallingFor = 0;
  #uprightFor = 0;
  #armed = false;

  constructor(config: FallPredictorConfig = DEFAULT_FALL_PREDICTOR) {
    this.config = config;
  }

  observe(gyro: ArrayLike<number>, gravity: ArrayLike<number>, dt: number): boolean {
    const c = this.config;
    if (gravity[2] <= c.tiltZ) {
      this.#uprightFor += dt;
      if (this.#uprightFor >= c.arm - 1e-9) this.#armed = true;
    } else {
      this.#uprightFor = 0;
    }
    const rate = gravityZRate(gyro, gravity);
    const goingDown = gravity[2] > c.tiltZ && rate > 0 && gravity[2] + rate * c.lookahead > c.predictedZ;
    if (!goingDown || !this.#armed) {
      this.#fallingFor = 0;
      return false;
    }
    this.#fallingFor += dt;
    if (this.#fallingFor >= c.debounce - 1e-9) {
      this.#armed = false;
      this.#fallingFor = 0;
      return true;
    }
    return false;
  }

  reset(): void {
    this.#fallingFor = 0;
    this.#uprightFor = 0;
    this.#armed = false;
  }
}

/** "The robot is down": past the threshold for `debounce`; one upright sample clears it. A report, not a gate. */
export class FallVerdict {
  fallen = false;
  #downFor = 0;
  readonly threshold: number;
  readonly debounce: number;

  constructor(threshold = -0.5, debounce = 0.2) {
    this.threshold = threshold;
    this.debounce = debounce;
  }

  observe(gz: number, dt: number): boolean {
    if (gz > this.threshold) {
      this.#downFor += dt;
      if (this.#downFor >= this.debounce - 1e-9) this.fallen = true;
    } else {
      this.#downFor = 0;
      this.fallen = false;
    }
    return this.fallen;
  }

  reset(): void {
    this.fallen = false;
    this.#downFor = 0;
  }
}

/** Counts how long a condition has held without a break. */
export class HeldFor {
  seconds = 0;

  observe(holds: boolean, dt: number): number {
    this.seconds = holds ? this.seconds + dt : 0;
    return this.seconds;
  }

  reset(): void {
    this.seconds = 0;
  }
}

/** Watching the policy stand a robot up, for a stand-up that stalls half-way. */
export class StandUpWatch {
  retries = 0;
  #since: number;
  readonly #upright = new HeldFor();

  constructor(now: number) {
    this.#since = now;
  }

  /** The policy is not driving this tick: hold the clock at zero. */
  restart(now: number): void {
    this.#since = now;
    this.#upright.reset();
  }

  observe(gz: number, now: number, dt: number, uprightZ: number, held: number, timeout: number): "waiting" | "up" | "stuck" {
    if (this.#upright.observe(gz <= uprightZ, dt) >= held - 1e-9) return "up";
    return now - this.#since >= timeout - 1e-9 ? "stuck" : "waiting";
  }
}
