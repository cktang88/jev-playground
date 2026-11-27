// Beveridge's typed values and facts, ported line for line from bev-decisions 0.2.5
// (bev/_core/features.py, Apache-2.0). Amounts, dates, times and numbers are read from
// the document and the questions; the comparisons, sums, counts and time windows they
// imply become "facts" the decision network reads alongside the text.
//
// Parity notes (Python -> JS): string indices are UTF-16 code units here (consistent with
// the token offsets computed in bev.mjs); \d is ASCII; Python's float() is emulated by
// pyFloat(); invalid calendar dates are skipped as Python's datetime would reject them.

const MONTHS = Object.fromEntries(["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"].map((m, i) => [m, i + 1]));
export const STOP = new Set(
  "a an the of to in on at by for from with and or is are was were be been did does do how many much what which who whose whether any at least more than less each this that these those it its as per within single there their ask asks".split(" "),
);
const MONEY = () => /(?:USD\s*|\$)\s?(\d[\d,]*(?:\.\d+)?)(k)?|(\d[\d,]*(?:\.\d+)?)\s*USD/giu;
const ISO_TS = () => /\b(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?\b/gu;
const DMY = () => /\b(\d{1,2})\s+([A-Za-z]{3,9})\.?\s+(\d{4})\b/gu;
const MDY = () => /\b([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/gu;
const CLOCK = () => /(?<![\d-])\b(\d{1,2}):(\d{2})\b(?!:\d{2}\s*\d)/gu;
// Python's \w is Unicode-aware, so word characters here are [\p{L}\p{N}\p{M}_].
const NUM = () => /(?<![\p{L}\p{N}\p{M}_.])(\d+(?:\.\d+)?)(?=(?:ms|%|\s|$|[^\p{L}\p{N}\p{M}_.]))/gu;
const IP = () => /\b(?:\d{1,3}\.){3}\d{1,3}\b/gu;
const WORD = () => /[A-Za-z][A-Za-z0-9_-]*/gu;

export const FACT_KINDS = ["cmp", "pair", "sum", "count", "window", "run"];
export const FACT_DIM = 8;
export const VAL_DIM = 4 + 2 + 16;

const findAll = (pattern, text) => [...text.matchAll(pattern)];
const words = (text) => findAll(WORD(), text).map((m) => m[0]);
const ips = (text) => findAll(IP(), text).map((m) => m[0]);
const log1p = Math.log1p;
// math.copysign(math.log1p(abs(x)), x)
const signedLog = (x) => (x < 0 || Object.is(x, -0) ? -1 : 1) * Math.log1p(Math.abs(x));
const sortedUnique = (items) => [...new Set(items)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

// Python float(): optional sign, digits with optional underscores, decimal point,
// exponent, or inf/nan; surrounding whitespace allowed. Returns null where Python raises.
export function pyFloat(text) {
  const s = String(text).trim();
  if (/^[+-]?(inf|infinity)$/i.test(s)) return s.startsWith("-") ? -Infinity : Infinity;
  if (/^[+-]?nan$/i.test(s)) return NaN;
  if (!/^[+-]?((\d(_?\d)*)?\.\d(_?\d)*|\d(_?\d)*\.?)([eE][+-]?\d(_?\d)*)?$/.test(s)) return null;
  return Number(s.replaceAll("_", ""));
}

// Minutes since 2000-01-01, or null for a date Python's datetime would reject.
function minutes(y, mo, d, hh = 0, mm = 0, ss = 0) {
  if (mo < 1 || mo > 12 || d < 1 || hh > 23 || mm > 59 || ss > 59 || y < 1) return null;
  const t = Date.UTC(y, mo - 1, d, hh, mm, ss);
  const check = new Date(t);
  if (check.getUTCDate() !== d || check.getUTCMonth() !== mo - 1) return null;
  if (y < 100) check.setUTCFullYear(y); // Date.UTC maps 0-99 to 1900-1999
  return (check.getTime() - Date.UTC(2000, 0, 1)) / 60000;
}

function lineStarts(text) {
  return [0, ...findAll(/\n/g, text).map((m) => m.index + 1)];
}

export function extract(text) {
  const out = [];
  const taken = [];
  const starts = lineStarts(text);
  const line = (pos) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = Math.floor((lo + hi + 1) / 2);
      if (starts[mid] <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  const free = (a, b) => taken.every(([x, y]) => b <= x || a >= y);
  const add = (kind, value, a, b) => {
    if (free(a, b)) {
      out.push({ kind, value, start: a, end: b, line: line(a) });
      taken.push([a, b]);
    }
  };
  for (const m of findAll(MONEY(), text)) {
    const raw = m[1] ?? m[3];
    let v = Number(raw.replaceAll(",", ""));
    if (m[2]) v *= 1000;
    add("money", v, m.index, m.index + m[0].length);
  }
  for (const m of findAll(ISO_TS(), text)) {
    const [y, mo, d, hh, mm, ss] = m.slice(1).map((g) => Number(g ?? 0));
    const t = minutes(y, mo, d, hh, mm, ss);
    if (t !== null) add("date", t, m.index, m.index + m[0].length);
  }
  for (const [rx, order] of [[DMY(), "dmy"], [MDY(), "mdy"]]) {
    for (const m of findAll(rx, text)) {
      const [d, mo, y] = order === "dmy" ? [m[1], m[2], m[3]] : [m[2], m[1], m[3]];
      const mon = MONTHS[mo.slice(0, 3).toLowerCase()];
      if (!mon) continue;
      const t = minutes(Number(y), mon, Number(d));
      if (t !== null) add("date", t, m.index, m.index + m[0].length);
    }
  }
  for (const m of findAll(CLOCK(), text)) add("time", Number(m[1]) * 60 + Number(m[2]), m.index, m.index + m[0].length);
  for (const m of findAll(NUM(), text)) add("number", Number(m[1]), m.index, m.index + m[1].length);
  out.sort((a, b) => a.start - b.start);
  return out;
}

const stemOf = (w) => (w.endsWith("s") && w.length > 4 ? w.slice(0, -1) : w);

export function keyTerms(question, stateVocab) {
  const terms = [];
  for (const w of words(question.toLowerCase())) {
    if (STOP.has(w) || w.length < 3) continue;
    const stem = stemOf(w);
    for (const v of stateVocab) {
      if (v.startsWith(stem)) {
        terms.push(stem);
        break;
      }
    }
  }
  terms.push(...ips(question));
  return sortedUnique(terms);
}

function linesWith(lines, terms) {
  const out = [];
  lines.forEach((line, i) => {
    const low = line.toLowerCase();
    if (terms.every((t) => low.includes(t.toLowerCase()))) out.push(i);
  });
  return out;
}

const fact = (kind, feats, spans = [], where = "state", result = null) => ({ kind, feats, spans, where, result });

export function facts(state, question) {
  const sv = extract(state);
  const qv = extract(question);
  const lines = state.split("\n");
  const vocab = new Set(words(state.toLowerCase()));
  const terms = keyTerms(question, vocab);
  return questionFacts(sv, qv, lines, vocab, terms, question);
}

export function stateFacts(state) {
  const sv = extract(state);
  const fs = [];
  for (const kind of ["date", "money"]) {
    const vals = sv.filter((s) => s.kind === kind).slice(0, 12);
    for (let i = 0; i < vals.length; i += 1) {
      for (let j = 0; j < vals.length; j += 1) {
        if (i === j) continue;
        const diff = vals[j].value - vals[i].value;
        const unit = kind === "date" ? diff / 1440 : diff;
        fs.push(fact("pair", [Number(diff > 0), Number(diff === 0), signedLog(unit), Number(kind === "date"), 0, 0, 0, 0], [[vals[i].start, vals[i].end], [vals[j].start, vals[j].end]]));
      }
    }
  }
  return fs;
}

function questionFacts(sv, qv, lines, vocab, terms, question) {
  const fs = [];
  for (const q of qv) {
    for (const s of sv.filter((v) => v.kind === q.kind).slice(0, 32)) {
      const diff = s.value - q.value;
      fs.push(fact("cmp", [Number(diff > 0), Number(diff === 0), signedLog(diff), signedLog(s.value), 0, 0, 0, 0], [[s.start, s.end], [q.start, q.end]], "both"));
    }
  }
  const money = sv.filter((s) => s.kind === "money");
  if (money.length) {
    const tot = money.reduce((sum, s) => sum + s.value, 0);
    const refs = qv.filter((q) => q.kind === "money");
    for (const q of refs.length ? refs : [null]) {
      const ref = q ? q.value : 0;
      fs.push(fact("sum", [q ? Number(tot > ref) : 0, signedLog(tot - ref), signedLog(tot), money.length, Number(q !== null), 0, 0, 0], q ? [[q.start, q.end]] : [], q ? "question" : "state"));
    }
  }
  const quoted = findAll(/'([^']+)'|"([^"]+)"/g, question).flatMap((m) => [m[1], m[2]]).filter(Boolean).map((s) => s.toLowerCase());
  if (terms.length || quoted.length) {
    const k = linesWith(lines, sortedUnique([...terms, ...quoted])).length;
    fs.push(fact("count", [k, log1p(k), terms.length, 0, 0, 0, 0, 0], [], "state", k));
    const allw = sortedUnique([
      ...words(question.toLowerCase()).filter((w) => !STOP.has(w) && w.length > 2).map(stemOf),
      ...quoted,
      ...ips(question),
    ]);
    const kAll = linesWith(lines, allw).length;
    fs.push(fact("count", [kAll, log1p(kAll), allw.length, 0, 0, 1, 0, 0], [], "state", kAll));
    for (const drop of allw) {
      const sub = allw.filter((w) => w !== drop);
      if (sub.length) {
        const kd = linesWith(lines, sub).length;
        fs.push(fact("count", [kd, log1p(kd), sub.length, 0, 0, 0, 1, 0], [], "state", kd));
      }
    }
    for (const t of terms) {
      const kt = linesWith(lines, [t]).length;
      fs.push(fact("count", [kt, log1p(kt), 1, 1, 0, 0, 0, 0], [], "state", kt));
    }
  }
  for (const q of qv) {
    const same = sv.filter((s) => s.kind === q.kind);
    if (same.length) {
      const above = same.filter((s) => s.value > q.value).length;
      fs.push(fact("count", [above, log1p(above), 0, 0, 1, same.length, 0, 0], [[q.start, q.end]], "question", above));
    }
  }
  const wq = /(\d+)\s*-?\s*minute/.exec(question);
  if (wq && terms.length) {
    const w = Number(wq[1]);
    const stamps = new Map();
    const contentTerms = terms.filter((t) => !new RegExp(`^${IP().source}$`, "u").test(t));
    for (const i of linesWith(lines, contentTerms)) {
      const ts = sv.filter((v) => v.line === i && v.kind === "date").map((v) => v.value);
      const ip = ips(lines[i]);
      if (ts.length) {
        const key = ip.length ? ip[0] : "*";
        if (!stamps.has(key)) stamps.set(key, []);
        stamps.get(key).push(ts[0]);
      }
    }
    let best = 0;
    for (const ts of stamps.values()) {
      ts.sort((a, b) => a - b);
      let j = 0;
      for (let i = 0; i < ts.length; i += 1) {
        while (ts[i] - ts[j] > w) j += 1;
        best = Math.max(best, i - j + 1);
      }
    }
    fs.push(fact("window", [best, log1p(best), w, 0, 0, 0, 0, 0], [], "state", best));
  }
  const ents = terms.filter((t) => vocab.has(t) || t.includes("-"));
  for (const q of qv.filter((v) => v.kind === "number")) {
    for (const ent of ents.slice(0, 3)) {
      const idx = linesWith(lines, [ent]);
      if (idx.length < 2) continue;
      const perLine = idx.map((i) => sv.filter((v) => v.line === i && v.kind === "number").map((v) => v.value));
      const width = perLine.length ? Math.min(...perLine.map((x) => x.length)) : 0;
      for (let col = 0; col < Math.min(width, 4); col += 1) {
        let run = 0;
        let best = 0;
        for (const nums of perLine) {
          run = nums[col] > q.value ? run + 1 : 0;
          best = Math.max(best, run);
        }
        fs.push(fact("run", [best, log1p(best), col, idx.length, 0, 0, 0, 0], [[q.start, q.end]], "question", best));
      }
    }
  }
  return fs.slice(0, 128);
}

export function optionFeats(state, options) {
  const low = state.toLowerCase();
  const lines = low.split("\n");
  const vocab = new Set(words(low));
  return options.map((o) => {
    const ol = o.toLowerCase();
    const toks = words(ol).filter((t) => !STOP.has(t));
    const overlap = toks.filter((t) => vocab.has(t)).length / Math.max(toks.length, 1);
    const parsed = pyFloat(o);
    const num = parsed === null ? -1 : parsed;
    let first = 1;
    const idx = ol.length > 2 ? lines.map((x, i) => (x.includes(ol) ? i : -1)).filter((i) => i >= 0) : [];
    if (idx.length >= 4) {
      const cols = idx.map((i) => findAll(NUM(), lines[i]).map((m) => Number(m[1])));
      const width = Math.min(...cols.map((c) => c.length));
      for (let col = 0; col < Math.min(width, 4); col += 1) {
        const series = cols.map((c) => c[col]);
        const head = series.slice(0, Math.max(3, Math.floor(series.length / 4))).sort((a, b) => a - b);
        const base = head[Math.floor(head.length / 2)];
        const hit = series.findIndex((v) => base > 0 && v > 2.5 * base && v - base > 0.5);
        if (hit >= 0) first = Math.min(first, idx[hit] / Math.max(lines.length, 1));
      }
    }
    return [Number(low.includes(ol)), overlap, num, first, Number(num >= 0)];
  });
}

// A typed value as 22 numbers: its kind, signed log magnitude, a day ordinal for dates, and 16 Fourier features.
export function valueFeatures(v) {
  const kinds = ["money", "date", "time", "number"];
  const raw = Number.isFinite(v.value) ? Math.log1p(Math.abs(v.value)) : Number.isNaN(v.value) ? 0 : 709.78;
  const lv = Number.isNaN(v.value) ? 0 : (v.value < 0 || Object.is(v.value, -0) ? -1 : 1) * Math.min(raw, 709.78);
  const four = [];
  for (let k = 0; k < 8; k += 1) {
    const x = (lv * 2 ** k) / 4;
    four.push(Math.sin(x), Math.cos(x));
  }
  const ordinal = v.kind === "date" ? (v.value / 1440 - 9500) / 1000 : 0;
  return [...kinds.map((k) => Number(v.kind === k)), lv / 10, ordinal, ...four];
}
