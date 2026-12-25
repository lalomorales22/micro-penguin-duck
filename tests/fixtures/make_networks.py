"""Tiny networks for the tests of shared/runtime/policy.ts: ones with a memory, and ones that break the rules.

Run from the project folder, with onnx and numpy at hand:

    uv run --no-project --with onnx --with numpy python tests/fixtures/make_networks.py

The files it writes (tests/fixtures/networks/*.onnx) are committed, so the tests need no Python.

The rules they exercise are the robot's own, from pollen-robotics/microduck
docs/recurrent-policies.md: a network with a memory takes obs, h_in and c_in and
gives actions, h_out and c_out, found by name in any order. Like that project's
own test files these use a real ONNX LSTM operator with fixed weights, so no
trained model is needed.
"""
from pathlib import Path
import copy
import numpy as np
import onnx
from onnx import TensorProto as T, helper as h, numpy_helper as nh

OUT = Path(__file__).parent / "networks"
OUT.mkdir(exist_ok=True)


def info(name, shape, dtype=T.FLOAT):
    return h.make_tensor_value_info(name, dtype, shape)


def lstm(name, obs, hidden, repeats):
    """obs [1, obs] and two states [1, 1, hidden] in; actions = the new h state repeated, so the memory shows in the action."""
    rng = np.random.default_rng(7)
    weights = [nh.from_array(rng.normal(0, 0.15, shape).astype("float32"), key)
               for key, shape in [("W", (1, 4 * hidden, obs)), ("R", (1, 4 * hidden, hidden)), ("B", (1, 8 * hidden))]]
    nodes = [
        h.make_node("Unsqueeze", ["obs", "axis"], ["x"]),
        h.make_node("LSTM", ["x", "W", "R", "B", "", "h_in", "c_in"], ["y", "h_out", "c_out"], hidden_size=hidden),
        h.make_node("Squeeze", ["h_out", "axis"], ["flat"]),
        h.make_node("Tile", ["flat", "repeats"], ["actions"]),
    ]
    # Declared out of order on purpose: everything is found by name.
    inputs = [info("c_in", [1, 1, hidden]), info("obs", [1, obs]), info("h_in", [1, 1, hidden])]
    outputs = [info("c_out", [1, 1, hidden]), info("actions", [1, hidden * repeats]), info("h_out", [1, 1, hidden])]
    extra = [nh.from_array(np.array([0], dtype=np.int64), "axis"), nh.from_array(np.array([1, repeats], dtype=np.int64), "repeats")]
    model = h.make_model(h.make_graph(nodes, name, inputs, outputs, weights + extra), opset_imports=[h.make_opsetid("", 17)], ir_version=8)
    onnx.checker.check_model(model)
    onnx.save(model, OUT / f"{name}.onnx")
    return model


def variant(name, source, change):
    model = copy.deepcopy(source)
    change(model)
    onnx.save(model, OUT / f"{name}.onnx")


def rename(model, old, new):
    for node in model.graph.node:
        for names in (node.input, node.output):
            for i, value in enumerate(names):
                if value == old:
                    names[i] = new
    for value in list(model.graph.input) + list(model.graph.output):
        if value.name == old:
            value.name = new


legacy = lstm("memory", 61, 2, 7)          # 61 in, 14 out
lstm("memory_mouth", 65, 3, 5)             # 65 in, 15 out

# The batch dimension left open, as some exports leave it.
def open_batch(model):
    for value in list(model.graph.input) + list(model.graph.output):
        dim = value.type.tensor_type.shape.dim[0 if value.name in ("obs", "actions") else 1]
        dim.ClearField("dim_value")
        dim.dim_param = "batch"
variant("memory_open_batch", legacy, open_batch)

# Breaking the rules, one at a time.
variant("memory_extra_input", legacy, lambda m: m.graph.input.append(info("unexpected", [1])))
variant("memory_other_names", legacy, lambda m: (rename(m, "h_in", "hidden_in"), rename(m, "h_out", "hidden_out")))

# A memory that goes bad while the action stays fine: the step must not be kept.
def poison(model):
    for node in model.graph.node:
        for i, value in enumerate(node.output):
            if value == "c_out":
                node.output[i] = "cell"
    model.graph.node.append(h.make_node("Add", ["cell", "nan"], ["c_out"]))
    model.graph.initializer.append(nh.from_array(np.array(np.nan, dtype=np.float32), "nan"))
variant("memory_goes_bad", legacy, poison)

for file in sorted(OUT.glob("*.onnx")):
    print(f"{file.name}: {file.stat().st_size} bytes")
