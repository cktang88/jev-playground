import { providers } from "./providers/index.mjs";

// The model catalog: every provider's curated rows, merged with live discovery
// where a provider supports it. Cached so the UI can poll it cheaply.

const TTL_MS = 10 * 60_000;

function merge(curated, live) {
  const liveById = new Map(live.map((row) => [row.id, row]));
  const ordered = curated.map((row) => {
    const fresh = liveById.get(row.id);
    liveById.delete(row.id);
    // Curated facts (types, notes, labels) win; live facts (pricing, context) refresh them.
    return fresh
      ? { ...row, context_length: fresh.context_length ?? row.context_length, pricing: { ...row.pricing, ...dropUndefined(fresh.pricing) }, source: "live" }
      : row;
  });
  const rest = [...liveById.values()].sort((a, b) => a.label.localeCompare(b.label));
  return [...ordered, ...rest];
}

function dropUndefined(object = {}) {
  return Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));
}

export function createCatalog(config, { fetchImpl = fetch } = {}) {
  // Only network discovery is cached; curated rows are rebuilt on every load so they can
  // reflect local state (e.g. a model converted into models/ since the last load).
  let discovered = null;
  let pending = null;

  function discoverAll() {
    if (!pending) {
      pending = (async () => {
        const live = new Map();
        const warnings = [];
        for (const provider of Object.values(providers)) {
          if (!provider.discover || config[provider.id]?.discover === false) continue;
          try {
            live.set(provider.id, await provider.discover(config, fetchImpl));
          } catch (failure) {
            warnings.push(`${provider.label} model discovery failed (${failure.message}); showing curated models only.`);
          }
        }
        discovered = { at: Date.now(), live, warnings };
        return discovered;
      })().finally(() => {
        pending = null;
      });
    }
    return pending;
  }

  // Concurrent callers share one in-flight discovery.
  async function load({ refresh = false } = {}) {
    const { live, warnings } = discovered && !refresh && Date.now() - discovered.at < TTL_MS ? discovered : await discoverAll();
    const models = [];
    for (const provider of Object.values(providers)) {
      const rows = provider.curated(config);
      models.push(...(live.has(provider.id) ? merge(rows, live.get(provider.id)) : rows));
    }
    return { models, warnings };
  }

  async function find(providerId, modelId) {
    const { models } = await load();
    return models.find((row) => row.provider === providerId && row.model === modelId) || null;
  }

  return { load, find };
}
