import assert from "node:assert/strict";
import test from "node:test";
import { isPublicMediaIPv4, publicMediaUrl } from "../lib/tools/public-media-fetch.ts";

test("public media fetch requires a bounded HTTPS URL with a DNS hostname", () => {
  assert.equal(publicMediaUrl("https://media.example.com/clip.mp4?raw=1", "media file").pathname, "/clip.mp4");
  for (const url of [
    "http://media.example.com/clip.mp4",
    "https://media.example.com:8443/clip.mp4",
    "https://user:secret@media.example.com/clip.mp4",
    "https://127.0.0.1/clip.mp4",
    "https://[::1]/clip.mp4",
    "file:///tmp/clip.mp4",
    "//media.example.com/clip.mp4"
  ]) assert.throws(() => publicMediaUrl(url, "media file"), /HTTPS/);
  assert.throws(() => publicMediaUrl(`https://media.example.com/${"a".repeat(2000)}`, "media file"), /bounded/);
});

test("private, link-local, reserved, and malformed addresses cannot receive a media request", () => {
  assert.equal(isPublicMediaIPv4("8.8.8.8"), true);
  for (const address of [
    "127.0.0.1", "10.0.0.2", "172.16.0.2", "192.168.0.2", "169.254.1.5", "100.64.0.7",
    "192.0.2.1", "198.18.0.1", "198.51.100.1", "203.0.113.1", "224.0.0.1", "8.invalid"
  ]) assert.equal(isPublicMediaIPv4(address), false, address);
});
