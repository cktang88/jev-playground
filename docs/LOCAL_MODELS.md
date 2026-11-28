# Local models: Kev 0.6B, Beveridge-Large-C and Liquid d1-2B / d1-Omni-2B in the browser

How each port was done, which source maps to which JavaScript, and how it was verified against
the original implementation: [PORTING.md](PORTING.md).

Four open decision models run entirely in the browser tab, next to the hosted ones. Ticking
one runs it on this machine's GPU through WebGPU (Beveridge falls back to the CPU through WASM;
Kev and d1 need WebGPU). Nothing is sent anywhere, there is no key, and runs are free. They answer the same `noul` / `choice` /
`score` questions as Jev, so one click ("Quick compare") runs Jev and the local models side by side.

| | Kev 0.6B | Beveridge-Large-C | Liquid d1-2B and d1-Omni-2B |
| --- | --- | --- | --- |
| Source | [`onnx-community/kev-0.6b-ONNX`](https://huggingface.co/onnx-community/kev-0.6b-ONNX) (of [`jaredpalmer/kev-0.6b`](https://huggingface.co/jaredpalmer/kev-0.6b)) | [`sathiskumarjothi0/Beveridge-Large-C`](https://huggingface.co/sathiskumarjothi0/Beveridge-Large-C) | [`LiquidAI/d1-2B-ONNX`](https://huggingface.co/LiquidAI/d1-2B-ONNX) @`2fd6148` and [`LiquidAI/d1-Omni-2B-ONNX`](https://huggingface.co/LiquidAI/d1-Omni-2B-ONNX) @`1b70252` (Liquid's official exports) |
| Architecture | Qwen3-0.6B + LoRA + pointer head, one ONNX graph | ModernBERT-large (395M) + 3.5M-parameter decision network | LFM3-VL-2B / LFM3-Omni-2B post-trained for one-pass typed decisions; one decoder graph with a set-attention mask |
| How it runs here | transformers.js loads the graph; `kev-core.mjs` packs the request and reads the option logits | ONNX encoder on onnxruntime-web; decision network, prompt building and feature extraction ported to JavaScript (`bev-*.mjs`) | onnxruntime-web (native WebGPU EP); `d1-core.mjs` ports the checkpoint's packing and readout |
| Download | 335 MB (`q4f16`, GPUs with `shader-f16`) / 375 MB (`q4`, other GPUs), from Hugging Face, once | ~420 MB from this server (after converting it once, below), cached in the browser | ~1.6 GB (`decoder_q4f16`, GPUs with `shader-f16`) / ~1.7 GB (`decoder_q4`, other GPUs), from Hugging Face, once |
| Backends | WebGPU only | WebGPU, or WASM (multi-threaded) | WebGPU only |
| Setup | none | `tools/export_beveridge.py` once | none |
| Limits | 1–255 options; the state is cut so each question fits 8,192 tokens | 16 questions; 300 options; 4,096 tokens | 16 questions per row (more → more rows); rows under 8,192 tokens (4,096 with `q4`); score 2–10 levels; text only (no images wired) |
| Confidence | derived locally from the option distribution (Kev returns only probabilities) | the model's own: probability of the chosen option, after its calibrated temperatures | the model's own: probability of the chosen option after its calibration temperature (d1-2B 1.337, d1-Omni-2B 3.383) |
| Also hosted | Kev 4B on OpenRouter (`jaredpalmer/kev-4b`) | — | `liquid/d1` and `liquid/d1-ultra` on OpenRouter (on 2026-11-28 `liquid/d1` listed no live endpoint; `d1-ultra` did) |

All of them go through the same pipeline as every other model. The server lists them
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

## Liquid d1-2B and d1-Omni-2B

Liquid publishes both as ONNX (`LiquidAI/d1-2B-ONNX`, `LiquidAI/d1-Omni-2B-ONNX`), and its
LiquidONNX project documents how to run them on WebGPU:
- Use the native WebGPU EP (onnxruntime-web's `webgpu` build), not the default import's JSEP,
  which can't create a session for these decoders.
- Use `decoder_q4f16` with float32 `MatMulNBits` accumulation, and keep each packed row under
  8,192 tokens.

The decoder takes one packed row (`input_ids`, `position_ids` 0…n-1, an all-ones
`attention_mask`, `question_ids` with -1 on the state and k on question k, and `slot_positions`)
and returns logits at the answer slots. Everything around that is the checkpoint's Python
(`prompt.py`, `attention.pack_set`, `calibration.py`, `api.answer`): the row text, option codes,
which tokens are read for each option, and the temperature. `d1-core.mjs` ports the `noul`,
`choice` and `score` path:

```
<|startoftext|><|im_start|>user\n{state}\n\n\nQUESTION:\n{question 1}<|im_end|>\n<|im_start|>assistant\n<think></think>
QUESTION:\n{question 2}<|im_end|>\n<|im_start|>assistant\n<think></think> …
```

- A choice lists its options under codes (`A`…`Z`, then `AA`, `AB`…, or the labels themselves
  when they are single letters). Each option scores its best token form (`A`, ` A`).
- A noul scores `yes`/`Yes`/`YES` against `no`/`No`/`NO`, and a score scores the digits
  `0`…`k-1`. The best scores are divided by the calibration temperature (1.337) and softmaxed.
- **Recommended config, from the model itself.** `settingsFrom()` reads each export's own
  `config.json` (`d1_codes` 2, `d1_attention` "set", `d1_set_size` 16, `d1_prompt`) and
  `calibration.json` (the temperature per question bucket `calibration.py` defines, else its
  default) at load, from the pinned revision. The two models share all of that except the
  temperature, which is **1.337 for d1-2B and 3.383 for d1-Omni-2B**. Omni's decoder also takes
  `audio_features`, which gets zero rows here like the picture inputs. The host code (prompt,
  packing, readout, answers) is byte-identical in the two repos, apart from `lfm3.py` registering
  the Omni family with the same `<think></think>` lead. A config this port doesn't implement
  (another attention mode or prompt version) is refused rather than mis-prompted.
- Following d1's API defaults, a score answers its **median** level (not the probability-weighted
  mean Jev reports), and a choice's confidence is its winning probability.
- Caller text is escaped like d1 escapes it: a zero-width space after the first character of any
  special token, so a state can't close the user turn.

**Verified against Liquid's own runtime.** `test/fixtures/d1-reference.json` (d1-2B) and
`test/fixtures/d1-omni-reference.json` (d1-Omni-2B) each record six requests run through
LiquidONNX's d1 session (pinned commit, CPU EP, `decoder_q4`): the exact decoder rows and answers. The cases cover the playground's ticket preset, a JSON state, a state with
`<|im_end|>` in it, 30 options, 18 questions (two rows), and 2- and 10-level scores. For both
models, on every case, the JavaScript port with the model's own settings builds identical rows.
With the same decoder on onnxruntime-node, its answers match to 7e-10 (d1-2B) and 6e-9
(d1-Omni-2B). The two models disagree with each other in places: on the ticket preset, churn is
0.138 for d1-2B and 0.061 for Omni, and on the JSON account they pick tier "A" and "B". To reproduce: `node tools/check_d1.mjs` (instructions at the top
of the file).

**WebGPU only.** Every quantized decoder Liquid publishes (q4, q4f16, q8, q8f16) stores its
embedding table with `GatherBlockQuantized`, which onnxruntime-web's WASM backend can't run
(found by running it: "Could not find an implementation for GatherBlockQuantized"). The fp16 and
fp32 decoders avoid that op but are 3.5 and 7.8 GB, beyond WASM's 4 GB memory. So without
WebGPU, d1 says so immediately rather than downloading 1.7 GB. GPUs without `shader-f16` get
`decoder_q4` on WebGPU, for rows up to 4,096 tokens (LiquidONNX's q4 limit).

Only one d1 model is held at a time: switching releases the previous ~1.6 GB GPU session.

Not verified here: d1's numbers on WebGPU. The only GPU in this container is Chromium's
SwiftShader software adapter, which LiquidONNX notes lacks `shader-f16` and breaks
onnxruntime-web's attention with its 4-wide subgroups. On it, d1-2B loaded (`decoder_q4`),
compiled and answered the ticket preset end to end in the app, with the same 356-token row as
Liquid's runtime. It agreed with Liquid's CPU reference on churn ("no") and intent ("billing")
but answered urgency level 0 where the reference says level 1. I can't separate that from the
known SwiftShader problem without a real GPU. The WebGPU path follows Liquid's documented
settings (native WebGPU EP, `decoder_q4f16`, float32 MatMulNBits accumulation), and the port
itself is verified exactly against Liquid's runtime, as above.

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
