import type { McpToolIdentity, ProviderToolCallDetail } from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { toJsonValue } from "./types.js";

const ReadArgsSchema = z.object({
  path: z.string(),
  offset: z.number().optional(),
  limit: z.number().optional(),
});

const WriteArgsSchema = z.object({
  path: z.string(),
  content: z.string(),
});

const EditArgsSchema = z.object({
  path: z.string(),
  edits: z.array(
    z.object({
      oldText: z.string(),
      newText: z.string(),
    }),
  ),
});

const LegacyEditArgsSchema = z.object({
  path: z.string(),
  oldText: z.string().optional(),
  newText: z.string().optional(),
  old_string: z.string().optional(),
  oldString: z.string().optional(),
  new_string: z.string().optional(),
  newString: z.string().optional(),
});

const BashArgsSchema = z.object({
  command: z.string(),
});

const CodemodeArgsSchema = z.object({
  code: z.string(),
});

const SubagentArgsSchema = z.object({
  prompt: z.string(),
  model: z.string().optional(),
  task_id: z.string().optional(),
});

const CancelArgsSchema = z.object({
  task_id: z.string(),
});

const WebRunArgsSchema = z
  .object({
    search_query: z.array(z.object({ q: z.string() }).passthrough()).optional(),
    image_query: z.array(z.object({ q: z.string() }).passthrough()).optional(),
    open: z.array(z.object({ ref_id: z.string() }).passthrough()).optional(),
    click: z.array(z.object({ ref_id: z.string(), id: z.number() }).passthrough()).optional(),
    find: z.array(z.object({ ref_id: z.string(), pattern: z.string() }).passthrough()).optional(),
    screenshot: z.array(z.object({ ref_id: z.string(), pageno: z.number() }).passthrough()).optional(),
  })
  .passthrough();

const FindArgsSchema = z.object({
  pattern: z.string(),
  path: z.string().optional(),
  limit: z.number().optional(),
});

const GrepArgsSchema = z.object({
  pattern: z.string(),
  path: z.string().optional(),
  glob: z.string().optional(),
});

const LsArgsSchema = z.object({
  path: z.string().optional(),
  limit: z.number().optional(),
});

export interface ParsedTaskReceipt {
  kind: "task-receipt";
  taskId: string;
  tool: string;
  status: string;
  elapsedMs?: number;
  progress?: unknown;
}

export interface ParsedTaskResultDetails {
  taskId: string;
  receiptId?: string;
  tool: string;
  status: "completed" | "failed" | "cancelled";
  cancelledByUser?: boolean;
  elapsedMs?: number;
  toolCallId?: string;
  isError?: boolean;
  result?: unknown;
  nestedCalls?: unknown;
}

export interface ParsedWaitProgressSection {
  taskId: string;
  tool: string;
  status?: string;
  text: string;
}

export function parseWaitProgressSections(result: unknown): ParsedWaitProgressSection[] {
  const details = extractDetails(result);
  if (!details || details.kind !== "task-progress" || !Array.isArray(details.sections)) {
    return [];
  }
  const content =
    result && typeof result === "object" && Array.isArray((result as Record<string, unknown>).content)
      ? ((result as Record<string, unknown>).content as unknown[])
      : [];
  const rawSections = details.sections.filter(
    (s): s is Record<string, unknown> =>
      Boolean(
        s &&
          typeof s === "object" &&
          typeof (s as Record<string, unknown>).taskId === "string" &&
          typeof (s as Record<string, unknown>).tool === "string" &&
          typeof (s as Record<string, unknown>).index === "number",
      ),
  );
  const parsed: ParsedWaitProgressSection[] = [];
  for (let i = 0; i < rawSections.length; i += 1) {
    const sec = rawSections[i];
    const startIdx = sec.index as number;
    const endIdx = i + 1 < rawSections.length ? (rawSections[i + 1].index as number) : content.length;
    const chunks: string[] = [];
    for (let j = Math.max(0, startIdx); j < Math.min(content.length, endIdx); j += 1) {
      const block = content[j];
      if (block && typeof block === "object" && (block as Record<string, unknown>).type === "text") {
        const text = (block as Record<string, unknown>).text;
        if (typeof text === "string" && text.trim()) chunks.push(text);
      }
    }
    const text = chunks.join("\n").trim();
    if (!text) continue;
    parsed.push({
      taskId: sec.taskId as string,
      tool: sec.tool as string,
      status: typeof sec.status === "string" ? sec.status : undefined,
      text,
    });
  }
  return parsed;
}

export interface NestedCallSummary {
  toolCallId: string;
  toolName: string;
  status: "running" | "completed" | "failed";
}

function omitNulls(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v !== null) out[k] = v;
  }
  return out;
}

export function extractTextFromResult(result: unknown): string | undefined {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") return undefined;
  const rec = result as Record<string, unknown>;
  if (typeof rec.output === "string") return rec.output;
  if (typeof rec.stdout === "string") return rec.stdout;
  if (typeof rec.text === "string") return rec.text;
  if (!Array.isArray(rec.content)) return undefined;
  const parts: string[] = [];
  for (const block of rec.content) {
    if (block && typeof block === "object" && (block as Record<string, unknown>).type === "text") {
      const text = (block as Record<string, unknown>).text;
      if (typeof text === "string") parts.push(text);
    }
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

export function extractDetails(result: unknown): Record<string, unknown> | undefined {
  if (!result || typeof result !== "object") return undefined;
  const details = (result as Record<string, unknown>).details;
  if (details && typeof details === "object" && !Array.isArray(details)) {
    return details as Record<string, unknown>;
  }
  return undefined;
}

export function parseTaskReceipt(result: unknown): ParsedTaskReceipt | undefined {
  const details = extractDetails(result);
  if (!details || details.kind !== "task-receipt") return undefined;
  if (typeof details.taskId !== "string" || typeof details.tool !== "string") return undefined;
  return {
    kind: "task-receipt",
    taskId: details.taskId,
    tool: details.tool,
    status: typeof details.status === "string" ? details.status : "running",
    elapsedMs: typeof details.elapsedMs === "number" ? details.elapsedMs : undefined,
    progress: details.progress,
  };
}

export function parseTaskResultDetails(details: unknown): ParsedTaskResultDetails | undefined {
  if (!details || typeof details !== "object" || Array.isArray(details)) return undefined;
  const rec = details as Record<string, unknown>;
  if (typeof rec.taskId !== "string" || typeof rec.tool !== "string") return undefined;
  const status = rec.status;
  if (status !== "completed" && status !== "failed" && status !== "cancelled") return undefined;
  return {
    taskId: rec.taskId,
    receiptId: typeof rec.receiptId === "string" ? rec.receiptId : undefined,
    tool: rec.tool,
    status,
    cancelledByUser: typeof rec.cancelledByUser === "boolean" ? rec.cancelledByUser : undefined,
    elapsedMs: typeof rec.elapsedMs === "number" ? rec.elapsedMs : undefined,
    toolCallId: typeof rec.toolCallId === "string" ? rec.toolCallId : undefined,
    isError: typeof rec.isError === "boolean" ? rec.isError : undefined,
    result: rec.result,
    nestedCalls: rec.nestedCalls,
  };
}

export function extractBashExitCode(result: unknown): number | null {
  if (!result || typeof result !== "object") return null;
  const rec = result as Record<string, unknown>;
  const details = extractDetails(result);
  if (details) {
    if (typeof details.exitCode === "number") return details.exitCode;
    if (typeof details.exit_code === "number") return details.exit_code;
    if (details.exitCode === null || details.exit_code === null) return null;
  }
  const structured = rec.structuredContent;
  if (structured && typeof structured === "object" && !Array.isArray(structured)) {
    const s = structured as Record<string, unknown>;
    if (typeof s.exit_code === "number") return s.exit_code;
    if (typeof s.exitCode === "number") return s.exitCode;
  }
  if (typeof rec.exitCode === "number") return rec.exitCode;
  if (typeof rec.code === "number") return rec.code;
  return null;
}

export function extractMcpIdentity(toolName: string): McpToolIdentity | undefined {
  if (!toolName.startsWith("mcp__")) return undefined;
  const rest = toolName.slice("mcp__".length);
  const sep = rest.indexOf("__");
  if (sep <= 0 || sep >= rest.length - 2) return undefined;
  return {
    server: rest.slice(0, sep),
    tool: rest.slice(sep + 2),
  };
}

export function formatCodemodeText(
  code: string | undefined,
  nestedCalls: readonly NestedCallSummary[],
  outputText: string | undefined,
): string {
  const sections: string[] = [];
  if (code) {
    const lines = code.trim().split("\n");
    const preview = lines.length > 18 ? `${lines.slice(0, 18).join("\n")}\n// ... (${lines.length - 18} more lines)` : code.trim();
    sections.push(`\`\`\`js\n${preview}\n\`\`\``);
  }
  if (nestedCalls.length > 0) {
    const callLines = nestedCalls.map((c) => {
      const tag = c.status === "running" ? "running" : c.status === "failed" ? "failed" : "done";
      return `- ${c.toolName} (${tag})`;
    });
    sections.push(`Nested calls (${nestedCalls.length}):\n${callLines.join("\n")}`);
  }
  if (outputText?.trim()) {
    sections.push(outputText.trim());
  }
  return sections.join("\n\n");
}

export interface ToolMapContext {
  childSessionId?: string;
  subAgentType?: string;
  nestedCalls?: readonly NestedCallSummary[];
  overrideOutput?: string;
  overrideExitCode?: number | null;
}

export function mapEpiToolDetail(
  toolName: string,
  rawArgs: unknown,
  result: unknown,
  ctx: ToolMapContext = {},
): ProviderToolCallDetail {
  const args = omitNulls(rawArgs);
  const text = ctx.overrideOutput ?? extractTextFromResult(result);

  switch (toolName) {
    case "read": {
      const parsed = ReadArgsSchema.safeParse(args);
      if (parsed.success) {
        return {
          type: "read",
          filePath: parsed.data.path,
          content: text,
          offset: parsed.data.offset,
          limit: parsed.data.limit,
        };
      }
      break;
    }

    case "write": {
      const parsed = WriteArgsSchema.safeParse(args);
      if (parsed.success) {
        return {
          type: "write",
          filePath: parsed.data.path,
          content: parsed.data.content,
        };
      }
      break;
    }

    case "edit": {
      const parsed = EditArgsSchema.safeParse(args);
      const details = extractDetails(result);
      const unifiedDiff = typeof details?.diff === "string" ? details.diff : undefined;
      if (parsed.success) {
        const first = parsed.data.edits[0];
        return {
          type: "edit",
          filePath: parsed.data.path,
          oldString: first?.oldText,
          newString: first?.newText,
          unifiedDiff,
        };
      }
      const legacy = LegacyEditArgsSchema.safeParse(args);
      if (legacy.success) {
        return {
          type: "edit",
          filePath: legacy.data.path,
          oldString: legacy.data.oldText ?? legacy.data.old_string ?? legacy.data.oldString,
          newString: legacy.data.newText ?? legacy.data.new_string ?? legacy.data.newString,
          unifiedDiff,
        };
      }
      break;
    }

    case "bash": {
      const parsed = BashArgsSchema.safeParse(args);
      if (parsed.success) {
        return {
          type: "shell",
          command: parsed.data.command,
          output: text,
          exitCode: ctx.overrideExitCode !== undefined ? ctx.overrideExitCode : extractBashExitCode(result),
        };
      }
      break;
    }

    case "web_run": {
      const parsed = WebRunArgsSchema.safeParse(args);
      if (parsed.success) {
        const d = parsed.data;
        const queries = [
          ...(d.search_query?.map((q) => q.q) ?? []),
          ...(d.image_query?.map((q) => q.q) ?? []),
        ].filter(Boolean);
        if (queries.length > 0) {
          return {
            type: "search",
            toolName: "web_search",
            query: queries.join(" · "),
            content: text,
          };
        }
        if (
          d.open &&
          d.open.length === 1 &&
          !d.click?.length &&
          !d.find?.length &&
          !d.screenshot?.length &&
          /^https?:\/\//i.test(d.open[0].ref_id)
        ) {
          return {
            type: "fetch",
            url: d.open[0].ref_id,
            result: text,
          };
        }
        const summaryParts: string[] = [];
        if (d.open?.length) summaryParts.push(`open: ${d.open.map((o) => o.ref_id).join(", ")}`);
        if (d.find?.length) summaryParts.push(`find: ${d.find.map((f) => f.pattern).join(", ")}`);
        if (d.click?.length) summaryParts.push(`click: ${d.click.map((c) => `#${c.id}`).join(", ")}`);
        if (d.screenshot?.length) summaryParts.push(`screenshot: p${d.screenshot.map((s) => s.pageno).join(",")}`);
        return {
          type: "plain_text",
          icon: "search",
          label: summaryParts.length > 0 ? `Web (${summaryParts.join(" · ")})` : "Web",
          text: text ?? "",
        };
      }
      break;
    }

    case "codemode": {
      const parsed = CodemodeArgsSchema.safeParse(args);
      return {
        type: "plain_text",
        icon: "square_terminal",
        label: "Codemode",
        text: formatCodemodeText(parsed.success ? parsed.data.code : undefined, ctx.nestedCalls ?? [], text),
      };
    }

    case "subagent": {
      const parsed = SubagentArgsSchema.safeParse(args);
      if (parsed.success) {
        const prompt = parsed.data.prompt;
        const isFollowup = Boolean(parsed.data.task_id);
        const steeringAck = typeof text === "string" && text.startsWith("Message queued for ");
        if (isFollowup && steeringAck && !ctx.childSessionId) {
          return {
            type: "plain_text",
            icon: "bot",
            label: `Steer subagent (${parsed.data.task_id})`,
            text: `${prompt}\n\n${text}`,
          };
        }
        return {
          type: "sub_agent",
          subAgentType: ctx.subAgentType ?? parsed.data.model ?? (isFollowup ? `resume ${parsed.data.task_id}` : "subagent"),
          description: prompt,
          ...(ctx.childSessionId ? { childSessionId: ctx.childSessionId } : {}),
          log: text ?? "",
        };
      }
      break;
    }

    case "wait": {
      return {
        type: "plain_text",
        icon: "wrench",
        label: "Wait for tasks",
        text: text ?? "",
      };
    }

    case "cancel": {
      const parsed = CancelArgsSchema.safeParse(args);
      return {
        type: "plain_text",
        icon: "wrench",
        label: parsed.success ? `Cancel ${parsed.data.task_id}` : "Cancel task",
        text: text ?? "",
      };
    }

    case "find": {
      const parsed = FindArgsSchema.safeParse(args);
      if (parsed.success) {
        return { type: "search", toolName: "search", query: parsed.data.pattern, content: text };
      }
      break;
    }

    case "grep": {
      const parsed = GrepArgsSchema.safeParse(args);
      if (parsed.success) {
        return { type: "search", toolName: "grep", query: parsed.data.pattern, content: text };
      }
      break;
    }

    case "ls": {
      const parsed = LsArgsSchema.safeParse(args);
      if (parsed.success) {
        return { type: "search", query: parsed.data.path ?? "ls", content: text };
      }
      break;
    }
  }

  return {
    type: "unknown",
    input: toJsonValue(rawArgs ?? null),
    output: toJsonValue(result ?? null),
  };
}

export function stripFailedSearchDuplicate(detail: ProviderToolCallDetail, errorText: string): ProviderToolCallDetail {
  if (detail.type === "search" && detail.content === errorText) {
    return { ...detail, content: undefined };
  }
  return detail;
}

export function getUserMessageText(content: string | Array<{ type: string; text?: string }> | unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (
      block &&
      typeof block === "object" &&
      (block as Record<string, unknown>).type === "text" &&
      typeof (block as Record<string, unknown>).text === "string"
    ) {
      parts.push((block as Record<string, unknown>).text as string);
    }
  }
  return parts.join("\n\n");
}
