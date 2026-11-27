// Parity of the JavaScript port of Beveridge's feature extraction (public/js/local/bev-features.mjs)
// with bev-decisions 0.2.5's Python features.py. The fixture holds Python's outputs for the
// same inputs (made with bev._core.features; see tools/export_beveridge.py for the package).
// Usage: node --test test/*.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { extract, facts, optionFeats, pyFloat, stateFacts, valueFeatures } from "../public/js/local/bev-features.mjs";

const fixture = JSON.parse(fs.readFileSync(new URL("./fixtures/bev-features.json", import.meta.url), "utf8"));

// Python's json writes inf/nan as strings in this fixture.
const norm = (x) => {
  if (typeof x === "number") return Number.isNaN(x) ? "nan" : Number.isFinite(x) ? x : x > 0 ? "inf" : "-inf";
  if (Array.isArray(x)) return x.map(norm);
  if (x && typeof x === "object") return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, norm(v)]));
  return x;
};

function close(actual, expected, path = "") {
  if (typeof expected === "number") {
    assert.ok(Math.abs(actual - expected) <= 1e-9 * Math.max(1, Math.abs(expected)), `${path}: ${actual} vs ${expected}`);
  } else if (Array.isArray(expected)) {
    assert.equal(actual.length, expected.length, `${path}: length`);
    expected.forEach((value, i) => close(actual[i], value, `${path}[${i}]`));
  } else if (expected && typeof expected === "object") {
    assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort(), `${path}: keys`);
    for (const key of Object.keys(expected)) close(actual[key], expected[key], `${path}.${key}`);
  } else {
    assert.equal(actual, expected, path);
  }
}

fixture.forEach((c, n) => {
  test(`features match Python, case ${n}`, () => {
    close(norm(extract(c.state)), c.extract, "extract");
    close(norm(stateFacts(c.state)), c.state_facts, "state_facts");
    c.questions.forEach((q, i) => {
      close(norm(extract(q)), c.q_extract[i], `q${i}.extract`);
      close(norm(facts(c.state, q)), c.facts[i], `q${i}.facts`);
    });
    close(norm(optionFeats(c.state, c.options)), c.option_feats, "option_feats");
    close(norm(extract(c.state).map(valueFeatures)), c.value_features, "value_features");
  });
});

test("pyFloat follows Python float()", () => {
  assert.equal(pyFloat(" 12 "), 12);
  assert.equal(pyFloat("1e3"), 1000);
  assert.equal(pyFloat("1_000.5"), 1000.5);
  assert.ok(Number.isNaN(pyFloat("nan")));
  assert.equal(pyFloat("-inf"), -Infinity);
  assert.equal(pyFloat(""), null);
  assert.equal(pyFloat("0x10"), null);
  assert.equal(pyFloat("billing"), null);
});
