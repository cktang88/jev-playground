# OpenRouter decisions notes — calling System One models through OpenRouter (evidence)
Public docs/API only. Sections 1–7 were fetched 2026-09-18; the 2026-10-20 update below supersedes
them where they disagree. No authenticated calls were made.

## Correction 2026-11-29: d1.3-ultra exists, on Liquid's API first

The "no d1.3" row below was wrong. I had checked only OpenRouter and Liquid's docs. Liquid
[announced d1.3-ultra on X](https://x.com/liquidai/status/2126374995399975380) on 2026-11-27 as its
most powerful decision model, live on Liquid's console and API first, with OpenRouter and Vercel
"coming soon" (also listed on [There's An AI For That](https://theresanaiforthat.com/model/d1-3-ultra/)).
Reported: #1 on Artificial Analysis' Decision Index v2.1 (76.4), about 191 ms per task, $0.042 per
M input tokens. As of 2026-11-29 OpenRouter still has 45 decision models with no d1.3, its
`~liquid/d1-ultra-latest` still serves `liquid/d1.2-ultra-20261116`, and Liquid's docs have no
d1.3 page.

So the playground now calls Liquid directly (`lib/providers/liquid.mjs`, `LIQUID_API_KEY`):
`liquid:d1.3-ultra`, `liquid:d1.2-ultra`, `liquid:d1.2`, at
`POST https://api.liquid.ai/decisions/v1/systemone` with `{model, state, questions, images}`.
The id `d1.3-ultra` follows Liquid's naming and is unconfirmed until a call with a key answers;
if Liquid uses another id, add it as a custom model. When OpenRouter lists it, live discovery
shows it under OpenRouter with no code change.

## Update 2026-11-28: which d1-ultra is `liquid/d1-ultra`?

Asked to add [`liquid/d1-ultra`](https://openrouter.ai/liquid/d1-ultra) as the latest d1 (a
"d1.3"). It isn't (and see the correction above: d1.3-ultra exists, just not on OpenRouter). I checked the models API, the `model` field of live responses, and Liquid's
docs ([d1.2](https://docs.liquid.ai/lfm/models/d1),
[deprecations](https://docs.liquid.ai/lfm/help/deprecations#deprecated-api-models)):

| OpenRouter id | Serves (live `model` field) | Context | Status |
| --- | --- | --- | --- |
| `liquid/d1-ultra` | `liquid/d1-ultra-20261015` | 32,768 | **the original d1-ultra, deprecated by Liquid**: "still served … no longer updated", Noul/Choice/Score only, no audio or new question types |
| `liquid/d1.2-ultra` | `liquid/d1.2-ultra-20261116` | 65,536 | **latest on OpenRouter** (superseded by d1.3-ultra on Liquid's API): Liquid's "most capable decision model", and the recommended replacement for d1-ultra |
| `~liquid/d1-ultra-latest` | `liquid/d1.2-ultra-20261116` | 65,536 | alias, so it follows d1.2-ultra today |
| `liquid/d1.3-ultra`, `liquid/d1.3` | — | — | **404** on OpenRouter. d1.3-ultra does exist, on Liquid's own API only (correction above) |

All cost $0.042 per M input tokens. Liquid's d1.2 docs add new tasks (value reads, spans, boxes,
estimates, multi-select choices) and up to 128 questions on Liquid's own API. OpenRouter's
decisions schema carries noul, choice, score and box, so that's what the playground offers there.
Box on d1.2-ultra, and images through OpenRouter generally, are unconfirmed.

Live on the playground's support-ticket preset (churn noul, intent choice, urgency score):
d1-ultra gave churn 0.201, billing at 1.00, urgency 2.28. d1.2-ultra gave 0.117, billing at 0.91,
urgency 1.91. Each took about 0.2 s and cost $0.000015. The alias returned exactly d1.2-ultra's
answers. Jev 1.14 on the same request gave 0.330, billing, and 2.18.

## Update 2026-11-28: an Extractions API (Cloudflare Clairic), refusals, more models

**Extractions.** OpenRouter added a second System One endpoint for extraction-style models:
`POST https://openrouter.ai/api/alpha/extractions`
([API reference](https://openrouter.ai/docs/api/api-reference/alphaextractions/submit-an-extractions-request);
SDK `openrouter.alpha.extractions.create`). `cloudflare/clairic` is served there by Cloudflare
(endpoint `cloudflare/clairic-20261029`, context 65,536, $0.10 per M input tokens). The models
API lists it under the **decisions** modality, so the playground curates it as an extract model
rather than trusting the modality.

- Request: `model`, `fields` (required); `state` (string, may be empty only with assets),
  `assets` (`{ "<ref>": { type: image|document, format: png|jpg|jpeg|webp|pdf, data_base64 } }`,
  each referenced in `state` or a field's `instructions`), `reference_date`, `provider`,
  `session_id`, `trace`, `user`. The field types and parameters are **Clairic's October set** (text,
  number, date, time, datetime, duration, list, estimate, forecast). Cloudflare's current API has
  13 types and new parameters that OpenRouter doesn't accept; see the comparison in
  [CLOUDFLARE_NOTES.md](CLOUDFLARE_NOTES.md#clairic-on-cloudflare-vs-clairic-through-openrouter).
  **OpenRouter's reference is wrong about `null_threshold`.** It lists it on every type. On text,
  number and list fields Cloudflare rejects it (HTTP 422, confirmed live); on estimate and
  forecast OpenRouter rejects it itself.
- There is no top-level `options`. Quantiles and state text are the serving provider's own
  options, forwarded by slug: `provider.options.cloudflare.{include_quantiles, return_state_text}`.
  The API reference only says "when requested through provider options". **Confirmed live:**
  that request returned all 99 quantiles and `state_text`.
- Response: `model`, `answers`, `usage` (required); `id`, `provider`, `truncated`, `state_text`.
  `usage` carries `cost` plus Clairic's `state_tokens`, `image_tokens`, `schema_tokens`,
  `passes`. Answers add OpenRouter fields beyond Workers AI's: `source` (state/image/document),
  `spell_confidence`, and per-item `confidences` on lists.
- **Live call, 2026-11-28** (Cloudflare's invoice example, with `reference_date` 2026-10-28 and
  both provider options): HTTP 200 in 1.1 s, $0.000262, 9 passes. The answers were INV-2291
  (span [8, 16]), total 1080, contacts Dana Ruiz / Priya Shah, `po_number` null (p_null 0.9996),
  and `days_to_pay` median 28 (p10 12, p90 43). `due_date` came back 2026-10-10 at confidence
  0.08, and 2026-10-02 at 0.07 in a second call without `reference_date`. Cloudflare's docs
  example shows 2026-10-02 at 0.9999 from an earlier checkpoint.

**Refusals.** The decisions answer union gained `DecisionsRefusalAnswer` (`{ "type": "refusal" }`):
the provider declined that one question, and other questions in the request can still be
answered. The playground renders it as a refusal.

**More decision models.** The live list grew to 45 models (from 27), including Liquid's `liquid/d1.2`
and `liquid/d1.2-ultra`. Discovery picks them up without code changes.

---

## Update 2026-10-20 — many models, a fourth question type, images

**The decisions router is multi-model now.** `GET https://openrouter.ai/api/v1/models?output_modalities=decisions`
(public, no key) lists every model whose modality is `…->decisions`. On 2026-10-20 it returned 27, including:

| id | input $/M tok | context | modality |
| --- | --- | --- | --- |
| `typesafe/jev-1.14` (endpoint `typesafe/jev-1.14-20261014`) | 0.042 | 262,144 | text+image |
| `typesafe/jev-1.13` | 0.042 | 262,144 | text+image |
| `~typesafe/jev-latest` (alias, `endpoints: []`) | 0.042 | 262,144 | text+image |
| `openai/gpt-6-luna-decisions` | 0.10 | 1,050,000 | text+image |
| `cloudflare/clef` / `clef-flash` / `clef-omni` | 0.24 / 0.038 / 0.15 | 65,537 / 24,576 / 65,536 | omni = +audio+video |
| `perplexity/pplx-decider-v1.2`, `…-flash-v1.2` | 0.02 / 0.01 | 262,144 | text+image |
| `liquid/d1`, `liquid/d1-ultra`, `inception/mercury-decide(:free)`, `upstage/solar-decide(-flash)`, `microsoft/microsoft-decision-1`, `nace-ai/drex-v1.5/2.0`, `respan/span-01/02`, `scaledown/classify-1`, `togethercomputer/tev1-4b-experimental`, `jaredpalmer/kev-4b` | 0–0.06 | various | |

The playground discovers this list at startup (cached 10 min; `OPENROUTER_DISCOVER=0` disables) and
overlays curated facts that the models API does not expose (supported question types, notes).
`pricing.prompt` is **per token**: `0.000000042` = **$0.042 per million** (the 2026-09-18 TL;DR below
said "$42/Mtok" — that was off by 1000×). `pricing.completion` is 0; decisions bill input only.

**Default model is now `typesafe/jev-1.14`** (live endpoint since 2026-10-14). `typesafe/jev-1.13` still works.

**Fourth question type: `box`** (OpenAPI `DecisionsBoxQuestion` / `DecisionsBoxAnswer`):
```yaml
DecisionsBoxQuestion: required: [type, instructions]   # no criteria
DecisionsBoxAnswer:   required: [type, box]
  properties: {box: {top, bottom, left, right: number}, confidence: number}
```
Edges are fractions of the image width/height from the top-left (https://docs.typesafe.ai/primitives/box.md).
A box is always returned — there is no "not found"; pair it with a noul. TypeSafe documents Box as Jev 1.14 only,
so the catalog only enables `box` on Jev 1.14 / jev-latest (other models: send a custom id to try).

**Images.** OpenRouter's `DecisionsRequest` schema defines **no** image field. TypeSafe's own API
(https://docs.typesafe.ai/images.md) takes a top-level `assets` map —
`{ "<ref>": { "type": "image", "format": "png"|"jpg", "data_base64": "…" } }` — and the reference string is
written wherever the image belongs (state, instructions, criteria), plus the header
`TypeSafe-Danger-Zone-Images: true`. The playground sends exactly that through OpenRouter, placing references
in the state (`{ text, image_1: "<ref>" }` for string state). Whether OpenRouter forwards `assets` and the header
is **UNCONFIRMED**; models list `text+image` input. PNG/JPEG only (no WebP) in TypeSafe's format.

**Optional request fields** the playground passes through from `options`: `session_id` (≤ 256 chars) and
`provider` (routing preferences: `order`, `only`, `ignore`, `allow_fallbacks`, `sort`, `max_price`, `zdr`, …).
Also `trace` and `user` exist (not exposed).

---

## TL;DR for the demo (historical, 2026-09-18; see the update above)
**Back then: send `"model": "typesafe/jev-1.13"`.** Now the playground defaults to `typesafe/jev-1.14`,
`~typesafe/jev-latest` is listed (as an alias that may 404), and jev-1.13's live `context_length` is 262,144.

- `typesafe/jev-latest` → **404** (verified on the live models API). Do not use it.
- `~typesafe/jev-latest` → resolves, but `"endpoints":[]` — a metadata row with nothing to route to.
- `typesafe/jev-1.13` → real endpoint `typesafe/jev-1.13-20260917`, `context_length: 32000`,
  `pricing.prompt: 0.000000042` ($0.042/Mtok), `pricing.completion: 0`.
- Every OpenRouter SDK example for this endpoint literally uses `typesafe/jev-1.13`.

The 3 things most likely to break:

1. **Wrong model string.** The URL/docs say `~typesafe/jev-latest`; the endpoint needs
   `typesafe/jev-1.13`. A bad slug is a 404, which looks like a code bug.
2. **`noul` has no confidence.** `DecisionsNoulAnswer` = `type` + `noul` only. Treat confidence as
   optional / `choice`+`score`-only.
3. **Alpha path + auth + cost.** Route is `POST /api/alpha/decisions` (no `/v1`); unauthenticated
   returns `401 {"error":{"message":"No cookie auth credentials found"}}`; `usage.cost` is optional.

## 1. Exact `model` string — CONFIRMED
https://openrouter.ai/docs/client-sdks/python/sdks/decisions/README.md
> `res = open_router.alpha.decisions.create(model="typesafe/jev-1.13", questions={...`

Same literal in the TS README (`model: "typesafe/jev-1.13",`) and Go README (`Model: "typesafe/jev-1.13",`):
https://openrouter.ai/docs/client-sdks/typescript/sdks/decisions/README.md ,
https://openrouter.ai/docs/client-sdks/go/sdks/decisions/README.md

Live `GET /api/v1/models/{id}/endpoints`:
- `typesafe/jev-1.13` → `{"name":"TypeSafe: Jev 1.13", ... "modality":"text->decisions"}`, 1 endpoint.
- `typesafe/jev-latest` → `{"error":{"message":"Not Found","code":404}}` — **invalid**.
- `~typesafe/jev-latest` → `"This model always redirects to the latest model in the Jev family."`,
  `"endpoints":[]` — **no endpoints**. `typesafe/jev-1.13.0` (TypeSafe's versioned ID) → 404 here.

**`~` alias scope:** https://openrouter.ai/docs/guides/routing/routers/latest-resolution.md
> "`~author/family-latest` slugs always resolve to the newest concrete model in a given family"

Whether the **decisions** router honors `~` at request time is **UNCONFIRMED** — that doc is written
around chat completions ("Send a chat completion request with a `~author/family-latest` slug") and no
SDK example uses `~` for decisions. With an empty endpoint list, treat `~` as unsafe here.

## 2. Response schema — CONFIRMED
https://openrouter.ai/docs/api/api-reference/alphadecisions/submit-a-decisions-questions-and-answers-request.md
(OpenAPI spec embedded in that page, `components.schemas.DecisionsResponse`)
```yaml
answers:  {additionalProperties: {oneOf: [DecisionsNoulAnswer, DecisionsChoiceAnswer, DecisionsScoreAnswer]}, type: object}
id:       {type: string}        # present but NOT required
model:    {type: string}        # required
provider: {type: string}        # present but NOT required
usage:
  properties:
    cost:          {format: double, type: number}   # OPTIONAL
    input_tokens:  {type: integer}                  # required
    output_tokens: {type: integer}                  # required
  required: [input_tokens, output_tokens]
required: [model, answers, usage]
```
`id`/`provider` may be absent; `usage.cost` is optional → always default it. Response `model` reports
the concrete model that served the request.

## 3. Errors and retryability — PARTLY CONFIRMED
Statuses for `POST /api/alpha/decisions` (same page), doc wording verbatim:
`400` "Bad Request - Invalid request parameters or malformed input" · `401` "Unauthorized -
Authentication required or invalid credentials" · `402` "Payment Required - Insufficient credits or
quota to complete request" · `403` "Forbidden - Authentication successful but insufficient
permissions" · `404` "Not Found - Resource does not exist" · `413` "Payload Too Large - Request
payload exceeds size limits" · `429` "Too Many Requests - Rate limit exceeded" · `500` "Internal
Server Error - Unexpected server error" · `502` "Bad Gateway - Provider/upstream API failure" ·
`503` "Service Unavailable - Service temporarily unavailable" · `524` "Infrastructure Timeout -
Provider request timed out at edge network" · `529` "Provider Overloaded - Provider is temporarily
overloaded".

Retry: **429, 502, 503, 524, 529** with backoff; **402** only when a `Retry-After` header is present;
never 400/401/403/404/413; 500 undocumented.

Error body (spec example): `{ "error": { "code": 429, "message": "Rate limit exceeded" } }`

Retry basis, https://openrouter.ai/docs/api_reference/errors-and-debugging.md:
> "On 429 and 503 responses, and on 402 responses whose `error.metadata.limit_source` is
> `openrouter_in_flight_budget` ... OpenRouter may include a standard HTTP `Retry-After` response header"

The spec publishes no per-status retry table, so "Retry?" above is inference from those general error
docs — per-status retryability *for decisions specifically* is **UNCONFIRMED**.

## 4. Limits — PARTLY CONFIRMED
No decisions-specific limits are published by OpenRouter. What exists:

- TypeSafe, https://docs.typesafe.ai/models.md: "Rate limits | 250,000 tokens per second / 1,200
  requests per minute"; "Context length | 64k tokens per request; 32k tokens for `state` plus the
  longest question".
- Live endpoint metadata for `typesafe/jev-1.13`: `"context_length": 32000`,
  `"max_completion_tokens": 28800`, `"max_prompt_tokens": null`.
- TypeSafe on batching questions, https://docs.typesafe.ai/patterns/fan-out.md: "Because TypeSafe
  supports sending many questions in a single API call, we recommend putting all of the questions your
  system needs in a single request ... All questions are evaluated in parallel" → **no documented max
  questions per request**.
- OpenRouter limits are account-level, not per-endpoint: https://openrouter.ai/docs/api_reference/limits.md
  (credit limits → 402, rate limits → 429, `X-RateLimit-*` headers).
- **Alpha gating: UNCONFIRMED.** The tag is literally `alpha.decisions` ("Alpha feature endpoints for
  Decisions (questions and answers) requests"), but no page states an account flag or allowlist is
  required, and no state character budget is documented beyond the token limits above.

## 5. Per-answer confidence — CONFIRMED
From the same `components.schemas` block:
```yaml
DecisionsChoiceAnswer: required: [type, choice]
  properties: {choice: string, confidence: number, probabilities: object, type: [choice]}
DecisionsNoulAnswer:   required: [type, noul]
  properties: {noul: number, type: [noul]}          # NO confidence
DecisionsScoreAnswer:  required: [type, score]
  properties: {confidence: number, legend: object, probabilities: object, score: number, type: [score]}
```
`noul` carries **only** `type` + `noul` — no `confidence`. Matches TypeSafe,
https://docs.typesafe.ai/primitives.md:
> "Noul | `noul` | ... Noul has no separate `confidence`."

Only headline fields are required: on `choice`, `probabilities`/`confidence` are optional; on `score`,
`probabilities`/`confidence`/`legend` are optional. Render defensively.

## 6. `state` shapes — CONFIRMED
`DecisionsRequest.state` in the decisions API-reference page:
```yaml
state:
  anyOf: [{type: string}, {additionalProperties: {}, type: object}, {items: {}, type: array}]
  description: "The content to evaluate: a plain string, or a JSON object or array of related context."
```
Guidance, https://docs.typesafe.ai/concepts/state.md: use an object "for most requests so each part of
the state has a descriptive name and its relationships remain clear"; "Jev accepts text only. State
must be a string, JSON object, or array of text values."

## 7. Headers — CONFIRMED
- Auth: `Authorization: Bearer <key>` (spec defines `apiKey` as `bearer` in `Authorization`).
- `HTTP-Referer` / `X-Title` (SDK `http_referer` / `x_open_router_title`): **optional**, minus-sign in
  the Python param table — "the primary identifier for rankings."
- `x-session-id`: optional. Spec `session_id` description: "If provided in both the request body and
  the x-session-id header, the body value takes precedence. Maximum of 256 characters."
- `x_open_router_categories`: optional, marketplace rankings only. Only the bearer token is required.

## Extra: endpoint path and request shape (verified)
- `POST https://openrouter.ai/api/alpha/decisions` exists (unauthenticated → `401 {"error":{"message":
  "No cookie auth credentials found","code":401}}`); `POST /api/v1/alpha/decisions` → `404`. The spec's
  global `servers` block is `https://openrouter.ai/api/v1`, but the decisions operation overrides it with
  `servers: [{url: https://openrouter.ai}]`, so spec and real route agree: no `/v1`.
- Required request fields: `model`, `state`, `questions`; optional: `provider`, `session_id`, `trace`, `user`.
- `DecisionsScoreQuestion.criteria` has `minItems: 1`; TypeSafe docs use >= 2 ordered levels.
- `DecisionsNoulQuestion` requires `type` + `instructions`; when `criteria` is present it requires
  both `true` and `false`.
