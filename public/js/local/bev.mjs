import { decideItem, formatAnswers, loadHead } from "./bev-head.mjs";
import { buildItem, offsetTokenizer } from "./bev-prompt.mjs";
import { enqueue } from "./queue.mjs";

// Runs Beveridge-Large-C in this tab: the ModernBERT encoder through onnxruntime-web (WebGPU,
// falling back to WASM) and the decision head in plain JavaScript (bev-head.mjs). The files
// come from this playground's server (models/beveridge-large-c/, made by
// tools/export_beveridge.py); the ~400 MB encoder is kept in the Cache API after the first load.

const ORT_URL = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort.webgpu.min.mjs";
const TRANSFORMERS_URL = "https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.min.js";
const CACHE = "system-one-playground-models";

let session = null;

// Fetches a large file with progress, through the Cache API when available.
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
  const reader = response.body.getReader();
  const chunks = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    if (total) onProgress?.(`Downloading ${label} ${Math.floor((loaded / total) * 100)}% (${Math.round(loaded / 1e6)} / ${Math.round(total / 1e6)} MB)`);
  }
  const bytes = new Uint8Array(loaded);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  try {
    await cache?.put(url, new Response(bytes));
  } catch {
    // Quota exceeded or caching unavailable: it just downloads again next time.
  }
  return bytes;
}

async function open(baseUrl, onProgress) {
  const startedAt = performance.now();
  const manifest = await fetch(`${baseUrl}manifest.json`).then((r) => {
    if (!r.ok) throw new Error("Beveridge has not been converted yet: run tools/export_beveridge.py.");
    return r.json();
  });
  onProgress?.("Loading onnxruntime-web and the tokenizer…");
  const [ort, transformers] = await Promise.all([import(ORT_URL), import(TRANSFORMERS_URL)]);
  ort.env.wasm.numThreads = Math.min(4, navigator.hardwareConcurrency || 1);

  // Built straight from the tokenizer files next to the model (no global transformers.js
  // settings to change, which the Kev runner shares).
  const [tokenizerJson, tokenizerConfig] = await Promise.all(
    ["tokenizer.json", "tokenizer_config.json"].map((name) => fetch(`${baseUrl}${name}`).then((r) => r.json())),
  );
  const tok = offsetTokenizer(new transformers.PreTrainedTokenizer(tokenizerJson, tokenizerConfig));
  const head = await loadHead(baseUrl);

  const graph = await fetchBytes(`${baseUrl}${manifest.encoder}`, onProgress, "Beveridge graph");
  const weights = await fetchBytes(`${baseUrl}${manifest.encoder_data}`, onProgress, "Beveridge");
  onProgress?.("Compiling the encoder…");
  const options = (provider) => ({ executionProviders: [provider], externalData: [{ path: manifest.encoder_data, data: weights }] });
  let encoder;
  let device = "webgpu";
  try {
    if (!(await navigator.gpu?.requestAdapter())) throw new Error("no WebGPU adapter");
    encoder = await ort.InferenceSession.create(graph, options("webgpu"));
  } catch (failure) {
    console.warn("Beveridge on WebGPU unavailable, using WASM:", failure);
    device = "wasm";
    encoder = await ort.InferenceSession.create(graph, options("wasm"));
  }
  const dim = manifest.value_dim;
  const encodeFn = async (ids, valueFeatures, valueScale) => {
    const n = ids.length;
    const out = await encoder.run({
      input_ids: new ort.Tensor("int64", BigInt64Array.from(ids, BigInt), [1, n]),
      attention_mask: new ort.Tensor("int64", new BigInt64Array(n).fill(1n), [1, n]),
      value_features: new ort.Tensor("float32", valueFeatures, [1, n, dim]),
      value_scale: new ort.Tensor("float32", new Float32Array([valueScale]), [1]),
    });
    const hidden = out.last_hidden_state;
    return hidden.location === "cpu" || !hidden.getData ? hidden.data : await hidden.getData();
  };
  onProgress?.(`Warming up on ${device}…`);
  await decideItem(head, tok, encodeFn, buildItem("warm up", { w: { type: "noul", instructions: "ready?" } }));
  return { head, tok, encodeFn, device, quantization: manifest.quantization, loadMs: Math.round(performance.now() - startedAt) };
}

function load(baseUrl, onProgress) {
  if (!session) {
    session = open(baseUrl, onProgress).catch((failure) => {
      session = null;
      throw failure;
    });
  }
  return session;
}

// Same envelope as /api/run, so the results view treats it like any other model.
export function runBeveridge(body, descriptor, { onProgress } = {}) {
  return enqueue(async () => {
    const base = { task: "decide", target: descriptor.id, provider: "browser", label: descriptor.label, requested_model: descriptor.model };
    try {
      const wasLoaded = Boolean(session);
      const bev = await load(descriptor.files, onProgress);
      onProgress?.(`Running on ${bev.device}…`);
      const startedAt = performance.now();
      const item = buildItem(body.state, body.questions);
      const { answers: raw, tokens } = await decideItem(bev.head, bev.tok, bev.encodeFn, item);
      return {
        ok: true,
        ...base,
        model: `${descriptor.model} (${bev.quantization})`,
        answers: formatAnswers(item, raw, body.questions),
        usage: { input_tokens: tokens, output_tokens: 0, cost: 0 },
        meta: { served_by: `${bev.device} · onnxruntime-web`, ...(wasLoaded ? {} : { load_ms: bev.loadMs }) },
        latency_ms: Math.round(performance.now() - startedAt),
        mock: false,
        upstream: { method: "local", url: `${bev.device}://${descriptor.model}`, headers: {}, body: { questions: Object.keys(item.questions).length } },
      };
    } catch (failure) {
      return { ok: false, ...base, status: 500, error: `Local Beveridge failed: ${failure?.message || failure}`, hint: "Check the browser console. The encoder needs ~1.5 GB of free memory while loading." };
    }
  });
}
