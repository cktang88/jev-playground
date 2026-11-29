# System One Playground

A small, dependency-free playground for **System One models**: fast, single-pass models
that never write prose. You hand them some **state** (a ticket, an email, a JSON record,
an image) plus a set of **typed questions or fields**. They answer with calibrated numbers
your code can act on directly.

It started as a playground for TypeSafe's **Jev**. It now runs any System One model from
any provider, and runs the same request against several models side by side:

| Task | Asks | Models (out of the box) |
| --- | --- | --- |
| **Decide** | typed questions, answered with calibrated probabilities | Every OpenRouter decisions model (Jev 1.13/1.14, **OpenAI GPT-6 Luna Decisions**, **Kev 4B**, **Liquid d1.2-ultra** and the deprecated **d1-ultra**, Cloudflare Clef / Clef Flash / Clef Omni, Perplexity Decider, Liquid, Mercury, …), **Cloudflare Clef** and **Clef Flash** on Workers AI, **Liquid d1.3-ultra** (newest, on Liquid's own API), and open models that run **in your browser**: **Kev 0.6B**, **Beveridge-Large-C**, **Liquid d1-2B** and **d1-Omni-2B** |
| **Extract** | typed fields, answered with typed values, spans, null probabilities and intervals | **Cloudflare Clairic**, on Workers AI directly or through **OpenRouter's Extractions API** (`cloudflare/clairic`) |

The OpenRouter list is discovered live from OpenRouter's public models API, so new
decisions models show up without a code change. Any other model id can be typed in by hand.

**Local models.** Kev 0.6B, Beveridge-Large-C, Liquid d1-2B and d1-Omni-2B run inside the browser tab, on
the GPU via WebGPU (Beveridge also runs on the CPU via WASM). There's no key and no cost, and the document
never leaves the machine. **Quick compare → "Jev vs local Kev"** (or "… vs local Beveridge")
runs them side by side with Jev, as do "Jev vs local d1-2B (vs d1-Omni-2B)" and "Jev vs every
local model". Kev and the d1 models download from Hugging Face on first use (each d1 is ~1.6 GB)
and run with each model's own recommended config. Beveridge only
ships PyTorch weights, so it needs a one-time conversion: `tools/export_beveridge.py`. See
[docs/LOCAL_MODELS.md](docs/LOCAL_MODELS.md) for setup, measured accuracy, and how both work.

## Question and field types

**Decide** (`questions`): the System One decision schema, shared by Jev, Clef, Luna and others.

| Type | Asks | You get back |
| --- | --- | --- |
| `noul` | a yes/no question | probability from 0 to 1 that the answer is yes |
| `choice` | pick one from a fixed list | the winning option, a probability per option, confidence |
| `score` | rate against ordered levels | a probability-weighted score, a probability per level, confidence |
| `box` | find something in an image (experimental, Jev 1.14; see the image caveat below) | four edges as fractions of the image, confidence |

**Extract** (`fields`): the System One extraction schema, from Cloudflare's Clairic, as its current API
defines it (re-read 2026-11-28; it changed in November, see [docs/CLOUDFLARE_NOTES.md](docs/CLOUDFLARE_NOTES.md)).

| Type | Parameters | You get back |
| --- | --- | --- |
| `text` | `nullable`, `knowledge`, `pattern`, `minLength`, `maxLength` | text from the input, with `[start, end]` offsets when it's there |
| `number` | `unit`, `decimals`, `integer`, `nullable`, `knowledge`, `source_only`, `minimum`, `maximum` | a number read from the input |
| `compute` | `unit`, `decimals`, `integer`, `null_threshold` | a number derived from the input (totals, differences) |
| `date` / `time` / `datetime` | `null_threshold`, `source_only` | ISO values, read or computed (e.g. issue date + net 30) |
| `duration` | `unit` (seconds…years), `integer`, `decimals`, `null_threshold` | a length of time |
| `boolean` | `nullable` | true / false |
| `enum` | `enum` (the values), `nullable` | one of the listed values |
| `list` | `items` (`text` / `number` / `date`), `decimals`, `integer`, `unit`, `knowledge`, `source_only`, `max_items` | every match in input order, with spans |
| `estimate` | `min`, `max`, `step`, `scale` (`linear`/`log`), `unit` | median, mean, 80% interval (`p10`–`p90`), `p_below`/`p_above` |
| `forecast` | `horizon` (1–64), `interval`, `min`, `max`, `scale`, `unit` | one median + 80% interval per future step |

Each type takes only its own parameters plus `instructions`; anything else is rejected, as
Cloudflare does. **Through OpenRouter, Clairic has the older surface**: the original 9 types (no
`compute`, `boolean` or `enum`), none of the new parameters, and `null_threshold` only on dates,
times and durations. The playground rejects the rest up front and says why.

Single-value answers carry `p_null` (the probability that the value is not in the input) and
`confidence`. Read answers (compute, dates, times, durations) also give `guess`, the best candidate
even when `value` is null at their `null_threshold` (default 0.5). Generated answers (text, number,
boolean, enum) report whether they satisfied the field's shape (`valid`, `complete`,
`failure_reason`). Cloudflare returns those directly; OpenRouter strips them.

## Run it

No install step and no build step. Node 20+ is all you need.

```bash
# 1. Instant offline demo: no keys, synthesized answers for every model and type
npm run mock            # or: PLAYGROUND_MOCK=1 node server.mjs
# open http://localhost:4321

# 2. Real answers. Set whichever providers you have, as below or in a .env file
#    (cp .env.example .env; the server reads it, real environment variables win).
export OPENROUTER_API_KEY=sk-or-v1-...        # all OpenRouter decisions models
export CLOUDFLARE_ACCOUNT_ID=...              # Clairic, Clef, Clef Flash on Workers AI
export CLOUDFLARE_API_TOKEN=...
export LIQUID_API_KEY=liquid_...              # d1.3-ultra, d1.2-ultra, d1.2 on Liquid's own API
npm start               # or: node server.mjs
```

- OpenRouter key: https://openrouter.ai/settings/keys
- Liquid: console.liquid.ai → Dashboard → API Keys. d1.3-ultra (released 2026-11-27) is only on Liquid's API so far.
- Cloudflare: open dash.cloudflare.com, go to AI → Workers AI → *Use REST API*, and create a token with Workers AI permissions.

You don't need keys for every provider. Models whose provider has no key are still listed,
and you can run them by ticking **Mock**.

### Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `OPENROUTER_API_KEY` | — | OpenRouter decisions |
| `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` | — | Workers AI (`CLOUDFLARE_AUTH_TOKEN` also accepted) |
| `LIQUID_API_KEY`, `LIQUID_BASE_URL` | —, `https://api.liquid.ai` | Liquid AI's own decisions API (d1.3-ultra, d1.2-ultra, d1.2) |
| `PLAYGROUND_MOCK` | off | `1` = every run is mocked (`JEV_MOCK=1` still works) |
| `DEFAULT_DECIDE_TARGET` | `openrouter:typesafe/jev-1.14` | model preselected for Decide (`JEV_MODEL` / `OPENROUTER_DECISIONS_MODEL` set just the OpenRouter model) |
| `DEFAULT_EXTRACT_TARGET` | `cloudflare:@cf/cloudflare/clairic` | model preselected for Extract |
| `OPENROUTER_DISCOVER` | on | `0` = skip live model discovery, use the curated list |
| `UPSTREAM_TIMEOUT_MS` | `60000` | per-request upstream timeout |
| `PORT`, `HOST` | `4321`, `127.0.0.1` | where the server listens |
| `ALLOWED_HOSTS` | — | extra comma-separated `Host` names the API accepts besides localhost and `HOST` (`*` = any) |
| `OPENROUTER_BASE_URL`, `CLOUDFLARE_API_BASE` | `https://openrouter.ai`, `https://api.cloudflare.com/client/v4` | upstream base URLs (e.g. for a gateway) |
| `OPENROUTER_REFERER`, `OPENROUTER_TITLE` | `http://localhost`, `System One Playground` | OpenRouter attribution headers |
| `MODELS_DIR` | `./models` | where converted local models live (served at `/models/`) |

The API only answers requests that a page on the playground could have sent: a localhost
(or allowed) `Host`, a same-origin `Origin` when a browser sends one, and
`Content-Type: application/json` on POSTs. Other web pages can't spend your keys.

## Using the playground

1. **Models.** Pick *Decide* or *Extract*. The selected models show as chips (× removes one).
   Choose a ready-made comparison from the dropdown, or open *Browse all models* to search
   the catalog, grouped by provider (hover a model for its details). With several models
   selected, one click runs them all in parallel. Each question then shows an *agree /
   disagree* line and one compact row per model (answer, key number, confidence), with the
   full answers one click away. The run table compares latency and cost (`est.` when
   computed from the list price; hover for token counts).
2. **State.** Paste text or JSON, or start from a preset. Attach up to four images (drop,
   paste, or pick a file) for vision models and `box` questions. Workers AI documents its
   image format. OpenRouter's decisions schema has no image field, so the playground sends
   TypeSafe's `assets` format, and whether OpenRouter forwards it is **unconfirmed**. If
   images seem ignored on OpenRouter, that is why.
3. **Questions / fields.** The editors come from the type specs the server publishes, so
   every parameter above has a control.
4. **Raw.** Each model's exact upstream request (with the key and image bytes redacted) and
   its response, plus a *Copy as curl* button so you can replay the call directly.

Things to try:

- Run the support ticket against Jev 1.14, GPT-6 Luna and Clef Flash together, and see
  where they disagree. Flip a `noul` question to its opposite and watch every probability move.
- Add a `choice` whose options are genuinely close. **Confidence** drops even when one option
  wins: probability is *what*, confidence is *how sure*.
- Run the *Damage claim email* preset on Clairic. `tracking_number` comes back `null` with a
  high `p_null` instead of a plausible-looking invention, and `repair_cost` returns an
  interval, not a point guess.
- Run *Forecast a series* and read the fan chart: one 80% interval per day.

## How it works

```
browser ──POST /api/run {task, target, state, questions|fields}──▶ server.mjs
                                                                     │  validate (task) → check limits (model)
                                                                     │  → provider adapter builds the wire request
                                       ┌─────────────────────────────┴─────────────────────────────┐
                    openrouter.ai/api/alpha/decisions            api.cloudflare.com/…/ai/run/@cf/cloudflare/*
```

The browser never sees a key. The server validates the request once, checks it against the
chosen model's limits (supported types, image support, Clef's 64-question and 10-level caps,
…), translates it into the provider's wire format, and returns one normalized envelope, so
the UI renders every provider the same way.

## Files

```
server.mjs                 routes: static files, /api/health, /api/catalog, /api/run (+ /api/decide, /api/extract)
lib/config.mjs             environment → config
lib/run.mjs                the run pipeline shared by every provider
lib/catalog.mjs            curated models + live discovery, cached
lib/tasks/                 one module per task: types (with UI specs), validation, mock answers
lib/providers/             one adapter per provider (openrouter, cloudflare, liquid, browser): status, models, buildRequest, parseResponse
                           (browser.mjs lists the in-browser models; the page runs them)
public/index.html          markup; styles in public/styles.css
public/js/                 ES modules: app (wiring), models, editors, renderers, results, presets
public/js/local/           in-browser models: kev*.mjs (Kev 0.6B), bev*.mjs (Beveridge port), d1*.mjs (Liquid d1-2B, d1-Omni-2B), queue.mjs
tools/export_beveridge.py  converts Beveridge-Large-C into models/beveridge-large-c/ (ONNX + head)
tools/check_beveridge.mjs  checks the JS Beveridge port against the Python package's answers
tools/check_d1.mjs         checks the JS d1 port against Liquid's own runtime (test/fixtures/d1-*reference.json)
tools/check_kev.mjs        checks the JS Kev packing against the model card's reference code, then runs Kev
tools/reference/           scripts that produce the reference fixtures with the original implementations
models/                    locally converted models, served at /models/ (gitignored)
test/runner.test.mjs       unit tests for adapters and the pipeline (fetch faked)
test/kev-core.test.mjs     Kev request packing and decoding
test/bev-features.test.mjs Beveridge feature extraction vs Python's outputs (fixtures)
test/d1-core.test.mjs      d1 request packing, option codes, escaping and readout
smoke-test.mjs             end-to-end test against a mock-mode server
docs/CONTRACT.md           the HTTP interface, exactly
docs/EXTENDING.md          how to add a provider, a model, a task, or a type
docs/OPENROUTER_NOTES.md   research notes: OpenRouter decisions API
docs/CLOUDFLARE_NOTES.md   research notes: Workers AI Clairic and Clef
docs/LOCAL_MODELS.md       the in-browser models: setup, accuracy, internals
docs/PORTING.md            how each model was ported to the browser and proven against its original
```

## Tests

```bash
npm test     # unit tests, then the end-to-end smoke test (offline, mock mode)
```

## API in one example

```bash
curl localhost:4321/api/run -H 'Content-Type: application/json' -d '{
  "task": "extract",
  "target": "cloudflare:@cf/cloudflare/clairic",
  "state": "Invoice INV-2291, issued 2026-09-02, net 30. 4 pallets at $250.00 each, shipping $80.00.",
  "fields": {
    "invoice_number": { "type": "text" },
    "due_date": { "type": "date", "instructions": "Issue date plus the net payment days" },
    "total": { "type": "number", "decimals": 2, "unit": "USD" }
  }
}'
```

Returns `{ ok, task, target, provider, model, answers, usage, meta, latency_ms, mock, upstream }`.
Failures return `{ ok: false, error, status, hint, target }`. See [docs/CONTRACT.md](docs/CONTRACT.md).
