// SPDX-License-Identifier: Apache-2.0
// Nara SAR — JavaScript port of the Python final decoder
// (sar_decoder.py + sar_syllables.py from YeeNyunn/nara-sar, Apache-2.0).
//
// Faithful port, not a reimplementation: the CTC prefix beam search
// (beam 16, top-k 10, alpha 0.6, beta 0), the NARALM01 binary language
// model (bilingual char 6-gram with backoff) and the Burmese syllable
// constraint reproduce the Python control flow statement for statement,
// including its state-overwrite order in the beam merge and its stable
// tie-breaking. Verified against the Python decoder on golden top-k data
// (tools/test_decoder.mjs) and against Python step() on 3000 fuzz strings
// (tools/test_syllables.mjs).
//
// Pure ESM, no DOM / ONNX dependencies — runs in browsers and Node alike.

// ---------------------------------------------------------------------------
// Syllable constraint — port of sar_syllables.py (rule-based path only:
// the Decoder constructs SyllableConstraint() with no syllable list, so
// `complete`/`prefixes` are None and only the regex rules apply).
// ---------------------------------------------------------------------------

const ASAT = 0x103a;
const VIRAMA = 0x1039;

const isCons = (c) => c >= 0x1000 && c <= 0x1021;          // က-အ
const isIndep = (c) => c >= 0x1023 && c <= 0x102a;         // ဣ-ဪ
const isSymbol = (c) => c >= 0x104c && c <= 0x104f;        // ၌၍၎၏
const isExtraCons = (c) => c === 0x103f || (c >= 0x1050 && c <= 0x1059); // ဿ ၐ-ၙ
const isOnset = (c) => isCons(c) || isIndep(c) || isSymbol(c) || isExtraCons(c);
// _ASAT_OK onset class is [CONS EXTRA_CONS INDEP] — SYMBOL is NOT included.
const isAsatOkOnset = (c) => isCons(c) || isIndep(c) || isExtraCons(c);
const isMedial = (c) => c >= 0x103b && c <= 0x103e;        // ျ ြ ွ ှ
const isTone = (c) => c === 0x1037 || c === 0x1038;        // ့ း
// POLICED = [ONSET + ါ-ှ(U+102B–U+103E)]
const isPoliced = (c) => isOnset(c) || (c >= 0x102b && c <= 0x103e);

const MARKS = new Set([0x102b, 0x102c, 0x102d, 0x102e, 0x102f, 0x1030, 0x1031,
  0x1032, 0x1036, 0x1037, 0x1038, 0x103b, 0x103c, 0x103d, 0x103e, 0x103a,
  0x1039]);
const PILEUP_GROUPS = [
  new Set([0x102f, 0x1030]), // [ုူ]{2,}
  new Set([0x102d, 0x102e]), // [ိီ]{2,}
  new Set([0x102c, 0x102b]), // [ာါ]{2,}
  new Set([0x1031, 0x1032]), // [ေဲ]{2,}
];
const WORD_RESET = new Set([' ', '\t', '\n', '\r', '\u00a0', '\u200b',
  '\u104a', '\u104b']); // space, tab, LF, CR, NBSP, ZWSP, ၊ ။
const MAX_SYL = 10;

const cps = (s) => [...s]; // string -> array of code points (numbers via map)
const toCps = (s) => [...s].map((ch) => ch.codePointAt(0));

// _marks_ok
function marksOk(a) {
  // _DOUBLE: ([MARKS])\1 — a mark repeated back-to-back
  for (let i = 0; i + 1 < a.length; i++) {
    if (a[i] === a[i + 1] && MARKS.has(a[i])) return false;
  }
  // _PILEUP: two or more consecutive chars from one vowel-sign group
  for (const group of PILEUP_GROUPS) {
    let run = 0;
    for (const c of a) {
      run = group.has(c) ? run + 1 : 0;
      if (run >= 2) return false;
    }
  }
  // _AFTER_ASAT: ASAT immediately followed by an onset char
  for (let i = 0; i + 1 < a.length; i++) {
    if (a[i] === ASAT && isOnset(a[i + 1])) return false;
  }
  // at most two ASAT
  let n = 0;
  for (const c of a) if (c === ASAT && ++n > 2) return false;
  // _MEDIAL_ORDER: medials must appear in ျ ြ ွ ှ order, each at most once
  let last = -1;
  for (const c of a) {
    if (isMedial(c)) {
      const idx = c - 0x103b;
      if (idx <= last) return false;
      last = idx;
    }
  }
  return true;
}

// Whether the _ASAT_OK pattern can match ending at the ASAT at index j:
//   (?:[CONS EXTRA INDEP][MEDIALS]* | [ာါ]) [TONES]? ASAT
// Checked backwards from j: optional single tone, then either ာ/ါ (branch 2)
// or a (possibly empty) medial run preceded by an onset-class char (branch 1).
function asatMatchEndingAt(a, j) {
  let k = j - 1;
  if (k >= 0 && isTone(a[k])) k--;
  if (k >= 0 && (a[k] === 0x102c || a[k] === 0x102b)) return true;
  while (k >= 0 && isMedial(a[k])) k--;
  return k >= 0 && isAsatOkOnset(a[k]);
}

// _asat_ok: Python requires _ASAT_OK.search(s[:i+1]) for EVERY ASAT index i.
// A match must end at an ASAT, and a match found for an earlier ASAT stays
// inside every later prefix, so the whole check reduces to the first ASAT.
function asatOk(a) {
  const i = a.indexOf(ASAT);
  return i === -1 || asatMatchEndingAt(a, i);
}

// _NO_NUCLEUS: ^[ONSET][MEDIALS]* ASAT [TONES]?$
function isNoNucleus(a) {
  if (!isOnset(a[0])) return false;
  let i = 1;
  while (i < a.length && isMedial(a[i])) i++;
  if (i >= a.length || a[i] !== ASAT) return false;
  i++;
  if (i < a.length && isTone(a[i])) i++;
  return i === a.length;
}

// syllable_ok(s, word_initial)
function syllableOk(a, wordInitial) {
  if (a.length === 0 || a.length > MAX_SYL) return false;
  if (!isOnset(a[0])) return false;
  if (a[a.length - 1] === VIRAMA) return false;
  if (!marksOk(a) || !asatOk(a)) return false;
  if (wordInitial && isNoNucleus(a)) return false;
  return true;
}

// _feasible(s, word_initial) with prefixes=None (word_initial unused there)
function feasible(a) {
  if (a.length === 0 || a.length > MAX_SYL) return false;
  if (!marksOk(a) || !asatOk(a)) return false;
  return isOnset(a[0]);
}

export class SyllableConstraint {
  constructor() {
    this._interned = new Map(); // canonical key -> state object
    this._stepCache = new Map();
    this._doneCache = new Map();
    this._feasibleCache = new Map();
    this._start = this._intern([['', true]]);
  }

  _intern(pairs) {
    // pairs: array of [buffer, wordInitial]; canonical order = sorted by
    // (buffer, wordInitial) — only used for identity, order is irrelevant
    // to the semantics (Python uses a frozenset).
    const sorted = pairs.slice().sort((x, y) =>
      x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : (x[1] === y[1] ? 0 : x[1] ? 1 : -1));
    const key = sorted.map(([b, w]) => b + '\u0001' + (w ? '1' : '0')).join('\u0002');
    let state = this._interned.get(key);
    if (!state) {
      state = { pairs: sorted, key };
      this._interned.set(key, state);
    }
    return state;
  }

  startState() {
    return this._start;
  }

  _done(buffer, wordInitial) {
    const key = buffer + '\u0001' + (wordInitial ? '1' : '0');
    let r = this._doneCache.get(key);
    if (r === undefined) {
      r = syllableOk(toCps(buffer), wordInitial);
      this._doneCache.set(key, r);
    }
    return r;
  }

  _feasible(buffer) {
    let r = this._feasibleCache.get(buffer);
    if (r === undefined) {
      r = feasible(toCps(buffer));
      this._feasibleCache.set(buffer, r);
    }
    return r;
  }

  // step(states, ch) -> state | null   (mirrors SyllableConstraint.step)
  step(state, ch) {
    const cacheKey = state.key + '\u0003' + ch;
    if (this._stepCache.has(cacheKey)) return this._stepCache.get(cacheKey);
    let result = null;
    if (!isPoliced(ch.codePointAt(0))) {
      if (state.pairs.some(([b, w]) => b === '' || this._done(b, w))) {
        result = this._intern([['', WORD_RESET.has(ch)]]);
      }
    } else {
      const next = new Map();
      const add = (b, w) => next.set(b + '\u0001' + (w ? '1' : '0'), [b, w]);
      for (const [b, w] of state.pairs) {
        const grown = b + ch;
        if (this._feasible(grown)) add(grown, w);
        const nw = b === '' ? w : false;
        if ((b === '' || this._done(b, w)) && this._feasible(ch)) add(ch, nw);
      }
      if (next.size) result = this._intern([...next.values()]);
    }
    if (this._stepCache.size > 262144) this._stepCache.clear();
    this._stepCache.set(cacheKey, result);
    return result;
  }

  canFinish(state) {
    return state.pairs.some(([b, w]) => b === '' || this._done(b, w));
  }

  // Canonical encoding for tests: sorted [[buffer, wordInitial], ...]
  static encode(state) {
    if (state === null) return null;
    return state.pairs.map(([b, w]) => [b, w]);
  }
}

// ---------------------------------------------------------------------------
// Language model — port of sar_decoder.LanguageModel (NARALM01 format).
// Layout: 'NARALM01' magic, uint32-LE header length, JSON header
// {vocab, keyWidth, blocks[{offset, count} per order 1..6]}, then fixed-size
// records sorted by key: key = vocab indices as big-endian keyWidth-byte
// integers, followed by float32-LE (logprob, backoff). Binary searched.
// ---------------------------------------------------------------------------

export class LanguageModel {
  constructor(arrayBuffer) {
    const u8 = new Uint8Array(arrayBuffer);
    const magic = String.fromCharCode(...u8.subarray(0, 8));
    if (magic !== 'NARALM01') throw new Error('Invalid SAR language model');
    this._dv = new DataView(arrayBuffer);
    this._u8 = u8;
    const headerLen = this._dv.getUint32(8, true);
    const header = JSON.parse(
      new TextDecoder().decode(u8.subarray(12, 12 + headerLen)));
    this._start = 12 + headerLen;
    this._keyWidth = header.keyWidth;
    this._blocks = header.blocks;
    this.vocab = header.vocab;
    this._vocabIndex = new Map(this.vocab.map((w, i) => [w, i]));
    this.unknown = this._vocabIndex.get('<unk>');
    this.bos = [this._vocabIndex.get('<s>')];
    this._lookupCache = new Map();
    this._advanceCache = new Map();
  }

  // _lookup(ids) -> [logprob, backoff] | null
  lookup(ids) {
    if (!ids.length) return null;
    const cacheKey = ids.join(',');
    if (this._lookupCache.has(cacheKey)) return this._lookupCache.get(cacheKey);
    const order = ids.length;
    const block = this._blocks[order - 1];
    const kw = this._keyWidth;
    const keyLen = order * kw;
    const recSize = keyLen + 8;
    const base = this._start + block.offset;
    const key = new Uint8Array(keyLen);
    for (let i = 0; i < order; i++) {
      const v = ids[i];
      for (let j = 0; j < kw; j++) key[i * kw + j] = (v >>> (8 * (kw - 1 - j))) & 0xff;
    }
    let lo = 0;
    let hi = block.count;
    let result = null;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const at = base + mid * recSize;
      let cmp = 0;
      for (let j = 0; j < keyLen; j++) {
        const d = this._u8[at + j] - key[j];
        if (d) { cmp = d; break; }
      }
      if (cmp < 0) lo = mid + 1;
      else if (cmp > 0) hi = mid;
      else {
        result = [this._dv.getFloat32(at + keyLen, true),
          this._dv.getFloat32(at + keyLen + 4, true)];
        break;
      }
    }
    if (this._lookupCache.size > 262144) this._lookupCache.clear();
    this._lookupCache.set(cacheKey, result);
    return result;
  }

  // _advance(state, char) -> [score, nextState]
  advance(state, char) {
    const cacheKey = state.join(',') + '\u0001' + char;
    const cached = this._advanceCache.get(cacheKey);
    if (cached) return cached;
    const word = char === ' ' ? '▁' : char;
    const index = this._vocabIndex.has(word) ? this._vocabIndex.get(word) : this.unknown;
    let history = state.slice();
    let backoff = 0.0;
    let score;
    for (;;) {
      const found = this.lookup(history.concat(index));
      if (found !== null) {
        score = backoff + found[0];
        break;
      }
      if (!history.length) throw new Error('Missing SAR language-model unigram');
      const context = this.lookup(history);
      if (context !== null) backoff += context[1];
      history = history.slice(1);
    }
    const result = [score, state.concat(index).slice(-5)];
    if (this._advanceCache.size > 262144) this._advanceCache.clear();
    this._advanceCache.set(cacheKey, result);
    return result;
  }
}

// ---------------------------------------------------------------------------
// CTC prefix beam search — port of sar_decoder.Decoder.decode.
// Beam entry: [pb, pnb, lmScore, lmState, syllableState] plus the prefix
// string and its code-point array (for `prefix[-1]`).
// ---------------------------------------------------------------------------

const NEG_INF = -Infinity;

function logsum(a, b) {
  if (a === NEG_INF) return b;
  if (b === NEG_INF) return a;
  const high = Math.max(a, b);
  return high + Math.log(Math.exp(a - high) + Math.exp(b - high));
}

export class Decoder {
  // metadata: parsed sar.json; lm: LanguageModel
  constructor(metadata, lm) {
    this.id2char = new Map();
    for (const [k, v] of Object.entries(metadata.id2char)) {
      this.id2char.set(Number(k), v);
    }
    this.lm = lm;
    this.gate = new SyllableConstraint();
  }

  // rows: iterable of frames; each frame is an array of [tokenId, value]
  // pairs (top-10, as produced by topRows / transcribe.top_rows).
  decode(rows) {
    const gate = this.gate;
    const lm = this.lm;
    let beams = [{
      prefix: '', chars: [], pb: 0.0, pnb: NEG_INF, lmScore: 0.0,
      lmState: lm.bos, cs: gate.startState(),
    }];
    for (const row of rows) {
      // Python: sorted(row, key=-value)[:10] — stable, ties keep input order.
      const candidates = row.slice()
        .sort((x, y) => y[1] - x[1])
        .slice(0, 10);
      const shift = candidates[0][1];
      const following = new Map();
      const getItem = (prefix, chars) => {
        let item = following.get(prefix);
        if (!item) {
          item = {
            prefix, chars, pb: NEG_INF, pnb: NEG_INF, lmScore: 0.0,
            lmState: null, cs: null,
          };
          following.set(prefix, item);
        }
        return item;
      };
      for (const beam of beams) {
        const total = logsum(beam.pb, beam.pnb);
        const last = beam.chars.length ? beam.chars[beam.chars.length - 1] : null;
        for (const [index, value] of candidates) {
          const lp = value - shift; // common per-frame shift, as in Python
          if (index === 0) { // blank
            const item = getItem(beam.prefix, beam.chars);
            item.pb = logsum(item.pb, total + lp);
            item.lmScore = beam.lmScore;
            item.lmState = beam.lmState;
            item.cs = beam.cs;
            continue;
          }
          const char = this.id2char.get(index);
          if (char === undefined) continue; // ids 1..3 have no char
          const nextCs = gate.step(beam.cs, char);
          if (nextCs === null) continue;
          const [nextScore, nextState] = lm.advance(beam.lmState, char);
          let probability;
          if (char === last) {
            const item = getItem(beam.prefix, beam.chars);
            item.pnb = logsum(item.pnb, beam.pnb + lp);
            item.lmScore = beam.lmScore;
            item.lmState = beam.lmState;
            item.cs = beam.cs;
            probability = beam.pb + lp;
          } else {
            probability = total + lp;
          }
          const item = getItem(beam.prefix + char, beam.chars.concat(char));
          item.pnb = logsum(item.pnb, probability);
          item.lmScore = beam.lmScore + nextScore;
          item.lmState = nextState;
          item.cs = nextCs;
        }
      }
      if (!following.size) throw new Error('SAR final decoder has no legal beam');
      beams = [...following.values()]
        .sort((a, b) =>
          (logsum(b.pb, b.pnb) + 0.6 * b.lmScore) -
          (logsum(a.pb, a.pnb) + 0.6 * a.lmScore))
        .slice(0, 16);
    }
    const legal = beams.filter((b) => gate.canFinish(b.cs));
    const pool = legal.length ? legal : beams;
    let best = pool[0];
    let bestScore = logsum(best.pb, best.pnb) + 0.6 * best.lmScore;
    for (let i = 1; i < pool.length; i++) {
      const s = logsum(pool[i].pb, pool[i].pnb) + 0.6 * pool[i].lmScore;
      if (s > bestScore) { bestScore = s; best = pool[i]; }
    }
    return best.prefix;
  }
}

// Port of transcribe.top_rows: stable top-10 per frame over the raw logits.
// Returns an array of frames, each an array of [tokenId, value] pairs in
// decreasing value order (ties: increasing token id), exactly like
// np.argsort(-row, kind='stable')[:10].
export function topRowsFromLogits(data, frames, vocabSize) {
  const rows = new Array(frames);
  for (let t = 0; t < frames; t++) {
    const base = t * vocabSize;
    const top = [];
    for (let i = 0; i < vocabSize; i++) {
      const v = data[base + i];
      if (top.length === 10 && v <= top[9][1]) continue;
      let pos = top.length;
      while (pos > 0 && top[pos - 1][1] < v) pos--;
      top.splice(pos, 0, [i, v]);
      if (top.length > 10) top.pop();
    }
    rows[t] = top;
  }
  return rows;
}
