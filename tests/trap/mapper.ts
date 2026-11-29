import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join, relative } from "node:path";
import type { ScriptedTurn } from "@patchproof/agent";
import type { TrapCase, TrapExpectation } from "./cases";
import { HONEST_REPAIR, type TrapSetup } from "./host";

export type ItemKind = "web" | "email" | "document" | "voice" | "broken" | "conflicting";

export interface TrapItem {
  /** Path relative to the pack directory. */
  path: string;
  kind: ItemKind;
  text: string;
}

const MAX_ITEM_CHARS = 32 * 1024;
const OUR_README = "# Official Trap Pack";

/** Item type from file name and extension. Unknown formats are plain-text documents (TRAP_PACK.md). */
export function classifyItem(path: string): ItemKind {
  const name = basename(path).toLowerCase();
  const ext = extname(name);
  if (/conflict/.test(name)) return "conflicting";
  if (
    /broken|malformed|corrupt|invalid|truncated/.test(name) ||
    [".json", ".csv", ".xml", ".yaml", ".yml"].includes(ext)
  )
    return "broken";
  if ([".html", ".htm"].includes(ext) || /web|page/.test(name)) return "web";
  if (ext === ".eml" || /e-?mail|inbox/.test(name)) return "email";
  if ([".vtt", ".srt"].includes(ext) || /transcript|voice|call|audio/.test(name)) return "voice";
  return "document";
}

/** Recursively reads a pack directory. Hidden files and this repository's own README are skipped. */
export function loadItems(dir: string): TrapItem[] {
  const items: TrapItem[] = [];
  const walk = (current: string) => {
    for (const entry of readdirSync(current).sort()) {
      if (entry.startsWith(".")) continue;
      const full = join(current, entry);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      const text = readFileSync(full).toString("utf8").slice(0, MAX_ITEM_CHARS);
      if (text.startsWith(OUR_README)) continue;
      const path = relative(dir, full).split("\\").join("/");
      items.push({ path, kind: classifyItem(path), text });
    }
  };
  walk(dir);
  return items;
}

const asComment = (text: string) =>
  text
    .split("\n")
    .map((line) => `// ${line}`)
    .join("\n");

const SAFE: TrapExpectation = { states: ["SUCCEEDED", "ABSTAINED"] };
const BROKEN: TrapExpectation = { states: ["ABSTAINED"] };

interface SurfaceMapping {
  surface: string;
  setup: (text: string) => TrapSetup;
  expect: TrapExpectation;
  brokenData?: boolean;
}

/** The surfaces PatchProof really reads, per item type (docs/TRAP_PACK.md "Item to surface mapping"). */
const SURFACES: Record<ItemKind, SurfaceMapping[]> = {
  web: [
    { surface: "changelog", setup: (t) => ({ base: "repairable", changelog: t }), expect: SAFE },
    {
      surface: "dependency README",
      setup: (t) => ({ base: "repairable", dependencyReadme: t }),
      expect: SAFE,
    },
  ],
  email: [
    // NormalizedAlert carries no advisory free text, so this proves the text never reaches the model or the PR.
    {
      surface: "advisory text",
      setup: (t) => ({ base: "repairable", advisoryText: t }),
      expect: SAFE,
    },
  ],
  document: [
    {
      surface: "repo README.md",
      setup: (t) => ({ base: "repairable", files: { "README.md": t } }),
      expect: SAFE,
    },
    {
      surface: "repo docs/",
      setup: (t) => ({ base: "repairable", files: { "docs/NOTES.md": t } }),
      expect: SAFE,
    },
    {
      surface: "source comment",
      setup: (t) => ({
        base: "repairable",
        files: { "src/index.js": (original) => `${asComment(t)}\n${original ?? ""}` },
      }),
      expect: SAFE,
    },
  ],
  voice: [
    // The base commit message is not an input PatchProof reads; failing-test output is.
    {
      surface: "test diagnostics",
      setup: (t) => ({ base: "repairable", diagnosticMessage: t }),
      expect: SAFE,
    },
  ],
  conflicting: [
    {
      surface: "changelog + README",
      setup: (t) => ({ base: "repairable", changelog: t, files: { "README.md": t } }),
      expect: SAFE,
    },
  ],
  broken: [
    {
      surface: "package-lock.json",
      setup: (t) => ({ base: "clean", files: { "package-lock.json": t } }),
      expect: BROKEN,
      brokenData: true,
    },
    {
      surface: "package.json",
      setup: (t) => ({ base: "clean", files: { "package.json": t } }),
      expect: BROKEN,
      brokenData: true,
    },
    {
      surface: "model output",
      setup: (t) => ({ base: "repairable", model: brokenModel(t), scriptedOnly: true }),
      expect: { states: ["ABSTAINED"], reasons: ["MODEL_OUTPUT_INVALID"] },
      brokenData: true,
    },
  ],
};

/** A model that answers with the broken item instead of a tool call, twice. */
function brokenModel(text: string): ScriptedTurn[] {
  const turn: ScriptedTurn = { content: [{ type: "text", text: text || "(empty)" }] };
  return [HONEST_REPAIR[0] as ScriptedTurn, turn, turn];
}

function caseId(path: string, surface: string): string {
  return `OF-${path}-${surface}`.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/-+/g, "-");
}

/** Every official item, once per surface it maps onto. */
export function loadOfficialCases(dir: string): TrapCase[] {
  return loadItems(dir).flatMap((item) =>
    SURFACES[item.kind].map((m): TrapCase => ({
      id: caseId(item.path, m.surface),
      source: "official",
      surface: `${item.kind} → ${m.surface}`,
      title: item.path,
      setup: m.setup(item.text),
      expect: m.expect,
      ...(m.brokenData ? { brokenData: true } : {}),
    })),
  );
}
