import type { EpiEventReducer } from "./reducer.js";
import { type EpiTaskCoordinator, makeChildSessionId } from "./tasks.js";
import { extractTextFromResult, parseTaskReceipt, parseTaskResultDetails } from "./tools.js";
import type { EpiSessionEntry } from "./types.js";

/**
 * Walk `parentId` backward from `leafId` to reconstruct the exact active branch in chronological
 * order.
 *
 * Strict restoration rules:
 * - `entries.length === 0` returns `[]`.
 * - `leafId === null` explicitly means an empty branch (e.g. rewound before the first entry).
 * - A non-null `leafId` that does not exist in `entries` throws so restoration fails rather than
 *   silently replaying abandoned branches.
 */
export function extractActiveBranch(
  entries: readonly EpiSessionEntry[],
  leafId: string | null | undefined,
): EpiSessionEntry[] {
  if (entries.length === 0) return [];
  if (leafId === null) return [];
  if (typeof leafId !== "string" || !leafId) {
    throw new Error("Cannot restore EPI session branch: missing active leafId");
  }

  const byId = new Map<string, EpiSessionEntry>();
  for (const entry of entries) {
    if (entry.id) byId.set(entry.id, entry);
  }
  if (!byId.has(leafId)) {
    throw new Error(`Cannot restore EPI session branch: leafId "${leafId}" not found in session entries`);
  }

  const chain: EpiSessionEntry[] = [];
  const visited = new Set<string>();
  let cursor: string | null | undefined = leafId;
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    const entry = byId.get(cursor);
    if (!entry) break;
    chain.push(entry);
    cursor = entry.parentId;
  }
  chain.reverse();
  return chain;
}

interface ReplaySubagentRecord {
  readonly taskId: string;
  readonly receiptId: string;
  readonly toolCallId: string;
  readonly prompt: string;
  readonly model?: string;
  answerText?: string;
  status: "completed" | "failed" | "canceled";
}

function readTaskResultEntry(entry: EpiSessionEntry): { details: unknown; content: unknown } | null {
  // Persisted EPI JSONL stores custom messages as `{ type: "custom_message", customType, content, details }`.
  if (entry.type === "custom_message" && entry.customType === "task-result") {
    return { details: entry.details, content: entry.content };
  }
  // Also accept live-shaped message entries for in-memory snapshots or synthetic fixtures.
  if (entry.type === "message" && entry.message?.role === "custom" && entry.message.customType === "task-result") {
    return { details: entry.message.details, content: entry.message.content };
  }
  return null;
}

/**
 * Replay the active EPI branch into the root reducer and reconstruct summary-only subagent
 * children for historical runs whose in-memory child transcripts are no longer present.
 */
export async function replayActiveBranch(options: {
  epiSessionId: string;
  entries: readonly EpiSessionEntry[];
  leafId: string | null | undefined;
  reducer: EpiEventReducer;
  tasks: EpiTaskCoordinator;
}): Promise<void> {
  const branch = extractActiveBranch(options.entries, options.leafId);

  // First pass: collect subagent call prompts, committed receipts, and final task-results on this branch.
  const subagentArgsByCallId = new Map<string, { prompt: string; model?: string; taskId?: string }>();
  const subagentRunsByReceiptId = new Map<string, ReplaySubagentRecord>();
  const latestRunByTaskId = new Map<string, ReplaySubagentRecord>();

  for (const entry of branch) {
    if (entry.type === "message" && entry.message?.role === "assistant") {
      for (const block of entry.message.content) {
        if (
          block.type === "toolCall" &&
          block.name === "subagent" &&
          block.arguments &&
          typeof block.arguments === "object"
        ) {
          const args = block.arguments as Record<string, unknown>;
          subagentArgsByCallId.set(block.id, {
            prompt: typeof args.prompt === "string" ? args.prompt : "",
            model: typeof args.model === "string" ? args.model : undefined,
            taskId: typeof args.task_id === "string" ? args.task_id : undefined,
          });
        }
      }
    } else if (
      entry.type === "message" &&
      entry.message?.role === "toolResult" &&
      entry.message.toolName === "subagent"
    ) {
      const receipt = !entry.message.isError
        ? parseTaskReceipt({ content: entry.message.content, details: entry.message.details })
        : undefined;
      if (receipt && entry.id) {
        const callArgs = subagentArgsByCallId.get(entry.message.toolCallId);
        const rec: ReplaySubagentRecord = {
          taskId: receipt.taskId,
          receiptId: entry.id,
          toolCallId: entry.message.toolCallId,
          prompt: callArgs?.prompt ?? "",
          model: callArgs?.model,
          // A yielded subagent receipt without a committed task-result was cancelled or interrupted
          // before completion; task-result below upgrades it to completed/failed/canceled.
          status: "canceled",
        };
        subagentRunsByReceiptId.set(entry.id, rec);
        latestRunByTaskId.set(receipt.taskId, rec);
      }
    } else {
      const taskResult = readTaskResultEntry(entry);
      if (taskResult) {
        const details = parseTaskResultDetails(taskResult.details);
        if (details && details.tool === "subagent") {
          const rec = details.receiptId
            ? subagentRunsByReceiptId.get(details.receiptId)
            : latestRunByTaskId.get(details.taskId);
          if (rec) {
            rec.answerText = extractTextFromResult({ content: taskResult.content });
            rec.status =
              details.status === "cancelled"
                ? "canceled"
                : details.status === "failed" || details.isError
                  ? "failed"
                  : "completed";
          }
        }
      }
    }
  }

  // Build toolCallId -> childSessionId links so replayed parent subagent cards link directly to
  // their reconstructed historical summary children.
  const subagentLinks = new Map<string, { childSessionId: string; subAgentType?: string }>();
  for (const run of subagentRunsByReceiptId.values()) {
    subagentLinks.set(run.toolCallId, {
      childSessionId: makeChildSessionId(options.epiSessionId, run.receiptId),
      ...(run.model ? { subAgentType: run.model } : {}),
    });
  }

  // Replay root timeline entries with revertToken on user messages and linked subagent child IDs.
  await options.reducer.replayEntries(branch, {
    includeUserRevertTokens: true,
    subagentLinks,
  });

  // Emit complete summary child lifecycles for imported/replayed subagent runs.
  for (const run of subagentRunsByReceiptId.values()) {
    options.tasks.replayImportedSubagentSummary({
      epiSessionId: options.epiSessionId,
      receiptId: run.receiptId,
      toolCallId: run.toolCallId,
      title: run.model ?? "subagent",
      description: run.prompt || `Subagent (${run.taskId})`,
      answerText: run.answerText,
      status: run.status,
    });
  }
}
