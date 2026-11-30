import { createHash, timingSafeEqual } from "node:crypto";
import { PatchProofError, type Packument } from "@patchproof/contracts";
import { fetchBytes, type FetchOptions } from "./http";
import { readTarGz } from "./tar";

export interface TextFile {
  path: string;
  content: string;
}

const MAX_FILE_BYTES = 256 * 1024;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const MAX_FILES = 600;
const TEXT_NAME =
  /(^|\/)(readme|changelog|changes|history|license)[^/]*$|\.(md|markdown|txt|d\.ts|d\.mts|d\.cts|ts|js|mjs|cjs|json)$/i;

/** Documentation first, then types, then manifests, then source: limits cut the least useful. */
function priority(path: string): number {
  if (/(^|\/)(changelog|changes|history|readme)/i.test(path)) return 0;
  if (/\.d\.[mc]?ts$/.test(path)) return 1;
  if (path === "package.json") return 1;
  if (/\.md$/i.test(path)) return 2;
  return 3;
}

export function verifyIntegrity(bytes: Uint8Array, integrity: string | undefined): void {
  const entry = integrity?.split(/\s+/).find((i) => i.startsWith("sha512-"));
  if (!entry)
    throw new PatchProofError("LOCKFILE_UNSAFE", "package version has no sha512 integrity");
  const expected = Buffer.from(entry.slice("sha512-".length), "base64");
  const actual = createHash("sha512").update(bytes).digest();
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    throw new PatchProofError("LOCKFILE_UNSAFE", "tarball does not match its registry integrity");
  }
}

/** Reads text out of a tarball. Nothing is written to disk, installed or executed. */
export function extractTextFiles(archive: Uint8Array): TextFile[] {
  const entries = readTarGz(archive, {
    maxCompressedBytes: 30 * 1024 * 1024,
    maxUnpackedBytes: 150 * 1024 * 1024,
    maxEntries: 20_000,
  })
    .filter(
      (e) =>
        e.type === "file" &&
        e.data.length <= MAX_FILE_BYTES &&
        TEXT_NAME.test(e.path) &&
        !/\.min\.[mc]?js$/.test(e.path),
    )
    .sort((a, b) => priority(a.path) - priority(b.path) || (a.path < b.path ? -1 : 1));

  const files: TextFile[] = [];
  let total = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (const entry of entries) {
    if (files.length >= MAX_FILES || total + entry.data.length > MAX_TOTAL_BYTES) break;
    if (entry.data.includes(0)) continue;
    try {
      files.push({ path: entry.path, content: decoder.decode(entry.data) });
      total += entry.data.length;
    } catch {
      // Not UTF-8 text.
    }
  }
  return files;
}

export async function downloadTextFiles(
  packument: Packument,
  version: string,
  options: Pick<FetchOptions, "signal" | "fetch">,
): Promise<TextFile[]> {
  const dist = packument.versions[version]?.dist;
  if (!dist)
    throw new PatchProofError("NOT_FOUND", `${packument.name}@${version} is not published`);
  const bytes = await fetchBytes(dist.tarball, {
    ...options,
    maxBytes: 30 * 1024 * 1024,
    failureCode: "SCAN_UNAVAILABLE",
  });
  verifyIntegrity(bytes, dist.integrity);
  return extractTextFiles(bytes);
}
