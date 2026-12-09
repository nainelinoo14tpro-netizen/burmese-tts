// SPDX-License-Identifier: Apache-2.0
// Nara SAR — audio preprocessing, a faithful port of the Python pipeline in
// transcribe.py (read_audio / chunks / normalize):
//   decode -> mono (channel mean in float64) -> linear-interpolation
//   resample to 16 kHz -> <=10 s chunks split at the quietest 200 ms window
//   near the boundary -> per-chunk zero-mean / unit-RMS (epsilon 1e-5).
// The ONNX acoustic model consumes the raw waveform — there are no mel
// features anywhere in this pipeline.

export const SAMPLE_RATE = 16000;
const CHUNK = 160000; // 10 s at 16 kHz

// --- WAV decoding -----------------------------------------------------------
// Mirrors soundfile's float conversion (PCM16 -> /32768 etc.) so WAV input
// matches the Python path sample-for-sample. Supports PCM 8/16/24/32 and
// float 32/64, any channel count (mixed down by mean, like
// audio.mean(axis=1)).
export function parseWav(arrayBuffer) {
  const dv = new DataView(arrayBuffer);
  const u8 = new Uint8Array(arrayBuffer);
  const tag = (off) => String.fromCharCode(u8[off], u8[off + 1], u8[off + 2], u8[off + 3]);
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('Not a WAV file');
  let fmt = null;
  let dataOff = -1;
  let dataLen = 0;
  let off = 12;
  while (off + 8 <= u8.length) {
    const id = tag(off);
    const size = dv.getUint32(off + 4, true);
    if (id === 'fmt ') {
      const base = off + 8; // fmt chunk data starts after id + size
      fmt = {
        format: dv.getUint16(base, true),
        channels: dv.getUint16(base + 2, true),
        sampleRate: dv.getUint32(base + 4, true),
        bitsPerSample: dv.getUint16(base + 14, true),
      };
    } else if (id === 'data') {
      dataOff = off + 8;
      dataLen = Math.min(size, u8.length - dataOff);
    }
    off += 8 + size + (size % 2);
  }
  if (!fmt || dataOff < 0) throw new Error('WAV missing fmt/data chunk');
  const { format, channels, sampleRate, bitsPerSample } = fmt;
  const bytesPerSample = bitsPerSample / 8;
  const frames = Math.floor(dataLen / (bytesPerSample * channels));
  const mono64 = new Float64Array(frames);
  const readSample = (at) => {
    if (format === 3) { // IEEE float
      return bitsPerSample === 32 ? dv.getFloat32(at, true) : dv.getFloat64(at, true);
    }
    switch (bitsPerSample) {
      case 8: return (u8[at] - 128) / 128;
      case 16: return dv.getInt16(at, true) / 32768;
      case 24: {
        let v = u8[at] | (u8[at + 1] << 8) | (u8[at + 2] << 16);
        if (v & 0x800000) v -= 0x1000000;
        return v / 8388608;
      }
      case 32: return dv.getInt32(at, true) / 2147483648;
      default: throw new Error(`Unsupported WAV bit depth ${bitsPerSample}`);
    }
  };
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) {
      sum += readSample(dataOff + (f * channels + c) * bytesPerSample);
    }
    mono64[f] = sum / channels;
  }
  // Python casts the float64 mono mix to float32 before resampling.
  return { samples: Float32Array.from(mono64), sampleRate };
}

// --- Browser decoding fallback (mp3 / m4a / ogg ...) ------------------------
// Uses decodeAudioData. NOTE: the browser resamples to the context rate with
// its own high-quality resampler before we see the samples, so this path is
// not sample-identical to soundfile + linear interpolation — the difference
// is inherent to browser decoding and is inaudible to the model in practice.
// WAV input (above) is the exact path and is what the tests use.
export async function decodeWithWebAudio(arrayBuffer) {
  const AC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!AC) throw new Error('WebAudio unavailable');
  const ctx = new AC(1, 1, 44100);
  const audio = await ctx.decodeAudioData(arrayBuffer.slice(0));
  const frames = audio.length;
  const mono64 = new Float64Array(frames);
  const chans = [];
  for (let c = 0; c < audio.numberOfChannels; c++) chans.push(audio.getChannelData(c));
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    for (let c = 0; c < chans.length; c++) sum += chans[c][f];
    mono64[f] = sum / chans.length;
  }
  return { samples: Float32Array.from(mono64), sampleRate: audio.sampleRate };
}

export async function decodeAudioFile(arrayBuffer) {
  const u8 = new Uint8Array(arrayBuffer);
  const isWav = u8.length > 12 &&
    String.fromCharCode(u8[0], u8[1], u8[2], u8[3]) === 'RIFF' &&
    String.fromCharCode(u8[8], u8[9], u8[10], u8[11]) === 'WAVE';
  return isWav ? parseWav(arrayBuffer) : decodeWithWebAudio(arrayBuffer);
}

// --- Resample to 16 kHz (port of read_audio's linear interpolation) ---------
export function resampleTo16k(samples, rate) {
  if (rate === SAMPLE_RATE) return samples;
  const outLen = Math.floor((samples.length * SAMPLE_RATE) / rate);
  const out = new Float32Array(outLen);
  const ratio = rate / SAMPLE_RATE;
  const last = samples.length - 1;
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const low = Math.floor(pos);
    const frac = pos - low;
    const high = Math.min(low + 1, last);
    out[i] = samples[low] * (1 - frac) + samples[high] * frac;
  }
  return out;
}

// --- Chunking (port of transcribe.chunks) -----------------------------------
// Yields [start, end) pairs. Chunks are at most 160000 samples; a chunk that
// is not the last is shortened to the quietest 200 ms window (energy in
// float64) searched in the final 2 s region, never below 128000 samples
// into the chunk; a trailing remainder under 4000 samples is merged.
// Caveat: numpy sums energies with pairwise summation, this uses a plain
// loop — in a near-exact energy tie the split point can differ by one
// 320-sample step from Python's. It cannot change the transcript materially
// (the split lands in a quiet region either way) and is verified per-clip
// against the Python chunk bounds in the test harness.
export function* chunkBounds(samples) {
  const n = samples.length;
  let start = 0;
  while (start < n) {
    let end = Math.min(start + CHUNK, n);
    if (end < n) {
      const limit = end;
      let quietest = Infinity;
      let bestAt = limit - 32000;
      for (let at = limit - 32000; at <= limit - 3200; at += 320) {
        let energy = 0;
        for (let i = at; i < at + 3200; i++) {
          const v = samples[i];
          energy += v * v;
        }
        if (energy < quietest) {
          quietest = energy;
          bestAt = at;
        }
      }
      end = Math.max(start + 128000, bestAt + 1600);
    }
    if (n - end < 4000) end = n;
    yield [start, end];
    start = end;
  }
}

// --- Per-chunk normalisation (port of transcribe.normalize) -----------------
// Zero mean, unit RMS with the +1e-5 epsilon inside the sqrt, computed in
// float64 and returned as float32, exactly like the NumPy original.
export function normalizeChunk(samples, start, end) {
  const len = end - start;
  const values = new Float64Array(len);
  let mean = 0;
  for (let i = 0; i < len; i++) mean += samples[start + i];
  mean /= len;
  let sq = 0;
  for (let i = 0; i < len; i++) {
    values[i] = samples[start + i] - mean;
    sq += values[i] * values[i];
  }
  const denom = Math.sqrt(sq / len + 1e-5);
  const out = new Float32Array(len);
  for (let i = 0; i < len; i++) out[i] = values[i] / denom;
  return out;
}

// transcribe.py skips a chunk whose normalised samples are all ~zero.
export function isSilent(normalized) {
  for (let i = 0; i < normalized.length; i++) {
    if (Math.abs(normalized[i]) > 1e-5) return false;
  }
  return true;
}
