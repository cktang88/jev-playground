import { decode, pack } from "./kev-core.mjs";
import { enqueue } from "./queue.mjs";

// Runs Kev 0.6B in this tab with transformers.js. WebGPU + q4f16 is the fast path (the
// model card's recommended variant: fp16 activations, 4-bit weights, ~335 MB); GPUs without
// shader-f16 use WebGPU + q4 (fp32 activations, ~375 MB). Kev needs WebGPU: both published
// graphs store the embeddings with GatherBlockQuantized, which onnxruntime-web's WASM backend
// cannot run. Weights download once and stay in the browser cache.

const TRANSFORMERS_URL = "https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.min.js";
export const KEV_REPO = "onnx-community/kev-0.6b-ONNX";

let session = null;

// Ordered from fastest to most compatible; each is tried until one loads.
export async function candidateBackends() {
  let adapter = null;
  try {
    adapter = await navigator.gpu?.requestAdapter();
  } catch {
    adapter = null;
  }
  if (!adapter) {
    // No WASM fallback: Kev's graphs use GatherBlockQuantized, which the WASM backend lacks.
    throw new Error("this browser has no WebGPU, which Kev needs.");
  }
  const backends = [];
  if (adapter.features.has("shader-f16")) backends.push({ device: "webgpu", dtype: "q4f16" });
  backends.push({ device: "webgpu", dtype: "q4" });
  return backends;
}

// Sums download progress across every file transformers.js fetches.
function progressTracker(onProgress) {
  const files = new Map();
  return (event) => {
    if (event.status === "progress" && event.total) files.set(event.file, { loaded: event.loaded, total: event.total });
    else if (event.status === "done" && files.has(event.file)) files.get(event.file).loaded = files.get(event.file).total;
    else return;
    let loaded = 0;
    let total = 0;
    for (const file of files.values()) {
      loaded += file.loaded;
      total += file.total;
    }
    if (total < 1e6) return; // config and tokenizer files: not worth a progress line
    onProgress?.(`Downloading Kev ${Math.floor((loaded / total) * 100)}% (${Math.round(loaded / 1e6)} / ${Math.round(total / 1e6)} MB)`);
  };
}

async function open(onProgress) {
  const startedAt = performance.now();
  onProgress?.("Loading transformers.js…");
  const { AutoTokenizer, PreTrainedModel, Tensor } = await import(TRANSFORMERS_URL);
  const tokenizer = await AutoTokenizer.from_pretrained(KEV_REPO);
  const progress_callback = progressTracker(onProgress);
  const backends = await candidateBackends();
  let model = null;
  let device;
  let dtype;
  let lastFailure;
  for (const backend of backends) {
    try {
      // Kev's graph is prefill-only, so it loads through the base class, which feeds
      // inputs by name ("assuming encoder-only architecture" in the console is expected).
      model = await PreTrainedModel.from_pretrained(KEV_REPO, { ...backend, progress_callback });
      ({ device, dtype } = backend);
      break;
    } catch (failure) {
      console.warn(`Kev on ${backend.device}/${backend.dtype} failed, trying the next backend:`, failure);
      lastFailure = failure;
    }
  }
  if (!model) throw lastFailure;
  const encode = (text) => Array.from(tokenizer(text, { add_special_tokens: false }).input_ids.data, Number);
  const infer = async (tokens) => {
    const ids = BigInt64Array.from(tokens, BigInt);
    const { logits } = await model({
      input_ids: new Tensor("int64", ids, [1, tokens.length]),
      attention_mask: new Tensor("int64", new BigInt64Array(tokens.length).fill(1n), [1, tokens.length]),
    });
    return Array.from(logits.type === "float32" ? logits.data : logits.to("float32").data);
  };
  // Warm up once (shader compilation on WebGPU) so measured latency is the real per-call cost.
  onProgress?.(`Warming up on ${device}…`);
  await infer(pack({ encode, state: "warm up", questions: { w: { type: "noul", instructions: "ready?" } } }).tokens);
  return { encode, infer, device, dtype, loadMs: Math.round(performance.now() - startedAt) };
}

export function loadKev(onProgress) {
  if (!session) {
    session = open(onProgress).catch((failure) => {
      session = null;
      throw failure;
    });
  }
  return session;
}

// body: the validated /api/run body (task decide). descriptor: the catalog row.
// Resolves to the same envelope shape /api/run returns, so the results view needs no special cases.
export function runKev(body, descriptor, { onProgress } = {}) {
  return enqueue(async () => {
    const base = { task: "decide", target: descriptor.id, provider: "browser", label: descriptor.label, requested_model: descriptor.model };
    try {
      const wasLoaded = Boolean(session);
      const kev = await loadKev(onProgress);
      onProgress?.(`Running on ${kev.device}…`);
      const startedAt = performance.now();
      const packed = pack({ encode: kev.encode, state: body.state, questions: body.questions });
      const answers = decode(packed.branches, await kev.infer(packed.tokens));
      return {
        ok: true,
        ...base,
        model: `${descriptor.model} (${kev.dtype})`,
        answers,
        usage: { input_tokens: packed.tokens.length, output_tokens: 0, cost: 0 },
        meta: {
          served_by: `${kev.device} · ${kev.dtype}`,
          state_tokens: packed.stateTokens,
          truncated: packed.truncated,
          ...(wasLoaded ? {} : { load_ms: kev.loadMs }),
        },
        latency_ms: Math.round(performance.now() - startedAt),
        mock: false,
        upstream: { method: "local", url: `${kev.device}://${descriptor.model}`, headers: {}, body: { tokens: packed.tokens.length, branches: packed.branches.map((branch) => ({ id: branch.id, options: branch.ends.length })) } },
      };
    } catch (failure) {
      return { ok: false, ...base, status: 500, error: `Local Kev failed: ${failure?.message || failure}`, hint: "Kev needs WebGPU (recent Chrome/Edge; Safari/Firefox with WebGPU enabled) and ~400 MB of free GPU memory." };
    }
  });
}
