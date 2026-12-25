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
export interface OrtSession {
  readonly inputNames: readonly string[];
  readonly outputNames: readonly string[];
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
  /** One forward pass. `obs` must be `layout.obsLen` long; the result is `layout.actionLen` long. */
  run(obs: Float32Array): Promise<Float32Array>;
  /** Start a new episode. Only a recurrent network has anything to forget. */
  reset?(): void;
  dispose(): Promise<void>;
}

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
  if (session.inputNames.length !== 1 || session.outputNames.length !== 1) {
    await session.release();
    throw new PolicyError("recurrent or multi-input policies are not supported yet (expected one input, one output)");
  }
  const input = session.inputNames[0];
  const output = session.outputNames[0];

  // The network's own shape decides the family: probe the two known widths.
  let layout: Layout | null = null;
  for (const obsLen of [61, 65]) {
    try {
      const result = await session.run({ [input]: new ort.Tensor("float32", new Float32Array(obsLen), [1, obsLen]) });
      const data = result[output].data;
      if (data instanceof Float32Array) layout = layoutForShape(obsLen, data.length);
      if (layout) break;
    } catch { /* wrong width for this network */ }
  }
  if (!layout) {
    await session.release();
    throw new PolicyError("a Microduck policy takes 61 observations and gives 14 actions, or 65 and 15 — this network does neither");
  }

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
  const dims = [1, final.obsLen] as const;
  let busy = false;
  return {
    layout: final,
    mouthOwner: declaredMouth,
    metadata,
    async run(obs) {
      if (obs.length !== final.obsLen) throw new PolicyError(`observation has ${obs.length} values, the network takes ${final.obsLen}`);
      if (busy) throw new PolicyError("policy.run called while a previous run is still in flight");
      busy = true;
      try {
        feed.set(obs);
        const result = await session.run({ [input]: new ort.Tensor("float32", feed, dims) });
        const data = result[output].data;
        if (!(data instanceof Float32Array) || data.length !== final.actionLen) throw new PolicyError("the network returned an unexpected output");
        for (let i = 0; i < data.length; i++) {
          if (!Number.isFinite(data[i])) throw new PolicyError("the network produced a non-finite action");
        }
        return data;
      } finally {
        busy = false;
      }
    },
    dispose: () => session.release(),
  };
}
