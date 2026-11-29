// All environment parsing lives here so providers receive plain values and tests
// can build a config without touching process.env.
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function loadConfig(env = process.env) {
  return {
    // Locally converted models (tools/export_beveridge.py), served to the browser at /models/.
    modelsDir: path.resolve(env.MODELS_DIR || path.join(ROOT, "models")),
    port: Number(env.PORT) || 4321,
    host: env.HOST || "127.0.0.1",
    // Extra Host header names the API accepts besides loopback and HOST ("*" = any).
    allowedHosts: (env.ALLOWED_HOSTS || "").split(",").map((name) => name.trim().toLowerCase()).filter(Boolean),
    mock: env.PLAYGROUND_MOCK === "1" || env.JEV_MOCK === "1",
    timeoutMs: Number(env.UPSTREAM_TIMEOUT_MS) || 60_000,
    defaults: {
      decide: env.DEFAULT_DECIDE_TARGET || `openrouter:${env.OPENROUTER_DECISIONS_MODEL || env.JEV_MODEL || "typesafe/jev-1.14"}`,
      extract: env.DEFAULT_EXTRACT_TARGET || "cloudflare:@cf/cloudflare/clairic",
    },
    openrouter: {
      apiKey: env.OPENROUTER_API_KEY || "",
      baseUrl: (env.OPENROUTER_BASE_URL || "https://openrouter.ai").replace(/\/+$/, ""),
      discover: env.OPENROUTER_DISCOVER !== "0",
      referer: env.OPENROUTER_REFERER || "http://localhost",
      title: env.OPENROUTER_TITLE || "System One Playground",
    },
    liquid: {
      apiKey: env.LIQUID_API_KEY || "",
      baseUrl: (env.LIQUID_BASE_URL || "https://api.liquid.ai").replace(/\/+$/, ""),
    },
    cloudflare: {
      accountId: env.CLOUDFLARE_ACCOUNT_ID || "",
      apiToken: env.CLOUDFLARE_API_TOKEN || env.CLOUDFLARE_AUTH_TOKEN || "",
      baseUrl: (env.CLOUDFLARE_API_BASE || "https://api.cloudflare.com/client/v4").replace(/\/+$/, ""),
    },
  };
}
