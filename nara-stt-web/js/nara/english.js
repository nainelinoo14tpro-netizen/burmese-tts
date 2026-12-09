// Port of frontend/english.py (misaki EspeakG2P 'en-us' via phonemizer-fork).
//
// espeak-ng itself is provided by the Echogarden emscripten build of
// espeak-ng (js/espeak/, GPL-3.0 — see COPYING.espeak-ng), whose
// eSpeakNGWorker.text_to_phonemes() calls the same C API phonemizer uses
// (espeak_TextToPhonemes) but with '_' as the phoneme separator instead of
// tie mode. The separator form is converted back to tie form below; the
// tie set was mined empirically against the Python wrapper over 1064
// English words (zero mismatches — see tools/tie_mine.mjs).
//
// The phonemizer-fork processing around the raw espeak call (punctuation
// preserve/restore, per-word tie replacement, language-switch flag removal)
// and misaki's E2M replacements are reimplemented here step for step.

const MARKS = ';:,.!?¡¿—…"«»“”(){}[]';
const MARKS_RE = /(\s*[;:,.!?¡¿—…"«»“”(){}\[\]]+\s*)+/g;

// ------------------------------------------------------------------ espeak
const TIE_SET = new Set([
  'aɪ', 'aɪə', 'aɪɚ', 'aʊ', 'dʒ', 'eɪ', 'iə', 'oʊ', 'tʃ',
  'ɑːɹ', 'ɔɪ', 'ɔːɹ', 'əl', 'ɛɹ', 'ɪɹ', 'ʊɹ',
]);

function isTied(ph) {
  if (TIE_SET.has(ph)) return true;
  // Principled generalizations for unattested tokens: triphthongs built on a
  // tied diphthong, and r-colored vowels (all attested Vɹ forms tie).
  if (/^(aɪ|aʊ|eɪ|oʊ|ɔɪ)[əɚ]$/.test(ph)) return true;
  if (/^[ɪɛʊɔɑ]ː?ɹ$/.test(ph)) return true;
  return false;
}

// '_' separator form -> tie form (what phonemizer's tie mode returns).
function underscoreToTie(raw) {
  return raw.split(' ').map((word) =>
    word.split('_').filter((t) => t !== '').map((tok) => {
      let stress = '';
      let ph = tok;
      while (ph.startsWith('ˈ') || ph.startsWith('ˌ')) {
        stress += ph[0];
        ph = ph.slice(1);
      }
      return stress + (isTied(ph) ? [...ph].join('͡') : ph);
    }).join('')
  ).join(' ');
}

let espeakWorkerPromise = null;

async function getEspeakWorker() {
  if (!espeakWorkerPromise) {
    espeakWorkerPromise = (async () => {
      const mod = await import('./espeak/espeak-ng.js');
      const M = await mod.default({
        locateFile: (path) => {
          const url = new URL('./espeak/' + path, import.meta.url).href;
          // Node (porting tests) wants a filesystem path, browsers a URL.
          return url.startsWith('file:') ? decodeURIComponent(new URL(url).pathname) : url;
        },
      });
      const w = new M.eSpeakNGWorker();
      w.set_voice('en-us');
      return { M, w };
    })();
  }
  return espeakWorkerPromise;
}

function readCString(M, ptr) {
  const heap = M.HEAPU8;
  let end = ptr;
  while (heap[end] !== 0) end++;
  return new TextDecoder().decode(heap.subarray(ptr, end));
}

// espeak_TextToPhonemes(text, UTF8, tie mode), via the WASM worker.
async function espeakRun(text) {
  const { M, w } = await getEspeakWorker();
  const raw = readCString(M, w.text_to_phonemes(text, 1).ptr);
  return underscoreToTie(raw);
}

// ------------------------------------------- phonemizer punctuation preserve
// Returns { chunks: string[], marks: [{index, mark, position}] }
function punctPreserve(line) {
  const matches = [...line.matchAll(MARKS_RE)];
  if (!matches.length) return { chunks: [line], marks: [] };
  if (matches.length === 1 && matches[0][0] === line) {
    return { chunks: [], marks: [{ index: 0, mark: line, position: 'A' }] };
  }
  const marks = matches.map((match, mi) => {
    let position = 'I';
    if (mi === 0 && line.startsWith(match[0])) position = 'B';
    else if (mi === matches.length - 1 && line.endsWith(match[0])) position = 'E';
    return { index: 0, mark: match[0], position };
  });
  const preserved = [];
  let rest = line;
  for (const mark of marks) {
    const split = rest.split(mark.mark);
    preserved.push(split[0]);
    rest = split.slice(1).join(mark.mark);
  }
  preserved.push(rest);
  return { chunks: preserved.filter((c) => c !== ''), marks };
}

// -------------------------------------------- phonemizer punctuation restore
// sep.word = ' ', strip = false (phonemizer defaults used by misaki).
function punctRestore(text, marks) {
  const out = [];
  let pos = 0;
  let lines = [...text];
  let pending = [...marks];
  while (lines.length || pending.length) {
    if (!pending.length) {
      for (let line of lines) {
        if (line && !line.endsWith(' ')) line += ' ';
        out.push(line);
      }
      lines = [];
    } else if (!lines.length) {
      out.push(pending.map((m) => m.mark).join('').replaceAll(' ', ' '));
      pending = [];
    } else {
      const current = pending[0];
      if (current.index === pos) {
        pending = pending.slice(1);
        const mark = current.mark.replaceAll(' ', ' ');
        if (lines[0].endsWith(' ')) lines[0] = lines[0].slice(0, -1);
        if (current.position === 'B') {
          lines[0] = mark + lines[0];
        } else if (current.position === 'E') {
          out.push(lines[0] + mark + (mark.endsWith(' ') ? '' : ' '));
          lines = lines.slice(1);
          pos += 1;
        } else if (current.position === 'A') {
          out.push(mark + (mark.endsWith(' ') ? '' : ' '));
          pos += 1;
        } else {
          // 'I'
          if (lines.length === 1) {
            lines[0] = lines[0] + mark;
          } else {
            const first = lines[0];
            lines = lines.slice(1);
            lines[0] = first + mark + lines[0];
          }
        }
      } else {
        out.push(lines[0]);
        lines = lines.slice(1);
        pos += 1;
      }
    }
  }
  return out;
}

// ------------------------------------------------ phonemizer line processing
const ESPEAK_FLAGS_RE = /\(.+?\)/g;

function postprocessLine(raw) {
  let line = raw.trim().replaceAll('\\n', ' ').replaceAll('  ', ' ');
  line = line.replace(/_+/g, '_').replaceAll('_ ', ' ');
  // language_switch='remove-flags'
  if (/\(.+?\)/.test(line)) line = line.replace(ESPEAK_FLAGS_RE, '');
  if (!line) return '';
  let outLine = '';
  for (const word0 of line.split(' ')) {
    const word = word0.trim().replaceAll('͡', '^'); // _process_tie, tie='^'
    outLine += word + ' ';
  }
  return outLine; // strip=False: trailing word separator kept
}

// --------------------------------------------- EspeakBackend.phonemize([text])
async function espeakBackendPhonemize(text) {
  const { chunks, marks } = punctPreserve(text);
  const phonemized = [];
  for (const chunk of chunks) {
    const raw = await espeakRun(chunk);
    phonemized.push(postprocessLine(raw));
  }
  const restored = punctRestore(phonemized, marks);
  return restored.length ? restored[0] : '';
}

// ---------------------------------------------------------------- misaki G2P
const E2M = [
  ['a^ɪ', 'I'], ['a^ʊ', 'W'], ['d^z', 'ʣ'], ['d^ʒ', 'ʤ'], ['e^ɪ', 'A'],
  ['o^ʊ', 'O'], ['s^s', 'S'], ['t^s', 'ʦ'], ['t^ʃ', 'ʧ'], ['ɔ^ɪ', 'Y'],
  ['ə^ʊ', 'Q'],
]; // sorted(self.e2m.items()) — code-point order, as in misaki

async function enG2P(text) {
  text = text.replaceAll('«', '“').replaceAll('»', '”');
  text = text.replaceAll('(', '«').replaceAll(')', '»');
  let ps = (await espeakBackendPhonemize(text)).trim();
  for (const [oldS, newS] of E2M) ps = ps.replaceAll(oldS, newS);
  ps = ps.replaceAll('^', '');
  ps = ps.replaceAll('-', '');
  ps = ps.replaceAll('«', '(').replaceAll('»', ')');
  return ps;
}

// ------------------------------------------------------------------ to_tokens
const LATIN_RUN = /[A-Za-z][A-Za-z'\-. ]*[A-Za-z]|[A-Za-z]/g;

export async function toTokens(text) {
  if (!/[A-Za-z]/.test(text)) return text;
  const out = [];
  let last = 0;
  for (const m of text.matchAll(LATIN_RUN)) {
    out.push(text.slice(last, m.index));
    let ps = await enG2P(m[0]);
    ps = ps.replaceAll('\u0329', ''); // english.py strips syllabic mark
    out.push(ps.trim());
    last = m.index + m[0].length;
  }
  out.push(text.slice(last));
  return out.join('').replace(/ {2,}/g, ' ').trim();
}
