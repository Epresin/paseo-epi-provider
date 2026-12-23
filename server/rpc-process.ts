import type { ChildProcess } from "node:child_process";
import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import type { EpiRpcEvent, EpiRpcResponse } from "./types.js";

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const MAX_LINE_BYTES = 128 * 1024 * 1024;
const GRACEFUL_CLOSE_TIMEOUT_MS = 2_500;

interface PendingRequest {
  readonly resolve: (data: unknown) => void;
  readonly reject: (error: Error) => void;
}

export interface EpiRpcProcessOptions {
  launch: ProviderLaunch;
  args: string[];
  cwd: string;
  env?: Readonly<Record<string, string>>;
  wrap?: readonly [string, ...string[]];
  onEvent: (event: EpiRpcEvent) => void;
  onStderr?: (chunk: string) => void;
}

export class EpiRpcProcess {
  private readonly child: ChildProcess;
  private readonly onEvent: (event: EpiRpcEvent) => void;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly stderrTail: string[] = [];
  private nextId = 1;
  private lineChunks: Buffer[] = [];
  private lineBytes = 0;
  private discardingOversizeLine = false;
  private processExited = false;
  private transportBroken = false;
  private exitNotified = false;
  private stopping = false;
  private exitPromise: Promise<void>;
  private resolveExit!: () => void;

  constructor(options: EpiRpcProcessOptions) {
    this.onEvent = options.onEvent;
    this.exitPromise = new Promise((resolve) => {
      this.resolveExit = resolve;
    });

    const command = options.launch.command;
    const args = [...options.launch.args, ...options.args];

    // Keep Paseo's sanitized launch environment authoritative (never reintroduce stripped host vars).
    const env: NodeJS.ProcessEnv = {
      ...options.launch.env,
      ...options.env,
    };

    this.child = spawnProcess(command, args, {
      cwd: options.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      ...(options.wrap ? { wrap: options.wrap } : {}),
    });

    // Guard async EPIPE / broken-pipe errors so they never crash the plugin process.
    // Do NOT mark the OS child process exited here; close() must still terminate it if alive.
    this.child.stdin?.on("error", (err) => {
      if (!this.stopping) {
        this.handleTransportFailure(`EPI stdin error: ${err.message}`);
      }
    });

    this.child.stdout?.on("data", (chunk: Buffer) => {
      this.handleStdoutChunk(chunk);
    });

    this.child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (text) {
        this.stderrTail.push(text);
        if (this.stderrTail.length > 20) this.stderrTail.shift();
        options.onStderr?.(text);
      }
    });

    this.child.on("error", (err) => {
      // Spawn failure (no PID) means no child process exists; otherwise keep processExited false
      // until OS close confirms termination.
      if (this.child.pid === undefined) {
        this.handleProcessClose(`EPI process error: ${err.message}`);
      } else {
        this.handleTransportFailure(`EPI process error: ${err.message}`);
      }
    });

    this.child.on("close", (code, signal) => {
      const tail = this.stderrTail.join("").trim().slice(-600);
      const reason = this.stopping
        ? "EPI process stopped"
        : `EPI process exited (${signal ? `signal ${signal}` : `code ${code ?? "null"}`})${tail ? `: ${tail}` : ""}`;
      this.handleProcessClose(reason);
    });
  }

  get isAlive(): boolean {
    return !this.processExited && !this.transportBroken;
  }

  request<T = unknown>(
    payload: Record<string, unknown> & { type: string },
    options: { timeoutMs?: number | null; signal?: AbortSignal } = {},
  ): Promise<T> {
    if (!this.isAlive) {
      return Promise.reject(new Error(`Cannot send ${payload.type}: EPI process has exited`));
    }
    if (options.signal?.aborted) {
      return Promise.reject(new Error(`Request ${payload.type} aborted`));
    }
    const stdin = this.child.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) {
      return Promise.reject(new Error(`Cannot send ${payload.type}: EPI stdin is not writable`));
    }

    const id = String(this.nextId++);
    const command = payload.type;
    const timeoutMs = options.timeoutMs === undefined ? DEFAULT_REQUEST_TIMEOUT_MS : options.timeoutMs;

    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let cleanupAbort: (() => void) | undefined;

      const finish = (fn: () => void) => {
        if (timer) clearTimeout(timer);
        cleanupAbort?.();
        this.pending.delete(id);
        fn();
      };

      if (timeoutMs !== null && timeoutMs > 0) {
        timer = setTimeout(() => {
          finish(() => reject(new Error(`EPI RPC request "${command}" timed out after ${timeoutMs}ms`)));
        }, timeoutMs);
      }

      if (options.signal) {
        const onAbort = () => {
          finish(() => reject(new Error(`EPI RPC request "${command}" cancelled`)));
        };
        options.signal.addEventListener("abort", onAbort, { once: true });
        cleanupAbort = () => options.signal?.removeEventListener("abort", onAbort);
      }

      this.pending.set(id, {
        resolve: (data) => finish(() => resolve(data as T)),
        reject: (err) => finish(() => reject(err)),
      });

      const wrote = this.writeLine({ ...payload, id });
      if (!wrote) {
        finish(() => reject(new Error(`Failed to write EPI RPC request "${command}"`)));
      }
    });
  }

  notify(payload: Record<string, unknown>): void {
    if (!this.isAlive) return;
    this.writeLine(payload);
  }

  async close(): Promise<void> {
    if (this.processExited) return;
    this.stopping = true;

    // Prefer graceful stdin EOF so EPI disposes MCP servers and flushes sessions cleanly.
    try {
      this.child.stdin?.end();
    } catch {
      // Ignore already-closed stdin.
    }

    const exitedGracefully = await Promise.race([
      this.exitPromise.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), GRACEFUL_CLOSE_TIMEOUT_MS)),
    ]);

    if (!exitedGracefully && !this.processExited) {
      try {
        await terminateProcess(this.child, "SIGTERM");
      } catch {
        try {
          this.child.kill("SIGKILL");
        } catch {
          // Process already exited.
        }
      }
      const exitedAfterTerm = await Promise.race([
        this.exitPromise.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1_500)),
      ]);
      if (!exitedAfterTerm && !this.processExited) {
        try {
          await terminateProcess(this.child, "SIGKILL");
        } catch {
          // Process already exited.
        }
        const exitedAfterKill = await Promise.race([
          this.exitPromise.then(() => true),
          new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1_000)),
        ]);
        if (!exitedAfterKill && !this.processExited) {
          // Do not falsely claim the process exited; throw so Paseo can retry shutdown.
          throw new Error("EPI process stop timed out");
        }
      }
    }
  }

  private writeLine(payload: Record<string, unknown>): boolean {
    const stdin = this.child.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) return false;
    try {
      stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch (error) {
      this.handleTransportFailure(
        `Failed writing to EPI stdin: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  /**
   * Incremental O(n) JSONL framing with chunk list accumulation and safe discard-to-newline recovery
   * for oversize frames.
   */
  private handleStdoutChunk(chunk: Buffer): void {
    let offset = 0;

    while (offset < chunk.length) {
      const nl = chunk.indexOf(0x0a, offset);

      if (this.discardingOversizeLine) {
        if (nl === -1) return;
        this.discardingOversizeLine = false;
        offset = nl + 1;
        continue;
      }

      if (nl === -1) {
        const tail = offset === 0 ? chunk : chunk.subarray(offset);
        if (this.lineBytes + tail.length > MAX_LINE_BYTES) {
          this.lineChunks = [];
          this.lineBytes = 0;
          this.discardingOversizeLine = true;
          this.safeDispatchEvent({
            type: "extension_error",
            error: `Dropped EPI RPC stdout frame exceeding ${MAX_LINE_BYTES} bytes`,
          });
          return;
        }
        this.lineChunks.push(tail);
        this.lineBytes += tail.length;
        return;
      }

      const segmentLen = nl - offset;
      if (this.lineBytes + segmentLen > MAX_LINE_BYTES) {
        this.lineChunks = [];
        this.lineBytes = 0;
        offset = nl + 1;
        this.safeDispatchEvent({
          type: "extension_error",
          error: `Dropped EPI RPC stdout frame exceeding ${MAX_LINE_BYTES} bytes`,
        });
        continue;
      }

      let lineBuf: Buffer;
      const slice = chunk.subarray(offset, nl);
      if (this.lineChunks.length === 0) {
        lineBuf = slice;
      } else {
        this.lineChunks.push(slice);
        lineBuf = Buffer.concat(this.lineChunks, this.lineBytes + segmentLen);
        this.lineChunks = [];
        this.lineBytes = 0;
      }

      const end = lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d ? lineBuf.length - 1 : lineBuf.length;
      if (end > 0) {
        const line = lineBuf.subarray(0, end).toString("utf8");
        this.handleLine(line);
      }

      offset = nl + 1;
    }
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.safeDispatchEvent({ type: "command_output", text: line });
      return;
    }

    if (typeof parsed !== "object" || parsed === null || !("type" in parsed)) return;
    const record = parsed as Record<string, unknown>;

    if (record.type === "response" && typeof record.id === "string") {
      const response = record as unknown as EpiRpcResponse;
      const pending = this.pending.get(response.id ?? "");
      if (pending) {
        if (response.success) {
          pending.resolve(response.data);
        } else {
          pending.reject(new Error(response.error ?? `EPI command "${response.command}" failed`));
        }
      }
      return;
    }

    this.safeDispatchEvent(record as unknown as EpiRpcEvent);
  }

  private safeDispatchEvent(event: EpiRpcEvent): void {
    try {
      this.onEvent(event);
    } catch (err) {
      // Never let a malformed wire event or listener throw kill the stdout stream.
      try {
        this.onEvent({
          type: "extension_error",
          error: `EPI event handler failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      } catch {
        // Ignore secondary failure.
      }
    }
  }

  private handleTransportFailure(error: string): void {
    if (this.transportBroken) return;
    this.transportBroken = true;
    for (const pending of [...this.pending.values()]) {
      pending.reject(new Error(error));
    }
    this.pending.clear();
    if (!this.exitNotified) {
      this.exitNotified = true;
      this.safeDispatchEvent({ type: "process_exit", error });
    }
  }

  private handleProcessClose(error: string): void {
    if (this.processExited) return;
    this.processExited = true;
    this.transportBroken = true;

    for (const pending of [...this.pending.values()]) {
      pending.reject(new Error(error));
    }
    this.pending.clear();
    this.resolveExit();
    if (!this.exitNotified) {
      this.exitNotified = true;
      this.safeDispatchEvent({ type: "process_exit", error });
    }
  }
}
