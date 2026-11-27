// Checks the in-browser Beveridge port against the Python package's own answers.
// Runs the same JavaScript (public/js/local/bev-*.mjs) with onnxruntime-node instead of
// onnxruntime-web, on models/beveridge-large-c/fixtures.json (written by export_beveridge.py).
//
//   npm install --no-save onnxruntime-node @huggingface/transformers
//   node tools/check_beveridge.mjs [models/beveridge-large-c]
import fs from "node:fs";
import path from "node:path";
import * as ort from "onnxruntime-node";
import { AutoTokenizer, env } from "@huggingface/transformers";
import { decideItem, formatAnswers, headFrom } from "../public/js/local/bev-head.mjs";
import { Prompt, buildItem, offsetTokenizer } from "../public/js/local/bev-prompt.mjs";

const dir = path.resolve(process.argv[2] || "models/beveridge-large-c");
const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
env.localModelPath = `${path.dirname(dir)}/`;
env.allowRemoteModels = false;
const tok = offsetTokenizer(await AutoTokenizer.from_pretrained(path.basename(dir)));
const bin = fs.readFileSync(path.join(dir, "head.bin"));
const head = headFrom(JSON.parse(fs.readFileSync(path.join(dir, "head.json"), "utf8")), bin.buffer.slice(bin.byteOffset, bin.byteOffset + bin.byteLength));
const session = await ort.InferenceSession.create(path.join(dir, manifest.encoder));
const encodeFn = async (ids, valueFeatures, valueScale) => {
  const n = ids.length;
  const out = await session.run({
    input_ids: new ort.Tensor("int64", BigInt64Array.from(ids, BigInt), [1, n]),
    attention_mask: new ort.Tensor("int64", new BigInt64Array(n).fill(1n), [1, n]),
    value_features: new ort.Tensor("float32", valueFeatures, [1, n, manifest.value_dim]),
    value_scale: new ort.Tensor("float32", new Float32Array([valueScale]), [1]),
  });
  return out.last_hidden_state.data;
};

let worst = 0;
let failures = 0;
for (const [c, fx] of JSON.parse(fs.readFileSync(path.join(dir, "fixtures.json"), "utf8")).entries()) {
  const item = buildItem(fx.state, fx.questions);
  const prompt = new Prompt(tok, item, head.config.max_len);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const promptOk = same(prompt.ids, fx.prompt.ids) && same(prompt.offsets, fx.prompt.offsets) && same([...prompt.late].sort(), fx.prompt.late);
  if (!promptOk) failures += 1;
  const started = Date.now();
  const { answers: raw } = await decideItem(head, tok, encodeFn, item);
  const answers = formatAnswers(item, raw, fx.questions);
  console.log(`case ${c}: ${prompt.ids.length} tokens, prompt ${promptOk ? "identical" : "DIFFERENT"}, ${Date.now() - started} ms`);
  for (const [name, py] of Object.entries(fx.answers)) {
    const js = answers[name];
    const pyProbs = py.noul !== undefined ? { yes: py.noul } : py.probabilities;
    const keys = Object.keys(pyProbs);
    const jsProbs = js.type === "noul" ? { yes: js.noul } : js.type === "score" ? Object.fromEntries(keys.map((k, i) => [k, js.probabilities[String(i)]])) : js.probabilities;
    const top = (p) => keys.reduce((best, k) => (p[k] > p[best] ? k : best));
    const delta = Math.max(...keys.map((k) => Math.abs(pyProbs[k] - jsProbs[k])));
    worst = Math.max(worst, delta);
    const agree = js.type === "noul" ? (py.noul >= 0.5) === (js.noul >= 0.5) : top(pyProbs) === top(jsProbs);
    if (!agree) failures += 1;
    console.log(`  ${name.padEnd(10)} ${agree ? "same answer" : "DIFFERENT ANSWER"}, max |Δp| ${delta.toFixed(4)}`);
  }
}
console.log(`\nencoder ${manifest.quantization}: worst |Δp| ${worst.toFixed(4)}; ${failures ? `${failures} FAILURES` : "all answers and prompts match"}`);
process.exit(failures ? 1 : 0);
