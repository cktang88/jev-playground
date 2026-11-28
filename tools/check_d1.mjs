// Checks the in-browser d1-2B port (public/js/local/d1-core.mjs) against Liquid's own runtime.
// test/fixtures/d1-reference.json holds, for six requests, the exact decoder rows and the answers of
// LiquidONNX's d1 session (CPU EP, decoder_q4, LiquidONNX @26857c2, LiquidAI/d1-2B-ONNX @2fd6148).
// This re-packs each request in JavaScript, runs the same decoder with onnxruntime-node, and compares.
//
//   uvx --from huggingface_hub hf download LiquidAI/d1-2B-ONNX --revision 2fd61486312020c30a1e3aa5aa677424672b2b37 \
//     tokenizer.json tokenizer_config.json onnx/decoder_q4.onnx onnx/decoder_q4.onnx_data --local-dir models/d1-2B-ONNX
//   npm install --no-save onnxruntime-node @huggingface/transformers
//   node tools/check_d1.mjs models/d1-2B-ONNX
import fs from "node:fs";
import path from "node:path";
import * as ort from "onnxruntime-node";
import * as T from "@huggingface/transformers";
import { decodeRows, packRows } from "../public/js/local/d1-core.mjs";

const dir = path.resolve(process.argv[2] || "models/d1-2B-ONNX");
const fixtures = JSON.parse(fs.readFileSync(new URL("../test/fixtures/d1-reference.json", import.meta.url), "utf8"));
const tokenizerJson = JSON.parse(fs.readFileSync(path.join(dir, "tokenizer.json"), "utf8"));
const tokenizer = new T.PreTrainedTokenizer(tokenizerJson, JSON.parse(fs.readFileSync(path.join(dir, "tokenizer_config.json"), "utf8")));
const encode = (text) => Array.from(tokenizer(text, { add_special_tokens: false }).input_ids.data, Number);
const specialTokens = tokenizerJson.added_tokens.filter((t) => t.special).map((t) => t.content);
const session = await ort.InferenceSession.create(path.join(dir, "onnx", "decoder_q4.onnx"));
const int64 = (values, dims) => new ort.Tensor("int64", BigInt64Array.from(values, BigInt), dims);

let failures = 0;
let worst = 0;
for (const [c, fx] of fixtures.entries()) {
  const rows = packRows({ encode, specialTokens, state: fx.state, questions: fx.questions });
  const packed = rows.length === fx.rows.length && rows.every((r, i) => JSON.stringify([r.ids, r.questionIds, r.slots]) ===
    JSON.stringify([fx.rows[i].input_ids[0], fx.rows[i].question_ids[0], fx.rows[i].slot_positions]));
  const logits = [];
  for (const row of rows) {
    const n = row.ids.length;
    const { logits: out } = await session.run({
      input_ids: int64(row.ids, [1, n]),
      attention_mask: int64(new Array(n).fill(1), [1, n]),
      position_ids: int64(Array.from({ length: n }, (_, i) => i), [1, n]),
      question_ids: int64(row.questionIds, [1, n]),
      slot_positions: int64(row.slots, [row.slots.length]),
      image_features: new ort.Tensor("float32", new Float32Array(0), [0, 2048]),
      video_features: new ort.Tensor("float32", new Float32Array(0), [0, 2048]),
    }, ["logits"]);
    logits.push({ at: (slot, id) => out.data[slot * out.dims[1] + id] });
  }
  const answers = decodeRows(rows, fx.questions, (r) => logits[r]);
  let delta = 0;
  let same = packed;
  for (const [name, py] of Object.entries(fx.answers)) {
    const js = answers[name];
    const pv = py.type === "noul" ? [py.noul] : Object.values(py.probabilities);
    const jv = js.type === "noul" ? [js.noul] : Object.values(js.probabilities);
    delta = Math.max(delta, ...pv.map((v, i) => Math.abs(v - jv[i])));
    const top = (a) => (a.type === "noul" ? a.noul >= 0.5 : a.type === "choice" ? a.choice : a.score);
    same &&= top(py) === top(js);
  }
  worst = Math.max(worst, delta);
  if (!same) failures += 1;
  console.log(`case ${c}: ${rows.length} row(s), packing ${packed ? "identical" : "DIFFERENT"}, answers ${same ? "same" : "DIFFERENT"}, max |Δp| ${delta.toExponential(1)}`);
}
console.log(`\nworst |Δp| ${worst.toExponential(1)}; ${failures ? `${failures} FAILURES` : "rows and answers match Liquid's runtime"}`);
process.exit(failures ? 1 : 0);
