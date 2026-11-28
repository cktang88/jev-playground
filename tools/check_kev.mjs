// Checks the in-browser Kev port (public/js/local/kev-core.mjs) against the model card's own reference code.
// The card for onnx-community/kev-0.6b-ONNX gives a JavaScript packing example; this runs that example's
// packing (with the delimiter ids taken from config.json, see below) next to kev-core's `pack` on the real
// tokenizer, requires identical tokens and option positions, then runs the real model (q4, CPU) on it.
//
//   npm install --no-save onnxruntime-node @huggingface/transformers
//   node tools/check_kev.mjs          # downloads the tokenizer and ~375 MB of weights from Hugging Face once
//
// The card's snippet looks the delimiter ids up with `enc(t)[0]`, but `enc` escapes "<|name|>" to
// "<¦name¦>" first, so every delimiter becomes token 27 ("<"). The ids here, as in kev-core, are
// config.json's `kev.delimiter_ids`.
import { AutoTokenizer, PreTrainedModel, Tensor } from "@huggingface/transformers";
import { decode, pack } from "../public/js/local/kev-core.mjs";

const repo = "onnx-community/kev-0.6b-ONNX";
const tokenizer = await AutoTokenizer.from_pretrained(repo);
const encode = (text) => Array.from(tokenizer(text, { add_special_tokens: false }).input_ids.data, Number);
const enc = (t) => encode(t.replace(/<\|([A-Za-z0-9_]+)\|>/g, "<¦$1¦>"));
const [STATE, Q, OPT, END, DECIDE] = [151659, 151660, 151648, 151649, 151661];

// The card's example request, verbatim.
const state = "I was charged twice for the same order and nobody answers my emails. I want my money back now.";
const cardQuestions = [
  { instr: "Which team should handle this ticket?", options: ["billing: Charges, refunds, invoices", "technical support: Bugs, outages, login problems", "sales", "account management"] },
  { instr: "Is the customer asking for a refund?", options: ["no", "yes"] },
  { instr: "How positive is the sentiment of this message?", options: ["very negative", "negative", "neutral", "positive", "very positive"] },
];
const tokens = [STATE, ...enc(state)];
const groups = cardQuestions.map((q) => {
  const spans = q.options.map((o) => [OPT, ...enc(o), END]);
  const branch = [Q, ...enc(q.instr), ...spans.flat(), DECIDE];
  const base = tokens.length;
  let cursor = 1 + enc(q.instr).length;
  const ends = spans.map((s) => { cursor += s.length; return base + cursor - 1; });
  tokens.push(...branch);
  return ends;
});

// The same request as System One questions, through kev-core.
const questions = {
  team: { type: "choice", instructions: "Which team should handle this ticket?", criteria: { billing: "Charges, refunds, invoices", "technical support": "Bugs, outages, login problems", sales: null, "account management": null } },
  refund: { type: "noul", instructions: "Is the customer asking for a refund?" },
  sentiment: { type: "score", instructions: "How positive is the sentiment of this message?", criteria: ["very negative", "negative", "neutral", "positive", "very positive"] },
};
const packed = pack({ encode, state, questions });
const sameTokens = JSON.stringify(packed.tokens) === JSON.stringify(tokens);
const sameEnds = JSON.stringify(packed.branches.map((b) => b.ends)) === JSON.stringify(groups);
console.log(`tokens identical to the card's packing: ${sameTokens}; option positions identical: ${sameEnds} (${tokens.length} tokens)`);

const model = await PreTrainedModel.from_pretrained(repo, { dtype: "q4", device: "cpu" });
const { logits } = await model({
  input_ids: new Tensor("int64", BigInt64Array.from(packed.tokens, BigInt), [1, packed.tokens.length]),
  attention_mask: new Tensor("int64", new BigInt64Array(packed.tokens.length).fill(1n), [1, packed.tokens.length]),
});
const answers = decode(packed.branches, Array.from(logits.type === "float32" ? logits.data : logits.to("float32").data));
console.log(JSON.stringify(answers, null, 1));
process.exit(sameTokens && sameEnds ? 0 : 1);
