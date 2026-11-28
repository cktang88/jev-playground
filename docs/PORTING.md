# Porting decision models to the browser: method and research notes

How Kev 0.6B, Beveridge-Large-C and Liquid d1-2B / d1-Omni-2B were made to run in a browser tab,
where each piece of the JavaScript comes from, and how it was proven to match the original. For
what the models are and how to use them in the playground, see [LOCAL_MODELS.md](LOCAL_MODELS.md).

## Why a port is needed at all

A System One model is two things: a neural network, and the host code around it that turns a
request into the network's input and the network's output into answers. ONNX carries only the
network. How much host code there is decides how much has to be ported:

| Model | In the ONNX graph | Host code that had to be ported | Ported to |
| --- | --- | --- | --- |
| Kev 0.6B | everything, including the attention mask and pointer head | packing a request into delimiter tokens; reading option logits (~40 lines, described in the model card) | `public/js/local/kev-core.mjs` |
| Beveridge-Large-C | nothing (ships PyTorch only) | the whole request pipeline: value extraction, facts, prompt building, a 3.5M-parameter decision network, calibration (~800 lines of Python) | `bev-features.mjs`, `bev-prompt.mjs`, `bev-head.mjs`, plus an ONNX export of the encoder |
| d1-2B / d1-Omni-2B | the decoder, with the set-attention mask built in-graph | prompts, option codes, packing, readout, calibration, answer shaping (the `noul`/`choice`/`score` path of ~2,300 lines of host code) | `public/js/local/d1-core.mjs` |

## The method

The same five steps for every model:

1. **Read the primary sources at a pinned revision.** That means the model card, `config.json`,
   and the host code the authors ship. Notes from a third party or from memory don't count.
   Every revision used is recorded below.
2. **Pin down the graph contract.** Inputs, their dtypes and meaning, outputs. The port must
   produce exactly those inputs.
3. **Port the host code line by line into pure modules.** These are functions with no I/O that
   take a tokenizer callback and return token ids, or take logits and return answers. Pure
   modules run unchanged in Node (for checking) and in the browser (for use). Names follow the
   Python, so each JS function can be read next to its original.
4. **Produce reference outputs with the original implementation.** This means the authors' own
   Python (or the model card's own code) on fixed inputs, chosen to hit edge cases. The reference
   records the final answers and, where possible, the exact tensors fed to the network, so
   packing can be compared token for token, not only by outcome.
5. **Compare.** Run the JS port with onnxruntime-node on the same ONNX weights the reference
   used. Require identical network inputs and answers within float noise. Only then test in a
   browser, where the question becomes whether it loads and runs, not whether it's right.

That separation matters because a browser run alone can't tell a porting bug from a
quantization or backend effect. With matching inputs established in step 5, any later
difference is attributable to the runtime.

Python and JavaScript differ in ways that silently change token ids. These were checked for
every port:
- **Regex.** Python's `\w`, `\d` and `\b` are Unicode-aware; JavaScript's are ASCII.
- **Python's own parsing and printing.** `float()` accepts `" 12 "`, `"1e3"`, `"1_000"` and
  `"nan"`, and rejects `"0x10"` and `""`. `str(None)` is `"None"`. `json.dumps` uses `", "` and
  `": "` separators and `ensure_ascii`.
- **Dates.** `datetime` rejects 30 February, while JavaScript's `Date` rolls it over.
- **Indexing.** String indices are code points in Python and UTF-16 units in JavaScript.
- **Ties.** `max()` keeps the first of equal maxima.

## Kev 0.6B

**Sources.** The [`onnx-community/kev-0.6b-ONNX`](https://huggingface.co/onnx-community/kev-0.6b-ONNX)
model card (its "Usage with Transformers.js" section) and `config.json`'s `kev` block: delimiters
and their ids, limits, `noul_options`. The original code repository (`jaredpalmer/kev`) couldn't
be attached in this environment (the session's GitHub access was refused). So the rendering of
structured state follows the card's description ("indented `key: value` text as in
`kev.api.render`"), not the original function.

**Graph contract.** `input_ids` and `attention_mask` (right padded) in; `logits`, one value per
token, out. Segments, positions and the block-causal mask are derived in the graph from the
delimiter ids.

| Card / config | JavaScript (`kev-core.mjs`) |
| --- | --- |
| `<\|name\|>` → `<¦name¦>` escape of caller text | `escapeUserText` |
| state, then per question: question delimiter, instruction, options wrapped in option delimiters, decide delimiter | `pack` |
| an option's score = logit at its closing delimiter; softmax within the question | `decode`, `softmax` |
| `noul_options: ["no", "yes"]`; choice option text `name: description`; score levels in order | `questionOptions` |
| state cut to fit (`max_state_tokens`, `max_branch_tokens` 8,192) | `pack`: the state is cut to the room the longest question leaves |
| (not in Kev) | `confidenceFrom`: 1 − normalized entropy, labelled as derived locally |

**Found while porting.**
- The card's snippet computes delimiter ids as `enc(t)[0]`, and `enc` escapes `<|…|>` first,
  so all five delimiters come out as token 27 (`<`). The port uses `config.json`'s
  `delimiter_ids`.
- The first truncation rule (cut the state to 8,192 tokens) would have left no room for any
  question. A unit test caught it, and the state is now cut to leave room for the longest branch.
- The card says a question gets the same probabilities alone or packed (delta 4e-6). Measured
  with q4 on the CPU: 0.749 alone, 0.732 packed.
- Both published graphs store the embeddings with `GatherBlockQuantized`, which onnxruntime-web's
  WASM backend can't run, so Kev needs WebGPU.

**Verification.** `tools/check_kev.mjs` runs the card's own packing code next to `kev-core.pack`
on the real tokenizer. The results are identical tokens and identical option positions (103
tokens on the card's example). It then runs the real model; its answers are billing 85%,
refund "yes" 73%, sentiment "very negative". `test/kev-core.test.mjs` covers layout, decoding,
escaping, rendering and limits without the model.

## Beveridge-Large-C

**Sources.** [`sathiskumarjothi0/Beveridge-Large-C`](https://huggingface.co/sathiskumarjothi0/Beveridge-Large-C)
(weights, `config.json`, the tokenizer in `encoder/`) and the `bev-decisions` 0.2.5 wheel from PyPI,
read as source:
- `bev/model.py`: `_item` (request normalization) and `_format` (answers);
- `bev/_core/network.py`: `Prompt` (the token sequence), `BevNetwork.forward`, `probabilities`,
  `predict`;
- `bev/_core/features.py`: values, facts, option features.

**How it was split.** The ModernBERT-large encoder (with Beveridge's value projection added to the
token embeddings) is the heavy, regular part, so it became an ONNX graph. Everything after the
encoder (pooling, evidence attention, facts, three refinement steps, halting, option scoring,
calibration) is small and full of data-dependent branches, so it was ported to plain JavaScript
operating on the encoder's hidden states. The head's weights are exported to `head.bin` with a
JSON manifest.

| Python | JavaScript |
| --- | --- |
| `features.extract`, `facts`, `state_facts`, `option_feats`, `value_features`, `key_terms` | `bev-features.mjs` (same names, camelCase) |
| `model._item` | `bev-prompt.mjs` `buildItem` (plus `pyStr`, `pyJsonDumps` for Python's `str()` and `json.dumps`) |
| `network.Prompt` (`_build`, `tokens_in`, late/compact options) | `bev-prompt.mjs` `Prompt` |
| tokenizer offsets (`return_offsets_mapping`) | `bev-prompt.mjs` `offsetTokenizer`: offsets computed from byte-level BPE tokens |
| `BevNetwork.forward`, `_facts`, `_exact_yes_no`, `probabilities` | `bev-head.mjs` `decideItem`, `buildFacts`, `exactYesNo` |
| `nn.TransformerEncoderLayer` (norm first, ReLU), `nn.GELU` (exact erf) | `bev-head.mjs` `encoderLayer`, `gelu` |
| `model._format` | `bev-head.mjs` `formatAnswers` |
| encoder + `val_proj` | `encoder.onnx` from `tools/export_beveridge.py` (`EncoderGraph`) |

**Porting decisions.**
- **Offsets.** transformers.js doesn't return character offsets, and `Prompt` needs them to map
  values and facts to tokens. `offsetTokenizer` maps each byte-level BPE token back to bytes and
  then to characters. It follows the fast tokenizer's conventions, found by comparing against it:
  offsets include a token's leading space, and a token holding part of a multi-byte character
  spans that whole character.
- **Two exact algebraic rewrites keep the head cheap in JavaScript without changing results.**
  1. Evidence attention scores, `q·ev_k(h)ᵀ`, are computed as `(q·W_k)·hᵀ + q·b_k`.
  2. `att·ev_v(h)` is computed as `(att·h)·W_vᵀ + b_v`, which holds because attention rows sum
     to 1.

  Together they avoid projecting every token of the document, about a gigaflop for long inputs.
- **The encoder runs on the unpadded sequence.** Python pads to a multiple of 256 and masks; the
  valid positions are unaffected.

**Python vs JavaScript traps handled.**
- Regexes use `\p{L}\p{N}\p{M}_` where Python's `\w` is Unicode.
- `pyFloat` follows Python's `float()`.
- Invalid calendar dates are skipped, as `datetime` would reject them.
- `json.dumps` defaults (separators, `ensure_ascii`) and `str(None)` are reproduced.
- `max()` keeps the first of equal maxima; `bisect_right` is reproduced.
- Python's `[\W_]+` is matched with Unicode classes.

**Export and quantization**, all measured against the PyTorch model on the fixtures:
- **fp32:** the port matches to four decimals, so the port itself is exact.
- **4-bit everywhere:** probabilities drifted by up to 0.21. Too much for a model sold on
  calibration.
- **Default: 8-bit matmuls (`MatMulNBits`) and an 8-bit embedding table** (`DequantizeLinear`,
  not the quantizer's default `GatherBlockQuantized`, which onnxruntime-web's WASM backend can't
  run): 418 MB, every answer identical, probabilities within 0.056.
- **PyTorch's attention NaN guard is removed.** `Where(IsNaN(p), 0, p)` appears in each of 28
  layers. onnxruntime-web has no WebGPU `IsNaN`, so every layer copied its attention matrix to
  the CPU and back. The guard only fires on fully masked rows, which the playground never sends.
  The output is bit-identical, and CPU-placed nodes on WebGPU drop from 196 to 168.

**Verification.**
- **Features:** `tools/reference/bev_features_reference.py` runs the real `features.py` on 5
  inputs chosen for edge cases. `test/bev-features.test.mjs` requires every value, fact and option
  feature to match to 1e-9.
- **Whole pipeline:** `tools/export_beveridge.py` writes `fixtures.json` (the Python package's
  answers plus its token ids, offsets and late/compact choices for 4 requests).
  `tools/check_beveridge.mjs` runs the JS port on the exported encoder and requires identical
  prompts and identical answers.

## Liquid d1-2B and d1-Omni-2B

**Sources.**
- **ONNX exports:** [`LiquidAI/d1-2B-ONNX`](https://huggingface.co/LiquidAI/d1-2B-ONNX) @`2fd6148`
  and [`LiquidAI/d1-Omni-2B-ONNX`](https://huggingface.co/LiquidAI/d1-Omni-2B-ONNX) @`1b70252`.
  Each ships its checkpoint's host code: `prompt.py`, `attention.py` (`pack_set`,
  `state_length`), `calibration.py`, `api.py` (`answer`), `runner.py` (`SlotReader`, `_serve`),
  `lfm3.py` (`LEADS`). It also ships `config.json` and `calibration.json`.
- **LiquidONNX** ([`Liquid4All/onnx-export`](https://github.com/Liquid4All/onnx-export)
  @`26857c2`): README §3.1f (d1's row format and decoder contract), §4.6 (running the LFM3
  families on WebGPU), and `src/liquidonnx/d1/session.py` (exactly how its runtime feeds the
  decoder). LiquidONNX states that "a non-Python runtime would have to port that code".
- [Liquid's ONNX guide](https://docs.liquid.ai/deployment/on-device/onnx), for the pinned install.

**Graph contract** (from `session.py`):
- **Inputs:** `input_ids`, an all-ones `attention_mask`, `position_ids` = 0…n−1, and
  `question_ids` (−1 on the state, k on question k). Also `slot_positions` (each question's
  last token) and zero-row `image_features` and `video_features` (plus `audio_features` on
  Omni).
- **Outputs:** `logits` [slots, 128000] at the slots.

LiquidONNX log-softmaxes the logits and hands them to the host code's readout.

| Python (checkpoint host code) | JavaScript (`d1-core.mjs`) |
| --- | --- |
| `runner.SlotReader._serve` + `Calibration.load`: `d1_codes`, `d1_attention`, `d1_set_size`, `d1_prompt`, temperatures | `settingsFrom` (refuses configs the port doesn't implement) |
| `calibration.bucket`, `Calibration.temperature` | `bucket`, `temperatureFor` |
| `prompt.prefix_text`, `state_block` ("json_only") | `packRows` prefix, `stateBlock` |
| `prompt.plain` (zero-width space inside special-token text) | `makePlain` |
| `prompt.question_block`, `suffix_layout` for noul / choice / score | `questionBlock`, `packRows` suffix |
| `prompt.option_codes`, `aliases` (fallback pool) | `optionCodes`, `aliases` |
| `prompt.readout_ids` (yes/no forms, digits, codes with and without a leading space) | `readoutIds` |
| `lfm3.LEADS` (`<think></think>`) | `D1.lead` |
| `attention.pack_set`, `state_length` | `packRows` rows, `questionIds`, `slots` |
| `prompt.readout` + `probabilities` (best form, temperature, softmax) | `optionProbabilities` |
| `api.answer` (noul P(yes); choice argmax and confidence; score **median** level) | `answer` |
| LiquidONNX `_slot_logits` feeds | `d1.mjs` `forward`, `tools/check_d1.mjs` |

**Porting decisions.**
- **Only `noul`, `choice` and `score`.** These are the playground's decide types. d1's spans,
  numbers, dates and boxes (pointer reads, grids) aren't ported, and no pictures or audio are
  passed.
- **The recommended config comes from the model, not from code.** `d1.mjs` fetches each export's
  `config.json` and `calibration.json` from the pinned revision. The first version hardcoded
  d1-2B's temperature of 1.337; d1-Omni-2B's own is 3.383. Everything else matches: code
  scheme 2, `set` attention, 16 questions a row.
- **The log-softmax is skipped.** It shifts every logit of a slot by the same constant, which the
  final softmax cancels, so it doesn't change the answer.
- **Scores answer their median level**, as d1's API does by default, not the probability-weighted
  mean Jev reports.
- **The two repos' host code is byte-identical** (compared file by file), except `lfm3.py`
  registering the Omni family with the same lead.

**Verification.**
- `tools/reference/d1_reference.py` runs LiquidONNX's own d1 session: the pinned commit, CPU EP,
  `decoder_q4`, in Liquid's documented environment. It runs 6 requests per model and records the
  answers and every decoder feed.
- The cases cover the ticket preset; a JSON state with Unicode; a state containing `<|im_end|>`,
  `<|im_start|>` and `</think>` (escaping); 30 options (two-letter codes); 18 questions (two
  rows); single-letter labels (kept as their own codes); and 2- and 10-level scores.
- `tools/check_d1.mjs` packs the same requests in JavaScript with each model's own settings and
  runs the same decoder on onnxruntime-node. For both models, all rows are identical
  (`input_ids`, `question_ids`, `slot_positions`), and the answers match to 7e-10 (d1-2B) and
  6e-9 (d1-Omni-2B).
- `test/d1-core.test.mjs` covers layout, row splitting, escaping, codes, buckets and readout
  without the model.

**Browser constraints found by running it.**
- Every quantized d1 decoder uses `GatherBlockQuantized` for its embeddings, so WASM can't run
  them, and the fp16/fp32 decoders exceed WASM memory. d1 is WebGPU only and says so before
  downloading.
- On the one GPU here (Chromium's SwiftShader software adapter, which LiquidONNX documents as
  breaking onnxruntime-web's attention), d1-2B ran end to end. It agreed with the reference on
  2 of 3 answers on the ticket preset; urgency came out 0 where the reference says 1. Real-GPU
  numbers are not verified.

## Reproducing everything

```bash
npm test                                                   # unit tests (incl. Beveridge feature parity) + smoke test
npm install --no-save onnxruntime-node @huggingface/transformers

node tools/check_kev.mjs                                   # Kev: card packing vs kev-core, then the model

uv run tools/export_beveridge.py                           # Beveridge: export + Python reference answers
uv run tools/reference/bev_features_reference.py           # rewrites test/fixtures/bev-features.json
node tools/check_beveridge.mjs                             # JS pipeline vs the Python answers

uvx --from huggingface_hub hf download LiquidAI/d1-2B-ONNX --revision 2fd61486312020c30a1e3aa5aa677424672b2b37 \
    --local-dir models/d1-2B-ONNX                          # whole folder (large: every precision)
uv run tools/reference/d1_reference.py models/d1-2B-ONNX test/fixtures/d1-reference.json
node tools/check_d1.mjs models/d1-2B-ONNX test/fixtures/d1-reference.json
# d1-Omni-2B: LiquidAI/d1-Omni-2B-ONNX @1b702520237e41b5e9d8bbbb128c84e5becd0b19, d1-omni-reference.json
```

The Python tools declare their dependencies inline (PEP 723), so `uv run` builds each environment
on its own: CPU-only PyTorch, and Liquid's pinned LiquidONNX. Fetching a whole d1 export folder
downloads every precision (~20 GB). To fetch less, take the host code (`*.py`, `*.json`,
`*.jinja`), `onnx/decoder_q4*`, `onnx/vision_encoder_q8*`, and on Omni `onnx/audio_encoder.onnx*`.
