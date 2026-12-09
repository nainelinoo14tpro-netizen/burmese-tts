// SPDX-License-Identifier: Apache-2.0
// Nara SAR — browser engine: ONNX Runtime Web acoustic inference +
// the ported Python decoder (sar-decoder.js) + the ported preprocessing
// (sar-audio.js). Mirrors transcribe.py's transcribe() end to end.
//
// Model files (fetched by the host app, never bundled here):
//   sar.json        — vocab (id2char) + decoder config   (~186 KB)
//   language.lm     — NARALM01 char 6-gram LM            (~84 MB)
//   acoustic.onnx   — INT8 omniASR-CTC-300M acoustic     (~366 MB)
// from https://huggingface.co/YeeNyunn/nara-sar (Apache-2.0).

// Deploy copy for the standalone web test app: ONNX Runtime Web 1.20.1
// (the exact version vendored in nara-web/vendor/ort) is loaded from the
// jsDelivr CDN instead of a local vendor folder, so the site stays
// text-only and pushable to GitHub Pages. Engine logic is unchanged.
import * as ort from 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/ort.wasm.min.mjs';
import { Decoder, LanguageModel, topRowsFromLogits } from './sar-decoder.js';
import {
  SAMPLE_RATE, chunkBounds, decodeAudioFile, isSilent, normalizeChunk,
  resampleTo16k,
} from './sar-audio.js';

ort.env.wasm.wasmPaths = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/';
// Same threading policy as the Nara TTS engine: multithreaded only when
// the page is cross-origin isolated (COOP/COEP); single-threaded otherwise.
ort.env.wasm.numThreads =
  typeof crossOriginIsolated !== 'undefined' && crossOriginIsolated
    ? Math.min(4, (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 1)
    : 1;

const EXPECTED = {
  checkpoint: 'run3-step_6000', sampleRate: 16000, blankId: 0,
  vocabSize: 9865, beam: 16, topk: 10, alpha: 0.6, beta: 0,
};

export class SarEngine {
  constructor() {
    this.session = null;
    this.decoder = null;
    this.metadata = null;
    this.loadMs = null;
  }

  get ready() {
    return this.session !== null && this.decoder !== null;
  }

  get threads() {
    return ort.env.wasm.numThreads;
  }

  // urls: { sarJson, languageLm, acousticOnnx } — absolute or relative.
  // buffers: optionally pre-fetched { sarJson, languageLm, acousticOnnx }
  // ArrayBuffers (the app supplies these from its Cache Storage layer).
  async load(urls, { buffers = {}, onProgress = null } = {}) {
    const t0 = performance.now();
    const fetchBuf = async (key, url, label) => {
      if (buffers[key]) return buffers[key];
      const resp = await fetch(url);
      if (!resp.ok) throw new Error(`Failed to fetch ${label}: HTTP ${resp.status}`);
      const total = Number(resp.headers.get('content-length')) || 0;
      if (!resp.body || !total) return resp.arrayBuffer();
      const reader = resp.body.getReader();
      const parts = [];
      let got = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(value);
        got += value.length;
        if (onProgress) onProgress({ file: key, got, total });
      }
      const buf = new Uint8Array(got);
      let at = 0;
      for (const p of parts) { buf.set(p, at); at += p.length; }
      return buf.buffer;
    };

    const [metaBuf, lmBuf, acousticBuf] = await Promise.all([
      fetchBuf('sarJson', urls.sarJson, 'sar.json'),
      fetchBuf('languageLm', urls.languageLm, 'language.lm'),
      fetchBuf('acousticOnnx', urls.acousticOnnx, 'acoustic.onnx'),
    ]);

    const metadata = JSON.parse(new TextDecoder().decode(metaBuf));
    for (const [key, value] of Object.entries(EXPECTED)) {
      if (metadata[key] !== value) {
        throw new Error(`This runner requires the matching Nara SAR model (bad ${key})`);
      }
    }
    this.metadata = metadata;

    const lm = new LanguageModel(lmBuf);
    this.decoder = new Decoder(metadata, lm);
    this.session = await ort.InferenceSession.create(
      new Uint8Array(acousticBuf), { executionProviders: ['wasm'] });
    this.loadMs = performance.now() - t0;
    return this;
  }

  // samples: Float32Array of 16 kHz mono audio (already resampled).
  // Returns { text, audioSeconds, chunks: [{start, end, frames, text,
  // inferMs, decodeMs}], inferMs, decodeMs }.
  async transcribeSamples(samples, { onChunk = null } = {}) {
    if (!this.ready) throw new Error('SarEngine not loaded');
    if (samples.length > 168000 * 180) throw new Error('Audio exceeds model bounds');
    const vocabSize = this.metadata.vocabSize;
    const parts = [];
    const chunks = [];
    let inferMs = 0;
    let decodeMs = 0;
    for (const [start, end] of chunkBounds(samples)) {
      const values = normalizeChunk(samples, start, end);
      if (values.length > 168000) throw new Error('Audio chunk exceeds model bounds');
      let text = '';
      let frames = 0;
      let cInfer = 0;
      let cDecode = 0;
      if (!isSilent(values)) {
        const tI = performance.now();
        const tensor = new ort.Tensor('float32', values, [1, values.length]);
        const out = await this.session.run({ audio: tensor });
        const logits = out[this.session.outputNames[0]];
        const [, T, V] = logits.dims;
        if (V !== vocabSize) throw new Error('Model returned invalid acoustic output');
        const data = logits.data;
        for (let i = 0; i < data.length; i++) {
          if (!Number.isFinite(data[i])) throw new Error('Model returned invalid acoustic output');
        }
        cInfer = performance.now() - tI;
        frames = T;
        const tD = performance.now();
        const rows = topRowsFromLogits(data, T, V);
        text = this.decoder.decode(rows).trim();
        cDecode = performance.now() - tD;
      }
      inferMs += cInfer;
      decodeMs += cDecode;
      if (text) parts.push(text);
      const record = { start, end, frames, text, inferMs: cInfer, decodeMs: cDecode };
      chunks.push(record);
      if (onChunk) onChunk(record);
    }
    return {
      text: parts.join(' '),
      audioSeconds: samples.length / SAMPLE_RATE,
      chunks, inferMs, decodeMs,
    };
  }

  // arrayBuffer: an audio file (wav/mp3/...) as bytes.
  async transcribeFile(arrayBuffer, opts = {}) {
    const { samples, sampleRate } = await decodeAudioFile(arrayBuffer);
    const seconds = samples.length / sampleRate;
    if (!(seconds >= 0.25 && seconds <= 1800)) {
      throw new Error('Audio must be between 0.25 seconds and 30 minutes');
    }
    return this.transcribeSamples(resampleTo16k(samples, sampleRate), opts);
  }
}

export { SAMPLE_RATE };
