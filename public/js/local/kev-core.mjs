// Kev request packing and answer decoding: pure functions with no dependencies, so the
// same code runs in the browser (kev.mjs) and in Node tests.
//
// Kev reads one sequence: the state, then one branch per question, each holding its
// instruction, its options wrapped in option delimiters, and a decide token. A
// block-causal mask (built inside the ONNX graph) lets each branch see only the state
// and itself. The graph's `logits` output has one score per token; an option's score is
// the value at its closing option delimiter, softmaxed within its question.
// Source: https://huggingface.co/onnx-community/kev-0.6b-ONNX (README + config.json `kev`).

export const KEV = {
  ids: { state: 151659, question: 151660, optionStart: 151648, optionEnd: 151649, decide: 151661 },
  maxStateTokens: 8192,
  maxBranchTokens: 8192,
  maxOptions: 255,
  noulOptions: ["no", "yes"],
};

// Caller text must never contain a delimiter: <|name|> becomes <¦name¦> before tokenizing.
export function escapeUserText(text) {
  return text.replace(/<\|([A-Za-z0-9_]+)\|>/g, "<¦$1¦>");
}

// Structured state or guidance renders as indented `key: value` text, the way Kev was
// trained (kev.api.render). Strings pass through unchanged.
export function renderValue(value, indent = 0) {
  const pad = " ".repeat(indent);
  if (value === null || value === undefined) return "";
  if (typeof value !== "object") return `${pad}${String(value)}`;
  const lines = [];
  const entries = Array.isArray(value) ? value.map((item) => [null, item]) : Object.entries(value);
  for (const [key, inner] of entries) {
    const label = key === null ? "-" : `${key}:`;
    if (inner !== null && typeof inner === "object") {
      lines.push(`${pad}${label}`, renderValue(inner, indent + 2));
    } else {
      lines.push(`${pad}${label} ${inner === null || inner === undefined ? "" : String(inner)}`.trimEnd());
    }
  }
  return lines.join("\n");
}

function optionText(name, description) {
  const detail = description === null || description === undefined ? "" : renderValue(description);
  return detail ? `${name}: ${detail}` : name;
}

// Turns one System One question into Kev's option list, plus a decoder that maps the
// option probabilities back to the System One answer shape for that question type.
export function questionOptions(question) {
  switch (question.type) {
    case "noul": {
      const criteria = question.criteria || {};
      return {
        options: [optionText("no", criteria.false), optionText("yes", criteria.true)],
        decode: (probabilities) => ({ type: "noul", noul: round(probabilities[1]) }),
      };
    }
    case "choice": {
      const names = Object.keys(question.criteria);
      return {
        options: names.map((name) => optionText(name, question.criteria[name])),
        decode: (probabilities) => {
          const byName = Object.fromEntries(names.map((name, index) => [name, round(probabilities[index])]));
          const best = names[probabilities.indexOf(Math.max(...probabilities))];
          return { type: "choice", choice: best, probabilities: byName, confidence: confidenceFrom(probabilities) };
        },
      };
    }
    case "score": {
      const levels = question.criteria;
      return {
        options: levels.map((level) => renderValue(level)),
        decode: (probabilities) => ({
          type: "score",
          score: round(probabilities.reduce((sum, p, index) => sum + index * p, 0)),
          legend: Object.fromEntries(levels.map((level, index) => [String(index), level])),
          probabilities: Object.fromEntries(probabilities.map((p, index) => [String(index), round(p)])),
          confidence: confidenceFrom(probabilities),
        }),
      };
    }
    default:
      throw new Error(`Kev does not answer ${question.type} questions.`);
  }
}

// encode: (text) => number[] token ids, without special tokens.
// Returns the token sequence plus, per question, the index of every option's end token.
// Each branch plus the state must fit in maxBranchTokens, so an over-long state is cut
// to whatever room the longest branch leaves (and never past maxStateTokens).
export function pack({ encode, state, questions }) {
  const enc = (text) => encode(escapeUserText(text));
  const built = Object.entries(questions).map(([id, question]) => {
    const { options, decode } = questionOptions(question);
    if (options.length < 1 || options.length > KEV.maxOptions) {
      throw new Error(`Question "${id}" has ${options.length} options; Kev takes 1-${KEV.maxOptions}.`);
    }
    const branch = [KEV.ids.question, ...enc(renderValue(question.instructions))];
    const ends = [];
    for (const option of options) {
      branch.push(KEV.ids.optionStart, ...enc(option), KEV.ids.optionEnd);
      ends.push(branch.length - 1);
    }
    branch.push(KEV.ids.decide);
    // +1 for the state delimiter, +1 so at least one state token fits.
    if (branch.length + 2 > KEV.maxBranchTokens) {
      throw new Error(`Question "${id}" is ${branch.length} tokens; with the state it must fit in Kev's limit of ${KEV.maxBranchTokens}.`);
    }
    return { id, branch, ends, decode };
  });

  const longest = Math.max(0, ...built.map((entry) => entry.branch.length));
  const room = Math.min(KEV.maxStateTokens, KEV.maxBranchTokens - 1 - longest);
  let stateIds = enc(renderValue(state));
  const truncated = stateIds.length > room;
  if (truncated) stateIds = stateIds.slice(0, room);

  const tokens = [KEV.ids.state, ...stateIds];
  const branches = built.map(({ id, branch, ends, decode }) => {
    const offset = tokens.length;
    tokens.push(...branch);
    return { id, ends: ends.map((end) => offset + end), decode };
  });
  return { tokens, branches, stateTokens: stateIds.length, truncated };
}

export function softmax(values) {
  const max = Math.max(...values);
  const exps = values.map((value) => Math.exp(value - max));
  const total = exps.reduce((sum, value) => sum + value, 0);
  return exps.map((value) => value / total);
}

// scores: one logit per token, from the model's `logits` output.
export function decode(branches, scores) {
  const answers = {};
  for (const branch of branches) {
    answers[branch.id] = branch.decode(softmax(branch.ends.map((index) => scores[index])));
  }
  return answers;
}

// Kev returns only option probabilities. Confidence is derived locally from how peaked
// the distribution is (1 - normalized entropy), so it is comparable across questions but
// is not the same calibrated quantity Jev reports.
export function confidenceFrom(probabilities) {
  const values = probabilities.filter((value) => value > 0);
  if (values.length < 2) return 1;
  const entropy = -values.reduce((sum, value) => sum + value * Math.log(value), 0);
  return round(Math.max(0, Math.min(1, 1 - entropy / Math.log(values.length))));
}

function round(value) {
  return Number(value.toFixed(4));
}
