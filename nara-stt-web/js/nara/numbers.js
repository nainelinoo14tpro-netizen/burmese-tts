// Port of frontend/my_numbers.py — Burmese number verbalization.
// Faithful translation; see tools/PORTING.md for the two documented
// micro-differences (regex \b emulation).
import { T } from './tables.js';

const MY_DIGITS = '၀၁၂၃၄၅၆၇၈၉'; // U+1040..U+1049
const ASCII_DIGITS = '0123456789';

function my2ascii(s) {
  return s.replace(/[၀-၉]/g, (c) => ASCII_DIGITS[MY_DIGITS.indexOf(c)]);
}

// Python: (?:[၀-၉]|ဝ(?![ါ-ှ]))+   ranges: U+1040-U+1049, U+101D not before U+102B-U+103E
const WA_RUN = /(?:[၀-၉]|ဝ(?![ါ-ှ]))+/g;
// (?P<int>D{1,3}(?:,D{3})+|D+)(?:\.(?P<frac>D+))?(?P<k>[kK](?![A-Za-z]))?
// (?P<pct>\s?%)?(?P<cur>\s?(?:Ks|KS|ks|MMK|mmk|Kyats?|kyats?)\b)?
// Python's \b is Unicode-aware; emulated with a negative lookahead for a
// following Unicode word character (letter/number/underscore-connector).
const NUM = /(?<int>[0-9၀-၉]{1,3}(?:,[0-9၀-၉]{3})+|[0-9၀-၉]+)(?:\.(?<frac>[0-9၀-၉]+))?(?<k>[kK](?![A-Za-z]))?(?<pct>\s?%)?(?<cur>\s?(?:Ks|KS|ks|MMK|mmk|Kyats?|kyats?)(?![\p{L}\p{N}\p{Pc}]))?/gu;

function belowLakh(n) {
  const s = String(n);
  const parts = [];
  for (let i = 0; i < s.length; i++) {
    const d = Number(s[i]);
    const place = s.length - 1 - i;
    if (d) parts.push([d, place]);
  }
  const words = [];
  parts.forEach(([d, place], j) => {
    if (place === 0) {
      words.push(T.DIGITS[d]);
      return;
    }
    let unit = T.PLACES[String(place)];
    if (j < parts.length - 1) unit = T.CREAKY[unit] ?? unit;
    const lead = d === 1 && place === 1 && j === 0 ? '' : T.DIGITS[d];
    words.push(lead + unit);
  });
  return words.join('');
}

export function numberWords(n) {
  if (n === 0) return T.DIGITS[0];
  if (n < 100000) return belowLakh(n);
  const lakhs = Math.floor(n / 100000);
  const rest = n % 100000;
  return numberWords(lakhs) + 'သိန်း' + (rest ? belowLakh(rest) : '');
}

function digitByDigit(s) {
  return [...s].map((c) => T.DIGITS[Number(c)]).join(' ');
}

function say(groups) {
  const raw = my2ascii(groups.int).replaceAll(',', '');
  const frac = groups.frac;
  let out;
  // Python: if len(raw) > 1 and raw[0] == '0' and (not frac) or len(raw) > 10
  if ((raw.length > 1 && raw[0] === '0' && !frac) || raw.length > 10) {
    out = digitByDigit(raw);
  } else {
    let n = parseInt(raw, 10);
    if (groups.k) n *= 1000;
    out = numberWords(n);
    if (frac) out += ' ဒသမ ' + digitByDigit(my2ascii(frac));
  }
  if (groups.pct) out += ' ရာခိုင်နှုန်း';
  if (groups.cur) out += ' ကျပ်';
  return ` ${out} `;
}

export function verbalize(text) {
  if (!/[0-9၀-၉]/.test(text)) return text;
  text = text.replace(WA_RUN, (m0) =>
    /[၀-၉]/.test(m0) ? m0.replaceAll('ဝ', '၀') : m0);
  text = text.replace(NUM, (m0, ...rest) => say(rest[rest.length - 1]));
  text = text.replace(/[ \t]{2,}/g, ' ');
  return text.replace(/ (?=[!?.,။၊])/g, '').trim();
}
