// Beveridge request -> token sequence, ported from bev-decisions 0.2.5 (bev/model.py `_item`,
// bev/_core/network.py `Prompt`, Apache-2.0). One sequence holds every question with its
// options, then the document:  [Q1] type: instructions [O] option ... [STATE] document
//
// The tokenizer adapter computes character offsets for byte-level BPE tokens itself
// (transformers.js does not return offsets), matching Hugging Face's fast tokenizer: offsets
// include a token's leading space, and a token holding part of a multi-byte character spans
// that whole character. Indices are UTF-16 code units throughout the JS port.

import { extract } from "./bev-features.mjs";

export const MAX_QUESTIONS = 16;
export const MAX_OPTIONS = 300;
const MIN_STATE_TOKENS = 160; // long option lists are shortened so at least this much of the document fits

// ---- Python-compatible string conversion ----------------------------------------

// str(v) for JSON-like values, as Python prints them.
export function pyStr(value) {
  if (value === null || value === undefined) return "None";
  if (value === true) return "True";
  if (value === false) return "False";
  if (typeof value === "string") return value;
  if (typeof value === "number") return pyNumber(value);
  return pyRepr(value);
}

function pyNumber(value) {
  if (Number.isNaN(value)) return "nan";
  if (!Number.isFinite(value)) return value > 0 ? "inf" : "-inf";
  return String(value);
}

function pyRepr(value) {
  if (typeof value === "string") return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(", ")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).map(([k, v]) => `${pyRepr(k)}: ${pyRepr(v)}`).join(", ")}}`;
  return pyStr(value);
}

// json.dumps(value) with Python's defaults: ", " and ": " separators, ensure_ascii.
export function pyJsonDumps(value) {
  const escape = (text) => JSON.stringify(text).replace(/[\u007f-￿]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
  const dump = (v) => {
    if (v === null || v === undefined) return "null";
    if (typeof v === "string") return escape(v);
    if (typeof v === "number") return Number.isFinite(v) ? String(v) : Number.isNaN(v) ? "NaN" : v > 0 ? "Infinity" : "-Infinity";
    if (typeof v === "boolean") return String(v);
    if (Array.isArray(v)) return `[${v.map(dump).join(", ")}]`;
    return `{${Object.entries(v).map(([k, inner]) => `${escape(k)}: ${dump(inner)}`).join(", ")}}`;
  };
  return dump(value);
}

// _item(): validates and normalizes one request the way bev-decisions does.
export function buildItem(state, questions) {
  const names = Object.keys(questions);
  if (!names.length) throw new Error("ask at least one question");
  if (names.length > MAX_QUESTIONS) throw new Error(`Beveridge takes at most ${MAX_QUESTIONS} questions per call`);
  const qs = {};
  for (const name of names) {
    const q = questions[name];
    let crit = q.criteria;
    if (Array.isArray(crit)) {
      if (q.type !== "score") throw new Error(`question '${name}': list criteria are only for score questions`);
      crit = Object.fromEntries(crit.map((c, i) => [String(i), pyStr(c)]));
    }
    if (crit && Object.keys(crit).length > MAX_OPTIONS) throw new Error(`question '${name}': at most ${MAX_OPTIONS} options`);
    const instructions = typeof q.instructions === "string" ? q.instructions : pyJsonDumps(q.instructions);
    qs[name] = { type: q.type, instructions, ...(crit ? { criteria: Object.fromEntries(Object.entries(crit).map(([k, v]) => [String(k), pyStr(v)])) } : {}) };
  }
  return { state: typeof state === "string" ? state : pyJsonDumps(state), questions: qs };
}

// ---- tokenizer adapter ------------------------------------------------------------

// GPT-2 byte <-> unicode table used by byte-level BPE vocabularies.
function byteDecoder() {
  const bs = [];
  for (let b = 33; b <= 126; b += 1) bs.push(b);
  for (let b = 161; b <= 172; b += 1) bs.push(b);
  for (let b = 174; b <= 255; b += 1) bs.push(b);
  const cs = [...bs];
  let n = 0;
  for (let b = 0; b < 256; b += 1) {
    if (!bs.includes(b)) {
      bs.push(b);
      cs.push(256 + n);
      n += 1;
    }
  }
  return new Map(cs.map((c, i) => [String.fromCodePoint(c), bs[i]]));
}

// tokenizer: a transformers.js tokenizer. Returns { encode(text, { special, maxLength }) -> { ids, offsets } }.
export function offsetTokenizer(tokenizer) {
  const raw = tokenizer.get_vocab();
  const vocab = raw instanceof Map ? Object.fromEntries(raw) : raw;
  const idToToken = new Map(Object.entries(vocab).map(([token, id]) => [id, token]));
  const bytesOf = byteDecoder();
  const cls = tokenizer.cls_token_id ?? vocab["[CLS]"];
  const sep = tokenizer.sep_token_id ?? vocab["[SEP]"];

  function encode(text, { special = true, maxLength = Infinity } = {}) {
    const ids = Array.from(tokenizer(text, { add_special_tokens: false }).input_ids.data, Number);
    // UTF-8 byte index -> UTF-16 index of the character containing it, plus that character's width.
    const charAt = [];
    const widthAt = [];
    let unit = 0;
    for (const ch of text) {
      const bytes = new TextEncoder().encode(ch).length;
      for (let b = 0; b < bytes; b += 1) {
        charAt.push(unit);
        widthAt.push(ch.length);
      }
      unit += ch.length;
    }
    const offsets = [];
    let cursor = 0;
    for (const id of ids) {
      const token = idToToken.get(id) ?? "";
      let length = 0;
      for (const ch of token) length += bytesOf.has(ch) ? 1 : new TextEncoder().encode(ch).length;
      if (length === 0 || cursor >= charAt.length) {
        offsets.push([0, 0]);
        continue;
      }
      const first = cursor;
      const last = Math.min(cursor + length, charAt.length) - 1;
      offsets.push([charAt[first], charAt[last] + widthAt[last]]);
      cursor += length;
    }
    if (!special) return { ids, offsets };
    // [CLS] text [SEP], truncating the text so the whole sequence fits maxLength.
    const keep = Math.max(0, Math.min(ids.length, maxLength - 2));
    return { ids: [cls, ...ids.slice(0, keep), sep], offsets: [[0, 0], ...offsets.slice(0, keep), [0, 0]] };
  }
  return { encode, padId: tokenizer.pad_token_id ?? vocab["[PAD]"] };
}

// ---- Prompt ------------------------------------------------------------------------

export class Prompt {
  constructor(tok, item, maxLen) {
    this.names = Object.keys(item.questions);
    const qs = item.questions;
    this.late = new Set(); // questions whose options are encoded separately (too many to fit)
    this.compact = new Set(); // questions whose option descriptions are shortened
    for (;;) {
      this.build(item);
      const nHead = tok.encode(this.head, { special: false }).ids.length;
      const joint = this.names.filter((n) => qs[n].type !== "noul" && !this.late.has(n));
      if (nHead <= maxLen - MIN_STATE_TOKENS || !joint.length) break;
      // max() keeps the first of equal maxima
      const big = joint.reduce((best, n) => (Object.keys(qs[n].criteria).length > Object.keys(qs[best].criteria).length ? n : best));
      (this.compact.has(big) ? this.late : this.compact).add(big);
    }
    this.stateOff = this.head.length;
    const enc = tok.encode(this.head + item.state, { maxLength: maxLen });
    this.ids = enc.ids;
    this.offsets = enc.offsets;
    this.ends = [];
    let m = 0;
    for (const [, e] of this.offsets) {
      m = Math.max(m, e);
      this.ends.push(m);
    }
    this.values = extract(item.state).map((v) => [v, this.stateOff]);
    for (const [base, txt] of this.valueTexts) for (const v of extract(txt)) this.values.push([v, base]);
  }

  build(item) {
    const parts = [];
    let pos = 0;
    this.qspans = [];
    this.instrOff = [];
    this.ospans = {};
    this.valueTexts = [];
    const add = (s) => {
      const start = pos;
      parts.push(s);
      pos += s.length;
      return start;
    };
    this.names.forEach((n, i) => {
      const q = item.questions[n];
      add(`[Q${i + 1}] ${q.type}: `);
      const s = add(q.instructions);
      this.instrOff.push(s);
      this.valueTexts.push([s, q.instructions]);
      this.qspans.push([s, pos]);
      const crit = q.criteria;
      if (q.type === "noul") {
        const c = crit && typeof crit === "object" ? crit : {};
        const spans = [];
        for (const txt of [`yes: ${c.true ?? "true"}`, `no: ${c.false ?? "false"}`]) {
          add(" [O] ");
          const o = add(txt);
          spans.push([o, o + txt.length]);
        }
        this.ospans[n] = spans;
      } else if (!this.late.has(n)) {
        const spans = [];
        for (const [k, desc] of Object.entries(crit)) {
          add(" [O] ");
          let txt = `${k}: ${desc}`;
          if (this.compact.has(n)) {
            const norm = (x) => x.replace(/[^\p{L}\p{N}\p{M}]+/gu, " ").trim().toLowerCase(); // Python [\W_]+ (Unicode)
            txt = norm(k) === norm(desc) ? k : `${k}: ${desc.split(/\s+/).filter(Boolean).slice(0, 6).join(" ")}`;
          }
          const o = add(txt);
          spans.push([o, o + txt.length]);
          this.valueTexts.push([o, txt]);
        }
        this.ospans[n] = spans;
      }
      add(" ");
    });
    add("[STATE] ");
    this.head = parts.join("");
  }

  // Token indices covering characters a..b of the prompt.
  tokensIn(a, b) {
    const out = [];
    let lo = 0;
    let hi = this.ends.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.ends[mid] <= a) lo = mid + 1;
      else hi = mid;
    }
    for (let k = lo; k < this.offsets.length && this.offsets[k][0] < b; k += 1) {
      const [s, e] = this.offsets[k];
      if (e > s) out.push(k);
    }
    return out;
  }
}
