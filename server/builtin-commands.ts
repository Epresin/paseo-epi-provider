import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import type { ProviderCommand, ProviderPrompt } from "@getpaseo/plugin/server/provider";
import type {
  EpiBackgroundTaskInfo,
  EpiModel,
  EpiSessionState,
  EpiSessionStats,
  EpiSlashCommand,
  EpiThinkingLevel,
} from "./types.js";

export const INTERNAL_BRIDGE_COMMANDS: ReadonlySet<string> = new Set(["paseo_tree", "paseo_reload"]);

export type BuiltinCommandName =
  | "compact"
  | "autocompact"
  | "model"
  | "thinking"
  | "name"
  | "session"
  | "tasks"
  | "export"
  | "copy"
  | "reload";

export const EPI_BUILTIN_SLASH_COMMANDS: readonly (ProviderCommand & { readonly name: BuiltinCommandName })[] = [
  {
    name: "compact",
    description: "Manually compact the session context",
    argumentHint: "[instructions]",
    kind: "command",
  },
  {
    name: "autocompact",
    description: "Toggle automatic context compaction",
    argumentHint: "[on|off|toggle]",
    kind: "command",
  },
  {
    name: "model",
    description: "Show or switch the current model",
    argumentHint: "[provider/model]",
    kind: "command",
  },
  {
    name: "thinking",
    description: "Show or set thinking level",
    argumentHint: "[level]",
    kind: "command",
  },
  {
    name: "name",
    description: "Show or set the session display name",
    argumentHint: "[name]",
    kind: "command",
  },
  {
    name: "session",
    description: "Show session info and usage stats",
    kind: "command",
  },
  {
    name: "tasks",
    description: "View running and recent background tasks",
    kind: "command",
  },
  {
    name: "export",
    description: "Export session (.html default, or .jsonl path)",
    argumentHint: "[path]",
    kind: "command",
  },
  {
    name: "copy",
    description: "Show the last assistant message",
    kind: "command",
  },
  {
    name: "reload",
    description: "Reload extensions, skills, prompts, themes, and context files",
    kind: "command",
  },
];

const BUILTIN_COMMAND_NAMES: ReadonlySet<string> = new Set(
  EPI_BUILTIN_SLASH_COMMANDS.map((command) => command.name),
);

export function isBuiltinCommandName(name: string): name is BuiltinCommandName {
  return BUILTIN_COMMAND_NAMES.has(name);
}

/**
 * Merge EPI's RPC `get_commands` list (extensions, prompts, skills) with the Paseo-supported
 * built-in EPI slash commands, stripping internal bridge commands.
 */
export function mergeBuiltinCommands(rpcCommands: readonly EpiSlashCommand[]): ProviderCommand[] {
  const mapped = new Map<string, ProviderCommand>(
    EPI_BUILTIN_SLASH_COMMANDS.map((command) => [command.name, { ...command }]),
  );

  for (const command of rpcCommands) {
    if (INTERNAL_BRIDGE_COMMANDS.has(command.name)) continue;
    const known = mapped.get(command.name);
    const argumentHint = command.input?.hint ?? known?.argumentHint;
    mapped.set(command.name, {
      name: command.name,
      description: command.description ?? command.source,
      ...(argumentHint ? { argumentHint } : {}),
      kind: command.source === "skill" ? "skill" : "command",
    });
  }

  return [...mapped.values()];
}

export interface ParsedBuiltinCommand {
  readonly name: BuiltinCommandName;
  readonly args: string;
}

/**
 * Detect a built-in slash command from either Paseo's structured `command` input or a plain-text
 * `message` starting with `/` (e.g. mixed-case `/COMPACT` or sent before commands synced).
 */
export function parseBuiltinCommandInput(prompt: ProviderPrompt): ParsedBuiltinCommand | null {
  if (prompt.input.type === "command") {
    const normalized = prompt.input.name.trim().toLowerCase();
    if (!isBuiltinCommandName(normalized)) return null;
    return { name: normalized, args: prompt.input.arguments.trim() };
  }

  if (prompt.input.content.length === 0) return null;
  const textParts: string[] = [];
  for (const block of prompt.input.content) {
    if (block.type !== "text" || "contextKind" in block) return null;
    textParts.push(block.text);
  }

  const trimmed = textParts.join("\n").trim();
  const match = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) return null;
  const normalized = match[1]!.toLowerCase();
  if (!isBuiltinCommandName(normalized)) return null;
  return { name: normalized, args: (match[2] ?? "").trim() };
}

export function parseAutoCompactMode(value: string): boolean | "toggle" | "unknown" {
  const mode = (value || "toggle").trim().toLowerCase();
  if (mode === "on" || mode === "true" || mode === "enable" || mode === "enabled") return true;
  if (mode === "off" || mode === "false" || mode === "disable" || mode === "disabled") return false;
  if (mode === "toggle") return "toggle";
  return "unknown";
}

function expandHomePath(inputPath: string): string {
  if (inputPath === "~") return homedir();
  if (inputPath.startsWith("~/")) return resolve(homedir(), inputPath.slice(2));
  return inputPath;
}

function formatModelRef(model: Pick<EpiModel, "provider" | "id">): string {
  return `${model.provider}/${model.id}`;
}

function findModelMatch(
  models: readonly EpiModel[],
  query: string,
): { kind: "exact"; model: EpiModel } | { kind: "ambiguous"; matches: EpiModel[] } | { kind: "none" } {
  const needle = query.trim().toLowerCase();
  if (!needle) return { kind: "none" };

  const exactFull = models.find((m) => formatModelRef(m).toLowerCase() === needle);
  if (exactFull) return { kind: "exact", model: exactFull };

  const exactId = models.filter((m) => m.id.toLowerCase() === needle);
  if (exactId.length === 1) return { kind: "exact", model: exactId[0]! };
  if (exactId.length > 1) return { kind: "ambiguous", matches: exactId };

  const partial = models.filter(
    (m) =>
      formatModelRef(m).toLowerCase().includes(needle) ||
      (m.name ? m.name.toLowerCase().includes(needle) : false),
  );
  if (partial.length === 1) return { kind: "exact", model: partial[0]! };
  if (partial.length > 1) return { kind: "ambiguous", matches: partial };
  return { kind: "none" };
}

function formatNumber(n: number): string {
  return n.toLocaleString("en-US");
}

function formatSessionSummary(state: EpiSessionState | null, stats: EpiSessionStats | null): string {
  const lines: string[] = ["Session Info"];
  if (state?.sessionId) lines.push(`- ID: ${state.sessionId}`);
  if (state?.sessionName) lines.push(`- Name: ${state.sessionName}`);
  if (state?.sessionFile) lines.push(`- File: ${state.sessionFile}`);
  if (state?.model) lines.push(`- Model: ${formatModelRef(state.model)}`);
  if (state?.thinkingLevel) lines.push(`- Thinking: ${state.thinkingLevel}`);
  if (typeof state?.autoCompactionEnabled === "boolean") {
    lines.push(`- Auto-compaction: ${state.autoCompactionEnabled ? "enabled" : "disabled"}`);
  }
  if (typeof state?.messageCount === "number") {
    lines.push(`- Messages: ${state.messageCount}`);
  }
  if (typeof state?.pendingMessageCount === "number" && state.pendingMessageCount > 0) {
    lines.push(`- Pending messages: ${state.pendingMessageCount}`);
  }

  const contextUsage = stats?.contextUsage ?? state?.contextUsage;
  if (contextUsage && typeof contextUsage.tokens === "number" && typeof contextUsage.contextWindow === "number") {
    const pct =
      typeof contextUsage.percent === "number"
        ? ` (${contextUsage.percent.toFixed(1)}%)`
        : contextUsage.contextWindow > 0
          ? ` (${((contextUsage.tokens / contextUsage.contextWindow) * 100).toFixed(1)}%)`
          : "";
    lines.push(`- Context: ${formatNumber(contextUsage.tokens)} / ${formatNumber(contextUsage.contextWindow)}${pct}`);
  }

  if (stats?.tokens) {
    const parts: string[] = [];
    if (typeof stats.tokens.input === "number") parts.push(`in ${formatNumber(stats.tokens.input)}`);
    if (typeof stats.tokens.output === "number") parts.push(`out ${formatNumber(stats.tokens.output)}`);
    if (typeof stats.tokens.cacheRead === "number" && stats.tokens.cacheRead > 0) {
      parts.push(`cache read ${formatNumber(stats.tokens.cacheRead)}`);
    }
    if (typeof stats.tokens.cacheWrite === "number" && stats.tokens.cacheWrite > 0) {
      parts.push(`cache write ${formatNumber(stats.tokens.cacheWrite)}`);
    }
    if (parts.length > 0) lines.push(`- Tokens: ${parts.join(", ")}`);
  }

  if (typeof stats?.cost === "number") {
    lines.push(`- Cost: $${stats.cost.toFixed(4)}`);
  }
  if (typeof stats?.toolCalls === "number") {
    lines.push(`- Tool calls: ${stats.toolCalls}`);
  }

  return lines.join("\n");
}

function formatTasksSummary(tasks: readonly EpiBackgroundTaskInfo[]): string {
  if (tasks.length === 0) return "No background tasks in this session.";
  const lines = tasks.map((task) => {
    const meta: string[] = [task.tool, `id: ${task.taskId}`];
    if (task.model) meta.push(`model: ${task.model}`);
    if (task.deliveryState) meta.push(`delivery: ${task.deliveryState}`);
    return `- [${task.status}] ${task.title} (${meta.join(", ")})`;
  });
  return [`Background Tasks (${tasks.length})`, ...lines].join("\n");
}

export interface BuiltinCommandHost {
  readonly cwd: string;
  readonly taskBridgeSupported: boolean;
  getStateSnapshot(): EpiSessionState | null;
  getAvailableModelsSnapshot(): readonly EpiModel[];
  setAvailableModels(models: EpiModel[]): void;
  updateState(patch: Partial<EpiSessionState>): void;
  requestRpc<T = unknown>(
    payload: Record<string, unknown> & { type: string },
    options?: { timeoutMs?: number | null },
  ): Promise<T>;
  refreshStateAndConfig(checkPersistence: boolean): Promise<void>;
  refreshCommandsAndModels(): Promise<void>;
  pollUsage(turnId: string): Promise<void>;
  runReloadBridge(): Promise<{ ok: boolean; error?: string }>;
  emitAssistantMessage(text: string): void;
  fallbackThinkingLevels(): readonly EpiThinkingLevel[];
}

export async function executeBuiltinCommand(
  command: ParsedBuiltinCommand,
  turnId: string,
  host: BuiltinCommandHost,
): Promise<void> {
  switch (command.name) {
    case "compact": {
      try {
        await host.requestRpc(
          {
            type: "compact",
            ...(command.args ? { customInstructions: command.args } : {}),
          },
          { timeoutMs: null },
        );
        await host.pollUsage(turnId);
        await host.refreshStateAndConfig(true);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        host.emitAssistantMessage(`[Error] Failed to compact context: ${message}`);
      }
      return;
    }

    case "autocompact": {
      let enabled = parseAutoCompactMode(command.args);
      if (enabled === "unknown") {
        host.emitAssistantMessage("[Error] Usage: /autocompact [on|off|toggle]");
        return;
      }
      if (enabled === "toggle") {
        try {
          const state = await host.requestRpc<EpiSessionState>({ type: "get_state" }, { timeoutMs: 10_000 });
          if (typeof state.autoCompactionEnabled !== "boolean") {
            host.emitAssistantMessage(
              "[Error] Auto-compaction state is unavailable. Use /autocompact on or /autocompact off.",
            );
            return;
          }
          enabled = !state.autoCompactionEnabled;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          host.emitAssistantMessage(`[Error] Failed to inspect auto-compaction state: ${message}`);
          return;
        }
      }
      try {
        await host.requestRpc({ type: "set_auto_compaction", enabled }, { timeoutMs: 10_000 });
        host.updateState({ autoCompactionEnabled: enabled });
        host.emitAssistantMessage(`Auto-compaction ${enabled ? "enabled" : "disabled"}.`);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        host.emitAssistantMessage(`[Error] Failed to set auto-compaction: ${message}`);
      }
      return;
    }

    case "model": {
      let models: readonly EpiModel[] = host.getAvailableModelsSnapshot();
      try {
        const resp = await host.requestRpc<{ models?: EpiModel[] }>(
          { type: "get_available_models" },
          { timeoutMs: 15_000 },
        );
        if (Array.isArray(resp?.models)) {
          models = resp.models;
          host.setAvailableModels(resp.models);
        }
      } catch {
        // Fall back to cached models.
      }

      if (!command.args) {
        const current = host.getStateSnapshot()?.model;
        const header = current ? `Current model: ${formatModelRef(current)}` : "Current model: none";
        if (models.length === 0) {
          host.emitAssistantMessage(`${header}\nNo available models reported.`);
          return;
        }
        const preview = models.slice(0, 40).map((m) => `- ${formatModelRef(m)}`);
        const suffix = models.length > 40 ? `\n… and ${models.length - 40} more` : "";
        host.emitAssistantMessage(
          `${header}\nAvailable models (${models.length}):\n${preview.join("\n")}${suffix}\nUsage: /model <provider/model>`,
        );
        return;
      }

      const match = findModelMatch(models, command.args);
      if (match.kind === "none") {
        host.emitAssistantMessage(`[Error] Model not found: ${command.args}`);
        return;
      }
      if (match.kind === "ambiguous") {
        const list = match.matches.slice(0, 10).map((m) => `- ${formatModelRef(m)}`).join("\n");
        const more = match.matches.length > 10 ? `\n… and ${match.matches.length - 10} more` : "";
        host.emitAssistantMessage(
          `[Error] Multiple models match "${command.args}". Specify provider/model:\n${list}${more}`,
        );
        return;
      }

      try {
        await host.requestRpc(
          { type: "set_model", provider: match.model.provider, modelId: match.model.id },
          { timeoutMs: 15_000 },
        );
        await host.refreshStateAndConfig(true);
        host.emitAssistantMessage(`Model set to ${formatModelRef(match.model)}.`);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        host.emitAssistantMessage(`[Error] Failed to set model: ${message}`);
      }
      return;
    }

    case "thinking": {
      let levels: readonly string[];
      try {
        const resp = await host.requestRpc<{ levels?: string[] }>(
          { type: "get_available_thinking_levels" },
          { timeoutMs: 10_000 },
        );
        levels = Array.isArray(resp?.levels) && resp.levels.length > 0 ? resp.levels : host.fallbackThinkingLevels();
      } catch {
        levels = host.fallbackThinkingLevels();
      }

      if (!command.args) {
        const current = host.getStateSnapshot()?.thinkingLevel ?? "unknown";
        host.emitAssistantMessage(
          `Current thinking level: ${current}\nAvailable: ${levels.join(", ")}\nUsage: /thinking <level>`,
        );
        return;
      }

      const requested = command.args.toLowerCase();
      if (!levels.includes(requested)) {
        host.emitAssistantMessage(
          `[Error] Unsupported thinking level "${command.args}". Available: ${levels.join(", ")}`,
        );
        return;
      }

      try {
        await host.requestRpc({ type: "set_thinking_level", level: requested }, { timeoutMs: 10_000 });
        await host.refreshStateAndConfig(true);
        host.emitAssistantMessage(`Thinking level set to ${requested}.`);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        host.emitAssistantMessage(`[Error] Failed to set thinking level: ${message}`);
      }
      return;
    }

    case "name": {
      if (!command.args) {
        try {
          const state = await host.requestRpc<EpiSessionState>({ type: "get_state" }, { timeoutMs: 10_000 });
          host.updateState(state);
          host.emitAssistantMessage(
            state.sessionName
              ? `Session name: ${state.sessionName}`
              : "Session has no display name. Usage: /name <name>",
          );
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          host.emitAssistantMessage(`[Error] Failed to read session name: ${message}`);
        }
        return;
      }

      try {
        await host.requestRpc({ type: "set_session_name", name: command.args }, { timeoutMs: 10_000 });
        host.updateState({ sessionName: command.args });
        host.emitAssistantMessage(`Session renamed to "${command.args}".`);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        host.emitAssistantMessage(`[Error] Failed to rename session: ${message}`);
      }
      return;
    }

    case "session": {
      const [state, stats] = await Promise.all([
        host.requestRpc<EpiSessionState>({ type: "get_state" }, { timeoutMs: 10_000 }).catch(() => host.getStateSnapshot()),
        host.requestRpc<EpiSessionStats>({ type: "get_session_stats" }, { timeoutMs: 10_000 }).catch(() => null),
      ]);
      if (state) host.updateState(state);
      host.emitAssistantMessage(formatSessionSummary(state, stats));
      return;
    }

    case "tasks": {
      if (!host.taskBridgeSupported) {
        host.emitAssistantMessage("Background task bridge is not available in this EPI session.");
        return;
      }
      try {
        const resp = await host.requestRpc<{ tasks?: EpiBackgroundTaskInfo[] }>(
          { type: "get_background_tasks" },
          { timeoutMs: 10_000 },
        );
        host.emitAssistantMessage(formatTasksSummary(resp?.tasks ?? []));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        host.emitAssistantMessage(`[Error] Failed to list background tasks: ${message}`);
      }
      return;
    }

    case "export": {
      const targetArg = command.args;
      if (targetArg && /\.jsonl$/i.test(targetArg)) {
        try {
          const state = await host
            .requestRpc<EpiSessionState>({ type: "get_state" }, { timeoutMs: 10_000 })
            .catch(() => host.getStateSnapshot());
          const sessionFile = state?.sessionFile;
          if (!sessionFile || !existsSync(sessionFile)) {
            host.emitAssistantMessage("[Error] No persisted session file is available to export as JSONL.");
            return;
          }
          const expanded = expandHomePath(targetArg);
          const outputPath = isAbsolute(expanded) ? expanded : resolve(host.cwd, expanded);
          mkdirSync(dirname(outputPath), { recursive: true });
          copyFileSync(sessionFile, outputPath);
          host.emitAssistantMessage(`Exported session JSONL to ${outputPath}`);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          host.emitAssistantMessage(`[Error] Failed to export session JSONL: ${message}`);
        }
        return;
      }

      try {
        const outputPath = targetArg
          ? (() => {
              const expanded = expandHomePath(targetArg);
              return isAbsolute(expanded) ? expanded : resolve(host.cwd, expanded);
            })()
          : undefined;
        const resp = await host.requestRpc<{ path?: string }>(
          {
            type: "export_html",
            ...(outputPath ? { outputPath } : {}),
          },
          { timeoutMs: 30_000 },
        );
        host.emitAssistantMessage(`Exported session to ${resp?.path ?? outputPath ?? "(default path)"}`);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        host.emitAssistantMessage(`[Error] Failed to export session: ${message}`);
      }
      return;
    }

    case "copy": {
      try {
        const resp = await host.requestRpc<{ text?: string | null }>(
          { type: "get_last_assistant_text" },
          { timeoutMs: 10_000 },
        );
        const text = resp?.text;
        if (!text) {
          host.emitAssistantMessage("No assistant message available to copy.");
          return;
        }
        host.emitAssistantMessage(text);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        host.emitAssistantMessage(`[Error] Failed to read last assistant message: ${message}`);
      }
      return;
    }

    case "reload": {
      try {
        const res = await host.runReloadBridge();
        if (!res.ok) {
          host.emitAssistantMessage(`[Error] Failed to reload EPI resources: ${res.error ?? "Reload failed"}`);
          return;
        }
        await host.refreshCommandsAndModels();
        host.emitAssistantMessage("Reloaded EPI extensions, skills, prompts, themes, and context files.");
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        host.emitAssistantMessage(`[Error] Failed to reload EPI resources: ${message}`);
      }
      return;
    }
  }
}

export function makeBuiltinOutputId(prefix: string): string {
  return `${prefix}-${randomUUID()}`;
}
