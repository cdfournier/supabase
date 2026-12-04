import "server-only";

import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

export const MAX_TIMED_MEDIA_BYTES = 10 * 1024 * 1024;
const runFile = promisify(execFile);

export async function withLocalMediaFile<T>(
  bytes: Buffer,
  extension: "mp4" | "mp3" | "wav",
  useFile: (path: string, directory: string) => Promise<T>
) {
  const directory = await mkdtemp(join(tmpdir(), "source-media-"));
  try {
    const path = join(directory, `source.${extension}`);
    await writeFile(path, bytes, { mode: 0o600 });
    return await useFile(path, directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function runMediaDecoder(
  name: "FFmpeg" | "FFprobe",
  args: string[],
  purpose: string,
  maxBuffer = 512 * 1024
) {
  const binary = name === "FFmpeg" ? process.env.MEDIA_FFMPEG_PATH || "ffmpeg"
    : process.env.MEDIA_FFPROBE_PATH || "ffprobe";
  try {
    return await runFile(binary, args, {
      env: { PATH: process.env.PATH, NODE_ENV: process.env.NODE_ENV, LC_ALL: "C" },
      timeout: 15_000, killSignal: "SIGKILL", maxBuffer
    });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      throw new Error(`${purpose} is unavailable on this runtime. The Operator needs to configure ${name}.`);
    }
    throw new Error(`Could not complete ${purpose.toLowerCase()} within the decoding limits.`);
  }
}
