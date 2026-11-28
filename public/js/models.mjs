import { clear, h } from "./dom.mjs";

// The model picker: the selected models as removable chips, and the full catalog for the
// current task behind a "Browse" disclosure, grouped by provider in collapsible sections.
// Rows stay compact (name, id, price); a model's details live in its tooltip.

function contextText(model) {
  if (!model.context_length) return null;
  return model.context_length >= 1_000_000
    ? `${(model.context_length / 1_000_000).toFixed(1)}M context`
    : `${Math.round(model.context_length / 1024)}k context`;
}

function priceText(model) {
  const price = model.pricing?.input_per_mtok;
  if (typeof price !== "number") return null;
  return price === 0 ? "free" : `$${price}/M`;
}

// Everything a row used to spell out as tags, now one tooltip.
function details(model) {
  const facts = [contextText(model), model.vision ? "reads images" : null, priceText(model) ? `${priceText(model)} input` : null];
  return [
    model.model,
    model.notes,
    facts.filter(Boolean).join(" · "),
    model.source === "live" ? "Listed live by the provider just now." : null,
  ].filter(Boolean).join("\n");
}

function matches(model, query) {
  if (!query) return true;
  const haystack = `${model.label} ${model.model} ${model.provider} ${model.notes || ""}`.toLowerCase();
  return query.toLowerCase().split(/\s+/).every((word) => haystack.includes(word));
}

function providerState(provider, mock) {
  if (mock) return { text: "mock", warn: true };
  if (provider.runtime === "browser") {
    return navigator.gpu
      ? { text: "runs here" }
      : { text: "no WebGPU", warn: true, title: "Kev and d1 need WebGPU; Beveridge runs on the CPU, more slowly" };
  }
  return provider.configured ? { text: "ready" } : { text: "needs a key", warn: true, title: provider.hint || "" };
}

export function renderModelPicker(container, { models, providers, task, selected, query, mock, onToggle, onRemoveCustom }) {
  clear(container);
  const visible = models.filter((model) => model.task === task && matches(model, query));
  const byProvider = new Map();
  for (const model of visible) {
    if (!byProvider.has(model.provider)) byProvider.set(model.provider, []);
    byProvider.get(model.provider).push(model);
  }
  if (visible.length === 0) {
    container.append(h("p", { class: "empty", text: query ? "No models match that search." : "No models for this task yet." }));
    return;
  }
  for (const [providerId, rows] of byProvider) {
    const provider = providers.find((entry) => entry.id === providerId) || { label: providerId, configured: false, missing: [] };
    const status = providerState(provider, mock);
    const picked = rows.filter((model) => selected.has(model.id)).length;
    // Open when searching, when it holds a selected model, or when it's the only group.
    const open = Boolean(query) || picked > 0 || byProvider.size === 1;
    const group = h("details", { class: "model-group", open },
      h("summary", null,
        h("span", { class: "group-name", text: provider.label }),
        h("span", { class: "group-meta", text: `${rows.length} model${rows.length === 1 ? "" : "s"}${picked ? ` · ${picked} selected` : ""}` }),
        h("span", { class: `tag ${status.warn ? "warn" : "good"}`, title: status.title || "", text: status.text }),
      ),
    );
    for (const model of rows) {
      const isSelected = selected.has(model.id);
      group.append(
        h("label", { class: `model-row${isSelected ? " is-selected" : ""}`, title: details(model) },
          h("input", { type: "checkbox", checked: isSelected, onchange: (event) => {
            // Update in place (no re-render) so keyboard focus stays on this checkbox.
            event.target.closest(".model-row").classList.toggle("is-selected", event.target.checked);
            onToggle(model.id);
          } }),
          h("span", { class: "model-name" }, h("span", { class: "name", text: model.label }), h("span", { class: "mid", text: model.model })),
          model.source === "custom"
            ? h("button", { type: "button", class: "tiny danger", text: "×", title: "Remove custom model", onclick: (event) => { event.preventDefault(); onRemoveCustom(model.id); } })
            : h("span", { class: "price", text: priceText(model) || "" }),
        ),
      );
    }
    container.append(group);
  }
}

// The current selection as chips; × deselects.
export function renderSelectedChips(container, { models, selected, onRemove }) {
  clear(container);
  const picked = [...selected].map((id) => models.find((model) => model.id === id)).filter(Boolean);
  if (!picked.length) {
    container.append(h("span", { class: "empty", text: "No model selected yet: pick a comparison or browse the models below." }));
    return;
  }
  container.append(h("span", { class: "lbl", style: { margin: 0 }, text: picked.length > 1 ? `Comparing ${picked.length}` : "Model" }));
  for (const model of picked) {
    container.append(h("span", { class: "model-chip", title: details(model) },
      model.label,
      h("button", { type: "button", "aria-label": `Remove ${model.label}`, text: "×", onclick: () => onRemove(model.id) }),
    ));
  }
}

export function customDescriptor({ provider, model, task, types }) {
  return {
    id: `${provider}:${model}`,
    provider,
    model,
    label: model,
    task,
    types,
    vision: true,
    pricing: {},
    limits: {},
    notes: "Custom model id",
    source: "custom",
  };
}
