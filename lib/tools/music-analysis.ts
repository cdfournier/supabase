export type AudioFrame = {
  time: number;
  brightness: number;
  flux: number;
  rms: number;
};

export type MusicInterval = {
  start_seconds: number;
  end_seconds: number;
  level_dbfs: number | null;
  brightness_hz: number | null;
  spectral_change: number;
};

const INTERVAL_SECONDS = 2;
const SILENCE_DBFS = -65;
const MIN_PERIODICITY = 0.7;
const SMOOTHING_WEIGHTS = [1, 2, 3, 2, 1];

export function readAudioFrames(metadata: string, duration: number): AudioFrame[] {
  return metadata.split(/^frame:\s*\d+/m).slice(1).flatMap((frame) => {
    const time = Number(/\bpts_time:(\S+)/.exec(frame)?.[1]);
    const brightness = Number(/\blavfi\.aspectralstats\.1\.centroid=(\S+)/.exec(frame)?.[1]);
    const flux = Number(/\blavfi\.aspectralstats\.1\.flux=(\S+)/.exec(frame)?.[1]);
    const level = /\blavfi\.astats\.Overall\.RMS_level=(\S+)/.exec(frame)?.[1];
    const rms = level === "-inf" ? -Infinity : Number(level);
    if (time < 0 || time >= duration || ![time, brightness, flux].every(Number.isFinite) ||
        !(rms === -Infinity || Number.isFinite(rms))) {
      return [];
    }
    return [{ time, brightness, flux, rms }];
  });
}

export function summarizeMusic(frames: AudioFrame[], start: number, end: number): MusicInterval[] {
  const buckets = Array.from({ length: Math.ceil((end - start) / INTERVAL_SECONDS) }, () => [] as AudioFrame[]);
  for (const frame of frames) {
    buckets[Math.floor(frame.time / INTERVAL_SECONDS)].push(frame);
  }
  return buckets.map((bucket, index) => {
    const from = start + index * INTERVAL_SECONDS;
    const power = average(bucket.map((frame) => 10 ** (frame.rms / 10)));
    const audible = bucket.filter((frame) => frame.rms >= SILENCE_DBFS);
    return {
      start_seconds: from,
      end_seconds: Math.min(from + INTERVAL_SECONDS, end),
      level_dbfs: power > 0 ? Math.round(10 * Math.log10(power) * 10) / 10 : null,
      brightness_hz: audible.length ? Math.round(median(audible.map((frame) => frame.brightness))) : null,
      spectral_change: Number(average(audible.map((frame) => frame.flux)).toPrecision(4))
    };
  });
}

export function estimateTempo(frames: AudioFrame[]) {
  if (frames.length < 2) {
    return null;
  }
  const span = frames[frames.length - 1].time - frames[0].time;
  if (span < 8) {
    return null;
  }
  const sampleRate = (frames.length - 1) / span;
  // Normalized spectral-change correlation detects a pulse without requiring a tempo label.
  const flux = frames.map((frame) => frame.rms >= SILENCE_DBFS ? frame.flux : 0);
  const floor = median(flux);
  const novelty = flux.map((value) => Math.max(0, value - floor));
  // Smooth across adjacent FFT hops so a pulse between frames can still align.
  const smoothed = novelty.map((_, i) => SMOOTHING_WEIGHTS.reduce((sum, weight, offset) =>
    sum + weight * (novelty[i + offset - 2] ?? 0), 0) / 9);
  const noveltyMean = average(smoothed);
  const centered = smoothed.map((value) => value - noveltyMean);
  const peak = Math.max(...smoothed);
  if (peak < 0.001 || Math.sqrt(average(centered.map((value) => value ** 2))) < peak * 0.025) {
    return null;
  }

  const minLag = Math.ceil(sampleRate * 60 / 205);
  const maxLag = Math.floor(sampleRate * 60 / 55);
  const middle = Math.floor(centered.length / 2);
  const first = centered.slice(0, middle);
  const last = centered.slice(middle);
  const correlations = Array.from({ length: maxLag + 2 }, (_, lag) => correlation(centered, lag));
  const peaks = correlations.slice(minLag, maxLag + 1).map((score, index) => ({ lag: minLag + index, score }))
    .filter(({ lag, score }) => score >= MIN_PERIODICITY && score >= correlations[lag - 1] &&
      score >= correlations[lag + 1] && correlation(first, lag) >= 0.35 && correlation(last, lag) >= 0.35)
    .map(({ lag, score }) => {
      const before = correlations[lag - 1];
      const after = correlations[lag + 1];
      const curvature = before - 2 * score + after;
      const adjustment = curvature < 0 ? (before - after) / (2 * curvature) : 0;
      return { period: lag + adjustment, score };
    })
    .sort((a, b) => b.score - a.score);
  const strongest = peaks[0];
  if (!strongest) {
    return null;
  }
  const selected = peaks.reduce((shortest, candidate) => {
    const multiple = Math.round(strongest.period / candidate.period);
    const harmonic = multiple >= 2 && Math.abs(candidate.period * multiple - strongest.period) <= 1;
    return harmonic && candidate.score >= strongest.score * 0.85 && candidate.period < shortest.period
      ? candidate
      : shortest;
  }, strongest);
  const bpm = 60 * sampleRate / selected.period;
  return { bpm: Math.round(bpm), periodicity: Number(selected.score.toFixed(2)) };
}

function correlation(samples: number[], lag: number) {
  let shared = 0;
  let left = 0;
  let right = 0;
  for (let i = lag; i < samples.length; i++) {
    const earlier = samples[i - lag];
    const current = samples[i];
    shared += earlier * current;
    left += earlier ** 2;
    right += current ** 2;
  }
  return left && right ? shared / Math.sqrt(left * right) : 0;
}

function average(values: number[]) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}

function median(values: number[]) {
  const ordered = values.toSorted((a, b) => a - b);
  const middle = Math.floor(ordered.length / 2);
  return (ordered[middle] + ordered[Math.floor((ordered.length - 1) / 2)]) / 2;
}
