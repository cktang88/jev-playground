# Cloudflare Workers AI notes: Clairic (extraction) and Clef (decisions)

These notes come from public docs, fetched 2026-10-20. No authenticated calls were made, so
anything that needs a live call is marked **UNCONFIRMED**.

Sources:
- Blog, "Introducing Clairic, a new System One class of extraction models": https://blog.cloudflare.com/clairic-extraction-model
- Clairic model page: https://developers.cloudflare.com/workers-ai/models/clairic/
  (raw schemas: `…/clairic/schema-input.json`, `…/clairic/schema-output.json`)
- Clef: https://developers.cloudflare.com/workers-ai/models/clef/ · Clef Flash: `…/models/clef-flash/`
- Extraction concepts: https://developers.cloudflare.com/workers-ai/concepts/extraction-models/
- REST setup: https://developers.cloudflare.com/workers-ai/get-started/rest-api/

## Update 2026-11-28: Clairic's API has changed, and OpenRouter serves the old surface

Re-read from the live sources on 2026-11-28: Cloudflare's
[`schema-input.json`](https://developers.cloudflare.com/workers-ai/models/clairic/schema-input.json)
and [`schema-output.json`](https://developers.cloudflare.com/workers-ai/models/clairic/schema-output.json),
the [model page](https://developers.cloudflare.com/workers-ai/models/clairic/), OpenRouter's
[Extractions API reference](https://openrouter.ai/docs/api/api-reference/alphaextractions/submit-an-extractions-request),
and its [model page](https://openrouter.ai/cloudflare/clairic). Neither Cloudflare's changelog nor its
extraction concepts page (last modified 2026-10-19) mentions the change. The model page's example
response still shows the October shape; the schemas are the only current reference.

### What changed on Cloudflare since 2026-10-20

| | 2026-10-20 | 2026-11-28 |
| --- | --- | --- |
| Field types | 9: text, number, date, time, datetime, duration, list, estimate, forecast | **13**: adds `compute` (a number derived from the input) and the generated `boolean`, `enum`, `object` |
| How text/number answer | single pass, read off one forward pass | **generated** and constrained to the field's shape. Answers carry `valid`, `complete`, `decoder`, `tokens`, `raw`, `log_probability`, `failure_reason`, so output tokens are now non-zero |
| `null_threshold` | scalar types | **only compute, date, time, datetime, duration** ("unknown keys for a field's type are rejected") |
| New parameters | — | `nullable` (default true); `knowledge` (answers from prior knowledge, text/number); `source_only` (must be printed in the input; number/date/time); text `minLength`, `maxLength`, `pattern`; number `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`; `enum` (values; required for enum fields); object `properties`; list object items and `max_items` |
| Inputs | `images` (≤ 4) | adds **`documents`** (PDFs, 4 MiB each; rendered pages plus images ≤ 4; encrypted PDFs rejected) |
| Size | fields split across 8,192-token passes; `truncated` when the state didn't fit | each prompt must fit **65,273 input tokens**; input is **never truncated**, oversized requests are rejected |
| Answer metadata | `guess`, `p_null`, `confidence`, `span` | typed answers keep `guess`; generated ones add the fields above, plus `p_nulls`/`confidences` per list item, `property_spans`, `printed_value`, `null_recovered`, and `*_method` fields |
| Price | $0.10 / M input | $0.10 / M input **until 2026-12-01 (promotion), then $0.24 / M** |

### Clairic on Cloudflare vs Clairic through OpenRouter

| | Cloudflare Workers AI (direct) | OpenRouter (`cloudflare/clairic`) |
| --- | --- | --- |
| Endpoint | `POST …/accounts/{id}/ai/run/@cf/cloudflare/clairic` (response wrapped in `result`) | `POST https://openrouter.ai/api/alpha/extractions` (unwrapped) |
| Served model | Cloudflare's current deployment | `cloudflare/clairic-20261029` (OpenRouter listing released 2026-11-03) |
| **Field types** | 13 (above) | **9, the October set**: `compute`, `boolean`, `enum`, `object` → **400** "No matching discriminator" |
| **New parameters** | all of the above | **none**: `nullable`, `knowledge`, … → **400** "Unrecognized key" |
| **`null_threshold`** | compute, date, time, datetime, duration | OpenRouter's schema allows it on every type, but **on text, number or list Cloudflare rejects it: HTTP 422** "unknown options ['null_threshold']" (estimate/forecast: 400 from OpenRouter). OpenRouter's reference is out of date here. |
| Images / PDFs | `images` (data URLs) and `documents` arrays, placed before the state | one `assets` map (`png/jpg/jpeg/webp/pdf`), each referenced by key in `state` or a field's `instructions` |
| Quantiles, state text | top-level `options.include_quantiles` / `return_state_text` | no `options`. Sent as `provider.options.cloudflare.{include_quantiles, return_state_text}`, which OpenRouter forwards (confirmed live) |
| Answers | full metadata above | value, span(s), `p_null`, `confidence`, `guess`, estimate statistics, plus OpenRouter's `source`, `spell_confidence`, per-item `confidences`. **Cloudflare's generation metadata (`valid`, `decoder`, `raw`, …) is stripped** |
| Usage and cost | token counts and passes; no cost (the playground estimates it) | the same counts **plus `cost`**, billed by OpenRouter ($0.10 / M input, $0 output) |
| Routing extras | — | `provider` routing, `session_id`, `trace`, `user` |
| Auth | Cloudflare account id + API token | OpenRouter key |

**Live probes through OpenRouter, 2026-11-28** (a few calls, each under $0.0003):

| Request | Result |
| --- | --- |
| text field with `null_threshold` | **422** from Cloudflare: "unknown options ['null_threshold']" |
| `compute` field | **400** from OpenRouter: the type union offers only the 9 original types |
| text field with `nullable: false` | **400** from OpenRouter: "Unrecognized key: nullable" |
| date and duration with `null_threshold` | 200 (2026-09-02 at 0.945; 30 days at 0.977) |
| text, number, date | 200. Text and number came back with 14 output tokens (generated) but without generation metadata |

**What the playground does with this.** The extract task follows Cloudflare's current schema (12 of
the 13 types; nested `object` fields aren't offered). That means `null_threshold` only where
Cloudflare accepts it, the new parameters, and their documented exclusions (`knowledge` with
`source_only`, `source_only` with `null_threshold`). Clairic direct gets all of it. Clairic via
OpenRouter is limited to its 9 types and the per-type parameters that work end to end (OpenRouter's
keys that Cloudflare also accepts: `lib/providers/openrouter.mjs` `EXTRACT_PARAMS`). Anything else
is a 400 that names the difference and points to the direct route. The earlier editor offered
`null_threshold` on text and number; with the API as it is now, that request failed on both routes.

Everything below is the **2026-10-20 snapshot**. Where it disagrees with this update, this update wins.

## TL;DR for the playground

| Model | Task | Body `model` | Price | Context | Notes |
| --- | --- | --- | --- | --- | --- |
| `@cf/cloudflare/clairic` | extract | `"clairic"` | $0.10 / M input (promo until 2026-12-01, then $0.24) | 65,536 | preview; vision; open weights "soon" |
| `@cf/cloudflare/clef` | decide | `"clef"` | $0.24 / M input | 65,536 | 27B, weights on Hugging Face (`Cloudflare/clef`; OpenRouter calls it "open-source"); vision |
| `@cf/cloudflare/clef-flash` | decide | `"clef-flash"` | $0.038 / M input | 24,576 | 9B; vision |

System One models bill input tokens only: no output tokens, images tokenized as input.
Workers AI responses do not include a cost, so the playground estimates it from these prices
(`cost_estimated: true`).

The three things most likely to break:

1. **The body needs `model` too.** Both schemas mark `model` as required, even though the URL
   already names the model. Clairic accepts `clairic` or `@cf/cloudflare/clairic`; Clef
   accepts `clef` or `clef-flash`. The adapter sends the short alias.
2. **Clairic's `state` is a string.** Structured state has to be serialized first. The
   playground pretty-prints JSON with `JSON.stringify(state, null, 2)`, and spans index into
   that string.
3. **REST responses are wrapped:** `{ result, success, errors: [{ code, message }], messages }`.
   The answers are in `result`. The binding (`env.AI.run`) returns `result` directly.

## REST call

```
POST https://api.cloudflare.com/client/v4/accounts/{ACCOUNT_ID}/ai/run/@cf/cloudflare/clairic
Authorization: Bearer {API_TOKEN}
Content-Type: application/json
```

The docs' curl examples omit `Content-Type`. The adapter sends it anyway.

## Clairic request (`schema-input.json`)

| Key | Type | Notes |
| --- | --- | --- |
| `model` | string, **required** | pattern `^(clairic\|@cf/cloudflare/clairic)$` |
| `state` | string | must be non-empty unless images are sent; text answers are spans of it |
| `fields` | object, **required**, minProperties 1 | names match `^[A-Za-z_][A-Za-z0-9_.\-]{0,63}$`; no upper limit, and fields that don't fit next to the state in one 8,192-token pass are split across parallel passes |
| `images` | array ≤ 4 | data URL string or `{ content_type, base64 }`; PNG/JPEG/WebP; 4 MiB each, 8 MiB total decoded; body ≤ 16 MiB; remote URLs rejected |
| `reference_date` | string | ISO date that anchors dates written without a year |
| `options.include_quantiles` | bool (false) | adds 99 percentiles to estimates |
| `options.return_state_text` | bool (false) | returns the text that spans index into |

Field spec (`required: ["type"]`):

| Param | Applies to | Notes |
| --- | --- | --- |
| `type` | all | `text number date time datetime duration list estimate forecast` |
| `instructions` | all | "What the field should contain." |
| `unit` | number, duration, estimate | durations: seconds/minutes/hours/days/weeks/months/years (default seconds) |
| `integer` | number, duration | bool |
| `decimals` | number, duration, number lists | int 0–6 |
| `items` | list (**required**) | `text`, `number`, `date` |
| `min`, `max` | estimate, forecast (**required**) | number, or ISO date for date estimates |
| `step` | estimate | positive number (days for date estimates), or `"month"` / `"year"` |
| `scale` | estimate, forecast | `linear` (default) or `log` |
| `null_threshold` | scalar types | (0, 1], default 0.5: p_null above it → `value: null` |
| `horizon` | forecast | int 1–64 |
| `interval` | forecast | `step minute hour day week month quarter year` |

## Clairic response (`schema-output.json`)

Top level: `model`, `answers`, `truncated` (all required), `usage` (required), and
`state_text` (when requested). `usage` has `state_tokens`, `image_tokens`, `schema_tokens`,
`input_tokens`, `output_tokens`, and `passes`.

Each answer requires `type` and `value`. It may also have:
- scalars: `guess`, `p_null`, `confidence`, and `span: [start, end]` for text
- list: `spans: [[s, e], …]`, `confidence`
- estimate: `mean`, `median`, `p10`, `p90`, `p_below`, `p_above`, `quantiles`
- forecast: the blog shows parallel arrays (`value`, `median`, `p10`, `p90`, one entry per
  step), while the schema also describes `steps` ("one estimate per step"). **UNCONFIRMED**
  which one the live API returns, so the UI renders both.

Doc example (verbatim):

```json
{
  "model": "clairic",
  "answers": {
    "invoice_number": {"type": "text", "p_null": 3.8e-10, "span": [8, 16], "guess": "INV-2291", "confidence": 1, "value": "INV-2291"},
    "due_date": {"type": "date", "p_null": 1.9e-08, "guess": "2026-10-02", "confidence": 0.9999, "value": "2026-10-02"},
    "total": {"type": "number", "p_null": 2.3e-08, "guess": 1080, "confidence": 0.9999, "value": 1080},
    "contacts": {"type": "list", "value": ["Dana Ruiz", "Priya Shah"], "spans": [[120, 129], [131, 141]], "confidence": 0.9999},
    "po_number": {"type": "text", "p_null": 1, "span": [8, 16], "guess": "INV-2291", "confidence": 0.9995, "value": null},
    "days_to_pay": {"type": "estimate", "value": 30, "mean": 29.535, "median": 30, "p10": 21, "p90": 38, "p_below": 5.9e-06, "p_above": 1.2e-05}
  },
  "truncated": false,
  "usage": {"state_tokens": 61, "image_tokens": 0, "schema_tokens": 472, "input_tokens": 655, "output_tokens": 0, "passes": 3}
}
```

`po_number` comes back `null` with `p_null: 1`, while `guess` still shows the span the model
would have picked. Treat `guess` as a debugging aid, not an answer.

Guidance from the blog:
- One- and two-step arithmetic (totals, date math) is reliable. Longer chains and
  aggregating many table rows are not, so let code do the math.
- Estimates need evidence in the input (comparables, history).
- Forecasting is "basic", and the intervals can run narrow on unfamiliar data.
- Use `confidence`, `p_null`, and the intervals to decide what to automate.

## Clef / Clef Flash (decision models)

The request is the same System One decision schema as Jev (`model`, `state`, `questions`),
plus a Cloudflare extension `images` (same format as Clairic; 4 MiB and 16 MP each, 8 MiB
total, body ≤ 13 MiB). The adapter enforces these model-specific limits before calling:

- 1–64 questions per request; ids use letters, digits, `_ . -`, up to 100 characters
- `choice`: 2–255 options. `score`: 2–10 levels.
- `noul`, `choice`, `score` only (no `box`)

It does **not** check the 16 MP per-image cap or Clef's 13 MiB body cap, because the server
accepts bodies up to 16 MiB, Clairic's limit. Cloudflare rejects those itself.
- `state`: string, object, or array; long text state is truncated to fit

Response: `{ model, answers, usage: { input_tokens, output_tokens } }`. Here `choice`
requires `probabilities` and `confidence`, and `score` requires `legend`, `probabilities`,
and `confidence`, which is stricter than OpenRouter's schema.

Clef, Clef Flash, and Clef Omni are also listed on OpenRouter's decisions router
(`cloudflare/clef`, `cloudflare/clef-flash`, `cloudflare/clef-omni`), so the playground can
compare the same model served two ways.

## Not used (yet)

- A Workers AI model-search API exists, but it needs an account token, so the Cloudflare
  catalog is curated. Any other `@cf/...` id can be added as a custom model.
- The blog's three-step pipeline (Clairic → Clef → LLM) chains tasks. The playground runs one
  task at a time, though a Clairic result can be pasted into a Decide state as JSON.
