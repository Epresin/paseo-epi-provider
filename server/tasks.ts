import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { EpiEventReducer } from "./reducer.js";
import type { EpiAgentMessage, EpiBackgroundTaskInfo, EpiRpcEvent, EpiSessionEntry } from "./types.js";

interface BufferedSnapshot {
  readonly entries: EpiSessionEntry[];
  readonly runStartIndex: number;
  readonly streamingMessage?: EpiAgentMessage;
}

interface ManagedChild {
  readonly key: string;
  readonly epiSessionId: string;
  readonly childSessionId: string;
  readonly taskId: string;
  readonly receiptId: string;
  readonly toolCallId: string;
  readonly turnId: string;
  readonly reducer: EpiEventReducer;
  snapshotReceived: boolean;
  snapshotApplied: boolean;
  finalizing: boolean;
  closed: boolean;
  terminalState?: "completed" | "failed" | "canceled";
  chain: Promise<void>;
  pendingEvents: EpiRpcEvent[];
}

export interface TaskCoordinatorOptions {
  readonly rootSessionId: string;
  readonly cwd: string;
  readonly subsessionEnabled: boolean;
  readonly emit: (event: ProviderEvent) => void;
  readonly onLinkSubagentTool?: (toolCallId: string, childSessionId: string, subAgentType?: string) => void;
  readonly onTaskCancelled?: (info: { taskId: string; receiptId: string; toolCallId: string }) => void;
  readonly fetchTaskTranscript?: (
    taskId: string,
    receiptId: string,
  ) => Promise<BufferedSnapshot | null>;
}

const MAX_CLOSED_KEYS = 512;

function scopedKey(epiSessionId: string, taskId: string, receiptId: string): string {
  return `${epiSessionId}\0${taskId}\0${receiptId}`;
}

export function makeChildSessionId(epiSessionId: string, receiptId: string): string {
  return `epi:${epiSessionId}:${receiptId}`;
}

function mapTaskStatusToTurnState(
  status: EpiBackgroundTaskInfo["status"],
): "completed" | "failed" | "canceled" | undefined {
  if (status === "completed") return "completed";
  if (status === "failed") return "failed";
  if (status === "cancelled") return "canceled";
  return undefined;
}

/**
 * Coordinates EPI background tasks and Paseo per-run child subsessions.
 *
 * Uses per-receipt child IDs (`epi:${epiSessionId}:${receiptId}`) and serializes every child's
 * snapshot replay, live events, async image materialization, and terminal close onto a per-child
 * promise chain so fast children never lose transcript items or emit after close.
 */
export class EpiTaskCoordinator {
  private readonly options: TaskCoordinatorOptions;
  private epiSessionId = "unknown";
  private hasPendingWorkFromEpi = false;
  private readonly tasks = new Map<string, EpiBackgroundTaskInfo>();
  private readonly children = new Map<string, ManagedChild>();
  private readonly closedKeys = new Set<string>();
  private readonly latestKeyByTaskId = new Map<string, string>();
  private readonly pendingSnapshots = new Map<string, BufferedSnapshot>();
  private readonly pendingEvents = new Map<string, EpiRpcEvent[]>();
  private readonly activeChains = new Set<Promise<void>>();

  constructor(options: TaskCoordinatorOptions) {
    this.options = options;
  }

  setEpiSessionId(sessionId: string): void {
    if (this.epiSessionId !== "unknown" && this.epiSessionId !== sessionId) {
      this.closeSessionChildren(this.epiSessionId);
    }
    this.epiSessionId = sessionId;
  }

  /** Conservative check for `session.can_stop_runtime`: refuse shutdown while tasks, deliveries, or child chains remain. */
  hasActiveWork(): boolean {
    if (this.hasPendingWorkFromEpi) return true;
    if (this.activeChains.size > 0) return true;
    for (const task of this.tasks.values()) {
      if (task.status === "running" || task.status === "stopping" || task.deliveryState === "pending") {
        return true;
      }
    }
    return false;
  }

  /** Wait for all in-flight child snapshot / event / finalization chains to settle. */
  async waitForIdle(): Promise<void> {
    while (this.activeChains.size > 0) {
      await Promise.allSettled([...this.activeChains]);
    }
  }

  /** Reconcile authoritative `BackgroundTaskInfo[]` snapshot from EPI. */
  reconcileTasks(
    epiSessionId: string,
    rows: readonly EpiBackgroundTaskInfo[],
    hasPendingWork?: boolean,
  ): void {
    if (this.epiSessionId !== "unknown" && this.epiSessionId !== epiSessionId) {
      this.closeSessionChildren(this.epiSessionId);
    }
    this.epiSessionId = epiSessionId;
    if (typeof hasPendingWork === "boolean") {
      this.hasPendingWorkFromEpi = hasPendingWork;
    }

    const seenKeys = new Set<string>();

    for (const row of rows) {
      const key = scopedKey(epiSessionId, row.taskId, row.receiptId);
      seenKeys.add(key);
      const prev = this.tasks.get(key);
      this.tasks.set(key, row);
      this.latestKeyByTaskId.set(row.taskId, key);

      if (row.status === "cancelled" && prev?.status !== "cancelled") {
        this.options.onTaskCancelled?.({
          taskId: row.taskId,
          receiptId: row.receiptId,
          toolCallId: row.toolCallId,
        });
      }

      if (row.inspectable && this.options.subsessionEnabled && !this.closedKeys.has(key)) {
        const child = this.ensureChildOpened(epiSessionId, row);
        const terminal = mapTaskStatusToTurnState(row.status);
        // Only finalize once delivery is no longer pending (or if already cancelled/failed) so
        // `resultError` / `task-result.isError` is honored before irreversible close.
        if (terminal && (row.deliveryState !== "pending" || terminal === "canceled" || terminal === "failed")) {
          this.finalizeChild(child, terminal);
        }
      }
    }

    // Any previously tracked task evicted or removed from the active branch is settled cleanly.
    for (const [key, prev] of [...this.tasks.entries()]) {
      if (seenKeys.has(key)) continue;
      this.tasks.delete(key);
      if (this.latestKeyByTaskId.get(prev.taskId) === key) {
        this.latestKeyByTaskId.delete(prev.taskId);
      }
      const child = this.children.get(key);
      if (child && !child.finalizing && !child.closed) {
        const terminal = mapTaskStatusToTurnState(prev.status) ?? "canceled";
        this.finalizeChild(child, terminal);
      }
    }
  }

  handleSubsessionSnapshot(input: {
    sessionId: string;
    taskId: string;
    receiptId: string;
    entries: EpiSessionEntry[];
    runStartIndex: number;
    streamingMessage?: EpiAgentMessage;
  }): Promise<void> {
    if (!this.options.subsessionEnabled) return Promise.resolve();
    // Never let a stale deferred snapshot overwrite a newer bound EPI session ID.
    if (this.epiSessionId !== "unknown" && input.sessionId !== this.epiSessionId) {
      return Promise.resolve();
    }
    const key = scopedKey(input.sessionId, input.taskId, input.receiptId);
    if (this.closedKeys.has(key)) return Promise.resolve();

    const snap: BufferedSnapshot = {
      entries: input.entries,
      runStartIndex: input.runStartIndex,
      streamingMessage: input.streamingMessage,
    };

    const existingChild = this.children.get(key);
    if (existingChild) {
      if (existingChild.snapshotReceived || existingChild.closed) return existingChild.chain;
      existingChild.snapshotReceived = true;
      return this.enqueueChildOp(existingChild, () => this.applySnapshotToChild(existingChild, snap));
    }

    const task = this.tasks.get(key);
    if (!task) {
      this.pendingSnapshots.set(key, snap);
      return Promise.resolve();
    }

    const child = this.ensureChildOpened(input.sessionId, task);
    if (child.snapshotReceived || child.closed) return child.chain;
    child.snapshotReceived = true;
    return this.enqueueChildOp(child, () => this.applySnapshotToChild(child, snap));
  }

  handleSubsessionEvent(input: {
    sessionId: string;
    taskId: string;
    receiptId: string;
    event: EpiRpcEvent;
  }): void {
    if (!this.options.subsessionEnabled) return;
    if (this.epiSessionId !== "unknown" && input.sessionId !== this.epiSessionId) return;
    const key = scopedKey(input.sessionId, input.taskId, input.receiptId);
    if (this.closedKeys.has(key)) return;

    const child = this.children.get(key);
    if (!child) {
      const queue = this.pendingEvents.get(key) ?? [];
      queue.push(input.event);
      this.pendingEvents.set(key, queue);
      return;
    }
    if (child.closed) return;

    if (!child.snapshotReceived) {
      child.pendingEvents.push(input.event);
      return;
    }

    this.enqueueChildOp(child, async () => {
      if (!child.closed) {
        child.reducer.handleLiveEvent(input.event);
      }
    });
  }

  /**
   * Handle a committed `task-result` notification on the parent session.
   * Returns true if this notification belongs to a managed subagent child (so the parent can
   * suppress a redundant raw dump in the main timeline).
   */
  handleParentTaskResult(info: {
    taskId: string;
    receiptId?: string;
    tool: string;
    status: "completed" | "failed" | "cancelled";
    isError: boolean;
    text: string;
  }): boolean {
    const key =
      info.receiptId && this.epiSessionId !== "unknown"
        ? scopedKey(this.epiSessionId, info.taskId, info.receiptId)
        : this.latestKeyByTaskId.get(info.taskId);
    if (!key) return false;

    const existingTask = this.tasks.get(key);
    if (existingTask) {
      this.tasks.set(key, {
        ...existingTask,
        status: info.isError ? "failed" : info.status,
        deliveryState: "delivered",
      });
    }

    const child = this.children.get(key);
    if (!child) {
      // Child may already have finalized and been pruned into closedKeys; still suppress duplicate dump.
      return this.closedKeys.has(key) && info.tool === "subagent";
    }

    const terminal: "completed" | "failed" | "canceled" =
      info.status === "cancelled" ? "canceled" : info.status === "failed" || info.isError ? "failed" : "completed";
    this.finalizeChild(child, terminal, info.isError ? info.text : undefined);
    return true;
  }

  /** Replay summary-only subagents during fresh EPI JSONL import (when live child transcripts are absent). */
  replayImportedSubagentSummary(input: {
    epiSessionId: string;
    receiptId: string;
    toolCallId: string;
    title: string;
    description: string;
    answerText?: string;
    status: "completed" | "failed" | "canceled";
  }): string {
    const childSessionId = makeChildSessionId(input.epiSessionId, input.receiptId);
    if (!this.options.subsessionEnabled) return childSessionId;

    const turnId = `replay-turn-${input.receiptId}`;
    this.options.emit({
      type: "session.opened",
      sessionId: childSessionId,
      parentSessionId: this.options.rootSessionId,
      toolCallId: input.toolCallId,
      capabilities: [],
      restoration: "parent",
      title: input.title,
      description: input.description,
      cwd: this.options.cwd,
    });
    this.options.emit({
      type: "session.turn",
      sessionId: childSessionId,
      turnId,
      state: "started",
    });
    if (input.description) {
      this.options.emit({
        type: "timeline.item",
        sessionId: childSessionId,
        item: { id: `${childSessionId}-prompt`, type: "user_message", text: input.description },
      });
    }
    if (input.answerText) {
      this.options.emit({
        type: "timeline.item",
        sessionId: childSessionId,
        item: {
          id: `${childSessionId}-answer`,
          type: "assistant_message",
          text: input.answerText,
          messageId: `${childSessionId}-answer`,
        },
      });
    }
    this.options.emit({
      type: "session.turn",
      sessionId: childSessionId,
      turnId,
      state: input.status,
      ...(input.status === "failed" ? { error: { message: input.answerText || "Subagent failed" } } : {}),
    });
    this.options.emit({
      type: "session.closed",
      sessionId: childSessionId,
    });
    return childSessionId;
  }

  async closeAll(): Promise<void> {
    for (const child of [...this.children.values()]) {
      if (!child.finalizing && !child.closed) {
        this.finalizeChild(child, child.terminalState ?? "canceled");
      }
    }
    await this.waitForIdle();
    this.children.clear();
    this.tasks.clear();
    this.latestKeyByTaskId.clear();
    this.pendingSnapshots.clear();
    this.pendingEvents.clear();
    this.hasPendingWorkFromEpi = false;
  }

  private closeSessionChildren(oldSessionId: string): void {
    for (const [key, child] of [...this.children.entries()]) {
      if (child.epiSessionId !== oldSessionId) continue;
      if (!child.finalizing && !child.closed) {
        this.finalizeChild(child, child.terminalState ?? "canceled");
      }
      this.pendingSnapshots.delete(key);
      this.pendingEvents.delete(key);
    }
    for (const [key, task] of [...this.tasks.entries()]) {
      if (!key.startsWith(`${oldSessionId}\0`)) continue;
      this.tasks.delete(key);
      if (this.latestKeyByTaskId.get(task.taskId) === key) {
        this.latestKeyByTaskId.delete(task.taskId);
      }
    }
  }

  private ensureChildOpened(epiSessionId: string, task: EpiBackgroundTaskInfo): ManagedChild {
    const key = scopedKey(epiSessionId, task.taskId, task.receiptId);
    const existing = this.children.get(key);
    if (existing) return existing;

    const childSessionId = makeChildSessionId(epiSessionId, task.receiptId);
    const turnId = `epi-child-turn-${task.receiptId}`;
    const modelTag = task.model
      ? `${task.model}${task.thinkingLevel ? ` · ${task.thinkingLevel}` : ""}`
      : task.tool;
    const title = modelTag;
    const description = task.title;

    let childRef!: ManagedChild;
    const reducer = new EpiEventReducer(childSessionId, {
      emitLiveUserMessages: true,
      onEmit: (event) => {
        if (!childRef.closed) this.options.emit(event);
      },
      onScheduleAsync: (work) => {
        // Serialize child async image materialization onto the child's chain so images
        // always finish before terminal session.turn / session.closed.
        this.enqueueChildOp(childRef, async () => {
          if (!childRef.closed) {
            await work((ev) => {
              if (!childRef.closed) this.options.emit(ev);
            });
          }
        });
      },
    });
    reducer.beginTurn();

    const bufferedEvents = this.pendingEvents.get(key) ?? [];
    this.pendingEvents.delete(key);

    const child: ManagedChild = {
      key,
      epiSessionId,
      childSessionId,
      taskId: task.taskId,
      receiptId: task.receiptId,
      toolCallId: task.toolCallId,
      turnId,
      reducer,
      snapshotReceived: false,
      snapshotApplied: false,
      finalizing: false,
      closed: false,
      chain: Promise.resolve(),
      pendingEvents: bufferedEvents,
    };
    childRef = child;
    this.children.set(key, child);

    this.options.onLinkSubagentTool?.(task.toolCallId, childSessionId, modelTag);

    this.options.emit({
      type: "session.opened",
      sessionId: childSessionId,
      parentSessionId: this.options.rootSessionId,
      toolCallId: task.toolCallId,
      capabilities: [],
      restoration: "parent",
      title,
      description,
      cwd: this.options.cwd,
    });
    this.options.emit({
      type: "session.turn",
      sessionId: childSessionId,
      turnId,
      state: "started",
    });

    const pendingSnap = this.pendingSnapshots.get(key);
    if (pendingSnap) {
      this.pendingSnapshots.delete(key);
      child.snapshotReceived = true;
      void this.enqueueChildOp(child, () => this.applySnapshotToChild(child, pendingSnap));
    }

    return child;
  }

  private enqueueChildOp(child: ManagedChild, op: () => Promise<void>): Promise<void> {
    const next = child.chain
      .then(() => op())
      .catch(() => {
        // Keep per-child chain alive even if one operation throws.
      });
    child.chain = next;
    this.activeChains.add(next);
    void next.finally(() => {
      this.activeChains.delete(next);
    });
    return next;
  }

  private async applySnapshotToChild(child: ManagedChild, snap: BufferedSnapshot): Promise<void> {
    if (child.closed || child.snapshotApplied) return;
    await child.reducer.replayEntries(snap.entries, {
      fromIndex: snap.runStartIndex,
      includeUserRevertTokens: false,
    });
    if (snap.streamingMessage) {
      child.reducer.applyStreamingSnapshot(snap.streamingMessage);
    }
    child.snapshotApplied = true;

    if (child.pendingEvents.length > 0) {
      const queued = child.pendingEvents.splice(0, child.pendingEvents.length);
      for (const ev of queued) {
        if (!child.closed) child.reducer.handleLiveEvent(ev);
      }
    }
  }

  private finalizeChild(
    child: ManagedChild,
    state: "completed" | "failed" | "canceled",
    errorMessage?: string,
  ): void {
    if (child.closed || child.finalizing) return;
    child.finalizing = true;
    child.terminalState = state;

    void this.enqueueChildOp(child, async () => {
      if (child.closed) return;

      // If terminal state arrived before the snapshot, apply any buffered snapshot or fall back
      // to on-demand transcript recovery before closing the child.
      if (!child.snapshotApplied) {
        const buffered = this.pendingSnapshots.get(child.key);
        if (buffered) {
          this.pendingSnapshots.delete(child.key);
          child.snapshotReceived = true;
          await this.applySnapshotToChild(child, buffered);
        } else if (this.options.fetchTaskTranscript) {
          const recovered = await this.options
            .fetchTaskTranscript(child.taskId, child.receiptId)
            .catch(() => null);
          if (recovered && !child.snapshotApplied && !child.closed) {
            child.snapshotReceived = true;
            await this.applySnapshotToChild(child, recovered);
          }
        }
      }

      // Finalize any running nested/background tool cards inside the child before closing.
      child.reducer.finalizeBackgroundCardsForTurn();

      child.closed = true;
      this.pendingSnapshots.delete(child.key);
      this.pendingEvents.delete(child.key);
      this.children.delete(child.key);
      this.rememberClosedKey(child.key);

      this.options.emit({
        type: "session.turn",
        sessionId: child.childSessionId,
        turnId: child.turnId,
        state,
        ...(state === "failed" ? { error: { message: errorMessage || "Subagent failed" } } : {}),
      });
      this.options.emit({
        type: "session.closed",
        sessionId: child.childSessionId,
      });
    });
  }

  private rememberClosedKey(key: string): void {
    this.closedKeys.add(key);
    if (this.closedKeys.size > MAX_CLOSED_KEYS) {
      const oldest = this.closedKeys.values().next().value;
      if (oldest !== undefined) this.closedKeys.delete(oldest);
    }
  }
}
