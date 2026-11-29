import { newReference, perMillion, upstreamError } from "./shared.mjs";

// OpenRouter's alpha System One routers:
// Decisions:   POST {base}/api/alpha/decisions    { model, state, questions, assets?, session_id?, provider? }
//              many decision models (TypeSafe Jev, OpenAI Luna, Cloudflare Clef, Perplexity, Liquid, ...)
// Extractions: POST {base}/api/alpha/extractions  { model, state, fields, assets?, reference_date?, provider? }
//              extraction models (Cloudflare Clairic)
// Response: { model, provider?, id?, answers, usage: { input_tokens, output_tokens, cost?, ... },
//             truncated?, state_text? (extractions) }

const DECIDE_BASIC = ["noul", "choice", "score"];
const DECIDE_ALL = [...DECIDE_BASIC, "box"];
// OpenRouter's Extractions API exposes Clairic's original 9 field types (no compute, boolean,
// enum, object), and per type only the parameters that work end to end: its schema's keys
// that Cloudflare's current API also accepts. Checked live 2026-11-28: OpenRouter's schema
// allows null_threshold on text/number/list, and Cloudflare then rejects it (HTTP 422).
const EXTRACT_TYPES = ["text", "number", "date", "time", "datetime", "duration", "list", "estimate", "forecast"];
const EXTRACT_PARAMS = {
  text: [],
  number: ["unit", "decimals", "integer"],
  date: ["null_threshold"],
  time: ["null_threshold"],
  datetime: ["null_threshold"],
  duration: ["unit", "decimals", "integer", "null_threshold"],
  list: ["items", "unit", "decimals", "integer"],
  estimate: ["min", "max", "step", "scale", "unit"],
  forecast: ["horizon", "interval", "min", "max", "scale", "unit"],
};
const EXTRACT_IMAGE_FORMATS = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };

// Hand-curated rows: shown even when live discovery is off or fails, and used to
// enrich live rows with facts the models API does not expose (supported types, notes).
const CURATED = [
  {
    model: "typesafe/jev-1.14",
    label: "TypeSafe: Jev 1.14",
    types: DECIDE_ALL,
    vision: true,
    context_length: 262144,
    pricing: { input_per_mtok: 0.042 },
    notes: "Latest Jev. The only model documented to answer Box questions.",
  },
  {
    model: "typesafe/jev-1.13",
    label: "TypeSafe: Jev 1.13",
    types: DECIDE_BASIC,
    vision: true,
    context_length: 262144,
    pricing: { input_per_mtok: 0.042 },
  },
  {
    model: "~typesafe/jev-latest",
    label: "TypeSafe: Jev Latest (alias)",
    types: DECIDE_ALL,
    vision: true,
    pricing: { input_per_mtok: 0.042 },
    notes: "Router alias. Its endpoint list has been empty before; prefer a pinned version if it 404s.",
  },
  {
    model: "openai/gpt-6-luna-decisions",
    label: "OpenAI: GPT-6 Luna Decisions",
    types: DECIDE_BASIC,
    vision: true,
    context_length: 1050000,
    pricing: { input_per_mtok: 0.1 },
  },
  {
    model: "cloudflare/clef",
    label: "Cloudflare: Clef (via OpenRouter)",
    types: DECIDE_BASIC,
    vision: true,
    context_length: 65537,
    pricing: { input_per_mtok: 0.24 },
  },
  {
    model: "cloudflare/clef-flash",
    label: "Cloudflare: Clef Flash (via OpenRouter)",
    types: DECIDE_BASIC,
    vision: true,
    context_length: 24576,
    pricing: { input_per_mtok: 0.038 },
  },
  {
    model: "jaredpalmer/kev-4b",
    label: "Kev 4B",
    types: DECIDE_BASIC,
    vision: false,
    context_length: 8192,
    pricing: { input_per_mtok: 0.042 },
    notes: "Open decision model trained to TypeSafe's System One contract; big sibling of the local Kev 0.6B.",
  },
  // Liquid's hosted d1 line on OpenRouter, checked 2026-11-28 against the served `model`
  // field and Liquid's docs (docs.liquid.ai/lfm/models/d1, /lfm/help/deprecations):
  // liquid/d1-ultra serves the original 2026-10-15 snapshot, which Liquid has deprecated in
  // favour of d1.2-ultra (still served, no longer updated, Noul/Choice/Score only). There is
  // no d1.3 here yet: Liquid released d1.3-ultra on 2026-11-27 on its own API first, with
  // OpenRouter "coming soon" (lib/providers/liquid.mjs). The ~latest alias resolved to
  // d1.2-ultra-20261116 on 2026-11-29; live discovery will list d1.3-ultra when OpenRouter does.
  {
    model: "liquid/d1.2-ultra",
    label: "LiquidAI: d1.2-ultra (latest on OpenRouter)",
    types: DECIDE_ALL,
    vision: true,
    context_length: 65536,
    pricing: { input_per_mtok: 0.042 },
    notes: "Snapshot 2026-11-16. The newest d1-ultra on OpenRouter; Liquid released d1.3-ultra on 2026-11-27 on its own API first (see the Liquid AI provider).",
  },
  {
    model: "liquid/d1-ultra",
    label: "LiquidAI: d1-ultra (deprecated, 2026-10-15)",
    types: DECIDE_BASIC,
    vision: true,
    context_length: 32768,
    pricing: { input_per_mtok: 0.042 },
    notes: "The original d1-ultra (serves liquid/d1-ultra-20261015). Deprecated by Liquid: still served, no longer updated, Noul/Choice/Score only. Liquid recommends d1.2-ultra.",
  },
  {
    model: "~liquid/d1-ultra-latest",
    label: "LiquidAI: d1-ultra Latest (alias)",
    types: DECIDE_ALL,
    vision: true,
    context_length: 65536,
    pricing: { input_per_mtok: 0.042 },
    notes: "Router alias for the newest d1-ultra: resolved to d1.2-ultra-20261116 on 2026-11-28 (check the 'Served by' column).",
  },
  {
    // Listed under the decisions modality, but served by the Extractions endpoint.
    model: "cloudflare/clairic",
    label: "Cloudflare: Clairic (via OpenRouter)",
    task: "extract",
    types: EXTRACT_TYPES,
    vision: true,
    context_length: 65536,
    pricing: { input_per_mtok: 0.1 },
    notes: "Clairic through OpenRouter's alpha Extractions API (served by Cloudflare). Older API surface than Cloudflare direct: 9 field types (no compute, boolean or enum), no nullable / knowledge / source_only / constraints, null_threshold only on dates, times and durations, generation metadata stripped. $0.10/M input.",
  },
  {
    model: "perplexity/pplx-decider-v1.2",
    label: "Perplexity: Decider v1.2",
    types: DECIDE_BASIC,
    vision: true,
    context_length: 262144,
    pricing: { input_per_mtok: 0.02 },
  },
];

const HINTS = {
  401: "Set OPENROUTER_API_KEY in the server environment.",
  402: "OpenRouter credits are exhausted; top up the account.",
  403: "The API key lacks permission for this model.",
  404: "OpenRouter does not know this model id, or it has no live endpoint. Pick a pinned model from the catalog.",
};

function describe(row, source) {
  return {
    id: `openrouter:${row.model}`,
    provider: "openrouter",
    model: row.model,
    label: row.label || row.model,
    task: row.task || "decide",
    types: row.types || DECIDE_BASIC,
    vision: Boolean(row.vision),
    context_length: row.context_length,
    pricing: row.pricing || {},
    limits: row.limits || {},
    notes: row.notes,
    source,
  };
}

// Images use TypeSafe's `assets` format: each image gets a unique reference string
// and that reference is placed in the state where the image belongs.
function attachImages(state, images) {
  if (images.length === 0) return { state, assets: undefined };
  const assets = {};
  const refs = images.map((image) => {
    const ref = newReference();
    assets[ref] = { type: "image", format: image.mime === "image/png" ? "png" : "jpg", data_base64: image.base64 };
    return ref;
  });
  if (Array.isArray(state)) return { state: [...state, ...refs], assets };
  const base = typeof state === "string" ? { text: state } : { ...state };
  refs.forEach((ref, index) => {
    let key = `image_${index + 1}`;
    while (key in base) key = `_${key}`;
    base[key] = ref;
  });
  return { state: base, assets };
}

// Extraction state is one string; an image is read where its reference is written, so each
// reference goes on its own line after the text (spans into the text are unaffected).
function attachExtractionImages(state, images) {
  if (images.length === 0) return { state, assets: undefined };
  const assets = {};
  const refs = images.map((image) => {
    const ref = newReference();
    assets[ref] = { type: "image", format: EXTRACT_IMAGE_FORMATS[image.mime], data_base64: image.base64 };
    return ref;
  });
  return { state: state ? `${state}\n\n${refs.join("\n")}` : "", assets };
}

export default {
  id: "openrouter",
  label: "OpenRouter",
  tasks: ["decide", "extract"],
  docs: "https://openrouter.ai/docs/api/api-reference/alphadecisions/submit-a-decisions-questions-and-answers-request",

  status(config) {
    const configured = Boolean(config.openrouter.apiKey);
    return {
      configured,
      missing: configured ? [] : ["OPENROUTER_API_KEY"],
      hint: configured ? undefined : "Get a key at https://openrouter.ai/settings/keys and set OPENROUTER_API_KEY.",
    };
  },

  curated() {
    return CURATED.map((row) => describe(row, "curated"));
  },

  // The models API is public, so discovery works without a key.
  async discover(config, fetchImpl = fetch) {
    const response = await fetchImpl(`${config.openrouter.baseUrl}/api/v1/models?output_modalities=decisions`, {
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error(`models API returned ${response.status}`);
    const payload = await response.json();
    const curated = new Map(CURATED.map((row) => [row.model, row]));
    return (payload.data || []).map((entry) => {
      const known = curated.get(entry.id) || {};
      return describe(
        {
          ...known,
          model: entry.id,
          label: known.label || entry.name,
          vision: (entry.architecture?.input_modalities || []).includes("image"),
          context_length: entry.context_length || known.context_length,
          pricing: { input_per_mtok: perMillion(entry.pricing?.prompt) ?? known.pricing?.input_per_mtok },
        },
        "live",
      );
    });
  },

  describeCustom(model, task) {
    const types = task === "extract" ? EXTRACT_TYPES : DECIDE_ALL;
    return describe({ model, label: model, task, types, notes: "Custom model id — not in the catalog." }, "custom");
  },

  validate(input, descriptor, task) {
    if (task?.id === "extract") {
      for (const [id, field] of Object.entries(input.items)) {
        const allowed = new Set(["type", "instructions", ...(EXTRACT_PARAMS[field.type] || [])]);
        const extra = Object.keys(field).filter((key) => !allowed.has(key));
        if (extra.length) {
          return {
            message: `Field "${id}" (${field.type}) uses ${extra.join(", ")}, which OpenRouter's Extractions API doesn't pass to Clairic.`,
            hint: "Remove it, or pick Clairic on Cloudflare directly, which has the full current API (see docs/CLOUDFLARE_NOTES.md).",
          };
        }
      }
      return null;
    }
    if (input.images.some((image) => image.mime === "image/webp")) {
      return { message: "OpenRouter decisions accept PNG and JPEG images only.", hint: "Convert WebP images to PNG or JPEG." };
    }
    return null;
  },

  buildRequest({ task, descriptor, input, config }) {
    const headers = {
      Authorization: `Bearer ${config.openrouter.apiKey}`,
      "Content-Type": "application/json",
      "HTTP-Referer": config.openrouter.referer,
      "X-Title": config.openrouter.title,
    };
    const provider = input.options.provider && typeof input.options.provider === "object" ? { ...input.options.provider } : null;
    if (task?.id === "extract") {
      const { state, assets } = attachExtractionImages(input.state, input.images);
      const body = { model: descriptor.model, state, fields: input.items };
      if (assets) body.assets = assets;
      if (input.options.reference_date) body.reference_date = input.options.reference_date;
      if (typeof input.options.session_id === "string") body.session_id = input.options.session_id;
      // Quantiles and state text are the serving provider's options, forwarded by slug
      // (confirmed live: provider.options.cloudflare.{include_quantiles, return_state_text}).
      const cloudflare = {};
      if (input.options.include_quantiles) cloudflare.include_quantiles = true;
      if (input.options.return_state_text) cloudflare.return_state_text = true;
      const routed = provider || (Object.keys(cloudflare).length ? {} : null);
      if (Object.keys(cloudflare).length) routed.options = { ...(routed.options || {}), cloudflare: { ...(routed.options?.cloudflare || {}), ...cloudflare } };
      if (routed) body.provider = routed;
      return { url: `${config.openrouter.baseUrl}/api/alpha/extractions`, headers, body };
    }
    const { state, assets } = attachImages(input.state, input.images);
    const body = { model: descriptor.model, state, questions: input.items };
    if (assets) body.assets = assets;
    if (typeof input.options.session_id === "string") body.session_id = input.options.session_id;
    if (provider) body.provider = provider;
    const usesBox = Object.values(input.items).some((item) => item.type === "box");
    if (assets || usesBox) headers["TypeSafe-Danger-Zone-Images"] = "true";
    return { url: `${config.openrouter.baseUrl}/api/alpha/decisions`, headers, body };
  },

  parseResponse({ status, json }) {
    if (status < 200 || status >= 300) {
      throw upstreamError(status, json?.error?.message || json?.message, HINTS);
    }
    if (!json || typeof json !== "object" || !json.answers) {
      throw upstreamError(502, "OpenRouter returned a response without answers.");
    }
    const meta = { id: json.id, served_by: json.provider };
    if (typeof json.truncated === "boolean") meta.truncated = json.truncated;
    if (typeof json.state_text === "string") meta.state_text = json.state_text;
    return {
      model: json.model,
      answers: json.answers,
      usage: {
        ...(json.usage || {}),
        input_tokens: json.usage?.input_tokens ?? 0,
        output_tokens: json.usage?.output_tokens ?? 0,
        cost: json.usage?.cost,
      },
      meta,
    };
  },
};
