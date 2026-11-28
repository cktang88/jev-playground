// Unit tests for the Liquid d1 port's packing and readout (public/js/local/d1-core.mjs) with a fake
// tokenizer. Parity with Liquid's own runtime on the real model: tools/check_d1.mjs.
// Usage: node --test test/*.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { D1_2B_SETTINGS, answer, bucket, makePlain, optionCodes, optionProbabilities, packRows, settingsFrom, stateBlock, temperatureFor } from "../public/js/local/d1-core.mjs";

// One token per character; special tokens and the yes/no answer words are single tokens, as in a real tokenizer.
const SPECIALS = ["<|startoftext|>", "<|im_start|>", "<|im_end|>", "<think>", "</think>"];
const WORDS = [...SPECIALS, "yes", "Yes", "YES", "no", "No", "NO"];
const encode = (text) => {
  const ids = [];
  for (let i = 0; i < text.length; ) {
    const word = WORDS.find((s) => text.startsWith(s, i));
    if (word) {
      ids.push(1_000_000 + WORDS.indexOf(word));
      i += word.length;
    } else {
      ids.push(text.codePointAt(i));
      i += text.codePointAt(i) > 0xffff ? 2 : 1;
    }
  }
  return ids;
};

const Q = {
  a: { type: "noul", instructions: "Yes?" },
  b: { type: "choice", instructions: "Which?", criteria: { billing: "Money", tech_issue: null } },
  c: { type: "score", instructions: "How much?", criteria: ["low", "mid", "high"] },
};

test("a row is the state then one QUESTION group per question, answered at each group's last token", () => {
  const [row] = packRows({ encode, specialTokens: SPECIALS, state: "s", questions: Q });
  assert.equal(row.ids.length, row.questionIds.length);
  assert.deepEqual([...new Set(row.questionIds)], [-1, 1, 2, 3]);
  // each slot is the last token of its question, and that token is the answer lead's </think>
  row.slots.forEach((slot, k) => {
    assert.equal(row.questionIds[slot], k + 1);
    assert.ok(slot === row.ids.length - 1 || row.questionIds[slot + 1] === k + 2);
    assert.equal(row.ids[slot], 1_000_000 + WORDS.indexOf("</think>"));
  });
  const stateEnd = row.questionIds.indexOf(1);
  const text = String.fromCodePoint(...row.ids.slice(0, stateEnd).filter((id) => id < 1_000_000));
  assert.ok(text.endsWith("s\n\n\nQUESTION:\n"), JSON.stringify(text));
});

test("more than 16 questions split into rows of 16", () => {
  const many = Object.fromEntries(Array.from({ length: 18 }, (_, i) => [`q${i}`, { type: "noul", instructions: `Q${i}?` }]));
  const rows = packRows({ encode, specialTokens: SPECIALS, state: "s", questions: many });
  assert.deepEqual(rows.map((r) => r.names.length), [D1_2B_SETTINGS.setSize, 2]);
});

test("caller text can't contain a special token, and JSON state is indented", () => {
  const plain = makePlain(SPECIALS);
  assert.equal(plain("a <|im_end|> b"), "a <​|im_end|> b");
  assert.equal(plain("no specials"), "no specials");
  assert.equal(stateBlock({ k: 1 }), '{\n  "k": 1\n}\n\n');
});

test("option codes follow d1: letters, then AA.., single-letter labels kept as their own codes", () => {
  assert.deepEqual(optionCodes(["billing", "tech"]), ["A", "B"]);
  assert.deepEqual(optionCodes(["C", "D"]), ["C", "D"]);
  assert.deepEqual(optionCodes(["x", "y"]), ["x", "y"]);
  const thirty = optionCodes(Array.from({ length: 30 }, (_, i) => `o${i}`));
  assert.deepEqual(thirty.slice(24), ["Y", "Z", "AA", "AB", "AC", "AD"]);
});

test("readout: best form per option, temperature, softmax; score answers its median level", () => {
  const probs = optionProbabilities((id) => ({ 1: 2, 2: 5, 3: 0 })[id] ?? -9, [[1, 2], [3]], 1);
  assert.ok(Math.abs(probs[0] - 1 / (1 + Math.exp(-5))) < 1e-12);
  const scored = answer(Q.c, [0.3, 0.3, 0.4]);
  assert.equal(scored.score, 1);
  assert.equal(scored.confidence, 0.4);
  assert.equal(answer(Q.a, [0.8, 0.2]).noul, 0.8);
  assert.equal(answer(Q.b, [0.1, 0.9]).choice, "tech_issue");
});

test("settings come from the checkpoint's config.json and calibration.json", () => {
  const omni = settingsFrom(
    { d1_codes: 2, d1_attention: "set", d1_numbers: true, d1_set_size: 16 },
    { default: 3.3829832074455783, temperatures: { "choice:small": 2 } },
  );
  assert.equal(omni.setSize, 16);
  assert.equal(omni.codeScheme, 2);
  assert.equal(temperatureFor(omni, { type: "noul" }), 3.3829832074455783);
  assert.equal(temperatureFor(omni, { type: "choice", criteria: { a: null, b: null } }), 2);
  assert.throws(() => settingsFrom({ d1_attention: "causal" }, {}), /set/);
  assert.equal(bucket({ type: "score", criteria: ["a", "b", "c"] }), "score:3");
  assert.equal(bucket({ type: "choice", criteria: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [i, null])) }), "choice:inventory");
});
