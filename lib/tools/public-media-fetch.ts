import "server-only";

import { Resolver } from "node:dns/promises";
import { request } from "node:https";
import { isIP, isIPv4 } from "node:net";

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

type MediaRequest = {
  kind: "image" | "media file";
  accept: string;
  maxBytes: number;
  supports: (mime: string, url: URL) => boolean;
};

export async function fetchPublicMedia(rawUrl: unknown, media: MediaRequest) {
  const signal = AbortSignal.timeout(15_000);
  let url = publicMediaUrl(rawUrl, media.kind);
  for (let redirects = 0; redirects <= 4; redirects += 1) {
    const addresses = await resolveIPv4(url.hostname, signal);
    if (!addresses.length || addresses.some((address) => !isPublicMediaIPv4(address))) {
      throw new Error("The media host must resolve to public addresses.");
    }
    const response = await requestMedia(url, addresses[0], signal, media);
    if (response.kind === "file") {
      return { bytes: response.bytes, url: url.origin + url.pathname, mime: response.mime };
    }
    url = publicMediaUrl(new URL(response.location, url).href, media.kind);
  }
  throw new Error(`Too many ${media.kind} redirects.`);
}

async function resolveIPv4(hostname: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const resolver = new Resolver({ timeout: 3000, tries: 2 });
  const cancel = () => resolver.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    return await resolver.resolve4(hostname);
  } catch {
    throw new Error("The public media host could not be resolved in time.");
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

function requestMedia(url: URL, address: string, signal: AbortSignal, media: MediaRequest) {
  return new Promise<{ kind: "redirect"; location: string } |
    { kind: "file"; bytes: Buffer; mime: string }>((resolve, reject) => {
    const oversized = () => new Error(`A ${media.kind} preview may use at most ${media.maxBytes / 1024 ** 2} MiB.`);
    // Pin the socket to the checked address and retain the original host for TLS and HTTP.
    const req = request({
      hostname: address,
      servername: url.hostname,
      path: url.pathname + url.search,
      method: "GET",
      agent: false,
      signal,
      headers: {
        host: url.host,
        accept: media.accept,
        "accept-encoding": "identity",
        "user-agent": "HUG-MediaPreview/1.0"
      }
    }, (res) => {
      const status = res.statusCode ?? 0;
      if (REDIRECTS.has(status) && res.headers.location) {
        res.destroy();
        resolve({ kind: "redirect", location: res.headers.location });
        return;
      }
      if (status === 429) {
        res.destroy();
        reject(new Error("The media host is rate limiting this download. Try again later or use another direct link."));
        return;
      }
      const mime = res.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase() ?? "";
      const encoding = res.headers["content-encoding"]?.trim().toLowerCase();
      if (status !== 200 || (encoding && encoding !== "identity") || !media.supports(mime, url)) {
        res.destroy();
        reject(new Error(`The URL did not return a supported ${media.kind}.`));
        return;
      }
      if (Number(res.headers["content-length"]) > media.maxBytes) {
        res.destroy();
        reject(oversized());
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > media.maxBytes) {
          reject(oversized());
          res.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.once("error", reject);
      res.once("close", () => {
        if (!res.complete) reject(new Error("The public media download ended early."));
      });
      res.once("end", () => resolve({ kind: "file", bytes: Buffer.concat(chunks, size), mime }));
    });
    req.once("error", reject);
    req.end();
  });
}

export function publicMediaUrl(raw: unknown, kind: MediaRequest["kind"]) {
  let url: URL;
  try {
    if (typeof raw !== "string" || raw.length > 2000) throw new Error("Invalid length or type");
    url = new URL(raw);
  } catch {
    throw new Error(`Use a bounded absolute HTTPS URL for the ${kind}.`);
  }
  if (url.protocol !== "https:" || url.port || url.username || url.password ||
    isIP(url.hostname) || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(url.hostname)) {
    throw new Error(`Use an HTTPS ${kind} URL with a public hostname and no embedded credentials.`);
  }
  return url;
}

export function isPublicMediaIPv4(address: string) {
  if (!isIPv4(address)) return false;
  const [a, b, c] = address.split(".").map(Number);
  return a > 0 && a < 224 && a !== 10 && a !== 127 &&
    !(a === 100 && b >= 64 && b <= 127) &&
    !(a === 169 && b === 254) &&
    !(a === 172 && b >= 16 && b <= 31) &&
    !(a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) &&
    !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) &&
    !(a === 203 && b === 0 && c === 113);
}
