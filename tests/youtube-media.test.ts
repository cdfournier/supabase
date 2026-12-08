import assert from "node:assert/strict";
import test from "node:test";
import { analyzeYouTubeMedia } from "../lib/tools/youtube-media.ts";

const watchUrl = "https://www.youtube.com/watch?v=oYEgdZ3iEKA";

test("YouTube analysis sends a canonical URL and validates timestamps on the original timeline", async (t) => {
  const originalKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test-key";
  t.after(() => {
    if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = originalKey;
  });

  const fetchMock = t.mock.method(globalThis, "fetch", async (target: string, init: RequestInit) => {
    assert.equal(target, "https://generativelanguage.googleapis.com/v1beta/interactions");
    assert.equal(init.redirect, "error");
    const request = JSON.parse(String(init.body));
    assert.equal(request.store, false);
    assert.deepEqual(request.input[0], {
      type: "video",
      uri: watchUrl,
      processing: { type: "static", start_offset: "52s", end_offset: "68s" }
    });
    return Response.json({
      status: "completed",
      steps: [{
        type: "model_output",
        content: [{
          type: "text",
          text: JSON.stringify({
            summary: "Two objects fall.",
            visual_cues: [
              { time: "01:02.75", text: "The objects fall." },
              { time: "01:20", text: "Outside the window." },
              { time: "00:10", text: "Wrong time origin." }
            ],
            audio_cues: [],
            speech_cues: [{ time: "00:56", text: "I’ll drop the two of them here." }]
          })
        }]
      }]
    });
  });

  const result = JSON.parse(await analyzeYouTubeMedia({
    url: "https://youtu.be/oYEgdZ3iEKA?si=tracking&t=55",
    start_seconds: 52,
    end_seconds: 68
  }));
  assert.equal(fetchMock.mock.callCount(), 1);
  assert.equal(result.source.url, watchUrl);
  assert.deepEqual(result.visual_cues, [{ timestamp_seconds: 62.75, text: "The objects fall." }]);
  assert.deepEqual(result.speech_cues, [{ timestamp_seconds: 56, text: "I’ll drop the two of them here." }]);
  assert.deepEqual(result.audio_cues, []);
});

test("unsupported URLs and out-of-bounds windows are rejected before contacting Gemini", async (t) => {
  const fetchMock = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Unexpected network request");
  });
  for (const url of [
    "https://youtube.com.example.org/watch?v=oYEgdZ3iEKA",
    "https://www.youtube.com/playlist?list=PLabc",
    "https://www.youtube.com/watch?v=oYEgdZ3iEKA&v=oYEgdZ3iEKA",
    "https://www.youtube.com/watch?v=bad",
    "http://youtu.be/oYEgdZ3iEKA",
    "https://user:password@youtu.be/oYEgdZ3iEKA"
  ]) {
    await assert.rejects(analyzeYouTubeMedia({ url }), /HTTPS/);
  }
  await assert.rejects(analyzeYouTubeMedia({ url: watchUrl, start_seconds: -1 }), /start_seconds/);
  await assert.rejects(analyzeYouTubeMedia({ url: watchUrl, end_seconds: 121 }), /120 seconds/);
  await assert.rejects(analyzeYouTubeMedia({ url: watchUrl, start_seconds: 10, end_seconds: 10 }), /after start_seconds/);
  assert.equal(fetchMock.mock.callCount(), 0);
});
