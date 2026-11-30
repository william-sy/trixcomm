// Evens out the voice (noiseSuppression.ts "level my voice"): a slow automatic gain that brings
// speech to about the same loudness whoever speaks and however far from the microphone, so others
// don't have to turn you up (or down). It only adapts while you speak: in pauses it holds, so it
// never turns room noise up. After noise suppression, before the limiter.
// Plain JavaScript without imports: loaded as is with addModule.

/** Speech is brought to this RMS (about -20 dBFS, where calls usually sit). */
const TARGET = 0.1;
/** Quieter than this (about -46 dBFS) counts as a pause. */
const GATE = 0.005;
/** The gain stays within these. */
const MIN_GAIN = 0.3;
const MAX_GAIN = 10; // (processorOptions.maxGain: less for other people's sound)
/** How fast the speech level follows: up quickly (loud starts), down slowly (seconds). */
const RISE = 0.5; // per block of 128 samples, when louder: ~0.1 s
const FALL = 0.004; // when quieter: ~3 s

class LevelProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.maxGain = (options && options.processorOptions && options.processorOptions.maxGain) || MAX_GAIN;
    this.speech = TARGET; // the speech level heard so far
    this.gain = 1;
  }

  process(inputs, outputs) {
    const input = inputs[0] && inputs[0][0];
    const output = outputs[0] && outputs[0][0];
    if (!output) return true;
    if (!input) { output.fill(0); return true; }
    let sum = 0;
    for (let i = 0; i < input.length; i++) sum += input[i] * input[i];
    const rms = Math.sqrt(sum / input.length);
    if (rms > GATE) this.speech += (rms - this.speech) * (rms > this.speech ? RISE : FALL);
    const want = Math.min(this.maxGain, Math.max(MIN_GAIN, TARGET / Math.max(this.speech, 1e-4)));
    // Glides to the new gain over the block: no clicks.
    const from = this.gain;
    const step = (want - from) / input.length;
    for (let i = 0; i < input.length; i++) output[i] = input[i] * (from + step * (i + 1));
    this.gain = want;
    return true;
  }
}

registerProcessor("trix-level", LevelProcessor);
