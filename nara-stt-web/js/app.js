// SPDX-License-Identifier: Apache-2.0
// «အသံ → စာ» standalone web test app — UI layer over the Nara SAR
// browser engine (js/sar-engine.js, unmodified engine logic).
//
// Real-work loading throughout: model download/cache-read reports real
// streamed bytes, recording draws the live mic level, transcription
// reports real per-segment progress from the engine's own chunk bounds.

import { SarEngine } from './sar-engine.js';
import {
  SAMPLE_RATE, chunkBounds, decodeAudioFile, resampleTo16k,
} from './sar-audio.js';

const HF = 'https://huggingface.co/YeeNyunn/nara-sar/resolve/main/';
const MODEL_FILES = [
  { key: 'sarJson', url: HF + 'sar.json', size: 185781, label: 'ဝေါဟာရ ဖိုင်' },
  { key: 'languageLm', url: HF + 'language.lm', size: 83704940, label: 'ဘာသာစကား model ဖိုင်' },
  { key: 'acousticOnnx', url: HF + 'onnx/acoustic.onnx', size: 365906429, label: 'အသံ model ဖိုင်' },
];
const TOTAL_BYTES = MODEL_FILES.reduce((a, f) => a + f.size, 0);
const CACHE_NAME = 'nara-sar-v1';
const MAX_RECORD_MS = 5 * 60 * 1000;
const SILENCE_PEAK = 0.0035;

const $ = (id) => document.getElementById(id);
const els = {
  modelState: $('modelState'), dlWrap: $('dlWrap'), dlBar: $('dlBar'),
  dlFile: $('dlFile'), dlNums: $('dlNums'), retryBtn: $('retryBtn'),
  modelReady: $('modelReady'), wipeBtn: $('wipeBtn'),
  micBtn: $('micBtn'), micIcon: $('micIcon'), stopIcon: $('stopIcon'),
  wave: $('wave'), recTime: $('recTime'), recHint: $('recHint'),
  fileInput: $('fileInput'), fileName: $('fileName'), errBox: $('errBox'),
  stagePanel: $('stagePanel'), stBar: $('stBar'), stLabel: $('stLabel'),
  stNums: $('stNums'), chunkInfo: $('chunkInfo'),
  result: $('result'), resultMeta: $('resultMeta'), copyBtn: $('copyBtn'),
};

const fmtMB = (b) => (b / 1e6).toFixed(1) + ' MB';
const fmtClock = (ms) => {
  const s = Math.floor(ms / 1000);
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
};

function showError(msg) {
  els.errBox.textContent = msg;
  els.errBox.hidden = false;
}
function hideError() { els.errBox.hidden = true; }

// ---------------------------------------------------------------------------
// Waveform canvas: idle line, live mic level, busy activity animation.
// ---------------------------------------------------------------------------
const wctx = els.wave.getContext('2d');
let waveMode = 'idle'; // 'idle' | 'live' | 'busy'
let liveAnalyser = null;
let waveRaf = 0;
let busyT0 = 0;

function drawWaveFrame(now) {
  const W = els.wave.width;
  const H = els.wave.height;
  const mid = H / 2;
  wctx.clearRect(0, 0, W, H);
  const bars = 48;
  const bw = W / bars;
  let heights;
  if (waveMode === 'live' && liveAnalyser) {
    const data = new Uint8Array(liveAnalyser.fftSize);
    liveAnalyser.getByteTimeDomainData(data);
    heights = new Array(bars);
    const step = Math.floor(data.length / bars);
    for (let i = 0; i < bars; i++) {
      let peak = 0;
      for (let j = 0; j < step; j++) {
        const v = Math.abs(data[i * step + j] - 128) / 128;
        if (v > peak) peak = v;
      }
      heights[i] = Math.max(0.04, Math.min(1, peak * 1.6));
    }
  } else if (waveMode === 'busy') {
    const t = (now - busyT0) / 1000;
    heights = new Array(bars);
    for (let i = 0; i < bars; i++) {
      heights[i] = 0.14 + 0.11 * (1 + Math.sin(t * 2.6 + i * 0.55)) / 2
        + 0.08 * (1 + Math.sin(t * 4.3 + i * 1.7)) / 2;
    }
  } else {
    heights = new Array(bars).fill(0.035);
  }
  const grad = wctx.createLinearGradient(0, 0, 0, H);
  grad.addColorStop(0, '#eec96a');
  grad.addColorStop(1, '#c1922f');
  wctx.fillStyle = grad;
  for (let i = 0; i < bars; i++) {
    const h = heights[i] * (H - 16);
    const x = i * bw + bw * 0.22;
    const w = bw * 0.56;
    wctx.beginPath();
    wctx.roundRect(x, mid - h / 2, w, h, w / 2);
    wctx.fill();
  }
  if (waveMode !== 'idle') {
    waveRaf = requestAnimationFrame(drawWaveFrame);
  }
}
function setWave(mode, analyser = null) {
  waveMode = mode;
  liveAnalyser = analyser;
  if (mode === 'busy') busyT0 = performance.now();
  cancelAnimationFrame(waveRaf);
  waveRaf = requestAnimationFrame(drawWaveFrame);
}

// ---------------------------------------------------------------------------
// Model download / cache, with real byte progress.
// ---------------------------------------------------------------------------
const engine = new SarEngine();
let engineReady = false;

async function readStreamed(resp, onBytes) {
  if (!resp.body) return resp.arrayBuffer();
  const reader = resp.body.getReader();
  const parts = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    got += value.length;
    onBytes(got);
  }
  const buf = new Uint8Array(got);
  let at = 0;
  for (const p of parts) { buf.set(p, at); at += p.length; }
  return buf.buffer;
}

async function loadModel() {
  els.retryBtn.hidden = true;
  els.modelReady.hidden = true;
  els.dlWrap.hidden = false;
  els.modelState.textContent = 'ဒေါင်းလုဒ် လုပ်နေတယ်';
  let cache = null;
  try { cache = await caches.open(CACHE_NAME); } catch { cache = null; }
  const buffers = {};
  let base = 0;
  const report = (file, got, fromCache) => {
    const all = base + got;
    const pct = Math.min(100, Math.floor((all / TOTAL_BYTES) * 100));
    els.dlBar.style.width = pct + '%';
    els.dlNums.textContent = `${fmtMB(all)} / ${fmtMB(TOTAL_BYTES)} · ${pct}%`;
    els.dlFile.textContent = fromCache
      ? `${file.label} ကို ဖုန်းထဲက ဖတ်နေတယ်`
      : `${file.label} ဒေါင်းလုဒ် လုပ်နေတယ်`;
  };
  try {
    for (const file of MODEL_FILES) {
      let buf = null;
      if (cache) {
        const hit = await cache.match(file.url);
        if (hit) buf = await readStreamed(hit, (g) => report(file, g, true));
      }
      if (!buf) {
        const resp = await fetch(file.url);
        if (!resp.ok) throw new Error(`model ဖိုင် ဒေါင်းလုဒ် မရပါ (HTTP ${resp.status})`);
        buf = await readStreamed(resp, (g) => report(file, g, false));
        if (cache) {
          try {
            await cache.put(file.url, new Response(buf.slice(0), {
              headers: { 'Content-Type': 'application/octet-stream' },
            }));
          } catch { /* cache full/blocked: the in-memory buffer still works */ }
        }
      }
      buffers[file.key] = buf;
      base += file.size;
      report(file, file.size, false);
    }
    els.dlFile.textContent = 'model ကို ပြင်ဆင်နေတယ်';
    els.modelState.textContent = 'ပြင်ဆင်နေတယ်';
    await engine.load(
      {
        sarJson: MODEL_FILES[0].url,
        languageLm: MODEL_FILES[1].url,
        acousticOnnx: MODEL_FILES[2].url,
      },
      { buffers },
    );
  } catch (err) {
    els.modelState.textContent = 'မရပါ';
    els.dlFile.textContent = 'model ဒေါင်းလုဒ် မအောင်မြင်ပါ — အင်တာနက် စစ်ပြီး ပြန်စမ်းပါ';
    els.retryBtn.hidden = false;
    return;
  }
  engineReady = true;
  els.modelState.textContent = 'အဆင်သင့်';
  els.dlWrap.hidden = true;
  els.modelReady.hidden = false;
  els.micBtn.disabled = false;
  els.fileInput.disabled = false;
  els.recHint.textContent = 'ခလုတ်ကို နှိပ်ပြီး စကားပြောပါ';
}

els.retryBtn.addEventListener('click', () => loadModel());
els.wipeBtn.addEventListener('click', async () => {
  try { await caches.delete(CACHE_NAME); } catch { /* ignore */ }
  location.reload();
});

// ---------------------------------------------------------------------------
// Recording: getUserMedia + MediaRecorder, live level on the waveline.
// ---------------------------------------------------------------------------
let rec = null;

async function startRecording() {
  hideError();
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showError('ဒီ browser မှာ mic သွင်းလို့ မရပါ — Chrome browser နဲ့ စမ်းကြည့်ပါ');
    return;
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (err) {
    if (err && (err.name === 'NotAllowedError' || err.name === 'SecurityError')) {
      showError('Mic ခွင့်ပြုချက် မရပါ — browser ရဲ့ site setting မှာ Microphone ကို Allow လုပ်ပေးပါ');
    } else if (err && err.name === 'NotFoundError') {
      showError('Mic မတွေ့ပါ — mic ပါတဲ့ နားကြပ် တပ်ပြီး ပြန်စမ်းပါ');
    } else {
      showError('Mic ဖွင့်လို့ မရပါ — နောက်တစ်ခါ ပြန်စမ်းကြည့်ပါ');
    }
    return;
  }
  const AC = window.AudioContext || window.webkitAudioContext;
  const actx = new AC();
  if (actx.state === 'suspended') { try { await actx.resume(); } catch { /* ignore */ } }
  const analyser = actx.createAnalyser();
  analyser.fftSize = 1024;
  actx.createMediaStreamSource(stream).connect(analyser);

  const mr = new MediaRecorder(stream);
  const chunks = [];
  mr.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
  mr.onstop = async () => {
    const type = mr.mimeType || 'audio/webm';
    cleanupRecording();
    const blob = new Blob(chunks, { type });
    await processAudio(blob, true);
  };
  mr.start(250);
  const startedAt = performance.now();
  const timer = setInterval(() => {
    const elapsed = performance.now() - startedAt;
    els.recTime.textContent = fmtClock(elapsed);
    if (elapsed >= MAX_RECORD_MS) stopRecording();
  }, 250);
  rec = { stream, actx, mr, timer };
  els.micBtn.classList.add('recording');
  els.micBtn.setAttribute('aria-label', 'သွင်းနေတယ်၊ ရပ်ရန် နှိပ်ပါ');
  els.micIcon.hidden = true;
  els.stopIcon.hidden = false;
  els.recHint.textContent = 'သွင်းနေတယ် — ရပ်ဖို့ နောက်တစ်ခါ နှိပ်ပါ';
  els.fileInput.disabled = true;
  setWave('live', analyser);
}

function cleanupRecording() {
  if (!rec) return;
  clearInterval(rec.timer);
  for (const t of rec.stream.getTracks()) t.stop();
  rec.actx.close().catch(() => {});
  rec = null;
  els.micBtn.classList.remove('recording');
  els.micBtn.setAttribute('aria-label', 'အသံသွင်းရန် နှိပ်ပါ');
  els.micIcon.hidden = false;
  els.stopIcon.hidden = true;
  els.recTime.textContent = '0:00';
  els.recHint.textContent = 'ခလုတ်ကို နှိပ်ပြီး စကားပြောပါ';
  els.fileInput.disabled = !engineReady;
  setWave('idle');
}

function stopRecording() {
  if (rec && rec.mr.state !== 'inactive') rec.mr.stop();
}

els.micBtn.addEventListener('click', () => {
  if (busy) return;
  if (rec) stopRecording();
  else startRecording();
});

// ---------------------------------------------------------------------------
// Transcription pipeline with staged, real progress.
// ---------------------------------------------------------------------------
let busy = false;

function setStage(n, doneAll = false) {
  for (const li of els.stagePanel.querySelectorAll('.stages li')) {
    const s = Number(li.dataset.stage);
    li.classList.toggle('active', !doneAll && s === n);
    li.classList.toggle('done', doneAll || s < n);
  }
}

function audioPeak(samples) {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const a = Math.abs(samples[i]);
    if (a > peak) peak = a;
  }
  return peak;
}

// Splits with the engine's own chunkBounds and transcribes segment by
// segment (identical per-chunk processing to transcribeSamples), so the
// UI can paint real progress between segments.
async function transcribeWithProgress(samples16k, onProgress) {
  const bounds = [...chunkBounds(samples16k)];
  const parts = [];
  let inferMs = 0;
  let decodeMs = 0;
  for (let i = 0; i < bounds.length; i++) {
    const [start, end] = bounds[i];
    const r = await engine.transcribeSamples(samples16k.subarray(start, end));
    if (r.text) parts.push(r.text);
    inferMs += r.inferMs;
    decodeMs += r.decodeMs;
    onProgress({ done: i + 1, total: bounds.length, upto: end, all: samples16k.length });
    await new Promise((res) => setTimeout(res, 30));
  }
  return { text: parts.join(' '), inferMs, decodeMs, segments: bounds.length };
}

async function processAudio(blob, fromMic) {
  if (busy || !engineReady) return;
  busy = true;
  hideError();
  els.micBtn.disabled = true;
  els.fileInput.disabled = true;
  els.stagePanel.hidden = false;
  els.stBar.style.width = '0%';
  els.stNums.textContent = '';
  els.chunkInfo.textContent = '';
  setStage(1);
  els.stLabel.textContent = 'အသံဖိုင်ကို ဖတ်နေတယ်';
  try {
    const buf = await blob.arrayBuffer();
    const decoded = await decodeAudioFile(buf);
    const samples16k = resampleTo16k(decoded.samples, decoded.sampleRate);
    const seconds = samples16k.length / SAMPLE_RATE;
    if (!(seconds >= 0.25 && seconds <= 1800)) {
      throw new Error(seconds < 0.25
        ? 'အသံက တိုလွန်းတယ် — 0.25 စက္ကန့်ထက် ရှည်အောင် ပြောပါ'
        : 'အသံက ရှည်လွန်းတယ် — 30 မိနစ်အောက် ဖိုင်ပဲ ရတယ်');
    }
    if (audioPeak(samples16k) < SILENCE_PEAK) {
      showError(fromMic
        ? 'အသံ မဝင်ပါ — mic ကို စစ်ပြီး ပြန်ပြောပါ'
        : 'ရွေးထားတဲ့ file ထဲမှာ အသံ မကြားရပါ — တခြား file ပြန်ရွေးပါ');
      els.stagePanel.hidden = true;
      return;
    }
    setStage(2);
    els.stLabel.textContent = 'အသံကို စာသား ပြောင်းနေတယ်';
    setWave('busy');
    const t0 = performance.now();
    const r = await transcribeWithProgress(samples16k, ({ done, total, upto, all }) => {
      const pct = Math.round((upto / all) * 100);
      els.stBar.style.width = pct + '%';
      els.stNums.textContent = `${pct}%`;
      els.chunkInfo.textContent = total > 1 ? `အပိုင်း ${done}/${total}` : '';
    });
    setStage(3);
    els.stLabel.textContent = 'ရလဒ် စာသားကို စီစဉ်နေတယ်';
    els.stNums.textContent = '100%';
    setWave('idle');
    await new Promise((res) => setTimeout(res, 60));
    const totalSecs = ((performance.now() - t0) / 1000).toFixed(1);
    els.result.value = r.text;
    els.copyBtn.disabled = !r.text;
    if (r.text) {
      els.resultMeta.textContent =
        `အသံ ${seconds.toFixed(1)} စက္ကန့် · အပိုင်း ${r.segments} ပိုင်း · ပြောင်းချိန် ${totalSecs} စက္ကန့်`;
      setStage(0, true);
      els.stLabel.textContent = 'ပြီးပါပြီ';
    } else {
      els.resultMeta.textContent = '';
      els.stagePanel.hidden = true;
      showError('စာသား မထွက်လာပါ — အသံကို ကျယ်ကျယ် ရှင်းရှင်း ပြန်ပြောကြည့်ပါ');
    }
  } catch (err) {
    setWave('idle');
    els.stagePanel.hidden = true;
    const msg = err && err.message ? err.message : String(err);
    showError(msg.startsWith('အသံ') || msg.startsWith('ရွေးထားတဲ့')
      ? msg
      : 'ပြောင်းလို့ မရပါ — နောက်တစ်ခါ ပြန်စမ်းကြည့်ပါ');
  } finally {
    busy = false;
    els.micBtn.disabled = !engineReady;
    els.fileInput.disabled = !engineReady;
  }
}

els.fileInput.addEventListener('change', async () => {
  const file = els.fileInput.files && els.fileInput.files[0];
  els.fileInput.value = '';
  if (!file) return;
  els.fileName.textContent = file.name;
  await processAudio(file, false);
});

// ---------------------------------------------------------------------------
// Copy result.
// ---------------------------------------------------------------------------
els.copyBtn.addEventListener('click', async () => {
  const text = els.result.value;
  if (!text) return;
  let ok = false;
  try {
    await navigator.clipboard.writeText(text);
    ok = true;
  } catch {
    els.result.select();
    try { ok = document.execCommand('copy'); } catch { ok = false; }
  }
  if (ok) {
    const old = els.copyBtn.textContent;
    els.copyBtn.textContent = 'ကူးပြီးပြီ';
    setTimeout(() => { els.copyBtn.textContent = old; }, 2000);
  }
});
els.result.addEventListener('input', () => {
  els.copyBtn.disabled = !els.result.value;
});

// ---------------------------------------------------------------------------
setWave('idle');
loadModel();
