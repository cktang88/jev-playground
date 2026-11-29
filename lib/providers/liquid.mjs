import { upstreamError } from "./shared.mjs";

// Liquid AI's own API for its hosted d1 decision models (docs.liquid.ai/lfm/models/d1).
// Request:  POST {base}/decisions/v1/systemone  { model, state, questions, images? }
//           images: data URLs (PNG/JPEG/WebP), up to 8, exactly 1 with a box question;
//           the whole JSON body under 4.5 MB.
// Response: { model, answers, usage: { input_tokens, output_tokens } }   (output is never billed)
//
// Why a direct provider: d1.3-ultra (released 2026-11-27, Liquid's announcement on X) is live on
// Liquid's console and API first; OpenRouter's listing was "coming soon" and Liquid's docs had no
// entry yet as of 2026-11-29. Its id here, "d1.3-ultra", follows Liquid's naming (d1.2-ultra) and
// is unconfirmed until a live call answers it.

const DECIDE_TYPES = ["noul", "choice", "score", "box"];
const MAX_BODY_BYTES = 4.5 * 1000 * 1000;

const MODELS = [
  {
    model: "d1.3-ultra",
    label: "Liquid: d1.3-ultra (newest, Liquid API)",
    notes: "Released 2026-11-27: Liquid's newest decision model, reported #1 on Artificial Analysis' Decision Index v2.1 (76.4). Live on Liquid's own API; not yet on OpenRouter or in Liquid's docs.",
  },
  {
    model: "d1.2-ultra",
    label: "Liquid: d1.2-ultra (Liquid API)",
    notes: "Liquid's documented most capable model (2026-11-16 on OpenRouter).",
  },
  {
    model: "d1.2",
    label: "Liquid: d1.2 (Liquid API)",
    price: 0.02,
    notes: "Liquid's default hosted decision model: faster, under half the price.",
  },
];

const HINTS = {
  401: "Set LIQUID_API_KEY to a key from console.liquid.ai (Dashboard > API Keys; keys start with liquid_).",
  404: "Liquid's API doesn't know this model id. Check console.liquid.ai for the current ids.",
  413: "Liquid takes JSON bodies under 4.5 MB: send fewer or smaller images.",
  422: "Liquid rejected a question (older models answer only noul, choice and score).",
};

function describe(row, source) {
  return {
    id: `liquid:${row.model}`,
    provider: "liquid",
    model: row.model,
    label: row.label || row.model,
    task: "decide",
    types: row.types || DECIDE_TYPES,
    vision: true,
    context_length: 65536,
    pricing: { input_per_mtok: row.price ?? 0.042 },
    limits: { max_items: 128, max_images: 8 },
    notes: row.notes,
    source,
  };
}

export default {
  id: "liquid",
  label: "Liquid AI",
  tasks: ["decide"],
  docs: "https://docs.liquid.ai/lfm/models/d1",

  status(config) {
    const configured = Boolean(config.liquid.apiKey);
    return {
      configured,
      missing: configured ? [] : ["LIQUID_API_KEY"],
      hint: configured ? undefined : "Create a key at console.liquid.ai (Dashboard > API Keys) and set LIQUID_API_KEY.",
    };
  },

  curated() {
    return MODELS.map((row) => describe(row, "curated"));
  },

  describeCustom(model) {
    return describe({ model, label: model, notes: "Custom model id — not in the catalog." }, "custom");
  },

  validate(input) {
    const boxes = Object.values(input.items).filter((q) => q.type === "box").length;
    if (boxes && input.images.length !== 1) {
      return { message: "Liquid answers box questions on exactly one image.", hint: "Send one image with box questions." };
    }
    const bytes = JSON.stringify({ state: input.state, questions: input.items }).length + input.images.reduce((n, image) => n + image.dataUrl.length, 0);
    if (bytes > MAX_BODY_BYTES) {
      return { message: `The request would be about ${(bytes / 1e6).toFixed(1)} MB; Liquid takes under 4.5 MB.`, hint: "Send fewer or smaller images." };
    }
    return null;
  },

  buildRequest({ descriptor, input, config }) {
    const body = { model: descriptor.model, state: input.state, questions: input.items };
    if (input.images.length) body.images = input.images.map((image) => image.dataUrl);
    return {
      url: `${config.liquid.baseUrl}/decisions/v1/systemone`,
      headers: { Authorization: `Bearer ${config.liquid.apiKey}`, "Content-Type": "application/json" },
      body,
    };
  },

  parseResponse({ status, json }) {
    if (status < 200 || status >= 300) {
      const detail = typeof json?.detail === "string" ? json.detail : Array.isArray(json?.detail) ? json.detail.map((d) => d?.msg || JSON.stringify(d)).join("; ") : null;
      throw upstreamError(status, json?.error?.message || json?.message || detail, HINTS);
    }
    if (!json || typeof json !== "object" || !json.answers) throw upstreamError(502, "Liquid returned a response without answers.");
    return {
      model: json.model,
      answers: json.answers,
      usage: { ...(json.usage || {}), input_tokens: json.usage?.input_tokens ?? 0, output_tokens: json.usage?.output_tokens ?? 0 },
      meta: json.id ? { id: json.id } : {},
    };
  },
};
