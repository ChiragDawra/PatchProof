import {
  PackumentSchema,
  PatchProofError,
  NpmPackageNameSchema,
  type Packument,
} from "@patchproof/contracts";
import { z } from "zod";
import { fetchJson, type FetchOptions } from "./http";

const RawSchema = z.object({ name: z.string(), versions: z.record(z.string(), z.unknown()) });

export async function fetchPackument(
  pkg: string,
  options: Pick<FetchOptions, "signal" | "fetch">,
): Promise<Packument> {
  if (!NpmPackageNameSchema.safeParse(pkg).success) {
    throw new PatchProofError("INVALID_INPUT", "invalid npm package name");
  }
  const data = await fetchJson(`https://registry.npmjs.org/${pkg.replace("/", "%2F")}`, {
    ...options,
    maxBytes: 60 * 1024 * 1024,
    failureCode: "SCAN_UNAVAILABLE",
    init: { headers: { accept: "application/vnd.npm.install-v1+json" } },
  });
  const raw = RawSchema.safeParse(data);
  if (!raw.success || raw.data.name !== pkg) {
    throw new PatchProofError("SCAN_UNAVAILABLE", "unexpected registry response");
  }
  // Entries without a usable tarball are never candidates.
  const versions = Object.fromEntries(
    Object.entries(raw.data.versions).flatMap(([version, entry]) => {
      const parsed = PackumentSchema.shape.versions.valueType.safeParse(entry);
      return parsed.success && parsed.data.version === version ? [[version, parsed.data]] : [];
    }),
  );
  return { name: pkg, versions };
}
