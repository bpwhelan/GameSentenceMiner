"""Regenerate the cross-platform ScreenAI worker's layout metadata.

Run with Python, numpy, flatbuffers and tflite==2.18.0. No model bytes are
copied. Mirrors the signature/quantization extraction and MobileLangID spec in
AuroraWright/MacPopup scripts/convert-screenai.py (GPL-3.0, see UPSTREAM.md).
"""
import argparse
import hashlib
import json
import math
from pathlib import Path

import tflite as tf
from flatbuffers import flexbuffers


def graph_info(path):
    model = tf.Model.GetRootAsModel(path.read_bytes(), 0)
    graph = model.Subgraphs(0)
    inputs = list(map(int, graph.InputsAsNumpy()))
    outputs = list(map(int, graph.OutputsAsNumpy()))
    names = {i: graph.Tensors(i).Name().decode() for i in inputs + outputs}
    if model.SignatureDefsLength():
        sig = model.SignatureDefs(0)
        for field, count in [(sig.Inputs, sig.InputsLength()), (sig.Outputs, sig.OutputsLength())]:
            for k in range(count):
                names[field(k).TensorIndex()] = field(k).Name().decode()
    quant = {}
    for i in outputs:
        tensor = graph.Tensors(i)
        q = tensor.Quantization()
        if q and q.ScaleLength():
            if tensor.Type() != tf.TensorType.UINT8 or q.ScaleLength() != 1:
                raise ValueError(f"Unexpected output quantization for {path.name}")
            quant[names[i]] = {"scale": float(q.Scale(0)), "zero_point": q.ZeroPoint(0)}
    return {"input": [names[i] for i in inputs], "output": [names[i] for i in outputs]}, quant


def language_info(path):
    raw = path.read_bytes()
    model = tf.Model.GetRootAsModel(raw, 0)
    graph = model.Subgraphs(0)

    def values(i):
        return model.Buffers(graph.Tensors(i).Buffer()).DataAsNumpy()

    def spec(i):
        data = values(i)
        shape = list(map(int, graph.Tensors(i).ShapeAsNumpy()))
        size = {tf.TensorType.UINT8: 1, tf.TensorType.INT8: 1, tf.TensorType.FLOAT32: 4}[graph.Tensors(i).Type()]
        if len(data) != math.prod(shape) * size:
            raise ValueError("Unexpected language ID weights")
        return {"offset": raw.index(data.tobytes()), "shape": shape}

    ngram, unpacked, embeddings, layers = None, [], [], []
    for index in range(graph.OperatorsLength()):
        op = graph.Operators(index)
        code = model.OperatorCodes(op.OpcodeIndex())
        args = list(map(int, op.InputsAsNumpy()))
        if code.CustomCode() == b"NGramHash":
            opts = flexbuffers.Loads(op.CustomOptionsAsNumpy().tobytes())
            ngram = {
                "seed": int(opts["seed"]),
                "ngram_lengths": list(map(int, opts["ngram_lengths"])),
                "vocab_sizes": list(map(int, opts["vocab_sizes"])),
                "max_splits": int(opts.get("max_splits", 128)),
                "lowercase": bool(opts.get("lowercase_input", True)),
            }
        elif code.BuiltinCode() == tf.BuiltinOperator.UNPACK:
            unpacked = list(map(int, op.OutputsAsNumpy()))
        elif code.CustomCode() == b"KmeansEmbeddingLookup":
            embeddings.append((unpacked.index(args[0]), {"codes": spec(args[1]), "codebook": spec(args[2])}))
        elif code.BuiltinCode() == tf.BuiltinOperator.FULLY_CONNECTED:
            opts = tf.FullyConnectedOptions()
            table = op.BuiltinOptions()
            opts.Init(table.Bytes, table.Pos)
            activation = opts.FusedActivationFunction()
            if activation not in (tf.ActivationFunctionType.NONE, tf.ActivationFunctionType.RELU):
                raise ValueError("Unexpected language ID activation")
            layers.append({
                "weights": spec(args[1]), "bias": spec(args[2]),
                "scale": graph.Tensors(args[1]).Quantization().Scale(0),
                "relu": activation == tf.ActivationFunctionType.RELU,
            })
    if not ngram or not layers or len(embeddings) != len(ngram["ngram_lengths"]):
        raise ValueError("Unexpected language ID model")
    labels = next(i for i in range(graph.TensorsLength()) if graph.Tensors(i).Name().endswith(b"IndexToClassID"))
    strings = values(labels).tobytes()
    count = int.from_bytes(strings[:4], "little")
    offsets = [int.from_bytes(strings[i:i + 4], "little") for i in range(4, 4 * (count + 2), 4)]
    return {
        "ngram": ngram, "embeddings": [e for _, e in sorted(embeddings)], "layers": layers,
        "labels": [strings[a:b].decode() for a, b in zip(offsets, offsets[1:])],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("component", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    root = args.component / "gocr/gocr_models"
    lang = root / "line_recognition_mobile_convnext320_omni/tflite_langid.tflite"
    names, quant, hashes = {}, {}, []
    for path in sorted(root.rglob("*.tflite"), key=lambda p: p.as_posix().lower()):
        sha = hashlib.sha256(path.read_bytes()).hexdigest()
        hashes.append(f"{sha}  {path.relative_to(args.component).as_posix()}\n")
        if path != lang:
            names[path.stem], scales = graph_info(path)
            if scales:
                quant[path.stem] = scales
    if "gocr_mobile_und" not in quant or "hanijpan" not in quant:
        raise ValueError("Missing recognizers")
    files = {"langid": language_info(lang), "names": names, "recognizers": quant}
    args.output.mkdir(exist_ok=True, parents=True)
    for name, obj in files.items():
        (args.output / f"{name}.json").write_text(json.dumps(obj, indent=2) + "\n", encoding="utf-8", newline="\n")
    (args.output / "sha256.txt").write_text("".join(hashes), encoding="utf-8", newline="\n")


if __name__ == "__main__":
    main()
