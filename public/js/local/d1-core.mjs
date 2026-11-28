// Liquid AI d1 (LiquidAI/d1-2B, LiquidAI/d1-Omni-2B): request packing and answer readout for
// noul / choice / score questions, ported from the checkpoints' host code (prompt.py, attention.pack_set,
// calibration.py, api.answer; LFM Open License v1.0) as LiquidONNX's d1 session runs it on the
// published ONNX decoder. Pure functions: the browser runner (d1.mjs) and the Node parity
// check feed them a tokenizer and the decoder's slot logits.
//
// A row is one state and up to 16 questions:
//   <|startoftext|><|im_start|>user\n{state}\n\n\nQUESTION:\n{q1 block}<|im_end|>\n<|im_start|>assistant\n<think></think>
//   QUESTION:\n{q2 block}<|im_end|>\n<|im_start|>assistant\n<think></think> ...
// `question_ids` marks each token: -1 on the state, k on question k (the decoder's set mask: a
// question sees the state and itself, never another question). Each question's answer is read at
// its last token: the best of its options' token forms, divided by the calibration temperature,
// softmaxed.
//
// Model-specific values (option code scheme, questions a row, temperatures) come from each
// checkpoint's own config.json and calibration.json through settingsFrom(): its recommended config.

export const D1 = {
  bos: "<|startoftext|>",
  imStart: "<|im_start|>",
  imEnd: "<|im_end|>",
  lead: "<think></think>", // LEADS for every LFM3 family (lfm3.py)
  header: "QUESTION:\n",
  maxRowTokens: 8191, // onnxruntime-web with decoder_q4f16: rows under 8,192 tokens
};

// d1-2B's recorded settings, for callers that don't pass any (tests).
export const D1_2B_SETTINGS = { codeScheme: 2, setSize: 16, temperatures: {}, defaultTemperature: 1.337398453966105 };

const SET_SIZE = 4; // attention.SET_SIZE: the set size when a checkpoint records none
const TRAINED_SET_SIZE = 128;

// runner.SlotReader._serve + Calibration.load: a checkpoint's settings from its config.json and
// calibration.json. Only what this port implements is accepted: "set" attention, prompt 1 or 2
// (they differ only for box questions), option code scheme 1 or 2.
export function settingsFrom(config, calibration) {
  const attention = config.d1_attention || "causal";
  if (attention !== "set") throw new Error(`d1_attention "${attention}" is not supported here (only "set")`);
  const prompt = config.d1_prompt || 1;
  if (![1, 2].includes(prompt)) throw new Error(`d1_prompt ${prompt} is not supported`);
  const codeScheme = config.d1_codes ?? 1;
  if (![1, 2].includes(codeScheme)) throw new Error(`d1_codes ${codeScheme} is not supported`);
  const setSize = config.d1_set_size ?? SET_SIZE;
  if (!(setSize >= 2 && setSize <= TRAINED_SET_SIZE)) throw new Error(`d1_set_size must be 2-${TRAINED_SET_SIZE}`);
  return {
    codeScheme,
    setSize,
    temperatures: calibration?.temperatures || {},
    defaultTemperature: calibration?.default ?? 1,
  };
}

// calibration.bucket / question_bucket: which temperature a question uses.
export function bucket(q) {
  if (q.type === "noul") return "noul";
  const k = q.type === "score" ? q.criteria.length : Object.keys(q.criteria).length;
  if (q.type === "score") return `score:${k}`;
  if (k <= 3) return "choice:small";
  if (k <= 8) return "choice:mid";
  if (k <= 26) return "choice:large";
  return "choice:inventory";
}

export function temperatureFor(settings, q) {
  return settings.temperatures[bucket(q)] ?? settings.defaultTemperature;
}

const BREAK = "​";
const LETTERS = Array.from({ length: 26 }, (_, i) => String.fromCharCode(65 + i));
const FALLBACK_POOL = [
  ...LETTERS,
  ...Array.from({ length: 100 }, (_, i) => String(i).padStart(2, "0")),
  ...Array.from({ length: 26 }, (_, i) => String.fromCharCode(97 + i)),
  ...Array.from({ length: 200 }, (_, i) => `#${i}`),
  ...LETTERS.flatMap((a) => LETTERS.map((b) => a + b)),
];

// ---- caller text --------------------------------------------------------------------

// prompt.plain: a zero-width space after the first character of any special token's text, so
// caller text can never open a turn or a placeholder. Repeats for matches the first pass made.
export function makePlain(specialTokens) {
  const names = [...new Set(specialTokens)].filter((n) => n.length > 1 && !n.includes(BREAK)).sort((a, b) => b.length - a.length);
  if (!names.length) return (text) => text;
  const pattern = new RegExp(names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
  return (text) => {
    let out = text;
    for (;;) {
      let n = 0;
      out = out.replace(pattern, (m) => {
        n += 1;
        return m[0] + BREAK + m.slice(1);
      });
      if (!n) return out;
    }
  };
}

// prompt.state_block under the default "json_only" style.
export function stateBlock(state) {
  return typeof state === "string" ? `${state}\n\n` : `${JSON.stringify(state, null, 2)}\n\n`;
}

const pyStr = (v) => (v === null || v === undefined ? "None" : v === true ? "True" : v === false ? "False" : String(v));

// ---- option codes -------------------------------------------------------------------------

// prompt.option_codes: native letters when the labels already are letters, else A..Z, then AA, AB.. (scheme 2).
export function optionCodes(labels, scheme = D1_2B_SETTINGS.codeScheme) {
  const labs = labels.map((x) => String(x).trim());
  if (labs.length && labs.every((k) => k.length === 1 && /^\p{L}$/u.test(k))) return labs;
  if (labs.length <= 26) return LETTERS.slice(0, labs.length);
  if (scheme === 2) return [...LETTERS, ...LETTERS.flatMap((a) => LETTERS.map((b) => a + b))].slice(0, labs.length);
  return labs.map((_, i) => String(i).padStart(2, "0"));
}

// prompt.aliases: each label's distinct single-token code [(code, id)], from the fallback pool when a code isn't one token.
export function aliases(encode, labels, scheme = D1_2B_SETTINGS.codeScheme) {
  const used = new Set();
  const out = [];
  const take = (raw) => {
    const ids = encode(raw);
    if (ids.length !== 1 || used.has(ids[0])) return false;
    out.push([raw, ids[0]]);
    used.add(ids[0]);
    return true;
  };
  for (const code of optionCodes(labels, scheme)) {
    if (take(code)) continue;
    if (!FALLBACK_POOL.some(take)) throw new Error(`no single-token code left for ${labels.length} options`);
  }
  return out;
}

// prompt._ids: the distinct single-token encodings of `texts`.
function singleIds(encode, texts) {
  const out = [];
  for (const t of texts) {
    const ids = encode(t);
    if (ids.length === 1 && !out.includes(ids[0])) out.push(ids[0]);
  }
  return out;
}

// ---- questions ----------------------------------------------------------------------------

// prompt.question_block for the three option types ("desc" option style).
function questionBlock(encode, q, scheme) {
  if (q.type === "noul") {
    const extra = q.criteria ? `\nYes: ${pyStr(q.criteria.true)}\nNo: ${pyStr(q.criteria.false)}` : "";
    return `${q.instructions}${extra}\n\nReply with yes or no only.`;
  }
  if (q.type === "score") {
    const legend = q.criteria.map((name, i) => `${i} ${name}`).join("\n");
    return `${q.instructions}\n\n${legend}\n\nReply with a single digit 0-${q.criteria.length - 1} only.`;
  }
  if (q.type === "choice") {
    const labels = Object.keys(q.criteria);
    const lines = aliases(encode, labels, scheme).map(([code], i) => {
      const desc = q.criteria[labels[i]];
      return `${code} ${desc || labels[i].replaceAll("_", " ")}`;
    });
    return `${q.instructions}\n\nOptions:\n${lines.join("\n")}\n\nReply with the option code only.`;
  }
  throw new Error(`d1 runs noul, choice and score questions here, not ${q.type}`);
}

// prompt.readout_ids: token ids scored per option (max-pooled), in option order.
export function readoutIds(encode, q, scheme = D1_2B_SETTINGS.codeScheme) {
  if (q.type === "noul") {
    const yes = singleIds(encode, ["yes", "Yes", "YES"]);
    const no = singleIds(encode, ["no", "No", "NO"]);
    if (!yes.length || !no.length) throw new Error("tokenizer has no single-token yes/no");
    return [yes, no];
  }
  if (q.type === "score") {
    return q.criteria.map((_, i) => {
      const group = singleIds(encode, [String(i)]);
      if (!group.length) throw new Error(`score with ${q.criteria.length} levels needs single-token digits (2 to 10 levels)`);
      return group;
    });
  }
  return aliases(encode, Object.keys(q.criteria), scheme).map(([code, id]) => [id, ...singleIds(encode, [` ${code}`]).filter((i) => i !== id)]);
}

// ---- packing --------------------------------------------------------------------------------

// encode: (text) => token ids without special tokens added (added tokens in the text still match).
// specialTokens: the tokenizer's special token strings. Returns one entry per decoder row.
export function packRows({ encode, specialTokens, state, questions, settings = D1_2B_SETTINGS, maxRowTokens = D1.maxRowTokens }) {
  const { setSize, codeScheme } = settings;
  const plain = makePlain(specialTokens);
  const names = Object.keys(questions);
  if (!names.length) throw new Error("ask at least one question");
  const prefix = `${D1.bos}${D1.imStart}user\n${plain(stateBlock(state))}\n${D1.header}`;
  const suffix = (q) => `${plain(questionBlock(encode, q, codeScheme))}${D1.imEnd}\n${D1.imStart}assistant\n${D1.lead}`;
  const rows = [];
  for (let start = 0; start < names.length; start += setSize) {
    const group = names.slice(start, start + setSize);
    const suffixes = group.map((n) => suffix(questions[n]));
    // attention.pack_set: the first question tokenized with its state, each further one as "QUESTION:\n" + suffix.
    let ids = encode(prefix + suffixes[0]);
    const stateLength = ids.length - encode(suffixes[0]).length;
    let questionIds = [...new Array(stateLength).fill(-1), ...new Array(ids.length - stateLength).fill(1)];
    const slots = [ids.length - 1];
    suffixes.slice(1).forEach((s, k) => {
      const own = encode(D1.header + s);
      ids = [...ids, ...own];
      questionIds = [...questionIds, ...new Array(own.length).fill(k + 2)];
      slots.push(ids.length - 1);
    });
    if (ids.length > maxRowTokens) {
      throw new Error(`a packed row is ${ids.length} tokens; d1 here takes rows up to ${maxRowTokens} (shorten the state or ask fewer questions)`);
    }
    rows.push({ names: group, ids, questionIds, slots, readouts: group.map((n) => readoutIds(encode, questions[n], codeScheme)) });
  }
  return rows;
}

// ---- readout ---------------------------------------------------------------------------------

function softmax(values) {
  const max = Math.max(...values);
  const exps = values.map((v) => Math.exp(v - max));
  const total = exps.reduce((a, b) => a + b, 0);
  return exps.map((v) => v / total);
}

// prompt.readout + calibration: each option's best form (log-softmax is a per-slot shift, which
// the softmax ignores), divided by the temperature, softmaxed.
export function optionProbabilities(slotLogits, groups, temperature = D1_2B_SETTINGS.defaultTemperature) {
  return softmax(groups.map((g) => Math.max(...g.map((id) => slotLogits(id))) / temperature));
}

// api.answer with its defaults: a noul's P(yes); a choice's likeliest option; a score's median level.
export function answer(q, probs) {
  if (q.type === "noul") return { type: "noul", noul: probs[0] };
  const best = probs.indexOf(Math.max(...probs));
  if (q.type === "choice") {
    const names = Object.keys(q.criteria);
    return { type: "choice", choice: names[best], confidence: probs[best], probabilities: Object.fromEntries(names.map((n, i) => [n, probs[i]])) };
  }
  let mass = 0;
  let level = probs.length - 1;
  for (let i = 0; i < probs.length; i += 1) {
    mass += probs[i];
    if (mass >= 0.5) {
      level = i;
      break;
    }
  }
  return {
    type: "score",
    score: level,
    confidence: probs[best],
    probabilities: Object.fromEntries(probs.map((p, i) => [String(i), p])),
    legend: Object.fromEntries(q.criteria.map((text, i) => [String(i), text])),
  };
}

// rows: packRows' output; logitsFor(rowIndex) -> { at(slotIndex, tokenId) } over that row's decoder output.
export function decodeRows(rows, questions, logitsFor, settings = D1_2B_SETTINGS) {
  const answers = {};
  rows.forEach((row, r) => {
    const logits = logitsFor(r);
    row.names.forEach((name, s) => {
      const q = questions[name];
      answers[name] = answer(q, optionProbabilities((id) => logits.at(s, id), row.readouts[s], temperatureFor(settings, q)));
    });
  });
  return answers;
}
