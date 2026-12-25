// A trained policy: one ONNX network mapping an observation to an action.
//
// Inference runs on ONNX Runtime Web's WebAssembly backend in the browser and
// in Node alike, so the simulator feeds a policy bit-for-bit the same maths on
// a phone as in the test suite. The caller passes the `ort` module in (the
// browser loads it against vendored .wasm files; Node imports the package).

import { layoutForShape, type Layout } from "../robot/spec.ts";
import type { MouthOwner } from "../robot/manifest.ts";

/** The slice of onnxruntime-web this app uses. */
export interface OrtModule {
  InferenceSession: {
    create(model: Uint8Array | ArrayBuffer, options?: Record<string, unknown>): Promise<OrtSession>;
  };
  Tensor: new (type: "float32", data: Float32Array, dims: readonly number[]) => OrtTensor;
}
export interface OrtTensor { readonly data: Float32Array | unknown; readonly dims: readonly number[] }
/** What the runtime says about one input or output. A dimension is a number, or a name when it is left open. */
export interface OrtValue { readonly name: string; readonly type?: string; readonly shape?: readonly (number | string)[] }
export interface OrtSession {
  readonly inputNames: readonly string[];
  readonly outputNames: readonly string[];
  readonly inputMetadata?: readonly OrtValue[];
  readonly outputMetadata?: readonly OrtValue[];
  run(feeds: Record<string, OrtTensor>): Promise<Record<string, OrtTensor>>;
  release(): Promise<void>;
}

export class PolicyError extends Error {}

export interface Policy {
  /** Which family the network belongs to, read off its own input and output widths. */
  readonly layout: Layout;
  /** Who writes the mouth servo while this network drives ("robot" unless the file says "policy"). */
  readonly mouthOwner: MouthOwner;
  /** The ONNX file's custom metadata (task id, checkpoint, layout name, …). */
  readonly metadata: Readonly<Record<string, string>>;
  /** What the network carries from one step to the next (an LSTM's two states), or null when it carries nothing. */
  readonly memory: Memory | null;
  /** One forward pass. `obs` must be `layout.obsLen` long; the result is `layout.actionLen` long. */
  run(obs: Float32Array): Promise<Float32Array>;
  /** Start a new episode. Only a network with a memory has anything to forget. */
  reset?(): void;
  dispose(): Promise<void>;
}

/** The size of an LSTM's memory: each of its two states is `layers` by `hidden` numbers. */
export interface Memory { readonly layers: number; readonly hidden: number }

// A network with a memory, as mjlab and rsl_rl export one and as the robot
// accepts it (pollen-robotics/microduck docs/recurrent-policies.md): the two
// LSTM states go in and come out beside the observation and the action, and
// all six are found by name.
const STATE_IN = ["h_in", "c_in"] as const;
const STATE_OUT = ["h_out", "c_out"] as const;
/** The robot's own ceiling on one state. */
const MAX_STATE = 1_048_576;
const CONTRACT = "a Microduck network takes `obs` and gives one output, or with a memory takes obs, h_in and c_in and gives actions, h_out and c_out";

/**
 * Just enough protobuf to read an ONNX file's `metadata_props` (ModelProto
 * field 14: repeated StringStringEntryProto { key = 1, value = 2 }) without
 * a protobuf library. ONNX Runtime Web does not expose custom metadata.
 */
export function readOnnxMetadata(bytes: Uint8Array): Record<string, string> {
  const out: Record<string, string> = {};
  const text = new TextDecoder();
  const varint = (at: number): [number, number] => {
    let value = 0, shift = 0, i = at;
    for (;;) {
      if (i >= bytes.length) throw new PolicyError("truncated ONNX file");
      const b = bytes[i++];
      // Values past 2^53 only occur in fields we skip; keep the arithmetic in doubles.
      value += (b & 0x7f) * 2 ** shift;
      shift += 7;
      if (!(b & 0x80)) return [value, i];
    }
  };
  const entry = (start: number, end: number): void => {
    let key = "", value = "", i = start;
    while (i < end) {
      const [tag, a] = varint(i);
      const [len, b] = varint(a);
      if ((tag & 7) !== 2) return;
      const s = text.decode(bytes.subarray(b, b + len));
      if (tag >> 3 === 1) key = s;
      else if (tag >> 3 === 2) value = s;
      i = b + len;
    }
    if (key) out[key] = value;
  };
  let i = 0;
  while (i < bytes.length) {
    const [tag, a] = varint(i);
    const wire = tag & 7;
    const field = Math.floor(tag / 8);
    if (wire === 0) {
      i = varint(a)[1];
    } else if (wire === 1) {
      i = a + 8;
    } else if (wire === 5) {
      i = a + 4;
    } else if (wire === 2) {
      const [len, b] = varint(a);
      if (field === 14) entry(b, b + len);
      i = b + len;
    } else {
      throw new PolicyError("this file is not an ONNX model");
    }
  }
  return out;
}

/** Load a policy from the bytes of an `.onnx` file, refusing anything that is not a Microduck network. */
export async function loadPolicy(ort: OrtModule, bytes: Uint8Array): Promise<Policy> {
  let metadata: Record<string, string>;
  try {
    metadata = readOnnxMetadata(bytes);
  } catch {
    throw new PolicyError("this file is not an ONNX model");
  }

  let session: OrtSession;
  try {
    session = await ort.InferenceSession.create(bytes, { executionProviders: ["wasm"], graphOptimizationLevel: "all" });
  } catch (error) {
    throw new PolicyError(`could not load the network: ${error instanceof Error ? error.message : String(error)}`);
  }
  const refuse = async (why: string): Promise<never> => {
    await session.release();
    throw new PolicyError(why);
  };
  const ins = session.inputNames;
  const outs = session.outputNames;
  const plain = ins.length === 1 && outs.length === 1;
  const recurrent = ins.length === 3 && outs.length === 3;
  if (!plain && !recurrent) {
    return refuse(`${CONTRACT}; this one has ${ins.length} inputs and ${outs.length} outputs`);
  }
  let memory: Memory | null = null;
  if (recurrent) {
    for (const name of ["obs", ...STATE_IN]) if (!ins.includes(name)) return refuse(`${CONTRACT}; this one has no input called ${name}`);
    for (const name of ["actions", ...STATE_OUT]) if (!outs.includes(name)) return refuse(`${CONTRACT}; this one has no output called ${name}`);
    // Each state is [layers, 1, hidden]: the batch may be left open, the other two may not.
    const shapes: number[][] = [];
    for (const [list, names] of [[session.inputMetadata, STATE_IN], [session.outputMetadata, STATE_OUT]] as const) {
      for (const name of names) {
        const value = list?.find((v) => v.name === name);
        const shape = value?.shape;
        if (!value || !shape) return refuse("this copy of the runtime cannot read how large the network's memory is");
        if (value.type !== undefined && value.type !== "float32") return refuse(`the network's memory must be float32; ${name} is ${value.type}`);
        const [layers, batch, hidden] = shape;
        const whole = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;
        if (shape.length !== 3 || !whole(layers) || !whole(hidden) || (batch !== 1 && typeof batch !== "string")) {
          return refuse(`the network's memory must be shaped [layers, 1, hidden]; ${name} is [${shape.join(", ")}]`);
        }
        shapes.push([layers, hidden]);
      }
    }
    if (shapes.some((shape) => shape[0] !== shapes[0][0] || shape[1] !== shapes[0][1])) {
      return refuse("the network's four memory tensors (h_in, c_in, h_out, c_out) are not all the same size");
    }
    memory = { layers: shapes[0][0], hidden: shapes[0][1] };
    if (memory.layers * memory.hidden > MAX_STATE) return refuse(`the network's memory is larger than a Microduck runs (${MAX_STATE} numbers a state at most)`);
  }
  const input = recurrent ? "obs" : ins[0];
  const output = recurrent ? "actions" : outs[0];
  const stateLen = memory ? memory.layers * memory.hidden : 0;
  const stateDims = memory ? ([memory.layers, 1, memory.hidden] as const) : null;
  const h = new Float32Array(stateLen);
  const c = new Float32Array(stateLen);
  const forget = (): void => {
    h.fill(0);
    c.fill(0);
  };
  const feeds = (obs: Float32Array, width: number): Record<string, OrtTensor> => {
    const feed: Record<string, OrtTensor> = { [input]: new ort.Tensor("float32", obs, [1, width]) };
    if (stateDims) {
      feed.h_in = new ort.Tensor("float32", h, stateDims);
      feed.c_in = new ort.Tensor("float32", c, stateDims);
    }
    return feed;
  };

  /** The two states a step gave back, or why they cannot be kept. */
  const remembered = (result: Record<string, OrtTensor>): [Float32Array, Float32Array] | string => {
    const next = STATE_OUT.map((name) => result[name]?.data);
    for (const state of next) {
      if (!(state instanceof Float32Array) || state.length !== stateLen) return "the network returned a memory of the wrong size";
      for (let i = 0; i < state.length; i++) if (!Number.isFinite(state[i])) return "the network's memory went non-finite";
    }
    return next as [Float32Array, Float32Array];
  };

  // The network's own shape decides the family: probe the two known widths.
  let layout: Layout | null = null;
  let warmUp: string | null = null;
  for (const obsLen of [61, 65]) {
    try {
      const result = await session.run(feeds(new Float32Array(obsLen), obsLen));
      const data = result[output].data;
      if (data instanceof Float32Array) layout = layoutForShape(obsLen, data.length);
      if (!layout) continue;
      // A memory that is already bad on the first step would only fail later, mid-move.
      const states = memory ? remembered(result) : null;
      if (typeof states === "string") warmUp = states;
      break;
    } catch { /* wrong width for this network */ }
  }
  if (!layout) {
    return refuse("a Microduck policy takes 61 observations and gives 14 actions, or 65 and 15 — this network does neither");
  }
  if (warmUp) return refuse(warmUp);

  const declaredLayout = metadata.layout;
  if (declaredLayout && layout.name === "mouth-v1" && declaredLayout !== "mouth-v1") {
    await session.release();
    throw new PolicyError(`this network's observation layout is "${declaredLayout}", which this app does not know`);
  }
  const declaredMouth = metadata.mouth || "robot";
  if (declaredMouth !== "robot" && declaredMouth !== "policy") {
    await session.release();
    throw new PolicyError(`the network declares mouth="${declaredMouth}"; it must be "robot" or "policy"`);
  }
  if (declaredMouth === "policy" && layout.mouthSlot < 0) {
    await session.release();
    throw new PolicyError("the network claims to drive the mouth but has no mouth output");
  }

  const final = layout;
  const feed = new Float32Array(final.obsLen);
  let busy = false;
  return {
    layout: final,
    mouthOwner: declaredMouth,
    metadata,
    memory,
    async run(obs) {
      if (busy) throw new PolicyError("policy.run called while a previous run is still in flight");
      busy = true;
      try {
        if (obs.length !== final.obsLen) throw new PolicyError(`observation has ${obs.length} values, the network takes ${final.obsLen}`);
        feed.set(obs);
        const result = await session.run(feeds(feed, final.obsLen));
        const data = result[output].data;
        if (!(data instanceof Float32Array) || data.length !== final.actionLen) throw new PolicyError("the network returned an unexpected output");
        for (let i = 0; i < data.length; i++) {
          if (!Number.isFinite(data[i])) throw new PolicyError("the network produced a non-finite action");
        }
        if (memory) {
          // Both states are checked before either is kept: a step is remembered whole or not at all.
          const next = remembered(result);
          if (typeof next === "string") throw new PolicyError(next);
          h.set(next[0]);
          c.set(next[1]);
        }
        return data;
      } catch (error) {
        // A step that failed is not remembered, and neither is what led up to it.
        forget();
        throw error;
      } finally {
        busy = false;
      }
    },
    // What the probing above left behind is not part of any episode: `h` and `c` start at zero.
    reset: memory ? forget : undefined,
    dispose: () => session.release(),
  };
}
