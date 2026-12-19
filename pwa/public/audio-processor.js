/**
 * AudioWorkletProcessor that downsamples from native AudioContext sampleRate
 * (typically 48000 Hz or 44100 Hz on Windows) down to 16000 Hz Int16 Linear16 PCM
 * in 80ms chunks (1280 samples = 2560 bytes) per Deepgram Flux /v2/listen spec.
 */
class Linear16PcmProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetRate = 16000;
    this.targetSamples = 1280; // 80ms at 16kHz (Deepgram Flux optimal chunk size)
    this.outBuffer = new Int16Array(this.targetSamples);
    this.outOffset = 0;
    this.phase = 0;
    this.prevSample = 0;
    this.framesSent = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0]) return true;

    // Mix down to mono if tab audio is stereo
    const left = input[0];
    const right = input.length > 1 && input[1] ? input[1] : null;
    const ratio = sampleRate / this.targetRate;

    if (ratio <= 1.01) {
      // Already 16kHz
      for (let i = 0; i < left.length; i++) {
        const s = right ? (left[i] + right[i]) * 0.5 : left[i];
        const clamped = Math.max(-1, Math.min(1, s));
        this.outBuffer[this.outOffset++] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
        if (this.outOffset >= this.targetSamples) {
          this.flush();
        }
      }
      return true;
    }

    // Linear resampling from native rate (e.g. 48000Hz) -> 16000Hz
    let pos = this.phase;
    while (pos < left.length) {
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = idx === 0 ? this.prevSample : (right ? (left[idx - 1] + right[idx - 1]) * 0.5 : left[idx - 1]);
      const s1 = right ? (left[idx] + right[idx]) * 0.5 : left[idx];
      const interp = s0 + (s1 - s0) * frac;
      const clamped = Math.max(-1, Math.min(1, interp));
      this.outBuffer[this.outOffset++] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;

      if (this.outOffset >= this.targetSamples) {
        this.flush();
      }
      pos += ratio;
    }

    this.phase = pos - left.length;
    const lastIdx = left.length - 1;
    this.prevSample = right ? (left[lastIdx] + right[lastIdx]) * 0.5 : left[lastIdx];
    return true;
  }

  flush() {
    const copy = this.outBuffer.slice(0);
    this.port.postMessage(copy.buffer, [copy.buffer]);
    this.outOffset = 0;
    this.framesSent += 1;
  }
}

registerProcessor('linear16-pcm-processor', Linear16PcmProcessor);
