import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderEvent, ProviderLaunch } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it } from "vitest";
import {
  EPI_BUILTIN_SLASH_COMMANDS,
  mergeBuiltinCommands,
  parseAutoCompactMode,
  parseBuiltinCommandInput,
} from "../server/builtin-commands.js";
import { createEpiConnection } from "../server/connection.js";
import { extractActiveBranch, replayActiveBranch } from "../server/history.js";
import { splitToolResultImages } from "../server/images.js";
import {
  createIntegrationExtension,
  MARKER_COMMAND_RESULT,
  MARKER_SUBMITTED_USER_ENTRY,
} from "../server/integration.js";
import { formatDuration } from "../server/metrics.js";
import { createEpiProvider } from "../server/provider.js";
import { EpiEventReducer } from "../server/reducer.js";
import { resolveThinkingConfigForModel } from "../server/session.js";
import { EpiTaskCoordinator, makeChildSessionId } from "../server/tasks.js";
import { mapEpiToolDetail } from "../server/tools.js";
import type { EpiBackgroundTaskInfo, EpiSessionEntry } from "../server/types.js";

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

async function waitUntil(predicate: () => boolean, timeoutMs = 5_000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

describe("EPI tool mappings, metrics, images, thinking, and integration", () => {
  it("maps web_run, bash, and legacy edit (including oldText/newText)", () => {
    expect(mapEpiToolDetail("web_run", { search_query: [{ q: "paseo plugin" }] }, "results")).toEqual({
      type: "search",
      toolName: "web_search",
      query: "paseo plugin",
      content: "results",
    });

    expect(mapEpiToolDetail("web_run", { open: [{ ref_id: "https://example.com/doc" }] }, "page text")).toEqual({
      type: "fetch",
      url: "https://example.com/doc",
      result: "page text",
    });

    expect(
      mapEpiToolDetail(
        "bash",
        { command: "exit 7" },
        { content: [{ type: "text", text: "boom" }], details: { exitCode: 7, timedOut: false } },
      ),
    ).toEqual({ type: "shell", command: "exit 7", output: "boom", exitCode: 7 });

    expect(
      mapEpiToolDetail("edit", { path: "a.ts", oldText: "foo", newText: "bar" }, { details: { diff: "@@ -1 +1 @@" } }),
    ).toEqual({
      type: "edit",
      filePath: "a.ts",
      oldString: "foo",
      newString: "bar",
      unifiedDiff: "@@ -1 +1 @@",
    });
  });

  it("formats durations without 1m 60s rounding glitches", () => {
    expect(formatDuration(450)).toBe("450ms");
    expect(formatDuration(59_940)).toBe("59.9s");
    expect(formatDuration(59_960)).toBe("1m 0s");
    expect(formatDuration(119_600)).toBe("2m 0s");
  });

  it("matches EPI thinking level filtering and consistent default option", () => {
    const cfg = resolveThinkingConfigForModel({
      provider: "openai-codex",
      id: "gpt-6.3-astra",
      reasoning: true,
      thinkingLevelMap: { off: null, xhigh: "xhigh" },
    });
    const ids = cfg.thinkingOptions.map((o) => o.id);
    expect(ids).not.toContain("off");
    expect(ids).toContain("xhigh");
    expect(ids).not.toContain("max");
    expect(cfg.defaultThinkingOptionId).toBe("high");
    expect(cfg.thinkingOptions.find((o) => o.isDefault)?.id).toBe(cfg.defaultThinkingOptionId);
  });

  it("strips nested base64 image payloads from details and structuredContent even when content has no image", () => {
    const { images, result } = splitToolResultImages({
      content: [{ type: "text", text: "done" }],
      details: { screenshot: { type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" } },
      structuredContent: { preview: { type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" } },
    });
    expect(images).toHaveLength(1);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(TINY_PNG_BASE64);
    expect(serialized).toContain("[image]");
  });

  it("generates HTTP MCP registration without invalid auth: 'none' and checks active branch in /paseo_tree", () => {
    const ext = createIntegrationExtension({
      mcpServers: {
        paseo: { type: "http", url: "http://127.0.0.1:9999/mcp", headers: { Authorization: "Bearer tok" } },
      },
    });
    try {
      const code = readFileSync(ext.path, "utf8");
      expect(code).not.toContain('"auth":"none"');
      expect(code).not.toContain("auth: 'none'");
      expect(code).toContain("http://127.0.0.1:9999/mcp");
      expect(code).toContain("getBranch");
      expect(code).toContain("paseo_reload");
    } finally {
      ext.cleanup();
    }
  });

  it("hashes getCatalogCacheKey so credentials in launch.env are never stored plaintext", async () => {
    const provider = createEpiProvider();
    const key1 = await provider.getCatalogCacheKey!({
      scope: "workspace",
      cwd: "/tmp/proj-a",
      launch: { command: "pi", args: [], env: { OPENAI_API_KEY: "sk-super-secret-token" } },
    });
    const key2 = await provider.getCatalogCacheKey!({
      scope: "workspace",
      cwd: "/tmp/proj-b",
      launch: { command: "pi", args: [], env: { OPENAI_API_KEY: "sk-super-secret-token" } },
    });
    expect(key1).toMatch(/^epi:[0-9a-f]{64}$/);
    expect(key1).not.toContain("sk-super-secret-token");
    expect(key1).not.toBe(key2);
  });
});

describe("EPI event reducer", () => {
  it("folds nested codemode calls without resetting active assistant streaming buffers", () => {
    const events: ProviderEvent[] = [];
    const reducer = new EpiEventReducer("root-1", { onEmit: (e) => events.push(e) });
    reducer.beginTurn();

    reducer.handleLiveEvent({ type: "message_start", message: { role: "assistant", content: [] } });
    reducer.handleLiveEvent({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Part A " },
    });

    // Unrelated background nested call must NOT reset active assistant streaming buffers.
    reducer.handleLiveEvent({
      type: "tool_execution_start",
      toolCallId: "cm-bg/1",
      parentToolCallId: "cm-bg",
      toolName: "read",
      args: { path: "x.ts" },
    });
    reducer.handleLiveEvent({
      type: "tool_execution_end",
      toolCallId: "cm-bg/1",
      parentToolCallId: "cm-bg",
      toolName: "read",
      result: { content: [{ type: "text", text: "ok" }] },
    });

    reducer.handleLiveEvent({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Part B" },
    });
    reducer.handleLiveEvent({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "Part A Part B" }] },
    });

    const assistantItems = events.filter(
      (e): e is Extract<ProviderEvent, { type: "timeline.item" }> =>
        e.type === "timeline.item" && e.item.type === "assistant_message",
    );
    // Cumulative text stays on the exact same ID with strictly monotonic prefix extension.
    expect(assistantItems).toHaveLength(2);
    expect(assistantItems[0].item.id).toBe(assistantItems[1].item.id);
    expect(assistantItems[1].item.type === "assistant_message" ? assistantItems[1].item.text : "").toBe(
      "Part A Part B",
    );
  });

  it("merges wait progress sections into tracked background task output and materializes background images", async () => {
    const events: ProviderEvent[] = [];
    const asyncWork: Array<() => Promise<void>> = [];
    const reducer = new EpiEventReducer("root-1", {
      onEmit: (e) => events.push(e),
      onScheduleAsync: (work) => {
        asyncWork.push(() => work((ev) => events.push(ev)));
      },
    });
    reducer.beginTurn();

    reducer.handleLiveEvent({
      type: "tool_execution_start",
      toolCallId: "cm-1",
      toolName: "codemode",
      args: { code: "return await work()" },
    });
    reducer.handleLiveEvent({
      type: "tool_execution_end",
      toolCallId: "cm-1",
      toolName: "codemode",
      result: {
        content: [{ type: "text", text: "Started chunk 1" }],
        details: { kind: "task-receipt", taskId: "task_cm1", tool: "codemode", status: "running" },
      },
    });

    // Wait times out with intermediate progress chunk.
    reducer.handleLiveEvent({
      type: "tool_execution_start",
      toolCallId: "wait-1",
      toolName: "wait",
      args: {},
    });
    reducer.handleLiveEvent({
      type: "tool_execution_end",
      toolCallId: "wait-1",
      toolName: "wait",
      result: {
        content: [
          { type: "text", text: "Waited 30s; 1 running." },
          { type: "text", text: "Middle progress chunk 2" },
        ],
        details: {
          kind: "task-progress",
          sections: [{ index: 1, heading: "Task task_cm1", tool: "codemode", taskId: "task_cm1", status: "running" }],
        },
      },
    });

    // Final task-result delivers tail + background image in same turn.
    reducer.handleLiveEvent({
      type: "message_end",
      message: {
        role: "custom",
        customType: "task-result",
        display: true,
        content: [
          { type: "text", text: "Final tail chunk 3" },
          { type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" },
        ],
        details: {
          taskId: "task_cm1",
          receiptId: "rcpt_cm1",
          toolCallId: "cm-1",
          tool: "codemode",
          status: "completed",
          isError: false,
        },
      },
    });

    const finalCard = events.findLast(
      (e) => e.type === "timeline.item" && e.item.type === "tool_call" && e.item.callId === "cm-1",
    );
    const cardText =
      finalCard?.type === "timeline.item" &&
      finalCard.item.type === "tool_call" &&
      finalCard.item.detail.type === "plain_text"
        ? finalCard.item.detail.text
        : "";
    expect(cardText).toContain("Started chunk 1");
    expect(cardText).toContain("Middle progress chunk 2");
    expect(cardText).toContain("Final tail chunk 3");

    expect(asyncWork).toHaveLength(1);
    await asyncWork[0]!();
    const imgEvent = events.find(
      (e) => e.type === "timeline.item" && e.item.type === "assistant_message" && e.item.text.includes("![Image]("),
    );
    expect(imgEvent).toBeDefined();
  });

  it("marks nonzero bashExecution as failed and failed/aborted compaction as warning notification", () => {
    const events: ProviderEvent[] = [];
    const reducer = new EpiEventReducer("root-1", { onEmit: (e) => events.push(e) });
    reducer.beginTurn();

    reducer.handleLiveEvent({
      type: "message_end",
      message: { role: "bashExecution", command: "false", output: "err", exitCode: 2 },
    });
    reducer.handleLiveEvent({
      type: "compaction_end",
      reason: "manual",
      aborted: true,
    });

    const bashItem = events.find((e) => e.type === "timeline.item" && e.item.type === "tool_call");
    expect(bashItem?.type === "timeline.item" && bashItem.item.type === "tool_call" ? bashItem.item.status : "").toBe(
      "failed",
    );
    expect(
      events.some(
        (e) => e.type === "timeline.item" && e.item.type === "notification" && e.item.message.includes("Compaction aborted"),
      ),
    ).toBe(true);
    expect(
      events.some((e) => e.type === "timeline.item" && e.item.type === "compaction" && e.item.status === "completed"),
    ).toBe(false);
  });
});

describe("EPI task & subsession coordinator", () => {
  it("serializes fast terminal child so full transcript emits BEFORE terminal turn and close", async () => {
    const events: ProviderEvent[] = [];
    const tasks = new EpiTaskCoordinator({
      rootSessionId: "root-1",
      cwd: "/tmp/work",
      subsessionEnabled: true,
      emit: (e) => events.push(e),
    });

    const fastRow: EpiBackgroundTaskInfo = {
      taskId: "task_fast",
      receiptId: "rcpt_fast",
      toolCallId: "tc_fast",
      tool: "subagent",
      status: "completed",
      deliveryState: "delivered",
      startedAt: 10,
      endedAt: 20,
      title: "Fast child prompt",
      model: "gpt-6.3-astra",
      thinkingLevel: "medium",
      inspectable: true,
    };

    // Buffer snapshot before reconcileTasks, then immediately reconcile terminal row.
    void tasks.handleSubsessionSnapshot({
      sessionId: "epi-s1",
      taskId: "task_fast",
      receiptId: "rcpt_fast",
      entries: [
        { type: "message", id: "e1", message: { role: "user", content: "Fast child prompt" } },
        { type: "message", id: "e2", message: { role: "assistant", content: [{ type: "text", text: "Fast result" }] } },
      ],
      runStartIndex: 0,
    });

    tasks.reconcileTasks("epi-s1", [fastRow], false);
    await tasks.waitForIdle();

    const fastChildId = makeChildSessionId("epi-s1", "rcpt_fast");
    const childEvents = events.filter((e) => "sessionId" in e && e.sessionId === fastChildId);

    const answerIdx = childEvents.findIndex(
      (e) => e.type === "timeline.item" && e.item.type === "assistant_message" && e.item.text === "Fast result",
    );
    const completedIdx = childEvents.findIndex((e) => e.type === "session.turn" && e.state === "completed");
    const closedIdx = childEvents.findIndex((e) => e.type === "session.closed");

    expect(answerIdx).toBeGreaterThan(-1);
    expect(completedIdx).toBeGreaterThan(answerIdx);
    expect(closedIdx).toBeGreaterThan(completedIdx);
    expect(tasks.hasActiveWork()).toBe(false);
  });

  it("recovers missing snapshot via fetchTaskTranscript when terminal row arrives first", async () => {
    const events: ProviderEvent[] = [];
    const tasks = new EpiTaskCoordinator({
      rootSessionId: "root-1",
      cwd: "/tmp/work",
      subsessionEnabled: true,
      emit: (e) => events.push(e),
      fetchTaskTranscript: async () => ({
        entries: [
          { type: "message", id: "r1", message: { role: "assistant", content: [{ type: "text", text: "Recovered text" }] } },
        ],
        runStartIndex: 0,
      }),
    });

    tasks.reconcileTasks(
      "epi-s1",
      [
        {
          taskId: "task_rec",
          receiptId: "rcpt_rec",
          toolCallId: "tc_rec",
          tool: "subagent",
          status: "completed",
          deliveryState: "delivered",
          startedAt: 1,
          endedAt: 2,
          title: "Instant child",
          inspectable: true,
        },
      ],
      false,
    );
    await tasks.waitForIdle();

    const childId = makeChildSessionId("epi-s1", "rcpt_rec");
    const childEvents = events.filter((e) => "sessionId" in e && e.sessionId === childId);
    const textIdx = childEvents.findIndex(
      (e) => e.type === "timeline.item" && e.item.type === "assistant_message" && e.item.text === "Recovered text",
    );
    const closedIdx = childEvents.findIndex((e) => e.type === "session.closed");
    expect(textIdx).toBeGreaterThan(-1);
    expect(closedIdx).toBeGreaterThan(textIdx);
  });

  it("emits live child user messages (steering) and ignores stale sessionId snapshots after rebind", async () => {
    const events: ProviderEvent[] = [];
    const tasks = new EpiTaskCoordinator({
      rootSessionId: "root-1",
      cwd: "/tmp/work",
      subsessionEnabled: true,
      emit: (e) => events.push(e),
    });

    tasks.reconcileTasks(
      "epi-s2",
      [
        {
          taskId: "task_live",
          receiptId: "rcpt_live",
          toolCallId: "tc_live",
          tool: "subagent",
          status: "running",
          deliveryState: "pending",
          startedAt: 1,
          title: "Running child",
          inspectable: true,
        },
      ],
      true,
    );

    // Stale snapshot from old session epi-s1 must be ignored and must not corrupt epi-s2.
    await tasks.handleSubsessionSnapshot({
      sessionId: "epi-s1",
      taskId: "task_live",
      receiptId: "rcpt_live",
      entries: [{ type: "message", id: "stale", message: { role: "assistant", content: [{ type: "text", text: "STALE" }] } }],
      runStartIndex: 0,
    });

    await tasks.handleSubsessionSnapshot({
      sessionId: "epi-s2",
      taskId: "task_live",
      receiptId: "rcpt_live",
      entries: [{ type: "message", id: "u1", message: { role: "user", content: "Initial" } }],
      runStartIndex: 0,
    });

    // Live steering arrives as message_end(user) on child.
    tasks.handleSubsessionEvent({
      sessionId: "epi-s2",
      taskId: "task_live",
      receiptId: "rcpt_live",
      event: { type: "message_end", message: { role: "user", content: "Focus on edge cases" } },
    });

    await tasks.waitForIdle();
    const childId = makeChildSessionId("epi-s2", "rcpt_live");
    const childTexts = events
      .filter((e) => e.type === "timeline.item" && e.sessionId === childId && e.item.type === "user_message")
      .map((e) => (e.type === "timeline.item" && e.item.type === "user_message" ? e.item.text : ""));
    expect(childTexts).toEqual(["Initial", "Focus on edge cases"]);
    expect(events.some((e) => e.type === "timeline.item" && e.item.type === "assistant_message" && e.item.text === "STALE")).toBe(
      false,
    );
  });
});

describe("EPI history replay and strict branch extraction", () => {
  it("parses real persisted EPI custom_message task-result, links parent card, separates turns, and enforces strict leafId", async () => {
    // Explicit null leaf returns empty branch; unknown leaf throws.
    expect(extractActiveBranch([{ type: "message", id: "u1", parentId: null }], null)).toEqual([]);
    expect(() => extractActiveBranch([{ type: "message", id: "u1", parentId: null }], "missing-id")).toThrow();

    const entries: EpiSessionEntry[] = [
      { type: "message", id: "u1", parentId: null, message: { role: "user", content: "First prompt" } },
      {
        type: "message",
        id: "a1",
        parentId: "u1",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "tc_sub", name: "subagent", arguments: { prompt: "Check API", model: "fast" } }],
        },
      },
      {
        type: "message",
        id: "r1",
        parentId: "a1",
        message: {
          role: "toolResult",
          toolCallId: "tc_sub",
          toolName: "subagent",
          content: [{ type: "text", text: "Task task_imp (subagent) running." }],
          details: { kind: "task-receipt", taskId: "task_imp", tool: "subagent", status: "running" },
        },
      },
      // Second user turn before the background task-result commits
      { type: "message", id: "u2", parentId: "r1", message: { role: "user", content: "Second prompt" } },
      // Real EPI persisted JSONL format: type = "custom_message"
      {
        type: "custom_message",
        id: "tr1",
        parentId: "u2",
        customType: "task-result",
        display: true,
        content: [{ type: "text", text: "Task task_imp (subagent) failed.\nAPI timed out" }],
        details: { taskId: "task_imp", receiptId: "r1", toolCallId: "tc_sub", tool: "subagent", status: "failed", isError: true },
      },
      // Abandoned branch entry
      { type: "message", id: "u_old", parentId: "u1", message: { role: "user", content: "Abandoned" } },
    ];

    const events: ProviderEvent[] = [];
    const tasks = new EpiTaskCoordinator({
      rootSessionId: "root-replay",
      cwd: "/tmp/work",
      subsessionEnabled: true,
      emit: (e) => events.push(e),
    });
    const reducer = new EpiEventReducer("root-replay", { onEmit: (e) => events.push(e) });

    await replayActiveBranch({
      epiSessionId: "epi-imp",
      entries,
      leafId: "tr1",
      reducer,
      tasks,
    });

    const childId = makeChildSessionId("epi-imp", "r1");
    // Parent subagent card must link directly to the reconstructed childSessionId.
    const parentSubCard = events.find(
      (e) =>
        e.type === "timeline.item" &&
        e.sessionId === "root-replay" &&
        e.item.type === "tool_call" &&
        e.item.callId === "tc_sub",
    );
    expect(
      parentSubCard?.type === "timeline.item" &&
        parentSubCard.item.type === "tool_call" &&
        parentSubCard.item.detail.type === "sub_agent"
        ? parentSubCard.item.detail.childSessionId
        : undefined,
    ).toBe(childId);

    // Reconstructed child has the real persisted custom_message answer AND failed status.
    expect(
      events.some(
        (e) =>
          e.type === "timeline.item" &&
          e.sessionId === childId &&
          e.item.type === "assistant_message" &&
          e.item.text.includes("API timed out"),
      ),
    ).toBe(true);
    expect(events.some((e) => e.type === "session.turn" && e.sessionId === childId && e.state === "failed")).toBe(true);

    // A subagent receipt with no committed task-result (e.g. model-cancelled or interrupted) must
    // replay as canceled rather than completed.
    const orphanEvents: ProviderEvent[] = [];
    const orphanTasks = new EpiTaskCoordinator({
      rootSessionId: "root-orphan",
      cwd: "/tmp/work",
      subsessionEnabled: true,
      emit: (e) => orphanEvents.push(e),
    });
    const orphanReducer = new EpiEventReducer("root-orphan", { onEmit: (e) => orphanEvents.push(e) });
    await replayActiveBranch({
      epiSessionId: "epi-orphan",
      entries: entries.slice(0, 3),
      leafId: "r1",
      reducer: orphanReducer,
      tasks: orphanTasks,
    });
    const orphanChildId = makeChildSessionId("epi-orphan", "r1");
    expect(orphanEvents.some((e) => e.type === "session.turn" && e.sessionId === orphanChildId && e.state === "canceled")).toBe(
      true,
    );

    // User messages use EPI entry ID directly as id, messageId, and revertToken.
    const rootUsers = events.filter(
      (e) => e.type === "timeline.item" && e.sessionId === "root-replay" && e.item.type === "user_message",
    );
    expect(rootUsers).toHaveLength(2);
    expect(rootUsers[0]?.type === "timeline.item" && rootUsers[0].item.type === "user_message" ? rootUsers[0].item : null).toMatchObject({
      id: "u1",
      messageId: "u1",
      revertToken: "u1",
    });
  });
});

describe("EpiSession + EpiRpcProcess + createEpiConnection integration", () => {
  function writeFakeEpiScript(dir: string, behavior: string): ProviderLaunch {
    const scriptPath = join(dir, "fake-epi.mjs");
    writeFileSync(
      scriptPath,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
const state = {
  sessionId: "epi-fake-1",
  sessionFile: ${JSON.stringify(join(dir, "session.jsonl"))},
  thinkingLevel: "high",
  isStreaming: false,
  isCompacting: false,
  messageCount: 0,
  pendingMessageCount: 0,
  model: { provider: "test", id: "m1", name: "Test M1", reasoning: true, contextWindow: 128000 },
};
let hasPendingWork = false;
${behavior}
rl.on("line", (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  handle(cmd);
});
rl.on("close", () => process.exit(0));
`,
      { mode: 0o700 },
    );
    return {
      command: process.execPath,
      args: [scriptPath],
      env: { PATH: process.env.PATH ?? "" },
    };
  }

  const CAPS = [
    "prompt.message",
    "prompt.command",
    "prompt.steer",
    "session.can_stop_runtime",
    "session.configure",
    "session.persistence",
    "session.revert.conversation",
    "session.subsession",
    "permission",
    "request.cancel",
  ] as const;

  it("handles prompt failure -> valid prompt user identity, slash-command dialog without deadlock, confirm No, configure rejection, delayed image ordering, can_stop_runtime, and single process_exit failure", async () => {
    const dir = makeTempDir("paseo-epi-int-");
    const extPathFile = join(dir, "ext-path.txt");
    const uiResponsesFile = join(dir, "ui-responses.jsonl");
    const launch = writeFakeEpiScript(
      dir,
      `
import { appendFileSync, writeFileSync } from "node:fs";
const extIdx = process.argv.indexOf("--extension");
if (extIdx !== -1 && process.argv[extIdx + 1]) {
  writeFileSync(${JSON.stringify(extPathFile)}, process.argv[extIdx + 1]);
}
function handle(cmd) {
  if (cmd.type === "extension_ui_response") {
    appendFileSync(${JSON.stringify(uiResponsesFile)}, JSON.stringify(cmd) + "\\n");
    if (cmd.id === "dlg-cmd") {
      send({ id: pendingCmdPromptId, type: "response", command: "prompt", success: true, data: { disposition: "handled" } });
    }
    return;
  }
  switch (cmd.type) {
    case "get_state":
      send({ id: cmd.id, type: "response", command: "get_state", success: true, data: state });
      return;
    case "get_available_models":
      send({ id: cmd.id, type: "response", command: "get_available_models", success: true, data: { models: [state.model] } });
      return;
    case "get_commands":
      send({ id: cmd.id, type: "response", command: "get_commands", success: true, data: { commands: [{ name: "deploy", description: "Deploy", source: "extension" }] } });
      return;
    case "subscribe_background_tasks":
      send({ id: cmd.id, type: "response", command: "subscribe_background_tasks", success: true, data: { enabled: true, sessionId: state.sessionId, tasks: [], hasPendingWork: false } });
      return;
    case "get_background_tasks":
      send({ id: cmd.id, type: "response", command: "get_background_tasks", success: true, data: { sessionId: state.sessionId, tasks: [], hasPendingWork } });
      return;
    case "get_session_stats":
      send({ id: cmd.id, type: "response", command: "get_session_stats", success: true, data: { tokens: { input: 10, output: 5 }, cost: 0.01 } });
      return;
    case "prompt": {
      if (cmd.message === "FAIL_ME") {
        send({ id: cmd.id, type: "response", command: "prompt", success: false, error: "Auth failed" });
        return;
      }
      if (cmd.message === "/deploy") {
        globalThis.pendingCmdPromptId = cmd.id;
        // Request confirmation dialog BEFORE answering prompt RPC (tests zero deadlock!).
        send({ type: "extension_ui_request", id: "dlg-cmd", method: "confirm", title: "Deploy now?" });
        return;
      }
      if (cmd.message === "OK_WITH_IMAGE") {
        send({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
        send({ type: "agent_start" });
        send({ type: "turn_start" });
        send({
          type: "extension_ui_request",
          id: "n1",
          method: "notify",
          message: ${JSON.stringify(MARKER_SUBMITTED_USER_ENTRY)} + JSON.stringify({ id: "entry-ok-1", text: "OK_WITH_IMAGE" }),
        });
        send({ type: "tool_execution_start", toolCallId: "img-call", toolName: "bash", args: { command: "shot" } });
        send({
          type: "tool_execution_end",
          toolCallId: "img-call",
          toolName: "bash",
          result: { content: [{ type: "image", data: ${JSON.stringify(TINY_PNG_BASE64)}, mimeType: "image/png" }] },
        });
        send({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "Done" }] }], willRetry: false });
        send({ type: "agent_settled", aborted: false });
        return;
      }
      if (cmd.message === "SET_PENDING_WORK") {
        hasPendingWork = true;
        send({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "handled" } });
        return;
      }
      if (cmd.message === "CRASH_NOW") {
        send({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
        send({ type: "agent_start" });
        setTimeout(() => process.exit(42), 20);
        return;
      }
      send({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "handled" } });
      return;
    }
    case "clear_queue":
      send({ id: cmd.id, type: "response", command: "clear_queue", success: true, data: {} });
      return;
    case "abort":
      send({ id: cmd.id, type: "response", command: "abort", success: false, error: "Abort failed" });
      return;
  }
}
`,
    );

    const conn = createEpiConnection(launch, CAPS);
    const events: ProviderEvent[] = [];
    conn.onEvent((e) => events.push(e));

    await conn.send({
      type: "session.open",
      requestId: "open-1",
      sessionId: "paseo-s1",
      config: { cwd: dir, persist: true, env: {}, mcpServers: {}, settings: {} },
      history: "skip",
    });
    await waitUntil(() => events.some((e) => e.type === "session.ready" && e.requestId === "open-1"), 5_000, "ready");

    const extPath = readFileSync(extPathFile, "utf8").trim();
    expect(existsSync(extPath)).toBe(true);

    // 1. Prompt A fails preflight.
    await conn.send({
      type: "session.prompt",
      sessionId: "paseo-s1",
      prompt: { clientMessageId: "cm-fail", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "FAIL_ME" }] } },
    });
    await waitUntil(() => events.some((e) => e.type === "session.turn" && e.state === "failed"), 3_000, "fail turn");

    // 2. Prompt B succeeds with image: must get authoritative entry-ok-1 (NOT cm-fail!) and image BEFORE turn completed.
    const beforeOk = events.length;
    await conn.send({
      type: "session.prompt",
      sessionId: "paseo-s1",
      prompt: { clientMessageId: "cm-ok", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "OK_WITH_IMAGE" }] } },
    });
    await waitUntil(
      () => events.slice(beforeOk).some((e) => e.type === "session.turn" && e.state === "completed"),
      5_000,
      "ok turn",
    );

    const okEvents = events.slice(beforeOk);
    const userItem = okEvents.find((e) => e.type === "timeline.item" && e.item.type === "user_message");
    expect(userItem?.type === "timeline.item" && userItem.item.type === "user_message" ? userItem.item : null).toMatchObject({
      id: "entry-ok-1",
      messageId: "entry-ok-1",
      revertToken: "entry-ok-1",
      clientMessageId: "cm-ok",
    });

    const imgIdx = okEvents.findIndex(
      (e) => e.type === "timeline.item" && e.item.type === "assistant_message" && e.item.text.includes("![Image]("),
    );
    const completedIdx = okEvents.findIndex((e) => e.type === "session.turn" && e.state === "completed");
    expect(imgIdx).toBeGreaterThan(-1);
    expect(completedIdx).toBeGreaterThan(imgIdx);

    // 3. Slash command with confirmation dialog: must NOT deadlock, and answering "No" sends confirmed: false.
    const beforeCmd = events.length;
    await conn.send({
      type: "session.prompt",
      sessionId: "paseo-s1",
      prompt: { clientMessageId: "cm-cmd", delivery: "auto", input: { type: "command", name: "deploy", arguments: "" } },
    });
    await waitUntil(
      () => events.slice(beforeCmd).some((e) => e.type === "session.permission" && e.request.id === "dlg-cmd"),
      3_000,
      "cmd dialog",
    );
    // prompt_result was emitted BEFORE the permission dialog arrived.
    const cmdEvents = events.slice(beforeCmd);
    const prIdx = cmdEvents.findIndex((e) => e.type === "session.prompt_result" && e.clientMessageId === "cm-cmd");
    const permIdx = cmdEvents.findIndex((e) => e.type === "session.permission" && e.request.id === "dlg-cmd");
    expect(prIdx).toBeGreaterThan(-1);
    expect(permIdx).toBeGreaterThan(prIdx);

    await conn.send({
      type: "session.permission",
      sessionId: "paseo-s1",
      permissionId: "dlg-cmd",
      response: { behavior: "allow", updatedInput: { answers: { Response: "No" } } },
    });
    await waitUntil(
      () => events.slice(beforeCmd).some((e) => e.type === "session.turn" && e.state === "completed"),
      3_000,
      "cmd turn complete",
    );
    const uiResp = JSON.parse(readFileSync(uiResponsesFile, "utf8").trim());
    expect(uiResp).toMatchObject({ id: "dlg-cmd", confirmed: false });

    // 4. Unsupported configure fields must fail explicitly.
    await conn.send({
      type: "session.configure",
      requestId: "cfg-bad",
      sessionId: "paseo-s1",
      changes: { mode: "architect" },
    });
    await waitUntil(() => events.some((e) => e.type === "request.failed" && e.requestId === "cfg-bad"), 3_000, "cfg fail");

    // 5. Authoritative can_stop_runtime queries EPI hasPendingWork even when tasks array is empty.
    const beforePending = events.length;
    await conn.send({
      type: "session.prompt",
      sessionId: "paseo-s1",
      prompt: { clientMessageId: "cm-pend", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "SET_PENDING_WORK" }] } },
    });
    await waitUntil(
      () => events.slice(beforePending).some((e) => e.type === "session.turn" && e.state === "completed"),
      3_000,
      "pending work set",
    );
    await conn.send({ type: "session.can_stop_runtime", requestId: "stop-check-1", sessionId: "paseo-s1" });
    await waitUntil(
      () => events.some((e) => e.type === "session.can_stop_runtime" && e.requestId === "stop-check-1"),
      3_000,
      "can_stop_runtime",
    );
    const stopEv = events.find((e) => e.type === "session.can_stop_runtime" && e.requestId === "stop-check-1");
    expect(stopEv?.type === "session.can_stop_runtime" ? stopEv.canStop : null).toBe(false);

    // 6. Interrupt failure must report request.failed (not swallow error).
    await conn.send({ type: "session.interrupt", requestId: "int-1", sessionId: "paseo-s1" });
    await waitUntil(() => events.some((e) => e.type === "request.failed" && e.requestId === "int-1"), 3_000, "int fail");

    // 7. Process exit during active turn emits ONLY session.runtime_failed (no duplicate session.turn failed) and cleans integration file.
    const beforeCrash = events.length;
    await conn.send({
      type: "session.prompt",
      sessionId: "paseo-s1",
      prompt: { clientMessageId: "cm-crash", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "CRASH_NOW" }] } },
    });
    await waitUntil(
      () => events.slice(beforeCrash).some((e) => e.type === "session.runtime_failed"),
      3_000,
      "runtime_failed",
    );
    const crashEvents = events.slice(beforeCrash);
    expect(crashEvents.filter((e) => e.type === "session.runtime_failed")).toHaveLength(1);
    expect(crashEvents.filter((e) => e.type === "session.turn" && e.state === "failed")).toHaveLength(0);
    expect(existsSync(extPath)).toBe(false);

    await conn.close();
  });

  it("fails session.open when get_entries fails during history replay and buffers live task updates during open", async () => {
    const dir = makeTempDir("paseo-epi-replay-");
    const launch = writeFakeEpiScript(
      dir,
      `
function handle(cmd) {
  switch (cmd.type) {
    case "get_state":
      send({ id: cmd.id, type: "response", command: "get_state", success: true, data: state });
      return;
    case "get_available_models":
      send({ id: cmd.id, type: "response", command: "get_available_models", success: true, data: { models: [state.model] } });
      return;
    case "get_commands":
      send({ id: cmd.id, type: "response", command: "get_commands", success: true, data: { commands: [] } });
      return;
    case "subscribe_background_tasks":
      send({ id: cmd.id, type: "response", command: "subscribe_background_tasks", success: true, data: { enabled: true, sessionId: state.sessionId, tasks: [], hasPendingWork: false } });
      return;
    case "get_entries":
      send({ id: cmd.id, type: "response", command: "get_entries", success: false, error: "Corrupt session log" });
      return;
  }
}
`,
    );

    const conn = createEpiConnection(launch, CAPS);
    const events: ProviderEvent[] = [];
    conn.onEvent((e) => events.push(e));

    await conn.send({
      type: "session.open",
      requestId: "open-replay-fail",
      sessionId: "paseo-s2",
      config: { cwd: dir, persist: true, env: {}, mcpServers: {}, settings: {} },
      history: "replay",
    });

    await waitUntil(
      () => events.some((e) => e.type === "request.failed" && e.requestId === "open-replay-fail"),
      3_000,
      "replay failure",
    );
    expect(events.some((e) => e.type === "session.ready" && e.requestId === "open-replay-fail")).toBe(false);
    await conn.close();
  });

  it("buffers live task updates during open replay and emits child teardown before root close", async () => {
    const dir = makeTempDir("paseo-epi-open-order-");
    const launch = writeFakeEpiScript(
      dir,
      `
function handle(cmd) {
  switch (cmd.type) {
    case "get_state":
      send({ id: cmd.id, type: "response", command: "get_state", success: true, data: state });
      return;
    case "get_available_models":
      send({ id: cmd.id, type: "response", command: "get_available_models", success: true, data: { models: [state.model] } });
      return;
    case "get_commands":
      send({ id: cmd.id, type: "response", command: "get_commands", success: true, data: { commands: [] } });
      return;
    case "subscribe_background_tasks":
      // Initial snapshot has 0 tasks; immediately after, a live task starts during get_entries!
      send({ id: cmd.id, type: "response", command: "subscribe_background_tasks", success: true, data: { enabled: true, sessionId: state.sessionId, tasks: [], hasPendingWork: false } });
      return;
    case "get_entries":
      // Emit a live running subagent DURING replay before responding to get_entries.
      send({
        type: "background_tasks_changed",
        sessionId: state.sessionId,
        hasPendingWork: true,
        tasks: [{
          taskId: "task_during_open",
          receiptId: "rcpt_open",
          toolCallId: "tc_open",
          tool: "subagent",
          status: "running",
          deliveryState: "pending",
          startedAt: 1,
          title: "Started during replay",
          inspectable: true,
        }],
      });
      send({
        type: "subsession_snapshot",
        sessionId: state.sessionId,
        taskId: "task_during_open",
        receiptId: "rcpt_open",
        entries: [{ type: "message", id: "c1", message: { role: "user", content: "Live during open" } }],
        runStartIndex: 0,
      });
      send({ id: cmd.id, type: "response", command: "get_entries", success: true, data: { entries: [], leafId: null } });
      return;
    case "get_session_stats":
      send({ id: cmd.id, type: "response", command: "get_session_stats", success: true, data: {} });
      return;
  }
}
`,
    );

    const conn = createEpiConnection(launch, CAPS);
    const events: ProviderEvent[] = [];
    conn.onEvent((e) => events.push(e));

    await conn.send({
      type: "session.open",
      requestId: "open-buf",
      sessionId: "paseo-buf",
      config: { cwd: dir, persist: true, env: {}, mcpServers: {}, settings: {} },
      history: "replay",
    });

    await waitUntil(() => events.some((e) => e.type === "session.ready" && e.requestId === "open-buf"), 5_000, "ready");

    const childId = makeChildSessionId("epi-fake-1", "rcpt_open");
    // Child started during replay must NOT have been wiped by the older empty taskSub snapshot,
    // and its snapshot user message must be emitted BEFORE session.ready!
    const readyIdx = events.findIndex((e) => e.type === "session.ready" && e.requestId === "open-buf");
    const childMsgIdx = events.findIndex(
      (e) => e.type === "timeline.item" && e.sessionId === childId && e.item.type === "user_message",
    );
    expect(childMsgIdx).toBeGreaterThan(-1);
    expect(readyIdx).toBeGreaterThan(childMsgIdx);
    // Child is still open & running.
    expect(events.some((e) => e.type === "session.closed" && e.sessionId === childId)).toBe(false);

    // Normal session.close must emit child teardown BEFORE root session.closed.
    await conn.send({ type: "session.close", requestId: "close-buf", sessionId: "paseo-buf" });
    await waitUntil(() => events.some((e) => e.type === "request.completed" && e.requestId === "close-buf"), 5_000, "close");

    const childCloseIdx = events.findIndex((e) => e.type === "session.closed" && e.sessionId === childId);
    const rootCloseIdx = events.findIndex((e) => e.type === "session.closed" && e.sessionId === "paseo-buf");
    expect(childCloseIdx).toBeGreaterThan(-1);
    expect(rootCloseIdx).toBeGreaterThan(childCloseIdx);
    // Normal close must NEVER emit session.runtime_failed (would break Paseo reload/refresh!).
    expect(events.some((e) => e.type === "session.runtime_failed")).toBe(false);
    await conn.close();
  });

  it("allows reopening an empty persisted session whose JSONL file does not exist yet and blocks rewind while background tasks are active", async () => {
    const dir = makeTempDir("paseo-epi-empty-resume-");
    const launch = writeFakeEpiScript(
      dir,
      `
function handle(cmd) {
  switch (cmd.type) {
    case "get_state":
      send({ id: cmd.id, type: "response", command: "get_state", success: true, data: { ...state, sessionId: "epi-fresh-new-id" } });
      return;
    case "get_available_models":
      send({ id: cmd.id, type: "response", command: "get_available_models", success: true, data: { models: [state.model] } });
      return;
    case "get_commands":
      send({ id: cmd.id, type: "response", command: "get_commands", success: true, data: { commands: [] } });
      return;
    case "subscribe_background_tasks":
      send({ id: cmd.id, type: "response", command: "subscribe_background_tasks", success: true, data: { enabled: true, sessionId: "epi-fresh-new-id", tasks: [], hasPendingWork: true } });
      return;
    case "get_background_tasks":
      send({ id: cmd.id, type: "response", command: "get_background_tasks", success: true, data: { sessionId: "epi-fresh-new-id", tasks: [], hasPendingWork: true } });
      return;
    case "get_entries":
      send({ id: cmd.id, type: "response", command: "get_entries", success: true, data: { entries: [], leafId: null } });
      return;
    case "get_session_stats":
      send({ id: cmd.id, type: "response", command: "get_session_stats", success: true, data: {} });
      return;
  }
}
`,
    );

    const conn = createEpiConnection(launch, CAPS);
    const events: ProviderEvent[] = [];
    conn.onEvent((e) => events.push(e));

    // Persistence points to a non-existent JSONL (empty session closed before first message) with old sessionId.
    await conn.send({
      type: "session.open",
      requestId: "open-empty",
      sessionId: "paseo-empty",
      config: { cwd: dir, persist: true, env: {}, mcpServers: {}, settings: {} },
      persistence: {
        version: 1,
        data: { sessionFile: join(dir, "never-created.jsonl"), sessionId: "epi-old-empty-id", cwd: dir },
      },
      history: "replay",
    });

    await waitUntil(() => events.some((e) => e.type === "session.ready" && e.requestId === "open-empty"), 5_000, "empty resume ready");

    // Rewind while background work is active must fail cleanly before navigating or closing EPI.
    await conn.send({
      type: "session.revert",
      requestId: "rev-busy",
      sessionId: "paseo-empty",
      token: "u1",
      scope: "conversation",
    });
    await waitUntil(() => events.some((e) => e.type === "request.failed" && e.requestId === "rev-busy"), 3_000, "rewind blocked");
    await conn.close();
  });

  it("merges built-in EPI slash commands, strips internal bridge commands, and executes all built-in commands", async () => {
    // Unit checks for merging and parsing
    const merged = mergeBuiltinCommands([
      { name: "paseo_tree", description: "internal", source: "extension" },
      { name: "paseo_reload", description: "internal", source: "extension" },
      { name: "deploy", description: "Deploy app", source: "extension", input: { hint: "<env>" } },
      { name: "skill:review", description: "Review PR", source: "skill" },
    ]);
    const names = merged.map((c) => c.name);
    for (const builtin of EPI_BUILTIN_SLASH_COMMANDS) {
      expect(names).toContain(builtin.name);
    }
    expect(names).not.toContain("paseo_tree");
    expect(names).not.toContain("paseo_reload");
    expect(merged.find((c) => c.name === "deploy")).toMatchObject({ argumentHint: "<env>", kind: "command" });
    expect(merged.find((c) => c.name === "skill:review")).toMatchObject({ kind: "skill" });

    expect(
      parseBuiltinCommandInput({
        clientMessageId: "c1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "  /COMPACT   keep auth details " }] },
      }),
    ).toEqual({ name: "compact", args: "keep auth details" });
    expect(
      parseBuiltinCommandInput({
        clientMessageId: "c2",
        delivery: "auto",
        input: {
          type: "message",
          content: [
            { type: "text", text: "/compact" },
            { type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" },
          ],
        },
      }),
    ).toBeNull();
    expect(parseAutoCompactMode("")).toBe("toggle");
    expect(parseAutoCompactMode("ON")).toBe(true);
    expect(parseAutoCompactMode("disable")).toBe(false);
    expect(parseAutoCompactMode("invalid")).toBe("unknown");

    // Full session integration test for every built-in slash command
    const dir = makeTempDir("paseo-epi-builtins-");
    const sessionLogPath = join(dir, "session.jsonl");
    writeFileSync(sessionLogPath, '{"type":"session","id":"epi-fake-1"}\n');

    const launch = writeFakeEpiScript(
      dir,
      `
state.autoCompactionEnabled = true;
state.sessionName = "Initial Name";
const models = [
  state.model,
  { provider: "anthropic", id: "claude-sonnet", name: "Claude Sonnet", reasoning: true, contextWindow: 200000 },
];
let reloaded = false;
let compactShouldFail = false;
function handle(cmd) {
  switch (cmd.type) {
    case "get_state":
      send({ id: cmd.id, type: "response", command: "get_state", success: true, data: state });
      return;
    case "get_available_models":
      send({ id: cmd.id, type: "response", command: "get_available_models", success: true, data: { models } });
      return;
    case "get_available_thinking_levels":
      send({ id: cmd.id, type: "response", command: "get_available_thinking_levels", success: true, data: { levels: ["off", "low", "medium", "high"] } });
      return;
    case "get_commands":
      send({
        id: cmd.id,
        type: "response",
        command: "get_commands",
        success: true,
        data: {
          commands: [
            { name: "paseo_tree", description: "internal", source: "extension" },
            { name: "paseo_reload", description: "internal", source: "extension" },
            ...(reloaded ? [{ name: "fresh_ext", description: "Newly reloaded", source: "extension" }] : []),
          ],
        },
      });
      return;
    case "subscribe_background_tasks":
      send({ id: cmd.id, type: "response", command: "subscribe_background_tasks", success: true, data: { enabled: true, sessionId: state.sessionId, tasks: [], hasPendingWork: false } });
      return;
    case "get_background_tasks":
      send({
        id: cmd.id,
        type: "response",
        command: "get_background_tasks",
        success: true,
        data: {
          sessionId: state.sessionId,
          tasks: [
            {
              taskId: "t1",
              receiptId: "r1",
              toolCallId: "tc1",
              tool: "subagent",
              status: "running",
              deliveryState: "pending",
              startedAt: 1,
              title: "Audit API",
              model: "claude-sonnet",
              inspectable: true,
            },
          ],
          hasPendingWork: true,
        },
      });
      return;
    case "get_session_stats":
      send({
        id: cmd.id,
        type: "response",
        command: "get_session_stats",
        success: true,
        data: {
          tokens: { input: 1200, output: 300, cacheRead: 400, total: 1900 },
          cost: 0.0123,
          toolCalls: 4,
          contextUsage: { tokens: 12000, contextWindow: 128000, percent: 9.375 },
        },
      });
      return;
    case "compact":
      if (compactShouldFail) {
        send({ id: cmd.id, type: "response", command: "compact", success: false, error: "Nothing to compact" });
        return;
      }
      compactShouldFail = true;
      send({ type: "compaction_start", reason: "manual" });
      send({ type: "compaction_end", reason: "manual", result: { tokensBefore: 42000 }, aborted: false });
      send({ id: cmd.id, type: "response", command: "compact", success: true, data: { tokensBefore: 42000 } });
      return;
    case "set_auto_compaction":
      state.autoCompactionEnabled = Boolean(cmd.enabled);
      send({ id: cmd.id, type: "response", command: "set_auto_compaction", success: true, data: {} });
      return;
    case "set_model": {
      const found = models.find((m) => m.provider === cmd.provider && m.id === cmd.modelId);
      if (!found) {
        send({ id: cmd.id, type: "response", command: "set_model", success: false, error: "Model not found" });
        return;
      }
      state.model = found;
      send({ id: cmd.id, type: "response", command: "set_model", success: true, data: found });
      return;
    }
    case "set_thinking_level":
      state.thinkingLevel = cmd.level;
      send({ id: cmd.id, type: "response", command: "set_thinking_level", success: true, data: {} });
      return;
    case "set_session_name":
      state.sessionName = cmd.name;
      send({ id: cmd.id, type: "response", command: "set_session_name", success: true, data: {} });
      return;
    case "export_html":
      send({ id: cmd.id, type: "response", command: "export_html", success: true, data: { path: cmd.outputPath ?? ${JSON.stringify(join(dir, "exported.html"))} } });
      return;
    case "get_last_assistant_text":
      send({ id: cmd.id, type: "response", command: "get_last_assistant_text", success: true, data: { text: "Final answer text" } });
      return;
    case "prompt":
      if (cmd.message.startsWith("/paseo_reload ")) {
        const encoded = cmd.message.slice("/paseo_reload ".length).trim();
        const payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
        reloaded = true;
        send({
          type: "extension_ui_request",
          id: "reload-notify",
          method: "notify",
          message: ${JSON.stringify(MARKER_COMMAND_RESULT)} + JSON.stringify({ requestId: payload.requestId, ok: true }),
        });
        send({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "handled" } });
        return;
      }
      send({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "handled" } });
      return;
  }
}
`,
    );

    const conn = createEpiConnection(launch, CAPS);
    const events: ProviderEvent[] = [];
    conn.onEvent((e) => events.push(e));

    await conn.send({
      type: "session.open",
      requestId: "open-builtins",
      sessionId: "paseo-b1",
      config: { cwd: dir, persist: true, env: {}, mcpServers: {}, settings: {} },
      history: "skip",
    });
    await waitUntil(() => events.some((e) => e.type === "session.ready" && e.requestId === "open-builtins"), 5_000, "ready");

    const openCommandsEv = events.find((e) => e.type === "session.commands");
    expect(openCommandsEv?.type === "session.commands" ? openCommandsEv.commands.map((c) => c.name) : []).toEqual(
      EPI_BUILTIN_SLASH_COMMANDS.map((c) => c.name),
    );

    async function runCmd(clientMessageId: string, name: string, args = ""): Promise<ProviderEvent[]> {
      const start = events.length;
      await conn.send({
        type: "session.prompt",
        sessionId: "paseo-b1",
        prompt: { clientMessageId, delivery: "auto", input: { type: "command", name, arguments: args } },
      });
      await waitUntil(
        () => events.slice(start).some((e) => e.type === "session.turn" && e.state === "completed"),
        5_000,
        `command ${name}`,
      );
      return events.slice(start);
    }

    function assistantTexts(slice: ProviderEvent[]): string[] {
      return slice
        .filter((e): e is Extract<ProviderEvent, { type: "timeline.item" }> => e.type === "timeline.item" && e.item.type === "assistant_message")
        .map((e) => (e.item.type === "assistant_message" ? e.item.text : ""));
    }

    // 1. /compact succeeds and includes preTokens, then second /compact surfaces error cleanly.
    const compactOk = await runCmd("cmd-compact-1", "compact", "keep auth");
    expect(
      compactOk.some(
        (e) =>
          e.type === "timeline.item" &&
          e.item.type === "compaction" &&
          e.item.status === "completed" &&
          e.item.trigger === "manual" &&
          e.item.preTokens === 42000,
      ),
    ).toBe(true);
    const compactErr = await runCmd("cmd-compact-2", "compact");
    expect(assistantTexts(compactErr).join("\n")).toContain("[Error] Failed to compact context: Nothing to compact");

    // 2. /autocompact toggle -> disabled, on -> enabled, invalid -> usage.
    expect(assistantTexts(await runCmd("cmd-ac-1", "autocompact")).join("\n")).toBe("Auto-compaction disabled.");
    expect(assistantTexts(await runCmd("cmd-ac-2", "autocompact", "on")).join("\n")).toBe("Auto-compaction enabled.");
    expect(assistantTexts(await runCmd("cmd-ac-3", "autocompact", "bogus")).join("\n")).toContain("Usage: /autocompact");

    // 3. /model list and switch updates session.config.
    expect(assistantTexts(await runCmd("cmd-m-1", "model")).join("\n")).toContain("Current model: test/m1");
    const modelSwitch = await runCmd("cmd-m-2", "model", "claude-sonnet");
    expect(assistantTexts(modelSwitch).join("\n")).toBe("Model set to anthropic/claude-sonnet.");
    expect(
      modelSwitch.some((e) => e.type === "session.config" && e.config.model === "anthropic/claude-sonnet"),
    ).toBe(true);

    // 4. /thinking list, set, and invalid level.
    expect(assistantTexts(await runCmd("cmd-th-1", "thinking")).join("\n")).toContain("Available: off, low, medium, high");
    const thSet = await runCmd("cmd-th-2", "thinking", "low");
    expect(assistantTexts(thSet).join("\n")).toBe("Thinking level set to low.");
    expect(thSet.some((e) => e.type === "session.config" && e.config.thinkingOption === "low")).toBe(true);
    expect(assistantTexts(await runCmd("cmd-th-3", "thinking", "ultra")).join("\n")).toContain("Unsupported thinking level");

    // 5. /name read and update.
    expect(assistantTexts(await runCmd("cmd-n-1", "name")).join("\n")).toBe("Session name: Initial Name");
    expect(assistantTexts(await runCmd("cmd-n-2", "name", "Sprint 4")).join("\n")).toBe('Session renamed to "Sprint 4".');

    // 6. /session info & stats.
    const sessText = assistantTexts(await runCmd("cmd-s-1", "session")).join("\n");
    expect(sessText).toContain("ID: epi-fake-1");
    expect(sessText).toContain("Model: anthropic/claude-sonnet");
    expect(sessText).toContain("Cost: $0.0123");

    // 7. /tasks lists running tasks.
    expect(assistantTexts(await runCmd("cmd-t-1", "tasks")).join("\n")).toContain("[running] Audit API");

    // 8. /export HTML and JSONL.
    expect(assistantTexts(await runCmd("cmd-e-1", "export")).join("\n")).toContain("exported.html");
    const jsonlOut = join(dir, "copied.jsonl");
    expect(assistantTexts(await runCmd("cmd-e-2", "export", "copied.jsonl")).join("\n")).toContain(jsonlOut);
    expect(readFileSync(jsonlOut, "utf8")).toContain("epi-fake-1");

    // 9. /copy returns last assistant text.
    expect(assistantTexts(await runCmd("cmd-cp-1", "copy")).join("\n")).toBe("Final answer text");

    // 10. /reload triggers bridge and republishes updated session.commands.
    const reloadEvents = await runCmd("cmd-rl-1", "reload");
    expect(assistantTexts(reloadEvents).join("\n")).toContain("Reloaded EPI");
    const refreshedCmds = reloadEvents.find((e) => e.type === "session.commands");
    expect(refreshedCmds?.type === "session.commands" ? refreshedCmds.commands.map((c) => c.name) : []).toContain(
      "fresh_ext",
    );

    await conn.close();
  });
});
