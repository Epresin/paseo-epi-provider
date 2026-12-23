import type { ProviderEvent, ProviderTimelineItem, ProviderToolCallDetail } from "@getpaseo/plugin/server/provider";
import { type ExtractedImage, materializeImageMarkdown, splitToolResultImages } from "./images.js";
import {
  extractBashExitCode,
  extractMcpIdentity,
  extractTextFromResult,
  getUserMessageText,
  mapEpiToolDetail,
  type NestedCallSummary,
  parseTaskReceipt,
  parseTaskResultDetails,
  parseWaitProgressSections,
  stripFailedSearchDuplicate,
} from "./tools.js";
import type { EpiAgentMessage, EpiAssistantMessageEvent, EpiRpcEvent, EpiSessionEntry } from "./types.js";

interface ActiveToolRecord {
  readonly callId: string;
  readonly toolName: string;
  readonly args: unknown;
  readonly turnSeq: number;
  readonly nestedCalls: NestedCallSummary[];
  receiptTaskId?: string;
  childSessionId?: string;
  subAgentType?: string;
  accumulatedOutput?: string;
  finalizedInTurn?: boolean;
}

interface StreamedTextBlock {
  readonly id: string;
  text: string;
}

export interface ReducerCallbacks {
  onEmit: (event: ProviderEvent) => void;
  /** True for child subsessions (root uses extension SUBMITTED_USER_ENTRY markers for revert tokens). */
  emitLiveUserMessages?: boolean;
  onTaskReceipt?: (info: { taskId: string; tool: string; toolCallId: string; args: unknown }) => void;
  onTaskResult?: (info: {
    taskId: string;
    receiptId?: string;
    tool: string;
    status: "completed" | "failed" | "cancelled";
    isError: boolean;
    toolCallId?: string;
    text: string;
    details: unknown;
  }) => boolean; // returns true if represented by a child subsession (suppress verbose duplicate card)
  onScheduleAsync?: (work: (emitDirect: (event: ProviderEvent) => void) => Promise<void>) => void;
  onFirstToken?: () => void;
  onToolStarted?: () => void;
}

const MAX_RETAINED_COMMANDS = 64;

/**
 * Shared live + replay event reducer for a single EPI session (either root or child subsession).
 * Emits cumulative `timeline.item` snapshots per stable item ID as required by Paseo's plugin
 * provider protocol, folds nested Codemode tool calls by `parentToolCallId`, and enforces
 * Paseo's same-turn tool-card update boundary.
 */
export class EpiEventReducer {
  private readonly sessionId: string;
  private readonly callbacks: ReducerCallbacks;
  private readonly activeTools = new Map<string, ActiveToolRecord>();
  private readonly nestedOwners = new Map<string, string>();
  private readonly backgroundByTaskId = new Map<string, ActiveToolRecord>();
  private readonly bashCommandByTaskId = new Map<string, string>();
  private readonly committedEntryIds = new Set<string>();

  private turnSeq = 0;
  private itemSeq = 0;
  private activeAssistantBaseId: string | null = null;
  private readonly streamedTextByIndex = new Map<number, StreamedTextBlock>();
  private readonly streamedReasoningByIndex = new Map<number, StreamedTextBlock>();

  constructor(sessionId: string, callbacks: ReducerCallbacks) {
    this.sessionId = sessionId;
    this.callbacks = callbacks;
  }

  beginTurn(): void {
    this.turnSeq += 1;
    this.resetStreamingBuffers();
    // Prune finalized tool records from prior turns so long sessions never accumulate unbounded state.
    for (const [callId, record] of this.activeTools) {
      if (record.finalizedInTurn && (!record.receiptTaskId || this.backgroundByTaskId.get(record.receiptTaskId) !== record)) {
        this.activeTools.delete(callId);
      }
    }
  }

  /**
   * Before a Paseo turn settles, finalize any tool cards launched in that turn that yielded to
   * background (`TaskReceipt`) so they never remain permanently "running" across Paseo turns.
   */
  finalizeBackgroundCardsForTurn(): void {
    for (const record of this.backgroundByTaskId.values()) {
      if (record.turnSeq !== this.turnSeq || record.finalizedInTurn) continue;
      record.finalizedInTurn = true;
      if (record.toolName === "subagent") {
        // Subagents track ongoing work on their independent Paseo child session.
        this.emitToolCard(record, "completed", null, {
          overrideOutput: record.accumulatedOutput || `Continuing in background · ${record.receiptTaskId}`,
        });
        continue;
      }
      const note = `Continuing in background · ${record.receiptTaskId}`;
      const combined = record.accumulatedOutput ? `${record.accumulatedOutput}\n\n[${note}]` : `[${note}]`;
      this.emitToolCard(record, "completed", null, {
        overrideOutput: combined,
        overrideExitCode: null,
      });
    }
  }

  /**
   * Reconcile a model or user cancellation where `task-result` may have been withdrawn so the
   * originating launch card (if still in the same turn) settles as `canceled` instead of `completed`.
   */
  markTaskCancelled(taskId: string, toolCallId?: string): void {
    const record =
      (toolCallId ? this.activeTools.get(toolCallId) : undefined) ?? this.backgroundByTaskId.get(taskId);
    if (!record) return;
    if (this.backgroundByTaskId.get(taskId) === record) {
      this.backgroundByTaskId.delete(taskId);
    }
    this.activeTools.delete(record.callId);
    if (record.turnSeq === this.turnSeq && !record.finalizedInTurn) {
      record.finalizedInTurn = true;
      const note = record.accumulatedOutput ? `${record.accumulatedOutput}\n\n[Task cancelled.]` : "Task cancelled.";
      this.emitToolCard(record, "canceled", null, { overrideOutput: note, overrideExitCode: null });
    }
  }

  /** Link a committed subagent child session ID onto its spawning parent tool card (if same turn). */
  linkSubagentChild(toolCallId: string, childSessionId: string, subAgentType?: string): void {
    const record = this.activeTools.get(toolCallId);
    if (!record) return;
    record.childSessionId = childSessionId;
    if (subAgentType) record.subAgentType = subAgentType;
    if (record.turnSeq === this.turnSeq) {
      this.emitToolCard(record, record.finalizedInTurn ? "completed" : "running", null);
    }
  }

  /** Reconcile a full or partial committed entry list (replay or subsession snapshot). */
  async replayEntries(
    entries: readonly EpiSessionEntry[],
    options: {
      includeUserRevertTokens?: boolean;
      fromIndex?: number;
      subagentLinks?: ReadonlyMap<string, { childSessionId: string; subAgentType?: string }>;
    } = {},
  ): Promise<void> {
    const start = Math.max(0, options.fromIndex ?? 0);
    for (let i = start; i < entries.length; i += 1) {
      const entry = entries[i];
      if (!entry) continue;
      if (entry.id && this.committedEntryIds.has(entry.id)) continue;
      if (entry.id) this.committedEntryIds.add(entry.id);

      if (entry.type === "message" && entry.message) {
        if (entry.message.role === "user") {
          this.turnSeq += 1;
        }
        await this.reduceCommittedMessage(entry.message, {
          entryId: entry.id,
          timestamp: entry.timestamp,
          includeUserRevertToken: options.includeUserRevertTokens,
          subagentLinks: options.subagentLinks,
        });
      } else if (entry.type === "custom_message" && entry.display !== false) {
        const msg: EpiAgentMessage = {
          role: "custom",
          customType: entry.customType,
          content: entry.content ?? "",
          details: entry.details,
          display: entry.display,
        };
        await this.reduceCommittedMessage(msg, {
          entryId: entry.id,
          timestamp: entry.timestamp,
          subagentLinks: options.subagentLinks,
        });
      } else if (entry.type === "compaction") {
        this.emitTimeline(
          {
            id: entry.id ? `compaction-${entry.id}` : this.nextId("compaction"),
            type: "compaction",
            status: "completed",
            trigger: "auto",
            ...(typeof entry.tokensBefore === "number" ? { preTokens: entry.tokensBefore } : {}),
          },
          entry.timestamp,
        );
      }
    }
  }

  /** Reconcile a provisional streaming message from a subsession snapshot. */
  applyStreamingSnapshot(message: EpiAgentMessage | undefined): void {
    if (!message || message.role !== "assistant") return;
    this.activeAssistantBaseId ??= message.responseId || this.nextId("assistant");
    for (let index = 0; index < message.content.length; index += 1) {
      const part = message.content[index];
      if (!part) continue;
      if (part.type === "thinking" && part.thinking) {
        const block = this.getOrCreateReasoningBlock(index);
        block.text = part.thinking;
        this.emitTimeline({
          id: block.id,
          type: "reasoning",
          text: block.text,
        });
      } else if (part.type === "text" && part.text) {
        const block = this.getOrCreateTextBlock(index);
        block.text = part.text;
        this.emitTimeline({
          id: block.id,
          type: "assistant_message",
          text: block.text,
          messageId: block.id,
        });
      }
    }
  }

  /** Reduce a live EPI RPC event into Paseo timeline items. */
  handleLiveEvent(event: EpiRpcEvent): void {
    switch (event.type) {
      case "message_start": {
        if (event.message.role === "assistant") {
          this.resetStreamingBuffers();
          this.activeAssistantBaseId = event.message.responseId || this.nextId("assistant");
        }
        return;
      }

      case "message_update": {
        this.handleAssistantDelta(event.assistantMessageEvent);
        return;
      }

      case "message_end": {
        const msg = event.message;
        if (msg.role === "assistant") {
          this.reconcileFinalAssistant(msg);
          this.resetStreamingBuffers();
          return;
        }
        if (msg.role === "user") {
          if (this.callbacks.emitLiveUserMessages) {
            const text = getUserMessageText(msg.content);
            if (text) {
              this.emitTimeline({
                id: this.nextId("user"),
                type: "user_message",
                text,
              });
            }
          }
          return;
        }
        if (msg.role === "toolResult") {
          this.handleCommittedToolResult(msg);
          return;
        }
        if (msg.role === "custom") {
          this.handleCustomMessage(msg);
          return;
        }
        if (msg.role === "bashExecution") {
          this.emitBashExecution(msg);
          return;
        }
        return;
      }

      case "tool_execution_start": {
        // Check nested calls BEFORE resetting streaming buffers so unrelated background Codemode
        // tool executions never disrupt active assistant text streaming.
        if (event.parentToolCallId) {
          this.handleNestedToolStart(event.parentToolCallId, event.toolCallId, event.toolName);
          return;
        }
        this.resetStreamingBuffers();
        this.callbacks.onToolStarted?.();
        const record: ActiveToolRecord = {
          callId: event.toolCallId,
          toolName: event.toolName,
          args: event.args,
          turnSeq: this.turnSeq,
          nestedCalls: [],
        };
        this.activeTools.set(event.toolCallId, record);
        this.emitToolCard(record, "running", null);
        return;
      }

      case "tool_execution_update": {
        if (event.parentToolCallId) return;
        const record = this.activeTools.get(event.toolCallId);
        if (!record) return;
        const { result } = splitToolResultImages(event.partialResult);
        const partialText = extractTextFromResult(result);
        if (partialText !== undefined) {
          record.accumulatedOutput = partialText;
        }
        this.emitToolCard(record, "running", result);
        return;
      }

      case "tool_execution_end": {
        if (event.parentToolCallId) {
          this.handleNestedToolEnd(event.parentToolCallId, event.toolCallId, Boolean(event.isError));
          return;
        }
        const record =
          this.activeTools.get(event.toolCallId) ??
          ({
            callId: event.toolCallId,
            toolName: event.toolName,
            args: null,
            turnSeq: this.turnSeq,
            nestedCalls: [],
          } satisfies ActiveToolRecord);
        this.activeTools.set(event.toolCallId, record);

        const { images, result } = splitToolResultImages(event.result);
        if (!event.isError) {
          this.mergeWaitProgress(result);
        }

        const receipt = !event.isError ? parseTaskReceipt(result) : undefined;
        if (receipt) {
          record.receiptTaskId = receipt.taskId;
          const previewText = extractTextFromResult(result);
          if (previewText) record.accumulatedOutput = previewText;
          this.backgroundByTaskId.set(receipt.taskId, record);
          this.rememberBashCommand(receipt.taskId, record);
          this.callbacks.onTaskReceipt?.({
            taskId: receipt.taskId,
            tool: receipt.tool,
            toolCallId: record.callId,
            args: record.args,
          });
          // Keep card running while originating turn is still active; finalizeBackgroundCardsForTurn()
          // settles it cleanly if the turn ends before the background task finishes.
          this.emitToolCard(record, "running", result);
        } else {
          this.emitToolCard(record, event.isError ? "failed" : "completed", result);
          this.activeTools.delete(event.toolCallId);
        }

        if (images.length > 0) {
          this.scheduleImages(images);
        }
        return;
      }

      case "compaction_start": {
        this.emitTimeline({
          id: this.nextId("compaction"),
          type: "compaction",
          status: "loading",
          trigger: event.reason === "manual" ? "manual" : "auto",
        });
        return;
      }

      case "compaction_end": {
        if (event.aborted || event.errorMessage) {
          this.emitTimeline({
            id: this.nextId("compaction-err"),
            type: "notification",
            level: "warning",
            message: event.errorMessage
              ? `Compaction failed: ${event.errorMessage}`
              : "Compaction aborted.",
          });
          return;
        }
        this.emitTimeline({
          id: this.nextId("compaction"),
          type: "compaction",
          status: "completed",
          trigger: event.reason === "manual" ? "manual" : "auto",
          ...(typeof event.result?.tokensBefore === "number" ? { preTokens: event.result.tokensBefore } : {}),
        });
        return;
      }

      case "auto_retry_start": {
        this.emitTimeline({
          id: this.nextId("retry"),
          type: "error",
          message: `Provider retry (attempt ${event.attempt}/${event.maxAttempts}): ${event.errorMessage}`,
        });
        return;
      }

      case "entry_appended": {
        if (event.entry?.id) {
          this.committedEntryIds.add(event.entry.id);
        }
        return;
      }
    }
  }

  /**
   * Settle tool calls whose committed `toolResult` arrives via `message_end` — covers both
   * snapshot-in-progress child tool calls and extension-replaced/rejected receipts.
   */
  private handleCommittedToolResult(msg: Extract<EpiAgentMessage, { role: "toolResult" }>): void {
    const record = this.activeTools.get(msg.toolCallId);
    if (!record) return;

    const { images, result } = splitToolResultImages({
      content: msg.content,
      details: msg.details,
    });

    if (record.receiptTaskId) {
      // If an extension replaced or rejected the receipt at message_end, EPI abandons the task;
      // settle the card as failed and stop tracking it as a background task.
      const stillReceipt = !msg.isError && Boolean(parseTaskReceipt(result));
      if (!stillReceipt) {
        if (this.backgroundByTaskId.get(record.receiptTaskId) === record) {
          this.backgroundByTaskId.delete(record.receiptTaskId);
        }
        this.activeTools.delete(msg.toolCallId);
        if (record.turnSeq === this.turnSeq) {
          record.finalizedInTurn = true;
          this.emitToolCard(record, msg.isError ? "failed" : "completed", result);
        }
      }
      return;
    }

    // Settle a tool call that was opened during snapshot replay before its toolResult committed.
    this.activeTools.delete(msg.toolCallId);
    if (!msg.isError) {
      this.mergeWaitProgress(result);
    }
    const receipt = !msg.isError ? parseTaskReceipt(result) : undefined;
    if (receipt) {
      record.receiptTaskId = receipt.taskId;
      record.accumulatedOutput = extractTextFromResult(result);
      this.backgroundByTaskId.set(receipt.taskId, record);
      this.rememberBashCommand(receipt.taskId, record);
      this.activeTools.set(msg.toolCallId, record);
      this.emitToolCard(record, "running", result);
    } else {
      this.emitToolCard(record, msg.isError ? "failed" : "completed", result);
    }
    if (images.length > 0) {
      this.scheduleImages(images);
    }
  }

  private mergeWaitProgress(result: unknown): void {
    const sections = parseWaitProgressSections(result);
    for (const section of sections) {
      const tracked = this.backgroundByTaskId.get(section.taskId);
      if (!tracked) continue;
      tracked.accumulatedOutput = tracked.accumulatedOutput
        ? `${tracked.accumulatedOutput}\n\n${section.text}`
        : section.text;
    }
  }

  private rememberBashCommand(taskId: string, record: ActiveToolRecord): void {
    if (record.toolName !== "bash" || !record.args || typeof record.args !== "object") return;
    const cmd = (record.args as Record<string, unknown>).command;
    if (typeof cmd !== "string" || !cmd) return;
    this.bashCommandByTaskId.delete(taskId);
    this.bashCommandByTaskId.set(taskId, cmd);
    if (this.bashCommandByTaskId.size > MAX_RETAINED_COMMANDS) {
      const oldest = this.bashCommandByTaskId.keys().next().value;
      if (oldest !== undefined) this.bashCommandByTaskId.delete(oldest);
    }
  }

  private getOrCreateTextBlock(contentIndex: number): StreamedTextBlock {
    let block = this.streamedTextByIndex.get(contentIndex);
    if (!block) {
      const id =
        contentIndex === 0 && this.activeAssistantBaseId
          ? this.activeAssistantBaseId
          : this.nextId("assistant");
      block = { id, text: "" };
      this.streamedTextByIndex.set(contentIndex, block);
    }
    return block;
  }

  private getOrCreateReasoningBlock(contentIndex: number): StreamedTextBlock {
    let block = this.streamedReasoningByIndex.get(contentIndex);
    if (!block) {
      block = { id: this.nextId("reasoning"), text: "" };
      this.streamedReasoningByIndex.set(contentIndex, block);
    }
    return block;
  }

  private handleAssistantDelta(ev: EpiAssistantMessageEvent): void {
    switch (ev.type) {
      case "thinking_start": {
        this.getOrCreateReasoningBlock(ev.contentIndex ?? 0);
        return;
      }
      case "thinking_delta": {
        if (!ev.delta) return;
        this.callbacks.onFirstToken?.();
        const block = this.getOrCreateReasoningBlock(ev.contentIndex ?? 0);
        block.text += ev.delta;
        this.emitTimeline({
          id: block.id,
          type: "reasoning",
          text: block.text,
        });
        return;
      }
      case "thinking_end": {
        return;
      }
      case "text_start": {
        this.getOrCreateTextBlock(ev.contentIndex ?? 0);
        return;
      }
      case "text_delta": {
        if (!ev.delta) return;
        this.callbacks.onFirstToken?.();
        const block = this.getOrCreateTextBlock(ev.contentIndex ?? 0);
        block.text += ev.delta;
        this.emitTimeline({
          id: block.id,
          type: "assistant_message",
          text: block.text,
          messageId: block.id,
        });
        return;
      }
      case "text_end": {
        return;
      }
    }
  }

  /**
   * Reconcile final assistant text blocks without ever triggering Paseo's non-prefix snapshot
   * duplication: only emit on an existing block ID when the final text extends what was already
   * streamed, or emit a new block if nothing was streamed for that index.
   */
  private reconcileFinalAssistant(msg: Extract<EpiAgentMessage, { role: "assistant" }>): void {
    for (let index = 0; index < msg.content.length; index += 1) {
      const part = msg.content[index];
      if (!part || part.type !== "text" || !part.text) continue;
      const streamed = this.streamedTextByIndex.get(index);
      if (!streamed || streamed.text.length === 0) {
        const id = streamed?.id ?? (index === 0 && msg.responseId ? msg.responseId : this.nextId("assistant"));
        this.emitTimeline({
          id,
          type: "assistant_message",
          text: part.text,
          messageId: id,
        });
        continue;
      }
      if (part.text !== streamed.text && part.text.startsWith(streamed.text)) {
        streamed.text = part.text;
        this.emitTimeline({
          id: streamed.id,
          type: "assistant_message",
          text: part.text,
          messageId: streamed.id,
        });
      }
    }
  }

  private handleNestedToolStart(parentToolCallId: string, nestedCallId: string, toolName: string): void {
    this.nestedOwners.set(nestedCallId, parentToolCallId);
    const parent = this.activeTools.get(parentToolCallId);
    if (!parent) return;
    parent.nestedCalls.push({ toolCallId: nestedCallId, toolName, status: "running" });
    if (parent.turnSeq === this.turnSeq && !parent.finalizedInTurn) {
      this.emitToolCard(parent, "running", null);
    }
  }

  private handleNestedToolEnd(parentToolCallId: string, nestedCallId: string, isError: boolean): void {
    const ownerId = this.nestedOwners.get(nestedCallId) ?? parentToolCallId;
    this.nestedOwners.delete(nestedCallId);
    const parent = this.activeTools.get(ownerId);
    if (!parent) return;
    const entry = parent.nestedCalls.find((c) => c.toolCallId === nestedCallId);
    if (entry) {
      entry.status = isError ? "failed" : "completed";
    }
    if (parent.turnSeq === this.turnSeq && !parent.finalizedInTurn) {
      this.emitToolCard(parent, "running", null);
    }
  }

  private handleCustomMessage(
    msg: Extract<EpiAgentMessage, { role: "custom" }>,
    timestamp?: string,
    replayImagesOut?: ExtractedImage[],
  ): void {
    const { images, result: cleaned } = splitToolResultImages({
      content: msg.content,
      details: msg.details,
    });
    const cleanedContent =
      cleaned && typeof cleaned === "object" && "content" in cleaned
        ? (cleaned as Record<string, unknown>).content
        : msg.content;
    const text = getUserMessageText(cleanedContent);

    if (msg.customType === "task-result") {
      const details = parseTaskResultDetails(msg.details);
      if (details) {
        const suppressed = this.callbacks.onTaskResult?.({
          taskId: details.taskId,
          receiptId: details.receiptId,
          tool: details.tool,
          status: details.status,
          isError: Boolean(details.isError),
          toolCallId: details.toolCallId,
          text,
          details: details.result,
        });

        // Match by toolCallId first (exact run), falling back to backgroundByTaskId when taskId matches.
        const byCall = details.toolCallId ? this.activeTools.get(details.toolCallId) : undefined;
        const tracked =
          byCall && byCall.receiptTaskId === details.taskId
            ? byCall
            : this.backgroundByTaskId.get(details.taskId);
        if (tracked && this.backgroundByTaskId.get(details.taskId) === tracked) {
          this.backgroundByTaskId.delete(details.taskId);
        }
        if (tracked) {
          this.activeTools.delete(tracked.callId);
        }

        const failed = details.status === "failed" || Boolean(details.isError);
        const finalStatus = details.status === "cancelled" ? "canceled" : failed ? "failed" : "completed";

        // Same-turn merge: update the launching card in place if still in the originating Paseo turn.
        if (tracked && tracked.turnSeq === this.turnSeq && !tracked.finalizedInTurn) {
          tracked.finalizedInTurn = true;
          // For subagents managed by an independent Paseo child session, keep the parent card compact
          // instead of duplicating the entire child answer text in both parent and child timelines.
          if (suppressed && details.tool === "subagent") {
            this.emitToolCard(
              tracked,
              finalStatus,
              { content: [{ type: "text", text: failed ? text : "" }], details: details.result },
              { overrideOutput: failed ? text : "" },
              timestamp,
            );
          } else {
            const merged =
              tracked.accumulatedOutput && text
                ? `${tracked.accumulatedOutput}\n\n${text}`
                : text || tracked.accumulatedOutput;
            const exitCode = details.tool === "bash" ? extractBashExitCode({ details: details.result }) : undefined;
            this.emitToolCard(
              tracked,
              finalStatus,
              { content: [{ type: "text", text: merged ?? "" }], details: details.result },
              { overrideOutput: merged, ...(exitCode !== undefined ? { overrideExitCode: exitCode } : {}) },
              timestamp,
            );
          }
          this.emitOrCollectImages(images, replayImagesOut);
          return;
        }

        if (suppressed) {
          this.emitOrCollectImages(images, replayImagesOut);
          return;
        }

        // Cross-turn completion: emit a distinct compact result card with its own callId.
        const resultCallId = `task-result-${details.receiptId ?? details.taskId}-${++this.itemSeq}`;
        const combinedCrossTurn =
          tracked?.accumulatedOutput && text && !tracked.finalizedInTurn
            ? `${tracked.accumulatedOutput}\n\n${text}`
            : text;
        if (details.tool === "bash") {
          const exitCode = extractBashExitCode({ details: details.result });
          const cmd =
            (tracked?.args &&
            typeof tracked.args === "object" &&
            "command" in tracked.args &&
            typeof (tracked.args as Record<string, unknown>).command === "string"
              ? ((tracked.args as Record<string, unknown>).command as string)
              : this.bashCommandByTaskId.get(details.taskId)) ?? `bash (${details.taskId})`;
          const detail: ProviderToolCallDetail = {
            type: "shell",
            command: cmd,
            output: combinedCrossTurn,
            exitCode,
          };
          this.emitRawToolCall(resultCallId, "bash", finalStatus, detail, failed ? combinedCrossTurn : null, timestamp);
          this.emitOrCollectImages(images, replayImagesOut);
          return;
        }

        const label = `${details.tool} result · ${details.taskId}`;
        const detail: ProviderToolCallDetail = {
          type: "plain_text",
          icon: details.tool === "subagent" ? "bot" : details.tool === "codemode" ? "square_terminal" : "wrench",
          label,
          text: combinedCrossTurn,
        };
        this.emitRawToolCall(resultCallId, details.tool, finalStatus, detail, failed ? combinedCrossTurn : null, timestamp);
        this.emitOrCollectImages(images, replayImagesOut);
        return;
      }
    }

    if (msg.customType === "task-input") {
      if (text) {
        const id = this.nextId("task-input");
        this.emitRawToolCall(
          id,
          "task-input",
          "completed",
          { type: "plain_text", icon: "wrench", label: "Task requires input", text },
          null,
          timestamp,
        );
      }
      return;
    }

    if (msg.display === false || !text) return;
    const id = this.nextId("custom");
    this.emitRawToolCall(
      id,
      msg.customType ?? "custom",
      "completed",
      { type: "plain_text", icon: "wrench", label: msg.customType ?? "Message", text },
      null,
      timestamp,
    );
  }

  private emitOrCollectImages(images: ExtractedImage[], replayImagesOut?: ExtractedImage[]): void {
    if (images.length === 0) return;
    if (replayImagesOut) {
      replayImagesOut.push(...images);
    } else {
      this.scheduleImages(images);
    }
  }

  private scheduleImages(images: ExtractedImage[]): void {
    const schedule = this.callbacks.onScheduleAsync;
    const emitImages = async (emitDirect: (event: ProviderEvent) => void) => {
      for (const image of images) {
        const md = await materializeImageMarkdown(image);
        if (!md) continue;
        const imgId = this.nextId("img");
        emitDirect({
          type: "timeline.item",
          sessionId: this.sessionId,
          item: {
            id: imgId,
            type: "assistant_message",
            text: md,
            messageId: imgId,
          },
        });
      }
    };
    if (schedule) schedule(emitImages);
    else void emitImages((ev) => this.callbacks.onEmit(ev));
  }

  private async reduceCommittedMessage(
    msg: EpiAgentMessage,
    meta: {
      entryId?: string;
      timestamp?: string;
      includeUserRevertToken?: boolean;
      subagentLinks?: ReadonlyMap<string, { childSessionId: string; subAgentType?: string }>;
    },
  ): Promise<void> {
    switch (msg.role) {
      case "user": {
        const text = getUserMessageText(msg.content);
        if (!text) return;
        // Use the exact EPI entry ID as both item id and messageId so live, replay, and rewind
        // share one authoritative provider message identity.
        const id = meta.entryId ?? this.nextId("user");
        this.emitTimeline(
          {
            id,
            type: "user_message",
            text,
            ...(meta.entryId ? { messageId: meta.entryId } : {}),
            ...(meta.includeUserRevertToken && meta.entryId ? { revertToken: meta.entryId } : {}),
          },
          meta.timestamp,
        );
        return;
      }

      case "assistant": {
        const msgBaseId = msg.responseId || (meta.entryId ? `assistant-${meta.entryId}` : this.nextId("assistant"));
        let partIdx = 0;
        for (const block of msg.content) {
          if (block.type === "thinking" && block.thinking) {
            this.emitTimeline(
              {
                id: `${msgBaseId}-thinking-${partIdx++}`,
                type: "reasoning",
                text: block.thinking,
              },
              meta.timestamp,
            );
          } else if (block.type === "text" && block.text) {
            const textId = `${msgBaseId}-text-${partIdx++}`;
            this.emitTimeline(
              {
                id: textId,
                type: "assistant_message",
                text: block.text,
                messageId: msgBaseId,
              },
              meta.timestamp,
            );
          } else if (block.type === "toolCall") {
            const link = meta.subagentLinks?.get(block.id);
            const record: ActiveToolRecord = {
              callId: block.id,
              toolName: block.name,
              args: block.arguments,
              turnSeq: this.turnSeq,
              nestedCalls: [],
              ...(link ? { childSessionId: link.childSessionId, subAgentType: link.subAgentType } : {}),
            };
            this.activeTools.set(block.id, record);
            this.emitToolCard(record, "running", null, {}, meta.timestamp);
          }
        }
        return;
      }

      case "toolResult": {
        const link = meta.subagentLinks?.get(msg.toolCallId);
        const record =
          this.activeTools.get(msg.toolCallId) ??
          ({
            callId: msg.toolCallId,
            toolName: msg.toolName,
            args: null,
            turnSeq: this.turnSeq,
            nestedCalls: [],
            ...(link ? { childSessionId: link.childSessionId, subAgentType: link.subAgentType } : {}),
          } satisfies ActiveToolRecord);
        const { images, result } = splitToolResultImages({
          content: msg.content,
          details: msg.details,
        });
        if (!msg.isError) {
          this.mergeWaitProgress(result);
        }
        const receipt = !msg.isError ? parseTaskReceipt(result) : undefined;
        if (receipt) {
          record.receiptTaskId = receipt.taskId;
          record.accumulatedOutput = extractTextFromResult(result);
          record.finalizedInTurn = true;
          this.backgroundByTaskId.set(receipt.taskId, record);
          this.rememberBashCommand(receipt.taskId, record);
          this.emitToolCard(record, "completed", result, {}, meta.timestamp);
          this.activeTools.delete(msg.toolCallId);
        } else {
          this.emitToolCard(record, msg.isError ? "failed" : "completed", result, {}, meta.timestamp);
          this.activeTools.delete(msg.toolCallId);
        }
        for (const image of images) {
          const md = await materializeImageMarkdown(image);
          if (!md) continue;
          const imgId = this.nextId("img");
          this.emitTimeline({ id: imgId, type: "assistant_message", text: md, messageId: imgId }, meta.timestamp);
        }
        return;
      }

      case "custom": {
        const replayImages: ExtractedImage[] = [];
        this.handleCustomMessage(msg, meta.timestamp, replayImages);
        for (const image of replayImages) {
          const md = await materializeImageMarkdown(image);
          if (!md) continue;
          const imgId = this.nextId("img");
          this.emitTimeline({ id: imgId, type: "assistant_message", text: md, messageId: imgId }, meta.timestamp);
        }
        return;
      }

      case "bashExecution": {
        this.emitBashExecution(msg, meta.timestamp);
        return;
      }

      case "compactionSummary": {
        this.emitTimeline(
          {
            id: meta.entryId ? `compaction-${meta.entryId}` : this.nextId("compaction"),
            type: "compaction",
            status: "completed",
            trigger: "auto",
            ...(typeof msg.tokensBefore === "number" ? { preTokens: msg.tokensBefore } : {}),
          },
          meta.timestamp,
        );
        return;
      }
    }
  }

  private emitBashExecution(msg: Extract<EpiAgentMessage, { role: "bashExecution" }>, timestamp?: string): void {
    const id = `epi-bash-${msg.timestamp ?? ++this.itemSeq}`;
    const status = msg.cancelled
      ? "canceled"
      : typeof msg.exitCode === "number" && msg.exitCode !== 0
        ? "failed"
        : "completed";
    this.emitRawToolCall(
      id,
      "bash",
      status,
      {
        type: "shell",
        command: msg.command,
        output: msg.output,
        exitCode: msg.exitCode ?? null,
      },
      status === "failed" ? (msg.output || `Command exited with code ${msg.exitCode}`) : null,
      timestamp,
    );
  }

  private emitToolCard(
    record: ActiveToolRecord,
    status: "running" | "completed" | "failed" | "canceled",
    result: unknown,
    extra: { overrideOutput?: string; overrideExitCode?: number | null } = {},
    timestamp?: string,
  ): void {
    let detail = mapEpiToolDetail(record.toolName, record.args, result, {
      childSessionId: record.childSessionId,
      subAgentType: record.subAgentType,
      nestedCalls: record.nestedCalls,
      overrideOutput: extra.overrideOutput,
      overrideExitCode: extra.overrideExitCode,
    });
    const errorText = status === "failed" ? (extractTextFromResult(result) ?? "Tool call failed") : null;
    if (errorText) {
      detail = stripFailedSearchDuplicate(detail, errorText);
    }
    this.emitRawToolCall(record.callId, record.toolName, status, detail, errorText, timestamp);
  }

  private emitRawToolCall(
    callId: string,
    name: string,
    status: "running" | "completed" | "failed" | "canceled",
    detail: ProviderToolCallDetail,
    errorText: string | null,
    timestamp?: string,
  ): void {
    const mcp = extractMcpIdentity(name);
    const item: ProviderTimelineItem =
      status === "failed"
        ? {
            id: callId,
            type: "tool_call",
            callId,
            name,
            ...(mcp ? { mcp } : {}),
            status: "failed",
            detail,
            error: errorText ?? "Tool call failed",
          }
        : {
            id: callId,
            type: "tool_call",
            callId,
            name,
            ...(mcp ? { mcp } : {}),
            status,
            detail,
            error: null,
          };
    this.emitTimeline(item, timestamp);
  }

  private emitTimeline(item: ProviderTimelineItem, timestamp?: string): void {
    this.callbacks.onEmit({
      type: "timeline.item",
      sessionId: this.sessionId,
      item,
      ...(timestamp ? { timestamp } : {}),
    });
  }

  private resetStreamingBuffers(): void {
    this.activeAssistantBaseId = null;
    this.streamedTextByIndex.clear();
    this.streamedReasoningByIndex.clear();
  }

  private nextId(prefix: string): string {
    return `${this.sessionId}-${prefix}-${++this.itemSeq}`;
  }
}
