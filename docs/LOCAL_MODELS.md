# Local models: Kev 0.6B and Beveridge-Large-C in the browser

Two open decision models run entirely in the browser tab, next to the hosted ones. Ticking
one runs it on this machine's GPU through WebGPU (Beveridge falls back to the CPU through WASM;
Kev needs WebGPU). Nothing is sent anywhere, there is no key, and runs are free. They answer the same `noul` / `choice` /
`score` questions as Jev, so one click ("Quick compare") runs Jev and the local models side by side.

| | Kev 0.6B | Beveridge-Large-C |
| --- | --- | --- |
| Source | [`onnx-community/kev-0.6b-ONNX`](https://huggingface.co/onnx-community/kev-0.6b-ONNX) (of [`jaredpalmer/kev-0.6b`](https://huggingface.co/jaredpalmer/kev-0.6b)) | [`sathiskumarjothi0/Beveridge-Large-C`](https://huggingface.co/sathiskumarjothi0/Beveridge-Large-C) |
| Architecture | Qwen3-0.6B + LoRA + pointer head, one ONNX graph | ModernBERT-large (395M) + 3.5M-parameter decision network |
| How it runs here | transformers.js loads the graph; `kev-core.mjs` packs the request and reads the option logits | ONNX encoder on onnxruntime-web; decision network, prompt building and feature extraction ported to JavaScript (`bev-*.mjs`) |
| Download | 335 MB (`q4f16`, GPUs with `shader-f16`) / 375 MB (`q4`, other GPUs), from Hugging Face, once | ~420 MB from this server (after converting it once, below), cached in the browser |
| Backends | WebGPU only | WebGPU, or WASM (multi-threaded) |
| Setup | none | `tools/export_beveridge.py` once |
| Limits | 1–255 options; the state is cut so each question fits 8,192 tokens | 16 questions; 300 options; 4,096 tokens |
| Confidence | derived locally from the option distribution (Kev returns only probabilities) | the model's own: probability of the chosen option, after its calibrated temperatures |
| Also hosted | Kev 4B on OpenRouter (`jaredpalmer/kev-4b`) | — |

Both go through the same pipeline as every other model. The server lists them
(`provider: "browser"`, `runtime: "browser"`), and validates each request with
`POST /api/run {"dry_run": true}`, so limits and errors match the hosted models. Then the page
runs them (`public/js/local/`). Mock mode mocks them like any other model. Local runs go one at
a time (`queue.mjs`), so two local models never compete for the GPU.

## Kev 0.6B

Kev packs the state and every question into one sequence: `<|fim_prefix|>` state, then per
question `<|fim_middle|>` instruction, each option between `<|box_start|>` and `<|box_end|>`, and
`<|fim_suffix|>`. A block-causal mask inside the graph lets each question see only the state
and itself. The graph returns one logit per token, and an option's score is the logit at its
`<|box_end|>`, softmaxed within its question. Nouls are the options `no`, `yes`. A choice option
renders as `name: description`, and structured state as indented `key: value` lines (model card).

Verified against the real model with ONNX Runtime in Node (q4, CPU):
- My packing produces exactly the token sequence and option positions of the model card's
  reference code.
- On the card's example the answers are billing 85%, refund "yes" 73%, sentiment "very
  negative", with about 0.5 s per call on 2 CPU cores.
- The card's snippet looks up delimiter ids through its own escaping function, which maps
  them all to `<` (id 27). The port uses the ids from `config.json`.
- The card says a question gets the same probability alone or packed (delta 4e-6). Here, with q4
  on CPU, one question scored 0.749 alone and 0.732 packed. Treat packed and single-question
  results as close, not identical.

Backends are tried in order: WebGPU + `q4f16`, then WebGPU + `q4` (GPUs without `shader-f16`).
There is no WASM fallback. Both published graphs store the embedding table with
`GatherBlockQuantized`, and onnxruntime-web's WASM backend has no kernel for it ("Could not find
an implementation for GatherBlockQuantized"). Without WebGPU, Kev reports that right away rather
than downloading 376 MB first.

## Beveridge-Large-C

Beveridge ships PyTorch weights plus Python code (`pip install bev-decisions`). Much of the model
is that code: a regex pass finds amounts, dates, times and numbers and adds their features to
the token embeddings. "Facts" computed from the text (comparisons, sums, line counts, time
windows, runs) feed a three-step recursive decision network with learned halting. Numeric
options are matched against computed results. To run it in a browser:

- `tools/export_beveridge.py` exports the encoder (with the value projection) to ONNX and
  quantizes it. It also writes the decision network's weights to `head.bin`, copies the tokenizer,
  and records reference answers from the Python package in `fixtures.json`.
- `bev-features.mjs`, `bev-prompt.mjs` and `bev-head.mjs` are line-for-line ports of
  `features.py`, `Prompt`/`_item`, and `BevNetwork.forward`/`probabilities`/`_format`. That
  includes Python's `str()` and `json.dumps()` output, and character offsets for byte-level BPE
  tokens (transformers.js doesn't return offsets).

### Converting it (once)

```bash
uv run tools/export_beveridge.py    # ~5 min first time, needs ~6 GB disk/RAM
# optional check: JS port vs the Python package on the fixtures
npm install --no-save onnxruntime-node @huggingface/transformers && node tools/check_beveridge.mjs
```

The script declares its own dependencies (PEP 723), so [uv](https://docs.astral.sh/uv/)
installs them into a cached, isolated environment: CPU-only PyTorch, no CUDA download, and
nothing to set up by hand. This writes `models/beveridge-large-c/` (gitignored), which the server serves at `/models/`.
Reload the page and the model becomes selectable. Use `--quant` to choose the encoder precision:

| `--quant` | Size | Worst probability gap vs PyTorch on the fixtures | Top answers |
| --- | --- | --- | --- |
| `q8` (default): 8-bit matmuls (`MatMulNBits`), 8-bit embeddings (`DequantizeLinear`) | 418 MB | 0.056 (most within 0.01) | all identical |
| `q4`: 4-bit matmuls (block 16), 8-bit embeddings | ~300 MB | ~0.16 (measured with 4-bit embeddings) | all identical |
| `fp32` | 1.6 GB | 0.0000 | all identical |

The embedding table uses the standard `DequantizeLinear` op, not `GatherBlockQuantized` (which
the quantizer would use by default). That's what lets the same file run on WASM as well as WebGPU.

With `fp32` the JavaScript port reproduces the Python package to four decimal places on every
fixture. So the remaining gap at `q8e4`/`q4` is quantization, not the port. The default keeps
calibration close, which matters because calibrated probabilities are the point of these models.

## Measured, and not measured

- Both models were run end to end in headless Chromium, from the "Quick compare" button
  through download, warm-up and answer to the comparison table, next to a real Jev call. Kev
  ran on WebGPU through SwiftShader (a software GPU); Beveridge ran on WASM and on SwiftShader
  WebGPU. On the support-ticket preset, Jev, Kev and Beveridge all agreed on churn ("no") and
  intent ("billing"); on urgency two said level 2 and one said level 1.
- WebGPU node placement (`ort.env.logLevel = "verbose"`): the encoder as exported by PyTorch
  put 196 of 1,738 nodes on the CPU. 28 of them were `IsNaN` ops, one per layer. They're part
  of PyTorch's attention guard `Where(IsNaN(p), 0, p)`, which onnxruntime-web can't run on
  WebGPU. So every layer copied its full attention matrix (heads × L × L) from the GPU to the
  CPU and back. The export now removes the guard, which only fires for fully masked rows, and
  the playground never sends those. That leaves 168 CPU nodes: shape arithmetic, which
  onnxruntime keeps on the CPU by design, and the sliding-window mask, built once per call
  rather than per layer. The output is bit-identical (same checksum on WebGPU; the same
  0.056 parity on the fixtures). On SwiftShader the speed is unchanged (~197 s either way),
  because its "GPU memory" is CPU memory, so readbacks cost nothing there. On a real GPU each
  of those 28 readbacks was a pipeline stall plus a copy of the attention matrix.
- This container has no real GPU, so no WebGPU speed is claimed here (SwiftShader runs the GPU
  on the CPU and takes minutes). Beveridge on WASM in this 2-core container took 5.9 s for the
  348-token preset with threads, 17 s without. ONNX Runtime in Node takes 0.5–1 s for 130–230
  tokens. Beveridge's card reports ~17 ms per decision on an M4 Pro GPU; Kev's card gives no
  browser figure.
- WASM threads need cross-origin isolation, so the playground serves its pages with
  `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: credentialless`.
- First load includes the download and a warm-up call (WebGPU shader compilation). The results
  table shows it separately ("first load … not in latency").
