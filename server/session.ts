import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type {
  ProviderCommand,
  ProviderConfigChanges,
  ProviderConfigState,
  ProviderContent,
  ProviderEvent,
  ProviderLaunch,
  ProviderModel,
  ProviderPermissionRequest,
  ProviderPermissionResponse,
  ProviderPersistence,
  ProviderPrompt,
  ProviderSessionConfig,
  ProviderThinkingOption,
  ProviderUsage,
} from "@getpaseo/plugin/server/provider";
import {
  executeBuiltinCommand,
  makeBuiltinOutputId,
  mergeBuiltinCommands,
  parseBuiltinCommandInput,
  type ParsedBuiltinCommand,
} from "./builtin-commands.js";
import { replayActiveBranch } from "./history.js";
import {
  createIntegrationExtension,
  type IntegrationExtensionHandle,
  MARKER_COMMAND_RESULT,
  MARKER_SUBMITTED_USER_ENTRY,
} from "./integration.js";
import { mapSessionStatsToUsage, TurnMetricsTracker, usageEqual } from "./metrics.js";
import { EpiEventReducer } from "./reducer.js";
import { EpiRpcProcess } from "./rpc-process.js";
import { copySessionFileForCwd } from "./session-discovery.js";
import { EpiTaskCoordinator } from "./tasks.js";
import type {
  EpiAgentMessage,
  EpiBackgroundTaskInfo,
  EpiImageContent,
  EpiModel,
  EpiPersistenceData,
  EpiRpcEvent,
  EpiSessionEntry,
  EpiSessionState,
  EpiSessionStats,
  EpiSlashCommand,
  EpiThinkingLevel,
} from "./types.js";

const ALL_THINKING_LEVELS: readonly EpiThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

const THINKING_LABELS: Record<EpiThinkingLevel, string> = {
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

const DEFAULT_THINKING_LEVEL: EpiThinkingLevel = "high";
const QUESTION_RESPONSE_HEADER = "Response";
const USAGE_POLL_MS = 3_000;

export function formatModelId(model: Pick<EpiModel, "provider" | "id">): string {
  return `${model.provider}/${model.id}`;
}

export function parseModelSelection(value: string): { provider: string; modelId: string } | null {
  const idx = value.indexOf("/");
  if (idx <= 0 || idx >= value.length - 1) return null;
  return { provider: value.slice(0, idx), modelId: value.slice(idx + 1) };
}

/**
 * Resolve EPI's exact supported thinking levels and default for a model
 * (mirrors `packages/ai/src/models.ts:getSupportedThinkingLevels` and Paseo's Pi adapter).
 */
export function resolveThinkingConfigForModel(model: EpiModel | null | undefined): {
  thinkingOptions: ProviderThinkingOption[];
  defaultThinkingOptionId: EpiThinkingLevel;
} {
  if (!model || !model.reasoning) {
    return {
      thinkingOptions: [{ id: "off", label: THINKING_LABELS.off, isDefault: true }],
      defaultThinkingOptionId: "off",
    };
  }
  const map = model.thinkingLevelMap;
  const supported = ALL_THINKING_LEVELS.filter((level) => {
    const mapped = map?.[level];
    if (mapped === null) return false;
    if (level === "xhigh" || level === "max") return mapped !== undefined;
    return true;
  });

  const effective = supported.length > 0 ? supported : (["off"] as EpiThinkingLevel[]);
  const defaultIdx = ALL_THINKING_LEVELS.indexOf(DEFAULT_THINKING_LEVEL);
  const higher = effective.find((level) => ALL_THINKING_LEVELS.indexOf(level) >= defaultIdx);
  const defaultThinkingOptionId = higher ?? effective[effective.length - 1] ?? "off";

  return {
    thinkingOptions: effective.map((level) => ({
      id: level,
      label: THINKING_LABELS[level],
      ...(level === defaultThinkingOptionId ? { isDefault: true } : {}),
    })),
    defaultThinkingOptionId,
  };
}

export function thinkingOptionsForModel(model: EpiModel | null | undefined): ProviderThinkingOption[] {
  return resolveThinkingConfigForModel(model).thinkingOptions;
}

export function mapEpiModel(model: EpiModel): ProviderModel {
  const { thinkingOptions, defaultThinkingOptionId } = resolveThinkingConfigForModel(model);
  const label = model.name?.trim() || model.id;
  return {
    id: formatModelId(model),
    label,
    description: model.provider,
    isSelectable: true,
    ...(typeof model.contextWindow === "number" ? { contextWindowMaxTokens: model.contextWindow } : {}),
    thinkingOptions,
    defaultThinkingOptionId,
  };
}

function renderPromptContent(content: ProviderContent[]): { message: string; images: EpiImageContent[] } {
  const textParts: string[] = [];
  const images: EpiImageContent[] = [];

  for (const block of content) {
    switch (block.type) {
      case "text":
        if ("contextKind" in block) {
          const header = block.title ? `[${block.title}]\n` : "";
          textParts.push(`${header}${block.text}`);
        } else {
          textParts.push(block.text);
        }
        break;
      case "image":
        images.push({ type: "image", data: block.data, mimeType: block.mimeType });
        break;
      case "uploaded_file":
        textParts.push(`[Attached file: ${block.fileName} (${block.path})]`);
        break;
      case "github_pr":
      case "forge_change_request":
        textParts.push(`[PR #${block.number}: ${block.title} (${block.url})]\n${block.body ?? ""}`.trim());
        break;
      case "github_issue":
      case "forge_issue":
        textParts.push(`[Issue #${block.number}: ${block.title} (${block.url})]\n${block.body ?? ""}`.trim());
        break;
      case "review": {
        const lines = block.comments.map(
          (c) => `- ${c.filePath}:${c.lineNumber} (${c.side}): ${c.body}`,
        );
        textParts.push(`[Code Review Comments]\n${lines.join("\n")}`);
        break;
      }
    }
  }

  return {
    message: textParts.join("\n\n").trim() || (images.length > 0 ? "Analyze the attached image(s)." : ""),
    images,
  };
}

function extractPermissionAnswer(
  dialog: PendingDialog,
  response: Extract<ProviderPermissionResponse, { behavior: "allow" }>,
): { ok: true; answer: string } | { ok: false; reason: string } {
  const updated = response.updatedInput;
  if (updated && typeof updated === "object" && !Array.isArray(updated)) {
    const answers = (updated as Record<string, unknown>).answers;
    if (answers && typeof answers === "object" && !Array.isArray(answers)) {
      const first = Object.values(answers as Record<string, unknown>).find(
        (v): v is string => typeof v === "string",
      );
      if (first !== undefined) {
        return { ok: true, answer: first };
      }
    }
    if (typeof (updated as Record<string, unknown>).value === "string") {
      return { ok: true, answer: (updated as Record<string, unknown>).value as string };
    }
    if (typeof (updated as Record<string, unknown>).answer === "string") {
      return { ok: true, answer: (updated as Record<string, unknown>).answer as string };
    }
  }

  const selected = response.selectedActionId;
  if (typeof selected === "string" && dialog.offeredLabels.includes(selected)) {
    return { ok: true, answer: selected };
  }

  return {
    ok: false,
    reason:
      selected !== undefined
        ? `selectedActionId "${selected}" is not an offered option`
        : "allow response did not include an answer or offered option",
  };
}

interface PendingDialog {
  readonly id: string;
  readonly method: string;
  readonly offeredLabels: readonly string[];
  readonly timer?: ReturnType<typeof setTimeout>;
}

interface PendingBridgeCommand {
  readonly resolve: (result: { ok: boolean; error?: string }) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

type BufferedTaskRpcEvent = Extract<
  EpiRpcEvent,
  { type: "background_tasks_changed" | "subsession_snapshot" | "subsession_event" }
>;

export interface EpiSessionOptions {
  readonly sessionId: string;
  readonly launch: ProviderLaunch;
  readonly capabilities: readonly string[];
  readonly config: ProviderSessionConfig;
  readonly persistence?: ProviderPersistence;
  readonly history: "replay" | "skip";
  readonly emit: (event: ProviderEvent) => void;
}

export class EpiSession {
  private readonly sessionId: string;
  private readonly launch: ProviderLaunch;
  private readonly negotiatedCaps: readonly string[];
  private readonly config: ProviderSessionConfig;
  private readonly initialPersistence?: ProviderPersistence;
  private readonly historyMode: "replay" | "skip";
  private readonly emit: (event: ProviderEvent) => void;

  private rpc: EpiRpcProcess | null = null;
  private integration: IntegrationExtensionHandle | null = null;

  private readonly reducer: EpiEventReducer;
  private readonly tasks: EpiTaskCoordinator;
  private readonly turnMetrics = new TurnMetricsTracker();

  private state: EpiSessionState | null = null;
  private availableModels: EpiModel[] = [];
  private commands: ProviderCommand[] = [];
  private lastUsage: ProviderUsage | null = null;
  private usageTimer: ReturnType<typeof setInterval> | null = null;
  private taskBridgeSupported = false;

  private bufferingTaskEvents = false;
  private bufferedTaskEvents: BufferedTaskRpcEvent[] = [];

  private activeTurnId: string | null = null;
  private activeTurnStarted = false;
  private activeClientMessageId: string | null = null;
  private interruptingTurnId: string | null = null;
  private readonly inFlightSteers = new Set<Promise<void>>();
  private steerQueueDirty = false;
  private startingForegroundPrompt = false;
  private rewinding = false;
  private pendingSettledMessages: EpiAgentMessage[] | null = null;
  private pendingSteerSubmissions: Array<{ text: string; clientMessageId?: string }> = [];
  private pendingDialogs = new Map<string, PendingDialog>();
  private pendingBridgeCommands = new Map<string, PendingBridgeCommand>();

  /**
   * Ordered output queue: while async image materialization is in flight, subsequent timeline
   * events and terminal turn/ready/closed events chain behind it so images never cross boundaries.
   */
  private pendingOutput: Promise<void> | null = null;
  private closing = false;
  private closed = false;
  private opened = false;

  constructor(options: EpiSessionOptions) {
    this.sessionId = options.sessionId;
    this.launch = options.launch;
    this.negotiatedCaps = options.capabilities;
    this.config = options.config;
    this.initialPersistence = options.persistence;
    this.historyMode = options.history;
    this.emit = options.emit;

    const subsessionEnabled = this.negotiatedCaps.includes("session.subsession");

    this.tasks = new EpiTaskCoordinator({
      rootSessionId: this.sessionId,
      cwd: this.config.cwd,
      subsessionEnabled,
      emit: (ev) => this.emitOrdered(ev),
      onLinkSubagentTool: (toolCallId, childSessionId, subAgentType) => {
        this.reducer.linkSubagentChild(toolCallId, childSessionId, subAgentType);
      },
      onTaskCancelled: ({ taskId, toolCallId }) => {
        this.reducer.markTaskCancelled(taskId, toolCallId);
      },
      fetchTaskTranscript: async (taskId, receiptId) => {
        if (!this.rpc || !this.rpc.isAlive || this.closed) return null;
        try {
          const resp = await this.rpc.request<{
            entries: EpiSessionEntry[];
            runStartIndex: number;
            streamingMessage?: EpiAgentMessage;
          }>({ type: "get_task_transcript", taskId, receiptId }, { timeoutMs: 8_000 });
          return {
            entries: resp.entries ?? [],
            runStartIndex: resp.runStartIndex ?? 0,
            streamingMessage: resp.streamingMessage,
          };
        } catch {
          return null;
        }
      },
    });

    this.reducer = new EpiEventReducer(this.sessionId, {
      emitLiveUserMessages: false,
      onEmit: (ev) => this.emitOrdered(ev),
      onTaskResult: (info) => this.tasks.handleParentTaskResult(info),
      onScheduleAsync: (work) => {
        this.enqueueOutput(() => work((ev) => this.safeEmit(ev)));
      },
      onFirstToken: () => this.turnMetrics.noteFirstToken(),
      onToolStarted: () => this.turnMetrics.noteToolStart(),
    });
  }

  async open(requestId: string, signal?: AbortSignal): Promise<void> {
    const persistenceData = (this.initialPersistence?.data ?? undefined) as EpiPersistenceData | undefined;
    const isResume = Boolean(persistenceData?.sessionFile);
    const persistedFileExisted = Boolean(persistenceData?.sessionFile && existsSync(persistenceData.sessionFile));

    try {
      if (signal?.aborted) throw new Error("EPI session open cancelled");

      this.integration = createIntegrationExtension({
        systemPrompt: this.config.systemPrompt,
        mcpServers: this.config.mcpServers,
      });

      const args: string[] = ["--mode", "rpc"];
      if (!isResume && this.config.model) {
        args.push("--model", this.config.model);
      }
      if (this.config.thinkingOption) {
        args.push("--thinking", this.config.thinkingOption);
      }
      if (isResume && persistenceData?.sessionFile) {
        let sessionFile = persistenceData.sessionFile;
        if (
          existsSync(sessionFile) &&
          persistenceData.cwd &&
          persistenceData.cwd !== this.config.cwd
        ) {
          // Copy into EPI's durable sessions directory (never tmpdir) so future turns & rewinds persist.
          const copied = copySessionFileForCwd(sessionFile, this.config.cwd, {
            ...this.launch.env,
            ...this.config.env,
          });
          sessionFile = copied.filePath;
        }
        args.push("--session", sessionFile);
      } else if (!this.config.persist) {
        args.push("--no-session");
      }
      args.push("--extension", this.integration.path);

      this.rpc = new EpiRpcProcess({
        launch: this.launch,
        args,
        cwd: this.config.cwd,
        env: this.config.env,
        wrap: this.config.wrap,
        onEvent: (event) => this.handleRpcEvent(event),
      });

      const [state, modelsResp, commandsResp] = await Promise.all([
        this.rpc.request<EpiSessionState>({ type: "get_state" }, { signal, timeoutMs: 25_000 }),
        this.rpc
          .request<{ models?: EpiModel[] }>({ type: "get_available_models" }, { signal, timeoutMs: 25_000 })
          .catch((err) => {
            if (signal?.aborted || !this.rpc?.isAlive) throw err;
            return { models: [] as EpiModel[] };
          }),
        this.rpc
          .request<{ commands?: EpiSlashCommand[] }>({ type: "get_commands" }, { signal, timeoutMs: 15_000 })
          .catch((err) => {
            if (signal?.aborted || !this.rpc?.isAlive) throw err;
            return { commands: [] as EpiSlashCommand[] };
          }),
      ]);

      this.assertOpenHealthy(signal);

      // Enforce persisted sessionId identity only when the session file actually existed on disk
      // (EPI creates session JSONL files lazily on the first committed message, so closing an empty
      // session and reopening it legitimately starts with a fresh sessionId).
      if (persistedFileExisted && persistenceData?.sessionId && state.sessionId !== persistenceData.sessionId) {
        throw new Error(
          `EPI session ID mismatch on resume: expected ${persistenceData.sessionId}, got ${state.sessionId}`,
        );
      }

      this.state = state;
      this.availableModels = modelsResp.models ?? [];
      this.commands = mergeBuiltinCommands(commandsResp.commands ?? []);

      this.tasks.setEpiSessionId(state.sessionId);

      // Apply requested model on resume if available (without failing resume if removed).
      if (isResume && this.config.model) {
        const parsed = parseModelSelection(this.config.model);
        if (
          parsed &&
          (!state.model || state.model.provider !== parsed.provider || state.model.id !== parsed.modelId)
        ) {
          const found = this.availableModels.find(
            (m) => m.provider === parsed.provider && m.id === parsed.modelId,
          );
          if (found) {
            await this.rpc
              .request({ type: "set_model", provider: found.provider, modelId: found.id }, { signal })
              .catch((err) => {
                if (signal?.aborted || !this.rpc?.isAlive) throw err;
              });
            this.state = await this.rpc.request<EpiSessionState>({ type: "get_state" }, { signal });
          }
        }
      }

      this.assertOpenHealthy(signal);

      // Buffer all live task/subsession traffic during open so initial subscription, history replay,
      // and subsequent live updates apply in strict deterministic order without stale overwrites.
      this.bufferingTaskEvents = true;
      this.bufferedTaskEvents = [];

      const taskSub = await this.rpc
        .request<{
          enabled: boolean;
          sessionId: string;
          tasks: EpiBackgroundTaskInfo[];
          hasPendingWork?: boolean;
        }>({ type: "subscribe_background_tasks", enabled: true }, { signal, timeoutMs: 10_000 })
        .catch((err) => {
          if (signal?.aborted || !this.rpc?.isAlive) throw err;
          return null;
        });

      this.taskBridgeSupported = taskSub !== null;
      this.assertOpenHealthy(signal);

      const persistence = this.buildPersistence();
      this.opened = true;

      this.emitOrdered({
        type: "session.opened",
        requestId,
        sessionId: this.sessionId,
        capabilities: this.negotiatedCaps,
        restoration: "core",
        ...(persistence ? { persistence } : {}),
        ...(this.config.title ? { title: this.config.title } : {}),
        cwd: this.config.cwd,
      });

      this.emitOrdered({
        type: "session.config",
        sessionId: this.sessionId,
        config: this.buildConfigState(),
      });

      if (this.commands.length > 0) {
        this.emitOrdered({
          type: "session.commands",
          sessionId: this.sessionId,
          commands: this.commands,
        });
      }

      if (this.historyMode === "replay") {
        // Never swallow get_entries errors on replay: Paseo must know if restoration failed.
        const entriesResp = await this.rpc.request<{ entries?: EpiSessionEntry[]; leafId?: string | null }>(
          { type: "get_entries" },
          { signal, timeoutMs: 25_000 },
        );
        this.assertOpenHealthy(signal);
        await replayActiveBranch({
          epiSessionId: this.state.sessionId,
          entries: entriesResp.entries ?? [],
          leafId: entriesResp.leafId,
          reducer: this.reducer,
          tasks: this.tasks,
        });
      }

      // Install initial task registry snapshot first, then drain buffered live task events in wire order.
      if (taskSub?.tasks) {
        this.tasks.reconcileTasks(taskSub.sessionId, taskSub.tasks, taskSub.hasPendingWork);
      }
      this.bufferingTaskEvents = false;
      const queued = this.bufferedTaskEvents.splice(0, this.bufferedTaskEvents.length);
      for (const ev of queued) {
        this.dispatchTaskRpcEvent(ev);
      }

      await this.pollUsageOnce();
      await this.flushPendingWork();
      this.assertOpenHealthy(signal);

      this.emitOrdered({
        type: "session.ready",
        requestId,
        sessionId: this.sessionId,
      });
    } catch (error) {
      this.bufferingTaskEvents = false;
      this.bufferedTaskEvents = [];
      await this.cleanupOnAbortOrFailure();
      throw error;
    }
  }

  async prompt(prompt: ProviderPrompt): Promise<void> {
    if (!this.rpc || !this.rpc.isAlive) {
      this.emitOrdered({
        type: "session.prompt_result",
        sessionId: this.sessionId,
        clientMessageId: prompt.clientMessageId,
        result: { type: "failed", error: { message: "EPI session is not running" } },
      });
      return;
    }

    if (prompt.clearPendingPermissions) {
      this.denyAllPendingDialogs();
    }

    if (prompt.delivery === "steer") {
      const tracked = this.handleSteer(prompt).finally(() => {
        this.inFlightSteers.delete(tracked);
      });
      this.inFlightSteers.add(tracked);
      await tracked;
      return;
    }

    if (this.rewinding || this.startingForegroundPrompt) {
      this.emitOrdered({
        type: "session.prompt_result",
        sessionId: this.sessionId,
        clientMessageId: prompt.clientMessageId,
        result: {
          type: "failed",
          error: {
            message: this.rewinding
              ? "Cannot start prompt while EPI rewind is in progress"
              : "Another EPI prompt is already starting",
          },
        },
      });
      return;
    }

    this.startingForegroundPrompt = true;
    try {
      // Wait for all in-flight steering admissions before starting a new foreground turn.
      while (this.inFlightSteers.size > 0) {
        await Promise.allSettled([...this.inFlightSteers]);
      }

      if (!this.rpc || !this.rpc.isAlive || this.closed) {
        this.emitOrdered({
          type: "session.prompt_result",
          sessionId: this.sessionId,
          clientMessageId: prompt.clientMessageId,
          result: { type: "failed", error: { message: "EPI session is not running" } },
        });
        return;
      }

      if (this.rewinding) {
        this.emitOrdered({
          type: "session.prompt_result",
          sessionId: this.sessionId,
          clientMessageId: prompt.clientMessageId,
          result: { type: "failed", error: { message: "Cannot start prompt while EPI rewind is in progress" } },
        });
        return;
      }

      // Never clobber an active turn (including an active autonomous task-result turn).
      if (this.activeTurnId !== null) {
        this.emitOrdered({
          type: "session.prompt_result",
          sessionId: this.sessionId,
          clientMessageId: prompt.clientMessageId,
          result: { type: "failed", error: { message: "An EPI turn is already active" } },
        });
        return;
      }

      // If a prior steer timed out or failed ambiguously, flush EPI's queue synchronously on the
      // FIFO stdin stream right before sending the new prompt so any late steer cannot leak in.
      if (this.steerQueueDirty) {
        try {
          await this.rpc.request({ type: "clear_queue" }, { timeoutMs: 3_000 });
          this.steerQueueDirty = false;
        } catch (err) {
          this.emitOrdered({
            type: "session.prompt_result",
            sessionId: this.sessionId,
            clientMessageId: prompt.clientMessageId,
            result: {
              type: "failed",
              error: {
                message: `Failed to clear orphaned steering queue: ${err instanceof Error ? err.message : String(err)}`,
              },
            },
          });
          return;
        }
        // Recheck state after async queue flush before claiming the turn.
        if (!this.rpc || !this.rpc.isAlive || this.closed || this.rewinding || this.activeTurnId !== null) {
          this.emitOrdered({
            type: "session.prompt_result",
            sessionId: this.sessionId,
            clientMessageId: prompt.clientMessageId,
            result: { type: "failed", error: { message: "Session state changed while starting prompt" } },
          });
          return;
        }
      }

      const builtinCommand = parseBuiltinCommandInput(prompt);
      if (builtinCommand) {
        const turnId = `turn-${randomUUID()}`;
        this.activeTurnId = turnId;
        this.activeTurnStarted = false;
        this.activeClientMessageId = prompt.clientMessageId;
        this.pendingSettledMessages = null;
        this.pendingSteerSubmissions = [];
        this.reducer.beginTurn();
        this.turnMetrics.start();
        this.startUsagePolling();

        this.emitOrdered({
          type: "session.prompt_result",
          sessionId: this.sessionId,
          clientMessageId: prompt.clientMessageId,
          result: { type: "turn", turnId },
        });
        this.emitOrdered({
          type: "session.turn",
          sessionId: this.sessionId,
          turnId,
          state: "started",
        });

        void this.runBuiltinCommand(builtinCommand, turnId);
        return;
      }

      const isCommand = prompt.input.type === "command";
      let message: string;
      let images: EpiImageContent[];

      if (prompt.input.type === "command") {
        message = prompt.input.arguments
          ? `/${prompt.input.name} ${prompt.input.arguments}`
          : `/${prompt.input.name}`;
        images = [];
      } else {
        const rendered = renderPromptContent(prompt.input.content);
        message = rendered.message;
        images = rendered.images;
      }

      if (!message) {
        this.emitOrdered({
          type: "session.prompt_result",
          sessionId: this.sessionId,
          clientMessageId: prompt.clientMessageId,
          result: { type: "failed", error: { message: "Empty prompt" } },
        });
        return;
      }

      // Accept the Paseo turn immediately BEFORE awaiting EPI prompt preflight (for both regular
      // prompts and slash commands) so extension dialogs during preflight never deadlock Paseo's
      // staged prompt startup and fast runs never emit events before session.prompt_result.
      const turnId = `turn-${randomUUID()}`;
      this.activeTurnId = turnId;
      this.activeTurnStarted = false;
      this.activeClientMessageId = prompt.clientMessageId;
      this.pendingSettledMessages = null;
      this.pendingSteerSubmissions = [];
      this.reducer.beginTurn();
      this.turnMetrics.start();
      this.startUsagePolling();

      this.emitOrdered({
        type: "session.prompt_result",
        sessionId: this.sessionId,
        clientMessageId: prompt.clientMessageId,
        result: { type: "turn", turnId },
      });
      this.emitOrdered({
        type: "session.turn",
        sessionId: this.sessionId,
        turnId,
        state: "started",
      });

      void this.rpc
        .request<{ disposition?: string }>(
          {
            type: "prompt",
            message,
            ...(images.length > 0 ? { images } : {}),
            streamingBehavior: "followUp",
          },
          { timeoutMs: null },
        )
        .then((res) => {
          if (this.closed || this.activeTurnId !== turnId) return;
          if (res?.disposition === "handled" && !this.activeTurnStarted) {
            void this.refreshStateAndConfig(true).finally(() => {
              if (!this.closed && this.activeTurnId === turnId && !this.activeTurnStarted) {
                this.completeTurn(turnId, []);
              }
            });
          } else if (isCommand && res?.disposition === "handled") {
            void this.refreshStateAndConfig(true);
          }
        })
        .catch((err) => {
          if (this.closed || this.activeTurnId !== turnId) return;
          this.failTurn(turnId, err instanceof Error ? err.message : String(err));
        });
    } finally {
      this.startingForegroundPrompt = false;
    }
  }

  private async handleSteer(prompt: ProviderPrompt): Promise<void> {
    if (!this.rpc || !this.rpc.isAlive || !this.activeTurnId || this.interruptingTurnId) {
      this.emitOrdered({
        type: "session.prompt_result",
        sessionId: this.sessionId,
        clientMessageId: prompt.clientMessageId,
        result: { type: "failed", error: { message: "No active turn to steer" } },
      });
      return;
    }

    const expectedTurnId = this.activeTurnId;
    const { message, images } =
      prompt.input.type === "message"
        ? renderPromptContent(prompt.input.content)
        : { message: `/${prompt.input.name} ${prompt.input.arguments}`.trim(), images: [] };

    if (!message || message.trim().startsWith("/")) {
      this.emitOrdered({
        type: "session.prompt_result",
        sessionId: this.sessionId,
        clientMessageId: prompt.clientMessageId,
        result: { type: "failed", error: { message: "Slash commands cannot be sent as mid-turn steering" } },
      });
      return;
    }

    try {
      const res = await this.rpc.request<{ disposition?: string }>(
        {
          type: "steer",
          message,
          ...(images.length > 0 ? { images } : {}),
        },
        { timeoutMs: 15_000 },
      );

      // Verify after RPC settles that the same turn is still active, not interrupting, and EPI queued it.
      if (
        this.closed ||
        this.activeTurnId !== expectedTurnId ||
        this.interruptingTurnId === expectedTurnId ||
        (res?.disposition !== undefined && res.disposition !== "queued")
      ) {
        // If EPI queued the steer after the original turn ended or moved on, clear the orphaned
        // queue item so rejected steering cannot silently execute in a subsequent turn.
        if (
          !this.closed &&
          this.rpc.isAlive &&
          (res?.disposition === undefined || res.disposition === "queued")
        ) {
          try {
            await this.rpc.request({ type: "clear_queue" }, { timeoutMs: 3_000 });
          } catch {
            this.steerQueueDirty = true;
          }
        }
        this.emitOrdered({
          type: "session.prompt_result",
          sessionId: this.sessionId,
          clientMessageId: prompt.clientMessageId,
          result: { type: "failed", error: { message: "Turn moved on before steering could be delivered" } },
        });
        return;
      }

      this.pendingSteerSubmissions.push({
        text: message,
        clientMessageId: prompt.clientMessageId,
      });

      this.emitOrdered({
        type: "session.prompt_result",
        sessionId: this.sessionId,
        clientMessageId: prompt.clientMessageId,
        result: { type: "steer", turnId: expectedTurnId },
      });
    } catch (err) {
      // On timeout or ambiguous RPC error, EPI may still receive and enqueue the steering message
      // later; mark the queue dirty so the next foreground prompt flushes it on FIFO stdin first.
      this.steerQueueDirty = true;
      if (!this.closed && this.rpc.isAlive && this.activeTurnId !== expectedTurnId) {
        await this.rpc.request({ type: "clear_queue" }, { timeoutMs: 3_000 }).catch(() => {});
      }
      this.emitOrdered({
        type: "session.prompt_result",
        sessionId: this.sessionId,
        clientMessageId: prompt.clientMessageId,
        result: { type: "failed", error: { message: err instanceof Error ? err.message : String(err) } },
      });
    }
  }

  async interrupt(requestId: string, signal?: AbortSignal): Promise<void> {
    if (!this.rpc || !this.rpc.isAlive) {
      this.emitOrdered({ type: "request.completed", requestId });
      return;
    }

    const targetTurnId = this.activeTurnId;
    this.interruptingTurnId = targetTurnId;
    this.denyAllPendingDialogs();

    try {
      try {
        await this.rpc.request({ type: "clear_queue" }, { timeoutMs: 5_000, signal });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!/unknown command/i.test(msg)) {
          throw err;
        }
      }

      await this.rpc.request({ type: "abort" }, { timeoutMs: 15_000, signal });

      if (targetTurnId && this.activeTurnId === targetTurnId) {
        this.cancelTurn(targetTurnId);
      }
      if (!signal?.aborted) {
        this.emitOrdered({ type: "request.completed", requestId });
      }
    } catch (err) {
      if (!signal?.aborted) {
        this.emitOrdered({
          type: "request.failed",
          requestId,
          error: { message: err instanceof Error ? err.message : String(err) },
        });
      }
    } finally {
      if (this.interruptingTurnId === targetTurnId) {
        this.interruptingTurnId = null;
      }
    }
  }

  async configure(requestId: string, changes: ProviderConfigChanges, signal?: AbortSignal): Promise<void> {
    if (!this.rpc || !this.rpc.isAlive) {
      this.emitOrdered({
        type: "request.failed",
        requestId,
        error: { message: "EPI session is not running" },
      });
      return;
    }

    try {
      // Per Paseo provider SDK contract, fail explicitly rather than silently acknowledging unsupported options.
      if (changes.mode !== undefined) {
        throw new Error("EPI provider does not support session modes");
      }
      if (changes.providerOptions !== undefined && Object.keys(changes.providerOptions).length > 0) {
        throw new Error(
          `Unsupported EPI providerOptions: ${Object.keys(changes.providerOptions).join(", ")}`,
        );
      }
      if (changes.settings !== undefined && Object.keys(changes.settings).length > 0) {
        throw new Error(`Unsupported EPI settings: ${Object.keys(changes.settings).join(", ")}`);
      }
      if (changes.model === null) {
        throw new Error("EPI provider does not support resetting model to null");
      }
      if (changes.thinkingOption === null) {
        throw new Error("EPI provider does not support resetting thinkingOption to null");
      }

      if (changes.model !== undefined) {
        const parsed = parseModelSelection(changes.model);
        if (!parsed) throw new Error(`Invalid model identifier: ${changes.model}`);
        await this.rpc.request(
          { type: "set_model", provider: parsed.provider, modelId: parsed.modelId },
          { signal },
        );
      }
      if (changes.thinkingOption !== undefined) {
        await this.rpc.request(
          { type: "set_thinking_level", level: changes.thinkingOption },
          { signal },
        );
      }
      await this.refreshStateAndConfig(true, signal);
      if (!signal?.aborted) {
        this.emitOrdered({ type: "request.completed", requestId });
      }
    } catch (err) {
      if (!signal?.aborted) {
        this.emitOrdered({
          type: "request.failed",
          requestId,
          error: { message: err instanceof Error ? err.message : String(err) },
        });
      }
    }
  }

  async revert(requestId: string, token: unknown, signal?: AbortSignal): Promise<void> {
    if (!this.rpc || !this.rpc.isAlive) {
      this.emitOrdered({
        type: "request.failed",
        requestId,
        error: { message: "EPI session is not running" },
      });
      return;
    }
    if (this.rewinding) {
      this.emitOrdered({
        type: "request.failed",
        requestId,
        error: { message: "An EPI rewind is already in progress" },
      });
      return;
    }
    if (this.activeTurnId !== null || this.startingForegroundPrompt) {
      this.emitOrdered({
        type: "request.failed",
        requestId,
        error: { message: "Cannot rewind EPI conversation while a turn is active" },
      });
      return;
    }
    if (this.tasks.hasActiveWork()) {
      this.emitOrdered({
        type: "request.failed",
        requestId,
        error: { message: "Cannot rewind EPI conversation while background tasks are still active" },
      });
      return;
    }

    this.rewinding = true;
    try {
      // Fail closed: confirm via fresh EPI state + background task probe that no work is active
      // before navigating, since Paseo closes and reopens EPI after rewind.
      try {
        const freshState = await this.rpc.request<EpiSessionState>(
          { type: "get_state" },
          { timeoutMs: 5_000, signal },
        );
        this.state = freshState;
        if (freshState.isStreaming || freshState.isCompacting || freshState.pendingMessageCount > 0) {
          this.emitOrdered({
            type: "request.failed",
            requestId,
            error: { message: "Cannot rewind EPI conversation while session work is active" },
          });
          return;
        }
        if (!this.taskBridgeSupported) {
          this.emitOrdered({
            type: "request.failed",
            requestId,
            error: { message: "Cannot verify EPI background task state before rewind: task bridge unavailable" },
          });
          return;
        }
        const bg = await this.rpc.request<{
          tasks: EpiBackgroundTaskInfo[];
          hasPendingWork?: boolean;
        }>({ type: "get_background_tasks" }, { timeoutMs: 5_000, signal });
        if (
          bg.hasPendingWork ||
          bg.tasks.some((t) => t.status === "running" || t.status === "stopping" || t.deliveryState === "pending")
        ) {
          this.emitOrdered({
            type: "request.failed",
            requestId,
            error: { message: "Cannot rewind EPI conversation while background tasks are still active" },
          });
          return;
        }
      } catch (err) {
        if (!signal?.aborted) {
          this.emitOrdered({
            type: "request.failed",
            requestId,
            error: {
              message: `Cannot verify EPI state before rewind: ${err instanceof Error ? err.message : String(err)}`,
            },
          });
        }
        return;
      }

      // Re-check local state after async verification in case an autonomous turn or task started.
      if (
        this.activeTurnId !== null ||
        this.startingForegroundPrompt ||
        this.tasks.hasActiveWork() ||
        this.inFlightSteers.size > 0
      ) {
        this.emitOrdered({
          type: "request.failed",
          requestId,
          error: { message: "Cannot rewind EPI conversation: session became active during verification" },
        });
        return;
      }

      const targetId = typeof token === "string" ? token.trim() : "";
      if (!targetId) {
        this.emitOrdered({
          type: "request.failed",
          requestId,
          error: { message: "Invalid revert token" },
        });
        return;
      }

      const encoded = Buffer.from(JSON.stringify({ targetId, requestId }), "utf8").toString("base64url");
      const resultPromise = new Promise<{ ok: boolean; error?: string }>((resolve) => {
        const timer = setTimeout(() => {
          this.pendingBridgeCommands.delete(requestId);
          resolve({ ok: false, error: "EPI rewind timed out" });
        }, 15_000);
        this.pendingBridgeCommands.set(requestId, { resolve, timer });
      });

      const onAbort = () => {
        const pending = this.pendingBridgeCommands.get(requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingBridgeCommands.delete(requestId);
          pending.resolve({ ok: false, error: "EPI rewind cancelled" });
        }
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      try {
        await this.rpc.request(
          { type: "prompt", message: `/paseo_tree ${encoded}` },
          { timeoutMs: 15_000, signal },
        );
        const res = await resultPromise;
        if (signal?.aborted) return;
        if (!res.ok) {
          this.emitOrdered({
            type: "request.failed",
            requestId,
            error: { message: res.error ?? "Rewind failed" },
          });
          return;
        }
        this.emitOrdered({ type: "request.completed", requestId });
      } catch (err) {
        const pending = this.pendingBridgeCommands.get(requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingBridgeCommands.delete(requestId);
        }
        if (!signal?.aborted) {
          this.emitOrdered({
            type: "request.failed",
            requestId,
            error: { message: err instanceof Error ? err.message : String(err) },
          });
        }
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
    } finally {
      this.rewinding = false;
    }
  }

  respondToPermission(permissionId: string, response: ProviderPermissionResponse): void {
    const dialog = this.pendingDialogs.get(permissionId);
    if (!dialog || !this.rpc) return;
    if (dialog.timer) clearTimeout(dialog.timer);
    this.pendingDialogs.delete(permissionId);

    if (response.behavior === "deny") {
      this.rpc.notify({ type: "extension_ui_response", id: dialog.id, cancelled: true });
    } else {
      const resolved = extractPermissionAnswer(dialog, response);
      if (!resolved.ok) {
        // Never invent option 0 or an empty string for an ambiguous allow response.
        this.rpc.notify({ type: "extension_ui_response", id: dialog.id, cancelled: true });
        this.emitOrdered({
          type: "timeline.item",
          sessionId: this.sessionId,
          item: {
            id: `perm-err-${randomUUID()}`,
            type: "notification",
            level: "warning",
            message: `EPI dialog "${dialog.id}" cancelled: ${resolved.reason}`,
          },
        });
      } else if (dialog.method === "confirm") {
        this.rpc.notify({
          type: "extension_ui_response",
          id: dialog.id,
          confirmed: /^yes$/i.test(resolved.answer.trim()),
        });
      } else {
        this.rpc.notify({ type: "extension_ui_response", id: dialog.id, value: resolved.answer });
      }
    }

    this.emitOrdered({
      type: "session.permission_resolved",
      sessionId: this.sessionId,
      permissionId,
    });
  }

  private hasLocalActiveWork(): boolean {
    return (
      this.activeTurnId !== null ||
      this.activeTurnStarted ||
      this.startingForegroundPrompt ||
      this.interruptingTurnId !== null ||
      this.rewinding ||
      this.inFlightSteers.size > 0 ||
      this.pendingDialogs.size > 0 ||
      this.pendingBridgeCommands.size > 0 ||
      this.pendingSteerSubmissions.length > 0 ||
      this.pendingOutput !== null ||
      this.tasks.hasActiveWork()
    );
  }

  /**
   * Authoritative runtime-stop check: verify local state before and after fresh EPI state and
   * background pending-work probes so Paseo neither terminates live work nor misses a concurrent
   * rewind or prompt startup.
   */
  async canStopRuntime(signal?: AbortSignal): Promise<boolean> {
    if (this.closed) return true;
    if (this.hasLocalActiveWork()) {
      return false;
    }

    if (!this.rpc || !this.rpc.isAlive) {
      // Dead process can always be collected cleanly.
      return true;
    }

    try {
      const freshState = await this.rpc.request<EpiSessionState>(
        { type: "get_state" },
        { timeoutMs: 5_000, signal },
      );
      this.state = freshState;
      if (freshState.isStreaming || freshState.isCompacting || freshState.pendingMessageCount > 0) {
        return false;
      }

      if (this.taskBridgeSupported) {
        const bg = await this.rpc.request<{
          sessionId: string;
          tasks: EpiBackgroundTaskInfo[];
          hasPendingWork?: boolean;
        }>({ type: "get_background_tasks" }, { timeoutMs: 5_000, signal });
        if (bg.hasPendingWork) return false;
        if (
          bg.tasks.some(
            (t) => t.status === "running" || t.status === "stopping" || t.deliveryState === "pending",
          )
        ) {
          return false;
        }
      }

      // Recheck local state after async probes in case a prompt, steer, or rewind started meanwhile.
      return !this.hasLocalActiveWork();
    } catch {
      // If EPI disappeared during the probe, it's safe to stop; otherwise be conservative.
      return !this.rpc || !this.rpc.isAlive;
    }
  }

  async close(requestId?: string): Promise<void> {
    if (this.closed) {
      if (requestId) this.emit({ type: "request.completed", requestId });
      return;
    }

    // Complete child teardown and flush queued output BEFORE setting `this.closed = true`
    // so child cancellation/close events are not dropped by safeEmit.
    this.stopUsagePolling();
    this.clearPendingDialogs(false);
    this.rejectPendingBridgeCommands("Session closed");
    this.activeClientMessageId = null;
    this.pendingSteerSubmissions = [];
    await this.tasks.closeAll();
    await this.flushPendingWork();

    const rpc = this.rpc;
    this.closing = true;
    try {
      if (rpc) {
        await rpc.close();
      }
    } catch (err) {
      this.closing = false;
      // Process stop timed out: do NOT mark session closed so Paseo can retry shutdown.
      if (requestId) {
        this.emit({
          type: "request.failed",
          requestId,
          error: { message: err instanceof Error ? err.message : String(err) },
        });
      }
      throw err;
    }

    this.rpc = null;
    this.closing = false;
    this.closed = true;
    this.cleanupIntegration();

    if (this.opened) {
      this.emit({ type: "session.closed", sessionId: this.sessionId });
    }
    if (requestId) {
      this.emit({ type: "request.completed", requestId });
    }
  }

  private async cleanupOnAbortOrFailure(): Promise<void> {
    this.stopUsagePolling();
    this.clearPendingDialogs(false);
    this.rejectPendingBridgeCommands("Session failed to open");
    this.activeClientMessageId = null;
    this.pendingSteerSubmissions = [];
    await this.tasks.closeAll();
    const rpc = this.rpc;
    this.rpc = null;
    if (rpc) {
      await rpc.close().catch(() => {});
    }
    this.closed = true;
    this.cleanupIntegration();
  }

  private cleanupIntegration(): void {
    this.integration?.cleanup();
    this.integration = null;
  }

  private assertOpenHealthy(signal?: AbortSignal): void {
    if (signal?.aborted) {
      throw new Error("EPI session open cancelled");
    }
    if (!this.rpc || !this.rpc.isAlive) {
      throw new Error("EPI process exited during session initialization");
    }
  }

  private handleRpcEvent(event: EpiRpcEvent): void {
    if (this.closed) return;

    switch (event.type) {
      case "process_exit": {
        if (this.closing) return;
        this.stopUsagePolling();
        this.clearPendingDialogs(true);
        this.rejectPendingBridgeCommands(event.error);
        this.activeTurnId = null;
        this.activeTurnStarted = false;
        this.activeClientMessageId = null;
        this.interruptingTurnId = null;
        this.pendingSettledMessages = null;
        this.pendingSteerSubmissions = [];
        this.turnMetrics.reset();
        this.cleanupIntegration();
        void this.tasks.closeAll();
        // Paseo's plugin-provider translates `session.runtime_failed` into `turn_failed` for any
        // active turn; do NOT also emit `session.turn(failed)` or Paseo receives duplicate failures.
        if (this.opened) {
          this.emitOrdered({
            type: "session.runtime_failed",
            sessionId: this.sessionId,
            error: { message: event.error },
          });
        }
        return;
      }

      case "background_tasks_changed":
      case "subsession_snapshot":
      case "subsession_event": {
        if (this.bufferingTaskEvents) {
          this.bufferedTaskEvents.push(event);
          return;
        }
        this.dispatchTaskRpcEvent(event);
        return;
      }

      case "extension_ui_request": {
        this.handleExtensionUiRequest(event);
        return;
      }

      case "thinking_level_changed": {
        if (this.state) {
          this.state = { ...this.state, thinkingLevel: event.level };
          this.emitOrdered({
            type: "session.config",
            sessionId: this.sessionId,
            config: this.buildConfigState(),
          });
        }
        return;
      }

      case "agent_start": {
        if (!this.activeTurnId) {
          // Autonomous follow-up turn (e.g. background task-result waking an idle EPI session).
          const turnId = `auto-turn-${randomUUID()}`;
          this.activeTurnId = turnId;
          this.activeClientMessageId = null;
          this.pendingSettledMessages = null;
          this.reducer.beginTurn();
          this.turnMetrics.start();
          this.startUsagePolling();
          this.emitOrdered({
            type: "session.turn",
            sessionId: this.sessionId,
            turnId,
            state: "started",
          });
        }
        this.activeTurnStarted = true;
        return;
      }

      case "turn_start": {
        this.activeTurnStarted = true;
        return;
      }

      case "turn_cancelled": {
        if (this.activeTurnId) {
          this.cancelTurn(this.activeTurnId);
        }
        return;
      }

      case "agent_end": {
        if (!this.activeTurnId && !this.activeTurnStarted) return;
        if (event.willRetry === undefined) {
          if (this.activeTurnId) this.completeTurn(this.activeTurnId, event.messages ?? []);
          return;
        }
        this.pendingSettledMessages = event.messages ?? [];
        return;
      }

      case "agent_settled": {
        if (!this.activeTurnId) return;
        const turnId = this.activeTurnId;
        if (event.aborted) {
          this.cancelTurn(turnId);
          return;
        }
        this.completeTurn(turnId, this.pendingSettledMessages ?? []);
        return;
      }

      case "command_output": {
        const text = event.text?.trim();
        if (text) {
          const id = `cmd-out-${randomUUID()}`;
          this.emitOrdered({
            type: "timeline.item",
            sessionId: this.sessionId,
            item: { id, type: "assistant_message", text, messageId: id },
          });
        }
        return;
      }

      case "extension_error": {
        this.emitOrdered({
          type: "timeline.item",
          sessionId: this.sessionId,
          item: {
            id: `ext-err-${randomUUID()}`,
            type: "notification",
            level: "warning",
            message: event.error,
          },
        });
        return;
      }

      default: {
        this.reducer.handleLiveEvent(event);
      }
    }
  }

  private dispatchTaskRpcEvent(event: BufferedTaskRpcEvent): void {
    switch (event.type) {
      case "background_tasks_changed":
        this.tasks.reconcileTasks(event.sessionId, event.tasks, event.hasPendingWork);
        return;
      case "subsession_snapshot":
        void this.tasks.handleSubsessionSnapshot(event);
        return;
      case "subsession_event":
        this.tasks.handleSubsessionEvent(event);
        return;
    }
  }

  private handleExtensionUiRequest(event: Extract<EpiRpcEvent, { type: "extension_ui_request" }>): void {
    const method = event.method;
    if (method === "notify") {
      const msg = typeof event.message === "string" ? event.message : "";
      if (msg.startsWith(MARKER_SUBMITTED_USER_ENTRY)) {
        this.handleSubmittedUserEntryMarker(msg.slice(MARKER_SUBMITTED_USER_ENTRY.length));
        return;
      }
      if (msg.startsWith(MARKER_COMMAND_RESULT)) {
        this.handleCommandResultMarker(msg.slice(MARKER_COMMAND_RESULT.length));
        return;
      }
      if (msg) {
        const level = event.notifyType === "error" ? "error" : event.notifyType === "warning" ? "warning" : "info";
        this.emitOrdered({
          type: "timeline.item",
          sessionId: this.sessionId,
          item: { id: `notify-${event.id}`, type: "notification", level, message: msg },
        });
      }
      return;
    }

    if (method === "select" || method === "confirm" || method === "input" || method === "editor") {
      // Auto-cancel interactive dialogs received before session.opened so startup never wedges.
      if (!this.opened) {
        this.rpc?.notify({ type: "extension_ui_response", id: event.id, cancelled: true });
        return;
      }

      const rawOptions = Array.isArray(event.options)
        ? event.options.filter((v): v is string => typeof v === "string")
        : [];
      const offeredLabels = method === "confirm" ? ["Yes", "No"] : rawOptions;

      const title =
        typeof event.title === "string" && event.title.trim()
          ? event.title.trim()
          : method === "editor"
            ? "Edit text"
            : "EPI input required";
      const messageText = typeof event.message === "string" ? event.message.trim() : "";
      const placeholder = typeof event.placeholder === "string" ? event.placeholder : undefined;
      const prefill = typeof event.prefill === "string" ? event.prefill : undefined;
      const questionText = [title, messageText].filter(Boolean).join("\n\n");

      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeoutMs = typeof event.timeout === "number" && event.timeout > 0 ? event.timeout : undefined;
      if (timeoutMs) {
        timer = setTimeout(() => {
          if (!this.pendingDialogs.delete(event.id)) return;
          this.emitOrdered({
            type: "session.permission_resolved",
            sessionId: this.sessionId,
            permissionId: event.id,
          });
        }, timeoutMs + 250);
      }

      this.pendingDialogs.set(event.id, { id: event.id, method, offeredLabels, timer });

      const question = {
        question: questionText,
        header: QUESTION_RESPONSE_HEADER,
        options: offeredLabels.map((label) => ({ label })),
        multiSelect: false,
        ...(placeholder ? { placeholder } : {}),
        ...(prefill ? { prefill, ...(!placeholder ? { placeholder: prefill } : {}) } : {}),
      };

      const request: ProviderPermissionRequest = {
        id: event.id,
        name: `EPI ${method}`,
        kind: "question",
        title: questionText,
        ...(prefill && method === "editor" ? { description: prefill } : {}),
        input: { questions: [question] },
        ...(offeredLabels.length > 0
          ? {
              actions: offeredLabels.map((label, idx) => ({
                id: label,
                label,
                behavior: method === "confirm" && label === "No" ? "deny" : "allow",
                ...(method === "confirm" ? { variant: idx === 0 ? "primary" : "secondary" } : {}),
              })),
            }
          : {}),
        metadata: {
          extensionUiMethod: method,
          answerHeader: QUESTION_RESPONSE_HEADER,
        },
      };

      this.emitOrdered({
        type: "session.permission",
        sessionId: this.sessionId,
        request,
      });
    }
  }

  private handleSubmittedUserEntryMarker(rawJson: string): void {
    try {
      const parsed = JSON.parse(rawJson) as { id?: string; text?: string };
      if (!parsed.id) return;
      const text = typeof parsed.text === "string" ? parsed.text : "";

      // Match pending steer by text first, then consume activeClientMessageId once.
      let clientMessageId: string | undefined;
      const steerIdx = this.pendingSteerSubmissions.findIndex((s) => s.text === text);
      if (steerIdx !== -1) {
        const [steer] = this.pendingSteerSubmissions.splice(steerIdx, 1);
        clientMessageId = steer?.clientMessageId;
      } else if (this.activeClientMessageId) {
        clientMessageId = this.activeClientMessageId;
        this.activeClientMessageId = null;
      }

      // Use EPI's committed entry ID directly as item id, messageId, and revertToken so live,
      // replay, and rewind always share one authoritative identity.
      this.emitOrdered({
        type: "timeline.item",
        sessionId: this.sessionId,
        item: {
          id: parsed.id,
          type: "user_message",
          text,
          messageId: parsed.id,
          ...(clientMessageId ? { clientMessageId } : {}),
          revertToken: parsed.id,
        },
      });
    } catch {
      // Ignore malformed marker.
    }
  }

  private handleCommandResultMarker(rawJson: string): void {
    try {
      const parsed = JSON.parse(rawJson) as { requestId?: string; ok?: boolean; error?: string };
      if (!parsed.requestId) return;
      const pending = this.pendingBridgeCommands.get(parsed.requestId);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pendingBridgeCommands.delete(parsed.requestId);
      pending.resolve({ ok: Boolean(parsed.ok), error: parsed.error });
    } catch {
      // Ignore malformed marker.
    }
  }

  private async runBuiltinCommand(command: ParsedBuiltinCommand, turnId: string): Promise<void> {
    try {
      await executeBuiltinCommand(command, turnId, {
        cwd: this.config.cwd,
        taskBridgeSupported: this.taskBridgeSupported,
        getStateSnapshot: () => this.state,
        getAvailableModelsSnapshot: () => this.availableModels,
        setAvailableModels: (models) => {
          this.availableModels = models;
        },
        updateState: (patch) => {
          if (this.state) {
            this.state = { ...this.state, ...patch };
          }
        },
        requestRpc: async <T = unknown>(
          payload: Record<string, unknown> & { type: string },
          options?: { timeoutMs?: number | null },
        ): Promise<T> => {
          if (!this.rpc || !this.rpc.isAlive) {
            throw new Error("EPI session is not running");
          }
          return this.rpc.request<T>(payload, options);
        },
        refreshStateAndConfig: (checkPersistence) => this.refreshStateAndConfig(checkPersistence),
        refreshCommandsAndModels: () => this.refreshCommandsAndModels(),
        pollUsage: (id) => this.pollUsageOnce(id),
        runReloadBridge: () => this.runReloadBridgeCommand(),
        emitAssistantMessage: (text) => {
          if (this.closed || this.activeTurnId !== turnId) return;
          const id = makeBuiltinOutputId("builtin-cmd");
          this.emitOrdered({
            type: "timeline.item",
            sessionId: this.sessionId,
            item: { id, type: "assistant_message", text, messageId: id },
          });
        },
        fallbackThinkingLevels: () =>
          resolveThinkingConfigForModel(this.state?.model).thinkingOptions.map((o) => o.id as EpiThinkingLevel),
      });
    } catch (err) {
      if (!this.closed && this.activeTurnId === turnId) {
        this.failTurn(turnId, err instanceof Error ? err.message : String(err));
      }
      return;
    }

    if (!this.closed && this.activeTurnId === turnId) {
      this.completeTurn(turnId, []);
    }
  }

  private async runReloadBridgeCommand(): Promise<{ ok: boolean; error?: string }> {
    if (!this.rpc || !this.rpc.isAlive) {
      return { ok: false, error: "EPI session is not running" };
    }
    const requestId = `reload-${randomUUID()}`;
    const encoded = Buffer.from(JSON.stringify({ requestId }), "utf8").toString("base64url");
    const resultPromise = new Promise<{ ok: boolean; error?: string }>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingBridgeCommands.delete(requestId);
        resolve({ ok: false, error: "EPI reload timed out" });
      }, 30_000);
      this.pendingBridgeCommands.set(requestId, { resolve, timer });
    });

    try {
      await this.rpc.request({ type: "prompt", message: `/paseo_reload ${encoded}` }, { timeoutMs: 30_000 });
      return await resultPromise;
    } catch (err) {
      const pending = this.pendingBridgeCommands.get(requestId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingBridgeCommands.delete(requestId);
      }
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private async refreshCommandsAndModels(): Promise<void> {
    if (!this.rpc || !this.rpc.isAlive || this.closed) return;
    const [nextState, modelsResp, commandsResp] = await Promise.all([
      this.rpc.request<EpiSessionState>({ type: "get_state" }, { timeoutMs: 10_000 }).catch(() => null),
      this.rpc
        .request<{ models?: EpiModel[] }>({ type: "get_available_models" }, { timeoutMs: 15_000 })
        .catch(() => null),
      this.rpc
        .request<{ commands?: EpiSlashCommand[] }>({ type: "get_commands" }, { timeoutMs: 15_000 })
        .catch(() => null),
    ]);
    if (this.closed) return;
    if (nextState) this.state = nextState;
    if (modelsResp?.models) this.availableModels = modelsResp.models;
    if (commandsResp?.commands) {
      this.commands = mergeBuiltinCommands(commandsResp.commands);
      this.emitOrdered({
        type: "session.commands",
        sessionId: this.sessionId,
        commands: this.commands,
      });
    }
    this.emitOrdered({
      type: "session.config",
      sessionId: this.sessionId,
      config: this.buildConfigState(),
    });
  }

  private completeTurn(turnId: string, messages: EpiAgentMessage[]): void {
    this.reducer.finalizeBackgroundCardsForTurn();
    this.activeTurnId = null;
    this.activeTurnStarted = false;
    this.activeClientMessageId = null;
    this.pendingSettledMessages = null;
    this.pendingSteerSubmissions = [];
    this.stopUsagePolling();

    const metrics = this.turnMetrics.finish();
    const errorMessage = latestErrorMessage(messages);

    void this.pollUsageOnce(turnId);
    void this.refreshStateAndConfig(true);

    if (errorMessage) {
      this.emitOrdered({
        type: "session.turn",
        sessionId: this.sessionId,
        turnId,
        state: "failed",
        error: { message: errorMessage },
      });
      return;
    }

    this.emitOrdered({
      type: "session.turn",
      sessionId: this.sessionId,
      turnId,
      state: "completed",
      ...(metrics.length > 0 ? { metrics } : {}),
    });
  }

  private cancelTurn(turnId: string): void {
    this.reducer.finalizeBackgroundCardsForTurn();
    this.activeTurnId = null;
    this.activeTurnStarted = false;
    this.activeClientMessageId = null;
    this.pendingSettledMessages = null;
    this.pendingSteerSubmissions = [];
    this.stopUsagePolling();
    this.turnMetrics.reset();
    this.emitOrdered({
      type: "session.turn",
      sessionId: this.sessionId,
      turnId,
      state: "canceled",
    });
  }

  private failTurn(turnId: string, message: string): void {
    this.reducer.finalizeBackgroundCardsForTurn();
    this.activeTurnId = null;
    this.activeTurnStarted = false;
    this.activeClientMessageId = null;
    this.pendingSettledMessages = null;
    this.pendingSteerSubmissions = [];
    this.stopUsagePolling();
    this.turnMetrics.reset();
    this.emitOrdered({
      type: "session.turn",
      sessionId: this.sessionId,
      turnId,
      state: "failed",
      error: { message },
    });
  }

  private denyAllPendingDialogs(): void {
    for (const [id, dialog] of this.pendingDialogs) {
      if (dialog.timer) clearTimeout(dialog.timer);
      this.rpc?.notify({ type: "extension_ui_response", id: dialog.id, cancelled: true });
      this.emitOrdered({
        type: "session.permission_resolved",
        sessionId: this.sessionId,
        permissionId: id,
      });
    }
    this.pendingDialogs.clear();
  }

  private clearPendingDialogs(emitResolved: boolean): void {
    for (const [id, dialog] of this.pendingDialogs) {
      if (dialog.timer) clearTimeout(dialog.timer);
      if (emitResolved) {
        this.emitOrdered({
          type: "session.permission_resolved",
          sessionId: this.sessionId,
          permissionId: id,
        });
      }
    }
    this.pendingDialogs.clear();
  }

  private rejectPendingBridgeCommands(reason: string): void {
    for (const pending of this.pendingBridgeCommands.values()) {
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, error: reason });
    }
    this.pendingBridgeCommands.clear();
  }

  private startUsagePolling(): void {
    if (this.usageTimer) return;
    this.usageTimer = setInterval(() => {
      void this.pollUsageOnce(this.activeTurnId ?? undefined);
    }, USAGE_POLL_MS);
  }

  private stopUsagePolling(): void {
    if (this.usageTimer) {
      clearInterval(this.usageTimer);
      this.usageTimer = null;
    }
  }

  private async pollUsageOnce(turnId?: string): Promise<void> {
    if (!this.rpc || !this.rpc.isAlive || this.closed) return;
    try {
      const stats = await this.rpc.request<EpiSessionStats>({ type: "get_session_stats" }, { timeoutMs: 5_000 });
      const usage = mapSessionStatsToUsage(stats);
      if (usage && !usageEqual(usage, this.lastUsage)) {
        this.lastUsage = usage;
        this.emitOrdered({
          type: "session.usage",
          sessionId: this.sessionId,
          ...(turnId ? { turnId } : {}),
          usage,
        });
      }
    } catch {
      // Non-fatal; skip poll tick.
    }
  }

  private async refreshStateAndConfig(checkPersistence: boolean, signal?: AbortSignal): Promise<void> {
    if (!this.rpc || !this.rpc.isAlive || this.closed) return;
    try {
      const prevFile = this.state?.sessionFile;
      const prevSessionId = this.state?.sessionId;
      const nextState = await this.rpc.request<EpiSessionState>(
        { type: "get_state" },
        { timeoutMs: 10_000, signal },
      );
      this.state = nextState;

      if (checkPersistence && nextState.sessionFile && (nextState.sessionFile !== prevFile || nextState.sessionId !== prevSessionId)) {
        const persistence = this.buildPersistence();
        if (persistence) {
          this.emitOrdered({
            type: "session.persistence",
            sessionId: this.sessionId,
            persistence,
          });
        }
      }

      this.emitOrdered({
        type: "session.config",
        sessionId: this.sessionId,
        config: this.buildConfigState(),
      });
    } catch {
      // Ignore transient refresh failure.
    }
  }

  private buildPersistence(): ProviderPersistence | undefined {
    const file = this.state?.sessionFile;
    if (!file) return undefined;
    const data: EpiPersistenceData = {
      sessionFile: file,
      ...(this.state?.sessionId ? { sessionId: this.state.sessionId } : {}),
      cwd: this.config.cwd,
      ...(this.state?.model ? { model: formatModelId(this.state.model) } : {}),
      ...(this.state?.thinkingLevel ? { thinkingOption: this.state.thinkingLevel } : {}),
    };
    return { version: 1, data: data as Record<string, string> };
  }

  private buildConfigState(): ProviderConfigState {
    const models = this.availableModels.map(mapEpiModel);
    const currentModel = this.state?.model ? formatModelId(this.state.model) : undefined;
    const thinkingOptions = thinkingOptionsForModel(this.state?.model);
    return {
      ...(currentModel ? { model: currentModel } : {}),
      ...(this.state?.thinkingLevel ? { thinkingOption: this.state.thinkingLevel } : {}),
      models,
      modes: [],
      thinkingOptions,
    };
  }

  private emitOrdered(event: ProviderEvent): void {
    if (this.pendingOutput) {
      this.enqueueOutput(async () => {
        this.safeEmit(event);
      });
      return;
    }
    this.safeEmit(event);
  }

  private enqueueOutput(work: () => Promise<void>): void {
    const prev = this.pendingOutput ?? Promise.resolve();
    const next = prev
      .then(() => (this.closed ? undefined : work()))
      .catch(() => {})
      .finally(() => {
        if (this.pendingOutput === next) {
          this.pendingOutput = null;
        }
      });
    this.pendingOutput = next;
  }

  private async flushPendingWork(): Promise<void> {
    await this.tasks.waitForIdle();
    while (this.pendingOutput) {
      await this.pendingOutput;
    }
  }

  private safeEmit(event: ProviderEvent): void {
    if (!this.closed) this.emit(event);
  }
}

function latestErrorMessage(messages: EpiAgentMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg.role === "assistant") {
      if (typeof msg.errorMessage === "string" && msg.errorMessage.trim()) {
        return msg.errorMessage.trim();
      }
      if (msg.stopReason === "error") {
        return "EPI model request failed";
      }
    }
  }
  return null;
}
