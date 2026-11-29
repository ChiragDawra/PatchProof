import {
  canonicalJson,
  OsvVulnSchema,
  PatchProofError,
  type AdvisoryLookup,
  type OsvVuln,
} from "@patchproof/contracts";
import { sha256Hex } from "@patchproof/contracts/hash";
import semver from "semver";
import { z } from "zod";
import { fetchJson, type FetchOptions } from "./http";

const QueryResponseSchema = z.object({
  vulns: z.array(z.record(z.string(), z.unknown())).optional(),
  next_page_token: z.string().optional(),
});
const MAX_PAGES = 20;

/** Every OSV record for an npm package. Any doubt about completeness is SCAN_UNAVAILABLE. */
export async function queryOsv(
  pkg: string,
  options: Pick<FetchOptions, "signal" | "fetch">,
  now: () => Date = () => new Date(),
): Promise<AdvisoryLookup> {
  const vulns: OsvVuln[] = [];
  let pageToken: string | undefined;
  for (let page = 0; ; page++) {
    if (page >= MAX_PAGES)
      throw new PatchProofError("SCAN_UNAVAILABLE", "OSV result has too many pages");
    const data = await fetchJson("https://api.osv.dev/v1/query", {
      ...options,
      maxBytes: 20 * 1024 * 1024,
      failureCode: "SCAN_UNAVAILABLE",
      init: {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          package: { name: pkg, ecosystem: "npm" },
          ...(pageToken ? { page_token: pageToken } : {}),
        }),
      },
    });
    const parsed = QueryResponseSchema.safeParse(data);
    if (!parsed.success) throw new PatchProofError("SCAN_UNAVAILABLE", "unexpected OSV response");
    for (const raw of parsed.data.vulns ?? []) {
      if (typeof raw.withdrawn === "string") continue;
      const vuln = OsvVulnSchema.safeParse(raw);
      // Dropping an unreadable advisory could make a vulnerable version look safe.
      if (!vuln.success) throw new PatchProofError("SCAN_UNAVAILABLE", "unreadable OSV advisory");
      vulns.push(vuln.data);
    }
    pageToken = parsed.data.next_page_token;
    if (!pageToken) break;
  }
  return { vulns, fetchedAt: now().toISOString(), sha256: sha256Hex(canonicalJson(vulns)) };
}

const bound = (value: string): string => {
  if (value === "0") return "0.0.0-0";
  const parsed =
    semver.valid(value) ?? semver.valid(semver.coerce(value, { includePrerelease: true }));
  if (!parsed)
    throw new PatchProofError("SCAN_UNAVAILABLE", "OSV range contains an unreadable version");
  return parsed;
};

/** True when `version` of `pkg` is inside any affected range or list of this advisory. */
export function isAffected(vuln: OsvVuln, pkg: string, version: string): boolean {
  return vuln.affected.some((affected) => {
    if (affected.package.name !== pkg || affected.package.ecosystem !== "npm") return false;
    if (affected.versions?.includes(version)) return true;
    return (affected.ranges ?? []).some((range) => {
      if (range.type !== "SEMVER" && range.type !== "ECOSYSTEM") return false;
      const events = range.events
        .flatMap((event) =>
          (["introduced", "fixed", "last_affected"] as const).flatMap((kind) => {
            const value = event[kind];
            return value === undefined ? [] : [{ kind, at: bound(value) }];
          }),
        )
        .sort((a, b) => semver.compare(a.at, b.at));
      let inside = false;
      for (const { kind, at } of events) {
        if (kind === "introduced" && semver.gte(version, at)) inside = true;
        else if (kind === "fixed" && semver.gte(version, at)) inside = false;
        else if (kind === "last_affected" && semver.gt(version, at)) inside = false;
      }
      return inside;
    });
  });
}
