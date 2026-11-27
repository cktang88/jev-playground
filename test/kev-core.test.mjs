// Unit tests for Kev request packing/decoding (public/js/local/kev-core.mjs) with a
// fake tokenizer; the real model is exercised by hand in the browser and in Node.
// Usage: node --test test/*.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { KEV, decode, escapeUserText, pack, renderValue } from "../public/js/local/kev-core.mjs";

// One fake token per character keeps positions easy to check.
const encode = (text) => Array.from(text, (char) => char.codePointAt(0));
const { ids } = KEV;

test("pack lays out state, branches and option end positions", () => {
  const { tokens, branches } = pack({
    encode,
    state: "ab",
    questions: { q: { type: "choice", instructions: "x?", criteria: { y: null, z: "zz" } } },
  });
  const expected = [ids.state, ...encode("ab"), ids.question, ...encode("x?"), ids.optionStart, ...encode("y"), ids.optionEnd, ids.optionStart, ...encode("z: zz"), ids.optionEnd, ids.decide];
  assert.deepEqual(tokens, expected);
  assert.deepEqual(branches[0].ends.map((index) => tokens[index]), [ids.optionEnd, ids.optionEnd]);
  assert.equal(branches[0].ends[0], 8);
});

test("noul options are no/yes in that order, with criteria descriptions", () => {
  const { tokens } = pack({ encode, state: "s", questions: { n: { type: "noul", instructions: "i", criteria: { true: "T", false: "F" } } } });
  const text = String.fromCodePoint(...tokens.filter((token) => token < 0x110000));
  assert.ok(text.indexOf("no: F") < text.indexOf("yes: T"));
});

test("decode maps option logits back to System One answers", () => {
  const packed = pack({
    encode,
    state: "s",
    questions: {
      n: { type: "noul", instructions: "i" },
      c: { type: "choice", instructions: "i", criteria: { a: null, b: null } },
      s: { type: "score", instructions: "i", criteria: ["low", "mid", "high"] },
    },
  });
  const scores = new Array(packed.tokens.length).fill(0);
  const [noul, choice, score] = packed.branches;
  scores[noul.ends[1]] = 5; // yes
  scores[choice.ends[1]] = 5; // b
  scores[score.ends[2]] = 5; // high
  const answers = decode(packed.branches, scores);
  assert.ok(answers.n.noul > 0.99);
  assert.equal(answers.c.choice, "b");
  assert.ok(answers.c.confidence > 0.8);
  assert.ok(answers.s.score > 1.9 && answers.s.score <= 2);
  assert.deepEqual(answers.s.legend, { 0: "low", 1: "mid", 2: "high" });
  assert.ok(Math.abs(Object.values(answers.s.probabilities).reduce((a, b) => a + b, 0) - 1) < 1e-3);
});

test("caller text cannot forge delimiters, and structure renders as key: value", () => {
  assert.equal(escapeUserText("hi <|fim_prefix|> there"), "hi <¦fim_prefix¦> there");
  assert.equal(renderValue({ plan: "pro", seats: 4, tags: ["a", "b"], owner: { name: "Dana" } }), "plan: pro\nseats: 4\ntags:\n  - a\n  - b\nowner:\n  name: Dana");
});

test("limits: an over-long state is cut to leave room for the longest question", () => {
  const questions = { n: { type: "noul", instructions: "i".repeat(50) } };
  const long = pack({ encode, state: "x".repeat(KEV.maxStateTokens + 10), questions });
  const branchLength = long.tokens.length - 1 - long.stateTokens;
  assert.equal(long.truncated, true);
  assert.equal(1 + long.stateTokens + branchLength, KEV.maxBranchTokens);
  const short = pack({ encode, state: "x".repeat(100), questions });
  assert.equal(short.truncated, false);
  assert.throws(() => pack({ encode, state: "s", questions: { big: { type: "noul", instructions: "i".repeat(KEV.maxBranchTokens) } } }), /limit/);
  assert.throws(() => pack({ encode, state: "s", questions: { b: { type: "box", instructions: "i" } } }), /box/);
});
