import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ContentRef, ContentStore } from "@patchproof/contracts";
import { sha256Hex } from "@patchproof/contracts/hash";

const SHA = /^[a-f0-9]{64}$/;

export class MemoryContentStore implements ContentStore {
  private readonly entries = new Map<string, string>();

  async put(content: string): Promise<ContentRef> {
    const sha256 = sha256Hex(content);
    this.entries.set(sha256, content);
    return { sha256, sizeBytes: Buffer.byteLength(content, "utf8") };
  }

  async get(sha256: string): Promise<string | null> {
    return this.entries.get(sha256) ?? null;
  }
}

/** Content-addressed files under ARTIFACT_DIR/content/<aa>/<sha256>. Outside any web root. */
export class FileContentStore implements ContentStore {
  constructor(private readonly root: string) {}

  async put(content: string): Promise<ContentRef> {
    const sha256 = sha256Hex(content);
    const path = this.pathFor(sha256);
    if (!existsSync(path)) {
      mkdirSync(join(this.root, "content", sha256.slice(0, 2)), { recursive: true });
      writeFileSync(path, content, { encoding: "utf8", flag: "wx" });
    }
    return { sha256, sizeBytes: Buffer.byteLength(content, "utf8") };
  }

  async get(sha256: string): Promise<string | null> {
    if (!SHA.test(sha256)) return null;
    const path = this.pathFor(sha256);
    if (!existsSync(path)) return null;
    const content = readFileSync(path, "utf8");
    // Never return content that no longer matches its address.
    return sha256Hex(content) === sha256 ? content : null;
  }

  private pathFor(sha256: string): string {
    return join(this.root, "content", sha256.slice(0, 2), sha256);
  }
}
