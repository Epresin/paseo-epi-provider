import type { JsonValue } from "@getpaseo/protocol/agent-types";

export type EpiThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface EpiImageContent {
  type: "image";
  data: string;
  mimeType: string;
}

export interface EpiTextContent {
  type: "text";
  text: string;
}

export interface EpiThinkingContent {
  type: "thinking";
  thinking: string;
}

export interface EpiToolCallContent {
  type: "toolCall";
  id: string;
  name: string;
  arguments: unknown;
}

export type EpiAssistantContent = EpiTextContent | EpiThinkingContent | EpiToolCallContent;

export interface EpiUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  totalTokens?: number;
  cost?: {
    total?: number;
  };
}

export interface EpiNestedToolCall {
  toolCallId?: string;
  toolName: string;
  args?: unknown;
  isError?: boolean;
  durationMs?: number;
  summary?: string;
}

export type EpiAgentMessage =
  | {
      role: "user";
      content: string | Array<EpiTextContent | EpiImageContent>;
      timestamp?: number;
    }
  | {
      role: "custom";
      content: string | Array<EpiTextContent | EpiImageContent>;
      customType?: string;
      details?: unknown;
      display?: boolean;
      timestamp?: number;
    }
  | {
      role: "assistant";
      content: EpiAssistantContent[];
      provider?: string;
      model?: string;
      responseId?: string;
      responseModel?: string;
      usage?: EpiUsage;
      stopReason?: string;
      errorMessage?: string | null;
      timestamp?: number;
    }
  | {
      role: "toolResult";
      toolCallId: string;
      toolName: string;
      content: unknown;
      isError?: boolean;
      details?: unknown;
      nestedCalls?: unknown;
      timestamp?: number;
    }
  | {
      role: "bashExecution";
      command: string;
      output?: string;
      exitCode?: number | null;
      cancelled?: boolean;
      timestamp?: number;
    }
  | {
      role: "compactionSummary";
      summary?: string;
      tokensBefore?: number;
      timestamp?: number;
    }
  | {
      role: "branchSummary";
      summary?: string;
      timestamp?: number;
    };

export interface EpiSessionEntry {
  type: string;
  id?: string;
  parentId?: string | null;
  timestamp?: string;
  message?: EpiAgentMessage;
  customType?: string;
  content?: string | Array<EpiTextContent | EpiImageContent>;
  details?: unknown;
  display?: boolean;
  summary?: string;
  tokensBefore?: number;
  name?: string;
}

export interface EpiModel {
  provider: string;
  id: string;
  name?: string;
  reasoning?: boolean;
  thinkingLevelMap?: Record<string, string | null>;
  contextWindow?: number;
  maxTokens?: number;
  api?: string;
  baseUrl?: string;
  input?: string[];
  cost?: Record<string, unknown>;
}

export interface EpiSessionState {
  model?: EpiModel | null;
  thinkingLevel: EpiThinkingLevel;
  isStreaming: boolean;
  isCompacting: boolean;
  autoCompactionEnabled?: boolean;
  sessionFile?: string;
  sessionId: string;
  sessionName?: string;
  messageCount: number;
  pendingMessageCount: number;
  contextUsage?: {
    tokens?: number | null;
    contextWindow?: number | null;
    percent?: number | null;
  };
}

export interface EpiSessionStats {
  tokens?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    total?: number;
  };
  cost?: number;
  toolCalls?: number;
  contextUsage?: {
    tokens?: number | null;
    contextWindow?: number | null;
    percent?: number | null;
  };
}

export interface EpiSlashCommand {
  name: string;
  description?: string;
  source: "extension" | "prompt" | "skill";
  input?: {
    hint?: string;
  };
}

export type EpiTaskStatus = "running" | "stopping" | "completed" | "failed" | "cancelled";
export type EpiTaskDeliveryState = "pending" | "delivered" | "unconfirmed";

export interface EpiBackgroundTaskInfo {
  taskId: string;
  receiptId: string;
  toolCallId: string;
  tool: string;
  status: EpiTaskStatus;
  deliveryState: EpiTaskDeliveryState;
  startedAt: number;
  endedAt?: number;
  title: string;
  summary?: string;
  provider?: string;
  model?: string;
  thinkingLevel?: string;
  inspectable: boolean;
}

export type EpiAssistantMessageEvent =
  | { type: "text_start"; contentIndex?: number }
  | { type: "text_delta"; contentIndex?: number; delta?: string }
  | { type: "text_end"; contentIndex?: number }
  | { type: "thinking_start"; contentIndex?: number }
  | { type: "thinking_delta"; contentIndex?: number; delta?: string }
  | { type: "thinking_end"; contentIndex?: number }
  | { type: "toolcall_start"; contentIndex?: number; id?: string; toolName?: string }
  | { type: "toolcall_delta"; contentIndex?: number; delta?: string }
  | { type: "toolcall_end"; contentIndex?: number }
  | { type: "start" | "done" | "error" };

export type EpiRpcEvent =
  | { type: "thinking_level_changed"; level: EpiThinkingLevel }
  | { type: "agent_start" }
  | { type: "turn_start" }
  | { type: "turn_cancelled" }
  | { type: "message_start"; message: EpiAgentMessage }
  | { type: "message_end"; message: EpiAgentMessage }
  | { type: "message_update"; usage?: EpiUsage; assistantMessageEvent: EpiAssistantMessageEvent }
  | {
      type: "tool_execution_start";
      toolCallId: string;
      parentToolCallId?: string;
      toolName: string;
      args: unknown;
    }
  | {
      type: "tool_execution_update";
      toolCallId: string;
      parentToolCallId?: string;
      toolName: string;
      args?: unknown;
      partialResult: unknown;
    }
  | {
      type: "tool_execution_end";
      toolCallId: string;
      parentToolCallId?: string;
      toolName: string;
      result: unknown;
      isError?: boolean;
    }
  | { type: "compaction_start"; reason?: string }
  | {
      type: "compaction_end";
      reason?: string;
      result?: {
        summary?: string;
        tokensBefore?: number;
        estimatedTokensAfter?: number;
      };
      errorMessage?: string;
      aborted?: boolean;
    }
  | { type: "agent_end"; messages?: EpiAgentMessage[]; willRetry?: boolean }
  | { type: "agent_settled"; aborted?: boolean }
  | {
      type: "auto_retry_start";
      attempt: number;
      maxAttempts: number;
      delayMs: number;
      errorMessage: string;
    }
  | { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string }
  | { type: "entry_appended"; entry?: EpiSessionEntry }
  | { type: "extension_ui_request"; id: string; method: string; [key: string]: unknown }
  | { type: "extension_error"; extensionPath?: string; event?: string; error: string }
  | { type: "command_output"; text?: string }
  | {
      type: "background_tasks_changed";
      sessionId: string;
      tasks: EpiBackgroundTaskInfo[];
      hasPendingWork?: boolean;
    }
  | {
      type: "subsession_snapshot";
      sessionId: string;
      taskId: string;
      receiptId: string;
      entries: EpiSessionEntry[];
      runStartIndex: number;
      streamingMessage?: EpiAgentMessage;
    }
  | {
      type: "subsession_event";
      sessionId: string;
      taskId: string;
      receiptId: string;
      event: EpiRpcEvent;
    }
  | { type: "process_exit"; error: string; stopTimedOut?: boolean };

export interface EpiRpcResponse {
  id?: string;
  type: "response";
  command: string;
  success: boolean;
  data?: unknown;
  error?: string;
}

export interface EpiPersistenceData {
  sessionFile?: string;
  sessionId?: string;
  cwd?: string;
  model?: string;
  thinkingOption?: string;
}

export function toJsonValue(value: unknown): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) return value.map((item) => toJsonValue(item));
  if (typeof value === "object") {
    const out: Record<string, JsonValue> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) out[k] = toJsonValue(v);
    }
    return out;
  }
  return String(value);
}
