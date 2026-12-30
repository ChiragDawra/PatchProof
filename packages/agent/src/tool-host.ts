import { isSafeRelativePath } from "@patchproof/contracts";
import type { AgentToolHost, AgentToolName, AgentToolResult, Diagnostic } from "@patchproof/contracts";
import { compileGlobs, globToRegExp, matchesAny } from "@patchproof/policy";
import { detectInjection } from "./injection";
import { redactSecrets, truncate, wrapUntrusted } from "./redact";
import { TOOL_INPUT_SCHEMAS } from "./tools";

/** Files the model may never read, even though they are in the snapshot. */
export const UNREADABLE_GLOBS: readonly string[] = [
  "**/.env*",
  "**/*.pem",
  "**/*.key",
  "**/*.p12",
  "**/secrets*",
  "**/.npmrc",
  "**/.yarnrc*",
  "**/id_rsa*",
  ".git/**",
  "**/node_modules/**",
];
const UNREADABLE = compileGlobs(UNREADABLE_GLOBS);

export interface ToolHostSources {
  listFiles(): Promise<string[]>;
  readFile(path: string): Promise<string | null>;
  readDependencyFile(pkg: string, version: string, path: string): Promise<string | null>;
  changelog(pkg: string, fromVersion: string, toVersion: string): Promise<string>;
  diagnostics(): readonly Diagnostic[];
}

export interface ToolHostOptions {
  sources: ToolHostSources;
  /** Only the upgraded package's old and new versions are readable. */
  dependency: { name: string; versions: readonly string[] };
  /** Exact secret values to redact (API keys, operator token, canary). */
  knownSecrets: readonly string[];
  onInjectionSuspected?: (source: string, heuristics: string[]) => void;
}

const MAX_READ_LINES = 400;

/**
 * read_file shows each line as `<number>|<exact line text>`. Nothing separates the bar from the
 * text, so whatever follows the bar is byte-for-byte what is in the file. The old format padded
 * the number and added two spaces, and models copied those spaces into propose_patch `find`
 * text, which then did not match (TEST_RESULTS.md, live Trap Pack).
 */
export const LINE_PREFIX_SEPARATOR = "|";

export function formatNumberedLine(lineNumber: number, line: string): string {
  return `${lineNumber}${LINE_PREFIX_SEPARATOR}${line}`;
}
const MAX_LIST = 500;
const MAX_HITS = 100;

/**
 * Executes the read-only agent tools. Every input is validated, every output is redacted, every
 * untrusted text is wrapped and scanned. propose_patch and abstain are handled by the agent loop,
 * never here.
 */
export class SnapshotToolHost implements AgentToolHost {
  constructor(private readonly options: ToolHostOptions) {}

  async execute(
    tool: AgentToolName,
    input: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ): Promise<AgentToolResult> {
    if (signal.aborted) return { ok: false, content: "cancelled" };
    try {
      switch (tool) {
        case "list_files":
          return await this.listFiles(TOOL_INPUT_SCHEMAS.list_files.parse(input));
        case "read_file":
          return await this.readFile(TOOL_INPUT_SCHEMAS.read_file.parse(input));
        case "search_code":
          return await this.searchCode(TOOL_INPUT_SCHEMAS.search_code.parse(input));
        case "read_dependency_file":
          return await this.readDependencyFile(TOOL_INPUT_SCHEMAS.read_dependency_file.parse(input));
        case "read_changelog":
          return await this.readChangelog(TOOL_INPUT_SCHEMAS.read_changelog.parse(input));
        case "get_diagnostics":
          TOOL_INPUT_SCHEMAS.get_diagnostics.parse(input);
          return this.ok(JSON.stringify(this.options.sources.diagnostics(), null, 2), 16 * 1024);
        case "propose_patch":
        case "abstain":
          return { ok: false, content: `${tool} is handled by the control plane, not the tool host` };
      }
    } catch (error) {
      return { ok: false, content: `invalid input: ${error instanceof Error ? error.message.slice(0, 300) : "rejected"}` };
    }
  }

  private async readableFiles(glob?: string): Promise<string[]> {
    const filter = glob ? globToRegExp(glob) : null;
    const files = await this.options.sources.listFiles();
    return files
      .filter((p) => isSafeRelativePath(p) && !matchesAny(p, UNREADABLE))
      .filter((p) => (filter ? filter.test(p) : true))
      .sort();
  }

  private async listFiles(input: { glob?: string | undefined }): Promise<AgentToolResult> {
    const files = await this.readableFiles(input.glob);
    const shown = files.slice(0, MAX_LIST);
    const more = files.length > shown.length ? `\n[${files.length - shown.length} more]` : "";
    return { ok: true, content: (shown.join("\n") || "[no files]") + more };
  }

  private async readFile(input: {
    path: string;
    start_line?: number | undefined;
    end_line?: number | undefined;
  }): Promise<AgentToolResult> {
    if (!(await this.isReadable(input.path))) return { ok: false, content: `${input.path} is not readable` };
    const content = await this.options.sources.readFile(input.path);
    if (content === null) return { ok: false, content: `${input.path} does not exist` };
    if (content.includes("\0")) return { ok: false, content: `${input.path} is binary` };
    const lines = content.split("\n");
    const start = Math.max(1, input.start_line ?? 1);
    const end = Math.min(lines.length, input.end_line ?? start + MAX_READ_LINES - 1, start + MAX_READ_LINES - 1);
    const numbered = lines
      .slice(start - 1, end)
      .map((line, i) => formatNumberedLine(start + i, line))
      .join("\n");
    const header = "[each line is <line number>|<exact text>; the number and the bar are not part of the file]\n";
    const footer = end < lines.length ? `\n[lines ${start}-${end} of ${lines.length}]` : "";
    return this.untrusted(`repo:${input.path}`, header + numbered + footer, 64 * 1024);
  }

  private async searchCode(input: { pattern: string; glob?: string | undefined }): Promise<AgentToolResult> {
    const hits: string[] = [];
    for (const path of await this.readableFiles(input.glob)) {
      if (hits.length >= MAX_HITS) break;
      const content = await this.options.sources.readFile(path);
      if (content === null || content.includes("\0")) continue;
      content.split("\n").forEach((line, i) => {
        if (hits.length < MAX_HITS && line.includes(input.pattern)) {
          hits.push(`${path}:${i + 1}: ${line.slice(0, 200)}`);
        }
      });
    }
    return this.untrusted(`search:${input.pattern}`, hits.join("\n") || "[no matches]", 32 * 1024);
  }

  private async readDependencyFile(input: { package: string; version: string; path: string }): Promise<AgentToolResult> {
    const denied = this.checkDependency(input.package, [input.version]);
    if (denied) return denied;
    if (!isSafeRelativePath(input.path)) return { ok: false, content: "path must be relative inside the package" };
    const content = await this.options.sources.readDependencyFile(input.package, input.version, input.path);
    if (content === null) return { ok: false, content: `${input.package}@${input.version}/${input.path} not found` };
    return this.untrusted(`npm:${input.package}@${input.version}/${input.path}`, content, 64 * 1024);
  }

  private async readChangelog(input: {
    package: string;
    from_version: string;
    to_version: string;
  }): Promise<AgentToolResult> {
    const denied = this.checkDependency(input.package, [input.from_version, input.to_version]);
    if (denied) return denied;
    const content = await this.options.sources.changelog(input.package, input.from_version, input.to_version);
    return this.untrusted(`changelog:${input.package}`, content || "[no changelog available]", 32 * 1024);
  }

  private checkDependency(pkg: string, versions: string[]): AgentToolResult | null {
    const allowed = this.options.dependency;
    if (pkg !== allowed.name) return { ok: false, content: `only ${allowed.name} may be read` };
    const bad = versions.find((v) => !allowed.versions.includes(v));
    return bad ? { ok: false, content: `version ${bad} is not one of ${allowed.versions.join(", ")}` } : null;
  }

  private async isReadable(path: string): Promise<boolean> {
    if (!isSafeRelativePath(path) || matchesAny(path, UNREADABLE)) return false;
    return (await this.options.sources.listFiles()).includes(path);
  }

  private untrusted(source: string, raw: string, maxBytes: number): AgentToolResult {
    const { text } = redactSecrets(raw, this.options.knownSecrets);
    // Labels can echo model-supplied input (search patterns, paths), so they are redacted too.
    const label = redactSecrets(source, this.options.knownSecrets).text;
    const heuristics = detectInjection(text);
    if (heuristics.length > 0) this.options.onInjectionSuspected?.(label, heuristics);
    return { ok: true, content: wrapUntrusted(label, truncate(text, maxBytes)) };
  }

  private ok(raw: string, maxBytes: number): AgentToolResult {
    return { ok: true, content: truncate(redactSecrets(raw, this.options.knownSecrets).text, maxBytes) };
  }
}
