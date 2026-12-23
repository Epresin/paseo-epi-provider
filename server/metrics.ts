import type { ProviderMetric, ProviderUsage } from "@getpaseo/plugin/server/provider";
import type { EpiSessionStats } from "./types.js";

export function mapSessionStatsToUsage(stats: EpiSessionStats | null | undefined): ProviderUsage | null {
  if (!stats) return null;
  const usage: ProviderUsage = {};
  if (typeof stats.tokens?.input === "number") usage.inputTokens = stats.tokens.input;
  if (typeof stats.tokens?.cacheRead === "number") usage.cachedInputTokens = stats.tokens.cacheRead;
  if (typeof stats.tokens?.output === "number") usage.outputTokens = stats.tokens.output;
  if (typeof stats.cost === "number") usage.totalCostUsd = stats.cost;
  if (typeof stats.contextUsage?.contextWindow === "number") {
    usage.contextWindowMaxTokens = stats.contextUsage.contextWindow;
  }
  if (typeof stats.contextUsage?.tokens === "number") {
    usage.contextWindowUsedTokens = stats.contextUsage.tokens;
  }
  return Object.keys(usage).length > 0 ? usage : null;
}

export function usageEqual(a: ProviderUsage | null, b: ProviderUsage | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.inputTokens === b.inputTokens &&
    a.cachedInputTokens === b.cachedInputTokens &&
    a.outputTokens === b.outputTokens &&
    a.totalCostUsd === b.totalCostUsd &&
    a.contextWindowMaxTokens === b.contextWindowMaxTokens &&
    a.contextWindowUsedTokens === b.contextWindowUsedTokens
  );
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  const seconds = ms / 1000;
  if (seconds < 59.95) return `${seconds.toFixed(1)}s`;
  const totalSeconds = Math.round(seconds);
  const mins = Math.floor(totalSeconds / 60);
  const rem = totalSeconds % 60;
  return `${mins}m ${rem}s`;
}

export class TurnMetricsTracker {
  private startedAt: number | null = null;
  private firstTokenAt: number | null = null;
  private toolCalls = 0;

  start(now = Date.now()): void {
    this.startedAt = now;
    this.firstTokenAt = null;
    this.toolCalls = 0;
  }

  noteFirstToken(now = Date.now()): void {
    if (this.startedAt !== null && this.firstTokenAt === null) {
      this.firstTokenAt = now;
    }
  }

  noteToolStart(): void {
    this.toolCalls += 1;
  }

  finish(now = Date.now()): ProviderMetric[] {
    if (this.startedAt === null) return [];
    const metrics: ProviderMetric[] = [];
    const elapsed = Math.max(0, now - this.startedAt);
    metrics.push({ label: "Duration", value: formatDuration(elapsed) });
    if (this.firstTokenAt !== null) {
      metrics.push({ label: "TTFT", value: formatDuration(Math.max(0, this.firstTokenAt - this.startedAt)) });
    }
    if (this.toolCalls > 0) {
      metrics.push({ label: "Tools", value: String(this.toolCalls) });
    }
    this.startedAt = null;
    this.firstTokenAt = null;
    this.toolCalls = 0;
    return metrics;
  }

  reset(): void {
    this.startedAt = null;
    this.firstTokenAt = null;
    this.toolCalls = 0;
  }
}
