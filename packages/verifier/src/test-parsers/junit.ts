import type { TestCase, TestRunResult } from "@patchproof/contracts";
import { sha256Hex } from "@patchproof/contracts/hash";
import { normalizeRepoFilePath, redactSecrets, truncateBounded } from "../diagnostics";
import { parseStdoutSummary, verifyCountsConsistency } from "./stdout";

interface XmlNode {
  readonly tag: string;
  readonly attrs: Readonly<Record<string, string>>;
  readonly children: XmlNode[];
  text: string;
}

interface JunitCommentSummary {
  tests?: number;
  pass?: number;
  fail?: number;
  cancelled?: number;
  skipped?: number;
  todo?: number;
}

function unescapeXml(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (full, entity: string) => {
    switch (entity) {
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "amp":
        return "&";
      case "quot":
        return '"';
      case "apos":
        return "'";
      default:
        if (entity.startsWith("#x")) {
          const cp = Number.parseInt(entity.slice(2), 16);
          return Number.isFinite(cp) ? String.fromCodePoint(cp) : full;
        }
        if (entity.startsWith("#")) {
          const cp = Number.parseInt(entity.slice(1), 10);
          return Number.isFinite(cp) ? String.fromCodePoint(cp) : full;
        }
        return full;
    }
  });
}

function parseAttributes(raw: string): Record<string, string> | null {
  const attrs: Record<string, string> = {};
  const attrRe = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(raw)) !== null) {
    const between = raw.slice(lastIndex, match.index);
    if (between.trim() !== "") return null;
    const key = match[1];
    const val = match[2] ?? match[3] ?? "";
    if (key !== undefined) {
      attrs[key] = unescapeXml(val);
    }
    lastIndex = attrRe.lastIndex;
  }
  if (raw.slice(lastIndex).trim() !== "") return null;
  return attrs;
}

function parseXmlDocument(
  xmlInput: string,
): { ok: true; root: XmlNode; commentSummary: JunitCommentSummary | null } | { ok: false } {
  const xml = xmlInput.replace(/^\uFEFF/, "").trim();
  if (!xml.startsWith("<")) return { ok: false };

  const stack: XmlNode[] = [];
  let root: XmlNode | null = null;
  const commentSummary: JunitCommentSummary = {};
  let hasCommentSummary = false;
  let pos = 0;

  while (pos < xml.length) {
    const lt = xml.indexOf("<", pos);
    if (lt === -1) {
      const trailing = xml.slice(pos).trim();
      if (trailing.length > 0 && stack.length === 0) return { ok: false };
      break;
    }

    if (lt > pos) {
      const textSegment = xml.slice(pos, lt);
      const top = stack[stack.length - 1];
      if (top) {
        top.text += unescapeXml(textSegment);
      } else if (textSegment.trim() !== "") {
        return { ok: false };
      }
    }

    if (xml.startsWith("<?", lt)) {
      const end = xml.indexOf("?>", lt + 2);
      if (end === -1) return { ok: false };
      pos = end + 2;
      continue;
    }

    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      if (end === -1) return { ok: false };
      const commentBody = xml.slice(lt + 4, end).trim();
      const cm = /^(tests|pass|fail|cancelled|skipped|todo)\s+(\d+)$/.exec(commentBody);
      if (cm) {
        const key = cm[1] as keyof JunitCommentSummary;
        commentSummary[key] = Number(cm[2]);
        hasCommentSummary = true;
      }
      pos = end + 3;
      continue;
    }

    if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9);
      if (end === -1) return { ok: false };
      const top = stack[stack.length - 1];
      if (!top) return { ok: false };
      top.text += xml.slice(lt + 9, end);
      pos = end + 3;
      continue;
    }

    if (xml.startsWith("</", lt)) {
      const gt = xml.indexOf(">", lt + 2);
      if (gt === -1) return { ok: false };
      const closeTag = xml.slice(lt + 2, gt).trim();
      const popped = stack.pop();
      if (!popped || popped.tag !== closeTag) return { ok: false };
      pos = gt + 1;
      continue;
    }

    // Opening tag: scan until '>' outside quotes.
    let gt = -1;
    let quote: '"' | "'" | null = null;
    for (let i = lt + 1; i < xml.length; i++) {
      const ch = xml[i];
      if (quote !== null) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        gt = i;
        break;
      }
    }
    if (gt === -1) return { ok: false };

    let inner = xml.slice(lt + 1, gt);
    const selfClosing = inner.endsWith("/");
    if (selfClosing) inner = inner.slice(0, -1);

    const tagMatch = /^([A-Za-z_][\w:.-]*)([\s\S]*)$/.exec(inner.trim());
    if (!tagMatch) return { ok: false };
    const tag = tagMatch[1] ?? "";
    const attrPart = tagMatch[2] ?? "";
    const attrs = parseAttributes(attrPart);
    if (attrs === null) return { ok: false };

    const node: XmlNode = { tag, attrs, children: [], text: "" };
    const parent = stack[stack.length - 1];
    if (parent) {
      parent.children.push(node);
    } else {
      if (root !== null) return { ok: false };
      root = node;
    }
    if (!selfClosing) {
      stack.push(node);
    }
    pos = gt + 1;
  }

  if (stack.length !== 0 || root === null) return { ok: false };
  return { ok: true, root, commentSummary: hasCommentSummary ? commentSummary : null };
}

interface SubtreeCounts {
  total: number;
  failed: number;
  skippedAndTodo: number;
}

export interface JunitParseOptions {
  readonly reporterContent: string;
  readonly exitCode: number;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly knownSecrets?: readonly string[];
  readonly workspaceRoot?: string;
}

/** Parse Node.js `--test --test-reporter=junit` (or standard JUnit XML) into a TestRunResult. */
export function parseJunitReport(opts: JunitParseOptions): TestRunResult {
  const reporterSha256 = sha256Hex(opts.reporterContent);
  const knownSecrets = opts.knownSecrets ?? [];
  const workspaceRoot = opts.workspaceRoot ?? "/workspace";
  const stdoutSummary = parseStdoutSummary("node_test", opts.stdout ?? "");

  const parsed = parseXmlDocument(opts.reporterContent);
  if (!parsed.ok || (parsed.root.tag !== "testsuites" && parsed.root.tag !== "testsuite")) {
    return {
      profile: "node_test",
      exitCode: opts.exitCode,
      passed: 0,
      failed: 0,
      skipped: 0,
      todo: 0,
      total: 0,
      cases: [],
      reporterSha256,
      consistent: false,
    };
  }

  const cases: TestCase[] = [];
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let todo = 0;
  let xmlCountsConsistent = true;

  const visit = (node: XmlNode, inheritedFile?: string): SubtreeCounts => {
    const suiteFile = node.attrs.file ?? inheritedFile;

    if (node.tag === "testcase") {
      const name = node.attrs.name?.trim() || "unnamed";
      const classname = node.attrs.classname?.trim() ?? "";
      const rawFile = node.attrs.file ?? inheritedFile ?? (classname && classname !== "test" ? classname : "unknown");
      const file = normalizeRepoFilePath(rawFile, workspaceRoot) || "unknown";
      const fullName = classname && classname !== "test" ? `${classname} > ${name}` : name;
      const id = sha256Hex(`${file}::${fullName}`);

      const failureEl = node.children.find((c) => c.tag === "failure" || c.tag === "error");
      const skippedEl = node.children.find((c) => c.tag === "skipped");

      let status: TestCase["status"];
      let failureMessage: string | undefined;

      if (failureEl || (node.attrs.failure !== undefined && node.attrs.failure !== "")) {
        status = "failed";
        failed += 1;
        const msgParts = [
          failureEl?.attrs.message,
          failureEl?.text.trim(),
          !failureEl ? node.attrs.failure : undefined,
        ].filter((part): part is string => Boolean(part && part.length > 0));
        const rawMsg = msgParts.join("\n") || `${fullName} failed`;
        failureMessage = truncateBounded(redactSecrets(rawMsg, knownSecrets), 2048);
      } else if (skippedEl) {
        if (skippedEl.attrs.type === "todo") {
          status = "todo";
          todo += 1;
        } else {
          status = "skipped";
          skipped += 1;
        }
      } else {
        status = "passed";
        passed += 1;
      }

      const rawTime = node.attrs.time !== undefined ? Number(node.attrs.time) : undefined;
      const durationMs =
        rawTime !== undefined && Number.isFinite(rawTime) && rawTime >= 0
          ? Math.round(rawTime * 1000)
          : undefined;

      cases.push({
        id,
        file,
        fullName,
        status,
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(failureMessage !== undefined ? { failureMessage } : {}),
      });

      return {
        total: 1,
        failed: status === "failed" ? 1 : 0,
        skippedAndTodo: status === "skipped" || status === "todo" ? 1 : 0,
      };
    }

    const subtree: SubtreeCounts = { total: 0, failed: 0, skippedAndTodo: 0 };
    for (const child of node.children) {
      const c = visit(child, suiteFile);
      subtree.total += c.total;
      subtree.failed += c.failed;
      subtree.skippedAndTodo += c.skippedAndTodo;
    }

    if (node.tag === "testsuite") {
      if (node.attrs.tests !== undefined) {
        const declared = Number(node.attrs.tests);
        if (!Number.isInteger(declared) || declared !== subtree.total) {
          xmlCountsConsistent = false;
        }
      }
      if (node.attrs.failures !== undefined || node.attrs.errors !== undefined) {
        const declFail = Number(node.attrs.failures ?? "0");
        const declErr = Number(node.attrs.errors ?? "0");
        if (!Number.isInteger(declFail) || !Number.isInteger(declErr) || declFail + declErr !== subtree.failed) {
          xmlCountsConsistent = false;
        }
      }
      if (node.attrs.skipped !== undefined) {
        const declSkip = Number(node.attrs.skipped);
        if (!Number.isInteger(declSkip) || declSkip !== subtree.skippedAndTodo) {
          xmlCountsConsistent = false;
        }
      }
    }

    return subtree;
  };

  visit(parsed.root);
  const total = cases.length;

  const comments = parsed.commentSummary;
  if (comments) {
    if (comments.tests !== undefined && comments.tests !== total) xmlCountsConsistent = false;
    if (comments.pass !== undefined && comments.pass !== passed) xmlCountsConsistent = false;
    if (comments.fail !== undefined && comments.fail !== failed) xmlCountsConsistent = false;
    if (comments.skipped !== undefined && comments.skipped !== skipped) xmlCountsConsistent = false;
    if (comments.todo !== undefined && comments.todo !== todo) xmlCountsConsistent = false;
    if (comments.cancelled !== undefined && comments.cancelled > 0) xmlCountsConsistent = false;
  }

  const consistent =
    xmlCountsConsistent &&
    verifyCountsConsistency(
      { total, passed, failed, skipped, todo, casesCount: cases.length },
      opts.exitCode,
      stdoutSummary,
    );

  return {
    profile: "node_test",
    exitCode: opts.exitCode,
    passed,
    failed,
    skipped,
    todo,
    total,
    cases,
    reporterSha256,
    consistent,
  };
}
