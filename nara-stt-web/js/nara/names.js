// Port of frontend/nara_names.py — Burmese personal-name hints for English
// renderings of names (e.g. "Aung Khant" -> fixed IPA-ish strings).
import { T } from './tables.js';

const NAME_MAP = T.NAME_MAP;
const AMBIG = new Set(T.AMBIG);
const NAMEWORD = /\b[A-Z][a-z]+\b|\bU\b/g;

export function replaceNames(text) {
  const words = [...text.matchAll(NAMEWORD)];
  const keep = new Set();
  words.forEach((m, i) => {
    const w = m[0].toLowerCase();
    if (!Object.hasOwn(NAME_MAP, w)) return;
    if (AMBIG.has(w)) {
      const prev = words[i - 1];
      const next = words[i + 1];
      const prevOk = i > 0 &&
        Object.hasOwn(NAME_MAP, prev[0].toLowerCase()) &&
        text.slice(prev.index + prev[0].length, m.index).trim() === '';
      const nxtOk = next !== undefined &&
        Object.hasOwn(NAME_MAP, next[0].toLowerCase()) &&
        text.slice(m.index + m[0].length, next.index).trim() === '';
      if (!(prevOk || nxtOk)) return;
    }
    keep.add(i);
  });
  let out = '';
  let last = 0;
  words.forEach((m, i) => {
    if (keep.has(i)) {
      out += text.slice(last, m.index);
      out += NAME_MAP[m[0].toLowerCase()];
      last = m.index + m[0].length;
    }
  });
  return out + text.slice(last);
}
