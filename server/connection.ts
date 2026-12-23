import { homedir } from "node:os";
import type {
  ProviderCatalog,
  ProviderConnection,
  ProviderEvent,
  ProviderInput,
  ProviderLaunch,
} from "@getpaseo/plugin/server/provider";
import { EpiRpcProcess } from "./rpc-process.js";
import { EpiSession, formatModelId, mapEpiModel, thinkingOptionsForModel } from "./session.js";
import { listImportableEpiSessions } from "./session-discovery.js";
import type { EpiModel, EpiSessionState } from "./types.js";

export function createEpiConnection(
  launch: ProviderLaunch,
  negotiatedCapabilities: readonly string[],
): ProviderConnection {
  const listeners = new Set<(event: ProviderEvent) => void>();
  const sessions = new Map<string, EpiSession>();
  const inFlightRequests = new Map<string, AbortController>();
  let closed = false;

  const emit = (event: ProviderEvent): void => {
    if (closed) return;
    for (const listener of listeners) {
      listener(event);
    }
  };

  async function fetchCatalog(cwd: string | undefined, signal: AbortSignal): Promise<ProviderCatalog> {
    const rpc = new EpiRpcProcess({
      launch,
      args: ["--mode", "rpc", "--no-session"],
      cwd: cwd || homedir(),
      onEvent: () => {},
    });
    try {
      const [state, modelsResp] = await Promise.all([
        rpc.request<EpiSessionState>({ type: "get_state" }, { signal, timeoutMs: 20_000 }),
        rpc.request<{ models?: EpiModel[] }>({ type: "get_available_models" }, { signal, timeoutMs: 25_000 }),
      ]);
      const rawModels = modelsResp.models ?? [];
      const defaultModelId = state.model ? formatModelId(state.model) : undefined;
      const models = rawModels.map((m) => {
        const mapped = mapEpiModel(m);
        if (defaultModelId && mapped.id === defaultModelId) {
          return { ...mapped, isDefault: true };
        }
        return mapped;
      });
      return {
        models,
        modes: [],
        thinkingOptions: thinkingOptionsForModel(state.model),
        ...(defaultModelId ? { defaultModel: defaultModelId } : {}),
        ...(state.thinkingLevel ? { defaultThinkingOption: state.thinkingLevel } : {}),
      };
    } finally {
      await rpc.close().catch(() => {});
    }
  }

  function trackRequest(requestId: string): AbortController {
    const controller = new AbortController();
    inFlightRequests.set(requestId, controller);
    return controller;
  }

  function finishRequest(requestId: string): void {
    inFlightRequests.delete(requestId);
  }

  async function dispatch(input: ProviderInput): Promise<void> {
    if (closed) return;

    switch (input.type) {
      case "request.cancel": {
        const ctrl = inFlightRequests.get(input.requestId);
        ctrl?.abort();
        inFlightRequests.delete(input.requestId);
        return;
      }

      case "catalog": {
        const ctrl = trackRequest(input.requestId);
        try {
          const catalog = await fetchCatalog(input.cwd, ctrl.signal);
          if (!ctrl.signal.aborted) {
            emit({ type: "catalog", requestId: input.requestId, catalog });
          }
        } catch (err) {
          if (!ctrl.signal.aborted) {
            emit({
              type: "request.failed",
              requestId: input.requestId,
              error: { message: err instanceof Error ? err.message : String(err) },
            });
          }
        } finally {
          finishRequest(input.requestId);
        }
        return;
      }

      case "sessions": {
        try {
          const summaries = listImportableEpiSessions({
            cwd: input.cwd,
            query: input.query,
            limit: input.limit,
            env: launch.env,
          });
          emit({ type: "sessions", requestId: input.requestId, sessions: summaries });
        } catch (err) {
          emit({
            type: "request.failed",
            requestId: input.requestId,
            error: { message: err instanceof Error ? err.message : String(err) },
          });
        }
        return;
      }

      case "session.open": {
        const ctrl = trackRequest(input.requestId);
        const session = new EpiSession({
          sessionId: input.sessionId,
          launch,
          capabilities: negotiatedCapabilities,
          config: input.config,
          persistence: input.persistence,
          history: input.history,
          emit,
        });
        sessions.set(input.sessionId, session);
        try {
          await session.open(input.requestId, ctrl.signal);
        } catch (err) {
          sessions.delete(input.sessionId);
          if (!ctrl.signal.aborted) {
            emit({
              type: "request.failed",
              requestId: input.requestId,
              error: { message: err instanceof Error ? err.message : String(err) },
            });
          }
        } finally {
          finishRequest(input.requestId);
        }
        return;
      }

      case "session.prompt": {
        const session = sessions.get(input.sessionId);
        if (!session) {
          emit({
            type: "session.prompt_result",
            sessionId: input.sessionId,
            clientMessageId: input.prompt.clientMessageId,
            result: { type: "failed", error: { message: `Unknown EPI session: ${input.sessionId}` } },
          });
          return;
        }
        await session.prompt(input.prompt);
        return;
      }

      case "session.interrupt": {
        const session = sessions.get(input.sessionId);
        if (!session) {
          emit({ type: "request.completed", requestId: input.requestId });
          return;
        }
        const ctrl = trackRequest(input.requestId);
        try {
          await session.interrupt(input.requestId, ctrl.signal);
        } finally {
          finishRequest(input.requestId);
        }
        return;
      }

      case "session.permission": {
        const session = sessions.get(input.sessionId);
        session?.respondToPermission(input.permissionId, input.response);
        return;
      }

      case "session.configure": {
        const session = sessions.get(input.sessionId);
        if (!session) {
          emit({
            type: "request.failed",
            requestId: input.requestId,
            error: { message: `Unknown EPI session: ${input.sessionId}` },
          });
          return;
        }
        const ctrl = trackRequest(input.requestId);
        try {
          await session.configure(input.requestId, input.changes, ctrl.signal);
        } finally {
          finishRequest(input.requestId);
        }
        return;
      }

      case "session.revert": {
        const session = sessions.get(input.sessionId);
        if (!session) {
          emit({
            type: "request.failed",
            requestId: input.requestId,
            error: { message: `Unknown EPI session: ${input.sessionId}` },
          });
          return;
        }
        if (input.scope !== "conversation") {
          emit({
            type: "request.failed",
            requestId: input.requestId,
            error: { message: `Unsupported revert scope: ${input.scope}` },
          });
          return;
        }
        const ctrl = trackRequest(input.requestId);
        try {
          await session.revert(input.requestId, input.token, ctrl.signal);
        } finally {
          finishRequest(input.requestId);
        }
        return;
      }

      case "session.can_stop_runtime": {
        const session = sessions.get(input.sessionId);
        const ctrl = trackRequest(input.requestId);
        try {
          const canStop = session ? await session.canStopRuntime(ctrl.signal) : true;
          if (!ctrl.signal.aborted) {
            emit({
              type: "session.can_stop_runtime",
              requestId: input.requestId,
              sessionId: input.sessionId,
              canStop,
            });
          }
        } catch {
          if (!ctrl.signal.aborted) {
            emit({
              type: "session.can_stop_runtime",
              requestId: input.requestId,
              sessionId: input.sessionId,
              canStop: false,
            });
          }
        } finally {
          finishRequest(input.requestId);
        }
        return;
      }

      case "session.close": {
        const session = sessions.get(input.sessionId);
        if (!session) {
          emit({ type: "request.completed", requestId: input.requestId });
          return;
        }
        try {
          await session.close(input.requestId);
          sessions.delete(input.sessionId);
        } catch {
          // Keep session in map on stop timeout so Paseo can retry session.close.
        }
        return;
      }

      case "session.archive":
      case "session.unarchive": {
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      }
    }
  }

  return {
    version: 1,
    capabilities: negotiatedCapabilities,
    async send(input: ProviderInput): Promise<void> {
      void dispatch(input).catch((err) => {
        // Never allow unhandled rejections to escape dispatch; correlate request failures when possible.
        if ("requestId" in input && typeof input.requestId === "string") {
          emit({
            type: "request.failed",
            requestId: input.requestId,
            error: { message: err instanceof Error ? err.message : String(err) },
          });
        }
      });
    },
    onEvent(listener: (event: ProviderEvent) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      for (const ctrl of inFlightRequests.values()) ctrl.abort();
      inFlightRequests.clear();
      const active = [...sessions.values()];
      sessions.clear();
      await Promise.allSettled(active.map((s) => s.close()));
      listeners.clear();
    },
  };
}
