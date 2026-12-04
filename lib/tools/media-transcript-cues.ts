export const MAX_LRC_BYTES = 64 * 1024;

export type TranscriptCue = {
  start_seconds: number;
  end_seconds: number;
  text: string;
};

export function whisperCues(document: { transcription?: unknown }, start: number, end: number) {
  if (!Array.isArray(document.transcription)) {
    throw new Error("Whisper returned an invalid transcript.");
  }
  const cues = document.transcription.flatMap((segment) => {
    const from = segment?.offsets?.from;
    const to = segment?.offsets?.to;
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || typeof segment?.text !== "string") {
      return [];
    }
    const text = segment.text.trim();
    if (!text || /^(?:\[[^\]]*\]|\([^)]*\)|[♪♫\s]+)$/.test(text)) return [];
    return [{ start_seconds: start + from / 1000, end_seconds: start + to / 1000, text }];
  });
  return windowCues(cues, start, end);
}

export function readLrc(bytes: Uint8Array, start: number, end: number) {
  if (bytes.byteLength > MAX_LRC_BYTES) throw new Error("Timed lyrics can be at most 64 KiB.");
  let source: string;
  try {
    if (bytes.includes(0)) throw new Error("Null byte");
    source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("Timed lyrics must be a UTF-8 .lrc file.");
  }
  const offset = Number(/^\s*\[offset:\s*([+-]?\d{1,9})\s*\]/im.exec(source)?.[1] ?? 0) / 1000;
  const entries = new Map<number, string[]>();

  for (const line of source.split(/\r?\n/)) {
    const trimmed = line.trim();
    const prefix = /^(?:\[\d{1,3}:[0-5]\d(?:\.\d{1,3})?\])+/.exec(trimmed)?.[0];
    if (!prefix) continue;
    const lyric = trimmed.slice(prefix.length).replace(/<\d{1,3}:[0-5]\d(?:\.\d{1,3})?>/g, "").trim();
    for (const [, minutes, seconds] of prefix.matchAll(/\[(\d{1,3}):([0-5]\d(?:\.\d{1,3})?)\]/g)) {
      const time = Number(minutes) * 60 + Number(seconds) - offset;
      const lines = entries.get(time) ?? [];
      if (lyric && !lines.includes(lyric)) lines.push(lyric);
      entries.set(time, lines);
    }
  }
  const ordered = Array.from(entries).sort(([left], [right]) => left - right);
  if (!ordered.some(([, lines]) => lines.length > 0)) {
    throw new Error("The .lrc file has no timestamped lyric lines.");
  }
  return windowCues(ordered.map(([time, lines], index) => ({
    start_seconds: time,
    end_seconds: ordered[index + 1]?.[0] ?? end,
    text: lines.join(" / ")
  })), start, end);
}

function windowCues(cues: TranscriptCue[], start: number, end: number) {
  const result: TranscriptCue[] = [];
  let remaining = 5000;
  let truncated = false;
  for (const cue of cues) {
    const from = rounded(Math.max(start, cue.start_seconds));
    const to = rounded(Math.min(end, cue.end_seconds));
    if (!cue.text || to <= from) continue;
    const limit = Math.min(remaining, 320);
    if (!limit || result.length === 80) {
      truncated = true;
      break;
    }
    truncated ||= cue.text.length > limit;
    const text = cue.text.length > limit ? `${cue.text.slice(0, limit - 1).toWellFormed()}…` : cue.text;
    remaining -= text.length;
    result.push({ start_seconds: from, end_seconds: to, text });
  }
  return { cues: result, truncated };
}

function rounded(seconds: number) {
  return Number(seconds.toFixed(3));
}
