// Main-thread client: downloads + caches model files (Cache Storage),
// drives the synthesis worker, and encodes WAV. Falls back to running the
// engine on the main thread if the worker cannot start.
//
// APK packaging (small-APK strategy): no model files ship inside the app.
// BASE points at the public Hugging Face repo; the first time a voice is
// selected its files download once into Cache Storage (persistent app
// storage) and every later use — including fully offline — reads them
// back from there.
const MODEL_CACHE = 'nara-models-v1';
const BASE = 'https://huggingface.co/YeeNyunn/nara-mini-v1/resolve/main/onnx/';

export const VOICES = [
  { id: 'shoon', name: 'Shoon', my: 'ရွှန်' },
  { id: 'thazin', name: 'Thazin', my: 'သဇင်' },
  { id: 'ko-banyar', name: 'Ko Banyar', my: 'ကိုဗညား' },
  { id: 'htet-myat', name: 'Htet Myat', my: 'ထက်မြတ်' },
];

// The files that make up one voice, in download order. Byte sizes match
// the published repo files (voice.json varies slightly per voice; the
// value here is only a display/aggregate-progress estimate — live
// progress always uses the server's real content-length).
export const VOICE_FILES = [
  { file: 'encoder.onnx', label: 'Encoder', bytes: 78268090 },
  { file: 'decoder.onnx', label: 'Decoder', bytes: 111686677 },
  { file: 'voice.json', label: 'Voice data', bytes: 46300 },
];

const metaCache = new Map();
const loadedVoices = new Set();
let worker = null;
let workerSeq = 0;
const workerPending = new Map();
let fallbackEngine = null;

export async function fetchMeta(voice) {
  if (metaCache.has(voice)) return metaCache.get(voice);
  const url = BASE + voice + '/voice.json';
  // voice.json lives in the same Cache Storage bucket as the ONNX files so
  // a previously downloaded voice works fully offline.
  try {
    const cache = await caches.open(MODEL_CACHE);
    const hit = await cache.match(url);
    if (hit) {
      const meta = await hit.json();
      metaCache.set(voice, meta);
      return meta;
    }
  } catch { /* cache unavailable — fall through to network */ }
  const res = await fetch(url);
  if (!res.ok) throw new Error('voice.json ဖတ်လို့မရပါ (HTTP ' + res.status + ')');
  try {
    const cache = await caches.open(MODEL_CACHE);
    await cache.put(url, res.clone());
  } catch { /* caching is best-effort */ }
  const meta = await res.json();
  metaCache.set(voice, meta);
  return meta;
}

async function fetchModelFile(voice, file, onProgress) {
  const url = BASE + voice + '/' + file;
  const cache = await caches.open(MODEL_CACHE);
  const hit = await cache.match(url);
  if (hit) return hit.arrayBuffer();
  // Download with resume: if the stream breaks mid-file (common on mobile
  // connections at ~100 MB), retry with a Range request and keep appending
  // from the byte we already have instead of starting over. If the server
  // answers a ranged request with a full 200 body, restart cleanly.
  const chunks = [];
  let received = 0;
  let total = 0;
  let lastError = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const headers = {};
      if (received > 0) headers.Range = 'bytes=' + received + '-';
      const res = await fetch(url, { headers });
      if (!res.ok && res.status !== 206) {
        throw new Error(file + ' download မရပါ (HTTP ' + res.status + ')');
      }
      if (received > 0 && res.status === 200) {
        // Server ignored the Range header: drop what we had and restart.
        chunks.length = 0;
        received = 0;
      }
      const len = Number(res.headers.get('content-length')) || 0;
      if (res.status === 206) {
        const range = res.headers.get('content-range') || '';
        const m = range.match(/\/(\d+)\s*$/);
        total = m ? Number(m[1]) : received + len;
      } else {
        total = len;
      }
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        received += value.length;
        if (onProgress) onProgress(received, total);
      }
      if (total > 0 && received < total) {
        throw new Error('download စောပြီး ပြတ်သွားပါတယ်');
      }
      lastError = null;
      break;
    } catch (e) {
      lastError = e;
      if (attempt === 5) break;
      await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
    }
  }
  if (lastError) throw lastError;
  if (total > 0 && received !== total) {
    throw new Error(file + ' download မပြည့်စုံပါ (' + received + '/' + total + ' bytes)');
  }
  const buf = await new Blob(chunks).arrayBuffer();
  try {
    await cache.put(url, new Response(buf.slice(0), {
      headers: { 'content-type': 'application/octet-stream' },
    }));
  } catch (e) {
    // Cache Storage may refuse (quota/private mode); synthesis still works.
    console.warn('model cache put failed', e);
  }
  return buf;
}

export async function isVoiceCached(voice) {
  try {
    const cache = await caches.open(MODEL_CACHE);
    const a = await cache.match(BASE + voice + '/encoder.onnx');
    const b = await cache.match(BASE + voice + '/decoder.onnx');
    return Boolean(a && b);
  } catch {
    return false;
  }
}

// True when one specific model file for a voice is in Cache Storage.
export async function isFileCached(voice, file) {
  try {
    const cache = await caches.open(MODEL_CACHE);
    return Boolean(await cache.match(BASE + voice + '/' + file));
  } catch {
    return false;
  }
}

// Downloads (or reads back from cache) ONE model file with byte-level
// progress — the slide-menu downloader fetches a voice file by file.
export async function downloadModelFile(voice, file, onProgress) {
  return fetchModelFile(voice, file, onProgress);
}

function ensureWorker() {
  if (worker) return worker;
  worker = new Worker(new URL('./tts-worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = (ev) => {
    const msg = ev.data;
    const entry = workerPending.get(msg.id);
    if (!entry) return;
    if (msg.type === 'progress') {
      if (entry.onProgress) entry.onProgress(msg.done, msg.total);
    } else if (msg.type === 'done') {
      workerPending.delete(msg.id);
      entry.resolve(msg.audio);
    } else if (msg.type === 'loaded') {
      workerPending.delete(msg.id);
      entry.resolve();
    } else if (msg.type === 'error') {
      workerPending.delete(msg.id);
      entry.reject(new Error(msg.message));
    }
  };
  worker.onerror = (e) => {
    for (const entry of workerPending.values()) entry.reject(new Error('worker error: ' + e.message));
    workerPending.clear();
  };
  return worker;
}

function workerCall(message, transfer, onProgress) {
  const id = ++workerSeq;
  return new Promise((resolve, reject) => {
    workerPending.set(id, { resolve, reject, onProgress });
    ensureWorker().postMessage({ ...message, id }, transfer || []);
  });
}

async function getFallbackEngine() {
  if (!fallbackEngine) {
    const { createEngine } = await import('./engine.js');
    fallbackEngine = createEngine();
  }
  return fallbackEngine;
}

// Loads a voice's models (with download progress) and readies synthesis.
export async function loadVoice(voice, onProgress) {
  if (loadedVoices.has(voice)) return;
  const meta = await fetchMeta(voice);
  const enc = await fetchModelFile(voice, 'encoder.onnx', (r, t) =>
    onProgress && onProgress('encoder', r, t));
  const dec = await fetchModelFile(voice, 'decoder.onnx', (r, t) =>
    onProgress && onProgress('decoder', r, t));
  try {
    await workerCall(
      { type: 'load', voice, meta, encoderBuf: enc, decoderBuf: dec },
      [enc, dec]);
  } catch (e) {
    // Worker path failed (e.g. module workers unsupported): re-fetch from
    // cache and run on the main thread instead.
    console.warn('worker load failed, using main-thread engine', e);
    worker = null;
    const enc2 = await fetchModelFile(voice, 'encoder.onnx');
    const dec2 = await fetchModelFile(voice, 'decoder.onnx');
    const engine = await getFallbackEngine();
    await engine.loadVoice(voice, meta, enc2, dec2);
  }
  loadedVoices.add(voice);
}

export function isVoiceLoaded(voice) {
  return loadedVoices.has(voice);
}

async function unloadVoiceInternal(voice) {
  if (!loadedVoices.has(voice)) return;
  loadedVoices.delete(voice);
  if (fallbackEngine) fallbackEngine.unloadVoice(voice);
  if (worker) {
    try { await workerCall({ type: 'unload', voice }); } catch { /* best effort */ }
  }
}

// Deletes ONE downloaded model file. Removing a core file unloads the
// voice from the engine, since it can no longer synthesize.
export async function deleteModelFile(voice, file) {
  try {
    const cache = await caches.open(MODEL_CACHE);
    await cache.delete(BASE + voice + '/' + file);
  } catch { /* cache unavailable — nothing to delete */ }
  if (file === 'voice.json') metaCache.delete(voice);
  if (file === 'encoder.onnx' || file === 'decoder.onnx') {
    await unloadVoiceInternal(voice);
  }
}

// Deletes a downloaded voice: removes its files from Cache Storage and
// unloads it from the synthesis engine, freeing ~182 MB per voice.
export async function deleteVoice(voice) {
  try {
    const cache = await caches.open(MODEL_CACHE);
    for (const file of ['voice.json', 'encoder.onnx', 'decoder.onnx']) {
      await cache.delete(BASE + voice + '/' + file);
    }
  } catch { /* cache unavailable — nothing to delete */ }
  metaCache.delete(voice);
  await unloadVoiceInternal(voice);
}

export async function synthesize(voice, pieces, onProgress, speed) {
  if (fallbackEngine && !worker) {
    return fallbackEngine.synthesize(voice, pieces, onProgress, speed);
  }
  try {
    return await workerCall({ type: 'synth', voice, pieces, speed }, [], onProgress);
  } catch (e) {
    if (fallbackEngine) return fallbackEngine.synthesize(voice, pieces, onProgress, speed);
    throw e;
  }
}

// 16-bit PCM WAV, mirroring synthesize.py's wave module output.
export function encodeWav(samples, sampleRate = 24000) {
  const n = samples.length;
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
  writeStr(0, 'RIFF');
  v.setUint32(4, 36 + n * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  writeStr(36, 'data');
  v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(44 + i * 2, Math.trunc(s * 32767), true);
  }
  return new Blob([buf], { type: 'audio/wav' });
}
