import assert from "node:assert/strict";
import test from "node:test";
import { MAX_LRC_BYTES, readLrc, whisperCues } from "../lib/tools/media-transcript-cues.ts";

test("transcript segments use source timestamps after seeking and end at the window boundary", () => {
  const output = whisperCues({ transcription: [
    { offsets: { from: 0, to: 400 }, text: "[Music]" },
    { offsets: { from: 1900, to: 4060 }, text: " The red lantern. " },
    { offsets: { from: 9200, to: 11000 }, text: "The window." },
    { offsets: { from: 11000, to: 12500 }, text: "Outside the window." }
  ] }, 12, 22);
  assert.deepEqual(output.cues, [
    { start_seconds: 13.9, end_seconds: 16.06, text: "The red lantern." },
    { start_seconds: 21.2, end_seconds: 22, text: "The window." }
  ]);
});

test("timed lyrics apply offsets, honor repeat markers, and stop at blank cues", () => {
  const lyrics = Buffer.from([
    "\uFEFF[ti:Fixture]",
    "[offset:+500]",
    "[00:05.25][00:12.400]<00:05.25> Café & lake",
    "[00:08.50]",
    "[00:14.000]",
    "[00:50.000]Outside the window"
  ].join("\r\n"));
  assert.deepEqual(readLrc(lyrics, 6, 13).cues, [
    { start_seconds: 6, end_seconds: 8, text: "Café & lake" },
    { start_seconds: 11.9, end_seconds: 13, text: "Café & lake" }
  ]);
  assert.deepEqual(readLrc(lyrics, 8, 11).cues, []);
});

test("rejects malformed or oversized lyrics and bounds the returned words", () => {
  assert.throws(() => readLrc(Buffer.from([0xff]), 0, 10), /UTF-8/);
  assert.throws(() => readLrc(Buffer.alloc(MAX_LRC_BYTES + 1), 0, 10), /64 KiB/);
  assert.throws(() => readLrc(Buffer.from("These lines have no time markers."), 0, 10), /no timestamped/);
  const output = readLrc(Buffer.from(`[00:00.000]${"a".repeat(1000)}`), 0, 10);
  assert.equal(output.cues[0].text.length, 320);
  assert.equal(output.truncated, true);
});
