import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderMcpServerConfig } from "@getpaseo/plugin/server/provider";

export const MARKER_SUBMITTED_USER_ENTRY = "PASEO_EPI_SUBMITTED_USER_ENTRY ";
export const MARKER_COMMAND_RESULT = "PASEO_EPI_COMMAND_RESULT ";

export interface IntegrationExtensionOptions {
  systemPrompt?: string;
  mcpServers?: Readonly<Record<string, ProviderMcpServerConfig>>;
}

export interface IntegrationExtensionHandle {
  readonly path: string;
  cleanup(): void;
}

const VALID_MCP_NAME = /^[A-Za-z0-9_-]+$/;

function serializeMcpServers(
  servers: Readonly<Record<string, ProviderMcpServerConfig>> | undefined,
): Array<{ name: string; config: Record<string, unknown> }> {
  if (!servers) return [];
  const entries: Array<{ name: string; config: Record<string, unknown> }> = [];
  for (const [name, server] of Object.entries(servers)) {
    if (!VALID_MCP_NAME.test(name)) continue;
    // Direct exposure for Paseo's own tools or servers marked alwaysLoad; codemode default otherwise.
    const exposure = name === "paseo" || server.alwaysLoad ? "direct" : "codemode";
    if (server.type === "stdio") {
      entries.push({
        name,
        config: {
          command: server.command,
          ...(server.args ? { args: server.args } : {}),
          ...(server.env ? { env: server.env } : {}),
          exposure,
        },
      });
    } else if (server.type === "http") {
      // EPI's built-in MCP validator requires `auth` to be omitted when unauthenticated
      // (passing a string like "none" throws on registration).
      entries.push({
        name,
        config: {
          url: server.url,
          ...(server.headers ? { headers: server.headers } : {}),
          exposure,
        },
      });
    }
    // Note: EPI built-in MCP uses Streamable HTTP / stdio; legacy SSE is ignored cleanly.
  }
  return entries;
}

/**
 * Create a minimal per-session EPI extension file providing:
 * 1. Built-in MCP registration (`pi.registerMcpServer`)
 * 2. System prompt section injection (`event.systemPromptOptions.sections.paseo_system_prompt`)
 * 3. Exact submitted-user-entry ID correlation (for `revertToken`)
 * 4. `/paseo_tree` rewind command that validates target on active branch and honors `result.cancelled`
 * 5. `/paseo_reload` command that reloads extensions, skills, prompts, themes, and context files
 */
export function createIntegrationExtension(options: IntegrationExtensionOptions): IntegrationExtensionHandle {
  const dir = mkdtempSync(join(tmpdir(), "paseo-epi-ext-"));
  const filePath = join(dir, "paseo-epi-integration.mjs");
  const mcpEntries = serializeMcpServers(options.mcpServers);
  const systemPrompt = options.systemPrompt?.trim() || "";

  const source = `
const SUBMITTED_MARKER = ${JSON.stringify(MARKER_SUBMITTED_USER_ENTRY)};
const COMMAND_RESULT_MARKER = ${JSON.stringify(MARKER_COMMAND_RESULT)};
const SYSTEM_PROMPT_APPEND = ${JSON.stringify(systemPrompt)};
const MCP_SERVERS = ${JSON.stringify(mcpEntries)};

function decodePayload(arg) {
  const raw = String(arg ?? "").trim();
  if (!raw) return {};
  return JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
}

function extractUserText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b && typeof b === "object" && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\\n\\n");
}

export default function paseoEpiIntegration(pi) {
  const mcpWarnings = [];
  if (typeof pi.registerMcpServer === "function") {
    for (const entry of MCP_SERVERS) {
      try {
        pi.registerMcpServer(entry.name, entry.config);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // Duplicate server name is expected when user mcp.json already defines it; surface other errors.
        if (!/already registered|duplicate/i.test(msg)) {
          mcpWarnings.push(\`Failed to register MCP server "\${entry.name}": \${msg}\`);
        }
      }
    }
  }

  if (mcpWarnings.length > 0) {
    pi.on("session_start", (_event, ctx) => {
      for (const warning of mcpWarnings) {
        ctx.ui.notify(warning, "warning");
      }
    });
  }

  if (SYSTEM_PROMPT_APPEND) {
    pi.on("before_agent_start", (event) => {
      if (event && event.systemPromptOptions && typeof event.systemPromptOptions === "object") {
        const sections = event.systemPromptOptions.sections;
        if (sections && typeof sections === "object") {
          sections.paseo_system_prompt = SYSTEM_PROMPT_APPEND;
          return;
        }
      }
      if (event && typeof event.systemPrompt === "string") {
        return { systemPrompt: event.systemPrompt + "\\n\\n" + SYSTEM_PROMPT_APPEND };
      }
    });
  }

  const submittedUserMessages = [];

  function flushSubmittedUserEntries(ctx) {
    if (submittedUserMessages.length === 0) return;
    const entries = ctx.sessionManager.getEntries();
    for (let i = 0; i < submittedUserMessages.length; i += 1) {
      const msg = submittedUserMessages[i];
      const entry = entries.find((candidate) => candidate.type === "message" && candidate.message === msg);
      if (!entry) continue;
      submittedUserMessages.splice(i, 1);
      i -= 1;
      ctx.ui.notify(
        SUBMITTED_MARKER + JSON.stringify({
          id: entry.id,
          parentId: entry.parentId ?? null,
          text: extractUserText(msg.content),
        }),
        "info",
      );
    }
  }

  pi.on("message_end", (event) => {
    if (event?.message?.role === "user") {
      submittedUserMessages.push(event.message);
    }
  });

  pi.on("message_start", (event, ctx) => {
    if (event?.message?.role === "assistant") {
      flushSubmittedUserEntries(ctx);
    }
  });

  pi.on("turn_end", (_event, ctx) => {
    flushSubmittedUserEntries(ctx);
  });

  pi.registerCommand("paseo_tree", {
    description: "Internal Paseo conversation rewind helper",
    async handler(args, ctx) {
      let requestId = "";
      try {
        const payload = decodePayload(args);
        requestId = typeof payload.requestId === "string" ? payload.requestId : "";
        const targetId = typeof payload.targetId === "string" ? payload.targetId.trim() : "";
        if (!targetId) {
          throw new Error("Missing rewind targetId");
        }
        const branch = typeof ctx.sessionManager.getBranch === "function"
          ? ctx.sessionManager.getBranch()
          : ctx.sessionManager.getEntries();
        const targetEntry = branch.find((entry) => entry && entry.id === targetId);
        if (!targetEntry || targetEntry.type !== "message" || targetEntry.message?.role !== "user") {
          throw new Error(\`Rewind target "\${targetId}" is not a user message on the active branch\`);
        }
        const nav = await ctx.navigateTree(targetId, { summarize: false });
        if (nav && nav.cancelled) {
          ctx.ui.notify(
            COMMAND_RESULT_MARKER + JSON.stringify({ requestId, ok: false, error: "Rewind cancelled by extension" }),
            "error",
          );
          return;
        }
        // Append marker only after confirmed navigation so EPI restores the rewound leaf on reopen.
        pi.appendEntry("paseo_rewind", { targetId });
        ctx.ui.notify(
          COMMAND_RESULT_MARKER + JSON.stringify({ requestId, ok: true, targetId }),
          "info",
        );
      } catch (err) {
        ctx.ui.notify(
          COMMAND_RESULT_MARKER + JSON.stringify({
            requestId,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          }),
          "error",
        );
      }
    },
  });

  pi.registerCommand("paseo_reload", {
    description: "Internal Paseo resource reload helper",
    async handler(args, ctx) {
      let requestId = "";
      try {
        const payload = decodePayload(args);
        requestId = typeof payload.requestId === "string" ? payload.requestId : "";
        await ctx.reload();
        ctx.ui.notify(
          COMMAND_RESULT_MARKER + JSON.stringify({ requestId, ok: true }),
          "info",
        );
      } catch (err) {
        ctx.ui.notify(
          COMMAND_RESULT_MARKER + JSON.stringify({
            requestId,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          }),
          "error",
        );
      }
    },
  });
}
`;

  writeFileSync(filePath, source, { mode: 0o600 });

  return {
    path: filePath,
    cleanup() {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors.
      }
    },
  };
}
