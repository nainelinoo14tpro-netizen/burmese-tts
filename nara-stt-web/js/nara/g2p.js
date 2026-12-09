// Port of frontend/g2p_my.py + frontend/char_map.py + frontend/nara_frontend.py
// (the Burmese grapheme-to-phoneme frontend). Data tables live in tables.js
// (auto-generated from the Python modules) and data.js (lexicon + mined rules).
import { T } from './tables.js';
import { NARA_DATA } from './data.js';

const E001 = '\ue001'; // replaces ော် / ေါ် after normalize()
const ASAT = '်'; // U+103A
const CONS_FIRST = /^[က-အ\u1023-\u1027\u1029\u102a]/; // [CONS+INDEP] first-char test
const SPLIT_SET = new Set(T.SPLIT_ELIF_SET);
const MIDSYL = new Set(T.MIDSYL);
const CLASSIFIERS = new Set(T.CLASSIFIERS);
const RHYME_CLOSED = new Map(T.RHYME_CLOSED.map(([v, f, r]) => [v + '\u0000' + f, r]));
const MINED_V = new Set(NARA_DATA.minedVoicing.map((p) => p[0] + '\u0000' + p[1]));
const MINED_S = new Set(NARA_DATA.minedSchwa.map((p) => p[0] + '\u0000' + p[1]));
const LEX = NARA_DATA.lexicon;
const LEX_KEYS = Object.keys(LEX)
  .map((k) => [k, [...k]])
  .sort((a, b) => b[1].length - a[1].length); // stable, like Python sorted(..., key=len, reverse=True)

export class SylParseError extends Error {}
class KeyError extends Error {}

// ---------------------------------------------------------------- normalize
export function normalize(text) {
  const P = T.NORMALIZE_PAIRS;
  for (let i = 0; i < 5; i++) text = text.replaceAll(P[i][0], P[i][1]);
  for (const [a, b] of T.INDEP_TO_A) text = text.replaceAll(a, b);
  text = text.replaceAll(T.KINZI, T.KINZI_REPL);
  text = text.replace(/([က-အ])\u1039/g, '$1' + ASAT); // STACK.sub
  for (let i = 5; i < P.length; i++) text = text.replaceAll(P[i][0], P[i][1]);
  return text;
}

// ------------------------------------------------------------ split_syllables
export function splitSyllables(text) {
  const chars = [...text];
  const out = [];
  let cur = '';
  let i = 0;
  const n = chars.length;
  const isLatinStart = (c) => (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z');
  while (i < n) {
    const ch = chars[i];
    if (CONS_FIRST.test(ch)) {
      const isFinal = i + 1 < n && chars[i + 1] === ASAT;
      if (cur && !isFinal) {
        out.push(cur);
        cur = ch;
      } else {
        cur += ch;
      }
      i += 1;
    } else if (SPLIT_SET.has(ch)) {
      cur += ch;
      i += 1;
    } else {
      if (cur) {
        out.push(cur);
        cur = '';
      }
      if (isLatinStart(ch)) {
        let j = i + 1;
        while (j < n && (isLatinStart(chars[j]) || chars[j] === "'")) j++;
        out.push(chars.slice(i, j).join(''));
        i = j;
        continue;
      }
      out.push(ch);
      i += 1;
    }
  }
  if (cur) out.push(cur);
  return out;
}

// ------------------------------------------------------------ parse_syllable
const SYL_RE = /^([က-အ])([ျြွှ]*)([ါ-ဲ]*)(?:([က-အ])်)?(ံ?)(့?)(း?)(့?)$/;

function finalClass(c) {
  if (T.F.F_K.includes(c)) return 'F_K';
  if (T.F.F_S.includes(c)) return 'F_S';
  if (T.F.F_T.includes(c)) return 'F_T';
  if (T.F.F_N.includes(c)) return 'F_N';
  if (T.F.F_NG.includes(c)) return 'F_NG';
  if (T.F.F_NY.includes(c)) return 'F_NY';
  return null;
}

export function parseSyllable(s) {
  if (Object.hasOwn(T.INDEP_SYL, s)) {
    const [o, r, t] = T.INDEP_SYL[s];
    return `${o}-${r}-${t}`;
  }
  const m = SYL_RE.exec(s);
  if (!m) throw new SylParseError(s);
  const [, base, meds, vows0, fin, anusvara, dot1, visarga, dot2] = m;
  const dot = dot1 || dot2;
  let onset = T.ONSET[base];
  let medial = '';
  if (meds.includes('ှ')) onset = T.ASPIRATE[onset] ?? onset;
  if (meds.includes('ျ') || meds.includes('ြ')) {
    if (Object.hasOwn(T.VELAR_PAL, onset)) onset = T.VELAR_PAL[onset];
    else if (onset === 'ŋ') onset = 'ɲ';
    else if (onset === 'ʃ') { /* keep */ }
    else if (onset === 'j') { /* keep */ }
    else medial = 'j';
  }
  let hasW = meds.includes('ွ');
  const vows = vows0.replaceAll('ါ', 'ာ');
  let vkey = [...vows]
    .sort((a, b) => T.VKEY_SORT.indexOf(a) - T.VKEY_SORT.indexOf(b))
    .join('');
  if (Object.hasOwn(T.VKEY_REMAP, vkey)) vkey = T.VKEY_REMAP[vkey];
  let rhyme;
  let tone;
  if (fin || anusvara) {
    const fc = anusvara ? 'F_N' : finalClass(fin);
    if (fin && fin === 'ယ') {
      [rhyme, tone] = vkey === T.VKEY_CMP[0] ? ['o', '˧'] : ['ɛ', '˧'];
    } else if (fin && (fin === 'လ' || fin === 'ဟ')) {
      const vt = T.V[vkey];
      if (!vt) throw new SylParseError(s);
      rhyme = vt[0];
      tone = '˧';
    } else if (fin && fin === 'ည') {
      [rhyme, tone] = vkey === T.VKEY_CMP[1] ? ['ɛ', '˧'] : ['e', '˧'];
    } else if (fc) {
      let wkey = vkey;
      if (hasW && !vkey && RHYME_CLOSED.has('ွ' + '\u0000' + fc)) wkey = 'ွ';
      if (wkey === 'ွ') hasW = false;
      rhyme = RHYME_CLOSED.get(wkey + '\u0000' + fc);
      if (rhyme === undefined) throw new SylParseError(s);
      if (base === 'ဝ' && !vkey) rhyme = T.WA_RHYME_FIX[rhyme] ?? rhyme;
      tone = rhyme.endsWith('ʔ') ? null : '˧';
    } else {
      throw new SylParseError(s);
    }
  } else {
    const vt = T.V[vkey];
    if (!vt) throw new SylParseError(s);
    [rhyme, tone] = vt;
  }
  if (tone !== null && tone !== undefined) {
    if (visarga) tone = '˥';
    else if (dot) tone = 'ˀ';
  }
  const parts = [onset];
  if (hasW) medial = medial ? medial + 'w' : 'w';
  if (medial) parts.push(medial);
  parts.push(rhyme);
  if (tone) parts.push(tone);
  return parts.join('-');
}

// ---------------------------------------------------------------- mined rules
function titReduces(chunk, i) {
  const nxt = chunk[i + 1];
  if (CLASSIFIERS.has(nxt)) return true;
  if (i > 0) {
    const b0 = chunk[i - 1];
    const b1 = chunk[i];
    if (chunk[i + 1] === b0 && chunk[i + 2] === b1) return false;
    if (i >= 3 && chunk[i - 3] === b0 && chunk[i - 2] === b1) return false;
    if (chunk[i - 1] === nxt) return false;
  }
  return true;
}

function applyMined(chunk, parses) {
  const out = [...parses];
  for (let i = 0; i < chunk.length; i++) {
    const syl = chunk[i];
    const p = out[i];
    if (p === null) continue;
    const parts = p.split('-');
    if (syl === 'တစ်' && i + 1 < chunk.length && titReduces(chunk, i)) {
      out[i] = 't-ə';
      continue;
    }
    if (i > 0 && MINED_V.has(chunk[i - 1] + '\u0000' + syl) &&
        Object.hasOwn(T.VOICE_MAP, parts[0])) {
      parts[0] = T.VOICE_MAP[parts[0]];
      out[i] = parts.join('-');
    }
    if (i + 1 < chunk.length && MINED_S.has(chunk[i + 1] + '\u0000' + syl)) {
      out[i] = parts[0] + '-ə';
    }
  }
  return out;
}

// ---------------------------------------------------------------------- g2p
export function g2p(text) {
  text = normalize(text);
  text = text.replaceAll('ော်', E001).replaceAll('ေါ်', E001);
  const out = [];
  const errors = [];
  const chars = [...text];
  const n = chars.length;
  const chunks = [];
  let i = 0;
  while (i < n) {
    let hit = null;
    for (const [k, kc] of LEX_KEYS) {
      if (i + kc.length > n) continue;
      let ok = true;
      for (let j = 0; j < kc.length; j++) {
        if (chars[i + j] !== kc[j]) { ok = false; break; }
      }
      if (!ok) continue;
      const j = i + kc.length;
      if (j < n && MIDSYL.has(chars[j])) continue;
      hit = k;
      break;
    }
    if (hit !== null) {
      chunks.push({ phon: LEX[hit] });
      i += [...hit].length;
    } else {
      chunks.push({ raw: chars[i] });
      i += 1;
    }
  }

  function flush(buf) {
    const syls = splitSyllables(buf);
    let runsyl = [];
    const closeRun = () => {
      if (!runsyl.length) return;
      const parses = runsyl.map((s) => {
        try {
          if (s === E001) return 'ʔ-ɔ-˧';
          if (s.includes(E001)) {
            const p = parseSyllable(s.replaceAll(E001, 'ော'));
            return p.replace(/ɔ-˥$/, 'ɔ-˧');
          }
          return parseSyllable(s);
        } catch (e) {
          if (e instanceof SylParseError) {
            errors.push(s);
            return null;
          }
          throw e;
        }
      });
      for (const p of applyMined(runsyl, parses)) {
        if (p !== null) out.push(p);
      }
      runsyl = [];
    };
    for (const syl of syls) {
      if (CONS_FIRST.test(syl) || syl.includes(E001)) {
        runsyl.push(syl);
      } else {
        closeRun();
        if (Object.hasOwn(T.PUNCT, syl)) out.push(T.PUNCT[syl]);
        else if (syl.trim() !== '') out.push(syl);
        else out.push(' ');
      }
    }
    closeRun();
  }

  let buf = '';
  for (const chunk of chunks) {
    if ('raw' in chunk) {
      buf += chunk.raw;
    } else {
      if (buf) {
        flush(buf);
        buf = '';
      }
      out.push(chunk.phon);
    }
  }
  if (buf) flush(buf);

  const isEn = (tok) => !tok.includes('-') && EN_SEARCH.test(tok);
  const merged = [];
  for (let idx = 0; idx < out.length; idx++) {
    const tok = out[idx];
    if (tok === ' ') {
      let nxt = null;
      for (let k = idx + 1; k < out.length; k++) {
        if (out[k] !== ' ') { nxt = out[k]; break; }
      }
      if (merged.length &&
          !['.', '?', '!', ','].includes(merged[merged.length - 1]) &&
          !isEn(merged[merged.length - 1]) &&
          (nxt === null || !isEn(nxt))) {
        merged.push(',');
      }
    } else if (['.', '?', '!', ','].includes(tok)) {
      const last = merged[merged.length - 1];
      if (merged.length && last === ',') {
        merged[merged.length - 1] = tok;
      } else if (merged.length && ['.', '?', '!'].includes(last)) {
        if (tok !== last) merged.push(tok);
      } else {
        merged.push(tok);
      }
    } else {
      merged.push(tok);
    }
  }
  while (merged.length && merged[merged.length - 1] === ',') merged.pop();
  while (merged.length && ['.', '?', '!', ','].includes(merged[0])) merged.shift();
  return { phon: merged.join(' '), errors };
}

// ------------------------------------------------------------- char mapping
function charLookup(k) {
  if (!Object.hasOwn(T.CHAR, k)) throw new KeyError(k);
  return T.CHAR[k];
}

export function sylToChars(syl) {
  const parts = syl.split('-');
  const last = parts[parts.length - 1];
  const tone = last === '˧' || last === '˥' || last === 'ˀ' ? last : null;
  const core = tone ? parts.slice(0, -1) : parts;
  const onset = core[0];
  const meds = core.slice(1, -1);
  const rhyme = core[core.length - 1];
  const out = [charLookup(onset)];
  for (const m of meds) out.push(charLookup(m));
  const rs = T.RHYME_SPLIT[rhyme];
  if (!rs) throw new KeyError(rhyme);
  for (const c of rs) out.push(Object.hasOwn(T.CHAR, c) ? T.CHAR[c] : c);
  if (tone) out.push(charLookup(tone));
  return out.join('');
}

// ---------------------------------------------------------------- phonemize
const EN_SEARCH = /[A-Za-zæðθŋʒɐ-ʯᵻˈˌː]/;
const WORD_START = /^(?=[\p{L}\p{N}_])\P{Nd}/u;

export function phonemize(text) {
  const { phon } = g2p(text);
  const out = [];
  for (const tok of phon.split(/\s+/)) {
    if (!tok) continue;
    try {
      if (tok === ',' || tok === '.' || tok === '?' || tok === '!') {
        out.push(tok);
      } else if (tok.includes('-') || Object.hasOwn(T.RHYME_SPLIT, tok)) {
        out.push(tok.includes('-') ? sylToChars(tok) : tok);
      } else if (EN_SEARCH.test(tok)) {
        out.push(tok);
      } else if (WORD_START.test(tok)) {
        out.push(sylToChars(tok));
      }
    } catch (e) {
      if (e instanceof KeyError) continue;
      throw e;
    }
  }
  return out.join(' ');
}
