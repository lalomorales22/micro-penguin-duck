import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { BUILTIN_MOVES } from "../shared/moves/builtin.ts";
import { simulateMove } from "../shared/moves/rollout.ts";
import { LIMITS, MoveError, modeProblem, moveSeconds, sanitizeMove, stepCommand, sticksToTwist } from "../shared/moves/schema.ts";
import type { SimDuck } from "../shared/sim/duck.ts";
import { makeDuck } from "./helpers.ts";

describe("move files", () => {
  test("numbers are brought into range and junk is dropped", () => {
    const move = sanitizeMove({
      name: "  Wild one  ",
      footwear: "hoverboard",
      steps: [
        { seconds: 500, walk: { forward: 7, left: "x", turn: -3 }, head: { yaw: 400, pitch: -90, tilt: 50 }, beak: 4, sound: "explode", extra: 1 },
        { seconds: -2, body: { height: -80, lean: 40, bow: -40 } },
        { skill: "Sit Down", seconds: 0.5, walk: { forward: 1 } },
      ],
      tags: ["Dance", 3, "dance"],
    });
    assert.equal(move.name, "Wild one");
    assert.equal(move.footwear, "any");
    assert.deepEqual(move.steps[0], { seconds: 30, walk: { forward: 1, turn: -1 }, head: { yaw: 150, pitch: -60, tilt: 17 }, beak: 1 });
    assert.deepEqual(move.steps[1], { seconds: LIMITS.seconds[0], body: { height: -25, lean: 12, bow: -12 } });
    assert.deepEqual(move.steps[2], { seconds: 0.5, skill: "sit" });
    assert.deepEqual(move.tags, ["dance"]);
    assert.match(move.id, /^wild-one-[a-z0-9]+$/);
  });

  test("what cannot be repaired is refused in plain words", () => {
    assert.throws(() => sanitizeMove(null), MoveError);
    assert.throws(() => sanitizeMove({ name: "x", steps: [] }), /at least one step/);
    assert.throws(() => sanitizeMove({ steps: Array.from({ length: 61 }, () => ({ seconds: 1 })) }), /at most 60 steps/);
    assert.throws(() => sanitizeMove({ steps: Array.from({ length: 10 }, () => ({ seconds: 30 })) }), /at most 180 seconds/);
    assert.throws(() => sanitizeMove({ steps: [{ skill: "rm -rf /" }] }), /not a skill name/);
  });

  test("sticks become the stock remote's velocities, and wheels keep head and body still", () => {
    assert.deepEqual(sticksToTwist({ forward: 1, left: 1, turn: 1 }, "walk"), [0.4, 0.3, 1.5]);
    assert.deepEqual(sticksToTwist({ forward: -1, left: 1, turn: -1 }, "roller"), [-0.5, 0, -0.3]);
    const step = { seconds: 1, head: { yaw: 90, pitch: 30 }, body: { lean: 10 }, beak: 0.5 };
    const onFoot = stepCommand(step, "walk");
    assert.ok(Math.abs(onFoot.head[2] - Math.PI / 2) < 1e-9 && onFoot.head[1] < 0 && onFoot.body !== null);
    const skating = stepCommand(step, "roller");
    assert.deepEqual(skating.head, [0, 0, 0, 0]);
    assert.equal(skating.body, null);
    assert.equal(skating.mouth, 0.5);
  });

  test("a move says when it is for the other footwear", () => {
    const sit = sanitizeMove({ name: "sit", steps: [{ skill: "sit", seconds: 1 }] });
    assert.equal(modeProblem(sit, "walk"), null);
    assert.match(modeProblem(sit, "roller") ?? "", /cannot do/);
    assert.match(modeProblem({ ...sit, footwear: "wheels" }, "walk") ?? "", /put the wheels on/);
  });
});

describe("moves in the simulator", () => {
  let feet: SimDuck, wheels: SimDuck;
  before(async () => { [feet, wheels] = await Promise.all([makeDuck("feet"), makeDuck("wheels")]); });
  after(async () => { await Promise.all([feet.dispose(), wheels.dispose()]); });

  for (const move of BUILTIN_MOVES) {
    test(`starter move "${move.name}" plays to the end and stays upright`, async () => {
      assert.deepEqual(sanitizeMove(move, move).steps, move.steps, "a starter move must already be clean");
      for (const footwear of move.footwear === "any" ? (["feet", "wheels"] as const) : [move.footwear]) {
        for (const seed of [1, 2]) {
          const report = await simulateMove(footwear === "feet" ? feet : wheels, move, { seed });
          assert.equal(report.fell, false, `${footwear} seed ${seed}: fell`);
          assert.deepEqual(report.warnings, [], `${footwear} seed ${seed}`);
          assert.equal(report.ok, true);
          assert.equal(report.steps.length, move.steps.length);
          assert.ok(report.seconds >= moveSeconds(move) - 0.05);
        }
      }
    });
  }

  test("the report measures what the duck really did", async () => {
    const square = BUILTIN_MOVES.find((m) => m.id === "builtin-walk-square")!;
    const report = await simulateMove(feet, square, { seed: 1 });
    assert.ok(report.steps[0].forward > 0.3, `first side ${report.steps[0].forward} m`);
    assert.ok(report.steps[1].turned > 60 && report.steps[1].turned < 120, `first corner ${report.steps[1].turned}°`);
    assert.ok(report.end.turned > 300, `turned ${report.end.turned}° in all`);
    assert.ok(report.path.length > 150);
    const again = await simulateMove(feet, square, { seed: 1 });
    assert.deepEqual(again.end, report.end, "the same seed replays exactly");
  });

  test("sticks too gentle to start the gait are called out, and the wrong footwear stops the move", async () => {
    const gentle = sanitizeMove({ name: "tiptoe", steps: [{ seconds: 3, walk: { forward: 0.3 } }] });
    const report = await simulateMove(feet, gentle, { seed: 1 });
    assert.equal(report.fell, false);
    assert.match(report.warnings.join(" "), /too gentle/);
    const sit = sanitizeMove({ name: "sit", steps: [{ skill: "sit", seconds: 1 }] });
    const refused = await simulateMove(wheels, sit, { seed: 1 });
    assert.equal(refused.ok, false);
    assert.match(refused.warnings.join(" "), /on wheels cannot do/);
  });
});
