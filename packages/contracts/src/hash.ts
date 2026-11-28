// Node-only helpers (node:crypto). Import from "@patchproof/contracts/hash".
import { createHash } from "node:crypto";
import { canonicalJson } from "./canonical";
import type { AuditEventBody } from "./events";
import type { FileEdit } from "./schemas";

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Git blob SHA-1: sha1("blob <byteLength>\0" + content). Matches `git hash-object`. */
export function gitBlobSha(content: string | Uint8Array): string {
  const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

type DigestEdit = Pick<FileEdit, "path" | "operation" | "beforeSha256" | "afterSha256">;

/** docs/API_CONTRACTS.md section 5. Order of edits does not matter. */
export function computeCandidateDigest(baseSha: string, edits: readonly DigestEdit[]): string {
  const sorted = [...edits].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return sha256Hex(
    canonicalJson({
      v: 1,
      baseSha,
      edits: sorted.map((e) => [e.path, e.operation, e.beforeSha256, e.afterSha256]),
    }),
  );
}

/** hash = sha256(prevHash + canonical_json({seq, runId, type, actor, timestamp, payload})). */
export function computeAuditHash(
  prevHash: string,
  body: Omit<AuditEventBody, "schemaVersion">,
): string {
  return sha256Hex(
    prevHash +
      canonicalJson({
        seq: body.seq,
        runId: body.runId,
        type: body.type,
        actor: body.actor,
        timestamp: body.timestamp,
        payload: body.payload,
      }),
  );
}
