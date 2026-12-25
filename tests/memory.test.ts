// Networks with a memory (an LSTM that carries two states from one step to
// the next), as mjlab exports them and as the robot runs them: pollen-robotics/
// microduck docs/recurrent-policies.md. The sample networks are tiny real
// LSTMs with fixed weights, written by tests/fixtures/make_networks.py.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { Controller, HOME, type Networks, type SkillDef } from "../shared/runtime/controller.ts";
import { newCommand, type Sensors } from "../shared/runtime/obs.ts";
import { loadPolicy, PolicyError, type Policy } from "../shared/runtime/policy.ts";
import { PUBLIC_DIR } from "../shared/sim/node.ts";
import { ORT } from "./helpers.ts";

const sample = (name: string): Uint8Array => new Uint8Array(fs.readFileSync(path.join(import.meta.dirname, "fixtures/networks", `${name}.onnx`)));
const official = (file: string): Uint8Array => new Uint8Array(fs.readFileSync(path.join(PUBLIC_DIR, "policies/official", file)));

/** A fixed, non-zero observation, so the weights have something to work on. */
const observation = (width: number): Float32Array => Float32Array.from({ length: width }, (_, i) => Math.sin(i + 1) * 0.5);
const copy = (action: Float32Array): number[] => Array.from(action);

describe("a network with a memory", () => {
  test("loads, and says how large its memory is", async () => {
    const legacy = await loadPolicy(ORT, sample("memory"));
    const mouth = await loadPolicy(ORT, sample("memory_mouth"));
    try {
      assert.equal(legacy.layout.name, "legacy");
      assert.deepEqual(legacy.memory, { layers: 1, hidden: 2 });
      assert.equal(mouth.layout.name, "mouth-v1");
      assert.deepEqual(mouth.memory, { layers: 1, hidden: 3 });
      assert.equal((await mouth.run(observation(65))).length, 15);
    } finally {
      await legacy.dispose();
      await mouth.dispose();
    }
  });

  test("an ordinary network has none, and nothing to forget", async () => {
    const kick = await loadPolicy(ORT, official("ball_kick_left.onnx"));
    try {
      assert.equal(kick.memory, null);
      assert.equal(kick.reset, undefined);
      const obs = observation(61);
      assert.deepEqual(copy(await kick.run(obs)), copy(await kick.run(obs)));
    } finally {
      await kick.dispose();
    }
  });

  test("what it remembers carries from one step to the next, and reset starts over", async () => {
    const policy = await loadPolicy(ORT, sample("memory"));
    try {
      const obs = observation(61);
      const first = copy(await policy.run(obs));
      const second = copy(await policy.run(obs));
      const third = copy(await policy.run(obs));
      // The same observation, three different answers: the only thing that changed is the memory.
      assert.notDeepEqual(second, first);
      assert.notDeepEqual(third, second);

      policy.reset?.();
      assert.deepEqual(copy(await policy.run(obs)), first);
      assert.deepEqual(copy(await policy.run(obs)), second);
      assert.deepEqual(copy(await policy.run(obs)), third);
    } finally {
      await policy.dispose();
    }
  });

  test("loading leaves nothing behind: the first step starts from an empty memory", async () => {
    // Loading probes the network with two widths; none of that may count as a step.
    const a = await loadPolicy(ORT, sample("memory"));
    const b = await loadPolicy(ORT, sample("memory"));
    try {
      const obs = observation(61);
      const first = copy(await a.run(obs));
      b.reset?.();
      assert.deepEqual(copy(await b.run(obs)), first);
    } finally {
      await a.dispose();
      await b.dispose();
    }
  });

  test("an export that leaves the batch size open is the same network", async () => {
    const fixed = await loadPolicy(ORT, sample("memory"));
    const open = await loadPolicy(ORT, sample("memory_open_batch"));
    try {
      const obs = observation(61);
      assert.deepEqual(open.memory, fixed.memory);
      assert.deepEqual(copy(await open.run(obs)), copy(await fixed.run(obs)));
      assert.deepEqual(copy(await open.run(obs)), copy(await fixed.run(obs)));
    } finally {
      await fixed.dispose();
      await open.dispose();
    }
  });

  test("a step that fails is not remembered, and neither is what led up to it", async () => {
    const policy = await loadPolicy(ORT, sample("memory"));
    try {
      const obs = observation(61);
      const first = copy(await policy.run(obs));
      await policy.run(obs);
      await assert.rejects(policy.run(new Float32Array(60)), PolicyError);
      // The wrong-sized observation never reached the network, yet the memory is gone: the next step is a first step.
      assert.deepEqual(copy(await policy.run(obs)), first);
    } finally {
      await policy.dispose();
    }
  });

  test("what breaks the robot's rules is refused in words", async () => {
    await assert.rejects(loadPolicy(ORT, sample("memory_extra_input")), (error: Error) => error instanceof PolicyError && /4 inputs and 3 outputs/.test(error.message));
    await assert.rejects(loadPolicy(ORT, sample("memory_other_names")), (error: Error) => error instanceof PolicyError && /no input called h_in/.test(error.message));
    await assert.rejects(loadPolicy(ORT, sample("memory_goes_bad")), (error: Error) => error instanceof PolicyError && /memory went non-finite/.test(error.message));
  });
});

describe("the control loop and a network's memory", () => {
  const sensors: Sensors = {
    position: Float32Array.from(HOME),
    velocity: new Float32Array(15),
    gyro: new Float32Array(3),
    gravity: Float32Array.from([0, 0, -1]),
  };

  /** A policy that counts how often it is told to start over. */
  function watched(policy: Policy, log: string[], name: string): Policy {
    return {
      layout: policy.layout,
      mouthOwner: policy.mouthOwner,
      metadata: policy.metadata,
      memory: policy.memory,
      run: (obs) => policy.run(obs),
      reset: () => {
        log.push(name);
        policy.reset?.();
      },
      dispose: () => policy.dispose(),
    };
  }

  test("each network starts from an empty memory when it takes over, and keeps it while it drives", async () => {
    const log: string[] = [];
    const walk = await loadPolicy(ORT, sample("memory"));
    const trick = await loadPolicy(ORT, sample("memory"));
    const skill: SkillDef = { name: "trick", policy: watched(trick, log, "trick"), duration: 0.06, chain: true, command: [0, 0, 0], unwind: [0, 0, 0], unwindS: 0, entryPose: "standing" };
    const networks: Networks = { walk: watched(walk, log, "walk"), skills: [skill] };
    const controller = new Controller(networks);
    const command = newCommand();
    const step = async (): Promise<string> => (await controller.step(sensors, command, false, 0.02)).label;
    try {
      // Walking takes over once, and is not told to forget while it keeps driving.
      assert.equal(await step(), "walk");
      assert.equal(await step(), "walk");
      assert.deepEqual(log, ["walk"]);

      // The skill takes over: it starts fresh. Three ticks of 20 ms fill its 60 ms.
      assert.deepEqual(controller.startSkill(0), { started: true });
      assert.equal(await step(), "trick");
      assert.equal(await step(), "trick");
      // Asked for again while it runs: a chained skill replays, as a new episode.
      assert.deepEqual(controller.startSkill(0), { started: false });
      assert.equal(await step(), "trick");
      assert.deepEqual(log, ["walk", "trick"]);
      assert.equal(await step(), "trick");
      assert.deepEqual(log, ["walk", "trick", "trick"]);
      await step();
      await step();

      // Walking takes over again, from an empty memory.
      assert.equal(await step(), "walk");
      assert.deepEqual(log, ["walk", "trick", "trick", "walk"]);

      // A reset of the loop (a pause, getting back up) clears every network.
      controller.reset();
      assert.deepEqual(log.slice(4).sort(), ["trick", "walk"]);
    } finally {
      await walk.dispose();
      await trick.dispose();
    }
  });
});
