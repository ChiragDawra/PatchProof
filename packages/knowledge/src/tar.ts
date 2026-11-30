import { gunzipSync } from "node:zlib";
import { isSafeRelativePath, PatchProofError } from "@patchproof/contracts";

/**
 * Minimal read-only .tar.gz reader for untrusted archives (npm tarballs, GitHub tarballs).
 * Nothing is written to disk or executed here; callers decide what to keep.
 */
export interface TarEntry {
  /** Path with the single top-level directory ("package/", "owner-repo-sha/") removed. */
  path: string;
  type: "file" | "directory" | "symlink" | "hardlink" | "special";
  executable: boolean;
  data: Buffer;
}

export interface TarLimits {
  maxCompressedBytes: number;
  maxUnpackedBytes: number;
  maxEntries: number;
}

export const DEFAULT_TAR_LIMITS: TarLimits = {
  maxCompressedBytes: 100 * 1024 * 1024,
  maxUnpackedBytes: 300 * 1024 * 1024,
  maxEntries: 30_000,
};

const BLOCK = 512;

const reject = (message: string): never => {
  throw new PatchProofError("UNSUPPORTED_REPO", `unsafe or invalid archive: ${message}`);
};

function text(block: Buffer, start: number, length: number): string {
  const slice = block.subarray(start, start + length);
  const end = slice.indexOf(0);
  return slice.subarray(0, end === -1 ? slice.length : end).toString("utf8");
}

function octal(block: Buffer, start: number, length: number): number {
  const raw = text(block, start, length).trim();
  if (raw === "") return 0;
  if (!/^[0-7]+$/.test(raw)) return reject("bad numeric field");
  return Number.parseInt(raw, 8);
}

function verifyChecksum(header: Buffer): void {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : (header[i] ?? 0);
  if (sum !== octal(header, 148, 8)) reject("header checksum mismatch");
}

function paxRecords(data: Buffer): Map<string, string> {
  const records = new Map<string, string>();
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(32, offset);
    if (space === -1) break;
    const length = Number.parseInt(data.subarray(offset, space).toString("ascii"), 10);
    if (!Number.isInteger(length) || length <= 0 || offset + length > data.length)
      return reject("bad pax record");
    const record = data.subarray(space + 1, offset + length - 1).toString("utf8");
    const eq = record.indexOf("=");
    if (eq > 0) records.set(record.slice(0, eq), record.slice(eq + 1));
    offset += length;
  }
  return records;
}

export function readTarGz(archive: Uint8Array, limits: TarLimits = DEFAULT_TAR_LIMITS): TarEntry[] {
  if (archive.byteLength > limits.maxCompressedBytes) reject("compressed archive too large");
  let tar: Buffer;
  try {
    tar = gunzipSync(archive, { maxOutputLength: limits.maxUnpackedBytes });
  } catch {
    return reject("not gzip, truncated, or unpacks beyond the size limit");
  }

  const entries: TarEntry[] = [];
  const seen = new Set<string>();
  let longName: string | undefined;
  let offset = 0;
  while (offset + BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + BLOCK);
    if (header.every((byte) => byte === 0)) break;
    verifyChecksum(header);
    const size = octal(header, 124, 12);
    const dataStart = offset + BLOCK;
    if (dataStart + size > tar.length) reject("truncated entry");
    const data = tar.subarray(dataStart, dataStart + size);
    offset = dataStart + Math.ceil(size / BLOCK) * BLOCK;

    const flag = String.fromCharCode(header[156] ?? 0);
    if (flag === "g") continue;
    if (flag === "x") {
      const records = paxRecords(data);
      longName = records.get("path") ?? longName;
      if (records.has("size")) reject("pax size override is not supported");
      continue;
    }
    if (flag === "L") {
      longName = text(data, 0, data.length);
      continue;
    }

    const prefix = text(header, 257, 6).startsWith("ustar") ? text(header, 345, 155) : "";
    const name = longName ?? (prefix ? `${prefix}/${text(header, 0, 100)}` : text(header, 0, 100));
    longName = undefined;

    const trimmed = name.replace(/\/+$/, "");
    const slash = trimmed.indexOf("/");
    // The top-level directory itself (or a stray root file) has nothing left after stripping.
    if (slash === -1) {
      if (flag !== "5") reject("file outside the top-level directory");
      continue;
    }
    const path = trimmed.slice(slash + 1);
    if (!isSafeRelativePath(path)) reject("path traversal or absolute path");

    const type: TarEntry["type"] =
      flag === "0" || flag === "\0" || flag === "7"
        ? "file"
        : flag === "5"
          ? "directory"
          : flag === "2"
            ? "symlink"
            : flag === "1"
              ? "hardlink"
              : "special";
    if (type !== "directory") {
      if (seen.has(path)) reject("duplicate path");
      seen.add(path);
    }
    entries.push({
      path,
      type,
      executable: (octal(header, 100, 8) & 0o111) !== 0,
      data: Buffer.from(data),
    });
    if (entries.length > limits.maxEntries) reject("too many entries");
  }
  return entries;
}
