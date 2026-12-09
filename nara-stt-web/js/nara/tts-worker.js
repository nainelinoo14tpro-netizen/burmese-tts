// Web Worker wrapper around engine.js — keeps the 190 MB model inference
// off the UI thread.
import { createEngine } from './engine.js';

const engine = createEngine();
let nextId = 1;
const pending = new Map();

self.onmessage = async (ev) => {
  const msg = ev.data;
  try {
    if (msg.type === 'load') {
      await engine.loadVoice(msg.voice, msg.meta, msg.encoderBuf, msg.decoderBuf);
      self.postMessage({ type: 'loaded', voice: msg.voice, id: msg.id });
    } else if (msg.type === 'unload') {
      engine.unloadVoice(msg.voice);
      self.postMessage({ type: 'loaded', voice: msg.voice, id: msg.id });
    } else if (msg.type === 'synth') {
      const audio = await engine.synthesize(msg.voice, msg.pieces, (done, total) => {
        self.postMessage({ type: 'progress', id: msg.id, done, total });
      }, msg.speed);
      self.postMessage({ type: 'done', id: msg.id, audio }, [audio.buffer]);
    }
  } catch (err) {
    self.postMessage({ type: 'error', id: msg.id, message: String(err && err.message || err) });
  }
};
