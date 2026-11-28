import fs from "node:fs";
import path from "node:path";
import { badRequest } from "../errors.mjs";

// Models that run in the user's browser tab (WebGPU, WASM fallback). The server never runs
// them: it lists them, validates requests for them (`dry_run`), serves their files, and mocks
// them; public/js/local/ does the actual inference.

const KEV_06B = {
  model: "onnx-community/kev-0.6b-ONNX",
  label: "Kev 0.6B (local, in your browser)",
  types: ["noul", "choice", "score"],
  vision: false,
  context_length: 8192,
  pricing: { input_per_mtok: 0 },
  limits: { choice_options: [1, 255] },
  notes: "Runs on this machine's GPU via WebGPU (q4f16, ~335 MB, downloaded once from Hugging Face and cached). Needs WebGPU. Free, private, nothing leaves the tab.",
};

const BEVERIDGE = {
  model: "beveridge-large-c",
  label: "Beveridge-Large-C (local, in your browser)",
  types: ["noul", "choice", "score"],
  vision: false,
  context_length: 4096,
  pricing: { input_per_mtok: 0 },
  limits: { max_items: 16, choice_options: [1, 300], score_levels: [1, 300] },
  // Converted locally (it ships PyTorch weights only) and served from models/ by this server.
  localDir: "beveridge-large-c",
};

const D1_2B = {
  model: "LiquidAI/d1-2B-ONNX",
  label: "Liquid d1-2B (local, in your browser)",
  types: ["noul", "choice", "score"],
  vision: false,
  context_length: 8191,
  pricing: { input_per_mtok: 0 },
  limits: { choice_options: [1, 702], score_levels: [2, 10] },
  plainText: true,
  notes: "Liquid AI's 2B decision model, from its official ONNX export, on WebGPU (q4f16, ~1.6 GB, downloaded once from Hugging Face). Needs WebGPU. Free, private.",
};

const D1_OMNI_2B = {
  ...D1_2B,
  model: "LiquidAI/d1-Omni-2B-ONNX",
  label: "Liquid d1-Omni-2B (local, in your browser)",
  notes: "Liquid AI's 2B omni decision model (text, pictures, audio; text only here), from its official ONNX export, on WebGPU (q4f16, ~1.6 GB). Its own recommended config: calibration temperature 3.38. Needs WebGPU. Free, private.",
};
const D1_MODELS = new Set([D1_2B.model, D1_OMNI_2B.model]);

const EXPORT_HINT = "Convert it once with tools/export_beveridge.py (see README), then reload the page.";

function exported(config, row) {
  return row.localDir ? fs.existsSync(path.join(config.modelsDir, row.localDir, "manifest.json")) : true;
}

function describe(row, source, config) {
  const ready = exported(config, row);
  return {
    id: `browser:${row.model}`,
    provider: "browser",
    model: row.model,
    label: row.label,
    task: "decide",
    types: row.types,
    vision: row.vision,
    context_length: row.context_length,
    pricing: row.pricing,
    limits: row.limits,
    notes: row.localDir
      ? ready
        ? "ModernBERT-large decision model converted to ONNX (8-bit, ~420 MB) and served by this playground; runs on WebGPU, or on the CPU via WASM. Free, private."
        : `Not converted yet. ${EXPORT_HINT}`
      : row.notes,
    runtime: "browser",
    ...(row.localDir ? { files: `/models/${row.localDir}/`, available: ready } : {}),
    source,
  };
}

export default {
  id: "browser",
  label: "In your browser (WebGPU)",
  tasks: ["decide"],
  runtime: "browser",
  docs: "https://huggingface.co/onnx-community/kev-0.6b-ONNX",

  status() {
    return { configured: true, missing: [] };
  },

  curated(config) {
    return [KEV_06B, BEVERIDGE, D1_2B, D1_OMNI_2B].map((row) => describe(row, "curated", config));
  },

  // Request packing is model-specific, so arbitrary ONNX repos can't be run.
  describeCustom(model) {
    throw badRequest(`"${model}" can't run in the browser.`, `Supported locally: ${KEV_06B.model}, ${BEVERIDGE.model}, ${D1_2B.model}, ${D1_OMNI_2B.model}.`);
  },

  validate(input, descriptor) {
    if (descriptor.available === false) return { message: `${descriptor.label} has not been converted yet.`, hint: EXPORT_HINT };
    if (D1_MODELS.has(descriptor.model)) {
      // d1's prompt writes instructions and option descriptions as text.
      const structured = Object.entries(input.items).find(([, q]) =>
        typeof q.instructions !== "string" || (q.criteria && Object.values(q.criteria).some((v) => v !== null && typeof v !== "string")));
      if (structured) return { message: `d1 takes plain-text instructions and criteria ("${structured[0]}" has structured ones).`, hint: "Write them as text for d1." };
    }
    return null;
  },

  buildRequest({ descriptor, input }) {
    return {
      url: `browser://local/${descriptor.model}`,
      headers: {},
      body: { model: descriptor.model, state: input.state, questions: input.items },
    };
  },
};
