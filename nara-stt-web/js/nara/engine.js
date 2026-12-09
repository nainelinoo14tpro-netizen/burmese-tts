// ONNX synthesis core — port of synthesize.py's model execution.
// Used by tts-worker.js (normal path) and by tts.js as a main-thread
// fallback. Expects the same encoder/decoder ONNX graphs as the Python
// ONNX route.
import * as ort from '../vendor/ort/ort.wasm.min.mjs';

// STT-web variant: the ORT wasm binaries are byte-identical to the
// public onnxruntime-web@1.20.1 npm dist (SHA-256 verified), so they
// load from the jsDelivr CDN — GitHub snapshot pushes are text-only
// and cannot carry the 11 MB .wasm. The API entry (ort.wasm.min.mjs)
// stays local under js/vendor/ort/.
ort.env.wasm.wasmPaths = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/';
ort.env.wasm.numThreads =
  typeof crossOriginIsolated !== 'undefined' && crossOriginIsolated
    ? Math.min(4, (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 1)
    : 1;

const SAMPLE_RATE = 24000;

export function createEngine() {
  const voices = new Map(); // voice -> {encoder, decoder, meta}

  async function loadVoice(voice, meta, encoderBuf, decoderBuf) {
    if (voices.has(voice)) return;
    const opts = { executionProviders: ['wasm'] };
    const encoder = await ort.InferenceSession.create(new Uint8Array(encoderBuf), opts);
    const decoder = await ort.InferenceSession.create(new Uint8Array(decoderBuf), opts);
    voices.set(voice, { encoder, decoder, meta });
  }

  // Redistributes frames so sum(out) == round(sum(durations) / speed),
  // keeping each token's share proportional to its predicted duration
  // and >= 1 frame. Largest-remainder rounding on top of a 1-frame
  // floor per token.
  function scaleDurations(durations, speed) {
    const n = durations.length;
    const total = durations.reduce((a, b) => a + b, 0);
    const target = Math.max(n, Math.round(total / speed));
    const raw = durations.map((d) => (d / total) * target);
    const out = raw.map((r) => Math.max(1, Math.floor(r)));
    let diff = target - out.reduce((a, b) => a + b, 0);
    const byFrac = raw
      .map((r, i) => [r - Math.floor(r), i])
      .sort((a, b) => b[0] - a[0]);
    let k = 0;
    while (diff > 0 && k < byFrac.length) {
      out[byFrac[k][1]]++;
      diff--;
      k++;
    }
    const bySize = durations
      .map((d, i) => [d, i])
      .sort((a, b) => b[0] - a[0]);
    k = 0;
    while (diff < 0 && k < bySize.length) {
      const i = bySize[k][1];
      if (out[i] > 1) {
        out[i]--;
        diff++;
      }
      k++;
    }
    return out;
  }

  function styleFor(meta, tokenCount) {
    let best = 0;
    let bestDist = Infinity;
    meta.centers.forEach((c, i) => {
      const d = Math.abs(c - tokenCount);
      if (d < bestDist) {
        bestDist = d;
        best = i;
      }
    });
    return meta.styles[best];
  }

  // Repeat a [1, C, T] tensor's columns according to per-token durations,
  // mirroring np.repeat(x, durations, axis=2).
  function repeatColumns(data, channels, t, durations, frames) {
    const out = new Float32Array(channels * frames);
    let f = 0;
    for (let ti = 0; ti < t; ti++) {
      const reps = durations[ti];
      for (let r = 0; r < reps; r++) {
        for (let c = 0; c < channels; c++) {
          out[c * frames + f] = data[c * t + ti];
        }
        f++;
      }
    }
    return out;
  }

  async function synthesizePiece(entry, tokens, speed) {
    const { encoder, decoder, meta } = entry;
    const t = tokens.length + 2;
    const style = styleFor(meta, tokens.length);
    const styleTensor = new ort.Tensor('float32', Float32Array.from(style), [1, style.length]);
    const tokenData = new BigInt64Array(t);
    tokenData[0] = 0n;
    tokens.forEach((tok, i) => { tokenData[i + 1] = BigInt(tok); });
    tokenData[t - 1] = 0n;
    const enc = await encoder.run({
      tokens: new ort.Tensor('int64', tokenData, [1, t]),
      style: styleTensor,
    });
    // Speed (delivery-style modes): the Python reference has no speed
    // knob — it repeats frames by the encoder's predicted durations.
    // Speed scales the TOTAL frame count by 1/speed (0.90× story →
    // ~11% longer, 1.10× ad → ~9% shorter) and redistributes the frames
    // across tokens proportionally to their predicted durations
    // (largest-remainder method, every token keeps >= 1 frame so no
    // token ever vanishes). Per-token rounding of d/speed would mostly
    // round back to the same small integers and barely change the
    // total; the proportional redistribution hits the target total
    // almost exactly. At speed 1.0 the durations are untouched and the
    // output is identical to the reference pipeline.
    let durations = [...enc.durations.data].map(Number);
    if (speed && speed !== 1) {
      durations = scaleDurations(durations, speed);
    }
    const total = durations.reduce((a, b) => a + b, 0);
    if (durations.some((d) => d < 1) || total < 1 || total > 20000) {
      throw new Error('Invalid predicted duration');
    }
    const prosody = repeatColumns(enc.prosody.data, enc.prosody.dims[1], t, durations, total);
    const text = repeatColumns(enc.text.data, enc.text.dims[1], t, durations, total);
    const dec = await decoder.run({
      prosody: new ort.Tensor('float32', prosody, [1, enc.prosody.dims[1], total]),
      text: new ort.Tensor('float32', text, [1, enc.text.dims[1], total]),
      style: styleTensor,
    });
    const audio = dec[decoder.outputNames[0]].data;
    let finite = audio.length >= 2400;
    for (let i = 0; finite && i < audio.length; i++) {
      if (!Number.isFinite(audio[i])) finite = false;
    }
    if (!finite) throw new Error('The model produced invalid audio');
    return audio;
  }

  // pieces: [{tokens}] -> clipped Float32Array, 0.2s silence between pieces
  // speed: delivery-style rate multiplier (1 = reference speed).
  async function synthesize(voice, pieces, onPiece, speed) {
    const entry = voices.get(voice);
    if (!entry) throw new Error('Voice not loaded: ' + voice);
    const rate = speed && speed > 0 ? speed : 1;
    const chunks = [];
    for (let i = 0; i < pieces.length; i++) {
      if (i > 0) chunks.push(new Float32Array(4800));
      chunks.push(await synthesizePiece(entry, pieces[i].tokens, rate));
      if (onPiece) onPiece(i + 1, pieces.length);
    }
    const totalLen = chunks.reduce((a, c) => a + c.length, 0);
    const out = new Float32Array(totalLen);
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.length;
    }
    for (let i = 0; i < out.length; i++) {
      out[i] = Math.max(-1, Math.min(1, out[i]));
    }
    return out;
  }

  function unloadVoice(voice) {
    voices.delete(voice);
  }

  return { loadVoice, unloadVoice, synthesize, SAMPLE_RATE };
}
