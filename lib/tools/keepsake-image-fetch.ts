import "server-only";

import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { isIP } from "node:net";

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MEDIA_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp", "image/avif", "image/tiff"]);

export async function fetchKeepsakeImage(rawUrl: unknown) {
  const signal = AbortSignal.timeout(15_000);
  let url = normalizeImageUrl(rawUrl);
  for (let redirects = 0; redirects <= 4; redirects += 1) {
    const addresses = await lookup(url.hostname, { family: 4, all: true });
    signal.throwIfAborted();
    if (!addresses.length || addresses.some(({ address }) => !publicIPv4(address))) {
      throw new Error("The image host must resolve to public addresses.");
    }
    const response = await requestImage(url, addresses[0].address, signal);
    if (response.kind === "redirect") {
      url = normalizeImageUrl(new URL(response.location, url).href);
      continue;
    }
    return { bytes: response.bytes, url: exposedUrl(url), mime: response.mime };
  }
  throw new Error("Too many image redirects.");
}

function requestImage(url: URL, address: string, signal: AbortSignal) {
  return new Promise<{ kind: "redirect"; location: string } |
    { kind: "image"; bytes: Buffer; mime: string }>((resolve, reject) => {
    // Connect to the checked address, retaining the original hostname for
    // SNI, certificate verification, and the HTTP Host header.
    const req = request({
      hostname: address,
      servername: url.hostname,
      path: url.pathname + url.search,
      method: "GET",
      agent: false,
      signal,
      headers: {
        host: url.host,
        accept: "image/jpeg,image/png,image/gif,image/webp,image/avif,image/tiff",
        "accept-encoding": "identity"
      }
    }, (res) => {
      const status = res.statusCode ?? 0;
      if (REDIRECTS.has(status) && res.headers.location) {
        res.destroy();
        resolve({ kind: "redirect", location: res.headers.location });
        return;
      }
      const mime = res.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase() ?? "";
      if (status !== 200 || !MEDIA_TYPES.has(mime)) {
        res.destroy();
        reject(new Error("The URL did not return a supported image."));
        return;
      }
      if (Number(res.headers["content-length"]) > MAX_IMAGE_BYTES) {
        res.destroy();
        reject(new Error("An image preview may use at most 4 MiB."));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_IMAGE_BYTES) {
          reject(new Error("An image preview may use at most 4 MiB."));
          res.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.once("error", reject);
      res.once("end", () => resolve({ kind: "image", bytes: Buffer.concat(chunks, size), mime }));
    });
    req.once("error", reject);
    req.end();
  });
}

function normalizeImageUrl(raw: unknown) {
  if (typeof raw !== "string" || raw.length > 2000) {
    throw new Error("An image URL must be a bounded absolute HTTPS URL.");
  }
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.port || url.username || url.password ||
    isIP(url.hostname) || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(url.hostname)) {
    throw new Error("Use an HTTPS image URL with a public hostname and no embedded credentials.");
  }
  return url;
}

function exposedUrl(url: URL) {
  return url.origin + url.pathname;
}

function publicIPv4(address: string) {
  const [a, b, c] = address.split(".").map(Number);
  return a > 0 && a < 224 && a !== 10 && a !== 127 &&
    !(a === 100 && b >= 64 && b <= 127) &&
    !(a === 169 && b === 254) &&
    !(a === 172 && b >= 16 && b <= 31) &&
    !(a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) &&
    !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) &&
    !(a === 203 && b === 0 && c === 113);
}
