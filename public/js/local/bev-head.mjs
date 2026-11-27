// Beveridge's decision network in plain JavaScript, ported from bev-decisions 0.2.5
// (bev/_core/network.py BevNetwork.forward after the encoder, plus `probabilities` and
// model.py `_format`; Apache-2.0). Each question becomes a vector that gathers evidence from
// the document, is refined over three steps together with facts read from the text, and
// scores its options; learned halting weights combine the steps and a per-type temperature
// calibrates the result.
//
// encodeFn(ids, valueFeatures, valueScale) -> Float32Array [ids.length x H] runs the ONNX encoder.

import { FACT_DIM, FACT_KINDS, VAL_DIM, facts as questionFacts, optionFeats, stateFacts, valueFeatures } from "./bev-features.mjs";
import { Prompt } from "./bev-prompt.mjs";

const D = 256;
const STEPS = 3;
const QTYPES = { noul: 0, choice: 1, score: 2 };
const ALL_QUESTIONS = 15;
const SQRT_D = Math.sqrt(D);

// ---- tiny dense-math helpers (row-major, Float64 for accumulation) ---------------------

// x: rows of length `inDim` (array of Float64Array); W: [out x in]; returns rows of length out.
function linear(rows, layer) {
  const { weight, bias, out, inDim } = layer;
  return rows.map((x) => {
    const y = new Float64Array(out);
    for (let o = 0; o < out; o += 1) {
      let acc = bias ? bias[o] : 0;
      const base = o * inDim;
      for (let i = 0; i < inDim; i += 1) acc += weight[base + i] * x[i];
      y[o] = acc;
    }
    return y;
  });
}

const concat = (...parts) => {
  const out = new Float64Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
const add = (a, b) => a.map((v, i) => v + b[i]);
const mul = (a, b) => a.map((v, i) => v * b[i]);
const dot = (a, b) => {
  let acc = 0;
  for (let i = 0; i < a.length; i += 1) acc += a[i] * b[i];
  return acc;
};
const sigmoid = (x) => 1 / (1 + Math.exp(-x));

function softmax(values) {
  const max = Math.max(...values);
  if (max === -Infinity) return values.map(() => NaN); // all masked: torch gives NaN
  const exps = values.map((v) => (v === -Infinity ? 0 : Math.exp(v - max)));
  const total = exps.reduce((a, b) => a + b, 0);
  return exps.map((v) => v / total);
}

// erf via Abramowitz-Stegun 7.1.26 (absolute error < 1.5e-7), far below the 4-bit encoder's noise.
function erf(x) {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-ax * ax);
  return sign * y;
}
const gelu = (v) => v.map((x) => 0.5 * x * (1 + erf(x / Math.SQRT2)));
const relu = (v) => v.map((x) => (x > 0 ? x : 0));

function layerNorm(x, gamma, beta, eps = 1e-5) {
  const mean = x.reduce((a, b) => a + b, 0) / x.length;
  const variance = x.reduce((a, b) => a + (b - mean) ** 2, 0) / x.length;
  const inv = 1 / Math.sqrt(variance + eps);
  return x.map((v, i) => (v - mean) * inv * gamma[i] + beta[i]);
}

// ---- weights --------------------------------------------------------------------------

export async function loadHead(baseUrl, fetchImpl = fetch) {
  const [manifest, buffer] = await Promise.all([
    fetchImpl(`${baseUrl}head.json`).then((r) => r.json()),
    fetchImpl(`${baseUrl}head.bin`).then((r) => r.arrayBuffer()),
  ]);
  return headFrom(manifest, buffer);
}

export function headFrom(manifest, buffer) {
  const all = new Float32Array(buffer);
  const t = (name) => {
    const entry = manifest.tensors[name];
    if (!entry) throw new Error(`head.bin is missing ${name}`);
    const size = entry.shape.reduce((a, b) => a * b, 1);
    return { data: all.subarray(entry.offset, entry.offset + size), shape: entry.shape };
  };
  const lin = (name, hasBias = true) => {
    const w = t(`${name}.weight`);
    return { weight: w.data, bias: hasBias ? t(`${name}.bias`).data : null, out: w.shape[0], inDim: w.shape[1] };
  };
  const scalar = (name) => t(name).data[0];
  return {
    config: manifest,
    H: t("q_proj.weight").shape[1],
    q_proj: lin("q_proj"),
    o_proj: lin("o_proj"),
    o_late: lin("o_late"),
    qtype: t("qtype.weight").data,
    qid: t("qid.weight").data,
    ev_k: lin("ev_k"),
    ev_v: lin("ev_v"),
    ev_out: lin("ev_out"),
    fact_in: [lin("fact_in.0"), lin("fact_in.2")],
    core: {
      in_proj_weight: t("core.self_attn.in_proj_weight").data,
      in_proj_bias: t("core.self_attn.in_proj_bias").data,
      out_proj: lin("core.self_attn.out_proj"),
      linear1: lin("core.linear1"),
      linear2: lin("core.linear2"),
      norm1: [t("core.norm1.weight").data, t("core.norm1.bias").data],
      norm2: [t("core.norm2.weight").data, t("core.norm2.bias").data],
      heads: 8,
    },
    core_gate: scalar("core_gate"),
    halt: lin("halt"),
    opt_mlp: [lin("opt_mlp.0"), lin("opt_mlp.2")],
    op_gate: lin("op_gate"),
    opt_lex: lin("opt_lex"),
    fact_att: lin("fact_att", false),
    num_w: scalar("num_w"),
    fact_q: lin("fact_q", false),
    fact_mix: lin("fact_mix"),
    dec_sel: [lin("dec_sel.0"), lin("dec_sel.2")],
    dec_none: lin("dec_none"),
    dec_w: lin("dec_w"),
    temperatures: manifest.temperatures,
  };
}

const row = (table, index) => table.subarray(index * D, (index + 1) * D);
const mlp = ([a, b], rows) => linear(linear(rows, a).map(gelu), b);

// nn.TransformerEncoderLayer(D, 8, 4D, dropout=0, batch_first, norm_first=True, activation=relu).
function encoderLayer(core, x) {
  const n = x.length;
  const heads = core.heads;
  const hd = D / heads;
  const normed = x.map((r) => layerNorm(r, ...core.norm1));
  const qkv = linear(normed, { weight: core.in_proj_weight, bias: core.in_proj_bias, out: 3 * D, inDim: D });
  const attnOut = Array.from({ length: n }, () => new Float64Array(D));
  for (let h = 0; h < heads; h += 1) {
    const off = h * hd;
    for (let i = 0; i < n; i += 1) {
      const scores = new Array(n);
      for (let j = 0; j < n; j += 1) {
        let acc = 0;
        for (let k = 0; k < hd; k += 1) acc += qkv[i][off + k] * qkv[j][D + off + k];
        scores[j] = acc / Math.sqrt(hd);
      }
      const p = softmax(scores);
      for (let j = 0; j < n; j += 1) {
        for (let k = 0; k < hd; k += 1) attnOut[i][off + k] += p[j] * qkv[j][2 * D + off + k];
      }
    }
  }
  const sa = linear(attnOut, core.out_proj);
  const x1 = x.map((r, i) => add(r, sa[i]));
  const ff = linear(linear(x1.map((r) => layerNorm(r, ...core.norm2)), core.linear1).map(relu), core.linear2);
  return x1.map((r, i) => add(r, ff[i]));
}

// Mean of the given rows of h (an H-wide row-major Float32Array), zeros if none.
function poolRows(h, H, rows) {
  const out = new Float64Array(H);
  if (!rows.length) return out;
  for (const r of rows) for (let i = 0; i < H; i += 1) out[i] += h[r * H + i];
  for (let i = 0; i < H; i += 1) out[i] /= rows.length;
  return out;
}

// ---- forward ----------------------------------------------------------------------------

function buildFacts(item, prompt) {
  const nq = prompt.names.length;
  const fl = stateFacts(item.state).map((f) => [ALL_QUESTIONS, f]);
  prompt.names.forEach((n, i) => {
    for (const f of questionFacts(item.state, item.questions[n].instructions)) fl.push([i, f]);
  });
  if (!fl.length) return null;
  const wheresFor = { state: ["state", "state"], both: ["state", "question"], question: ["question", "question"] };
  return fl.map(([i, f]) => {
    const spans = f.spans.slice(0, 2).map(([s0, s1], sidx) => {
      const where = wheresFor[f.where][sidx];
      const base = where === "state" ? prompt.stateOff : prompt.instrOff[i < nq ? i : 0];
      return prompt.tokensIn(base + s0, base + s1);
    });
    while (spans.length < 2) spans.push([]);
    return {
      tag: i,
      feats: [...f.feats, ...FACT_KINDS.map((k) => Number(f.kind === k))],
      spans,
      result: f.result === null || f.result === undefined ? NaN : f.result,
    };
  });
}

function valueFeatureMatrix(prompt) {
  const vfeat = new Float32Array(prompt.ids.length * VAL_DIM);
  for (const [v, off] of prompt.values) {
    const feats = valueFeatures(v);
    for (const k of prompt.tokensIn(off + v.start, off + v.end)) vfeat.set(feats, k * VAL_DIM);
  }
  return vfeat;
}

function exactYesNo(head, base, zq, Fc, bits) {
  const sel = mlp(head.dec_sel, Fc.map((f) => concat(zq, f, mul(zq, f)))).map((r) => r[0]);
  const a = softmax([linear([zq], head.dec_none)[0][0], ...sel]);
  const w = linear([zq], head.dec_w)[0][0];
  const comp = [sigmoid(base), ...bits.map((b) => sigmoid(base + w * (2 * b - 1)))];
  let p = a.reduce((acc, ai, i) => acc + ai * comp[i], 0);
  p = Math.min(1 - 1e-6, Math.max(1e-6, p));
  return Math.log(p / (1 - p));
}

// Runs the decision layers for one normalized item ({ state, questions }); returns
// { answers: { name: { pred, probs } } exactly like bev's predict(), tokens: prompt length }.
export async function decideItem(head, tok, encodeFn, item) {
  const H = head.H;
  const prompt = new Prompt(tok, item, head.config.max_len);
  const nq = prompt.names.length;
  const fdata = buildFacts(item, prompt);
  const h = await encodeFn(prompt.ids, valueFeatureMatrix(prompt), 1);
  const L = prompt.ids.length;

  // Options of very long lists, encoded on their own and mean-pooled (no value features).
  const lateEmb = new Map();
  for (const n of prompt.names.filter((name) => prompt.late.has(name))) {
    const texts = Object.entries(item.questions[n].criteria).map(([k, desc]) => `${k}: ${desc}`);
    const pooled = [];
    for (const text of texts) {
      const enc = tok.encode(text, { maxLength: 32 });
      const hs = await encodeFn(enc.ids, new Float32Array(enc.ids.length * VAL_DIM), 0);
      pooled.push(poolRows(hs, H, enc.ids.map((_, i) => i)));
    }
    lateEmb.set(n, linear(pooled, head.o_late));
  }

  const qRows = prompt.qspans.map(([a, b]) => {
    const t = prompt.tokensIn(a, b);
    return t.length ? t : [0];
  });
  const oRows = [];
  const owner = [];
  prompt.names.forEach((n, i) => {
    for (const [a, b] of prompt.ospans[n] || []) {
      const t = prompt.tokensIn(a, b);
      oRows.push(t.length ? t : [0]);
      owner.push(i);
    }
  });
  const qPooled = qRows.map((r) => poolRows(h, H, r));
  const oJoint = oRows.length ? linear(oRows.map((r) => poolRows(h, H, r)), head.o_proj) : [];

  let q = linear(qPooled, head.q_proj).map((r, i) => {
    const qtype = row(head.qtype, QTYPES[item.questions[prompt.names[i]].type]);
    return r.map((v, k) => v + head.qid[i * D + k] + qtype[k]);
  });

  // Evidence attention over the document. Exact rewrites of the original: scores use
  // (q W_k) . h + q . b_k, and att @ ev_v(h) = (att @ h) W_v^T + b_v because att rows sum to 1.
  const evidence = q.map((qi) => {
    const qk = new Float64Array(H);
    for (let o = 0; o < D; o += 1) {
      const w = head.ev_k.weight.subarray(o * H, (o + 1) * H);
      for (let i = 0; i < H; i += 1) qk[i] += qi[o] * w[i];
    }
    const qb = dot(qi, head.ev_k.bias);
    const scores = new Array(L);
    for (let t = 0; t < L; t += 1) {
      let acc = qb;
      const ht = h.subarray(t * H, (t + 1) * H);
      for (let i = 0; i < H; i += 1) acc += qk[i] * ht[i];
      scores[t] = acc / SQRT_D;
    }
    const att = softmax(scores);
    const mixed = new Float64Array(H);
    for (let t = 0; t < L; t += 1) {
      const a = att[t];
      for (let i = 0; i < H; i += 1) mixed[i] += a * h[t * H + i];
    }
    return linear([mixed], head.ev_v)[0];
  });
  q = linear(q.map((qi, i) => concat(qi, evidence[i])), head.ev_out);

  let F = null;
  if (fdata) {
    F = mlp(head.fact_in, fdata.map((f) => concat(f.feats, poolRows(h, H, f.spans[0]), poolRows(h, H, f.spans[1])))).map((r, j) =>
      r.map((v, k) => v + head.qid[fdata[j].tag * D + k]),
    );
  }

  let x = F ? [...q, ...F] : [...q];
  let zs = [];
  const lams = [];
  for (let s = 0; s < STEPS; s += 1) {
    x = encoderLayer(head.core, x);
    const z = q.map((qi, i) => qi.map((v, k) => v + head.core_gate * x[i][k]));
    zs.push(z);
    lams.push(linear(z, head.halt).map((r) => sigmoid(r[0])));
  }
  const pHalt = [];
  let remain = new Array(nq).fill(1);
  lams.forEach((lam, k) => {
    pHalt.push(lam.map((l, i) => remain[i] * (k < lams.length - 1 ? l : 1)));
    remain = remain.map((r, i) => r * (1 - lam[i]));
  });

  let decOk = null;
  let decBits = null;
  if (F) {
    const own = prompt.names.map((_, i) => fdata.map((f) => f.tag === i || f.tag === ALL_QUESTIONS));
    zs = zs.map((z) =>
      z.map((zi, i) => {
        if (!own[i].some(Boolean)) return zi;
        const fq = linear([zi], head.fact_q)[0];
        const att = softmax(F.map((f, j) => (own[i][j] ? dot(fq, f) / SQRT_D : -Infinity)));
        const mixed = new Float64Array(D);
        F.forEach((f, j) => {
          for (let k = 0; k < D; k += 1) mixed[k] += att[j] * f[k];
        });
        return add(zi, linear([mixed], head.fact_mix)[0]);
      }),
    );
    const kind = (f, name) => f.feats[FACT_DIM + FACT_KINDS.indexOf(name)];
    decOk = fdata.map((f) => kind(f, "cmp") > 0 || kind(f, "pair") > 0 || (kind(f, "sum") > 0 && f.feats[4] > 0));
    decBits = fdata.map((f) => f.feats[0]);
  }

  const answers = {};
  prompt.names.forEach((n, i) => {
    const qd = item.questions[n];
    const ownRows = owner.map((w, j) => (w === i ? j : -1)).filter((j) => j >= 0);
    const o = qd.type !== "noul" && prompt.late.has(n) ? lateEmb.get(n) : ownRows.map((j) => oJoint[j]);
    const ofe = qd.type === "noul" ? null : optionFeats(item.state, Object.keys(qd.criteria));
    const stepLogits = zs.map((z) => {
      const zq = z[i];
      const lg = mlp(head.opt_mlp, o.map((oi) => concat(zq, oi, mul(zq, oi)))).map((r) => r[0]);
      if (qd.type === "noul") {
        let base = lg[0] - lg[1];
        if (decOk) {
          const cand = fdata.map((f, j) => decOk[j] && (f.tag === i || f.tag === ALL_QUESTIONS));
          if (cand.some(Boolean)) {
            base = exactYesNo(head, base, zq, F.filter((_, j) => cand[j]), decBits.filter((_, j) => cand[j]));
          }
        }
        return [base];
      }
      let op = linear(ofe.map((f) => [f[0], f[1], 0, f[3], f[4]]), head.opt_lex).map((r) => r[0]);
      const numeric = ofe.map((f) => f[4] > 0);
      if (F && numeric.some(Boolean)) {
        const sel = fdata.map((f, j) => (f.tag === i && !Number.isNaN(f.result) ? j : -1)).filter((j) => j >= 0);
        if (sel.length) {
          const fa = linear([zq], head.fact_att)[0];
          const a = softmax(sel.map((j) => dot(F[j], fa) / SQRT_D));
          op = op.map((v, r) => {
            const match = sel.reduce((acc, j, s) => acc + Math.exp(-Math.abs(ofe[r][2] - fdata[j].result)) * a[s], 0);
            return v + head.num_w * Number(numeric[r]) * match * 10;
          });
        }
      }
      const gate = sigmoid(linear([zq], head.op_gate)[0][0]);
      return lg.map((v, r) => v + gate * op[r]);
    });

    // Calibrated probabilities: per step temperature-scaled, combined by halting weights.
    const t = head.temperatures[qd.type];
    const w = pHalt.map((p) => p[i]);
    if (qd.type === "noul") {
      const p = w.reduce((acc, wk, k) => acc + wk * sigmoid(stepLogits[k][0] / t), 0);
      answers[n] = { pred: Number(p >= 0.5), probs: { 1: p, 0: 1 - p } };
    } else {
      const opts = Object.keys(qd.criteria);
      const probs = new Array(opts.length).fill(0);
      stepLogits.forEach((logits, k) => {
        softmax(logits.map((v) => v / t)).forEach((p, r) => {
          probs[r] += w[k] * p;
        });
      });
      const best = probs.indexOf(Math.max(...probs));
      answers[n] = { pred: opts[best], probs: Object.fromEntries(opts.map((opt, r) => [opt, probs[r]])) };
    }
  });
  return { answers, tokens: L };
}

// bev's _format, then the playground's answer shapes. `questions` are the caller's originals.
export function formatAnswers(item, raw, questions) {
  const out = {};
  for (const [n, q] of Object.entries(item.questions)) {
    const a = raw[n];
    if (q.type === "noul") {
      out[n] = { type: "noul", noul: a.probs[1] };
      continue;
    }
    const keys = Object.keys(q.criteria);
    const confidence = a.probs[a.pred];
    if (q.type === "choice") {
      out[n] = { type: "choice", choice: a.pred, probabilities: a.probs, confidence };
      continue;
    }
    // score: report probabilities by level index, as the System One contract does
    const original = questions[n].criteria;
    const legend = Object.fromEntries(keys.map((key, i) => [String(i), Array.isArray(original) ? original[i] : key]));
    out[n] = {
      type: "score",
      score: keys.reduce((acc, key, i) => acc + i * a.probs[key], 0),
      legend,
      probabilities: Object.fromEntries(keys.map((key, i) => [String(i), a.probs[key]])),
      confidence,
    };
  }
  return out;
}
