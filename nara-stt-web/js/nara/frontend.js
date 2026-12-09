// Port of synthesize.py's text pipeline glue: split_speech + per-piece
// prepare_names -> to_tokens -> phonemize -> vocab ids.
import { verbalize } from './numbers.js';
import { replaceNames } from './names.js';
import { phonemize } from './g2p.js';
import { toTokens } from './english.js';

export function splitSpeech(text, limit = 200) {
  const units = [];
  for (const sentence of text.split(/(?<=[။!?…\n])\s*/)) {
    for (const clause0 of sentence.split(/(?<=[၊])\s*/)) {
      let cps = [...clause0];
      while (cps.length > limit) {
        let cut = cps.lastIndexOf(' ', limit - 1);
        if (cut <= 0) cut = limit;
        units.push(cps.slice(0, cut).join(''));
        cps = [...cps.slice(cut).join('').trim()];
      }
      const clause = cps.join('');
      if (clause.trim()) units.push(clause.trim());
    }
  }
  const pieces = [];
  let current = '';
  for (const unit of units) {
    if (current && [...current].length + 1 + [...unit].length > limit) {
      pieces.push(current);
      current = unit;
    } else {
      current = `${current} ${unit}`.trim();
    }
  }
  if (current) pieces.push(current);
  return pieces;
}

// Full text -> [{ text, tokens }] using the voice's vocab, mirroring
// synthesize(): verbalize whole text, split, then per piece phonemize.
export async function textToPieces(text, vocab, { normalizeNumbers = true } = {}) {
  if (!text || !text.trim()) throw new Error('Text must contain speech');
  const verbalized = normalizeNumbers ? verbalize(text) : text;
  const pieces = [];
  for (const piece of splitSpeech(verbalized)) {
    const chars = phonemize(await toTokens(replaceNames(piece)));
    const tokens = [];
    for (const ch of chars) {
      if (Object.hasOwn(vocab, ch)) tokens.push(vocab[ch]);
    }
    if (!tokens.length) throw new Error('A passage produced no phonemes');
    if (tokens.length > 508) throw new Error('A passage exceeds the phoneme context limit');
    pieces.push({ text: piece, tokens });
  }
  return { verbalized, pieces };
}
