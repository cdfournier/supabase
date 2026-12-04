import assert from "node:assert/strict";
import test from "node:test";
import { estimateTempo, type AudioFrame } from "../lib/tools/music-analysis.ts";

const framesPerSecond = 22050 / 512;

function sampleFrames(fluxAt: (frame: number) => number, rms = -18): AudioFrame[] {
  return Array.from({ length: Math.floor(18 * framesPerSecond) }, (_, frame) => ({
    time: frame / framesPerSecond,
    brightness: 800,
    flux: fluxAt(frame),
    rms
  }));
}

test("estimates a 120 BPM pulse that falls between FFT frames", () => {
  const clicks = new Set(Array.from({ length: 36 }, (_, beat) => Math.round(beat * framesPerSecond / 2)));
  const tempo = estimateTempo(sampleFrames((frame) => clicks.has(frame) ? 1 : 0));
  assert(tempo && Math.abs(tempo.bpm - 120) <= 2);
});

test("leaves tempo undetermined for silence, steady spectra, and short excerpts", () => {
  assert.equal(estimateTempo(sampleFrames((frame) => Number(frame % 22 === 0), -Infinity)), null);
  assert.equal(estimateTempo(sampleFrames(() => 0.03)), null);
  assert.equal(estimateTempo(sampleFrames(() => 0.03).slice(0, 50)), null);
  assert.equal(estimateTempo([]), null);
});
