# /// script
# requires-python = ">=3.10"
# dependencies = [
#     "torch>=2.4",
#     "transformers>=4.48",
#     "bev-decisions==0.2.5",
#     "onnx>=1.17",
#     "onnxscript>=0.2",
#     "onnxruntime>=1.20",
#     "numpy",
#     "huggingface_hub>=0.25",
# ]
#
# # CPU-only PyTorch: the export needs no GPU, and this avoids gigabytes of CUDA wheels.
# [[tool.uv.index]]
# name = "pytorch-cpu"
# url = "https://download.pytorch.org/whl/cpu"
# explicit = true
#
# [tool.uv.sources]
# torch = { index = "pytorch-cpu" }
# ///
"""Convert Beveridge-Large-C into files the playground can run in a browser.

Beveridge-Large-C (https://huggingface.co/sathiskumarjothi0/Beveridge-Large-C, Apache-2.0)
ships PyTorch weights plus Python code (pip package bev-decisions). The playground runs it
in the browser as two parts:

  encoder.onnx       the ModernBERT-large encoder with Beveridge's value projection, run by
                     onnxruntime-web on WebGPU or WASM. Default quantization "q8": 8-bit matmul
                     weights (MatMulNBits) and an 8-bit embedding table (DequantizeLinear, which
                     unlike GatherBlockQuantized also runs on onnxruntime-web's WASM backend).
                     See docs/LOCAL_MODELS.md for measured accuracy and size.
  head.bin + .json   the 3.5M-parameter decision network, evaluated in plain JavaScript
                     (public/js/local/bev-head.mjs)

plus the tokenizer files, manifest.json, and fixtures.json (reference answers from the Python
package, checked by tools/check_beveridge.mjs).

Usage (needs uv, https://docs.astral.sh/uv/, and ~6 GB of free disk and RAM). The
dependencies are declared above (PEP 723), so uv installs them into a cached, isolated
environment on first run:
    uv run tools/export_beveridge.py            # writes models/beveridge-large-c/

The server serves models/ at /models/, where the browser loads it from.
"""

from __future__ import annotations

import argparse
import json
import shutil
from pathlib import Path

import numpy as np
import torch
from torch import nn

REPO = "sathiskumarjothi0/Beveridge-Large-C"
ROOT = Path(__file__).resolve().parent.parent
TOKENIZER_FILES = ["tokenizer.json", "tokenizer_config.json", "special_tokens_map.json", "config.json"]

# Requests whose Python answers become fixtures for the JavaScript parity test.
FIXTURES = [
    (
        "Subject: Charged twice for order 88412. I was billed $49.99 twice on 3 October 2026. Please refund one payment today.",
        {
            "team": {"type": "choice", "instructions": "Which team should handle this ticket?",
                     "criteria": {"billing": "payments, invoices, refunds", "tech": "bugs, outages, errors", "sales": "pricing and plans"}},
            "urgent": {"type": "noul", "instructions": "Does the customer ask for urgent handling?"},
            "severity": {"type": "score", "instructions": "How severe is the problem for the customer?", "criteria": ["low", "medium", "high"]},
            "over_40": {"type": "noul", "instructions": "Is a single charge above $40?"},
        },
    ),
    (
        "2026-10-01 09:00:01 login failed user=alice ip=10.0.0.5\n2026-10-01 09:01:30 login failed user=alice ip=10.0.0.5\n"
        "2026-10-01 09:02:10 login failed user=alice ip=10.0.0.5\n2026-10-01 09:20:00 login ok user=bob ip=10.0.0.9",
        {
            "burst": {"type": "noul", "instructions": "Were there more than 2 failed logins from 10.0.0.5 within a 5-minute window?"},
            "count": {"type": "choice", "instructions": "How many failed logins are there?", "criteria": {"1": "one", "2": "two", "3": "three", "4": "four"}},
            "attack": {"type": "choice", "instructions": "What kind of event is this?",
                       "criteria": {"brute_force": "repeated failed logins", "normal": "ordinary activity", "outage": "service down"}},
        },
    ),
    (
        {"account_id": "acc_9f31", "plan": "growth", "mrr_usd": 1890, "nps": 6, "renewal_date": "2026-11-02",
         "notes": "Champion left the company in July; no replacement identified."},
        {
            "churn": {"type": "noul", "instructions": "Is this customer likely to churn in the next 90 days?",
                      "criteria": {"true": "risk signals", "false": "healthy account"}},
            "risk": {"type": "score", "instructions": "How risky is this account?",
                     "criteria": {"low": "healthy", "medium": "watch", "high": "intervene now"}},
        },
    ),
    (
        "Ticket: the export page times out for every customer since the 14:30 deploy. Rolling back fixed staging.",
        {
            "intent": {"type": "choice", "instructions": "Pick the intent.",
                       "criteria": {f"intent_{i}": f"intent number {i} about topic {i}" for i in range(60)} | {"outage": "the product is down"}},
            "tech": {"type": "noul", "instructions": "Is this a technical problem?"},
        },
    ),
]


class EncoderGraph(nn.Module):
    """Beveridge's encoder pass: token embeddings + value_scale * val_proj(value features) -> ModernBERT."""

    def __init__(self, net: nn.Module) -> None:
        super().__init__()
        self.enc, self.val_proj = net.enc, net.val_proj

    def forward(self, input_ids, attention_mask, value_features, value_scale):  # type: ignore[no-untyped-def]
        emb = self.enc.get_input_embeddings()(input_ids) + value_scale * self.val_proj(value_features)
        return self.enc(inputs_embeds=emb, attention_mask=attention_mask).last_hidden_state


def load(source: str):  # type: ignore[no-untyped-def]
    import bev

    model = bev.load(source, device="cpu")
    folder = Path(source) if Path(source, "config.json").exists() else None
    if folder is None:
        from huggingface_hub import snapshot_download

        folder = Path(snapshot_download(source, allow_patterns=["config.json", "encoder/*", "model.safetensors", "LICENSE"]))
    return model, folder


def export_encoder(model, out: Path, opset: int) -> Path:  # type: ignore[no-untyped-def]
    graph = EncoderGraph(model.model).eval()
    seq = 300
    args = (
        torch.randint(0, 50000, (1, seq)),
        torch.ones(1, seq, dtype=torch.long),
        torch.zeros(1, seq, 22),
        torch.ones(1),
    )
    path = out / "encoder_fp32.onnx"
    batch, length = torch.export.Dim("batch", max=512), torch.export.Dim("length", max=8192)
    torch.onnx.export(
        graph,
        args,
        str(path),
        input_names=["input_ids", "attention_mask", "value_features", "value_scale"],
        output_names=["last_hidden_state"],
        dynamic_shapes={"input_ids": {0: batch, 1: length}, "attention_mask": {0: batch, 1: length},
                        "value_features": {0: batch, 1: length}, "value_scale": None},
        opset_version=opset,
        dynamo=True,
        external_data=True,
    )
    return path


QUANTIZATIONS = {
    # name: [(bits, op types, quant axes, block size, symmetric), ...] MatMulNBits passes, applied in order
    "q8": [(8, ("MatMul",), (("MatMul", 0),), 32, True)],
    "q4": [(4, ("MatMul",), (("MatMul", 0),), 16, False)],
    "fp32": [],
}


def remove_nan_guards(model) -> int:  # type: ignore[no-untyped-def]
    """Drop PyTorch's attention NaN guard, Where(IsNaN(p), 0, p) -> p, in every layer.

    onnxruntime-web has no WebGPU kernel for IsNaN, so the guard ran on the CPU and pulled each
    layer's full attention matrix (heads x L x L) off the GPU and back. It only fires for a query
    row whose keys are all masked; the playground never sends padding (batch 1, attention mask all
    ones) and local attention always includes the token itself, so removing it changes nothing.
    """
    nodes = list(model.graph.node)
    producer = {out: node for node in nodes for out in node.output}
    removed, rename = set(), {}
    for node in nodes:
        guard = producer.get(node.input[0]) if node.op_type == "Where" else None
        if guard is not None and guard.op_type == "IsNaN" and guard.input[0] == node.input[2]:
            rename[node.output[0]] = node.input[2]
            removed |= {node.name, guard.name}
    for node in nodes:
        for i, name in enumerate(node.input):
            if name in rename:
                node.input[i] = rename[name]
    kept = [node for node in nodes if node.name not in removed]
    del model.graph.node[:]
    model.graph.node.extend(kept)
    return len(rename)


def quantize_embeddings(model) -> None:  # type: ignore[no-untyped-def]
    """Store each [vocab, hidden] Gather table as int8 with a per-row scale behind DequantizeLinear."""
    import onnx
    from onnx import helper, numpy_helper

    inits = {init.name: init for init in model.graph.initializer}
    for node in list(model.graph.node):
        if node.op_type != "Gather" or node.input[0] not in inits:
            continue
        table = numpy_helper.to_array(inits[node.input[0]])
        if table.ndim != 2 or table.shape[0] < 1000 or table.dtype != np.float32:
            continue
        scale = np.maximum(np.abs(table).max(axis=1), 1e-12) / 127.0
        q = np.clip(np.round(table / scale[:, None]), -127, 127).astype(np.int8)
        name = node.input[0]
        model.graph.initializer.remove(inits[name])
        model.graph.initializer.extend([numpy_helper.from_array(q, f"{name}_int8"), numpy_helper.from_array(scale.astype(np.float32), f"{name}_scale")])
        model.graph.node.insert(list(model.graph.node).index(node),
                                helper.make_node("DequantizeLinear", [f"{name}_int8", f"{name}_scale"], [f"{name}_dq"], axis=0, name=f"{name}_DequantizeLinear"))
        node.input[0] = f"{name}_dq"
    onnx.checker.check_model(model, full_check=False)


def quantize(fp32: Path, out: Path, scheme: str) -> Path:
    import onnx
    from onnxruntime.quantization.matmul_nbits_quantizer import DefaultWeightOnlyQuantConfig, MatMulNBitsQuantizer

    model = onnx.load(str(fp32))
    print(f"removed {remove_nan_guards(model)} attention NaN guards (CPU round trips on WebGPU)")
    for bits, ops, axes, block, symmetric in QUANTIZATIONS[scheme]:
        config = DefaultWeightOnlyQuantConfig(block_size=block, is_symmetric=symmetric, accuracy_level=4, bits=bits,
                                              op_types_to_quantize=ops, quant_axes=axes)
        quant = MatMulNBitsQuantizer(model, algo_config=config)
        quant.process()
        model = quant.model.model
    if scheme != "fp32":
        quantize_embeddings(model)
    path = out / "encoder.onnx"
    for stale in (path, out / "encoder.onnx_data"):
        stale.unlink(missing_ok=True)
    onnx.save_model(model, str(path), save_as_external_data=True, all_tensors_to_one_file=True,
                    location="encoder.onnx_data", size_threshold=1024)
    for name in ("encoder.onnx", "encoder.onnx_data"):
        (out / name).chmod(0o644)
    return path


def export_head(model, out: Path) -> None:  # type: ignore[no-untyped-def]
    """Every decision-layer weight (not the encoder or val_proj) as little-endian float32, plus a manifest."""
    tensors, manifest, offset = [], {}, 0
    for name, value in model.model.state_dict().items():
        if name.startswith(("enc.", "val_proj.", "noul.")):
            continue
        array = value.detach().float().cpu().numpy().astype("<f4")
        manifest[name] = {"offset": offset, "shape": list(array.shape)}
        tensors.append(array.ravel())
        offset += array.size
    np.concatenate(tensors).tofile(out / "head.bin")
    config = model.config
    (out / "head.json").write_text(json.dumps({
        "format": "float32-le",
        "tensors": manifest,
        "temperatures": config["temperatures"],
        "max_len": config["max_len"],
        "max_questions": config.get("max_questions", 16),
        "max_options": config.get("max_options", 300),
        "pad_token_id": model.model.pad_id,
    }, indent=1))


def fixtures(model, out: Path) -> None:  # type: ignore[no-untyped-def]
    from bev._core.network import Prompt
    from bev.model import _item

    cases = []
    for state, questions in FIXTURES:
        item = _item(state, questions)
        prompt = Prompt(model.tok, item, model.max_len)
        cases.append({
            "state": state,
            "questions": questions,
            "answers": model.decide(state, questions),
            "prompt": {"ids": prompt.ids, "offsets": [list(o) for o in prompt.offsets], "late": sorted(prompt.late),
                       "compact": sorted(prompt.compact)},
        })
    (out / "fixtures.json").write_text(json.dumps(cases, indent=1))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--source", default=REPO, help="Hugging Face repo id or a local folder with the weights")
    parser.add_argument("--out", default=str(ROOT / "models" / "beveridge-large-c"))
    parser.add_argument("--opset", type=int, default=18)
    parser.add_argument("--quant", choices=sorted(QUANTIZATIONS), default="q8", help="encoder weight precision (default q8)")
    parser.add_argument("--keep-fp32", action="store_true", help="keep the unquantized encoder (1.6 GB)")
    args = parser.parse_args()

    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    torch.set_grad_enabled(False)
    model, folder = load(args.source)

    print("exporting the encoder to ONNX ...")
    fp32 = export_encoder(model, out, args.opset)
    print(f"quantizing ({args.quant}) ...")
    encoder = quantize(fp32, out, args.quant)
    if not args.keep_fp32:
        fp32.unlink()
        (out / "encoder_fp32.onnx.data").unlink(missing_ok=True)
    print("writing the decision head ...")
    export_head(model, out)
    for name in TOKENIZER_FILES:
        shutil.copy(folder / "encoder" / name, out / name)
    shutil.copy(folder / "LICENSE", out / "LICENSE")
    print("computing reference answers ...")
    fixtures(model, out)
    (out / "manifest.json").write_text(json.dumps({
        "name": "Beveridge-Large-C",
        "source": f"https://huggingface.co/{REPO}",
        "license": "Apache-2.0",
        "encoder": encoder.name,
        "encoder_data": f"{encoder.name}_data",
        "encoder_bytes": encoder.stat().st_size + (out / f"{encoder.name}_data").stat().st_size,
        "quantization": args.quant,
        "value_dim": 22,
    }, indent=1))
    print(f"done: {out}")


if __name__ == "__main__":
    main()
