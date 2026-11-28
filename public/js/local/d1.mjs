import { decodeRows, packRows } from "./d1-core.mjs";
import { enqueue } from "./queue.mjs";

// Runs Liquid AI's d1-2B in this tab with onnxruntime-web, using Liquid's published ONNX export
// (LiquidAI/d1-2B-ONNX) and LiquidONNX's WebGPU guidance: the native WebGPU EP
// (onnxruntime-web's webgpu build), decoder_q4f16 (~1.6 GB) with float32 MatMulNBits accumulation,
// rows under 8,192 tokens; GPUs without shader-f16 run decoder_q4 (~1.7 GB, rows up to 4,096
// tokens, LiquidONNX's limit for q4 on WebGPU). d1 needs WebGPU: every quantized d1 decoder stores
// its embeddings with GatherBlockQuantized, which onnxruntime-web's WASM backend can't run, and the
// unquantized ones (3.5-7.8 GB) don't fit in WASM memory. Text only here: no pictures are passed
// (empty image/video feature inputs).

const ORT_URL = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort.webgpu.min.mjs";
const TRANSFORMERS_URL = "https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.min.js";
const REVISION = "2fd61486312020c30a1e3aa5aa677424672b2b37";
const BASE = `https://huggingface.co/LiquidAI/d1-2B-ONNX/resolve/${REVISION}/`;
const HIDDEN = 2048;
const CACHE = "system-one-playground-models";

let session = null;

// Large downloads with progress, through the Cache API when it has room.
async function fetchBytes(url, onProgress, label) {
  let cache = null;
  try {
    cache = await caches.open(CACHE);
    const hit = await cache.match(url);
    if (hit) {
      onProgress?.(`Loading ${label} from browser cache…`);
      return new Uint8Array(await hit.arrayBuffer());
    }
  } catch {
    cache = null;
  }
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} returned ${response.status}`);
  const total = Number(response.headers.get("content-length")) || 0;
  const bytes = new Uint8Array(total || 0);
  const chunks = total ? null : [];
  const reader = response.body.getReader();
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (chunks) chunks.push(value);
    else bytes.set(value, loaded);
    loaded += value.length;
    if (total > 1e6) onProgress?.(`Downloading ${label} ${Math.floor((loaded / total) * 100)}% (${Math.round(loaded / 1e6)} / ${Math.round(total / 1e6)} MB)`);
  }
  const out = chunks ? new Uint8Array(await new Blob(chunks).arrayBuffer()) : bytes;
  try {
    await cache?.put(url, new Response(out));
  } catch {
    // Quota exceeded (it is a large file): it simply downloads again next time.
  }
  return out;
}

async function open(onProgress) {
  const startedAt = performance.now();
  onProgress?.("Loading onnxruntime-web and the d1 tokenizer…");
  const [ort, transformers, tokenizerJson, tokenizerConfig] = await Promise.all([
    import(ORT_URL),
    import(TRANSFORMERS_URL),
    fetch(`${BASE}tokenizer.json`).then((r) => r.json()),
    fetch(`${BASE}tokenizer_config.json`).then((r) => r.json()),
  ]);
  ort.env.wasm.numThreads = Math.min(4, navigator.hardwareConcurrency || 1);
  const tokenizer = new transformers.PreTrainedTokenizer(tokenizerJson, tokenizerConfig);
  const encode = (text) => Array.from(tokenizer(text, { add_special_tokens: false }).input_ids.data, Number);
  const specialTokens = tokenizerJson.added_tokens.filter((t) => t.special).map((t) => t.content);

  let adapter = null;
  try {
    adapter = await navigator.gpu?.requestAdapter();
  } catch {
    adapter = null;
  }
  if (!adapter) throw new Error("this browser has no WebGPU, which d1 needs.");
  // q4f16 needs fp16 shaders; otherwise q4 (fp32 activations) on WebGPU, for rows up to 4,096 tokens.
  const f16 = adapter.features.has("shader-f16");
  const decoder = f16 ? "decoder_q4f16" : "decoder_q4";
  const maxRowTokens = f16 ? 8191 : 4096;
  const graph = await fetchBytes(`${BASE}onnx/${decoder}.onnx`, onProgress, "d1 graph");
  const weights = await fetchBytes(`${BASE}onnx/${decoder}.onnx_data`, onProgress, "d1-2B");
  onProgress?.("Compiling d1 for WebGPU…");
  const run = await ort.InferenceSession.create(graph, {
    executionProviders: [{ name: "webgpu", enableMatmulFp32Accumulation: true }],
    externalData: [{ path: `${decoder}.onnx_data`, data: weights }],
  });

  const int64 = (values, dims) => new ort.Tensor("int64", BigInt64Array.from(values, BigInt), dims);
  const forward = async (row) => {
    const n = row.ids.length;
    const out = await run.run({
      input_ids: int64(row.ids, [1, n]),
      attention_mask: int64(new Array(n).fill(1), [1, n]),
      position_ids: int64(Array.from({ length: n }, (_, i) => i), [1, n]),
      question_ids: int64(row.questionIds, [1, n]),
      slot_positions: int64(row.slots, [row.slots.length]),
      image_features: new ort.Tensor("float32", new Float32Array(0), [0, HIDDEN]),
      video_features: new ort.Tensor("float32", new Float32Array(0), [0, HIDDEN]),
    }, ["logits"]);
    const logits = out.logits;
    const data = logits.location === "cpu" || !logits.getData ? logits.data : await logits.getData();
    const vocab = logits.dims[1];
    return { at: (slot, id) => Number(data[slot * vocab + id]) };
  };

  onProgress?.("Warming up on WebGPU…");
  const warm = packRows({ encode, specialTokens, state: "warm up", questions: { w: { type: "noul", instructions: "Ready?" } } });
  await forward(warm[0]);
  return { encode, specialTokens, forward, maxRowTokens, device: "webgpu", dtype: f16 ? "q4f16" : "q4", loadMs: Math.round(performance.now() - startedAt) };
}

function load(onProgress) {
  if (!session) {
    session = open(onProgress).catch((failure) => {
      session = null;
      throw failure;
    });
  }
  return session;
}

// Same envelope as /api/run.
export function runD1(body, descriptor, { onProgress } = {}) {
  return enqueue(async () => {
    const base = { task: "decide", target: descriptor.id, provider: "browser", label: descriptor.label, requested_model: descriptor.model };
    try {
      const wasLoaded = Boolean(session);
      const d1 = await load(onProgress);
      onProgress?.(`Running on ${d1.device}…`);
      const startedAt = performance.now();
      const rows = packRows({ encode: d1.encode, specialTokens: d1.specialTokens, state: body.state, questions: body.questions, maxRowTokens: d1.maxRowTokens });
      const logits = [];
      for (const row of rows) logits.push(await d1.forward(row));
      const answers = decodeRows(rows, body.questions, (r) => logits[r]);
      return {
        ok: true,
        ...base,
        model: `${descriptor.model} (${d1.dtype})`,
        answers,
        usage: { input_tokens: rows.reduce((n, row) => n + row.ids.length, 0), output_tokens: 0, cost: 0 },
        meta: { served_by: `${d1.device} · onnxruntime-web`, rows: rows.length, ...(wasLoaded ? {} : { load_ms: d1.loadMs }) },
        latency_ms: Math.round(performance.now() - startedAt),
        mock: false,
        upstream: { method: "local", url: `${d1.device}://LiquidAI/d1-2B-ONNX@${REVISION.slice(0, 7)}`, headers: {}, body: { rows: rows.map((row) => ({ tokens: row.ids.length, questions: row.names })) } },
      };
    } catch (failure) {
      return { ok: false, ...base, status: 500, error: `Local d1 failed: ${failure?.message || failure}`, hint: "d1-2B needs WebGPU (recent Chrome/Edge; Safari/Firefox with WebGPU enabled), a ~1.6 GB download, and ~2 GB of free GPU memory." };
    }
  });
}
